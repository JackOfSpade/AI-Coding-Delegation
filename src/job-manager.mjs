import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { compactReport, terminalStatuses } from './report.mjs';
import { REVIEW_PACKET_LIMITS, reviewPacketProblems } from './review-packet.mjs';
import { auditTestAssertions } from './test-assertion-audit.mjs';
import { findSourceReaders, sourceReadersLine } from './source-readers.mjs';
import { escapeRegExp, matchesAny, normalizePath, pathsOverlap } from './glob.mjs';
import { pidAlive } from './pid.mjs';
import { parseKeyRef } from './secrets.mjs';
import {
  MAX_PROVIDER_ROUTES,
  isDeepSeekEndpoint,
  isOpenAIEndpoint,
  isSupportedProviderType,
  modelPolicyViolation,
} from './model-policy.mjs';
import {
  isMalformedToolJsonFailure,
  safeProviderErrorSlug,
  safeProviderFailureHint,
  safeProviderFailureReason,
} from './provider/openai-chat.mjs';
import { diffTreeFiles, diffTrees, git as snapshotGit } from './git-snapshot.mjs';
import { developerDirOption, publicVerifierDeveloperDir } from './verify-developer-dir.mjs';
import { developerRootOf } from './sandbox.mjs';
import { changedLinesFromDiff, changedTestNames, failingTestChanged } from './changed-tests.mjs';
import { copyReportInputs, prepareReportInputsForCleanup, reportInputRoots, validateReportInputFiles } from './report-inputs.mjs';
import { redactText, redactTokenShapes, redactedSummary, stripTerminalControls } from './redact.mjs';
import { jobLogWindow, resolveLogWindow } from './diagnostics.mjs';
import { MAX_RETROSPECTIVE_JOBS } from './retrospective.mjs';
import {
  APPLY_ELIGIBLE_STATUSES,
  FAILURE_ERRORS,
  FAILURE_KINDS,
  LOCAL_TRANSCRIPT_CORRUPTION,
  continuableFailure,
  applyBlocker,
  cancelledRepairApplyRefusal,
  failedApplyRefusal,
  failureContinueDefect,
  isWallTimeout,
  loopedAgain,
  reportToolFailure,
  retryableTranscriptFailure,
  safeFailureKind,
  safeToolFailure,
  wallTimeoutError,
} from './failure.mjs';
import { isolatedDependencyReadPaths, sameWorktreePath } from './worktree.mjs';
import { classifyVerifierEnvironment, isVerifierEnvironmentKind } from './verify-env.mjs';
import { continuationBlocker, promptCacheSummary, queuedRecoveryResumable } from './continuation.mjs';
import { budgetWarning, safeBudgetOutlook } from './budget-outlook.mjs';
import { impliedPluginManifests, PLUGIN_MANIFESTS, PLUGIN_VERSION_SCRIPT, repairOutsideScope, safeRepairSkipped } from './repair-scope.mjs';
import { LARGE_REPORT_READ_CHARS, briefBoundsReportSize, outputCapView, reportOutputWarning, safeOutputCap } from './output-cap.mjs';
import { MAX_PATH_LENGTH, revertPathsProblem, safeRevertPath, safeRevertPaths } from './revert-paths.mjs';
import { scratchFiles } from './scratch-audit.mjs';
import {
  baselineUnparseableMessage,
  compactVerifierPreflight,
  computeMustRunTolerate,
  narrowTestCommand,
  preflightVerifier,
  verifierBlockingMessage,
} from './verifier-preflight.mjs';
import {
  expectedVerifierMs,
  sessionVerifierFailures,
  verifierDurationWarnings,
  verifierFailureFiles,
  verifierFiles,
} from './verifier-history.mjs';
import { assertVerifierCommand } from './verifier-command.mjs';
import {
  interpreterPathsOption,
  normalizeInterpreterDeclaration,
  publicVerifierInterpreter,
  validateInterpreterRoots,
} from './verify-interpreter.mjs';
import {
  APPLY_VERIFY_PHASES,
  APPLY_VERIFY_RECORD_COMMAND,
  MAX_APPLY_FORMAT_FILES,
  MAX_APPLY_VERIFY_COMMAND,
  applyVerifyTail,
  classifyApplyVerifyRun,
  normalizeApplyVerify,
  publicApplyFormat,
  publicApplyVerify,
  tolerateFailures,
  customParsedRun,
  suggestTestOutput,
  suggestTestOutputFromSource,
  cleanTestOutputSuggestion,
} from './apply-verify.mjs';
import { loadConfig } from './config.mjs';
import { PathPolicy } from './policy.mjs';
import {
  buildBudgetSizing,
  estimateReadChars,
  measureFiles,
  REPORT_RETENTION_HEADROOM,
  REPORT_RETENTION_MAX,
  reportRetentionChars,
  recommendTurns,
  resolveTurnBudget,
  raiseBudgetSizing,
  routeTurnMultiplier,
  routeTurnUsdEstimate,
  hopRaisedTurns,
  autoExtendedTurns,
  noEditSteerTurn,
  safeBudgetSizing,
  splitRelevantPath,
  readCostWarning,
  writeRetentionChars,
} from './budget-sizing.mjs';
import { resolveModel } from './pricing.mjs';
import { RoundClock, assessStall, mergeRound, sanitizeActivity, sanitizeTiming } from './timing.mjs';
import {
  DEFAULT_EXPECTED_MS_PER_KIB,
  DEFAULT_MIN_DURATION_FRACTION,
  commandStopsEarly,
  compareFailureRuns,
  createFailureCollector,
  describeBaseline,
  cleanUnparsed,
  environmentDominated,
  outputWasTruncated,
  repairDefectText,
  verifierOutputExcerpt,
  singleRunEnvironmentDominated,
  sizeExpectedMs,
} from './verify-baseline.mjs';

const allowedEffort = new Set(['normal', 'high']);
// Worker rounds an in-flight _launch task of this process owns, by job id and
// shared by every JobManager in it. A RUNNING record naming this pid that no
// task here owns can never be finished by anyone else, so recovery takes it.
const LOCAL_WORKER_TASKS = new Map();
// How long such a record must have been silent first: a task registers before
// its claim is written, so this only absorbs windows nobody has foreseen.
const DEFAULT_ORPHAN_GRACE_MS = 60_000;
const VERIFIER_MODES = new Set(['standard', 'baseline-diff']);
const MIN_VERIFIER_TIMEOUT_SEC = 5,
  MAX_VERIFIER_TIMEOUT_SEC = 1800,
  // Each of the two baseline-diff runs gets this unless the caller says otherwise;
  // a full suite routinely outlasts the one-minute default of a standard verifier.
  BASELINE_VERIFIER_TIMEOUT_SEC = 300,
  MAX_BASELINE_CACHE = 32,
  MAX_CHANGED_TEST_FILES = 200;
const final = (status) => terminalStatuses.has(status);
// Lifecycle Git probes never need a provider credential. Reuse the snapshot
// helper so every branch/head/index query receives the same scrubbed
// environment, inert hooks, disabled filters, and fsmonitor hardening.
const git = (repo, args) => snapshotGit(repo, args).trim();
export const UNBORN_HEAD_MESSAGE =
  'repository has no commits yet (unborn HEAD): Offload snapshots and integrates against HEAD, so make an initial commit first (for example `git commit --allow-empty -m "Initial commit"`), then start the job again';
const unbornHeadError = (error) =>
  /ambiguous argument 'HEAD'|unknown revision or path not in the working tree|bad revision 'HEAD'|Needed a single revision/i.test(
    String(error?.message ?? ''),
  );
const MAX_PATHS = 128,
  MAX_TASK = 32_000,
  MAX_CRITERIA = 100,
  MAX_CRITERION = 4_000,
  MAX_REPAIR_ITEMS = 32,
  MAX_REPAIR_ITEM = 4_000,
  MAX_REPAIR_CHARS = 16_000;
const INTEGRATION_UNCERTAIN = 'integration outcome is uncertain; inspect primary changes manually';
const APPLY_VERIFY_UNRECOVERED =
  'an interrupted applyThenVerify run has not been recovered yet; restart the offload server (recovery runs at startup) before retrying';
const assertDetail = (detail) => {
  if (detail !== 'compact' && detail !== 'full') throw new Error('detail must be compact or full');
};
/** Validates job-listing options; omitted options take the listing defaults. */
export function validateListingOptions({ all = false, maxJobs = DEFAULT_LIST_JOBS, detail = 'compact' } = {}) {
  if (typeof all !== 'boolean') throw new Error('all must be a boolean');
  assertDetail(detail);
  if (!Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > MAX_LIST_JOBS)
    throw new Error(`maxJobs must be an integer from 1 to ${MAX_LIST_JOBS}`);
}
const PRE_MUTATION_ERRORS = new Set([
  'E_WORKTREE_CONFLICT',
  'E_WORKTREE_APPLY_CHECK',
  'E_WORKTREE_DIFF',
  'E_WORKTREE_VERIFY',
  'E_WORKTREE_PRIMARY_SNAPSHOT',
  'E_WORKTREE_TREE',
  'E_WORKTREE_REPO',
  'E_WORKTREE_PATHS',
]);
// A verifier result and its pre-verifier worker snapshot describe one round.
// Carried into the next round they make the verifier-authorship audit diff that
// round's own edits against a stale snapshot, so a round that stops on a cap
// (and never reaches the verifier) would be failed for its own work. A reverted
// applyThenVerify record is the same kind of thing: only a job that is not
// applied can be repaired or continued, so the record describes an attempt the
// new round supersedes. Left in place it would contradict a DONE_VERIFIED,
// auto-integrated result (and tell the reader to apply again).
const ROUND_SCOPED_VERIFIER_STATE = Object.freeze({
  verify: undefined,
  workerAfter: undefined,
  retainedDiffRecovery: undefined,
  malformedToolFinish: undefined,
  verifiedWithoutFinish: undefined,
  verifyEnvironment: undefined,
  repairSkipped: undefined,
  applyVerify: undefined,
  applyFormat: undefined,
  reviewPacketEvidence: undefined,
  reviewPacketCheck: undefined,
});
// A terminal `error` describes the round that just ended (a BUDGET cap, a
// verifier-adjacent failure). A queued repair or continuation starts a new
// round, and a round that later succeeds only sets `error` when it has its own,
// so an unreset value would survive onto a DONE_VERIFIED job as a false
// failure (and keep it flagged as needing diagnosis). The failure kind and the
// failing call travel with the error: a stale continuable marker must never
// outlive the round it described.
const ROUND_SCOPED_ERROR_STATE = Object.freeze({
  error: undefined,
  budgetStop: undefined,
  failureKind: undefined,
  toolFailure: undefined,
  finalizationError: undefined,
});
// `repairBase` is persisted metadata, so a corrupted record must fail loudly
// rather than steer a report line or an apply.
function validRepairBase(base) {
  if (!base || typeof base !== 'object' || Array.isArray(base)) return false;
  if (!Number.isSafeInteger(base.round) || base.round < 0 || base.auto !== true) return false;
  if (!validGitObjectId(base.workspaceAfter)) return false;
  if (base.patchRound !== undefined && !Number.isSafeInteger(base.patchRound)) return false;
  if (base.verify !== undefined && (!base.verify || typeof base.verify !== 'object' || Array.isArray(base.verify))) return false;
  if (base.verifyEnvironment !== undefined && (!base.verifyEnvironment || typeof base.verifyEnvironment !== 'object')) return false;
  return true;
}
const APPLY_ELIGIBLE = new Set(APPLY_ELIGIBLE_STATUSES);
const MIN_VERIFIED_BY = 8,
  MAX_VERIFIED_BY = 1000;
// What a clean automatic revert puts back so the job is exactly as apply-eligible
// as before the attempt. `after` is restored separately from the pre-apply record.
const APPLY_RESET = Object.freeze({
  applied: false,
  revertedAt: undefined,
  revertAfter: undefined,
  revertOutcome: undefined,
  revertIntent: false,
  revertUncertain: false,
  revertIntentAt: undefined,
  revertPaths: undefined,
  revertExpectedTree: undefined,
  integrationOutcome: undefined,
  primaryAfter: undefined,
  integrationFiles: undefined,
});
const MAX_CONTINUE_TURNS = 500,
  MAX_CONTINUE_USD = 50;
// The no-argument job list: active jobs plus this server session's, newest first.
const DEFAULT_LIST_JOBS = 20,
  MAX_LIST_JOBS = 100,
  LIST_TASK_CHARS = 100,
  COMPACT_LIST_TASK_CHARS = 80;
// Waiting for a worker to claim the round: `startedAt` still names an earlier round, if any.
const QUEUED_STATUSES = new Set(['QUEUED', 'REPAIR_QUEUED']);
// A job that has not finished a round or reported usage yet has no costUsd: it
// has spent nothing so far, which is not an unknown cost. Only a malformed
// value, or a finished job that never recorded one, is unknown.
const costOf = (job) => {
  // Rounded so a running total of many small calls never prints as 0.12000000000000001.
  if (Number.isFinite(job?.costUsd) && job.costUsd >= 0) return Number(job.costUsd.toFixed(6));
  return job?.costUsd === undefined && job?.status && !final(job.status) ? 0 : null;
};
// Rounded so 0.1 + 0.2 never reaches a report as 0.30000000000000004.
const sumCost = (jobs) => Number(jobs.reduce((total, job) => total + (costOf(job) ?? 0), 0).toFixed(6));
const CONTINUE_DEFECT =
  'Your previous pass stopped at its turn, cost, or time cap before you finished; that is not a verdict on your approach. Your partial work is already in the workspace (inspect it with git status / git diff or by reading the files). Do not restart, redo, or discard it. Complete the remaining acceptance criteria, then finish.';
// A BUDGET stop before the first edit: the reads are the work so far, and they are in the conversation.
const CONTINUE_NO_EDIT_DEFECT =
  'Your previous pass stopped at its cost or turn cap before you changed any file; that is not a verdict on your approach, and the cap has been raised. What you read is still in this conversation: do not read those files again, except a part whose result was elided and that you need now. Start editing in this response, beginning with the first acceptance criterion, then finish.';
const MAX_RESULT_TURNS = 1000,
  MAX_RESULT_COST = 10_000,
  MAX_USAGE = 1_000_000_000,
  MAX_REPORT_TEXT = 256_000;
const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cacheHitTokens', 'cacheMissTokens', 'cacheWriteTokens'];
const finiteCount = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_USAGE;
const filenameTokenCharacter = '[\\p{L}\\p{N}._-]';
const validGitObjectId = (value) => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
const validBranchName = (value) => typeof value === 'string' && value.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value);
/** Durable records, leases, CLI and MCP all share this identifier boundary. */
// This also names durable Git refs under refs/offload/jobs/<jobId>/….
// Keep the public/store/lease boundary compatible with Git's conservative
// component grammar rather than accepting IDs that later cannot be pinned.
const listingHint = (omittedByScope, omittedByLimit) =>
  [
    omittedByScope ? 'older terminal jobs are hidden; call offload_job with all:true to list them' : '',
    omittedByLimit ? `raise maxJobs (up to ${MAX_LIST_JOBS}) to list more` : '',
  ]
    .filter(Boolean)
    .join('; ');

/**
 * Merge per-repository listings into one. Each input already honors maxJobs
 * for its own repository, so the merge keeps every active job and the newest
 * terminal ones up to the same cap once, and recomputes the counts from the
 * rows that survive.
 */
export function mergeListings(listings, { maxJobs = DEFAULT_LIST_JOBS } = {}) {
  const rows = listings.flatMap(({ jobs }) => jobs).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const active = rows.filter((row) => !final(row.status)).length;
  let room = Math.max(0, Math.max(maxJobs, active) - active);
  const jobs = rows.filter((row) => (final(row.status) ? room-- > 0 : true));
  const sum = (key) => listings.reduce((total, { listing }) => total + (listing[key] || 0), 0);
  const omittedByScope = sum('omittedByScope'),
    omittedByLimit = sum('omittedByLimit') + (rows.length - jobs.length);
  const unknown = jobs.filter((row) => row.costUsd === null).length;
  return {
    jobs,
    totals: {
      shown: jobs.length,
      omitted: omittedByScope + omittedByLimit,
      omittedByScope,
      omittedByLimit,
      totalCostUsd: Number(jobs.reduce((total, row) => total + (row.costUsd ?? 0), 0).toFixed(6)),
      storeCostUsd: Number(sum('storeCostUsd').toFixed(6)),
      ...(unknown ? { costUnknownJobs: unknown } : {}),
      ...(omittedByScope || omittedByLimit ? { hint: listingHint(omittedByScope, omittedByLimit) } : {}),
    },
  };
}

export const validJobId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
export function validateJobId(value) {
  if (!validJobId(value)) throw new Error('valid job id is required');
  return value;
}
const validUsage = (value) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => USAGE_KEYS.includes(key)) &&
  USAGE_KEYS.every((key) => value[key] === undefined || finiteCount(value[key])) &&
  (value.cacheWriteTokens ?? 0) <= (value.cacheMissTokens ?? 0) &&
  (value.inputTokens === undefined || (value.cacheHitTokens ?? 0) + (value.cacheMissTokens ?? 0) === value.inputTokens);
const accumulateUsage = (prior, delta) =>
  Object.fromEntries(
    USAGE_KEYS.filter((key) => key !== 'cacheWriteTokens' || prior?.[key] !== undefined || delta?.[key] !== undefined).map((key) => [
      key,
      (prior?.[key] || 0) + (delta?.[key] || 0),
    ]),
  );
const usageConsistent = (usage) =>
  Object.values(usage).every(finiteCount) && usage.cacheHitTokens + usage.cacheMissTokens === usage.inputTokens;
// Provider-protocol fields a replayed assistant message must carry intact; keep in sync with the message-shape allowlist in src/store.mjs.
const PROVIDER_PROTOCOL_KEYS = ['reasoning_content', 'anthropic_content', 'openai_reasoning'];
const hasProviderProtocolState = (messages) =>
  Array.isArray(messages) &&
  messages.some((message) => message?.role === 'assistant' && PROVIDER_PROTOCOL_KEYS.some((key) => Object.hasOwn(message, key)));
const boundedActions = (list) =>
  list
    .filter((value) => typeof value === 'string')
    .slice(-8)
    .map((value) => value.slice(0, 300));
const boundedString = (value, cap) => (typeof value === 'string' && value.length <= cap ? value : undefined);
/** Take a UTF-8 byte prefix without turning a supplementary-plane character
 * into an unpaired surrogate. Redaction can enlarge short credential values,
 * so this bound must run after sanitizing and redacting external text. */
function truncateUtf8(value, maxBytes) {
  let bytes = 0;
  let end = 0;
  for (const codePoint of value) {
    const size = Buffer.byteLength(codePoint, 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += codePoint.length;
  }
  return value.slice(0, end);
}
function safeReportString(value, maxChars = MAX_REPORT_TEXT) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxChars || Buffer.byteLength(value, 'utf8') > MAX_REPORT_TEXT)
    return undefined;
  const sanitized = redactText(stripTerminalControls(value).replace(/[\x7F-\x9F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, ''));
  // Lists use their existing 1,500-character contract as a tighter byte
  // budget; full reports retain the documented global result limit.
  const bounded = truncateUtf8(sanitized, Math.min(MAX_REPORT_TEXT, maxChars));
  return bounded || undefined;
}
const safeReportText = (value) => safeReportString(value);
const MALFORMED_TOOL_FINISH_CONCERN =
  'The worker stopped on malformed tool-call JSON from the provider without calling finish; the server verifier passed, so the job finished. No summary, testsRun or review packet was reported: review the diff against the acceptance criteria.';
// Worker-side stops a passing server verifier may finish (besides malformed tool-call JSON).
const PROMOTABLE_WORKER_STOPS = new Set(['finish-protocol', 'no-finish']);
const VERIFIED_WITHOUT_FINISH_CONCERNS = Object.freeze({
  'finish-protocol':
    'The worker never made a valid finish call (it kept pairing finish with other tool calls); the server verifier passed, so the job finished. No summary, testsRun or review packet was reported: review the diff against the acceptance criteria.',
  'no-finish':
    'The worker ended without calling finish; the server verifier passed, so the job finished. No summary, testsRun or review packet was reported: review the diff against the acceptance criteria.',
});
const REPORT_SALVAGE_KINDS = new Set(['finish-arguments', 'plain-text', 'truncated-finish', 'truncated-text', 'truncated-reasoning']);
const SUMMARY_ONLY_REPORT_CONCERN =
  'Accepted without a detailed report: the worker finished with a summary and a passing review packet but no report text; reportResult.text holds the summary. Review it against the review packet claims.';
const safeReportSalvage = (value) => (REPORT_SALVAGE_KINDS.has(value) ? value : undefined);
// Fixed finish-protocol problem texts from the loop: at most 6 short, redacted lines.
const safeFinishProblems = (value) => {
  const list = Array.isArray(value)
    ? value.slice(0, 6).flatMap((item) => {
        const text = safeReportString(item, 200);
        return text ? [text] : [];
      })
    : [];
  return list.length ? list : undefined;
};
// Persisted copies of the worker's review packet and the server's check. Every
// text field goes through safeReportString; a malformed packet is not stored
// (the check already records why).
const packetText = (value, max) => safeReportString(value, max) ?? '';
function boundedReviewPacket(packet) {
  if (reviewPacketProblems(packet).length) return undefined;
  const L = REVIEW_PACKET_LIMITS;
  return {
    requirements: packet.requirements.map(({ criterion, status, evidence }) => ({
      criterion,
      status,
      evidence: packetText(evidence, L.evidence),
    })),
    claims: packet.claims.map(({ claim, path, startLine, endLine, quote }) => ({
      claim: packetText(claim, L.claim),
      path: packetText(path, L.path),
      startLine,
      endLine,
      quote: packetText(quote, L.quote),
    })),
    uncertain: packet.uncertain.map((item) => packetText(item, L.note)),
    ...(packet.decisions ? { decisions: packet.decisions.map((item) => packetText(item, L.note)) } : {}),
    ...(packet.changedFiles
      ? { changedFiles: packet.changedFiles.map(({ path, why }) => ({ path: packetText(path, L.path), why: packetText(why, L.why) })) }
      : {}),
  };
}
function boundedReviewPacketCheck(check) {
  if (!check || typeof check !== 'object' || Array.isArray(check) || !['passed', 'failed'].includes(check.status)) return undefined;
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const ints = (value, max) => (Array.isArray(value) ? value.filter((item) => Number.isSafeInteger(item) && item >= 0).slice(0, max) : []);
  const strings = (value, max) =>
    Array.isArray(value) ? value.slice(0, max).flatMap((item) => (safeReportString(item, 600) ? [safeReportString(item, 600)] : [])) : [];
  return {
    status: check.status,
    claims: count(check.claims),
    verifiedClaims: count(check.verifiedClaims),
    driftedClaims: count(check.driftedClaims),
    missingCriteria: ints(check.missingCriteria, 100),
    unlistedFiles: strings(check.unlistedFiles, 50),
    spotCheck: ints(check.spotCheck, REVIEW_PACKET_LIMITS.spotCheck),
    notDone: ints(check.notDone, 100),
    uncertain: count(check.uncertain),
    defects: strings(check.defects, REVIEW_PACKET_LIMITS.defects),
    warnings: strings(check.warnings, 10),
  };
}
// `job.reviewPacket` is the request flag; the worker's packet is stored as
// `reviewPacketEvidence`. Public views expose the packet as `reviewPacket`.
// Nothing here changes a job's status: the primary decides what a failed or
// missing check means.
function publicReviewPacket(job, detail) {
  if (job.reviewPacket !== true) return {};
  const stored = job.reviewPacketEvidence;
  const packet =
    stored && Array.isArray(stored.requirements) && Array.isArray(stored.claims) && Array.isArray(stored.uncertain) ? stored : undefined;
  const check = boundedReviewPacketCheck(job.reviewPacketCheck);
  if (!packet && !check) return {};
  const view = !packet
    ? undefined
    : detail === 'full'
      ? packet
      : {
          requirementCount: packet.requirements.length,
          claimCount: packet.claims.length,
          uncertain: packet.uncertain,
          notDone: packet.requirements.filter((entry) => entry.status !== 'done'),
          spotCheckClaims: (check?.spotCheck ?? []).flatMap((index) =>
            packet.claims[index] ? [{ index: index + 1, ...packet.claims[index] }] : [],
          ),
          ...(packet.changedFiles ? { changedFileCount: packet.changedFiles.length } : {}),
        };
  return { ...(view ? { reviewPacket: view } : {}), ...(check ? { reviewPacketCheck: check } : {}) };
}
// Redact the whole (bounded) message before cutting it to 1,500 bytes, so a
// credential straddling the cut cannot survive as an unrecognizable prefix.
const safeReportError = (value) => {
  const text = truncateUtf8(typeof value === 'string' ? value : String(value || ''), MAX_REPORT_TEXT);
  const redacted = safeReportString(text, MAX_REPORT_TEXT);
  return (redacted && truncateUtf8(redacted, 1500)) || 'report worker failed';
};
const PROVIDER_FAILURE_KINDS = new Set([
  'request',
  'response',
  'http',
  'transport',
  'attempt_timeout',
  'redirect',
  'sse_protocol',
  'sse_limit',
  'credit_exhausted',
  'transcript_corruption',
]);
const PROVIDER_FINISH_REASONS = new Set(['stop', 'length', 'tool_calls', 'function_call', 'content_filter', 'other']);
const CAPPED_FINISH_RECOVERY_STATES = new Set(['queued', 'consumed', 'settled']);
const BUDGET_FINISH_RECOVERY_STATES = new Set(['queued', 'consumed']);
const safeProviderFinishReason = (value) => {
  if (typeof value !== 'string') return undefined;
  return PROVIDER_FINISH_REASONS.has(value) ? value : 'other';
};
const BUDGET_RESERVATION_PROJECTIONS = new Set(['raw', 'tool-elision', 'deep-tool-elision']);
const MAX_BUDGET_RESERVATION_NUMBER = 10_000_000_000;
const safeBudgetReservationNumber = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_BUDGET_RESERVATION_NUMBER ? value : undefined;
// This record deliberately contains arithmetic only.  It is attached to a
// public job/event, so reject rather than coerce anything that could carry a
// transcript, path, provider response, or unbounded size.
const safeBudgetReservation = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const keys = [
    'conservativeInputTokens',
    'conservativeInputUsd',
    'minOutputTokens',
    'minOutputUsd',
    'remainingUsd',
    'requiredUsd',
    'shortfallUsd',
    'projection',
    'elidedToolResults',
  ];
  if (Object.keys(value).some((key) => !keys.includes(key))) return undefined;
  if (
    !Number.isSafeInteger(value.conservativeInputTokens) ||
    value.conservativeInputTokens < 0 ||
    value.conservativeInputTokens > MAX_USAGE ||
    value.minOutputTokens !== 16 ||
    !Number.isSafeInteger(value.elidedToolResults) ||
    value.elidedToolResults < 0 ||
    value.elidedToolResults > MAX_USAGE ||
    !BUDGET_RESERVATION_PROJECTIONS.has(value.projection)
  )
    return undefined;
  for (const key of ['conservativeInputUsd', 'minOutputUsd', 'remainingUsd', 'requiredUsd', 'shortfallUsd'])
    if (safeBudgetReservationNumber(value[key]) === undefined) return undefined;
  if (
    Math.abs(value.requiredUsd - (value.conservativeInputUsd + value.minOutputUsd)) > 1e-12 ||
    Math.abs(value.shortfallUsd - Math.max(0, value.requiredUsd - value.remainingUsd)) > 1e-12
  )
    return undefined;
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
};
const BUDGET_CAPS = new Set(['turns', 'usd', 'reservation', 'other']);
const MAX_BUDGET_STOP_USD = 10_000;
// Which cap ended a BUDGET round and what had been spent against it. Numbers
// only: it reaches public views, events and the report.
const safeBudgetStop = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !BUDGET_CAPS.has(value.cap)) return undefined;
  const turn = (number) => Number.isSafeInteger(number) && number >= 0 && number <= MAX_RESULT_TURNS;
  const usd = (number) => Number.isFinite(number) && number >= 0 && number <= MAX_BUDGET_STOP_USD;
  if (!turn(value.turns) || !turn(value.maxTurns) || !usd(value.costUsd) || !usd(value.maxUsd)) return undefined;
  return { cap: value.cap, turns: value.turns, maxTurns: value.maxTurns, costUsd: value.costUsd, maxUsd: value.maxUsd };
};
// A worker names the cap it tripped, but the manager is the accounting
// authority: a custom or forged label falls back to comparing the totals.
function budgetStopFor({ reported, turns, costUsd, budget }) {
  const stop = {
    cap: BUDGET_CAPS.has(reported)
      ? reported
      : turns >= (budget?.maxTurns ?? Infinity)
        ? 'turns'
        : costUsd >= (budget?.maxUsd ?? Infinity)
          ? 'usd'
          : 'other',
    turns,
    maxTurns: budget?.maxTurns,
    costUsd: Math.round(costUsd * 1e6) / 1e6,
    maxUsd: budget?.maxUsd,
  };
  return safeBudgetStop(stop);
}
// The closed, bounded, re-sanitized view of why a worker round FAILED. Only a
// FAILED job shows it: a continued round that ends otherwise has reset it.
const failureView = (job) => {
  const failureKind = safeFailureKind(job?.failureKind);
  const toolFailure = safeToolFailure(job?.toolFailure);
  const finalizationError = safeFinalizationError(job?.finalizationError);
  const finishProblems = safeFinishProblems(job?.finishProblems);
  return {
    ...(failureKind ? { failureKind } : {}),
    ...(finishProblems ? { finishProblems } : {}),
    ...(toolFailure ? { toolFailure } : {}),
    ...(finalizationError ? { finalizationError } : {}),
  };
};
const safeFinalizationError = (error) =>
  error && /^E_(?:WORKTREE|GIT)_[A-Z_]+$/.test(error.code || '')
    ? { code: error.code, message: redactText(stripTerminalControls(String(error.message || ''))).slice(0, 2500) }
    : undefined;
const finalizationErrorChange = (error) => {
  const finalizationError = safeFinalizationError(error);
  return finalizationError ? { finalizationError } : {};
};
const safeProviderFailure = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !PROVIDER_FAILURE_KINDS.has(value.kind)) return undefined;
  const failure = { kind: value.kind };
  if (Number.isSafeInteger(value.attempts) && value.attempts > 0 && value.attempts <= 16) failure.attempts = value.attempts;
  if (value.kind === 'http' && Number.isSafeInteger(value.status) && value.status >= 100 && value.status <= 599)
    failure.status = value.status;
  if (value.kind === 'attempt_timeout' && Number.isSafeInteger(value.timeoutMs) && value.timeoutMs >= 30_000 && value.timeoutMs <= 600_000)
    failure.timeoutMs = value.timeoutMs;
  if ((value.kind === 'request' || value.kind === 'response') && safeProviderFailureReason(value.reason)) failure.reason = value.reason;
  if (value.kind === 'http' || value.kind === 'credit_exhausted') {
    const errorType = safeProviderErrorSlug(value.errorType);
    if (errorType) failure.errorType = errorType;
    const errorCode = safeProviderErrorSlug(value.errorCode);
    if (errorCode) failure.errorCode = errorCode;
    const hint = safeProviderFailureHint(value.hint);
    if (hint) failure.hint = hint;
  }
  if (typeof value.retryable === 'boolean') failure.retryable = value.retryable;
  return failure;
};
const providerFailureMessage = (failure) => {
  switch (failure?.kind) {
    case 'transcript_corruption':
      return 'Provider transcript was corrupt';
    case 'attempt_timeout':
      return failure.timeoutMs ? `Provider request timed out after ${Math.floor(failure.timeoutMs / 1000)}s` : 'Provider request timed out';
    case 'redirect':
      return 'Provider redirect rejected';
    case 'http':
      return failure.status
        ? `Provider request failed (HTTP ${failure.status}${
            failure.errorType ? ` ${failure.errorType}${failure.errorCode ? `/${failure.errorCode}` : ''}` : ''
          })`
        : 'Provider request failed';
    case 'sse_protocol':
      return 'Provider response stream was invalid';
    case 'sse_limit':
      return 'Provider response stream exceeded a safety limit';
    case 'response':
      return failure.reason ? `Provider response was invalid (${failure.reason})` : 'Provider response was invalid';
    default:
      return failure?.reason ? `Provider request failed (${failure.reason})` : 'Provider request failed';
  }
};
const safeReportList = (value) =>
  Array.isArray(value)
    ? value
        .map((item) => safeReportString(item, 1500))
        .filter(Boolean)
        .slice(0, 100)
    : [];
const boundedStrings = (value, count = 100, cap = 1500) =>
  Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.length <= cap).slice(0, count) : undefined;
function cleanText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0\r]/.test(value);
}
/** Validate only a caller-supplied repository hint. Undefined means the
 * caller intentionally left routing to Core; an empty/relative hint must
 * never silently select the server's cwd or a client environment fallback. */
export function validateExplicitRepoPath(value) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\0-\x1f\x7f]/.test(value) || !isAbsolute(value))
    throw new Error('repoPath must be a non-empty absolute path');
}
function canonicalPaths(paths, required = true) {
  if (!Array.isArray(paths) || paths.length > MAX_PATHS || (required && paths.length === 0)) return null;
  try {
    const normalized = paths.map((path) => {
      // Backslashes are deliberately never scope syntax. On POSIX they name
      // a different file, so accepting them here would create path aliases.
      if (!cleanText(path, MAX_PATH_LENGTH) || path.includes('\\')) throw new Error('invalid path');
      const normalizedPath = normalizePath(path);
      if (normalizedPath !== path) throw new Error('non-canonical path');
      return normalizedPath;
    });
    return new Set(normalized).size === normalized.length ? normalized : null;
  } catch {
    return null;
  }
}
function validPaths(paths, required = true) {
  return canonicalPaths(paths, required) !== null;
}
// relevantPaths entries are advisory reading hints, so unlike a scope they may
// carry a ":START-END" 1-based inclusive line range. Each path part is held to
// exactly the canonicalPaths rules and the range must round-trip (no leading
// zeros), so one spelling means one thing at every validation boundary.
function canonicalRelevantPaths(paths) {
  if (!Array.isArray(paths) || paths.length > MAX_PATHS) return null;
  const entries = [];
  for (const entry of paths) {
    if (!cleanText(entry, MAX_PATH_LENGTH)) return null;
    const split = splitRelevantPath(entry);
    if (split.invalid) return null;
    const plain = canonicalPaths([split.path]);
    if (!plain) return null;
    const canonical = split.range ? `${plain[0]}:${split.range.start}-${split.range.end}` : plain[0];
    if (canonical !== entry) return null;
    entries.push(canonical);
  }
  return new Set(entries).size === entries.length ? entries : null;
}
/** Fallback routes in order; a legacy record's single `fallback` is `fallbacks: [fallback]`. */
export function executionFallbacks(execution) {
  if (Array.isArray(execution?.fallbacks)) return execution.fallbacks;
  return execution?.fallback ? [execution.fallback] : [];
}
/** The full route chain: the primary route first, then its fallbacks. */
const executionRoutes = (execution) => [execution, ...executionFallbacks(execution)];
// The snapshotted credit-fallback chain as callers may see it: provider
// family and concrete model per route, never endpoints or key references.
function publicRoutes(job) {
  const execution = job?.executionProfile;
  if (!execution || typeof execution.model !== 'string') return undefined;
  const stage = recordedProviderStage(job);
  const provider = ({ type, baseUrl }) =>
    isOpenAIEndpoint(baseUrl)
      ? 'openai'
      : isDeepSeekEndpoint(baseUrl)
        ? 'deepseek'
        : type === 'anthropic-messages'
          ? 'anthropic'
          : 'openai-compatible';
  return executionRoutes(execution).map((route, index) => ({
    provider: provider(route),
    model: route.model,
    ...(index === stage ? { active: true } : {}),
  }));
}
/** Persisted route stage; a legacy `creditFallback: true` record without `providerStage` is stage 1. */
export function recordedProviderStage(job) {
  if (Number.isSafeInteger(job?.providerStage) && job.providerStage >= 0) return job.providerStage;
  return job?.creditFallback === true ? 1 : 0;
}
/**
 * The route a job runs on now, for the job list: `stage` of `of` routes, and
 * why it is past the first (a hop inside this job, or a start under another
 * job's credit cool-down). Undefined for a job without a fallback chain.
 */
function activeRoute(job) {
  const routes = publicRoutes(job);
  if (!routes || routes.length < 2) return undefined;
  const stage = Math.min(recordedProviderStage(job), routes.length - 1);
  const start = Number.isSafeInteger(job.providerStartStage) ? job.providerStartStage : 0;
  return {
    stage,
    of: routes.length,
    model: routes[stage].model,
    ...(stage > start ? { reason: 'credit-fallback' } : stage > 0 ? { reason: 'credit-cooldown' } : {}),
  };
}
const safeCreditCooldown = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const fields = ['sourceJobId', 'exhaustedAt', 'until'].filter((key) => typeof value[key] === 'string' && value[key].length <= 128);
  return fields.length ? Object.fromEntries(fields.map((key) => [key, value[key]])) : undefined;
};
// A credit-exhausted route is skipped by later starts for this long (Core
// passes the configured limits.creditCooldownMinutes).
export const DEFAULT_CREDIT_COOLDOWN_MS = 30 * 60_000;
// Credit belongs to an account key on an endpoint, not to one model, so every
// profile that uses the same key and endpoint shares a cool-down.
const creditRouteKey = (route) =>
  route && typeof route.baseUrl === 'string' ? JSON.stringify([route.type, route.baseUrl, route.keyRef ?? null]) : undefined;
/**
 * The newest explicit credit exhaustion per route among `jobs` (their
 * recorded `providerTransitions`), within `windowMs` of `nowMs`.
 */
export function creditExhaustions(jobs, { nowMs, windowMs }) {
  const newest = new Map();
  for (const job of jobs) {
    const chain = executionRoutes(job?.executionProfile);
    for (const transition of Array.isArray(job?.providerTransitions) ? job.providerTransitions : []) {
      const at = Date.parse(transition?.at ?? '');
      const key = Number.isSafeInteger(transition?.from) ? creditRouteKey(chain[transition.from]) : undefined;
      if (!key || !Number.isFinite(at) || at > nowMs || nowMs - at >= windowMs) continue;
      if (!newest.has(key) || newest.get(key).atMs < at) newest.set(key, { atMs: at, jobId: job.id });
    }
  }
  return newest;
}
function validExecutionProfile(value) {
  if (value == null) return true;
  const permitted = new Set([
    'type',
    'baseUrl',
    'keyRef',
    'model',
    'effort',
    'pricing',
    'pricingFile',
    'attemptTimeoutMs',
    'fallback',
    'fallbacks',
  ]);
  const cleanProviderText = (text, maximum) =>
    typeof text === 'string' && text.length > 0 && text.length <= maximum && !/[\x00-\x1f\x7f]/.test(text);
  const one = (profile, nested = false) => {
    if (
      !profile ||
      typeof profile !== 'object' ||
      Array.isArray(profile) ||
      Object.keys(profile).some((key) => !permitted.has(key) || (nested && (key === 'fallback' || key === 'fallbacks'))) ||
      !isSupportedProviderType(profile.type) ||
      !cleanProviderText(profile.baseUrl, 2048) ||
      !cleanText(profile.model, 128) ||
      modelPolicyViolation(profile) ||
      !cleanText(profile.keyRef, 4096) ||
      (profile.effort !== undefined && !allowedEffort.has(profile.effort)) ||
      (profile.pricing !== undefined && !cleanProviderText(profile.pricing, 128)) ||
      (profile.pricingFile !== undefined && (!cleanProviderText(profile.pricingFile, 4096) || !isAbsolute(profile.pricingFile))) ||
      (profile.attemptTimeoutMs !== undefined &&
        (!Number.isSafeInteger(profile.attemptTimeoutMs) || profile.attemptTimeoutMs < 30_000 || profile.attemptTimeoutMs > 600_000))
    )
      return false;
    try {
      parseKeyRef(profile.keyRef);
      const url = new URL(profile.baseUrl);
      return (
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      );
    } catch {
      return false;
    }
  };
  if (!one(value)) return false;
  if (value.fallbacks !== undefined) {
    // Primary plus at most MAX_PROVIDER_ROUTES - 1 fallbacks; the singular field mirrors the first.
    if (!Array.isArray(value.fallbacks) || value.fallbacks.length < 1 || value.fallbacks.length > MAX_PROVIDER_ROUTES - 1) return false;
    if (!value.fallbacks.every((route) => one(route, true))) return false;
    if (value.fallback === undefined || JSON.stringify(value.fallback) !== JSON.stringify(value.fallbacks[0])) return false;
    return true;
  }
  return value.fallback === undefined || one(value.fallback, true);
}
// Bounded diagnostic only: why a verifier can or cannot import the primary's
// installed dependencies. Never an authority; reads come from the live link.
const DEPENDENCY_STATES = new Set([
  'linked',
  'absent',
  'not-a-directory',
  'wrong-owner',
  'unresolvable',
  'not-canonical',
  'tracked',
  'link-failed',
  'not-linked',
]);
const MAX_NARROWED_COMMAND = 2000;
const PLUGIN_VERSION_TIMEOUT_SEC = 60;
const MAX_LITERAL_SCAN_BYTES = 512 * 1024;
const TEST_CODE_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.py$/;
// The suites a preexisting-unchanged failure sits in: files named by the
// failure output, else test files holding a failing test's leaf name as a string literal.
function failingSuiteFiles({ files, failing, repoPath, resolvedFiles }) {
  const named = verifierFiles(files);
  if (named.length) return named;
  const leaves = [...new Set((failing ?? []).map((name) => String(name).split(' > ').pop().trim()).filter(Boolean))];
  if (!leaves.length) return [];
  const found = [];
  for (const file of verifierFiles((resolvedFiles ?? []).filter((candidate) => TEST_CODE_FILE.test(candidate)))) {
    try {
      const path = join(repoPath, file);
      if (statSync(path).size > MAX_LITERAL_SCAN_BYTES) continue;
      const text = readFileSync(path, 'utf8');
      if (leaves.some((leaf) => [`'${leaf}'`, `"${leaf}"`, `\`${leaf}\``].some((literal) => text.includes(literal)))) found.push(file);
    } catch {
      // Unreadable: not identified.
    }
  }
  return found;
}
// Adds applyThenVerify + excludes, or excludes + narrowing, to a
// preexisting-unchanged environment. Any error leaves it unchanged.
function narrowedEnvironment(environment, { failing, repoPath, testCommand, denyRead, resolvedFiles }) {
  if (environment?.kind !== 'preexisting-unchanged') return environment;
  try {
    const suites = failingSuiteFiles({ files: environment.files, failing, repoPath, resolvedFiles });
    if (!suites.length) return environment;
    const narrowed = narrowTestCommand({ repoPath, testCommand, denyRead, files: suites });
    if (!narrowed) return environment;
    const excludes = verifierFiles(narrowed.drop?.length ? narrowed.drop : suites);
    if (typeof narrowed.command === 'string' && narrowed.command.trim() && narrowed.command.length <= MAX_NARROWED_COMMAND)
      return { ...environment, applyThenVerify: narrowed.command, excludes };
    if (typeof narrowed.reason === 'string' && narrowed.reason)
      return { ...environment, excludes, narrowing: narrowed.reason.slice(0, 240) };
    return environment;
  } catch {
    return environment;
  }
}
const validRuntimePreflight = (value) =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && value.server === 'current';
const safeVerifyEnvironment = (value) =>
  isVerifierEnvironmentKind(value?.kind)
    ? {
        kind: value.kind,
        detail: String(value.detail ?? '').slice(
          0,
          value.kind === 'preexisting-unchanged' && value.cause === 'temp-dir-denied'
            ? value.testOutputInferred === true
              ? 600
              : 480
            : 240,
        ),
        ...(value.cause === 'interpreter-startup' ||
        value.cause === 'random-device-denied' ||
        (value.kind === 'preexisting-unchanged' && value.cause === 'temp-dir-denied')
          ? { cause: value.cause }
          : {}),
        ...(value.kind === 'preexisting-unchanged' && Array.isArray(value.tolerate) && value.tolerate.length
          ? {
              tolerate: value.tolerate
                .filter((name) => typeof name === 'string' && name)
                .slice(0, 20)
                .map((name) => name.slice(0, 200)),
            }
          : {}),
        ...(cleanTestOutputSuggestion(value.testOutputSuggestion)
          ? { testOutputSuggestion: cleanTestOutputSuggestion(value.testOutputSuggestion) }
          : {}),
        ...(value.kind === 'preexisting-unchanged' &&
        value.testOutputInferred === true &&
        cleanTestOutputSuggestion(value.testOutputSuggestion)
          ? { testOutputInferred: true }
          : {}),
        ...(verifierFiles(value.files).length ? { files: verifierFiles(value.files) } : {}),
        ...(value.specifier ? { specifier: String(value.specifier).slice(0, 214) } : {}),
        ...(typeof value.applyThenVerify === 'string' && value.applyThenVerify.trim()
          ? { applyThenVerify: value.applyThenVerify.slice(0, MAX_NARROWED_COMMAND) }
          : {}),
        ...(verifierFiles(value.excludes).length ? { excludes: verifierFiles(value.excludes) } : {}),
        ...(typeof value.narrowing === 'string' && value.narrowing.trim() ? { narrowing: value.narrowing.slice(0, 240) } : {}),
        ...(value.kind === 'preexisting-unchanged' && Number.isSafeInteger(value.fixed) && value.fixed > 0
          ? {
              fixed: value.fixed,
              ...(Number.isSafeInteger(value.snapshotFailures) && value.snapshotFailures >= value.fixed
                ? { snapshotFailures: value.snapshotFailures }
                : {}),
            }
          : {}),
        ...(value.kind === 'preexisting-unchanged' && Number.isSafeInteger(value.failingCount) && value.failingCount > 0
          ? { failingCount: Math.min(value.failingCount, 1_000_000) }
          : {}),
        ...(value.kind === 'native-module-crash' && /^[A-Za-z0-9_.-]{1,120}$/.test(value.module) ? { module: value.module } : {}),
        ...(value.kind === 'native-module-crash' && /^[A-Za-z0-9_.-]{1,120}$/.test(value.nativeModule)
          ? { nativeModule: value.nativeModule }
          : {}),
      }
    : undefined;
const BASELINE_STATUSES = new Set(['compared', 'skipped', 'inconclusive']);
// Configured verifier duration thresholds (Config.verifier), recorded per job at start.
const validVerifierDuration = (value) =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).every((key) => key === 'minFraction' || key === 'msPerKiB') &&
  (value.minFraction === undefined || (Number.isFinite(value.minFraction) && value.minFraction >= 0 && value.minFraction <= 1)) &&
  (value.msPerKiB === undefined || (Number.isFinite(value.msPerKiB) && value.msPerKiB >= 0 && value.msPerKiB <= 100_000));
const DURATION_RUNS = new Set(['result', 'snapshot']);
const DURATION_SOURCES = new Set(['history', 'snapshot']);
const safeDurationWarnings = (value) =>
  (Array.isArray(value) ? value : [])
    .filter((item) => DURATION_RUNS.has(item?.run) && DURATION_SOURCES.has(item.source))
    .slice(0, 2)
    .map((item) => ({
      run: item.run,
      durationMs: baselineCount(item.durationMs),
      expectedMs: baselineCount(item.expectedMs),
      source: item.source,
      minFraction: Number.isFinite(item.minFraction) && item.minFraction > 0 && item.minFraction <= 1 ? item.minFraction : 0,
    }));
const baselineCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 1_000_000_000) : 0);
const baselineRunSummary = (value, { cached = false } = {}) =>
  value && typeof value === 'object'
    ? {
        code: Number.isSafeInteger(value.code) ? value.code : null,
        failures: baselineCount(value.failures),
        distinct: baselineCount(value.distinct),
        durationMs: baselineCount(value.durationMs),
        ...(cached ? { cached: value.cached === true } : {}),
        ...(Number.isSafeInteger(value.summaryFailed) && value.summaryFailed >= 0 ? { summaryFailed: value.summaryFailed } : {}),
        ...(Number.isSafeInteger(value.passed) && value.passed >= 0 ? { passed: baselineCount(value.passed) } : {}),
        ...(baselineCount(value.detailedFailures) ? { detailedFailures: baselineCount(value.detailedFailures) } : {}),
        ...(baselineCount(value.deniedFailures) ? { deniedFailures: baselineCount(value.deniedFailures) } : {}),
      }
    : undefined;
// A bounded projection of the baseline-diff comparison. Failing test names come
// from the worker-influenced test output, so they are control-stripped and capped.
const safeVerifyBaseline = (value) => {
  if (value?.mode !== 'baseline-diff' || !BASELINE_STATUSES.has(value.status)) return undefined;
  const text = (item, max) =>
    stripTerminalControls(String(item ?? ''))
      .replace(/[\t\r\n\x7F-\x9F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, ' ')
      .trim()
      .slice(0, max);
  const baseline = baselineRunSummary(value.baseline, { cached: true });
  const result = baselineRunSummary(value.result);
  return {
    mode: 'baseline-diff',
    status: value.status,
    ...(typeof value.reason === 'string' && /^[a-z][a-z-]{0,59}$/.test(value.reason) ? { reason: value.reason } : {}),
    ...(typeof value.format === 'string' && /^[a-z+-]{1,60}$/.test(value.format) ? { format: value.format } : {}),
    ...(baseline ? { baseline } : {}),
    ...(result ? { result } : {}),
    preexisting: baselineCount(value.preexisting),
    fixed: baselineCount(value.fixed),
    newFailureCount: baselineCount(value.newFailureCount),
    newFailures: (Array.isArray(value.newFailures) ? value.newFailures : []).slice(0, 50).map((name) => text(name, 160)),
    ...(Array.isArray(value.changedFailures) && value.changedFailures.length
      ? {
          changedFailureCount: baselineCount(value.changedFailureCount) || value.changedFailures.length,
          changedFailures: value.changedFailures.slice(0, 50).map((item) => {
            const side = (part) => ({
              headline: redactText(text(part?.headline, 200)),
              ...(part?.location ? { location: text(part.location, 300) } : {}),
            });
            return { name: text(item?.name, 160), before: side(item?.before), after: side(item?.after) };
          }),
        }
      : {}),
    ...(value.status === 'inconclusive' && value.unparsedFailures && cleanUnparsed(value.unparsedFailures)
      ? { unparsedFailures: cleanUnparsed(value.unparsedFailures) }
      : {}),
    ...(value.regression === true ? { regression: true } : {}),
    ...(baselineCount(value.expectedMs) ? { expectedMs: baselineCount(value.expectedMs) } : {}),
  };
};
const publicVerifierDeps = (job) => {
  const recorded = safeVerifierDeps(job.workspaceVerifierDeps);
  if (recorded)
    return {
      verifierDeps: recorded.verifierDeps,
      ...(recorded.reason ? { verifierDepsReason: recorded.reason } : {}),
      ...(recorded.nestedCount ? { verifierDepsNested: recorded.nestedCount } : {}),
    };
  // Records created before the readiness probe only know the link outcome.
  if (!DEPENDENCY_STATES.has(job.workspaceDependencies)) return {};
  return job.workspaceDependencies === 'linked'
    ? { verifierDeps: 'ok' }
    : { verifierDeps: 'missing', verifierDepsReason: job.workspaceDependencies };
};
const VERIFIER_DEPS = new Set(['ok', 'partial', 'missing', 'not-applicable']);
const safeVerifierDeps = (value) =>
  VERIFIER_DEPS.has(value?.verifierDeps)
    ? {
        verifierDeps: value.verifierDeps,
        ...(typeof value.reason === 'string' && /^[a-z-]{1,40}$/.test(value.reason) ? { reason: value.reason } : {}),
        ...(Number.isSafeInteger(value.nestedCount) && value.nestedCount > 0 ? { nestedCount: value.nestedCount } : {}),
      }
    : undefined;
const workspaceDependencyState = (workspace) => ({
  ...(DEPENDENCY_STATES.has(workspace?.dependencies?.nodeModules) ? { workspaceDependencies: workspace.dependencies.nodeModules } : {}),
  ...(safeVerifierDeps(workspace?.dependencies?.verifierDeps)
    ? { workspaceVerifierDeps: safeVerifierDeps(workspace.dependencies.verifierDeps) }
    : {}),
});
// `writePaths` is a convenience snapshot written alongside a job, never an
// authority. Derive the operative scope from fields validated at every
// persisted-job boundary so a modified record cannot widen a lease or sandbox.
const writeScope = (job) => [...(job.ownedPaths || []), ...(job.extraWritable || [])];
const JOB_INPUT_KEYS = [
  'task',
  'mode',
  'acceptanceCriteria',
  'ownedPaths',
  'inputFiles',
  'relevantPaths',
  'testCommand',
  'testCommandSource',
  'requireSandbox',
  'unsafePolicyOnlyVerifier',
  'acceptVerifierBlockers',
  'acceptUnknownScopeBlockers',
  'profile',
  'effort',
  'maxRepairRounds',
  'budget',
  'allowNetwork',
  'reviewPacket',
  'extraWritable',
  'repoPath',
  'denyRead',
  'configuredModel',
  'executionProfile',
  'pricingId',
  'pricingFetchedAt',
  'pricingSnapshot',
  'sandboxMode',
  'verifierMode',
  'verifierTimeoutSec',
  'verifierDuration',
  'verifierLoopback',
  'verifierInterpreter',
  'verifierInterpreterRoots',
  'verifierDeveloperDir',
];
const jobInput = (input) =>
  Object.fromEntries(JOB_INPUT_KEYS.flatMap((key) => (input[key] === undefined ? [] : [[key, structuredClone(input[key])]])));
function changedFiles(patch) {
  // Real snapshots always supply an authoritative NUL file list. This parser
  // remains solely for legacy injected test/adapters, and rejects a raw patch
  // that cannot be represented as text instead of manufacturing paths from a
  // lossy U+FFFD conversion.
  const text =
    typeof patch === 'string'
      ? patch
      : Buffer.isBuffer(patch)
        ? new TextDecoder('utf-8', { fatal: true }).decode(patch)
        : (() => {
            throw new TypeError('patch must be a string or Buffer');
          })();
  const files = [];
  for (const line of text.split('\n')) {
    const match = /^diff --git a\/(.*?) b\/(.*)$/.exec(line);
    if (match) files.push({ path: match[2], status: 'M' });
    else if (line.startsWith('new file mode ') && files.at(-1)) files.at(-1).status = 'A';
    else if (line.startsWith('deleted file mode ') && files.at(-1)) files.at(-1).status = 'D';
  }
  return files;
}

/** Validate an untrusted caller request without touching a repository, store,
 * provider, or lease. Core and CLI use this before state initialization. */
export function validateJobRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype)
    throw new Error('job request must be a plain object');
  if (Object.keys(input).some((key) => !JOB_INPUT_KEYS.includes(key))) throw new Error('job request contains an unknown property');
  if (!input || !cleanText(input.task, MAX_TASK) || !input.task.trim())
    throw new Error('task is required and must be at most 32000 characters');
  if (input.mode != null && input.mode !== 'write' && input.mode !== 'report') throw new Error('mode must be write or report');
  const mode = input.mode || 'write';
  const ownedPaths = canonicalPaths(input.ownedPaths ?? (mode === 'report' ? [] : undefined), mode !== 'report');
  if (!ownedPaths)
    throw new Error(
      mode === 'report'
        ? 'ownedPaths must be an array of relative paths/globs'
        : 'ownedPaths must be a non-empty array of relative paths/globs',
    );
  if (mode === 'report' && ownedPaths.length) throw new Error('report jobs must not declare ownedPaths');
  validateReportInputFiles(input.inputFiles);
  if (mode !== 'report' && input.inputFiles != null) throw new Error('inputFiles are available only to report jobs');
  if (mode === 'report' && input.inputFiles?.length) {
    const durableText = [
      input.task,
      ...(Array.isArray(input.acceptanceCriteria) ? input.acceptanceCriteria : []),
      ...(Array.isArray(input.relevantPaths) ? input.relevantPaths : []),
      ...(Array.isArray(input.denyRead) ? input.denyRead : []),
    ];
    const repeatsRawInput = input.inputFiles.some((path) => {
      const name = basename(path);
      const filename = name
        ? new RegExp(`(?<!${filenameTokenCharacter})${escapeRegExp(name)}(?!${filenameTokenCharacter})`, 'u')
        : undefined;
      return durableText.some((text) => typeof text === 'string' && (text.includes(path) || filename?.test(text)));
    });
    if (repeatsRawInput)
      throw new Error('report jobs must not repeat raw inputFiles paths or basenames; use input ordinals or generic private paths');
  }
  if (mode === 'report' && input.testCommand != null) throw new Error('report jobs do not run testCommand');
  if (mode === 'report' && input.extraWritable !== undefined && (!Array.isArray(input.extraWritable) || input.extraWritable.length))
    throw new Error('report jobs must not declare writable paths');
  if (mode === 'report' && Object.hasOwn(input, 'allowNetwork')) throw new Error('report jobs do not allow network access');
  if (
    mode === 'report' &&
    (Object.hasOwn(input, 'requireSandbox') ||
      Object.hasOwn(input, 'unsafePolicyOnlyVerifier') ||
      input.acceptVerifierBlockers !== undefined ||
      input.acceptUnknownScopeBlockers !== undefined ||
      input.verifierMode !== undefined ||
      input.verifierTimeoutSec !== undefined ||
      input.verifierInterpreter !== undefined ||
      input.verifierDeveloperDir !== undefined)
  )
    throw new Error('report jobs do not use verifier sandbox options');
  if (
    input.acceptanceCriteria != null &&
    (!Array.isArray(input.acceptanceCriteria) ||
      input.acceptanceCriteria.length > MAX_CRITERIA ||
      !input.acceptanceCriteria.every((x) => cleanText(x, MAX_CRITERION)))
  )
    throw new Error('acceptanceCriteria must be bounded non-empty strings');
  if (input.effort != null && !allowedEffort.has(input.effort)) throw new Error('effort must be normal or high');
  if (input.maxRepairRounds != null && (!Number.isInteger(input.maxRepairRounds) || input.maxRepairRounds < 0 || input.maxRepairRounds > 4))
    throw new Error('maxRepairRounds must be an integer from 0 to 4');
  if (input.relevantPaths != null && !canonicalRelevantPaths(input.relevantPaths))
    throw new Error('relevantPaths must be relative paths/globs, optionally suffixed :START-END (1-based lines, START <= END)');
  const extraWritable = input.extraWritable == null ? [] : canonicalPaths(input.extraWritable, false);
  if (!extraWritable) throw new Error('extraWritable must be relative paths/globs');
  // Extra-writable paths are intentionally discarded at finalization while
  // owned paths can be integrated and reverted. Any possible intersection
  // makes the authority ambiguous (and owned-first classification would
  // otherwise retain it), so reject conservatively at every raw/persisted
  // validation boundary rather than guessing a precedence.
  if (pathsOverlap(ownedPaths, extraWritable))
    throw new Error('extraWritable must not duplicate or overlap ownedPaths; scopes must be demonstrably disjoint');
  if (input.testCommand != null && !cleanText(input.testCommand, 8192))
    throw new Error('testCommand must be a non-empty string up to 8192 characters');
  if (input.testCommandSource != null && !['caller', 'repo'].includes(input.testCommandSource))
    throw new Error('testCommandSource is invalid');
  if (input.profile != null && !cleanText(input.profile, 128)) throw new Error('profile is invalid');
  if (input.denyRead != null && !validPaths(input.denyRead, false)) throw new Error('denyRead must be relative paths/globs');
  if (input.allowNetwork != null && typeof input.allowNetwork !== 'boolean') throw new Error('allowNetwork must be boolean');
  if (input.reviewPacket != null && typeof input.reviewPacket !== 'boolean') throw new Error('reviewPacket must be boolean');
  if (input.requireSandbox != null && typeof input.requireSandbox !== 'boolean') throw new Error('requireSandbox must be boolean');
  if (input.unsafePolicyOnlyVerifier != null && typeof input.unsafePolicyOnlyVerifier !== 'boolean')
    throw new Error('unsafePolicyOnlyVerifier must be boolean');
  if (input.acceptVerifierBlockers != null && typeof input.acceptVerifierBlockers !== 'boolean')
    throw new Error('acceptVerifierBlockers must be boolean');
  if (input.acceptUnknownScopeBlockers != null && typeof input.acceptUnknownScopeBlockers !== 'boolean')
    throw new Error('acceptUnknownScopeBlockers must be boolean');
  if (input.unsafePolicyOnlyVerifier === true && input.testCommandSource === 'repo')
    throw new Error('repository testCommand cannot use unsafe policy-only verification');
  if (input.verifierMode != null && !VERIFIER_MODES.has(input.verifierMode))
    throw new Error('verifierMode must be standard or baseline-diff');
  if (
    input.verifierTimeoutSec != null &&
    (!Number.isInteger(input.verifierTimeoutSec) ||
      input.verifierTimeoutSec < MIN_VERIFIER_TIMEOUT_SEC ||
      input.verifierTimeoutSec > MAX_VERIFIER_TIMEOUT_SEC)
  )
    throw new Error('verifierTimeoutSec must be an integer from 5 to 1800');
  if (input.verifierDuration != null && !validVerifierDuration(input.verifierDuration))
    throw new Error('verifierDuration must be { minFraction: 0-1, msPerKiB: 0-100000 }');
  if (input.verifierLoopback != null && typeof input.verifierLoopback !== 'boolean') throw new Error('verifierLoopback must be boolean');
  // The baseline run exists to tolerate failures a snapshot already had, which
  // is only meaningful under a real sandbox and an authenticated private copy.
  if (input.verifierMode === 'baseline-diff' && input.unsafePolicyOnlyVerifier === true)
    throw new Error('baseline-diff verification requires the macOS sandbox and cannot use unsafePolicyOnlyVerifier');
  if (input.verifierInterpreter != null) normalizeInterpreterDeclaration(input.verifierInterpreter);
  if (input.verifierInterpreterRoots != null) validateInterpreterRoots(input.verifierInterpreterRoots);
  // Core resolves the declaration to a canonical developer dir; a raw caller
  // value must at least name one, and is re-validated before every grant.
  if (input.verifierDeveloperDir != null) {
    if (typeof input.verifierDeveloperDir !== 'string') throw new Error('verifierDeveloperDir: must be an absolute path string');
    try {
      developerRootOf(input.verifierDeveloperDir);
    } catch {
      throw new Error(
        'verifierDeveloperDir: must be an Xcode developer directory such as /Applications/Xcode.app/Contents/Developer, or /Library/Developer/CommandLineTools',
      );
    }
  }
  validateExplicitRepoPath(input.repoPath);
  if (!validExecutionProfile(input.executionProfile)) throw new Error('executionProfile is invalid');
  // A spelling error in a safety cap must never be silently ignored and
  // replaced by a looser configured default. Keep this central check for
  // MCP/library callers as well as the CLI's pre-Core validation.
  if (
    input.budget != null &&
    (!input.budget ||
      typeof input.budget !== 'object' ||
      Array.isArray(input.budget) ||
      Object.getPrototypeOf(input.budget) !== Object.prototype ||
      Object.keys(input.budget).some((key) => !['maxUsd', 'maxTurns', 'timeoutMinutes', 'turnPolicy'].includes(key)) ||
      (Object.hasOwn(input.budget, 'turnPolicy') && !['auto', 'fixed'].includes(input.budget.turnPolicy)) ||
      (Object.hasOwn(input.budget, 'maxUsd') &&
        (!Number.isFinite(input.budget.maxUsd) || input.budget.maxUsd < 0 || input.budget.maxUsd > 10_000)) ||
      (Object.hasOwn(input.budget, 'maxTurns') &&
        (!Number.isInteger(input.budget.maxTurns) || input.budget.maxTurns < 1 || input.budget.maxTurns > 1000)) ||
      (Object.hasOwn(input.budget, 'timeoutMinutes') &&
        (!Number.isFinite(input.budget.timeoutMinutes) || input.budget.timeoutMinutes < 1 || input.budget.timeoutMinutes > 1440)))
  )
    throw new Error('budget is invalid');
}

// A job's initial host probe is not evidence that a particular verifier was
// confined: a profile can fail to apply between start and execution.  Repair
// is a privileged new model turn, so accept only the verifier's own exact
// execution result and fail closed on a missing or unfamiliar value.
// For work repeated on a timer: a tick that finds the last run unfinished skips,
// and never adds to a backlog behind a slow store.
const oneAtATime = (action) => {
  let running;
  return () => {
    if (running) return undefined;
    running = Promise.resolve()
      .then(action)
      .finally(() => {
        running = undefined;
      });
    return running;
  };
};
const verifierUsedMacosSandbox = (verify) => verify?.result?.sandbox === 'macos';
// The primary worktree snapshot intentionally includes index content, but a
// staged-only concurrent edit leaves working-tree bytes unchanged. Keep an
// independent index tree and compare only exact owned paths immediately
// before integration.
const primaryIndexTree = (repoPath) => git(repoPath, ['write-tree']);
const primaryIndexChanged = (repoPath, before, paths) => {
  if (!validGitObjectId(before) || !paths.length || paths.some((path) => !safeRevertPath(path))) return !paths.length ? false : true;
  try {
    git(repoPath, ['diff', '--cached', '--quiet', before, '--', ...paths.map((path) => `:(top,literal)${path}`)]);
    return false;
  } catch {
    return true;
  }
};

// Cleanup helpers may resolve while retaining a private root for a later retry.
// An explicit failure must keep the durable path; legacy void helpers still succeed.
const workspaceCleanupSucceeded = (result) =>
  result !== false && result?.retained !== true && !(result?.removed === false && result.alreadyAbsent !== true && result.cleaned !== true);

/** Lifecycle manager. Its worker/snapshot/lease collaborators are intentionally injected. */
export class JobManager {
  constructor({
    store,
    worker,
    runner,
    snapshots = {},
    leases = {},
    now = () => new Date(),
    config = {},
    report = compactReport,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {}) {
    if (!store || typeof setTimeoutFn !== 'function' || typeof clearTimeoutFn !== 'function')
      throw new TypeError('store and timer functions are required');
    this.store = store;
    this.worker = worker;
    this.runner = runner;
    this.snapshots = snapshots;
    this.leases = leases;
    this.now = now;
    this.config = config;
    this.report = report;
    this.setTimeout = setTimeoutFn;
    this.clearTimeout = clearTimeoutFn;
    this.repoPath = config.repoPath ? (realpathSync.native || realpathSync)(resolve(config.repoPath)) : undefined;
    this.running = new Map();
    this.controllers = new Map();
    this.lastWaitSignature = new Map();
    // Baseline-diff verifier runs of the untouched snapshot, kept in memory only:
    // a restart or a manual repair simply recomputes, so there is no durable
    // baseline to tamper with or leave stale.
    this.baselineRuns = new Map();
    // In-flight recoveries of this process's own orphaned rounds, by job id.
    this.orphanSettles = new Map();
  }
  get isolated() {
    return !!(
      this.config.isolation &&
      typeof this.config.isolation.create === 'function' &&
      typeof this.config.isolation.open === 'function'
    );
  }
  /** The injected clock as epoch milliseconds, whatever it returns. */
  #nowMs() {
    const value = this.now();
    const ms = value instanceof Date ? +value : typeof value === 'number' ? value : Date.parse(String(value));
    return Number.isFinite(ms) ? Math.floor(ms) : Date.now();
  }
  /** When a round entered the queue and how long its setup took first (see RoundClock). */
  #roundQueue(setupStartedMs) {
    const queuedAt = this.#nowMs();
    return { at: new Date(queuedAt).toISOString(), setupMs: Math.max(0, queuedAt - setupStartedMs) };
  }
  #workspace(job) {
    if (!this.isolated || !job.workspacePath) return null;
    return this.config.isolation.open({
      repoPath: job.repoPath,
      workspacePath: job.workspacePath,
      baselineTree: job.before,
      seedTree: job.workspaceSeed || job.before,
    });
  }
  async #cleanupWorkspace(job) {
    if (!this.isolated || typeof this.config.isolation.cleanup !== 'function') return true;
    let cleaned = true;
    // The baseline-diff verifier's private copy is removed with the job's own
    // workspace, so a crash between its creation and its removal is retried by
    // the same recovery path.
    for (const workspacePath of [
      job?.verifyBaselineWorkspacePath,
      job?.applyVerifyScratchPath,
      ...(job?.workspaceRetained === true ? [] : [job?.workspacePath]),
    ]) {
      if (!workspacePath) continue;
      try {
        if (job.mode === 'report' && workspacePath === job.workspacePath) await prepareReportInputsForCleanup(workspacePath);
        const result = await this.config.isolation.cleanup({ repoPath: job.repoPath, workspacePath });
        // A helper may explicitly report a retained/failed private root. A
        // resolved promise alone is not proof that retryable cleanup happened.
        if (!workspaceCleanupSucceeded(result)) cleaned = false;
      } catch {
        cleaned = false;
      }
    }
    return cleaned;
  }
  /** Keep a terminal state private until this owner's lease/workspace cleanup
   * attempt is durably recorded. Recovery can retry a retained workspace from
   * FINALIZING, whereas publishing first makes callers race cleanup. */
  /**
   * A launch that failed before its conditional claim. Only a record still
   * queued with exactly the recovery identity this launch observed is failed;
   * anything else belongs to whoever changed it. The raw record is used on
   * purpose: the failure may be that it no longer validates.
   */
  async #failUnclaimedLaunch(id, expectedJob, error) {
    const observed = expectedJob && typeof expectedJob === 'object' ? expectedJob : await this.store.get(id);
    if (!observed || !QUEUED_STATUSES.has(observed.status)) return null;
    const current = await this.store.get(id);
    if (!this.#sameRecoveryIdentity(observed, current)) return null;
    const reason = String(error?.message ?? error ?? 'unknown error')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);
    return this.#finishOwnedTerminal(
      { ...current, id },
      'FAILED',
      { error: `worker launch failed before it could claim the job: ${reason}`, activity: undefined },
      undefined,
      { expectedIdentity: this.#recoveryIdentity(observed) },
    );
  }
  async #finishOwnedTerminal(job, status, extra = {}, releaseOwnerNonce, { requireLeaseRelease = false, expectedIdentity } = {}) {
    let staged = job;
    let stageError;
    try {
      const changes = {
        ...extra,
        status: 'FINALIZING',
        finalStatus: status,
        ...(releaseOwnerNonce ? { leaseOwnerNonce: releaseOwnerNonce } : {}),
      };
      if (job.mode === 'report' && Object.hasOwn(changes, 'error')) changes.error = safeReportError(changes.error);
      if (expectedIdentity) {
        if (typeof this.store.updateOperationalIf === 'function')
          staged = await this.store.updateOperationalIf(job.id, expectedIdentity, changes);
        else {
          const current = await this.store.get(job.id);
          staged = this.#sameRecoveryIdentity({ ...job, ...expectedIdentity }, current) ? await this.store.update(job.id, changes) : null;
        }
        // A lost conditional claim means another lifecycle owns this record.
        // Do not release its lease, clean its workspace, or publish over it.
        if (!staged) return null;
      } else staged = await this.store.update(job.id, changes);
    } catch (error) {
      // Detached authority depends on that durable stage: without it an
      // old handoff owner must not delete a workspace it may no longer own.
      if (requireLeaseRelease) throw error;
      stageError = error;
    }
    try {
      const released = await this.leases.release?.(job.id, {
        ownerNonce: releaseOwnerNonce || staged.leaseOwnerNonce || job.leaseOwnerNonce,
      });
      if (requireLeaseRelease && released !== true) throw new Error('detached lease release was not confirmed');
    } catch (error) {
      // A detached handoff must prove it still owns the exact transferred
      // lease before it removes the private workspace. A stale nonce is not
      // an authorization failure we can safely ignore.
      if (requireLeaseRelease) throw error;
    }
    await this.cleanupWorkspace(job.id);
    if (stageError) throw stageError;
    return this.store.update(job.id, { ...this.#terminalStamp(status), activity: undefined });
  }
  /**
   * Consume a parent/child handoff outcome while holding the handoff lease.
   * This is deliberately narrower than `cancel`: a process that merely
   * writes a cancellation marker is not entitled to remove a detached
   * worker's workspace. Core calls this only after it has authenticated the
   * handoff and, when applicable, transferred that exact lease nonce.
   */
  async finishDetachedTerminal(id, { ownerNonce, expectedOwnerNonce, status = 'FAILED', error } = {}) {
    if (!['FAILED', 'CANCELLED'].includes(status)) throw new Error('detached terminal status is invalid');
    if (typeof ownerNonce !== 'string' || !ownerNonce || typeof expectedOwnerNonce !== 'string' || !expectedOwnerNonce)
      throw new Error('detached lease owner is invalid');
    const job = this.validatePersisted(await this.store.get(id));
    // Once CHILD_ASSIGNED is durable, the child can already be in resume().
    // The parent must never share finalization/cleanup authority with it.
    if (final(job.status) || job.status !== 'QUEUED' || job.handoffState !== 'PARENT_QUEUED') return this.public(job);
    if (job.leaseOwnerNonce !== expectedOwnerNonce) throw new Error('detached lease ownership changed');
    const cancelled = await this.store.cancelRequested?.(id);
    const finalStatus = cancelled ? 'CANCELLED' : status;
    const settled = await this.#finishOwnedTerminal(
      job,
      finalStatus,
      {
        handoffState: finalStatus === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
        ...(finalStatus === 'FAILED' && error ? { error } : {}),
      },
      ownerNonce,
      { requireLeaseRelease: writeScope(job).length > 0, expectedIdentity: this.#recoveryIdentity(job) },
    );
    return this.public(settled || this.validatePersisted(await this.store.get(id)));
  }
  async #pinTrees(job, trees) {
    if (!this.isolated || typeof this.config.isolation.pin !== 'function') return;
    await this.config.isolation.pin({ repoPath: job.repoPath, jobId: job.id, trees });
  }
  /**
   * Conditionally update a job only while its durable ownership tuple still matches
   * `observed`. JobStore provides a same-lock CAS; small injected test/adaptor stores
   * get a guarded read-compare-write fallback (the CAS branch never reads first).
   */
  async #updateIfCurrent(observed, changes, { get = (id) => this.store.get(id), update = (id, next) => this.store.update(id, next) } = {}) {
    if (typeof this.store.updateOperationalIf === 'function')
      return this.store.updateOperationalIf(observed.id, this.#recoveryIdentity(observed), changes);
    const current = await get(observed.id);
    return this.#sameRecoveryIdentity(observed, current) ? update(observed.id, changes) : null;
  }
  /** Publication stamps for a FINALIZING-to-terminal transition, sharing one clock reading. */
  #terminalStamp(finalStatus) {
    const at = this.now().toISOString();
    return { status: finalStatus || 'FAILED', finishedAt: at, finalizedAt: at };
  }
  async #pinIntegrated(record, primaryAfter) {
    await this.#pinTrees(record, {
      before: record.before,
      ...(record.workerAfter ? { workerAfter: record.workerAfter } : {}),
      workspaceAfter: record.workspaceAfter,
      primaryAfter,
    });
  }
  /** Acquire through either lease-adapter shape: the built-in (jobId, paths, options) or a lightweight single descriptor object. */
  async #acquireLease(jobId, repoPath, paths, { pid, ownerNonce, legacyNonce = false } = {}) {
    if (this.leases.acquire.length >= 2) return this.leases.acquire(jobId, paths, { ...(pid !== undefined && { pid }), ownerNonce });
    return this.leases.acquire({
      jobId,
      repoPath,
      ownedPaths: paths,
      ...(pid !== undefined && { pid }),
      ...(legacyNonce && { ownerNonce }),
    });
  }
  /** The git directory a verifier run is sandboxed against; the configured resolver wins over asking git. */
  async #gitDir(cwd) {
    return this.config.gitDir ? this.config.gitDir(cwd) : resolve(cwd, git(cwd, ['rev-parse', '--git-dir']));
  }
  async #branch(repoPath) {
    return this.config.git ? this.config.git.branch(repoPath) : git(repoPath, ['branch', '--show-current']);
  }
  async #head(repoPath) {
    if (this.config.git) return this.config.git.head(repoPath);
    try {
      return git(repoPath, ['rev-parse', 'HEAD']);
    } catch (error) {
      // A repository with no commits yet has an unborn HEAD: there is no
      // snapshot base to isolate or integrate against. Say so plainly rather
      // than surfacing Git's "ambiguous argument 'HEAD'".
      if (unbornHeadError(error)) throw new Error(UNBORN_HEAD_MESSAGE);
      throw error;
    }
  }
  async #primaryState(job, paths) {
    if (!this.snapshots.create || !safeRevertPaths(paths)) throw new Error('primary state cannot be safely reconciled');
    const primaryTree = await this.snapshots.create(job.repoPath);
    const branch = await this.#branch(job.repoPath);
    const head = await this.#head(job.repoPath);
    const branchChanged = branch !== job.branch || head !== job.head;
    // `git apply` deliberately leaves the primary index alone. A selected
    // index drift therefore makes a crash result ambiguous even where the
    // worktree bytes happen to look like one side of the patch.
    const indexUnchanged = !primaryIndexChanged(job.repoPath, job.primaryIndexBefore, paths);
    // `stable` is the single definition of "primary unchanged since the job".
    return { primaryTree, branch, head, branchChanged, indexUnchanged, stable: !branchChanged && indexUnchanged };
  }
  #sameSelectedTreePaths(repoPath, left, right, paths) {
    if (!validGitObjectId(left) || !validGitObjectId(right) || !safeRevertPaths(paths)) return false;
    try {
      return diffTrees(repoPath, left, right, { paths, literalPaths: true }).length === 0;
    } catch {
      return false;
    }
  }
  /**
   * Git worktree application and durable-record publication cannot share one
   * atomic transaction. An intent therefore records the exact selected paths
   * first; this reconciliation only calls a result "applied" when the live
   * primary tree, branch/HEAD, and selected index state prove it. Any third
   * state is surfaced as uncertain and is never offered for automatic revert.
   */
  async #reconcileIntegration(job) {
    const paths = job.integrationPaths || job.revertFiles;
    if (!safeRevertPaths(paths) || !validGitObjectId(job.before) || !validGitObjectId(job.workspaceAfter)) {
      return { integrationIntent: false, integrationOutcome: 'uncertain', integrationUncertain: true };
    }
    try {
      const state = await this.#primaryState(job, paths);
      const { stable } = state;
      const applied = this.#sameSelectedTreePaths(job.repoPath, job.workspaceAfter, state.primaryTree, paths);
      const absent = this.#sameSelectedTreePaths(job.repoPath, job.before, state.primaryTree, paths);
      if (stable && applied && !absent) {
        return {
          integrationIntent: false,
          integrationOutcome: 'applied',
          integrationUncertain: false,
          applied: true,
          noChanges: false,
          primaryAfter: state.primaryTree,
          after: state.primaryTree,
        };
      }
      if (stable && absent && !applied) {
        return {
          integrationIntent: false,
          integrationOutcome: 'not-applied',
          integrationUncertain: false,
          primaryAfter: state.primaryTree,
        };
      }
      return {
        integrationIntent: false,
        integrationOutcome: 'uncertain',
        integrationUncertain: true,
        primaryAfter: state.primaryTree,
        ...(state.branchChanged ? { branchChanged: true, currentBranch: state.branch, currentHead: state.head } : {}),
      };
    } catch {
      return { integrationIntent: false, integrationOutcome: 'uncertain', integrationUncertain: true };
    }
  }
  async #reconcileRevert(job) {
    const paths = job.revertPaths || job.revertFiles;
    const expectedAppliedTree = job.revertExpectedTree || job.primaryAfter || job.after || job.workspaceAfter;
    if (!safeRevertPaths(paths) || !validGitObjectId(job.before) || !validGitObjectId(expectedAppliedTree)) {
      return { revertIntent: false, revertOutcome: 'uncertain', revertUncertain: true };
    }
    try {
      const state = await this.#primaryState(job, paths);
      const { stable } = state;
      const reverted = this.#sameSelectedTreePaths(job.repoPath, job.before, state.primaryTree, paths);
      const stillApplied = this.#sameSelectedTreePaths(job.repoPath, expectedAppliedTree, state.primaryTree, paths);
      if (stable && reverted && !stillApplied) {
        return {
          revertIntent: false,
          revertOutcome: 'reverted',
          revertUncertain: false,
          revertedAt: this.now().toISOString(),
          revertAfter: state.primaryTree,
        };
      }
      if (stable && stillApplied && !reverted) {
        return { revertIntent: false, revertOutcome: 'not-reverted', revertUncertain: false };
      }
      return {
        revertIntent: false,
        revertOutcome: 'uncertain',
        revertUncertain: true,
        ...(state.branchChanged ? { branchChangedAfterIntegration: true, currentBranch: state.branch, currentHead: state.head } : {}),
      };
    } catch {
      return { revertIntent: false, revertOutcome: 'uncertain', revertUncertain: true };
    }
  }
  async #classifyIsolatedWorkspace(job, workspace, workspaceAfter) {
    const change = workspace.changes(workspaceAfter);
    const all = change.files;
    const inScope = (path, scopes) => {
      if (typeof path !== 'string' || path.includes('\\')) return false;
      try {
        return matchesAny(path, scopes);
      } catch {
        return false;
      }
    };
    const owns = (path) => inScope(path, job.ownedPaths || []);
    const extra = (path) => inScope(path, job.extraWritable || []);
    const owned = all.filter((file) => owns(file?.path));
    const ephemeralChanges = all.filter((file) => !owns(file?.path) && extra(file?.path));
    const ignored = workspace.ignoredPaths();
    const discardedIgnored = ignored.filter((path) => !owns(path) && extra(path));
    const invalidIgnored = ignored.filter((path) => !discardedIgnored.includes(path));
    const ownedPaths = owned.map((file) => file.path);
    const revertPaths = ownedPaths.filter(safeRevertPath);
    const unrevertibleOwned = ownedPaths.filter((path) => !safeRevertPath(path));
    // A successful verifier must not alter production files after the worker
    // completed. Its separately-authorized extraWritable output remains
    // ephemeral, while out-of-scope changes are handled by the ordinary scope
    // audit below.
    let verifierMutations = [];
    // A failed verifier is no more authorized to author source than a
    // passing one. Otherwise its writes would be retained in the automatic
    // repair seed and eventually integrated as model output.
    if (job.verify || ['DONE_VERIFIED', 'DONE_UNVERIFIED'].includes(job.finalStatus)) {
      if (!validGitObjectId(job.workerAfter)) verifierMutations = ['<missing worker completion snapshot>'];
      else {
        try {
          verifierMutations = diffTreeFiles(job.repoPath, job.workerAfter, workspaceAfter)
            .map((file) => file.path)
            .filter((path) => owns(path));
        } catch {
          verifierMutations = ['<could not compare verifier result>'];
        }
      }
    }
    const violations = [
      ...new Set([
        ...all.filter((file) => !owns(file?.path) && !extra(file?.path)).map((file) => file.path),
        ...(job.assertionRepair?.round === (job.rounds || 0) && job.workspaceSeed
          ? diffTreeFiles(job.repoPath, job.workspaceSeed, workspaceAfter)
              .map((file) => file.path)
              .filter((path) => !job.assertionRepair.paths.includes(path))
          : []),
        ...invalidIgnored,
        ...unrevertibleOwned,
        ...verifierMutations,
      ]),
    ];
    const discardedEphemeralOutputs = [...new Set([...ephemeralChanges.map((file) => file.path), ...discardedIgnored])];
    const revertPatch = revertPaths.length
      ? await this.snapshots.diff(job.repoPath, job.before, workspaceAfter, { paths: revertPaths, literalPaths: true })
      : Buffer.alloc(0);
    return {
      workspaceAfter,
      allPatch: change.patch,
      all,
      owned,
      ownedPaths,
      revertPaths,
      revertPatch,
      violations,
      discardedEphemeralOutputs,
      verifierMutations,
    };
  }
  async cleanupWorkspace(id) {
    const { get, update } = this.#operational();
    const job = await get(id);
    const cleaned = await this.#cleanupWorkspace(job);
    try {
      await update(
        id,
        cleaned && job.workspaceRetained !== true
          ? {
              workspaceCleanedAt: this.now().toISOString(),
              workspaceCleanupError: undefined,
              verifyBaselineWorkspacePath: undefined,
              applyVerifyScratchPath: undefined,
            }
          : cleaned
            ? { verifyBaselineWorkspacePath: undefined, applyVerifyScratchPath: undefined }
            : { workspaceCleanupError: 'isolated workspace cleanup could not be completed' },
      );
    } catch {}
    return cleaned;
  }
  /** Persist the reviewable bytes before any fallible durable pin operation. */
  async #captureIsolatedWorkspace(job, workspaceAfter, audited) {
    await this.store.writeArtifact(job.id, 'patch.diff', audited.allPatch);
    await this.store.writeArtifact(job.id, 'revert.diff', audited.revertPatch);
    job = await this.store.update(job.id, {
      workspaceAfter,
      after: workspaceAfter,
      patchRound: job.rounds || 0,
      files: audited.owned,
      allFiles: audited.all,
      testAssertionChanges: auditTestAssertions(audited.allPatch, audited.all),
      scopeViolations: audited.violations,
      revertFiles: audited.revertPaths,
      discardedEphemeralOutputs: audited.discardedEphemeralOutputs,
      verifierMutations: audited.verifierMutations,
    });
    await this.#pinTrees(job, {
      before: job.before,
      ...(job.workerAfter ? { workerAfter: job.workerAfter } : {}),
      workspaceAfter,
    });
    return job;
  }
  /**
   * A queued budget-finish recovery is the sole crash state that can safely
   * resume a worker here. It is distinct from capped implementation recovery:
   * its AgentLoop request is a fixed finish-only projection, authorized by
   * the authenticated lifecycle marker; ordinary queued jobs remain
   * deliberately non-resumable here.
   */
  async #recoverQueuedBudgetFinish(job, get) {
    const scope = writeScope(job);
    const ownerNonce = randomUUID();
    let acquired = false;
    if (scope.length) {
      // A write-capable restart must own a fresh lease before it changes the
      // durable owner tuple. Missing/unavailable lease authority is a defer,
      // not permission to publish a terminal result or clean a workspace.
      if (typeof this.leases.acquire !== 'function') return false;
      try {
        await this.#acquireLease(job.id, job.repoPath, scope, { pid: process.pid, ownerNonce, legacyNonce: true });
        acquired = true;
      } catch {
        return false;
      }
    }
    let claimed;
    try {
      const changes = {
        // Keep the active lifecycle status. The private handoff marker is
        // intentionally not a generic QUEUED/CHILD_ASSIGNED state.
        handoffState: 'BUDGET_FINISH_RECOVERY',
        leaseOwnerNonce: ownerNonce,
        runnerPid: process.pid,
        runnerHeartbeatAt: this.now().toISOString(),
      };
      claimed = await this.#updateIfCurrent(job, changes, { get });
    } catch {
      claimed = null;
    }
    if (!claimed) {
      // This process acquired only N. A conditional-claim loser must never
      // release/clean the new owner, or touch the stale owner's workspace.
      if (acquired) {
        try {
          await this.leases.release?.(job.id, { ownerNonce });
        } catch {}
      }
      return false;
    }
    this._launch(job.id, job.status === 'REPAIRING' || job.pendingDefects ? 'repair' : 'start', job.pendingDefects, claimed);
    return true;
  }
  #recoveryIdentity(job) {
    // These durable fields jointly identify the lifecycle owner a recovery
    // pass observed. In particular, leaseOwnerNonce and handoffState separate
    // the parent from a just-assigned detached child.
    return {
      status: job.status,
      handoffState: job.handoffState,
      leaseOwnerNonce: job.leaseOwnerNonce,
      runnerPid: job.runnerPid,
      runnerHeartbeatAt: job.runnerHeartbeatAt,
    };
  }
  /** The store's MAC-verified operational view of each accessor, falling back to the plain one; bound, or undefined when absent. */
  #operational() {
    const store = this.store;
    const pick = (operational, plain) => (typeof store[operational] === 'function' ? store[operational] : store[plain])?.bind(store);
    return {
      get: pick('getOperational', 'get'),
      list: pick('listOperational', 'list'),
      update: pick('updateOperational', 'update'),
      writeArtifact: pick('writeArtifactOperational', 'writeArtifact'),
    };
  }
  #sameRecoveryIdentity(left, right) {
    const expected = this.#recoveryIdentity(left);
    return Object.entries(expected).every(([key, value]) => Object.is(right?.[key], value));
  }
  /** Fresh proof that no lease names this job and its durable ownership tuple is unchanged. Any failure means "not proven". */
  async #provedNoLease(job, get) {
    if (typeof this.leases.list !== 'function') return false;
    try {
      const current = await get(job.id);
      if (!this.#sameRecoveryIdentity(job, current)) return false;
      const leases = await this.leases.list({ reclaimStale: false });
      return Array.isArray(leases) && !leases.some((lease) => lease?.jobId === job.id);
    } catch {
      return false;
    }
  }
  /**
   * Recovery is not the live worker. It may clean an isolated workspace only
   * after it removed the exact lease owner it staged, or proved there is no
   * lease and the durable ownership tuple has not changed. The latter covers
   * a crash after a prior release without treating a stale nonce after a
   * parent-to-child transfer as cleanup permission.
   */
  async #recoveryMayClean(job, get, { allowLiveNoLease = false, preflight = false, orphan = false } = {}) {
    // `orphan`: this process's own abandoned applyThenVerify journal, whose
    // owner is gone although its pid is (our own) and alive.
    const ownerAlive = Number.isInteger(job.runnerPid) && pidAlive(job.runnerPid) && !orphan;
    // A terminal status can outlive a CLI/MCP server process which no longer
    // owns a lease. Retrying that recorded cleanup is safe only after a fresh
    // no-lease proof; never call ordinary release against a live PID.
    if (ownerAlive) return allowLiveNoLease ? this.#provedNoLease(job, get) : false;
    // The preflight leaves a dead owner's lease intact until the durable
    // terminal reservation succeeds. It only rejects an immediately unsafe
    // live-owner case; the post-CAS call below performs exact release.
    if (preflight) return true;
    if (typeof this.leases.release !== 'function') return true;
    try {
      const released = await this.leases.release(job.id, { ownerNonce: job.leaseOwnerNonce });
      if (released === true) return true;
    } catch {
      // A nonce mismatch is the normal indication that a live handoff won.
      // Fall through only to the explicit no-lease proof below.
    }
    return this.#provedNoLease(job, get);
  }
  validate(input) {
    return validateJobRequest(input);
  }
  validatePersisted(job) {
    // Durable records deliberately carry lifecycle, Git, lease, and report
    // metadata in addition to caller request fields. Revalidate just the
    // preserved request projection here; treating that metadata as a fresh
    // public request would either weaken the raw boundary or reject every
    // legitimate persisted job.
    this.validate(jobInput(job));
    if (
      job.verifyBaselineWorkspacePath !== undefined &&
      (typeof job.verifyBaselineWorkspacePath !== 'string' || !job.verifyBaselineWorkspacePath)
    )
      throw new Error('stored job has invalid baseline workspace metadata');
    if (job.applyVerifyScratchPath !== undefined && (typeof job.applyVerifyScratchPath !== 'string' || !job.applyVerifyScratchPath))
      throw new Error('stored job has invalid applyThenVerify scratch metadata');
    if (job.applyFormat !== undefined && !publicApplyFormat(job.applyFormat))
      throw new Error('stored job has invalid applyThenVerifyFormat metadata');
    if (job.runtimePreflight !== undefined && !validRuntimePreflight(job.runtimePreflight))
      throw new Error('stored job has invalid runtime preflight metadata');
    if (job.workspaceRetained !== undefined && typeof job.workspaceRetained !== 'boolean')
      throw new Error('stored job has invalid workspace retention metadata');
    if (job.cappedFinishRecovery !== undefined && !CAPPED_FINISH_RECOVERY_STATES.has(job.cappedFinishRecovery))
      throw new Error('stored job has invalid capped implementation recovery state');
    if (job.budgetFinishRecovery !== undefined && !BUDGET_FINISH_RECOVERY_STATES.has(job.budgetFinishRecovery))
      throw new Error('stored job has invalid budget finish recovery state');
    if (job.repairBase !== undefined && !validRepairBase(job.repairBase))
      throw new Error('stored job has invalid automatic repair baseline metadata');
    // A configured Core store authenticates the entire durable record before
    // any of its endpoint, credential-reference, policy, budget, or lifecycle
    // fields can be consumed.  Plain injected stores intentionally remain
    // usable for isolated collaborators/tests that do not run a provider.
    if (this.store.integrityRequired?.(job) && !this.store.verifyJob(job)) throw new Error('stored job integrity check failed');
    let repoPath;
    try {
      repoPath = typeof job.repoPath === 'string' ? realpathSync(resolve(job.repoPath)) : undefined;
    } catch {
      repoPath = undefined;
    }
    if (!this.repoPath || !repoPath || !sameWorktreePath(repoPath, this.repoPath))
      throw new Error('stored job repository does not match this manager');
    if (
      !validBranchName(job.branch) ||
      !validGitObjectId(job.head) ||
      (job.before != null && !validGitObjectId(job.before)) ||
      (job.after != null && !validGitObjectId(job.after))
    )
      throw new Error('stored job has invalid Git metadata');
    if (
      job.workspacePath !== undefined &&
      (typeof job.workspacePath !== 'string' ||
        !job.workspacePath ||
        !validGitObjectId(job.workspaceBaseline) ||
        !validGitObjectId(job.workspaceSeed) ||
        !validGitObjectId(job.primaryIndexBefore) ||
        job.workspaceBaseline !== job.before ||
        (job.workerAfter !== undefined && !validGitObjectId(job.workerAfter)) ||
        (job.workspaceAfter !== undefined && !validGitObjectId(job.workspaceAfter)) ||
        (job.primaryAfter !== undefined && !validGitObjectId(job.primaryAfter)))
    )
      throw new Error('stored job has invalid isolated workspace metadata');
    if (
      job.integrationIntent === true &&
      (!safeRevertPaths(job.integrationPaths) ||
        !validGitObjectId(job.workspaceAfter) ||
        !['DONE_VERIFIED', 'DONE_UNVERIFIED'].includes(job.integrationFinalStatus))
    )
      throw new Error('stored job has invalid integration journal');
    if (
      job.revertIntent === true &&
      (!safeRevertPaths(job.revertPaths) || !validGitObjectId(job.revertExpectedTree || job.workspaceAfter || job.after))
    )
      throw new Error('stored job has invalid revert journal');
    // The journaled command is already redacted and clipped to
    // APPLY_VERIFY_RECORD_COMMAND characters, and the store's own redaction can
    // only grow that by a small factor, so this bound is far above any record
    // this code writes: rejecting a real record would strand a job whose
    // primary checkout this journal is the only account of.
    if (
      job.applyVerifyIntent === true &&
      (!job.applyVerify ||
        typeof job.applyVerify !== 'object' ||
        Array.isArray(job.applyVerify) ||
        !APPLY_VERIFY_PHASES.has(job.applyVerify.phase) ||
        typeof job.applyVerify.command !== 'string' ||
        job.applyVerify.command.length > MAX_APPLY_VERIFY_COMMAND * 2 ||
        !Number.isInteger(job.applyVerify.timeoutSec) ||
        !safeRevertPaths(job.revertFiles) ||
        !validGitObjectId(job.workspaceAfter))
    )
      throw new Error('stored job has invalid applyThenVerify journal');
    // Never subsequently act through a persisted spelling. A symlinked
    // spelling that resolves to this manager is harmless, but retaining it
    // would reintroduce a time-of-check/time-of-use repository redirect.
    return { ...job, repoPath: this.repoPath };
  }
  /**
   * The route a new job starts on when an earlier job in this store hit an
   * explicit credit exhaustion on the routes ahead of it within the cool-down:
   * it starts on the first route not cooling down (the last route at worst),
   * so it does not pay a refused first request. Undefined: start on route 0.
   */
  async #creditCooldownStart(execution, windowMs, listStored) {
    const chain = executionRoutes(execution);
    if (chain.length < 2 || !Number.isFinite(windowMs) || windowMs <= 0) return undefined;
    const nowMs = this.#nowMs();
    const exhausted = creditExhaustions(await listStored(), { nowMs, windowMs });
    let stage = 0;
    while (stage < chain.length - 1 && exhausted.has(creditRouteKey(chain[stage]))) stage++;
    if (!stage) return undefined;
    const newest = exhausted.get(creditRouteKey(chain[stage - 1]));
    const oldest = Math.min(...chain.slice(0, stage).map((route) => exhausted.get(creditRouteKey(route)).atMs));
    return {
      stage,
      view: {
        sourceJobId: newest.jobId,
        exhaustedAt: new Date(newest.atMs).toISOString(),
        until: new Date(oldest + windowMs).toISOString(),
      },
    };
  }
  async start(input, { launch = true, turnBudget, runtimePreflight, signal, creditCooldownMs = DEFAULT_CREDIT_COOLDOWN_MS } = {}) {
    signal?.throwIfAborted();
    this.validate(input);
    assertVerifierCommand(input.testCommand);
    if (runtimePreflight !== undefined && !validRuntimePreflight(runtimePreflight))
      throw new Error('runtime preflight metadata is invalid');
    const setupStartedMs = this.#nowMs();
    // `turnBudget` is the trusted, out-of-band result of Core resolving the
    // caller's turn policy against its configuration; it is not a request
    // field. A policy that reaches a manager without it would be silently
    // ignored, which is worse than refusing.
    if (input.budget?.turnPolicy !== undefined && !turnBudget)
      throw new Error('budget.turnPolicy is resolved by Core; pass resolved numbers to JobManager');
    // One canonical spelling prevents an accepted scope from being interpreted
    // differently by leases, local tools, Git pathspecs, and sandbox rules.
    input = {
      ...input,
      mode: input.mode || 'write',
      ownedPaths: canonicalPaths(input.ownedPaths ?? (input.mode === 'report' ? [] : undefined), input.mode !== 'report'),
      ...(input.relevantPaths != null ? { relevantPaths: canonicalRelevantPaths(input.relevantPaths) } : {}),
      ...(input.extraWritable != null ? { extraWritable: canonicalPaths(input.extraWritable, false) } : {}),
      ...(input.denyRead != null ? { denyRead: canonicalPaths(input.denyRead, false) } : {}),
    };
    // JobManager is also a public/programmatic boundary.  Do not let callers
    // bypass Core's strict verifier default merely by constructing a manager
    // directly.  The sole exception remains a caller-provided verifier with
    // explicit durable policy-only consent.
    if (input.testCommand)
      input = {
        ...input,
        requireSandbox: input.requireSandbox === true || input.unsafePolicyOnlyVerifier !== true,
      };
    let repoPath = resolve(input.repoPath || this.config.repoPath || process.cwd());
    try {
      repoPath = this.config.repoRoot ? await this.config.repoRoot(repoPath) : git(repoPath, ['rev-parse', '--show-toplevel']);
      repoPath = (realpathSync.native || realpathSync)(resolve(repoPath));
    } catch (error) {
      // Keep Git's own reason: "not a git repository" and an xcode-select or
      // sandbox denial read the same otherwise, and the verifier classifier
      // can only call the second an environment failure if it sees it.
      const reason = String(error?.message ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 400);
      throw new Error(`repoPath must be inside a git working tree${reason ? ` (${reason})` : ''}`);
    }
    signal?.throwIfAborted();
    if (this.repoPath && !sameWorktreePath(repoPath, this.repoPath)) throw new Error('repoPath does not match this manager');
    this.repoPath ||= repoPath;
    if (this.config.disabled) throw new Error('offload is disabled for this repository');
    if (input.mode === 'report' && !this.isolated) throw new Error('report jobs require an isolated private worktree');
    if (input.verifierMode === 'baseline-diff') {
      if (!input.testCommand)
        throw new Error('baseline-diff verification requires a testCommand (supply one or configure the repository testCommand)');
      if (!this.isolated) throw new Error('baseline-diff verification requires an isolated private worktree');
    }
    if (input.profile && this.config.profiles && !this.config.profiles[input.profile]) throw new Error(`unknown profile: ${input.profile}`);
    // A job that edits a plugin artifact changes the content hash the plugin
    // manifests must carry: own them too, so the server can refresh them
    // before verifying (see #refreshPluginVersion) and the lease covers them.
    const impliedOwnedPaths = input.mode !== 'report' ? impliedPluginManifests(repoPath, input.ownedPaths) : [];
    if (impliedOwnedPaths.length) input = { ...input, ownedPaths: canonicalPaths([...input.ownedPaths, ...impliedOwnedPaths]) };
    let verifierPreflight = preflightVerifier({
      repoPath,
      testCommand: input.testCommand,
      denyRead: input.denyRead,
      writeScope: [...input.ownedPaths, ...(input.extraWritable || [])],
      ownedPaths: input.ownedPaths,
      // Unless verifier.allowLoopback is set, the sandbox denies bind, so a
      // listener a named suite reaches is a certain VERIFY_ENV_FAILED.
      loopbackDenied: input.verifierLoopback !== true,
    });
    // One lazily memoized scan of the store serves every consumer within this call.
    let storedJobs;
    const listStored = async () =>
      (storedJobs ??= typeof this.store.list === 'function' ? await this.store.list({ limit: Number.MAX_SAFE_INTEGER }) : []);
    if (input.mode !== 'report') {
      const previousFailures = await this.verifierEnvironmentFailures(await listStored());
      signal?.throwIfAborted();
      if (previousFailures.length) {
        verifierPreflight ||= { scannedFiles: 0, resolvedFiles: [], limited: true, warnings: [] };
        // Only files this testCommand still runs are worth dropping; a narrowed
        // command that no longer reaches them gets a note instead.
        const resolved = new Set(verifierPreflight.resolvedFiles);
        // A stack trace names the runner too; excluding it would run no test.
        const scripts = new Set(verifierPreflight.runnerScripts ?? []);
        verifierPreflight.previousFailures = previousFailures.map((observed) => {
          let failure = observed;
          const suites = failure.files.filter((file) => !scripts.has(file));
          if (suites.length < failure.files.length)
            failure = suites.length
              ? { ...failure, files: suites }
              : {
                  ...failure,
                  files: [],
                  runnerOnly: failure.files,
                  advice: 'Only the script testCommand runs was named: keep it, find the failing suite and check it in the primary.',
                };
          return failure.files.length && resolved.size && !verifierPreflight.limited
            ? { ...failure, inCommand: failure.files.filter((file) => resolved.has(file)) }
            : failure;
        });
        if (verifierPreflight.status !== 'blocking') verifierPreflight.status = 'warning';
      }
      // A blocker in a suite the job owns must keep running (dropping it drops
      // the job's own test); the preflight offers a per-test exclusion instead.
      const blockingFiles = (verifierPreflight?.blocking ?? []).flatMap((finding) =>
        finding.path === 'testCommand' || finding.mustRun || finding.scopeUnknown ? [] : [finding.path],
      );
      const failureFiles = (verifierPreflight?.previousFailures ?? []).flatMap((failure) => failure.inCommand ?? failure.files);
      // With nothing blocking and no earlier failure, a warning on a file the
      // command reaches still names a suite worth dropping (a listener the
      // sandbox denies, say): the suites that reach it, else its own path.
      // Suites with a process-inspection-tests warning are certain to fail
      // (spawn EPERM), so they alone are dropped when any such warning exists.
      const certainWarnings = (verifierPreflight?.warnings ?? []).filter((warning) => warning.code === 'process-inspection-tests');
      const warningFiles =
        blockingFiles.length || failureFiles.length
          ? []
          : (certainWarnings.length ? certainWarnings : (verifierPreflight?.warnings ?? [])).flatMap((warning) =>
              warning.path === 'testCommand' ? [] : warning.testFiles?.length ? warning.testFiles : [warning.path],
            );
      // An export-only suite runs no tests, so narrowing its command is
      // meaningless: keep the preflight's own suggestedTestCommand.
      const exportOnly = (verifierPreflight?.blocking ?? []).some((finding) => finding.code === 'export-only-suite');
      const isSuite = (file) => !(verifierPreflight?.runnerScripts ?? []).includes(file);
      const drop = exportOnly ? [] : [...new Set([...blockingFiles, ...failureFiles, ...warningFiles])].filter(isSuite);
      const narrowed = drop.length
        ? narrowTestCommand({ repoPath, testCommand: input.testCommand, denyRead: input.denyRead, files: drop })
        : undefined;
      // A warning on a file the command does not reach narrows nothing.
      const dropped = narrowed?.drop.filter(isSuite) ?? [];
      // Narrowing that could only drop the runner suggests nothing.
      if (narrowed && (narrowed.drop.length ? dropped.length : blockingFiles.length || failureFiles.length)) {
        verifierPreflight.drop = dropped.length ? dropped : drop.slice(0, 24);
        if (narrowed.command) verifierPreflight.suggestedTestCommand = narrowed.command;
        else verifierPreflight.narrowing = narrowed.reason;
      }
      // A custom runner whose output Offload cannot parse and no repository
      // testOutput: offer templates read from the runner's own source, on the
      // refused start and the accepted one alike.
      if (verifierPreflight?.customRunner && this.#repoTestOutput({ repoPath })) verifierPreflight.repoTestOutput = true;
      else if (verifierPreflight?.customRunner && (verifierPreflight.blocking?.length || input.verifierMode === 'baseline-diff')) {
        const inferred = this.#runnerSourceSuggestion(repoPath, verifierPreflight.customRunner);
        if (inferred)
          verifierPreflight.testOutputSuggestion = {
            ...inferred,
            inferred: 'runner-source',
            ...(input.verifierMode === 'baseline-diff' ? { applied: true } : {}),
          };
        else if (input.verifierMode === 'baseline-diff') {
          // No templates: the comparison cannot name failures. Refuse only a
          // runner whose file is readable, not owned, and shows no parseable format.
          const evidence = this.#runnerFormatEvidence(repoPath, verifierPreflight, input.ownedPaths);
          if (evidence.refuse && input.acceptVerifierBlockers !== true)
            throw new Error(baselineUnparseableMessage(verifierPreflight.customRunner));
          if (evidence.refuse) verifierPreflight.blockersAccepted = true;
          verifierPreflight.baselineDiffNote = `baseline-diff ${evidence.refuse ? 'will' : 'may'} be inconclusive (unparseable-output) for ${verifierPreflight.customRunner}: no testOutput templates could be inferred; the verdict then rests on exit status`;
        }
      }
      // Owned system-temp-write blockers on a custom runner with no per-test
      // filter: offer the tolerance pair, named as the runner's template reports.
      const refusable = input.requireSandbox === true && input.verifierMode !== 'baseline-diff';
      if (refusable && verifierPreflight?.customRunner && verifierPreflight.blocking?.length) {
        const repoTemplates = this.#repoTestOutput({ repoPath });
        const failureLine = repoTemplates?.failureLine ?? verifierPreflight.testOutputSuggestion?.failureLine;
        const tolerate = computeMustRunTolerate(verifierPreflight, input.testCommand, failureLine);
        if (tolerate) verifierPreflight.mustRunTolerate = tolerate;
      }
      // A write the sandbox is certain to deny ends the job VERIFY_ENV_FAILED
      // only after the worker has spent its budget, so refuse before any job
      // exists. baseline-diff tolerates failures the start snapshot shares, and a
      // policy-only verifier has no sandbox to deny the write.
      if (verifierPreflight?.blocking?.length && input.requireSandbox === true && input.verifierMode !== 'baseline-diff') {
        const unknownOnly = verifierPreflight.blocking.every((finding) => finding.scopeUnknown === true);
        if (input.acceptVerifierBlockers !== true && !(unknownOnly && input.acceptUnknownScopeBlockers === true))
          throw new Error(verifierBlockingMessage(verifierPreflight));
        verifierPreflight.blockersAccepted = true;
        if (unknownOnly && input.acceptVerifierBlockers !== true) verifierPreflight.acceptedScope = 'unknown';
      }
    }
    const cooldown = await this.#creditCooldownStart(input.executionProfile, creditCooldownMs, listStored);
    signal?.throwIfAborted();
    const branch = await this.#branch(repoPath);
    signal?.throwIfAborted();
    const head = await this.#head(repoPath);
    signal?.throwIfAborted();
    // The built-in LeaseManager takes (jobId, paths); lightweight test/custom
    // managers may instead accept one descriptive object.
    let job, workspace;
    try {
      const writePaths = [...input.ownedPaths, ...(input.extraWritable || [])];
      // Capture active peers before our baseline snapshot. A peer that was
      // already running can otherwise change files after the snapshot and
      // release before a later lease scan, making its changes look like ours.
      // Jobs that begin after this boundary are retained by their durable
      // lifecycle timestamps at finalization below.
      const attributionBoundaryAt = this.now().toISOString();
      const concurrentScopes = this.leases.list
        ? (await this.leases.list({ reclaimStale: true })).flatMap((lease) => lease.ownedPaths || [])
        : [];
      signal?.throwIfAborted();
      const before = this.snapshots.create ? await this.snapshots.create(repoPath) : null;
      signal?.throwIfAborted();
      const primaryIndexBefore = this.isolated ? primaryIndexTree(repoPath) : undefined;
      if (this.isolated) {
        if (!validGitObjectId(before)) throw new Error('could not create an isolated baseline snapshot');
        workspace = await this.config.isolation.create({ repoPath, baselineTree: before });
        if (!workspace?.path || typeof workspace.path !== 'string') throw new Error('could not create an isolated workspace');
      }
      signal?.throwIfAborted();
      const inputManifest =
        input.mode === 'report' && input.inputFiles?.length
          ? await copyReportInputs({
              inputFiles: input.inputFiles,
              workspacePath: workspace?.path,
              roots: await reportInputRoots(this.config.reportInputRoots || []),
            })
          : [];
      signal?.throwIfAborted();
      const sizing = turnBudget
        ? await this.#sizeTurnBudget({
            input,
            turnBudget,
            root: workspace?.path ?? repoPath,
            inputManifest,
            routeStage: cooldown?.stage ?? 0,
          })
        : undefined;
      signal?.throwIfAborted();
      const leaseOwnerNonce = randomUUID();
      // Input paths name caller-controlled scratch locations. Recovery needs
      // only the private manifest after copying, never those host paths.
      const persistedInput = jobInput(input);
      if (input.mode === 'report') delete persistedInput.inputFiles;
      if (sizing && persistedInput.budget)
        persistedInput.budget = {
          ...persistedInput.budget,
          maxTurns: sizing.resolved.maxTurns,
          ...(sizing.resolved.timeoutMinutes ? { timeoutMinutes: sizing.resolved.timeoutMinutes } : {}),
        };
      if (persistedInput.budget) delete persistedInput.budget.turnPolicy;
      job = await this.store.create({
        ...persistedInput,
        ...(verifierPreflight ? { verifierPreflight } : {}),
        ...(impliedOwnedPaths.length ? { impliedOwnedPaths } : {}),
        ...(sizing?.budgetSizing ? { budgetSizing: sizing.budgetSizing } : {}),
        ...(runtimePreflight ? { runtimePreflight: structuredClone(runtimePreflight) } : {}),
        ...(cooldown
          ? { providerStage: cooldown.stage, providerStartStage: cooldown.stage, creditFallback: true, creditCooldown: cooldown.view }
          : {}),
        repoPath,
        branch,
        head,
        before,
        ...(inputManifest.length ? { inputManifest } : {}),
        ...(workspace
          ? {
              workspacePath: workspace.path,
              workspaceBaseline: before,
              workspaceSeed: before,
              primaryIndexBefore,
              ...workspaceDependencyState(workspace),
            }
          : {}),
        writePaths,
        concurrentScopes,
        attributionBoundaryAt,
        profile: input.profile || this.config.defaultProfile,
        maxRepairRounds: input.maxRepairRounds ?? 2,
        rounds: 0,
        status: 'QUEUED',
        // Suites that read an owned source as text and that testCommand skips.
        ...(input.mode !== 'report'
          ? ((found) => (found ? { sourceReaders: found } : {}))(
              findSourceReaders({ repoPath, ownedPaths: input.ownedPaths, testCommand: input.testCommand }),
            )
          : {}),
        // Snapshot, worktree and input setup above is the round's setup time;
        // the queue clock starts when the record exists.
        roundQueue: this.#roundQueue(setupStartedMs),
        wallStartedAt: this.now().toISOString(),
        leaseOwnerNonce,
        runnerPid: process.pid,
        runnerHeartbeatAt: this.now().toISOString(),
        handoffState: launch ? 'LOCAL' : 'PARENT_QUEUED',
      });
      signal?.throwIfAborted();
      // Report jobs never diff, integrate, repair, or revert. Their live
      // isolated-worktree pins cover cleanup; a durable per-job tree pin
      // would retain an otherwise unreachable snapshot indefinitely.
      if (workspace && input.mode !== 'report') await this.#pinTrees(job, { before });
      signal?.throwIfAborted();
      if (writePaths.length && this.leases.acquire) {
        await this.#acquireLease(job.id, repoPath, writePaths, { ownerNonce: leaseOwnerNonce });
      }
      signal?.throwIfAborted();
      if (this.leases.bind) await this.leases.bind(job.id);
      signal?.throwIfAborted();
      await this.store.event(job.id, { type: 'started', reason: 'start', round: 0, status: job.status });
      signal?.throwIfAborted();
      if (launch) this._launch(job.id, 'start', undefined, job);
      const published = this.public(job);
      const startWarnings = [
        ...(published.briefRedaction ? [briefRedactionWarning(published.briefRedaction)] : []),
        ...(impliedOwnedPaths.length ? [impliedOwnershipWarning(impliedOwnedPaths)] : []),
        ...(sourceReadersLine(job.sourceReaders) ? [sourceReadersLine(job.sourceReaders)] : []),
      ];
      return startWarnings.length ? { ...published, warnings: startWarnings } : published;
    } catch (error) {
      if (job) await this.#finishOwnedTerminal(job, signal?.aborted ? 'CANCELLED' : 'FAILED', { error: String(error?.message ?? error) });
      let cleanupFailure;
      if (workspace && !job) {
        try {
          // Report inputs are deliberately copied into a non-writable
          // directory. A failure before durable record creation has no job
          // lifecycle to perform the ordinary cleanup, so restore only that
          // private directory before asking Git to remove the worktree.
          if (input.mode === 'report') await prepareReportInputsForCleanup(workspace.path);
          if (typeof workspace.cleanup !== 'function' || !workspaceCleanupSucceeded(await workspace.cleanup()))
            throw new Error('isolated workspace cleanup was not confirmed');
        } catch (cleanupError) {
          cleanupFailure = cleanupError;
        }
      }
      if (cleanupFailure && !job) {
        throw new Error(`${String(error?.message ?? error)}; isolated workspace cleanup failed at ${workspace.path} and must be retried`);
      }
      throw error;
    }
  }
  /**
   * Size the turn cap from the files the worker will read (see
   * budget-sizing.mjs). Sizing is advisory: any failure falls back to the
   * unscaled cap with a warning rather than blocking the job.
   */
  async #sizeTurnBudget({ input, turnBudget, root, inputManifest, routeStage = 0 }) {
    const { requested, configured, policy, timeoutScalable } = turnBudget;
    let recommendation, files;
    try {
      const pathPolicy = new PathPolicy({
        repoPath: root,
        ownedPaths: input.ownedPaths,
        extraWritable: input.extraWritable || [],
        denyRead: input.denyRead || [],
      });
      files = await measureFiles({
        policy: pathPolicy,
        relevantPaths: input.relevantPaths || [],
        ownedPaths: input.ownedPaths,
        inputManifest,
      });
      recommendation = recommendTurns({ files, ownedCount: input.ownedPaths.length, mode: input.mode });
    } catch {
      files = undefined;
    }
    const resolved = resolveTurnBudget({
      requested,
      configured,
      policy,
      recommended: recommendation?.recommendedTurns ?? 0,
      readTurns: recommendation?.readTurns,
      timeoutMinutes: input.budget?.timeoutMinutes,
      timeoutScalable: timeoutScalable === true,
      // The route this job starts on (a credit cool-down may start it on Flash).
      turnMultiplier: routeTurnMultiplier(executionRoutes(input.executionProfile)[routeStage]),
      // maxUsd may lift the automatic ceiling on a route with a known per-turn cost.
      maxUsd: input.budget?.maxUsd,
      turnUsdEstimate: routeTurnUsdEstimate(executionRoutes(input.executionProfile)[routeStage]),
    });
    if (!recommendation) resolved.warnings.push('turn sizing unavailable; the unscaled turn cap was used');
    let readChars, retentionChars;
    if (files) {
      readChars = estimateReadChars(files);
      // A write worker keeps its declared reads too, within a lower ceiling.
      retentionChars = input.mode === 'report' ? reportRetentionChars(readChars) : writeRetentionChars(readChars);
      let rates;
      try {
        const route = executionRoutes(input.executionProfile)[routeStage];
        rates = input.pricingSnapshot && route?.model ? resolveModel(input.pricingSnapshot, route.model)?.usd_per_1m : undefined;
      } catch {
        rates = undefined;
      }
      const worst = (kind) => {
        const values = Object.values(rates?.[kind] || {}).map(Number);
        return values.length && values.every(Number.isFinite) ? Math.max(...values) : undefined;
      };
      const readCost = readCostWarning({
        readChars,
        retentionChars,
        readTurns: recommendation?.readTurns,
        turns: Math.min(
          resolved.maxTurns,
          Math.max(1, Math.ceil((recommendation?.recommendedTurns ?? 0) * (resolved.turnMultiplier ?? 1))),
        ),
        rates: { miss: worst('input_cache_miss'), hit: worst('input_cache_hit'), write: worst('input_cache_write') },
        maxUsd: input.budget?.maxUsd,
      });
      // First, so the bounded echo of warnings never drops it.
      if (readCost) resolved.warnings.unshift(readCost);
    }
    if (input.mode === 'report' && files) {
      if (readChars + REPORT_RETENTION_HEADROOM > REPORT_RETENTION_MAX)
        resolved.warnings.push(
          `declared reads (~${readChars} chars) exceed what a report worker can keep in context (${REPORT_RETENTION_MAX} chars); split the report package or narrow :START-END ranges`,
        );
      if (readChars >= LARGE_REPORT_READ_CHARS && !briefBoundsReportSize(input.task))
        resolved.warnings.push(reportOutputWarning(readChars));
    }
    return { resolved, budgetSizing: buildBudgetSizing({ resolved, recommendation, files, readChars, retentionChars }) };
  }
  /** Claim a durably queued CLI job in its detached worker process. */
  async resume(id) {
    const job = this.validatePersisted(await this.store.get(id));
    // Persisted jobs are an untrusted crash-recovery boundary. Validate before
    // their stored endpoint, scopes, or credential reference reach a worker.
    if (this.running.has(id)) return this.public(job);
    if (job.status !== 'QUEUED' || job.handoffState !== 'CHILD_ASSIGNED') throw new Error(`job ${id} cannot be resumed from ${job.status}`);
    if (await this.store.cancelRequested?.(id)) {
      return this.public(await this.#finishOwnedTerminal(job, 'CANCELLED', { handoffState: 'CANCELLED' }));
    }
    try {
      // The CLI parent transfers the live lease to this child before it can
      // launch. Fallback acquisition supports custom/older lease adapters.
      if (writeScope(job).length && !this.leases.transfer && this.leases.acquire) {
        if (this.leases.release) await this.leases.release(id, { ownerNonce: job.leaseOwnerNonce });
        await this.#acquireLease(id, job.repoPath, writeScope(job), { ownerNonce: job.leaseOwnerNonce });
      }
      await this.store.event(id, { type: 'worker-claimed', pid: process.pid });
      this._launch(id, job.pendingDefects ? 'repair' : 'start', job.pendingDefects, job);
      return this.public(await this.store.get(id));
    } catch (error) {
      await this.#finishOwnedTerminal(
        job,
        'FAILED',
        { error: `worker could not claim job: ${error.message || error}` },
        job.leaseOwnerNonce,
        { expectedIdentity: this.#recoveryIdentity(job) },
      );
      throw error;
    }
  }
  async _launch(id, reason, defects, expectedJob) {
    const controller = new AbortController();
    this.controllers.set(id, controller);
    LOCAL_WORKER_TASKS.set(id, (LOCAL_WORKER_TASKS.get(id) || 0) + 1);
    let localTask = true;
    // Keep the task registered through report publication, lease release, and
    // workspace cleanup. Shutdown is an ownership boundary: dropping it
    // earlier lets a caller exit while those durable transitions are pending.
    let task;
    const unregister = () => {
      if (this.running.get(id) === task) this.running.delete(id);
      if (this.controllers.get(id) === controller) this.controllers.delete(id);
      if (localTask) {
        localTask = false;
        const owners = (LOCAL_WORKER_TASKS.get(id) || 1) - 1;
        if (owners > 0) LOCAL_WORKER_TASKS.set(id, owners);
        else LOCAL_WORKER_TASKS.delete(id);
      }
    };
    // What an abort of this round's signal means for its terminal status.
    const abortStatus = () => (isWallTimeout(controller.signal.reason) ? 'TIMEOUT' : 'CANCELLED');
    task = (async () => {
      let heartbeat, cancellationWatch, leaseLost, watchdog;
      const beats = new Set();
      let job, ownerNonce, workspace, launchClaimed, clock;
      try {
        // A detached resume can read a queued handoff, then be delayed before
        // it enters this task. Do not re-read that record and blindly revive
        // it: recovery may already have claimed, released, and cleaned the
        // workspace. Every launch source supplies the durable tuple it saw;
        // the conditional update below is the sole QUEUED -> active claim.
        const observed = this.validatePersisted(expectedJob || (await this.store.get(id)));
        ownerNonce = observed.leaseOwnerNonce || randomUUID();
        const cancelledBeforeLaunch = await this.store.cancelRequested?.(id);
        if (cancelledBeforeLaunch) controller.abort(new Error('job was cancelled before worker launch'));
        const claimedAtMs = this.#nowMs();
        const launchChanges = {
          // A detached child can observe its cancellation marker after the
          // parent assigned its pid but before this async launch starts. Do
          // not resurrect that queued handoff as RUNNING even transiently.
          status: cancelledBeforeLaunch ? 'FINALIZING' : reason === 'repair' ? 'REPAIRING' : 'RUNNING',
          ...(cancelledBeforeLaunch ? { finalStatus: 'CANCELLED' } : {}),
          startedAt: new Date(claimedAtMs).toISOString(),
          runnerPid: process.pid,
          leaseOwnerNonce: ownerNonce,
          runnerHeartbeatAt: this.now().toISOString(),
          handoffState: cancelledBeforeLaunch ? 'CANCELLED' : 'RUNNING',
          // What the round is doing, for a poller's stall check; cleared at the terminal write.
          activity: { phase: 'startup', since: new Date(claimedAtMs).toISOString(), lastEventAt: new Date(claimedAtMs).toISOString() },
        };
        job = await this.#updateIfCurrent(observed, launchChanges);
        // Lost claims are expected under cross-process recovery. This task no
        // longer owns the lease/workspace, so it must not enter the ordinary
        // error finalizer (which releases, cleans, or publishes another
        // owner's record).
        if (!job) {
          unregister();
          return;
        }
        launchClaimed = true;
        job = this.validatePersisted(job);
        // This round's wall clock. `priorTiming` is every earlier round's record
        // (a repair round appends to it); the queue figure is claim minus the
        // moment the round was queued, so a detached child's spawn handoff counts.
        // A round recovered from a dead owner was already active: it was never
        // queued again, so what the earlier owner recorded is carried over and
        // the time nobody observed (since its last transition) is other time.
        const priorTiming = sanitizeTiming(job.timing);
        const recovered = ['RUNNING', 'REPAIRING'].includes(observed.status);
        const earlier = recovered ? priorTiming?.rounds.find((entry) => entry.round === (job.rounds || 0)) : undefined;
        const lastSeenMs = Date.parse(sanitizeActivity(observed.activity)?.since || '');
        const queuedMs = Date.parse(job.roundQueue?.at || (job.rounds ? '' : job.createdAt) || '');
        clock = new RoundClock({
          round: job.rounds || 0,
          reason: reason === 'repair' ? 'repair' : 'start',
          claimedAtMs,
          ...(earlier
            ? { carry: { record: earlier, gapMs: Number.isFinite(lastSeenMs) ? Math.max(0, claimedAtMs - lastSeenMs) : 0 } }
            : recovered
              ? {}
              : {
                  queueMs: Number.isFinite(queuedMs) ? Math.max(0, claimedAtMs - queuedMs) : undefined,
                  setupMs: job.roundQueue?.setupMs,
                }),
        });
        const stamp = (phase, detail) => {
          const at = this.#nowMs();
          clock.enter(phase, at, detail);
          return { timing: mergeRound(priorTiming, clock.snapshot(at)), activity: clock.activity };
        };
        await this.store.event(id, { type: 'run_started', reason, round: job.rounds || 0, status: job.status });
        workspace = this.#workspace(job);
        const cancelledAfterLaunch = await this.store.cancelRequested?.(id);
        if (controller.signal.aborted || cancelledAfterLaunch) {
          // A marker from another process: this round is cancelled, not failed.
          if (!controller.signal.aborted) controller.abort();
          if (!cancelledBeforeLaunch)
            job = await this.store.update(id, { status: 'FINALIZING', finalStatus: 'CANCELLED', handoffState: 'CANCELLED' });
          throw new Error('job cancelled before worker launch');
        }
        if (writeScope(job).length) {
          const every = Number.isFinite(this.leases.heartbeatIntervalMs) ? this.leases.heartbeatIntervalMs : 30_000;
          // The lease is refreshed on every tick so a slow store cannot let it go
          // stale, but only one durable stamp is ever in flight: finalization
          // awaits these, so a backlog would hold the job there until it drained.
          const stampRunner = oneAtATime(() => this.store.update(id, { runnerHeartbeatAt: this.now().toISOString() }));
          const beat = () => {
            const pending = Promise.resolve(this.leases.heartbeat?.(id, { ownerNonce }))
              .then(stampRunner)
              .catch((error) => {
                leaseLost = error?.message || 'lease heartbeat failed';
                controller.abort(new Error(`lease lost: ${leaseLost}`));
              })
              .finally(() => beats.delete(pending));
            beats.add(pending);
            return pending;
          };
          heartbeat = setInterval(beat, Math.max(1, every));
          heartbeat.unref?.();
        }
        // A separate CLI/MCP process has no local AbortController.  The durable
        // flag makes cancellation reach the owner process and its provider/tool
        // signal without putting credentials or IPC endpoints in the command.
        cancellationWatch = setInterval(
          oneAtATime(() =>
            this.store
              .cancelRequested?.(id)
              ?.then((cancelled) => {
                if (cancelled) controller.abort();
              })
              .catch(() => {}),
          ),
          100,
        );
        cancellationWatch.unref?.();
        try {
          if (!this.worker?.run) throw new Error('no worker configured');
          // Stored assistant reasoning and Anthropic thinking blocks are
          // provider protocol state, not display text. If durability redacted
          // either, only the live process that still holds the original
          // context may continue; a resumed or repair worker must never replay
          // a placeholder as though it were provider-issued. Older records did
          // not carry the positive marker, so fail closed only when they have
          // provider protocol state to replay.
          if (job.mode !== 'report') {
            const transcript = await this.store.readMessages?.(id);
            if (job.transcriptReplayable === false || (job.transcriptReplayable !== true && hasProviderProtocolState(transcript)))
              throw new Error('durable transcript reasoning is unavailable for safe provider replay; start a fresh job');
          }
          // Keep lifecycle transitions in this worker claim rather than
          // deriving them from arbitrary transcript prose. `store.update` is
          // authenticated for real Core stores and awaited before AgentLoop is
          // allowed to cross the provider POST boundary.
          let cappedFinishRecoveryState = job.cappedFinishRecovery;
          // Keep the round's first output-cap diagnostic: that is the early
          // warning, and a resumed worker must not replace it.
          let roundOutputCapSeen = safeOutputCap(job.outputCap) !== undefined;
          let budgetFinishRecoveryState = job.budgetFinishRecovery;
          let providerStageState = recordedProviderStage(job);
          // A credit hop to a route that needs more turns raises an
          // automatically sized cap mid-round; the post-round accounting below
          // must judge the round against that raised cap, not the stale record.
          let budgetState = job.budget;
          let budgetSizingState = job.budgetSizing;
          let providerTransitionsState = Array.isArray(job.providerTransitions) ? job.providerTransitions : [];
          // The round's live spend (the durable cost lags one event) and
          // whether its one automatic turn extension and its one "no edits
          // yet" steer have been decided.
          let liveCostUsd = job.costUsd || 0;
          let autoExtensionDecided = false;
          let noEditSteerDecided = false;
          const workerJob =
            job.assertionRepair?.round === (job.rounds || 0) ? { ...job, ownedPaths: job.assertionRepair.paths, extraWritable: [] } : job;
          // limits.timeoutMinutes bounds the worker round from its claim, as the
          // agent loop's own deadline does. This watchdog backs that deadline up
          // for a round that cannot stop itself (a stalled await the loop does
          // not watch): it aborts the round's signal with a wall-clock reason.
          const wallMs = Number(job.budget?.timeoutMinutes) * 60_000 - Math.max(0, this.#nowMs() - claimedAtMs);
          if (Number.isFinite(wallMs)) {
            watchdog = this.setTimeout(
              () => {
                if (controller.signal.aborted) return;
                controller.abort(wallTimeoutError());
                this.store
                  .event(id, { type: 'watchdog', reason: 'timeoutMinutes', timeoutMinutes: job.budget.timeoutMinutes })
                  .catch(() => {});
              },
              Math.max(0, wallMs),
            );
            watchdog?.unref?.();
          }
          const result = await this.worker.run(workerJob, {
            signal: controller.signal,
            defects,
            progress: async (event) => {
              const progress = {};
              let hopExtraTurns = 0;
              if (event?.action === 'provider_credit_fallback') {
                // Monotonic and bounded by the sealed route chain: a worker can
                // only ever advance to a route this job snapshotted at start.
                const routeCount = executionRoutes(job.executionProfile).length;
                const requested = event.providerStage ?? (event.creditFallback === true ? 1 : undefined);
                if (Number.isSafeInteger(requested) && requested >= 1 && requested < routeCount && requested > providerStageState) {
                  // When each route was refused, so later starts can skip it for the cool-down.
                  const at = this.now().toISOString();
                  providerTransitionsState = [
                    ...providerTransitionsState,
                    ...Array.from({ length: requested - providerStageState }, (_, hop) => ({ from: providerStageState + hop, at })),
                  ].slice(-4);
                  providerStageState = requested;
                  progress.providerStage = requested;
                  progress.providerTransitions = providerTransitionsState;
                  progress.creditFallback = true;
                  // An assertion-repair pass has a deliberately fixed, small
                  // allowance; a hop never widens it.
                  const raised =
                    job.assertionRepair?.round === (job.rounds || 0)
                      ? undefined
                      : hopRaisedTurns(budgetSizingState, {
                          currentMaxTurns: budgetState?.maxTurns,
                          turnMultiplier: routeTurnMultiplier(executionRoutes(job.executionProfile)[requested]),
                          maxUsd: budgetState?.maxUsd,
                          turnUsdEstimate: routeTurnUsdEstimate(executionRoutes(job.executionProfile)[requested]),
                        });
                  if (raised && raised.extraTurns > 0) {
                    budgetState = { ...budgetState, maxTurns: raised.maxTurns };
                    progress.budget = budgetState;
                    hopExtraTurns += raised.extraTurns;
                  }
                  if (raised) {
                    budgetSizingState = raised.budgetSizing;
                    progress.budgetSizing = budgetSizingState;
                  }
                }
              }
              if (Object.hasOwn(event || {}, 'cappedFinishRecovery')) {
                const requested = event.cappedFinishRecovery;
                const permitted =
                  (cappedFinishRecoveryState === undefined && requested === 'queued') ||
                  (cappedFinishRecoveryState === 'queued' && requested === 'consumed') ||
                  (cappedFinishRecoveryState === 'consumed' && requested === 'settled');
                if (!permitted) throw new Error('invalid capped implementation recovery state transition');
                progress.cappedFinishRecovery = requested;
                cappedFinishRecoveryState = requested;
              }
              if (Object.hasOwn(event || {}, 'budgetFinishRecovery')) {
                const requested = event.budgetFinishRecovery;
                const permitted =
                  (budgetFinishRecoveryState === undefined && requested === 'queued') ||
                  (budgetFinishRecoveryState === 'queued' && requested === 'consumed');
                if (!permitted) throw new Error('invalid budget finish recovery state transition');
                progress.budgetFinishRecovery = requested;
                budgetFinishRecoveryState = requested;
              }
              if (
                Number.isSafeInteger(event?.turn) &&
                event.turn >= 0 &&
                event.turn <= MAX_RESULT_TURNS &&
                finiteCount((job.turns || 0) + event.turn)
              )
                progress.turns = (job.turns || 0) + event.turn;
              if (validUsage(event?.usage)) {
                const nextUsage = accumulateUsage(job.usage, event.usage);
                if (usageConsistent(nextUsage)) progress.usage = nextUsage;
              }
              if (
                Number.isFinite(event?.costUsd) &&
                event.costUsd >= 0 &&
                event.costUsd <= MAX_RESULT_COST &&
                Number.isFinite((job.costUsd || 0) + event.costUsd) &&
                (job.costUsd || 0) + event.costUsd <= MAX_RESULT_COST
              )
                progress.costUsd = liveCostUsd = (job.costUsd || 0) + event.costUsd;
              // Only the documented pending-request event shape may clear a
              // previous diagnostic. A bare null is not accepted as state,
              // and null itself is never persisted.
              const clearsProviderFinishReason =
                event?.action === 'provider_request_pending' &&
                Object.hasOwn(event, 'providerFinishReason') &&
                event.providerFinishReason === null;
              const providerFinishReason = safeProviderFinishReason(event?.providerFinishReason);
              if (clearsProviderFinishReason) progress.providerFinishReason = undefined;
              else if (providerFinishReason !== undefined) progress.providerFinishReason = providerFinishReason;
              const budgetReservation = safeBudgetReservation(event?.budgetReservation);
              if (budgetReservation) progress.budgetReservation = budgetReservation;
              const outlook = safeBudgetOutlook(event?.budgetOutlook);
              if (outlook) progress.budgetOutlook = outlook.level === 'ok' ? undefined : outlook;
              // The first capped, tool-less turn of the round, shown to the
              // primary while it can still act on it. Its turn is counted like
              // `turns`, across this job's rounds.
              const outputCap = safeOutputCap(event?.outputCap);
              if (outputCap && !roundOutputCapSeen && finiteCount((job.turns || 0) + outputCap.turn)) {
                const placed = safeOutputCap({ ...outputCap, turn: (job.turns || 0) + outputCap.turn });
                if (placed) {
                  roundOutputCapSeen = true;
                  progress.outputCap = placed;
                }
              }
              const actions = Array.isArray(event?.recentActions)
                ? event.recentActions
                : Array.isArray(event?.actions)
                  ? event.actions
                  : typeof event?.action === 'string'
                    ? [event.action]
                    : undefined;
              if (actions) progress.recentActions = boundedActions(actions);
              // Wall-clock accounting. Every event refreshes the activity marker
              // (a poller's proof of life); only a phase change or per-call tool
              // timings rewrite the round's record. The event's phase fields are
              // validated inside the clock, never trusted from the worker.
              // One bounded extension of an automatically sized Flash cap, taken
              // when the round is a turn from the cap with most of maxUsd unspent
              // and in-scope edits to protect. Decided once per round whatever
              // the outcome, so the in-scope check runs at most once.
              let autoExtended;
              if (
                !autoExtensionDecided &&
                event?.action === 'provider_request_pending' &&
                Number.isSafeInteger(event.turn) &&
                budgetState?.maxTurns != null &&
                (job.turns || 0) + event.turn >= budgetState.maxTurns - 1 &&
                workspace &&
                job.mode !== 'report' &&
                job.assertionRepair?.round !== (job.rounds || 0)
              ) {
                autoExtensionDecided = true;
                const route = executionRoutes(job.executionProfile)[providerStageState];
                const turnUsdEstimate = routeTurnUsdEstimate(route);
                const extension = autoExtendedTurns(budgetSizingState, {
                  currentMaxTurns: budgetState.maxTurns,
                  costUsd: liveCostUsd,
                  maxUsd: budgetState.maxUsd,
                  turnUsdEstimate,
                  // Cumulative, like liveCostUsd: the observed average sizes the extension.
                  turnsUsed: (job.turns || 0) + event.turn,
                });
                if (extension && (await this.#roundHasScopedChanges(job, workspace))) {
                  budgetState = { ...budgetState, maxTurns: extension.maxTurns };
                  budgetSizingState = extension.budgetSizing;
                  progress.budget = budgetState;
                  progress.budgetSizing = budgetSizingState;
                  autoExtended = extension;
                }
              }
              // One "no edits yet" steer for a write round on the DeepSeek
              // Flash route (the same route predicate the turn scaling and the
              // extension use). Field evidence: two Flash write jobs spent all
              // of 99 and 162 turns reading and never edited anything, so the
              // extension above (which needs in-scope changes) never fired.
              // Decided once per round whatever the outcome, so the in-scope
              // check runs at most once for it.
              let noEditSteer;
              const steerTurn = noEditSteerTurn(budgetState?.maxTurns);
              if (
                !noEditSteerDecided &&
                event?.action === 'provider_request_pending' &&
                Number.isSafeInteger(event.turn) &&
                job.mode !== 'report' &&
                job.assertionRepair?.round !== (job.rounds || 0) &&
                workspace &&
                steerTurn !== undefined &&
                (job.turns || 0) + event.turn >= steerTurn &&
                (job.turns || 0) + event.turn < budgetState.maxTurns - 1
              ) {
                noEditSteerDecided = true;
                const route = executionRoutes(job.executionProfile)[providerStageState];
                if (routeTurnMultiplier(route) > 1 && !(await this.#roundHasScopedChanges(job, workspace))) {
                  const steered = safeBudgetSizing({
                    ...(budgetSizingState || {}),
                    noEditSteer: { atTurn: (job.turns || 0) + event.turn, maxTurns: budgetState.maxTurns },
                  });
                  if (steered) {
                    budgetSizingState = steered;
                    progress.budgetSizing = budgetSizingState;
                    noEditSteer = steered.noEditSteer;
                  }
                }
              }
              const at = this.#nowMs();
              const transition = clock.observe(event, at);
              progress.activity = clock.activity;
              if (transition || Array.isArray(event?.toolTimings)) progress.timing = mergeRound(priorTiming, clock.snapshot(at));
              await this.store.update(id, progress);
              // Keep an explicit reset in the append-only event history while
              // omitting it from the durable/public job state above.
              const { timing: _timing, activity: _activity, ...logged } = progress;
              await this.store.event(id, {
                type: 'progress',
                round: job.rounds || 0,
                status: job.status,
                ...logged,
                // `prevMs` is how long the phase just left lasted: after a
                // provider_usage event it is that provider call's latency.
                ...(transition ? { phase: transition.phase, prevPhase: transition.prevPhase, prevMs: transition.prevMs } : {}),
                ...(clearsProviderFinishReason ? { providerFinishReason: null } : {}),
              });
              // The worker's credit-fallback callback raises its live turn
              // allowance by exactly what was made durable above, and the
              // extension and the no-edit steer are never lost when both land
              // on the same event.
              if (autoExtended || hopExtraTurns > 0 || noEditSteer) {
                const extraTurns = autoExtended ? autoExtended.extraTurns : hopExtraTurns;
                return {
                  ...(extraTurns > 0 ? { extraTurns } : {}),
                  ...(autoExtended ? { wrapUp: true } : {}),
                  ...(noEditSteer ? { steer: 'no-edits', turnsUsed: noEditSteer.atTurn, maxTurns: noEditSteer.maxTurns } : {}),
                };
              }
              return undefined;
            },
            // Report transcripts can contain bodies returned from untrusted
            // external inputs. Custom/injected workers receive harmless no-op
            // callbacks too, so they cannot bypass the configured worker's
            // ephemeral AgentContext policy.
            ...(job.mode === 'report'
              ? { appendMessage: async () => {}, appendMessages: async () => {} }
              : {
                  appendMessage: (m) => this.store.messages(id, m),
                  appendMessages: (messages) => this.store.messagesBatch(id, messages),
                }),
          });
          if (watchdog) this.clearTimeout(watchdog);
          const allowedWorkerStatuses = new Set(['DONE', 'FAILED', 'TIMEOUT', 'BUDGET', 'CANCELLED']);
          const malformedResult = !result || typeof result !== 'object' || Array.isArray(result);
          const requestedStatus = malformedResult ? 'FAILED' : (result.status ?? 'DONE');
          const invalidStatus = !allowedWorkerStatuses.has(requestedStatus);
          const reportText = safeReportText(result?.report ?? result?.finish?.report);
          const reportSummary = safeReportString(result?.summary ?? result?.finish?.summary, 1500);
          // A report finish with no detailed text but a non-empty summary whose
          // review packet passed is usable evidence, not a failed round: keep
          // it, unverified and with a concern, instead of FAILED.
          const summaryAccepted =
            job.mode === 'report' &&
            requestedStatus === 'DONE' &&
            !reportText &&
            !!reportSummary &&
            job.reviewPacket === true &&
            boundedReviewPacketCheck(result?.finish?.reviewPacketCheck)?.status === 'passed';
          const missingReport = job.mode === 'report' && requestedStatus === 'DONE' && !reportText && !summaryAccepted;
          // A report job's forced finalization finish was invalid but its drafted report was recovered.
          const salvaged =
            job.mode === 'report' &&
            requestedStatus === 'DONE' &&
            !!reportText &&
            safeReportSalvage(result?.reportSalvage) === 'finish-arguments';
          // A report worker that ended in prose: its last message is kept on the failed job, unreviewed.
          const plainTextSalvaged =
            job.mode === 'report' &&
            requestedStatus === 'FAILED' &&
            !!reportText &&
            safeReportSalvage(result?.reportSalvage) === 'plain-text';
          // A report finish the output cap cut off with no retry left: its draft up to the cut, unreviewed.
          const truncatedFinishSalvaged =
            job.mode === 'report' &&
            requestedStatus === 'FAILED' &&
            !!reportText &&
            ['truncated-finish', 'truncated-text', 'truncated-reasoning'].includes(safeReportSalvage(result?.reportSalvage));
          let workerStatus = leaseLost
            ? 'FAILED'
            : controller.signal.aborted
              ? abortStatus()
              : invalidStatus
                ? 'FAILED'
                : missingReport
                  ? 'FAILED'
                  : requestedStatus === 'DONE'
                    ? 'WORKER_DONE'
                    : requestedStatus;
          const badUsage = result?.usage != null && !validUsage(result.usage);
          const resultTurns = result?.turns ?? result?.turn ?? 0;
          const badResult =
            malformedResult ||
            !Number.isSafeInteger(resultTurns) ||
            resultTurns < 0 ||
            resultTurns > MAX_RESULT_TURNS ||
            !Number.isFinite(result?.costUsd ?? 0) ||
            (result?.costUsd ?? 0) < 0 ||
            (result?.costUsd ?? 0) > MAX_RESULT_COST ||
            badUsage;
          const safeUsage = badUsage ? {} : result?.usage || {};
          const providerFailure = safeProviderFailure(result?.providerFailure);
          const providerFinishReason = safeProviderFinishReason(result?.providerFinishReason);
          const budgetReservation = safeBudgetReservation(result?.budgetReservation);
          // A structured provider failure is terminal worker evidence, not a
          // warning a custom worker can attach to an otherwise successful
          // result. Cancellation keeps precedence below because it reflects
          // the caller's outer control signal rather than provider ownership.
          if (providerFailure && workerStatus === 'WORKER_DONE')
            workerStatus = providerFailure.kind === 'attempt_timeout' ? 'TIMEOUT' : 'FAILED';
          const candidateUsage = accumulateUsage(job.usage, safeUsage);
          const badAccounting =
            badResult ||
            !finiteCount((job.turns || 0) + resultTurns) ||
            !Number.isFinite((job.costUsd || 0) + (result?.costUsd || 0)) ||
            (job.costUsd || 0) + (result?.costUsd || 0) > MAX_RESULT_COST ||
            !usageConsistent(candidateUsage);
          // The worker enforces its remaining allowance before each request,
          // but the durable manager is the final accounting authority. This
          // keeps a buggy/custom worker from turning an over-budget result into
          // DONE (and from running verification after the cap was exceeded).
          const cumulativeTurns = (job.turns || 0) + resultTurns;
          const cumulativeCost = (job.costUsd || 0) + (result?.costUsd || 0);
          const budgetExceeded =
            !badAccounting &&
            ((budgetState?.maxTurns != null && cumulativeTurns > budgetState.maxTurns) ||
              (budgetState?.maxUsd != null && cumulativeCost > budgetState.maxUsd));
          if (badAccounting) workerStatus = 'FAILED';
          else if (budgetExceeded) workerStatus = 'BUDGET';
          const usage = badAccounting ? job.usage || {} : candidateUsage;
          // A FAILED round is continuable only for the worker-side causes the
          // loop itself names. Anything the manager decided (bad accounting,
          // a lost lease, a provider failure, a missing report) outranks a
          // label a custom worker may have attached to its result.
          const failureKind =
            workerStatus === 'FAILED' &&
            !providerFailure &&
            !leaseLost &&
            !badAccounting &&
            !invalidStatus &&
            !missingReport &&
            !budgetExceeded
              ? safeFailureKind(result?.failureKind)
              : undefined;
          // A report job keeps only the call's shape: its transcript is
          // deliberately ephemeral and its arguments can echo untrusted bodies.
          const toolFailure =
            failureKind === 'tool-loop'
              ? job.mode === 'report'
                ? reportToolFailure(result?.toolFailure)
                : safeToolFailure(result?.toolFailure)
              : undefined;
          job = await this.store.update(id, {
            status: workerStatus === 'WORKER_DONE' ? 'WORKER_DONE' : 'FINALIZING',
            finalStatus: workerStatus === 'WORKER_DONE' ? undefined : workerStatus,
            summary:
              (job.mode === 'report'
                ? safeReportString(result?.summary ?? result?.finish?.summary, 1500)
                : boundedString(result?.summary ?? result?.finish?.summary, 1500)) ?? job.summary,
            ...(job.mode === 'report' ? { reportText: reportText ?? job.reportText } : {}),
            ...(job.reviewPacket === true
              ? {
                  reviewPacketEvidence: boundedReviewPacket(result?.finish?.reviewPacket),
                  reviewPacketCheck: boundedReviewPacketCheck(result?.finish?.reviewPacketCheck),
                }
              : {}),
            concerns: (() => {
              const concerns =
                (job.mode === 'report'
                  ? safeReportList(result?.concerns ?? result?.finish?.concerns)
                  : boundedStrings(result?.concerns ?? result?.finish?.concerns)) ?? job.concerns;
              return summaryAccepted && workerStatus === 'WORKER_DONE'
                ? [...(concerns ?? []).slice(0, 99), SUMMARY_ONLY_REPORT_CONCERN]
                : concerns;
            })(),
            testsRun:
              (job.mode === 'report'
                ? safeReportList(result?.testsRun ?? result?.finish?.testsRun)
                : boundedStrings(result?.testsRun ?? result?.finish?.testsRun)) ?? job.testsRun,
            turns: (job.turns || 0) + (badAccounting ? 0 : resultTurns),
            usage,
            costUsd: (job.costUsd || 0) + (badAccounting ? 0 : result?.costUsd || 0),
            model: boundedString(result?.model, 128),
            responseModel: boundedString(result?.responseModel, 128),
            providerFinishReason,
            ...(budgetReservation ? { budgetReservation } : {}),
            ...(workerStatus === 'BUDGET' && !badAccounting
              ? {
                  budgetStop: budgetStopFor({
                    reported: result?.budgetCap,
                    turns: cumulativeTurns,
                    costUsd: cumulativeCost,
                    budget: budgetState,
                  }),
                }
              : {}),
            pricingKnown: typeof result?.pricingKnown === 'boolean' ? result.pricingKnown : undefined,
            ...(providerFailure ? { providerFailure } : {}),
            ...(failureKind ? { failureKind } : {}),
            ...(toolFailure ? { toolFailure } : {}),
            ...(job.mode === 'report' &&
            safeFinishProblems(result?.finishProblems) &&
            (failureKind === 'finish-protocol' || (salvaged && workerStatus === 'WORKER_DONE'))
              ? { finishProblems: safeFinishProblems(result.finishProblems) }
              : {}),
            ...(salvaged && workerStatus === 'WORKER_DONE' ? { reportSalvage: 'finish-arguments' } : {}),
            ...(summaryAccepted && workerStatus === 'WORKER_DONE' ? { reportSalvage: 'summary-only' } : {}),
            ...(plainTextSalvaged && workerStatus === 'FAILED' && failureKind === 'no-finish' ? { reportSalvage: 'plain-text' } : {}),
            ...(truncatedFinishSalvaged && workerStatus === 'FAILED' && failureKind === 'output-cap'
              ? { reportSalvage: safeReportSalvage(result.reportSalvage) }
              : {}),
            ...(leaseLost
              ? { error: `lease lost: ${leaseLost}` }
              : invalidStatus || badAccounting || missingReport
                ? {
                    error: invalidStatus
                      ? `worker returned invalid status: ${String(requestedStatus)}`
                      : missingReport
                        ? 'report worker completed without a detailed report'
                        : 'worker returned invalid result or accounting data',
                  }
                : budgetExceeded
                  ? { error: 'worker exceeded cumulative job budget' }
                  : providerFailure
                    ? { error: providerFailureMessage(providerFailure) }
                    : failureKind
                      ? // The canonical text is what the continue gate compares against.
                        { error: FAILURE_ERRORS[failureKind] }
                      : result?.error && workerStatus !== 'WORKER_DONE'
                        ? { error: job.mode === 'report' ? safeReportError(result.error) : String(result.error).slice(0, 1500) }
                        : {}),
          });
          job = this.validatePersisted(job);
          if (!workspace && this.snapshots.create && this.snapshots.diff && job.before) {
            const after = await this.snapshots.create(job.repoPath);
            job = await this.store.update(id, { after });
          }
          if (!controller.signal.aborted && workerStatus === 'WORKER_DONE') {
            // The verifier phase includes the pre-verifier snapshot below.
            await this.store.update(id, stamp('verify'));
            // Verification is trusted to read the result, not to silently
            // become another author of it. Capture a durable pre-verifier tree
            // before invoking a command that may have write access for normal
            // build/test scratch activity.
            if (workspace && job.mode !== 'report') {
              job = await this.#refreshPluginVersion(job, workspace);
              const workerAfter = workspace.snapshot({ pin: false });
              job = await this.store.update(id, { workerAfter });
              await this.#pinTrees(job, { before: job.before, workerAfter });
            }
            await this._verify(job);
          }
        } catch (error) {
          if (watchdog) this.clearTimeout(watchdog);
          const aborted = controller.signal.aborted;
          const providerFailure = safeProviderFailure(error);
          job = await this.store.update(id, {
            ...finalizationErrorChange(error),
            status: 'FINALIZING',
            finalStatus: leaseLost
              ? 'FAILED'
              : aborted
                ? abortStatus()
                : providerFailure?.kind === 'attempt_timeout'
                  ? 'TIMEOUT'
                  : 'FAILED',
            ...(providerFailure ? { providerFailure } : {}),
            error:
              job.mode === 'report'
                ? safeReportError(leaseLost ? `lease lost: ${leaseLost}` : error.message || error)
                : leaseLost
                  ? `lease lost: ${leaseLost}`
                  : providerFailure
                    ? providerFailureMessage(providerFailure)
                    : String(error.message || error),
          });
        } finally {
          // Also closes a worker that threw mid-request into the phase it was in.
          await this.store.update(id, stamp('finalize')).catch(() => {});
          // Preserve partial changes even after cancellation, timeouts and worker failures.
          try {
            job = this.validatePersisted(await this.store.get(id));
            // A detached caller can set cancellation between polling ticks
            // before publication. Honor the durable request here
            // so that finalization cannot accidentally publish DONE.
            if ((await this.store.cancelRequested?.(id)) && !final(job.status))
              job = await this.store.update(id, { status: 'FINALIZING', finalStatus: 'CANCELLED' });
            if (workspace && job.mode !== 'report') {
              let workspaceAfter = await workspace.snapshot({ pin: false });
              let audited = await this.#classifyIsolatedWorkspace(job, workspace, workspaceAfter);
              // A worker/protocol stop says nothing about the retained diff.
              // Audit before executing it, then audit again for verifier writes.
              // Most failures retain their status and continue/apply path. If
              // redaction prevents replay, let verification decide the outcome
              // without reopening the provider conversation or spending a repair.
              const retainedWorkerStop =
                safeFailureKind(job.failureKind) ||
                safeProviderFailure(job.providerFailure) ||
                retryableTranscriptFailure({ ...job, status: 'FAILED' });
              if (
                job.finalStatus === 'FAILED' &&
                retainedWorkerStop &&
                job.testCommand &&
                !job.verify &&
                !controller.signal.aborted &&
                !leaseLost &&
                !audited.violations.length &&
                audited.revertPaths.length
              ) {
                const recoverRetained = job.transcriptReplayable === false && !continuationBlocker({ ...job, transcriptReplayable: true });
                // A write worker that stopped without a usable finish call
                // (malformed tool-call JSON after the loop's own retry, finish
                // paired with other calls past its correction, or no finish
                // at all) stopped on protocol, not on a judgement of its work:
                // a passing server verifier finishes it like a finish would.
                // Anything else keeps the diagnostic-only FAILED outcome.
                job = await this.#refreshPluginVersion(job, workspace);
                workspaceAfter = await workspace.snapshot({ pin: false });
                audited = await this.#classifyIsolatedWorkspace(job, workspace, workspaceAfter);
                const promoteOnPass = recoverRetained
                  ? false
                  : isMalformedToolJsonFailure(safeProviderFailure(job.providerFailure))
                    ? 'malformed-tool-json'
                    : PROMOTABLE_WORKER_STOPS.has(safeFailureKind(job.failureKind))
                      ? safeFailureKind(job.failureKind)
                      : false;
                job = await this.store.update(id, {
                  workerAfter: workspaceAfter,
                  ...(recoverRetained ? { retainedDiffRecovery: true } : {}),
                });
                await this.#pinTrees(job, { before: job.before, workerAfter: workspaceAfter });
                await this.store.update(id, stamp('verify'));
                try {
                  await this._verify(job, { diagnosticOnly: !recoverRetained && !promoteOnPass, recoverRetained, promoteOnPass });
                } catch (error) {
                  await this.store.update(id, {
                    ...(recoverRetained ? { status: 'FINALIZING', finalStatus: 'VERIFY_FAILED', error: undefined } : {}),
                    verify: {
                      command: job.testCommand,
                      verdict: 'UNVERIFIED',
                      result: { stderr: `Verifier could not run: ${String(error.message || error).slice(0, 1000)}` },
                    },
                  });
                }
                await this.store.update(id, stamp('finalize'));
                job = this.validatePersisted(await this.store.get(id));
                if (controller.signal.aborted || (await this.store.cancelRequested?.(id)))
                  job = await this.store.update(id, { finalStatus: 'CANCELLED' });
                workspaceAfter = await workspace.snapshot({ pin: false });
                audited = await this.#classifyIsolatedWorkspace(job, workspace, workspaceAfter);
              }
              // A round that stopped on a cap never reached the verifier. Its
              // retained in-scope diff may well be complete, so run the
              // configured verifier on it for the primary: the job stays BUDGET
              // and is never integrated automatically, but a passing result
              // makes a reviewed apply the obvious next step.
              if (
                job.finalStatus === 'BUDGET' &&
                job.testCommand &&
                !job.verify &&
                job.sandboxMode !== 'policy-only' &&
                !controller.signal.aborted &&
                !leaseLost &&
                !audited.violations.length &&
                audited.revertPaths.length
              ) {
                job = await this.#refreshPluginVersion(job, workspace);
                workspaceAfter = await workspace.snapshot({ pin: false });
                audited = await this.#classifyIsolatedWorkspace(job, workspace, workspaceAfter);
                job = await this.store.update(id, { workerAfter: workspaceAfter });
                await this.#pinTrees(job, { before: job.before, workerAfter: workspaceAfter });
                await this.store.update(id, stamp('verify'));
                try {
                  await this._verify(job, { budgetStop: true });
                } catch (error) {
                  await this.store.update(id, {
                    verify: {
                      command: job.testCommand,
                      verdict: 'UNVERIFIED',
                      result: { stderr: `Verifier could not run: ${String(error.message || error).slice(0, 1000)}` },
                    },
                  });
                }
                await this.store.update(id, stamp('finalize'));
                job = this.validatePersisted(await this.store.get(id));
                if (controller.signal.aborted || (await this.store.cancelRequested?.(id)))
                  job = await this.store.update(id, { finalStatus: 'CANCELLED' });
                workspaceAfter = await workspace.snapshot({ pin: false });
                audited = await this.#classifyIsolatedWorkspace(job, workspace, workspaceAfter);
              }
              job = await this.#captureIsolatedWorkspace(job, workspaceAfter, audited);
              if (audited.violations.length)
                job = await this.store.update(id, {
                  status: 'FINALIZING',
                  finalStatus: 'FAILED',
                  error: audited.verifierMutations.length
                    ? 'verifier changed worker-owned output after worker completion'
                    : 'isolated workspace contains out-of-scope or non-ephemeral ignored output',
                });
              // Only verified/unverified successful outcomes may cross the
              // isolation boundary.  The worktree helper preserves unrelated
              // primary edits and rejects an exact same-path race.
              if (!audited.violations.length && ['DONE_VERIFIED', 'DONE_UNVERIFIED'].includes(job.finalStatus)) {
                const currentBranch = await this.#branch(job.repoPath);
                const currentHead = await this.#head(job.repoPath);
                if (currentBranch !== job.branch || currentHead !== job.head)
                  job = await this.store.update(id, {
                    status: 'FINALIZING',
                    finalStatus: 'FAILED',
                    branchChanged: true,
                    currentBranch,
                    currentHead,
                    error: 'primary branch or HEAD changed during isolated job',
                  });
                else if (primaryIndexChanged(job.repoPath, job.primaryIndexBefore, audited.revertPaths))
                  job = await this.store.update(id, {
                    status: 'FINALIZING',
                    finalStatus: 'FAILED',
                    integrationConflict: true,
                    error: 'primary index changed on a worker-touched path; isolated changes were not applied',
                  });
                else if (!audited.revertPaths.length)
                  job = await this.store.update(id, { applied: false, noChanges: true, integrationOutcome: 'no-changes' });
                else if (await this.store.cancelRequested?.(id))
                  job = await this.store.update(id, {
                    status: 'FINALIZING',
                    finalStatus: 'CANCELLED',
                    error: 'job cancelled before isolated integration',
                  });
                else {
                  try {
                    // The durable intent precedes the only primary mutation.
                    // If a process dies in the following window, recovery can
                    // distinguish proven application from an ambiguous race.
                    await this.store.update(id, {
                      integrationIntent: true,
                      integrationIntentAt: this.now().toISOString(),
                      integrationPaths: audited.revertPaths,
                      integrationFinalStatus: job.finalStatus,
                    });
                    // This is the final cancellable point before Git mutates
                    // primary. A marker arriving immediately after this check
                    // is covered by the intent/reconciliation protocol.
                    if (await this.store.cancelRequested?.(id)) {
                      job = await this.store.update(id, {
                        integrationIntent: false,
                        integrationOutcome: 'not-applied',
                        status: 'FINALIZING',
                        finalStatus: 'CANCELLED',
                        error: 'job cancelled before isolated integration',
                      });
                    } else {
                      const integrated = workspace.integrate(workspaceAfter, { paths: audited.revertPaths });
                      const pending = await this.store.get(id);
                      const reconciliation = await this.#reconcileIntegration(pending);
                      // A freshly synthesized primary snapshot has no active
                      // worktree pin. Retain it before publishing a durable field
                      // that depends on that otherwise-unreachable tree.
                      if (reconciliation.integrationOutcome === 'applied') {
                        await this.#pinIntegrated(pending, reconciliation.primaryAfter);
                      }
                      job = await this.store.update(id, { ...reconciliation, integrationFiles: integrated.files || [] });
                      if (reconciliation.integrationOutcome !== 'applied') {
                        job = await this.store.update(id, {
                          status: 'FINALIZING',
                          finalStatus: 'FAILED',
                          integrationConflict: reconciliation.integrationOutcome === 'not-applied',
                          error:
                            reconciliation.integrationOutcome === 'uncertain'
                              ? 'isolated integration outcome is uncertain; inspect primary changes manually'
                              : 'isolated changes were not applied',
                        });
                      }
                    }
                  } catch (error) {
                    // `git apply` may already have succeeded when a later
                    // metadata write/snapshot fails. Reconcile rather than
                    // claiming that the primary was left untouched.
                    const current = await this.store.get(id);
                    const reconciliation = current.integrationIntent
                      ? await this.#reconcileIntegration(current)
                      : {
                          integrationOutcome: current.applied === true ? 'applied' : 'uncertain',
                          integrationUncertain: current.applied !== true,
                        };
                    if (reconciliation.integrationOutcome === 'applied' && reconciliation.primaryAfter) {
                      await this.#pinIntegrated(current, reconciliation.primaryAfter);
                    }
                    job = await this.store.update(id, reconciliation);
                    const conflict = error?.code === 'E_WORKTREE_CONFLICT' || reconciliation.integrationOutcome === 'not-applied';
                    if (reconciliation.integrationOutcome !== 'applied')
                      job = await this.store.update(id, {
                        status: 'FINALIZING',
                        finalStatus: 'FAILED',
                        integrationConflict: conflict,
                        error:
                          reconciliation.integrationOutcome === 'uncertain'
                            ? 'isolated integration outcome is uncertain; inspect primary changes manually'
                            : conflict
                              ? 'primary working tree changed on a worker-touched path; isolated changes were not applied'
                              : 'could not safely integrate isolated workspace changes',
                      });
                  }
                }
              }
            } else if (job.mode !== 'report' && this.snapshots.create && this.snapshots.diff && job.before) {
              const after = await this.snapshots.create(job.repoPath);
              const allPatch = await this.snapshots.diff(job.repoPath, job.before, after);
              const all = this.snapshots.files ? await this.snapshots.files(job.repoPath, job.before, after) : changedFiles(allPatch);
              const others = this.leases.list ? await this.leases.list({ reclaimStale: true }) : [];
              // A disjoint peer can finish and release its lease before this job's
              // final snapshot. Its paths still belong to that peer, not to this
              // job; retain its declared scope for attribution/revert filtering.
              const peers = this.store.list ? await this.store.list({ limit: Number.MAX_SAFE_INTEGER }) : [];
              // Creation order is not execution order: another caller can create
              // a queued job, then acquire and run it only after this job's
              // initial lease scan. Retain a peer that started during this job as
              // well as one created during it, even when it has released before
              // our final scan.
              // Legacy records have no explicit boundary; their creation time is
              // the best available conservative fallback.
              const attributionBoundaryAt = job.attributionBoundaryAt || job.createdAt;
              const attributionBoundary = Date.parse(attributionBoundaryAt || '');
              const peerScopes = peers
                .filter(
                  (peer) =>
                    peer.id !== id &&
                    (peer.createdAt >= attributionBoundaryAt ||
                      (Number.isFinite(attributionBoundary) &&
                        Number.isFinite(Date.parse(peer.startedAt || '')) &&
                        Date.parse(peer.startedAt) >= attributionBoundary)),
                )
                .flatMap((peer) => writeScope(this.validatePersisted(peer)));
              const liveOtherScopes = [
                ...(job.concurrentScopes || []),
                ...peerScopes,
                ...others.filter((lease) => lease.jobId !== id).flatMap((lease) => lease.ownedPaths || []),
              ];
              const inScope = (file, scopes) => !file.path.includes('\\') && matchesAny(file.path, scopes);
              const owned = all.filter((file) => inScope(file, writeScope(job)));
              const violations = all
                .filter((file) => !inScope(file, writeScope(job)) && !inScope(file, liveOtherScopes))
                .map((file) => file.path);
              // The review diff must show every observed change, including a
              // concurrent or unleased outside-scope edit.  Reverting has a
              // different safety boundary: retain a separate patch containing
              // only paths this job was authorized to write.  In particular,
              // scope violations must never become reversible merely because no
              // peer lease happened to claim them.
              const revertPaths = owned.map((file) => file.path).filter(safeRevertPath);
              const revertPatch = revertPaths.length
                ? await this.snapshots.diff(job.repoPath, job.before, after, { paths: revertPaths, literalPaths: true })
                : Buffer.alloc(0);
              await this.store.writeArtifact(id, 'patch.diff', allPatch);
              await this.store.writeArtifact(id, 'revert.diff', revertPatch);
              job = await this.store.update(id, {
                after,
                files: owned,
                allFiles: all,
                testAssertionChanges: auditTestAssertions(revertPatch, owned),
                scopeViolations: violations,
                revertFiles: revertPaths,
              });
            }
            if (job.scopeViolations?.length) job = await this.store.update(id, { status: 'FINALIZING', finalStatus: 'FAILED' });
            job = this.validatePersisted(job);
            const currentBranch = await this.#branch(job.repoPath);
            const currentHead = await this.#head(job.repoPath);
            if (currentBranch !== job.branch || currentHead !== job.head) {
              // A branch switch after a proven primary application is important
              // diagnostic metadata, but it cannot retroactively make the
              // already-applied patch disappear. Do not publish the false
              // "not applied" state by rewriting its verified terminal result.
              job =
                job.applied === true
                  ? await this.store.update(id, { branchChangedAfterIntegration: true, currentBranch, currentHead })
                  : await this.store.update(id, {
                      status: 'FINALIZING',
                      finalStatus: 'FAILED',
                      branchChanged: true,
                      currentBranch,
                      currentHead,
                    });
            }
            job = await this.store.get(id);
          } catch (snapshotError) {
            const failed = await this.store.get(id);
            await this.store.update(id, {
              // Cleanup/release is still pending below. Keep the durable
              // lifecycle non-terminal until that ownership work completes.
              ...(workspace &&
              job.mode !== 'report' &&
              failed.applied !== true &&
              !/patch containing configured secret/.test(String(snapshotError.message || snapshotError))
                ? { workspaceRetained: true }
                : {}),
              ...finalizationErrorChange(snapshotError),
              status: 'FINALIZING',
              finalStatus: failed.finalStatus === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
              error: `${leaseLost ? `lease lost: ${leaseLost}; ` : ''}${String(snapshotError.message || snapshotError)}`,
            });
          }
          if (cancellationWatch) clearInterval(cancellationWatch);
          let done;
          let terminalCleanupComplete = false;
          try {
            const prePublish = await this.store.get(id);
            done = prePublish.status === 'FINALIZING' ? { ...prePublish, ...this.#terminalStamp(prePublish.finalStatus) } : prePublish;
            // A durable terminal status is the public completion barrier.
            // Complete the final round's lease/workspace ownership work while
            // still FINALIZING, then re-read its cleanup metadata before the
            // report/event/status publication sequence below. REPAIR_QUEUED
            // deliberately retains its lease and workspace for the next turn.
            if (prePublish.status === 'FINALIZING' && done.status !== 'REPAIR_QUEUED') {
              if (heartbeat) clearInterval(heartbeat);
              try {
                await this.leases.release?.(id, { ownerNonce });
              } catch {}
              await this.cleanupWorkspace(done.id);
              const cleaned = await this.store.get(id);
              done = { ...done, workspaceCleanedAt: cleaned.workspaceCleanedAt, workspaceCleanupError: cleaned.workspaceCleanupError };
              terminalCleanupComplete = true;
            }
            // The record is complete once the lease and workspace work above is
            // done; a repair round appends its own to it.
            const timing = mergeRound(priorTiming, clock.finish(this.#nowMs()));
            await this.store.update(id, { timing, activity: undefined });
            done = { ...done, timing, activity: undefined };
            await this.store.writeArtifact(id, 'report.md', this.report(done));
            // Persist only the closed safe provider-failure shape in the log:
            // kind/status/attempts, never remote error text or an endpoint.
            const providerFailure = safeProviderFailure(done.providerFailure);
            const providerFinishReason = safeProviderFinishReason(done.providerFinishReason);
            const budgetReservation = safeBudgetReservation(done.budgetReservation);
            const sizing = safeBudgetSizing(done.budgetSizing);
            await this.store.event(id, {
              type: 'finished',
              status: done.status,
              round: done.rounds || 0,
              ...(providerFailure ? { providerFailure } : {}),
              ...(providerFinishReason ? { providerFinishReason } : {}),
              ...(budgetReservation ? { budgetReservation } : {}),
              ...(safeBudgetStop(done.budgetStop) && done.status === 'BUDGET' ? { budgetStop: safeBudgetStop(done.budgetStop) } : {}),
              ...(done.status === 'BUDGET' && done.budgetStop?.cap === 'turns' && sizing
                ? { turnSizingSource: sizing.initialTurnsSource ?? sizing.turnsSource }
                : {}),
              // The failing call also sits in the non-progress tail of the log.
              ...(done.status === 'FAILED' ? failureView(done) : {}),
            });
            if (prePublish.status === 'FINALIZING')
              await this.store.update(id, { status: done.status, finishedAt: done.finishedAt, finalizedAt: done.finalizedAt });
          } catch (publicationError) {
            // A report/event failure must never strand a wait caller in FINALIZING.
            const error = `finalization publication failed: ${publicationError.message || publicationError}`;
            try {
              if (terminalCleanupComplete) {
                await this.store.update(id, { ...this.#terminalStamp('FAILED'), finalStatus: 'FAILED', error });
              } else {
                await this.#finishOwnedTerminal(await this.store.get(id), 'FAILED', { error });
                terminalCleanupComplete = true;
              }
            } catch {}
            done = { status: 'FAILED', error };
          }
          if (done.status === 'REPAIR_QUEUED' && !done.autoRepairScheduled) {
            await this.store.update(id, { autoRepairScheduled: true });
            // Start the next round before resolving the current worker task.
            // A detached CLI worker awaits that task; a microtask-only handoff
            // leaves a real exit gap where the child can disappear at
            // REPAIR_QUEUED.
            await (async () => {
              let leaseOwnerNonce = ownerNonce;
              try {
                const cancelledBeforeRepair = await this.store.cancelRequested?.(id);
                if (controller.signal.aborted || cancelledBeforeRepair) {
                  await this.#finishOwnedTerminal(await this.store.get(id), 'CANCELLED');
                  return;
                }
                // The retained lease stays valid across the repair and the next round
                // installs its own heartbeat. Stop this round's beat and drain any
                // in-flight write: runnerHeartbeatAt is part of the recovery identity,
                // so it must not change between the read and the conditional re-queue.
                if (heartbeat) clearInterval(heartbeat);
                await Promise.allSettled([...beats]);
                const current = await this.store.get(id);
                const cancelledBeforeQueue = await this.store.cancelRequested?.(id);
                if (controller.signal.aborted || cancelledBeforeQueue) {
                  await this.#finishOwnedTerminal(current, 'CANCELLED');
                  return;
                }
                if (current.status !== 'REPAIR_QUEUED') {
                  try {
                    await this.leases.release?.(id, { ownerNonce: leaseOwnerNonce });
                  } catch {}
                  if (final(current.status)) await this.cleanupWorkspace(current.id);
                  return;
                }
                // Retain the current authenticated lease across automatic repair;
                // releasing here creates a cross-process conflict window.
                leaseOwnerNonce = current.leaseOwnerNonce || ownerNonce;
                // This marker suppresses duplicate scheduling for the completed
                // round only. Clear it before the next round so another failed
                // verifier can consume the remaining authorized repair budget.
                // The round being replaced keeps its verifier result and tree id
                // here: ROUND_SCOPED_VERIFIER_STATE clears the live copies just
                // below, and a report or a late apply must still be able to show
                // what round N verified and prove the diff did not move after it.
                const repairRound = current.rounds || 0;
                const repairBase =
                  validGitObjectId(current.workspaceAfter) && current.patchRound === repairRound
                    ? {
                        round: repairRound,
                        auto: true,
                        workspaceAfter: current.workspaceAfter,
                        patchRound: current.patchRound,
                        verify: current.verify,
                        ...(current.verifyEnvironment ? { verifyEnvironment: current.verifyEnvironment } : {}),
                      }
                    : undefined;
                const requeue = {
                  status: 'QUEUED',
                  rounds: (current.rounds || 0) + 1,
                  finishedAt: undefined,
                  leaseOwnerNonce,
                  handoffState: 'LOCAL',
                  autoRepairScheduled: false,
                  providerFinishReason: undefined,
                  budgetReservation: undefined,
                  budgetOutlook: undefined,
                  outputCap: undefined,
                  roundQueue: this.#roundQueue(this.#nowMs()),
                  activity: undefined,
                  repairBase,
                  ...ROUND_SCOPED_VERIFIER_STATE,
                  ...ROUND_SCOPED_ERROR_STATE,
                };
                const queued = await this.#updateIfCurrent(current, requeue);
                if (!queued) return;
                const cancelledAfterQueue = await this.store.cancelRequested?.(id);
                if (controller.signal.aborted || cancelledAfterQueue) {
                  await this.#finishOwnedTerminal(await this.store.get(id), 'CANCELLED');
                  return;
                }
                // A baseline-diff failure names only the new failures: the
                // snapshot's own failures are never repair targets.
                const verifierText =
                  repairDefectText(done.verify, MAX_REPAIR_ITEM - 32) ?? verifierOutputExcerpt(done.verify?.result, MAX_REPAIR_ITEM - 32);
                // Install the replacement only after this task deliberately
                // relinquishes its map entry. The conditional unregister
                // below cannot delete that replacement when this task exits.
                unregister();
                this._launch(id, 'repair', [`Verifier failed:\n${verifierText}`], queued);
              } catch (error) {
                await this.#finishOwnedTerminal(await this.store.get(id), 'FAILED', {
                  error: `automatic repair could not start: ${error.message || error}`,
                });
              } finally {
                if (heartbeat) clearInterval(heartbeat);
              }
            })();
          } else {
            if (heartbeat) clearInterval(heartbeat);
            if (!terminalCleanupComplete) {
              try {
                await this.leases.release?.(id, { ownerNonce });
              } catch {}
              await this.cleanupWorkspace(done.id);
            }
          }
          unregister();
        }
      } catch (initialError) {
        // A failure before the conditional launch claim carries no cleanup
        // authority. In particular, a delayed resume may have lost to
        // recovery while reading a marker or persisted record; releasing or
        // finalizing from this path would interfere with that winner.
        if (!launchClaimed) {
          // A lost claim is expected and stays silent. A deterministic failure
          // before the claim (a persisted field that no longer validates, a
          // store error) is different: nobody else will ever claim that
          // record, so it would sit QUEUED forever with no error. Finish it
          // only through the same conditional identity check the claim uses,
          // so a record another lifecycle has taken over is never touched.
          await this.#failUnclaimedLaunch(id, expectedJob, initialError).catch(() => {});
          unregister();
          return;
        }
        if (heartbeat) clearInterval(heartbeat);
        if (cancellationWatch) clearInterval(cancellationWatch);
        let releaseNonce = ownerNonce;
        try {
          const current = await this.store.get(id);
          releaseNonce ||= current.leaseOwnerNonce;
          const aborted = controller.signal.aborted;
          const status = aborted ? abortStatus() : 'FAILED';
          await this.store.update(id, {
            status: 'FINALIZING',
            finalStatus: status,
            activity: undefined,
            ...(status === 'CANCELLED'
              ? {}
              : {
                  error: aborted
                    ? 'job wall-clock limit (timeoutMinutes) exceeded'
                    : `worker initialization failed: ${initialError.message || initialError}`,
                }),
          });
        } catch {
        } finally {
          try {
            await this.leases.release?.(id, { ownerNonce: releaseNonce });
          } catch {}
        }
        if (job?.id) await this.cleanupWorkspace(job.id);
        try {
          const pending = await this.store.get(id);
          if (pending.status === 'FINALIZING') await this.store.update(id, this.#terminalStamp(pending.finalStatus));
        } catch {}
        unregister();
      }
    })();
    this.running.set(id, task);
    // However the task ends, it no longer owns the round.
    task.then(unregister, unregister);
    return task;
  }
  /** The sandbox every verifier run of a job receives; the baseline-diff run of the untouched snapshot reuses it with its own worktree. */
  /**
   * Rewrite the plugin content-version manifests in the job's worktree, before
   * the pre-verifier snapshot, when the job owns both (in its ownedPaths, or
   * added by impliedPluginManifests) and changed a plugin artifact. The
   * repository's own script runs through the verifier Runner, under the same
   * sandbox and write scope as the testCommand, so it can touch nothing the
   * job could not. Advisory: any failure leaves the worktree to the verifier,
   * which then reports the stale version exactly as before.
   */
  async #refreshPluginVersion(job, workspace) {
    const workspacePath = workspace.path;
    if (
      job.mode === 'report' ||
      !workspacePath ||
      !job.testCommand ||
      job.sandboxMode === 'policy-only' ||
      typeof this.runner?.verify !== 'function' ||
      !PLUGIN_MANIFESTS.every((path) => matchesAny(path, job.ownedPaths || [])) ||
      !existsSync(join(workspacePath, PLUGIN_VERSION_SCRIPT)) ||
      !(await this.#changedPluginArtifact(job, workspace))
    )
      return job;
    let refresh;
    try {
      const run = await this.runner.verify(`node ${PLUGIN_VERSION_SCRIPT}`, {
        ...(await this.#verifierOptions(job, workspacePath)),
        timeoutSec: PLUGIN_VERSION_TIMEOUT_SEC,
        requireSandbox: true,
      });
      const stdout = String(run?.result?.stdout ?? '');
      const passed = run?.verdict === 'PASS' && verifierUsedMacosSandbox(run);
      refresh = passed
        ? { status: /^updated /m.test(stdout) ? 'updated' : 'current' }
        : { status: 'failed', ...(Number.isInteger(run?.result?.code) ? { exitCode: run.result.code } : {}) };
    } catch {
      refresh = { status: 'failed' };
    }
    await this.store.event(job.id, { type: 'plugin-version-refresh', ...refresh }).catch(() => {});
    return this.store.update(job.id, { pluginVersionRefresh: { ...refresh, round: job.rounds || 0 } });
  }
  /** Whether the worktree's diff so far touches the plugin; unknown counts as yes, since the refresh is idempotent. */
  async #changedPluginArtifact(job, workspace) {
    try {
      const tree = await workspace.snapshot({ pin: false });
      return diffTreeFiles(job.repoPath, job.before, tree).some((file) => file.path.startsWith('plugins/offload/'));
    } catch {
      return true;
    }
  }
  async #verifierOptions(job, executionPath) {
    return {
      cwd: executionPath,
      gitDir: await this.#gitDir(executionPath),
      signal: this.controllers.get(job.id)?.signal,
      allowNetwork: !!job.allowNetwork,
      allowLoopback: job.verifierLoopback === true,
      denyRead: job.denyRead || [],
      writablePaths: writeScope(job).map((p) => join(executionPath, p)),
      // A verifier of an isolated job can only traverse the authenticated
      // server-created worktree parent. It never receives this extra read
      // capability for a primary/non-isolated checkout, and it has no write
      // permission outside its declared scope.
      // The only additional read root is the primary's own node_modules, when
      // the server linked it beside this worktree at creation (see
      // isolatedDependencyReadPaths); it is never writable.
      ...(this.isolated && job.workspacePath
        ? { readablePaths: [dirname(executionPath), ...isolatedDependencyReadPaths(executionPath, job.repoPath)] }
        : {}),
      // A declared interpreter/virtualenv (verifierInterpreter): read and exec
      // only, for the verifier alone; never the worker's own run_command.
      ...interpreterPathsOption(job),
      // A declared Xcode developer dir (verifierDeveloperDir): likewise.
      ...developerDirOption(job),
      // Verifier-only: lets tools such as pytest stat() the worktree .git pointer (never read or write it).
      allowGitPointerMetadata: true,
      allowRootMetadata: true,
      requireSandbox: job.requireSandbox === true,
    };
  }
  /** Failure-name roots for one worktree: both the lexical and the physical spelling. */
  #collectorRoots(path) {
    const roots = [path];
    try {
      roots.push((realpathSync.native || realpathSync)(path));
    } catch {}
    return roots;
  }
  /** Reduce one verifier run (and what its streaming collector saw) to the comparison's input. */
  #parsedRun(verify, collector, { testOutput } = {}) {
    const result = verify?.result || {};
    let truncated = false;
    // An injected runner never streams; fall back to its retained text. That
    // text is a head+tail excerpt when large, so a cut makes the parse unusable.
    if (!collector.received()) {
      collector.push(String(result.stdout ?? ''), 'stdout');
      collector.push(String(result.stderr ?? ''), 'stderr');
      truncated = outputWasTruncated(result.stdout) || outputWasTruncated(result.stderr);
    }
    const builtin = collector.finish();
    // A runner the builtin parsers do not know is read with the repository's
    // literal testOutput templates, when it defines them.
    const custom =
      testOutput && builtin.format === 'none'
        ? customParsedRun([result.stdout, result.stderr].filter((part) => typeof part === 'string' && part).join('\n'), testOutput)
        : undefined;
    return {
      code: result.code,
      signal: result.signal || undefined,
      timedOut: result.timedOut === true,
      cancelled: result.cancelled === true,
      sandboxed: verifierUsedMacosSandbox(verify),
      truncated: custom ? truncated || outputWasTruncated(result.stdout) || outputWasTruncated(result.stderr) : truncated,
      parsed: custom ? { ...custom, failureLines: builtin.failureLines, bytes: builtin.bytes } : builtin,
    };
  }
  /** Templates a custom runner's JS source suggests when the repository sets no testOutput; undefined on any doubt. */
  #runnerSourceSuggestion(repoPath, runner) {
    try {
      const loaded = this.config.loaded || loadConfig({ configPath: this.config.configPath, repoPath });
      if (loaded.repoConfig?.testOutput) return undefined;
    } catch {
      // An unreadable config counts as no testOutput.
    }
    try {
      const root = realpathSync.native ? realpathSync.native(repoPath) : realpathSync(repoPath);
      const file = realpathSync.native ? realpathSync.native(join(repoPath, runner)) : realpathSync(join(repoPath, runner));
      const rel = relative(root, file);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > 512 * 1024) return undefined;
      const suggested = suggestTestOutputFromSource(readFileSync(file, 'utf8'));
      return cleanTestOutputSuggestion(suggested);
    } catch {
      return undefined;
    }
  }
  /** The applied runner-source templates a baseline-diff start recorded on the job, if any. */
  #appliedTestOutput(job) {
    const suggestion = job?.verifierPreflight?.testOutputSuggestion;
    if (suggestion?.applied === true && job.verifierMode === 'baseline-diff') {
      const cleaned = cleanTestOutputSuggestion(suggestion);
      if (cleaned) return { failureLine: cleaned.failureLine, summaryLine: cleaned.summaryLine };
    }
    return undefined;
  }
  /** Repository templates, else the applied inferred ones. */
  #effectiveTestOutput(job) {
    return this.#repoTestOutput(job) ?? this.#appliedTestOutput(job);
  }
  /** Whether a baseline-diff start for this custom runner is certain to be unparseable: readable, unowned, no format evidence. */
  #runnerFormatEvidence(repoPath, preflight, ownedPaths = []) {
    const none = { refuse: false };
    try {
      const root = realpathSync.native ? realpathSync.native(repoPath) : realpathSync(repoPath);
      const runner = preflight.customRunner;
      if (matchesAny(runner, ownedPaths)) return none;
      const formats = /node:test|--test\b|TAP version|\bnot ok\b|\bjest\b|\bvitest\b|\bpytest\b|go test|cargo test/;
      const files = [runner, ...(Array.isArray(preflight.resolvedFiles) ? preflight.resolvedFiles.slice(0, 40) : [])];
      let readable = false;
      for (const [index, name] of files.entries()) {
        try {
          const file = realpathSync.native ? realpathSync.native(join(repoPath, name)) : realpathSync(join(repoPath, name));
          const rel = relative(root, file);
          if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
          const stat = statSync(file);
          if (!stat.isFile() || stat.size > 512 * 1024) continue;
          if (index === 0) readable = true;
          if (formats.test(readFileSync(file, 'utf8'))) return none;
        } catch {
          // An unreadable scanned file gives no evidence either way.
        }
      }
      return { refuse: readable };
    } catch {
      return none;
    }
  }
  /** The repository's `.offload.json` testOutput templates, read like Core's applyThenVerify does; undefined when none or unreadable. */
  #repoTestOutput(job) {
    try {
      const loaded = this.config.loaded || loadConfig({ configPath: this.config.configPath, repoPath: job.repoPath });
      const testOutput = loaded.repoConfig?.testOutput;
      return testOutput && typeof testOutput === 'object' ? testOutput : undefined;
    } catch {
      return undefined;
    }
  }
  /**
   * Run the testCommand once on a pristine copy of the snapshot this job began
   * from (`job.before`, dirty primary state included). `job.before` never
   * changes across repair rounds, so one run serves the whole job. A baseline
   * that cannot be obtained is reported as unavailable, never as a pass.
   */
  async #baselineRun(job, { timeoutSec, testOutput }) {
    const key = [
      job.id,
      job.before,
      job.testCommand,
      timeoutSec,
      testOutput ? JSON.stringify([testOutput.failureLine, testOutput.summaryLine]) : '',
    ].join('\0');
    const cached = this.baselineRuns.get(key);
    if (cached) return { ...cached, cached: true };
    const unavailable = (cancelled = false) => ({
      run: { code: null, cancelled, timedOut: false, sandboxed: false },
      durationMs: 0,
      cached: false,
    });
    const signal = this.controllers.get(job.id)?.signal;
    if (signal?.aborted) return unavailable(true);
    let workspace;
    try {
      workspace = await this.config.isolation.create({ repoPath: job.repoPath, baselineTree: job.before });
      if (!workspace?.path || typeof workspace.path !== 'string') throw new Error('could not create a baseline workspace');
    } catch {
      return unavailable();
    }
    let outcome;
    try {
      // Record the copy before running anything in it, so a crash leaves a
      // path recovery cleanup can find.
      await this.store.update(job.id, { verifyBaselineWorkspacePath: workspace.path });
      await this.#verifyPhase(job.id, { phase: 'baseline', status: 'started' });
      const collector = createFailureCollector({
        roots: this.#collectorRoots(workspace.path),
        stopsEarly: commandStopsEarly(job.testCommand),
      });
      const verify = await this.runner.verify(job.testCommand, {
        ...(await this.#verifierOptions(job, workspace.path)),
        timeoutSec,
        onOutput: collector.push,
      });
      const run = this.#parsedRun(verify, collector, { testOutput: testOutput ?? this.#effectiveTestOutput(job) });
      const environment =
        verify.verdict !== 'PASS' && run.sandboxed
          ? classifyVerifierEnvironment(verify, { workspacePath: workspace.path, writeScope: writeScope(job) })
          : null;
      outcome = { run, environment, durationMs: Number.isFinite(verify?.result?.durationMs) ? verify.result.durationMs : 0, cached: false };
    } catch {
      outcome = unavailable(signal?.aborted === true);
    } finally {
      let removed = false;
      try {
        if (typeof workspace.cleanup === 'function') removed = workspaceCleanupSucceeded(await workspace.cleanup());
      } catch {
        // The persisted path stays so the job's own cleanup retries it.
      }
      if (removed) await this.store.update(job.id, { verifyBaselineWorkspacePath: undefined }).catch(() => {});
      else await this.#verifyPhase(job.id, { phase: 'baseline', status: 'cleanup-failed' });
    }
    // Only a run that finished under the sandbox can stand for the snapshot.
    if (outcome.run.sandboxed && !outcome.run.timedOut && !outcome.run.cancelled && outcome.run.code != null) {
      this.baselineRuns.set(key, outcome);
      while (this.baselineRuns.size > MAX_BASELINE_CACHE) this.baselineRuns.delete(this.baselineRuns.keys().next().value);
    }
    return outcome;
  }
  /** Runs that finished in a small fraction of this command's expected time (advisory only). */
  async #durationWarnings(job, verify, baselineRun) {
    const minFraction = job.verifierDuration?.minFraction ?? DEFAULT_MIN_DURATION_FRACTION;
    if (!(minFraction > 0)) return [];
    const finished = (result) => result && !result.timedOut && !result.cancelled && Number.isFinite(result.durationMs);
    const runs = [];
    if (finished(verify.result)) runs.push({ run: 'result', durationMs: verify.result.durationMs });
    const snapshotRan = baselineRun?.run?.code != null && !baselineRun.run.timedOut && !baselineRun.run.cancelled;
    if (snapshotRan) runs.push({ run: 'snapshot', durationMs: baselineRun.durationMs });
    if (!runs.length) return [];
    const expectations = snapshotRan ? [{ source: 'snapshot', ms: baselineRun.durationMs }] : [];
    try {
      // Advisory only, so the unauthenticated operational listing is enough.
      const { list } = this.#operational();
      const jobs = typeof list === 'function' ? await list({ limit: Number.MAX_SAFE_INTEGER }) : [];
      const history = expectedVerifierMs(jobs, { repoPath: job.repoPath, testCommand: job.testCommand, excludeId: job.id });
      if (history) expectations.push({ source: 'history', ms: history });
    } catch {}
    return verifierDurationWarnings(runs, expectations, minFraction);
  }
  async #verifyPhase(id, event) {
    try {
      await this.store.event(id, { type: 'verify-phase', ...event });
    } catch {}
  }
  /** Whether the live worktree already holds an in-scope (owned) change this round; false when that cannot be told. */
  async #roundHasScopedChanges(job, workspace) {
    try {
      const { files } = workspace.changes(await workspace.snapshot({ pin: false }));
      return (files || []).some(
        (file) => typeof file?.path === 'string' && !file.path.includes('\\') && matchesAny(file.path, job.ownedPaths || []),
      );
    } catch {
      return false;
    }
  }
  /** Repo-relative paths the worker changed so far; undefined when they cannot be known exactly. */
  #changedPaths(job) {
    try {
      if (job.workspacePath && validGitObjectId(job.before) && validGitObjectId(job.workerAfter))
        return diffTreeFiles(job.repoPath, job.before, job.workerAfter).map((file) => file.path);
    } catch {}
    return undefined;
  }
  /**
   * Names of the tests the worker's change touched, read from the real
   * before -> workerAfter trees. Undefined when they cannot be known exactly
   * (no trees, unreadable test-like files, too many files): a caller must then
   * assume a failing test may be one of them.
   */
  #changedTestNames(job) {
    try {
      if (!job.workspacePath || !validGitObjectId(job.before) || !validGitObjectId(job.workerAfter)) return undefined;
      const entries = diffTreeFiles(job.repoPath, job.before, job.workerAfter);
      if (entries.length > MAX_CHANGED_TEST_FILES) return undefined;
      const files = [];
      for (const entry of entries) {
        if (entry.status === 'D' || !safeRevertPath(entry.path)) continue;
        // Only files whose tests this reads need their text and hunks.
        if (!/\.(?:[cm]?[jt]s|[jt]sx|py)$/i.test(entry.path)) {
          files.push({ path: entry.path, text: '', changedLines: new Set([1]) });
          continue;
        }
        const spec = `:(top,literal)${entry.path}`;
        const diff = git(job.repoPath, [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '-U0',
          job.before,
          job.workerAfter,
          '--',
          spec,
        ]);
        const text = snapshotGit(job.repoPath, ['show', `${job.workerAfter}:${entry.path}`]);
        files.push({ path: entry.path, text, changedLines: changedLinesFromDiff(diff) });
      }
      const { names, unsupported } = changedTestNames({ files });
      return unsupported.length ? undefined : names;
    } catch {
      return undefined;
    }
  }
  async _verify(job, { diagnosticOnly = false, recoverRetained = false, promoteOnPass = false, budgetStop = false } = {}) {
    // Progress callbacks can durably advance a safety lifecycle while the
    // worker is running.  The object supplied by the caller predates those
    // callbacks, so verification must use the authenticated current record
    // rather than accidentally queueing another worker round from stale
    // state.
    job = this.validatePersisted(await this.store.get(job.id));
    if (!job.testCommand) return this.store.update(job.id, { status: 'FINALIZING', finalStatus: 'DONE_UNVERIFIED' });
    const executionPath = job.workspacePath || job.repoPath;
    const baselineMode = job.verifierMode === 'baseline-diff' && this.isolated && !!job.workspacePath;
    const timeoutSec = job.verifierTimeoutSec ?? (baselineMode ? BASELINE_VERIFIER_TIMEOUT_SEC : undefined);
    const resultCollector = baselineMode
      ? createFailureCollector({ roots: this.#collectorRoots(executionPath), stopsEarly: commandStopsEarly(job.testCommand) })
      : undefined;
    // This is intentionally separate from timing: retrospectives need to
    // distinguish a verifier that ran late from rounds that stopped before
    // verification was ever reached.
    await this.#verifyPhase(job.id, { phase: 'result', status: 'started', round: job.rounds || 0 });
    let verify = await this.runner.verify(job.testCommand, {
      ...(await this.#verifierOptions(job, executionPath)),
      // Left out entirely in the standard mode so its behavior is unchanged.
      ...(timeoutSec ? { timeoutSec } : {}),
      ...(resultCollector ? { onOutput: resultCollector.push } : {}),
    });
    const sandboxed = verifierUsedMacosSandbox(verify);
    // requireSandbox is an absolute caller/repository contract.  Defend it at
    // this boundary too so an injected or buggy Runner cannot claim PASS after
    // returning a policy-only (or no) execution result.
    const sandboxRequirementFailed = job.requireSandbox === true && !sandboxed;
    let baselineRun;
    let baselineDecision;
    let environmentDominatedBy;
    if (baselineMode) {
      const skipped = (reason) => ({ mode: 'baseline-diff', status: 'skipped', reason });
      const result = verify.result;
      // Only a real non-zero exit under the sandbox is worth a baseline run: a
      // pass needs none, and a timeout/cancel/unsandboxed run proves nothing.
      const reason =
        verify.verdict === 'PASS'
          ? 'result-passed'
          : result?.cancelled
            ? 'cancelled'
            : result?.timedOut
              ? 'result-timed-out'
              : sandboxRequirementFailed || !sandboxed
                ? 'sandbox-unavailable'
                : undefined;
      if (reason) verify = { ...verify, baseline: skipped(reason) };
      else {
        const resultRun = this.#parsedRun(verify, resultCollector, { testOutput: this.#effectiveTestOutput(job) });
        baselineRun = await this.#baselineRun(job, { timeoutSec });
        let decision = compareFailureRuns({ baseline: baselineRun.run, result: resultRun, changedFiles: this.#changedPaths(job) });
        // Identical sandbox denials in two implausibly fast runs are not
        // evidence about the change, however cleanly they compare.
        const dominated = environmentDominated(decision, {
          baseline: baselineRun.run,
          result: resultRun,
          baselineMs: baselineRun.durationMs,
          resultMs: verify.result?.durationMs,
          expectedMs: sizeExpectedMs(job.verifierPreflight?.commandBytes, job.verifierDuration?.msPerKiB ?? DEFAULT_EXPECTED_MS_PER_KIB),
          minFraction: job.verifierDuration?.minFraction ?? DEFAULT_MIN_DURATION_FRACTION,
        });
        if (dominated) {
          decision = dominated;
          const denied = resultRun.parsed.deniedFailures;
          const detailed = resultRun.parsed.detailedFailures;
          environmentDominatedBy = {
            kind: 'sandbox-dominated',
            detail: `${dominated.preexisting} identical failure(s) in the result and untouched-snapshot runs, ${denied} of ${detailed} with a sandbox denial as their error (spawn EPERM, Operation not permitted, unreadable .git), in runs far shorter than the ${Math.round(dominated.expectedMs / 100) / 10}s the tested files suggest`,
          };
        }
        baselineDecision = decision;
        const baseline = describeBaseline(decision, {
          baseline: baselineRun.run,
          result: resultRun,
          baselineMs: baselineRun.durationMs,
          resultMs: verify.result?.durationMs,
          cached: baselineRun.cached,
        });
        await this.#verifyPhase(job.id, {
          phase: 'compare',
          status: decision.status,
          newFailureCount: baseline.newFailureCount,
          ...(baseline.changedFailureCount ? { changedFailureCount: baseline.changedFailureCount } : {}),
          baselineMs: baselineRun.durationMs,
          resultMs: Number.isFinite(verify.result?.durationMs) ? verify.result.durationMs : 0,
        });
        // The result's real exit status stays in `verify.result.code`; only the
        // verdict reflects "no new failures", so a report cannot be mistaken for
        // a green suite.
        verify = { ...verify, ...(decision.pass ? { verdict: 'PASS' } : {}), baseline };
      }
    }
    const durationWarnings = await this.#durationWarnings(job, verify, baselineRun);
    if (durationWarnings.length) verify = { ...verify, durationWarnings };
    // A PASS that printed nothing may have run no test at all (a file that only
    // exports its tests runs nothing when executed directly): flag it, never
    // change the verdict.
    if (verify.verdict === 'PASS' && `${String(verify.result?.stdout ?? '')}${String(verify.result?.stderr ?? '')}`.trim() === '')
      verify = { ...verify, silentPass: true };
    // A policy-only verifier can report a verified result only after the
    // caller explicitly opted into it, but can never authorize another model
    // turn. Unknown/missing result.sandbox fails closed for repair as well.
    // A queued recovery has a deliberately constrained transcript; a consumed
    // recovery may already have issued a billable implementation-continuation
    // request. Neither state is safe to reopen automatically after
    // verification. A settled recovery has durably recorded its complete
    // response transaction and is ordinary resolved history.
    const cappedFinishRecoveryUnresolved = job.cappedFinishRecovery === 'queued' || job.cappedFinishRecovery === 'consumed';
    const budgetFinishRecoveryUnresolved = job.budgetFinishRecovery !== undefined;
    const finishRecoveryUnresolved = cappedFinishRecoveryUnresolved || budgetFinishRecoveryUnresolved;
    // An environmental failure (missing package/command, path the worker may
    // not write) cannot be repaired by another model turn: the worker has no
    // network, cannot install, and cannot write outside its scope. Never spend
    // a repair round or cumulative budget on it; keep the diff reviewable and
    // let the primary decide. Classification is advisory about *cause*, not a
    // judgement of the worker's code.
    let environment =
      environmentDominatedBy ??
      (verify.verdict !== 'PASS' && !sandboxRequirementFailed
        ? classifyVerifierEnvironment(verify, { workspacePath: job.workspacePath ? executionPath : undefined, writeScope: writeScope(job) })
        : null);
    // In the standard mode no snapshot run exists to compare against, and a
    // `spawn EPERM` line names no path, so the classifier never sees the one
    // incident this must catch: the sandbox refusing the suite's own fixtures.
    // A run whose failures are mostly denials, with no more passes than
    // failures and a corroboration that it never got to test the code, is an
    // environment failure: a repair round cannot change what the sandbox
    // denies. The more specific classification above always wins.
    if (!environment && !baselineMode && verify.verdict !== 'PASS' && sandboxed && !sandboxRequirementFailed) {
      try {
        const collector = createFailureCollector({
          roots: this.#collectorRoots(executionPath),
          stopsEarly: commandStopsEarly(job.testCommand),
        });
        const run = this.#parsedRun(verify, collector);
        environment =
          singleRunEnvironmentDominated(run, {
            durationMs: verify.result?.durationMs,
            expectedMs: sizeExpectedMs(job.verifierPreflight?.commandBytes, job.verifierDuration?.msPerKiB ?? DEFAULT_EXPECTED_MS_PER_KIB),
            minFraction: job.verifierDuration?.minFraction ?? DEFAULT_MIN_DURATION_FRACTION,
            fastRun: Array.isArray(verify.durationWarnings) && verify.durationWarnings.length > 0,
            preflightWarnings: job.verifierPreflight?.warnings,
          }) ?? null;
      } catch {
        // A parse failure proves nothing: leave the run to the ordinary paths.
        environment = null;
      }
    }
    // Failures in tests the job never touched that fail identically on the
    // untouched start snapshot are not the worker's to fix, however many other
    // tests pass: a repair round would only spend budget. The snapshot run is
    // made only when a repair would otherwise be queued and every failing test
    // is provably unchanged by the job; any doubt leaves the ordinary path.
    // The verdict stays FAIL: this is an environment verdict, never a pass.
    // A temp-dir-denied classification does not stop this check: when every
    // failure is unchanged and identical on the snapshot, that is the better answer.
    const tempDenied = environment?.kind === 'temp-dir-denied';
    if (
      (!environment || tempDenied) &&
      !baselineMode &&
      verify.verdict !== 'PASS' &&
      sandboxed &&
      !sandboxRequirementFailed &&
      !diagnosticOnly &&
      !recoverRetained &&
      !promoteOnPass &&
      !budgetStop &&
      !finishRecoveryUnresolved &&
      !continuationBlocker(job) &&
      this.isolated &&
      job.workspacePath &&
      (job.rounds || 0) < (job.maxRepairRounds ?? 2)
    ) {
      try {
        const collector = createFailureCollector({
          roots: this.#collectorRoots(executionPath),
          stopsEarly: commandStopsEarly(job.testCommand),
        });
        const repoTestOutput = this.#repoTestOutput(job);
        // With no repository testOutput, a run whose every failure is temp-dir-denied
        // is read with templates inferred from its own output, so the failures can
        // be named and compared with the snapshot's.
        let inferred;
        let resultRun;
        if (!repoTestOutput && tempDenied) {
          // Runner-source templates first: output-derived ones put error text and temp paths into names.
          const completeRun = (run) =>
            run.parsed?.format === 'repo-testOutput' &&
            run.parsed.complete === true &&
            run.parsed.distinct > 0 &&
            run.parsed.truncated !== true;
          let sourceTemplates;
          try {
            const recorded = job.verifierPreflight?.testOutputSuggestion;
            sourceTemplates =
              (recorded ? cleanTestOutputSuggestion(recorded) : undefined) ??
              (typeof job.verifierPreflight?.customRunner === 'string'
                ? this.#runnerSourceSuggestion(job.repoPath, job.verifierPreflight.customRunner)
                : undefined);
          } catch {
            sourceTemplates = undefined;
          }
          if (sourceTemplates?.failureLine && sourceTemplates?.summaryLine) {
            const candidate = this.#parsedRun(
              verify,
              createFailureCollector({
                roots: this.#collectorRoots(executionPath),
                stopsEarly: commandStopsEarly(job.testCommand),
              }),
              { testOutput: sourceTemplates },
            );
            if (completeRun(candidate)) {
              inferred = cleanTestOutputSuggestion(sourceTemplates) ?? {
                failureLine: sourceTemplates.failureLine,
                summaryLine: sourceTemplates.summaryLine,
              };
              resultRun = candidate;
            }
          }
          if (!inferred) {
            try {
              inferred = cleanTestOutputSuggestion(
                suggestTestOutput(
                  [verify.result?.stdout, verify.result?.stderr].filter((part) => typeof part === 'string' && part).join('\n'),
                ),
              );
            } catch {
              inferred = undefined;
            }
          }
        }
        resultRun ??= this.#parsedRun(verify, collector, { testOutput: repoTestOutput ?? inferred });
        // A builtin-parsed run ignores the templates: nothing was inferred then.
        if (inferred && resultRun.parsed?.format !== 'repo-testOutput') inferred = undefined;
        const parsed = resultRun.parsed;
        const usable =
          resultRun.sandboxed &&
          !resultRun.timedOut &&
          !resultRun.cancelled &&
          !resultRun.truncated &&
          !resultRun.signal &&
          typeof resultRun.code === 'number' &&
          resultRun.code !== 0 &&
          parsed.distinct > 0 &&
          parsed.complete === true &&
          parsed.truncated !== true &&
          parsed.stoppedEarly !== true &&
          (parsed.summaryFailed == null || parsed.summaryFailed <= parsed.total);
        const changedTests = usable ? this.#changedTestNames(job) : undefined;
        const failing = usable ? [...parsed.failures.keys()] : [];
        if (changedTests && !failing.some((name) => failingTestChanged(name, changedTests))) {
          const snapshotRun = await this.#baselineRun(job, { timeoutSec: job.verifierTimeoutSec, testOutput: inferred });
          const decision = compareFailureRuns({ baseline: snapshotRun.run, result: resultRun, changedFiles: this.#changedPaths(job) });
          if (
            decision.status === 'compared' &&
            decision.pass &&
            !decision.regression &&
            !decision.newFailures?.length &&
            !decision.changedFailures?.length
          ) {
            const baseline = describeBaseline(decision, {
              baseline: snapshotRun.run,
              result: resultRun,
              baselineMs: snapshotRun.durationMs,
              resultMs: verify.result?.durationMs,
              cached: snapshotRun.cached,
            });
            verify = { ...verify, baseline };
            const shown = failing.slice(0, 3).map((name) => (name.length > 60 ? `${name.slice(0, 59)}…` : name));
            const fixed = Number.isSafeInteger(decision.fixed) && decision.fixed > 0 ? decision.fixed : 0;
            const snapshotFailures = Number.isSafeInteger(baseline?.baseline?.failures) ? baseline.baseline.failures : undefined;
            const fixedNote =
              fixed > 0 && snapshotFailures !== undefined
                ? `; this job fixed ${fixed} of the ${snapshotFailures} failure(s) the untouched start snapshot had and added none`
                : '';
            // Names applyThenVerifyTolerate can read back, only from a run it can parse.
            const tolerate =
              parsed.format && parsed.format !== 'none'
                ? failing.slice(0, 20).map((name) => (name.length > 200 ? name.slice(0, 200) : name))
                : [];
            environment = {
              kind: 'preexisting-unchanged',
              ...(tempDenied ? { cause: 'temp-dir-denied' } : {}),
              failingTests: failing.slice(0, 64),
              failingCount: failing.length,
              detail: `${failing.length} failing test(s), none changed by this job, fail identically on the untouched start snapshot (${shown.join('; ')}${failing.length > shown.length ? '; …' : ''}); a repair round cannot fix them: check them in the primary checkout${fixedNote}${tempDenied ? '; their failures are temp-dir-denied (hard-coded system temp path)' : ''}${inferred ? '; failure names were inferred from the runner output (no .offload.json testOutput)' : ''}`,
              ...(fixedNote ? { fixed, snapshotFailures } : {}),
              ...(tolerate.length ? { tolerate } : {}),
              ...(inferred ? { testOutputInferred: true, testOutputSuggestion: inferred } : {}),
            };
          }
        }
      } catch {
        // Any doubt leaves the run to the ordinary repair path.
      }
    }
    // The same environmental noise in the untouched snapshot is not what made
    // the new failures: the worker can still fix those.
    const baselineEnvironment = baselineRun?.environment;
    if (
      environment &&
      baselineEnvironment?.kind === environment.kind &&
      baselineEnvironment.specifier === environment.specifier &&
      baselineDecision?.status === 'compared' &&
      (baselineDecision.newFailures?.length || baselineDecision.changedFailures?.length)
    )
      environment = null;
    let environmentObservation;
    if (environment) {
      const scan = preflightVerifier({ repoPath: executionPath, testCommand: job.testCommand, denyRead: job.denyRead });
      const { failingTests, ...plainEnvironment } = environment;
      environment = { ...plainEnvironment, files: verifierFailureFiles(verify, scan?.resolvedFiles) };
      environment = narrowedEnvironment(environment, {
        failing: failingTests,
        repoPath: executionPath,
        testCommand: job.testCommand,
        denyRead: job.denyRead,
        resolvedFiles: scan?.resolvedFiles,
      });
      // A custom runner with no repository testOutput cannot be named by
      // applyThenVerifyTolerate or the pre-existing comparison: suggest templates.
      if (!this.#repoTestOutput(job)) {
        try {
          const suggestCollector = createFailureCollector({
            roots: this.#collectorRoots(executionPath),
            stopsEarly: commandStopsEarly(job.testCommand),
          });
          const unparsed = this.#parsedRun(verify, suggestCollector);
          const suggested =
            unparsed.parsed.format === 'none'
              ? suggestTestOutput(
                  [verify.result?.stdout, verify.result?.stderr].filter((part) => typeof part === 'string' && part).join('\n'),
                )
              : undefined;
          const cleaned = cleanTestOutputSuggestion(suggested);
          if (cleaned && !environment.testOutputSuggestion) environment = { ...environment, testOutputSuggestion: cleaned };
        } catch {
          // A suggestion is advisory: any doubt leaves the environment as classified.
        }
      }
      environmentObservation = { ...safeVerifyEnvironment(environment), observedAt: this.now().toISOString() };
    }
    // A baseline that could not prove "no new failures" is a failure that no
    // repair round can address; ending here spends no further worker budget.
    const baselineInconclusive = verify.baseline?.status === 'inconclusive';
    // A failure only the primary can fix (the paths are outside the job's
    // scope) ends the job here: a repair round would spend budget to fail the
    // same way. Computed only when a repair would otherwise be queued.
    const repairable =
      !diagnosticOnly &&
      !recoverRetained &&
      !promoteOnPass &&
      !budgetStop &&
      !continuationBlocker(job) &&
      verify.verdict !== 'PASS' &&
      !environment &&
      !sandboxRequirementFailed &&
      !finishRecoveryUnresolved &&
      job.assertionRepair?.round !== (job.rounds || 0) &&
      !baselineInconclusive &&
      sandboxed &&
      (job.rounds || 0) < (job.maxRepairRounds ?? 2);
    let repairSkipped;
    if (repairable) {
      try {
        repairSkipped = repairOutsideScope({
          verify,
          scope: writeScope(job),
          changed: this.#changedPaths(job),
          roots: [job.workspacePath, job.repoPath].filter(Boolean),
        });
      } catch {
        repairSkipped = undefined;
      }
    }
    const canRepair = repairable && !repairSkipped;
    const status = sandboxRequirementFailed
      ? 'VERIFY_FAILED'
      : verify.verdict === 'PASS'
        ? 'DONE_VERIFIED'
        : environment
          ? 'VERIFY_ENV_FAILED'
          : canRepair
            ? 'REPAIR_QUEUED'
            : 'VERIFY_FAILED';
    const promoted = promoteOnPass && status === 'DONE_VERIFIED';
    // A malformed-JSON stop whose verifier did not pass stays the diagnostic FAILED it was.
    const diagnosticFailure = diagnosticOnly || (promoteOnPass && !promoted);
    return this.store.update(job.id, {
      status: 'FINALIZING',
      // A cap stop keeps its BUDGET status: the verifier result is evidence for
      // the primary (and for continue/apply), never a verdict that ends the job.
      finalStatus: budgetStop ? 'BUDGET' : diagnosticFailure ? 'FAILED' : status,
      verify,
      ...(repairSkipped ? { repairSkipped: safeRepairSkipped(repairSkipped) } : {}),
      ...(recoverRetained ? { error: undefined } : {}),
      ...(promoted
        ? promoteOnPass === 'malformed-tool-json'
          ? {
              error: undefined,
              malformedToolFinish: true,
              concerns: [...(Array.isArray(job.concerns) ? job.concerns : []), MALFORMED_TOOL_FINISH_CONCERN].slice(-100),
            }
          : {
              // The stop is resolved: its failure kind and call no longer describe the job.
              error: undefined,
              failureKind: undefined,
              toolFailure: undefined,
              verifiedWithoutFinish: promoteOnPass,
              concerns: [...(Array.isArray(job.concerns) ? job.concerns : []), VERIFIED_WITHOUT_FINISH_CONCERNS[promoteOnPass]].slice(-100),
            }
        : {}),
      // Always written: a later verification must not inherit an earlier round's classification.
      verifyEnvironment: environment || undefined,
      ...(environmentObservation
        ? { verifyEnvironmentHistory: [...(job.verifyEnvironmentHistory || []), environmentObservation].slice(-16) }
        : {}),
      ...(!diagnosticFailure && !budgetStop && finishRecoveryUnresolved && verify.verdict !== 'PASS'
        ? {
            error: cappedFinishRecoveryUnresolved
              ? 'automatic repair suppressed: unresolved capped implementation recovery; start a fresh job'
              : 'automatic repair suppressed: unresolved budget finish recovery; start a fresh job',
          }
        : {}),
    });
  }
  public(job, { detail = 'compact' } = {}) {
    return {
      jobId: job.id,
      repo: job.repoPath,
      branch: job.branch,
      head: job.head,
      profile: job.profile,
      status: job.status,
      ...(job.mode === 'report'
        ? {
            mode: 'report',
            reportResult: {
              text: safeReportText(job.reportText) || safeReportString(job.summary, 1500) || '',
              concerns: safeReportList(job.concerns),
              testsRun: safeReportList(job.testsRun),
              inputs: Array.isArray(job.inputManifest) ? job.inputManifest.map(({ path, bytes }) => ({ path, bytes })) : [],
            },
          }
        : {}),
      ...publicReviewPacket(job, detail),
      ...(job.unsafePolicyOnlyVerifier === true ? { unsafePolicyOnlyVerifier: true } : {}),
      ...(job.verifierMode === 'baseline-diff' ? { verifierMode: 'baseline-diff' } : {}),
      ...(safeVerifyBaseline(job.verify?.baseline) ? { verifyBaseline: safeVerifyBaseline(job.verify.baseline) } : {}),
      ...(safeDurationWarnings(job.verify?.durationWarnings).length
        ? { verifyDurationWarnings: safeDurationWarnings(job.verify.durationWarnings) }
        : {}),
      // Readiness of the verifier's dependencies, visible at start so a
      // primary can cancel before spending budget on a testCommand that
      // imports a package the worktree cannot resolve.
      ...(job.mode !== 'report' ? publicVerifierDeps(job) : {}),
      ...(job.verifierPreflight
        ? { verifierPreflight: detail === 'full' ? job.verifierPreflight : compactVerifierPreflight(job.verifierPreflight) }
        : {}),
      ...(promptCacheSummary(job.usage) ? { promptCache: promptCacheSummary(job.usage) } : {}),
      ...(budgetWarning(job) ? { budgetWarning: budgetWarning(job) } : {}),
      ...(outputCapView(job) ? { outputCap: outputCapView(job) } : {}),
      ...(applyBlocker(job) ? { applyBlocker: applyBlocker(job) } : {}),
      ...(job.mode !== 'report' && scratchFiles(job) ? { scratchFiles: scratchFiles(job) } : {}),
      ...(['BUDGET', 'TIMEOUT', 'FAILED'].includes(job.status) && continuationBlocker(job, { forContinuation: true })
        ? { continuation: { resumable: false, reason: continuationBlocker(job, { forContinuation: true }) } }
        : queuedRecoveryResumable(job)
          ? { continuation: { resumable: true, queuedRecovery: true } }
          : {}),
      ...(job.mode !== 'report' ? publicVerifierInterpreter(job) : {}),
      ...(job.mode !== 'report' ? publicVerifierDeveloperDir(job) : {}),
      ...(safeVerifyEnvironment(job.verifyEnvironment) ? { verifyEnvironment: safeVerifyEnvironment(job.verifyEnvironment) } : {}),
      ...(safeRepairSkipped(job.repairSkipped) ? { repairSkipped: safeRepairSkipped(job.repairSkipped) } : {}),
      ...(job.appliedUnverified ? { appliedUnverified: true } : {}),
      ...(publicApplyVerify(job.applyVerify) ? { applyThenVerify: publicApplyVerify(job.applyVerify) } : {}),
      ...(job.mode !== 'report' && publicApplyFormat(job.applyFormat) ? { applyFormat: publicApplyFormat(job.applyFormat) } : {}),
      // Cleanup status is operationally significant once a job reaches a
      // terminal result. Expose only the bounded persisted diagnosis, never
      // the private workspace path, so remote CLI/MCP callers can distinguish
      // a retryable cleanup failure from an explicit manual-cleanup decision.
      ...(typeof job.workspaceCleanupError === 'string' && job.workspaceCleanupError
        ? { workspaceCleanupError: job.workspaceCleanupError }
        : {}),
      ...(job.workspaceCleanupRequired === true ? { workspaceCleanupRequired: true } : {}),
      ...(job.workspaceRetained === true ? { workspaceRetained: true } : {}),
      ...(job.creditFallback === true || recordedProviderStage(job) > 0 ? { creditFallback: true } : {}),
      ...(recordedProviderStage(job) > 0 ? { providerStage: recordedProviderStage(job) } : {}),
      ...(job.providerStartStage > 0 && safeCreditCooldown(job.creditCooldown)
        ? { creditCooldown: safeCreditCooldown(job.creditCooldown) }
        : {}),
      ...(publicRoutes(job) ? { routes: publicRoutes(job) } : {}),
      ...(safeProviderFailure(job.providerFailure) ? { providerFailure: safeProviderFailure(job.providerFailure) } : {}),
      ...(safeProviderFinishReason(job.providerFinishReason)
        ? { providerFinishReason: safeProviderFinishReason(job.providerFinishReason) }
        : {}),
      ...(safeBudgetReservation(job.budgetReservation) ? { budgetReservation: safeBudgetReservation(job.budgetReservation) } : {}),
      ...(safeBudgetSizing(job.budgetSizing) ? { budgetSizing: safeBudgetSizing(job.budgetSizing) } : {}),
      ...(safeBriefRedaction(job.briefRedaction) ? { briefRedaction: safeBriefRedaction(job.briefRedaction) } : {}),
      ...(safeImpliedOwnedPaths(job.impliedOwnedPaths).length ? { impliedOwnedPaths: safeImpliedOwnedPaths(job.impliedOwnedPaths) } : {}),
      ...(safePluginVersionRefresh(job.pluginVersionRefresh)
        ? { pluginVersionRefresh: safePluginVersionRefresh(job.pluginVersionRefresh) }
        : {}),
      ...(job.status === 'BUDGET' && safeBudgetStop(job.budgetStop) ? { budgetStop: safeBudgetStop(job.budgetStop) } : {}),
      ...(job.status === 'FAILED' ? failureView(job) : {}),
    };
  }
  async wait(id, { timeoutSec = 40, signal, detail = 'compact' } = {}) {
    assertDetail(detail);
    const rawTimeout = Number(timeoutSec);
    timeoutSec = Math.min(55, Math.max(0, Number.isFinite(rawTimeout) ? rawTimeout : 40));
    const stop = performance.now() + timeoutSec * 1000;
    let job = await this.#settleOrphanedWorker(await this.#settleOrphanedApplyVerify(await this.store.get(id)), {
      budgetMs: Math.max(2_000, stop - performance.now()),
    });
    // An applyThenVerify run holds a terminal job's status for as long as its
    // command runs (up to 15 minutes). That is progress, not completion, and
    // joining it would break this call's bounded-wait contract.
    const signatureOf = (value, cancelRequested = false) => {
      const stall = this.#applyInFlight(value) ? undefined : assessStall(value, this.#nowMs());
      return JSON.stringify([
        value.status,
        value.turns || 0,
        value.costUsd,
        value.recentActions || [],
        value.applyVerify?.phase,
        safeOutputCap(value.outputCap)?.turn ?? null,
        stall ? [stall.kind, stall.level] : null,
        cancelRequested,
      ]);
    };
    while ((!final(job.status) || this.#applyInFlight(job)) && performance.now() < stop && !signal?.aborted) {
      await new Promise((r) => setTimeout(r, Math.min(100, Math.max(0, stop - performance.now()))));
      job = await this.store.get(id);
    }
    if (signal?.aborted) throw new Error('request cancelled');
    job = await this.#settleOrphanedWorker(await this.#settleOrphanedApplyVerify(job), { budgetMs: 2_000 });
    const applying = this.#applyInFlight(job);
    // A local task keeps ownership through terminal publication and cleanup.
    // Do not expose its durable terminal status as fully complete while that
    // same task is still releasing its lease or cleaning its workspace:
    // callers commonly repair/read immediately after wait().
    if (!applying && final(job.status) && this.running.has(id)) {
      await this.running.get(id);
      job = await this.store.get(id);
    }
    if (final(job.status) && !applying) {
      this.lastWaitSignature.delete(id);
      const timing = detail === 'full' ? sanitizeTiming(job.timing) : undefined;
      return {
        ...this.public(job, { detail }),
        // Cumulative spend, as the job list reports it (null when unknown), so a
        // caller such as `offload wait --until-terminal` needs no report parsing.
        costUsd: costOf(job),
        report: await this.#interactiveReport(job, { detail }),
        done: true,
        ...(timing ? { timing } : {}),
      };
    }
    // A running round that has outlived its own limits. Its (kind, level) is part
    // of the change signature below: a new or worsened stall is returned once in
    // full, and the elapsed seconds that keep growing are deliberately not.
    const nowMs = this.#nowMs();
    const stall = applying ? undefined : assessStall(job, nowMs);
    const activity = applying ? undefined : sanitizeActivity(job.activity);
    const cancel = await this.#cancelState(job);
    const progress = {
      turns: job.turns || 0,
      usage: job.usage,
      costUsd: job.costUsd,
      recentActions: job.recentActions || [],
      status: job.status,
      ...(budgetWarning(job) ? { budgetWarning: budgetWarning(job) } : {}),
      ...(outputCapView(job) ? { outputCap: outputCapView(job) } : {}),
      ...(activity
        ? {
            phase: {
              kind: activity.phase,
              sinceSec: Math.max(0, Math.round((nowMs - Date.parse(activity.since)) / 1000)),
              ...(activity.turn !== undefined ? { turn: activity.turn } : {}),
              ...(activity.tool ? { tool: activity.tool } : {}),
            },
          }
        : {}),
      ...(stall ? { stall } : {}),
      ...(cancel || {}),
      ...(applying ? { applyThenVerify: publicApplyVerify(job.applyVerify) } : {}),
    };
    // A primary that polls a long job would otherwise pay input tokens for the
    // same progress payload every time. When nothing observable changed since
    // the last payload this process handed out for the job, say so in a few
    // tokens instead of repeating it. `detail: "full"` always repeats.
    const signature = signatureOf(job, !!cancel);
    if (detail !== 'full' && this.lastWaitSignature.get(id) === signature)
      return {
        jobId: job.id,
        status: job.status,
        ...(cancel || {}),
        done: false,
        unchanged: true,
        progress: {
          turns: progress.turns,
          costUsd: progress.costUsd,
          ...(stall ? { stalledSec: stall.sinceSec } : {}),
          ...(cancel ? { cancelRequested: true, cancelRequestedSec: cancel.cancelRequestedSec } : {}),
        },
      };
    this.lastWaitSignature.set(id, signature);
    return { ...this.public(job, { detail }), ...(cancel || {}), done: false, progress };
  }
  /**
   * An applyThenVerify run still owns this job. Liveness is the journal owner's
   * pid, so a run in this process and one in a peer process look the same, and
   * a dead one is left for recovery rather than waited on forever.
   */
  #applyInFlight(job) {
    if (job?.applyVerifyIntent !== true || !APPLY_VERIFY_PHASES.has(job.applyVerify?.phase)) return false;
    return Number.isInteger(job.runnerPid) && pidAlive(job.runnerPid) && !this.#orphanedApplyVerify(job);
  }
  /**
   * A journal this very process owns while no run of it is registered: the run
   * ended (a store failure while settling it) and left the journal behind. The
   * process's own pid is always alive, so liveness alone would call it a live
   * run forever; only a restart would clear it.
   */
  #orphanedApplyVerify(job) {
    return job?.applyVerifyIntent === true && job.runnerPid === process.pid && !this.controllers.has(job.id);
  }
  /**
   * A worker round this process claimed whose task is gone: it ended (a store
   * write failed during its own terminal publication, for example) without
   * publishing a terminal status. Its pid is alive because it is ours, so
   * ordinary crash recovery would wait for it forever while it keeps its scope.
   */
  #orphanedWorker(job) {
    // A queued round counts only once this process claimed it locally: a
    // parent-to-child handoff is the child's to run.
    const active =
      ['RUNNING', 'REPAIRING', 'WORKER_DONE', 'FINALIZING', 'REPAIR_QUEUED'].includes(job?.status) ||
      (job?.status === 'QUEUED' && job.handoffState === 'LOCAL');
    if (!active || job.runnerPid !== process.pid) return false;
    if (LOCAL_WORKER_TASKS.has(job.id) || this.running.has(job.id) || this.controllers.has(job.id)) return false;
    // An integration or revert journal is reconciled by recovery like a dead
    // owner's; an applyThenVerify journal has its own orphan path.
    if (job.applyVerifyIntent === true) return false;
    const last = Math.max(
      ...[job.updatedAt, job.runnerHeartbeatAt, job.activity?.lastEventAt].map((value) => Date.parse(value || '')).filter(Number.isFinite),
    );
    return Number.isFinite(last) && this.#nowMs() - last >= (this.config.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS);
  }
  /**
   * Finalize this process's own orphaned worker round through recovery of that
   * job alone, waiting at most `budgetMs` (a busy job lock must not hold up the
   * caller); recovery carries on in the background, once per job. Re-reads the job.
   */
  async #settleOrphanedWorker(job, { budgetMs = 5_000 } = {}) {
    if (!this.#orphanedWorker(job)) return job;
    let settling = this.orphanSettles.get(job.id);
    if (!settling) {
      settling = this.recover({ onlyIds: [job.id] })
        .catch(() => {})
        .finally(() => this.orphanSettles.delete(job.id));
      this.orphanSettles.set(job.id, settling);
    }
    await Promise.race([settling, new Promise((resolve) => setTimeout(resolve, Math.max(0, budgetMs)).unref?.())]);
    return this.store.get(job.id);
  }
  /** For a detached worker process: settle the job if its round here was orphaned. */
  async settleOrphan(id) {
    return this.#settleOrphanedWorker(await this.store.get(id));
  }
  /** A pending cancellation of a job that has not ended yet: when it was asked for. */
  async #cancelState(job) {
    if (final(job.status) && job.applyVerifyIntent !== true) return undefined;
    const at = await this.store.cancelRequestedAt?.(job.id).catch(() => null);
    if (!at) return undefined;
    return {
      cancelRequested: true,
      cancelRequestedAt: at,
      cancelRequestedSec: Math.max(0, Math.round((this.#nowMs() - Date.parse(at)) / 1000)),
    };
  }
  /** Settle this process's own orphaned applyThenVerify journal from the live tree, then re-read the job. */
  async #settleOrphanedApplyVerify(job, { callerRuns = false } = {}) {
    if (!this.#orphanedApplyVerify(job)) return job;
    // An apply call is registered as running while it makes this very check.
    await this.recover(callerRuns ? { ownerIds: [job.id] } : {});
    return this.validatePersisted(await this.store.get(job.id));
  }
  async list(options = {}) {
    return (await this.store.list(options)).map((job) => this.public(job));
  }
  /**
   * Jobs for the no-argument list. A job is in the session when it was created
   * or last touched at or after `config.sessionStartedAt`; active jobs are
   * always listed. Without a session boundary (direct use) every job is listed.
   * Nothing is hidden silently: `listing` counts what was left out and totals
   * the provider spend of the rows returned (each job's cumulative cost counted
   * once; jobs cut by maxJobs or scope are in `storeCostUsd` only).
   */
  async listing({ all = false, maxJobs = DEFAULT_LIST_JOBS, detail = 'compact' } = {}) {
    validateListingOptions({ all, maxJobs, detail });
    const stored = await this.store.list({ limit: Number.MAX_SAFE_INTEGER });
    const sessionMs = this.#sessionStartMs();
    const scoped = all || sessionMs === undefined ? stored : stored.filter((job) => !final(job.status) || this.#inSession(job, sessionMs));
    // Active jobs are never truncated: hiding a running job is worse than a long list.
    const active = scoped.filter((job) => !final(job.status));
    const room = Math.max(0, Math.max(maxJobs, active.length) - active.length);
    const quiet = scoped.filter((job) => final(job.status)).slice(0, room);
    const shownIds = new Set([...active, ...quiet].map((job) => job.id));
    const shown = scoped.filter((job) => shownIds.has(job.id));
    const omittedByScope = stored.length - scoped.length,
      omittedByLimit = scoped.length - shown.length;
    const unknown = shown.filter((job) => costOf(job) === null).length;
    const sessionScoped = !all && sessionMs !== undefined;
    const hint = listingHint(omittedByScope, omittedByLimit);
    const nowMs = this.#nowMs();
    return {
      jobs: shown.map((job) => ({
        ...(detail === 'full' ? this.public(job, { detail }) : this.#listingRow(job)),
        ...(activeRoute(job) ? { activeRoute: activeRoute(job) } : {}),
        createdAt: job.createdAt,
        ...this.#listingDetail(job, nowMs, { lean: detail !== 'full' }),
        costUsd: costOf(job),
        rounds: job.rounds || 0,
      })),
      listing: {
        scope: sessionScoped ? 'session' : 'all',
        ...(sessionScoped ? { sessionStartedAt: this.config.sessionStartedAt } : {}),
        shown: shown.length,
        omitted: omittedByScope + omittedByLimit,
        omittedByScope,
        omittedByLimit,
        totalCostUsd: sumCost(shown),
        storeCostUsd: sumCost(stored),
        ...(unknown ? { costUnknownJobs: unknown } : {}),
        ...(hint ? { hint } : {}),
      },
    };
  }
  /**
   * A compact list row: identity, status and what needs attention. The full
   * job view (report text, sizing, routes, every preflight list) is one
   * offload_job jobId call away, or every row's with detail "full".
   */
  #listingRow(job) {
    const preflight = job.verifierPreflight;
    return {
      jobId: job.id,
      status: job.status,
      ...(job.mode === 'report' ? { mode: 'report' } : {}),
      ...(job.profile ? { profile: job.profile } : {}),
      ...(job.status === 'FAILED' && safeFailureKind(job.failureKind) ? { failureKind: safeFailureKind(job.failureKind) } : {}),
      ...(Array.isArray(preflight?.blocking) && preflight.blocking.length
        ? { verifierBlockers: `${preflight.blocking.length}${preflight.blockersAccepted ? ' accepted' : ''}` }
        : {}),
      ...(job.appliedUnverified ? { appliedUnverified: true } : {}),
      ...(job.workspaceCleanupRequired === true ? { workspaceCleanupRequired: true } : {}),
    };
  }
  /**
   * What a list row says beyond status and cost: a one-line redacted summary of
   * the brief (never the brief) and the latest round's clock. `startedAt` is
   * the worker's claim of that round, so a job still waiting in the queue has
   * none (a queued repair would otherwise show the previous round's). A
   * terminal job's `finishedAt` closes the duration; an active one's duration
   * is elapsed so far and carries `running: true`.
   */
  #listingDetail(job, nowMs, { lean = false } = {}) {
    const task = redactedSummary(job.task, { max: lean ? COMPACT_LIST_TASK_CHARS : LIST_TASK_CHARS, secrets: this.store?.secrets || [] });
    const started = QUEUED_STATUSES.has(job.status) ? NaN : Date.parse(job.startedAt ?? '');
    const done = final(job.status);
    const finished = done ? Date.parse(job.finishedAt ?? '') : NaN;
    const iso = (ms) => new Date(ms).toISOString();
    const end = done ? finished : nowMs;
    return {
      ...(task ? { task } : {}),
      // A compact row keeps the duration, and an active round's start; the rest of the clock is in the full row.
      ...(Number.isFinite(started) && (!lean || !done) ? { startedAt: iso(started) } : {}),
      ...(Number.isFinite(finished) && !lean ? { finishedAt: iso(finished) } : {}),
      ...(Number.isFinite(started) && Number.isFinite(end)
        ? { durationSec: Math.max(0, Math.round((end - started) / 1000)), ...(done ? {} : { running: true }) }
        : {}),
    };
  }
  /**
   * The raw records a retrospective reads (retrospective.mjs keeps only its
   * closed fields of them): the named `ids`, the newest `last` of the whole
   * store, or by default the jobs created or touched this server session.
   * Newest first, at most `limit`; `omitted` counts the rest. Nothing here is
   * returned to a caller as it is.
   */
  async retrospectiveSource({ ids, last, limit = MAX_RETROSPECTIVE_JOBS } = {}) {
    const { get } = this.#operational();
    let jobs;
    if (ids) jobs = await Promise.all(ids.map((id) => get(id)));
    else {
      const { list } = this.#operational();
      const stored = await list({ limit: Number.MAX_SAFE_INTEGER });
      const sessionMs = this.#sessionStartMs();
      jobs = last !== undefined || sessionMs === undefined ? stored : stored.filter((job) => this.#inSession(job, sessionMs));
    }
    jobs = jobs.filter(Boolean).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    // `last` is a request for that many, so what it leaves out was never in scope; only the digest's own cap omits.
    const cap = last ?? limit;
    const omitted = last === undefined ? Math.max(0, jobs.length - cap) : 0;
    // A continuation resets its current budget stop and verifier record, but
    // the append-only lifecycle artifact retains those earlier rounds. Attach
    // it only as private input to the retrospective deriver; it is parsed into
    // a closed view there and never returned in the digest.
    const selected = await Promise.all(
      jobs.slice(0, cap).map(async (job) => {
        if (typeof this.store.readArtifact !== 'function') return job;
        try {
          const events = await this.store.readArtifact(job.id, 'events.jsonl');
          return typeof events === 'string' ? { ...job, retrospectiveEvents: events } : job;
        } catch {
          return job;
        }
      }),
    );
    return { jobs: selected, omitted, secrets: this.store?.secrets || [], nowMs: this.#nowMs() };
  }
  #sessionStartMs() {
    const start = Date.parse(this.config.sessionStartedAt ?? '');
    return Number.isFinite(start) ? start : undefined;
  }
  #inSession(job, sessionMs) {
    const touched = Date.parse(job.updatedAt || job.createdAt || '');
    return Number.isFinite(touched) && touched >= sessionMs;
  }
  /**
   * Spend across this session's jobs, for the interactive compact report only.
   * It is time-varying, so it never reaches the integrity-digested report.md.
   * A report must not fail because this scan did.
   */
  async #sessionSpend() {
    const sessionMs = this.#sessionStartMs();
    if (sessionMs === undefined) return undefined;
    try {
      const { list } = this.#operational();
      const jobs = (await list({ limit: Number.MAX_SAFE_INTEGER })).filter((job) => this.#inSession(job, sessionMs));
      return { jobs: jobs.length, costUsd: sumCost(jobs), unknown: jobs.filter((job) => costOf(job) === null).length };
    } catch {
      return undefined;
    }
  }
  async #interactiveReport(job, { detail = 'compact', ...rest } = {}) {
    const spend = detail === 'compact' ? await this.#sessionSpend() : undefined;
    return this.report(job, { detail, ...rest, ...(spend ? { spend } : {}) });
  }
  async verifierEnvironmentFailures(jobs) {
    if (typeof this.store.list !== 'function') return [];
    return sessionVerifierFailures(jobs ?? (await this.store.list({ limit: Number.MAX_SAFE_INTEGER })), {
      sessionStartedAt: this.config.sessionStartedAt,
      repoPath: this.repoPath || this.config.repoPath,
    });
  }
  async job(id, { include = 'summary', detail = 'compact', tail, limit, all, maxJobs } = {}) {
    // Validate the window before any lookup so a bad value never reads a job.
    const window = resolveLogWindow({ tail, limit });
    const windowed = tail !== undefined || limit !== undefined;
    if (windowed && !id) throw new Error('tail and limit require a jobId and include "log"');
    if (id && (all !== undefined || maxJobs !== undefined)) throw new Error('all and maxJobs apply only to the job list; omit jobId');
    if (!id) {
      assertDetail(detail);
      return {
        ...(await this.listing({ ...(all !== undefined ? { all } : {}), ...(maxJobs !== undefined ? { maxJobs } : {}), detail })),
        health: {
          ...(this.config.health ? await this.config.health() : { sandbox: 'unknown' }),
          verifierEnvironmentFailures: await this.verifierEnvironmentFailures(),
        },
      };
    }
    const job = await this.#settleOrphanedWorker(await this.store.get(id));
    if (!['summary', 'diff', 'files', 'log'].includes(include)) throw new Error('include must be summary, diff, files, or log');
    if (windowed && include !== 'log') throw new Error('tail and limit apply only to include "log"');
    assertDetail(detail);
    // Asking for the diff (or files, or log) is asking for that artifact, not
    // for the report again: the caller has normally just read it. The full
    // legacy envelope stays available with detail: "full".
    if (include !== 'summary' && detail !== 'full') {
      const lean = { jobId: job.id, status: job.status, ...((await this.#cancelState(job)) || {}) };
      if (include === 'diff') return { ...lean, diff: await this.store.readArtifact(id, 'patch.diff') };
      if (include === 'files') return { ...lean, files: job.files || [] };
      return { ...lean, ...(await this.#jobLog(job, window)) };
    }
    const stall = assessStall(job, this.#nowMs());
    const cancel = await this.#cancelState(job);
    const result = {
      ...this.public(job, { detail }),
      report: await this.#interactiveReport(job, { detail, ...(stall ? { stall } : {}) }),
      ...(stall ? { stall } : {}),
      ...(cancel || {}),
    };
    const timing = detail === 'full' && include === 'summary' ? sanitizeTiming(job.timing) : undefined;
    if (timing) result.timing = timing;
    if (include === 'diff') result.diff = await this.store.readArtifact(id, 'patch.diff');
    if (include === 'files') result.files = job.files || [];
    if (include === 'log') Object.assign(result, await this.#jobLog(job, window));
    return result;
  }
  /** The bounded, redacted log window and what it left out. */
  async #jobLog(job, window) {
    const { text, info } = jobLogWindow(job, await this.store.readArtifact(job.id, 'events.jsonl'), window, this.store?.secrets || []);
    return { log: text, logInfo: info };
  }
  async cancel(id) {
    // A separate control-plane process must be able to leave the durable
    // cancellation marker after its provider credential was rotated.  This
    // uses the store's MAC-verified operational view only; it never resumes,
    // verifies, repairs, or otherwise consumes an execution profile.
    const { get } = this.#operational();
    const before = await get(id);
    // A terminal job whose applyThenVerify command is running is still being
    // acted on: its owner (possibly another process) polls this marker.
    const applyRunning = before.applyVerifyIntent === true;
    const requested = !final(before.status) || applyRunning;
    if (requested) await this.store.requestCancel?.(id);
    const controller = this.controllers.get(id);
    // Local cancellation is deliberately marker-first and asynchronous. The
    // owner task publishes the terminal state only after its normal cleanup;
    // waiting here would make a control-plane cancel block on an uncooperative
    // worker and falsely imply that cancellation is already complete. The
    // reply says so instead: `cancelRequested` and how long ago.
    if (controller) controller.abort();
    // Logged after the abort, and without waiting long: a busy job lock must
    // not delay the cancel itself.
    if (requested)
      await Promise.race([
        Promise.resolve(this.store.event(id, { type: 'cancel_requested', status: before.status })).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2_000).unref?.()),
      ]);
    let job = await get(id);
    // No task anywhere in this process owns a round it claimed: finish it now.
    if (!controller && this.#orphanedWorker(job)) {
      await this.#settleOrphanedWorker(job);
      job = await get(id);
    }
    // The run may have ended between the read above and the marker: nothing is
    // left to consume it, and a stale marker would refuse the next apply.
    if (applyRunning && job.applyVerifyIntent !== true && !this.controllers.has(id)) await this.store.clearCancel?.(id).catch(() => {});
    // Without a local controller this process is not the worker owner, so it
    // leaves only the durable cancellation marker written above; a queued
    // detached child may still be between handoff checks, and deleting its
    // workspace here would race its authenticated owner. Resume/assign/recovery
    // consume the marker and perform the owned terminal cleanup.
    const cancel = await this.#cancelState(job);
    // The same compact view start and wait return: the full report is one offload_job detail "full" away.
    return { ...this.public(job), ...(cancel || {}), report: this.report(job, { detail: 'compact' }) };
  }
  async continue(id, { extraTurns, extraUsd, note, launch = true } = {}) {
    if (extraTurns !== undefined && (!Number.isInteger(extraTurns) || extraTurns < 1 || extraTurns > MAX_CONTINUE_TURNS))
      throw new Error(`extraTurns must be an integer from 1 to ${MAX_CONTINUE_TURNS}`);
    if (extraUsd !== undefined && (!Number.isFinite(extraUsd) || extraUsd < 0.01 || extraUsd > MAX_CONTINUE_USD))
      throw new Error(`extraUsd must be a number from 0.01 to ${MAX_CONTINUE_USD}`);
    if (note !== undefined && !cleanText(note, MAX_REPAIR_ITEM - 400))
      throw new Error('note must be a non-empty string up to 3600 characters');
    // A queued, never-sent capped recovery resumes with its exact request
    // (Core appends no task to it), so the note cannot reach the worker.
    let queuedRecovery = false,
      noEdits = false;
    try {
      const current = this.validatePersisted(await this.store.get(id));
      queuedRecovery = queuedRecoveryResumable(current);
      noEdits = current.status === 'BUDGET' && !(Array.isArray(current.files) && current.files.length);
    } catch {
      // repair() below reports the real problem with the record.
    }
    const result = await this.repair(
      id,
      [noEdits ? CONTINUE_NO_EDIT_DEFECT : CONTINUE_DEFECT, ...(note ? [`Primary's note: ${note}`] : [])],
      {
        launch,
        continuation: { extraTurns, extraUsd },
      },
    );
    return queuedRecovery
      ? {
          ...result,
          warnings: [
            `queued capped-output recovery: the continuation sends the recovery request the round had queued before its cap stopped it (never sent, so never billed)${note ? '; your note was not sent, because that request cannot carry new instructions' : ''}.`,
          ],
        }
      : result;
  }
  async repair(id, defects, { launch = true, continuation, assertionPaths } = {}) {
    if (
      !Array.isArray(defects) ||
      !defects.length ||
      defects.length > MAX_REPAIR_ITEMS ||
      !defects.every((x) => cleanText(x, MAX_REPAIR_ITEM)) ||
      defects.reduce((n, x) => n + x.length, 0) > MAX_REPAIR_CHARS
    )
      throw new Error('defects must be 1-32 non-empty bounded strings');
    const repairEnteredMs = this.#nowMs();
    let job = this.validatePersisted(await this.store.get(id));
    if (job.mode === 'report')
      throw new Error(
        'report jobs are read-only and cannot be repaired; read reportResult (an invalid final finish call or a final plain-text answer is recovered there) or start a new report job',
      );
    // A terminal durable state can be published just before its owning local
    // task performs final cleanup. Join that task first, then decide whether
    // a manual repair is eligible; otherwise the same request is needlessly
    // rejected as "still running" and can race replacement workspace setup.
    if (final(job.status) && this.running.has(id)) {
      await this.running.get(id);
      job = this.validatePersisted(await this.store.get(id));
    }
    if (!final(job.status) || this.running.has(id)) throw new Error('job is still running');
    const { assertionRepair, budget, effective } = await this.#repairPlan(id, job, defects, { continuation, assertionPaths });
    const previousStatus = job.status;
    const leaseOwnerNonce = randomUUID();
    let workspace, reservation;
    try {
      // Reserve the terminal lifecycle before inspecting or removing its old
      // workspace. Two repair callers can otherwise both read the same final
      // record, and the losing caller's cleanupWorkspace() would re-read and
      // delete the winner's replacement workspace.
      const reservationChanges = {
        status: 'REPAIRING',
        handoffState: 'REPAIR_SETUP',
        leaseOwnerNonce,
        runnerPid: process.pid,
        runnerHeartbeatAt: this.now().toISOString(),
        // Recreating the workspace can be slow on a big repo; a poller's stall
        // check measures it from here. The QUEUED write below clears it.
        activity: { phase: 'setup', since: new Date(repairEnteredMs).toISOString(), lastEventAt: new Date(repairEnteredMs).toISOString() },
      };
      reservation = await this.#updateIfCurrent(job, reservationChanges);
      if (!reservation) throw new Error('job lifecycle ownership changed during repair setup');
      job = this.validatePersisted(reservation);
      if (continuation && job.error === LOCAL_TRANSCRIPT_CORRUPTION && !job.providerFailure) {
        if (typeof this.store.restartCorruptTranscript !== 'function') throw new Error('transcript restart is unavailable');
        job = this.validatePersisted(await this.store.restartCorruptTranscript(id));
      }
      if (this.isolated) {
        if (!validGitObjectId(job.before) || !validGitObjectId(job.workspaceAfter || job.before))
          throw new Error('isolated repair baseline is unavailable');
        if (!(await this.cleanupWorkspace(job.id))) throw new Error('could not clean the prior isolated workspace for repair');
        workspace = await this.config.isolation.create({
          repoPath: job.repoPath,
          baselineTree: job.before,
          seedTree: job.workspaceAfter || job.before,
        });
        if (!workspace?.path || typeof workspace.path !== 'string') throw new Error('could not recreate isolated workspace for repair');
      }
      if (this.leases.acquire) {
        await this.#acquireLease(job.id, job.repoPath, writeScope(job), { ownerNonce: leaseOwnerNonce });
      }
      const repairChanges = {
        status: 'QUEUED',
        rounds: (job.rounds || 0) + 1,
        // The workspace recreation above is this round's setup time.
        roundQueue: this.#roundQueue(repairEnteredMs),
        activity: undefined,
        finishedAt: undefined,
        // A repair the primary asked for is not the automatic repair whose diff
        // may still be applied after a cancel; the report falls back to
        // "verify: not run" for it as before.
        repairBase: undefined,
        autoRepairScheduled: false,
        leaseOwnerNonce,
        handoffState: launch ? 'LOCAL' : 'PARENT_QUEUED',
        runnerPid: process.pid,
        runnerHeartbeatAt: this.now().toISOString(),
        pendingDefects: assertionRepair
          ? [
              `Fix only these named assertions in ${assertionRepair.paths.join(', ')}. Six turns and $0.50 total for this pass; finish promptly.`,
              ...effective,
            ]
          : effective,
        // The fresh assertion conversation abandons any unresolved finish
        // recovery of the old transcript: it is never sent or replayed.
        ...(assertionRepair
          ? { assertionRepair, budget, transcriptReplayable: true, cappedFinishRecovery: undefined, budgetFinishRecovery: undefined }
          : {}),
        ...ROUND_SCOPED_VERIFIER_STATE,
        ...ROUND_SCOPED_ERROR_STATE,
        // Remembered across the reset above: if the next round loops on this
        // very call again, another round will not help.
        ...(job.toolFailure?.signature ? { priorLoopSignature: job.toolFailure.signature } : {}),
        ...(continuation ? { budget, continuations: (job.continuations || 0) + 1 } : {}),
        // The sizing record describes the cap at start; keep it in step with
        // the raised cap so a report never shows the pre-continuation one.
        ...(continuation && job.budgetSizing && budget?.maxTurns !== job.budget?.maxTurns
          ? { budgetSizing: raiseBudgetSizing(job.budgetSizing, budget.maxTurns) }
          : {}),
        providerFailure: undefined,
        providerFinishReason: undefined,
        budgetReservation: undefined,
        budgetOutlook: undefined,
        outputCap: undefined,
        ...(workspace
          ? {
              workspacePath: workspace.path,
              workspaceBaseline: job.before,
              workspaceSeed: job.workspaceAfter || job.before,
              ...workspaceDependencyState(workspace),
              workspaceCleanedAt: undefined,
              workspaceCleanupError: undefined,
              workspaceRetained: undefined,
            }
          : {}),
      };
      const next = await this.#updateIfCurrent(job, repairChanges);
      if (!next) throw new Error('job lifecycle ownership changed during repair setup');
      // Record acceptance before launching asynchronously. A worker that
      // returns without model/tool progress is still distinguishable from a
      // repair request that was never accepted.
      if (continuation) {
        const sizing = safeBudgetSizing(next.budgetSizing);
        await this.store.event(id, {
          type: 'continuation',
          fromStatus: previousStatus,
          round: job.rounds || 0,
          ...(sizing ? { turnSizingSource: sizing.initialTurnsSource ?? sizing.turnsSource } : {}),
        });
      }
      await this.store.event(id, { type: 'started', reason: 'repair', round: next.rounds || 0, status: next.status });
      await this.store.event(id, {
        type: 'progress',
        status: next.status,
        round: next.rounds || 0,
        turns: next.turns || 0,
        usage: next.usage || {},
        costUsd: next.costUsd || 0,
        recentActions: ['repair_queued'],
      });
      if (launch) this._launch(id, 'repair', next.pendingDefects, next);
      return this.public(next);
    } catch (error) {
      if (reservation)
        // `failureKind` is cleared so a half-set-up round cannot leave a
        // continuable marker; the old call stays as diagnostics.
        await this.#finishOwnedTerminal(
          job,
          'FAILED',
          { error: `repair setup failed: ${error.message || error}`, failureKind: undefined },
          leaseOwnerNonce,
          {
            expectedIdentity: this.#recoveryIdentity(job),
          },
        ).catch(() => {});
      let cleanupFailure;
      try {
        if (workspace && (typeof workspace.cleanup !== 'function' || !workspaceCleanupSucceeded(await workspace.cleanup())))
          throw new Error('replacement isolated workspace cleanup was not confirmed');
      } catch (cleanupError) {
        cleanupFailure = cleanupError;
      }
      if (cleanupFailure)
        throw new Error(
          `${String(error.message || error)}; replacement isolated workspace cleanup failed at ${workspace.path} and must be retried`,
        );
      throw error;
    }
  }
  /**
   * Integrate a finished job's diff into the primary checkout although the
   * server never verified it (the verifier could not run, failed, or the
   * worker stopped on a cap, or ended FAILED with an intact in-scope diff:
   * see failedApplyRefusal). The primary vouches for it with `verifiedBy`,
   * which is recorded and shown on every later report, or has the server check
   * it with `applyThenVerify`: a command run in the primary right after the
   * apply, whose failure reverts the diff. Everything that protects automatic
   * integration still applies: primary conflict check on every touched path,
   * owned-path-only patch, branch/HEAD and index drift checks, a write-scope
   * lease against concurrent jobs, a durable intent journal reconciled against
   * the live tree, and `offload_revert` afterwards. `apply: false` is a
   * dry run that leaves the primary unchanged; it may recapture a retained workspace.
   */
  async apply(
    id,
    {
      apply = false,
      verifiedBy,
      applyThenVerify,
      applyThenVerifyTimeoutSec,
      applyThenVerifyIn,
      applyThenVerifyTolerate,
      applyThenVerifyTestOutput,
      applyThenVerifyFormat,
      unsafePolicyOnlyVerifier,
      signal,
    } = {},
  ) {
    if (typeof apply !== 'boolean') throw new Error('apply must be boolean');
    const plan = normalizeApplyVerify({
      applyThenVerify,
      applyThenVerifyTimeoutSec,
      applyThenVerifyIn,
      applyThenVerifyTolerate,
      applyThenVerifyFormat,
      unsafePolicyOnlyVerifier,
    });
    // The repository's custom test-output templates, read by Core before any diff was applied.
    if (plan?.tolerate && applyThenVerifyTestOutput && typeof applyThenVerifyTestOutput === 'object')
      plan.testOutput = {
        failureLine: applyThenVerifyTestOutput.failureLine,
        summaryLine: applyThenVerifyTestOutput.summaryLine,
      };
    const evidence = typeof verifiedBy === 'string' ? verifiedBy.trim() : '';
    // A command is an alternative to the primary's own evidence, so `verifiedBy`
    // is optional beside it; a malformed one is still refused rather than ignored.
    const evidenceSupplied = verifiedBy !== undefined && verifiedBy !== '';
    const evidenceValid = evidence.length >= MIN_VERIFIED_BY && !!cleanText(evidence, MAX_VERIFIED_BY);
    if (apply && !(plan && !evidenceSupplied) && !evidenceValid)
      throw new Error(
        `verifiedBy must state the check you ran yourself in the primary checkout (${MIN_VERIFIED_BY}-${MAX_VERIFIED_BY} characters) or applyThenVerify must give a command the server runs after applying (it is reverted if that fails); an unverified diff is never applied silently`,
      );
    // A terminal status can be published just before its owning task finishes
    // cleanup; join it, then refuse if anything else still owns the job.
    if (this.running.has(id)) await this.running.get(id).catch(() => {});
    if (this.running.has(id)) throw new Error('job is busy');
    // No await between the check above and the registration below, so two
    // callers in this process cannot both pass.
    const task = this.#applyRecorded(id, { apply, evidence, plan, signal });
    // Other callers join this promise to wait for the owner to finish; only the
    // owner may see the owner's error.
    const joinable = task.then(
      () => {},
      () => {},
    );
    this.running.set(id, joinable);
    try {
      return await task;
    } finally {
      if (this.running.get(id) === joinable) this.running.delete(id);
    }
  }
  /**
   * The command runs through the same Runner as a testCommand, with the primary
   * checkout READ-ONLY: it can write only its per-run temp directory. That is
   * what makes the automatic revert exact (the command cannot dirty what must
   * be restored) and is why it fails closed on a policy-only host: without OS
   * isolation nothing stops the command from writing anywhere, so it needs the
   * same explicit unsafePolicyOnlyVerifier consent as a testCommand.
   */
  #assertApplyVerifySandbox(plan) {
    if (typeof this.runner?.verify !== 'function') throw new Error('applyThenVerify is unavailable: this manager has no command runner');
    if (plan.location === 'scratch' && !this.isolated)
      throw new Error('applyThenVerifyIn "scratch" needs isolated private worktrees, which this manager does not have');
    if (plan.format && !this.isolated)
      throw new Error('applyThenVerifyFormat needs isolated private worktrees, which this manager does not have');
    if (plan.policyOnly) return;
    const status = typeof this.runner.sandboxStatus === 'function' ? this.runner.sandboxStatus() : undefined;
    const available = status ? status.available === true : this.runner.sandboxAvailable?.();
    if (available === false)
      throw new Error(
        `applyThenVerify requires a macOS sandbox and this host is policy-only (${status?.reason || 'sandbox unavailable'}). Run the check yourself in the primary checkout and pass verifiedBy instead; only if the user specifically authorized the unsafePolicyOnlyVerifier exception may you pass unsafePolicyOnlyVerifier: true`,
      );
  }
  /**
   * Why a FAILED job ended, as it travels with a diff applied from it: the
   * closed worker-side kind (if any) and the bounded reason. `error` is cleared
   * once the apply succeeds, and an applyThenVerify message never describes
   * the job's own failure.
   */
  #failureOrigin(job) {
    const kind = safeFailureKind(job.failureKind);
    const error = typeof job.error === 'string' && !job.error.startsWith('applyThenVerify ') ? job.error : '';
    const reason = (error || (kind ? FAILURE_ERRORS[kind] : '') || 'no failure reason was recorded').slice(0, 300);
    return { ...(kind ? { kind } : {}), reason };
  }
  /**
   * The apply itself integrates the recorded trees, not the stored patch, so
   * a FAILED job proves they agree first: `revert.diff` must pass the store's
   * digest check, be non-empty, and equal the diff between the job's recorded
   * baseline and result snapshots over its owned paths. Whatever the primary
   * reviewed is then what lands.
   */
  async #assertRetainedPatch(job, paths) {
    const unverifiable = (why) =>
      new Error(
        `this ${job.status} job's retained diff cannot be verified against its recorded snapshots (${why}); nothing was applied. Start a fresh job, or review the diff and apply it by hand`,
      );
    if (typeof this.snapshots?.diff !== 'function' || typeof this.store.readArtifactBytes !== 'function')
      throw unverifiable('no snapshot differ or artifact reader is available');
    let retained;
    try {
      retained = await this.store.readArtifactBytes(job.id, 'revert.diff');
    } catch {
      throw unverifiable('the stored revert.diff is unreadable or failed its integrity check');
    }
    if (!retained?.length) throw unverifiable('the stored revert.diff is empty');
    let recorded;
    try {
      recorded = await this.snapshots.diff(job.repoPath, job.before, job.workspaceAfter, { paths, literalPaths: true });
    } catch {
      throw unverifiable('a recorded snapshot is missing');
    }
    if (!Buffer.from(recorded).equals(Buffer.from(retained)))
      throw unverifiable('the stored revert.diff differs from the recorded snapshots');
  }
  async #applyRecorded(id, { apply, evidence, plan = null, signal }) {
    let job = this.validatePersisted(await this.store.get(id));
    if (job.mode === 'report') throw new Error('report jobs never integrate into the primary checkout');
    if (!final(job.status)) throw new Error('job is still running');
    job = await this.#settleOrphanedApplyVerify(job, { callerRuns: true });
    // No repository templates reached Core, but the job's own classification
    // inferred them from its runner output: tolerance reads the same way.
    if (plan?.tolerate && !plan.testOutput) {
      const applied = this.#appliedTestOutput(job);
      if (applied) {
        plan.testOutput = applied;
        plan.testOutputSource = 'inferred';
      }
    }
    // Runner-source templates: recorded at start, else read from the job's custom runner now.
    if (plan?.tolerate && !plan.testOutput) {
      const recorded = job.verifierPreflight?.testOutputSuggestion;
      const cleaned = recorded ? cleanTestOutputSuggestion(recorded) : undefined;
      const source =
        cleaned ??
        (typeof job.verifierPreflight?.customRunner === 'string'
          ? this.#runnerSourceSuggestion(job.repoPath, job.verifierPreflight.customRunner)
          : undefined);
      if (source?.failureLine && source?.summaryLine) {
        plan.testOutput = { failureLine: source.failureLine, summaryLine: source.summaryLine };
        plan.testOutputSource = 'inferred';
      }
    }
    if (plan?.tolerate && !plan.testOutput) {
      const stored = safeVerifyEnvironment(job.verifyEnvironment);
      if (
        stored?.kind === 'preexisting-unchanged' &&
        stored.cause === 'temp-dir-denied' &&
        stored.testOutputInferred === true &&
        stored.testOutputSuggestion
      ) {
        plan.testOutput = {
          failureLine: stored.testOutputSuggestion.failureLine,
          summaryLine: stored.testOutputSuggestion.summaryLine,
        };
        plan.testOutputSource = 'inferred';
      }
    }
    // Checked before the integration journal below: reconciling that journal
    // would rewrite the record of a run another process is still executing.
    if (job.applyVerifyIntent === true)
      throw new Error(this.#applyInFlight(job) ? 'an applyThenVerify run is already in progress for this job' : APPLY_VERIFY_UNRECOVERED);
    if (job.revertIntent === true || job.revertUncertain === true || job.integrationUncertain === true)
      throw new Error('a job with an unresolved primary mutation outcome cannot be applied; inspect the primary tree');
    if (job.integrationIntent === true) {
      const reconciliation = await this.#reconcileIntegration(job);
      job = this.validatePersisted(await this.store.update(id, reconciliation));
      if (reconciliation.integrationOutcome === 'applied') return { dryRun: false, applied: true, alreadyApplied: true };
      if (reconciliation.integrationOutcome === 'uncertain') throw new Error(INTEGRATION_UNCERTAIN);
    }
    if (job.applied === true) throw new Error('job is already applied (use offload_revert to undo it)');
    if (job.status === 'FAILED' && job.workspaceRetained === true) {
      if (await this.store.cancelRequested?.(id)) throw new Error('job was cancelled');
      const workspace = this.#workspace(job);
      if (!workspace) throw new Error('retained isolated workspace is unavailable');
      const workspaceAfter = workspace.snapshot({ pin: false });
      const audited = await this.#classifyIsolatedWorkspace(job, workspace, workspaceAfter);
      job = await this.#captureIsolatedWorkspace(job, workspaceAfter, audited);
      // Only a successful capture AND pin permit deleting the paid worker work.
      job = await this.store.update(id, { workspaceRetained: undefined });
      await this.cleanupWorkspace(id);
      job = this.validatePersisted(await this.store.get(id));
      await this.store.writeArtifact(id, 'report.md', this.report(job));
    }
    // A FAILED job qualifies only through the gate the report shares, whatever
    // made it fail (see failedApplyRefusal). A CANCELLED job is normally never
    // applied; the one exception is a repair round the server queued by itself
    // and the primary cancelled while the reviewed round-N diff was unchanged.
    let cancelledDuringRepair;
    if (job.status === 'FAILED') {
      const refusal = failedApplyRefusal(job);
      if (refusal) throw new Error(`a FAILED job cannot be applied this way: ${refusal}`);
    } else if (job.status === 'CANCELLED') {
      const refusal = cancelledRepairApplyRefusal(job);
      if (refusal)
        throw new Error(
          `a ${job.status} job cannot be applied this way; eligible: ${[...APPLY_ELIGIBLE].join(', ')}, or FAILED with an intact in-scope diff (a verified or unverified-success job integrates automatically; a CANCELLED job was stopped on purpose): ${refusal}`,
        );
      cancelledDuringRepair = { round: job.repairBase.round };
    } else if (!APPLY_ELIGIBLE.has(job.status))
      throw new Error(
        `a ${job.status} job cannot be applied this way; eligible: ${[...APPLY_ELIGIBLE].join(', ')}, or FAILED with an intact in-scope diff (a verified or unverified-success job integrates automatically; a CANCELLED job was stopped on purpose)`,
      );
    if (job.scopeViolations?.length || job.verifierMutations?.length)
      throw new Error('a job with scope or verifier-authorship violations is never applied; start a fresh job');
    // The job-level cancel marker is what ended the cancelled repair round. For
    // an apply from that job it is stale history, so a real apply clears it once,
    // before the lease and any applyThenVerify run: a later offload_cancel writes
    // a fresh marker, which still stops the verification and its revert. A dry
    // run clears nothing, so the marker still ends a real apply if it arrives first.
    if (cancelledDuringRepair) {
      if (apply) await this.store.clearCancel?.(id);
    } else if (await this.store.cancelRequested?.(id)) throw new Error('job was cancelled');
    const integrateRecorded = this.config.isolation?.integrateRecorded;
    if (!this.isolated || !job.workspacePath || typeof integrateRecorded !== 'function')
      throw new Error('late integration is unavailable for this job (it did not run in an isolated worktree)');
    if (!validGitObjectId(job.before) || !validGitObjectId(job.workspaceAfter)) throw new Error('job has no recorded result to apply');
    let paths = job.revertFiles;
    if (Array.isArray(paths) && !paths.length) throw new Error('job has no in-scope changes to apply');
    const pathsProblem = revertPathsProblem(paths);
    if (pathsProblem) throw new Error(`this job cannot be applied: ${pathsProblem}`);
    if (plan) this.#assertApplyVerifySandbox(plan);
    // Origin of the applied diff: only a FAILED job needs it spelled out, as it
    // is the one whose worker did not end cleanly.
    const failure = job.status === 'FAILED' ? this.#failureOrigin(job) : undefined;
    // Both late applies prove the stored patch is the recorded one: FAILED
    // because nothing else vouches for the diff, a cancelled-repair because the
    // round-N verdict it keeps was made on the tree that is about to land.
    if (job.status === 'FAILED' || cancelledDuringRepair) await this.#assertRetainedPatch(job, paths);
    const currentBranch = await this.#branch(job.repoPath);
    const currentHead = await this.#head(job.repoPath);
    if (currentBranch !== job.branch || currentHead !== job.head)
      throw new Error('job patch is stale; primary branch or HEAD changed since the job started');
    if (primaryIndexChanged(job.repoPath, job.primaryIndexBefore, paths))
      throw new Error('job patch is stale; primary index changed on a job-owned file');
    let target = { repoPath: job.repoPath, baselineTree: job.before, afterTree: job.workspaceAfter, paths };
    const mapConflict = (error) => {
      if (error?.code === 'E_WORKTREE_CONFLICT')
        return new Error(
          'primary working tree changed on a job-touched path; nothing was applied. Reconcile the primary or start a fresh job',
        );
      return error;
    };
    // The same conflict and `git apply --check` gates the real apply runs,
    // without writing. A refusal here leaves no journal and no lease behind.
    let preview;
    try {
      preview = integrateRecorded({ ...target, dryRun: true });
    } catch (error) {
      throw mapConflict(error);
    }
    if (!apply)
      return {
        dryRun: true,
        applied: false,
        files: (preview.files || []).map((file) => file.path),
        fromStatus: job.status,
        ...(cancelledDuringRepair ? { cancelledDuringRepair } : {}),
        ...(scratchFiles(job) ? { scratchFiles: scratchFiles(job) } : {}),
        ...(failure ? { failure } : {}),
        ...(plan
          ? {
              applyThenVerify: {
                command: plan.command,
                timeoutSec: plan.timeoutSec,
                sandbox: plan.policyOnly ? 'policy-only-authorized' : 'required',
                // Named only: the formatter runs on a real apply, never on a dry run.
                ...(plan.format ? { format: this.#recordedCommand(plan.format) } : {}),
              },
            }
          : {}),
      };
    // Serialize against jobs that may write the same scope, exactly as a
    // repair round reacquires its write lease. The lease is held through the
    // command and any revert: nothing else may claim this scope meanwhile.
    const leaseOwnerNonce = randomUUID();
    if (this.leases.acquire) {
      await this.#acquireLease(job.id, job.repoPath, writeScope(job), { ownerNonce: leaseOwnerNonce });
    }
    // Registered like a worker's controller so offload_cancel, a client's
    // request cancellation and server shutdown all stop the command (and so
    // trigger the revert) instead of waiting out its timeout.
    const controller = plan ? new AbortController() : undefined;
    let detachSignal;
    let cancellationWatch;
    if (controller) {
      this.controllers.set(id, controller);
      // Another process's cancel only leaves the durable marker, as it does
      // for a worker round (and it writes one for a job whose apply is running).
      cancellationWatch = setInterval(
        oneAtATime(() =>
          this.store
            .cancelRequested?.(id)
            ?.then((cancelled) => {
              if (cancelled) controller.abort();
            })
            .catch(() => {}),
        ),
        100,
      );
      cancellationWatch.unref?.();
      if (signal?.aborted) controller.abort();
      else if (signal) {
        const onAbort = () => controller.abort();
        signal.addEventListener('abort', onAbort, { once: true });
        detachSignal = () => signal.removeEventListener('abort', onAbort);
      }
    }
    try {
      // Format then check: the formatter rewrites the job's result in a private
      // copy before anything touches the primary, and the retained diff becomes
      // the formatted one, so the apply, the read-only check and any revert all
      // work on the same recorded trees.
      let format;
      if (plan?.format) {
        const formatted = await this.#formatRetainedDiff(job, { plan, paths, signal: controller.signal });
        format = formatted.format;
        if (formatted.job) {
          job = formatted.job;
          paths = job.revertFiles;
          target = { repoPath: job.repoPath, baselineTree: job.before, afterTree: job.workspaceAfter, paths };
          try {
            integrateRecorded({ ...target, dryRun: true });
          } catch (error) {
            throw mapConflict(error);
          }
        }
      }
      const record = plan
        ? {
            phase: 'applying',
            command: this.#recordedCommand(plan.command),
            timeoutSec: plan.timeoutSec,
            sandbox: plan.policyOnly ? 'policy-only-authorized' : 'required',
            ...(plan.location === 'scratch' ? { location: 'scratch' } : {}),
            ...(plan.tolerate ? { tolerate: plan.tolerate } : {}),
            startedAt: this.now().toISOString(),
            previousStatus: job.status,
            attempts: (Number.isInteger(job.applyVerify?.attempts) ? job.applyVerify.attempts : 0) + 1,
          }
        : undefined;
      // Undoes the journal of a failure that provably left the primary alone.
      const clearApplyVerify = plan ? { applyVerifyIntent: false, applyVerify: job.applyVerify } : {};
      const intent = {
        integrationIntent: true,
        integrationIntentAt: this.now().toISOString(),
        integrationPaths: paths,
        integrationFinalStatus: 'DONE_UNVERIFIED',
        applyPreviousStatus: job.status,
        applyVerifiedBy: evidence,
        ...(plan ? { applyVerifyIntent: true, applyVerify: record } : {}),
        // A live applier is skipped by another process's recovery pass, and a
        // dead one is recovered through the journal like any crashed owner.
        runnerPid: process.pid,
        runnerHeartbeatAt: this.now().toISOString(),
        leaseOwnerNonce,
      };
      const claimed = await this.#updateIfCurrent(job, intent);
      if (!claimed) throw new Error('job lifecycle ownership changed during apply');
      let integrated;
      try {
        if ((await this.store.cancelRequested?.(id)) || controller?.signal.aborted) {
          await this.store.update(id, { integrationIntent: false, integrationOutcome: 'not-applied', ...clearApplyVerify });
          throw new Error('job was cancelled');
        }
        integrated = integrateRecorded(target);
      } catch (error) {
        const current = await this.store.get(id);
        if (!current.integrationIntent) throw error;
        // These all fail before `git apply` writes anything: the primary is
        // provably untouched, so a primary that merely differs from the
        // baseline must not be read back as an "uncertain" outcome.
        if (PRE_MUTATION_ERRORS.has(error?.code)) {
          await this.store.update(id, { integrationIntent: false, integrationOutcome: 'not-applied', ...clearApplyVerify });
          throw mapConflict(error);
        }
        const reconciliation = await this.#reconcileIntegration(current);
        await this.store.update(id, { ...reconciliation, ...(reconciliation.integrationOutcome === 'applied' ? {} : clearApplyVerify) });
        if (reconciliation.integrationOutcome === 'applied') integrated = { files: [] };
        else if (reconciliation.integrationOutcome === 'uncertain') {
          await this.store.update(id, {
            integrationConflict: false,
            error: INTEGRATION_UNCERTAIN,
          });
          throw new Error(INTEGRATION_UNCERTAIN);
        } else throw mapConflict(error);
      }
      // From here the primary may hold the diff. An exception nobody planned
      // for (a store write, a pin) must be settled from the live tree rather
      // than leave a journal that claims a live run which never started.
      let reconciliation;
      try {
        const pending = await this.store.get(id);
        reconciliation = await this.#reconcileIntegration(pending);
        if (reconciliation.integrationOutcome === 'applied') {
          await this.#pinIntegrated(pending, reconciliation.primaryAfter);
        }
      } catch (error) {
        if (!plan) throw error;
        throw await this.#abandonApplyVerify(id, error);
      }
      if (reconciliation.integrationOutcome !== 'applied') {
        await this.store.update(id, { ...reconciliation, ...clearApplyVerify });
        throw new Error(reconciliation.integrationOutcome === 'uncertain' ? INTEGRATION_UNCERTAIN : 'the diff was not applied');
      }
      if (plan) {
        // The diff is in the primary but no status is published: it stays what
        // it was until the command decides, and the journal (applyVerifyIntent
        // plus its phase) is what a crash from here on is recovered from.
        const verifying = { ...record, phase: 'verifying', verifyStartedAt: this.now().toISOString() };
        try {
          await this.store.update(id, { ...reconciliation, integrationFiles: integrated.files || [], applyVerify: verifying });
          await this.store.event(id, { type: 'apply-verify-started', command: record.command.slice(0, 200), timeoutSec: plan.timeoutSec });
        } catch (error) {
          throw await this.#abandonApplyVerify(id, error);
        }
        const outcome = await this.#runApplyVerify(job, {
          plan,
          paths,
          evidence,
          record: verifying,
          reconciliation,
          integrated,
          controller,
        });
        return format ? { ...outcome, format } : outcome;
      }
      const appliedAt = this.now().toISOString();
      const done = await this.store.update(id, {
        ...reconciliation,
        integrationFiles: integrated.files || [],
        status: 'DONE_UNVERIFIED',
        finalStatus: 'DONE_UNVERIFIED',
        // `error` is cleared below, so a FAILED job's cause is kept here.
        appliedUnverified: { at: appliedAt, previousStatus: job.status, verifiedBy: evidence, ...(failure ? { failure } : {}) },
        // The primary has acted on an earlier applyThenVerify outcome (it fixed
        // the cause, or vouches for the diff itself): it no longer describes
        // the job, and "reverted, apply again" would contradict the apply.
        applyVerify: undefined,
        error: undefined,
        integrationConflict: undefined,
      });
      await this.store.writeArtifact(id, 'report.md', this.report(done));
      await this.store.event(id, { type: 'applied-unverified', previousStatus: job.status, files: (integrated.files || []).length });
      return {
        dryRun: false,
        applied: true,
        files: paths,
        ...(scratchFiles(job) ? { scratchFiles: scratchFiles(job) } : {}),
        previousStatus: job.status,
        status: 'DONE_UNVERIFIED',
        ...(failure ? { failure } : {}),
      };
    } finally {
      detachSignal?.();
      if (cancellationWatch) clearInterval(cancellationWatch);
      if (controller && this.controllers.get(id) === controller) {
        this.controllers.delete(id);
        // The marker was addressed to this run and must not refuse the next apply.
        await this.store.clearCancel?.(id).catch(() => {});
      }
      try {
        await this.leases.release?.(id, { ownerNonce: leaseOwnerNonce });
      } catch {}
    }
  }
  /**
   * Run the caller's command against the just-applied primary and decide: pass
   * leaves the job DONE_UNVERIFIED with the command, exit status and output
   * tail as the primary's own check (never "server-verified"); anything else
   * reverts the diff through the ordinary revert machinery, proves the revert
   * from the live tree, and puts the job back as apply-eligible as it was.
   * Whatever cannot be restored cleanly is published and thrown loudly: the
   * apply never leaves a half state that only a lost response could explain.
   * The caller holds the lease and owns the controller for the whole call.
   */
  async #runApplyVerify(job, { plan, paths, evidence, record, reconciliation, integrated, controller }) {
    const id = job.id;
    const requireSandbox = !plan.policyOnly;
    const startedMs = Date.now();
    try {
      let run;
      let thrown;
      if (!controller.signal.aborted) {
        try {
          if (plan.location === 'scratch')
            run = await this.#scratchApplyVerify(job, { plan, reconciliation, signal: controller.signal, requireSandbox });
          else {
            const gitDir = await this.#gitDir(job.repoPath);
            run = await this.runner.verify(plan.command, {
              cwd: job.repoPath,
              gitDir,
              signal: controller.signal,
              // Never the job's own network grant: this runs worker-authored code
              // against the whole primary checkout, including gitignored local
              // data the isolated-worktree verifier never saw.
              allowNetwork: false,
              denyRead: job.denyRead || [],
              // Read-only primary: only the per-run temp directory is writable.
              writablePaths: [],
              ...interpreterPathsOption(job),
              ...developerDirOption(job),
              allowGitPointerMetadata: true,
              allowRootMetadata: true,
              requireSandbox,
              timeoutMs: plan.timeoutSec * 1000,
            });
          }
        } catch (error) {
          thrown = error;
        }
      }
      const classified = classifyApplyVerifyRun(thrown !== undefined ? { thrown } : (run ?? null), {
        requireSandbox,
        aborted: controller.signal.aborted,
      });
      const tolerance =
        classified.outcome === 'FAILED' && plan.tolerate?.length
          ? tolerateFailures(run?.result, plan.tolerate, { roots: [job.repoPath], testOutput: plan.testOutput })
          : undefined;
      const toleratedPass = tolerance?.pass === true;
      // Unparseable output with no repository testOutput: derive templates that would make it parseable.
      let toleranceSuggestion;
      if (tolerance && !toleratedPass && tolerance.reason === 'unparseable-output' && !plan.testOutput) {
        try {
          toleranceSuggestion = cleanTestOutputSuggestion(
            suggestTestOutput([run?.result?.stdout, run?.result?.stderr].filter((part) => typeof part === 'string' && part).join('\n')),
          );
        } catch {
          toleranceSuggestion = undefined;
        }
      }
      const finishedAt = this.now().toISOString();
      const { phase: _phase, ...base } = record;
      const result = {
        ...base,
        outcome: toleratedPass ? 'PASSED' : classified.outcome,
        ...(classified.exitCode !== undefined ? { exitCode: classified.exitCode } : {}),
        durationMs: classified.durationMs ?? Date.now() - startedMs,
        ...(classified.sandbox ? { ranUnder: classified.sandbox } : {}),
        ...(classified.error ? { error: classified.error } : {}),
        // A tolerated run keeps its real (non-zero) exit code and names the
        // failures the caller accepted; a rejected tolerance keeps the failure
        // and says why it was not applied.
        ...(tolerance && plan.testOutput
          ? { toleranceFormat: plan.testOutputSource === 'inferred' ? 'inferred-testOutput' : 'repo-testOutput' }
          : {}),
        ...(toleratedPass
          ? { tolerated: tolerance.tolerated, ...(tolerance.unused.length ? { toleratedUnused: tolerance.unused } : {}) }
          : tolerance
            ? {
                toleranceRejected: tolerance.reason,
                ...(tolerance.untolerated?.length ? { toleranceUntolerated: tolerance.untolerated } : {}),
                ...(toleranceSuggestion ? { toleranceSuggestion } : {}),
              }
            : {}),
        outputTail: this.#storedText(applyVerifyTail(run?.result)),
        finishedAt,
      };
      // The command, a policy-only write, or a person may have touched the
      // primary while it ran. Job-owned drift (or a branch/HEAD/index move)
      // makes a reverse patch unsafe and a pass untrustworthy; edits to other
      // files are tolerated, reported, and left alone.
      let drift;
      let others = [];
      try {
        const state = await this.#primaryState(job, paths);
        const intact = this.#sameSelectedTreePaths(job.repoPath, reconciliation.primaryAfter, state.primaryTree, paths);
        const { stable } = state;
        let changed = [];
        if (this.snapshots.files) {
          try {
            changed = (await this.snapshots.files(job.repoPath, reconciliation.primaryAfter, state.primaryTree)).map((file) => file.path);
          } catch {}
        }
        const owned = new Set(paths);
        others = changed.filter((path) => !owned.has(path)).slice(0, 20);
        if (!intact || !stable) {
          const touched = changed.filter((path) => owned.has(path));
          drift = {
            reason: !stable
              ? 'branch, HEAD, or the index of a job-owned file changed'
              : `job-owned path changed${touched.length ? `: ${touched.slice(0, 10).join(', ')}` : ''}`,
            changed: touched.slice(0, 20),
          };
        }
      } catch {
        drift = { reason: 'the primary state could not be re-read', changed: [] };
      }
      if (!drift && result.outcome === 'PASSED') {
        const passed = { ...result, ...(others.length ? { primaryChangedDuringVerify: others } : {}) };
        const failure = job.status === 'FAILED' ? this.#failureOrigin(job) : undefined;
        const done = await this.store.update(id, {
          applyVerifyIntent: false,
          applyVerify: passed,
          status: 'DONE_UNVERIFIED',
          finalStatus: 'DONE_UNVERIFIED',
          appliedUnverified: {
            at: finishedAt,
            previousStatus: job.status,
            verifiedBy: evidence,
            applyThenVerify: {
              command: passed.command,
              outcome: 'PASSED',
              exitCode: passed.exitCode,
              ...(toleratedPass ? { tolerated: passed.tolerated } : {}),
            },
            ...(failure ? { failure } : {}),
          },
          error: undefined,
          integrationConflict: undefined,
        });
        await this.store.writeArtifact(id, 'report.md', this.report(done));
        await this.store.event(id, {
          type: 'applied-unverified',
          previousStatus: job.status,
          files: paths.length,
          applyThenVerify: 'PASSED',
          ...(toleratedPass ? { tolerated: passed.tolerated.length } : {}),
        });
        return {
          dryRun: false,
          applied: true,
          files: paths,
          ...(scratchFiles(job) ? { scratchFiles: scratchFiles(job) } : {}),
          previousStatus: job.status,
          status: 'DONE_UNVERIFIED',
          ...(failure ? { failure } : {}),
          applyThenVerify: this.#applyVerifyResult(passed),
        };
      }
      if (drift) {
        const unresolved = {
          ...result,
          outcome: 'PRIMARY_CHANGED',
          commandOutcome: classified.outcome,
          reverted: false,
          autoRevertError: `no automatic revert was attempted because ${drift.reason}; reverting could overwrite those changes`,
          ...(drift.changed.length ? { changed: drift.changed } : {}),
        };
        throw await this.#publishApplyVerifyUnresolved(job, unresolved, evidence);
      }
      // Anything that is not a pass, with the primary exactly as applied.
      await this.store.update(id, { applyVerify: { ...result, phase: 'reverting' } });
      try {
        await this.#revert(id, { apply: true, auto: true });
      } catch (error) {
        throw await this.#publishApplyVerifyUnresolved(
          job,
          { ...result, reverted: false, autoRevertError: String(error?.message || error).slice(0, 500) },
          evidence,
        );
      }
      let primaryRestoredExactly;
      if (!others.length && validGitObjectId(integrated?.primaryBefore) && this.snapshots.create) {
        try {
          primaryRestoredExactly = (await this.snapshots.create(job.repoPath)) === integrated.primaryBefore;
        } catch {}
      } else if (others.length) primaryRestoredExactly = false;
      const restored = {
        ...result,
        reverted: true,
        revertVerified: true,
        ...(primaryRestoredExactly !== undefined ? { primaryRestoredExactly } : {}),
        ...(others.length ? { primaryChangedDuringVerify: others } : {}),
      };
      const done = await this.store.update(id, {
        ...APPLY_RESET,
        after: job.after,
        noChanges: job.noChanges,
        integrationUncertain: job.integrationUncertain,
        applyVerifyIntent: false,
        applyVerify: restored,
      });
      await this.store.writeArtifact(id, 'report.md', this.report(done));
      await this.store.event(id, { type: 'apply-verify-reverted', outcome: result.outcome, exitCode: result.exitCode });
      return {
        dryRun: false,
        applied: false,
        reverted: true,
        files: paths,
        previousStatus: job.status,
        status: job.status,
        applyThenVerify: this.#applyVerifyResult(restored),
        message:
          `applyThenVerify ${result.outcome}; the diff was REVERTED and the primary's job-owned paths are verified identical to before` +
          (primaryRestoredExactly === false ? ' (other primary files changed during verification and were left alone)' : ''),
      };
    } catch (error) {
      if (error?.applyVerifyReported) throw error;
      throw await this.#abandonApplyVerify(id, error);
    }
  }
  /**
   * applyThenVerifyFormat: run the caller's formatter on the job's recorded
   * result in a private worktree (writable, sandboxed, no network), before
   * anything is applied. The formatter may only rewrite files this job changed;
   * a failure, a timeout, a cancel or any other changed path refuses the apply
   * with the retained diff untouched. When it rewrote something, the retained
   * diff is recaptured from the formatted tree (patch.diff, revert.diff and the
   * recorded snapshots together), exactly as a worker result is captured, so
   * the read-only check that follows judges what actually lands and a revert
   * is still exact. The formatted diff is kept when that check fails.
   */
  async #formatRetainedDiff(job, { plan, paths, signal }) {
    const refused = (why, tail = '') =>
      new Error(
        `applyThenVerifyFormat ${why}; nothing was applied and the retained diff is unchanged${tail ? `. Output tail:\n${tail}` : ''}`,
      );
    const command = this.#recordedCommand(plan.format);
    const startedMs = Date.now();
    const workspace = await this.config.isolation.create({
      repoPath: job.repoPath,
      baselineTree: job.before,
      seedTree: job.workspaceAfter,
    });
    if (!workspace?.path || typeof workspace.path !== 'string') throw refused('could not create a private copy of the job result');
    try {
      // Recorded before anything runs in it, so a crash leaves a path the job's cleanup can find.
      await this.store.update(job.id, { applyVerifyScratchPath: workspace.path });
      const cwd = workspace.path;
      let run, thrown;
      try {
        run = await this.runner.verify(plan.format, {
          cwd,
          gitDir: await this.#gitDir(cwd),
          signal,
          allowNetwork: false,
          denyRead: job.denyRead || [],
          // A disposable copy: only the job-changed files are read back from it.
          writablePaths: [join(cwd, '**')],
          readablePaths: [dirname(cwd), ...isolatedDependencyReadPaths(cwd, job.repoPath)],
          ...interpreterPathsOption(job),
          ...developerDirOption(job),
          allowGitPointerMetadata: true,
          allowRootMetadata: true,
          requireSandbox: true,
          timeoutMs: plan.timeoutSec * 1000,
        });
      } catch (error) {
        thrown = error;
      }
      const classified = classifyApplyVerifyRun(thrown !== undefined ? { thrown } : (run ?? null), {
        requireSandbox: true,
        aborted: signal?.aborted === true,
      });
      if (classified.outcome !== 'PASSED') {
        const how =
          classified.outcome === 'CANCELLED'
            ? 'was cancelled'
            : classified.outcome === 'TIMED_OUT'
              ? `timed out after ${plan.timeoutSec}s`
              : classified.outcome === 'NOT_RUN'
                ? `did not run (${classified.error || 'unknown'})`
                : `failed (exit ${classified.exitCode ?? 'unknown'})`;
        throw refused(how, this.#storedText(applyVerifyTail(run?.result)).slice(-2_000));
      }
      const formattedTree = workspace.snapshot({ pin: false });
      const delta = diffTreeFiles(job.repoPath, job.workspaceAfter, formattedTree);
      const durationMs = classified.durationMs ?? Date.now() - startedMs;
      if (!delta.length) {
        await this.store.event(job.id, { type: 'apply-format', changed: 0 }).catch(() => {});
        return { format: { command, changed: [], durationMs } };
      }
      const jobFiles = new Set(paths);
      const outside = delta.filter((file) => !jobFiles.has(file.path) || file.status !== 'M');
      if (outside.length)
        throw refused(
          `may only rewrite files this job changed, and it changed, added or removed ${outside.length} other path${outside.length === 1 ? '' : 's'} (${outside
            .slice(0, 10)
            .map((file) => file.path)
            .join(', ')}${outside.length > 10 ? ', ...' : ''}). Name the job's files in the command instead of formatting the whole tree`,
        );
      const change = workspace.changes(formattedTree);
      // Only job-changed files moved, so the scope audit of the worker's result still holds for every other path.
      const ownedBefore = new Set((job.files || []).map((file) => file.path));
      const stillChanged = new Set(change.files.map((file) => file.path));
      const revertPaths = paths.filter((path) => stillChanged.has(path));
      if (!revertPaths.length) throw refused('left none of the job changes in place');
      const revertPatch = await this.snapshots.diff(job.repoPath, job.before, formattedTree, { paths: revertPaths, literalPaths: true });
      const changed = delta.map((file) => file.path).sort();
      let updated = await this.#captureIsolatedWorkspace(job, formattedTree, {
        allPatch: change.patch,
        revertPatch,
        owned: change.files.filter((file) => ownedBefore.has(file.path)),
        all: change.files,
        violations: [],
        revertPaths,
        discardedEphemeralOutputs: job.discardedEphemeralOutputs || [],
        verifierMutations: [],
      });
      updated = this.validatePersisted(
        await this.store.update(job.id, {
          applyFormat: { command, changed: changed.slice(0, MAX_APPLY_FORMAT_FILES), at: this.now().toISOString(), durationMs },
        }),
      );
      await this.store.writeArtifact(job.id, 'report.md', this.report(updated));
      await this.store.event(job.id, { type: 'apply-format', changed: changed.length }).catch(() => {});
      return {
        job: updated,
        format: { command, changed: changed.slice(0, 50), ...(changed.length > 50 ? { changedCount: changed.length } : {}), durationMs },
      };
    } finally {
      let removed = false;
      try {
        if (typeof workspace.cleanup === 'function') removed = workspaceCleanupSucceeded(await workspace.cleanup());
      } catch {
        // The persisted path stays so the job's own cleanup retries it.
      }
      if (removed) await this.store.update(job.id, { applyVerifyScratchPath: undefined }).catch(() => {});
    }
  }
  /**
   * applyThenVerifyIn "scratch": the command runs in a disposable private
   * worktree of the just-applied primary tree (tracked and untracked
   * non-ignored files, the primary node_modules linked read-only), writable
   * everywhere but .git and node_modules, and never in the primary itself. The
   * primary stays exactly as applied, so the pass/revert decision is unchanged.
   */
  async #scratchApplyVerify(job, { plan, reconciliation, signal, requireSandbox }) {
    if (!validGitObjectId(reconciliation?.primaryAfter))
      throw new Error('the applied primary tree is unknown; no scratch copy can be made');
    const workspace = await this.config.isolation.create({ repoPath: job.repoPath, baselineTree: reconciliation.primaryAfter });
    if (!workspace?.path || typeof workspace.path !== 'string') throw new Error('could not create a scratch copy of the primary');
    try {
      // Recorded before anything runs in it, so a crash leaves a path the job's cleanup can find.
      await this.store.update(job.id, { applyVerifyScratchPath: workspace.path });
      const cwd = workspace.path;
      return await this.runner.verify(plan.command, {
        cwd,
        gitDir: await this.#gitDir(cwd),
        signal,
        allowNetwork: false,
        denyRead: job.denyRead || [],
        // The copy is disposable and never integrated: the whole tree is writable.
        writablePaths: [join(cwd, '**')],
        readablePaths: [dirname(cwd), ...isolatedDependencyReadPaths(cwd, job.repoPath)],
        ...interpreterPathsOption(job),
        ...developerDirOption(job),
        allowGitPointerMetadata: true,
        allowRootMetadata: true,
        requireSandbox,
        timeoutMs: plan.timeoutSec * 1000,
      });
    } finally {
      let removed = false;
      try {
        if (typeof workspace.cleanup === 'function') removed = workspaceCleanupSucceeded(await workspace.cleanup());
      } catch {
        // The persisted path stays so the job's own cleanup retries it.
      }
      if (removed) await this.store.update(job.id, { applyVerifyScratchPath: undefined }).catch(() => {});
    }
  }
  /**
   * Text exactly as the store will persist it (its key/shape redaction, then
   * the literal secrets), so what the apply call returns and what is stored
   * and reported can never differ by a credential the lighter text redactor
   * does not recognize.
   */
  #storedText(text) {
    return redactText(redactTokenShapes(text), this.store?.secrets || []);
  }
  /**
   * The command as journaled: redacted and clipped, so the stored record is
   * bounded however much the store's redaction would grow a long command.
   * The command that runs is always the caller's own text, never this display.
   */
  #recordedCommand(command) {
    const stored = this.#storedText(command);
    return stored.length > APPLY_VERIFY_RECORD_COMMAND ? `${stored.slice(0, APPLY_VERIFY_RECORD_COMMAND)}…` : stored;
  }
  /** What the apply call itself returns: the bounded view plus the evidence tail. */
  #applyVerifyResult(record) {
    return { ...publicApplyVerify(record), outputTail: record.outputTail || '' };
  }
  /**
   * The command finished (or the revert failed) and the diff is STILL in the
   * primary: publish that as the durable truth (status DONE_UNVERIFIED, applied,
   * a report that says the verification did not pass) and return the error the
   * caller must throw. Never returns normally without having tried to record it.
   */
  async #publishApplyVerifyUnresolved(job, record, evidence) {
    const id = job.id;
    const label = record.outcome === 'PRIMARY_CHANGED' ? record.commandOutcome : record.outcome;
    const reason =
      record.outcome === 'PRIMARY_CHANGED'
        ? `${record.autoRevertError}${label === 'PASSED' ? '; the command passed but is not trusted' : ''}`
        : record.autoRevertError;
    const message = `applyThenVerify ${label} and the automatic revert did NOT complete (${reason}). The diff is STILL APPLIED to the primary checkout (job ${id}); inspect it and run offload_revert (dry run first).`;
    let published = '';
    try {
      const failure = job.status === 'FAILED' ? this.#failureOrigin(job) : undefined;
      const done = await this.store.update(id, {
        applyVerifyIntent: false,
        applyVerify: record,
        status: 'DONE_UNVERIFIED',
        finalStatus: 'DONE_UNVERIFIED',
        appliedUnverified: {
          at: record.finishedAt,
          previousStatus: job.status,
          verifiedBy: evidence,
          applyThenVerify: { command: record.command, outcome: record.outcome },
          ...(failure ? { failure } : {}),
        },
        error: message.slice(0, 1500),
        integrationConflict: undefined,
      });
      await this.store.writeArtifact(id, 'report.md', this.report(done));
      await this.store.event(id, { type: 'apply-verify-revert-failed', outcome: record.outcome, commandOutcome: record.commandOutcome });
    } catch (error) {
      published = ` The durable record could not be updated (${String(error?.message || error).slice(0, 200)}); it is left for recovery.`;
    }
    const tail = String(record.outputTail || '').slice(-1500);
    return Object.assign(new Error(`${message}${published}${tail ? ` Output tail:\n${tail}` : ''}`), { applyVerifyReported: true });
  }
  /**
   * An exception nobody planned for after the primary was mutated. The live
   * tree, not the exception, says whether the diff is still applied.
   */
  async #abandonApplyVerify(id, cause) {
    const detail = String(cause?.message || cause).slice(0, 300);
    let applied = true;
    try {
      const current = await this.store.get(id);
      const reconciliation = await this.#reconcileIntegration(current);
      const settled = this.#applyVerifySettlement(current, reconciliation, { outcome: 'INTERRUPTED', error: detail });
      applied = settled.applied;
      const done = await this.store.update(id, { ...settled.changes, status: settled.finalStatus, finalStatus: settled.finalStatus });
      await this.store.writeArtifact(id, 'report.md', this.report(done));
    } catch {}
    return new Error(
      `applyThenVerify stopped unexpectedly (${detail}); ${applied ? `the diff may STILL BE APPLIED to the primary checkout (job ${id}): inspect it and run offload_revert (dry run first)` : 'the diff is not applied'}`,
    );
  }
  /**
   * Decide the record of an interrupted applyThenVerify run from the live tree
   * (a reconciliation of the integration journal): crash recovery and an
   * unexpected exception share this. It never claims PASSED.
   */
  #applyVerifySettlement(job, reconciliation, { outcome = 'INTERRUPTED', error } = {}) {
    const journal = job.applyVerify && typeof job.applyVerify === 'object' ? job.applyVerify : {};
    const { phase: _phase, ...rest } = journal;
    const applied = reconciliation.integrationOutcome === 'applied';
    const previousStatus = final(journal.previousStatus)
      ? journal.previousStatus
      : final(job.applyPreviousStatus)
        ? job.applyPreviousStatus
        : 'FAILED';
    const at = this.now().toISOString();
    const clear = { applyVerifyIntent: false, revertIntent: false, integrationIntent: false };
    if (applied) {
      const record = { ...rest, outcome, reverted: false, finishedAt: at, ...(error ? { autoRevertError: error } : {}) };
      // The record is read before anything cleared its error, so it still names the FAILED cause.
      const failure = previousStatus === 'FAILED' && job.status === 'FAILED' ? this.#failureOrigin(job) : undefined;
      return {
        applied: true,
        finalStatus: 'DONE_UNVERIFIED',
        changes: {
          ...reconciliation,
          ...clear,
          revertOutcome: undefined,
          revertUncertain: false,
          applyVerify: record,
          appliedUnverified: {
            at,
            previousStatus,
            verifiedBy: typeof job.applyVerifiedBy === 'string' ? job.applyVerifiedBy.slice(0, MAX_VERIFIED_BY) : '',
            applyThenVerify: { command: record.command, outcome },
            ...(failure ? { failure } : {}),
          },
        },
      };
    }
    if (reconciliation.integrationOutcome === 'uncertain')
      return {
        applied: false,
        finalStatus: 'FAILED',
        changes: {
          ...reconciliation,
          ...clear,
          applyVerify: { ...rest, outcome, reverted: false, finishedAt: at },
          error: 'applyThenVerify outcome is uncertain; inspect primary changes manually',
        },
      };
    return {
      applied: false,
      finalStatus: previousStatus,
      changes: {
        ...APPLY_RESET,
        ...clear,
        integrationOutcome: undefined,
        integrationUncertain: false,
        applyVerify: { ...rest, outcome, reverted: true, finishedAt: at },
      },
    };
  }
  /**
   * Every precondition of a repair or continuation (these throw, and otherwise
   * only produce the plan): the fixed assertion allowance, the cumulative
   * budget, and the defects the worker will actually see.
   */
  async #repairPlan(id, job, defects, { continuation, assertionPaths }) {
    if (continuation) {
      // Continuation exists so a worker that ran out of turns/cost/time keeps
      // its work. A verifier failure is a different problem with a different
      // tool (offload_repair names the defects), and a FAILED or TIMEOUT job
      // with nothing in scope has nothing worth keeping. A BUDGET stop before
      // the first edit does: what the worker read is in its conversation, and
      // a fresh job would pay for those reads again. A FAILED round is resumable only for
      // the worker-side causes the loop names (default-deny, see failure.mjs):
      // specific transcript corruption is also recoverable; every other
      // provider, protocol, scope or integrity failure stays default-deny.
      if (job.status === 'FAILED' && loopedAgain(job))
        throw new Error(
          'the same tool call looped again after an earlier round; use offload_repair with a concrete change of approach, or start a fresh job',
        );
      if (!['BUDGET', 'TIMEOUT'].includes(job.status) && !continuableFailure(job))
        throw new Error(
          `only a job that stopped on BUDGET or TIMEOUT, or that FAILED on transcript corruption or in a continuable worker-side way (${FAILURE_KINDS.join(', ')}), can be continued (this one is ${job.status}); use offload_repair for defects`,
        );
      if ((!Array.isArray(job.files) || !job.files.length) && job.status !== 'BUDGET' && !retryableTranscriptFailure(job))
        throw new Error('job has no in-scope changes to continue from; start a fresh job');
      // A cap stop can happen below the nominal cap (a request reservation the
      // remaining budget cannot cover), so "not yet exhausted" is not proof
      // that another round would get further.
      if (job.status === 'BUDGET' && continuation.extraTurns === undefined && continuation.extraUsd === undefined)
        throw new Error('a BUDGET stop needs extraTurns and/or extraUsd for the cap that stopped the job');
    }
    // A queued recovery has an intentionally constrained transcript and a
    // consumed recovery may already have issued a billable provider POST.
    // Never append a repair task to either ambiguity boundary. A continuation
    // may resume a queued, never-sent recovery as-is (queuedRecoveryResumable).
    // A named assertion pass replays nothing: it starts a fresh conversation
    // (the old transcript stays for audit), so neither boundary applies to it.
    const freshAssertionPass = assertionPaths !== undefined && !continuation;
    const blocker = freshAssertionPass ? undefined : continuationBlocker(job, { forContinuation: !!continuation });
    if (blocker) throw new Error(blocker);
    // Legacy records without a replayability marker need inspection before
    // accepting raised caps, consuming a repair round or recreating a workspace.
    if (job.transcriptReplayable !== true && !freshAssertionPass) {
      const messages = await this.store.readMessages?.(id);
      if (hasProviderProtocolState(messages))
        throw new Error('durable transcript reasoning is unavailable for safe provider replay; start a fresh job');
    }
    if (job.applied === true) throw new Error('an applied job cannot be repaired; start a new job from the current primary tree');
    if (job.workspaceRetained === true)
      throw new Error('capture the retained worker work with offload_apply (dry run) before repairing or continuing');
    if (job.integrationIntent === true || job.revertIntent === true || job.integrationUncertain === true || job.revertUncertain === true)
      throw new Error('a job with an unresolved primary mutation outcome cannot be repaired; inspect the primary tree and start a new job');
    if (job.scopeViolations?.length || job.verifierMutations?.length)
      throw new Error('a job with scope or verifier-authorship violations cannot be repaired; start a fresh job');
    if (job.verify && !verifierUsedMacosSandbox(job.verify))
      throw new Error('jobs with a policy-only or unknown verifier result require a fresh start');
    if (await this.store.cancelRequested?.(id)) throw new Error('job was cancelled');
    if ((job.rounds || 0) >= (job.maxRepairRounds ?? 2)) throw new Error('maximum repair rounds reached');
    // A continuation raises the cumulative caps by an explicit, bounded amount
    // and is otherwise subject to every limit a repair is: it consumes one of
    // the job's rounds, and turns/cost stay cumulative across the whole job.
    let assertionRepair;
    if (assertionPaths !== undefined) {
      // The failing assertion is named from a check the server ran: a failed,
      // reverted applyThenVerify in the primary, or the job's own sandboxed verifier.
      const applyCheckFailed = job.applyVerify?.outcome === 'FAILED' && job.applyVerify?.reverted === true;
      const serverVerifyFailed = job.verify?.verdict === 'FAIL' && verifierUsedMacosSandbox(job.verify);
      if (continuation || !this.isolated || !(applyCheckFailed || serverVerifyFailed))
        throw new Error(
          "assertionPaths requires a failed check the server ran: an automatically reverted applyThenVerify, or the job's own sandboxed verifier",
        );
      if (
        !Array.isArray(assertionPaths) ||
        !assertionPaths.length ||
        assertionPaths.length > 8 ||
        new Set(assertionPaths).size !== assertionPaths.length ||
        !assertionPaths.every(
          (path) =>
            typeof path === 'string' &&
            safeRevertPath(path) &&
            !/[?*\[\]{}!]/.test(path) &&
            matchesAny(path, job.ownedPaths || []) &&
            job.files?.some((file) => file.path === path),
        )
      )
        throw new Error('assertionPaths must name 1-8 distinct literal files changed and owned by this job');
      if (job.assertionRepair) throw new Error('the fixed assertion repair allowance has already been used');
      assertionRepair = {
        paths: assertionPaths,
        allowanceUsd: 0.5,
        maxTurns: 6,
        round: (job.rounds || 0) + 1,
        transcriptStart: ((await this.store.readMessages?.(id)) || []).length,
      };
    }
    const budget = assertionRepair
      ? {
          ...job.budget,
          maxUsd: Math.min(10_000, (job.costUsd || 0) + assertionRepair.allowanceUsd),
          maxTurns: Math.min(1000, (job.turns || 0) + assertionRepair.maxTurns),
        }
      : continuation
        ? this.#raisedBudget(job, continuation)
        : job.budget;
    if (
      (budget?.maxTurns != null && (job.turns || 0) >= budget.maxTurns) ||
      (budget?.maxUsd != null && (job.costUsd || 0) >= budget.maxUsd)
    )
      throw new Error(
        continuation
          ? 'cumulative job budget still exhausted after the requested increase; pass extraTurns and/or extraUsd for the cap that stopped the job'
          : 'cumulative job budget exhausted',
      );
    // The stop recorded what the cheapest projection of the next request
    // reserves. A raise below it would spend one of the job's rounds on the
    // same stop, without a provider call.
    const reserves =
      continuation && job.status === 'BUDGET' && job.budgetStop?.cap === 'reservation' ? job.budgetReservation?.requiredUsd : undefined;
    if (Number.isFinite(reserves) && reserves > 0 && budget?.maxUsd != null && budget.maxUsd - (job.costUsd || 0) < reserves)
      throw new Error(
        `the raised budget leaves $${Math.max(0, budget.maxUsd - (job.costUsd || 0)).toFixed(2)}, below the $${reserves.toFixed(2)} the next request of this conversation reserves; pass extraUsd of at least ${(Math.ceil((reserves - (job.budget?.maxUsd ?? 0) + (job.costUsd || 0)) * 100) / 100).toFixed(2)} (several times that to get work done)`,
      );
    // A worker-side FAILED continuation tells the worker what actually went
    // wrong (the loop guard's failing call); the primary's note is kept.
    const effective = continuation && job.status === 'FAILED' ? [failureContinueDefect(job), ...defects.slice(1)] : defects;
    return { assertionRepair, budget, effective };
  }
  #raisedBudget(job, { extraTurns, extraUsd }) {
    const budget = { ...(job.budget || {}) };
    if (extraTurns !== undefined && budget.maxTurns != null) budget.maxTurns += extraTurns;
    if (extraUsd !== undefined && budget.maxUsd != null) budget.maxUsd = Math.round((budget.maxUsd + extraUsd) * 1e6) / 1e6;
    if (budget.maxTurns > MAX_RESULT_TURNS)
      throw new Error(
        `raised maxTurns ${budget.maxTurns} exceeds the cumulative ceiling of ${MAX_RESULT_TURNS}; use a smaller extraTurns or start a fresh job`,
      );
    if (budget.maxUsd > MAX_RESULT_COST)
      throw new Error(
        `raised maxUsd ${budget.maxUsd} exceeds the cumulative ceiling of ${MAX_RESULT_COST}; use a smaller extraUsd or start a fresh job`,
      );
    // The raised caps must still satisfy the request validator that guards
    // every persisted record (ceilings on turns and cost).
    this.validate({ ...jobInput(job), budget });
    return budget;
  }
  async revert(id, { apply = false } = {}) {
    return this.#revert(id, { apply });
  }
  /**
   * Record changes that retire an applyThenVerify outcome once the primary has
   * reverted the job by hand: the record, the "STILL APPLIED" error it left
   * behind, and the report's pointer to it. Nothing for a job with none.
   */
  #supersededApplyVerify(job) {
    const stale = job?.applyVerify !== undefined || (typeof job?.error === 'string' && job.error.startsWith('applyThenVerify '));
    if (!stale) return {};
    const { applyThenVerify: _gone, ...applied } =
      job.appliedUnverified && typeof job.appliedUnverified === 'object' ? job.appliedUnverified : {};
    return {
      applyVerify: undefined,
      ...(typeof job.error === 'string' && job.error.startsWith('applyThenVerify ') ? { error: undefined } : {}),
      ...(job.appliedUnverified ? { appliedUnverified: applied } : {}),
    };
  }
  /**
   * `auto` is applyThenVerify reverting its own diff while it still owns the
   * job; every other caller is refused while such a run is in progress, so a
   * manual revert can never race the command or the automatic revert.
   */
  async #revert(id, { apply = false, auto = false } = {}) {
    // This is a destructive boundary. JSON Schema metadata in an MCP client is
    // advisory, and embedded callers can bypass it entirely, so only a literal
    // boolean true may authorize applying a reverse patch.
    if (typeof apply !== 'boolean') throw new Error('apply must be boolean');
    let job = this.validatePersisted(await this.store.get(id));
    if (job.mode === 'report') throw new Error('report jobs never integrate into the primary checkout and cannot be reverted');
    if (!auto) job = await this.#settleOrphanedApplyVerify(job);
    if (!auto && job.applyVerifyIntent === true)
      throw new Error(
        this.#applyInFlight(job) ? 'an applyThenVerify run is in progress for this job; wait for it to finish' : APPLY_VERIFY_UNRECOVERED,
      );
    // A manual revert is the primary acting on an earlier applyThenVerify
    // outcome (typically "STILL APPLIED"); it is superseded in the same write
    // that records the revert, so no record claims otherwise afterwards.
    const supersede = (state) => (auto ? {} : this.#supersededApplyVerify(state));
    if (job.revertIntent === true) {
      const reconciliation = await this.#reconcileRevert(job);
      job = this.validatePersisted(
        await this.store.update(id, { ...reconciliation, ...(reconciliation.revertOutcome === 'reverted' ? supersede(job) : {}) }),
      );
      if (reconciliation.revertOutcome === 'reverted') {
        return apply ? { dryRun: false, applied: true, alreadyReverted: true } : { dryRun: true, applied: false, alreadyReverted: true };
      }
      if (reconciliation.revertOutcome === 'uncertain')
        throw new Error('reverse patch outcome is uncertain; inspect primary changes manually');
    }
    if (job.integrationIntent === true) {
      const reconciliation = await this.#reconcileIntegration(job);
      job = this.validatePersisted(await this.store.update(id, reconciliation));
      if (reconciliation.integrationOutcome !== 'applied') throw new Error('cannot revert a job with an unresolved integration outcome');
    }
    if (!final(job.status)) throw new Error('cannot revert a running job');
    // Until worktree isolation guarantees the outside-scope edits were never
    // applied in this checkout, any attribution violation makes every revert
    // unsafe, including a dry run.
    if (Array.isArray(job.scopeViolations) && job.scopeViolations.length) throw new Error('cannot revert a job with scope violations');
    if (job.applied !== true) throw new Error('cannot revert a job that was not applied to the primary working tree');
    if (job.revertedAt) throw new Error('job patch has already been reverted');
    if (job.revertUncertain === true) throw new Error('cannot revert a job whose prior reverse-application outcome is uncertain');
    const revertPaths = job.revertFiles || job.files?.map((file) => file.path) || [];
    if (!safeRevertPaths(revertPaths)) throw new Error(`job has no safe owned patch to revert: ${revertPathsProblem(revertPaths)}`);
    if (job.workspacePath && primaryIndexChanged(job.repoPath, job.primaryIndexBefore, revertPaths))
      throw new Error('job patch is stale; primary index changed on a job-owned file');
    if (job.workspacePath) {
      const currentBranch = await this.#branch(job.repoPath);
      const currentHead = await this.#head(job.repoPath);
      if (currentBranch !== job.branch || currentHead !== job.head)
        throw new Error('job patch is stale; primary branch or HEAD changed since job started');
    }
    if (this.snapshots.create && job.after) {
      const current = await this.snapshots.create(job.repoPath);
      if (current !== job.after) {
        if (!this.snapshots.files) throw new Error('job patch is stale; working tree changed since job finished');
        const changed = await this.snapshots.files(job.repoPath, job.after, current);
        const touched = new Set(revertPaths);
        if (changed.some((file) => touched.has(file.path)))
          throw new Error('job patch is stale; a job-owned file changed since completion');
      }
    }
    const patch = this.store.readArtifactBytes
      ? await this.store.readArtifactBytes(id, 'revert.diff')
      : await this.store.readArtifact(id, 'revert.diff');
    if ((typeof patch !== 'string' && !Buffer.isBuffer(patch)) || patch.length === 0) throw new Error('job has no owned patch to revert');
    if (!this.config.applyPatch) throw new Error('patch applier unavailable');
    if (!apply) return this.config.applyPatch(job.repoPath, patch, { reverse: true, check: true });
    // Legacy/injected non-isolated managers have no private-worktree
    // baseline/index contract from which a post-crash state can be proven.
    // Real Core jobs are isolated; retain this compatibility path rather than
    // inventing a false reconciliation for adapter-only callers.
    if (!job.workspacePath) {
      const result = await this.config.applyPatch(job.repoPath, patch, { reverse: true, check: false });
      if (result?.applied) await this.store.update(id, { revertedAt: this.now().toISOString(), ...supersede(job) });
      return result;
    }
    // As with integration, journal the destructive boundary before it runs.
    // `primaryAfter` is the expected pre-revert state on the selected paths;
    // keep the workspace tree fallback for older but otherwise valid jobs.
    await this.store.update(id, {
      revertIntent: true,
      revertIntentAt: this.now().toISOString(),
      revertPaths,
      revertExpectedTree: job.primaryAfter || job.after || job.workspaceAfter,
    });
    try {
      const result = await this.config.applyPatch(job.repoPath, patch, { reverse: true, check: false });
      const pending = await this.store.get(id);
      const reconciliation = await this.#reconcileRevert(pending);
      await this.store.update(id, { ...reconciliation, ...(reconciliation.revertOutcome === 'reverted' ? supersede(pending) : {}) });
      if (reconciliation.revertOutcome === 'reverted') return { ...result, dryRun: false, applied: true };
      if (reconciliation.revertOutcome === 'not-reverted') throw new Error('reverse patch did not apply');
      throw new Error('reverse patch outcome is uncertain; inspect primary changes manually');
    } catch (error) {
      // A custom applier or the post-apply record write can throw after the
      // reverse patch has modified the working tree. Reconcile the journal
      // before reporting failure so a later call cannot falsely offer it
      // again as an unapplied/revertible patch.
      let pending;
      try {
        pending = await this.store.get(id);
      } catch {
        throw error;
      }
      if (!pending.revertIntent) throw error;
      const reconciliation = await this.#reconcileRevert(pending);
      await this.store.update(id, { ...reconciliation, ...(reconciliation.revertOutcome === 'reverted' ? supersede(pending) : {}) });
      if (reconciliation.revertOutcome === 'reverted') return { dryRun: false, applied: true };
      if (reconciliation.revertOutcome === 'uncertain')
        throw new Error('reverse patch outcome is uncertain; inspect primary changes manually');
      throw error;
    }
  }
  async #stageRecoveredTerminal(ops, job, status, changes) {
    return this.#updateIfCurrent(job, { ...changes, status: 'FINALIZING', finalStatus: status }, ops);
  }
  async #publishRecoveredTerminal(ops, job, status, changes, event) {
    const { get, update, writeArtifact } = ops;
    const staged = await this.#stageRecoveredTerminal(ops, job, status, changes);
    if (!staged) return null;
    if (!(await this.#recoveryMayClean(staged, get, { orphan: this.#orphanedApplyVerify(job) || this.#orphanedWorker(job) }))) return null;
    await this.cleanupWorkspace(job.id);
    const cleaned = await get(job.id);
    const done = {
      ...cleaned,
      status,
      finishedAt: cleaned.finishedAt || this.now().toISOString(),
      finalizedAt: cleaned.finalizedAt || this.now().toISOString(),
    };
    await writeArtifact(job.id, 'report.md', this.report(done));
    await this.store.event(job.id, event);
    return update(job.id, { status, finishedAt: done.finishedAt, finalizedAt: done.finalizedAt });
  }
  async #settleTerminalCleanupReservation(ops, job, event = { type: 'recovered-cleanup', status: job.recoveryTerminalStatus }) {
    const { get, writeArtifact } = ops;
    const terminalStatus = job.recoveryTerminalStatus;
    if (!final(terminalStatus)) return false;
    if (await this.#recoveryMayClean(job, get, { allowLiveNoLease: true })) {
      await this.cleanupWorkspace(job.id);
      const cleaned = await get(job.id);
      const done = {
        ...cleaned,
        status: terminalStatus,
        finishedAt: cleaned.finishedAt || this.now().toISOString(),
        finalizedAt: cleaned.finalizedAt || this.now().toISOString(),
      };
      // Keep the report aligned with the cleanup metadata that recovery just
      // persisted. If either publication fails, retain the FINALIZING
      // reservation so a later recovery retries rather than publishing a
      // terminal record with a permanently stale report artifact.
      await writeArtifact(job.id, 'report.md', this.report(done));
      await this.store.event(job.id, event);
      return !!(await this.#updateIfCurrent(
        job,
        {
          status: terminalStatus,
          finalStatus: terminalStatus,
          finishedAt: done.finishedAt,
          finalizedAt: done.finalizedAt,
          recoveryTerminalStatus: undefined,
        },
        ops,
      ));
    }
    // Do not strand a terminal record merely because a lease reappeared
    // while this recovery pass was reserving cleanup. The exact-CAS restore
    // leaves its new owner untouched and permits a later safe retry.
    await this.#updateIfCurrent(job, { status: terminalStatus, finalStatus: terminalStatus, recoveryTerminalStatus: undefined }, ops);
    return false;
  }
  /** A dead applyThenVerify run is settled from the live tree, never as a pass. Returns whether a terminal record was published. */
  async #recoverApplyVerifyJournal(ops, job) {
    try {
      // A cancel aimed at the dead run has nothing left to consume it.
      await this.store.clearCancel?.(job.id).catch(() => {});
      const reconciliation = await this.#reconcileIntegration(job);
      if (reconciliation.integrationOutcome === 'applied' && reconciliation.primaryAfter) {
        await this.#pinIntegrated(job, reconciliation.primaryAfter);
      }
      const settled = this.#applyVerifySettlement(job, reconciliation);
      const published = await this.#publishRecoveredTerminal(ops, job, settled.finalStatus, settled.changes, {
        type: 'recovered-integration',
        outcome: reconciliation.integrationOutcome,
        applyThenVerify: 'INTERRUPTED',
      });
      return !!published;
    } catch (error) {
      try {
        await this.#publishRecoveredTerminal(
          ops,
          job,
          'FAILED',
          {
            integrationUncertain: true,
            applyVerifyIntent: false,
            revertIntent: false,
            error: `applyThenVerify recovery could not prove primary state: ${error.message || error}`,
          },
          { type: 'recovered-integration', outcome: 'uncertain', applyThenVerify: 'INTERRUPTED' },
        );
      } catch {}
    }
    return false;
  }
  /** Resolve an integration journal against the live primary tree. Returns whether a terminal record was published. */
  async #recoverIntegrationJournal(ops, job) {
    try {
      const reconciliation = await this.#reconcileIntegration(job);
      if (reconciliation.integrationOutcome === 'applied' && reconciliation.primaryAfter) {
        await this.#pinIntegrated(job, reconciliation.primaryAfter);
      }
      const applied = reconciliation.integrationOutcome === 'applied';
      // A late apply of an already-final job must fall back to the status
      // it had, not to a generic FAILED, when the patch never landed.
      const finalStatus = applied ? job.integrationFinalStatus : final(job.applyPreviousStatus) ? job.applyPreviousStatus : 'FAILED';
      const published = await this.#publishRecoveredTerminal(
        ops,
        job,
        finalStatus,
        {
          ...reconciliation,
          ...(applied && final(job.applyPreviousStatus)
            ? {
                appliedUnverified: {
                  at: this.now().toISOString(),
                  previousStatus: job.applyPreviousStatus,
                  verifiedBy: typeof job.applyVerifiedBy === 'string' ? job.applyVerifiedBy.slice(0, MAX_VERIFIED_BY) : '',
                },
              }
            : {}),
          ...(applied
            ? {}
            : {
                integrationConflict: reconciliation.integrationOutcome === 'not-applied',
                error:
                  reconciliation.integrationOutcome === 'uncertain'
                    ? 'isolated integration outcome is uncertain; inspect primary changes manually'
                    : 'isolated changes were not applied',
              }),
        },
        { type: 'recovered-integration', outcome: reconciliation.integrationOutcome },
      );
      return !!published;
    } catch (error) {
      // Keep a failed/uncertain marker, but deliberately leave the intent
      // untouched when persistence itself failed so later recovery will
      // not mistake an unproven primary mutation for a clean failure.
      try {
        await this.#publishRecoveredTerminal(
          ops,
          job,
          'FAILED',
          {
            integrationUncertain: true,
            error: `integration recovery could not prove primary state: ${error.message || error}`,
          },
          { type: 'recovered-integration', outcome: 'uncertain' },
        );
      } catch {}
    }
    return false;
  }
  /** Resolve a revert journal against the live primary tree. Returns whether a terminal record was published. */
  async #recoverRevertJournal(ops, job) {
    try {
      const reconciliation = await this.#reconcileRevert(job);
      // Reconciliation alone leaves a terminal record repairable.  Fence
      // it before proving/releasing its old lease: a repair which wins in
      // the release-to-cleanup gap can otherwise publish a replacement
      // workspace that cleanupWorkspace() would re-read and delete.
      const terminalStatus = final(job.finalStatus) ? job.finalStatus : final(job.status) ? job.status : 'FAILED';
      const staged = await this.#stageRecoveredTerminal(ops, job, terminalStatus, {
        ...reconciliation,
        recoveryTerminalStatus: terminalStatus,
      });
      if (!staged) return false;
      return await this.#settleTerminalCleanupReservation(ops, staged, { type: 'recovered-revert', outcome: reconciliation.revertOutcome });
    } catch {
      // Retain the intent if its durable reconciliation cannot be stored.
    }
    return false;
  }
  /** Finalize a round whose owner is gone, auditing whatever its workspace or the primary tree holds. Returns whether a terminal record was published. */
  async #recoverCrashedRound(ops, job, { ownOrphan }) {
    const { writeArtifact } = ops;
    // This process's own abandoned round was not interrupted by a restart; a
    // cancel aimed at it is honoured as one.
    const orphanCancelled = ownOrphan && (await this.store.cancelRequested?.(job.id).catch(() => false)) === true;
    const recoveredError = ownOrphan ? 'the worker round ended without publishing a terminal status' : 'server restarted';
    const finalJob = {
      ...job,
      error: orphanCancelled ? undefined : recoveredError,
    };
    // An orphaned round's own task may already have removed its worktree.
    const workspaceGone = ownOrphan && !!job.workspacePath && !existsSync(job.workspacePath);
    try {
      if (job.workspacePath && this.isolated && job.mode !== 'report' && !workspaceGone) {
        const workspace = this.#workspace(job);
        const workspaceAfter = workspace.snapshot({ pin: false });
        const audited = await this.#classifyIsolatedWorkspace(job, workspace, workspaceAfter);
        await writeArtifact(job.id, 'patch.diff', audited.allPatch);
        await writeArtifact(job.id, 'revert.diff', audited.revertPatch);
        finalJob.workspaceAfter = workspaceAfter;
        finalJob.after = workspaceAfter;
        finalJob.patchRound = job.rounds || 0;
        finalJob.files = audited.owned;
        finalJob.allFiles = audited.all;
        finalJob.testAssertionChanges = auditTestAssertions(audited.allPatch, audited.all);
        finalJob.revertFiles = audited.revertPaths;
        finalJob.scopeViolations = audited.violations;
        finalJob.discardedEphemeralOutputs = audited.discardedEphemeralOutputs;
        finalJob.verifierMutations = audited.verifierMutations;
        await this.#pinTrees(job, { before: job.before, ...(job.workerAfter ? { workerAfter: job.workerAfter } : {}), workspaceAfter });
      } else if (job.mode !== 'report' && this.snapshots.create && this.snapshots.diff && job.before) {
        const after = await this.snapshots.create(job.repoPath);
        const patch = await this.snapshots.diff(job.repoPath, job.before, after);
        // Recovery has no trustworthy live-worker attribution. Preserve the
        // complete review diff, and permit a reverse patch only for files
        // plainly inside this job's declared write scope.
        const all = this.snapshots.files ? await this.snapshots.files(job.repoPath, job.before, after) : changedFiles(patch);
        const inScope = (file) => {
          if (typeof file?.path !== 'string' || file.path.includes('\\')) return false;
          try {
            return matchesAny(file.path, writeScope(job));
          } catch {
            return false;
          }
        };
        const owned = all.filter(inScope);
        const violations = all.filter((file) => !inScope(file)).map((file) => file.path);
        const revertFiles = owned.map((file) => file.path).filter(safeRevertPath);
        const revertPatch = revertFiles.length
          ? await this.snapshots.diff(job.repoPath, job.before, after, { paths: revertFiles, literalPaths: true })
          : Buffer.alloc(0);
        await writeArtifact(job.id, 'patch.diff', patch);
        await writeArtifact(job.id, 'revert.diff', revertPatch);
        finalJob.after = after;
        // Real Git snapshots use NUL-delimited paths; parsing diff headers is
        // only a compatibility fallback for injected test adapters.
        finalJob.files = owned;
        finalJob.allFiles = all;
        finalJob.testAssertionChanges = auditTestAssertions(revertPatch, owned);
        finalJob.scopeViolations = violations;
        finalJob.revertFiles = revertFiles;
      }
      return !!(await this.#publishRecoveredTerminal(ops, job, orphanCancelled ? 'CANCELLED' : 'FAILED', finalJob, {
        type: 'recovered',
        message: orphanCancelled ? 'cancelled after its worker round ended' : recoveredError,
      }));
    } catch (error) {
      try {
        const published = await this.#publishRecoveredTerminal(
          ops,
          job,
          orphanCancelled ? 'CANCELLED' : 'FAILED',
          {
            ...finalJob,
            ...(job.workspacePath &&
            this.isolated &&
            job.mode !== 'report' &&
            !workspaceGone &&
            existsSync(job.workspacePath) &&
            !/patch containing configured secret/.test(String(error.message || error))
              ? { workspaceRetained: true }
              : {}),
            ...finalizationErrorChange(error),
            error: `recovery finalization failed: ${error.message || error}`,
          },
          {
            type: 'recovered',
            message: recoveredError,
            ...finalizationErrorChange(error),
          },
        );
        return !!published;
      } catch {}
      return false;
    }
  }
  async recover(options = {}) {
    // Recovery finalizes an already authenticated durable lifecycle; it must
    // not be blocked by a rotated provider credential, and it must never pass
    // the record's execution profile to a resolver or worker.
    const { list, get, update, writeArtifact } = this.#operational();
    const ops = { list, get, update, writeArtifact };
    // An applyThenVerify run in this process is registered by its controller.
    // `ownerIds` are jobs whose running entry is the caller's own call.
    const except = new Set([
      ...(options.exceptIds || []),
      ...[...this.running.keys()].filter((id) => !options.ownerIds?.includes(id)),
      ...this.controllers.keys(),
    ]);
    const listed = await list({ limit: Number.MAX_SAFE_INTEGER });
    const jobs = Array.isArray(options.onlyIds) ? listed.filter((job) => options.onlyIds.includes(job.id)) : listed;
    let recovered = 0;
    for (let job of jobs) {
      // An active local/detached owner is expressly excluded from recovery;
      // even harmless-looking publication healing must not lock or mutate it.
      if (except.has(job.id)) continue;
      // A transcript/artifact journal is independent from the lifecycle
      // journal below.  Resolve it first so repeated recovery converges on
      // one committed record rather than retaining a valid-but-stale intent.
      try {
        if (typeof this.store.healPublications === 'function') job = await this.store.healPublications(job.id);
      } catch {
        continue;
      }
      const hasJournal = job?.integrationIntent === true || job?.revertIntent === true || job?.applyVerifyIntent === true;
      const cleanupPending =
        job?.workspaceCleanupRequired !== true &&
        job?.workspaceRetained !== true &&
        !!job?.workspacePath &&
        (!job.workspaceCleanedAt || job.workspaceCleanupError);
      if (
        !hasJournal &&
        !cleanupPending &&
        !['QUEUED', 'RUNNING', 'REPAIRING', 'WORKER_DONE', 'FINALIZING', 'REPAIR_QUEUED'].includes(job.status)
      )
        continue;
      try {
        job = this.validatePersisted(job);
      } catch {
        // This record cannot safely supply a workspace path or lease nonce to
        // recovery. Automated cleanup is impossible, but record that bounded
        // manual-cleanup decision explicitly instead of retrying forever.
        await update(job.id, {
          ...this.#terminalStamp('FAILED'),
          finalStatus: 'FAILED',
          error: 'stored job failed validation',
          workspaceCleanupError: 'stored job validation failed; manual workspace cleanup is required',
          workspaceCleanupRequired: true,
        });
        recovered += 1;
        continue;
      }
      // Do not fence a suspended worker merely because its heartbeat is old.
      // It can resume with the same lease nonce; treating that as dead would
      // let recovery delete its workspace and be overwritten afterwards.
      const ownOrphan = this.#orphanedWorker(job);
      const alive = Number.isInteger(job.runnerPid) && pidAlive(job.runnerPid) && !this.#orphanedApplyVerify(job) && !ownOrphan;
      // A terminal journal can retain a long-lived MCP server PID after a
      // post-apply record-write failure, so it must be reconciled promptly.
      // A live owner may still write any non-terminal lifecycle or unresolved
      // primary-mutation journal. A plain terminal cleanup retry is different:
      // below it may proceed only after proving this job has no lease.
      const terminalCleanupReservation = job.status === 'FINALIZING' && final(job.recoveryTerminalStatus);
      if (alive && ((!final(job.status) && !terminalCleanupReservation) || hasJournal)) continue;
      // Do not broaden crash recovery into auto-resume. Only the authenticated
      // one-shot budget terminalization state can restart, and only while its
      // owner is absent/dead. A consumed state may already have crossed the
      // billable POST boundary and must fall through to fail-closed handling.
      const queuedBudgetFinishRecovery =
        job.budgetFinishRecovery === 'queued' &&
        job.cappedFinishRecovery === undefined &&
        ['RUNNING', 'REPAIRING'].includes(job.status) &&
        ['RUNNING', 'BUDGET_FINISH_RECOVERY'].includes(job.handoffState) &&
        Number.isInteger(job.runnerPid) &&
        job.runnerPid > 0 &&
        !hasJournal &&
        !alive;
      if (queuedBudgetFinishRecovery) {
        if (await this.#recoverQueuedBudgetFinish(job, get)) recovered += 1;
        // Lease/CAS failures deliberately defer this narrow recovery. Do not
        // convert a potentially resumable queued finish into generic failure.
        continue;
      }
      // A journal remains authoritative even after another error handler has
      // published a terminal status. Resolve it before generic crash
      // finalization so no record can falsely say the primary was untouched.
      // An applyThenVerify run that died is settled from the live tree too, but
      // never as a pass: the command's result was lost with the process. This
      // also covers a crash after the integration journal cleared (while the
      // command ran) and one in the middle of its automatic revert.
      if (job.applyVerifyIntent === true) {
        if (await this.#recoverApplyVerifyJournal(ops, job)) recovered += 1;
        continue;
      }
      if (job.integrationIntent === true) {
        if (await this.#recoverIntegrationJournal(ops, job)) recovered += 1;
        continue;
      }
      if (job.revertIntent === true) {
        if (await this.#recoverRevertJournal(ops, job)) recovered += 1;
        continue;
      }
      // Resume a recovery-owned terminal cleanup reservation without feeding
      // it into generic crash finalization (which would turn a prior DONE
      // status into FAILED). This is also the only live-PID path permitted to
      // retry cleanup, and it still requires an explicit no-lease proof.
      if (terminalCleanupReservation) {
        if (await this.#settleTerminalCleanupReservation(ops, job)) recovered += 1;
        continue;
      }
      // The primary integration was already proven and durably recorded, but
      // the process died before the ordinary publication block could turn
      // FINALIZING into its success status. Preserve that truth rather than
      // overwriting it with generic "server restarted" failure handling.
      if (
        job.status === 'FINALIZING' &&
        job.applied === true &&
        !job.integrationUncertain &&
        ['DONE_VERIFIED', 'DONE_UNVERIFIED'].includes(job.finalStatus)
      ) {
        if (await this.#publishRecoveredTerminal(ops, job, job.finalStatus, {}, { type: 'recovered-publication', status: job.finalStatus }))
          recovered += 1;
        continue;
      }
      if (final(job.status)) {
        // A legacy/partially-published terminal record is not proof that its
        // recorded owner has stopped. Release (or prove no lease) before
        // touching the private workspace; otherwise stale recovery can race a
        // child which inherited the lease after this pass took its snapshot.
        // Reserve the exact terminal tuple before the no-lease proof. Without
        // this CAS, a manual repair can publish its replacement workspace in
        // the gap and cleanupWorkspace(), which re-reads the record, would
        // delete that replacement instead of this terminal workspace.
        const terminalStatus = final(job.finalStatus) ? job.finalStatus : job.status;
        if (!(await this.#recoveryMayClean(job, get, { allowLiveNoLease: true, preflight: true }))) continue;
        const staged = await this.#stageRecoveredTerminal(ops, job, terminalStatus, { recoveryTerminalStatus: terminalStatus });
        if (!staged) continue;
        if (await this.#settleTerminalCleanupReservation(ops, staged)) recovered += 1;
        continue;
      }
      if (await this.#recoverCrashedRound(ops, job, { ownOrphan })) recovered += 1;
    }
    return recovered;
  }
  async transferLease(id, owner) {
    return this.leases.transfer?.(id, owner);
  }
  async releaseLease(id, owner) {
    return this.leases.release?.(id, owner);
  }
  /** Abort only jobs this process owns; persisted jobs owned by a detached
   * worker are intentionally absent from `running` and must be left alone. */
  async shutdown({ timeoutMs = 5_000 } = {}) {
    for (const controller of this.controllers.values()) controller.abort();
    const pending = Promise.allSettled([...this.running.values()]);
    const delay = Number.isSafeInteger(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 5_000;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = this.setTimeout(resolve, delay);
      // A timeout only bounds a still-active lifecycle; it must not keep an
      // otherwise-idle CLI/doctor process alive after `pending` settles.
      timer?.unref?.();
    });
    try {
      await Promise.race([pending, timeout]);
    } finally {
      if (timer !== undefined) this.clearTimeout(timer);
    }
  }
}

/**
 * The brief-redaction counts a start response may carry. Only a record whose
 * brief really lost a value reports them, so a job whose brief needed no
 * redaction carries neither the counts nor a warning.
 */
function safeBriefRedaction(value) {
  if (!value || !Number.isSafeInteger(value.spans) || value.spans <= 0) return undefined;
  return {
    spans: value.spans,
    task: Number.isSafeInteger(value.task) ? value.task : 0,
    acceptanceCriteria: Number.isSafeInteger(value.acceptanceCriteria) ? value.acceptanceCriteria : 0,
  };
}

/** Tell the caller that redaction changed the brief before the worker saw it. */
function impliedOwnershipWarning(paths) {
  return `implied ownership: ${paths.join(', ')} added to ownedPaths, because this job owns a plugin artifact and every such edit changes the content version those manifests carry; the server rewrites them with \`node ${PLUGIN_VERSION_SCRIPT}\` (sandboxed) before verifying.`;
}
const PLUGIN_REFRESH_STATES = new Set(['updated', 'current', 'failed']);
/** The bounded public view of a plugin content-version refresh. */
export const safePluginVersionRefresh = (value) =>
  value && typeof value === 'object' && PLUGIN_REFRESH_STATES.has(value.status)
    ? {
        status: value.status,
        ...(Number.isSafeInteger(value.round) && value.round >= 0 ? { round: value.round } : {}),
        ...(value.status === 'failed' && Number.isInteger(value.exitCode) ? { exitCode: value.exitCode } : {}),
      }
    : undefined;
const safeImpliedOwnedPaths = (value) =>
  Array.isArray(value) ? value.filter((path) => PLUGIN_MANIFESTS.includes(path)).slice(0, PLUGIN_MANIFESTS.length) : [];
function briefRedactionWarning({ spans, task, acceptanceCriteria }) {
  return (
    `brief redaction: ${spans} span(s) of the task brief were replaced with [REDACTED] before the worker saw them ` +
    `(task ${task}, acceptanceCriteria ${acceptanceCriteria}); if that text was not a real credential, ` +
    'offload_cancel this job and restart with the wording changed (for example write a placeholder such as <key>)'
  );
}
