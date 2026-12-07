import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { JobStore } from '../../src/store.mjs';
import { JobManager, creditExhaustions, validateJobId, validateJobRequest } from '../../src/job-manager.mjs';
import { terminalStatuses } from '../../src/report.mjs';
import { gitPatchApplier, gitSnapshots } from '../../src/core.mjs';
import { createIsolatedWorktree, openIsolatedWorktree, cleanupIsolatedWorktree } from '../../src/worktree.mjs';
import { cleanup, git, makeRepo, write } from '../unit/helpers.mjs';
import { OpenAIChatProvider } from '../../src/provider/openai-chat.mjs';
import { createMockOpenAIServer } from '../mock-openai-server.mjs';
import { LOOPBACK_SKIP_MARKER } from '../run-suite.mjs';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const gitId = 'a'.repeat(40),
  nextGitId = 'b'.repeat(40),
  currentGitId = 'c'.repeat(40);
// These waits assert a job's terminal result, not how fast the host is. A wait
// returns as soon as the job settles, so the longest one costs nothing.
const TERMINAL_WAIT_SEC = 55;
test('public job IDs share the durable Git-ref component boundary', () => {
  for (const id of ['_private', '-private', '', 'x'.repeat(129)]) assert.throws(() => validateJobId(id), /valid job id/);
  assert.equal(validateJobId('safe_job-1'), 'safe_job-1');
});
test('public job results expose cleanup errors without exposing a workspace path', () => {
  const manager = new JobManager({ store: {} });
  const result = manager.public({
    id: 'cleanup-status',
    repoPath: '/repo',
    status: 'FAILED',
    workspacePath: '/private/worktree',
    workspaceCleanupError: 'stored job validation failed; manual workspace cleanup is required',
    workspaceCleanupRequired: true,
  });
  assert.equal(result.workspaceCleanupRequired, true);
  assert.match(result.workspaceCleanupError, /manual workspace cleanup/);
  assert.doesNotMatch(JSON.stringify(result), /private\/worktree/);
});
test('public report and baseline strings share terminal parsing without swallowing visible neighbours', () => {
  const manager = new JobManager({ store: {} });
  const payload = 'a\u001b]0;first\u001b\\b\u001b]0;second\u001b\\c';
  assert.equal(manager.public({ id: 'report', mode: 'report', reportText: payload }).reportResult.text, 'abc');
  assert.equal(manager.public({ id: 'report', mode: 'report', reportText: 'visible\u001b]0;private' }).reportResult.text, 'visible');
  const view = manager.public({
    id: 'baseline',
    verify: { baseline: { mode: 'baseline-diff', status: 'compared', newFailures: [payload] } },
  });
  assert.deepEqual(view.verifyBaseline.newFailures, ['abc']);
});

test('public job results expose only bounded provider failure metadata', () => {
  const manager = new JobManager({ store: {} });
  const result = manager.public({
    id: 'provider-status',
    repoPath: '/repo',
    status: 'TIMEOUT',
    providerFailure: { kind: 'attempt_timeout', attempts: 1, status: 599, url: 'https://secret.invalid' },
  });
  assert.deepEqual(result.providerFailure, { kind: 'attempt_timeout', attempts: 1 });
  assert.doesNotMatch(JSON.stringify(result), /secret\.invalid/);
});
test('recovery never heals a job explicitly excluded as active', async () => {
  const job = { id: 'active-job', status: 'RUNNING', createdAt: new Date().toISOString() };
  let healed = 0;
  const m = new JobManager({
    store: {
      list: async () => [job],
      update: async () => job,
      writeArtifact: async () => {},
      healPublications: async () => {
        healed += 1;
        return job;
      },
    },
  });
  assert.equal(await m.recover({ exceptIds: [job.id] }), 0);
  assert.equal(healed, 0);
});
test('recovery converges after recording that an invalid lifecycle needs manual workspace cleanup', async () => {
  const job = {
    id: 'manual-cleanup-job',
    status: 'FAILED',
    workspacePath: '/untrusted/workspace',
    workspaceCleanupError: 'stored job validation failed; manual workspace cleanup is required',
    workspaceCleanupRequired: true,
  };
  const m = new JobManager({
    store: {
      list: async () => [job],
      update: async () => job,
      writeArtifact: async () => {},
      healPublications: async () => job,
    },
  });
  assert.equal(await m.recover(), 0);
  assert.equal(await m.recover(), 0, 'the explicit manual-cleanup decision must not be re-finalized forever');
});
test('shutdown clears and unrefs its losing lifecycle timeout', async () => {
  let scheduled,
    cleared,
    unrefed = false;
  const timer = {
    unref() {
      unrefed = true;
    },
  };
  const m = new JobManager({
    store: {},
    setTimeoutFn: (resolve, delay) => {
      scheduled = { resolve, delay };
      return timer;
    },
    clearTimeoutFn: (value) => {
      cleared = value;
    },
  });
  await m.shutdown({ timeoutMs: 123 });
  assert.equal(scheduled.delay, 123);
  assert.equal(unrefed, true);
  assert.equal(cleared, timer, 'the pending promise won, so its timeout cannot retain the process');
});
test('extra writable scope is demonstrably disjoint from owned scope', async () => {
  const request = { task: 'x', ownedPaths: ['src/**'], extraWritable: ['cache/**'] };
  assert.doesNotThrow(() => validateJobRequest(request));
  for (const extraWritable of [['src/**'], ['src/tmp/**'], ['**']]) {
    assert.throws(() => validateJobRequest({ ...request, extraWritable }), /duplicate or overlap/);
  }
  // validatePersisted reuses the same request projection, so a modified
  // durable record cannot convert an ephemeral path into owned output.
  const m = await manager({ run: async () => ({ status: 'DONE' }) });
  const started = await m.start({ ...request, repoPath: process.cwd() }, { launch: false });
  await m.store.update(started.jobId, { extraWritable: ['src/tmp/**'] });
  const modified = await m.store.get(started.jobId);
  assert.throws(() => m.validatePersisted(modified), /duplicate or overlap/);
});
async function manager(worker, command = 'ok') {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-jobs-`);
  return new JobManager({
    store: new JobStore({ gitDir }),
    worker,
    runner: {
      verify: async (testCommand) => ({
        command: testCommand,
        verdict: command === 'ok' ? 'PASS' : 'FAIL',
        result: { code: command === 'ok' ? 0 : 1, sandbox: 'macos' },
      }),
    },
    snapshots: { create: async () => gitId, diff: async () => 'patch' },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
}
test('an aborted start stops after each deferred setup boundary without launching a worker', async () => {
  for (const phase of ['snapshot', 'workspace', 'stored', 'lease']) {
    let enter;
    let release;
    const entered = new Promise((resolve) => (enter = resolve));
    const gate = new Promise((resolve) => (release = resolve));
    const controller = new AbortController();
    let runs = 0;
    let cleaned = 0;
    let leaseReleased = 0;
    const m = await manager({ run: async () => ((runs += 1), { status: 'DONE' }) });
    const defer = async () => {
      enter();
      await gate;
    };
    if (phase === 'snapshot')
      m.snapshots.create = async () => {
        await defer();
        return gitId;
      };
    if (phase === 'workspace')
      m.config.isolation = {
        open: () => ({}),
        create: async () => {
          await defer();
          return { path: '/tmp/offload-aborted-start-workspace', cleanup: async () => ((cleaned += 1), { removed: true }) };
        },
      };
    if (phase === 'stored') {
      const create = m.store.create.bind(m.store);
      m.store.create = async (input) => {
        const job = await create(input);
        await defer();
        return job;
      };
    }
    if (phase === 'lease') m.leases = { acquire: async () => defer(), release: async () => ((leaseReleased += 1), true) };
    const starting = m.start({ task: 'abort safely', ownedPaths: ['src/**'] }, { signal: controller.signal });
    await entered;
    const rejected = assert.rejects(starting, /setup cancelled/);
    controller.abort(new Error('setup cancelled'));
    release();
    await rejected;
    assert.equal(runs, 0, phase);
    assert.equal(m.running.size, 0, phase);
    const jobs = await m.store.list();
    if (phase === 'stored' || phase === 'lease') {
      assert.equal(jobs.length, 1, phase);
      assert.equal(jobs[0].status, 'CANCELLED', phase);
    } else assert.deepEqual(jobs, [], phase);
    assert.equal(cleaned, phase === 'workspace' ? 1 : 0);
    assert.equal(leaseReleased, phase === 'lease' ? 1 : 0);
  }
});

test('a start failure reports a retained pre-record workspace instead of claiming cleanup succeeded', async () => {
  for (const result of [{ retained: true }, { removed: false }, false]) {
    const m = await manager({ run: async () => assert.fail('setup must not launch') });
    m.config.isolation = {
      open: () => ({}),
      create: async () => ({ path: '/tmp/offload-retained-start-workspace', cleanup: async () => result }),
    };
    m.store.create = async () => {
      throw new Error('durable creation failed');
    };
    await assert.rejects(
      () => m.start({ task: 'do not hide cleanup failure', ownedPaths: ['src/**'] }),
      /durable creation failed; isolated workspace cleanup failed at .* and must be retried/,
    );
  }
});

test('a failed repair setup reports retention of its replacement workspace', async () => {
  const m = await manager({ run: async () => assert.fail('setup must not launch') });
  const started = await m.start({ task: 'repair safely', ownedPaths: ['src/**'] }, { launch: false });
  await m.store.update(started.jobId, { status: 'DONE_UNVERIFIED' });
  m.config.isolation = {
    open: () => ({}),
    cleanup: async () => ({ removed: true }),
    create: async () => ({ path: '/tmp/offload-retained-repair-workspace', cleanup: async () => ({ retained: true }) }),
  };
  m.leases.acquire = async () => {
    throw new Error('lease unavailable');
  };
  await assert.rejects(
    () => m.repair(started.jobId, ['fix the result']),
    /lease unavailable; replacement isolated workspace cleanup failed at .* and must be retried/,
  );
  assert.equal((await m.store.get(started.jobId)).status, 'FAILED');
});

test('direct Git patch application accepts only byte buffers', () => {
  assert.throws(() => gitPatchApplier(process.cwd(), 'diff --git a/a b/a\n', { reverse: false, check: true }), /patch must be a Buffer/);
});
test(
  'direct Git patch application runs no configured clean, smudge or required filter',
  { skip: process.platform === 'win32' && 'the probe filters are POSIX shell commands that write a marker file' },
  () => {
    const repo = makeRepo();
    const marker = join(tmpdir(), `offload-filter-marker-${process.pid}-${Date.now()}`);
    try {
      write(join(repo, '.gitattributes'), 'probed.txt filter=probe\n');
      write(join(repo, 'probed.txt'), 'one\n');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'probe fixture']);
      write(join(repo, 'probed.txt'), 'two\n');
      const patch = Buffer.from(execFileSync('git', ['diff'], { cwd: repo }));
      git(repo, ['checkout', '--', 'probed.txt']);
      // Configured after the fixture exists, so only the applier can reach them.
      // A required filter whose command fails would make an unhardened apply fail.
      git(repo, ['config', 'filter.probe.clean', `sh -c 'echo clean >> "${marker}"; cat'`]);
      git(repo, ['config', 'filter.probe.smudge', `sh -c 'echo smudge >> "${marker}"; cat'`]);
      git(repo, ['config', 'filter.probe.required', 'true']);
      assert.deepEqual(gitPatchApplier(repo, patch, { reverse: false, check: true }), { dryRun: true, applied: false });
      assert.equal(readFileSync(join(repo, 'probed.txt'), 'utf8'), 'one\n');
      assert.deepEqual(gitPatchApplier(repo, patch, { reverse: false, check: false }), { dryRun: false, applied: true });
      assert.equal(readFileSync(join(repo, 'probed.txt'), 'utf8'), 'two\n');
      assert.deepEqual(gitPatchApplier(repo, patch, { reverse: true, check: false }), { dryRun: false, applied: true });
      assert.equal(readFileSync(join(repo, 'probed.txt'), 'utf8'), 'one\n');
      assert.equal(existsSync(marker), false, 'a configured Git filter ran during patch application');
    } finally {
      cleanup(repo);
      rmSync(marker, { force: true });
    }
  },
);
test('async start and server verification produce a durable final report', async () => {
  const m = await manager({
    run: async (_job, api) => {
      await api.progress({ turn: 1 });
      return { summary: 'done', turns: 1 };
    },
  });
  const job = await m.start({ task: 'do it', ownedPaths: ['src/**'], repoPath: process.cwd(), testCommand: 'check' });
  assert.equal(job.status, 'QUEUED');
  const done = await m.wait(job.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'DONE_VERIFIED');
  assert.match(done.report, /verify: `check` PASS/);
  assert.match(await m.store.readArtifact(job.jobId, 'patch.diff'), /patch/);
});
test('non-isolated verifier receives no private-worktree parent capability', async () => {
  const m = await manager({ run: async () => ({ status: 'DONE' }) });
  let verifierOptions;
  m.runner.verify = async (_command, options) => {
    verifierOptions = options;
    return { command: 'test', verdict: 'PASS', result: { code: 0, sandbox: 'macos' } };
  };
  const started = await m.start({ task: 'verify primary', ownedPaths: ['src/**'], repoPath: process.cwd(), testCommand: 'check' });
  assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_VERIFIED');
  assert.equal(Object.hasOwn(verifierOptions, 'readablePaths'), false);
});
test('provider failure classification is durable and replaces an injected raw error', async () => {
  const m = await manager({
    run: async () => ({
      status: 'TIMEOUT',
      turns: 3,
      error: 'https://secret.invalid/chat?API_KEY=must-not-persist',
      providerFailure: { kind: 'attempt_timeout', attempts: 1, timeoutMs: 300_000, url: 'https://secret.invalid' },
    }),
  });
  const started = await m.start({ task: 'provider wait', ownedPaths: ['src/**'], repoPath: process.cwd() });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'TIMEOUT');
  assert.deepEqual(done.providerFailure, { kind: 'attempt_timeout', attempts: 1, timeoutMs: 300_000 });
  assert.match(done.report, /provider failure: attempt_timeout after 1 attempt \(300s limit\)/);
  assert.match(done.report, /Provider request timed out after 300s/);
  const stored = JSON.stringify(await m.store.get(started.jobId));
  assert.doesNotMatch(stored, /secret\.invalid|must-not-persist/i);
  const events = (await m.store.readArtifact(started.jobId, 'events.jsonl'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const finished = events.find((event) => event.type === 'finished');
  assert.deepEqual(finished.providerFailure, { kind: 'attempt_timeout', attempts: 1, timeoutMs: 300_000 });
  assert.doesNotMatch(JSON.stringify(finished), /secret\.invalid|must-not-persist/i);
});
test('redacted Anthropic thinking blocks detached resume and repair before a worker can invoke a provider', async () => {
  let runs = 0;
  const m = await manager({
    run: async (_job, api) => {
      runs += 1;
      if (runs === 1) {
        await api.appendMessages([
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'read-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/a.mjs"}' } }],
            anthropic_content: [
              { type: 'thinking', thinking: 'credential sk-abcdefghijklmnop', signature: 'signed-thought' },
              { type: 'tool_use', id: 'read-1', name: 'read_file', input: '{"path":"src/a.mjs"}' },
            ],
          },
          { role: 'tool', tool_call_id: 'read-1', content: 'READ: src/a.mjs' },
        ]);
        return { status: 'FAILED', turns: 1 };
      }
      assert.fail('a replay-unsafe transcript must not reach the worker');
    },
  });
  const started = await m.start({ task: 'redacted replay', ownedPaths: ['src/**'], repoPath: process.cwd() });
  const failed = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(failed.status, 'FAILED');
  assert.equal(runs, 1);
  const persisted = await m.store.get(started.jobId);
  assert.equal(persisted.transcriptReplayable, false);
  assert.doesNotMatch(JSON.stringify(persisted), /sk-abcdefghijklmnop/);

  await assert.rejects(() => m.repair(started.jobId, ['continue safely']), /reasoning is unavailable for safe provider replay/);
  assert.deepEqual(await m.store.get(started.jobId), persisted, 'rejection must not mutate the job or consume a round');
  assert.equal(runs, 1, 'manual repair must fail before worker/provider invocation');

  const queued = await m.start(
    { task: 'resume safely', ownedPaths: ['src/**'], repoPath: process.cwd(), maxRepairRounds: 0 },
    { launch: false },
  );
  await m.store.messagesBatch(queued.jobId, [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'read-2', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/b.mjs"}' } }],
      anthropic_content: [
        { type: 'thinking', thinking: 'credential sk-abcdefghijklmnop', signature: 'signed-thought' },
        { type: 'tool_use', id: 'read-2', name: 'read_file', input: '{"path":"src/b.mjs"}' },
      ],
    },
    { role: 'tool', tool_call_id: 'read-2', content: 'READ: src/b.mjs' },
  ]);
  await m.store.update(queued.jobId, { handoffState: 'CHILD_ASSIGNED' });
  await m.resume(queued.jobId);
  const resumed = await m.wait(queued.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(resumed.status, 'FAILED');
  assert.match((await m.store.get(queued.jobId)).error, /reasoning is unavailable for safe provider replay/);
  assert.equal(runs, 1, 'detached resume must fail before worker/provider invocation');
});
test('redacted DeepSeek reasoning is withheld and keeps the job repairable', async () => {
  // Field jobs 29eff105/579eb2c2/7d3843e9: Flash reasoning about JSX
  // `key={...}` or `next_page_token=` was redacted and blocked every repair.
  let runs = 0;
  const replayed = [];
  const m = await manager({
    run: async (job, api) => {
      runs += 1;
      if (runs === 1) {
        await api.appendMessages([
          {
            role: 'assistant',
            content: '',
            reasoning_content: 'the url has next_page_token=abc123def and credential sk-abcdefghijklmnop',
            tool_calls: [{ id: 'read-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/a.mjs"}' } }],
          },
          { role: 'tool', tool_call_id: 'read-1', content: 'READ: src/a.mjs' },
        ]);
        return { status: 'FAILED', turns: 1 };
      }
      replayed.push(...(await m.store.readMessages(job.id)));
      return { status: 'DONE', turns: 1, summary: 'continued' };
    },
  });
  const started = await m.start({ task: 'redacted reasoning', ownedPaths: ['src/**'], repoPath: process.cwd() });
  const failed = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(failed.status, 'FAILED');
  const persisted = await m.store.get(started.jobId);
  assert.equal(persisted.transcriptReplayable, true);
  assert.doesNotMatch(JSON.stringify(persisted), /sk-abcdefghijklmnop|abc123def/);
  await m.repair(started.jobId, ['continue safely']);
  await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(runs, 2, 'the repair reached the worker');
  assert.equal(replayed[0].reasoning_content, '');
  assert.doesNotMatch(JSON.stringify(replayed), /sk-abcdefghijklmnop|abc123def|\[REDACTED\]/);
});
test('provider finish reasons persist as closed diagnostics and clear for repair', async () => {
  const raw = 'provider-secret-reason';
  const m = await manager({
    run: async (_job, api) => {
      await api.progress({ turn: 1, providerFinishReason: raw });
      return { status: 'FAILED', turns: 1, providerFinishReason: raw };
    },
  });
  const started = await m.start({ task: 'provider finish reason', ownedPaths: ['src/**'], repoPath: process.cwd() });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.providerFinishReason, 'other');
  assert.match(done.report, /provider finish reason: other/);
  const stored = await m.store.get(started.jobId);
  assert.equal(stored.providerFinishReason, 'other');
  const events = (await m.store.readArtifact(started.jobId, 'events.jsonl'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.find((event) => event.type === 'progress' && event.providerFinishReason)?.providerFinishReason, 'other');
  assert.equal(events.find((event) => event.type === 'finished')?.providerFinishReason, 'other');
  assert.doesNotMatch(JSON.stringify({ done, stored, events }), new RegExp(raw));

  const repaired = await m.repair(started.jobId, ['retry provider work'], { launch: false });
  assert.equal(repaired.providerFinishReason, undefined);
  assert.equal((await m.store.get(started.jobId)).providerFinishReason, undefined);
});
test('numeric reservation exhaustion propagates to progress, terminal event, public result, and report without accepting untrusted fields', async () => {
  const reservation = {
    conservativeInputTokens: 1234,
    conservativeInputUsd: 0.01,
    minOutputTokens: 16,
    minOutputUsd: 0.005,
    remainingUsd: 0.01,
    requiredUsd: 0.015,
    shortfallUsd: 0.005,
    projection: 'deep-tool-elision',
    elidedToolResults: 3,
  };
  const m = await manager({
    run: async (_job, api) => {
      await api.progress({ turn: 0, action: 'budget_reservation_exhausted', budgetReservation: reservation });
      await api.progress({
        turn: 0,
        action: 'budget_reservation_exhausted',
        budgetReservation: { ...reservation, secret: 'https://secret.invalid/private/path' },
      });
      return {
        status: 'BUDGET',
        turns: 0,
        error: 'Remaining budget cannot cover a conservative prompt and minimum response reservation',
        budgetReservation: { ...reservation, source: '/private/secret' },
      };
    },
  });
  const started = await m.start({ task: 'budget diagnostic', ownedPaths: ['src/**'], repoPath: process.cwd() });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'BUDGET');
  assert.deepEqual(done.budgetReservation, reservation);
  assert.match(done.report, /budget reservation: deep-tool-elision/);
  assert.match(done.report, /shortfall \$0\.005/);
  const stored = await m.store.get(started.jobId);
  assert.deepEqual(stored.budgetReservation, reservation);
  const events = (await m.store.readArtifact(started.jobId, 'events.jsonl'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(events.find((event) => event.type === 'progress' && event.budgetReservation)?.budgetReservation, reservation);
  assert.deepEqual(events.find((event) => event.type === 'finished')?.budgetReservation, reservation);
  assert.doesNotMatch(JSON.stringify({ done, stored, events }), /secret\.invalid|private\/secret/);

  const repaired = await m.repair(started.jobId, ['retry'], { launch: false });
  assert.equal(repaired.budgetReservation, undefined);
  assert.equal((await m.store.get(started.jobId)).budgetReservation, undefined);
});
const budgetStopLines = (report) => report.split('\n').filter((line) => line.startsWith('budget stop:'));
test('a BUDGET stop records which cap tripped with the spend so far and publishes it in the report, event and public view', async () => {
  const cases = [
    {
      name: 'turn cap',
      result: { turns: 3, costUsd: 0.08, error: 'Maximum turns reached', budgetCap: 'turns' },
      budget: { maxTurns: 3, maxUsd: 2 },
      stop: { cap: 'turns', turns: 3, maxTurns: 3, costUsd: 0.08, maxUsd: 2 },
      line: 'budget stop: TURN cap reached (3/3 turns; $0.08 of $2.00 spent, $1.92 left). Turns, not USD, stopped it: offload_continue with extraTurns only.',
    },
    {
      name: 'usd cap',
      result: { turns: 2, costUsd: 1.01, budgetCap: 'usd' },
      budget: { maxTurns: 10, maxUsd: 1 },
      stop: { cap: 'usd', turns: 2, maxTurns: 10, costUsd: 1.01, maxUsd: 1 },
      line: 'budget stop: USD cap reached ($1.01 of $1.00; 2/10 turns used). Continue with extraUsd.',
    },
    {
      name: 'reservation',
      result: { turns: 4, costUsd: 0.9, budgetCap: 'reservation' },
      budget: { maxTurns: 10, maxUsd: 1 },
      stop: { cap: 'reservation', turns: 4, maxTurns: 10, costUsd: 0.9, maxUsd: 1 },
      line: 'budget stop: the remaining $0.10 cannot fund the next request (4/10 turns, $0.90 of $1.00); continue with extraUsd.',
    },
    {
      name: 'no label, turns exhausted',
      result: { turns: 5, costUsd: 0.2 },
      budget: { maxTurns: 5, maxUsd: 1 },
      stop: { cap: 'turns', turns: 5, maxTurns: 5, costUsd: 0.2, maxUsd: 1 },
      line: 'budget stop: TURN cap reached (5/5 turns; $0.20 of $1.00 spent, $0.80 left). Turns, not USD, stopped it: offload_continue with extraTurns only.',
    },
    {
      name: 'no label, money exhausted',
      result: { turns: 2, costUsd: 1.5 },
      budget: { maxTurns: 5, maxUsd: 1 },
      stop: { cap: 'usd', turns: 2, maxTurns: 5, costUsd: 1.5, maxUsd: 1 },
      line: 'budget stop: USD cap reached ($1.50 of $1.00; 2/5 turns used). Continue with extraUsd.',
    },
    {
      name: 'forged label falls back to the totals',
      result: { turns: 5, costUsd: 0.2, budgetCap: 'bogus' },
      budget: { maxTurns: 5, maxUsd: 1 },
      stop: { cap: 'turns', turns: 5, maxTurns: 5, costUsd: 0.2, maxUsd: 1 },
      line: 'budget stop: TURN cap reached (5/5 turns; $0.20 of $1.00 spent, $0.80 left). Turns, not USD, stopped it: offload_continue with extraTurns only.',
    },
    {
      name: 'forged label with neither cap reached',
      result: { turns: 2, costUsd: 0.2, budgetCap: 'bogus' },
      budget: { maxTurns: 5, maxUsd: 1 },
      stop: { cap: 'other', turns: 2, maxTurns: 5, costUsd: 0.2, maxUsd: 1 },
      line: 'budget stop: 2/5 turns, $0.20 of $1.00.',
    },
    {
      name: 'other',
      result: { turns: 0, costUsd: 0, budgetCap: 'other', error: 'Pricing is unknown for a finite budget' },
      budget: { maxTurns: 5, maxUsd: 1 },
      stop: { cap: 'other', turns: 0, maxTurns: 5, costUsd: 0, maxUsd: 1 },
      line: 'budget stop: 0/5 turns, $0.00 of $1.00.',
    },
  ];
  for (const { name, result, budget, stop, line } of cases) {
    const m = await manager({ run: async () => ({ status: 'BUDGET', ...result }) });
    const started = await m.start({ task: 'budget stop', ownedPaths: ['src/**'], repoPath: process.cwd(), budget });
    const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal(done.status, 'BUDGET', name);
    assert.deepEqual((await m.store.get(started.jobId)).budgetStop, stop, name);
    assert.deepEqual(done.budgetStop, stop, name);
    // A terminal wait carries the cumulative cost (`offload wait --until-terminal` prints it).
    assert.equal(done.costUsd, result.costUsd, name);
    assert.deepEqual(budgetStopLines(done.report), [line], name);
    const events = (await m.store.readArtifact(started.jobId, 'events.jsonl'))
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row));
    assert.deepEqual(events.find((event) => event.type === 'finished')?.budgetStop, stop, name);
  }
});
test('only a BUDGET job reports a budget stop, and public views drop a malformed stop or sizing record', async () => {
  const m = await manager({ run: async () => ({ status: 'DONE', turns: 1 }) });
  const started = await m.start({ task: 'fine', ownedPaths: ['src/**'], repoPath: process.cwd(), budget: { maxTurns: 5, maxUsd: 1 } });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.budgetStop, undefined);
  assert.deepEqual(budgetStopLines(done.report), []);

  const bare = new JobManager({ store: {} });
  const stop = { cap: 'turns', turns: 3, maxTurns: 3, costUsd: 0.08, maxUsd: 2 };
  assert.deepEqual(bare.public({ id: 'x', status: 'BUDGET', budgetStop: { ...stop, secret: '/private/path' } }).budgetStop, stop);
  assert.equal(
    bare.public({ id: 'x', status: 'VERIFY_FAILED', budgetStop: stop }).budgetStop,
    undefined,
    'a stale stop is not a current fact',
  );
  for (const bad of [
    { ...stop, cap: 'bogus' },
    { ...stop, turns: Number.NaN },
    { ...stop, costUsd: -1 },
    { ...stop, maxUsd: Number.POSITIVE_INFINITY },
    { ...stop, maxTurns: 1.5 },
    'turns',
    null,
  ])
    assert.equal(bare.public({ id: 'x', status: 'BUDGET', budgetStop: bad }).budgetStop, undefined, JSON.stringify(bad));
  const sizing = { maxTurns: 54, turnsSource: 'scaled', turnPolicy: 'auto', recommendedTurns: 54, files: [], warnings: [] };
  assert.deepEqual(bare.public({ id: 'x', status: 'RUNNING', budgetSizing: { ...sizing, token: 'secret' } }).budgetSizing, sizing);
  assert.equal(bare.public({ id: 'x', status: 'RUNNING', budgetSizing: { ...sizing, maxTurns: Number.NaN } }).budgetSizing, undefined);
});
test('relevantPaths accept :START-END ranges at the raw and persisted boundaries and reject malformed ones', async () => {
  for (const relevantPaths of [['src/a.mjs:1-5'], ['src/a.mjs:1-5', 'src/a.mjs:10-20', 'src/a.mjs'], ['a/b.js:7-7']])
    assert.doesNotThrow(() => validateJobRequest({ task: 'x', ownedPaths: ['src/**'], relevantPaths }), JSON.stringify(relevantPaths));
  for (const relevantPaths of [
    ['src/a.mjs:5-1'],
    ['src/a.mjs:0-5'],
    ['src/a.mjs:01-5'],
    ['src/a.mjs:1-5', 'src/a.mjs:1-5'],
    ['../a.mjs:1-5'],
    ['/abs.mjs:1-5'],
    ['src\\a.mjs:1-5'],
    ['./src/a.mjs:1-5'],
    ['x'.repeat(1030) + ':1-2'],
  ])
    assert.throws(
      () => validateJobRequest({ task: 'x', ownedPaths: ['src/**'], relevantPaths }),
      /relevantPaths must be relative paths\/globs, optionally suffixed :START-END/,
      JSON.stringify(relevantPaths),
    );
  // extraWritable keeps its strict scope grammar (no ranges, no duplicates).
  assert.throws(() => validateJobRequest({ task: 'x', ownedPaths: ['src/**'], extraWritable: ['tmp/a', 'tmp/a'] }), /extraWritable/);

  const m = await manager({ run: async () => ({ status: 'DONE' }) });
  const started = await m.start({
    task: 'ranges',
    ownedPaths: ['src/**'],
    relevantPaths: ['src/a.mjs:1-5', 'src/b.mjs'],
    repoPath: process.cwd(),
  });
  await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  const stored = await m.store.get(started.jobId);
  assert.deepEqual(stored.relevantPaths, ['src/a.mjs:1-5', 'src/b.mjs']);
  assert.doesNotThrow(() => m.validatePersisted(stored));
  assert.throws(() => m.validatePersisted({ ...stored, relevantPaths: ['src/a.mjs:5-1'] }), /relevantPaths/);
});
test('a pending provider request clears the prior finish reason before the next response arrives', async () => {
  let enteredPending;
  const pending = new Promise((resolve) => {
    enteredPending = resolve;
  });
  let releaseWorker;
  const release = new Promise((resolve) => {
    releaseWorker = resolve;
  });
  const m = await manager({
    run: async (_job, api) => {
      await api.progress({ turn: 1, providerFinishReason: 'length' });
      await api.progress({ turn: 2, action: 'provider_request_pending', providerFinishReason: null });
      enteredPending();
      await release;
      return { status: 'FAILED', turns: 2 };
    },
  });
  const started = await m.start({ task: 'provider finish reason reset', ownedPaths: ['src/**'], repoPath: process.cwd() });
  await pending;

  const running = await m.store.get(started.jobId);
  assert.equal(running.status, 'RUNNING');
  assert.equal(running.providerFinishReason, undefined);
  assert.equal(m.public(running).providerFinishReason, undefined);
  const events = (await m.store.readArtifact(started.jobId, 'events.jsonl'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const progress = events.filter((event) => event.type === 'progress');
  assert.equal(progress.at(-2).providerFinishReason, 'length');
  assert.equal(progress.at(-1).providerFinishReason, null);
  assert.equal(progress.at(-1).recentActions?.[0], 'provider_request_pending');

  releaseWorker();
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'FAILED');
  assert.equal(done.providerFinishReason, undefined);
});
test('capped implementation recovery lifecycle settles after its durable response and permits repair', async () => {
  let runs = 0;
  const m = await manager({
    run: async (job, api) => {
      runs += 1;
      if (job.cappedFinishRecovery === 'settled') return { status: 'DONE', turns: 0 };
      await api.progress({ action: 'provider_capped_finish_recovery_queued', cappedFinishRecovery: 'queued' });
      await api.progress({ action: 'provider_capped_finish_recover', cappedFinishRecovery: 'consumed' });
      await api.progress({ action: 'provider_capped_implementation_recovery_settled', cappedFinishRecovery: 'settled' });
      return { status: 'FAILED', turns: 0 };
    },
  });
  const started = await m.start({ task: 'lifecycle', ownedPaths: ['src/**'], repoPath: process.cwd() });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'FAILED');
  const stored = await m.store.get(started.jobId);
  assert.equal(stored.cappedFinishRecovery, 'settled');
  assert.equal(stored.turns || 0, 0, 'lifecycle events must not alter accounting');
  const events = (await m.store.readArtifact(started.jobId, 'events.jsonl'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === 'progress');
  assert.deepEqual(events.map((event) => event.cappedFinishRecovery).filter(Boolean), ['queued', 'consumed', 'settled']);
  assert.ok(
    events
      .filter((event) => event.cappedFinishRecovery)
      .every((event) => !Object.hasOwn(event, 'turns') && !Object.hasOwn(event, 'costUsd')),
  );
  await m.repair(started.jobId, ['continue after the durable capped implementation response']);
  const repaired = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(repaired.status, 'DONE_UNVERIFIED');
  assert.equal(runs, 2, 'a settled recovery is ordinary resolved history for a later repair run');

  const invalid = await manager({ run: async () => ({ status: 'DONE' }) });
  const queued = await invalid.start({ task: 'invalid lifecycle', ownedPaths: ['src/**'], repoPath: process.cwd() }, { launch: false });
  await invalid.store.update(queued.jobId, { cappedFinishRecovery: 'invalid' });
  await assert.rejects(
    async () => invalid.validatePersisted(await invalid.store.get(queued.jobId)),
    /invalid capped implementation recovery state/,
  );

  const wrongOrder = await manager({
    run: async (_job, api) => {
      await api.progress({ action: 'provider_capped_finish_recover', cappedFinishRecovery: 'consumed' });
      return { status: 'DONE' };
    },
  });
  const wrongStarted = await wrongOrder.start({ task: 'wrong transition', ownedPaths: ['src/**'], repoPath: process.cwd() });
  const wrongDone = await wrongOrder.wait(wrongStarted.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(wrongDone.status, 'FAILED');
  assert.match((await wrongOrder.store.get(wrongStarted.jobId)).error, /invalid capped implementation recovery state transition/);
});
test('a consumed capped implementation recovery suppresses automatic verifier repair without spending another round', async () => {
  let runs = 0;
  const m = await manager(
    {
      run: async (_job, api) => {
        runs += 1;
        await api.progress({ action: 'provider_capped_finish_recovery_queued', cappedFinishRecovery: 'queued' });
        await api.progress({ action: 'provider_capped_finish_recover', cappedFinishRecovery: 'consumed' });
        return { status: 'DONE' };
      },
    },
    'fail',
  );
  let verifyRuns = 0;
  m.runner.verify = async (testCommand) => {
    verifyRuns += 1;
    return { command: testCommand, verdict: 'FAIL', result: { code: 1, sandbox: 'macos' } };
  };

  const started = await m.start({
    task: 'do not reopen an ambiguously billed capped implementation recovery',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    testCommand: 'fail',
    maxRepairRounds: 1,
  });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  const stored = await m.store.get(started.jobId);

  assert.equal(done.status, 'VERIFY_FAILED');
  assert.equal(verifyRuns, 1);
  assert.equal(runs, 1, 'a verifier failure must not launch another worker/provider pass');
  assert.equal(stored.rounds || 0, 0, 'suppressed automatic repair must not consume a repair round');
  assert.equal(stored.cappedFinishRecovery, 'consumed');
  assert.match(stored.error, /automatic repair suppressed: unresolved capped implementation recovery/);
  await assert.rejects(() => m.repair(started.jobId, ['do not reopen']), /unresolved capped implementation recovery/);
});
test('a queued capped implementation recovery also suppresses automatic verifier repair', async () => {
  let runs = 0;
  const m = await manager(
    {
      run: async (_job, api) => {
        runs += 1;
        await api.progress({ action: 'provider_capped_finish_recovery_queued', cappedFinishRecovery: 'queued' });
        return { status: 'DONE' };
      },
    },
    'fail',
  );

  const started = await m.start({
    task: 'do not reopen a queued capped implementation recovery',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    testCommand: 'fail',
    maxRepairRounds: 1,
  });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  const stored = await m.store.get(started.jobId);

  assert.equal(done.status, 'VERIFY_FAILED');
  assert.equal(runs, 1);
  assert.equal(stored.rounds || 0, 0);
  assert.equal(stored.cappedFinishRecovery, 'queued');
  await assert.rejects(() => m.repair(started.jobId, ['do not reopen']), /unresolved capped implementation recovery/);
});
test('budget-finish lifecycle transitions are durable, validated, and suppress repair', async () => {
  let runs = 0;
  const m = await manager(
    {
      run: async (_job, api) => {
        runs += 1;
        await api.progress({ action: 'provider_budget_finish_recovery_queued', budgetFinishRecovery: 'queued' });
        await api.progress({ action: 'provider_budget_finish_recover', budgetFinishRecovery: 'consumed' });
        return { status: 'DONE' };
      },
    },
    'fail',
  );
  m.runner.verify = async (testCommand) => ({ command: testCommand, verdict: 'FAIL', result: { code: 1, sandbox: 'macos' } });
  const started = await m.start({
    task: 'durable bounded finalization',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    testCommand: 'fail',
    maxRepairRounds: 1,
  });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  const stored = await m.store.get(started.jobId);
  assert.equal(done.status, 'VERIFY_FAILED');
  assert.equal(runs, 1, 'verifier failure must not append a repair prompt after this lifecycle');
  assert.equal(stored.budgetFinishRecovery, 'consumed');
  assert.match(stored.error, /automatic repair suppressed: unresolved budget finish recovery/);
  await assert.rejects(() => m.repair(started.jobId, ['do not reopen']), /unresolved budget finish recovery/);

  const invalid = await manager({ run: async () => ({ status: 'DONE' }) });
  const queued = await invalid.start(
    { task: 'invalid budget lifecycle', ownedPaths: ['src/**'], repoPath: process.cwd() },
    { launch: false },
  );
  await invalid.store.update(queued.jobId, { budgetFinishRecovery: 'invalid' });
  await assert.rejects(
    async () => invalid.validatePersisted(await invalid.store.get(queued.jobId)),
    /invalid budget finish recovery state/,
  );

  const wrongOrder = await manager({
    run: async (_job, api) => {
      await api.progress({ action: 'provider_budget_finish_recover', budgetFinishRecovery: 'consumed' });
      return { status: 'DONE' };
    },
  });
  const wrongStarted = await wrongOrder.start({ task: 'wrong budget transition', ownedPaths: ['src/**'], repoPath: process.cwd() });
  const wrongDone = await wrongOrder.wait(wrongStarted.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(wrongDone.status, 'FAILED');
  assert.match((await wrongOrder.store.get(wrongStarted.jobId)).error, /invalid budget finish recovery state transition/);
});
test('a structured provider failure cannot be smuggled through as a successful worker result', async () => {
  let verified = 0;
  const m = await manager({
    run: async () => ({ status: 'DONE', providerFailure: { kind: 'transport', attempts: 1, cause: 'https://secret.invalid' } }),
  });
  m.runner.verify = async () => {
    verified++;
    return { command: 'should not run', verdict: 'PASS', result: { code: 0, sandbox: 'macos' } };
  };
  const started = await m.start({ task: 'provider failed', ownedPaths: ['src/**'], repoPath: process.cwd() });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'FAILED');
  assert.deepEqual(done.providerFailure, { kind: 'transport', attempts: 1 });
  assert.equal(verified, 0);
  assert.doesNotMatch(JSON.stringify(done), /secret\.invalid/);
});
test('isolated lifecycle keeps primary unchanged until verified integration and supports safe revert', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-manager-`);
  let workerPath, verifierPath, verifierOptions;
  try {
    write(join(repo, 'dirty.txt'), 'dirty baseline\n');
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => {
          workerPath = job.workspacePath;
          write(join(job.workspacePath, 'src', 'owned.txt'), 'worker\n');
          return { status: 'DONE' };
        },
      },
      runner: {
        verify: async (_command, options) => {
          verifierPath = options.cwd;
          verifierOptions = options;
          return { command: 'verify', verdict: 'PASS', result: { code: 0, sandbox: 'macos' } };
        },
      },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        applyPatch: gitPatchApplier,
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({ task: 'isolated apply', ownedPaths: ['src/**'], repoPath: repo, testCommand: 'verify' });
    assert.equal(existsSync(join(repo, 'src', 'owned.txt')), false, 'worker must not mutate primary');
    const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    const job = await m.store.get(started.jobId);
    assert.notEqual(workerPath, repo);
    assert.equal(verifierPath, workerPath);
    assert.deepEqual(verifierOptions.readablePaths, [dirname(workerPath)]);
    assert.equal(job.applied, true);
    assert.equal(existsSync(job.workspacePath), false);
    assert.equal(await readFile(join(repo, 'src', 'owned.txt'), 'utf8'), 'worker\n');
    assert.equal(await readFile(join(repo, 'dirty.txt'), 'utf8'), 'dirty baseline\n');
    const revertPatch = await m.store.readArtifact(started.jobId, 'revert.diff');
    assert.match(revertPatch, /owned\.txt/);
    assert.deepEqual(await m.revert(started.jobId), { dryRun: true, applied: false });
    assert.deepEqual(await m.revert(started.jobId, { apply: true }), { dryRun: false, applied: true });
    assert.equal(existsSync(join(repo, 'src', 'owned.txt')), false);
    for (const options of [undefined, { apply: true }]) {
      await assert.rejects(
        () => m.revert(started.jobId, options),
        (error) => /already been reverted/.test(error.message) && !/stale/.test(error.message),
      );
    }
  } finally {
    cleanup(repo);
  }
});
test('an isolated verifier is granted only the primary node_modules read root, and the job records the dependency state', async () => {
  for (const withDependencies of [true, false]) {
    const repo = makeRepo(),
      gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-deps-`);
    let verifierOptions, workerSawLink;
    try {
      write(join(repo, '.gitignore'), 'node_modules/\n');
      git(repo, ['add', '.gitignore']);
      git(repo, ['commit', '-m', 'ignore deps']);
      if (withDependencies) write(join(repo, 'node_modules', 'dep-pkg', 'index.js'), 'module.exports = 1;\n');
      const m = new JobManager({
        store: new JobStore({ gitDir }),
        snapshots: gitSnapshots(),
        worker: {
          run: async (job) => {
            workerSawLink = existsSync(join(dirname(job.workspacePath), 'node_modules'));
            write(join(job.workspacePath, 'src', 'owned.txt'), 'worker\n');
            return { status: 'DONE' };
          },
        },
        runner: {
          verify: async (_command, options) => {
            verifierOptions = options;
            return { command: 'verify', verdict: 'PASS', result: { code: 0, sandbox: 'macos' } };
          },
        },
        config: {
          repoPath: repo,
          git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
          applyPatch: gitPatchApplier,
          isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
        },
      });
      const started = await m.start({ task: 'deps', ownedPaths: ['src/**'], repoPath: repo, testCommand: 'verify' });
      const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
      assert.equal(done.status, 'DONE_VERIFIED');
      const job = await m.store.get(started.jobId);
      assert.equal(job.workspaceDependencies, withDependencies ? 'linked' : 'absent');
      assert.equal(workerSawLink, withDependencies);
      const parent = verifierOptions.readablePaths[0];
      assert.equal(verifierOptions.readablePaths.length, withDependencies ? 2 : 1);
      if (withDependencies)
        assert.equal(realpathSync.native(verifierOptions.readablePaths[1]), realpathSync.native(join(repo, 'node_modules')));
      assert.match(parent, /offload-worktree-/);
    } finally {
      cleanup(repo);
    }
  }
});
test('report jobs copy allowlisted scratch inputs read-only, return structured findings, and never integrate', async () => {
  const repo = makeRepo(),
    scratch = await mkdtemp(join(tmpdir(), 'offload-report-input-')),
    gitDir = await mkdtemp(`${tmpdir()}/offload-report-job-`),
    input = join(scratch, 'connector-result.json');
  write(input, JSON.stringify({ rows: [{ rule: 'limit' }, { rule: 'limit' }] }));
  const beforeReadme = await readFile(join(repo, 'tracked.txt'));
  const beforeTree = git(repo, ['write-tree']);
  const beforeJobRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/offload/jobs']);
  const beforeWorktreeRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/offload/worktrees']);
  const beforeWorktrees = git(repo, ['worktree', 'list', '--porcelain']);
  const inputBlob = git(repo, ['hash-object', input]);
  const detailedReport = `Detailed report: two rows reference limit.\n${'x'.repeat(95 * 1024)}\nAPI_KEY=not-for-output\x1b]8;;https://example.invalid\x07link\x1b]8;;\x07\u202E\x85\u200e`;
  const expansionHeavy = 'API_KEY=x 🙂 '.repeat(17_000);
  let workerInput;
  try {
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job, api) => {
          assert.equal(job.mode, 'report');
          assert.deepEqual(job.ownedPaths, []);
          if (job.task === 'missing detailed report') return { status: 'DONE', summary: 'too short' };
          if (job.task === 'redaction expansion')
            return {
              status: 'DONE',
              report: expansionHeavy,
              concerns: [expansionHeavy.slice(0, 1_400)],
              testsRun: [expansionHeavy.slice(0, 1_400)],
            };
          if (job.task === 'report failure') return { status: 'FAILED', error: 'API_KEY=not-for-output\x85\u202e' };
          assert.equal(job.inputManifest.length, 1);
          workerInput = join(job.workspacePath, job.inputManifest[0].path);
          assert.equal(await readFile(workerInput, 'utf8'), await readFile(input, 'utf8'));
          await api.appendMessage({
            role: 'tool',
            tool_call_id: 'private-input',
            name: 'read_file',
            content: 'INJECTED_EXTERNAL_BODY_MUST_NOT_PERSIST',
          });
          await api.appendMessages([{ role: 'user', content: 'INJECTED_EXTERNAL_BODY_MUST_NOT_PERSIST_BATCH' }]);
          return {
            status: 'DONE',
            summary: 'Two limit rows found.',
            report: detailedReport,
            concerns: ['TOKEN=not-for-output\x85\u200e'],
            testsRun: ['read input\x85\u200e'],
          };
        },
      },
      runner: { verify: async () => assert.fail('report jobs must not run a verifier') },
      config: {
        repoPath: repo,
        reportInputRoots: [scratch],
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({ mode: 'report', task: 'Analyze the connector result', inputFiles: [input], repoPath: repo });
    assert.equal(started.mode, 'report');
    const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal(done.status, 'DONE_UNVERIFIED');
    assert.match(done.reportResult.text, /Detailed report: two rows reference limit/);
    assert.ok(done.reportResult.text.length > 95 * 1024, 'detailed report is not limited to the summary cap');
    assert.doesNotMatch(done.reportResult.text, /not-for-output|example\.invalid|\x1b|\x85|\u200e|\u202e/i);
    assert.match(done.reportResult.text, /API_KEY=\[REDACTED\]/);
    assert.deepEqual(done.reportResult.concerns, ['TOKEN=[REDACTED]']);
    assert.deepEqual(done.reportResult.testsRun, ['read input']);
    assert.equal(done.reportResult.inputs[0].path, '.offload-report-inputs/input-01');
    assert.equal(done.workspaceCleanupError, undefined, 'private report workspace must clean successfully');
    assert.deepEqual(await m.store.readMessages(started.jobId), [], 'report worker API transcript callbacks are non-durable');
    assert.equal(
      existsSync(join(gitDir, 'offload', 'jobs', started.jobId, 'messages.jsonl')),
      false,
      'report worker API callbacks do not create a transcript artifact',
    );
    assert.equal(existsSync(workerInput), false, 'private copied input is cleaned with the worktree');
    assert.deepEqual(await readFile(join(repo, 'tracked.txt')), beforeReadme);
    assert.equal(git(repo, ['write-tree']), beforeTree, 'report input must not affect the primary index');
    assert.equal(git(repo, ['status', '--porcelain']), '', 'report job must not affect primary checkout bytes');
    assert.equal(
      git(repo, ['for-each-ref', '--format=%(refname)', 'refs/offload/jobs']),
      beforeJobRefs,
      'report jobs retain no durable job tree pin',
    );
    assert.equal(
      git(repo, ['for-each-ref', '--format=%(refname)', 'refs/offload/worktrees']),
      beforeWorktreeRefs,
      'report cleanup releases its transient worktree pins',
    );
    assert.equal(
      git(repo, ['worktree', 'list', '--porcelain']),
      beforeWorktrees,
      'report cleanup removes its linked worktree registration',
    );
    assert.throws(() => git(repo, ['cat-file', '-e', `${inputBlob}^{blob}`]), /git/);
    const stored = await m.store.get(started.jobId);
    const rawStored = JSON.stringify(stored);
    assert.doesNotMatch(rawStored, /not-for-output|\x1b|\x85|\u200e|\u202e/i);
    assert.equal(rawStored.includes(scratch), false, 'raw caller scratch input paths are not persisted');
    const expanded = await m.start({ mode: 'report', task: 'redaction expansion', repoPath: repo });
    const expandedDone = await m.wait(expanded.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal(expandedDone.status, 'DONE_UNVERIFIED');
    assert.ok(Buffer.byteLength(expandedDone.reportResult.text, 'utf8') <= 256_000);
    assert.equal(
      Buffer.from(expandedDone.reportResult.text).toString('utf8'),
      expandedDone.reportResult.text,
      'report cap keeps UTF-8 code points intact',
    );
    for (const entry of [...expandedDone.reportResult.concerns, ...expandedDone.reportResult.testsRun]) {
      assert.ok(Buffer.byteLength(entry, 'utf8') <= 1_500);
      assert.equal(Buffer.from(entry).toString('utf8'), entry, 'list cap keeps UTF-8 code points intact');
    }
    const failed = await m.start({ mode: 'report', task: 'report failure', repoPath: repo });
    const failedDone = await m.wait(failed.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal(failedDone.status, 'FAILED');
    const failedStored = JSON.stringify(await m.store.get(failed.jobId));
    assert.doesNotMatch(failedStored, /not-for-output|\x85|\u202e|\x1b/i);
    await assert.rejects(
      () => m.start({ mode: 'report', task: 'bad source', inputFiles: [join(process.cwd(), 'package.json')], repoPath: repo }),
      /outside the caller scratch\/temp allowlist/,
    );
    const missing = await m.start({ mode: 'report', task: 'missing detailed report', repoPath: repo });
    const missingDone = await m.wait(missing.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal(missingDone.status, 'FAILED');
    assert.match(missingDone.report, /without a detailed report/);
    for (const cancelled of [false, true]) {
      const queued = await m.start({ mode: 'report', task: 'detached report', repoPath: repo }, { launch: false });
      const durable = await m.store.get(queued.jobId);
      if (cancelled) await m.store.requestCancel(queued.jobId);
      const settled = await m.finishDetachedTerminal(queued.jobId, {
        ownerNonce: durable.leaseOwnerNonce,
        expectedOwnerNonce: durable.leaseOwnerNonce,
        status: 'FAILED',
        error: 'detached spawn failed',
      });
      assert.equal(settled.status, cancelled ? 'CANCELLED' : 'FAILED');
      assert.equal(existsSync(durable.workspacePath), false, 'lease-free detached report cleanup completes');
    }
    await assert.rejects(() => m.revert(started.jobId), /report jobs never integrate/);
    await assert.rejects(() => m.repair(started.jobId, ['more detail']), /report jobs are read-only/);
  } finally {
    cleanup(repo);
    cleanup(scratch);
  }
});
test('a report worker with a summary and a passing review packet but no report is kept; without a passing packet it still fails', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-report-summary-only-`);
  const summary = 'Two call sites reference the limit rule.';
  const check = (status) => ({
    status,
    claims: 1,
    verifiedClaims: status === 'passed' ? 1 : 0,
    defects: status === 'passed' ? [] : ['claim 1 drifted'],
  });
  try {
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => {
          if (job.task === 'summary packet passed')
            return { status: 'DONE', summary, finish: { summary, reviewPacketCheck: check('passed') } };
          if (job.task === 'summary packet failed')
            return { status: 'DONE', summary, finish: { summary, reviewPacketCheck: check('failed') } };
          return { status: 'DONE', summary, finish: { summary, reviewPacketCheck: check('passed') } };
        },
      },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const run = async (task, reviewPacket) => {
      const started = await m.start({ mode: 'report', task, repoPath: repo, ...(reviewPacket ? { reviewPacket: true } : {}) });
      return m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    };
    const kept = await run('summary packet passed', true);
    assert.equal(kept.status, 'DONE_UNVERIFIED');
    assert.equal((await m.store.get(kept.jobId)).reportSalvage, 'summary-only');
    assert.ok(kept.reportResult.concerns.some((concern) => concern.startsWith('Accepted without a detailed report')));
    assert.equal(kept.reportResult.text, summary);
    assert.match(kept.report, /report salvaged/);
    const failedCheck = await run('summary packet failed', true);
    assert.equal(failedCheck.status, 'FAILED');
    assert.match(failedCheck.report, /without a detailed report/);
    assert.equal((await m.store.get(failedCheck.jobId)).reportSalvage, undefined);
    const noPacket = await run('summary no packet requested', false);
    assert.equal(noPacket.status, 'FAILED');
    assert.match(noPacket.report, /without a detailed report/);
    assert.equal((await m.store.get(noPacket.jobId)).reportSalvage, undefined);
  } finally {
    cleanup(repo);
  }
});
test('report input rejection is actionable but creates no durable job or private-input artifact', async () => {
  const repo = makeRepo(),
    scratch = await mkdtemp(join(tmpdir(), 'offload-report-allowed-root-')),
    gitDir = await mkdtemp(`${tmpdir()}/offload-report-rejection-job-`),
    secretName = 'package.json',
    input = join(process.cwd(), secretName);
  const beforeWorktrees = git(repo, ['worktree', 'list', '--porcelain']);
  try {
    const store = new JobStore({ gitDir });
    const m = new JobManager({
      store,
      snapshots: gitSnapshots(),
      worker: { run: async () => assert.fail('an out-of-root report input must not launch a worker') },
      config: {
        repoPath: repo,
        reportInputRoots: [scratch],
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const canonicalRoot = await realpath(scratch);
    await assert.rejects(
      () => m.start({ mode: 'report', task: 'analyze input 01', inputFiles: [input], repoPath: repo }),
      (error) => {
        assert.match(error.message, /outside the caller scratch\/temp allowlist/);
        assert.ok(error.message.includes(JSON.stringify(canonicalRoot)), 'the exact canonical allowed root is JSON-quoted');
        assert.doesNotMatch(error.message, new RegExp(secretName.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&')));
        return true;
      },
    );
    const binaryInput = join(scratch, 'private-image.png');
    write(binaryInput, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    await assert.rejects(
      () => m.start({ mode: 'report', task: 'analyze input 01', inputFiles: [binaryInput], repoPath: repo }),
      /report input 1.*unsupported binary.*no image decoder/,
    );
    assert.deepEqual(await store.list(), [], 'a rejected source never gains a durable job record');
    assert.deepEqual(
      await readdir(join(gitDir, 'offload', 'jobs')).catch((error) => (error.code === 'ENOENT' ? [] : Promise.reject(error))),
      [],
      'no job record or input artifact is created',
    );
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']), beforeWorktrees, 'the provisional private worktree is cleaned');
  } finally {
    cleanup(repo);
    cleanup(scratch);
    cleanup(gitDir);
  }
});
test('report start restores private input permissions when durable record creation fails', async () => {
  const repo = makeRepo(),
    scratch = await mkdtemp(join(tmpdir(), 'offload-report-create-failure-input-')),
    gitDir = await mkdtemp(`${tmpdir()}/offload-report-create-failure-job-`),
    input = join(scratch, 'connector-result.json');
  write(input, '{"ok":true}\n');
  let workspacePath;
  try {
    const store = new JobStore({ gitDir });
    store.create = async () => {
      throw new Error('injected durable record failure');
    };
    const m = new JobManager({
      store,
      snapshots: gitSnapshots(),
      worker: { run: async () => assert.fail('worker must not launch after a create failure') },
      config: {
        repoPath: repo,
        reportInputRoots: [scratch],
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: {
          create: async (options) => {
            const workspace = await createIsolatedWorktree(options);
            workspacePath = workspace.path;
            return workspace;
          },
          open: openIsolatedWorktree,
          cleanup: cleanupIsolatedWorktree,
        },
      },
    });
    await assert.rejects(
      () => m.start({ mode: 'report', task: 'copy then fail', inputFiles: [input], repoPath: repo }),
      /injected durable record failure/,
    );
    assert.ok(workspacePath, 'the failure happens after private report inputs are copied');
    assert.equal(existsSync(workspacePath), false, 'private worktree is removed despite the read-only input directory');
    assert.equal(existsSync(join(workspacePath, '.offload-report-inputs')), false);
  } finally {
    cleanup(repo);
    cleanup(scratch);
  }
});
test('isolated JobManager apply and revert preserve non-NUL invalid UTF-8 patch bytes', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-raw-bytes-`);
  const expected = Buffer.from([0x77, 0x6f, 0x72, 0x6b, 0x65, 0x72, 0x2d, 0xff, 0x0a]);
  try {
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => {
          write(join(job.workspacePath, 'tracked.txt'), expected);
          return { status: 'DONE' };
        },
      },
      runner: { verify: async () => ({ verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        applyPatch: gitPatchApplier,
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({ task: 'preserve bytes', ownedPaths: ['tracked.txt'], repoPath: repo, testCommand: 'verify' });
    assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_VERIFIED');
    assert.deepEqual(await readFile(join(repo, 'tracked.txt')), expected);
    const rawRevert = await m.store.readArtifactBytes(started.jobId, 'revert.diff');
    assert.ok(rawRevert.includes(Buffer.from([0xff])));
    const displayed = await m.job(started.jobId, { include: 'diff' });
    assert.match(displayed.diff, /^\[Lossy display: exact patch bytes are retained for apply\/revert\.\]\n/);
    assert.deepEqual(await m.revert(started.jobId, { apply: true }), { dryRun: false, applied: true });
    assert.deepEqual(await readFile(join(repo, 'tracked.txt')), Buffer.from('base\n'));
  } finally {
    cleanup(repo);
  }
});
test('isolated ephemeral output is discarded while an outside-scope write blocks all primary integration', async () => {
  const make = async (worker) => {
    const repo = makeRepo(),
      gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-scope-`);
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker,
      runner: { verify: async () => ({ verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    return { repo, m };
  };
  let pair = await make({
    run: async (job) => {
      write(join(job.workspacePath, 'src', 'ok.txt'), 'ok\n');
      write(join(job.workspacePath, 'cache', 'build.log'), 'cache\n');
      return { status: 'DONE' };
    },
  });
  try {
    const started = await pair.m.start({
      task: 'ephemeral',
      ownedPaths: ['src/**'],
      extraWritable: ['cache/**'],
      repoPath: pair.repo,
      testCommand: 'verify',
    });
    assert.equal((await pair.m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_VERIFIED');
    assert.equal(existsSync(join(pair.repo, 'src', 'ok.txt')), true);
    assert.equal(existsSync(join(pair.repo, 'cache', 'build.log')), false);
    const job = await pair.m.store.get(started.jobId);
    assert.deepEqual(job.discardedEphemeralOutputs, ['cache/build.log']);
    assert.deepEqual(job.revertFiles, ['src/ok.txt']);
  } finally {
    cleanup(pair.repo);
  }
  pair = await make({
    run: async (job) => {
      write(join(job.workspacePath, 'src', 'ok.txt'), 'ok\n');
      write(join(job.workspacePath, 'rogue.txt'), 'bad\n');
      return { status: 'DONE' };
    },
  });
  try {
    const started = await pair.m.start({ task: 'violation', ownedPaths: ['src/**'], repoPath: pair.repo, testCommand: 'verify' });
    assert.equal((await pair.m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'FAILED');
    assert.equal(existsSync(join(pair.repo, 'src', 'ok.txt')), false);
    assert.match(await pair.m.store.readArtifact(started.jobId, 'patch.diff'), /rogue\.txt/);
  } finally {
    cleanup(pair.repo);
  }
});
test('manual isolated repair reseeds accumulated workspace changes from the original baseline', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-repair-`);
  let runs = 0,
    pass = false;
  try {
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => {
          runs += 1;
          write(join(job.workspacePath, 'src', runs === 1 ? 'first.txt' : 'second.txt'), `${runs}\n`);
          return { status: runs === 1 ? 'FAILED' : 'DONE' };
        },
      },
      runner: { verify: async () => ({ verdict: pass ? 'PASS' : 'FAIL', result: { code: pass ? 0 : 1, sandbox: 'macos' } }) },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({
      task: 'repair seed',
      ownedPaths: ['src/**'],
      repoPath: repo,
      testCommand: 'verify',
      maxRepairRounds: 1,
    });
    assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'FAILED');
    const failed = await m.store.get(started.jobId);
    assert.equal(existsSync(failed.workspacePath), false);
    assert.ok(failed.workspaceAfter);
    pass = true;
    await m.repair(started.jobId, ['finish accumulated work']);
    assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_VERIFIED');
    assert.equal(await readFile(join(repo, 'src', 'first.txt'), 'utf8'), '1\n');
    assert.equal(await readFile(join(repo, 'src', 'second.txt'), 'utf8'), '2\n');
  } finally {
    cleanup(repo);
  }
});
test('an index-only primary edit on an owned path blocks isolated integration', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-index-race-`);
  try {
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => {
          write(join(job.workspacePath, 'src', 'same.txt'), 'worker\n');
          write(join(repo, 'src', 'same.txt'), 'human staged\n');
          git(repo, ['add', 'src/same.txt']);
          return { status: 'DONE' };
        },
      },
      runner: { verify: async () => ({ verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({ task: 'index race', ownedPaths: ['src/**'], repoPath: repo, testCommand: 'verify' });
    assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'FAILED');
    assert.equal(await readFile(join(repo, 'src', 'same.txt'), 'utf8'), 'human staged\n');
    assert.equal((await m.store.get(started.jobId)).integrationConflict, true);
  } finally {
    cleanup(repo);
  }
});
test('a verifier cannot silently author owned output after the worker completes', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-verifier-mutation-`);
  try {
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => {
          write(join(job.workspacePath, 'src', 'worker.txt'), 'worker\n');
          return { status: 'DONE' };
        },
      },
      runner: {
        verify: async (_command, options) => {
          write(join(options.cwd, 'src', 'verifier.txt'), 'test changed source\n');
          return { verdict: 'PASS', result: { code: 0, sandbox: 'macos' } };
        },
      },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({ task: 'do not trust verifier writes', ownedPaths: ['src/**'], repoPath: repo, testCommand: 'verify' });
    assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'FAILED');
    const job = await m.store.get(started.jobId);
    assert.deepEqual(job.verifierMutations, ['src/verifier.txt']);
    assert.ok(job.scopeViolations.includes('src/verifier.txt'));
    assert.equal(existsSync(join(repo, 'src', 'worker.txt')), false);
    assert.equal(existsSync(join(repo, 'src', 'verifier.txt')), false);
  } finally {
    cleanup(repo);
  }
});
test('a failing verifier cannot seed its owned mutation into automatic or manual repair', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-failing-verifier-mutation-`);
  let runs = 0;
  try {
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => {
          runs += 1;
          write(join(job.workspacePath, 'src', 'worker.txt'), 'worker\n');
          return { status: 'DONE' };
        },
      },
      runner: {
        verify: async (_command, options) => {
          write(join(options.cwd, 'src', 'verifier.txt'), 'failed test changed source\n');
          return { verdict: 'FAIL', result: { code: 1, sandbox: 'macos' } };
        },
      },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({
      task: 'failed verifier must not write',
      ownedPaths: ['src/**'],
      repoPath: repo,
      testCommand: 'verify',
      maxRepairRounds: 1,
    });
    assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'FAILED');
    assert.equal(runs, 1, 'verification mutation must suppress automatic repair');
    const failed = await m.store.get(started.jobId);
    assert.deepEqual(failed.verifierMutations, ['src/verifier.txt']);
    await assert.rejects(() => m.repair(started.jobId, ['retry']), /scope or verifier-authorship/);
  } finally {
    cleanup(repo);
  }
});
test('isolated revert rejects selected-path index drift even when worktree bytes are unchanged', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-revert-index-`);
  try {
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => {
          write(join(job.workspacePath, 'src', 'owned.txt'), 'worker\n');
          return { status: 'DONE' };
        },
      },
      runner: { verify: async () => ({ verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        applyPatch: gitPatchApplier,
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({ task: 'index-aware revert', ownedPaths: ['src/**'], repoPath: repo, testCommand: 'verify' });
    assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_VERIFIED');
    // The primary worktree still has exactly the worker bytes, but its index
    // now has a new selected-path entry that git apply would leave behind.
    git(repo, ['add', 'src/owned.txt']);
    await assert.rejects(() => m.revert(started.jobId, { apply: true }), /primary index changed/);
    assert.equal(await readFile(join(repo, 'src', 'owned.txt'), 'utf8'), 'worker\n');
  } finally {
    cleanup(repo);
  }
});
test('crash recovery reconciles a post-apply integration intent truthfully', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-integration-journal-`);
  let workspace;
  try {
    const store = new JobStore({ gitDir });
    const m = new JobManager({
      store,
      snapshots: gitSnapshots(),
      worker: { run: async () => ({ status: 'DONE' }) },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({ task: 'crash after apply', ownedPaths: ['src/**'], repoPath: repo }, { launch: false });
    const queued = await store.get(started.jobId);
    workspace = openIsolatedWorktree({
      repoPath: repo,
      workspacePath: queued.workspacePath,
      baselineTree: queued.before,
      seedTree: queued.workspaceSeed,
    });
    write(join(workspace.path, 'src', 'crash.txt'), 'applied before crash\n');
    const workspaceAfter = workspace.snapshot();
    await store.update(started.jobId, {
      status: 'FINALIZING',
      finalStatus: 'DONE_VERIFIED',
      workerAfter: workspaceAfter,
      workspaceAfter,
      after: workspaceAfter,
      revertFiles: ['src/crash.txt'],
      integrationIntent: true,
      integrationPaths: ['src/crash.txt'],
      integrationFinalStatus: 'DONE_VERIFIED',
      runnerPid: 99999999,
      runnerHeartbeatAt: new Date(0).toISOString(),
    });
    workspace.integrate(workspaceAfter, { paths: ['src/crash.txt'] });
    await m.recover();
    const settled = await store.get(started.jobId);
    assert.equal(settled.status, 'DONE_VERIFIED');
    assert.equal(settled.applied, true);
    assert.equal(settled.integrationOutcome, 'applied');
    assert.equal(settled.integrationIntent, false);
    assert.equal(await readFile(join(repo, 'src', 'crash.txt'), 'utf8'), 'applied before crash\n');
    workspace = undefined;
  } finally {
    workspace?.cleanup();
    cleanup(repo);
  }
});
test('recovery publishes a proven applied integration after a pre-publication crash', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-publication-crash-`);
  let workspace;
  try {
    const store = new JobStore({ gitDir });
    const m = new JobManager({
      store,
      snapshots: gitSnapshots(),
      worker: { run: async () => ({ status: 'DONE' }) },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({ task: 'crash before publication', ownedPaths: ['src/**'], repoPath: repo }, { launch: false });
    const queued = await store.get(started.jobId);
    workspace = openIsolatedWorktree({
      repoPath: repo,
      workspacePath: queued.workspacePath,
      baselineTree: queued.before,
      seedTree: queued.workspaceSeed,
    });
    write(join(workspace.path, 'src', 'published.txt'), 'already applied\n');
    const workspaceAfter = workspace.snapshot();
    workspace.integrate(workspaceAfter, { paths: ['src/published.txt'] });
    const primaryAfter = await gitSnapshots().create(repo);
    await store.update(started.jobId, {
      status: 'FINALIZING',
      finalStatus: 'DONE_VERIFIED',
      workerAfter: workspaceAfter,
      workspaceAfter,
      after: primaryAfter,
      primaryAfter,
      revertFiles: ['src/published.txt'],
      applied: true,
      integrationOutcome: 'applied',
      runnerPid: 99999999,
      runnerHeartbeatAt: new Date(0).toISOString(),
    });
    await m.recover();
    const settled = await store.get(started.jobId);
    assert.equal(settled.status, 'DONE_VERIFIED');
    assert.equal(settled.applied, true);
    assert.equal(await readFile(join(repo, 'src', 'published.txt'), 'utf8'), 'already applied\n');
    workspace = undefined;
  } finally {
    workspace?.cleanup();
    cleanup(repo);
  }
});
test('terminal revert journals are reconciled after a post-apply persistence failure', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-revert-journal-`);
  try {
    const store = new JobStore({ gitDir });
    const m = new JobManager({
      store,
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => {
          write(join(job.workspacePath, 'src', 'revert.txt'), 'worker\n');
          return { status: 'DONE' };
        },
      },
      runner: { verify: async () => ({ verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        applyPatch: gitPatchApplier,
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({ task: 'revert journal', ownedPaths: ['src/**'], repoPath: repo, testCommand: 'verify' });
    assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_VERIFIED');
    const originalUpdate = store.update.bind(store);
    store.update = async (id, changes) => {
      if (changes?.revertOutcome) throw new Error('simulated post-reverse persistence failure');
      return originalUpdate(id, changes);
    };
    await assert.rejects(() => m.revert(started.jobId, { apply: true }), /simulated post-reverse/);
    assert.equal(existsSync(join(repo, 'src', 'revert.txt')), false, 'reverse patch already changed primary');
    assert.equal((await store.get(started.jobId)).revertIntent, true);
    store.update = originalUpdate;
    await store.update(started.jobId, { runnerPid: 99999999, runnerHeartbeatAt: new Date(0).toISOString() });
    await m.recover();
    const settled = await store.get(started.jobId);
    assert.ok(settled.revertedAt);
    assert.equal(settled.revertIntent, false);
    assert.equal(settled.revertOutcome, 'reverted');
  } finally {
    cleanup(repo);
  }
});
test('recovery applies the normal ignored-output audit and retries transient terminal cleanup', async () => {
  const make = async ({ ignored, extraWritable = [] }) => {
    const repo = makeRepo(),
      gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-recovery-audit-`);
    write(join(repo, '.gitignore'), `${ignored}\n`);
    let cleanupCalls = 0;
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: { run: async () => ({ status: 'DONE' }) },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: {
          create: createIsolatedWorktree,
          open: openIsolatedWorktree,
          cleanup: (args) => {
            cleanupCalls += 1;
            return cleanupCalls === 1 ? { removed: false } : cleanupIsolatedWorktree(args);
          },
        },
      },
    });
    const started = await m.start({ task: 'recovery audit', ownedPaths: ['src/**'], extraWritable, repoPath: repo }, { launch: false });
    const job = await m.store.get(started.jobId);
    const workspace = openIsolatedWorktree({
      repoPath: repo,
      workspacePath: job.workspacePath,
      baselineTree: job.before,
      seedTree: job.workspaceSeed,
    });
    write(join(workspace.path, ignored), 'ignored\n');
    await m.store.update(started.jobId, { status: 'RUNNING', runnerPid: 99999999, runnerHeartbeatAt: new Date(0).toISOString() });
    return { repo, m, workspace, id: started.jobId, cleanupCalls: () => cleanupCalls };
  };
  const rogue = await make({ ignored: 'rogue.log' });
  try {
    await rogue.m.recover();
    const job = await rogue.m.store.get(rogue.id);
    assert.ok(job.scopeViolations.includes('rogue.log'));
    assert.ok(job.workspaceCleanupError, 'first explicit removed:false result must be persisted as retryable');
    await rogue.m.recover();
    const retried = await rogue.m.store.get(rogue.id);
    assert.ok(retried.workspaceCleanedAt);
    assert.equal(retried.workspaceCleanupError, undefined);
    assert.ok(rogue.cleanupCalls() >= 2);
    rogue.workspace = undefined;
  } finally {
    rogue.workspace?.cleanup();
    cleanup(rogue.repo);
  }
  const ephemeral = await make({ ignored: 'cache/build.log', extraWritable: ['cache/**'] });
  try {
    await ephemeral.m.recover();
    const job = await ephemeral.m.store.get(ephemeral.id);
    assert.deepEqual(job.scopeViolations, []);
    assert.deepEqual(job.discardedEphemeralOutputs, ['cache/build.log']);
    ephemeral.workspace = undefined;
  } finally {
    ephemeral.workspace?.cleanup();
    cleanup(ephemeral.repo);
  }
});
test('manual repair clears an old cleanup marker so a replacement workspace is recoverable', async () => {
  const repo = makeRepo(),
    gitDir = await mkdtemp(`${tmpdir()}/offload-isolated-repair-cleanup-marker-`);
  let released = [];
  try {
    const m = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => {
          write(join(job.workspacePath, 'src', 'partial.txt'), 'partial\n');
          return { status: 'FAILED' };
        },
      },
      leases: {
        release: async (_id, owner) => {
          released.push(owner?.ownerNonce);
          return true;
        },
      },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
    });
    const started = await m.start({ task: 'repair cleanup marker', ownedPaths: ['src/**'], repoPath: repo });
    assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'FAILED');
    const failed = await m.store.get(started.jobId);
    assert.ok(failed.workspaceCleanedAt);
    await m.repair(started.jobId, ['continue'], { launch: false });
    const replacement = await m.store.get(started.jobId);
    assert.equal(replacement.workspaceCleanedAt, undefined);
    assert.equal(replacement.workspaceCleanupError, undefined);
    const replacementPath = replacement.workspacePath;
    released = [];
    // Simulate a crash after a terminal state was published for the new
    // workspace. Recovery must not mistake the prior workspace's marker for
    // a successful cleanup of this one.
    await m.store.update(started.jobId, { status: 'FAILED', runnerPid: 99999999, runnerHeartbeatAt: new Date(0).toISOString() });
    await m.recover();
    assert.equal(existsSync(replacementPath), false);
    assert.ok((await m.store.get(started.jobId)).workspaceCleanedAt);
    assert.ok(released.includes(replacement.leaseOwnerNonce));
  } finally {
    cleanup(repo);
  }
});
test('only one concurrent manual repair may reserve and clean a terminal workspace', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-concurrent-repair-reservation-`);
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'concurrent repair reservation',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    workspacePath: '/private/tmp/offload-concurrent-repair-reservation/old/workspace',
    workspaceBaseline: gitId,
    workspaceSeed: gitId,
    workspaceAfter: nextGitId,
    primaryIndexBefore: gitId,
    status: 'FAILED',
    leaseOwnerNonce: 'old-owner',
  });
  let releaseReservations;
  const reservations = new Promise((resolve) => {
    releaseReservations = resolve;
  });
  let entered = 0;
  let bothEntered;
  const both = new Promise((resolve) => {
    bothEntered = resolve;
  });
  const updateOperationalIf = store.updateOperationalIf.bind(store);
  store.updateOperationalIf = async (id, expected, changes) => {
    if (expected.status === 'FAILED' && changes.status === 'REPAIRING') {
      entered += 1;
      if (entered === 2) bothEntered();
      await reservations;
    }
    return updateOperationalIf(id, expected, changes);
  };
  let cleanups = 0,
    workspaces = 0;
  const makeManager = () => {
    const m = new JobManager({
      store,
      leases: { acquire: async () => {}, release: async () => true },
      config: {
        repoPath: process.cwd(),
        git: { branch: async () => 'main', head: async () => gitId },
        isolation: {
          create: async () => ({
            path: `/private/tmp/offload-concurrent-repair-reservation/${++workspaces}/workspace`,
            cleanup: async () => {},
          }),
          open: async () => {},
        },
      },
    });
    m.cleanupWorkspace = async () => {
      cleanups += 1;
      return true;
    };
    return m;
  };
  const first = makeManager();
  const second = makeManager();
  const repairing = [first.repair(job.id, ['first'], { launch: false }), second.repair(job.id, ['second'], { launch: false })];
  await both;
  releaseReservations();
  const results = await Promise.allSettled(repairing);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(cleanups, 1, 'the losing repair must fail before rereading and cleaning the winner workspace');
  const queued = await store.get(job.id);
  assert.equal(queued.status, 'QUEUED');
  assert.equal(queued.handoffState, 'PARENT_QUEUED');
  assert.equal(workspaces, 1);
});
test('default job identifiers carry at least 96 random bits', async () => {
  const store = new JobStore({ gitDir: await mkdtemp(`${tmpdir()}/offload-id-`) });
  const job = await store.create({ task: 'id', ownedPaths: ['src/**'] });
  assert.match(job.id, /^oj-\d{8}-[a-f0-9]{32}$/);
  assert.throws(() => store.path('x'.repeat(129)), /invalid job id/);
});
test('cancel preserves a terminal job and validation rejects unsafe scope', async () => {
  const m = await manager({
    run: async (_job, { signal }) => {
      while (!signal.aborted) await pause(5);
      return {};
    },
  });
  await assert.rejects(() => m.start({ task: 'x', ownedPaths: ['../outside'] }), /ownedPaths/);
  const job = await m.start({ task: 'x', ownedPaths: ['**'], repoPath: process.cwd() });
  await m.cancel(job.jobId);
  assert.equal((await m.wait(job.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'CANCELLED');
});
test('local cancellation marks and aborts promptly while its owner publishes terminal cleanup', async () => {
  const repo = makeRepo();
  const gitDir = await mkdtemp(`${tmpdir()}/offload-async-cancel-`);
  let workerStarted,
    releaseWorker,
    cleanupCalls = 0,
    m,
    jobId;
  const startedWorker = new Promise((resolve) => {
    workerStarted = resolve;
  });
  const workerReleased = new Promise((resolve) => {
    releaseWorker = resolve;
  });
  try {
    m = new JobManager({
      store: new JobStore({ gitDir }),
      worker: {
        // Deliberately ignore AbortSignal until the test permits completion.
        run: async () => {
          workerStarted();
          await workerReleased;
          return { status: 'DONE', report: 'worker eventually stopped' };
        },
      },
      snapshots: gitSnapshots(),
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        isolation: {
          create: createIsolatedWorktree,
          open: openIsolatedWorktree,
          cleanup: async (options) => {
            cleanupCalls += 1;
            return cleanupIsolatedWorktree(options);
          },
        },
      },
    });
    const started = await m.start({ mode: 'report', task: 'wait for cancellation', repoPath: repo });
    jobId = started.jobId;
    await startedWorker;
    const workspacePath = (await m.store.get(started.jobId)).workspacePath;
    const cancelled = await Promise.race([m.cancel(started.jobId), pause(100).then(() => 'timed out')]);
    assert.notEqual(cancelled, 'timed out', 'cancel must not await an abort-ignoring local worker');
    assert.equal(cancelled.done, undefined);
    assert.equal(terminalStatuses.has(cancelled.status), false, 'the owner has not yet published a terminal state');
    assert.equal(await m.store.cancelRequested(started.jobId), true);
    assert.equal(existsSync(workspacePath), true, 'cancel does not race the owner workspace cleanup');
    releaseWorker();
    const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal(done.status, 'CANCELLED');
    assert.ok(cleanupCalls > 0, 'the worker owner performs cleanup before terminal publication');
    assert.equal(existsSync(workspacePath), false);
  } finally {
    releaseWorker?.();
    const owner = jobId && m?.running.get(jobId);
    const ownerStopped =
      !owner ||
      (await Promise.race([
        owner.then(
          () => true,
          () => true,
        ),
        pause(2_000).then(() => false),
      ]));
    // Do not recursively remove files while the owner may still be publishing
    // its terminal result. A timeout deliberately preserves the original test
    // assertion rather than replacing it with cleanup fallout.
    if (ownerStopped) {
      cleanup(repo);
      cleanup(gitDir);
    }
  }
});
test('start rejects path aliases and non-boolean capability flags before creating a job', async () => {
  const m = await manager({ run: async () => ({ status: 'DONE' }) });
  for (const ownedPaths of [['.'], ['./src/**'], ['src/./a.mjs'], ['src//a.mjs'], ['src/**', 'src/**']]) {
    await assert.rejects(() => m.start({ task: 'x', ownedPaths, repoPath: process.cwd() }), /ownedPaths/);
  }
  await assert.rejects(() => m.start({ task: 'x', ownedPaths: ['src/**'], allowNetwork: 'true', repoPath: process.cwd() }), /allowNetwork/);
  await assert.rejects(() => m.start({ task: 'x', ownedPaths: ['src/**'], denyRead: ['../secret'], repoPath: process.cwd() }), /denyRead/);
  await assert.rejects(
    () => m.start({ task: 'x', ownedPaths: ['src/**'], extraWritable: ['src/**'], repoPath: process.cwd() }),
    /extraWritable.*duplicate/,
  );
  assert.equal((await m.store.list()).length, 0, 'invalid scopes must not create a failed job artifact');
  const profile = { type: 'openai-chat', baseUrl: 'https://provider.example.test/v1', keyRef: 'env:OFFLOAD_TEST_KEY', model: 'test-model' };
  await assert.rejects(
    () =>
      m.start({
        task: 'x',
        ownedPaths: ['src/**'],
        executionProfile: { ...profile, baseUrl: 'https://provider.example.test/\nsmuggled' },
        repoPath: process.cwd(),
      }),
    /executionProfile/,
  );
  for (const unreachable of [
    { baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro' },
    { baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner' },
    { baseUrl: 'https://provider.example.test/v1', model: 'DeepSeek_V4_Pro-0813' },
  ])
    await assert.rejects(
      () => m.start({ task: 'x', ownedPaths: ['src/**'], executionProfile: { ...profile, ...unreachable }, repoPath: process.cwd() }),
      /executionProfile/,
      'a persisted execution snapshot can never name a Pro model',
    );
  const accepted = await m.start(
    {
      task: 'x',
      ownedPaths: ['src/**'],
      executionProfile: { ...profile, attemptTimeoutMs: 300_000 },
      repoPath: process.cwd(),
    },
    { launch: false },
  );
  assert.equal((await m.store.get(accepted.jobId)).executionProfile.attemptTimeoutMs, 300_000);
  for (const attemptTimeoutMs of [29_999, 600_001, 30_000.5, '300000'])
    await assert.rejects(
      () =>
        m.start({
          task: 'x',
          ownedPaths: ['src/**'],
          executionProfile: { ...profile, attemptTimeoutMs },
          repoPath: process.cwd(),
        }),
      /executionProfile/,
    );
  await assert.rejects(
    () =>
      m.start({
        task: 'x',
        ownedPaths: ['src/**'],
        executionProfile: { ...profile, baseUrl: `https://provider.example.test/${'x'.repeat(2048)}` },
        repoPath: process.cwd(),
      }),
    /executionProfile/,
  );
  await assert.rejects(
    () =>
      m.start({
        task: 'x',
        ownedPaths: ['src/**'],
        executionProfile: { ...profile, pricingFile: 'relative-pricing.json' },
        repoPath: process.cwd(),
      }),
    /executionProfile/,
  );
  await assert.rejects(() => m.start({ task: 'x', ownedPaths: ['src/**'], budget: { maxUSd: 1 }, repoPath: process.cwd() }), /budget/);
  for (const budget of [{ maxUsd: null }, { maxTurns: null }, { timeoutMinutes: null }])
    await assert.rejects(() => m.start({ task: 'x', ownedPaths: ['src/**'], budget, repoPath: process.cwd() }), /budget/);
});
test('persisted jobs cannot redirect repositories, Git revisions, or write scope', async () => {
  const m = await manager({ run: async () => ({ status: 'DONE' }) });
  const redirected = await m.start({ task: 'x', ownedPaths: ['src/**'], repoPath: process.cwd() }, { launch: false });
  await m.store.update(redirected.jobId, { repoPath: '/private/tmp/other-repository' });
  await assert.rejects(() => m.resume(redirected.jobId), /repository/);

  const hostileRevision = await m.start({ task: 'x', ownedPaths: ['src/**'], repoPath: process.cwd() }, { launch: false });
  await m.store.update(hostileRevision.jobId, { before: '--config=core.hooksPath=/tmp/hostile' });
  await assert.rejects(() => m.resume(hostileRevision.jobId), /Git metadata/);

  const gitDir = await mkdtemp(`${tmpdir()}/offload-write-scope-`);
  const acquired = [];
  const scoped = new JobManager({
    store: new JobStore({ gitDir }),
    worker: { run: async () => ({ status: 'DONE' }) },
    snapshots: { create: async () => gitId, diff: async () => '' },
    leases: { acquire: async (_id, paths) => acquired.push(paths), release: async () => {} },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const job = await scoped.start({ task: 'x', ownedPaths: ['src/**'], repoPath: process.cwd() }, { launch: false });
  await scoped.store.update(job.jobId, { writePaths: ['**'], handoffState: 'CHILD_ASSIGNED' });
  await scoped.resume(job.jobId);
  assert.deepEqual(acquired.at(-1), ['src/**']);
  await scoped.wait(job.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
});
test('policy-only verifier failures never trigger or permit repair', async () => {
  let policyRuns = 0;
  const policyOnly = await manager(
    {
      run: async () => {
        policyRuns += 1;
        return { status: 'DONE' };
      },
    },
    'fail',
  );
  policyOnly.runner.verify = async () => ({ command: 'fail', verdict: 'FAIL', result: { code: 1, sandbox: 'policy-only' } });
  const failed = await policyOnly.start({
    task: 'x',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    testCommand: 'fail',
    sandboxMode: 'policy-only',
    maxRepairRounds: 1,
  });
  assert.equal((await policyOnly.wait(failed.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'VERIFY_FAILED');
  assert.equal(policyRuns, 1, 'a policy-only verifier must not schedule automatic repair');
  await assert.rejects(() => policyOnly.repair(failed.jobId, ['retry']), /policy-only.*fresh start/);

  const unverified = await manager({ run: async () => ({ status: 'DONE' }) });
  const noVerifier = await unverified.start({ task: 'x', ownedPaths: ['src/**'], repoPath: process.cwd(), sandboxMode: 'policy-only' });
  assert.equal((await unverified.wait(noVerifier.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_UNVERIFIED');
  await unverified.repair(noVerifier.jobId, ['caller-authorized'], { launch: false });
});
test('verifier repair trusts only the actual macOS result, never start-time sandbox metadata', async () => {
  let runs = 0;
  const m = await manager(
    {
      run: async () => {
        runs += 1;
        return { status: 'DONE' };
      },
    },
    'fail',
  );
  // A stale/misleading start-time claim must not make this policy-only result
  // eligible for automatic or manual repair.
  m.runner.verify = async () => ({ command: 'fail', verdict: 'FAIL', result: { code: 1, sandbox: 'policy-only' } });
  const started = await m.start({
    task: 'strict verifier result',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    testCommand: 'fail',
    sandboxMode: 'macos',
    maxRepairRounds: 1,
    unsafePolicyOnlyVerifier: true,
  });
  assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'VERIFY_FAILED');
  assert.equal(runs, 1);
  await assert.rejects(() => m.repair(started.jobId, ['retry']), /policy-only or unknown verifier result/);
});
test('sealed lifecycle updates preserve transcript integrity across automatic repair', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-sealed-repair-`);
  let runs = 0;
  const store = new JobStore({ gitDir }).configureIntegrity({ requiredFor: () => true, keyForId: () => 'sealed-credential' });
  const m = new JobManager({
    store,
    worker: {
      run: async (_job, api) => {
        runs += 1;
        await api.appendMessage({ role: 'user', content: `round ${runs}` });
        return { status: 'DONE' };
      },
    },
    runner: { verify: async () => ({ command: 'fail', verdict: 'FAIL', result: { code: 1, sandbox: 'macos' } }) },
    snapshots: { create: async () => gitId, diff: async () => '' },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const started = await m.start({
    task: 'repair',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    testCommand: 'fail',
    maxRepairRounds: 1,
    sandboxMode: 'macos',
    executionProfile: { type: 'openai-chat', baseUrl: 'https://provider.example.test/v1', keyRef: 'env:GOOD', model: 'model' },
  });
  assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'VERIFY_FAILED');
  assert.equal(runs, 2);
  assert.equal((await store.readMessages(started.jobId)).length, 2);
  assert.equal(store.verifyJob(await store.get(started.jobId)), true);
});
test('automatic repair clears its per-round scheduling marker through the final allowed round', async () => {
  let runs = 0;
  const m = await manager({ run: async () => ({ status: 'DONE', summary: `attempt ${++runs}` }) }, 'fail');
  m.runner.verify = async () => ({ command: 'fail', verdict: 'FAIL', result: { code: 1, sandbox: 'macos' } });
  const started = await m.start({
    task: 'retry until capped',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    testCommand: 'fail',
    maxRepairRounds: 2,
    sandboxMode: 'macos',
  });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'VERIFY_FAILED');
  assert.equal(runs, 3, 'the initial attempt plus every permitted automatic repair must finish');
  assert.equal(m.running.has(started.jobId), false, 'a capped repair lifecycle must not leave a worker task running');
});
test('non-owner cancellation of a queued lifecycle only records its durable marker', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-cancel-`);
  let released;
  const leases = {
    acquire: async () => {},
    release: async (_id, owner) => {
      released = owner.ownerNonce;
    },
    list: async () => [],
  };
  const m = new JobManager({
    store: new JobStore({ gitDir }),
    worker: { run: async () => ({ status: 'DONE' }) },
    runner: { verify: async () => ({ verdict: 'PASS', result: { code: 0 } }) },
    snapshots: { create: async () => gitId, diff: async () => '' },
    leases,
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const started = await m.start({ task: 'queued', ownedPaths: ['src/**'], repoPath: process.cwd() }, { launch: false });
  await m.cancel(started.jobId);
  assert.equal((await m.store.get(started.jobId)).status, 'QUEUED');
  assert.equal(await m.store.cancelRequested(started.jobId), true);
  assert.equal(released, undefined, 'a process without the worker controller must not release or clean a possible detached owner');
});
test('detached finalization requires an affirmative exact-lease release before cleanup', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-detached-release-`);
  const m = new JobManager({
    store: new JobStore({ gitDir }),
    worker: { run: async () => ({ status: 'DONE' }) },
    snapshots: { create: async () => gitId, diff: async () => '' },
    leases: { acquire: async () => {}, list: async () => [], release: async () => false },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const started = await m.start({ task: 'detached release', ownedPaths: ['src/**'], repoPath: process.cwd() }, { launch: false });
  const initial = await m.store.get(started.jobId);
  await m.store.update(started.jobId, { handoffState: 'PARENT_QUEUED' });
  let cleanups = 0;
  m.cleanupWorkspace = async () => {
    cleanups += 1;
    return true;
  };
  await assert.rejects(
    () =>
      m.finishDetachedTerminal(started.jobId, {
        ownerNonce: 'transferred-owner',
        expectedOwnerNonce: initial.leaseOwnerNonce,
        status: 'CANCELLED',
      }),
    /release was not confirmed/,
  );
  assert.equal((await m.store.get(started.jobId)).status, 'FINALIZING');
  assert.equal(cleanups, 0);
});
test('wait does not publish terminal verification before slow snapshot finalization', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-finalizing-`);
  let snapshots = 0;
  let enterSnapshot;
  let releaseSnapshot;
  const snapshotEntered = new Promise((resolve) => {
    enterSnapshot = resolve;
  });
  const snapshotGate = new Promise((resolve) => {
    releaseSnapshot = resolve;
  });
  const m = new JobManager({
    store: new JobStore({ gitDir }),
    worker: { run: async () => ({ status: 'DONE' }) },
    runner: { verify: async () => ({ command: 'ok', verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    snapshots: {
      create: async () => {
        snapshots += 1;
        if (snapshots > 1) {
          enterSnapshot();
          await snapshotGate;
        }
        return snapshots === 1 ? gitId : nextGitId;
      },
      diff: async () => '',
    },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const started = await m.start({ task: 'slow finish', ownedPaths: ['src/**'], repoPath: process.cwd(), testCommand: 'ok' });
  try {
    // Wait for the exact boundary instead of assuming storage/scheduling has
    // reached it within 20ms on a busy runner. Finalization cannot finish yet.
    await snapshotEntered;
    const early = await m.wait(started.jobId, { timeoutSec: 0.02 });
    assert.equal(early.done, false);
    assert.ok(['WORKER_DONE', 'FINALIZING'].includes(early.status));
  } finally {
    releaseSnapshot();
  }
  assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_VERIFIED');
});
test('terminal status and wait stay behind an in-flight owned cleanup attempt', async () => {
  const m = await manager({ run: async () => ({ status: 'FAILED' }) });
  let enterCleanup;
  let releaseCleanup;
  const cleanupEntered = new Promise((resolve) => {
    enterCleanup = resolve;
  });
  const cleanupGate = new Promise((resolve) => {
    releaseCleanup = resolve;
  });
  const cleanupWorkspace = m.cleanupWorkspace.bind(m);
  m.cleanupWorkspace = async (id) => {
    enterCleanup();
    await cleanupGate;
    return cleanupWorkspace(id);
  };
  const started = await m.start({ task: 'deferred cleanup', ownedPaths: ['src/**'], repoPath: process.cwd() });
  await cleanupEntered;
  assert.equal((await m.store.get(started.jobId)).status, 'FINALIZING');
  let waitSettled = false;
  const waiting = m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC }).then((result) => {
    waitSettled = true;
    return result;
  });
  await Promise.resolve();
  assert.equal(waitSettled, false, 'wait must not expose a terminal status before cleanup resolves');
  releaseCleanup();
  assert.equal((await waiting).status, 'FAILED');
});
test('shutdown cancellation suppresses an automatic repair queued at the scheduling boundary', async () => {
  let runs = 0;
  const m = await manager({ run: async () => ({ status: 'DONE', summary: `run ${++runs}` }) }, 'fail');
  m.runner.verify = async () => ({ command: 'fail', verdict: 'FAIL', result: { code: 1, sandbox: 'macos' } });
  const update = m.store.update.bind(m.store);
  let enterSchedule;
  let releaseSchedule;
  const scheduleEntered = new Promise((resolve) => {
    enterSchedule = resolve;
  });
  const scheduleGate = new Promise((resolve) => {
    releaseSchedule = resolve;
  });
  m.store.update = async (id, changes) => {
    if (changes.autoRepairScheduled === true) {
      enterSchedule();
      await scheduleGate;
    }
    return update(id, changes);
  };
  const started = await m.start({
    task: 'shutdown auto repair handoff',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    testCommand: 'fail',
    maxRepairRounds: 1,
    sandboxMode: 'macos',
  });
  await scheduleEntered;
  const stopping = m.shutdown();
  releaseSchedule();
  await stopping;
  assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'CANCELLED');
  assert.equal(runs, 1, 'shutdown must not install a replacement lifecycle after the old task was snapshotted');
  assert.equal(m.running.has(started.jobId), false);
});
test('an in-flight lease heartbeat cannot strand an automatic repair re-queue', async () => {
  let runs = 0;
  const m = await manager({ run: async () => ({ status: 'DONE', summary: `run ${++runs}` }) }, 'fail');
  m.leases.heartbeatIntervalMs = 15;
  const get = m.store.get.bind(m.store);
  const update = m.store.update.bind(m.store);
  let scheduled = false;
  m.store.update = async (id, changes) => {
    if (changes.autoRepairScheduled === true) scheduled = true;
    if (changes.status === 'QUEUED') scheduled = false;
    return update(id, changes);
  };
  m.store.get = async (id) => {
    const record = await get(id);
    // Hold a stale read open so a running heartbeat would change the recovery identity.
    if (scheduled) await new Promise((resolve) => setTimeout(resolve, 60));
    return record;
  };
  const started = await m.start({
    task: 'heartbeat race',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    testCommand: 'fail',
    maxRepairRounds: 1,
    sandboxMode: 'macos',
  });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(runs, 2, 'the authorized repair round must still start');
  assert.notEqual(done.status, 'REPAIR_QUEUED');
  const stored = await get(started.jobId);
  assert.equal(stored.rounds, 1);
});
test('a store slower than the heartbeat cannot build a backlog that holds a job in finalization', async () => {
  const leaseBeats = [];
  const m = await manager({
    run: async () => {
      await pause(300);
      return { status: 'DONE', summary: 'done' };
    },
  });
  m.leases.heartbeatIntervalMs = 5;
  m.leases.heartbeat = (id) => leaseBeats.push(id);
  const update = m.store.update.bind(m.store);
  let stamps = 0,
    inFlight = 0,
    peak = 0;
  m.store.update = async (id, changes) => {
    if (changes.runnerHeartbeatAt === undefined) return update(id, changes);
    stamps += 1;
    peak = Math.max(peak, ++inFlight);
    await pause(50);
    inFlight -= 1;
    return update(id, changes);
  };
  const started = await m.start({ task: 'slow store', ownedPaths: ['src/**'], repoPath: process.cwd() });
  const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'DONE_UNVERIFIED');
  assert.equal(peak, 1, 'one durable stamp at a time');
  assert.ok(stamps >= 2, `the stamp keeps being refreshed (${stamps})`);
  assert.ok(leaseBeats.length > stamps * 2, `the lease is refreshed on every tick (${leaseBeats.length} beats, ${stamps} stamps)`);
});
test('a long report-mode worker error is truncated and redacted, not replaced by the generic message', async () => {
  for (const error of [
    'x'.repeat(3000),
    `API_KEY=sk-secret-value-123456 ${'y'.repeat(3000)}`,
    `${'z'.repeat(1492)} API_KEY=sk-secret-value-123456`,
  ]) {
    const repo = makeRepo(),
      gitDir = await mkdtemp(`${tmpdir()}/offload-report-error-`);
    try {
      const m = new JobManager({
        store: new JobStore({ gitDir }),
        snapshots: gitSnapshots(),
        worker: {
          run: async () => {
            throw new Error(error);
          },
        },
        config: {
          repoPath: repo,
          git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
          applyPatch: gitPatchApplier,
          isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
        },
      });
      const started = await m.start({ task: 'inspect', mode: 'report', repoPath: repo });
      await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
      const stored = await m.store.get(started.jobId);
      assert.equal(stored.status, 'FAILED');
      assert.ok(stored.error.length <= 1500);
      assert.notEqual(stored.error, 'report worker failed');
      assert.doesNotMatch(stored.error, /sk-secre/);
    } finally {
      cleanup(repo);
    }
  }
});
test('shutdown retains worker ownership through blocked terminal report publication', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-shutdown-publication-`);
  const store = new JobStore({ gitDir });
  const writeArtifact = store.writeArtifact.bind(store);
  let releaseReport,
    reportWritten = false;
  const reportEntered = new Promise((resolve) => {
    store.writeArtifact = async (id, name, content) => {
      if (name === 'report.md') {
        reportWritten = true;
        resolve();
        await new Promise((release) => {
          releaseReport = release;
        });
      }
      return writeArtifact(id, name, content);
    };
  });
  const m = new JobManager({
    store,
    worker: { run: async () => ({ status: 'DONE' }) },
    snapshots: { create: async () => gitId, diff: async () => '' },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const started = await m.start({ task: 'publish', ownedPaths: ['src/**'], repoPath: process.cwd() });
  await reportEntered;
  let shutdownSettled = false;
  // The bound only has to outlast the host: the report is released below.
  const shutdown = m.shutdown({ timeoutMs: 60_000 }).then(() => {
    shutdownSettled = true;
  });
  await pause(20);
  assert.equal(reportWritten, true);
  assert.equal(shutdownSettled, false, 'shutdown must await its own final publication task');
  assert.equal(m.running.has(started.jobId), true);
  releaseReport();
  await shutdown;
  assert.equal(m.running.has(started.jobId), false);
});
test('manager enforces cumulative worker budgets and honors cancellation during finalization', async () => {
  let verified = false;
  const overBudget = await manager({ run: async () => ({ status: 'DONE', turns: 2, costUsd: 2, usage: {} }) });
  overBudget.runner.verify = async () => {
    verified = true;
    return { verdict: 'PASS', result: { code: 0 } };
  };
  const started = await overBudget.start({
    task: 'cap',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    testCommand: 'check',
    budget: { maxTurns: 1, maxUsd: 1 },
  });
  assert.equal((await overBudget.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'BUDGET');
  assert.equal(verified, false);

  let creates = 0,
    releaseFinalSnapshot;
  const snapshotEntered = new Promise((resolve) => {
    releaseFinalSnapshot = resolve;
  });
  const store = new JobStore({ gitDir: await mkdtemp(`${tmpdir()}/offload-final-cancel-`) });
  const m = new JobManager({
    store,
    worker: { run: async () => ({ status: 'DONE' }) },
    snapshots: {
      create: async () => {
        creates++;
        if (creates === 2) await snapshotEntered;
        return gitId;
      },
      diff: async () => '',
    },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const cancelling = await m.start({ task: 'cancel finalizing', ownedPaths: ['src/**'], repoPath: process.cwd() });
  while (creates < 2) await pause(2);
  await store.requestCancel(cancelling.jobId);
  releaseFinalSnapshot();
  assert.equal((await m.wait(cancelling.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'CANCELLED');
});
test('revert permits unrelated changes but rejects a change to an owned patch path', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-revert-scope-`);
  let changed = [{ path: 'other.txt', status: 'M' }];
  let applied = 0;
  const applyOptions = [];
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'revert',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    status: 'DONE_VERIFIED',
    applied: true,
    after: nextGitId,
    revertFiles: ['src/a.mjs'],
  });
  await store.writeArtifact(job.id, 'patch.diff', 'review patch');
  await store.writeArtifact(job.id, 'revert.diff', 'patch');
  const m = new JobManager({
    store,
    snapshots: { create: async () => currentGitId, files: async () => changed },
    config: {
      repoPath: process.cwd(),
      applyPatch: (_repoPath, _patch, options) => {
        applied += 1;
        applyOptions.push(options);
        return { dryRun: options.check, applied: !options.check };
      },
    },
  });
  // MCP supplies an object containing apply:undefined when the optional tool
  // argument is absent.  JavaScript's parameter default therefore remains a
  // real, conservative dry run rather than an invalid explicit value.
  assert.deepEqual(await m.revert(job.id, { apply: undefined }), { dryRun: true, applied: false });
  assert.deepEqual(await m.revert(job.id, { apply: true }), { dryRun: false, applied: true });
  assert.deepEqual(applyOptions, [
    { reverse: true, check: true },
    { reverse: true, check: false },
  ]);
  await assert.rejects(() => m.revert(job.id, { apply: 'false' }), /apply must be boolean/);
  await assert.rejects(() => m.revert(job.id, { apply: 1 }), /apply must be boolean/);
  assert.equal(applied, 2, 'truthy non-booleans must not reach an applying patch adapter');
  // Once reverted, the job says so rather than reporting a stale tree.
  await assert.rejects(() => m.revert(job.id), /already been reverted/);
  await store.update(job.id, { revertedAt: undefined });
  changed = [{ path: 'src/a.mjs', status: 'M' }];
  await assert.rejects(() => m.revert(job.id), /job-owned file/);
});
test('recovery finalizes partial artifacts and releases the dead worker lease before visibility', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-recover-final-`);
  let released = false;
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'recover',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    status: 'RUNNING',
    runnerPid: 999999999,
    runnerHeartbeatAt: new Date(0).toISOString(),
    leaseOwnerNonce: 'recovery-owner-nonce',
  });
  const m = new JobManager({
    store,
    snapshots: {
      create: async () => nextGitId,
      diff: async () => 'diff --git a/src/a.mjs b/src/a.mjs\n',
      files: async () => [{ path: 'src/a.mjs', status: 'M' }],
    },
    leases: {
      release: async (_id, { ownerNonce }) => {
        released = ownerNonce === 'recovery-owner-nonce';
        return released;
      },
    },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  assert.equal(await m.recover(), 1);
  const done = await store.get(job.id);
  assert.equal(done.status, 'FAILED');
  assert.equal(released, true);
  assert.match(await store.readArtifact(job.id, 'patch.diff'), /src\/a/);
  assert.match(await store.readArtifact(job.id, 'report.md'), /server restarted/);
});
test('recovery relaunches only a dead queued budget-finish worker through its private handoff', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-recover-budget-finish-`);
  const store = new JobStore({ gitDir });
  const create = (overrides = {}) =>
    store.create({
      repoPath: process.cwd(),
      task: 'resume bounded finish',
      ownedPaths: ['src/**'],
      branch: 'main',
      head: gitId,
      before: gitId,
      status: 'RUNNING',
      handoffState: 'RUNNING',
      runnerPid: 999999999,
      runnerHeartbeatAt: new Date(0).toISOString(),
      leaseOwnerNonce: 'dead-owner',
      budgetFinishRecovery: 'queued',
      ...overrides,
    });
  const restart = await create();
  await store.messagesBatch(restart.id, [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'write', type: 'function', function: { name: 'write_file', arguments: '{"path":"src/a.mjs","content":"x"}' } }],
    },
    { role: 'tool', tool_call_id: 'write', name: 'write_file', content: 'written' },
  ]);
  const ordinaryQueued = await create({ status: 'QUEUED', leaseOwnerNonce: 'ordinary-owner' });
  const liveQueued = await create({ runnerPid: process.pid, leaseOwnerNonce: 'live-owner' });
  const missingPid = await create({ runnerPid: undefined, leaseOwnerNonce: 'missing-pid-owner' });
  const cappedQueued = await create({ cappedFinishRecovery: 'queued', leaseOwnerNonce: 'capped-owner' });
  const acquires = [];
  const releases = [];
  const runs = [];
  const m = new JobManager({
    store,
    worker: {
      run: async (job, api) => {
        runs.push({ id: job.id, state: job.budgetFinishRecovery, defects: api.defects });
        assert.equal(job.id, restart.id);
        assert.equal(job.budgetFinishRecovery, 'queued');
        await api.progress({ action: 'provider_budget_finish_recover', budgetFinishRecovery: 'consumed' });
        return { status: 'DONE', summary: 'finished after restart' };
      },
    },
    runner: { verify: async () => ({ verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    snapshots: { create: async () => gitId, diff: async () => '' },
    leases: {
      acquire: async (id, paths, options) => acquires.push({ id, paths, ...options }),
      release: async (id, options) => (releases.push({ id, ...options }), true),
    },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  assert.equal(await m.recover(), 4);
  const done = await m.wait(restart.id, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'DONE_UNVERIFIED');
  assert.deepEqual(runs, [{ id: restart.id, state: 'queued', defects: undefined }]);
  assert.equal((await store.get(restart.id)).budgetFinishRecovery, 'consumed');
  assert.equal(acquires.length, 1);
  assert.equal(acquires[0].id, restart.id);
  assert.deepEqual(acquires[0].paths, ['src/**']);
  assert.notEqual(acquires[0].ownerNonce, 'dead-owner');
  assert.equal((await store.get(ordinaryQueued.id)).status, 'FAILED', 'ordinary queued jobs retain generic crash recovery, never relaunch');
  assert.equal((await store.get(liveQueued.id)).status, 'RUNNING', 'a live PID remains authoritative');
  assert.equal((await store.get(missingPid.id)).status, 'FAILED', 'a missing owner PID must not authorize budget recovery');
  assert.equal((await store.get(cappedQueued.id)).status, 'FAILED', 'a capped recovery lifecycle must not authorize budget recovery');

  const loser = await create({ leaseOwnerNonce: 'cas-loser-owner' });
  let cleanupCalls = 0;
  const loserAcquires = [];
  const loserReleases = [];
  const originalConditionalUpdate = store.updateOperationalIf.bind(store);
  store.updateOperationalIf = async (id, expected, changes) => {
    if (id === loser.id && changes.handoffState === 'BUDGET_FINISH_RECOVERY') return null;
    return originalConditionalUpdate(id, expected, changes);
  };
  const loserManager = new JobManager({
    store,
    worker: { run: async () => assert.fail('a CAS loser must not launch') },
    snapshots: { create: async () => gitId, diff: async () => '' },
    leases: {
      acquire: async (id, paths, options) => loserAcquires.push({ id, paths, ...options }),
      release: async (id, options) => (loserReleases.push({ id, ...options }), true),
    },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  loserManager.cleanupWorkspace = async () => {
    cleanupCalls += 1;
    return true;
  };
  assert.equal(await loserManager.recover(), 0);
  assert.equal(loserAcquires.length, 1);
  assert.equal(loserReleases.length, 1);
  assert.equal(loserReleases[0].ownerNonce, loserAcquires[0].ownerNonce, 'only the fresh failed-claim lease is released');
  assert.notEqual(loserReleases[0].ownerNonce, 'cas-loser-owner');
  assert.equal(cleanupCalls, 0);
  assert.equal((await store.get(loser.id)).budgetFinishRecovery, 'queued');
});
test('recovery never relaunches a consumed budget-finish lifecycle', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-recover-consumed-budget-finish-`);
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'do not replay a consumed finish',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    status: 'RUNNING',
    handoffState: 'RUNNING',
    runnerPid: 999999999,
    runnerHeartbeatAt: new Date(0).toISOString(),
    leaseOwnerNonce: 'consumed-owner',
    budgetFinishRecovery: 'consumed',
  });
  let runs = 0;
  const m = new JobManager({
    store,
    worker: { run: async () => (runs++, { status: 'DONE' }) },
    snapshots: { create: async () => gitId, diff: async () => '' },
    leases: { release: async () => true },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  assert.equal(await m.recover(), 1);
  assert.equal(runs, 0);
  assert.equal((await store.get(job.id)).status, 'FAILED');
});
test('recovery cannot overwrite a child handoff or clean after a stale release loses ownership', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-recovery-handoff-race-`);
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'recover handoff race',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    status: 'RUNNING',
    handoffState: 'PARENT_QUEUED',
    runnerPid: 999999999,
    runnerHeartbeatAt: new Date(0).toISOString(),
    leaseOwnerNonce: 'parent-owner',
  });
  let cleanups = 0;
  const m = new JobManager({
    store,
    snapshots: { create: async () => nextGitId, diff: async () => '' },
    leases: {
      // Deterministically model a child transfer which wins after recovery's
      // stale-heartbeat decision and FINALIZING CAS, but before old-nonce
      // release. Recovery must preserve the child's durable tuple and leave
      // its workspace alone.
      release: async (id, { ownerNonce }) => {
        assert.equal(ownerNonce, 'parent-owner');
        await store.update(id, {
          status: 'QUEUED',
          handoffState: 'CHILD_ASSIGNED',
          leaseOwnerNonce: 'child-owner',
          runnerPid: process.pid,
          runnerHeartbeatAt: new Date().toISOString(),
        });
        throw new Error('lease ownership changed');
      },
      list: async () => [{ jobId: job.id, ownerNonce: 'child-owner' }],
    },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  m.cleanupWorkspace = async () => {
    cleanups += 1;
    return true;
  };
  assert.equal(await m.recover(), 0);
  const child = await store.get(job.id);
  assert.equal(child.status, 'QUEUED');
  assert.equal(child.handoffState, 'CHILD_ASSIGNED');
  assert.equal(child.leaseOwnerNonce, 'child-owner');
  assert.equal(cleanups, 0);
});
test('a delayed detached resume cannot resurrect a lifecycle recovery already finalized', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-resume-recovery-claim-`);
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'resume claim race',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    status: 'QUEUED',
    handoffState: 'CHILD_ASSIGNED',
    runnerPid: process.pid,
    runnerHeartbeatAt: new Date(0).toISOString(),
    leaseOwnerNonce: 'child-owner',
  });
  const event = store.event.bind(store);
  let releaseClaim;
  const workerClaimed = new Promise((resolve) => {
    releaseClaim = resolve;
  });
  let claimEntered;
  const enteredClaim = new Promise((resolve) => {
    claimEntered = resolve;
  });
  store.event = async (id, entry) => {
    if (entry?.type === 'worker-claimed') {
      claimEntered();
      await workerClaimed;
    }
    return event(id, entry);
  };
  let runs = 0;
  const leases = { transfer: async () => {}, release: async () => true };
  const config = { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } };
  const child = new JobManager({ store, leases, worker: { run: async () => ({ runs: ++runs, status: 'DONE' }) }, config });
  const resuming = child.resume(job.id);
  await enteredClaim;
  await store.update(job.id, { status: 'FINALIZING', finalStatus: 'FAILED', error: 'recovery won ownership' });
  await store.update(job.id, { status: 'FAILED' });
  assert.equal((await store.get(job.id)).status, 'FAILED');
  releaseClaim();
  const resumed = await resuming;
  const launch = child.running.get(job.id);
  if (launch) await launch;
  assert.equal(resumed.status, 'FAILED');
  assert.equal((await store.get(job.id)).status, 'FAILED');
  assert.equal(runs, 0, 'a lost launch claim must not reach the worker');
  assert.equal(child.running.has(job.id), false);
  assert.equal(child.controllers.has(job.id), false);
});
test('recovery leaves a stale-heartbeat live detached child alone and the child resumes normally', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-resume-live-child-`);
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'live detached child',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    status: 'QUEUED',
    handoffState: 'CHILD_ASSIGNED',
    runnerPid: process.pid,
    runnerHeartbeatAt: new Date(0).toISOString(),
    leaseOwnerNonce: 'live-child-owner',
  });
  const event = store.event.bind(store);
  let releaseClaim;
  const workerClaimed = new Promise((resolve) => {
    releaseClaim = resolve;
  });
  let claimEntered;
  const enteredClaim = new Promise((resolve) => {
    claimEntered = resolve;
  });
  store.event = async (id, entry) => {
    if (entry?.type === 'worker-claimed') {
      claimEntered();
      await workerClaimed;
    }
    return event(id, entry);
  };
  let runs = 0,
    cleanups = 0;
  const config = { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } };
  const leases = { transfer: async () => {}, release: async () => true };
  const child = new JobManager({
    store,
    leases,
    worker: { run: async () => ({ status: 'FAILED', error: `run ${++runs}` }) },
    config,
  });
  child.cleanupWorkspace = async () => {
    cleanups += 1;
    return true;
  };
  const resuming = child.resume(job.id);
  await enteredClaim;
  const recovery = new JobManager({ store, leases, config });
  recovery.cleanupWorkspace = async () => {
    cleanups += 1;
    return true;
  };
  assert.equal(await recovery.recover(), 0, 'a live PID remains authoritative despite its old heartbeat');
  assert.equal(cleanups, 0);
  releaseClaim();
  await resuming;
  const result = await child.wait(job.id, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(result.status, 'FAILED');
  assert.equal(runs, 1);
});
test('recovery does not clean a terminal record while a different lease owner remains live', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-recovery-terminal-owner-`);
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'terminal ownership race',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    status: 'FAILED',
    handoffState: 'CHILD_ASSIGNED',
    runnerPid: process.pid,
    runnerHeartbeatAt: new Date().toISOString(),
    leaseOwnerNonce: 'stale-owner',
  });
  let cleanups = 0;
  const m = new JobManager({
    store,
    leases: {
      release: async (_id, { ownerNonce }) => {
        assert.equal(ownerNonce, 'stale-owner');
        throw new Error('lease ownership changed');
      },
      list: async () => [{ jobId: job.id, ownerNonce: 'live-child-owner' }],
    },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  m.cleanupWorkspace = async () => {
    cleanups += 1;
    return true;
  };
  assert.equal(await m.recover(), 0);
  assert.equal((await store.get(job.id)).status, 'FAILED');
  assert.equal(cleanups, 0);
});
test('terminal cleanup retries under a live server only after proving its lease is absent', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-recovery-live-terminal-cleanup-`);
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'live terminal cleanup',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    workspacePath: '/private/tmp/offload-recovery-live-terminal-cleanup/workspace',
    workspaceBaseline: gitId,
    workspaceSeed: gitId,
    primaryIndexBefore: gitId,
    status: 'FAILED',
    finalStatus: 'REPAIR_QUEUED',
    runnerPid: process.pid,
    runnerHeartbeatAt: new Date(0).toISOString(),
    leaseOwnerNonce: 'former-owner',
  });
  let hasLease = true,
    releases = 0,
    cleanups = 0;
  const m = new JobManager({
    store,
    leases: {
      release: async () => {
        releases += 1;
        throw new Error('live owners must not be released by recovery');
      },
      list: async () => (hasLease ? [{ jobId: job.id, ownerNonce: 'former-owner' }] : []),
    },
    config: {
      repoPath: process.cwd(),
      git: { branch: async () => 'main', head: async () => gitId },
      isolation: { create: async () => {}, open: async () => {} },
    },
  });
  m.cleanupWorkspace = async () => {
    cleanups += 1;
    return true;
  };
  assert.equal(await m.recover(), 0);
  assert.equal(cleanups, 0);
  hasLease = false;
  assert.equal(await m.recover(), 1);
  assert.equal(cleanups, 1);
  assert.equal(releases, 0, 'live terminal retry uses only its no-lease proof');
  assert.equal((await store.get(job.id)).finalStatus, 'FAILED', 'a stale nonterminal finalStatus cannot strand the cleanup reservation');
});
test('terminal recovery reservation cannot clean a manual repair workspace published at its CAS boundary', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-terminal-recovery-repair-race-`);
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'terminal recovery repair race',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    workspacePath: '/private/tmp/offload-terminal-recovery-repair-race/old/workspace',
    workspaceBaseline: gitId,
    workspaceSeed: gitId,
    workspaceAfter: nextGitId,
    primaryIndexBefore: gitId,
    status: 'FAILED',
    runnerPid: process.pid,
    runnerHeartbeatAt: new Date(0).toISOString(),
    leaseOwnerNonce: 'former-owner',
  });
  let created = 0,
    recoveryCleanups = 0,
    repairCleanups = 0;
  const config = {
    repoPath: process.cwd(),
    git: { branch: async () => 'main', head: async () => gitId },
    isolation: {
      create: async () => ({ path: `/private/tmp/offload-terminal-recovery-repair-race/${++created}/workspace`, cleanup: async () => {} }),
      open: async () => {},
    },
  };
  const leases = { acquire: async () => {}, release: async () => true, list: async () => [] };
  const repair = new JobManager({ store, leases, config });
  repair.cleanupWorkspace = async () => {
    repairCleanups += 1;
    return true;
  };
  const recovery = new JobManager({ store, leases, config });
  recovery.cleanupWorkspace = async () => {
    recoveryCleanups += 1;
    return true;
  };
  const updateOperationalIf = store.updateOperationalIf.bind(store);
  let injected = false;
  store.updateOperationalIf = async (id, expected, changes) => {
    if (!injected && changes.status === 'FINALIZING') {
      injected = true;
      await repair.repair(id, ['continue'], { launch: false });
    }
    return updateOperationalIf(id, expected, changes);
  };
  assert.equal(await recovery.recover(), 0);
  const queued = await store.get(job.id);
  assert.equal(queued.status, 'QUEUED');
  assert.equal(queued.handoffState, 'PARENT_QUEUED');
  assert.equal(repairCleanups, 1);
  assert.equal(recoveryCleanups, 0, 'the failed terminal reservation must not clean the repair replacement');
  assert.equal(created, 1);
});
test('revert-journal recovery also leaves a newly assigned child workspace untouched', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-recovery-revert-owner-`);
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'revert ownership race',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    workspacePath: '/private/tmp/offload-recovery-revert-owner/workspace',
    workspaceBaseline: gitId,
    workspaceSeed: gitId,
    primaryIndexBefore: gitId,
    workspaceAfter: nextGitId,
    status: 'FAILED',
    handoffState: 'PARENT_QUEUED',
    runnerPid: 999999999,
    runnerHeartbeatAt: new Date(0).toISOString(),
    leaseOwnerNonce: 'parent-owner',
    revertIntent: true,
    revertPaths: ['src/a.mjs'],
    revertExpectedTree: nextGitId,
  });
  let cleanups = 0;
  const m = new JobManager({
    store,
    leases: {
      release: async (id) => {
        await store.update(id, {
          status: 'QUEUED',
          handoffState: 'CHILD_ASSIGNED',
          leaseOwnerNonce: 'child-owner',
          runnerPid: process.pid,
          runnerHeartbeatAt: new Date().toISOString(),
        });
        throw new Error('lease ownership changed');
      },
      list: async () => [{ jobId: job.id, ownerNonce: 'child-owner' }],
    },
    config: {
      repoPath: process.cwd(),
      git: { branch: async () => 'main', head: async () => gitId },
      isolation: { create: async () => {}, open: async () => {} },
    },
  });
  m.cleanupWorkspace = async () => {
    cleanups += 1;
    return true;
  };
  assert.equal(await m.recover(), 0);
  const child = await store.get(job.id);
  assert.equal(child.status, 'QUEUED');
  assert.equal(child.handoffState, 'CHILD_ASSIGNED');
  assert.equal(cleanups, 0);
});
test('revert-journal recovery reserves the terminal record before cleanup so repair cannot replace its workspace', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-recovery-revert-repair-race-`);
  const store = new JobStore({ gitDir });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'revert cleanup reservation',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    workspacePath: '/private/tmp/offload-recovery-revert-repair-race/old/workspace',
    workspaceBaseline: gitId,
    workspaceSeed: gitId,
    primaryIndexBefore: gitId,
    workspaceAfter: nextGitId,
    status: 'FAILED',
    handoffState: 'PARENT_QUEUED',
    runnerPid: 999999999,
    runnerHeartbeatAt: new Date(0).toISOString(),
    leaseOwnerNonce: 'dead-owner',
    revertIntent: true,
    revertPaths: ['src/a.mjs'],
    revertExpectedTree: nextGitId,
  });
  let recoveryCleanups = 0,
    repairCleanups = 0;
  const config = {
    repoPath: process.cwd(),
    git: { branch: async () => 'main', head: async () => gitId },
    isolation: {
      create: async () => ({ path: '/private/tmp/offload-recovery-revert-repair-race/replacement/workspace', cleanup: async () => {} }),
      open: async () => {},
    },
  };
  const leases = { acquire: async () => {}, release: async () => true, list: async () => [] };
  const repair = new JobManager({ store, leases, config });
  repair.cleanupWorkspace = async () => {
    repairCleanups += 1;
    return true;
  };
  const recovery = new JobManager({ store, leases, config });
  recovery.cleanupWorkspace = async () => {
    // This is after recovery's exact lease release, immediately before its
    // destructive cleanup. A pre-reservation implementation let repair win
    // here and then cleaned repair's replacement workspace.
    await assert.rejects(() => repair.repair(job.id, ['continue'], { launch: false }), /job is still running/);
    recoveryCleanups += 1;
    return true;
  };
  assert.equal(await recovery.recover(), 1);
  const settled = await store.get(job.id);
  assert.equal(settled.status, 'FAILED');
  assert.equal(settled.revertIntent, false);
  assert.equal(recoveryCleanups, 1);
  assert.equal(repairCleanups, 0, 'repair must not clean or replace while recovery owns the terminal reservation');
});
test('recovery uses injected time and authoritative snapshot file names', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-recover-clock-`);
  const now = new Date(1_000);
  const store = new JobStore({ gitDir, now: () => now });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'recover',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    status: 'RUNNING',
    // A live owner in another process (this process's own pid with no task
    // running here is an orphan, which recovery does take).
    runnerPid: process.ppid,
    runnerHeartbeatAt: now.toISOString(),
  });
  const m = new JobManager({
    store,
    now: () => now,
    snapshots: {
      create: async () => nextGitId,
      diff: async () => 'diff --git a/quoted b/incorrect\n',
      files: async () => [{ path: 'src/odd\nname.mjs', status: 'A' }],
    },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  assert.equal(await m.recover(), 0, 'a live current heartbeat must not be measured against wall-clock time');
  now.setTime(200_000);
  assert.equal(await m.recover(), 0, 'a suspended live PID must not be recovered solely because its heartbeat is old');
  await store.update(job.id, { runnerPid: 99999999 });
  assert.equal(await m.recover(), 1);
  const recovered = await store.get(job.id);
  assert.deepEqual(recovered.allFiles, [{ path: 'src/odd\nname.mjs', status: 'A' }]);
  assert.deepEqual(recovered.revertFiles, []);
});
test('scope attribution retains owned changes and exempts a live disjoint lease', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-scope-`);
  const patch =
    'diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\ndiff --git a/test/b.mjs b/test/b.mjs\n--- a/test/b.mjs\n+++ b/test/b.mjs\ndiff --git a/rogue.mjs b/rogue.mjs\n--- a/rogue.mjs\n+++ b/rogue.mjs\n';
  const m = new JobManager({
    store: new JobStore({ gitDir }),
    worker: { run: async () => ({ status: 'DONE' }) },
    runner: { verify: async () => ({ command: 'true', verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    snapshots: { create: async () => gitId, diff: async () => patch },
    leases: { acquire: async () => {}, release: async () => {}, list: async () => [{ jobId: 'other', ownedPaths: ['test/**'] }] },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const started = await m.start({ task: 'x', ownedPaths: ['src/**'], repoPath: process.cwd(), testCommand: 'true' });
  await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  const job = await m.store.get(started.jobId);
  assert.deepEqual(
    job.files.map((x) => x.path),
    ['src/a.mjs'],
  );
  assert.deepEqual(job.scopeViolations, ['rogue.mjs']);
});
test('review diffs retain outside-scope changes while revert artifacts never do', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-revert-artifact-`);
  const review =
    'diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\ndiff --git a/rogue.mjs b/rogue.mjs\n--- a/rogue.mjs\n+++ b/rogue.mjs\n';
  const owned = 'diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\n';
  let applied = 0;
  const m = new JobManager({
    store: new JobStore({ gitDir }),
    worker: { run: async () => ({ status: 'DONE' }) },
    runner: { verify: async () => ({ command: 'true', verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    snapshots: {
      create: async () => gitId,
      files: async () => [
        { path: 'src/a.mjs', status: 'M' },
        { path: 'rogue.mjs', status: 'M' },
      ],
      diff: async (_repo, _before, _after, options) => (options ? owned : review),
    },
    leases: { acquire: async () => {}, release: async () => {}, list: async () => [] },
    config: {
      repoPath: process.cwd(),
      git: { branch: async () => 'main', head: async () => gitId },
      applyPatch: async () => {
        applied += 1;
      },
    },
  });
  const started = await m.start({ task: 'scope split', ownedPaths: ['src/**'], repoPath: process.cwd(), testCommand: 'true' });
  assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'FAILED');
  const job = await m.store.get(started.jobId);
  assert.deepEqual(job.revertFiles, ['src/a.mjs']);
  assert.match(await m.store.readArtifact(started.jobId, 'patch.diff'), /rogue\.mjs/);
  assert.doesNotMatch(await m.store.readArtifact(started.jobId, 'revert.diff'), /rogue\.mjs/);
  await assert.rejects(() => m.revert(started.jobId), /scope violations/);
  await assert.rejects(() => m.revert(started.jobId, { apply: true }), /scope violations/);
  assert.equal(applied, 0);
});
test('scope attribution retains a disjoint peer that was queued first but began during this job', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-scope-queued-peer-`);
  let finish;
  const workerDone = new Promise((resolve) => {
    finish = resolve;
  });
  const store = new JobStore({ gitDir });
  const peer = await store.create({
    repoPath: process.cwd(),
    task: 'peer',
    ownedPaths: ['test/**'],
    branch: 'main',
    head: gitId,
    status: 'DONE_VERIFIED',
  });
  await pause(2);
  const patch =
    'diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\ndiff --git a/test/b.mjs b/test/b.mjs\n--- a/test/b.mjs\n+++ b/test/b.mjs\n';
  const m = new JobManager({
    store,
    worker: {
      run: async () => {
        await workerDone;
        return { status: 'DONE' };
      },
    },
    runner: { verify: async () => ({ command: 'true', verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    snapshots: { create: async () => gitId, diff: async () => patch },
    leases: { acquire: async () => {}, release: async () => {}, list: async () => [] },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const started = await m.start({ task: 'main', ownedPaths: ['src/**'], repoPath: process.cwd(), testCommand: 'true' });
  await pause(2);
  await store.update(peer.id, { startedAt: new Date().toISOString() });
  finish();
  assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_VERIFIED');
  const job = await store.get(started.jobId);
  assert.deepEqual(
    job.files.map((file) => file.path),
    ['src/a.mjs'],
  );
  assert.deepEqual(job.scopeViolations, []);
  assert.deepEqual(job.revertFiles, ['src/a.mjs']);
});
test('scope attribution retains a peer live at the baseline snapshot that releases before a later scan', async () => {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-scope-live-peer-`);
  let finish,
    peerLive = true;
  const workerDone = new Promise((resolve) => {
    finish = resolve;
  });
  const store = new JobStore({ gitDir });
  const peer = await store.create({
    repoPath: process.cwd(),
    task: 'peer',
    ownedPaths: ['test/**'],
    branch: 'main',
    head: gitId,
    status: 'DONE_VERIFIED',
  });
  await store.update(peer.id, { startedAt: new Date(Date.now() - 1_000).toISOString() });
  const patch =
    'diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\ndiff --git a/test/b.mjs b/test/b.mjs\n--- a/test/b.mjs\n+++ b/test/b.mjs\n';
  const m = new JobManager({
    store,
    worker: {
      run: async () => {
        await workerDone;
        return { status: 'DONE' };
      },
    },
    runner: { verify: async () => ({ command: 'true', verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    snapshots: {
      create: async () => {
        peerLive = false;
        return gitId;
      },
      diff: async () => patch,
    },
    leases: {
      acquire: async () => {},
      release: async () => {},
      list: async () => (peerLive ? [{ jobId: peer.id, ownedPaths: ['test/**'] }] : []),
    },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const started = await m.start({ task: 'main', ownedPaths: ['src/**'], repoPath: process.cwd(), testCommand: 'true' });
  finish();
  assert.equal((await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_VERIFIED');
  const job = await store.get(started.jobId);
  assert.deepEqual(job.concurrentScopes, ['test/**']);
  assert.deepEqual(job.scopeViolations, []);
  assert.deepEqual(job.revertFiles, ['src/a.mjs']);
});

test('direct JobManager starts cannot bypass tsx CLI preflight', async () => {
  const m = new JobManager({ store: { create: async () => assert.fail('must not create a job') } });
  await assert.rejects(
    () => m.start({ task: 'x', ownedPaths: ['src/**'], testCommand: 'npx tsx check.ts' }),
    (error) => error.code === 'E_VERIFIER_TSX_CLI' && error.message.includes('node --import tsx'),
  );
});

test('direct JobManager starts refuse a tsx CLI in a chained testCommand segment', async () => {
  const m = new JobManager({ store: { create: async () => assert.fail('must not create a job') } });
  await assert.rejects(
    () => m.start({ task: 'x', ownedPaths: ['src/**'], testCommand: 'npx tsc --noEmit && npx tsx --test tests/a.test.ts' }),
    (error) => error.code === 'E_VERIFIER_TSX_CLI' && error.message.includes('node --import tsx'),
  );
});

test('start echoes persisted static verifier warnings before the worker is launched', async (t) => {
  const repo = makeRepo();
  t.after(() => cleanup(repo));
  write(join(repo, 'test/probe.mjs'), "import '../src/identity.mjs';\nconst dir = '/tmp/test';");
  write(join(repo, 'src/identity.mjs'), "import { execFile } from 'node:child_process'; execFile('ps', ['-p', '1']);");
  let calls = 0;
  const m = await manager({
    run: async () => {
      calls++;
      return {};
    },
  });
  m.repoPath = await realpath(repo);
  const result = await m.start(
    { repoPath: repo, task: 'test preflight', ownedPaths: ['src/**'], testCommand: 'node --test test/probe.mjs' },
    { launch: false },
  );
  assert.equal(calls, 0);
  assert.equal(result.verifierPreflight.status, 'warning');
  assert.equal(result.verifierPreflight.scannedFiles, 2);
  // The start echo is compact; the stored record keeps every list.
  assert.equal(result.verifierPreflight.counts.warnings, 3);
  assert.equal(result.verifierPreflight.findings.length, 3);
  const stored = (await m.store.get(result.jobId)).verifierPreflight;
  assert.equal(stored.warnings.length, 3);
  assert.deepEqual((await m.job(result.jobId, { detail: 'full' })).verifierPreflight, stored);
  const report = (await m.job(result.jobId)).report;
  assert.match(report, /verifier warning:.*TMPDIR/);
  assert.match(report, /verifier warning:.*spawn EPERM/);
  assert.match(report, /process identity inspection/);
});

test('budget recovery and redacted turn-cap continuations reject before changing caps, rounds or launching', async () => {
  for (const state of [
    { budgetFinishRecovery: 'queued' },
    { budgetFinishRecovery: 'consumed' },
    { cappedFinishRecovery: 'consumed' },
    { transcriptReplayable: false },
  ]) {
    let runs = 0;
    const m = await manager({
      run: async () => {
        runs++;
        return {};
      },
    });
    const start = await m.start({ task: 'stop safely', ownedPaths: ['src/**'], budget: { maxTurns: 80, maxUsd: 15 } }, { launch: false });
    await m.store.update(start.jobId, {
      status: 'BUDGET',
      turns: 80,
      costUsd: 14.27,
      files: [{ path: 'src/a.mjs', status: 'M' }],
      budgetStop: { cap: 'reservation', turns: 80, maxTurns: 80, costUsd: 14.27, maxUsd: 15 },
      ...state,
    });
    const before = await m.store.get(start.jobId);
    const shown = await m.job(start.jobId);
    assert.equal(shown.continuation.resumable, false);
    assert.match(shown.report, /continuation: BLOCKED.*Raising caps cannot fix/);
    assert.doesNotMatch(shown.report, /next:.*continue|continue with extraUsd/);
    await assert.rejects(() => m.continue(start.jobId, { extraTurns: 30, extraUsd: 5 }), /recovery|reasoning is unavailable/);
    assert.deepEqual(await m.store.get(start.jobId), before);
    assert.equal(runs, 0);
  }
});

test('worker cache writes survive durable accounting and appear in public hit-rate diagnostics', async () => {
  const m = await manager({
    run: async (_job, api) => {
      const usage = { inputTokens: 10000, cacheHitTokens: 8000, cacheMissTokens: 2000, cacheWriteTokens: 1500, outputTokens: 10 };
      await api.progress({ turn: 1, usage, costUsd: 0.012 });
      return { status: 'BUDGET', turns: 1, usage, costUsd: 0.012 };
    },
  });
  const start = await m.start({ task: 'cache diagnostics', ownedPaths: ['src/**'] });
  const done = await m.wait(start.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.deepEqual(done.promptCache, { inputTokens: 10000, cacheHitTokens: 8000, cacheWriteTokens: 1500, hitRate: 0.8 });
  assert.equal((await m.store.get(start.jobId)).usage.cacheWriteTokens, 1500);
  assert.match(done.report, /prompt cache: 80\.0%/);
});

test('a budget outlook reaches progress, the job and the report, and a later ok outlook clears it', async () => {
  const outlook = { level: 'watch', turnsLeft: 9, avgTurnUsd: 0.2, remainingUsd: 2.5, requiredUsd: 0.7, recentCacheHitRate: 0.2 };
  const steps = [];
  const release = () => steps.shift()?.();
  const m = await manager({
    run: async (_job, api) => {
      await api.progress({ turn: 1, budgetOutlook: outlook });
      await new Promise((resolve) => steps.push(resolve));
      await api.progress({ turn: 2, budgetOutlook: { ...outlook, level: 'ok' } });
      await new Promise((resolve) => steps.push(resolve));
      await api.progress({ turn: 3, budgetOutlook: { level: 'panic' } });
      const usage = { inputTokens: 100, cacheHitTokens: 0, cacheMissTokens: 100, outputTokens: 10 };
      await api.progress({ turn: 4, usage, costUsd: 0.5, budgetOutlook: outlook });
      return { status: 'BUDGET', turns: 4, usage, costUsd: 0.5 };
    },
  });
  const start = await m.start({ task: 'outlook', ownedPaths: ['src/**'] });
  const until = async (check) => {
    for (let i = 0; i < 400; i++) {
      const job = await m.store.get(start.jobId);
      if (check(job)) return job;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail('progress did not arrive');
  };
  await until((job) => job.budgetOutlook?.level === 'watch' && steps.length === 1);
  const running = await m.wait(start.jobId, { timeoutSec: 0 });
  assert.deepEqual(running.progress.budgetWarning, outlook);
  const report = (await m.job(start.jobId)).report;
  assert.match(report, /budget warning \(watch\): on course for the reservation stop in about 9 request\(s\)/);
  assert.match(report, /recent prompt cache hit rate 20\.0%/);
  release();
  const cleared = await until((job) => job.turns === 2 && steps.length === 1);
  assert.equal(cleared.budgetOutlook, undefined);
  release();
  const done = await m.wait(start.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'BUDGET', done.error);
  assert.equal(done.budgetWarning, undefined, 'a stopped job is past the prediction');
  assert.doesNotMatch(done.report, /budget warning/);
});

test('the first output-cap diagnostic of a round is persisted, offset by prior turns, shown while running, and cleared by the next round', async () => {
  const cap = { turn: 2, tool: 'write_file', chars: 45000, steer: 'write-in-parts' };
  const steps = [];
  const release = () => steps.shift()?.();
  const m = await manager({
    run: async (job, api) => {
      if ((job.rounds || 0) === 0) {
        await api.progress({ turn: 1, outputCap: { turn: 1, steer: 'continue' } });
        await api.progress({ turn: 2 });
        return { status: 'BUDGET', turns: 3 };
      }
      await api.progress({ turn: 1, outputCap: { turn: 'bad', steer: 'continue' } });
      await api.progress({ turn: 1, outputCap: { turn: 1, steer: 'write-in-parts' } }); // a write steer without its call is malformed
      await api.progress({ turn: 2, outputCap: cap });
      await api.progress({ turn: 2, outputCap: { turn: 2, steer: 'continue' } });
      await new Promise((resolve) => steps.push(resolve));
      return { status: 'BUDGET', turns: 5 };
    },
  });
  const start = await m.start({ task: 'cap', ownedPaths: ['src/**'], budget: { maxTurns: 10, maxUsd: 5 } });
  const first = await m.wait(start.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(first.status, 'BUDGET', first.error);
  assert.deepEqual(first.outputCap, {
    turn: 1,
    steer: 'continue',
    recovered: true,
    advice: 'Turn 1 hit the provider output cap before any tool call ran. The worker was given one continuation.',
  });
  assert.match(first.report, /^output cap: Turn 1 hit the provider output cap before any tool call ran\./m);
  await m.store.update(start.jobId, { turns: 3, files: [{ path: 'src/a.mjs', status: 'M' }] });
  await m.continue(start.jobId, { extraTurns: 5, extraUsd: 1 });
  const until = async (check) => {
    for (let i = 0; i < 400; i++) {
      const job = await m.store.get(start.jobId);
      if (check(job)) return job;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail('progress did not arrive');
  };
  // Two round-two events are malformed and one is a later cap; the first valid one is kept, offset by the 3 earlier turns.
  const stored = await until((job) => job.rounds === 1 && job.outputCap?.turn === 5 && steps.length === 1);
  assert.deepEqual(
    stored.outputCap,
    { ...cap, turn: 5, recovered: true },
    'the later valid cap and the malformed ones did not replace or precede it',
  );
  const running = await m.wait(start.jobId, { timeoutSec: 0 });
  assert.equal(running.status, 'REPAIRING', 'a continued round is active while it runs');
  assert.deepEqual(running.progress.outputCap, {
    turn: 5,
    tool: 'write_file',
    chars: 45000,
    steer: 'write-in-parts',
    recovered: true,
    advice:
      'Turn 5 hit the provider output cap inside a write_file call of about 44 KB, which was not run. The worker was told to write that file in parts (a small first part, then write_file append chunks of at most about 6 KB). A second cap fails the round with output-cap; if it does, continue or rebrief asking for large files to be built incrementally rather than retrying the same brief.',
  });
  assert.match(
    running.progress.outputCap.advice,
    /^Turn 5 hit the provider output cap inside a write_file call of about 44 KB, which was not run\./,
  );
  const shown = await m.job(start.jobId);
  assert.deepEqual(shown.outputCap, running.progress.outputCap);
  assert.match(shown.report, /^output cap: Turn 5 hit the provider output cap inside a write_file call of about 44 KB/m);
  release();
  const done = await m.wait(start.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'BUDGET', done.error);
});

test('a finished job shows the output-cap advice in the past tense, without predicting a second cap', async () => {
  const cap = { turn: 3, tool: 'write_file', chars: 45000, steer: 'write-in-parts', recovered: true };
  const what = 'Turn 3 hit the provider output cap inside a write_file call of about 44 KB, which was not run.';
  const told =
    ' The worker was told to write that file in parts (a small first part, then write_file append chunks of at most about 6 KB).';
  const rebrief =
    ' Continue or rebrief asking for large files to be built incrementally (a small first write_file, then append parts of at most about 6 KB) rather than retrying the same brief.';
  const cases = [
    { status: 'DONE', advice: `${what}${told}` },
    {
      status: 'FAILED',
      advice: `${what}${told}${rebrief}`,
      extra: { failureKind: 'output-cap', error: 'Worker exhausted output-cap recovery' },
    },
    {
      status: 'FAILED',
      recovered: false,
      advice: `${what} No recovery turn was available, so the round stopped there.${rebrief}`,
      extra: { failureKind: 'output-cap' },
    },
  ];
  for (const { status, advice, extra, recovered } of cases) {
    const m = await manager({ run: async () => assert.fail('this test queues without launching') });
    const started = await m.start({ task: 'cap', ownedPaths: ['src/**'], budget: { maxTurns: 10, maxUsd: 1 } }, { launch: false });
    await m.store.update(started.jobId, {
      status,
      turns: 3,
      outputCap: { ...cap, ...(recovered === false ? { recovered } : {}) },
      ...extra,
    });
    const shown = await m.job(started.jobId);
    assert.equal(shown.outputCap.advice, advice, status);
    assert.equal(shown.outputCap.recovered, recovered ?? true);
    assert.match(shown.report, new RegExp(`^output cap: ${advice.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    if (status === 'DONE') assert.doesNotMatch(shown.report, /rebrief/i);
    assert.doesNotMatch(shown.report, /A second cap fails the round/);
  }
});

test('continuation events preserve the terminal status that requested the next round', async () => {
  for (const status of ['BUDGET', 'TIMEOUT', 'FAILED']) {
    const m = await manager({ run: async () => assert.fail('this test queues without launching') });
    const started = await m.start({ task: 'continue', ownedPaths: ['src/**'], budget: { maxTurns: 10, maxUsd: 1 } }, { launch: false });
    await m.store.update(started.jobId, {
      status,
      files: [{ path: 'src/a.js' }],
      turns: 1,
      costUsd: 0.01,
      ...(status === 'FAILED' ? { failureKind: 'no-finish', error: 'Worker ended without mandatory finish call' } : {}),
    });
    const next = await m.continue(started.jobId, { extraTurns: 1, launch: false });
    assert.equal(next.status, 'QUEUED');
    const events = (await m.store.readArtifact(started.jobId, 'events.jsonl'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(events.findLast((event) => event.type === 'continuation').fromStatus, status);
  }
});

test('continuation note limits accept 3600 characters and reject 3601 before dispatch', async () => {
  const m = new JobManager({ store: {} });
  let dispatched;
  m.repair = async (_id, defects) => {
    dispatched = defects;
    return {};
  };
  await m.continue('job', { note: 'n'.repeat(3600) });
  assert.equal(dispatched[1].length, 3600 + "Primary's note: ".length);
  dispatched = undefined;
  await assert.rejects(() => m.continue('job', { note: 'n'.repeat(3601) }), /up to 3600 characters/);
  assert.equal(dispatched, undefined);
  for (const name of ['offload_economy', 'offload_premium']) {
    const skill = await readFile(new URL(`../../plugins/offload/skills/${name}/SKILL.md`, import.meta.url), 'utf8');
    assert.match(skill, /offload_continue\.note.*3,600 characters/);
    assert.match(skill, /maxLength: 3600/);
  }
});

test('wait blocks for unchanged RUNNING jobs, returns progress, and supports cancellation', async () => {
  let job = { id: 'long-poll', status: 'RUNNING', turns: 1, costUsd: 0, recentActions: [] };
  const m = new JobManager({ store: { get: async () => structuredClone(job) } });
  await m.wait(job.id, { timeoutSec: 0 });
  for (let i = 0; i < 2; i++) {
    const started = performance.now();
    const result = await m.wait(job.id, { timeoutSec: 0.3 });
    assert.equal(result.unchanged, true);
    assert.ok(performance.now() - started >= 280, 'unchanged must not bypass the wait');
  }
  const timer = setTimeout(() => {
    job = { ...job, turns: 2 };
  }, 120);
  try {
    const started = performance.now();
    const result = await m.wait(job.id, { timeoutSec: 0.3 });
    assert.equal(result.progress.turns, 2);
    assert.ok(performance.now() - started < 2000, 'progress is returned within the bounded wait');
  } finally {
    clearTimeout(timer);
  }
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), 120);
  try {
    await assert.rejects(m.wait(job.id, { timeoutSec: 55, signal: controller.signal }), /cancelled/);
  } finally {
    clearTimeout(abort);
  }
});

test('wait timeout uses elapsed time even if the wall clock jumps forward', async (t) => {
  const wallNow = Date.now();
  let reads = 0;
  t.mock.method(Date, 'now', () => wallNow + (reads > 1 ? 60_000 : 0));
  const job = { id: 'clock-jump', status: 'RUNNING', turns: 1, costUsd: 0 };
  const m = new JobManager({
    store: {
      get: async () => {
        reads++;
        return job;
      },
    },
  });
  const started = performance.now();
  const result = await m.wait(job.id, { timeoutSec: 0.4 });
  assert.equal(result.done, false);
  assert.ok(performance.now() - started >= 380, 'a wall-clock adjustment must not shorten a blocking wait');
});

/** A non-isolated manager with its own store, as `manager()` builds, plus config and timers. */
async function plainManager(worker, { config = {}, now, setTimeoutFn, store } = {}) {
  const gitDir = await mkdtemp(`${tmpdir()}/offload-jobs-`);
  return new JobManager({
    store: store ?? new JobStore({ gitDir, ...(now ? { now } : {}) }),
    worker,
    runner: { verify: async (command) => ({ command, verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    snapshots: { create: async () => gitId, diff: async () => 'patch', files: async () => [] },
    ...(now ? { now } : {}),
    ...(setTimeoutFn ? { setTimeoutFn } : {}),
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId }, ...config },
  });
}
const eventTypes = async (m, id) =>
  (await m.store.readArtifact(id, 'events.jsonl'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).type);

test('offload_cancel interrupts an in-flight provider request whose body hangs, and the job is CANCELLED within seconds', async (t) => {
  let server;
  try {
    server = await createMockOpenAIServer([
      { chunks: [{ choices: [{ delta: { content: 'partial' } }] }, { choices: [{ delta: {} }] }], hangAfterChunks: 1 },
    ]);
  } catch (error) {
    if (error?.code === 'EPERM') return t.skip(LOOPBACK_SKIP_MARKER);
    throw error;
  }
  try {
    const m = await plainManager({
      run: async (_job, { signal }) => {
        // The provider's own per-attempt limit is far away: only the cancel can end this.
        const provider = new OpenAIChatProvider({ baseUrl: server.baseUrl, model: 'mock', timeoutMs: 300_000, retries: 0 });
        for await (const _ of provider.chat({ messages: [], tools: [], signal })) {
        }
        return { status: 'DONE' };
      },
    });
    const job = await m.start({ task: 'x', ownedPaths: ['src/**'], repoPath: process.cwd() });
    // The request is in flight once the server has it (its body then hangs).
    for (let waited = 0; !server.requests.length && waited < 5_000; waited += 10) await pause(10);
    assert.equal(server.requests.length, 1);
    await pause(50);
    const started = Date.now();
    const reply = await m.cancel(job.jobId);
    // Either still pending (and flagged), or the abort already finished it.
    assert.ok(reply.cancelRequested === true || reply.status === 'CANCELLED', JSON.stringify(reply.status));
    const done = await m.wait(job.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal(done.status, 'CANCELLED');
    assert.ok(Date.now() - started < 5_000, 'the request was aborted, not waited out');
    assert.ok((await eventTypes(m, job.jobId)).includes('cancel_requested'), 'the cancel is in the job log');
  } finally {
    await server.close();
  }
});

test('the wall-clock watchdog ends a round that cannot stop itself as TIMEOUT', async () => {
  let observedReason;
  const m = await plainManager(
    {
      // A round stuck on an await it does not time out itself: only an abort ends it.
      run: async (_job, { signal }) => {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        observedReason = signal.reason;
        return { status: 'DONE' };
      },
    },
    // limits.timeoutMinutes has a one-minute floor; compress the watchdog's delay for the test.
    { setTimeoutFn: (fn) => setTimeout(fn, 20) },
  );
  const job = await m.start({ task: 'x', ownedPaths: ['src/**'], repoPath: process.cwd(), budget: { timeoutMinutes: 1 } });
  const done = await m.wait(job.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(done.status, 'TIMEOUT');
  assert.equal(observedReason?.code, 'OFFLOAD_WALL_TIMEOUT');
  // The watchdog aborts first and logs afterwards, so a busy job lock never
  // delays the abort; the round can publish TIMEOUT before that line lands.
  const deadline = Date.now() + 5_000;
  while (!(await eventTypes(m, job.jobId)).includes('watchdog') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.ok((await eventTypes(m, job.jobId)).includes('watchdog'));
});

test("a RUNNING round this process claimed but no task owns is finalized; another manager's live round is not", async () => {
  let clock = Date.parse('2026-10-21T04:00:00.000Z');
  const now = () => new Date(clock);
  const gitDir = await mkdtemp(`${tmpdir()}/offload-orphan-`);
  const store = new JobStore({ gitDir, now });
  const orphan = (extra = {}) =>
    store.create({
      repoPath: process.cwd(),
      task: 'orphan',
      ownedPaths: ['src/**'],
      branch: 'main',
      head: gitId,
      before: gitId,
      status: 'RUNNING',
      handoffState: 'RUNNING',
      runnerPid: process.pid,
      runnerHeartbeatAt: now().toISOString(),
      ...extra,
    });
  let release;
  const blocked = new Promise((resolve) => (release = resolve));
  const owner = await plainManager({ run: async () => (await blocked, { status: 'DONE' }) }, { store, now });
  const recoverer = await plainManager({ run: async () => ({ status: 'DONE' }) }, { store, now });
  try {
    const silent = await orphan();
    const cancelled = await orphan();
    // A cancel that reached the marker while no task was left to consume it.
    await store.requestCancel(cancelled.id);
    const live = await owner.start({ task: 'live', ownedPaths: ['lib/**'], repoPath: process.cwd() });
    // Within the grace period nothing is touched.
    assert.equal((await recoverer.wait(silent.id, { timeoutSec: 0 })).status, 'RUNNING');
    clock += 61_000;
    const failed = await recoverer.wait(silent.id, { timeoutSec: 0 });
    assert.equal(failed.status, 'FAILED');
    assert.match(failed.report, /worker round ended without publishing a terminal status/);
    // Each call settles only its own job; this one's pending cancel is honoured.
    assert.equal((await store.get(cancelled.id)).status, 'RUNNING');
    assert.equal((await recoverer.job(cancelled.id)).status, 'CANCELLED');
    // offload_cancel itself finishes an orphan it finds.
    const later = await orphan();
    clock += 61_000;
    const reply = await recoverer.cancel(later.id);
    assert.equal(reply.status, 'CANCELLED', 'a cancel of an orphaned round finishes it at once');
    // The live round is owned by a task in this process, in another manager.
    assert.equal((await store.get(live.jobId)).status, 'RUNNING');
    release();
    assert.equal(
      (await owner.wait(live.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status,
      'DONE_UNVERIFIED',
      'it finished on its own terms',
    );
  } finally {
    release();
  }
});

test('offload_wait and offload_job show a pending cancel and how long ago it was requested', async () => {
  let clock = Date.parse('2026-10-21T04:00:00.000Z');
  const now = () => new Date(clock);
  let release, launched;
  const released = new Promise((resolve) => (release = resolve));
  const running = new Promise((resolve) => (launched = resolve));
  // Ignores the abort until released, so the cancel stays pending.
  const m = await plainManager({ run: async () => (launched(), await released, { status: 'DONE' }) }, { now });
  try {
    const job = await m.start({ task: 'x', ownedPaths: ['src/**'], repoPath: process.cwd() });
    // A cancel that lands before the worker launches settles the round as
    // CANCELLED at once; this test is about a worker that ignores the abort.
    await running;
    const before = await m.wait(job.jobId, { timeoutSec: 0 });
    assert.equal(before.progress.cancelRequested, undefined);
    const reply = await m.cancel(job.jobId);
    assert.equal(reply.status, 'RUNNING');
    assert.equal(reply.cancelRequested, true);
    assert.equal(typeof reply.cancelRequestedAt, 'string');
    assert.equal(reply.cancelRequestedSec, 0);
    clock += 12_000;
    const waiting = await m.wait(job.jobId, { timeoutSec: 0 });
    assert.equal(waiting.unchanged, undefined, 'a new cancel is a change, not the unchanged marker');
    assert.equal(waiting.progress.cancelRequested, true);
    assert.equal(waiting.progress.cancelRequestedSec, 12);
    assert.equal(waiting.cancelRequestedSec, 12);
    clock += 5_000;
    const again = await m.wait(job.jobId, { timeoutSec: 0 });
    assert.equal(again.unchanged, true);
    assert.equal(again.progress.cancelRequested, true, 'the compact marker still says so');
    assert.equal(again.progress.cancelRequestedSec, 17);
    assert.equal(again.cancelRequestedSec, 17);
    const repeated = await m.cancel(job.jobId);
    assert.equal(repeated.cancelRequestedAt, reply.cancelRequestedAt, 'a repeated request keeps the original timestamp');
    assert.equal(repeated.cancelRequestedSec, 17);
    const summary = await m.job(job.jobId);
    assert.equal(summary.cancelRequested, true);
    assert.equal(summary.cancelRequestedSec, 17);
    assert.equal((await m.job(job.jobId, { include: 'log' })).cancelRequestedSec, 17);
    assert.equal((await m.wait(job.jobId, { timeoutSec: 0, detail: 'full' })).progress.cancelRequestedSec, 17);
    release();
    const done = await m.wait(job.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal(done.status, 'CANCELLED');
    assert.equal(done.cancelRequested, undefined, 'a finished job has no pending cancel');
  } finally {
    release();
  }
});

test('an orphan whose worktree its own task removed is finished as CANCELLED, with nothing claimed retained', async () => {
  let clock = Date.parse('2026-10-21T04:00:00.000Z');
  const now = () => new Date(clock);
  const gitDir = await mkdtemp(`${tmpdir()}/offload-orphan-iso-`);
  const store = new JobStore({ gitDir, now });
  const m = await plainManager(
    { run: async () => ({ status: 'DONE' }) },
    { store, now, config: { isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree } } },
  );
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'orphan',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    status: 'RUNNING',
    handoffState: 'RUNNING',
    runnerPid: process.pid,
    workspacePath: join(gitDir, 'offload-worktree-gone', 'workspace'),
    workspaceBaseline: gitId,
    workspaceSeed: gitId,
    primaryIndexBefore: gitId,
  });
  clock += 61_000;
  const reply = await m.cancel(job.id);
  const stored = await store.get(job.id);
  assert.equal(reply.status, 'CANCELLED', `${stored.error} | ${stored.workspaceCleanupError}`);
  assert.equal(stored.workspaceRetained, undefined, 'no worktree is left to capture');
  assert.equal(stored.error, undefined);
});

test('a queued round this process claimed locally is an orphan too; a parent-to-child handoff is not', async () => {
  let clock = Date.parse('2026-10-21T04:00:00.000Z');
  const now = () => new Date(clock);
  const gitDir = await mkdtemp(`${tmpdir()}/offload-orphan-queued-`);
  const store = new JobStore({ gitDir, now });
  const m = await plainManager({ run: async () => ({ status: 'DONE' }) }, { store, now });
  const record = (extra) =>
    store.create({
      repoPath: process.cwd(),
      task: 'q',
      ownedPaths: ['src/**'],
      branch: 'main',
      head: gitId,
      before: gitId,
      runnerPid: process.pid,
      ...extra,
    });
  const repair = await record({ status: 'REPAIR_QUEUED', handoffState: 'LOCAL' });
  const local = await record({ status: 'QUEUED', handoffState: 'LOCAL' });
  const handoff = await record({ status: 'QUEUED', handoffState: 'PARENT_QUEUED' });
  clock += 61_000;
  assert.equal((await m.job(repair.id)).status, 'FAILED');
  assert.equal((await m.job(local.id)).status, 'FAILED');
  assert.equal((await m.job(handoff.id)).status, 'QUEUED', "a detached child's to run");
});

test("offload_wait stays bounded when another live process holds an orphan's job lock", async () => {
  let clock = Date.parse('2026-10-21T04:00:00.000Z');
  const now = () => new Date(clock);
  const gitDir = await mkdtemp(`${tmpdir()}/offload-orphan-wedged-`);
  const store = new JobStore({ gitDir, now });
  const m = await plainManager({ run: async () => ({ status: 'DONE' }) }, { store, now });
  const job = await store.create({
    repoPath: process.cwd(),
    task: 'wedged',
    ownedPaths: ['src/**'],
    branch: 'main',
    head: gitId,
    before: gitId,
    status: 'RUNNING',
    handoffState: 'RUNNING',
    runnerPid: process.pid,
  });
  const lock = join(gitDir, 'offload', 'jobs', job.id, '.publication-lock');
  write(lock, JSON.stringify({ pid: process.ppid, token: 'other-live-process' }));
  clock += 61_000;
  const started = Date.now();
  const waited = await m.wait(job.id, { timeoutSec: 0 });
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  assert.equal(waited.status, 'RUNNING', 'reported as it stands while recovery waits for the lock');
  // Once the other process lets go, the background settle finishes it.
  rmSync(lock, { force: true });
  let status;
  for (let waitedMs = 0; waitedMs < 10_000 && status !== 'FAILED'; waitedMs += 50) {
    await pause(50);
    status = (await store.get(job.id)).status;
  }
  assert.equal(status, 'FAILED');
});
test('executionProfile accepts a legacy single fallback or a mirrored chain of at most three fallbacks', async () => {
  const m = await manager({ run: async () => ({ status: 'DONE' }) });
  const route = (model, baseUrl = 'https://provider.example.test/v1') => ({
    type: 'openai-chat',
    baseUrl,
    keyRef: 'env:OFFLOAD_TEST_KEY',
    model,
  });
  const primary = route('test-model');
  const second = route('second-model');
  const third = route('third-model');
  const attempt = (executionProfile) =>
    m.start({ task: 'x', ownedPaths: ['src/**'], executionProfile, repoPath: process.cwd() }, { launch: false });
  await attempt({ ...primary, fallback: second });
  await attempt({ ...primary, fallback: second, fallbacks: [second, third] });
  await attempt({ ...primary, fallback: second, fallbacks: [second, third, route('fourth-model')] });
  for (const bad of [
    { ...primary, fallbacks: [second] },
    { ...primary, fallback: third, fallbacks: [second] },
    { ...primary, fallback: second, fallbacks: [second, third, route('fourth-model'), route('fifth-model')] },
    { ...primary, fallback: second, fallbacks: [] },
    { ...primary, fallback: second, fallbacks: [{ ...second, fallback: third }] },
    { ...primary, fallback: second, fallbacks: [{ ...second, fallbacks: [third] }] },
  ])
    await assert.rejects(() => attempt(bad), /executionProfile/);
});
test('a provider_credit_fallback progress event persists a monotonic providerStage bounded by the sealed chain', async () => {
  const route = (model) => ({ type: 'openai-chat', baseUrl: 'https://provider.example.test/v1', keyRef: 'env:OFFLOAD_TEST_KEY', model });
  const executionProfile = { ...route('a-model'), fallback: route('b-model'), fallbacks: [route('b-model'), route('c-model')] };
  const m = await manager({
    run: async (_job, api) => {
      await api.progress({ action: 'provider_credit_fallback', providerStage: 2, creditFallback: true });
      // A lower, equal or out-of-range stage never rewinds or extends the chain.
      await api.progress({ action: 'provider_credit_fallback', providerStage: 1, creditFallback: true });
      await api.progress({ action: 'provider_credit_fallback', providerStage: 3, creditFallback: true });
      return { status: 'DONE', summary: 'ok' };
    },
  });
  const started = await m.start({ task: 'x', ownedPaths: ['src/**'], executionProfile, repoPath: process.cwd() });
  for (let i = 0; i < 200 && !(await m.store.get(started.jobId)).providerStage; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const job = await m.store.get(started.jobId);
  assert.equal(job.providerStage, 2);
  assert.equal(job.creditFallback, true);
  assert.equal(m.public(job).providerStage, 2);
  assert.equal(m.public(job).creditFallback, true);
});

test('an explicit credit exhaustion starts later jobs on the next route for the cool-down, and the list shows the active stage', async () => {
  const route = (provider, model) => ({
    type: 'openai-chat',
    baseUrl: `https://${provider}.example.test/v1`,
    keyRef: `env:${provider}`,
    model,
  });
  const sol = route('openai', 'gpt-6.1-sol'),
    opus = route('anthropic', 'claude-opus-5-5'),
    flash = route('deepseek', 'deepseek-flash');
  const executionProfile = { ...sol, fallback: opus, fallbacks: [opus, flash] };
  // Another profile on the same OpenAI account shares its exhaustion.
  const terraProfile = { ...route('openai', 'gpt-6.1-terra'), fallback: opus, fallbacks: [opus, flash] };
  let clock = Date.parse('2026-10-30T20:00:00.000Z');
  const gitDir = await mkdtemp(`${tmpdir()}/offload-jobs-`);
  const stages = [];
  let hop = true;
  const m = new JobManager({
    store: new JobStore({ gitDir }),
    now: () => new Date(clock),
    worker: {
      run: async (job, api) => {
        stages.push(job.providerStage ?? 0);
        if (hop) await api.progress({ action: 'provider_credit_fallback', providerStage: 1, creditFallback: true });
        return { status: 'DONE', summary: 'ok' };
      },
    },
    runner: { verify: async (command) => ({ command, verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    snapshots: { create: async () => gitId, diff: async () => 'patch' },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const settle = async (jobId) => {
    for (let i = 0; i < 300 && !['DONE_VERIFIED', 'DONE_UNVERIFIED', 'FAILED'].includes((await m.store.get(jobId)).status); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    return m.store.get(jobId);
  };
  const start = (profile = executionProfile, options = {}) =>
    m.start({ task: 'x', ownedPaths: ['src/**'], executionProfile: profile, repoPath: process.cwd() }, options);

  const first = await settle((await start()).jobId);
  assert.equal(first.providerStage, 1);
  assert.deepEqual(first.providerTransitions, [{ from: 0, at: '2026-10-30T20:00:00.000Z' }]);

  hop = false;
  clock += 10 * 60_000;
  const second = await start(terraProfile);
  assert.equal(second.providerStage, 1);
  assert.deepEqual(second.creditCooldown, {
    sourceJobId: first.id,
    exhaustedAt: '2026-10-30T20:00:00.000Z',
    until: '2026-10-30T20:30:00.000Z',
  });
  const secondDone = await settle(second.jobId);
  assert.equal(stages.at(-1), 1, 'the worker begins on the fallback route');
  assert.equal(secondDone.providerStartStage, 1);
  // A cool-down start is not itself an exhaustion, so it never extends the cool-down.
  assert.equal(secondDone.providerTransitions, undefined);
  const report = (await m.job(second.jobId, { detail: 'full' })).report;
  assert.match(report, /provider cool-down: started on claude-opus-5-5, skipping gpt-6\.1-terra \(explicit credit exhaustion in oj-/);
  assert.doesNotMatch(report, /provider transition:/);

  const listed = Object.fromEntries((await m.job(undefined, { all: true })).jobs.map((row) => [row.jobId, row.activeRoute]));
  assert.deepEqual(listed[first.id], {
    stage: 1,
    of: 3,
    model: 'claude-opus-5-5',
    reason: 'credit-fallback',
  });
  assert.deepEqual(listed[second.jobId], {
    stage: 1,
    of: 3,
    model: 'claude-opus-5-5',
    reason: 'credit-cooldown',
  });

  // A configured cool-down of 0 disables it; past the window the primary is tried again.
  assert.equal((await start(executionProfile, { creditCooldownMs: 0 })).providerStage, undefined);
  clock += 21 * 60_000;
  const later = await start();
  assert.equal(later.providerStage, undefined);
  assert.equal(later.creditCooldown, undefined);
  await settle(later.jobId);
  const fresh = Object.fromEntries((await m.job(undefined, { all: true })).jobs.map((row) => [row.jobId, row.activeRoute]));
  assert.deepEqual(fresh[later.jobId], { stage: 0, of: 3, model: 'gpt-6.1-sol' });
});

test('a Flash route scales an automatic turn cap: at a cool-down start and at a mid-job credit hop', async () => {
  // Field session: Flash jobs stopped at 80/80 turns with cents of $3-$5 spent.
  const route = (type, baseUrl, keyRef, model) => ({ type, baseUrl, keyRef, model });
  const terra = route('openai-chat', 'https://api.openai.com/v1', 'env:openai', 'gpt-6.1-terra'),
    sonnet = route('anthropic-messages', 'https://api.anthropic.com', 'env:anthropic', 'claude-sonnet-5-5'),
    flash = route('openai-chat', 'https://api.deepseek.com', 'env:deepseek', 'deepseek-flash');
  const executionProfile = { ...terra, fallback: sonnet, fallbacks: [sonnet, flash] };
  const gitDir = await mkdtemp(`${tmpdir()}/offload-jobs-`);
  const hopResults = [];
  let hop = true;
  let reportTurns = 0;
  const m = new JobManager({
    store: new JobStore({ gitDir }),
    worker: {
      run: async (_job, api) => {
        if (hop) hopResults.push(await api.progress({ action: 'provider_credit_fallback', providerStage: 2, creditFallback: true }));
        return { status: 'DONE', summary: 'ok', turns: reportTurns };
      },
    },
    runner: { verify: async (command) => ({ command, verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    snapshots: { create: async () => gitId, diff: async () => 'patch' },
    config: { repoPath: process.cwd(), git: { branch: async () => 'main', head: async () => gitId } },
  });
  const settle = async (jobId) => {
    for (let i = 0; i < 300 && !['DONE_VERIFIED', 'DONE_UNVERIFIED', 'FAILED', 'BUDGET'].includes((await m.store.get(jobId)).status); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    return m.store.get(jobId);
  };
  const start = (extra = {}) =>
    m.start(
      {
        task: 'x',
        ownedPaths: ['src/**'],
        relevantPaths: ['src/job-manager.mjs', 'src/core.mjs'],
        executionProfile,
        repoPath: process.cwd(),
        ...extra,
        // Core always persists a complete budget (config defaults filled in).
        budget: { maxTurns: 80, maxUsd: 5, timeoutMinutes: 30, ...extra.budget },
      },
      { turnBudget: { configured: 80, policy: extra.budget?.maxTurns ? 'fixed' : 'auto', requested: extra.budget?.maxTurns } },
    );

  // Mid-job hop from Terra straight to Flash: the cap rises before the
  // worker spends on Flash, and the round is judged against the raised cap.
  const hopped = await start();
  const base = hopped.budgetSizing.recommendedTurns;
  assert.equal(hopped.budgetSizing.turnMultiplier, undefined, 'a Terra start is unscaled');
  assert.ok(base * 3 > 80, 'the sized files need more than the default once scaled');
  const scaled = Math.min(200, base * 3);
  reportTurns = 81;
  const hoppedDone = await settle(hopped.jobId);
  assert.deepEqual(hopResults, [{ extraTurns: scaled - 80 }]);
  assert.equal(hoppedDone.budget.maxTurns, scaled);
  assert.equal(hoppedDone.budgetSizing.maxTurns, scaled);
  assert.equal(hoppedDone.budgetSizing.turnMultiplier, 3);
  assert.equal(hoppedDone.budgetSizing.baseRecommendedTurns, base);
  assert.equal(hoppedDone.status, 'DONE_UNVERIFIED', '81 turns is within the raised cap, not a BUDGET stop');

  // The next job starts on Flash under the cool-down and is sized for it.
  hop = false;
  reportTurns = 1;
  const cooled = await start();
  assert.equal(cooled.providerStage, 2);
  assert.equal(cooled.budgetSizing.turnMultiplier, 3);
  assert.equal(cooled.budgetSizing.baseRecommendedTurns, base);
  assert.equal(cooled.budgetSizing.recommendedTurns, base * 3);
  assert.equal(cooled.budgetSizing.maxTurns, scaled);
  assert.equal((await m.store.get(cooled.jobId)).budget.maxTurns, scaled);
  await settle(cooled.jobId);

  // A caller-fixed cap is honored on Flash and never raised at a hop.
  const fixed = await start({ budget: { maxTurns: 40 } });
  assert.equal(fixed.budgetSizing.maxTurns, 40);
  assert.equal(fixed.budgetSizing.turnsSource, 'caller');
  await settle(fixed.jobId);
});

test('a Flash job whose scaled recommendation passes 200 gets the turns its maxUsd covers; an extend-only owned test file is not sized whole', async () => {
  // Field job oj-...f22326e1: recommended 285 on Flash, capped at 200, stopped
  // BUDGET at $0.24 of $4.00 with a complete diff. A 441 KB owned test file the
  // brief only extended inflated the read estimate.
  const route = (type, baseUrl, keyRef, model) => ({ type, baseUrl, keyRef, model });
  const terra = route('openai-chat', 'https://api.openai.com/v1', 'env:openai', 'gpt-6.1-terra'),
    flash = route('openai-chat', 'https://api.deepseek.com', 'env:deepseek', 'deepseek-flash');
  const repo = makeRepo();
  const line = 'x'.repeat(79) + '\n';
  write(join(repo, 'src', 'big.js'), line.repeat(15_000)); // 1.2 MB, read whole
  write(join(repo, 'test', 'big.test.js'), line.repeat(5_520)); // ~441 KB, owned only
  const gitDir = await mkdtemp(`${tmpdir()}/offload-jobs-`);
  let hop = false;
  const hopResults = [];
  const m = new JobManager({
    store: new JobStore({ gitDir }),
    worker: {
      run: async (_job, api) => {
        if (hop) hopResults.push(await api.progress({ action: 'provider_credit_fallback', providerStage: 1, creditFallback: true }));
        return { status: 'DONE', summary: 'ok', turns: 1 };
      },
    },
    runner: { verify: async (command) => ({ command, verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    snapshots: { create: async () => gitId, diff: async () => 'patch' },
    config: { repoPath: repo, git: { branch: async () => 'main', head: async () => gitId } },
  });
  const start = (executionProfile, maxUsd) =>
    m.start(
      {
        task: 'extend the tests',
        ownedPaths: ['src/big.js', 'test/big.test.js'],
        relevantPaths: ['src/big.js'],
        executionProfile,
        repoPath: repo,
        budget: { maxTurns: 80, maxUsd, timeoutMinutes: 30 },
      },
      { turnBudget: { configured: 80, policy: 'auto' } },
    );
  try {
    const roomy = await start(flash, 4);
    const sizing = roomy.budgetSizing;
    const testFile = sizing.files.find((file) => file.path === 'test/big.test.js');
    assert.equal(testFile.extendOnly, true);
    assert.equal(testFile.readTurns, 3, 'head, one neighbouring case and tail, not ~19 pages');
    assert.equal(sizing.files.find((file) => file.path === 'src/big.js').extendOnly, undefined);
    assert.ok(sizing.recommendedTurns > 200, `scaled recommendation ${sizing.recommendedTurns} passes the 200 ceiling`);
    assert.equal(sizing.maxTurns, sizing.recommendedTurns, '$4 covers it, so the cap rises to the recommendation');
    assert.equal((await m.store.get(roomy.jobId)).budget.maxTurns, sizing.recommendedTurns);
    assert.ok(sizing.warnings.some((warning) => /raised past the automatic ceiling 200/.test(warning)));
    await m.wait(roomy.jobId, { timeoutSec: TERMINAL_WAIT_SEC });

    // A small maxUsd keeps the old ceiling.
    const tight = await start(flash, 1);
    assert.equal(tight.budgetSizing.maxTurns, 200);
    assert.ok(tight.budgetSizing.warnings.some((warning) => /exceeds the automatic ceiling 200/.test(warning)));
    await m.wait(tight.jobId, { timeoutSec: TERMINAL_WAIT_SEC });

    // A Terra start is never raised past 200 by maxUsd; a mid-job hop to Flash is.
    hop = true;
    const hopped = await start({ ...terra, fallback: flash, fallbacks: [flash] }, 4);
    assert.equal(hopped.budgetSizing.turnMultiplier, undefined);
    assert.ok(hopped.budgetSizing.maxTurns <= 200);
    const done = await m.wait(hopped.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    const stored = await m.store.get(done.jobId);
    assert.equal(stored.budgetSizing.maxTurns, sizing.recommendedTurns);
    assert.equal(stored.budget.maxTurns, sizing.recommendedTurns);
    assert.deepEqual(hopResults, [{ extraTurns: sizing.recommendedTurns - hopped.budgetSizing.maxTurns }]);
  } finally {
    cleanup(repo);
  }
});

test('a job whose every route but the last is cooling starts on the last; malformed or future records are ignored', async () => {
  const route = (provider) => ({
    type: 'openai-chat',
    baseUrl: `https://${provider}.example.test/v1`,
    keyRef: `env:${provider}`,
    model: `${provider}-m`,
  });
  const executionProfile = { ...route('a'), fallback: route('b'), fallbacks: [route('b'), route('c')] };
  const at = new Date(Date.now() - 60_000).toISOString();
  const records = [
    {
      id: 'oj-a',
      executionProfile,
      providerTransitions: [
        { from: 0, at },
        { from: 1, at },
      ],
    },
    { id: 'oj-bad', executionProfile, providerTransitions: [{ from: 'x', at }, { from: 2, at: '2999-01-01T00:00:00.000Z' }, { from: 2 }] },
  ];
  assert.equal(creditExhaustions(records, { nowMs: Date.now(), windowMs: 30 * 60_000 }).size, 2);
  assert.equal(creditExhaustions(records, { nowMs: Date.now() + 30 * 60_000, windowMs: 30 * 60_000 }).size, 0);
  const m = await manager({ run: async () => ({ status: 'DONE', summary: 'ok' }) });
  for (const record of records) await m.store.create({ ...record, id: undefined, status: 'DONE_UNVERIFIED' });
  const started = await m.start({ task: 'x', ownedPaths: ['src/**'], executionProfile, repoPath: process.cwd() });
  assert.equal(started.providerStage, 2);
  assert.deepEqual(m.public(await m.store.get(started.jobId)).routes, [
    { provider: 'openai-compatible', model: 'a-m' },
    { provider: 'openai-compatible', model: 'b-m' },
    { provider: 'openai-compatible', model: 'c-m', active: true },
  ]);
});

test('start, wait and job responses carry a compact verifier preflight unless detail is full', async () => {
  const m = await manager({ run: async () => ({ status: 'DONE', summary: 'ok' }) });
  const verifierPreflight = {
    status: 'warning',
    scannedFiles: 159,
    resolvedFiles: Array.from({ length: 159 }, (_, index) => `scripts/tests/suite-${index}.js`),
    limited: true,
    warnings: [{ code: 'system-temp', path: 'scripts/tests/a.js' }],
    advisory: Array.from({ length: 24 }, (_, index) => ({
      code: 'system-temp-write',
      path: 'scripts/tests/job-diagnostics.js',
      line: index + 1,
      call: 'mkdtempSync',
      target: `/tmp/ic-${index}-XXXXXX`,
      runner: 'scripts/test-runner.js',
    })),
    advisoryCount: 24,
  };
  const job = { id: 'oj-x', status: 'DONE_VERIFIED', repoPath: process.cwd(), verifierPreflight };
  const compact = m.public(job).verifierPreflight;
  assert.deepEqual(compact.counts, { blocking: 0, advisory: 24, warnings: 1, resolvedFiles: 159 });
  assert.equal(compact.findings.length, 3);
  assert.equal(JSON.stringify(m.public(job)).length < 2_000, true);
  assert.deepEqual(m.public(job, { detail: 'full' }).verifierPreflight, verifierPreflight);
  // Through the real start/wait/job paths too.
  const started = await m.start({ task: 'x', ownedPaths: ['src/**'], repoPath: process.cwd() });
  await m.store.update(started.jobId, { verifierPreflight });
  const waited = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
  assert.equal(waited.verifierPreflight.resolvedFiles, undefined);
  assert.equal(waited.verifierPreflight.counts.resolvedFiles, 159);
  assert.equal((await m.wait(started.jobId, { timeoutSec: 0, detail: 'full' })).verifierPreflight.resolvedFiles.length, 159);
  assert.equal((await m.job(started.jobId)).verifierPreflight.resolvedFiles, undefined);
  assert.equal((await m.job(started.jobId, { detail: 'full' })).verifierPreflight.resolvedFiles.length, 159);
  // Cancel answers with the same compact view, report included.
  const cancelled = await m.cancel(started.jobId);
  assert.equal(cancelled.verifierPreflight.resolvedFiles, undefined);
  assert.equal(cancelled.report.split('\n').filter((line) => line.startsWith('verifier advisory:')).length, 1);
  assert.ok(cancelled.report.length < (await m.job(started.jobId, { detail: 'full' })).report.length);
});

test('a repoPath that git cannot resolve names git’s own reason, so a sandbox denial is told apart from "not a repository"', async () => {
  const denied = await manager({ run: async () => ({ status: 'DONE' }) });
  denied.config.repoRoot = async () => {
    throw new Error(
      "git rev-parse failed: xcode-select: error: unable to read data link at '/var/select/developer_dir', expected symbolic link (Operation not permitted)",
    );
  };
  await assert.rejects(
    () => denied.start({ task: 'x', ownedPaths: ['src/**'] }),
    /^Error: repoPath must be inside a git working tree \(git rev-parse failed: xcode-select: error: unable to read data link .*\(Operation not permitted\)\)$/,
  );
  const plain = await mkdtemp(`${tmpdir()}/offload-not-a-repo-`);
  try {
    const outside = await manager({ run: async () => ({ status: 'DONE' }) });
    await assert.rejects(
      () => outside.start({ task: 'x', ownedPaths: ['src/**'], repoPath: plain }),
      /^Error: repoPath must be inside a git working tree \(git rev-parse failed: .*not a git repository/i,
    );
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

test('a repository with no commits is refused with a clear unborn-HEAD reason before any job exists', async () => {
  const fresh = await mkdtemp(`${tmpdir()}/offload-unborn-`);
  const gitDir = await mkdtemp(`${tmpdir()}/offload-unborn-store-`);
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: fresh });
    let runs = 0;
    const store = new JobStore({ gitDir });
    const m = new JobManager({
      store,
      worker: { run: async () => (runs++, { status: 'DONE' }) },
      runner: { verify: async () => ({ verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
      snapshots: { create: async () => gitId, diff: async () => 'patch' },
      config: { repoPath: fresh },
    });
    await assert.rejects(
      () => m.start({ task: 'x', ownedPaths: ['src/**'], repoPath: fresh }),
      (error) => {
        assert.match(error.message, /^repository has no commits yet \(unborn HEAD\)/);
        assert.match(error.message, /git commit --allow-empty/);
        assert.doesNotMatch(error.message, /ambiguous argument/);
        return true;
      },
    );
    assert.equal(runs, 0);
    assert.deepEqual(await store.list({ limit: 10 }), []);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
    rmSync(gitDir, { recursive: true, force: true });
  }
});

test('a repair round that fails before its launch claim ends FAILED with the reason instead of staying QUEUED forever', async () => {
  const repo = makeRepo();
  const gitDir = await mkdtemp(`${tmpdir()}/offload-unclaimed-`);
  let runs = 0;
  const m = new JobManager({
    store: new JobStore({ gitDir }),
    snapshots: gitSnapshots(),
    worker: {
      run: async (job) => {
        runs += 1;
        write(join(job.workspacePath, 'src', 'new.txt'), `round ${runs}\n`);
        return { status: 'DONE' };
      },
    },
    // A failing verifier makes the server queue the repair round itself.
    runner: {
      verify: async (command) => ({
        command,
        verdict: 'FAIL',
        result: {
          code: 1,
          sandbox: 'macos',
          stdout: 'not ok 1 - adds\nAssertionError [ERR_ASSERTION]: expected 1 to equal 2\n',
          stderr: '',
        },
      }),
    },
    config: {
      repoPath: repo,
      git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
      applyPatch: gitPatchApplier,
      isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
    },
  });
  // The incident: a persisted field of the requeued record no longer validated,
  // so the repair launch threw before claiming it.
  const validate = m.validatePersisted.bind(m);
  m.validatePersisted = (job) => {
    if (job?.status === 'QUEUED' && job.rounds === 1) throw new Error('stored job has invalid automatic repair baseline metadata');
    return validate(job);
  };
  try {
    const started = await m.start({ task: 'add a file', ownedPaths: ['src/**'], repoPath: repo, testCommand: 'node --test' });
    const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal(done.status, 'FAILED');
    assert.equal(runs, 1, 'the repair worker never ran');
    const job = await m.store.get(started.jobId);
    assert.equal(job.rounds, 1);
    assert.equal(
      job.error,
      'worker launch failed before it could claim the job: stored job has invalid automatic repair baseline metadata',
    );
    assert.ok(job.finishedAt, 'the terminal status was published');
    // The lease it held for the repair was released: the same paths can start again.
    m.validatePersisted = validate;
    const next = await m.start({ task: 'again', ownedPaths: ['src/**'], repoPath: repo });
    assert.equal((await m.wait(next.jobId, { timeoutSec: TERMINAL_WAIT_SEC })).status, 'DONE_UNVERIFIED');
  } finally {
    cleanup(repo);
  }
});

test('a launch that lost its claim to another lifecycle stays silent and never touches that record', async () => {
  const m = await manager({ run: async () => ({ status: 'DONE' }) });
  const record = await m.store.create({
    task: 'x',
    ownedPaths: ['src/**'],
    repoPath: process.cwd(),
    status: 'QUEUED',
    leaseOwnerNonce: 'theirs',
  });
  // What this launch observed is already stale: another owner moved the record on.
  const stale = { ...record, leaseOwnerNonce: 'mine' };
  await m._launch(record.id, 'start', undefined, stale);
  await m.running.get(record.id)?.catch(() => {});
  const after = await m.store.get(record.id);
  assert.equal(after.status, 'QUEUED');
  assert.equal(after.leaseOwnerNonce, 'theirs');
  assert.equal(after.error, undefined);
});
