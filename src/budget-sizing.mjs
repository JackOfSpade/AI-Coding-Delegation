import { lstat } from 'node:fs/promises';
import { DEFAULT_OUTPUT_CAP } from './agent/tools.mjs';
import { OFFLOAD_DEEPSEEK_LATEST_FLASH, OFFLOAD_DEEPSEEK_MODEL, isDeepSeekEndpoint } from './model-policy.mjs';

// Turn-budget sizing. The worker reads a file one read_file page at a time, so
// the number of turns it needs is dominated by file size, not by how many
// files there are. This module only measures (stat, never content) and does
// arithmetic; it holds no job state and is not a spending authority. USD
// remains the real ceiling and the reservation/estimator logic is untouched.

/** One read_file page: the rendered-character cap, which is the effective segment. */
export const READ_SEGMENT = DEFAULT_OUTPUT_CAP;
/** What one page actually carries: the cap includes the "[truncated; next offset N]" marker (about 33 characters). */
export const PAGE_PAYLOAD = READ_SEGMENT - 40;
/** Run tests, call finish, and slack for one retry (write jobs). */
export const TURN_BASE_WRITE = 6;
/** Call finish and slack (report jobs). */
export const TURN_BASE_REPORT = 2;
/** A few list_dir/glob/grep turns before the first read. */
export const TURN_EXPLORE = 4;
/**
 * Pages an owned test file is expected to cost when the worker only extends it
 * (owned, never named in relevantPaths): the head for imports and helpers, one
 * neighbouring case to copy, and the tail to append to. Such files are rarely
 * read whole; list the file in relevantPaths to have it sized as a whole read.
 */
export const EXTEND_READ_PAGES = 3;
const TEST_FILE = /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|_test\.[^/]+$/;
/** Whether a repository-relative path names a test file by common conventions. */
export const isTestPath = (file) => typeof file === 'string' && TEST_FILE.test(file);
/** One write plus one fix-up per owned entry. */
export const TURN_WRITE_PER_PATH = 2;
/** Multiplier applied to the raw estimate. */
export const TURN_HEADROOM = 1.25;
/** Average source line length used to turn a :START-END range into bytes. */
export const LINE_BYTES_ESTIMATE = 80;
/** Average characters per line for a ranged read, used only to size report retention (readSegments keeps LINE_BYTES_ESTIMATE). */
export const RANGE_CHARS_PER_LINE_ESTIMATE = 200;
/** Headroom above the declared reads for grep/list output and the brief, and the retention bounds for a report worker. */
export const REPORT_RETENTION_HEADROOM = 48_000;
export const REPORT_RETENTION_MIN = 96_000;
export const REPORT_RETENTION_MAX = 400_000;
/** Retention assumed for a stored record that predates readChars. */
export const REPORT_RETENTION_FALLBACK = 160_000;
/** Hard ceiling for a server-chosen cap; an explicit caller cap may go to 1000. */
export const AUTO_TURNS_MAX = 200;
/**
 * Per-route multiplier on the turn recommendation. The file-size formula is
 * calibrated on GPT/Claude workers; DeepSeek Flash takes many more, smaller
 * steps (field session: 1.5-3.3x the recommendation, so 3x covers the worst
 * case). Turns on Flash cost cents, so USD remains the real ceiling.
 */
export const FLASH_TURN_MULTIPLIER = 3;
const MAX_TURN_MULTIPLIER = 10;
/**
 * Conservative USD per worker turn on the DeepSeek Flash route, used only to
 * decide whether a job's maxUsd leaves room for more than AUTO_TURNS_MAX turns.
 * Field data: 200 Flash turns spent $0.24 ($0.0012/turn); this assumes ~8x that.
 */
export const FLASH_TURN_USD_ESTIMATE = 0.01;
/**
 * Hard ceiling for a USD-headroom-raised automatic cap. A cap goes above
 * AUTO_TURNS_MAX only on a route with a known per-turn cost estimate, and only
 * as far as maxUsd / that estimate allows; maxUsd stays the real ceiling.
 */
export const AUTO_TURNS_HEADROOM_MAX = 600;
/** The conservative per-turn USD estimate for one route, or undefined when it has none (only DeepSeek Flash has one). */
export function routeTurnUsdEstimate(route) {
  return routeTurnMultiplier(route) > 1 ? FLASH_TURN_USD_ESTIMATE : undefined;
}
/**
 * The automatic turn ceiling for a job: AUTO_TURNS_MAX, raised toward
 * AUTO_TURNS_HEADROOM_MAX when the route has a per-turn USD estimate and
 * maxUsd covers that many turns at the estimate.
 */
export function autoTurnCeiling({ maxUsd, turnUsdEstimate } = {}) {
  if (!(Number.isFinite(maxUsd) && maxUsd > 0) || !(Number.isFinite(turnUsdEstimate) && turnUsdEstimate > 0)) return AUTO_TURNS_MAX;
  return Math.min(AUTO_TURNS_HEADROOM_MAX, Math.max(AUTO_TURNS_MAX, Math.floor(maxUsd / turnUsdEstimate)));
}
/**
 * A typical USD per turn on a route with no static estimate (GPT Terra/Sol,
 * Sonnet/Opus), used only to warn at start, never to size a cap. Field data:
 * large Sonnet write jobs ran about $0.02 per turn ($1.72 over 80 turns).
 */
export const TYPICAL_TURN_USD = 0.05;
/** maxUsd covering this many times the cap at TYPICAL_TURN_USD is "wide headroom". */
export const WIDE_HEADROOM_FACTOR = 2;
/** Observed spend is trusted for sizing only after this many turns. */
export const OBSERVED_TURN_MIN_TURNS = 20;
/** Safety margin over the observed average USD per turn. */
export const OBSERVED_TURN_USD_MARGIN = 2;
/** The least USD per turn an observed average may imply. */
export const OBSERVED_TURN_USD_FLOOR = 0.001;
/**
 * The USD per turn to size an extension by: the route's conservative estimate,
 * or, once at least OBSERVED_TURN_MIN_TURNS turns have run, twice the job's
 * observed average (never below OBSERVED_TURN_USD_FLOOR, never above the
 * estimate). Field data: a $2 Flash job spent $0.20 over 200 turns, so the
 * static $0.01 estimate alone left it no room past its 200-turn cap.
 */
export function observedTurnUsd({ costUsd, turns, turnUsdEstimate } = {}) {
  if (!(Number.isFinite(turnUsdEstimate) && turnUsdEstimate > 0)) return undefined;
  if (!Number.isSafeInteger(turns) || turns < OBSERVED_TURN_MIN_TURNS || !(Number.isFinite(costUsd) && costUsd > 0)) return turnUsdEstimate;
  return Math.min(turnUsdEstimate, Math.max(OBSERVED_TURN_USD_FLOOR, (OBSERVED_TURN_USD_MARGIN * costUsd) / turns));
}
/**
 * The USD per turn for a route with no static estimate: twice the observed
 * average (never below OBSERVED_TURN_USD_FLOOR), and only once at least
 * OBSERVED_TURN_MIN_TURNS paid turns ran. Undefined before that.
 */
export function observedOnlyTurnUsd({ costUsd, turns } = {}) {
  if (!Number.isSafeInteger(turns) || turns < OBSERVED_TURN_MIN_TURNS || !(Number.isFinite(costUsd) && costUsd > 0)) return undefined;
  return Math.max(OBSERVED_TURN_USD_FLOOR, (OBSERVED_TURN_USD_MARGIN * costUsd) / turns);
}
/** The turn multiplier for one execution route (1 unless it is the DeepSeek Flash route). */
export function routeTurnMultiplier(route) {
  if (!route || typeof route !== 'object' || route.type !== 'openai-chat' || typeof route.baseUrl !== 'string') return 1;
  if (route.model !== OFFLOAD_DEEPSEEK_MODEL && route.model !== OFFLOAD_DEEPSEEK_LATEST_FLASH) return 1;
  try {
    new URL(route.baseUrl);
  } catch {
    return 1; // isDeepSeekEndpoint treats an unparseable URL as restricted, not as Flash
  }
  return isDeepSeekEndpoint(route.baseUrl) ? FLASH_TURN_MULTIPLIER : 1;
}
/** Conservative seconds per worker turn (field report: 30-40 turns took about 32 minutes); only used to warn that the wall clock may run out first. */
export const TURN_SECONDS_ESTIMATE = 45;
/** Ceiling for a server-scaled wall-clock allowance; an explicit caller timeout may go to 1440. */
export const AUTO_TIMEOUT_MAX_MINUTES = 120;
export const MAX_SIZED_FILES = 64;
/** Ranges tracked per file for read-char sizing; past this only the covering window is kept. */
const MAX_TRACKED_RANGES = 64;
/** Equals read_file's prefix-scan cap: a larger file is unreadable anyway, so clamp rather than count. */
export const MAX_SIZED_BYTES = 8 * 1024 * 1024;
export const MAX_OWNED_ENTRIES_COUNTED = 16;
const MAX_SAFE_TURNS = 1000;
const MAX_SAFE_RECOMMENDATION = 100_000;
const MAX_SAFE_BYTES = 64 * MAX_SIZED_BYTES;
const MAX_ECHOED_FILES = 8;
const MAX_ECHOED_WARNINGS = 4;
const MAX_WARNING_CHARS = 400;
/** Closed vocabulary of `turnsSource` provenance values; the single source of truth. */
export const TURN_SOURCES = new Set(['default', 'scaled', 'caller', 'raised']);
const TURN_POLICIES = new Set(['auto', 'fixed']);
const GLOB_CHARACTERS = /[*?[\]{}!]/;
const RANGE_SUFFIX = /^(.+):(\d{1,7})-(\d{1,7})$/;

/**
 * Split a relevantPaths entry into its path and optional 1-based inclusive line
 * range. An entry that looks like a range but is not valid (start < 1 or
 * end < start) is reported rather than silently turned into a plain path.
 * Anything else, including a lone ":N" suffix, is a plain path. A POSIX file
 * literally named "a:1-2" is indistinguishable from a range; entries are
 * advisory, so that ambiguity is accepted.
 */
export function splitRelevantPath(entry) {
  const match = typeof entry === 'string' ? RANGE_SUFFIX.exec(entry) : null;
  if (!match) return { path: entry };
  const start = Number(match[2]),
    end = Number(match[3]);
  if (start < 1 || end < start) return { invalid: true };
  return { path: match[1], range: { start, end } };
}

/** Reads needed to scan `bytes`; a range bounds it (one window read fingerprints the whole file for edit_file). */
export function readSegments(bytes, range, { extendOnly = false } = {}) {
  const whole = Math.max(1, Math.ceil(bytes / PAGE_PAYLOAD));
  if (extendOnly && !range) return Math.min(whole, EXTEND_READ_PAGES);
  if (!range) return whole;
  return Math.min(whole, 1 + Math.ceil(((range.end - range.start + 1) * LINE_BYTES_ESTIMATE) / PAGE_PAYLOAD));
}

/**
 * The 1-based inclusive line ranges sorted by start, with overlapping or
 * adjacent ranges (next.start <= prev.end + 1) merged into one. Entries that
 * are not safe integers, start below 1, or end before start are dropped. Pure:
 * the input is never mutated.
 */
export function mergeLineRanges(ranges) {
  if (!Array.isArray(ranges)) return [];
  const valid = [];
  for (const range of ranges) {
    if (!Number.isSafeInteger(range?.start) || !Number.isSafeInteger(range?.end)) continue;
    if (range.start < 1 || range.end < range.start) continue;
    valid.push({ start: range.start, end: range.end });
  }
  valid.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const range of valid) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
    else merged.push(range);
  }
  return merged;
}

/**
 * Characters of read_file output a worker needs to hold the declared read set:
 * a whole file is its bytes (capped like the sizing itself) plus a ~33 character
 * marker per page, a ranged entry is estimated per line, and a staged report
 * input is its manifest bytes (it arrives as a whole file). A file carrying
 * several disjoint `ranges` is charged for the merged sum of those ranges, not
 * for the covering window that `range` tracks for turn sizing; the sum is
 * capped at the file's bytes. Arithmetic on stat results only.
 */
export function estimateReadChars(files = []) {
  const marker = 33;
  let total = 0;
  for (const file of files) {
    if (!Number.isSafeInteger(file?.bytes) || file.bytes < 0) continue;
    const merged = mergeLineRanges(file.ranges);
    if (merged.length) {
      const rangeChars = merged.reduce((sum, range) => sum + (range.end - range.start + 1) * RANGE_CHARS_PER_LINE_ESTIMATE, 0);
      total += Math.min(file.bytes, rangeChars);
      continue;
    }
    const range = file.range;
    if (range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) && range.end >= range.start)
      total += Math.min(file.bytes, (range.end - range.start + 1) * RANGE_CHARS_PER_LINE_ESTIMATE);
    else total += Math.min(file.bytes, MAX_SIZED_BYTES) + Math.max(0, Math.ceil(file.bytes / PAGE_PAYLOAD) - 1) * marker;
  }
  return total;
}

/** A stored retentionChars clamped to the report bounds, or undefined when absent or invalid. */
export const storedReportRetention = (retentionChars) =>
  Number.isSafeInteger(retentionChars) && retentionChars > 0
    ? Math.min(REPORT_RETENTION_MAX, Math.max(REPORT_RETENTION_MIN, retentionChars))
    : undefined;

/** The chars of tool output a report worker retains for a read set of `readChars` (fallback when unknown). */
export const reportRetentionChars = (readChars) =>
  Number.isSafeInteger(readChars) && readChars >= 0
    ? Math.min(REPORT_RETENTION_MAX, Math.max(REPORT_RETENTION_MIN, readChars + REPORT_RETENTION_HEADROOM))
    : REPORT_RETENTION_FALLBACK;

/** The most tool output a write worker retains: above the report floor, below the report ceiling, because every retained character is also reserved at the full input rate on each request. */
export const WRITE_RETENTION_MAX = 240_000;
/**
 * The chars of tool output a write worker retains for a read set of
 * `readChars`: the declared reads plus headroom, never below the default
 * 96,000 and never above WRITE_RETENTION_MAX. Field evidence: a write job with
 * about 120,000 characters of declared notes kept only 96,000, so it re-read
 * elided notes for some 40 of its 67 turns. Undefined when the read set is unknown.
 */
export const writeRetentionChars = (readChars) =>
  Number.isSafeInteger(readChars) && readChars >= 0
    ? Math.min(WRITE_RETENTION_MAX, Math.max(REPORT_RETENTION_MIN, readChars + REPORT_RETENTION_HEADROOM))
    : undefined;
/** A write job's stored retentionChars clamped to the write bounds, or undefined when absent or invalid (the context default then applies). */
export const storedWriteRetention = (retentionChars) =>
  Number.isSafeInteger(retentionChars) && retentionChars > 0
    ? Math.min(WRITE_RETENTION_MAX, Math.max(REPORT_RETENTION_MIN, retentionChars))
    : undefined;

/** Share of maxUsd the declared reads may be estimated to cost before start warns about it. */
export const READ_COST_WARN_FRACTION = 0.25;
/** Characters per prompt token assumed by the read-cost estimate (prose and code run 3 to 4). */
export const READ_CHARS_PER_TOKEN = 3.5;
/**
 * What reading the declared files and carrying them in context is likely to
 * cost: every token is written to the prompt cache once (`write`, or the
 * uncached `miss` rate without one) and then re-sent at the cached `hit` rate
 * on later turns, half of the read turns on average and every turn after
 * them. Only what the worker retains is carried. Reads beyond the retention
 * (`overflowChars`) cost more than once: they are elided in batches, each
 * batch rewrites the cached prompt, and the worker reads them a second time
 * when it needs them. Rates are USD per 1M tokens. Arithmetic only: undefined
 * when an input is unusable.
 */
export function estimateReadCostUsd({ readChars, retentionChars, readTurns = 0, turns = 0, rates } = {}) {
  const rate = (value) => (Number.isFinite(value) && value >= 0 ? value : undefined);
  const miss = rate(rates?.miss),
    hit = rate(rates?.hit);
  if (!Number.isSafeInteger(readChars) || readChars < 0 || miss === undefined || hit === undefined) return undefined;
  const tokens = Math.ceil(readChars / READ_CHARS_PER_TOKEN);
  const retained = Number.isSafeInteger(retentionChars) && retentionChars > 0 ? Math.min(readChars, retentionChars) : readChars;
  const carried = Math.ceil(retained / READ_CHARS_PER_TOKEN);
  const reading = Number.isSafeInteger(readTurns) && readTurns > 0 ? readTurns : 0;
  const carryTurns = reading / 2 + Math.max(0, (Number.isSafeInteger(turns) ? turns : 0) - reading);
  const overflowChars = readChars - retained;
  // One elision batch frees about half of what is kept; the second read of the overflow elides as much again.
  const rewrites = overflowChars > 0 ? 2 * Math.ceil(overflowChars / Math.max(1, retained / 2)) : 0;
  const written = tokens + Math.ceil(overflowChars / READ_CHARS_PER_TOKEN) + rewrites * carried;
  const usd = (written * (rate(rates?.write) ?? miss) + carried * hit * carryTurns) / 1_000_000;
  return { tokens, usd, requestUsd: (tokens * miss) / 1_000_000, overflowChars, ...(overflowChars > 0 ? { retainedChars: retained } : {}) };
}
/**
 * The start warning for declared reads that are large relative to maxUsd, or
 * undefined. Field evidence: a $5 job declared 493 KB of whole-file reads,
 * twice what its worker could keep, and spent $4.66 in 34 read-only turns
 * without an edit; the other 24 jobs of that session stay under the threshold.
 */
export function readCostWarning({ readChars, retentionChars, readTurns, turns, rates, maxUsd } = {}) {
  if (!(Number.isFinite(maxUsd) && maxUsd > 0)) return undefined;
  const estimate = estimateReadCostUsd({ readChars, retentionChars, readTurns, turns, rates });
  if (!estimate || estimate.usd < maxUsd * READ_COST_WARN_FRACTION) return undefined;
  const percent = Math.min(999, Math.round((estimate.usd / maxUsd) * 100));
  return `declared reads (~${Math.round(readChars / 1000)} KB, about ${Math.round(estimate.tokens / 1000)}k tokens) are large for budget.maxUsd ${maxUsd}: reading them and carrying them in context for the sized ${turns} turns is estimated at $${estimate.usd.toFixed(2)} (${percent}% of maxUsd) before any edit${
    estimate.overflowChars > 0
      ? `, and they exceed the ${Math.round(estimate.retainedChars / 1000)} KB a worker keeps in context, so parts are read and billed again`
      : ''
  }. Narrow relevantPaths with :START-END ranges, split the package, or raise budget.maxUsd.`;
}

/**
 * Stat the files a worker will likely read. Paths go through the same
 * PathPolicy authority as the worker's own tools (deny rules, secret names,
 * symlink escape); anything unreadable, missing, not a regular file, or a glob
 * is skipped silently and never echoed.
 *
 * Several ranges on one file also keep a sorted, merged `ranges` list when they
 * form more than one disjoint interval, so read-char sizing can charge them
 * separately instead of the whole covering window; a file whose ranges merge
 * into a single interval carries no `ranges` at all. `range` itself stays the
 * one window covering every declared range for that file (turn sizing and the
 * worker's read offset use it), and a plain relevantPaths entry still widens
 * the file to whole and drops all ranges, in either order.
 */
export async function measureFiles({ policy, relevantPaths = [], ownedPaths = [], inputManifest = [] } = {}) {
  const candidates = new Map();
  // Bounded per-file range tracking: past the bound only the covering window is
  // kept, so a pathological package cannot grow the sizing work without limit.
  const trackRange = (state, range) => {
    if (!range || state.whole) return;
    if (state.rangesTruncated || state.ranges.length >= MAX_TRACKED_RANGES) {
      state.rangesTruncated = true;
      state.ranges = [];
      return;
    }
    state.ranges.push(range);
  };
  const add = (entry, ranged) => {
    if (candidates.size >= MAX_SIZED_FILES * 2) return;
    const split = splitRelevantPath(entry);
    if (split.invalid || typeof split.path !== 'string' || GLOB_CHARACTERS.test(split.path)) return;
    const previous = candidates.get(split.path);
    if (!previous) {
      const state = { range: split.range, whole: ranged && !split.range, ownedOnly: !ranged, ranges: [], rangesTruncated: false };
      trackRange(state, split.range);
      candidates.set(split.path, state);
      return;
    }
    // A range narrows the read, but a plain relevantPaths entry is an explicit
    // whole-file read hint and widens it for good, in either order; it also
    // drops every tracked range. A plain mention in ownedPaths only says the
    // file is writable and never widens it. Several ranges keep the one window
    // that covers them all for turn sizing (it can only over-count there);
    // read-char sizing uses the merged `ranges` instead.
    if (ranged && !split.range) {
      candidates.set(split.path, { range: undefined, whole: true });
      return;
    }
    if (previous.whole) return;
    if (!ranged || !split.range) return;
    previous.range = previous.range
      ? { start: Math.min(previous.range.start, split.range.start), end: Math.max(previous.range.end, split.range.end) }
      : split.range;
    trackRange(previous, split.range);
  };
  for (const entry of relevantPaths) add(entry, true);
  for (const entry of ownedPaths) add(entry, false);
  const files = [];
  for (const [file, { range, ownedOnly, ranges, rangesTruncated }] of candidates) {
    if (files.length >= MAX_SIZED_FILES) break;
    try {
      const canonical = policy.assertReadable(file);
      const details = await lstat(canonical);
      if (!details.isFile() || details.isSymbolicLink()) continue;
      // An owned test file the brief never lists as a read is one the worker
      // extends: it reads the head and tail, not the whole file.
      const extendOnly = ownedOnly && !range && isTestPath(file);
      const merged = rangesTruncated ? [] : mergeLineRanges(ranges);
      files.push({
        path: file,
        bytes: Math.min(details.size, MAX_SIZED_BYTES),
        ...(range ? { range } : {}),
        ...(merged.length > 1 ? { ranges: merged } : {}),
        ...(extendOnly ? { extendOnly } : {}),
      });
    } catch {
      /* denied, missing, or unreadable paths simply are not sized */
    }
  }
  for (const input of inputManifest) {
    if (files.length >= MAX_SIZED_FILES) break;
    if (typeof input?.path === 'string' && Number.isSafeInteger(input.bytes) && input.bytes >= 0)
      files.push({ path: input.path, bytes: Math.min(input.bytes, MAX_SIZED_BYTES) });
  }
  return files;
}

/** Turns the worker likely needs: base + explore + reads + per-owned-path writes, with headroom. */
export function recommendTurns({ files = [], ownedCount = 0, mode = 'write' } = {}) {
  const report = mode === 'report';
  const readTurns = files.reduce((sum, file) => sum + readSegments(file.bytes, file.range, { extendOnly: file.extendOnly === true }), 0);
  const writeTurns = report ? 0 : TURN_WRITE_PER_PATH * Math.min(ownedCount, MAX_OWNED_ENTRIES_COUNTED);
  const rawTurns = (report ? TURN_BASE_REPORT : TURN_BASE_WRITE + TURN_EXPLORE) + readTurns + writeTurns;
  return { rawTurns, recommendedTurns: Math.ceil(rawTurns * TURN_HEADROOM), readTurns };
}

/**
 * Decide the stored turn cap.
 *  - auto (default when maxTurns is omitted): the configured default is a floor
 *    that scales up to the recommendation, never past AUTO_TURNS_MAX. An
 *    explicit maxTurns with an explicit "auto" is a floor in the same way.
 *  - fixed (default when maxTurns is given): the value is honored exactly.
 * A cap below the recommendation always produces a warning so the primary sees
 * why a job may stop on BUDGET before spending anything. Likewise, when the
 * turns the job is expected to use would outlast `timeoutMinutes` at the
 * conservative per-turn latency, the primary is told the job will probably end
 * on TIMEOUT first (the cap itself is never changed for it). When the caller
 * left the timeout unset (`timeoutScalable`), the allowance is instead scaled up
 * to what the sizing needs, bounded by AUTO_TIMEOUT_MAX_MINUTES, and returned
 * as `timeoutMinutes`; a timeout the caller chose is never changed.
 */
export function resolveTurnBudget({
  requested,
  configured,
  policy,
  recommended,
  readTurns = 0,
  timeoutMinutes,
  timeoutScalable = false,
  turnMultiplier = 1,
  maxUsd,
  turnUsdEstimate,
} = {}) {
  const multiplier = Number.isFinite(turnMultiplier) && turnMultiplier > 1 ? Math.min(turnMultiplier, MAX_TURN_MULTIPLIER) : 1;
  const baseRecommended = recommended;
  // The route-scaled recommendation drives the cap, its warnings and the
  // timeout estimate alike, so a Flash job is not handed turns it cannot use.
  if (multiplier > 1) recommended = Math.ceil(recommended * multiplier);
  const given = requested !== undefined;
  const mode = policy ?? (given ? 'fixed' : 'auto');
  const base = given ? requested : configured;
  // A route with a known per-turn cost (Flash) may go past AUTO_TURNS_MAX when
  // maxUsd covers it, so a cheap job is not stranded one step before finish.
  const ceiling = autoTurnCeiling({ maxUsd, turnUsdEstimate });
  const scaled = mode === 'auto' ? Math.max(base, Math.min(recommended, ceiling)) : base;
  const maxTurns = Math.min(scaled, MAX_SAFE_TURNS);
  const turnsSource = maxTurns !== base ? (given ? 'raised' : 'scaled') : given ? 'caller' : 'default';
  const warnings = [];
  if (maxTurns < recommended) {
    // When maxUsd, not the hard ceiling, holds the cap down, say which USD would
    // cover the recommendation; the job is otherwise likely to stop on turns.
    const usdLimited =
      Number.isFinite(turnUsdEstimate) &&
      turnUsdEstimate > 0 &&
      ceiling < AUTO_TURNS_HEADROOM_MAX &&
      recommended <= AUTO_TURNS_HEADROOM_MAX;
    const usdAdvice = usdLimited
      ? ` budget.maxUsd ${maxUsd ?? 'unset'} covers about ${ceiling} turns at the conservative ~$${turnUsdEstimate} per turn on this route; maxUsd ${Math.ceil(Math.round(recommended * turnUsdEstimate * 1e6) / 1e4) / 100} or more would allow all ${recommended}.`
      : '';
    warnings.push(
      mode === 'auto'
        ? `recommended ${recommended} turns exceeds the automatic ceiling ${ceiling}; the job is likely to stop BUDGET on its turn cap before it finishes.${usdAdvice} Split the package, add :START-END line ranges to relevantPaths${usdLimited ? ', raise budget.maxUsd' : ''}, or continue with extraTurns after a BUDGET stop.`
        : `maxTurns ${maxTurns} is below the recommended ${recommended} (reading the sized files needs about ${readTurns} turns at ${READ_SEGMENT}-character read_file segments). The cap is honored. ${given ? 'Omit maxTurns or pass' : 'Pass'} budget.turnPolicy:"auto" to let the server scale it, and use budget.maxUsd as the ceiling.`,
    );
  }
  const expected = Math.min(maxTurns, recommended);
  let scaledTimeout;
  if (Number.isFinite(timeoutMinutes) && timeoutMinutes > 0 && expected * TURN_SECONDS_ESTIMATE > timeoutMinutes * 60) {
    const needed = Math.ceil((expected * TURN_SECONDS_ESTIMATE) / 60);
    // A caller who never chose a timeout gets the allowance the sizing says the
    // job needs, up to a bounded ceiling; a chosen timeout is never touched.
    if (timeoutScalable && needed <= AUTO_TIMEOUT_MAX_MINUTES) {
      scaledTimeout = needed;
      warnings.push(
        `budget.timeoutMinutes was not set: scaled from ${timeoutMinutes} to ${needed} minutes because about ${expected} turns at ~${TURN_SECONDS_ESTIMATE}s each need roughly that long.`,
      );
    } else if (timeoutScalable) {
      scaledTimeout = AUTO_TIMEOUT_MAX_MINUTES;
      warnings.push(
        `about ${expected} turns at ~${TURN_SECONDS_ESTIMATE}s each need roughly ${needed} minutes; budget.timeoutMinutes was not set and was scaled from ${timeoutMinutes} to the automatic ceiling ${AUTO_TIMEOUT_MAX_MINUTES}, so the job may still end TIMEOUT (offload_continue recovers it, or pass a larger budget.timeoutMinutes).`,
      );
    } else {
      warnings.push(
        `about ${expected} turns at ~${TURN_SECONDS_ESTIMATE}s each need roughly ${needed} minutes but budget.timeoutMinutes is ${timeoutMinutes}; the job will probably end TIMEOUT before its turn cap (offload_continue recovers it, or pass a larger budget.timeoutMinutes).`,
      );
    }
  }
  // A route with no per-turn estimate (GPT, Claude) is capped by turns alone.
  // When maxUsd would pay for far more turns than the cap at a typical rate,
  // say so: the turn cap, not the budget, is then what stops the job.
  const typicalTurns = Number.isFinite(maxUsd) && maxUsd > 0 ? Math.floor(maxUsd / TYPICAL_TURN_USD) : 0;
  if (
    mode === 'auto' &&
    !given &&
    !(Number.isFinite(turnUsdEstimate) && turnUsdEstimate > 0) &&
    maxTurns < AUTO_TURNS_MAX &&
    typicalTurns >= WIDE_HEADROOM_FACTOR * maxTurns
  )
    warnings.push(
      `the default turn cap ${maxTurns} is likely to stop this job before budget.maxUsd ${maxUsd} does: at a typical ~$${TYPICAL_TURN_USD} per turn maxUsd covers about ${typicalTurns} turns, and large write jobs often need more than the file-size recommendation. Near the cap, with under half of maxUsd spent and in-scope edits, the server extends it once by up to half (sized by the job's observed spend); for a large package pass budget.maxTurns with budget.turnPolicy:"auto" as a floor.`,
    );
  if (mode === 'auto' && maxTurns > AUTO_TURNS_MAX && maxTurns > base)
    warnings.unshift(
      `turn cap raised past the automatic ceiling ${AUTO_TURNS_MAX} to ${maxTurns}: budget.maxUsd ${maxUsd} covers about ${Math.floor(maxUsd / turnUsdEstimate)} turns at ~$${turnUsdEstimate} each on this route; maxUsd remains the ceiling.`,
    );
  if (multiplier > 1 && mode === 'auto' && maxTurns > base)
    warnings.unshift(
      `turn recommendation scaled x${multiplier} for the DeepSeek Flash route (base ${baseRecommended}); budget.maxUsd remains the ceiling.`,
    );
  return {
    maxTurns,
    turnsSource,
    turnPolicy: mode,
    warnings,
    ...(scaledTimeout ? { timeoutMinutes: scaledTimeout } : {}),
    ...(multiplier > 1 ? { turnMultiplier: multiplier, baseRecommendedTurns: baseRecommended } : {}),
  };
}

/**
 * The raised turn cap when a job hops to a route that needs more turns than
 * the one it was sized for (a credit fallback to DeepSeek Flash mid-job).
 * Only an automatically sized cap is raised, never lowered, and never past the
 * automatic ceiling; a caller-fixed cap is honored. Undefined: no change.
 */
export function hopRaisedTurns(sizing, { currentMaxTurns, turnMultiplier, maxUsd, turnUsdEstimate } = {}) {
  const stored = safeBudgetSizing(sizing);
  if (!stored || stored.turnPolicy !== 'auto' || !Number.isSafeInteger(currentMaxTurns)) return undefined;
  if ((stored.initialTurnsSource ?? stored.turnsSource) === 'caller') return undefined;
  const multiplier = Number.isFinite(turnMultiplier) && turnMultiplier > 1 ? Math.min(turnMultiplier, MAX_TURN_MULTIPLIER) : 1;
  const previous = stored.turnMultiplier ?? 1;
  if (multiplier <= previous) return undefined;
  const base = stored.baseRecommendedTurns ?? stored.recommendedTurns;
  if (!Number.isSafeInteger(base)) return undefined;
  const recommendedTurns = Math.ceil(base * multiplier);
  const ceiling = autoTurnCeiling({ maxUsd, turnUsdEstimate });
  const maxTurns = Math.min(MAX_SAFE_TURNS, Math.max(currentMaxTurns, Math.min(recommendedTurns, ceiling)));
  const budgetSizing = safeBudgetSizing({
    ...stored,
    maxTurns,
    ...(maxTurns > currentMaxTurns ? { turnsSource: 'scaled' } : {}),
    recommendedTurns,
    baseRecommendedTurns: base,
    turnMultiplier: multiplier,
    warnings: [
      `turn recommendation scaled x${multiplier} after a credit fallback to the DeepSeek Flash route (base ${base}); budget.maxUsd remains the ceiling.`,
    ],
  });
  return budgetSizing ? { maxTurns, extraTurns: maxTurns - currentMaxTurns, budgetSizing } : undefined;
}

/** Share of maxUsd that may be spent for the server to still treat the budget as mostly unspent. */
export const AUTO_EXTEND_MAX_SPENT_FRACTION = 0.5;
/** The one automatic extension is at most this share of the current turn cap. */
export const AUTO_EXTEND_CAP_FRACTION = 0.5;
/** The least cumulative turn at which a Flash write worker with no edits is steered. */
export const NO_EDIT_STEER_MIN_TURN = 20;
/** The share of the turn cap after which that steer fires. */
export const NO_EDIT_STEER_CAP_FRACTION = 0.4;
/**
 * The cumulative turn at which a write job on the DeepSeek Flash route is
 * steered once because it has not changed a file yet: max(20, 40% of the cap).
 * Field evidence: two Flash write jobs spent every one of 99 and 162 turns
 * reading and finished with no in-scope edit, so the auto-extension (which
 * needs in-scope changes) never fired. Undefined without a usable cap.
 */
export function noEditSteerTurn(maxTurns) {
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) return undefined;
  return Math.max(NO_EDIT_STEER_MIN_TURN, Math.ceil(NO_EDIT_STEER_CAP_FRACTION * maxTurns));
}
/**
 * One bounded automatic turn extension for an automatically sized cap that is
 * about to stop a job with most of its USD budget unspent. A route with a
 * per-turn USD estimate (DeepSeek Flash) is sized by it; any other route only
 * by its observed spend once enough turns ran. Never a caller-fixed cap,
 * never past maxUsd, and never above the automatic ceilings. Undefined when any
 * condition fails. The caller grants it at most once per round.
 */
export function autoExtendedTurns(sizing, { currentMaxTurns, costUsd, maxUsd, turnUsdEstimate, turnsUsed } = {}) {
  const stored = safeBudgetSizing(sizing);
  if (!stored || stored.turnPolicy !== 'auto' || !Number.isSafeInteger(currentMaxTurns)) return undefined;
  if ((stored.initialTurnsSource ?? stored.turnsSource) === 'caller') return undefined;
  if (!(Number.isFinite(maxUsd) && maxUsd > 0)) return undefined;
  if (!Number.isFinite(costUsd) || costUsd < 0 || costUsd >= maxUsd * AUTO_EXTEND_MAX_SPENT_FRACTION) return undefined;
  const estimated = Number.isFinite(turnUsdEstimate) && turnUsdEstimate > 0;
  // Sized by what this job's turns have actually cost once enough have run, so
  // a cheap round is not stranded by a static estimate that equals its cap. A
  // route with no static estimate (GPT, Claude) is sized by the observed
  // average alone, and only once enough paid turns have run. Field evidence:
  // three of five large Sonnet write jobs stopped on the default 80-turn cap
  // with most of maxUsd unspent (one at 80/80 with $1.72 of $8).
  const turnUsd = estimated
    ? observedTurnUsd({ costUsd, turns: turnsUsed, turnUsdEstimate })
    : observedOnlyTurnUsd({ costUsd, turns: turnsUsed });
  if (turnUsd === undefined) return undefined;
  // Without a static estimate the automatic ceiling (AUTO_TURNS_MAX) stands.
  const room = autoTurnCeiling({ maxUsd, turnUsdEstimate: estimated ? turnUsd : undefined }) - currentMaxTurns;
  const affordable = Math.floor((maxUsd - costUsd) / turnUsd);
  const extraTurns = Math.min(Math.floor(currentMaxTurns * AUTO_EXTEND_CAP_FRACTION), affordable, room, MAX_SAFE_TURNS - currentMaxTurns);
  if (!(extraTurns >= 1)) return undefined;
  const maxTurns = currentMaxTurns + extraTurns;
  const observedBasis = !estimated || turnUsd < turnUsdEstimate;
  const budgetSizing = safeBudgetSizing({
    ...stored,
    maxTurns,
    turnsSource: 'raised',
    autoExtended: {
      extraTurns,
      fromMaxTurns: currentMaxTurns,
      toMaxTurns: maxTurns,
      spentUsd: Math.round(costUsd * 1e6) / 1e6,
      maxUsd,
      ...(observedBasis ? { turnUsd: Math.round(turnUsd * 1e6) / 1e6 } : {}),
    },
    warnings: [
      `turn cap auto-extended once by ${extraTurns} (${currentMaxTurns} -> ${maxTurns}) near the cap with $${costUsd.toFixed(2)} of $${maxUsd.toFixed(2)} spent${observedBasis ? ` (sized at ~$${turnUsd.toFixed(4)} per turn, twice the observed average)` : ''}; the worker was told to wrap up and call finish. maxUsd stays the ceiling.`,
    ],
  });
  return budgetSizing ? { maxTurns, extraTurns, budgetSizing } : undefined;
}

/** The persisted/echoed record for one job: arithmetic and sanitized file names only. */
export function buildBudgetSizing({ resolved, recommendation, files = [], readChars, retentionChars }) {
  return safeBudgetSizing({
    maxTurns: resolved.maxTurns,
    turnsSource: resolved.turnsSource,
    // A continuation changes turnsSource to "raised". Keep the initial
    // decision as bounded provenance so later diagnostics can distinguish an
    // automatically sized package from a caller-fixed cap.
    initialTurnsSource: resolved.turnsSource,
    turnPolicy: resolved.turnPolicy,
    timeoutMinutes: resolved.timeoutMinutes,
    recommendedTurns:
      resolved.turnMultiplier > 1 && Number.isSafeInteger(recommendation?.recommendedTurns)
        ? Math.ceil(recommendation.recommendedTurns * resolved.turnMultiplier)
        : recommendation?.recommendedTurns,
    ...(resolved.turnMultiplier > 1 && Number.isSafeInteger(recommendation?.recommendedTurns)
      ? { turnMultiplier: resolved.turnMultiplier, baseRecommendedTurns: recommendation.recommendedTurns }
      : {}),
    readTurns: recommendation?.readTurns,
    segmentChars: READ_SEGMENT,
    fileCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    files: files.map((file) => ({
      path: file.path,
      bytes: file.bytes,
      readTurns: readSegments(file.bytes, file.range, { extendOnly: file.extendOnly === true }),
      ranged: !!file.range,
      ...(file.extendOnly === true ? { extendOnly: true } : {}),
    })),
    ...(readChars !== undefined ? { readChars } : {}),
    ...(retentionChars !== undefined ? { retentionChars } : {}),
    warnings: resolved.warnings,
  });
}

/**
 * The sizing record after offload_continue raises the turn cap. The stored
 * record describes the cap chosen at start; leaving it would keep reporting
 * (and warning about) a cap the job no longer has. The recommendation is
 * unchanged, so only the cap, its source and the below-recommendation warning
 * are recomputed.
 */
export function raiseBudgetSizing(sizing, maxTurns) {
  const stored = safeBudgetSizing(sizing);
  if (!stored || !Number.isSafeInteger(maxTurns)) return stored;
  const below = Number.isSafeInteger(stored.recommendedTurns) && maxTurns < stored.recommendedTurns;
  return safeBudgetSizing({
    ...stored,
    maxTurns,
    turnsSource: 'raised',
    warnings: below
      ? [
          `maxTurns ${maxTurns} (raised by offload_continue) is still below the recommended ${stored.recommendedTurns}; continue with more extraTurns if it stops on the turn cap.`,
        ]
      : [],
  });
}

const boundedInteger = (value, max) => (Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined);
const cleanString = (value, max) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)
    ? value
    : undefined;

function safeAutoExtended(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const extraTurns = boundedInteger(value.extraTurns, MAX_SAFE_TURNS),
    fromMaxTurns = boundedInteger(value.fromMaxTurns, MAX_SAFE_TURNS),
    toMaxTurns = boundedInteger(value.toMaxTurns, MAX_SAFE_TURNS);
  if (!extraTurns || !fromMaxTurns || !toMaxTurns) return undefined;
  const usd = (n) => (Number.isFinite(n) && n >= 0 && n <= 10_000 ? n : undefined);
  return {
    extraTurns,
    fromMaxTurns,
    toMaxTurns,
    ...(usd(value.spentUsd) !== undefined ? { spentUsd: value.spentUsd } : {}),
    ...(usd(value.maxUsd) !== undefined ? { maxUsd: value.maxUsd } : {}),
    ...(Number.isFinite(value.turnUsd) && value.turnUsd > 0 && value.turnUsd <= 1 ? { turnUsd: value.turnUsd } : {}),
  };
}
function safeNoEditSteer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const atTurn = boundedInteger(value.atTurn, MAX_SAFE_TURNS);
  const maxTurns = boundedInteger(value.maxTurns, MAX_SAFE_TURNS);
  return atTurn && maxTurns ? { atTurn, maxTurns } : undefined;
}
/**
 * Allowlist and bound every field of a stored or about-to-be-stored sizing
 * record. It is attached to public job views, so anything unexpected is
 * dropped rather than coerced. Undefined when the required fields are bad.
 */
export function safeBudgetSizing(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const maxTurns = boundedInteger(value.maxTurns, MAX_SAFE_TURNS);
  if (!maxTurns || !TURN_SOURCES.has(value.turnsSource) || !TURN_POLICIES.has(value.turnPolicy)) return undefined;
  const initialTurnsSource = TURN_SOURCES.has(value.initialTurnsSource) ? value.initialTurnsSource : undefined;
  const files = Array.isArray(value.files)
    ? value.files
        .flatMap((file) => {
          const path = cleanString(file?.path, 1024),
            bytes = boundedInteger(file?.bytes, MAX_SAFE_BYTES),
            readTurns = boundedInteger(file?.readTurns, MAX_SAFE_RECOMMENDATION);
          return path !== undefined && bytes !== undefined && readTurns !== undefined && typeof file.ranged === 'boolean'
            ? [{ path, bytes, readTurns, ranged: file.ranged, ...(file.extendOnly === true ? { extendOnly: true } : {}) }]
            : [];
        })
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, MAX_ECHOED_FILES)
    : [];
  const warnings = Array.isArray(value.warnings)
    ? value.warnings
        .flatMap((warning) => {
          const text = cleanString(warning, MAX_WARNING_CHARS);
          return text === undefined ? [] : [text];
        })
        .slice(0, MAX_ECHOED_WARNINGS)
    : [];
  const optional = (key, max) => {
    const number = boundedInteger(value[key], max);
    return number === undefined ? {} : { [key]: number };
  };
  return {
    maxTurns,
    turnsSource: value.turnsSource,
    ...(initialTurnsSource ? { initialTurnsSource } : {}),
    turnPolicy: value.turnPolicy,
    ...(safeAutoExtended(value.autoExtended) ? { autoExtended: safeAutoExtended(value.autoExtended) } : {}),
    ...(safeNoEditSteer(value.noEditSteer) ? { noEditSteer: safeNoEditSteer(value.noEditSteer) } : {}),
    ...optional('timeoutMinutes', 1440),
    ...optional('recommendedTurns', MAX_SAFE_RECOMMENDATION),
    ...(boundedInteger(value.turnMultiplier, MAX_TURN_MULTIPLIER) > 1 ? { turnMultiplier: value.turnMultiplier } : {}),
    ...optional('baseRecommendedTurns', MAX_SAFE_RECOMMENDATION),
    ...optional('readTurns', MAX_SAFE_RECOMMENDATION),
    ...optional('segmentChars', MAX_SAFE_BYTES),
    ...optional('fileCount', MAX_SIZED_FILES),
    ...optional('totalBytes', MAX_SAFE_BYTES),
    ...optional('readChars', MAX_SAFE_BYTES),
    ...optional('retentionChars', REPORT_RETENTION_MAX),
    files,
    warnings,
  };
}
