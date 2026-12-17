import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { escapeRegExp, matchesAny } from './glob.mjs';
import { PathPolicy } from './policy.mjs';
import { readRegularFileSync } from './regular-file.mjs';
import { SYSTEM_TEMP_PATH } from './verify-env.mjs';

const SOURCE = /\.(?:[cm]?[jt]sx?|py|sh|json)$/;
const TEST_CODE = /\.(?:[cm]?[jt]sx?|py)$/;
const JS_FILE = /\.[cm]?[jt]sx?$/;
// The file operands a `node --test` segment names (not option values, not globs).
function nodeTestOperands(words) {
  const files = [];
  for (let index = words.indexOf('--test') + 1; index > 0 && index < words.length; index++) {
    const word = words[index];
    if (word.startsWith('-')) {
      if (VALUE_FLAGS.has(word)) index++;
    } else if (JS_FILE.test(word) && !/[*?[]/.test(word)) files.push(word);
  }
  return files;
}
const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', 'coverage', 'dist', 'build']);
const MAX_FILES = 256;
const MAX_BYTES = 8_000_000;
const MAX_VALUES = 256;

// Shell tokenization only: never expand substitutions, globs, variables or run code.
// `spans` parallels `segments` with each word's [start, end) in the source text.
function commandSegments(text) {
  const segments = [[]];
  const spans = [[]];
  let word = '',
    quote = '',
    started = false,
    start = 0;
  const begin = (index) => {
    if (!started) start = index;
    started = true;
  };
  const flush = (end) => {
    if (started) {
      segments.at(-1).push(word);
      spans.at(-1).push([start, end]);
    }
    word = '';
    started = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quote !== "'") {
      begin(i);
      const next = text[i + 1];
      if (!quote || ['"', '\\', '$', '`', '\n'].includes(next)) {
        word += next ?? '';
        i++;
      } else word += c;
    } else if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '"' || c === "'") {
      begin(i);
      quote = c;
    } else if (/[;&|\n]/.test(c)) {
      flush(i);
      if (segments.at(-1).length) {
        segments.push([]);
        spans.push([]);
      }
    } else if (/\s/.test(c)) flush(i);
    else {
      begin(i);
      word += c;
    }
  }
  flush(text.length);
  const kept = segments.map((part, index) => [part, spans[index]]).filter(([part]) => part.length);
  return { segments: kept.map(([part]) => part), spans: kept.map(([, span]) => span), incomplete: !!quote };
}

// Options of a script interpreter that take the next word as their value.
const VALUE_FLAGS = new Set([
  '--import',
  '--require',
  '-r',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--conditions',
  '-C',
  '--input-type',
  '--title',
  '-W',
  '-X',
]);
/**
 * The index of the script word a `node`/`python`-style segment runs (its
 * program; every later word is that program's argument), or -1 when the
 * segment runs no script file (`-e`, `-c`, `-m`, `node --test`, another tool).
 */
const interpreter = (words) =>
  /^(?:node(?:\d+)?|nodejs|bun|tsx|ts-node|python(?:\d+(?:\.\d+)?)?)$/.test(posix.basename(words[programIndex(words)] ?? ''));
const ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;
/** Where a segment's program starts, past `NAME=value` words and an `env`/`cross-env` prefix. */
function programIndex(words) {
  let index = 0;
  while (index < words.length && (ASSIGNMENT.test(words[index]) || /^(?:env|cross-env)$/.test(posix.basename(words[index])))) index++;
  return index;
}
function interpreterScriptIndex(words) {
  if (!interpreter(words)) return -1;
  for (let index = programIndex(words) + 1; index < words.length; index++) {
    const word = words[index];
    if (word === '--') return index + 1 < words.length ? index + 1 : -1;
    if (['-e', '--eval', '-p', '--print', '-c', '-m', '--test'].includes(word)) return -1;
    if (!word.startsWith('-')) return index;
    if (VALUE_FLAGS.has(word)) index++;
  }
  return -1;
}

/** The script a segment runs, also behind a launcher (`npx tsx x.mjs`) or executed directly, or -1. */
function launchedScriptIndex(words) {
  const at = words.findIndex((word) => interpreter([word]));
  if (at >= 0) {
    const script = interpreterScriptIndex(words.slice(at));
    return script < 0 ? -1 : script + at;
  }
  const program = programIndex(words);
  return JS_FILE.test(words[program] ?? '') ? program : -1;
}

// A deliberately small string grammar covers literal test lists and argv-based
// group runners. No eval, module loading, arbitrary expressions or repo execution.
function localReferences(text, argv = []) {
  const bindings = new Map();
  let incomplete = false;
  const combine = (prefixes, suffixes) => {
    const result = [];
    for (const prefix of prefixes)
      for (const suffix of suffixes) {
        if (result.length >= MAX_VALUES) {
          incomplete = true;
          return result;
        }
        result.push(prefix + suffix);
      }
    return result;
  };
  const values = (expression, depth = 0) => {
    if (depth > 8) return [];
    const expr = expression.trim();
    if (bindings.has(expr)) return bindings.get(expr);
    const arg = /^process\.argv\[(\d+)\]$/.exec(expr);
    if (arg) return typeof argv[+arg[1]] === 'string' ? [argv[+arg[1]]] : [];
    if (/^(['"])[^'"\\]*\1$/.test(expr)) return [expr.slice(1, -1)];
    if (expr.startsWith('`') && expr.endsWith('`') && !expr.includes('\\')) {
      const body = expr.slice(1, -1),
        parts = body.split(/(\$\{[^{}]+\})/);
      let result = [''];
      for (const part of parts) {
        const options = part.startsWith('${') ? values(part.slice(2, -1), depth + 1) : [part];
        result = combine(result, options);
      }
      return result;
    }
    // Split + outside string literals, so a + in a filename stays literal.
    if (expr.includes('+')) {
      const terms = expr.match(/['"][^'"]*['"]|`[^`]*`|[^+]+/g) ?? [];
      let result = [''];
      for (const term of terms) result = combine(result, values(term, depth + 1));
      return result;
    }
    return [];
  };
  for (const [, name, expression] of text.matchAll(
    /\b(?:const|let|var)\s+(\w+)\s*=\s*(\[[^\]\n]*\]|process\.argv\[\d+\]|'[^'\n]*'|"[^"\n]*")/g,
  )) {
    const array = expression.startsWith('[');
    const items = array
      ? expression
          .slice(1, -1)
          .split(',')
          .filter((item) => item.trim())
      : [expression];
    const resolved = items.flatMap((item) => values(item));
    if (resolved.length <= MAX_VALUES) bindings.set(name, resolved);
    else incomplete = true;
  }
  for (const [, name, list] of text.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+(\w+)\s+of\s+(\w+)\s*\)/g))
    if (bindings.has(list)) bindings.set(name, bindings.get(list));
  const found = [];
  for (const [, specifier] of text.matchAll(/(?:\bfrom\s*|\bimport\s+)['"]([^'"]+)['"]/g)) found.push(specifier);
  for (const [, expression] of text.matchAll(/\b(?:import|require)\s*\(\s*([^;\n]*?)\s*\)/g)) {
    const resolved = values(expression);
    if (!resolved.length) incomplete = true;
    found.push(...resolved);
  }
  return { found, incomplete };
}

// Environment variables a runner may select its suites through, and values that
// switch something on rather than name a suite.
const SUITE_VARIABLE = /(?:^|_)(?:SUITES?|SPECS?|TESTS|TEST_FILES?)$/;
const NOT_A_SUITE = /^(?:\d+|true|false|yes|no|on|off|all)$/i;
const TEST_FOLDER = /(?:^|\/)(?:tests?|__tests__|specs?)\//;
const readsVariable = (text, name) =>
  new RegExp(
    `(?:process\\.env(?:\\.|\\[\\s*['"])|os\\.environ(?:\\.get\\(|\\[)\\s*['"]|os\\.getenv\\(\\s*['"])${name}\\b|\\{[^{}]*\\b${name}\\b[^{}]*\\}\\s*=\\s*process\\.env\\b`,
  ).test(text);
/**
 * The files a suite name stands for: a folder the runner names wins, else a
 * test folder or test file name. Never an ordinary source file of that name.
 */
function suiteFiles(name, runner, runnerText, candidates) {
  const stem = (value) => value.replace(/\.(?:[cm]?[jt]sx?|py)$/, '');
  const wanted = stem(name.replace(/^\.\//, ''));
  const matches = candidates.filter((file) => {
    if (file === runner || !TEST_CODE.test(file)) return false;
    const path = stem(file);
    const base = posix.basename(path);
    return path === wanted || path.endsWith(`/${wanted}`) || base.replace(/[.-](?:test|spec)$/, '') === wanted;
  });
  const home = posix.dirname(runner);
  const named = matches.filter((file) => {
    const folder = posix.relative(home, posix.dirname(file));
    return folder && !folder.startsWith('..') && new RegExp(`['"\`/]${escapeRegExp(folder)}(?:/|['"\`])`).test(runnerText);
  });
  return named.length ? named : matches.filter((file) => TEST_FOLDER.test(file) || TEST_FILE_NAME.test(posix.basename(file)));
}

const MAX_FINDINGS = 24;
// Findings a compact response or refusal names before counting the rest.
const COMPACT_FINDINGS = 3;
// Collected before runner scoping demotes some, so that a selected suite's
// finding is never crowded out by the suites the runner was not given.
const MAX_SCAN_FINDINGS = 256;
// Calls that create or write a path. Only their first argument (Python: dir=)
// is resolved; a call whose target cannot be resolved statically is ignored.
// A member call may not take a path at all: a FileHandle's writeFile takes data.
const JS_WRITE_CALL = /\b(mkdtemp(?:Sync)?|mkdir(?:Sync)?|writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream)\s*\(/g;
const PY_TEMP_CALL = /\b(mkdtemp|mkstemp|TemporaryDirectory|NamedTemporaryFile)\s*\(/g;
const PY_MKDIR_CALL = /\bos\.(makedirs|mkdir)\s*\(/g;

/** The text of a call's arguments, from just after its `(`, at depth 0. Strings are skipped whole. */
function callArguments(text, from) {
  const args = [];
  let depth = 0,
    current = '';
  for (let i = from; i < text.length && i < from + 600; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      const end = text.indexOf(c, i + 1);
      if (end < 0) return undefined;
      current += text.slice(i, end + 1);
      i = end;
    } else if ('([{'.includes(c)) {
      depth++;
      current += c;
    } else if (')]}'.includes(c)) {
      if (depth === 0) {
        if (current.trim()) args.push(current.trim());
        return args;
      }
      depth--;
      current += c;
    } else if (c === ',' && depth === 0) {
      args.push(current.trim());
      current = '';
    } else current += c;
  }
  return undefined;
}

// A `${...}` interpolation. It never spans another `{`, so a run of `${`
// cannot be rescanned from every position.
const INTERPOLATION = /\$\{[^{}]*\}/g;
// Stands in for a value the scan cannot know, inside a resolved path. It never
// leaves this file: findings render it as DYNAMIC_LABEL.
const DYNAMIC_SEGMENT = 'OFFLOAD_UNRESOLVED_VALUE';
const DYNAMIC_LABEL = '<dynamic>';
const shownTarget = (path) => path.replaceAll(DYNAMIC_SEGMENT, DYNAMIC_LABEL);
/** The index of the `)` closing the `(` just before `from`, skipping quoted text; -1 when unbalanced. */
function closingParen(text, from) {
  for (let i = from, depth = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      const end = text.indexOf(c, i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (c === '(') depth++;
    else if (c === ')') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/**
 * Statically resolve a path expression in `file` to where it lands:
 * `{ kind: 'repo', path }` (relative to the worktree root, where the verifier
 * runs), `{ kind: 'system', path }` (a hard-coded system temp path),
 * `{ kind: 'tmp' }` (TMPDIR-based) or `{ kind: 'other' }`; undefined when it
 * cannot be resolved. Interpolations become DYNAMIC_SEGMENT: a known directory
 * still places the write, and an unknown leading one means it is not placed.
 */
function resolvePathExpression(expression, context, depth = 0) {
  const { file, text, at, inCode } = context;
  if (depth > 6) return undefined;
  const expr = expression
    .trim()
    .replace(/^str\((.*)\)$/s, '$1')
    .replace(/^r(['"])/, '$1');
  const fileDir = dirname(file) === '.' ? '' : dirname(file);
  const literal = (value) => {
    if (value.startsWith('/')) return SYSTEM_TEMP_PATH.test(value) ? { kind: 'system', path: value } : { kind: 'other' };
    if (/^[a-z]+:/i.test(value)) return { kind: 'other' };
    const path = posix.normalize(value || '.');
    return path === '..' || path.startsWith('../')
      ? { kind: 'other' }
      : { kind: 'repo', path: path === '.' ? '' : path.replace(/\/$/, '') };
  };
  const append = (base, part) => {
    if (!base) return undefined;
    if (part.startsWith('/')) return literal(part);
    if (base.kind === 'system') return { kind: 'system', path: posix.join(base.path, part) };
    if (base.kind !== 'repo') return base;
    return literal(posix.join(base.path || '.', part));
  };
  let match;
  if ((match = /^(['"])([^'"\\]*)\1$/.exec(expr))) return literal(match[2]);
  if (expr.startsWith('`') && expr.endsWith('`')) {
    const body = expr.slice(1, -1);
    const lead = /^\$\{([^}]+)\}(.*)$/s.exec(body);
    if (lead) return append(resolvePathExpression(lead[1], context, depth + 1), lead[2].replace(INTERPOLATION, DYNAMIC_SEGMENT));
    return literal(body.replace(INTERPOLATION, DYNAMIC_SEGMENT));
  }
  if (/^(?:process\.cwd\(\)|os\.getcwd\(\)|(?:pathlib\.)?Path\.cwd\(\))$/.test(expr)) return { kind: 'repo', path: '' };
  if (/^(?:os\.)?tmpdir\(\)$|^process\.env\.(?:TMPDIR|TMP|TEMP)\b|^tempfile\.gettempdir\(\)$/.test(expr)) return { kind: 'tmp' };
  if (/^(?:__dirname|import\.meta\.dirname)$/.test(expr)) return { kind: 'repo', path: fileDir };
  if (/^(?:__filename|import\.meta\.filename|(?:url\.)?fileURLToPath\(\s*import\.meta\.url\s*\)|__file__)$/.test(expr))
    return { kind: 'repo', path: file };
  if (
    (match = /^(?:(?:url\.)?fileURLToPath\()?\s*new URL\(\s*(['"])([^'"\\]*)\1\s*,\s*import\.meta\.url\s*\)\s*\)?(?:\.pathname)?$/.exec(
      expr,
    ))
  )
    return literal(posix.join(fileDir || '.', match[2]));
  // Python: Path(__file__).resolve().parent.parent / 'x'
  // The argument is found by matching its parenthesis, not by a lazy regex
  // group, so a long expression cannot make the match backtrack.
  const pathCall = /^(?:pathlib\.)?Path\(/.exec(expr);
  const close = pathCall ? closingParen(expr, pathCall[0].length) : -1;
  if (
    close > 0 &&
    (match = /^((?:\.(?:resolve|absolute)\(\))*)((?:\.parent)*)((?:\s*\/\s*(['"])[^'"\\]*\4)*)$/.exec(expr.slice(close + 1)))
  ) {
    let base = resolvePathExpression(expr.slice(pathCall[0].length, close), context, depth + 1);
    for (let n = match[2].split('.parent').length - 1; n > 0 && base?.kind === 'repo'; n--)
      base = { kind: 'repo', path: dirname(base.path) === '.' ? '' : dirname(base.path) };
    for (const [, , part] of match[3].matchAll(/(['"])([^'"\\]*)\1/g)) base = append(base, part);
    return base;
  }
  if ((match = /^(?:os\.path\.|path\.|posix\.)?dirname\((.+)\)$/s.exec(expr))) {
    const inner = resolvePathExpression(match[1].replace(/^os\.path\.(?:abspath|realpath)\((.+)\)$/s, '$1'), context, depth + 1);
    if (inner?.kind !== 'repo') return inner;
    return { kind: 'repo', path: dirname(inner.path) === '.' ? '' : dirname(inner.path) };
  }
  if ((match = /^(?:os\.path\.|path\.|posix\.)?(join|resolve)\((.*)\)$/s.exec(expr))) {
    const parts = callArguments(`${match[2]})`, 0);
    if (!parts?.length) return undefined;
    let base = resolvePathExpression(parts[0], context, depth + 1);
    for (const part of parts.slice(1)) {
      // Literal segments join as written, so `..` climbs from the base;
      // interpolations become DYNAMIC_SEGMENT.
      const quoted = /^(['"])([^'"\\]*)\1$/.exec(part)?.[2] ?? /^`([^`]*)`$/.exec(part)?.[1].replace(INTERPOLATION, DYNAMIC_SEGMENT);
      if (quoted !== undefined) base = append(base, quoted);
      else {
        // A segment bound to a literal places the write as surely as the literal would.
        const bound = resolvePathExpression(part, context, depth + 1);
        base = bound?.kind === 'system' ? { kind: 'other' } : append(base, bound?.kind === 'repo' ? bound.path : DYNAMIC_SEGMENT);
      }
    }
    return base;
  }
  if ((match = /^(?:os\.path\.)?(?:abspath|realpath)\((.+)\)$/s.exec(expr))) return resolvePathExpression(match[1], context, depth + 1);
  if (/^[A-Za-z_$][\w$]*$/.test(expr)) {
    // The nearest declaration before the use: names are reused across tests in one file.
    const escaped = expr.replace(/\$/g, '\\$');
    const pattern = new RegExp(`(?:\\b(?:const|let|var)\\s+${escaped}\\s*=|^[ \\t]*${escaped}\\s*=(?!=))\\s*([^;\\n]+)`, 'gm');
    let binding;
    for (const match of text.matchAll(pattern)) if (match.index < (at ?? text.length) && (!inCode || inCode(match.index))) binding = match;
    if (binding) {
      // A trailing Python comment: cut at the first `#` after whitespace, then the whitespace.
      const comment = binding[1].search(/\s#/);
      const value = comment < 0 ? binding[1] : binding[1].slice(0, comment).trimEnd();
      return resolvePathExpression(value, { file, text, at: binding.index, inCode }, depth + 1);
    }
  }
  return undefined;
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/**
 * Which characters of a source file are code: string literals (a fixture's
 * file contents, a child program), comments and JS regex literals are not.
 * A light lexer, not a parser: a template literal is skipped whole.
 */
function codeMask(text, python) {
  const skip = new Uint8Array(text.length);
  const mark = (from, to) => skip.fill(1, from, Math.min(to, text.length));
  let previous = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    const next = text[i + 1];
    let end = -1;
    if (python ? c === '#' : c === '/' && next === '/') end = text.indexOf('\n', i) < 0 ? text.length : text.indexOf('\n', i);
    else if (!python && c === '/' && next === '*') end = text.indexOf('*/', i + 2) < 0 ? text.length : text.indexOf('*/', i + 2) + 2;
    else if (c === '"' || c === "'" || (!python && c === '`')) {
      const quote = python && text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + quote.length;
      while (j < text.length && !text.startsWith(quote, j)) {
        if (text[j] === '\\') j++;
        else if (quote.length === 1 && c !== '`' && text[j] === '\n') break;
        j++;
      }
      end = j + quote.length;
    } else if (!python && c === '/' && (!previous || /[(,=:[!&|?{};+\-*%<>~^]/.test(previous))) {
      let j = i + 1,
        inClass = false;
      for (; j < text.length && text[j] !== '\n'; j++) {
        if (text[j] === '\\') j++;
        else if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
        else if (text[j] === '/' && !inClass) break;
      }
      end = j + 1;
    }
    if (end > i) {
      mark(i, end);
      previous = c;
      i = end;
      continue;
    }
    if (!/\s/.test(c)) previous = c;
    i++;
  }
  return (index) => !skip[index];
}

/** The codeMask test above plus module scope: a call outside any function or
 * callback runs whenever the file is imported, whatever a runner selects. */
function sourceScopes(text, python) {
  const inCode = codeMask(text, python);
  const depth = new Int32Array(text.length + 1);
  for (let i = 0, level = 0; i < text.length; i++) {
    depth[i] = level;
    if (!inCode(i)) continue;
    if ('([{'.includes(text[i])) level++;
    else if (')]}'.includes(text[i])) level = Math.max(0, level - 1);
  }
  const atModuleScope = (index) =>
    python ? !/[ \t]/.test(text[text.lastIndexOf('\n', index - 1) + 1] ?? '') && depth[index] === 0 : depth[index] === 0;
  return { inCode, atModuleScope, depth };
}
// A listener call: only where it is code does it open a socket.
const LISTENER_CALL =
  /\b(?:createServer|createSecureServer)\s*\(|\b(?:app|server|srv|httpServer|httpsServer|fastify)\.listen\s*\(|\bHTTPServer\s*\(|\bsocket\.bind\s*\(/;
const UNCERTAIN_WRITE = 'write-target-unresolved';
const globLiteral = (path) => !/[*?[\]{}]/.test(path);

/**
 * Writes the verifier sandbox is certain to deny: a hard-coded system temp
 * path, or a worktree path outside the job's write scope. Each finding names
 * the file, line and resolved target, plus the narrow extraWritable glob that
 * would cover a worktree target. A target whose leading segment is unknown is
 * not certain of anything, so it gets its own code (UNCERTAIN_WRITE), which
 * scanVerifier reports without refusing.
 */
function writeFindings(text, file, { repoPath, writeScope }) {
  const findings = [];
  const add = (call, index, target, temp) => {
    // Certain findings have their own cap: unplaced targets must not crowd out a real denial.
    if (!target || findings.filter((finding) => finding.code !== UNCERTAIN_WRITE).length >= MAX_FINDINGS) return;
    const before = findings.length;
    record(call, index, target, temp);
    // Not serialized: only runner scoping reads it.
    for (const finding of findings.slice(before))
      if (atModuleScope?.(index)) Object.defineProperty(finding, 'moduleScope', { value: true });
  };
  let atModuleScope;
  const record = (call, index, target, temp) => {
    const line = lineOf(text, index);
    if (target.kind === 'system')
      findings.push({
        code: 'system-temp-write',
        path: file,
        line,
        call,
        target: shownTarget(temp ? `${target.path}XXXXXX` : target.path),
      });
    if (target.kind !== 'repo' || !Array.isArray(writeScope)) return;
    const node = temp ? `${target.path}XXXXXX` : target.path;
    if (!node) return;
    let writable = false;
    try {
      writable = matchesAny(node, writeScope);
    } catch {}
    if (writable) return;
    // A recursive mkdir of a directory that already exists writes nothing.
    if (/^mkdir|^makedirs/.test(call) && existsSync(join(repoPath, node))) return;
    if (node.startsWith(DYNAMIC_SEGMENT)) {
      if (findings.filter((finding) => finding.code === UNCERTAIN_WRITE).length < MAX_FINDINGS)
        findings.push({ code: UNCERTAIN_WRITE, path: file, line, call, target: shownTarget(node) });
      return;
    }
    // With a dynamic name, the literal text before it is all a glob can honestly cover.
    const dynamicAt = target.path.indexOf(DYNAMIC_SEGMENT);
    const glob =
      dynamicAt >= 0
        ? `${target.path.slice(0, dynamicAt)}**`
        : temp
          ? `${target.path}**`
          : /^mkdir|^makedirs/.test(call)
            ? `${node}/**`
            : node;
    findings.push({
      code: 'temp-outside-scope',
      path: file,
      line,
      call,
      target: shownTarget(node),
      ...(globLiteral(target.path) ? { extraWritable: glob } : {}),
    });
  };
  if (file === 'testCommand' || file.endsWith('.sh')) {
    const { segments } = commandSegments(text);
    for (const words of segments) {
      // `dir=$(mktemp -d ...)` and `` `mktemp` `` still run mktemp; only the leading word can name the command.
      const lead = (words[0] ?? '').replace(/^(?:[A-Za-z_]\w*=)?(?:\$\(|`)?/, '');
      const name = posix.basename(lead);
      if (name !== 'mktemp' && name !== 'mkdir') continue;
      const operands = words.slice(1);
      // `-t` / `--tmpdir` make a relative mktemp template TMPDIR-based (writable); otherwise it is the working directory.
      const tmpdirBased = operands.some((word) => word === '-t' || /^-[A-Za-z]*t[A-Za-z]*$/.test(word) || word.startsWith('--tmpdir'));
      for (const word of operands) {
        // A closing `)` of `$(mktemp ...)` or a backtick is part of the word, not the template.
        const value = word.replace(/^--tmpdir=/, '').replace(/[)`]+$/, '');
        if (value.startsWith('-')) continue;
        // Shell expansion ($VAR, $(..), backticks, ~) is not resolved statically, so a relative operand is not a repo-relative
        // literal. An absolute operand keeps its literal prefix (/tmp/$USER-x is still a system-temp write). $PWD is the
        // repo root for a suite run from it.
        const operand = value.replace(/^\$\{?PWD\}?\//, './');
        if (!operand.startsWith('/') && /[$`]|^~/.test(operand)) continue;
        const template = name === 'mktemp' ? /X{3,}$/.exec(operand) : null;
        const target = resolvePathExpression(JSON.stringify(template ? operand.slice(0, template.index) : operand), { file, text });
        if (!target) continue;
        if (name === 'mkdir') add(name, text.indexOf(word), target, false);
        else if (target.kind === 'system') add(name, text.indexOf(word), target, !!template);
        // A relative mktemp template without -t is created in the working directory, i.e. the worktree.
        else if (target.kind === 'repo' && template && !tmpdirBased) add(name, text.indexOf(word), target, true);
      }
    }
    return findings;
  }
  // A write at module scope runs whenever the file is imported, whatever a
  // runner then selects; one inside a function or callback runs only if called.
  const source = sourceScopes(text, file.endsWith('.py'));
  const { inCode } = source;
  atModuleScope = source.atModuleScope;
  const context = (index) => ({ file, text, at: index, inCode });
  const calls = (pattern) => [...text.matchAll(pattern)].filter((match) => inCode(match.index));
  if (file.endsWith('.py')) {
    for (const match of calls(PY_TEMP_CALL)) {
      const args = callArguments(text, match.index + match[0].length) ?? [];
      const dir = args.find((arg) => /^dir\s*=/.test(arg));
      if (!dir) continue;
      const prefix = /^(['"])([^'"\\]*)\1$/.exec(args.find((arg) => /^prefix\s*=/.test(arg))?.replace(/^prefix\s*=\s*/, '') ?? '')?.[2];
      const base = resolvePathExpression(dir.replace(/^dir\s*=\s*/, ''), context(match.index));
      add(
        match[1],
        match.index,
        base?.kind === 'repo' || base?.kind === 'system'
          ? { ...base, path: posix.join(base.path || '.', prefix ?? 'tmp').replace(/^\.\//, '') }
          : base,
        true,
      );
    }
    for (const match of calls(PY_MKDIR_CALL)) {
      const first = callArguments(text, match.index + match[0].length)?.[0];
      if (first) add(match[1], match.index, resolvePathExpression(first, context(match.index)), false);
    }
    return findings;
  }
  for (const match of calls(JS_WRITE_CALL)) {
    const first = callArguments(text, match.index + match[0].length)?.[0];
    if (first) add(match[1], match.index, resolvePathExpression(first, context(match.index)), match[1].startsWith('mkdtemp'));
  }
  return findings;
}

/**
 * Every listener call that is code, not a mention in a fixture's string
 * literal, comment or regex, with the line it opens on and whether it runs at
 * module scope. Which one may block depends on the import graph, so
 * scanVerifier decides reachability once it has scanned the closure.
 */
function listenerCandidates(text, file) {
  const { inCode, atModuleScope } = sourceScopes(text, file.endsWith('.py'));
  return [...text.matchAll(new RegExp(LISTENER_CALL, 'g'))]
    .filter((match) => inCode(match.index))
    .map((match) => ({ index: match.index, line: lineOf(text, match.index), moduleScope: atModuleScope(match.index) }));
}

// Words that look like a call but only open a block or an expression.
const NOT_A_CALL = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'function',
  'return',
  'typeof',
  'new',
  'await',
  'do',
  'else',
  'try',
  'with',
  'yield',
  'delete',
  'void',
  'instanceof',
  'case',
  'throw',
  'super',
  'import',
  'export',
]);
const CALL_SITE = /([A-Za-z_$][\w$]*)\s*\(/g;
// A bare name handed to a call: `app.on('ready', startServer)` runs it too.
const CALL_ARGUMENT = /[,(]\s*([A-Za-z_$][\w$]*)\s*[,)]/g;
const FUNCTION_HEADER = /(?:^|[^\w$.])(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
const ASSIGNED_FUNCTION =
  /(?:^|[^\w$.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g;
const PROPERTY_FUNCTION = /(?:^|[,{;\n])\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g;
const METHOD_FUNCTION = /^[ \t]*(?:(?:static|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*\{/gm;
const PY_DEF = /(?:^|\n)([ \t]*)(?:async\s+)?def\s+([A-Za-z_$][\w$]*)\s*\(/g;

/** The brace a function header opens, or -1 when the arrow has an expression body. */
function functionBodyStart(text, inCode, from) {
  // A `function name(` header ends inside its parameter list, where a
  // destructured default (`{ a = 1 } = {}`) must not be taken for the body.
  let parens = text[from - 1] === '(' ? 1 : 0;
  for (let index = from; index < Math.min(text.length, from + 400); index++) {
    if (!inCode(index)) continue;
    const char = text[index];
    if (char === '(') parens++;
    else if (char === ')') parens = Math.max(0, parens - 1);
    else if (char === '{' && !parens) return index;
    else if (char === ';' && !parens) return -1;
  }
  return -1;
}
/** Where an expression-bodied arrow ends: the next `;`, `,`, newline or closing bracket. */
function expressionEnd(text, inCode, from) {
  let parens = 0;
  for (let index = from; index < text.length; index++) {
    if (!inCode(index)) continue;
    const char = text[index];
    if ('([{'.includes(char)) parens++;
    else if (')]}'.includes(char)) {
      if (!parens) return index;
      parens--;
    } else if (!parens && (char === ';' || char === ',' || char === '\n')) return index;
  }
  return text.length;
}
/** A Python block: the first following line that is not more indented than its `def`. */
function pythonBlockEnd(text, from, indent) {
  for (let index = from; index < text.length;) {
    const lineEnd = text.indexOf('\n', index);
    const line = text.slice(index, lineEnd < 0 ? text.length : lineEnd);
    if (line.trim() && !line.trimStart().startsWith('#') && (line.match(/^[ \t]*/) ?? [''])[0].length <= indent) return index;
    if (lineEnd < 0) break;
    index = lineEnd + 1;
  }
  return text.length;
}
/** Function boundaries of one file, by brace depth or indentation: enough to
 * name the functions a call sits inside. Light lexing, not a parser. */
function functionScopes(text, python, inCode, depth) {
  const scopes = [];
  const add = (name, nameIndex, start, end) => {
    if (name && NOT_A_CALL.has(name)) return;
    if (end > start) scopes.push({ name, nameIndex, start, end });
  };
  if (python) {
    for (const match of text.matchAll(PY_DEF)) {
      const name = match[2];
      const nameIndex = match.index + match[0].lastIndexOf(name);
      if (!inCode(nameIndex)) continue;
      const lineEnd = text.indexOf('\n', match.index);
      add(name, nameIndex, nameIndex, pythonBlockEnd(text, lineEnd < 0 ? text.length : lineEnd + 1, match[1].length));
    }
    return scopes;
  }
  for (const pattern of [FUNCTION_HEADER, ASSIGNED_FUNCTION, PROPERTY_FUNCTION, METHOD_FUNCTION]) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1];
      const nameIndex = match.index + match[0].indexOf(name);
      if (!inCode(nameIndex)) continue;
      // A method header's match already ends on its body brace; start the body search on it.
      const from = match.index + match[0].length - (pattern === METHOD_FUNCTION ? 1 : 0);
      const brace = functionBodyStart(text, inCode, from);
      if (brace < 0) {
        add(name, nameIndex, nameIndex, expressionEnd(text, inCode, from));
        continue;
      }
      let end = text.length;
      for (let index = brace + 1; index < text.length; index++)
        if (text[index] === '}' && inCode(index) && depth[index] === depth[brace] + 1) {
          end = index;
          break;
        }
      add(name, nameIndex, brace, end);
    }
  }
  return scopes;
}
/** Whether an index sits inside a call's parentheses rather than an export list. */
function insideCall(text, inCode, index) {
  let depth = 0;
  for (let at = index - 1; at >= 0; at--) {
    if (!inCode(at)) continue;
    const char = text[at];
    if (char === ')') depth++;
    else if (char === '(') {
      if (!depth) return true;
      depth--;
    } else if (!depth && (char === ';' || char === '{' || char === '}')) return false;
  }
  return false;
}
/** The calls, definitions and function chains of one file: the raw material for
 * deciding whether a function that opens a listener ever runs. */
function callAnalysis(text, file) {
  const python = file.endsWith('.py');
  const { inCode, depth } = sourceScopes(text, python);
  const scopes = functionScopes(text, python, inCode, depth);
  const definitions = new Map();
  for (const scope of scopes) {
    if (!scope.name) continue;
    if (!definitions.has(scope.name)) definitions.set(scope.name, []);
    definitions.get(scope.name).push(scope.nameIndex);
  }
  const inside = (index) => scopes.some((scope) => scope.start <= index && index <= scope.end);
  const chainAt = (index) =>
    scopes
      .filter((scope) => scope.start <= index && index <= scope.end && scope.name)
      .sort((a, b) => b.start - a.start)
      .map((scope) => scope.name);
  const calls = [];
  const add = (name, index) => {
    if (NOT_A_CALL.has(name) || (definitions.get(name) ?? []).includes(index)) return;
    calls.push({ name, index, module: !inside(index), chain: chainAt(index) });
  };
  for (const match of text.matchAll(CALL_SITE)) if (inCode(match.index)) add(match[1], match.index);
  // A name handed to a call at module scope runs when the module loads.
  for (const match of text.matchAll(CALL_ARGUMENT)) {
    if (!inCode(match.index)) continue;
    const at = match.index + match[0].indexOf(match[1]);
    if (inside(at) || !insideCall(text, inCode, at)) continue;
    add(match[1], at);
  }
  return { calls, chainAt, names: new Set(definitions.keys()) };
}

/** Never executes repository code or widens verifier permissions. Follows
 * literal command paths, package scripts and local imports; dynamic imports,
 * runner config and external packages require a real primary check. Returns
 * the public result plus the import graph and command words narrowing needs. */
function scanVerifier({ repoPath, testCommand, denyRead = [], writeScope, ownedPaths, loopbackDenied = false }) {
  const policy = new PathPolicy({ repoPath, ownedPaths: [], denyRead });
  const candidates = [];
  let entries = 0,
    bytes = 0,
    limited = false;
  const read = (path) => {
    const buffer = readRegularFileSync(policy.assertReadable(path), 2_000_000);
    bytes += buffer.length;
    if (bytes > MAX_BYTES) {
      limited = true;
      throw new Error('scan limit');
    }
    return buffer.toString('utf8');
  };
  const walk = (directory = '') => {
    let children;
    try {
      children = readdirSync(directory ? policy.assertReadable(directory) : policy.repoPath, { withFileTypes: true });
    } catch {
      limited = true;
      return;
    }
    for (const entry of children) {
      if (++entries > 10_000) {
        limited = true;
        return;
      }
      if (entry.isSymbolicLink() || SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
      const path = posix.join(directory, entry.name);
      try {
        policy.assertReadable(path);
      } catch {
        continue;
      }
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && SOURCE.test(path)) candidates.push(path);
    }
  };
  walk();
  const warnings = [];
  const blocking = [];
  const seenWarnings = new Set();
  // Import edges (file -> local files it imports), to name the test file that pulled a helper in.
  const edges = new Map();
  const edge = (from, to) => {
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from).add(to);
  };
  const uncertainFound = [];
  const block = (findings) => {
    for (const finding of findings) {
      const key = `${finding.code}:${finding.path}:${finding.line}`;
      // Collected apart, so that targets the scan cannot place never crowd out a real denial.
      const list = finding.code === UNCERTAIN_WRITE ? uncertainFound : blocking;
      if (list.length >= MAX_SCAN_FINDINGS || seenWarnings.has(key)) continue;
      seenWarnings.add(key);
      list.push(finding);
    }
  };
  const warn = (code, path) => {
    const key = `${code}:${path}`;
    if (seenWarnings.has(key) || warnings.length >= 24) return;
    seenWarnings.add(key);
    warnings.push({ code, path });
  };
  const inspect = (text, path) => {
    // Advisory only: common native dependencies can fail at import time even
    // when the interpreter declaration is accepted. Never import repo code here.
    if (
      /(?:^|[;\n])[ \t]*(?:from\s+(?:torch|numpy|scipy|tensorflow|jax|cv2|pandas)(?:[.\s])|import\s[^;\n#]*\b(?:torch|numpy|scipy|tensorflow|jax|cv2|pandas)\b)/.test(
        text,
      )
    )
      warn('native-import', path);
    // A test that opens a TCP listener: the verifier sandbox denies bind unless
    // verifier.allowLoopback is on, and under Node the EPERM can abort the run.
    if (LISTENER_CALL.test(text)) warn('loopback-listen', path);
    if (/(?:^|[\s'"`=])\/(?:private\/)?(?:tmp(?:\/|\b)|var\/folders(?:\/|\b))/m.test(text)) warn('system-temp', path);
    if (/\bchild_process\b|\b(?:execFile(?:Sync)?|spawn(?:Sync)?)\s*\(|\bsubprocess\b|\bos\.(?:system|popen)\s*\(/.test(text))
      warn('child-process', path);
    if (PROCESS_INSPECTION.test(text)) warn('process-inspection', path);
  };
  const queue = [];
  // The suites a file-filtered runner is given, and what they import, are
  // read ahead of the rest so the scan limits cannot leave them unread.
  const urgent = [];
  const pressing = new Set();
  const selected = new Set();
  const available = new Set(candidates);
  const enqueue = (path, argv = [], from) => {
    const key = JSON.stringify([path, argv]);
    if (selected.has(key) || !available.has(path)) return false;
    if (selected.size >= MAX_FILES * 2) {
      limited = true;
      return false;
    }
    selected.add(key);
    const given = runners.some(
      (runner) => runner.path === from && runner.operands.some((operand) => path === operand || path.endsWith(`/${operand}`)),
    );
    if (given || pressing.has(from)) {
      pressing.add(path);
      urgent.push({ path, argv });
    } else queue.push({ path, argv });
    return true;
  };
  const references = (text, path, argv) => {
    const result = localReferences(text, argv);
    limited ||= result.incomplete;
    for (const specifier of result.found) {
      if (!specifier.startsWith('.')) continue;
      const target = posix.normalize(posix.join(dirname(path), specifier));
      let resolved = false;
      for (const suffix of [
        '',
        '.js',
        '.mjs',
        '.cjs',
        '.ts',
        '.tsx',
        '.jsx',
        '.mts',
        '.cts',
        '.json',
        '/index.js',
        '/index.mjs',
        '/index.ts',
      ]) {
        if (!available.has(target + suffix)) continue;
        edge(path, target + suffix);
        enqueue(target + suffix, argv, path);
        resolved = true;
        break;
      }
      if (!resolved) limited = true;
    }
  };
  const commands = new Set();
  // The first node/python script segment that is not a baseline-diff-parseable runner.
  let customRunner;
  // Files the command itself names (not their imports): what a run's duration
  // is weighed against.
  const named = new Set();
  // The top-level command's words and the files each one names, for narrowing.
  const words0 = [];
  // Script runners given explicit test-file arguments (`node runner.js a.js`):
  // a runner that loads every suite but runs only the ones it is given.
  const runners = [];
  // JS files a command segment runs directly that only export their tests as objects.
  const exportOnlySuites = [];
  const exportOnlyTexts = new Map();
  const jsText = (path) => {
    if (!exportOnlyTexts.has(path)) {
      let text;
      try {
        text = read(path);
      } catch {}
      exportOnlyTexts.set(path, text);
    }
    return exportOnlyTexts.get(path);
  };
  // The number of object tests of a file that exports them and calls no test(): 0 otherwise.
  const exportOnlyCounts = new Map();
  const exportOnlyTests = (path) => {
    if (!exportOnlyCounts.has(path)) {
      const text = JS_FILE.test(path) ? jsText(path) : undefined;
      let count = 0;
      if (typeof text === 'string' && /\bexport\s+default\b|\bmodule\.exports\s*=/.test(text) && !suiteCallSpans(text, TEST_CALL).length)
        count = suiteObjectTests(text).length;
      exportOnlyCounts.set(path, count);
    }
    return exportOnlyCounts.get(path);
  };
  // Suites selected through an environment variable, and the names no file was found for.
  const envSelections = [];
  // Scripts the command runs that are not themselves suites: never worth dropping.
  const runnerScripts = new Set();
  const selectByEnv = (runner, env) => {
    const operands = [];
    let runnerText;
    for (const [variable, value] of env) {
      if (!SUITE_VARIABLE.test(variable)) continue;
      const names = [...new Set(value.split(/[,\s]+/).filter((name) => name && !NOT_A_SUITE.test(name)))];
      if (!names.length) continue;
      runnerText ??= jsText(runner) ?? '';
      // The runner itself, or a local module it imports, must read the variable.
      const helpers = () =>
        localReferences(runnerText)
          .found.filter((specifier) => specifier.startsWith('.'))
          .map((specifier) => posix.normalize(posix.join(posix.dirname(runner), specifier)))
          .filter((file) => candidates.includes(file));
      if (!readsVariable(runnerText, variable) && !helpers().some((file) => readsVariable(jsText(file) ?? '', variable))) continue;
      const selection = { runner, variable, files: new Map(), missing: [] };
      for (const name of names) {
        const files = suiteFiles(name, runner, runnerText, candidates);
        if (!files.length) selection.missing.push(name);
        for (const file of files) {
          selection.files.set(file, name);
          operands.push(file);
        }
      }
      envSelections.push(selection);
    }
    return operands;
  };
  const command = (text, depth = 0, inherited = new Map()) => {
    if (commands.has(text) || depth > 8) {
      limited = true;
      return;
    }
    commands.add(text);
    inspect(text, 'testCommand');
    block(writeFindings(text, 'testCommand', { repoPath: policy.repoPath, writeScope }));
    const parsed = commandSegments(text);
    limited ||= parsed.incomplete;
    const exported = new Map(inherited);
    for (const [segment, words] of parsed.segments.entries()) {
      const env = new Map(exported);
      for (const word of words.slice(0, programIndex(words))) {
        const assignment = ASSIGNMENT.exec(word);
        if (assignment) env.set(assignment[1], assignment[2]);
      }
      if (words[0] === 'export')
        for (const word of words.slice(1)) {
          const assignment = ASSIGNMENT.exec(word);
          if (assignment) exported.set(assignment[1], assignment[2]);
        }
      const script = /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?([\w:-]+)/.exec(words.join(' '))?.[1];
      const matched = words.map(() => new Set());
      if (depth === 0) words0.push({ words, spans: parsed.spans[segment], matched, script });
      const scriptAt = interpreterScriptIndex(words);
      const runner = segmentRunner(words);
      const launchedAt = launchedScriptIndex(words);
      if (launchedAt >= 0) {
        const path = posix.normalize(words[launchedAt]);
        const suite = TEST_FILE_NAME.test(posix.basename(path)) || TEST_FOLDER.test(path);
        if (available.has(path) && !suite) runnerScripts.add(path);
      }
      // A JS test file run directly (`node a.js`, `node --test a.js`) that only exports its tests runs none.
      const direct = [];
      if (scriptAt >= 0) {
        if (TEST_CODE.test(words[scriptAt])) direct.push(words[scriptAt]);
      } else if (runner === 'node-test') direct.push(...nodeTestOperands(words));
      for (const file of direct) {
        const path = posix.normalize(file);
        if (!exportOnlySuites.some((entry) => entry.suite === path) && exportOnlyTests(path) > 0)
          exportOnlySuites.push({ suite: path, tests: exportOnlyTests(path) });
      }
      // A script that is itself a test file (`node test/a.test.js`) prints node:test output, not a custom format.
      if (
        !customRunner &&
        scriptAt >= 0 &&
        !runner &&
        /[./]/.test(words[scriptAt]) &&
        !TEST_FILE_NAME.test(posix.basename(words[scriptAt])) &&
        !exportOnlySuites.some((entry) => entry.suite === posix.normalize(words[scriptAt]))
      )
        customRunner = posix.normalize(words[scriptAt]);
      if (viteBuild(words) && !['runner', 'native'].includes(configLoaderMode(words))) warn('vite-config-loader', 'testCommand');
      if (pythonBytecodeWrite(words)) warn('python-bytecode-write', 'testCommand');
      if (scriptAt >= 0) {
        const operands = words
          .slice(scriptAt + 1)
          .filter((word) => !word.startsWith('-') && TEST_CODE.test(word))
          .map((word) => posix.normalize(word));
        // Recorded without operands too: a runner some segment runs unfiltered is never scoped.
        const path = posix.normalize(words[scriptAt]);
        const chosen = available.has(path) ? selectByEnv(path, env) : [];
        runners.push({ path, operands: [...operands, ...chosen] });
        if (available.has(path) && (operands.length || chosen.length)) runnerScripts.add(path);
        // A runner that loads suites dynamically imports none of them statically.
        for (const file of chosen) {
          edge(path, file);
          enqueue(file, [], path);
          named.add(file);
        }
      }
      for (let index = 0; index < words.length; index++) {
        const word = words[index].replace(/^--(?:import|require|loader)=/, '').replace(/^\.\//, '');
        if (['-e', '--eval', '-p', '--print', '-c'].includes(words[index])) {
          const inline = words[++index] ?? '';
          inspect(inline, 'testCommand');
          references(inline, 'testCommand');
          continue;
        }
        if (script && ['npm', 'pnpm', 'yarn', 'run', script].includes(word)) continue;
        if (!word || word.startsWith('-') || word.includes('..') || word.startsWith('/')) continue;
        for (const path of candidates) {
          try {
            if (path === word || path.startsWith(`${word}/`) || matchesAny(path, [word])) {
              enqueue(path, [words[0], ...words.slice(index)]);
              named.add(path);
              matched[index].add(path);
            }
          } catch {}
        }
      }
      if (script) {
        try {
          const pkg = JSON.parse(read('package.json'));
          if (typeof pkg.scripts?.[script] === 'string') command(pkg.scripts[script], depth + 1, env);
          else limited = true;
        } catch {
          limited = true;
        }
      }
    }
  };
  command(testCommand);
  if (exportOnlySuites.length) {
    const importsSuite = (runnerPath, text, suite) => {
      const base = posix.dirname(runnerPath);
      for (const pattern of [/\bfrom\s*['"]([^'"]+)['"]/g, /\bimport\s*['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g])
        for (const [, specifier] of text.matchAll(pattern))
          if (specifier.startsWith('.') && posix.normalize(posix.join(base, specifier)) === suite) return true;
      return false;
    };
    // A project runner: a plain JS script (not a test file, not itself export-only).
    const plainRunner = (path) => JS_FILE.test(path) && !TEST_FILE_NAME.test(posix.basename(path)) && exportOnlyTests(path) === 0;
    let scripts = {};
    try {
      const parsed = JSON.parse(read('package.json'));
      if (parsed?.scripts && typeof parsed.scripts === 'object') scripts = parsed.scripts;
    } catch {}
    const runnerFor = (suite) => {
      for (const body of Object.values(scripts)) {
        if (typeof body !== 'string') continue;
        for (const words of commandSegments(body).segments) {
          const at = interpreterScriptIndex(words);
          if (at < 0) continue;
          const path = posix.normalize(words[at]);
          if (path === suite || !plainRunner(path)) continue;
          const text = jsText(path);
          if (typeof text === 'string' && importsSuite(path, text, suite))
            return {
              runner: path,
              base: words
                .slice(programIndex(words), at + 1)
                .map(shellWord)
                .join(' '),
            };
        }
      }
      const dir = posix.dirname(suite);
      const inside = (file) => {
        const parent = posix.dirname(file);
        return parent === '.' || parent === dir || dir.startsWith(`${parent}/`);
      };
      const near = candidates
        .filter((file) => file !== suite && JS_FILE.test(file) && inside(file))
        .sort((a, b) => posix.dirname(b).length - posix.dirname(a).length)
        .slice(0, 200);
      for (const file of near) {
        if (!plainRunner(file)) continue;
        const text = jsText(file);
        if (typeof text === 'string' && importsSuite(file, text, suite)) return { runner: file, base: `node ${shellWord(file)}` };
      }
      return undefined;
    };
    const suitePaths = exportOnlySuites.map((entry) => shellWord(entry.suite));
    for (const { suite, tests } of exportOnlySuites) {
      const found = runnerFor(suite);
      blocking.push({
        code: 'export-only-suite',
        path: 'testCommand',
        suite,
        tests,
        ...(found ? { runner: found.runner, command: [found.base, ...suitePaths].join(' ') } : {}),
      });
    }
  }
  const resolvedFiles = new Set();
  const cache = new Map();
  // The listener call in code each read file has, if any (a raw-text mention is only a warning).
  const listeners = new Map();
  let commandBytes = 0;
  for (let index = 0; urgent.length || index < queue.length;) {
    if (resolvedFiles.size >= MAX_FILES || bytes >= MAX_BYTES) {
      limited = true;
      break;
    }
    const { path, argv } = urgent.length ? urgent.shift() : queue[index++];
    let text;
    try {
      text = cache.get(path) ?? read(path);
      cache.set(path, text);
    } catch {
      limited = true;
      continue;
    }
    // Only test code is weighed; data and fixture files a named directory holds are not.
    if (!resolvedFiles.has(path) && named.has(path) && TEST_CODE.test(path)) commandBytes += Buffer.byteLength(text);
    if (!resolvedFiles.has(path) && (TEST_CODE.test(path) || path.endsWith('.sh')))
      block(writeFindings(text, path, { repoPath: policy.repoPath, writeScope }));
    // Every file, helpers included: a listener they import may run too.
    if (!listeners.has(path)) listeners.set(path, listenerCandidates(text, path));
    resolvedFiles.add(path);
    inspect(text, path);
    references(text, path, argv);
    if (path.endsWith('.py')) {
      for (const [, module] of text.matchAll(/(?:^|\n)[ \t]*(?:from|import)\s+([\w.]+)/g)) {
        const target = module.replaceAll('.', '/');
        for (const candidate of [`${target}.py`, `${dirname(path)}/${target}.py`])
          if (available.has(candidate)) {
            edge(path, candidate);
            enqueue(candidate, [], path);
          }
      }
    }
  }
  const reach = new Map();
  const reachable = (root) => {
    if (!reach.has(root)) {
      const seen = new Set([root]);
      for (const file of seen) for (const next of edges.get(file) ?? []) seen.add(next);
      reach.set(root, seen);
    }
    return reach.get(root);
  };
  // The test files the command names that run `file` (itself, or through imports).
  const testFilesFor = (file) => [...named].filter((root) => TEST_CODE.test(root) && reachable(root).has(file)).sort();
  // A runner given test files (by path or bare name) runs only those suites
  // even though it imports every one. Its suites are what it imports from the
  // directories the selected ones are in; a write inside a suite it was not
  // given is advisory, unless it sits at module scope (the import runs it).
  // Whatever the runner reaches without passing through an unselected suite
  // (a harness, a reporter) always runs and stays blocking. A runner that any
  // segment runs without file arguments is never scoped, and a scope is
  // trusted only when every file its selected suites reach was read.
  const selectedSuites = new Set();
  const scopeUnavailable = [];
  const unknownScopes = [];
  const missingArguments = [];
  // A runner argument the worker will create (inside ownedPaths) names a suite
  // that does not exist yet: pending, so the rest of its folder is unselected.
  const owned = (ownedPaths ?? []).filter((entry) => typeof entry === 'string');
  const ownedLiterals = owned.filter((entry) => !GLOB.test(entry));
  const walked = [...available];
  const isOwned = (file) => {
    try {
      return matchesAny(file, owned);
    } catch {
      return false;
    }
  };
  // The path a missing argument would be, when ownedPaths says the worker creates it.
  const pendingPath = (operand, direct) => {
    if (operand.includes('/')) return isOwned(operand) ? operand : undefined;
    const named = ownedLiterals.filter((entry) => entry.endsWith(`/${operand}`)).sort();
    const fromSuite = direct
      .map((file) => `${dirname(file)}/${operand}`)
      .filter((file) => isOwned(file))
      .sort();
    return named[0] ?? fromSuite[0];
  };
  const scopes = [...new Set(runners.map((runner) => runner.path))].flatMap((path) => {
    const calls = runners.filter((runner) => runner.path === path);
    if (!resolvedFiles.has(path) || calls.some((call) => !call.operands.length)) return [];
    const operands = calls.flatMap((call) => call.operands);
    const direct = [...(edges.get(path) ?? [])];
    const selected = direct.filter((file) => operands.some((operand) => file === operand || file.endsWith(`/${operand}`)));
    // Missing: no file the walk found bears the operand's path or bare name.
    // Pending: a missing operand the worker will create (it is inside ownedPaths).
    const pending = [];
    const missing = [];
    for (const operand of new Set(operands)) {
      if (walked.some((file) => file === operand || file.endsWith(`/${operand}`))) continue;
      const target = pendingPath(operand, direct);
      if (!target) missing.push(operand);
      else if (!pending.includes(target)) pending.push(target);
    }
    if (!selected.length && !pending.length) {
      if (missing.length) missingArguments.push({ runner: path, files: missing.sort().slice(0, MAX_FINDINGS), scoped: false });
      return [];
    }
    for (const file of selected) selectedSuites.add(file);
    const closure = new Set(selected.flatMap((file) => [...reachable(file)]));
    const unread = [...closure].filter((file) => !resolvedFiles.has(file)).length;
    if (unread) {
      scopeUnavailable.push({ runner: path, unreadFiles: unread });
      const unknownFolders = new Set([...selected, ...pending].map((file) => dirname(file)));
      const unknownSuites = direct.filter((file) => !selected.includes(file) && TEST_CODE.test(file) && unknownFolders.has(dirname(file)));
      if (unknownSuites.length) unknownScopes.push({ runner: path, selected, pending: [...pending], suites: unknownSuites });
      if (missing.length) missingArguments.push({ runner: path, files: missing.sort().slice(0, MAX_FINDINGS), scoped: false });
      return [];
    }
    const folders = new Set([...selected, ...pending].map((file) => dirname(file)));
    const suites = direct.filter((file) => !selected.includes(file) && TEST_CODE.test(file) && folders.has(dirname(file)));
    const scope = suites.length ? [{ runner: path, selected, pending: pending.sort(), suites }] : [];
    if (missing.length) missingArguments.push({ runner: path, files: missing.sort().slice(0, MAX_FINDINGS), scoped: scope.length > 0 });
    return scope;
  });
  // A warning names the suites the command runs that reach it, like blocking findings do.
  function warningTestFiles(path) {
    if (path === 'testCommand') return [];
    const bySuite = [...selectedSuites].filter((suite) => reachable(suite).has(path)).sort();
    const testFiles = bySuite.length ? bySuite : testFilesFor(path);
    return testFiles.length && !(testFiles.length === 1 && testFiles[0] === path) ? testFiles.slice(0, 8) : [];
  }
  // A listener is refused only when a suite the command runs reaches code that
  // calls the function which opens it: one inside a named function nothing
  // calls (an imported module's `startServer`) never binds, so it stays a
  // warning. Module scope always runs, and a listener written in the suite
  // itself runs with its test callbacks.
  const analyses = new Map();
  const analyze = (path) => {
    if (!analyses.has(path)) {
      const text = cache.get(path);
      analyses.set(path, typeof text === 'string' ? callAnalysis(text, path) : undefined);
    }
    return analyses.get(path);
  };
  const isSuiteFile = (path) => named.has(path) || selectedSuites.has(path);
  const listenerDecision = (path) => {
    const candidates = listeners.get(path);
    if (!Array.isArray(candidates) || !candidates.length) return undefined;
    const moduleScoped = candidates.find((candidate) => candidate.moduleScope);
    if (moduleScoped) return { candidate: moduleScoped, reachable: true };
    const analysis = analyze(path);
    if (isSuiteFile(path) || !analysis) return { candidate: candidates[0], reachable: true };
    // Names called anywhere in the closure of a suite that reaches this file,
    // plus the fixpoint of calls from that file's own module scope.
    const called = new Set();
    for (const root of [...named, ...selectedSuites])
      if (root !== path && TEST_CODE.test(root) && reachable(root).has(path))
        for (const file of reachable(root)) {
          if (file === path) continue;
          for (const call of analyze(file)?.calls ?? []) called.add(call.name);
        }
    const reached = new Set([...called].filter((name) => analysis.names.has(name)));
    for (let changed = true; changed;) {
      changed = false;
      for (const call of analysis.calls) {
        if (reached.has(call.name) || !analysis.names.has(call.name)) continue;
        if (call.module || call.chain.some((name) => reached.has(name))) {
          reached.add(call.name);
          changed = true;
        }
      }
    }
    const runs = (candidate) => {
      const chain = analysis.chainAt(candidate.index);
      // An anonymous callback's caller is not visible here: err toward running.
      return !chain.length || chain.some((name) => reached.has(name));
    };
    const chosen = candidates.find(runs);
    return { candidate: chosen ?? candidates[0], reachable: Boolean(chosen) };
  };
  const decisions = new Map();
  const listenerDecisionFor = (path) => {
    if (!decisions.has(path)) decisions.set(path, listenerDecision(path));
    return decisions.get(path);
  };
  const listenerFinding = (path) => {
    const decision = listenerDecisionFor(path);
    if (!decision?.reachable) return undefined;
    const finding = { code: 'loopback-listen', path, line: decision.candidate.line };
    // Not serialized: only runner scoping reads it.
    if (decision.candidate.moduleScope) Object.defineProperty(finding, 'moduleScope', { value: true });
    return finding;
  };
  // A listener no suite calls stays a warning, flagged so a report can say why.
  for (const warning of warnings) {
    if (warning.code !== 'loopback-listen' || warning.path === 'testCommand') continue;
    const decision = listenerDecisionFor(warning.path);
    if (decision && !decision.reachable) warning.unreached = true;
  }
  // A listener the sandbox would deny bind on is a blocker once a suite the
  // command names runs the code that opens it. Done before the runner scoping
  // below, so a listener only an unselected runner suite runs is demoted like
  // any other finding outside the suites that runner was given as arguments.
  if (loopbackDenied) {
    const promotedFindings = new Map();
    const blockingListener = (path) => {
      if (!promotedFindings.has(path)) promotedFindings.set(path, listenerFinding(path));
      return promotedFindings.get(path);
    };
    const promoted = warnings.filter(
      (warning) =>
        warning.code === 'loopback-listen' &&
        warning.path !== 'testCommand' &&
        blockingListener(warning.path) &&
        (warningTestFiles(warning.path).length > 0 || (named.has(warning.path) && TEST_CODE.test(warning.path))),
    );
    for (const warning of promoted) {
      const finding = blockingListener(warning.path);
      const testFiles = warningTestFiles(warning.path);
      if (testFiles.length) finding.testFiles = testFiles;
      // The finding itself, so a non-enumerable moduleScope survives: runner scoping reads it.
      blocking.push(finding);
    }
    if (promoted.length) warnings.splice(0, warnings.length, ...warnings.filter((warning) => !promoted.includes(warning)));
  }
  // A ps probe every test of a suite reaches: the verifier sandbox denies exec
  // of /bin/ps, so no test of that suite can pass there. The warning stays.
  const scopeCache = new Map();
  // Runner scripts given file arguments, and files that import the selected
  // suites to run them, are never suites themselves.
  const runnerFiles = new Set([
    ...runners.filter((runner) => runner.operands.length).map((runner) => runner.path),
    ...[...named].filter((file) => !selectedSuites.has(file) && [...(edges.get(file) ?? [])].some((next) => selectedSuites.has(next))),
  ]);
  const psSuiteTests = (suite, probe, probePath) => {
    // Anonymous callbacks are not function scopes, so a call's `module` flag
    // also holds inside test callbacks: only brace depth 0 runs on import.
    const topLevel = (file, call) => {
      if (!scopeCache.has(file)) scopeCache.set(file, sourceScopes(cache.get(file), file.endsWith('.py')));
      return scopeCache.get(file).atModuleScope(call.index);
    };
    const own = analyze(suite);
    const text = cache.get(suite);
    if (!own || typeof text !== 'string') return { count: 0, of: 0 };
    // A runner never makes a suite wide: it is not part of the suite's closure.
    const files = [...reachable(suite)].filter((file) => !runnerFiles.has(file) && analyze(file));
    if (!files.includes(suite)) return { count: 0, of: 0 };
    // The names each file defines that reach the probe. Within a file the
    // match is by name; across files only an import binding (bare call) or a
    // distinctive member name carries it, and nothing the suite defines leaves it.
    const reach = new Map(files.map((file) => [file, new Set()]));
    for (const name of probe.chain) reach.get(probePath)?.add(name);
    const bindings = new Map();
    const bound = (file) => {
      if (!bindings.has(file)) bindings.set(file, importBindings(cache.get(file)));
      return bindings.get(file);
    };
    const isMember = (file, call) => {
      const source = cache.get(file);
      let at = call.index - 1;
      while (at >= 0 && /\s/.test(source[at])) at--;
      return source[at] === '.' && source[at - 1] !== '.';
    };
    const reaches = (file, call) => {
      if (reach.get(file).has(call.name)) return true;
      let defined = call.name;
      if (isMember(file, call)) {
        if (call.name.length < 4 || GENERIC_MEMBER_NAMES.has(call.name)) return false;
      } else {
        defined = bound(file).get(call.name);
        if (!defined) return false;
      }
      return files.some((other) => other !== file && other !== suite && reach.get(other).has(defined));
    };
    let wide = probe.moduleScope;
    for (let changed = true; changed;) {
      changed = false;
      // A barrel that renames a re-export (`export { a as b } from './x'`)
      // carries the reach under the new name.
      for (const file of files) {
        if (file === suite) continue;
        for (const [local, imported] of bound(file))
          if (
            local !== imported &&
            !reach.get(file).has(local) &&
            files.some((other) => other !== file && reach.get(other).has(imported))
          ) {
            reach.get(file).add(local);
            changed = true;
          }
      }
      for (const file of files)
        for (const call of analyze(file).calls) {
          if (!reaches(file, call)) continue;
          if (call.module && topLevel(file, call)) wide = true;
          for (const name of call.chain)
            if (!reach.get(file).has(name)) {
              reach.get(file).add(name);
              changed = true;
            }
        }
    }
    const callTests = suiteCallSpans(text, TEST_CALL);
    const tests = (callTests.length ? callTests : suiteObjectTests(text)).filter((span) => !span.guarded);
    if (!tests.length) return { count: 0, of: 0 };
    const hooks = suiteCallSpans(text, HOOK_CALL);
    const reaching = own.calls.filter((call) => reaches(suite, call));
    const within = (span) => reaching.some((call) => call.index >= span.start && call.index <= span.end);
    // A module-scope probe or a hook runs for every test of the suite.
    return { count: wide || hooks.some(within) ? tests.length : tests.filter(within).length, of: tests.length };
  };
  const flaggedSuites = new Set();
  const warnedSuites = new Set();
  const pendingTestWarnings = [];
  for (const warning of [...warnings]) {
    if (warning.code !== 'process-inspection' || warning.path === 'testCommand') continue;
    const probe = psProbe(cache.get(warning.path), warning.path, analyze(warning.path));
    if (!probe) continue;
    for (const suite of [...new Set([...named, ...selectedSuites])].sort()) {
      if (suite === warning.path || flaggedSuites.has(suite) || runnerFiles.has(suite) || !TEST_CODE.test(suite) || suite.endsWith('.py'))
        continue;
      if (!reachable(suite).has(warning.path)) continue;
      const { count, of } = psSuiteTests(suite, probe, warning.path);
      if (!count) continue;
      if (count === of) {
        flaggedSuites.add(suite);
        blocking.push({ code: 'process-inspection-suite', path: suite, probe: warning.path, probeLine: probe.line, tests: count });
      } else if (!warnedSuites.has(suite)) {
        warnedSuites.add(suite);
        pendingTestWarnings.push({
          code: 'process-inspection-tests',
          path: suite,
          probe: warning.path,
          probeLine: probe.line,
          tests: count,
          of,
          testFiles: [suite],
        });
      }
    }
  }
  // A suite that also has a blocker needs no second report.
  for (const finding of pendingTestWarnings) if (!flaggedSuites.has(finding.path)) blocking.push(finding);
  // Not certain to be denied, so never refused; scoping treats them like the rest.
  let uncertain = uncertainFound;
  let advisory = [];
  let scopedWarnings = 0;
  const unselectedFor = (scopeList) => {
    const runnerPaths = new Set(scopeList.map((scope) => scope.runner));
    const unselectedSuites = new Set(scopeList.flatMap((scope) => scope.suites));
    const kept = new Set();
    for (const root of [...named, 'testCommand', ...scopeList.flatMap((scope) => scope.selected)])
      if (!runnerPaths.has(root)) for (const file of reachable(root)) kept.add(file);
    for (const file of runnerPaths)
      if (!kept.has(file) && !unselectedSuites.has(file)) {
        kept.add(file);
        for (const next of edges.get(file) ?? []) if (!unselectedSuites.has(next)) runnerPaths.add(next);
      }
    return (path) => !kept.has(path) && scopeList.find((scope) => scope.suites.some((suite) => reachable(suite).has(path)));
  };
  if (!scopes.length && unknownScopes.length) {
    const unknownUnselected = unselectedFor(unknownScopes);
    for (const finding of blocking)
      if (finding.path !== 'testCommand' && !finding.moduleScope && !isOwned(finding.path) && unknownUnselected(finding.path))
        finding.scopeUnknown = true;
  }
  if (scopes.length) {
    const unselected = unselectedFor(scopes);
    const demoted = blocking.filter((finding) => finding.path !== 'testCommand' && !finding.moduleScope && unselected(finding.path));
    advisory = demoted.map((finding) => ({ ...finding, runner: unselected(finding.path).runner }));
    blocking.splice(0, blocking.length, ...blocking.filter((finding) => !demoted.includes(finding)));
    uncertain = uncertain.filter((finding) => finding.moduleScope || !unselected(finding.path));
    const before = warnings.length;
    warnings.splice(0, warnings.length, ...warnings.filter((warning) => warning.path === 'testCommand' || !unselected(warning.path)));
    scopedWarnings = before - warnings.length;
  }
  // Every warning names the test files the command runs that reach it.
  for (const warning of warnings) {
    const testFiles = warningTestFiles(warning.path);
    if (testFiles.length) warning.testFiles = testFiles;
  }
  if (blocking.some((finding) => finding.scopeUnknown))
    blocking.splice(0, blocking.length, ...blocking.filter((f) => !f.scopeUnknown), ...blocking.filter((f) => f.scopeUnknown));
  blocking.splice(MAX_FINDINGS);
  for (const finding of [...blocking, ...uncertain]) {
    // Naming the runner says nothing when it was given files: name those that reach the write.
    const bySuite = finding.path === 'testCommand' ? [] : [...selectedSuites].filter((suite) => reachable(suite).has(finding.path)).sort();
    const testFiles = bySuite.length ? bySuite : finding.path === 'testCommand' ? [] : testFilesFor(finding.path);
    if (testFiles.length && !(testFiles.length === 1 && testFiles[0] === finding.path)) finding.testFiles = testFiles.slice(0, 8);
  }
  // A blocker in a file the job owns is a file testCommand must run: "drop it
  // from testCommand" would drop the job's own test, so name the test it fails
  // in and, when the runner can, the command that skips only that test.
  // Findings that cannot fire are advisory, never refused: the test is skipped by a
  // test-name filter already in testCommand, or by a sandbox skip guard.
  const kept = [];
  for (const finding of blocking) {
    if (finding.scopeUnknown) {
      kept.push(finding);
      continue;
    }
    if (finding.path === 'testCommand') {
      kept.push(finding);
      continue;
    }
    // Every test of the suite fails, so no single test can be skipped or named.
    if (finding.code === 'process-inspection-suite' || finding.code === 'process-inspection-tests') {
      if (isOwned(finding.path)) finding.mustRun = true;
      kept.push(finding);
      continue;
    }
    const text = cache.get(finding.path);
    const testCase = typeof text === 'string' ? enclosingTestCase(text, finding.path, finding.line) : undefined;
    const owned = [finding.path, ...(finding.testFiles ?? [])].some((file) => isOwned(file));
    if (owned && testCase?.name) finding.testName = testCase.name;
    // A test declared `{ skip: !sandboxAvailable() ... }` skips inside the verifier: sandbox-exec cannot nest there.
    if (testCase?.sandboxGuarded) {
      advisory.push({ ...finding, skippedBy: 'sandbox-guard' });
      continue;
    }
    if (owned && testCase?.name && testNameFilteredOut(testCommand, testCase.name)) {
      advisory.push({ ...finding, skippedBy: 'test-name-filter' });
      continue;
    }
    if (owned) finding.mustRun = true;
    kept.push(finding);
  }
  blocking.splice(0, blocking.length, ...kept);
  const mustRunBlockers = blocking.filter((finding) => finding.mustRun).length;
  const suggestedExportOnly = blocking.find((finding) => finding.code === 'export-only-suite' && finding.command)?.command;
  const namedBlocker = blocking.find((finding) => finding.mustRun && typeof finding.testName === 'string');
  const testNameExclusion = namedBlocker ? testNameExclusionFor(testCommand, namedBlocker.testName) : undefined;
  // A selected suite with no file, or one the scan limits left unread, is named.
  const unscannedSuites = envSelections.flatMap(({ runner, variable, files, missing }) => {
    const suites = [...new Set([...missing, ...[...files].filter(([file]) => !resolvedFiles.has(file)).map(([file]) => file)])];
    return suites.length ? [{ runner, variable, suites: suites.slice(0, MAX_FINDINGS) }] : [];
  });
  const mustRunFix = computeMustRunFix(blocking, testCommand);
  const result = {
    status: blocking.length
      ? 'blocking'
      : warnings.length || advisory.length || uncertain.length || unscannedSuites.length
        ? 'warning'
        : 'unknown',
    scannedFiles: resolvedFiles.size,
    resolvedFiles: [...resolvedFiles],
    commandBytes,
    limited: limited || !resolvedFiles.size || unscannedSuites.length > 0,
    warnings,
    ...(unscannedSuites.length ? { unscannedSuites: unscannedSuites.slice(0, MAX_FINDINGS) } : {}),
    ...(blocking.length ? { blocking } : {}),
    ...(blocking.some((finding) => finding.scopeUnknown) ? { unknownScopeBlockers: blocking.filter((f) => f.scopeUnknown).length } : {}),
    ...(uncertain.length ? { uncertain: uncertain.slice(0, MAX_FINDINGS), uncertainCount: uncertain.length } : {}),
    ...(scopeUnavailable.length ? { scopeUnavailable: scopeUnavailable.slice(0, MAX_FINDINGS) } : {}),
    ...(missingArguments.length ? { missingArguments: missingArguments.slice(0, MAX_FINDINGS) } : {}),
    ...(mustRunBlockers ? { mustRunBlockers } : {}),
    ...(mustRunFix ? { mustRunFix } : {}),
    ...(testNameExclusion ? { testNameExclusion } : {}),
    ...(customRunner ? { customRunner } : {}),
    ...(runnerScripts.size ? { runnerScripts: [...runnerScripts].sort() } : {}),
    ...(suggestedExportOnly ? { suggestedTestCommand: suggestedExportOnly } : {}),
    ...(advisory.length ? { advisory: advisory.slice(0, MAX_FINDINGS), advisoryCount: advisory.length } : {}),
    ...(scopes.length
      ? {
          scoped: scopes.map(({ runner, selected, pending }) => ({
            runner,
            files: [...selected, ...pending].sort().slice(0, MAX_FINDINGS),
            ...(pending.length ? { pending: pending.slice(0, MAX_FINDINGS) } : {}),
          })),
          ...(scopedWarnings ? { scopedWarnings } : {}),
        }
      : {}),
    note: 'Static advisory; dynamic imports, runner configuration and external packages are not fully analyzed. No test was run.',
  };
  // The suites a runner given file arguments runs because of `file`: the ones
  // its arguments select that are `file` or import it. Empty for a plain file.
  const selectedSuitesFor = (runner, file) =>
    [...(edges.get(runner) ?? [])].filter((suite) => selectedSuites.has(suite) && reachable(suite).has(file)).sort();
  // The suites one argument of a runner script selects (by path or bare name).
  const argumentSuites = (runner, operand) => {
    const wanted = posix.normalize(operand);
    return [...(edges.get(runner) ?? [])].filter(
      (suite) => selectedSuites.has(suite) && (suite === wanted || suite.endsWith(`/${wanted}`)),
    );
  };
  const runnerPaths = new Set(runners.filter((entry) => entry.operands.length).map((entry) => entry.path));
  return { result, words: words0, named, testFilesFor, read, runnerPaths, selectedSuitesFor, argumentSuites, envSelections };
}

/** The public static preflight of a testCommand (undefined without one). Pass
 * the job's write scope (ownedPaths + extraWritable) to get `blocking` findings:
 * writes the verifier sandbox is certain to deny. `loopbackDenied` (the sandbox
 * denies bind, because verifier.allowLoopback is off) adds a listener a named
 * suite reaches to `blocking` as well. */
export function preflightVerifier({ repoPath, testCommand, denyRead = [], writeScope, ownedPaths, loopbackDenied = false }) {
  if (!testCommand) return undefined;
  return scanVerifier({ repoPath, testCommand, denyRead, writeScope, ownedPaths, loopbackDenied }).result;
}

const shellWord = (value) => (/^[\w./@+=:,%-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`);
const GLOB = /[*?[]/;
const TEST_FILE_NAME = /(?:[.-](?:test|spec)\.[cm]?[jt]sx?$|^test_.*\.py$|_test\.py$)/;
// The runner a command segment invokes, from its leading words only.
function segmentRunner(words) {
  const names = words.slice(0, 4).map((word) => posix.basename(word));
  const at = (name) => names.indexOf(name);
  if (at('pytest') >= 0 || at('py.test') >= 0 || (names.includes('-m') && words[names.indexOf('-m') + 1] === 'pytest')) return 'pytest';
  if (at('vitest') >= 0) return 'vitest';
  if (at('jest') >= 0) return 'jest';
  // These emit text baseline-diff already parses.
  if (at('go') >= 0 && words.slice(names.indexOf('go') + 1).includes('test')) return 'go';
  if (at('cargo') >= 0 && words.slice(names.indexOf('cargo') + 1).includes('test')) return 'cargo';
  if (at('tap') >= 0 || at('node-tap') >= 0) return 'tap';
  if (/^node(?:\d+)?$/.test(names[0] ?? '') && words.includes('--test')) return 'node-test';
  return undefined;
}
/** The mode a `--configLoader <mode>` / `--configLoader=<mode>` option selects. */
function configLoaderMode(words) {
  for (let index = 0; index < words.length; index++) {
    if (words[index] === '--configLoader') return words[index + 1];
    if (words[index].startsWith('--configLoader=')) return words[index].slice('--configLoader='.length);
  }
  return undefined;
}
/** Whether a segment runs `vite build` (not vitest, vite-node, `vite dev` or `vite preview`). */
function viteBuild(words) {
  for (let index = 0; index < words.length; index++) {
    if (posix.basename(words[index]) !== 'vite') continue;
    if (words.slice(index + 1).find((word) => !word.startsWith('-')) === 'build') return true;
  }
  return false;
}
/** Whether a segment runs `python -m py_compile|compileall` (or `-c` code calling them) and
 * would write `__pycache__/*.pyc` beside the source, which the verifier sandbox denies. */
function pythonBytecodeWrite(words) {
  const at = words.findIndex((word) => /^python[\d.]*$/.test(posix.basename(word)));
  if (at < 0) return false;
  // Only a pycache prefix redirects the write; PYTHONDONTWRITEBYTECODE and -B affect
  // import-time bytecode but not py_compile/compileall.
  for (const word of words.slice(0, at)) {
    const assignment = /^PYTHONPYCACHEPREFIX=(.*)$/.exec(word);
    if (assignment && assignment[1] !== '') return false;
  }
  for (let index = at + 1; index < words.length; index++) {
    const word = words[index];
    if (word === '-X' || word.startsWith('-X')) {
      const option = word === '-X' ? (words[++index] ?? '') : word.slice(2);
      if (/^pycache_prefix=.+/.test(option)) return false;
      continue;
    }
    if (word === '-m') return ['py_compile', 'compileall'].includes(words[index + 1]);
    if (word === '-c') return /\b(?:py_compile|compileall)\b/.test(words[index + 1] ?? '');
    if (!word.startsWith('-')) return false;
  }
  return false;
}
const exclusion = {
  pytest: (file) => `--ignore=${shellWord(file)}`,
  vitest: (file) => `--exclude ${shellWord(file)}`,
  jest: (file) => `--testPathIgnorePatterns ${shellWord(escapeRegExp(file))}`,
};

const TEST_CALL = /\b(?:test|it)\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
const OBJECT_TEST_CASE = /\bname\s*:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,\s*(?:async\s+)?(?:run|fn|test)\s*(?::|\()/g;
const PY_TEST_DEF = /(?:^|\n)([ \t]*)(?:async\s+)?def\s+(test\w*)\s*\(/g;

/** The innermost test case whose body spans a line: the name a per-test filter
 * skips, and whether its options object skips it inside the verifier sandbox. */
function enclosingTestCase(text, file, line) {
  const python = file.endsWith('.py');
  const { inCode } = sourceScopes(text, python);
  let best;
  const body = (start, end, name, sandboxGuarded = false) => {
    if (line < lineOf(text, start) || line > lineOf(text, end)) return;
    if (!best || end - start < best.end - best.start) best = { name, start, end, sandboxGuarded };
  };
  if (python) {
    for (const match of text.matchAll(PY_TEST_DEF)) {
      if (!inCode(match.index)) continue;
      // The match starts at the newline before the def; the def line itself ends the header.
      const defStart = text[match.index] === '\n' ? match.index + 1 : match.index;
      const lineEnd = text.indexOf('\n', defStart);
      body(defStart, pythonBlockEnd(text, lineEnd < 0 ? text.length : lineEnd + 1, match[1].length), match[2]);
    }
    return best && { name: best.name, sandboxGuarded: false };
  }
  // The code-only view of text[from, to): strings and comments blanked.
  const codeOnly = (from, to) => {
    let out = '';
    for (let at = from; at < to; at++) out += inCode(at) ? text[at] : ' ';
    return out;
  };
  for (const match of text.matchAll(TEST_CALL)) {
    if (!inCode(match.index)) continue;
    const open = text.indexOf('(', match.index);
    let depth = 0;
    let end = text.length;
    for (let at = open; at < text.length; at++) {
      if (!inCode(at)) continue;
      if (text[at] === '(') depth++;
      else if (text[at] === ')' && !--depth) {
        end = at;
        break;
      }
    }
    body(match.index, end, match[2], sandboxSkipGuard(text, match.index + match[0].length, end, inCode, codeOnly));
  }
  // Suites that export arrays of `{ name: '...', run() {} }` objects for a custom runner.
  for (const match of text.matchAll(OBJECT_TEST_CASE)) {
    if (!inCode(match.index)) continue;
    let open = -1;
    for (let at = match.index - 1, depth = 0; at >= 0; at--) {
      if (!inCode(at)) continue;
      if (text[at] === '}') depth++;
      else if (text[at] === '{' && depth-- === 0) {
        open = at;
        break;
      }
    }
    if (open < 0) continue;
    let close = text.length;
    for (let at = open, depth = 0; at < text.length; at++) {
      if (!inCode(at)) continue;
      if (text[at] === '{') depth++;
      else if (text[at] === '}' && !--depth) {
        close = at;
        break;
      }
    }
    body(open, close, match[2]);
  }
  return best && { name: best.name, sandboxGuarded: best.sandboxGuarded };
}

/** Whether `test(name, { skip: <expr> }, fn)` skips on a sandbox: `from` is just
 * after the name. Nested sandbox-exec cannot run inside the verifier sandbox, so a
 * test that skips when the sandbox is unavailable (a `sandbox...()` call, or a
 * SANDBOX identifier in `skip`) skips there and cannot fire its finding. Other
 * skip expressions (a platform or binary check) still run on the verifier. */
function sandboxSkipGuard(text, from, limit, inCode, codeOnly) {
  let at = from;
  const next = () => {
    while (at < limit && /\s/.test(text[at])) at++;
    return text[at];
  };
  if (next() !== ',') return false;
  at++;
  if (next() !== '{') return false;
  const open = at;
  let depth = 0;
  let close = limit;
  for (let i = open; i < limit; i++) {
    if (!inCode(i)) continue;
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i]) && !--depth) {
      close = i;
      break;
    }
  }
  const options = codeOnly(open + 1, close);
  const key = /(?:^|[\s,{])skip\s*:/.exec(options);
  if (!key) return false;
  let expr = '';
  depth = 0;
  for (let i = key.index + key[0].length; i < options.length; i++) {
    const c = options[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) break;
    if (depth < 0) break;
    expr += c;
  }
  return sandboxSkipExpr(expr);
}

/** Whether a `skip` expression tests for an unavailable sandbox. */
function sandboxSkipExpr(expr) {
  return /\bsandbox\w*\s*\(/i.test(expr) || /\w*SANDBOX\w*/.test(expr);
}

const HOOK_CALL = /\b(?:beforeEach|beforeAll|before)\s*\(/g;
// A `ps` process-inspection probe: the verifier sandbox denies exec of /bin/ps.
const PROCESS_INSPECTION = /(?:['"`]\/?(?:bin\/)?ps['"`]|(?:^|[;&|]\s*|\s)ps\s+-)/m;

/** The callee text of the call whose `(` is at `open`: `execFile`, `cp.spawnSync`,
 * or `promisify(execFile)` for a call on a call's result. */
function calleeBefore(text, open) {
  let i = open - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  const end = i + 1;
  if (text[i] === ')') {
    for (let depth = 0; i >= 0; i--) {
      if (text[i] === ')') depth++;
      else if (text[i] === '(' && --depth === 0) break;
    }
    i--;
  }
  while (i >= 0 && /[\w$.]/.test(text[i])) i--;
  // A regex literal receiver (`/x/g.exec(`) keeps its closing slash in the callee.
  return `${text[i] === '/' ? '/' : ''}${text.slice(i + 1, end)}`;
}

/** Whether a callee runs a process: a spawn/exec name (execFile, spawnSync,
 * execa, execFileAsync, promisify(execFile)), but not `RegExp#exec` (`re.exec`). */
function execCallee(callee) {
  const name = callee.split('(')[0];
  const dot = name.lastIndexOf('.');
  if (dot >= 0 && name.slice(dot + 1) === 'exec') {
    const receiver = name.slice(0, dot);
    return !(
      receiver.startsWith('/') || /(?:^|[._])(?:re|regex|regexp|pattern|matcher)$|(?:Regex|RegExp|Pattern|Matcher)$/i.test(receiver)
    );
  }
  return /spawn|exec/i.test(callee);
}

/** Whether the quoted `ps` word at `start` is the command a process call runs:
 * its first argument, or a const bound to it that is a call's first argument. */
function execCommandLiteral(text, start) {
  let i = start - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  if (text[i] === '(') return execCallee(calleeBefore(text, i));
  const binding = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/.exec(text.slice(Math.max(0, i - 200), i + 1));
  if (!binding) return false;
  for (const call of text.matchAll(new RegExp(`\\(\\s*${binding[1].replace(/\$/g, '\\$')}\\s*[,)]`, 'g')))
    if (execCallee(calleeBefore(text, call.index))) return true;
  return false;
}

/** The first `ps` probe that sits in a quoted string of code (a comment, a
 * template literal fixture or a regex is not a probe): its line, the named
 * functions around it, and whether it runs at module scope. Undefined when it
 * is in an anonymous callback, whose caller is not visible here. */
function psProbe(text, file, analysis) {
  if (typeof text !== 'string' || file.endsWith('.py')) return undefined;
  const { inCode, atModuleScope } = sourceScopes(text, false);
  for (const match of text.matchAll(new RegExp(PROCESS_INSPECTION.source, 'gm'))) {
    const at = match.index + match[0].lastIndexOf('ps');
    if (inCode(at)) continue;
    let start = at;
    while (start > 0 && !inCode(start - 1)) start--;
    if (text[start] !== "'" && text[start] !== '"') continue;
    // A bare `'ps'` word is a probe only as the command a spawn/exec call runs;
    // `match[0].lastIndexOf('ps')` and other string arguments are not. A shell
    // string (`'ps -p 1'`) names its own command and stays a probe.
    if (/^['"`]\/?(?:bin\/)?ps['"`]$/.test(match[0]) && !execCommandLiteral(text, start)) continue;
    const moduleScope = atModuleScope(start);
    const chain = moduleScope ? [] : (analysis?.chainAt(start) ?? []);
    if (!moduleScope && !chain.length) return undefined;
    return { line: lineOf(text, at), moduleScope, chain };
  }
  return undefined;
}

/** The call spans (`name(... )`) of a pattern in code, with whether a test's
 * options skip it inside the verifier sandbox. */
function suiteCallSpans(text, pattern) {
  const { inCode } = sourceScopes(text, false);
  const codeOnly = (from, to) => {
    let out = '';
    for (let at = from; at < to; at++) out += inCode(at) ? text[at] : ' ';
    return out;
  };
  const spans = [];
  for (const match of text.matchAll(pattern)) {
    if (!inCode(match.index)) continue;
    const open = text.indexOf('(', match.index);
    let depth = 0;
    let end = text.length;
    for (let at = open; at < text.length; at++) {
      if (!inCode(at)) continue;
      if (text[at] === '(') depth++;
      else if (text[at] === ')' && !--depth) {
        end = at;
        break;
      }
    }
    const guarded = match.length > 2 && sandboxSkipGuard(text, match.index + match[0].length, end, inCode, codeOnly);
    spans.push({ start: match.index, end, guarded });
  }
  return spans;
}

const OBJECT_TEST_FUNCTION = /(?<![\w$.])(?:run|fn|test)\s*:\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;
const OBJECT_TEST_METHOD = /(?<![\w$.])(?:async\s+)?(?:run|fn|test)\s*\([^)]*\)\s*\{/;

/** The test cases written as object literals (`{ name: 'a', run: async () => {} }`),
 * for suites that export a list instead of calling test()/it(): each span is the
 * literal's braces. A `skip` option counts as a guard only when it tests the sandbox. */
function suiteObjectTests(text) {
  const { inCode } = sourceScopes(text, false);
  const found = new Map();
  for (const match of text.matchAll(/(?<![\w$.])name\s*:/g)) {
    if (!inCode(match.index)) continue;
    let depth = 0;
    let start = -1;
    for (let at = match.index - 1; at >= 0; at--) {
      if (!inCode(at)) continue;
      const c = text[at];
      if (')]}'.includes(c)) depth++;
      else if ('([{'.includes(c)) {
        if (depth) depth--;
        else {
          if (c === '{') start = at;
          break;
        }
      }
    }
    if (start < 0 || found.has(start)) continue;
    let end = -1;
    depth = 0;
    for (let at = start; at < text.length; at++) {
      if (!inCode(at)) continue;
      if ('([{'.includes(text[at])) depth++;
      else if (')]}'.includes(text[at]) && !--depth) {
        end = at;
        break;
      }
    }
    if (end < 0) continue;
    // The literal's own properties: nested braces, strings and comments blanked.
    let top = '';
    depth = 0;
    for (let at = start; at <= end; at++) {
      const c = inCode(at) ? text[at] : ' ';
      if ('([{'.includes(c)) {
        top += depth === 1 ? c : ' ';
        depth++;
      } else if (')]}'.includes(c)) {
        depth--;
        top += depth === 1 ? c : ' ';
      } else top += depth === 1 ? c : ' ';
    }
    if (!/(?<![\w$.])name\s*:/.test(top)) continue;
    if (!OBJECT_TEST_FUNCTION.test(top) && !OBJECT_TEST_METHOD.test(top)) continue;
    let guarded = false;
    const key = /(?<![\w$.])skip\s*:/.exec(top);
    if (key) {
      let expr = '';
      depth = 0;
      for (let i = key.index + key[0].length; i < top.length; i++) {
        const c = top[i];
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) depth--;
        else if (c === ',' && depth === 0) break;
        if (depth < 0) break;
        expr += c;
      }
      guarded = sandboxSkipExpr(expr);
    }
    found.set(start, { start, end, guarded });
  }
  const spans = [...found.values()];
  return spans
    .filter((span) => !spans.some((other) => other !== span && other.start < span.start && span.end < other.end))
    .sort((a, b) => a.start - b.start);
}

/** The local names a file binds through import, require or re-export clauses,
 * each mapped to the name the other module exports it under. */
function importBindings(text) {
  const bindings = new Map();
  if (typeof text !== 'string') return bindings;
  const { inCode } = sourceScopes(text, false);
  const ident = /^[A-Za-z_$][\w$]*$/;
  const named = (list, separator) => {
    for (const part of list.split(',')) {
      const [imported, local] = part
        .replace(/^\s*type\s+/, '')
        .split(separator)
        .map((word) => word.trim());
      if (ident.test(imported ?? '') && (local === undefined || ident.test(local))) bindings.set(local ?? imported, imported);
    }
  };
  for (const match of text.matchAll(/\bimport\s+([^'"();]+?)\s*from\s*['"]/g)) {
    if (!inCode(match.index)) continue;
    const braces = /\{([^}]*)\}/.exec(match[1]);
    if (braces) named(braces[1], /\s+as\s+/);
    const rest = match[1].replace(/\{[^}]*\}/, '');
    const space = /\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(rest);
    if (space) bindings.set(space[1], space[1]);
    const first = /^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(rest);
    if (first && first[1] !== 'type') bindings.set(first[1], first[1]);
  }
  for (const match of text.matchAll(/\bexport\s*(?:\{([^}]*)\}|\*\s*as\s+([A-Za-z_$][\w$]*))\s*from\s*['"]/g)) {
    if (!inCode(match.index)) continue;
    if (match[1] !== undefined) named(match[1], /\s+as\s+/);
    else bindings.set(match[2], match[2]);
  }
  for (const match of text.matchAll(/\b(?:const|let|var)\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?require\s*\(/g)) {
    if (!inCode(match.index)) continue;
    if (match[1].startsWith('{')) named(match[1].slice(1, -1), ':');
    else bindings.set(match[1], match[1]);
  }
  return bindings;
}

// Member names too common to say which definition a `.name(` call means.
const GENERIC_MEMBER_NAMES = new Set(
  'run start stop call apply bind then catch finally close open init setup main exec test each emit send read write next push get set has add delete map filter reduce forEach collect handle resolve reject end on once'.split(
    ' ',
  ),
);

const compileNamePattern = (value) => {
  try {
    const literal = /^\/([\s\S]*)\/([a-z]*)$/.exec(value);
    return literal ? new RegExp(literal[1], literal[2]) : new RegExp(value);
  } catch {
    return undefined;
  }
};
// The `-k` expression forms this module emits: `not a and not b`. Anything richer is not parsed.
const pytestSkippedNames = (expr) => {
  const terms = expr.trim().split(/\s+and\s+/);
  const names = terms.map((term) => /^not\s+(\S.*)$/.exec(term)?.[1]);
  return names.every(Boolean) ? names : undefined;
};
// The jest/vitest pattern this module emits: a negative lookahead around the escaped name.
const NEGATIVE_LOOKAHEAD = /^\^\(\?!\.\*([\s\S]*)\)\.\*\$$/;
/** The occurrences of flag names (`--flag=V` or `--flag V`) in a segment's words: value and its word index. */
function flagOccurrences(words, flags) {
  const found = [];
  for (const [index, word] of words.entries())
    for (const flag of flags) {
      if (word === flag && index + 1 < words.length) found.push({ value: words[index + 1], index: index + 1, inline: false });
      else if (word.startsWith(`${flag}=`)) found.push({ value: word.slice(flag.length + 1), index, inline: true });
    }
  return found.sort((a, b) => a.index - b.index);
}
/** Whether one runner segment's test-name filters already keep `testName` from running. */
function segmentExcludes(runner, words, testName) {
  if (runner === 'node-test') {
    const compiled = (flag) =>
      flagOccurrences(words, [flag])
        .map((occurrence) => compileNamePattern(occurrence.value))
        .filter(Boolean);
    const skips = compiled('--test-skip-pattern');
    const selects = compiled('--test-name-pattern');
    return skips.some((re) => re.test(testName)) || (selects.length > 0 && !selects.some((re) => re.test(testName)));
  }
  if (runner === 'pytest') {
    const last = flagOccurrences(words, ['-k']).at(-1);
    const names = last && pytestSkippedNames(last.value);
    return Boolean(names?.some((name) => testName.toLowerCase().includes(name.toLowerCase())));
  }
  if (runner === 'jest' || runner === 'vitest') {
    const last = flagOccurrences(words, runner === 'jest' ? ['--testNamePattern', '-t'] : ['-t']).at(-1);
    if (!last || !NEGATIVE_LOOKAHEAD.test(last.value)) return false;
    const re = compileNamePattern(last.value);
    return Boolean(re) && !re.test(testName);
  }
  return false;
}
/** Whether every test runner in testCommand already filters `testName` out (so it never runs). */
function testNameFilteredOut(text, testName) {
  const runners = commandSegments(text)
    .segments.map((words) => [segmentRunner(words), words])
    .filter(([runner]) => runner);
  return runners.length > 0 && runners.every(([runner, words]) => segmentExcludes(runner, words, testName));
}

/** A command that skips only the named test, or why this runner has no such filter.
 * Undefined when testCommand already excludes it. */
function testNameExclusionFor(text, testName) {
  const pattern = escapeRegExp(testName);
  const { segments, spans } = commandSegments(text);
  let excluded = false;
  for (const [index, words] of segments.entries()) {
    const runner = segmentRunner(words);
    if (!runner) continue;
    if (segmentExcludes(runner, words, testName)) {
      excluded = true;
      continue;
    }
    const end = spans[index].at(-1)?.[1] ?? text.length;
    const replaceWord = (word, replacement) => {
      const [from, to] = spans[index][word];
      return `${text.slice(0, from)}${replacement}${text.slice(to)}`;
    };
    if (runner === 'node-test') {
      const insert = spans[index][words.indexOf('--test')]?.[1];
      if (insert === undefined) continue;
      const skip = `--test-skip-pattern=${shellWord(pattern)}`;
      return { testName, command: `${text.slice(0, insert)} ${skip}${text.slice(insert)}` };
    }
    if (runner === 'pytest') {
      // A later -k replaces an earlier one, so extend an existing expression rather than add a second flag.
      const last = flagOccurrences(words, ['-k']).at(-1);
      if (last && !last.inline) return { testName, command: replaceWord(last.index, shellWord(`(${last.value}) and not ${testName}`)) };
      return { testName, command: `${text.slice(0, end)} -k ${shellWord(`not ${testName}`)}${text.slice(end)}` };
    }
    if (runner === 'jest' || runner === 'vitest') {
      const flags = runner === 'jest' ? ['--testNamePattern', '-t'] : ['-t'];
      const last = flagOccurrences(words, flags).at(-1);
      const existing = last ? NEGATIVE_LOOKAHEAD.exec(last.value)?.[1] : undefined;
      if (existing !== undefined && !last.inline)
        return { testName, command: replaceWord(last.index, shellWord(`^(?!.*(?:${existing}|${pattern})).*$`)) };
      const skip = shellWord(`^(?!.*${pattern}).*$`);
      const flag = runner === 'jest' ? `--testNamePattern=${skip}` : `-t ${skip}`;
      return { testName, command: `${text.slice(0, end)} ${flag}${text.slice(end)}` };
    }
  }
  return excluded ? undefined : { testName, reason: 'runner has no test-name filter' };
}

/** Rewrite one command text so it no longer runs `drop` (named test files). */
function narrowCommandText(text, words0, drop, argumentSuites = () => []) {
  const edits = [];
  const handled = new Set();
  for (const { words, spans, matched, script } of words0) {
    if (script) continue;
    const runner = segmentRunner(words);
    const scriptAt = launchedScriptIndex(words);
    const launcher = words.findIndex((word) => interpreter([word]));
    const exclusions = [];
    let named = 0,
      kept = 0,
      runnerFiles = 0,
      runnerDropped = 0;
    for (const [index, files] of matched.entries()) {
      // A runner script's file argument (a path or bare name) stands for the
      // suites it selects: the argument goes when every one of them is dropped.
      const selects =
        scriptAt >= 0 && index > scriptAt && !words[index].startsWith('-') && TEST_CODE.test(words[index])
          ? argumentSuites(posix.normalize(words[scriptAt]), words[index])
          : [];
      const tests = selects.length ? selects : [...files].filter((file) => TEST_CODE.test(file));
      if (!tests.length) continue;
      named++;
      if (scriptAt >= 0 && index > scriptAt) runnerFiles++;
      const dropped = tests.filter((file) => drop.has(file));
      if (!dropped.length) {
        kept++;
        continue;
      }
      if (selects.length && dropped.length === tests.length) {
        runnerDropped++;
        edits.push({ span: spans[index], text: '' });
      } else if (selects.length) {
        // Part of what the argument selects stays: leave it for the caller to explain.
        kept++;
        continue;
      } else if (tests.length === 1 && tests[0] === words[index].replace(/^\.\//, '')) {
        // A preload (`--import x.mjs`) would leave its option without a value.
        if (launcher >= 0 && (scriptAt < 0 || index < scriptAt) && VALUE_FLAGS.has(words[index - 1]))
          return {
            reason: `${words[index]} is loaded by ${words[index - 1]} for the whole command, not run as a test file; remove that option by hand if it must go`,
          };
        // The program a `node runner.js a.js` segment runs: without it the
        // interpreter would run its first argument, or nothing at all, so no
        // rewrite of this word is executable as the same command.
        if (index === scriptAt)
          return {
            reason:
              index + 1 < words.length
                ? `${words[index]} is the script this command runs and it is given arguments (${words.slice(index + 1, index + 3).join(' ')}${words.length > index + 3 ? ' …' : ''}); dropping it would run an argument as the program, so exclude the suites inside the runner instead`
                : `${words[index]} is the script this command runs; dropping it would leave ${posix.basename(words[Math.max(launcher, 0)])} with no program to run`,
          };
        if (scriptAt >= 0 && index > scriptAt) runnerDropped++;
        edits.push({ span: spans[index], text: '' });
      } else if (runner === 'node-test' && GLOB.test(words[index])) {
        const rest = tests.filter((file) => !drop.has(file));
        if (rest.length) kept++;
        edits.push({ span: spans[index], text: rest.map(shellWord).join(' ') });
      } else if (exclusion[runner]) {
        kept++;
        exclusions.push(...dropped.map(exclusion[runner]));
      } else {
        // Left as is: the files stay unhandled and the caller explains why.
        kept++;
        continue;
      }
      for (const file of dropped) handled.add(file);
    }
    if (named && !kept) return { reason: 'every test file the command names would be dropped' };
    if (runnerFiles && runnerDropped === runnerFiles)
      return {
        reason: `${words[scriptAt]} would get none of its test-file arguments and could then run every suite it loads; drop the suites by hand`,
      };
    if (exclusions.length) edits.push({ span: [spans.at(-1)[1], spans.at(-1)[1]], text: ` ${exclusions.join(' ')}` });
  }
  let command = text;
  for (const { span, text: replacement } of edits.sort((a, b) => b.span[0] - a.span[0]))
    command = command.slice(0, span[0]) + replacement + command.slice(span[1]);
  return { command: command.replace(/[ \t]{2,}/g, ' ').trim(), handled };
}

/**
 * A testCommand that no longer runs `files` (verifier-failure or blocking files,
 * test files or helpers they import), or the reason none can be given. Advisory:
 * the primary reviews it before using it. Handles literal file operands, quoted
 * globs under node --test, pytest/vitest/jest exclusion flags, and a package
 * script whose body is a plain `node` command (inlined, since it needs no
 * node_modules/.bin on PATH).
 */
export function narrowTestCommand({ repoPath, testCommand, denyRead = [], files = [] }) {
  if (!testCommand || !files.length) return undefined;
  const scan = scanVerifier({ repoPath, testCommand, denyRead });
  const drop = new Set();
  for (const file of files) {
    // A suite a runner script's file argument selects (or a helper only those
    // suites import) is dropped as that suite, never as the runner.
    const bySuite = scan.named.has(file) ? [] : [...scan.runnerPaths].flatMap((runner) => scan.selectedSuitesFor(runner, file));
    for (const test of bySuite.length ? bySuite : scan.named.has(file) ? [file] : scan.testFilesFor(file)) drop.add(test);
  }
  if (!drop.size)
    return {
      reason: files.some((file) => scan.result.resolvedFiles.includes(file))
        ? 'the testCommand loads these files from inline code or a runner, not as file operands'
        : 'the files are not reached by this testCommand',
      drop: [],
    };
  const dropList = [...drop].sort().slice(0, 24);
  const chosen = scan.envSelections.find((selection) => dropList.some((file) => selection.files.has(file)));
  if (chosen)
    return {
      reason: `${chosen.runner} selects these suites through ${chosen.variable}; remove their names from it`,
      drop: dropList,
    };
  const direct = narrowCommandText(testCommand, scan.words, drop, scan.argumentSuites);
  if (direct.reason) return { reason: direct.reason, drop: dropList };
  let command = direct.command;
  const left = [...drop].filter((file) => !direct.handled.has(file));
  if (left.length) {
    const scripts = scan.words.filter((entry) => entry.script);
    if (scripts.length !== 1 || scan.words.length !== 1)
      return { reason: 'the files run through a package script or runner whose file list cannot be narrowed here', drop: dropList };
    let body;
    try {
      body = JSON.parse(scan.read('package.json')).scripts?.[scripts[0].script];
    } catch {}
    const inner = typeof body === 'string' ? scanVerifier({ repoPath, testCommand: body, denyRead }) : undefined;
    const runner = inner?.words.length === 1 ? segmentRunner(inner.words[0].words) : undefined;
    if (runner === 'node-test') {
      const narrowed = narrowCommandText(body, inner.words, drop);
      if (narrowed.reason) return { reason: narrowed.reason, drop: dropList };
      if (left.some((file) => !narrowed.handled.has(file)))
        return { reason: `package script "${scripts[0].script}" names these files through a directory`, drop: dropList };
      command = narrowed.command;
    } else if (exclusion[runner]) {
      const separator = posix.basename(scripts[0].words[0]) === 'npm' ? ' --' : '';
      command = `${testCommand.trim()}${separator} ${left.map(exclusion[runner]).join(' ')}`;
    } else
      return { reason: `package script "${scripts[0].script}" runs a command whose file list cannot be narrowed here`, drop: dropList };
  }
  return command && command !== testCommand.trim() ? { command, drop: dropList } : { reason: 'the command did not change', drop: dropList };
}

const BLOCKING_ADVICE = {
  'system-temp-write': 'the verifier can write only its per-run TMPDIR; create it under os.tmpdir() / tempfile without dir=',
  'temp-outside-scope':
    'the verifier can write only ownedPaths, extraWritable and its per-run TMPDIR; create it under os.tmpdir(), or declare it in extraWritable (never integrated)',
  'loopback-listen':
    'the verifier sandbox denies bind unless verifier.allowLoopback is enabled, so the run is certain to end VERIFY_ENV_FAILED (loopback-denied); drop the suite from testCommand and run it in the primary, enable verifier.allowLoopback, or pass acceptVerifierBlockers: true',
  'process-inspection-suite':
    'drop the suite from testCommand and run it in the primary checkout, or pass acceptVerifierBlockers: true to start anyway',
  'process-inspection-tests':
    'drop the suite from testCommand and run it in the primary checkout, or pass acceptVerifierBlockers: true to start anyway',
  'export-only-suite':
    "run the suite through the project's test runner instead of executing the file, or pass acceptVerifierBlockers: true to start anyway",
};
/** The fix for owned temp-outside-scope blockers with a literal glob: declare it, or apply-then-verify in scratch. */
export function computeMustRunFix(blocking, testCommand) {
  const globs = [
    ...new Set(
      (Array.isArray(blocking) ? blocking : [])
        .filter((f) => f?.code === 'temp-outside-scope' && f.mustRun === true && typeof f.extraWritable === 'string' && f.extraWritable)
        .map((f) => f.extraWritable),
    ),
  ]
    .sort()
    .slice(0, 8);
  if (!globs.length) return undefined;
  const command = typeof testCommand === 'string' && testCommand.trim() && testCommand.length <= 300 ? testCommand : undefined;
  return { extraWritable: globs, ...(command ? { applyThenVerify: command } : {}), applyThenVerifyIn: 'scratch' };
}

const MUST_RUN_TOLERATE_NAMES = 50;
const MUST_RUN_TOLERATE_NAME_CHARS = 500;
const MUST_RUN_TOLERATE_COMMAND_CHARS = 1000;
/**
 * The applyThenVerify + applyThenVerifyTolerate pair for owned system-temp-write
 * blockers on a custom runner with no per-test filter, with names as the
 * testOutput failureLine template reports them. Undefined on any doubt.
 */
export function computeMustRunTolerate(value, testCommand, failureLine) {
  const blocking = Array.isArray(value?.blocking) ? value.blocking : [];
  if (!blocking.length || !blocking.some((f) => f?.code === 'system-temp-write' && f.mustRun === true)) return undefined;
  if (!value.customRunner || value.testNameExclusion?.command) return undefined;
  if (typeof failureLine !== 'string' || !failureLine) return undefined;
  if (typeof testCommand !== 'string' || !testCommand.trim() || testCommand.length > MUST_RUN_TOLERATE_COMMAND_CHARS) return undefined;
  const withFile = failureLine.includes('{file}');
  const names = [];
  for (const finding of blocking) {
    if (finding?.mustRun !== true || typeof finding.testName !== 'string' || !finding.testName || finding.testName.includes('${'))
      return undefined;
    const files = withFile ? (finding.testFiles?.length ? finding.testFiles : [finding.path]) : [undefined];
    for (const file of files) {
      if (withFile && typeof file !== 'string') return undefined;
      const name = withFile ? `${posix.basename(file)} :: ${finding.testName}` : finding.testName;
      if (name.length > MUST_RUN_TOLERATE_NAME_CHARS) return undefined;
      if (!names.includes(name)) names.push(name);
    }
  }
  if (!names.length || names.length > MUST_RUN_TOLERATE_NAMES) return undefined;
  return { applyThenVerify: testCommand, applyThenVerifyTolerate: names };
}

function mustRunTolerateLine(value) {
  const fix = value?.mustRunTolerate;
  if (!fix || typeof fix.applyThenVerify !== 'string' || !Array.isArray(fix.applyThenVerifyTolerate) || !fix.applyThenVerifyTolerate.length)
    return undefined;
  const names = JSON.stringify(fix.applyThenVerifyTolerate);
  const accepted = value.blockersAccepted ? 'this accepted run will end VERIFY_ENV_FAILED in standard mode' : 'the start was refused';
  return `verifier fix: ${accepted}; no .offload.json edit is needed. Either (1) start with verifierMode "baseline-diff", so the pre-existing /tmp failures are compared with the start snapshot and the job can end DONE_VERIFIED; or (2) keep standard mode with acceptVerifierBlockers and, after reviewing the diff, call offload_apply with applyThenVerify \`${fix.applyThenVerify}\` and applyThenVerifyTolerate ${names} (ends DONE_UNVERIFIED; only if the diff leaves those tests unchanged)`;
}

/** The stored mustRunFix, or one derived from the stored blocking list (without a command). */
export function mustRunFixOf(value) {
  const stored = value?.mustRunFix;
  if (stored && Array.isArray(stored.extraWritable) && stored.extraWritable.length) return stored;
  return computeMustRunFix(value?.blocking);
}

function mustRunFixLine(value) {
  const fix = mustRunFixOf(value);
  if (!fix) return undefined;
  const globs = JSON.stringify(fix.extraWritable);
  const apply = fix.applyThenVerify ? `applyThenVerify \`${fix.applyThenVerify}\`` : 'applyThenVerify <your check>';
  const lead = value.blockersAccepted
    ? `verifier fix: this accepted run will end VERIFY_ENV_FAILED unless extraWritable ${globs} is declared (writable to the worker and verifier, never integrated; it must stay disjoint from ownedPaths and other jobs' scopes)`
    : `verifier fix: re-start with extraWritable ${globs} (writable to the worker and verifier, never integrated; it must stay disjoint from ownedPaths and other jobs' scopes)`;
  return `${lead}, or keep the suite running and, after reviewing the diff, call offload_apply with ${apply} and applyThenVerifyIn "scratch"`;
}

/** Why a blocker inside the job's own suite cannot be dropped from testCommand,
 * and the command that skips only the test it fails in. */
function mustRunAdvice(value, finding) {
  const head = "this suite is in ownedPaths and must run, so dropping it from testCommand would drop the job's own test";
  const skip = value?.testNameExclusion;
  if (!finding.testName || !skip || skip.testName !== finding.testName) return head;
  if (skip.command) return `${head}; skip only the failing test "${finding.testName}": \`${skip.command}\``;
  const toleratedNames = Array.isArray(value?.mustRunTolerate?.applyThenVerifyTolerate)
    ? JSON.stringify(value.mustRunTolerate.applyThenVerifyTolerate)
    : `[${JSON.stringify(finding.testName)}] (as the runner prints it, prefixed with the suite file when its failure line has a file)`;
  return `${head}; no per-test filter for this runner: ${
    value?.customRunner && !hasTemplates(value)
      ? `verifierMode "baseline-diff" cannot parse a custom runner without testOutput templates, so plan to apply with offload_apply + applyThenVerifyTolerate ${toleratedNames} / verifiedBy`
      : `start with verifierMode "baseline-diff" (the start snapshot shares the failure, so it is tolerated), or plan to apply with offload_apply + applyThenVerifyTolerate ${toleratedNames} / verifiedBy`
  }; acceptVerifierBlockers alone only pays for a run that will end VERIFY_ENV_FAILED`;
}
/** One line per blocking finding: file:line, the resolved target and the fix. */
function verifierBlockingLines(value, { limit = MAX_FINDINGS } = {}) {
  if (!Array.isArray(value?.blocking)) return [];
  const shown = value.blocking.filter((finding) => BLOCKING_ADVICE[finding?.code] && typeof finding.path === 'string');
  const describe = (finding) => {
    const place = `${finding.path}${Number.isInteger(finding.line) ? `:${finding.line}` : ''}`;
    const runBy = finding.testFiles?.length ? `; run by ${finding.testFiles.join(', ')}` : '';
    if (finding.code === 'export-only-suite')
      return `verifier blocker: testCommand runs ${finding.suite} directly, but it only exports its ${finding.tests} test(s) as objects and runs none, so the verifier would pass with no test run — ${
        finding.command ? `run it through the project runner: \`${finding.command}\`` : "run it through the project's test runner instead"
      }`;
    if (finding.code === 'process-inspection-tests') {
      const fix = finding.mustRun
        ? 'this suite is in ownedPaths, so omit testCommand (or drop the suite from it) and verify it in the primary with offload_apply verifiedBy, because applyThenVerify runs under the same sandbox and cannot pass either'
        : BLOCKING_ADVICE['process-inspection-suite'];
      return `verifier blocker: ${finding.path}: ${finding.tests} of ${finding.of} test(s) reach the ps process-identity probe at ${finding.probe}:${finding.probeLine}; the verifier sandbox denies exec of /bin/ps (spawn EPERM), so those tests are certain to fail there — ${fix}`;
    }
    if (finding.code === 'process-inspection-suite') {
      const fix = finding.mustRun
        ? 'this suite is in ownedPaths, so omit testCommand (or drop the suite from it) and verify it in the primary with offload_apply verifiedBy, because applyThenVerify runs under the same sandbox and cannot pass either'
        : BLOCKING_ADVICE[finding.code];
      return `verifier blocker: ${finding.path}: this suite cannot pass in the verifier: every one of its ${finding.tests} test(s) reaches the ps process-inspection probe at ${finding.probe}:${finding.probeLine}, and the verifier sandbox denies exec of /bin/ps (spawn EPERM) — ${fix}`;
    }
    // A file testCommand must run cannot be dropped, so say so before the fix.
    const advice = finding.mustRun ? `${mustRunAdvice(value, finding)} | ${BLOCKING_ADVICE[finding.code]}` : BLOCKING_ADVICE[finding.code];
    // A listener finding has no write target, only the line that opens it.
    if (finding.code === 'loopback-listen')
      return `verifier blocker: ${place}: opens a TCP listener (createServer / server.listen)${runBy} — ${advice}`;
    return `verifier blocker: ${place}: ${finding.call || 'write'} ${finding.target} — ${advice}${finding.extraWritable ? ` (extraWritable: "${finding.extraWritable}")` : ''}${runBy}`;
  };
  const unknown = shown.filter((finding) => finding.scopeUnknown === true);
  if (unknown.length) {
    const certain = shown.filter((finding) => finding.scopeUnknown !== true);
    const group = (list, header) => [
      ...(list.length ? [header] : []),
      ...list.slice(0, limit).map(describe),
      ...(list.length > limit ? [`verifier blocker: ${list.length - limit} more (detail "full" lists them)`] : []),
    ];
    return [
      ...group(certain, `verifier blockers: ${certain.length} certain, run by the suites it was given:`),
      ...group(
        unknown,
        `verifier blockers: ${unknown.length} of unknown scope (the runner's scope could not be determined, so the selected suites may or may not reach them):`,
      ),
    ];
  }
  const lines = shown.slice(0, limit).map(describe);
  return shown.length > lines.length
    ? [...lines, `verifier blocker: ${shown.length - lines.length} more (detail "full" lists them)`]
    : lines;
}
/** Writes in suites a file-filtered runner was not given: reported, never refused. */
function verifierAdvisoryLines(value, { limit = MAX_FINDINGS } = {}) {
  if (!Array.isArray(value?.advisory)) return [];
  const total = Number.isInteger(value.advisoryCount) ? value.advisoryCount : value.advisory.length;
  const placed = value.advisory.filter((finding) => typeof finding?.path === 'string');
  // Findings a test-name filter or a sandbox skip guard keeps from running are not runner-scoped ones.
  const unrun = placed.filter((finding) => finding.skippedBy);
  const scoped = placed.filter((finding) => !finding.skippedBy);
  const lines = [];
  const files = [...new Set(scoped.map((finding) => finding.path))];
  if (files.length) {
    const runner = scoped[0].runner;
    lines.push(
      `verifier advisory: ${total - unrun.length} denied finding(s) in ${files.length === 1 ? files[0] : `${files.length} suites (${files.slice(0, limit).join(', ')}${files.length > limit ? ', …' : ''})`}, which ${runner || 'the runner'} imports but was not given as an argument; not refused (they fail the run only if the runner ignores its file arguments)`,
    );
  }
  for (const finding of unrun.slice(0, limit)) {
    const place = `${finding.path}${Number.isInteger(finding.line) ? `:${finding.line}` : ''}`;
    lines.push(
      finding.skippedBy === 'sandbox-guard'
        ? `verifier advisory: ${place}: the test${finding.testName ? ` "${finding.testName}"` : ''} is skipped inside the verifier sandbox (sandbox-exec cannot nest); not refused`
        : `verifier advisory: ${place}: the test${finding.testName ? ` "${finding.testName}"` : ''} is excluded by a test-name filter already in testCommand; not refused`,
    );
  }
  return lines;
}
/** Writes whose target the scan could not place: reported, never refused. */
function verifierUncertainLines(value, { limit = MAX_FINDINGS } = {}) {
  if (!Array.isArray(value?.uncertain)) return [];
  const shown = value.uncertain.filter((finding) => typeof finding?.path === 'string');
  const total = Number.isInteger(value.uncertainCount) ? value.uncertainCount : shown.length;
  const lines = shown
    .slice(0, limit)
    .map(
      (finding) =>
        `verifier uncertain: ${finding.path}${Number.isInteger(finding.line) ? `:${finding.line}` : ''}: ${finding.call || 'write'} target ${finding.target} is not statically known; not refused (it may not be a path at all, and the sandbox denies it only if it lands outside the write scope)${finding.testFiles?.length ? `; run by ${finding.testFiles.join(', ')}` : ''}`,
    );
  return total > lines.length ? [...lines, `verifier uncertain: ${total - lines.length} more (detail "full" lists them)`] : lines;
}
/** Why a runner's file arguments could not limit the findings. */
const verifierScopeLines = (value) => [
  ...(Array.isArray(value?.unscannedSuites) ? value.unscannedSuites : [])
    .filter((gap) => typeof gap?.runner === 'string' && Array.isArray(gap.suites) && gap.suites.length)
    .map(
      (gap) =>
        `verifier scope: ${gap.runner} selects suites through ${gap.variable}; NOT scanned: ${gap.suites.join(', ')} (no suite file was found, or the scan limits left it unread), so check it for sandbox-denied writes before spending`,
    ),
  ...(Array.isArray(value?.scopeUnavailable) ? value.scopeUnavailable : [])
    .filter((gap) => typeof gap?.runner === 'string' && Number.isInteger(gap.unreadFiles))
    .map(
      (gap) =>
        `verifier scope: the suites ${gap.runner} was given reach ${gap.unreadFiles} file(s) past the scan limits, so findings could not be limited to those suites`,
    ),
  ...(Array.isArray(value?.missingArguments) ? value.missingArguments : [])
    .filter((gap) => typeof gap?.runner === 'string' && Array.isArray(gap.files) && gap.files.length)
    .map((gap) =>
      gap.scoped
        ? `verifier scope: ${gap.runner} was given ${gap.files.join(', ')}, which do not exist in the start snapshot and are not in ownedPaths; findings were scoped to the other arguments`
        : `verifier scope: ${gap.runner} was given ${gap.files.join(', ')}, which do not exist in the start snapshot and are not in ownedPaths, so no suite was selected and every suite it imports was scanned; if the worker creates them, the blockers in suites it was not given will not run, so add them to ownedPaths or pass acceptVerifierBlockers: true`,
    ),
];
const narrowingLine = (value) =>
  value?.suggestedTestCommand && !(value.drop ?? []).length
    ? `verifier suggestion: run the project runner instead: \`${value.suggestedTestCommand}\` (static rewrite; review before use)`
    : value?.suggestedTestCommand
      ? `verifier suggestion: drop ${(value.drop ?? []).join(', ')} from testCommand: \`${value.suggestedTestCommand}\` (static rewrite; review before use)`
      : value?.narrowing
        ? `verifier suggestion: drop ${(value.drop ?? []).join(', ') || 'the files above'} from testCommand by hand (${value.narrowing})`
        : undefined;

// baseline-diff can name a custom runner's failures with repository or inferred testOutput templates.
const hasTemplates = (value) => Boolean(value?.repoTestOutput || value?.testOutputSuggestion);

/** The narrowest alternative when a custom runner blocks and baseline-diff cannot parse it. */
function customRunnerAlternative(value) {
  if (value?.suggestedTestCommand)
    return 'start with the verifier suggestion above (the narrowed testCommand), which drops the blocked suites';
  const scopes = (Array.isArray(value?.scoped) ? value.scoped : []).filter((entry) => Array.isArray(entry?.files) && entry.files.length);
  const scope = scopes.find((entry) => entry.runner === value.customRunner) ?? scopes[0];
  if (scope)
    return `run only the suites it was given (${scope.files.slice(0, 8).join(', ')}) with ${value.customRunner} and drop the blocked suites from testCommand`;
  return `omit testCommand (the job ends DONE_UNVERIFIED) and, after review, verify with offload_apply applyThenVerify running the job's own suites directly (e.g. \`node --test <the job's test files>\`); applyThenVerifyIn "scratch" still denies /tmp`;
}

/** Whether every blocker in an owned suite is a suite-wide ps probe, which no
 * per-test filter or kept testCommand can make pass. */
const psSuitesOnly = (value) =>
  Array.isArray(value?.blocking) &&
  value.blocking.some((finding) => finding?.mustRun) &&
  value.blocking.every(
    (finding) => !finding?.mustRun || finding.code === 'process-inspection-suite' || finding.code === 'process-inspection-tests',
  );

/** The start-time suggestion line for a runner whose source revealed testOutput templates, or undefined. */
function testOutputSuggestionLine(value) {
  const suggestion = value?.testOutputSuggestion;
  if (
    !suggestion ||
    typeof suggestion !== 'object' ||
    typeof suggestion.failureLine !== 'string' ||
    typeof suggestion.summaryLine !== 'string'
  )
    return undefined;
  if (!suggestion.failureLine || !suggestion.summaryLine) return undefined;
  const failureLine = JSON.stringify(suggestion.failureLine.slice(0, 200));
  const summaryLine = JSON.stringify(suggestion.summaryLine.slice(0, 200));
  if (suggestion.applied === true)
    return `verifier preflight: ${value.customRunner || 'the custom runner'} prints output Offload cannot parse and .offload.json sets no testOutput; verifierMode "baseline-diff" applied testOutput templates inferred from the runner source to both verifier runs: failureLine ${failureLine}, summaryLine ${summaryLine} (add them as "testOutput" to .offload.json to make them explicit)`;
  return `verifier preflight: ${value.customRunner || 'the custom runner'} prints output Offload cannot parse and .offload.json sets no testOutput; the templates failureLine ${failureLine}, summaryLine ${summaryLine} were inferred from the runner source; verifierMode "baseline-diff" and applyThenVerifyTolerate use them with no .offload.json edit needed (adding them as "testOutput" only makes them explicit)`;
}

/** The refusal for a baseline-diff start whose comparison would end INCONCLUSIVE (unparseable-output). */
export function baselineUnparseableMessage(runner) {
  return `verifier preflight refused the start: verifierMode "baseline-diff" with the custom runner ${runner} would end INCONCLUSIVE (unparseable-output): its output is not a format Offload parses, .offload.json sets no testOutput and no templates could be inferred from its source. Add "testOutput" (failureLine, summaryLine) to .offload.json, use the standard verifier mode, or pass acceptVerifierBlockers: true to start anyway (useful when the start snapshot passes, since the exit status then suffices).`;
}

/** The refusal `offload_start` raises for blocking findings, before any job exists. */
export function verifierBlockingMessage(value) {
  const blocking = Array.isArray(value?.blocking) ? value.blocking : [];
  const exportOnly = blocking.some((finding) => finding?.code === 'export-only-suite');
  const exportOnlyAlone = exportOnly && blocking.every((finding) => finding?.code === 'export-only-suite');
  const noTest = 'A testCommand that runs only export-only test files executes no test, so a pass would prove nothing.';
  const unknownCount = blocking.filter((finding) => finding?.scopeUnknown === true).length;
  const unknownAdvice = unknownCount
    ? unknownCount === blocking.length
      ? 'All blockers are of unknown scope: pass acceptUnknownScopeBlockers: true to start anyway (acceptVerifierBlockers: true also accepts them).'
      : 'Fix or narrow the certain blockers listed first; after that acceptUnknownScopeBlockers: true covers the unknown-scope ones (acceptVerifierBlockers: true accepts both, and is the only flag that accepts the certain ones).'
    : undefined;
  const body = [
    mustRunFixLine(value),
    mustRunTolerateLine(value),
    exportOnlyAlone
      ? `verifier preflight refused the start: ${noTest}`
      : unknownCount && unknownCount === blocking.length
        ? 'verifier preflight refused the start: the testCommand runner imports writes the verifier sandbox would deny, but it is unknown whether the suites it was given run them; if they do, the job ends VERIFY_ENV_FAILED after spending its budget.'
        : 'verifier preflight refused the start: the testCommand runs writes the verifier sandbox is certain to deny, so the job would end VERIFY_ENV_FAILED after spending its budget.',
    exportOnly && !exportOnlyAlone ? noTest : undefined,
    blocking.some((finding) => finding?.code === 'process-inspection-suite')
      ? 'A suite that reaches a ps probe in every test cannot pass in the verifier.'
      : undefined,
    blocking.some((finding) => finding?.code === 'process-inspection-tests')
      ? 'A suite whose tests reach a ps probe fails in the verifier whatever the change does.'
      : undefined,
    ...verifierBlockingLines(value, { limit: COMPACT_FINDINGS }),
    ...verifierScopeLines(value),
    ...(Number.isInteger(value?.mustRunBlockers) && value.mustRunBlockers && !psSuitesOnly(value)
      ? [
          `verifier preflight: ${value.mustRunBlockers} blocker(s) are in files the job owns (ownedPaths), so testCommand must keep running them${
            value.testNameExclusion?.command
              ? `; skip only the failing test: \`${value.testNameExclusion.command}\``
              : value.testNameExclusion
                ? value.customRunner && !hasTemplates(value)
                  ? '; no per-test filter for this runner: apply with applyThenVerifyTolerate / verifiedBy (baseline-diff cannot parse a custom runner without testOutput templates)'
                  : '; no per-test filter for this runner: start with verifierMode "baseline-diff", or apply with applyThenVerifyTolerate / verifiedBy'
                : ''
          }`,
        ]
      : []),
    narrowingLine(value),
    value?.customRunner
      ? `verifier preflight: ${value.customRunner} is a custom runner; ${
          hasTemplates(value)
            ? `verifierMode "baseline-diff" can compare it using ${value.repoTestOutput ? 'the .offload.json testOutput' : 'templates inferred from the runner source'}; otherwise `
            : 'baseline-diff can compare only node:test/TAP/jest/vitest/pytest/go/cargo output, so verifierMode "baseline-diff" is not an alternative here; '
        }${customRunnerAlternative(value)}`
      : undefined,
    testOutputSuggestionLine(value),
    value?.mustRunBlockers && psSuitesOnly(value)
      ? 'The blocked suites are in ownedPaths and fail in every test: omit testCommand (or drop them from it) and verify them in the primary with offload_apply verifiedBy, since applyThenVerify runs under the same sandbox.'
      : value?.mustRunBlockers
        ? 'Fix the tests, or skip only the listed test name: the suites in ownedPaths must keep running, so dropping them from testCommand is not an option, and acceptVerifierBlockers alone only pays for a run that will end VERIFY_ENV_FAILED.'
        : blocking.some((finding) => value.runnerScripts?.includes(finding?.path))
          ? 'Fix the listed writes, declare the listed extraWritable glob, or pass acceptVerifierBlockers: true to start anyway; keep the runner script in testCommand, or no test runs.'
          : 'Fix the tests, declare the listed extraWritable glob, drop the files from testCommand (and check them in the primary), or pass acceptVerifierBlockers: true to start anyway.',
  ].filter(Boolean);
  // MCP error text drops control characters, so newlines would run lines together.
  if (!unknownCount) return body.join(' | ').slice(0, 3_000);
  // Certain blockers come first and the acceptance advice is kept whole under the cap.
  const advised = body.slice(0, -1);
  const tail = ` | ${unknownAdvice}`;
  return `${advised.join(' | ').slice(0, 3_000 - tail.length)}${tail}`;
}

/** Report lines for a stored preflight; `lean` (the compact report) names at most three of each kind. */
export function verifierPreflightLines(value, { lean = false } = {}) {
  if (!value || !Array.isArray(value.warnings)) return [];
  const limit = lean ? COMPACT_FINDINGS : MAX_FINDINGS;
  const advice = {
    'python-bytecode-write':
      'py_compile/compileall write __pycache__/*.pyc beside the source, which the verifier sandbox denies (EPERM, VERIFY_ENV_FAILED); use a non-writing parse check such as python -c "import ast,sys; [ast.parse(open(p).read(), p) for p in sys.argv[1:]]" <files>, or set PYTHONPYCACHEPREFIX to a path under $TMPDIR',
    'native-import':
      'native Python imports may crash inside the verifier sandbox even with an accepted interpreter declaration; probe the dependencies with health verifierInterpreter + verifierImports before spending, and compare failures in the primary',
    'system-temp': 'hard-coded system temp path may fail with EPERM; use TMPDIR / os.tmpdir() / tempfile',
    'child-process': 'child-process use may fail with spawn EPERM under verifier restrictions; check in the primary before spending',
    'loopback-listen':
      'test opens a TCP listener (server.listen / createServer); the verifier sandbox denies bind unless verifier.allowLoopback is enabled, and the EPERM can abort Node before any assertion runs; narrow testCommand to exclude these files and check them in the primary before spending',
    'process-inspection':
      'ps / process identity inspection may be denied even when exec is permitted; use an injectable identity probe or verify in the primary',
    'vite-config-loader':
      "vite build bundles the config into node_modules/.vite-temp by default, and the job's node_modules is linked read-only, so the verifier fails with EPERM (VERIFY_ENV_FAILED); add --configLoader runner (Vite 6.1+) to the vite build command or package script",
  };
  return [
    mustRunFixLine(value),
    mustRunTolerateLine(value),
    `verifier preflight: ${value.scannedFiles ?? 0} file(s) scanned; static advisory${value.limited ? ' (incomplete)' : ''}, not a sandbox test${value.blockersAccepted ? (value.acceptedScope === 'unknown' ? '; unknown-scope blocking findings accepted by the caller' : '; blocking findings accepted by the caller') : ''}`,
    ...verifierBlockingLines(value, { limit }),
    ...verifierAdvisoryLines(value, { limit }),
    ...verifierUncertainLines(value, { limit }),
    ...verifierScopeLines(value),
    ...(value.previousFailures ?? []).map((failure) =>
      failure.runnerOnly
        ? `verifier session warning: ${failure.jobId} (${failure.kind}): the output named only ${failure.runnerOnly.join(', ')}, which testCommand runs, so keep it; find the failing suite and check it in the primary`
        : failure.inCommand?.length === 0 && failure.files?.length
          ? `verifier session note: ${failure.jobId} (${failure.kind}): ${failure.files.join(', ')} no longer run by this testCommand`
          : failure.cause && !(failure.inCommand ?? failure.files ?? []).length
            ? `verifier session warning: ${failure.jobId} (${failure.kind}): Python interpreter failed at startup (${
                failure.cause === 'random-device-denied' ? 'random device denied' : 'interpreter not readable'
              }), not a test file; ${
                failure.cause === 'random-device-denied'
                  ? 'set PYTHONHASHSEED=0 in testCommand or declare verifierInterpreter'
                  : 'declare verifierInterpreter and call it by absolute path'
              }`
            : `verifier session warning: ${failure.jobId} (${failure.kind}): ${(failure.inCommand ?? failure.files).join(', ') || 'offending files unknown'}; exclude these files from testCommand and check them in the primary before spending again`,
    ),
    narrowingLine(value),
    testOutputSuggestionLine(value),
    typeof value.baselineDiffNote === 'string' ? `verifier warning: ${value.baselineDiffNote}` : undefined,
    ...(Number.isInteger(value.mustRunBlockers) && value.mustRunBlockers && !psSuitesOnly(value)
      ? [
          `verifier preflight: ${value.mustRunBlockers} blocker(s) are in files the job owns (ownedPaths), so testCommand must keep running them${
            value.testNameExclusion?.testName ? `; the failing test is "${value.testNameExclusion.testName}"` : ''
          }`,
        ]
      : []),
    ...(value.testNameExclusion?.testName
      ? [
          value.testNameExclusion.command
            ? `verifier exclusion: skip only "${value.testNameExclusion.testName}": \`${value.testNameExclusion.command}\` (static rewrite; review before use)`
            : `verifier exclusion: no per-test filter for this runner to skip "${value.testNameExclusion.testName}"; ${
                value.customRunner && !hasTemplates(value)
                  ? 'baseline-diff cannot parse a custom runner without testOutput templates, so plan to apply with applyThenVerifyTolerate'
                  : 'start with verifierMode "baseline-diff" or plan to apply with applyThenVerifyTolerate'
              } [${JSON.stringify(value.testNameExclusion.testName)}] / verifiedBy`,
        ]
      : []),
    ...value.warnings
      .filter((w) => (advice[w?.code] || w?.code === 'process-inspection-tests') && typeof w.path === 'string')
      .slice(0, limit)
      .map((w) =>
        w.code === 'process-inspection-tests'
          ? `verifier warning: ${w.path}: ${w.tests} of ${w.of} test(s) reach the ps process-identity probe at ${w.probe}:${w.probeLine}; the verifier sandbox denies exec of /bin/ps (spawn EPERM), so those tests will fail there — drop the suite from testCommand and run it in the primary`
          : `verifier warning: ${w.path}: ${advice[w.code]}${w.unreached ? ' (not refused: no suite calls the function that opens it)' : ''}${w.testFiles?.length ? `; reached by ${w.testFiles.join(', ')}` : ''}`,
      ),
    lean && value.warnings.length > limit && `verifier warning: ${value.warnings.length - limit} more (detail "full" lists them)`,
  ].filter(Boolean);
}

const findingView = ({
  code,
  path,
  line,
  call,
  target,
  extraWritable,
  runner,
  mustRun,
  testName,
  skippedBy,
  probe,
  probeLine,
  tests,
  of,
  suite,
  command,
  scopeUnknown,
}) => ({
  code,
  path,
  ...(scopeUnknown === true ? { scopeUnknown: true } : {}),
  ...(typeof suite === 'string' ? { suite } : {}),
  ...(typeof probe === 'string' ? { probe } : {}),
  ...(Number.isInteger(probeLine) ? { probeLine } : {}),
  ...(Number.isInteger(tests) ? { tests } : {}),
  ...(Number.isInteger(of) ? { of } : {}),
  ...(typeof command === 'string' ? { command } : {}),
  ...(Number.isInteger(line) ? { line } : {}),
  ...(call ? { call } : {}),
  ...(target ? { target } : {}),
  ...(extraWritable ? { extraWritable } : {}),
  ...(runner ? { runner } : {}),
  ...(mustRun ? { mustRun: true } : {}),
  ...(testName ? { testName } : {}),
  ...(skippedBy ? { skippedBy } : {}),
});
/**
 * The preflight as start, cancel, wait and job responses carry it by default:
 * counts and the first three findings (blocking, then advisory, then
 * warnings). The stored record and detail "full" keep every list.
 */
export function compactVerifierPreflight(value) {
  if (!value || typeof value !== 'object') return value;
  const list = (key) => (Array.isArray(value[key]) ? value[key] : []);
  const advisoryCount = Number.isInteger(value.advisoryCount) ? value.advisoryCount : list('advisory').length;
  const findings = [
    ...list('blocking').map((finding) => ({ severity: 'blocking', ...findingView(finding) })),
    ...list('advisory').map((finding) => ({ severity: 'advisory', ...findingView(finding) })),
    ...list('uncertain').map((finding) => ({ severity: 'uncertain', ...findingView(finding) })),
    ...list('warnings').map(({ code, path, testFiles, unreached, probe, probeLine, tests, of }) => ({
      severity: 'warning',
      code,
      path,
      ...(code === 'process-inspection-tests' ? { probe, probeLine, tests, of } : {}),
      ...(unreached ? { unreached: true } : {}),
      ...(Array.isArray(testFiles) && testFiles.length ? { testFiles: testFiles.slice(0, 8) } : {}),
    })),
  ];
  return {
    ...(value.status ? { status: value.status } : {}),
    ...(value.customRunner ? { customRunner: value.customRunner } : {}),
    ...(testOutputSuggestionLine(value)
      ? {
          testOutputSuggestion: {
            failureLine: value.testOutputSuggestion.failureLine.slice(0, 200),
            summaryLine: value.testOutputSuggestion.summaryLine.slice(0, 200),
            inferred: 'runner-source',
            ...(value.testOutputSuggestion.applied === true ? { applied: true } : {}),
          },
        }
      : {}),
    ...(typeof value.baselineDiffNote === 'string' ? { baselineDiffNote: value.baselineDiffNote.slice(0, 400) } : {}),
    scannedFiles: value.scannedFiles ?? 0,
    limited: value.limited === true,
    counts: {
      blocking: list('blocking').length,
      advisory: advisoryCount,
      ...(list('uncertain').length
        ? { uncertain: Number.isInteger(value.uncertainCount) ? value.uncertainCount : list('uncertain').length }
        : {}),
      warnings: list('warnings').length,
      resolvedFiles: list('resolvedFiles').length,
      ...(list('previousFailures').length ? { previousFailures: list('previousFailures').length } : {}),
    },
    ...(findings.length ? { findings: findings.slice(0, COMPACT_FINDINGS) } : {}),
    // Kept whole (a few per session): they name the files to exclude before spending again.
    ...(list('previousFailures').length
      ? {
          previousFailures: list('previousFailures')
            .slice(0, 8)
            .map((failure) => ({
              ...failure,
              ...(Array.isArray(failure?.files) ? { files: failure.files.slice(0, 8) } : {}),
              ...(Array.isArray(failure?.inCommand) ? { inCommand: failure.inCommand.slice(0, 8) } : {}),
            })),
        }
      : {}),
    ...(list('scopeUnavailable').length ? { scopeUnavailable: list('scopeUnavailable').slice(0, COMPACT_FINDINGS) } : {}),
    ...(list('unscannedSuites').length ? { unscannedSuites: list('unscannedSuites').slice(0, COMPACT_FINDINGS) } : {}),
    ...(list('missingArguments').length ? { missingArguments: list('missingArguments').slice(0, COMPACT_FINDINGS) } : {}),
    ...(Array.isArray(value.scoped)
      ? {
          scoped: value.scoped.map(({ runner, files, pending }) => ({
            runner,
            files: (files ?? []).length,
            ...(Array.isArray(pending) && pending.length ? { pending: pending.length } : {}),
          })),
        }
      : {}),
    ...(value.suggestedTestCommand ? { suggestedTestCommand: value.suggestedTestCommand } : {}),
    ...(value.narrowing ? { narrowing: value.narrowing } : {}),
    ...(Array.isArray(value.drop) && value.drop.length
      ? { drop: value.drop.slice(0, COMPACT_FINDINGS), dropCount: value.drop.length }
      : {}),
    ...(value.blockersAccepted ? { blockersAccepted: true } : {}),
    ...(Number.isInteger(value.unknownScopeBlockers) && value.unknownScopeBlockers
      ? { unknownScopeBlockers: value.unknownScopeBlockers }
      : {}),
    ...(value.acceptedScope === 'unknown' ? { acceptedScope: 'unknown' } : {}),
    ...(Number.isInteger(value.mustRunBlockers) && value.mustRunBlockers ? { mustRunBlockers: value.mustRunBlockers } : {}),
    ...(value.testNameExclusion && typeof value.testNameExclusion === 'object' ? { testNameExclusion: value.testNameExclusion } : {}),
    ...(value.mustRunFix && typeof value.mustRunFix === 'object' ? { mustRunFix: value.mustRunFix } : {}),
    ...(value.mustRunTolerate && typeof value.mustRunTolerate === 'object' ? { mustRunTolerate: value.mustRunTolerate } : {}),
    ...(findings.length > COMPACT_FINDINGS || list('resolvedFiles').length
      ? { more: 'detail "full" (offload_job or offload_wait) lists every file and finding' }
      : {}),
  };
}
