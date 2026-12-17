import { redactText, stripTerminalControls } from './redact.mjs';
import { createFailureCollector, newErrorDetail, addErrorLine, finishErrorDetail } from './verify-baseline.mjs';

/**
 * Pure helpers for `offload_apply`'s `applyThenVerify`: the primary names a
 * command, the server applies the job-owned diff, runs the command in the
 * primary checkout, and reverts the diff when the command does not pass. The
 * stateful parts (journal, lease, revert, recovery) live in JobManager; nothing
 * here touches a repository, a store, or a process.
 */
const APPLY_VERIFY_DEFAULT_TIMEOUT_SEC = 300;
const APPLY_VERIFY_MIN_TIMEOUT_SEC = 5;
const APPLY_VERIFY_MAX_TIMEOUT_SEC = 900;
export const MAX_APPLY_VERIFY_COMMAND = 8_192;
// The journaled (display) form of the command; the run itself uses the full text.
export const APPLY_VERIFY_RECORD_COMMAND = 500;
const MAX_APPLY_VERIFY_TAIL_CHARS = 8_000;
const MAX_APPLY_VERIFY_TAIL_LINES = 40;
export const MAX_APPLY_VERIFY_TOLERATE = 50;
const MAX_APPLY_VERIFY_TOLERATE_NAME = 500;
const MAX_TOLERANCE_REJECTED = 200;
// Keep tail extraction bounded even for a custom runner's unusually large output.
const TAIL_SCAN_CHARS = 64 * 1024;
export const APPLY_VERIFY_PHASES = new Set(['applying', 'verifying', 'reverting']);
const APPLY_VERIFY_OUTCOMES = new Set(['PASSED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'NOT_RUN', 'PRIMARY_CHANGED', 'INTERRUPTED']);
// Where the command runs: the read-only primary checkout, or a disposable,
// writable private worktree of the just-applied primary.
const APPLY_VERIFY_LOCATIONS = new Set(['primary', 'scratch']);

/**
 * Validate the apply-time options together. Returns `null` when no command was
 * requested (after proving the dependent options are absent too), otherwise
 * `{ command, timeoutSec, policyOnly, location }`, plus `tolerate` when the
 * caller named known environment-only failures to accept and `format` when a
 * formatter runs on the job's result before it is applied.
 */
export function normalizeApplyVerify({
  applyThenVerify,
  applyThenVerifyTimeoutSec,
  applyThenVerifyIn,
  applyThenVerifyTolerate,
  applyThenVerifyFormat,
  unsafePolicyOnlyVerifier,
} = {}) {
  if (applyThenVerify === undefined) {
    if (applyThenVerifyFormat !== undefined) throw new Error('applyThenVerifyFormat requires applyThenVerify');
    if (applyThenVerifyTimeoutSec !== undefined || unsafePolicyOnlyVerifier !== undefined)
      throw new Error('applyThenVerifyTimeoutSec and unsafePolicyOnlyVerifier require applyThenVerify');
    if (applyThenVerifyIn !== undefined) throw new Error('applyThenVerifyIn requires applyThenVerify');
    if (applyThenVerifyTolerate !== undefined) throw new Error('applyThenVerifyTolerate requires applyThenVerify');
    return null;
  }
  if (
    typeof applyThenVerify !== 'string' ||
    applyThenVerify.length > MAX_APPLY_VERIFY_COMMAND ||
    !applyThenVerify.trim() ||
    /[\0\r]/.test(applyThenVerify)
  )
    throw new Error(
      `applyThenVerify must be a non-empty string of at most ${MAX_APPLY_VERIFY_COMMAND} characters without NUL or carriage returns`,
    );
  if (
    applyThenVerifyTimeoutSec !== undefined &&
    (!Number.isInteger(applyThenVerifyTimeoutSec) ||
      applyThenVerifyTimeoutSec < APPLY_VERIFY_MIN_TIMEOUT_SEC ||
      applyThenVerifyTimeoutSec > APPLY_VERIFY_MAX_TIMEOUT_SEC)
  )
    throw new Error(`applyThenVerifyTimeoutSec must be an integer from ${APPLY_VERIFY_MIN_TIMEOUT_SEC} to ${APPLY_VERIFY_MAX_TIMEOUT_SEC}`);
  if (unsafePolicyOnlyVerifier !== undefined && typeof unsafePolicyOnlyVerifier !== 'boolean')
    throw new Error('unsafePolicyOnlyVerifier must be boolean');
  if (applyThenVerifyIn !== undefined && !APPLY_VERIFY_LOCATIONS.has(applyThenVerifyIn))
    throw new Error('applyThenVerifyIn must be primary or scratch');
  // Policy-only means no OS sandbox at all: a writable scratch copy would add nothing to that consent.
  if (applyThenVerifyIn === 'scratch' && unsafePolicyOnlyVerifier === true)
    throw new Error('applyThenVerifyIn "scratch" runs only under the macOS sandbox; it cannot be combined with unsafePolicyOnlyVerifier');
  if (applyThenVerifyFormat !== undefined) {
    if (
      typeof applyThenVerifyFormat !== 'string' ||
      applyThenVerifyFormat.length > MAX_APPLY_VERIFY_COMMAND ||
      !applyThenVerifyFormat.trim() ||
      /[\0\r]/.test(applyThenVerifyFormat)
    )
      throw new Error(
        `applyThenVerifyFormat must be a non-empty string of at most ${MAX_APPLY_VERIFY_COMMAND} characters without NUL or carriage returns`,
      );
    // The formatter rewrites files, so it only ever runs confined to a private copy.
    if (unsafePolicyOnlyVerifier === true)
      throw new Error('applyThenVerifyFormat runs only under the macOS sandbox; it cannot be combined with unsafePolicyOnlyVerifier');
  }
  const tolerate = normalizeTolerateList(applyThenVerifyTolerate);
  return {
    command: applyThenVerify.trim(),
    timeoutSec: applyThenVerifyTimeoutSec ?? APPLY_VERIFY_DEFAULT_TIMEOUT_SEC,
    policyOnly: unsafePolicyOnlyVerifier === true,
    location: applyThenVerifyIn ?? 'primary',
    ...(tolerate ? { tolerate } : {}),
    ...(applyThenVerifyFormat !== undefined ? { format: applyThenVerifyFormat.trim() } : {}),
  };
}

export const MAX_APPLY_FORMAT_FILES = 2_000;
/**
 * The output of a formatter's check mode, which says "these files are not
 * formatted" and nothing about behaviour: Prettier, Black, Ruff, gofmt and
 * rustfmt. Used only to point at applyThenVerifyFormat; never to pass a run.
 */
const FORMATTER_CHECK_OUTPUT = [
  /Code style issues found in (?:the above file|\d+ files?)/,
  /\bRun Prettier with --write to fix\b/,
  /^would reformat /m,
  /\b\d+ files? would be reformatted\b/,
  /^Would reformat: /m,
  /^Diff in .+ at line \d+:$/m,
];
export const looksLikeFormatterCheck = (text) =>
  typeof text === 'string' && text.length > 0 && FORMATTER_CHECK_OUTPUT.some((pattern) => pattern.test(text));

/**
 * Validate the caller's known environment-only failures: 1-50 exact test
 * names, each a non-empty string without NUL or carriage returns, trimmed and
 * deduplicated. Returns `undefined` when nothing was requested.
 */
function normalizeTolerateList(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_APPLY_VERIFY_TOLERATE)
    throw new Error(`applyThenVerifyTolerate must be an array of 1 to ${MAX_APPLY_VERIFY_TOLERATE} exact test names`);
  const out = [];
  const seen = new Set();
  for (const name of value) {
    if (typeof name !== 'string' || !name.trim() || name.length > MAX_APPLY_VERIFY_TOLERATE_NAME || /[\0\r]/.test(name))
      throw new Error(
        `applyThenVerifyTolerate names must be non-empty strings of at most ${MAX_APPLY_VERIFY_TOLERATE_NAME} characters without NUL or carriage returns`,
      );
    const trimmed = name.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length ? out : undefined;
}

const collapseFailureName = (name) => String(name).replace(/\s+/g, ' ').trim();

const CUSTOM_MAX_SCAN_CHARS = 8 * 1024 * 1024;
const CUSTOM_MAX_LINE_CHARS = 4096;
const CUSTOM_PLACEHOLDERS = ['{name}', '{file}', '{passed}', '{failed}'];

/**
 * Split a template into alternating literal/placeholder tokens without a
 * regular expression. Returns null for a template that is not matchable (empty,
 * leading placeholder, adjacent placeholders, unknown or non-string).
 */
function parseTemplate(template) {
  if (typeof template !== 'string' || !template) return null;
  const tokens = [];
  let literal = '';
  for (let i = 0; i < template.length;) {
    if (template[i] === '{') {
      const known = CUSTOM_PLACEHOLDERS.find((placeholder) => template.startsWith(placeholder, i));
      if (!known) return null;
      if (!literal) return null; // leading or adjacent placeholders are ambiguous
      tokens.push({ literal });
      tokens.push({ placeholder: known.slice(1, -1) });
      literal = '';
      i += known.length;
    } else {
      literal += template[i];
      i += 1;
    }
  }
  if (literal) tokens.push({ literal });
  return tokens.length && tokens[0].literal ? tokens : null;
}

const ERROR_HEADER = /^\s+([A-Za-z_$][\w$]*)(?: \[[^\]\s]*\])?:/;

/**
 * Where a `{name}:` capture ends: the first ':' followed by an error header
 * (`Error:`, `TypeError:`, `AssertionError [CODE]:`), else a ':' ending the
 * line, else the first ':' (a test name may itself contain colons).
 */
function nameColonAt(line, pos) {
  const first = line.indexOf(':', pos);
  if (first === -1) return -1;
  for (let at = first; at !== -1; at = line.indexOf(':', at + 1)) {
    const match = ERROR_HEADER.exec(line.slice(at + 1, at + 1 + 200));
    if (match && /(Error|Exception)$/.test(match[1])) return at;
  }
  const end = line.trimEnd().length - 1;
  if (end >= pos && line[end] === ':') return end;
  return first;
}

/** Match one line against parsed tokens; shortest capture, linear in the line. */
function matchTemplateLine(line, tokens) {
  if (!line.startsWith(tokens[0].literal)) return null;
  const captures = {};
  let pos = tokens[0].literal.length;
  for (let i = 1; i < tokens.length; i += 2) {
    const key = tokens[i].placeholder;
    const next = tokens[i + 1];
    let value;
    if (next) {
      const at =
        key === 'name' && next.literal === ':' && i + 2 >= tokens.length ? nameColonAt(line, pos) : line.indexOf(next.literal, pos);
      if (at === -1) return null;
      value = line.slice(pos, at);
      pos = at + next.literal.length;
    } else {
      value = line.slice(pos);
      pos = line.length;
    }
    value = value.trim();
    if (!value) return null;
    if (key === 'passed' || key === 'failed') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
      captures[key] = Number(value);
    } else captures[key] = value;
  }
  // What follows the template on the same line (a failure's error text).
  captures.rest_ = line.slice(pos);
  return captures;
}

/**
 * Read a custom test runner's output with the repository's literal templates.
 * Pure, regex-free on repository text and linear in the input: each line is
 * capped, the scan is bounded, and each placeholder captures up to the first
 * occurrence of the literal that follows it.
 */
export function parseCustomTestOutput(text, testOutput) {
  const out = { failures: [], summaryPassed: 0, summaryFailed: 0, summaries: 0, truncated: false };
  // Not enumerable: the error text is for the baseline comparison only.
  Object.defineProperty(out, 'details', { value: [], enumerable: false });
  const failureTokens = parseTemplate(testOutput?.failureLine);
  const summaryTokens = parseTemplate(testOutput?.summaryLine);
  if (!failureTokens || !summaryTokens) return out;
  let input = typeof text === 'string' ? text : '';
  if (input.length > CUSTOM_MAX_SCAN_CHARS) {
    input = input.slice(0, CUSTOM_MAX_SCAN_CHARS);
    out.truncated = true;
  }
  let current;
  let sawFrame = false;
  for (const rawLine of input.split('\n')) {
    let line = rawLine.length > CUSTOM_MAX_LINE_CHARS ? rawLine.slice(0, CUSTOM_MAX_LINE_CHARS) : rawLine;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    line = stripTerminalControls(line);
    const failure = matchTemplateLine(line, failureTokens);
    if (failure && failure.name !== undefined) {
      out.failures.push(failure.file !== undefined ? `${failure.file} :: ${failure.name}` : failure.name);
      current = newErrorDetail();
      sawFrame = false;
      out.details.push(current);
      addErrorLine(current, failure.rest_.replace(/\s+/g, ' ').trim());
      continue;
    }
    const summary = matchTemplateLine(line, summaryTokens);
    if (!summary || summary.passed === undefined || summary.failed === undefined) {
      // Everything up to the next failure, summary or PASS line is the current failure's error.
      const body = line.replace(/\s+/g, ' ').trim();
      const isFrame = body.startsWith('at ') && body.length > 3 && body[3] !== ' ';
      if (isFrame) sawFrame = true;
      if (current && (body.startsWith('PASS') || body.startsWith('FAIL'))) current = undefined;
      else if (current && sawFrame && body && !isFrame) current = undefined;
      else if (current) addErrorLine(current, body);
    }
    if (summary && summary.passed !== undefined && summary.failed !== undefined) {
      current = undefined;
      out.summaries += 1;
      out.summaryPassed += summary.passed;
      out.summaryFailed += summary.failed;
    }
  }
  return out;
}

/**
 * The comparison input (the shape the builtin failure collector's finish()
 * returns) for a run read with the repository's literal testOutput templates.
 */
export function customParsedRun(text, testOutput) {
  const parsed = parseCustomTestOutput(text, testOutput);
  const failures = new Map();
  const grouped = new Map();
  parsed.failures.forEach((name, index) => {
    failures.set(name, (failures.get(name) ?? 0) + 1);
    const list = grouped.get(name) ?? [];
    list.push(finishErrorDetail(parsed.details[index]));
    grouped.set(name, list);
  });
  const details = new Map();
  for (const [name, list] of grouped) if (list.every(Boolean)) details.set(name, list);
  const run = {
    failures,
    total: parsed.failures.length,
    distinct: failures.size,
    truncated: parsed.truncated,
    stoppedEarly: false,
    format: 'repo-testOutput',
    complete: parsed.summaries > 0 && parsed.summaryFailed === parsed.failures.length,
    summaryFailed: parsed.summaries > 0 ? parsed.summaryFailed : null,
    summaryPassed: parsed.summaries > 0 ? parsed.summaryPassed : null,
    detailedFailures: 0,
    deniedFailures: 0,
  };
  // Not enumerable: the error signatures are for the baseline comparison only.
  Object.defineProperty(run, 'details', { value: details, enumerable: false });
  return run;
}

const SUGGEST_MARKERS = ['not ok', 'FAILED', 'FAIL', '✗', '✖', '×'];
const SUGGEST_SEPARATORS = [' :: ', ' › ', ' > '];
const SUGGEST_MAX_SUMMARY_CANDIDATES = 5;

// `<MARKER> <file> <SEP> <name>[:]` as a literal template, or undefined.
function failureTemplateOf(line) {
  for (const marker of SUGGEST_MARKERS) {
    if (!line.startsWith(`${marker} `)) continue;
    const rest = line.slice(marker.length + 1);
    let best;
    for (const sep of SUGGEST_SEPARATORS) {
      const at = rest.indexOf(sep);
      if (at > 0 && (!best || at < best.at)) best = { at, sep };
    }
    if (!best) return undefined;
    const file = rest.slice(0, best.at).trim();
    let name = rest.slice(best.at + best.sep.length).trim();
    if (!file || /\s/.test(file)) return undefined;
    const colon = name.endsWith(':') ? ':' : '';
    if (colon) name = name.slice(0, -1).trim();
    if (!name) return undefined;
    return `${marker} {file}${best.sep}{name}${colon}`;
  }
  return undefined;
}

const isWordChar = (char) => char !== undefined && /[A-Za-z0-9_]/.test(char);

// `... <N> passed ... <M> failed ...` with the numbers replaced, or undefined.
function summaryTemplateOf(line) {
  const found = [];
  for (let i = 0; i < line.length;) {
    if (!/[0-9]/.test(line[i])) {
      i += 1;
      continue;
    }
    let end = i;
    while (end < line.length && /[0-9]/.test(line[end])) end += 1;
    if (!isWordChar(line[i - 1])) {
      for (const word of ['passed', 'failed']) {
        const after = line.slice(end, end + word.length + 1);
        if (after.startsWith(` ${word}`) && !isWordChar(line[end + word.length + 1])) found.push({ word, start: i, end });
      }
    }
    i = end;
  }
  const passed = found.filter((item) => item.word === 'passed');
  const failed = found.filter((item) => item.word === 'failed');
  if (passed.length !== 1 || failed.length !== 1) return undefined;
  const [first, second] = [passed[0], failed[0]].sort((a, b) => a.start - b.start);
  const key = (item) => (item.word === 'passed' ? '{passed}' : '{failed}');
  return `${line.slice(0, first.start)}${key(first)}${line.slice(first.end, second.start)}${key(second)}${line.slice(second.end)}`;
}

/**
 * Derive .offload.json `testOutput` templates from a custom runner's output.
 * Returns `{ failureLine, summaryLine }` only when every failure line shares
 * one template, a summary line was found, and the pair parses the very same
 * output into named failures that the summary accounts for; else undefined.
 */
export function suggestTestOutput(text) {
  let input = typeof text === 'string' ? text : '';
  if (input.length > CUSTOM_MAX_SCAN_CHARS) input = input.slice(0, CUSTOM_MAX_SCAN_CHARS);
  const lines = input.split('\n').map((rawLine) => {
    const line = rawLine.length > CUSTOM_MAX_LINE_CHARS ? rawLine.slice(0, CUSTOM_MAX_LINE_CHARS) : rawLine;
    return stripTerminalControls(line.endsWith('\r') ? line.slice(0, -1) : line).trimEnd();
  });
  let failureLine;
  const failureShaped = new Set();
  lines.forEach((line, index) => {
    const template = failureTemplateOf(line);
    if (template === undefined) return;
    failureShaped.add(index);
    if (failureLine === undefined) failureLine = template;
    else if (failureLine !== template) failureLine = null;
  });
  if (!failureLine) return undefined;
  const candidates = [];
  lines.forEach((line, index) => {
    if (failureShaped.has(index) || candidates.length >= SUGGEST_MAX_SUMMARY_CANDIDATES) return;
    const template = summaryTemplateOf(line);
    if (template !== undefined && !candidates.includes(template)) candidates.push(template);
  });
  for (const summaryLine of candidates) {
    const suggestion = { failureLine, summaryLine };
    const parsed = parseCustomTestOutput(input, suggestion);
    if (parsed.summaries > 0 && parsed.failures.length > 0 && parsed.summaryFailed === parsed.failures.length) return suggestion;
  }
  return undefined;
}

const SOURCE_MAX_LITERAL_CHARS = 400;
const SOURCE_MAX_LITERALS = 5000;

// Each backtick string literal of a JS source with every `${...}` replaced by `1`;
// literals that are long, contain an interior newline, or never close are
// skipped. A leading or trailing `\n` escape only adds a blank line, so it is cut.
function templateLiteralsOf(source) {
  const out = [];
  const n = source.length;
  let i = 0;
  while (i < n && out.length < SOURCE_MAX_LITERALS) {
    const char = source[i];
    const next = source[i + 1];
    if (char === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i += 1;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else if (char === "'" || char === '"') {
      i += 1;
      while (i < n && source[i] !== char && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1;
      i += 1;
    } else if (char === '`') {
      let rendered = '';
      let valid = true;
      i += 1;
      while (i < n && source[i] !== '`') {
        if (source[i] === '\\') {
          const escaped = source[i + 1];
          if (escaped === 'r' || escaped === undefined) valid = false;
          else if (escaped === 'n') rendered += '\n';
          else rendered += escaped;
          i += 2;
        } else if (source[i] === '$' && source[i + 1] === '{') {
          let depth = 1;
          i += 2;
          while (i < n && depth > 0) {
            if (source[i] === '{') depth += 1;
            else if (source[i] === '}') depth -= 1;
            i += 1;
          }
          rendered += '1';
        } else {
          if (source[i] === '\n') valid = false;
          rendered += source[i];
          i += 1;
        }
        if (rendered.length > SOURCE_MAX_LITERAL_CHARS) valid = false;
        if (!valid && rendered.length > SOURCE_MAX_LITERAL_CHARS) {
          // A runaway literal is abandoned at its closing backtick, which may be far away.
          const end = source.indexOf('`', i);
          i = end < 0 ? n : end;
        }
      }
      // Escaped newlines only: a raw one already cleared `valid`.
      const line = rendered.replace(/^\n+|\n+$/g, '');
      if (i < n && valid && !line.includes('\n')) out.push(line);
      i += 1;
    } else i += 1;
  }
  return out;
}

/**
 * Derive .offload.json `testOutput` templates from a custom runner's JS source:
 * the template literals that print one failure line and one summary line, with
 * each interpolation rendered as `1`. Returns `{ failureLine, summaryLine }`
 * only when the source has exactly one failure template and one summary
 * template that the same derivation and self-consistency check as
 * suggestTestOutput accept; otherwise undefined. Never throws.
 */
export function suggestTestOutputFromSource(text) {
  try {
    let input = typeof text === 'string' ? text : '';
    if (input.length > CUSTOM_MAX_SCAN_CHARS) input = input.slice(0, CUSTOM_MAX_SCAN_CHARS);
    const failures = new Map();
    const summaries = new Set();
    for (const literal of templateLiteralsOf(input)) {
      const line = stripTerminalControls(literal).trimEnd();
      const failure = failureTemplateOf(line);
      if (failure !== undefined) {
        if (!failures.has(failure)) failures.set(failure, line);
        continue;
      }
      const summary = summaryTemplateOf(line);
      if (summary !== undefined) summaries.add(summary);
    }
    if (failures.size !== 1 || summaries.size !== 1) return undefined;
    const [failureLine] = failures.values();
    const [summaryLine] = summaries;
    // One rendered failure beside a `1 passed, 1 failed` summary: the counts match.
    const suggested = suggestTestOutput(`${failureLine}\n${summaryLine.replace('{passed}', '1').replace('{failed}', '1')}\n`);
    return suggested ? { failureLine: suggested.failureLine, summaryLine: suggested.summaryLine } : undefined;
  } catch {
    return undefined;
  }
}

function tolerateCustomFailures(result, requested, testOutput) {
  const joined = [result?.stdout, result?.stderr].filter((part) => typeof part === 'string' && part).join('\n');
  const parsed = parseCustomTestOutput(joined, testOutput);
  const reject = (reason, extra = {}) => ({ pass: false, reason, ...extra });
  if (parsed.truncated) return reject('truncated');
  if (!parsed.summaries) return reject('incomplete-output');
  if (!parsed.failures.length || parsed.summaryFailed !== parsed.failures.length) return reject('unnamed-failures');
  const toleratedKeys = new Set(requested.map(collapseFailureName));
  const failingKeys = new Set(parsed.failures.map(collapseFailureName));
  const untolerated = parsed.failures.filter((name) => !toleratedKeys.has(collapseFailureName(name))).slice(0, 10);
  if (untolerated.length) return reject('untolerated-failures', { untolerated });
  if (!(parsed.summaryPassed > 0)) return reject('nothing-passed');
  return {
    pass: true,
    tolerated: requested.filter((name) => failingKeys.has(collapseFailureName(name))),
    unused: requested.filter((name) => !failingKeys.has(collapseFailureName(name))),
    format: 'repo-testOutput',
  };
}

/**
 * Decide whether a FAILED applyThenVerify run may still count as a pass because
 * the caller named its failures as known environment-only ones (a test that
 * hard-codes /tmp the sandbox denies, say). The run is accepted only when its
 * output parses completely into named failures, every failing name was named by
 * the caller, no failure is unnamed, and at least one test passed. Anything
 * else keeps the failure and reports why the tolerance was not applied.
 */
export function tolerateFailures(result, tolerate, { roots = [], testOutput } = {}) {
  const requested = Array.isArray(tolerate)
    ? tolerate.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim())
    : [];
  if (!requested.length) return { pass: false, reason: 'no-tolerance-list' };
  if (!Number.isInteger(result?.code) || result.code === 0) return { pass: false, reason: 'not-a-failing-run' };
  if (testOutput) return tolerateCustomFailures(result, requested, testOutput);
  const collector = createFailureCollector({ roots });
  for (const [stream, chunk] of [
    ['stdout', result?.stdout],
    ['stderr', result?.stderr],
  ])
    if (typeof chunk === 'string' && chunk) collector.push(chunk, stream);
  const parsed = collector.finish();
  if (parsed.truncated) return { pass: false, reason: 'truncated' };
  if (parsed.format === 'none' || !parsed.distinct) return { pass: false, reason: 'unparseable-output' };
  if (!parsed.complete) return { pass: false, reason: 'incomplete-output' };
  if (parsed.stoppedEarly) return { pass: false, reason: 'stopped-early' };
  const failing = [...parsed.failures.keys()];
  const failingKeys = new Set(failing.map(collapseFailureName));
  const toleratedKeys = new Set(requested.map(collapseFailureName));
  const untolerated = failing.filter((name) => !toleratedKeys.has(collapseFailureName(name))).slice(0, 10);
  if (untolerated.length) return { pass: false, reason: 'untolerated-failures', untolerated };
  // The summary must account for every failure the parser named: an unnamed
  // failure (a crash, a hook error) cannot be matched against the list.
  if (parsed.summaryFailed !== null && parsed.summaryFailed !== parsed.total) return { pass: false, reason: 'unnamed-failures' };
  if (!(parsed.summaryPassed > 0)) return { pass: false, reason: 'nothing-passed' };
  return {
    pass: true,
    tolerated: requested.filter((name) => failingKeys.has(collapseFailureName(name))),
    unused: requested.filter((name) => !failingKeys.has(collapseFailureName(name))),
  };
}

/**
 * Reduce one command run to an outcome. `run` is a Runner.verify result, a
 * `{ thrown }` wrapper for an exception, or null. Only an exit-0 run that was
 * not cancelled, not timed out, and (when a sandbox was required) really ran
 * under the macOS sandbox is PASSED: an injected or buggy runner must not be
 * able to turn a policy-only execution into a pass the caller believes is
 * confined.
 */
export function classifyApplyVerifyRun(run, { requireSandbox = true, aborted = false } = {}) {
  const result = run?.result && typeof run.result === 'object' ? run.result : undefined;
  const base = {
    exitCode: Number.isInteger(result?.code) ? result.code : undefined,
    timedOut: result?.timedOut === true,
    cancelled: result?.cancelled === true || aborted === true,
    sandbox: typeof result?.sandbox === 'string' ? result.sandbox.slice(0, 32) : undefined,
    durationMs: Number.isFinite(result?.durationMs) && result.durationMs >= 0 ? Math.round(result.durationMs) : undefined,
  };
  if (base.cancelled) return { ...base, outcome: 'CANCELLED' };
  if (run?.thrown !== undefined || !result) {
    const message = run?.thrown?.message ?? run?.thrown;
    return { ...base, outcome: 'NOT_RUN', error: String(message || 'the command did not run').slice(0, 500) };
  }
  if (requireSandbox && result.sandbox !== 'macos')
    return { ...base, outcome: 'NOT_RUN', error: 'the command did not run under the required macOS sandbox' };
  if (base.timedOut) return { ...base, outcome: 'TIMED_OUT' };
  if (run.verdict === 'PASS' && result.code === 0) return { ...base, outcome: 'PASSED' };
  return { ...base, outcome: 'FAILED' };
}

/**
 * The evidence kept for the primary: the end of the output (stderr last), with
 * terminal controls stripped and secrets redacted, cut on a line boundary. The
 * full output is never persisted.
 */
export function applyVerifyTail(result) {
  if (!result || typeof result !== 'object') return '';
  const joined = [result.stdout, result.stderr].filter((part) => typeof part === 'string' && part).join('\n');
  if (!joined) return '';
  let scan = joined.length > TAIL_SCAN_CHARS ? joined.slice(-TAIL_SCAN_CHARS) : joined;
  // A slice may start inside a line (or inside a credential); drop that fragment.
  if (scan.length < joined.length) scan = scan.slice(scan.indexOf('\n') + 1);
  const lines = redactText(stripTerminalControls(scan)).split(/\r?\n/);
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  let tail = lines.slice(-MAX_APPLY_VERIFY_TAIL_LINES);
  let text = tail.join('\n');
  while (text.length > MAX_APPLY_VERIFY_TAIL_CHARS && tail.length > 1) {
    tail = tail.slice(1);
    text = tail.join('\n');
  }
  // A single enormous line: keep its end.
  return text.length > MAX_APPLY_VERIFY_TAIL_CHARS ? text.slice(-MAX_APPLY_VERIFY_TAIL_CHARS) : text;
}

const text = (value, limit) => redactText(stripTerminalControls(String(value))).slice(0, limit);
const names = (value) =>
  Array.isArray(value)
    ? value
        .filter((name) => typeof name === 'string')
        .slice(0, 20)
        .map((name) => text(name, 200))
    : undefined;

/**
 * The bounded public form of a job's applyThenVerifyFormat record: the command
 * and the job-owned files it rewrote, or undefined when malformed.
 */
export function publicApplyFormat(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  if (typeof record.command !== 'string' || !record.command || !Array.isArray(record.changed)) return undefined;
  const changed = record.changed.filter((name) => typeof name === 'string').slice(0, 50);
  return {
    command: text(record.command, APPLY_VERIFY_RECORD_COMMAND),
    changed: changed.map((name) => text(name, 300)),
    changedCount: record.changed.length,
    ...(typeof record.at === 'string' ? { at: text(record.at, 40) } : {}),
    ...(Number.isFinite(record.durationMs) && record.durationMs >= 0 ? { durationMs: Math.round(record.durationMs) } : {}),
  };
}

/** A bounded `{ failureLine, summaryLine }` testOutput suggestion, or undefined when malformed. */
export function cleanTestOutputSuggestion(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (typeof value.failureLine !== 'string' || typeof value.summaryLine !== 'string') return undefined;
  const failureLine = text(value.failureLine, 200);
  const summaryLine = text(value.summaryLine, 200);
  return failureLine && summaryLine ? { failureLine, summaryLine } : undefined;
}

/** The bounded, output-free projection placed on the public job view. */
export function publicApplyVerify(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  const out = {};
  if (typeof record.command === 'string') out.command = text(record.command, APPLY_VERIFY_RECORD_COMMAND);
  for (const key of ['outcome', 'commandOutcome']) if (APPLY_VERIFY_OUTCOMES.has(record[key])) out[key] = record[key];
  if (APPLY_VERIFY_PHASES.has(record.phase)) out.phase = record.phase;
  if (record.location === 'scratch') out.location = 'scratch';
  if (Number.isInteger(record.timeoutSec)) out.timeoutSec = record.timeoutSec;
  for (const key of ['sandbox', 'ranUnder']) if (typeof record[key] === 'string') out[key] = text(record[key], 32);
  if (Number.isInteger(record.exitCode)) out.exitCode = record.exitCode;
  if (Number.isFinite(record.durationMs)) out.durationMs = record.durationMs;
  for (const key of ['startedAt', 'finishedAt']) if (typeof record[key] === 'string') out[key] = text(record[key], 40);
  for (const key of ['reverted', 'revertVerified', 'primaryRestoredExactly']) if (typeof record[key] === 'boolean') out[key] = record[key];
  for (const key of ['autoRevertError', 'error']) if (typeof record[key] === 'string') out[key] = text(record[key], 500);
  if (Number.isInteger(record.attempts)) out.attempts = record.attempts;
  for (const key of ['changed', 'primaryChangedDuringVerify', 'tolerate', 'tolerated', 'toleratedUnused', 'toleranceUntolerated']) {
    const list = names(record[key]);
    if (list?.length) out[key] = list;
  }
  if (['repo-testOutput', 'inferred-testOutput', 'builtin'].includes(record.toleranceFormat)) out.toleranceFormat = record.toleranceFormat;
  if (typeof record.toleranceRejected === 'string') out.toleranceRejected = text(record.toleranceRejected, MAX_TOLERANCE_REJECTED);
  const suggestion = cleanTestOutputSuggestion(record.toleranceSuggestion);
  if (suggestion) out.toleranceSuggestion = suggestion;
  return out;
}
