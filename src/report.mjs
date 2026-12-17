import { budgetWarningLine } from './budget-outlook.mjs';
import { outputCapLine } from './output-cap.mjs';
import { scratchFilesLine } from './scratch-audit.mjs';
import { sourceReadersLine } from './source-readers.mjs';
import { continuationBlocker, promptCacheSummary, queuedRecoveryResumable } from './continuation.mjs';
import { mustRunFixOf, verifierPreflightLines } from './verifier-preflight.mjs';
import { redactText, stripTerminalControls } from './redact.mjs';
import { TURN_SOURCES } from './budget-sizing.mjs';
import { PLUGIN_MANIFESTS, PLUGIN_VERSION_SCRIPT, repairSkippedLine } from './repair-scope.mjs';
import {
  APPLY_ELIGIBLE_STATUSES,
  continuableFailure,
  applyBlocker,
  cancelledRepairApplyRefusal,
  failedApplyRefusal,
  retryableTranscriptFailure,
  safeFailureKind,
  safeToolFailure,
} from './failure.mjs';
import { formatDuration, sanitizeTiming, timingTotals } from './timing.mjs';
import { looksLikeFormatterCheck, publicApplyFormat } from './apply-verify.mjs';
import { isVerifierEnvironmentKind, tsxIpcEnvironment } from './verify-env.mjs';

/** The next-action advice, gated exactly as JobManager.repair()/offload_apply enforce. */
function nextActionLines(job, { reportMode, violations, files, continuationReason, baseline, applyRunning, environmentFailure }) {
  const nextActions = reportMode ? ['read reportResult'] : [`offload_job {jobId:${JSON.stringify(scalar(job.id))}, include:"diff"}`];
  if (!reportMode && !violations.length && job.applied === true && !job.revertedAt && !job.revertUncertain && !applyRunning)
    nextActions.push('revert');
  const mutationSettled =
    !job.integrationIntent &&
    !job.revertIntent &&
    !applyRunning &&
    !job.integrationUncertain &&
    !job.revertUncertain &&
    job.applied !== true;
  // The same gates JobManager.repair() enforces, so a report never advertises
  // a next action the server will refuse. `continuationReason` is the
  // continuation view (a queued, never-sent capped recovery may be continued);
  // an ordinary repair appends defects, so it keeps the strict blocker; a named
  // assertion pass starts a fresh conversation, so neither applies to it.
  const roundBase =
    job.workspaceRetained !== true &&
    (job.rounds || 0) < (job.maxRepairRounds ?? 2) &&
    // An inconclusive baseline comparison is a failure no repair round can address.
    baseline?.status !== 'inconclusive' &&
    (!job.verify || job.verify?.result?.sandbox === 'macos');
  const roundAvailable = roundBase && !continuationBlocker(job);
  const continueAvailable = roundBase && !continuationReason;
  // The cumulative caps bind a repair (it is no way around a spent cap) but not
  // a continuation, which raises them.
  // A reservation stop is spent too: what is left cannot fund the next request,
  // so a repair round would end on the same stop without a provider call.
  const budgetSpent =
    (job.budget?.maxTurns != null && (job.turns || 0) >= job.budget.maxTurns) ||
    (job.budget?.maxUsd != null && (job.costUsd || 0) >= job.budget.maxUsd) ||
    (job.status === 'BUDGET' && job.budgetStop?.cap === 'reservation');
  if (
    !reportMode &&
    !violations.length &&
    mutationSettled &&
    job.status !== 'DONE_VERIFIED' &&
    job.status !== 'DONE_UNVERIFIED' &&
    job.status !== 'VERIFY_ENV_FAILED' &&
    roundAvailable &&
    !budgetSpent &&
    // No worker round can fix a failure outside the job's writable scope.
    !repairSkippedLine(job.repairSkipped)
  )
    nextActions.push('repair');
  // A server-run check named the failing assertion: a reverted applyThenVerify
  // in the primary, or (when no ordinary repair round can run) the job's own
  // sandboxed verifier.
  const serverVerifyFailed =
    job.verify?.verdict === 'FAIL' &&
    job.verify?.result?.sandbox === 'macos' &&
    ['VERIFY_FAILED', 'BUDGET', 'TIMEOUT', 'FAILED'].includes(job.status) &&
    (!roundAvailable || budgetSpent);
  if (
    !reportMode &&
    mutationSettled &&
    !violations.length &&
    roundBase &&
    !job.assertionRepair &&
    files.length > 0 &&
    ((job.applyVerify?.outcome === 'FAILED' && job.applyVerify?.reverted === true) || serverVerifyFailed)
  )
    nextActions.push(
      'repair with assertionPaths [job-owned changed files] and defects [named assertions] ($0.50 fixed allowance, 6 turns; independent of prior maxUsd)',
    );
  // A cap stop is not a failure of the work: keep it and let the primary
  // raise the cap. A FAILED round the worker itself ended (loop, no finish,
  // output cap) is resumable too, by the same gate the server enforces.
  // Offered only when there is something worth keeping: in-scope work, or the
  // conversation of a BUDGET stop that came before the first edit.
  const capStop = job.status === 'BUDGET' || job.status === 'TIMEOUT';
  const noEditBudgetStop = !reportMode && job.status === 'BUDGET' && !files.length;
  if (
    !reportMode &&
    !violations.length &&
    mutationSettled &&
    (capStop || continuableFailure(job)) &&
    (files.length || noEditBudgetStop || retryableTranscriptFailure(job)) &&
    continueAvailable
  ) {
    nextActions.push(!capStop && budgetSpent ? 'continue (extraTurns/extraUsd needed: the cumulative budget is spent)' : 'continue');
  }
  // A FAILED job only through the gate offload_apply enforces on its retained
  // diff, and a CANCELLED one only through the cancelled-repair gate: a job
  // cancelled during an automatic repair keeps its reviewed round-N diff.
  const appliable =
    !applyBlocker(job) &&
    (APPLY_ELIGIBLE.has(job.status) ||
      (job.status === 'FAILED' && !failedApplyRefusal(job)) ||
      (job.status === 'CANCELLED' && !cancelledRepairApplyRefusal(job)));
  const verifiedNoFinish =
    !reportMode &&
    job.status === 'FAILED' &&
    job.failureKind === 'no-finish' &&
    mutationSettled &&
    appliable &&
    files.length > 0 &&
    typeof job.testCommand === 'string' &&
    job.testCommand.trim() &&
    job.verify?.command === job.testCommand &&
    job.verify.verdict === 'PASS' &&
    job.verify.result?.code === 0 &&
    !job.verify.result.timedOut &&
    !job.verify.result.cancelled &&
    !isVerifierEnvironmentKind(environmentFailure?.kind);
  // A cap stop whose retained diff the server verifier passed: the work is
  // likely complete, so a reviewed apply with applyThenVerify is the way on.
  const budgetVerified =
    !reportMode &&
    job.status === 'BUDGET' &&
    mutationSettled &&
    appliable &&
    files.length > 0 &&
    typeof job.testCommand === 'string' &&
    job.testCommand.trim() &&
    job.verify?.command === job.testCommand &&
    job.verify.verdict === 'PASS' &&
    job.verify.result?.code === 0 &&
    !job.verify.result.timedOut &&
    !job.verify.result.cancelled &&
    !isVerifierEnvironmentKind(environmentFailure?.kind);
  const narrowed = narrowedCommand(environmentFailure);
  const fix = scratchFix(job, environmentFailure);
  const canApply = !reportMode && !violations.length && mutationSettled && appliable && files.length;
  if (canApply && fix)
    nextActions.unshift(
      `offload_apply with ${fix.applyThenVerify ? `applyThenVerify \`${scalar(fix.applyThenVerify)}\`` : 'applyThenVerify <your check>'} and applyThenVerifyIn "scratch"`,
    );
  if (!reportMode && narrowed && !violations.length && mutationSettled && appliable && files.length)
    nextActions.unshift(`offload_apply with applyThenVerify \`${scalar(narrowed)}\``);
  else if (verifiedNoFinish || budgetVerified) nextActions.unshift('offload_apply with applyThenVerify (recommended after diff review)');
  else if (!reportMode && !violations.length && mutationSettled && appliable && files.length)
    nextActions.push('apply (after your own check)');
  // A complete tolerate list keeps the whole suite: tolerating the named failures beats dropping it.
  const tolerated = completeTolerate(job, environmentFailure);
  if (tolerated && !reportMode && !violations.length && mutationSettled && appliable && files.length)
    nextActions.unshift(
      `offload_apply with applyThenVerify \`${scalar(job.testCommand)}\` and applyThenVerifyTolerate [${tolerated.map((name) => JSON.stringify(scalar(name))).join(', ')}]`,
    );
  return { nextActions, verifiedNoFinish, budgetVerified };
}

/** The mustRunFix of a job whose VERIFY_ENV_FAILED came from a permission denial. */
function scratchFix(job, environmentFailure) {
  if (job.status !== 'VERIFY_ENV_FAILED' || environmentFailure?.kind !== 'permission-denied') return undefined;
  const preflight = mustRunFixOf(job.verifierPreflight);
  if (preflight) return preflight;
  // No start-time finding: the denial itself names the worktree path, so the glob comes from the run.
  const globs = Array.isArray(environmentFailure.extraWritable)
    ? environmentFailure.extraWritable.filter((glob) => typeof glob === 'string' && glob)
    : [];
  if (!globs.length) return undefined;
  const command =
    typeof job.testCommand === 'string' && job.testCommand.trim() && job.testCommand.length <= 300 ? job.testCommand : undefined;
  return { extraWritable: globs.slice(0, 8), ...(command ? { applyThenVerify: command } : {}), applyThenVerifyIn: 'scratch' };
}

/** The tolerate names of a temp-dir-denied preexisting-unchanged job when they cover every failing test, else undefined. */
function completeTolerate(job, environmentFailure) {
  if (job.status !== 'VERIFY_ENV_FAILED' || environmentFailure?.kind !== 'preexisting-unchanged') return undefined;
  // Only sandbox denials are offered for tolerance; a real pre-existing assertion failure is not.
  if (environmentFailure.cause !== 'temp-dir-denied') return undefined;
  // A clipped command would be a different command.
  if (typeof job.testCommand !== 'string' || !job.testCommand.trim() || job.testCommand.length > 1000) return undefined;
  const names = Array.isArray(environmentFailure.tolerate) ? environmentFailure.tolerate : [];
  if (!names.length || names.some((name) => typeof name !== 'string' || !name || name.length >= 200)) return undefined;
  const count = environmentFailure.failingCount;
  return Number.isSafeInteger(count) && count === names.length && names.length <= 20 ? names : undefined;
}

/** The recorded applyThenVerify command for a preexisting-unchanged failure, if one was derived. */
function narrowedCommand(environmentFailure) {
  return environmentFailure?.kind === 'preexisting-unchanged' &&
    typeof environmentFailure.applyThenVerify === 'string' &&
    environmentFailure.applyThenVerify.trim()
    ? environmentFailure.applyThenVerify
    : undefined;
}
function narrowedAdvice(environmentFailure) {
  const excludes = Array.isArray(environmentFailure?.excludes) ? environmentFailure.excludes.map((file) => scalar(file)).join(', ') : '';
  const command = narrowedCommand(environmentFailure);
  if (command)
    return ` The only check that can pass in the verifier now excludes ${excludes}: after reviewing the diff, call offload_apply with applyThenVerify \`${scalar(command)}\`, and run the excluded suite(s) yourself in the primary checkout.`;
  if (environmentFailure?.kind === 'preexisting-unchanged' && environmentFailure.narrowing && excludes)
    return ` No narrowed command could be derived (${scalar(environmentFailure.narrowing)}): drop ${excludes} from the check by hand, or run the suite in the primary and pass verifiedBy.`;
  return '';
}

/** A plain statement that the job fixed some snapshot failures and added none. */
function fixedAdvice(environmentFailure) {
  const fixed = environmentFailure?.fixed;
  if (environmentFailure?.kind !== 'preexisting-unchanged' || !Number.isSafeInteger(fixed) || fixed <= 0) return '';
  const total = environmentFailure.snapshotFailures;
  if (!Number.isSafeInteger(total) || total < fixed)
    return ` This job fixed ${scalar(fixed)} failing test(s) on the start snapshot and added no new failure.`;
  return ` This job fixed ${scalar(fixed)} of the ${scalar(total)} failing test(s) on the start snapshot and added no new failure; the ${scalar(total - fixed)} still failing were already failing before it.`;
}

const TEMP_DIR_ADVICE =
  'Hard-coded /tmp is not writable in the verifier; tests must use os.tmpdir()/$TMPDIR and forward the environment to child processes. For a suite with such pre-existing failures, start with verifierMode "baseline-diff".';

/** The applyThenVerify + applyThenVerifyTolerate advice for a preexisting-unchanged temp-dir failure with named tests. */
function tolerateAdvice(job, environmentFailure) {
  const names = Array.isArray(environmentFailure?.tolerate)
    ? environmentFailure.tolerate.filter((name) => typeof name === 'string' && name).slice(0, 20)
    : [];
  if (
    environmentFailure?.kind !== 'preexisting-unchanged' ||
    !names.length ||
    typeof job?.testCommand !== 'string' ||
    !job.testCommand.trim()
  )
    return '';
  return ` Or apply with applyThenVerify \`${scalar(job.testCommand).slice(0, 300)}\` and applyThenVerifyTolerate [${names.map((name) => JSON.stringify(scalar(name))).join(', ')}] after confirming they fail only on the hard-coded temp path.`;
}

const INFERRED_TOLERANCE_NOTE = "tolerance parsed with templates inferred from the job's runner output (not .offload.json)";

/** The suggested .offload.json testOutput for a runner whose output Offload cannot parse. */
function testOutputAdvice(suggestion, where) {
  if (
    !suggestion ||
    typeof suggestion.failureLine !== 'string' ||
    typeof suggestion.summaryLine !== 'string' ||
    !suggestion.failureLine ||
    !suggestion.summaryLine
  )
    return '';
  const json = `"testOutput": {"failureLine": ${JSON.stringify(scalar(suggestion.failureLine).slice(0, 200))}, "summaryLine": ${JSON.stringify(scalar(suggestion.summaryLine).slice(0, 200))}}`;
  if (where === 'inferred')
    return ` The failure names were inferred from the runner's output (no .offload.json testOutput), and applyThenVerifyTolerate reads the run with the same inferred templates; adding ${json} to .offload.json would make them explicit.`;
  return where === 'environment'
    ? ` The runner's output is not a format Offload parses and .offload.json sets no testOutput; adding ${json} to .offload.json would let applyThenVerifyTolerate (and the pre-existing comparison) name its failures.`
    : ` The runner's output is not a format Offload parses and .offload.json sets no testOutput; adding ${json} to .offload.json would let applyThenVerifyTolerate name its failures.`;
}

/** Advice for a verifier-environment failure, which is not a repair-able code failure. */
function environmentLine(job, environmentFailure, { reportMode, primaryChecked, applyRunning }) {
  return !reportMode && isVerifierEnvironmentKind(environmentFailure?.kind)
    ? `verifier environment${primaryChecked ? ' (earlier sandbox run; primary verification recorded below)' : ''}: ${scalar(environmentFailure.detail || environmentFailure.kind)}. This is not a repair-able code failure; no repair round was spent and none will be started automatically.${
        environmentFailure.kind === 'missing-package'
          ? job.workspaceDependencies && job.workspaceDependencies !== 'linked'
            ? ` The primary checkout's node_modules was not linked (${scalar(job.workspaceDependencies)}): install dependencies there.`
            : ' Either it is not installed in the primary checkout, it lives in a nested/workspace package outside the linked root node_modules, or the worker imported a package that does not exist (check the diff).'
          : environmentFailure.kind === 'temp-dir-denied'
            ? ` ${TEMP_DIR_ADVICE}`
            : environmentFailure.kind === 'git-metadata-denied'
              ? ' pytest stat()ed the worktree .git pointer, which an older verifier sandbox denies. Rerun with --ignore=.git added to the pytest testCommand (or update Offload); this is not a code failure.'
              : environmentFailure.kind === 'git-config-denied'
                ? ' A temporary Git-fixture test could not read host Git configuration in the verifier sandbox. This is an environment limitation, not a product-test failure; run that integration suite in the primary checkout.'
                : environmentFailure.kind === 'native-module-crash'
                  ? primaryChecked
                    ? ' The earlier native import crash remains recorded separately from the primary check.'
                    : ' Run the import in the primary checkout to determine whether the verifier sandbox caused the crash. An accepted interpreter declaration grants read and exec; it does not prove imports work.'
                  : environmentFailure.kind === 'pycache-denied'
                    ? ' py_compile/compileall (or an import) tried to write __pycache__ bytecode, which the verifier sandbox denies. This is not a code failure: verify with a non-writing parse check (python -c "import ast...") or set PYTHONPYCACHEPREFIX=$TMPDIR/pycache in testCommand; PYTHONDONTWRITEBYTECODE does not stop py_compile.'
                    : environmentFailure.kind === 'loopback-denied'
                      ? ' A test bound a local TCP port, which the verifier sandbox denies unless verifier.allowLoopback is enabled in the Offload config. Run those suites in the primary checkout and give the next job a testCommand without them; do not have the worker rewrite the existing server fixtures.'
                      : environmentFailure.kind === 'preexisting-unchanged'
                        ? `${fixedAdvice(environmentFailure)} Every failing test is one this job did not change and fails identically on the untouched start snapshot, so the failures are pre-existing or environmental, not caused by the worker: confirm them in the primary checkout, and give the next job a testCommand that excludes them or use verifierMode "baseline-diff".${environmentFailure.cause === 'temp-dir-denied' ? ` ${TEMP_DIR_ADVICE}` : ''}${narrowedAdvice(environmentFailure)}${tolerateAdvice(job, environmentFailure)}`
                        : environmentFailure.kind === 'sandbox-dominated'
                          ? " Most of the suite's child-process/Git fixtures cannot run in the verifier sandbox, so the runs are no evidence about the change: run that suite in the primary checkout, and give the next job a testCommand without those files."
                          : ''
      }${testOutputAdvice(
        environmentFailure?.testOutputSuggestion,
        environmentFailure?.kind === 'preexisting-unchanged' && environmentFailure.testOutputInferred === true ? 'inferred' : 'environment',
      )}${
        // An applyThenVerify run is already acting on this very advice.
        applyRunning || job.applied === true
          ? ''
          : ' Review the diff, then use offload_apply to integrate it: applyThenVerify "<your check>" applies it, runs the check in the primary checkout and reverts it if the check fails (or pass verifiedBy for a check you ran yourself), or start a fresh job.'
      }`
    : '';
}

const terminal = new Set([
  'DONE_VERIFIED',
  'DONE_UNVERIFIED',
  'VERIFY_FAILED',
  'VERIFY_ENV_FAILED',
  'FAILED',
  'TIMEOUT',
  'BUDGET',
  'CANCELLED',
]);
export { terminal as terminalStatuses };
const APPLY_ELIGIBLE = new Set(APPLY_ELIGIBLE_STATUSES);
/**
 * `detail: 'full'` is the durable report.md. `detail: 'compact'` is what a
 * primary session reads again and again over a job's life, so it carries the
 * decision-relevant lines only: status, cost, scope, a one-line verify result
 * with a short failure tail, and the next actions.
 */
export function compactReport(job, { detail = 'full', stall, spend } = {}) {
  const lean = detail === 'compact';
  job = job && typeof job === 'object' && !Array.isArray(job) ? job : {};
  const finishedAt = parseTimestamp(job.finishedAt),
    startedAt = parseTimestamp(job.createdAt || job.startedAt || job.finishedAt);
  const elapsed = Number.isFinite(finishedAt) && Number.isFinite(startedAt) ? Math.max(0, finishedAt - startedAt) : 0;
  const minutes = Math.floor(elapsed / 60000),
    seconds = Math.floor(elapsed / 1000) % 60;
  const line1 = `JOB ${scalar(job.id)}  ${scalar(job.status || 'QUEUED')}`;
  const reportMode = job.mode === 'report';
  const usage =
    job.usage &&
    typeof job.usage === 'object' &&
    !Array.isArray(job.usage) &&
    `in ${scalar(job.usage.inputTokens ?? 0)} (cache hit ${scalar(job.usage.cacheHitTokens ?? 0)}) out ${scalar(job.usage.outputTokens ?? 0)}`;
  const cache = promptCacheSummary(job.usage);
  const cacheLine = cache
    ? `prompt cache: ${(100 * cache.hitRate).toFixed(1)}% token hit rate (${cache.cacheHitTokens}/${cache.inputTokens} input tokens; ${cache.cacheWriteTokens} cache-write tokens)${cache.cacheHitTokens === 0 ? '; no cache hits reported; check provider cache requirements and prefix changes' : ''}`
    : '';
  const continuationReason = continuationBlocker(job, { forContinuation: true });
  const continuationLine =
    !reportMode && ['BUDGET', 'TIMEOUT', 'FAILED'].includes(job.status) && continuationReason
      ? `continuation: BLOCKED — ${continuationReason}. Raising caps cannot fix this; review the retained diff or start a fresh job.`
      : !reportMode && queuedRecoveryResumable(job)
        ? 'continuation: the round stopped after queuing its one capped-output recovery request and before sending it (never billed); offload_continue with the cap that stopped it sends that exact request. It cannot carry a note, and an ordinary repair stays refused.'
        : '';
  const implied = (Array.isArray(job.impliedOwnedPaths) ? job.impliedOwnedPaths : []).filter((path) => PLUGIN_MANIFESTS.includes(path));
  const refresh = job.pluginVersionRefresh;
  const refreshCurrent = refresh && (refresh.round ?? 0) === (job.rounds || 0);
  const pluginVersionLine =
    reportMode || (!implied.length && !refreshCurrent)
      ? ''
      : [
          implied.length ? `implied ownership: ${implied.map(scalar).join(', ')} (plugin content-version manifests)` : '',
          refreshCurrent
            ? refresh.status === 'failed'
              ? `plugin version: \`node ${PLUGIN_VERSION_SCRIPT}\` FAILED in the worktree${Number.isInteger(refresh.exitCode) ? ` (exit ${scalar(refresh.exitCode)})` : ''} before verifying; the manifests were left as the worker made them`
              : `plugin version: ${refresh.status === 'updated' ? 'manifests rewritten' : 'already current'} by \`node ${PLUGIN_VERSION_SCRIPT}\` in the worktree before verifying`
            : '',
        ]
          .filter(Boolean)
          .join('; ');
  const configured = job.configuredModel || job.model;
  const responseModel = job.responseModel && job.responseModel !== configured ? `response ${scalar(job.responseModel)}` : '';
  const cost =
    typeof job.costUsd === 'number' && Number.isFinite(job.costUsd) && job.costUsd >= 0
      ? `$${job.costUsd.toFixed(2)}`
      : job.costUsd != null
        ? 'cost unavailable'
        : '';
  const validUsd = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const remaining = terminal.has(job.status)
    ? validUsd(job.budget?.maxUsd)
      ? `budget: ${validUsd(job.costUsd) ? `$${Math.max(0, job.budget.maxUsd - job.costUsd).toFixed(6)} remaining` : 'remaining USD unavailable'} against maxUsd $${job.budget.maxUsd.toFixed(6)}`
      : 'budget: remaining USD unavailable (maxUsd unavailable)'
    : '';
  const meta = [
    job.profile && `profile ${scalar(job.profile)}${configured ? ` (${scalar(configured)})` : ''}`,
    responseModel,
    job.rounds != null && `${scalar(job.rounds)} rounds`,
    elapsed && `${minutes}m${seconds}s`,
    job.turns != null && `${scalar(job.turns)} turns`,
    !lean && usage,
    cost,
  ]
    .filter(Boolean)
    .join(' · ');
  // Only for a session with more than one job: with one, the meta line already
  // carries that job's cumulative cost. Each job counts its whole cost, which
  // can include rounds from before this session, so the label says "touched". Built from numbers alone, so job data
  // cannot forge it.
  const spendLine =
    spend &&
    Number.isSafeInteger(spend.jobs) &&
    spend.jobs > 1 &&
    typeof spend.costUsd === 'number' &&
    Number.isFinite(spend.costUsd) &&
    spend.costUsd >= 0
      ? `spend across ${spend.jobs} jobs touched this session: $${spend.costUsd.toFixed(spend.costUsd < 1 ? 3 : 2)} (each job's cumulative cost)${Number.isSafeInteger(spend.unknown) && spend.unknown > 0 ? ` (${spend.unknown} with unknown cost)` : ''}`
      : '';
  const pricing =
    job.pricingId && !lean
      ? `pricing: ${scalar(job.pricingId)}${job.pricingFetchedAt ? ` (fetched ${scalar(job.pricingFetchedAt)})` : ''}`
      : '';
  const branchState =
    job.branchChangedAfterIntegration === true ? ' (CHANGED AFTER INTEGRATION)' : job.branchChanged ? ' (CHANGED)' : ' (unchanged)';
  const branch =
    job.branch && (!lean || job.branchChanged || job.branchChangedAfterIntegration)
      ? `branch ${scalar(job.branch)}${job.head ? ` @ ${scalar(job.head)}` : ''}${branchState}`
      : '';
  const files = Array.isArray(job.files) ? job.files.slice(0, 2_000) : [];
  const changes = files
    .slice(0, lean ? 8 : files.length)
    .map((file) => {
      const f = file && typeof file === 'object' ? file : {};
      return `${scalar(f.status || 'M')} ${scalar(f.path || '')}${f.added != null ? ` (+${scalar(f.added)}/-${scalar(f.removed || 0)})` : ''}`;
    })
    .join(' · ')
    .concat(lean && files.length > 8 ? ` · +${files.length - 8} more` : '');
  const violations = Array.isArray(job.scopeViolations) ? job.scopeViolations.slice(0, 2_000) : [];
  const scope = violations.length ? `scope: VIOLATIONS: ${violations.map(scalar).join(', ')}` : 'scope: ok';
  const isolation = reportMode
    ? 'isolation: private read-only worktree · never integrated into primary'
    : job.workspacePath
      ? `isolation: private worktree · ${job.revertUncertain ? 'reverse outcome uncertain; inspect primary' : job.revertedAt ? 'applied patch reverted' : job.integrationUncertain ? 'integration outcome uncertain; inspect primary' : job.applied === true ? 'applied to primary' : job.integrationConflict ? 'primary conflict; not applied' : 'not applied'}${job.noChanges ? ' (no owned changes)' : ''}`
      : '';
  const discarded =
    Array.isArray(job.discardedEphemeralOutputs) && job.discardedEphemeralOutputs.length
      ? `discarded ephemeral outputs: ${job.discardedEphemeralOutputs.slice(0, 200).map(scalar).join(', ')}`
      : '';
  const baseline = job.verify?.baseline && typeof job.verify.baseline === 'object' ? job.verify.baseline : undefined;
  // Round-scoped verifier state is reset when an automatic repair is queued, so
  // a job cancelled during that repair keeps its round-N result only here.
  const repairBase = job.repairBase && typeof job.repairBase === 'object' && !Array.isArray(job.repairBase) ? job.repairBase : undefined;
  const repairRound = Number.isSafeInteger(repairBase?.round) ? repairBase.round : 0;
  const repairBaseVerify = !job.verify && repairBase?.verify && typeof repairBase.verify === 'object' ? repairBase.verify : undefined;
  // The round's verdict decides what a reviewer may apply, so it must survive
  // the reset that cleared the live copy.
  const verify = job.verify
    ? `verify: ${verifierSummary(job.verify, lean)}`
    : repairBaseVerify
      ? `verify (round ${repairRound}, before the automatic repair${job.status === 'CANCELLED' ? ' that was cancelled' : ''}): ${verifierSummary(repairBaseVerify, lean)}`
      : 'verify: not run';
  const verifierEnvironment =
    !job.verify && repairBase?.verifyEnvironment && isVerifierEnvironmentKind(repairBase.verifyEnvironment.kind)
      ? `verifier environment (round ${repairRound}): ${scalar(repairBase.verifyEnvironment.detail || repairBase.verifyEnvironment.kind)}`
      : '';
  const baselineDiff = !reportMode && baseline ? baselineLines(baseline, lean) : '';
  const silentPassLine =
    !reportMode && job.verify?.silentPass === true
      ? "verify warning: the testCommand exited 0 with no output, so no test may have run (a file that only exports its tests runs nothing when executed directly); check that testCommand runs the project's test runner before trusting this PASS."
      : '';
  const durationWarnings = !reportMode
    ? [durationWarningLines(job.verify?.durationWarnings), silentPassLine].filter(Boolean).join('\n')
    : '';
  // The command is still running (or being reverted): the diff is in the
  // primary but nothing has decided whether it stays, so it is not yet a
  // revert candidate.
  const applyRunning = job.applyVerifyIntent === true;
  // An environmental failure is not a verdict on the worker's code: the
  // verifier could not run because of something the worker cannot supply
  // (it has no network and cannot write outside its scope). The server did not
  // spend a repair round on it and never retries automatically.
  const environmentFailure =
    job.verifyEnvironment?.kind === 'permission-denied' ? (tsxIpcEnvironment(job.verify) ?? job.verifyEnvironment) : job.verifyEnvironment;
  const primaryChecked = job.applied === true && (job.applyVerify?.outcome === 'PASSED' || !!job.appliedUnverified?.verifiedBy);
  const fix = scratchFix(job, environmentFailure);
  const baseEnvironment = environmentLine(job, environmentFailure, { reportMode, primaryChecked, applyRunning });
  const environment =
    baseEnvironment +
    (!reportMode && fix && baseEnvironment
      ? ` A re-run needs extraWritable ${JSON.stringify(fix.extraWritable.map((glob) => scalar(glob)))} (the suite creates temp files outside the verifier's writable scope).`
      : '');
  const appliedUnverified =
    job.appliedUnverified && typeof job.appliedUnverified === 'object'
      ? `applied WITHOUT server verification (was ${scalar(job.appliedUnverified.previousStatus || 'unknown')}${originalFailure(job.appliedUnverified.failure)}); primary's own check: ${scalar(job.appliedUnverified.verifiedBy || (job.appliedUnverified.applyThenVerify ? 'applyThenVerify (below)' : 'not recorded')).slice(0, 400)}${
          job.appliedUnverified.previousStatus === 'CANCELLED' && repairBase?.auto === true
            ? ` · the applied diff is round ${repairRound}'s pre-repair diff, kept while the automatic repair round the primary cancelled changed nothing`
            : ''
        }`
      : '';
  const applyVerify = !reportMode ? applyVerifyLines(job.applyVerify, lean) : '';
  const applyFormat = !reportMode ? applyFormatLine(job.applyFormat) : '';
  // A formatter's check mode failed the job's own verifier: the diff may be
  // right and merely unformatted, which format-then-check settles in one call.
  const formatterCheck =
    !reportMode &&
    job.applied !== true &&
    !applyRunning &&
    !job.applyFormat &&
    files.length > 0 &&
    !violations.length &&
    job.verify?.verdict === 'FAIL' &&
    looksLikeFormatterCheck([job.verify.result?.stdout, job.verify.result?.stderr].filter((part) => typeof part === 'string').join('\n'))
      ? `formatter check: the verifier output is a formatter's check mode (files not formatted), which says nothing about behaviour. If that is the only failure, review the diff, then offload_apply with applyThenVerify ${
          typeof job.testCommand === 'string' && job.testCommand.trim() ? `\`${scalar(job.testCommand).slice(0, 300)}\`` : '(your check)'
        } and applyThenVerifyFormat set to that formatter's write command on the job's files (${files
          .slice(0, 8)
          .map((file) => scalar(file.path))
          .join(
            ' ',
          )}${files.length > 8 ? ' ...' : ''}): the server formats the result in a private copy, applies it, runs the check, and reverts if it fails.`
      : '';
  const summary = job.summary ? `worker summary: ${scalar(job.summary).slice(0, lean ? 300 : 1500)}` : '';
  const concerns =
    Array.isArray(job.concerns) && job.concerns.length
      ? `concerns: ${scalar(job.concerns.slice(0, 100).map(String).join('; ')).slice(0, lean ? 400 : 1500)}`
      : '';
  const error = job.error ? `error: ${scalar(job.error).slice(0, 1500)}` : '';
  const providerFailure = providerFailureLine(job.providerFailure);
  const providerFinishReason = providerFinishReasonLine(job.providerFinishReason);
  const budgetReservation = budgetReservationLine(job.budgetReservation);
  const budgetStop = job.status === 'BUDGET' ? budgetStopLine(job.budgetStop) : '';
  // A cap stop happens before the normal post-finish verifier phase. Keep the
  // command private, but make the safe path explicit: continuing lets the
  // configured verifier run; a reviewed late apply should use its
  // applyThenVerify counterpart rather than silently rely on a hand-written
  // evidence string.
  const skippedConfiguredVerifier =
    !reportMode && job.status === 'BUDGET' && typeof job.testCommand === 'string' && job.testCommand.trim() && !job.verify
      ? continuationReason
        ? 'configured verifier: not run because the worker reached its cap before finish. Continuation is blocked (see reason below); review the retained diff and check it in the primary.'
        : 'configured verifier: not run because the worker reached its cap before finish. Continue to let the server run it; if you apply the reviewed diff instead, use applyThenVerify with the same focused check.'
      : '';
  // Only a turn-cap stop is explained by the cap, and only while the record
  // still describes the cap the job has (a continuation raises it).
  const turnBudget =
    job.status === 'BUDGET' &&
    job.budgetStop?.cap === 'turns' &&
    (!Number.isSafeInteger(job.budget?.maxTurns) || job.budgetSizing?.maxTurns === job.budget.maxTurns)
      ? budgetSizingLine(job.budgetSizing)
      : '';
  // Why a provider stopped matters when a job did not finish; it is noise on success.
  const failureDiagnostics = !String(job.status || '').startsWith('DONE');
  const limitation =
    job.sandboxMode === 'policy-only' || job.verify?.result?.sandbox === 'policy-only'
      ? 'sandbox: policy-only (OS isolation unavailable)'
      : '';
  const unsafeVerifier = job.unsafePolicyOnlyVerifier === true ? 'verifier consent: unsafe policy-only fallback authorized by caller' : '';
  const workspaceCleanup =
    job.workspaceRetained === true
      ? 'workspace retained: worker files preserved — capture failed; resolve the Git/storage error, then retry offload_apply (dry run) to capture and audit the diff'
      : job.workspaceCleanupRequired === true
        ? `workspace cleanup: MANUAL REQUIRED${job.workspaceCleanupError ? ` — ${scalar(job.workspaceCleanupError)}` : ''}`
        : job.workspaceCleanupError
          ? `workspace cleanup: RETRYABLE ERROR — ${scalar(job.workspaceCleanupError)}`
          : '';
  const { nextActions, verifiedNoFinish, budgetVerified } = nextActionLines(job, {
    reportMode,
    violations,
    files,
    continuationReason,
    baseline,
    applyRunning,
    environmentFailure,
  });
  const raw = [
    line1,
    !reportMode && terminal.has(job.status) && notDoneLine(job),
    verifiedNoFinish &&
      'retained diff: configured verifier PASSED (exit 0); worker omitted finish. Review the diff; apply recommended with offload_apply + applyThenVerify. Completion of every requested edit still needs review.',
    budgetVerified &&
      'retained diff: configured verifier PASSED (exit 0) on the diff the worker left at its budget cap (no finish call). Review the diff; apply recommended with offload_apply + applyThenVerify. Completion of every requested edit still needs review.',
    meta,
    spendLine,
    cacheLine,
    budgetWarningLine(job),
    reportMode && reportReadSetLine(job.budgetSizing),
    outputCapLine(job),
    ...verifierPreflightLines(job.verifierPreflight, { lean }),
    remaining,
    ...timingLines(job, { lean, elapsed }),
    stallLine(stall),
    pricing,
    branch,
    changes && `worker changes: ${changes}`,
    scope,
    isolation,
    discarded,
    !reportMode && terminal.has(job.status) && scratchFilesLine(job, scalar),
    !reportMode &&
      sourceReadersLine(job.sourceReaders, {
        ...(terminal.has(job.status) && Array.isArray(job.files) ? { changed: job.files.map((file) => file?.path) } : {}),
        render: scalar,
      }),
    !reportMode &&
      applyBlocker(job) &&
      `apply: BLOCKED: ${scalar(applyBlocker(job))}. offload_apply will refuse this job, so review the diff and start a fresh job, or integrate it yourself knowing offload_revert cannot undo that.`,
    verify,
    !reportMode && terminal.has(job.status) && testAssertionLines(job.testAssertionChanges, lean),
    job.retainedDiffRecovery === true &&
      'worker stop: verification attempted on retained diff after transcript redaction; provider replay and automatic repair were suppressed',
    !reportMode &&
      job.malformedToolFinish === true &&
      'worker stop: the provider ended on malformed tool-call JSON; the server verifier passed on the retained diff, so the job finished without a finish call (no worker summary or testsRun)',
    !reportMode &&
      ['finish-protocol', 'no-finish'].includes(job.verifiedWithoutFinish) &&
      `worker stop: ${job.verifiedWithoutFinish === 'no-finish' ? 'the worker ended without calling finish' : 'the worker kept pairing finish with other tool calls'}; the server verifier passed on the retained diff, so the job finished without a finish call (no worker summary or testsRun)`,
    baselineDiff,
    durationWarnings,
    environment,
    verifierEnvironment,
    repairSkippedLine(job.repairSkipped),
    pluginVersionLine,
    autoExtensionLine(job.budgetSizing),
    appliedUnverified,
    applyFormat,
    applyVerify,
    formatterCheck,
    limitation,
    unsafeVerifier,
    workspaceCleanup,
    summary,
    concerns,
    reviewPacketLine(job),
    finishProtocolLine(job),
    reportSalvagedLine(job),
    ...providerTransitionLines(job),
    providerFailure,
    (!lean || failureDiagnostics) && providerFinishReason,
    (!lean || failureDiagnostics) && budgetReservation,
    failureDiagnostics && turnBudget,
    failureDiagnostics &&
      budgetStop &&
      (continuationReason ? budgetStop.replace(/(?: Turns, not USD, stopped it:| Continue with|; continue with).*$/, '.') : budgetStop),
    // Only beside the continue it explains, so it never contradicts a blocked continuation.
    !reportMode && job.status === 'BUDGET' && !files.length && nextActions.includes('continue') && noEditBudgetLine(job),
    skippedConfiguredVerifier,
    continuationLine,
    // Directly before `error:`, which it explains.
    failureDiagnostics && failingCallLine(job.toolFailure),
    error,
    `next: ${nextActions.join(' · ')}`,
  ]
    .filter(Boolean)
    .join('\n');
  return redactText(raw);
}
/**
 * The verify line's body: command, verdict, exit status, baseline note, the
 * sandbox that ran it, and (for a failing run) the failure tail. Shared so a
 * pre-repair line reads exactly like a live one.
 */
function verifierSummary(verify, lean) {
  const diagnostic = [verify?.result?.stdout, verify?.result?.stderr].filter(Boolean).join('\n');
  // A passing run's output is noise to a reviewer; a failing run's tail is the
  // evidence. The compact view keeps only the failure tail, and keeps it short.
  const showDiagnostic = diagnostic && (!lean || verify?.verdict !== 'PASS');
  const baseline = verify?.baseline && typeof verify.baseline === 'object' ? verify.baseline : undefined;
  // A PASS reached by the baseline-diff verifier means "no new failures", not a
  // green suite: the result's own non-zero exit stays visible beside it.
  const viaBaseline =
    baseline?.status === 'compared' && verify?.verdict === 'PASS'
      ? ` via baseline-diff: ${scalar(baseline.preexisting ?? 0)} pre-existing failure(s) tolerated, ${scalar(baseline.newFailureCount ?? 0)} new`
      : baseline?.status === 'inconclusive' && baseline.reason === 'environment-dominated'
        ? ` · baseline-diff INCONCLUSIVE (environment-dominated): ${scalar(baseline.preexisting ?? 0)} identical failure(s) in both runs, ${scalar(baseline.result?.deniedFailures ?? 0)} of ${scalar(baseline.result?.detailedFailures ?? 0)} of them sandbox denials, so the comparison says nothing about the change`
        : '';
  return `\`${scalar(verify.command || '')}\` ${scalar(verify.verdict || 'UNVERIFIED')}${verify.result?.code != null ? ` (exit ${scalar(verify.result.code)})` : ''}${viaBaseline}${verify.result?.sandbox ? ` · sandbox: ${scalar(verify.result.sandbox)}` : ''}${showDiagnostic ? `\n${verifierOutput(diagnostic, lean ? 20 : 40)}` : ''}`;
}
/** The fixed finish-protocol problems a report job's invalid finish call had, when the loop recorded any. */
function finishProtocolLine(job) {
  if (!reportModeOf(job) || !Array.isArray(job.finishProblems)) return '';
  const problems = job.finishProblems.slice(0, 6).filter((item) => typeof item === 'string' && item);
  return problems.length ? `finish protocol: ${problems.map((item) => scalar(item).slice(0, 200)).join('; ')}` : '';
}
function reportSalvagedLine(job) {
  if (!reportModeOf(job)) return '';
  if (job.reportSalvage === 'finish-arguments')
    return `report salvaged: ${
      Array.isArray(job.finishProblems) && job.finishProblems.includes('finish was not the only tool call')
        ? 'the finish call was rejected'
        : 'the finish arguments were invalid'
    }; reportResult.text holds the drafted report, unreviewed`;
  if (job.reportSalvage === 'plain-text')
    return 'report salvaged: the worker ended in plain text without calling finish; reportResult.text holds its last message, unreviewed';
  if (job.reportSalvage === 'summary-only')
    return 'report salvaged: the finish had a summary and a passing review packet but no detailed report; reportResult.text holds the summary, unreviewed';
  if (job.reportSalvage === 'truncated-finish')
    return 'report salvaged: the finish call was cut off by the output cap; reportResult.text holds the drafted report up to the cut, unreviewed and possibly incomplete';
  if (job.reportSalvage === 'truncated-text')
    return "report salvaged: the output cap cut off the worker's response before any finish call; reportResult.text holds its drafted text up to the cut, unreviewed and possibly incomplete";
  if (job.reportSalvage === 'truncated-reasoning')
    return "report salvaged: the output cap cut off the worker's response before any finish call; reportResult.text holds the worker's reasoning up to the cut, not a finished report, unreviewed and possibly incomplete";
  return '';
}
const reportModeOf = (job) => job?.mode === 'report';
/** A verifier PASS says nothing about work the worker itself reports as never done. */
function notDoneLine(job) {
  const requirements = job.reviewPacket === true ? job.reviewPacketEvidence?.requirements : undefined;
  if (!Array.isArray(requirements)) return '';
  const criteria = requirements
    .filter((entry) => entry?.status === 'not_done' && Number.isSafeInteger(entry.criterion))
    .map((entry) => entry.criterion);
  if (!criteria.length) return '';
  return `INCOMPLETE: the worker's review packet marks ${criteria.length} of ${requirements.length} requirement(s) not_done (criterion ${criteria.slice(0, 20).join(', ')}${criteria.length > 20 ? ', …' : ''}). ${scalar(job.status)} does not mean the task is complete: do or re-delegate the missing work.`;
}
/** One-line verdict on the worker's review packet; empty unless the job requested one. */
function reviewPacketLine(job) {
  if (job.reviewPacket !== true) return '';
  const check = job.reviewPacketCheck;
  if (!check || typeof check !== 'object' || Array.isArray(check))
    return /^(DONE|VERIFY)/.test(String(job.status || '')) ? 'Review packet: missing' : '';
  if (check.status !== 'passed') {
    const defects = Array.isArray(check.defects) ? check.defects : [];
    return `Review packet: FAILED - ${scalar(defects[0] ?? 'check failed').slice(0, 300)}${defects.length > 1 ? ` (+${defects.length - 1} more)` : ''}`;
  }
  const spot = Array.isArray(check.spotCheck) ? check.spotCheck.filter(Number.isSafeInteger).map((index) => index + 1) : [];
  const notDone = Array.isArray(check.notDone) ? check.notDone.length : 0;
  const drifted = Number.isSafeInteger(check.driftedClaims) && check.driftedClaims > 0 ? check.driftedClaims : 0;
  return `Review packet: passed - ${scalar(check.verifiedClaims ?? 0)}/${scalar(check.claims ?? 0)} quotes verified, ${scalar(check.uncertain ?? 0)} uncertain${notDone ? `, ${notDone} not fully done` : ''}${spot.length ? `, spot-check claims ${spot.join(',')}` : ''}${drifted ? `, ${drifted} quote(s) cited off by up to 8 lines` : ''}`;
}
/** Keep old expectations prominent even beside PASS; additions stay in the diff. */
function testAssertionLines(audit, lean) {
  if (!audit || !Number.isSafeInteger(audit.totalRemoved) || audit.totalRemoved <= 0 || !Array.isArray(audit.removed)) return '';
  const lines = audit.removed
    .slice(0, 200)
    .filter(
      (entry) => typeof entry?.path === 'string' && Number.isSafeInteger(entry.line) && entry.line > 0 && typeof entry.text === 'string',
    )
    .slice(0, lean ? 20 : 200);
  const omitted = Math.max(0, audit.totalRemoved - lines.length);
  return [
    `pre-existing test/assertion lines changed or removed: ${audit.totalRemoved} (- lines only; review original expectations)`,
    ...lines.map((entry) => {
      const text = scalar(entry.text);
      const limit = lean ? 300 : 1100;
      return `  - ${scalar(entry.path)}:${entry.line}: ${text.length > limit ? `${text.slice(0, limit)} … [line truncated]` : text}`;
    }),
    omitted && `  | ${omitted} more old line(s) omitted; read the full diff`,
    '  | Includes fixture data and setup conservatively; this is review evidence, not a finding of weakened tests. Added (+) lines are separate in the diff.',
  ]
    .filter(Boolean)
    .join('\n');
}
/** What a FAILED job's worker did wrong, kept on a diff the primary applied from it. */
function originalFailure(failure) {
  if (!failure || typeof failure !== 'object' || Array.isArray(failure) || typeof failure.reason !== 'string') return '';
  const kind = safeFailureKind(failure.kind);
  return `; original failure: ${kind ? `${kind}: ` : ''}${scalar(failure.reason).slice(0, 300)}`;
}
const TIME_PARTS = [
  ['queue', 'queueMs'],
  ['setup', 'setupMs'],
  ['startup', 'startupMs'],
  ['provider', 'providerMs'],
  ['tools', 'toolMs'],
  ['verify', 'verifyMs'],
  ['finalize', 'finalizeMs'],
  ['other', 'otherMs'],
];
// Queue, setup and startup are noise below this; their time is folded into "other".
const SMALL_PART_MS = 5_000;
/**
 * Where the wall clock went: `time:` is the whole job (all rounds), and the
 * full report adds one line per round and the primary's own idle time between
 * rounds. Built only from the closed shape sanitizeTiming returns.
 */
function timingLines(job, { lean, elapsed }) {
  const timing = sanitizeTiming(job.timing);
  if (!timing) return [];
  const totals = timingTotals(timing);
  const total = totals.queueMs + totals.setupMs + totals.activeMs;
  if (lean && total < 5_000) return [];
  const finished = terminal.has(job.status);
  const folded = ['queueMs', 'setupMs', 'startupMs'].filter((key) => totals[key] < SMALL_PART_MS);
  const parts = TIME_PARTS.map(([name, key]) => ({
    name,
    ms:
      key === 'otherMs' ? totals.otherMs + folded.reduce((sum, hidden) => sum + totals[hidden], 0) : folded.includes(key) ? 0 : totals[key],
  })).filter((part) => part.ms >= 1_000);
  const detailFor = {
    provider: totals.providerCalls
      ? ` (${totals.providerCalls} call${totals.providerCalls === 1 ? '' : 's'}${totals.providerMaxMs ? `, max ${formatDuration(totals.providerMaxMs)}` : ''})`
      : '',
    tools: totals.toolMaxName && totals.toolMaxMs ? ` (max ${totals.toolMaxName} ${formatDuration(totals.toolMaxMs)})` : '',
  };
  const equation = parts.map((part) => `${part.name} ${formatDuration(part.ms)}${detailFor[part.name] ?? ''}`).join(' + ');
  const major = parts.filter((part) => part.name !== 'other').sort((a, b) => b.ms - a.ms)[0];
  const share = major && total ? major.ms / total : 0;
  const dominant =
    major && (['TIMEOUT', 'BUDGET'].includes(job.status) || (total >= 300_000 && share >= 0.6))
      ? ` - dominant: ${major.name} ${Math.round(share * 100)}%`
      : '';
  const lines = [`${finished ? 'time' : 'time (so far)'}: ${formatDuration(total)}${equation ? ` = ${equation}` : ''}${dominant}`];
  if (!lean) {
    for (const round of timing.rounds) {
      const shown = TIME_PARTS.filter(([, key]) => key !== 'otherMs' || round.otherMs > 0)
        .map(([name, key]) => [name, round[key]])
        .filter(([, ms]) => ms > 0)
        .map(([name, ms]) => `${name} ${formatDuration(ms)}`);
      lines.push(`timing round ${round.round} (${round.reason}): ${shown.join(' · ') || 'no time recorded'}`);
    }
    // The job's own clock minus everything a round accounts for: the primary's
    // think time before it repaired or continued, not a fault of the job.
    const accounted = timing.rounds.reduce(
      (sum, round) => sum + (round.queueMs ?? 0) + round.activeMs + (round.round > 0 ? (round.setupMs ?? 0) : 0),
      0,
    );
    const idle = elapsed - accounted;
    if (timing.rounds.length > 1 && finished && idle >= 30_000 && idle >= elapsed * 0.1)
      lines.push(`timing idle between rounds: ${formatDuration(idle)} (time before a repair or continue was requested)`);
  }
  return lines;
}
/** The advisory stall warning of a running job, rebuilt from its closed fields. */
function stallLine(value) {
  if (!value || typeof value !== 'object' || ![1, 2].includes(value.level) || typeof value.message !== 'string') return '';
  return `stall: ${scalar(value.message).slice(0, 400)}`;
}
/** What applyThenVerifyFormat rewrote before the diff was applied; the retained diff is the formatted one from then on. */
function applyFormatLine(value) {
  const record = publicApplyFormat(value);
  if (!record || !record.changedCount) return '';
  const shown = record.changed.slice(0, 10).map(scalar).join(', ');
  return `apply format: \`${scalar(record.command).slice(0, 300)}\` rewrote ${record.changedCount} job file${record.changedCount === 1 ? '' : 's'} before applying (${shown}${record.changedCount > 10 ? ', ...' : ''}); the retained diff and its revert patch are the formatted result`;
}
/**
 * One line per applyThenVerify state, then the command's output tail nested like
 * any verifier output. A pass is the primary's own check run by the server after
 * applying: it is never described as server-verified.
 */
function applyVerifyLines(record, lean) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return '';
  const command = `\`${scalar(record.command || '').slice(0, 300)}\``;
  const seconds = Number.isFinite(record.durationMs) ? tenths(record.durationMs) : undefined;
  const ran =
    [record.ranUnder ? `sandbox: ${scalar(record.ranUnder)}` : '', record.location === 'scratch' ? 'in a scratch copy of the primary' : '']
      .filter(Boolean)
      .join(', ') || undefined;
  // The label states what actually ran: consent only permits an unsandboxed
  // run, and a host that can sandbox still sandboxes it.
  const unsandboxed =
    record.sandbox !== 'policy-only-authorized'
      ? ''
      : record.ranUnder === 'macos'
        ? ' Policy-only consent was given but the command ran sandboxed.'
        : ' UNSANDBOXED (policy-only authorized by the caller).';
  const tail = (lines) => (record.outputTail ? `\n${verifierOutput(record.outputTail, lines)}` : '');
  const outcome = scalar(record.outcome || 'unknown');
  if (['applying', 'verifying', 'reverting'].includes(record.phase))
    return `applyThenVerify RUNNING (${scalar(record.phase)}) since ${scalar(record.startedAt || 'unknown')}: ${command} — the diff is applied and will be reverted automatically if this fails`;
  if (record.outcome === 'PASSED') {
    const tolerated = Array.isArray(record.tolerated) ? record.tolerated.filter((name) => typeof name === 'string') : [];
    if (tolerated.length) {
      const exit = Number.isInteger(record.exitCode) && record.exitCode !== 0 ? `exit ${scalar(record.exitCode)}` : 'exit unknown';
      const unused = Array.isArray(record.toleratedUnused) ? record.toleratedUnused.length : 0;
      const inferredTolerance = record.toleranceFormat === 'inferred-testOutput' ? ` ${INFERRED_TOLERANCE_NOTE}` : '';
      return `applyThenVerify PASSED with ${tolerated.length} known environment-only failure${tolerated.length === 1 ? '' : 's'} tolerated (${exit}): ${tolerated.slice(0, 10).map(scalar).join(', ')}${unused ? ` (not failing this run: ${record.toleratedUnused.slice(0, 10).map(scalar).join(', ')})` : ''} — the diff was applied and the job is DONE_UNVERIFIED: the primary named these failing tests as environment-only, the server only recorded the run.${inferredTolerance}${unsandboxed}${tail(lean ? 10 : 40)}`;
    }
    const others = Array.isArray(record.primaryChangedDuringVerify) && record.primaryChangedDuringVerify.length;
    return `applyThenVerify PASSED (${[`exit ${scalar(record.exitCode ?? 0)}`, seconds, ran].filter(Boolean).join(', ')}): ${command} — the primary's own check, run by the server after applying; the job is DONE_UNVERIFIED, not server-verified.${unsandboxed}${others ? ` Other primary files changed meanwhile: ${record.primaryChangedDuringVerify.slice(0, 20).map(scalar).join(', ')}.` : ''}${tail(lean ? 10 : 40)}`;
  }
  if (record.outcome === 'INTERRUPTED')
    return `applyThenVerify INTERRUPTED: the server stopped before a result was recorded; the diff ${record.reverted ? 'was restored' : 'is STILL APPLIED'}; treat it as UNVERIFIED${record.autoRevertError ? ` (${scalar(record.autoRevertError)})` : ''}`;
  if (record.outcome === 'PRIMARY_CHANGED')
    return `applyThenVerify ${scalar(record.commandOutcome || 'finished')} but the primary changed during verification, so the AUTO-REVERT DID NOT COMPLETE (${scalar(record.autoRevertError || 'job-owned paths changed')}) — the diff is STILL APPLIED; inspect the primary, then run offload_revert (dry run first)${tail(lean ? 20 : 40)}`;
  if (record.reverted !== true)
    return `applyThenVerify ${outcome}: VERIFICATION DID NOT PASS and the AUTO-REVERT DID NOT COMPLETE (${scalar(record.autoRevertError || 'unknown')}) — the diff is STILL APPLIED; run offload_revert (dry run first)${tail(lean ? 20 : 40)}`;
  const exit =
    record.exitCode !== undefined ? `exit ${scalar(record.exitCode)}` : record.error ? scalar(record.error).slice(0, 160) : undefined;
  // `applyThenVerify` intentionally hides the primary checkout's Git metadata
  // from the command. Some test helpers need that metadata even when their
  // fixtures live in a disposable temp directory. This is advice only; it
  // never changes the failed command's outcome or the revert decision.
  const gitFixtureHint =
    record.outcome === 'FAILED' &&
    typeof record.outputTail === 'string' &&
    /\brepoPath must be inside a git working tree\b/.test(record.outputTail)
      ? ' This check needs Git metadata that applyThenVerify intentionally keeps unreadable. Run it yourself in the primary checkout, then call offload_apply with verifiedBy; do not widen the sandbox.'
      : '';
  // The read-only primary denies writes into the repo tree; a scratch copy grants them.
  const scratchHint =
    !gitFixtureHint &&
    record.location !== 'scratch' &&
    record.outcome === 'FAILED' &&
    typeof record.outputTail === 'string' &&
    /\b(?:EPERM|EACCES)\b|operation not permitted|permission denied/i.test(record.outputTail)
      ? ' The command was denied a write; if the suite writes into the repo tree (fixtures, mkdtemp under the project), retry with applyThenVerifyIn: "scratch".'
      : '';
  // A rejected tolerance must say why the caller's known-failure list did not
  // make the run a pass; the names it did not cover show what is left.
  const tolerance =
    typeof record.toleranceRejected === 'string'
      ? ` Tolerance not applied: ${scalar(record.toleranceRejected).slice(0, 120)}${
          Array.isArray(record.toleranceUntolerated) && record.toleranceUntolerated.length
            ? ` (failing tests you did not name: ${record.toleranceUntolerated.slice(0, 10).map(scalar).join(', ')})`
            : ''
        }.${record.toleranceRejected === 'unparseable-output' ? testOutputAdvice(record.toleranceSuggestion, 'tolerance') : ''}${
          record.toleranceFormat === 'inferred-testOutput' ? ` ${INFERRED_TOLERANCE_NOTE}` : ''
        }`
      : '';
  // A formatter's check mode is fixed by formatting, which the same call can do first.
  const formatHint =
    record.outcome === 'FAILED' && looksLikeFormatterCheck(record.outputTail)
      ? " The output is a formatter's check mode: call offload_apply again with applyThenVerifyFormat set to that formatter's write command on the job's files, so the result is formatted before it is applied and checked."
      : '';
  return `applyThenVerify ${outcome}${exit || seconds ? ` (${[exit, seconds, ran].filter(Boolean).join(', ')})` : ''}: ${command} — the diff was REVERTED; the primary's job-owned paths are verified identical to before${record.primaryRestoredExactly === false ? ' (other primary files changed during verification and were left alone)' : ''}. Fix the cause and call offload_apply again${tolerance}${gitFixtureHint}${scratchHint}${formatHint}${tail(lean ? 20 : 40)}`;
}
const BASELINE_HINTS = {
  'unparseable-output': 'Use a runner with node:test/TAP/jest/pytest/go/cargo output so failing tests can be named.',
  'baseline-timed-out': 'The untouched-snapshot run timed out: raise verifierTimeoutSec.',
  'result-timed-out': 'Raise verifierTimeoutSec.',
  'incomplete-output': 'The run ended without a test summary (crash or kill), so missing failures cannot be ruled out.',
  'stopped-early':
    "The runner stopped before running every test (pytest -x/--maxfail or a collection error, cargo without --no-fail-fast, go -failfast, --bail), so the worker's new tests may never have run: drop the flag, or pass --no-fail-fast / --continue-on-collection-errors.",
  'failure-list-truncated': 'Too many distinct failures to compare.',
  'count-increase-without-new-names': 'More tests fail than in the snapshot but under the same names (the same test in another file?).',
  'unparsed-failures': 'The summary reports more failures than could be named.',
  'baseline-unavailable': 'The untouched snapshot could not be run.',
  'baseline-cancelled': 'The job was cancelled during the snapshot run.',
  'environment-dominated':
    'Both runs failed identically, mostly on sandbox denials (spawn EPERM, Operation not permitted, unreadable .git), with no more passing tests than failing ones, and finished far faster than the tested files suggest, so the comparison carried no evidence about the change.',
};
const DURATION_SOURCES = {
  history: 'the median of recent passing runs of this command',
  snapshot: 'the untouched-snapshot run',
};
/** One advisory line per verifier run that finished implausibly fast for this command. */
function durationWarningLines(warnings) {
  return (Array.isArray(warnings) ? warnings : [])
    .filter((warning) => DURATION_SOURCES[warning?.source] && (warning.run === 'result' || warning.run === 'snapshot'))
    .slice(0, 2)
    .map(
      (warning) =>
        `verify duration warning: the ${warning.run === 'result' ? 'result' : 'untouched-snapshot'} run took ${tenths(warning.durationMs)}, under ${scalar(Math.round((Number.isFinite(warning.minFraction) ? warning.minFraction : 0) * 100))}% of the ${tenths(warning.expectedMs)} expected from ${DURATION_SOURCES[warning.source]}; the suite may not have run, so check its output before trusting the verdict.`,
    )
    .join('\n');
}
/** Failure-shaped output lines of an inconclusive comparison: unparsed evidence, not proven test names. */
function unparsedLines(value, lean) {
  if (!value || typeof value !== 'object') return [];
  const group = (label, items) => {
    const all = (Array.isArray(items) ? items : []).slice(0, 50);
    if (!all.length) return [];
    const shown = all.slice(0, lean ? 8 : all.length);
    return [
      `unparsed failure-shaped output lines ${label} (not proven test names):`,
      ...shown.map((line) => `  | ${scalar(line)}`),
      ...(all.length > shown.length ? [`  | (+${scalar(all.length - shown.length)} more)`] : []),
    ];
  };
  if (value.comparable === false)
    return group('from the result run (not comparable: the untouched snapshot run produced no usable output)', value.notComparable);
  return [
    ...group('not in the snapshot run output (new)', value.new),
    ...group('also in the snapshot run output (also in snapshot)', value.shared),
  ];
}
/** Nested, single-line names: a failing test's name is untrusted text and must not forge a report field. */
function baselineLines(baseline, lean) {
  const names = Array.isArray(baseline.newFailures) ? baseline.newFailures.slice(0, 50) : [];
  const shown = names.slice(0, lean ? 8 : names.length).map((name) => `  | ${scalar(name)}`);
  const hidden = Math.max(0, (Number.isFinite(baseline.newFailureCount) ? baseline.newFailureCount : names.length) - shown.length);
  const changed = Array.isArray(baseline.changedFailures) ? baseline.changedFailures.slice(0, lean ? 8 : 50) : [];
  const place = (item) => `${scalar(item?.headline ?? '')}${item?.location ? ` (${scalar(item.location)})` : ''}`;
  const changedList = changed.flatMap((item) => [
    `  still failing, different error: ${scalar(item?.name ?? '')}`,
    `    was: ${place(item?.before)}`,
    `    now: ${place(item?.after)}`,
  ]);
  const changedCount = Number.isFinite(baseline.changedFailureCount) ? baseline.changedFailureCount : changed.length;
  const list = [...shown, ...(hidden ? [`  | (+${scalar(hidden)} more)`] : []), ...changedList];
  if (baseline.status === 'compared' && baseline.regression)
    return [
      `baseline-diff: the untouched snapshot passed but the result failed (exit ${scalar(baseline.result?.code ?? '?')}) · ${scalar(baseline.newFailureCount ?? 0)} failing test(s) parsed`,
      ...list,
    ].join('\n');
  if (baseline.status === 'compared')
    return [
      `baseline-diff: ${scalar(baseline.result?.failures ?? 0)} failing now vs ${scalar(baseline.baseline?.failures ?? 0)} in the untouched snapshot · ${scalar(baseline.newFailureCount ?? 0)} new${changedCount ? `, ${scalar(changedCount)} still failing, different error` : ''}, ${scalar(baseline.preexisting ?? 0)} pre-existing, ${scalar(baseline.fixed ?? 0)} fixed · snapshot run ${tenths(baseline.baseline?.durationMs)}, result run ${tenths(baseline.result?.durationMs)}`,
      ...list,
    ].join('\n');
  if (baseline.status === 'inconclusive' && baseline.reason === 'environment-dominated')
    return `baseline-diff: INCONCLUSIVE (environment-dominated) - ${scalar(baseline.result?.failures ?? 0)} failing now vs ${scalar(baseline.baseline?.failures ?? 0)} in the untouched snapshot, ${scalar(baseline.result?.passed ?? 0)} passing · sandbox denials in ${scalar(baseline.result?.deniedFailures ?? 0)} of ${scalar(baseline.result?.detailedFailures ?? 0)} failure detail(s) now, ${scalar(baseline.baseline?.deniedFailures ?? 0)} of ${scalar(baseline.baseline?.detailedFailures ?? 0)} in the snapshot · snapshot run ${tenths(baseline.baseline?.durationMs)}, result run ${tenths(baseline.result?.durationMs)}, expected at least ${tenths(baseline.expectedMs)} for the tested files - treated as an environment failure; no repair round was spent. ${BASELINE_HINTS['environment-dominated']}`;
  if (baseline.status === 'inconclusive')
    return [
      `baseline-diff: INCONCLUSIVE (${scalar(baseline.reason || 'unknown')}) - treated as a failure; no repair round was spent. ${BASELINE_HINTS[baseline.reason] || ''}`.trimEnd(),
      ...unparsedLines(baseline.unparsedFailures, lean),
    ].join('\n');
  if (baseline.status === 'skipped' && baseline.reason === 'result-timed-out')
    return `baseline-diff: skipped (the result run timed out). ${BASELINE_HINTS['result-timed-out']}`;
  if (baseline.status === 'skipped' && baseline.reason === 'sandbox-unavailable')
    return 'baseline-diff: skipped (the verifier did not run under the macOS sandbox)';
  return '';
}
/**
 * The call the loop guard stopped on, as one line a stray newline in an argument cannot split.
 * safeToolFailure already strips controls, newlines and secrets; scalar() is a second layer
 * so a future change to that sanitizer cannot let a field split or forge a report line.
 */
function failingCallLine(value) {
  const failure = safeToolFailure(value);
  if (!failure) return '';
  const call = [scalar(failure.tool), failure.args && scalar(failure.args)].filter(Boolean).join(' ');
  return `last failing tool call: ${call} (turn ${failure.turn}, failed ${failure.repeats}x)${failure.error ? ` -- ${scalar(failure.error)}` : ''}`;
}
function providerFinishReasonLine(value) {
  const reasons = new Set(['stop', 'length', 'tool_calls', 'function_call', 'content_filter', 'other']);
  return reasons.has(value) ? `provider finish reason: ${value}` : '';
}
const BUDGET_STOP_CAPS = new Set(['turns', 'usd', 'reservation', 'other']);
const tenths = (ms) => `${Math.round((Number.isFinite(ms) ? ms : 0) / 100) / 10}s`;

const money = (value) => (value === 0 || value >= 0.01 ? value.toFixed(2) : value.toFixed(4));
/** Which cap ended a BUDGET round, with the spend against it, so the primary raises the right one. */
function budgetStopLine(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !BUDGET_STOP_CAPS.has(value.cap)) return '';
  const { turns, maxTurns, costUsd, maxUsd } = value;
  if (![turns, maxTurns].every((n) => Number.isSafeInteger(n) && n >= 0) || ![costUsd, maxUsd].every((n) => Number.isFinite(n) && n >= 0))
    return '';
  const used = `${turns}/${maxTurns} turns`;
  const spent = `$${money(costUsd)} of $${money(maxUsd)}`;
  const left = `$${money(Math.max(0, maxUsd - costUsd))}`;
  switch (value.cap) {
    case 'turns':
      return `budget stop: TURN cap reached (${used}; ${spent} spent, ${left} left). Turns, not USD, stopped it: offload_continue with extraTurns only.`;
    case 'usd':
      return `budget stop: USD cap reached (${spent}; ${used} used). Continue with extraUsd.`;
    case 'reservation':
      return `budget stop: the remaining ${left} cannot fund the next request (${used}, ${spent}); continue with extraUsd.`;
    default:
      return `budget stop: ${used}, ${spent}.`;
  }
}
/** A BUDGET stop before the first edit: what a continuation keeps, and what its next request needs. */
function noEditBudgetLine(job) {
  const reserves = job.budgetStop?.cap === 'reservation' ? job.budgetReservation?.requiredUsd : undefined;
  const need =
    Number.isFinite(reserves) && reserves > 0 && reserves < 10_000
      ? ` The next request alone reserves about $${money(reserves)}, so raise by several times that.`
      : '';
  return `no edits yet: the worker stopped before its first edit. offload_continue with ${job.budgetStop?.cap === 'turns' ? 'extraTurns' : 'extraUsd'} keeps what it read in the conversation (a fresh job pays for those reads again), and tells it to start editing.${need} If the reads were too large for the cap, start a fresh job with :START-END ranges instead.`;
}
/** Shown only when the server flagged the cap (it is below its own recommendation). */
function budgetSizingLine(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !TURN_SOURCES.has(value.turnsSource)) return '';
  const warnings = Array.isArray(value.warnings) ? value.warnings.filter((w) => typeof w === 'string' && w).slice(0, 4) : [];
  if (!warnings.length || !Number.isSafeInteger(value.maxTurns)) return '';
  const recommended = Number.isSafeInteger(value.recommendedTurns) ? `; recommended ${value.recommendedTurns}` : '';
  return `turn budget: ${value.maxTurns} (${scalar(value.turnsSource)}${recommended}) - ${warnings.map((w) => scalar(w).slice(0, 400)).join(' ')}`;
}
/** The one automatic turn extension the server granted on a Flash-route cap, when it did. */
function autoExtensionLine(value) {
  const ext = value && typeof value === 'object' && !Array.isArray(value) ? value.autoExtended : undefined;
  if (!ext || typeof ext !== 'object') return '';
  const { extraTurns, fromMaxTurns, toMaxTurns, spentUsd, maxUsd } = ext;
  if (![extraTurns, fromMaxTurns, toMaxTurns].every((n) => Number.isSafeInteger(n) && n > 0)) return '';
  const spend =
    Number.isFinite(spentUsd) && Number.isFinite(maxUsd) && spentUsd >= 0 && maxUsd > 0
      ? ` with only $${money(spentUsd)} of $${money(maxUsd)} spent`
      : '';
  return `turn cap auto-extended: +${extraTurns} turns (${fromMaxTurns} -> ${toMaxTurns}) once, near the cap${spend}; the worker was told to wrap up and call finish. maxUsd was not raised.`;
}
/** Report jobs only: the declared read set against what the worker retains, when sizing flagged it. */
function reportReadSetLine(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const { readChars, retentionChars } = value;
  const warned = Array.isArray(value.warnings) && value.warnings.some((w) => typeof w === 'string' && /declared reads/.test(w));
  if (!warned || ![readChars, retentionChars].every((n) => Number.isSafeInteger(n) && n >= 0)) return '';
  return `report read set: ~${readChars} chars declared; retention ${retentionChars} chars`;
}
function budgetReservationLine(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const projections = new Set(['raw', 'tool-elision', 'deep-tool-elision']);
  const numeric = [
    'conservativeInputTokens',
    'conservativeInputUsd',
    'minOutputTokens',
    'minOutputUsd',
    'remainingUsd',
    'requiredUsd',
    'shortfallUsd',
    'elidedToolResults',
  ];
  if (
    !projections.has(value.projection) ||
    value.minOutputTokens !== 16 ||
    numeric.some((key) => !Number.isFinite(value[key]) || value[key] < 0)
  )
    return '';
  return `budget reservation: ${value.projection}; input ${value.conservativeInputTokens} tokens/$${value.conservativeInputUsd}; minimum output ${value.minOutputTokens} tokens/$${value.minOutputUsd}; remaining $${value.remainingUsd}; required $${value.requiredUsd}; shortfall $${value.shortfallUsd}; elided tool results ${value.elidedToolResults}`;
}
function providerFailureLine(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const kinds = new Set(['request', 'response', 'http', 'transport', 'attempt_timeout', 'redirect', 'sse_protocol', 'sse_limit']);
  if (!kinds.has(value.kind)) return '';
  const attempt =
    Number.isSafeInteger(value.attempts) && value.attempts > 0 && value.attempts <= 16
      ? ` after ${value.attempts} attempt${value.attempts === 1 ? '' : 's'}`
      : '';
  const status =
    value.kind === 'http' && Number.isSafeInteger(value.status) && value.status >= 100 && value.status <= 599
      ? ` HTTP ${value.status}`
      : '';
  const timeout =
    value.kind === 'attempt_timeout' && Number.isSafeInteger(value.timeoutMs) && value.timeoutMs >= 30_000 && value.timeoutMs <= 600_000
      ? ` (${Math.floor(value.timeoutMs / 1000)}s limit)`
      : '';
  const reason =
    (value.kind === 'request' || value.kind === 'response') &&
    typeof value.reason === 'string' &&
    /^[a-z][a-z0-9_]{0,63}$/.test(value.reason)
      ? ` (${value.reason})`
      : '';
  const slug = (item) => (typeof item === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(item) ? item : undefined);
  const errorType = value.kind === 'http' ? slug(value.errorType) : undefined;
  const errorCode = value.kind === 'http' ? slug(value.errorCode) : undefined;
  const detail =
    errorType || errorCode
      ? ` (${[errorType ? `type ${errorType}` : '', errorCode ? `code ${errorCode}` : ''].filter(Boolean).join(', ')})`
      : '';
  const retry = typeof value.retryable === 'boolean' ? ` · ${value.retryable ? 'transient' : 'not retryable'}` : '';
  const hints = {
    usage_limit: 'provider API usage/spend limit reached for this key (not a credit-exhaustion signal; no fallback)',
    thinking_block: 'provider rejected a replayed thinking block',
    tool_pairing: 'provider rejected the tool_use/tool_result pairing in the transcript',
    cache_control: 'provider rejected the cache_control layout',
    request_size: 'request exceeded a provider size or count limit',
    credit_wording: 'provider message mentions credit/billing but was not a recognised credit-exhaustion signal (no fallback)',
    context_length: 'context length exceeded',
  };
  const hint =
    value.kind === 'http' && typeof value.hint === 'string' && Object.hasOwn(hints, value.hint) ? ` · hint: ${hints[value.hint]}` : '';
  return `provider failure: ${scalar(value.kind)}${reason}${status}${detail}${attempt}${timeout}${retry}${hint}`;
}
function parseTimestamp(value) {
  return typeof value === 'string' || value instanceof Date ? Date.parse(value) : NaN;
}
function stripControls(value) {
  return stripTerminalControls(String(value))
    .replace(/\t/g, '↹')
    .replace(/[\x7F-\x9F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
}
function providerTransitionLines(job) {
  const stage = Number.isSafeInteger(job.providerStage) && job.providerStage > 0 ? job.providerStage : job.creditFallback === true ? 1 : 0;
  // A job that began past route 0 under a credit cool-down took no hop for the routes it skipped.
  const start = Number.isSafeInteger(job.providerStartStage) && job.providerStartStage > 0 ? Math.min(job.providerStartStage, stage) : 0;
  const execution = job.executionProfile;
  const routes = [execution, ...(execution?.fallbacks ?? (execution?.fallback ? [execution.fallback] : []))];
  const cooldown = job.creditCooldown;
  return [
    start > 0 &&
      `provider cool-down: started on ${scalar(routes[start]?.model)}, skipping ${routes
        .slice(0, start)
        .map((route) => scalar(route?.model))
        .join(
          ', ',
        )} (explicit credit exhaustion${cooldown?.sourceJobId ? ` in ${scalar(cooldown.sourceJobId)}` : ''}${cooldown?.exhaustedAt ? ` at ${scalar(cooldown.exhaustedAt)}` : ''}; cool-down until ${scalar(cooldown?.until ?? 'unknown')})`,
    ...Array.from(
      { length: Math.max(0, Math.min(stage, 2) - start) },
      (_, hop) =>
        `provider transition: ${scalar(routes[start + hop]?.model)} -> ${scalar(routes[start + hop + 1]?.model)} (explicit credit exhaustion; work and conversation retained)`,
    ),
  ].filter(Boolean);
}
function scalar(value) {
  // Strip an entire terminal sequence before clipping. Clipping first could
  // leave an unterminated OSC sequence whose legitimate suffix is discarded.
  return redactText(
    stripControls(String(value))
      .slice(0, 4_096)
      .replace(/[\r\n]/g, '↩'),
  );
}
function verifierOutput(text, lines) {
  // Verifier output is deliberately multiline, but it is always visually
  // nested so a test cannot forge report fields such as `scope:` or `JOB`.
  return redactText(
    stripControls(String(text))
      .split(/\r?\n/)
      .slice(-lines)
      .map((line) => `  | ${line}`)
      .join('\n'),
  );
}
