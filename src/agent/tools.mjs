import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { PathPolicy, escapesRoot } from '../policy.mjs';
import { RedactionProjector, redactText, stripTerminalControls } from '../redact.mjs';
import { snapshotGitEnv } from '../git-snapshot.mjs';
import { globToRegExp, normalizePath } from '../glob.mjs';
import { statTimestamp } from '../stat-identity.mjs';
import { gitBinary } from '../git-binary.mjs';
import { REVIEW_PACKET_SCHEMA, reviewPacketProblems } from '../review-packet.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const MAX_READ_CAP = 256_000;
// The byte window a worker may request with read_file's `limit`. It is what the
// tool enforces (readCap) and what its schema and the worker brief advertise.
export const DEFAULT_READ_CAP = 64_000;
const MAX_OUTPUT_CAP = 128_000;
// One read_file page is closed at this many rendered characters, so it (not the
// larger readCap byte window) is the real segment a worker scans a file with.
// Turn-budget sizing is derived from it.
export const DEFAULT_OUTPUT_CAP = 24_000;
// One worker command may not consume a whole round's wall clock (30 minutes by
// default) for almost no spend; the loop deadline still aborts it sooner.
export const DEFAULT_COMMAND_TIMEOUT_SEC = 60;
export const MAX_COMMAND_TIMEOUT_SEC = 900;
const MAX_READ_PREFIX_SCAN = 8 * 1024 * 1024;
const MAX_EDITABLE_BYTES = 8 * 1024 * 1024;
const MAX_EDIT_ARG_CAP = 64_000;
// Advisory per-call size for file content a worker emits. A single response
// that streams a whole large file as tool arguments is the commonest cause of
// a provider output cap, after which the truncated call is dropped unrun.
export const INCREMENTAL_WRITE_BYTES = 6 * 1024;
export const INCREMENTAL_WRITE_LINES = 150;
const MAX_GREP_FILE_BYTES = 8 * 1024 * 1024;
const MAX_GREP_MATCHES = 300;
const MAX_DIRECTORY_ENTRIES = 500;
const MAX_DISCOVERED_FILES = 500;

const assertRelativeRepoPath = (input) => {
  if (typeof input !== 'string' || path.isAbsolute(input) || input.includes('\\') || /[\x00-\x1f\x7f]/.test(input))
    throw new Error('Path must be a slash-normalized relative repository path');
};
const MAX_WALK_ENTRIES = 10_000;
const MAX_WALK_DEPTH = 32;
const GIT_TIMEOUT_MS = 2_000;
const GIT_OUTPUT_CAP = 16_384;
const BIGINT_STAT_OPTIONS = Object.freeze({ bigint: true });
const execFileAsync = promisify(execFile);
const boundedInt = (value, fallback, max, name) => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(`${name} must be an integer between 0 and ${max}`);
  return value;
};
const capText = (value, cap) => {
  if (value.length <= cap) return value;
  // Reserve the dynamically sized marker first. In particular, `slice(-0)`
  // is the whole string, so a small/odd retained budget needs an explicit
  // zero-tail branch rather than the old head/tail interpolation.
  const maximumMarker = `\n…[${value.length} chars omitted]…\n`;
  const kept = Math.max(0, cap - maximumMarker.length);
  const tailLength = Math.floor(kept / 2);
  const headLength = kept - tailLength;
  const omitted = value.length - kept;
  const marker = `\n…[${omitted} chars omitted]…\n`;
  const tail = tailLength === 0 ? '' : value.slice(-tailLength);
  return `${value.slice(0, headLength)}${marker}${tail}`;
};
// Tool text crosses the provider boundary. Keep line structure but prevent
// terminal escapes/control injection and mask common accidental credentials.
const sanitizeToolText = (value) => redactText(stripTerminalControls(value));
const asText = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
const safeStatSize = (value) => {
  if (typeof value === 'bigint') return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
};
// A Windows path can have both an 8.3 spelling and a long-name spelling. Once
// both paths have been resolved by the filesystem, comparison is
// case-insensitive; lexical equality would reject the same directory on the
// hosted Windows runners.
const sameResolvedPath = (left, right) => {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
};
const schema = (name, description, properties, required) =>
  Object.freeze({
    type: 'function',
    function: Object.freeze({
      name,
      description,
      parameters: Object.freeze({
        type: 'object',
        properties: Object.freeze(properties),
        required: Object.freeze(required),
        additionalProperties: false,
      }),
    }),
  });
const str = { type: 'string' };
const EXECUTABLE_TOOL_NAMES = new Set(['read_file', 'list_dir', 'glob', 'grep', 'edit_file', 'write_file', 'run_command']);

const truncationMarker = (offset, size) => (offset < size ? `\n[truncated; next offset ${offset}]` : '');

// A page is selected from source spans rather than from already-rendered text.
// This keeps the offset authoritative even when a source credential becomes a
// shorter `[REDACTED]` projection. The producer feeds it from byte zero, so a
// direct caller cannot bypass redaction by starting inside a credential.
class ReadPage {
  constructor({ offset, limit, size, outputCap }) {
    this.offset = offset;
    this.limit = limit;
    this.size = size;
    this.outputCap = outputCap;
    this.effectiveStart = undefined;
    this.target = undefined;
    this.text = '';
    this.end = undefined;
    this.closed = false;
  }
  #begin(event) {
    if (this.effectiveStart !== undefined) return true;
    if (event.end <= this.offset) return false;
    // A scalar split by the raw caller offset is skipped (as older read_file
    // behavior did). A redaction span is different: rendering the whole
    // replacement is the only safe projection when the offset lands inside it.
    if (event.start < this.offset && !event.redacted) {
      this.effectiveStart = event.end;
      this.target = Math.min(this.size, this.effectiveStart + this.limit);
      return false;
    }
    this.effectiveStart = this.offset;
    this.target = Math.min(this.size, this.effectiveStart + this.limit);
    return true;
  }
  #append(event) {
    let rendered = event.text;
    const sourceEnd = Math.max(this.end ?? 0, event.end);
    let marker = truncationMarker(sourceEnd, this.size);
    if (this.text.length + rendered.length + marker.length > this.outputCap && event.redacted) {
      // Labels are normally short, but a hostile variable/header spelling
      // must never make a 128-char page unable to advance.
      rendered = '[REDACTED]';
      marker = truncationMarker(sourceEnd, this.size);
    }
    if (this.text.length + rendered.length + marker.length > this.outputCap) {
      this.closed = true;
      return;
    }
    this.text += rendered;
    this.end = sourceEnd;
  }
  accept(event) {
    if (this.closed || event.end <= event.start || !this.#begin(event)) return;
    const beginsAfterPage = event.start >= this.target;
    const endsBeforePage = event.end <= this.effectiveStart;
    if (beginsAfterPage || endsBeforePage) return;
    // A plain source scalar may extend through the byte limit; preserve it in
    // full rather than emit malformed UTF-8. Redaction spans deliberately
    // extend to the credential's true source end for the same reason.
    this.#append(event);
  }
  get needsBoundary() {
    return this.effectiveStart !== undefined && this.target !== undefined;
  }
  result() {
    if (this.end === undefined) return '';
    return this.text + truncationMarker(this.end, this.size);
  }
}

export const TOOL_DEFINITIONS = Object.freeze([
  schema(
    'read_file',
    `Read a bounded UTF-8 byte window of a repository file before editing it. limit is a byte count of at most ${DEFAULT_READ_CAP} per call (omit it for the default). Set lineNumbers true for exact 1-based source line numbers. If output ends [truncated; next offset N], continue with exactly offset N.`,
    {
      path: str,
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: DEFAULT_READ_CAP },
      lineNumbers: { type: 'boolean' },
    },
    ['path'],
  ),
  schema('list_dir', 'List a repository directory.', { path: str }, []),
  schema('glob', 'Find repository files matching a glob.', { pattern: { type: 'string', minLength: 1, maxLength: 1024 } }, ['pattern']),
  schema(
    'grep',
    'Search literal text in a readable repository directory or regular file (not regular expressions).',
    { pattern: { type: 'string', minLength: 1, maxLength: 4096 }, path: str },
    ['pattern'],
  ),
  schema(
    'edit_file',
    'Replace an exact string in one owned file you have read. After your own edit_file or write_file the file stays editable without another read, and several edit_file calls may share one response (they apply in order); read it again only after a command changed it or old_string is reported not found. Never pad text with long runs of spaces.',
    {
      path: str,
      old_string: { ...str, maxLength: MAX_EDIT_ARG_CAP },
      new_string: { ...str, maxLength: MAX_EDIT_ARG_CAP },
      replace_all: { type: 'boolean' },
    },
    ['path', 'old_string', 'new_string'],
  ),
  schema(
    'write_file',
    `Write one complete owned repository file. Put all source content in content, never in prose. Keep content to about ${INCREMENTAL_WRITE_LINES} lines or ${INCREMENTAL_WRITE_BYTES / 1024} KB per call: build a larger file in parts by writing a small first part, then calling write_file again with append true to add each next part to the end of that same file.`,
    {
      path: str,
      content: { type: 'string', maxLength: MAX_READ_CAP },
      append: {
        type: 'boolean',
        description:
          'true adds content to the end of an existing file that you wrote or read earlier in this job, instead of replacing it.',
      },
    },
    ['path', 'content'],
  ),
  schema(
    'run_command',
    'Run a focused build, test, or diagnostic command through the configured sandbox runner. Keep it narrow and quick (one test file or --test-name-pattern); the server runs the verifier itself after finish, so do not run the whole suite. Prefer read_file, list_dir, glob, or grep for routine file inspection.',
    {
      command: { type: 'string', minLength: 1, maxLength: 8192 },
      timeoutSec: { type: 'integer', minimum: 1, maximum: MAX_COMMAND_TIMEOUT_SEC },
    },
    ['command'],
  ),
  schema(
    'finish',
    'Call this ALONE: as the only tool call of its response, after every other needed tool result has returned. Never include it in a parallel batch; pairing it with grep, read_file or any other call rejects the entire response unrun. Finish the job with this mandatory tool call, not completion prose. Once the requested edits or analysis and necessary checks are complete, invoke this tool in your next response; do not end with a Markdown summary or print a tool-call example instead of invoking it. If a check is blocked or unavailable, record that in concerns and list only checks actually run in testsRun; still call finish when your in-scope work is ready. If a tool call failed and you cannot make that change, still call finish and name it in concerns; never answer with an empty response. The server runs any configured verifier after this call. Keep summary to 1-2 short sentences, at most 1500 characters. Put details in report. concerns and testsRun are arrays of strings, even for one item. Minimal call: {"summary":"Implemented the requested changes."}.',
    {
      summary: {
        type: 'string',
        minLength: 1,
        maxLength: 1500,
        description: '1-2 short sentences, at most 1500 characters. Move detailed findings to report.',
      },
      report: {
        type: 'string',
        maxLength: 256_000,
        description: 'Detailed findings beyond the short summary; required for read-only report jobs.',
      },
      concerns: {
        type: 'array',
        items: { type: 'string', maxLength: 1000 },
        maxItems: 100,
        description: 'An array of strings, even for one concern: ["..."]. Each at most 1000 characters; longer detail belongs in report.',
      },
      testsRun: {
        type: 'array',
        items: { type: 'string', maxLength: 1000 },
        maxItems: 100,
        description: 'An array of strings, even for one check: ["..."]. Only checks actually run.',
      },
      untouchedPaths: {
        type: 'array',
        maxItems: 256,
        description: 'After a completion check, confirm each untouched owned path with a specific reason why no edit is needed.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', minLength: 1, maxLength: 4096 },
            reason: { type: 'string', minLength: 1, maxLength: 1000 },
          },
          required: ['path', 'reason'],
        },
      },
      reviewPacket: REVIEW_PACKET_SCHEMA,
    },
    ['summary'],
  ),
]);

/** Return the exact schemas a particular job can actually execute. */
export function availableToolDefinitions({ allowCommand = true, readOnly = false, reviewPacket = false } = {}) {
  if (typeof allowCommand !== 'boolean' || typeof readOnly !== 'boolean' || typeof reviewPacket !== 'boolean')
    throw new TypeError('allowCommand, readOnly and reviewPacket must be boolean');
  return Object.freeze(
    TOOL_DEFINITIONS.filter(
      (tool) =>
        (allowCommand || tool.function.name !== 'run_command') && (!readOnly || !['edit_file', 'write_file'].includes(tool.function.name)),
    ).map((tool) => (reviewPacket || tool.function.name !== 'finish' ? tool : withoutReviewPacket(tool))),
  );
}
/** The finish schema without the opt-in reviewPacket property, for jobs that did not request one. */
function withoutReviewPacket(tool) {
  const { reviewPacket: _omitted, ...properties } = tool.function.parameters.properties;
  return Object.freeze({
    ...tool,
    function: Object.freeze({
      ...tool.function,
      parameters: Object.freeze({ ...tool.function.parameters, properties: Object.freeze(properties) }),
    }),
  });
}

/** PathPolicy is the sole authority for lexical/canonical scope and deny rules. */
export class LocalTools {
  constructor({
    repoPath,
    ownedPaths = [],
    extraWritable = [],
    denyRead = [],
    policy,
    runCommand,
    readCap = DEFAULT_READ_CAP,
    outputCap = DEFAULT_OUTPUT_CAP,
    lineNumbers = false,
    fileSystem = fs,
    gitExec = execFileAsync,
  } = {}) {
    if (!repoPath) throw new TypeError('repoPath is required');
    if (!Number.isSafeInteger(readCap) || readCap < 1 || readCap > MAX_READ_CAP) throw new TypeError(`readCap must be 1-${MAX_READ_CAP}`);
    if (!Number.isSafeInteger(outputCap) || outputCap < 128 || outputCap > MAX_OUTPUT_CAP)
      throw new TypeError(`outputCap must be 128-${MAX_OUTPUT_CAP}`);
    this.policy = policy ?? new PathPolicy({ repoPath, ownedPaths, extraWritable, denyRead });
    for (const method of ['resolve', 'assertReadable', 'assertWritable'])
      if (typeof this.policy[method] !== 'function') throw new TypeError(`policy.${method} is required`);
    if (
      !fileSystem ||
      typeof fileSystem.open !== 'function' ||
      typeof fileSystem.lstat !== 'function' ||
      typeof fileSystem.realpath !== 'function'
    )
      throw new TypeError('fileSystem must implement file operations');
    if (typeof gitExec !== 'function') throw new TypeError('gitExec must be a function');
    this.root = this.policy.repoPath;
    this.runner = runCommand;
    this.readCap = readCap;
    this.outputCap = outputCap;
    this.lineNumbers = lineNumbers;
    this.fs = fileSystem;
    this.gitExec = gitExec;
    this.readHashes = new Map();
    // Fingerprints of content this worker itself published. Only an append
    // consults them, so building a file in parts needs no re-read, while
    // edit_file and an overwrite keep their read-before-change rule.
    this.ownWrites = new Map();
  }
  #relative(canonical) {
    return path.relative(this.root, canonical).split(path.sep).join('/');
  }
  #identity(stat) {
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mode: stat.mode,
      mtime: statTimestamp(stat, 'mtime'),
      ctime: statTimestamp(stat, 'ctime'),
    };
  }
  #changedSinceRead(seen, raw, size, identity) {
    return seen.size !== size || seen.hash !== hash(raw) || !seen.identity || !this.#sameIdentity(identity, seen.identity);
  }
  #sameIdentity(left, right) {
    return (
      left.dev === right.dev &&
      left.ino === right.ino &&
      left.size === right.size &&
      left.mode === right.mode &&
      left.mtime === right.mtime &&
      left.ctime === right.ctime
    );
  }
  async #git(args) {
    // Ignore checks are a repository-controlled Git invocation. Give it the
    // same minimal plumbing environment as snapshots: no provider secrets,
    // ambient Git redirects, hooks, or fsmonitor helpers.
    const inertHooks = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const hardened = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${inertHooks}`, ...args];
    try {
      const env = snapshotGitEnv();
      const result = await this.gitExec(gitBinary(env), hardened, {
        cwd: this.root,
        env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_OUTPUT_CAP,
        windowsHide: true,
      });
      return { status: 0, stdout: result.stdout };
    } catch (error) {
      if (error?.code === 'ENOENT') return { status: 'ENOENT' };
      if (error?.killed || error?.code === 'ETIMEDOUT' || error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        throw new Error('Refusing write: Git ignore safety check did not complete');
      return { status: error?.code ?? 1 };
    }
  }
  async #rejectIgnoredUntracked(canonical) {
    const relative = this.#relative(canonical);
    // A LocalTools root is normally the repository root.  Still verify that
    // Git agrees before asking it to interpret ignore rules, so non-Git test
    // fixtures and ordinary directories keep their existing behavior.
    const repository = await this.#git(['rev-parse', '--is-inside-work-tree']);
    if (repository.status !== 0 || String(repository.stdout).trim() !== 'true') {
      // A .git directory and a linked-worktree .git *file* are both evidence
      // that this path is intended to be a repository. Do not silently skip
      // ignore protection when Git cannot prove the worktree state.
      try {
        await this.fs.lstat(path.join(this.root, '.git'));
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw new Error('Refusing write: Git ignore safety check is unavailable');
      }
      throw new Error('Refusing write: Git ignore safety check is unavailable');
    }
    // Check tracked status first: `--no-index` is needed for absent paths and
    // parent-directory ignore rules, but deliberately reports tracked files
    // as ignored too.  Tracked files remain legitimate write targets.
    const tracked = await this.#git(['ls-files', '--error-unmatch', '--', relative]);
    if (tracked.status === 0) return;
    if (tracked.status !== 1) throw new Error('Refusing write: Git tracked-file safety check failed');
    const ignored = await this.#git(['check-ignore', '--quiet', '--no-index', '--', relative]);
    if (ignored.status === 0) throw new Error(`Refusing write to Git-ignored untracked path: ${relative}`);
    if (ignored.status !== 1) throw new Error('Refusing write: Git ignore safety check failed');
  }
  #readable(input, { directory = false } = {}) {
    assertRelativeRepoPath(input);
    if (directory && (input === '.' || input === '')) return this.root; // root listing grants no child read
    const canonical = this.policy.assertReadable(input);
    if (directory) this.policy.assertReadable(path.posix.join(String(input), '.offload-directory-probe'));
    return canonical;
  }
  #writable(input) {
    assertRelativeRepoPath(input);
    return this.policy.assertWritable(input);
  }
  async #openText(canonical, logical, { writable = false } = {}) {
    // Re-check immediately before open. O_NOFOLLOW protects the final path on
    // POSIX; Windows does not expose it, so lstat/fstat identity comparison is
    // the portable best effort. Parent-directory replacement remains a narrow
    // filesystem race outside Node's descriptor-relative API.
    const current = writable ? this.#writable(logical) : this.#readable(logical);
    if (current !== canonical) throw new Error('Refusing path changed since policy check');
    const before = await this.fs.lstat(canonical, BIGINT_STAT_OPTIONS);
    if (before.isSymbolicLink()) throw new Error('Refusing symbolic link');
    if (!before.isFile()) throw new Error('Refusing non-regular file');
    const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW || 0;
    const nonBlock = process.platform === 'win32' ? 0 : constants.O_NONBLOCK || 0;
    const handle = await this.fs.open(canonical, constants.O_RDONLY | noFollow | nonBlock);
    try {
      const stat = await handle.stat(BIGINT_STAT_OPTIONS);
      // Windows supplies a file identity from fstat too.  Skipping this check
      // there turns the documented lstat/fstat fallback into a TOCTOU gap when
      // a reparse point or regular file is swapped between the policy check and
      // open.  O_NOFOLLOW is unavailable on Windows, but identity comparison is
      // still meaningful and is the portable best available guard.
      if (!stat.isFile() || before.dev !== stat.dev || before.ino !== stat.ino) throw new Error('Refusing path changed while opening');
      const size = safeStatSize(stat.size);
      if (size === undefined) throw new Error('Refusing file too large to address safely');
      return { handle, size, mode: Number(stat.mode), identity: this.#identity(stat) };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }
  async #prepareWriteParent(logical, canonical) {
    // `mkdir(..., { recursive: true })` follows a substituted intermediate
    // symlink.  Besides escaping the repository, that can create a directory
    // outside it before the later atomic-write check notices the redirect.
    // Walk each logical parent explicitly, resolving every existing component
    // before creating the next one.  Internal symlinks remain supported only
    // when their canonical target remains inside the repository.
    const parentParts = normalizePath(logical).split('/').slice(0, -1);
    // Use the filesystem's spelling of the root for the whole walk. On
    // Windows, `realpath` may expand an 8.3 temp-directory alias while the
    // original caller path remains short; that is not a repository swap.
    const root = await this.fs.realpath(this.root);
    let cursor = root;
    for (const part of parentParts) {
      if (!part || part === '.' || part === '..') throw new Error('Refusing invalid write parent');
      const candidate = path.join(cursor, part);
      try {
        const details = await this.fs.lstat(candidate);
        if (!details.isDirectory() && !details.isSymbolicLink()) throw new Error('Refusing non-directory write parent');
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        // The parent was just canonicalized in the previous iteration.  Use
        // a non-recursive create so an unchecked descendant can never be
        // traversed by this operation.
        await this.fs.mkdir(candidate, { mode: 0o700 });
      }
      let resolved;
      try {
        resolved = await this.fs.realpath(candidate);
      } catch {
        throw new Error('Refusing write parent changed while creating');
      }
      const rel = path.relative(root, resolved);
      if (escapesRoot(rel)) throw new Error('Refusing write outside repository');
      const details = await this.fs.lstat(resolved);
      if (!details.isDirectory() || details.isSymbolicLink()) throw new Error('Refusing invalid write parent');
      cursor = resolved;
    }
    // A writable path may resolve through a safe internal symlink.  Confirm
    // the parent we prepared is exactly the parent selected by PathPolicy;
    // otherwise a concurrent replacement changed the logical destination.
    const expected = await this.fs.realpath(path.dirname(canonical));
    if (!sameResolvedPath(cursor, expected)) throw new Error('Refusing write parent changed since policy check');
  }
  async #atomicWrite(logical, canonical, content, { mode = 0o600, expected, staleLabel = 'edit' } = {}) {
    const current = this.#writable(logical);
    if (current !== canonical) throw new Error('Refusing path changed since policy check');
    const parent = await this.fs.realpath(path.dirname(canonical));
    const root = await this.fs.realpath(this.root);
    const rel = path.relative(root, parent);
    if (escapesRoot(rel)) throw new Error('Refusing write outside repository');
    const temp = path.join(parent, `.${path.basename(canonical)}.${process.pid}.${randomUUID()}.offload.tmp`);
    let handle;
    try {
      handle = await this.fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
      await handle.writeFile(content, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await this.fs.chmod(temp, mode);
      if (this.#writable(logical) !== canonical) throw new Error('Refusing path changed before replace');
      if (expected?.absent) {
        try {
          await this.fs.lstat(canonical);
          throw new Error(`Refusing stale ${staleLabel}: target appeared before publication`);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      } else if (expected) {
        const current = await this.fs.lstat(canonical, BIGINT_STAT_OPTIONS);
        if (current.isSymbolicLink() || !this.#sameIdentity(this.#identity(current), expected))
          throw new Error(`Refusing stale ${staleLabel}: file changed before replace`);
      }
      // Ignore rules are repository-controlled state too. Re-check at the
      // publication boundary so a concurrent .gitignore update cannot turn a
      // just-created worker artifact into invisible ignored output.
      await this.#rejectIgnoredUntracked(canonical);
      if (expected?.absent) {
        // `rename` overwrites on POSIX, so it cannot publish a new file after
        // an absence check. A same-directory hard link has no-replace
        // semantics on POSIX and NTFS: EEXIST preserves a concurrent creator.
        try {
          await this.fs.link(temp, canonical);
        } catch (error) {
          if (error?.code === 'EEXIST') throw new Error(`Refusing stale ${staleLabel}: target appeared before publication`);
          throw new Error(`Refusing ${staleLabel}: cannot publish a new file without replacing an existing target`);
        }
        // The destination is already atomically published. A leftover temp
        // is preferable to reporting a false failure after successful link.
        try {
          await this.fs.unlink(temp);
        } catch {}
      } else {
        // The final ignore query awaits a child process. Rebind the atomic
        // replacement to the target identity again afterwards so a human
        // write during that query cannot be silently overwritten by rename.
        const current = await this.fs.lstat(canonical, BIGINT_STAT_OPTIONS);
        if (current.isSymbolicLink() || !this.#sameIdentity(this.#identity(current), expected))
          throw new Error(`Refusing stale ${staleLabel}: file changed before replace`);
        await this.fs.rename(temp, canonical);
      }
      // Best effort metadata durability; directory fsync is not supported on
      // Windows and some filesystems, where rename still remains atomic.
      if (process.platform !== 'win32') {
        let directory;
        try {
          directory = await this.fs.open(parent, constants.O_RDONLY);
          await directory.sync();
        } catch {
        } finally {
          await directory?.close();
        }
      }
    } catch (error) {
      try {
        await handle?.close();
      } catch {}
      try {
        await this.fs.unlink(temp);
      } catch {}
      throw error;
    }
  }
  #decode(bytes) {
    if (bytes.includes(0)) throw new Error('Refusing binary file');
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error('Refusing invalid UTF-8 file');
    }
  }
  async #readProjection(handle, size, offset, limit) {
    if (offset > MAX_READ_PREFIX_SCAN || limit > MAX_READ_PREFIX_SCAN - offset)
      throw new Error(`Refusing read: requested offset and limit exceed the ${MAX_READ_PREFIX_SCAN}-byte safe prefix scan cap`);
    const page = new ReadPage({ offset, limit, size, outputCap: this.outputCap });
    const projector = new RedactionProjector((span) => page.accept(span));
    const scanLimit = Math.min(size, MAX_READ_PREFIX_SCAN);
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, scanLimit)));
    let position = 0;
    const scalar = Buffer.allocUnsafe(4);
    let scalarStart = 0;
    let scalarLength = 0;
    let scalarSize = 0;
    let firstScalar = true;
    // Keep a leading BOM as a real scalar. The default decoder strips it and
    // would otherwise produce an empty token that the projector rejects.
    const scalarDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const expectedLength = (byte) => {
      if (byte <= 0x7f) return 1;
      if (byte >= 0xc2 && byte <= 0xdf) return 2;
      if (byte >= 0xe0 && byte <= 0xef) return 3;
      if (byte >= 0xf0 && byte <= 0xf4) return 4;
      throw new Error('Refusing invalid UTF-8 file');
    };
    const pushByte = (byte, start, end) => {
      if (byte === 0) throw new Error('Refusing binary file');
      if (scalarLength === 0) {
        scalarStart = start;
        scalarLength = expectedLength(byte);
        scalar[0] = byte;
        scalarSize = 1;
      } else {
        if ((byte & 0xc0) !== 0x80) throw new Error('Refusing invalid UTF-8 file');
        scalar[scalarSize++] = byte;
      }
      if (scalarSize !== scalarLength) return false;
      let char;
      try {
        char = scalarLength === 1 ? String.fromCharCode(scalar[0]) : scalarDecoder.decode(scalar.subarray(0, scalarLength));
      } catch {
        throw new Error('Refusing invalid UTF-8 file');
      }
      scalarLength = 0;
      scalarSize = 0;
      // Match the historical full-window decoder: omit only a leading UTF-8
      // BOM, while still advancing its raw source span. Embedded BOMs remain
      // ordinary visible Unicode scalars.
      if (firstScalar && char === '\uFEFF') projector.skip(scalarStart, end);
      else projector.push(char, scalarStart, end);
      firstScalar = false;
      return true;
    };
    while (position < scanLimit) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, scanLimit - position), position);
      if (!bytesRead) throw new Error('File changed while being read');
      for (let index = 0; index < bytesRead; index++) {
        const start = position + index;
        const completedScalar = pushByte(buffer[index], start, start + 1);
        if (page.closed) return page.result();
        // Limit is a source-byte window, extended only to the end of one UTF-8
        // scalar or an already-recognized redaction/terminal-control span.
        if (completedScalar && page.needsBoundary && start + 1 >= page.target) {
          projector.flushBoundary();
          if (page.closed) return page.result();
          if (projector.canStopAtBoundary) return page.result();
        }
      }
      position += bytesRead;
    }
    if (scanLimit < size)
      throw new Error(`Refusing read: requested page requires scanning beyond the ${MAX_READ_PREFIX_SCAN}-byte safe prefix scan cap`);
    if (scalarLength !== 0) throw new Error('Refusing invalid UTF-8 file');
    projector.finish(size);
    return page.result();
  }
  async #hashText(handle, size) {
    const digest = createHash('sha256');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, size)));
    let position = 0;
    while (position < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
      if (!bytesRead) throw new Error('File changed while being read');
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) throw new Error('Refusing binary file');
      try {
        decoder.decode(bytes, { stream: position + bytesRead < size });
      } catch {
        throw new Error('Refusing invalid UTF-8 file');
      }
      digest.update(bytes);
      position += bytesRead;
    }
    try {
      decoder.decode();
    } catch {
      throw new Error('Refusing invalid UTF-8 file');
    }
    return digest.digest('hex');
  }
  async #readAll(handle, size) {
    const bytes = Buffer.allocUnsafe(size);
    let position = 0;
    while (position < size) {
      const { bytesRead } = await handle.read(bytes, position, size - position, position);
      if (!bytesRead) throw new Error('File changed while being read');
      position += bytesRead;
    }
    return bytes;
  }
  async #lineNumberAt(handle, offset) {
    let newlines = 0;
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, offset)));
    for (let position = 0; position < offset;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, offset - position), position);
      if (!bytesRead) throw new Error('File changed while being read');
      for (let index = 0; index < bytesRead; index++) if (buffer[index] === 10) newlines++;
      position += bytesRead;
    }
    return newlines + 1;
  }
  async read_file({ path: file, offset, limit, lineNumbers = this.lineNumbers } = {}) {
    if (typeof lineNumbers !== 'boolean') throw new Error('lineNumbers must be a boolean');
    const canonical = this.#readable(file);
    const { handle, size, identity } = await this.#openText(canonical, file);
    try {
      const start = boundedInt(offset, 0, size, 'offset');
      const window = boundedInt(limit, this.readCap, this.readCap, 'limit');
      let output = await this.#readProjection(handle, size, start, window);
      if (lineNumbers) {
        let line = await this.#lineNumberAt(handle, start);
        output = output
          .split('\n')
          .map((text, index, lines) => {
            if (index === lines.length - 1 && /^\[truncated; next offset \d+\]$/.test(text)) return text;
            if (index === lines.length - 1 && text === '') return text;
            return `${String(line++).padStart(6)} | ${text}`;
          })
          .join('\n');
      }
      // Retain a full content fingerprint only for files we will permit an
      // exact edit on.  It is streamed, never loaded as one unbounded string.
      if (size <= MAX_EDITABLE_BYTES) {
        const fingerprint = await this.#hashText(handle, size);
        const afterHash = await handle.stat(BIGINT_STAT_OPTIONS);
        const finalPath = await this.fs.lstat(canonical, BIGINT_STAT_OPTIONS);
        if (!this.#sameIdentity(identity, this.#identity(afterHash)) || !this.#sameIdentity(identity, this.#identity(finalPath)))
          throw new Error('File changed while being read');
        this.readHashes.set(canonical, { hash: fingerprint, size, identity: this.#identity(afterHash) });
      } else this.readHashes.set(canonical, { size, tooLarge: true });
      return output;
    } finally {
      await handle.close();
    }
  }
  unreadRelevantPaths(entries = []) {
    const normalized = new Set([...this.readHashes.keys()].map((file) => this.#relative(file)));
    return (entries ?? []).flatMap((entry) => {
      if (typeof entry !== 'string') return [];
      const raw = entry.replace(/ \(read_file offset .*\)$/, '');
      const match = /^(.*?):\d{1,7}-\d{1,7}$/.exec(raw);
      const file = match?.[1] ?? raw;
      if (!file || /[*?{}]/.test(file) || normalized.has(file)) return [];
      return [file];
    });
  }
  /**
   * Server-only (deliberately absent from the advertised tool definitions):
   * translate a 1-based inclusive line range into the byte offset and length
   * read_file needs, so the worker prompt can say where to start instead of
   * scanning from byte zero. Applies read_file's own path, deny and symlink
   * checks and never returns file content. Null when the range starts past the
   * end of the file or beyond what read_file can address.
   */
  async lineByteWindow({ path: file, startLine, endLine } = {}) {
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine)
      throw new Error('startLine and endLine must be integers with 1 <= startLine <= endLine');
    const canonical = this.#readable(file);
    const { handle, size } = await this.#openText(canonical, file);
    try {
      const scanLimit = Math.min(size, MAX_READ_PREFIX_SCAN);
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, scanLimit)));
      let offset = startLine === 1 ? 0 : undefined;
      let end;
      let newlines = 0;
      for (let position = 0; position < scanLimit && end === undefined;) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, scanLimit - position), position);
        if (!bytesRead) throw new Error('File changed while being read');
        for (let index = 0; index < bytesRead; index++) {
          const byte = buffer[index];
          if (byte === 0) throw new Error('Refusing binary file');
          if (byte !== 0x0a) continue;
          newlines += 1;
          if (newlines === startLine - 1) offset = position + index + 1;
          if (newlines === endLine) {
            end = position + index + 1;
            break;
          }
        }
        position += bytesRead;
      }
      // A start on or after the end of the data (including the empty line after
      // a trailing newline) addresses nothing, and read_file refuses pages whose
      // window reaches past its prefix-scan cap.
      if (offset === undefined || offset >= size || offset > MAX_READ_PREFIX_SCAN - this.readCap) return null;
      return { offset, bytes: (end ?? scanLimit) - offset };
    } finally {
      await handle.close();
    }
  }
  async list_dir({ path: dir = '.' } = {}) {
    const canonical = this.#readable(dir, { directory: true });
    const safe = [];
    let visited = 0,
      truncated = false;
    const handle = await this.fs.opendir(canonical);
    try {
      for await (const entry of handle) {
        if (entry.name === '.git') continue;
        if (++visited > MAX_DIRECTORY_ENTRIES) {
          truncated = true;
          break;
        }
        const child = dir === '.' || dir === '' ? entry.name : `${dir.replace(/\/$/, '')}/${entry.name}`;
        try {
          this.#readable(child, { directory: entry.isDirectory() });
          safe.push(entry);
        } catch {
          /* hide protected paths */
        }
      }
    } finally {
      await handle.close().catch(() => {});
    }
    return (
      sanitizeToolText(safe.map((e) => `${e.isDirectory() ? 'd' : 'f'} ${e.name}`).join('\n')) +
      (truncated ? `\n[truncated after ${MAX_DIRECTORY_ENTRIES} entries]` : '')
    );
  }
  async #discoverFiles({ pattern = '**', base = '.' } = {}) {
    const matches = globToRegExp(pattern);
    const root = this.#readable(base, { directory: true });
    const found = [];
    let visited = 0,
      truncated = false;
    const walk = async (absolute, logical = '', depth = 0) => {
      if (depth > MAX_WALK_DEPTH) {
        truncated = true;
        return;
      }
      let handle;
      try {
        handle = await this.fs.opendir(absolute);
      } catch {
        return;
      }
      try {
        for await (const entry of handle) {
          if (++visited > MAX_WALK_ENTRIES) {
            truncated = true;
            return;
          }
          if (entry.name === '.git') continue;
          const child = logical ? `${logical}/${entry.name}` : entry.name;
          try {
            this.#readable(child, { directory: entry.isDirectory() });
          } catch {
            continue;
          }
          if (entry.isDirectory()) await walk(this.policy.resolve(child), child, depth + 1);
          else if (matches.test(child)) found.push(child);
          if (found.length >= MAX_DISCOVERED_FILES) {
            truncated = true;
            return;
          }
        }
      } finally {
        await handle.close().catch(() => {});
      }
    };
    await walk(root, base === '.' || base === '' ? '' : base.replace(/\/$/, ''));
    return { files: found, truncated };
  }
  async glob({ pattern } = {}) {
    if (typeof pattern !== 'string' || !pattern || pattern.includes('\\') || pattern.length > 1024)
      throw new Error('pattern must be a slash-normalized non-empty string up to 1024 chars');
    const { files: found, truncated } = await this.#discoverFiles({ pattern });
    return sanitizeToolText(found.join('\n')) + (truncated ? '\n[truncated: result, traversal, or depth limit reached]' : '');
  }
  async grep({ pattern, path: base = '.' } = {}) {
    if (typeof pattern !== 'string' || !pattern || pattern.length > 4096)
      throw new Error('pattern must be a non-empty string up to 4096 chars');
    const lines = [];
    let skippedLarge = false,
      matchesTruncated = false;
    const result = (discoveryTruncated = false) =>
      capText(
        sanitizeToolText(
          `${lines.join('\n')}${matchesTruncated ? `\n[truncated after ${MAX_GREP_MATCHES} matches]` : ''}${discoveryTruncated ? '\n[file discovery truncated before all files were searched]' : ''}${skippedLarge ? `\n[files truncated at ${MAX_GREP_FILE_BYTES} bytes each]` : ''}`,
        ),
        this.outputCap,
      );
    const searchFile = async (file, suppliedCanonical) => {
      try {
        const canonical = suppliedCanonical ?? this.#readable(file);
        const { handle, size } = await this.#openText(canonical, file);
        try {
          const decoder = new TextDecoder('utf-8', { fatal: true });
          const buffer = Buffer.allocUnsafe(64 * 1024);
          let position = 0,
            tail = '',
            tailLine = 1;
          let projected = '',
            sourceOffset = 0,
            sourceLine = 1,
            projectedLine = 1;
          // Redact from the beginning of the file before retaining chunks or
          // slicing snippets. Otherwise a match far inside a long credential
          // loses the API_KEY=/Bearer prefix that makes it recognizable.
          const projector = new RedactionProjector(({ text }) => {
            // An OSC terminal sequence can hide source newlines. Preserve
            // their count so grep still reports the original file's lines.
            if (sourceLine > projectedLine) {
              projected += '\n'.repeat(sourceLine - projectedLine);
              projectedLine = sourceLine;
            }
            projected += text;
            if (text === '\n') projectedLine++;
          });
          const project = (text) => {
            for (const char of text) {
              projector.push(char, sourceOffset, sourceOffset + char.length);
              sourceOffset += char.length;
              if (char === '\n') sourceLine++;
            }
          };
          const searchText = () => {
            const priorTailLength = tail.length;
            const combined = tail + projected;
            projected = '';
            let from = 0;
            while (true) {
              const index = combined.indexOf(pattern, from);
              if (index < 0) break;
              if (index + pattern.length > priorTailLength) {
                const line = tailLine + (combined.slice(0, index).match(/\n/g)?.length ?? 0);
                const snippet = combined
                  .slice(Math.max(0, index - 120), Math.min(combined.length, index + pattern.length + 120))
                  .replaceAll('\n', '↩');
                lines.push(`${file}:${line}:${snippet}`);
                if (lines.length >= MAX_GREP_MATCHES) {
                  matchesTruncated = true;
                  return;
                }
              }
              from = index + Math.max(1, pattern.length);
            }
            const keep = Math.min(Math.max(pattern.length - 1, 4), combined.length);
            const cut = combined.length - keep;
            tailLine += combined.slice(0, cut).match(/\n/g)?.length ?? 0;
            tail = combined.slice(cut);
          };
          const scanLimit = Math.min(size, MAX_GREP_FILE_BYTES);
          while (position < scanLimit) {
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, scanLimit - position), position);
            if (!bytesRead) break;
            const bytes = buffer.subarray(0, bytesRead);
            if (bytes.includes(0)) throw new Error('binary');
            let text;
            try {
              text = decoder.decode(bytes, { stream: true });
            } catch {
              throw new Error('invalid utf8');
            }
            project(text);
            searchText();
            if (matchesTruncated) return;
            position += bytesRead;
          }
          try {
            // A byte cap may split a scalar. Omit that incomplete scalar;
            // only an actual EOF must pass the decoder's final validation.
            if (scanLimit === size) project(decoder.decode());
            projector.finish(sourceOffset);
            searchText();
          } catch {
            /* invalid tail: omit file */
          }
          if (size > scanLimit) skippedLarge = true;
        } finally {
          await handle.close();
        }
      } catch {
        /* unreadable/non-text */
      }
    };
    if (base !== '.' && base !== '') {
      // Authorize the exact file before inspecting its type. This preserves
      // canonical path and deny-list checks and prevents a file request from
      // becoming an implicit directory traversal.
      const canonical = this.#readable(base);
      const details = await this.fs.lstat(canonical);
      if (details.isFile()) {
        await searchFile(base, canonical);
        return result();
      }
      if (!details.isDirectory()) throw new Error('grep path must be a readable regular file or directory');
    }
    const { files, truncated: discoveryTruncated } = await this.#discoverFiles({ base });
    for (const file of files) {
      await searchFile(file);
      if (matchesTruncated) break;
    }
    return result(discoveryTruncated);
  }
  async edit_file({ path: file, old_string, new_string, replace_all = false } = {}) {
    if (typeof old_string !== 'string' || typeof new_string !== 'string' || typeof replace_all !== 'boolean')
      throw new Error('edit arguments are invalid');
    // Its own message: "invalid" sent a worker hunting for a type error when
    // its new_string was a table row padded with 100,000 spaces.
    if (old_string.length > MAX_EDIT_ARG_CAP || new_string.length > MAX_EDIT_ARG_CAP)
      throw new Error(`edit arguments are too large (over ${MAX_EDIT_ARG_CAP} characters)`);
    const canonical = this.#writable(file);
    await this.#rejectIgnoredUntracked(canonical);
    // The worker's own last write counts as its read: it produced that exact
    // text, and the fingerprint check below still refuses the edit when a
    // command or anything else has changed the file since.
    const seen = this.readHashes.get(canonical) ?? this.ownWrites.get(canonical);
    if (!seen) throw new Error(`Refusing edit without prior read: ${this.#relative(canonical)}`);
    const { handle, size, mode, identity } = await this.#openText(canonical, file, { writable: true });
    let before;
    try {
      if (size > MAX_EDITABLE_BYTES) throw new Error(`Refusing edit of file larger than ${MAX_EDITABLE_BYTES} bytes`);
      const raw = await this.#readAll(handle, size);
      before = this.#decode(raw);
      if (this.#changedSinceRead(seen, raw, size, identity))
        throw new Error(`Refusing stale edit: ${this.#relative(canonical)} changed since read`);
    } finally {
      await handle.close();
    }
    if (!old_string) throw new Error('old_string must not be empty');
    const hits = before.split(old_string).length - 1;
    if (!hits) throw new Error('old_string was not found');
    if (!replace_all && hits !== 1) throw new Error(`old_string must match exactly once (matched ${hits})`);
    const eol = before.includes('\r\n') ? '\r\n' : '\n';
    const replacement = new_string.replace(/\r\n|\r|\n/g, eol);
    const after = replace_all ? before.split(old_string).join(replacement) : before.replace(old_string, () => replacement);
    await this.#atomicWrite(file, canonical, after, { mode: mode & 0o777, expected: identity });
    this.readHashes.delete(canonical);
    await this.#recordOwnWrite(canonical, Buffer.from(after, 'utf8'));
    return `Edited ${this.#relative(canonical)} (${replace_all ? hits : 1} replacement${hits === 1 ? '' : 's'}).`;
  }
  async write_file({ path: file, content, append = false } = {}) {
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_READ_CAP)
      throw new Error(`content must be a string up to ${MAX_READ_CAP} UTF-8 bytes`);
    if (typeof append !== 'boolean') throw new Error('append must be a boolean');
    const canonical = this.#writable(file);
    await this.#rejectIgnoredUntracked(canonical);
    if (append) return this.#appendFile(file, canonical, content);
    await this.#prepareWriteParent(file, canonical);
    let mode = 0o600,
      expected = { absent: true };
    try {
      const existing = await this.fs.lstat(canonical);
      if (existing.isSymbolicLink()) throw new Error('Refusing symbolic link');
      if (!existing.isFile()) throw new Error('Refusing non-regular file');
      const seen = this.readHashes.get(canonical);
      if (!seen) throw new Error(`Refusing overwrite without prior complete read: ${this.#relative(canonical)}`);
      const opened = await this.#openText(canonical, file, { writable: true });
      try {
        if (opened.size > MAX_EDITABLE_BYTES || seen.tooLarge)
          throw new Error(`Refusing overwrite of file larger than ${MAX_EDITABLE_BYTES} bytes`);
        const raw = await this.#readAll(opened.handle, opened.size);
        this.#decode(raw);
        if (this.#changedSinceRead(seen, raw, opened.size, opened.identity))
          throw new Error(`Refusing stale write: ${this.#relative(canonical)} changed since read`);
        mode = opened.mode & 0o777;
        expected = opened.identity;
      } finally {
        await opened.handle.close();
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await this.#atomicWrite(file, canonical, content, { mode, expected, staleLabel: 'write' });
    this.readHashes.delete(canonical);
    await this.#recordOwnWrite(canonical, Buffer.from(content, 'utf8'));
    return `Wrote ${this.#relative(canonical)} (${content.length} chars).`;
  }
  // Best effort: a missing record only means the next append needs a read.
  async #recordOwnWrite(canonical, bytes) {
    this.ownWrites.delete(canonical);
    try {
      const stat = await this.fs.lstat(canonical, BIGINT_STAT_OPTIONS);
      if (!stat.isFile() || stat.isSymbolicLink() || Number(stat.size) !== bytes.length) return;
      this.ownWrites.set(canonical, { hash: hash(bytes), size: bytes.length, identity: this.#identity(stat) });
    } catch {}
  }
  // Appends keep every write_file guarantee: an owned, non-ignored regular
  // text file, an unchanged fingerprint since the worker last read or wrote
  // it, and an atomic identity-checked replacement. Raw bytes are kept, so
  // an existing byte-order mark or line ending style survives untouched.
  async #appendFile(file, canonical, content) {
    let existing;
    try {
      existing = await this.fs.lstat(canonical);
    } catch (error) {
      if (error?.code === 'ENOENT') throw new Error(`Refusing append to missing file: ${this.#relative(canonical)}`);
      throw error;
    }
    if (existing.isSymbolicLink()) throw new Error('Refusing symbolic link');
    if (!existing.isFile()) throw new Error('Refusing non-regular file');
    const seen = this.readHashes.get(canonical) ?? this.ownWrites.get(canonical);
    if (!seen) throw new Error(`Refusing append without prior read or write: ${this.#relative(canonical)}`);
    const addition = Buffer.from(content, 'utf8');
    const { handle, size, mode, identity } = await this.#openText(canonical, file, { writable: true });
    let raw;
    try {
      if (seen.tooLarge || size + addition.length > MAX_EDITABLE_BYTES)
        throw new Error(`Refusing append of file larger than ${MAX_EDITABLE_BYTES} bytes`);
      raw = await this.#readAll(handle, size);
      this.#decode(raw);
      if (this.#changedSinceRead(seen, raw, size, identity))
        throw new Error(`Refusing stale append: ${this.#relative(canonical)} changed since read`);
    } finally {
      await handle.close();
    }
    const after = Buffer.concat([raw, addition]);
    await this.#atomicWrite(file, canonical, after, { mode: mode & 0o777, expected: identity, staleLabel: 'append' });
    this.readHashes.delete(canonical);
    await this.#recordOwnWrite(canonical, after);
    return `Appended to ${this.#relative(canonical)} (${content.length} chars; now ${after.length} bytes).`;
  }
  async run_command({ command, timeoutSec = DEFAULT_COMMAND_TIMEOUT_SEC } = {}, { signal } = {}) {
    if (typeof command !== 'string' || !command || command.length > 8192)
      throw new Error('command must be a non-empty string up to 8192 chars');
    // An over-long request is clamped, as the loop's batch limit already does,
    // rather than rejected: the rejection has no hint, so a worker re-sending
    // the same call would trip the loop guard and end FAILED.
    const timeout = boundedInt(
      Number.isSafeInteger(timeoutSec) && timeoutSec > MAX_COMMAND_TIMEOUT_SEC ? MAX_COMMAND_TIMEOUT_SEC : timeoutSec,
      DEFAULT_COMMAND_TIMEOUT_SEC,
      MAX_COMMAND_TIMEOUT_SEC,
      'timeoutSec',
    );
    if (typeof this.runner !== 'function') throw new Error('run_command requires a configured sandbox runner');
    // The loop's single deadline signal is deliberately forwarded rather than
    // manufacturing a per-tool timeout.  The runner owns process-group
    // termination, so this abort reaches a command that is already running.
    return capText(
      sanitizeToolText(asText(await this.runner({ command, timeoutSec: timeout, cwd: this.root, policy: this.policy, signal }))),
      this.outputCap,
    );
  }
  async execute(name, args = {}, options = {}) {
    if (name === 'finish') {
      const list = (value) =>
        value === undefined ||
        (Array.isArray(value) && value.length <= 100 && value.every((item) => typeof item === 'string' && item.length <= 1000));
      const valid =
        typeof args.summary === 'string' &&
        args.summary.length > 0 &&
        args.summary.length <= 1500 &&
        (args.report === undefined || (typeof args.report === 'string' && args.report.length <= 256_000)) &&
        list(args.concerns) &&
        list(args.testsRun) &&
        validUntouchedPaths(args.untouchedPaths) &&
        (args.reviewPacket === undefined || reviewPacketProblems(args.reviewPacket).length === 0);
      if (!valid)
        throw new Error(
          'finish requires a 1-1500 character summary, optional 256000 character report, and up to 100 short string concerns/testsRun entries',
        );
      return {
        finish: {
          summary: args.summary,
          ...(args.report !== undefined ? { report: args.report } : {}),
          concerns: [...(args.concerns ?? []), ...(args.untouchedPaths ?? []).map(({ path, reason }) => `Unchanged ${path}: ${reason}`)],
          testsRun: args.testsRun ?? [],
          ...(args.untouchedPaths ? { untouchedPaths: args.untouchedPaths } : {}),
          ...(args.reviewPacket !== undefined ? { reviewPacket: args.reviewPacket } : {}),
        },
      };
    }
    if (!EXECUTABLE_TOOL_NAMES.has(name)) throw new Error(`Unknown tool: ${name}`);
    const fn = this[name];
    return asText(await fn.call(this, args, options));
  }
}
export const isReadOnlyTool = (name) => ['read_file', 'list_dir', 'glob', 'grep'].includes(name);

export const validUntouchedPaths = (value) =>
  value === undefined ||
  (Array.isArray(value) &&
    value.length <= 256 &&
    value.every(
      (entry) =>
        entry &&
        typeof entry.path === 'string' &&
        entry.path.trim().length > 0 &&
        entry.path.length <= 4096 &&
        typeof entry.reason === 'string' &&
        entry.reason.trim().length > 0 &&
        entry.reason.length <= 1000 &&
        Object.keys(entry).every((key) => ['path', 'reason'].includes(key)),
    ) &&
    new Set(value.map((entry) => entry.path)).size === value.length);

const finishListProblem = (name, value) =>
  value === undefined ||
  (Array.isArray(value) && value.length <= 100 && value.every((item) => typeof item === 'string' && item.length <= 1000))
    ? []
    : [`${name} must be an array of at most 100 strings of at most 1000 characters each, even for one item: ["..."]`];
/**
 * What is wrong with finish arguments, field by field. The text is fixed apart
 * from a length, so nothing provider-controlled reaches a correction, and it
 * names only the fields at fault: a worker told to fix the wrong one repeats
 * the mistake and loses a correct diff to the finish protocol.
 */
export function finishArgumentProblems(value) {
  const { summary, report, concerns, testsRun, untouchedPaths, reviewPacket } = value;
  return [
    ...(typeof summary !== 'string' || summary.length === 0
      ? ['summary is required: a string of 1-1500 characters']
      : summary.length > 1500
        ? [`summary has ${summary.length} characters and the limit is 1500: keep 1-2 sentences and move details to report`]
        : []),
    ...(report === undefined || (typeof report === 'string' && report.length <= 256_000)
      ? []
      : ['report must be a string of at most 256000 characters']),
    ...finishListProblem('concerns', concerns),
    ...finishListProblem('testsRun', testsRun),
    ...(validUntouchedPaths(untouchedPaths) ? [] : ['untouchedPaths must be an array of {path, reason} objects']),
    ...(reviewPacket === undefined ? [] : reviewPacketProblems(reviewPacket)),
  ];
}
/** A lone string where finish takes a list says the same thing as a list of one; only the shape is wrong. */
export function normalizeFinishArgs(value) {
  const normalized = { ...value };
  for (const name of ['concerns', 'testsRun'])
    if (typeof normalized[name] === 'string') normalized[name] = normalized[name] ? [normalized[name]] : [];
  return normalized;
}
