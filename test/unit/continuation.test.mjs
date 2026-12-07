import test from 'node:test';
import assert from 'node:assert/strict';
import { continuationBlocker, queuedRecoveryResumable } from '../../src/continuation.mjs';

const queued = { status: 'BUDGET', cappedFinishRecovery: 'queued', transcriptReplayable: true };

test('a queued, never-sent capped recovery after a cap stop is resumable by continuation only', () => {
  assert.equal(queuedRecoveryResumable(queued), true);
  assert.equal(queuedRecoveryResumable({ ...queued, status: 'TIMEOUT' }), true);
  assert.equal(continuationBlocker(queued, { forContinuation: true }), undefined);
  // A repair would append defects to the queued tail.
  assert.match(
    continuationBlocker(queued),
    /^job has an unresolved capped implementation recovery; .*offload_continue resumes it only after a BUDGET or TIMEOUT stop/,
  );
});

test('every other recovery state stays blocked for continuation', () => {
  for (const job of [
    { ...queued, status: 'VERIFY_FAILED' },
    { ...queued, status: 'FAILED' },
    { ...queued, cappedFinishRecovery: 'consumed' },
    { ...queued, budgetFinishRecovery: 'queued' },
    { ...queued, transcriptReplayable: false },
  ]) {
    assert.equal(queuedRecoveryResumable(job), false, JSON.stringify(job));
    assert.ok(continuationBlocker(job, { forContinuation: true }), JSON.stringify(job));
  }
  assert.equal(continuationBlocker({ status: 'BUDGET', cappedFinishRecovery: 'settled' }, { forContinuation: true }), undefined);
  assert.equal(queuedRecoveryResumable({ status: 'BUDGET', cappedFinishRecovery: 'settled' }), false);
});
