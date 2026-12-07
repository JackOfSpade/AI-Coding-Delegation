/**
 * A capped implementation recovery that was queued but never sent: the round
 * stopped on a cap (the next request's budget reservation, or the clock)
 * before the request crossed the provider boundary, which persists
 * `consumed` first. Nothing was billed, and the durable transcript ends in the
 * exact queued tail, so a continuation can send that very request once the
 * cap is raised. It cannot carry a note: the queued request owns its tail.
 */
export const queuedRecoveryResumable = (job) =>
  job.cappedFinishRecovery === 'queued' &&
  job.budgetFinishRecovery === undefined &&
  job.transcriptReplayable !== false &&
  (job.status === 'BUDGET' || job.status === 'TIMEOUT');

/** Closed diagnoses shared by reports and the pre-mutation repair gate.
 * Never discard provider reasoning or replay an ambiguously billed request.
 * `forContinuation` asks about offload_continue, which may resume a queued,
 * never-sent capped recovery (see queuedRecoveryResumable); a repair would
 * append its defects to that tail, so it stays blocked. */
export function continuationBlocker(job, { forContinuation = false } = {}) {
  if (job.budgetFinishRecovery !== undefined)
    return 'job has an unresolved budget finish recovery; a terminal provider request may already have been billed and cannot be safely replayed; start a fresh job';
  if (job.cappedFinishRecovery === 'queued' && forContinuation && queuedRecoveryResumable(job)) {
    // Resumable: fall through to the remaining checks.
  } else if (job.cappedFinishRecovery === 'queued' || job.cappedFinishRecovery === 'consumed')
    return job.cappedFinishRecovery === 'queued'
      ? 'job has an unresolved capped implementation recovery; its constrained provider request cannot be safely reopened with new instructions; start a fresh job (offload_continue resumes it only after a BUDGET or TIMEOUT stop)'
      : 'job has an unresolved capped implementation recovery; its constrained provider request cannot be safely reopened; start a fresh job';
  if (job.transcriptReplayable === false)
    return 'durable transcript reasoning is unavailable for safe provider replay because credential redaction changed provider protocol state; start a fresh job';
  return undefined;
}

export function promptCacheSummary(usage) {
  if (
    !usage ||
    !Number.isSafeInteger(usage.inputTokens) ||
    usage.inputTokens <= 0 ||
    !Number.isSafeInteger(usage.cacheHitTokens) ||
    usage.cacheHitTokens < 0 ||
    usage.cacheHitTokens > usage.inputTokens ||
    !Number.isSafeInteger(usage.cacheWriteTokens ?? 0) ||
    (usage.cacheWriteTokens ?? 0) < 0 ||
    (usage.cacheWriteTokens ?? 0) > usage.inputTokens - usage.cacheHitTokens
  )
    return undefined;
  return {
    inputTokens: usage.inputTokens,
    cacheHitTokens: usage.cacheHitTokens,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    hitRate: usage.cacheHitTokens / usage.inputTokens,
  };
}
