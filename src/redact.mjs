import { escapeRegExp } from './glob.mjs';

// `token` is ambiguous in structured telemetry: inputTokens/outputTokens and
// cache token counts are accounting data, not credentials.  Keep the
// credential rule precise so persistence does not silently destroy metering.
const USAGE_TOKEN_KEY =
  /^(?:tokens|(?:input|output|prompt|completion|total|cached|cachehit|cachemiss|cachewrite|reasoning)(?:tokens?|tokencount)|minoutputtokens|conservativeinputtokens)$/i;

/**
 * Only numeric token accounting is safe to preserve under a token-shaped
 * field name. A string in one of these fields could still be a credential.
 * This is exported for the durable store, which applies an earlier redaction
 * pass before this foundation layer.
 */
export function safeTokenAccountingValue(key, value) {
  const normalized = String(key).replace(/[-_ ]/g, '').toLowerCase();
  return USAGE_TOKEN_KEY.test(normalized) && Number.isSafeInteger(value) && value >= 0;
}
function sensitiveKey(key, value) {
  if (safeTokenAccountingValue(key, value)) return false;
  return /(?:apikey|authorization|password|secret|credential|cookie|privatekey|(?:access|refresh|auth|session|bearer|id)?token)/i.test(
    String(key).replace(/[-_ ]/g, '').toLowerCase(),
  );
}
const BEARER = /\b(Bearer)[ \t]+[A-Za-z0-9._~+\/-]+=*/gi;
// A bare `key` whose value opens with `{` is a JSX/template expression
// (`<li key={item.id}>`), never a credential; redacting it corrupted the
// source a worker read and then wrote back. Named keys (`API_KEY={...}`)
// and every other value shape stay redacted.
const ASSIGNMENT = /\b(?!key=\{)((?:(?:[A-Za-z_][A-Za-z0-9_]*_)?(?:TOKEN|SECRET|PASSWORD|API_KEY|KEY)|AUTHORIZATION|COOKIE))=([^\s'"`]+)/gi;
// Bare `token`/`secret`/`password` also name ordinary source properties. Only
// recognize those as headers at the start of a line, never inside source or
// an encoded tool argument such as `return { token: match[1], rest };`.
const SENSITIVE_HEADER = /(?:\b(?:(?:x-)?api[-_ ]?key|authorization|(?:set-)?cookie)|^[ \t]*(?:token|secret|password))\s*:\s*[^\r\n]*/gim;
// Bare token shapes (sk-…, rk-…, key…, bearer-…) the durable store removes
// before the key/assignment rules of `redactText` run.
const TOKEN_SHAPES = /\b(?:sk|rk|key|bearer)[-_][-_A-Za-z0-9]{11,}\b/gi;
const ASSIGNMENT_SUFFIX = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|API_KEY|KEY)$/i;
const EXACT_ASSIGNMENT = /^(?:AUTHORIZATION|COOKIE)$/i;
const HEADER_SUFFIX = /(?:(?:^|[^A-Za-z0-9_])(?:(?:x-)?api[-_ ]?key|authorization|(?:set-)?cookie)|^[ \t]*(?:token|secret|password))$/i;
const WORD = /[A-Za-z0-9_]/;
const IDENTIFIER = /[A-Za-z0-9_]/;
const BEARER_VALUE = /^[A-Za-z0-9._~+\/=\-]$/;
const BEARER_WHITESPACE = /^[ \t]$/;
const HEADER_WHITESPACE = /^\s$/;
const CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

// Keep the literal terminal-cleaning rule used at every provider boundary in
// one module.  The streaming projector below uses the same semantics, but
// retains raw source offsets while it does so.
export function stripTerminalControls(value) {
  let state = 'normal',
    output = '';
  // A regex that searches every OSC opener for a later terminator is
  // quadratic on untrusted output containing many unterminated openers.
  // Keep the same finite states as the streaming projector instead, and
  // stop at the first terminator so a later OSC cannot swallow visible text.
  for (const char of String(value)) {
    if (state === 'escape') {
      if (char === '[') state = 'csi';
      else if (char === ']') state = 'osc';
      else state = 'normal';
      if (state !== 'normal') continue;
    } else if (state === 'csi') {
      if (/[\x40-\x7e]/.test(char)) state = 'normal';
      continue;
    } else if (state === 'osc') {
      if (char === '\x07') state = 'normal';
      else if (char === '\x1b') state = 'osc-escape';
      continue;
    } else if (state === 'osc-escape') {
      state = char === '\\' ? 'normal' : 'osc';
      continue;
    }
    if (char === '\x1b') state = 'escape';
    else if (!CONTROL.test(char)) output += char;
  }
  return output;
}

// A bare `token:`/`secret:`/`password:` line whose value is plainly source
// code, not a credential: a TypeScript type annotation (`  token: string,`,
// `  token: InlineToken | null`, `  token: {`), a member/call/index
// expression (`  token: match[1],`, `  token: process.env.TOKEN,`), or an
// object shorthand repeating the name (`  token: token,`). Field evidence: a
// worker's write_file of `  token: <type>` on its own line was persisted as
// `token: [REDACTED]`, which changed native Anthropic tool_use input and made
// the job's transcript unreplayable, so its continuation was BLOCKED; the same
// rule also showed the worker `token: [REDACTED]` when it read such a file.
// Type names allow letters only (no digits), so a real secret value, which
// nearly always has digits or symbols, still redacts. Known literal secrets
// and token shapes are removed independently of this rule.
const TS_ATOM = String.raw`(?:string|number|boolean|bigint|symbol|object|unknown|any|never|void|null|undefined|true|false|[A-Z][A-Za-z]*(?:\.[A-Z][A-Za-z]*)*)(?:<[A-Za-z][A-Za-z.,|& \[\]]*>)?(?:\[\])*`;
const TS_TYPE_VALUE = new RegExp(String.raw`^${TS_ATOM}(?:\s*[|&]\s*${TS_ATOM})*\s*[,;)]?$`);
const CODE_ACCESS_VALUE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[[^\]\r\n]*\]|\([^)\r\n]*\))+\s*[,;]?$/;
const CODE_VALUE_MAX = 160;
const BARE_HEADER_NAME = /^[ \t]*(token|secret|password)[ \t]*$/i;
export function codeShapedHeaderValue(name, value) {
  const text = String(value).trim();
  if (!text || text.length > CODE_VALUE_MAX || /[\r\n]/.test(text)) return false;
  return (
    text === '{' ||
    TS_TYPE_VALUE.test(text) ||
    CODE_ACCESS_VALUE.test(text) ||
    new RegExp(`^${String(name).toLowerCase()}\\s*[,;]?$`, 'i').test(text)
  );
}
const bareHeaderName = (text) => BARE_HEADER_NAME.exec(text)?.[1];

const sensitiveAssignment = (identifier) => {
  const tail = identifier.slice(-64);
  return EXACT_ASSIGNMENT.test(identifier) || ASSIGNMENT_SUFFIX.test(tail);
};
const sensitiveHeader = (tail, prefixBlank = true) =>
  HEADER_SUFFIX.test(tail.trimEnd()) && (prefixBlank || !/^[ \t]*(?:token|secret|password)$/i.test(tail.trimEnd()));

/**
 * Project UTF-8 scalar tokens to terminal-safe, redacted output while
 * preserving each emitted span's original byte offsets.  It deliberately
 * scans state from the beginning of a stream: a caller starting a page in
 * the middle of a credential will still receive a single redaction span,
 * never the credential's suffix.  Memory is bounded (small token/tail state
 * plus the current redaction's offsets), including for a very long secret.
 *
 * `emit` receives `{ start, end, text, redacted }`; source bytes represented
 * by a span are contiguous and text may be empty for stripped controls.
 */
export class RedactionProjector {
  #emit;
  #ansi = 'normal';
  #ansiStart;
  #mode = 'normal';
  #redaction;
  #bearer = [];
  #previousWord = false;
  #identifier = '';
  #headerTail = '';
  #headerPrefixBlank = true;
  #sensitiveHeaderPending = false;

  constructor(emit) {
    if (typeof emit !== 'function') throw new TypeError('emit must be a function');
    this.#emit = emit;
  }

  get canStopAtBoundary() {
    // A completed page can safely stop only after an ANSI escape and an
    // already-recognized secret have both reached their real source end.
    return this.#ansi === 'normal' && this.#mode !== 'redaction';
  }

  #span(start, end, text, redacted = false) {
    if (end > start) this.#emit({ start, end, text, redacted });
  }

  #trackNormal(char) {
    this.#previousWord = WORD.test(char);
    if (IDENTIFIER.test(char)) this.#identifier = `${this.#identifier}${char}`.slice(-64);
    else this.#identifier = '';
    if (char === '\n' || char === '\r') {
      this.#headerTail = '';
      this.#headerPrefixBlank = true;
      // redactText's header grammar accepts folded whitespace. Retain an
      // already recognized sensitive field name through CR/LF as well, and
      // clear it only when a non-whitespace token proves this is not a colon.
      return;
    }
    // Do not use the bounded tail as a lookbehind for the whitespace between
    // a known sensitive field name and its colon. Once the finite header name
    // has been recognized, this state remains through arbitrary horizontal
    // whitespace; controls/ANSI sequences call `skip` and therefore cannot
    // reset it.
    if (this.#sensitiveHeaderPending && !HEADER_WHITESPACE.test(char)) this.#sensitiveHeaderPending = false;
    const tail = `${this.#headerTail}${char}`;
    // A bounded tail must not invent a line boundary after dropping source.
    // Leading header indentation can be arbitrarily long, however.
    if (tail.length > 96 && /[^ \t]/.test(tail.slice(0, -96))) this.#headerPrefixBlank = false;
    this.#headerTail = tail.slice(-96);
    if (sensitiveHeader(this.#headerTail, this.#headerPrefixBlank)) this.#sensitiveHeaderPending = true;
  }

  #normal(token, { detectBearer = true } = {}) {
    const { char, start, end } = token;
    if (char === '=' && sensitiveAssignment(this.#identifier)) {
      this.#mode = 'assignment';
      this.#redaction = { start, end, bareKey: /^key$/i.test(this.#identifier) };
      this.#identifier = '';
      this.#previousWord = false;
      this.#headerTail = `${this.#headerTail}${char}`.slice(-96);
      this.#headerPrefixBlank = false;
      return;
    }
    if (char === ':' && (this.#sensitiveHeaderPending || sensitiveHeader(this.#headerTail, this.#headerPrefixBlank))) {
      // A bare token/secret/password line keeps its (bounded) value so a
      // code-shaped one can be emitted unchanged at the line end, exactly as
      // redactText decides.
      const bare = this.#headerPrefixBlank ? bareHeaderName(this.#headerTail) : undefined;
      this.#mode = 'redaction';
      this.#redaction = { start, end, text: ': [REDACTED]', kind: 'header', ...(bare ? { bare, value: '' } : {}) };
      this.#identifier = '';
      this.#previousWord = false;
      this.#headerTail = '';
      this.#headerPrefixBlank = false;
      this.#sensitiveHeaderPending = false;
      return;
    }
    if (detectBearer && (char === 'B' || char === 'b') && !this.#previousWord) {
      this.#mode = 'bearer';
      this.#bearer = [token];
      return;
    }
    this.#span(start, end, char);
    this.#trackNormal(char);
  }

  #flushBearer() {
    const tokens = this.#bearer;
    this.#bearer = [];
    this.#mode = 'normal';
    for (const token of tokens) this.#normal(token, { detectBearer: false });
  }

  #finishRedaction(end) {
    const value = this.#redaction;
    if (value.bare && typeof value.value === 'string' && codeShapedHeaderValue(value.bare, value.value))
      this.#span(value.start, end, `:${value.value}`);
    else this.#span(value.start, end, value.text, true);
    this.#redaction = undefined;
    this.#mode = 'normal';
    this.#identifier = '';
    this.#previousWord = false;
  }

  #pushClean(token) {
    const { char, start, end } = token;
    if (this.#mode === 'redaction') {
      const kind = this.#redaction.kind;
      const terminates =
        (kind === 'header' && (char === '\n' || char === '\r')) ||
        (kind === 'assignment' && /[\s'"`]/.test(char)) ||
        (kind === 'bearer' && !BEARER_VALUE.test(char));
      if (terminates) {
        // Keep delimiters visible, but never any part of their value.
        this.#finishRedaction(start);
        this.#normal(token);
      } else {
        this.#redaction.end = end;
        if (typeof this.#redaction.value === 'string') {
          this.#redaction.value += char;
          // Too long to be a code value: redact it whole, without holding it.
          if (this.#redaction.value.length > CODE_VALUE_MAX + 64) delete this.#redaction.value;
        }
      }
      return;
    }
    if (this.#mode === 'assignment') {
      if (!/[^\s'"`]/.test(char) || (char === '{' && this.#redaction.bareKey)) {
        const pending = this.#redaction;
        this.#mode = 'normal';
        this.#redaction = undefined;
        this.#span(pending.start, pending.end, '=');
        this.#trackNormal('=');
        this.#normal(token);
      } else {
        this.#mode = 'redaction';
        this.#redaction = { start: this.#redaction.start, end, text: '=[REDACTED]', kind: 'assignment' };
      }
      return;
    }
    if (this.#mode === 'bearer') {
      const expected = 'bearer';
      const position = this.#bearer.length;
      if (char.toLowerCase() === expected[position]) {
        this.#bearer.push(token);
        if (this.#bearer.length === expected.length) {
          // The label is ordinary text and must remain visible. More
          // importantly, emitting it here lets a one-byte page advance
          // through `Bearer` rather than leaving an empty, markerless page.
          this.#flushBearer();
          this.#mode = 'bearer-await-whitespace';
        }
        return;
      }
      this.#flushBearer();
      this.#pushClean(token);
      return;
    }
    if (this.#mode === 'bearer-await-whitespace') {
      if (BEARER_WHITESPACE.test(char)) {
        this.#span(start, end, char);
        this.#trackNormal(char);
        this.#mode = 'bearer-after-whitespace';
        return;
      }
      // `BearerX` is an ordinary identifier, not a credential scheme.
      this.#mode = 'normal';
      this.#pushClean(token);
      return;
    }
    if (this.#mode === 'bearer-after-whitespace') {
      if (BEARER_WHITESPACE.test(char)) {
        this.#span(start, end, char);
        this.#trackNormal(char);
        return;
      }
      if (BEARER_VALUE.test(char)) {
        this.#mode = 'redaction';
        this.#redaction = { start, end, text: '[REDACTED]', kind: 'bearer' };
        return;
      }
      this.#mode = 'normal';
      this.#pushClean(token);
      return;
    }
    this.#normal(token);
  }

  /** Feed one decoded source scalar and its exact raw byte span. */
  push(char, start, end) {
    if (typeof char !== 'string' || char.length === 0) throw new TypeError('char is required');
    if (this.#ansi === 'escape') {
      if (char === '[') this.#ansi = 'csi';
      else if (char === ']') this.#ansi = 'osc';
      else {
        this.#ansi = 'normal';
        this.skip(this.#ansiStart, start);
        this.#pushClean({ char, start, end });
      }
      return;
    }
    if (this.#ansi === 'csi') {
      if (/[\x40-\x7e]/.test(char)) {
        this.#ansi = 'normal';
        this.skip(this.#ansiStart, end);
      }
      return;
    }
    if (this.#ansi === 'osc') {
      if (char === '\x07') {
        this.#ansi = 'normal';
        this.skip(this.#ansiStart, end);
      } else if (char === '\x1b') this.#ansi = 'osc-escape';
      return;
    }
    if (this.#ansi === 'osc-escape') {
      if (char === '\\') {
        this.#ansi = 'normal';
        this.skip(this.#ansiStart, end);
      } else this.#ansi = 'osc';
      return;
    }
    if (char === '\x1b') {
      this.#ansi = 'escape';
      this.#ansiStart = start;
      return;
    }
    if (CONTROL.test(char)) {
      this.skip(start, end);
      return;
    }
    this.#pushClean({ char, start, end });
  }

  /** Account for source bytes deliberately stripped before redaction. */
  skip(start, end) {
    if (this.#mode === 'redaction' || this.#mode === 'assignment') this.#redaction.end = end;
    else this.#span(start, end, '');
  }

  /** Resolve harmless partial labels at a normal pagination boundary. */
  flushBoundary() {
    if (this.#ansi !== 'normal' || this.#mode === 'redaction') return false;
    if (this.#mode === 'bearer') this.#flushBearer();
    else if (this.#mode === 'bearer-await-whitespace' || this.#mode === 'bearer-after-whitespace') this.#mode = 'normal';
    else if (this.#mode === 'assignment') {
      const pending = this.#redaction;
      this.#redaction = undefined;
      this.#mode = 'normal';
      this.#span(pending.start, pending.end, '=');
      this.#trackNormal('=');
    }
    return true;
  }

  /** Flush the final source span at EOF. Unterminated terminal escapes drop. */
  finish(end) {
    if (this.#ansi !== 'normal') {
      this.skip(this.#ansiStart, end);
      this.#ansi = 'normal';
    }
    if (this.#mode === 'redaction') this.#finishRedaction(end);
    else this.flushBoundary();
  }
}

/**
 * Bare token-shaped strings (sk-..., rk-..., key..., bearer...) that the
 * durable store redacts before the key/assignment rules of `redactText` run.
 * Anything returned to a caller that the store also persists must pass through
 * both, or the two copies can differ by a credential.
 */
export function redactTokenShapes(value) {
  // A prefix without a separator matches identifiers (keyboardShortcut) and
  // random runs inside base64 Anthropic thinking signatures. Those signatures
  // must survive byte-for-byte for replay. Known literal secrets are still
  // removed independently, regardless of their shape.
  return String(value).replace(TOKEN_SHAPES, '[REDACTED]');
}

/** Redact known literal secrets and common credential-bearing text forms. */
export function redactText(value, secrets = []) {
  let text = String(value);
  for (const secret of secrets) if (typeof secret === 'string' && secret.length > 0) text = text.split(secret).join('[REDACTED]');
  return text
    .replace(BEARER, '$1 [REDACTED]')
    .replace(ASSIGNMENT, '$1=[REDACTED]')
    .replace(SENSITIVE_HEADER, (value) => {
      const colon = value.indexOf(':');
      const name = bareHeaderName(value.slice(0, colon));
      if (name && codeShapedHeaderValue(name, value.slice(colon + 1))) return value;
      return value.replace(/:\s*[\s\S]*/, ': [REDACTED]');
    });
}

/** One-line client error text: remove terminal formatting before recognizing credentials. */
export function safeErrorText(value) {
  return redactText(redactTokenShapes(stripTerminalControls(String(value)))).replace(/[\x00-\x1f\x7f]/g, '');
}

// A home directory is somebody's account name; `/Users/<name>`, `/home/<name>` and `C:\Users\<name>` read `~`.
const HOME_PATH = /(?:\/(?:Users|home)\/[^/\s'"`)\]]+|[A-Za-z]:\\Users\\[^\\\s'"`)\]]+)/g;
/**
 * Rewrite each `[absolutePrefix, label]` alias, longest prefix first, so a
 * worktree path becomes `<worktree>/x` rather than leaking a temp directory.
 * A prefix ends at a path boundary: /Users/jack must not rewrite /Users/jackson.
 */
export function applyPathAliases(text, aliases = []) {
  let out = text;
  for (const [prefix, label] of aliases.filter(Array.isArray).sort((a, b) => String(b?.[0]).length - String(a?.[0]).length))
    if (typeof prefix === 'string' && prefix.length > 1 && prefix !== '/')
      out = out.replace(new RegExp(`${escapeRegExp(prefix)}(?![A-Za-z0-9._-])`, 'g'), () => label);
  return out;
}
/**
 * `aliases` are `[absolutePrefix, label]` pairs (longest first, ending at a
 * path boundary) for a known directory such as a checkout; any other home
 * directory is shortened to `~`.
 */
export function relativizePaths(value, aliases = []) {
  return applyPathAliases(String(value), aliases).replace(HOME_PATH, '~');
}

/**
 * One redacted line of at most `max` characters, for a view that must name a
 * brief without carrying it. Redaction runs before the clip so a credential is
 * never cut into something the rules no longer recognise; line structure is
 * kept until then because the header rule is line-scoped. Undefined for an
 * empty or non-string value.
 */
export function redactedSummary(value, { max = 100, secrets = [], aliases = [] } = {}) {
  if (typeof value !== 'string') return undefined;
  const text = relativizePaths(redactText(redactTokenShapes(stripTerminalControls(value)), secrets), aliases)
    .replace(/[\s\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]+/g, ' ')
    .trim();
  if (!text) return undefined;
  const points = [...text];
  return points.length > max ? `${points.slice(0, Math.max(1, max - 1)).join('')}…` : text;
}

/** Deep-copy a serializable value while redacting sensitive object fields and strings. */
export function redact(value, secrets = []) {
  if (typeof value === 'string') return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sensitiveKey(key, item) ? '[REDACTED]' : redact(item, secrets)]),
    );
  }
  return value;
}

export function redactError(error, secrets = []) {
  return {
    name: redactText(error?.name || 'Error', secrets),
    code: error?.code == null ? undefined : redactText(error.code, secrets),
    message: redactText(error?.message || 'Unknown error', secrets),
  };
}

/*
 * A brief is prose the worker must still be able to follow, so brief redaction
 * replaces only a value that looks like a credential and keeps the rest of the
 * line byte for byte. `redactText` stays the whole-line rule for tool output,
 * logs, errors, transcripts and every field that is not part of a brief.
 */
const BRIEF_MARKER = '[REDACTED]';
// A value token ends at whitespace or at punctuation that closes a sentence, a
// list entry, a quoted value or a parenthetical.
const BRIEF_TOKEN_END = /[\s,;'"`)]/;
const BRIEF_BEARER = /\b(Bearer)([ \t]+)([A-Za-z0-9._~+/-]+=*)/gi;
const BRIEF_HEADER = /(?:\b(?:(?:x-)?api[-_ ]?key|authorization|(?:set-)?cookie)|^[ \t]*(?:token|secret|password))[ \t]*:[ \t]*/gim;

/** A value a brief keeps: empty, the marker, a variable, a mask, or a word. */
function briefPlaceholder(token) {
  if (!token || token === BRIEF_MARKER) return true;
  if (token.length > 1) {
    const last = token[token.length - 1];
    if (token[0] === '<' && last === '>') return true;
    if (token[0] === '{' && last === '}') return true;
    if (token[0] === '[' && last === ']') return true;
    if (token[0] === '%' && last === '%') return true;
  }
  if (token[0] === '$') return true;
  if (/^[.*xX]+$/.test(token)) return true;
  // A word: letters, underscores and hyphens only, each part in one case or
  // Capitalized. Mixed case inside a part (a digit-free base64 run) is a secret.
  return (
    token.length <= 40 && /^[A-Za-z_-]+$/.test(token) && token.split(/[_-]/).every((part) => /^(?:[a-z]*|[A-Z]+|[A-Z][a-z]+)$/.test(part))
  );
}

/** The value tokens of one line, with offsets, so prose is never rewritten. */
function briefTokens(line) {
  const tokens = [];
  let index = 0;
  while (index < line.length) {
    while (index < line.length && BRIEF_TOKEN_END.test(line[index])) index += 1;
    const start = index;
    while (index < line.length && !BRIEF_TOKEN_END.test(line[index])) index += 1;
    if (index > start) tokens.push({ start, end: index, token: line.slice(start, index) });
  }
  return tokens;
}

const briefEdit = (token) => ({ start: token.start, end: token.end, text: BRIEF_MARKER });

function briefRedactLine(line) {
  const [first] = briefTokens(line);
  return first && !briefPlaceholder(first.token) ? [briefEdit(first)] : [];
}

/** `Basic <credential>`: the scheme word is ordinary text, the credential judged. */
function briefAuthorizationLine(line) {
  const [first, second] = briefTokens(line);
  if (!first) return [];
  const scheme = second && /^[A-Za-z]+$/.test(first.token) && /^[ \t]+$/.test(line.slice(first.end, second.start));
  const target = scheme ? second : first;
  return briefPlaceholder(target.token) ? [] : [briefEdit(target)];
}

/** Every `name=value` pair on a cookie line is judged; names and attributes stay. */
function briefCookieLine(line) {
  const edits = [];
  for (const token of briefTokens(line)) {
    const equals = token.token.indexOf('=');
    if (equals < 0 || briefPlaceholder(token.token.slice(equals + 1))) continue;
    edits.push({ start: token.start + equals + 1, end: token.end, text: BRIEF_MARKER });
  }
  return edits;
}

const briefHeaderName = (match) =>
  match
    .replace(/[ \t]*:[ \t]*$/, '')
    .trim()
    .toLowerCase();

/** Only the first value token after a sensitive header name is considered. */
function briefLineEdits(name, line) {
  if (name === 'authorization') return briefAuthorizationLine(line);
  if (name === 'cookie' || name === 'set-cookie') return briefCookieLine(line);
  return briefRedactLine(line);
}

/**
 * Replace the judged token of every sensitive header line, keeping the header
 * name, its colon and everything after that token exactly as it was.
 */
function briefRedactHeaders(source) {
  const edits = [];
  let match;
  BRIEF_HEADER.lastIndex = 0;
  while ((match = BRIEF_HEADER.exec(source))) {
    const start = match.index + match[0].length;
    const newline = source.indexOf('\n', start);
    const line = source.slice(start, newline < 0 ? source.length : newline);
    for (const edit of briefLineEdits(briefHeaderName(match[0]), line))
      edits.push({ start: start + edit.start, end: start + edit.end, text: edit.text });
    // Continue just after this header's colon, so a second header name later on
    // the same line is judged on its own value.
    BRIEF_HEADER.lastIndex = start;
  }
  edits.sort((left, right) => left.start - right.start);
  let text = '';
  let last = 0;
  let spans = 0;
  for (const edit of edits) {
    if (edit.start < last) continue;
    text += `${source.slice(last, edit.start)}${edit.text}`;
    last = edit.end;
    spans += 1;
  }
  return { text: `${text}${source.slice(last)}`, spans };
}

/** Run `regex` and count how many matches `replace` actually changed. */
function briefReplace(text, regex, replace) {
  let spans = 0;
  const output = text.replace(regex, (...args) => {
    const replacement = replace(...args);
    if (replacement === args[0]) return replacement;
    spans += 1;
    return replacement;
  });
  return { text: output, spans };
}

/** The value of an assignment-shaped token, unless that value is a placeholder. */
function briefAssignMatch(match, head) {
  const tail = match.slice(head.length);
  const equals = tail.indexOf('=');
  if (equals < 0) return match;
  const value = tail.slice(equals + 1);
  const leading = /^[ \t]*/.exec(value)[0];
  if (briefPlaceholder(value.slice(leading.length))) return match;
  return `${head}${tail.slice(0, equals + 1)}${leading}${BRIEF_MARKER}`;
}

/**
 * Redact a task brief: only secret-shaped values are replaced, so a sentence
 * that names a header or an assignment keeps its prose. Returns
 * `{ text, spans }`, where `spans` counts replaced values and is 0 when the
 * text is unchanged. Applying it to its own output changes nothing.
 */
export function redactBriefText(value, secrets = []) {
  let text = typeof value === 'string' ? value : String(value ?? '');
  let spans = 0;
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    const found = text.split(secret).length - 1;
    if (found === 0) continue;
    spans += found;
    text = text.split(secret).join(BRIEF_MARKER);
  }
  const shaped = briefReplace(text, TOKEN_SHAPES, () => BRIEF_MARKER);
  const bearer = briefReplace(shaped.text, BRIEF_BEARER, (match, label, space, token) =>
    briefPlaceholder(token) ? match : `${label}${space}${BRIEF_MARKER}`,
  );
  const assigned = briefReplace(bearer.text, ASSIGNMENT, (match, ...groups) =>
    typeof groups[0] === 'string' ? briefAssignMatch(match, groups[0]) : match,
  );
  const headers = briefRedactHeaders(assigned.text);
  return { text: headers.text, spans: spans + shaped.spans + bearer.spans + assigned.spans + headers.spans };
}
