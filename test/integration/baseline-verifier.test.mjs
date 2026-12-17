import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { JobStore } from '../../src/store.mjs';
import { JobManager, validateJobRequest } from '../../src/job-manager.mjs';
import { createCore, gitPatchApplier, gitSnapshots } from '../../src/core.mjs';
import { Runner } from '../../src/runner.mjs';
import { installedSkillHealth } from '../../src/skill-health.mjs';
import { verifierPreflightLines } from '../../src/verifier-preflight.mjs';
import { sandboxAvailable } from '../../src/sandbox.mjs';
import { createIsolatedWorktree, openIsolatedWorktree, cleanupIsolatedWorktree } from '../../src/worktree.mjs';
import { cleanup, git, makeRepo, write } from '../unit/helpers.mjs';
// A wait returns as soon as the job settles, so this bounds a hang, not the host's speed.
const TERMINAL_WAIT_SEC = 55;

const TIMEOUT_SEC = 55;
const MACOS_SANDBOX_SKIP_REASON = 'requires an available macOS sandbox';
const HOMEBREW_NODE = process.platform === 'darwin' && process.execPath.startsWith('/opt/homebrew/');

/** What `node --test` prints for a run whose only failures are `names`. */
const spec = (names, exit = names.length ? 1 : 0, extra = '') => ({
  command: 'verify',
  verdict: exit === 0 ? 'PASS' : 'FAIL',
  result: {
    code: exit,
    sandbox: 'macos',
    durationMs: 7,
    stdout: `${names.map((name) => `✖ ${name} (1ms)`).join('\n')}\nℹ tests ${names.length + 3}\nℹ fail ${names.length}\n${extra}`,
    stderr: '',
  },
});
const unparseable = (exit = 1) => ({
  command: 'verify',
  verdict: exit === 0 ? 'PASS' : 'FAIL',
  result: { code: exit, sandbox: 'macos', stdout: 'boom\n', stderr: '' },
});

/**
 * A real isolated JobManager whose worker writes one owned file and whose
 * verifier is `verify(call)`, called for the result run (`call.isResult`) and
 * for the baseline run of the untouched snapshot alike.
 */
async function harness({ verify, worker, config = {}, repo = makeRepo() } = {}) {
  const gitDir = await mkdtemp(join(tmpdir(), 'offload-baseline-store-'));
  write(join(repo, 'dirty.txt'), 'dirty baseline\n');
  const calls = [];
  const workers = [];
  let workerPath;
  let creates = 0;
  const m = new JobManager({
    store: new JobStore({ gitDir }),
    snapshots: gitSnapshots(),
    worker: {
      run: async (job, api) => {
        workerPath = job.workspacePath;
        // What the store says about the baseline copy while the worker runs: a
        // finished baseline run must already have released its path.
        const stored = await m.store.get(job.id);
        workers.push({ path: workerPath, defects: api.defects, baselinePath: stored.verifyBaselineWorkspacePath });
        if (worker) return worker(job, api, workers.length);
        write(join(job.workspacePath, 'src', 'new.txt'), `worker ${workers.length}\n`);
        return { status: 'DONE' };
      },
    },
    runner: {
      verify: async (command, options) => {
        const call = {
          command,
          options,
          isResult: options.cwd === workerPath,
          existed: existsSync(options.cwd),
          dirty: existsSync(join(options.cwd, 'dirty.txt')) ? await readFile(join(options.cwd, 'dirty.txt'), 'utf8') : undefined,
          workerFile: existsSync(join(options.cwd, 'src', 'new.txt')),
        };
        calls.push(call);
        return verify(call, calls);
      },
    },
    config: {
      repoPath: repo,
      git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
      applyPatch: gitPatchApplier,
      isolation: {
        create: async (options) => {
          creates += 1;
          if (config.failCreateAfter !== undefined && creates > config.failCreateAfter) throw new Error('injected worktree failure');
          if (config.failCreateAt?.includes(creates)) throw new Error('injected worktree failure');
          return createIsolatedWorktree(options);
        },
        open: openIsolatedWorktree,
        cleanup: cleanupIsolatedWorktree,
      },
    },
  });
  return { repo, m, calls, workers, creates: () => creates, finish: () => cleanup(repo) };
}
const start = (h, extra = {}) =>
  h.m.start({
    task: 'baseline job',
    ownedPaths: ['src/**'],
    repoPath: h.repo,
    testCommand: 'verify',
    verifierMode: 'baseline-diff',
    ...extra,
  });
const worktrees = (repo) =>
  git(repo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree '));
const defectLines = (text) => text.split('\n').filter((line) => line.startsWith('- '));

test('pre-existing failures are tolerated: DONE_VERIFIED means no new failures, and the real exit status stays visible', async () => {
  const h = await harness({ verify: () => spec(['suite > old A', 'suite > old B']) });
  try {
    const started = await start(h);
    assert.equal(started.verifierMode, 'baseline-diff');
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verify.verdict, 'PASS');
    assert.equal(job.verify.result.code, 1, 'the verifier result is not rewritten into a green exit');
    assert.equal(job.verify.baseline.status, 'compared');
    assert.equal(job.verify.baseline.preexisting, 2);
    assert.equal(job.verify.baseline.newFailureCount, 0);
    assert.equal(job.verify.baseline.baseline.failures, 2);
    assert.equal(job.verify.baseline.result.failures, 2);
    assert.equal(job.applied, true);
    assert.equal(await readFile(join(h.repo, 'src', 'new.txt'), 'utf8'), 'worker 1\n');
    // The compact report never describes this as a plain green suite.
    assert.match(done.report, /PASS \(exit 1\) via baseline-diff: 2 pre-existing failure\(s\) tolerated, 0 new/);
    assert.match(done.report, /baseline-diff: 2 failing now vs 2 in the untouched snapshot · 0 new, 2 pre-existing, 0 fixed/);
    assert.equal(done.verifyBaseline.newFailureCount, 0);

    assert.equal(h.calls.length, 2, 'result run, then one baseline run');
    const [result, baseline] = h.calls;
    assert.equal(result.isResult, true);
    assert.equal(baseline.isResult, false);
    assert.notEqual(baseline.options.cwd, result.options.cwd);
    assert.equal(baseline.existed, true);
    assert.equal(baseline.dirty, 'dirty baseline\n', 'the snapshot includes the primary checkout dirty state');
    assert.equal(baseline.workerFile, false, "the baseline copy is untouched by the worker's edits");
    assert.equal(existsSync(baseline.options.cwd), false, 'the baseline worktree is removed afterwards');
    assert.equal(job.verifyBaselineWorkspacePath, undefined);
    assert.equal(worktrees(h.repo).length, 1, 'only the primary worktree remains registered');
  } finally {
    h.finish();
  }
});

test('a baseline cleanup that retains its workspace keeps the retry path and records the failure', async () => {
  const h = await harness({ verify: () => spec(['old failure']) });
  try {
    const isolation = h.m.config.isolation;
    const create = isolation.create;
    let creates = 0;
    let baselinePath;
    isolation.create = async (options) => {
      const workspace = await create(options);
      creates += 1;
      if (creates !== 2) return workspace;
      baselinePath = workspace.path;
      return { ...workspace, cleanup: async () => ({ removed: false }) };
    };
    isolation.cleanup = async (options) => (options.workspacePath === baselinePath ? { retained: true } : cleanupIsolatedWorktree(options));
    const started = await start(h);
    assert.equal((await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC })).status, 'DONE_VERIFIED');
    const retained = await h.m.store.get(started.jobId);
    assert.equal(retained.verifyBaselineWorkspacePath, baselinePath);
    assert.equal(existsSync(baselinePath), true);
    assert.match(retained.workspaceCleanupError, /could not be completed/);
    assert.match(await h.m.store.readArtifact(started.jobId, 'events.jsonl'), /"phase":"baseline","status":"cleanup-failed"/);
    isolation.cleanup = cleanupIsolatedWorktree;
    assert.equal(await h.m.cleanupWorkspace(started.jobId), true);
    assert.equal(existsSync(baselinePath), false);
    assert.equal((await h.m.store.get(started.jobId)).verifyBaselineWorkspacePath, undefined);
  } finally {
    h.finish();
  }
});

test('a new failure queues repair that targets only it, and the baseline run is reused by the next round', async () => {
  let round = 0;
  const h = await harness({
    verify: (call) => {
      if (!call.isResult) return spec(['old A', 'old B']);
      round += 1;
      return round === 1 ? spec(['old A', 'old B', 'brand new C']) : spec(['old A', 'old B']);
    },
  });
  try {
    const started = await start(h);
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    assert.equal(h.workers.length, 2, 'one repair round');
    const defects = h.workers[1].defects;
    assert.equal(defects.length, 1);
    assert.match(
      defects[0],
      /^Verifier failed:\n1 new test failure\(s\) compared with the untouched snapshot; 2 pre-existing failure\(s\) are expected/,
    );
    assert.deepEqual(defectLines(defects[0]), ['- brand new C'], 'neither pre-existing failure is a repair target');
    assert.deepEqual(
      h.calls.map((call) => call.isResult),
      [true, false, true],
      'result, baseline, result: the snapshot run is computed once',
    );
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verify.baseline.status, 'compared');
    assert.equal(job.verify.baseline.baseline.cached, true, 'the second comparison used the cached snapshot run');
    assert.equal(job.rounds, 1);
    assert.equal(h.workers[1].baselinePath, undefined, 'the baseline path is released as soon as its worktree is removed');
  } finally {
    h.finish();
  }
});

test('the baseline run is cached per job: two jobs on the same snapshot and testCommand each run their own', async () => {
  const h = await harness({ verify: (call) => (call.isResult ? spec(['old A', 'new B']) : spec(['old A'])) });
  try {
    const first = await start(h, { maxRepairRounds: 0 });
    assert.equal((await h.m.wait(first.jobId, { timeoutSec: TIMEOUT_SEC })).status, 'VERIFY_FAILED');
    const second = await start(h, { maxRepairRounds: 0 });
    assert.equal((await h.m.wait(second.jobId, { timeoutSec: TIMEOUT_SEC })).status, 'VERIFY_FAILED');
    const one = await h.m.store.get(first.jobId);
    const two = await h.m.store.get(second.jobId);
    assert.equal(one.before, two.before, 'neither job applied, so both began from the same snapshot');
    assert.equal(one.testCommand, two.testCommand);
    assert.deepEqual(
      h.calls.map((call) => call.isResult),
      [true, false, true, false],
      'each job ran its own baseline',
    );
    assert.equal(one.verify.baseline.baseline.cached, false);
    assert.equal(two.verify.baseline.baseline.cached, false, 'the second job never borrowed the first job baseline');
  } finally {
    h.finish();
  }
});

test('a changed verifier time limit never reuses a baseline measured under the old one', async () => {
  let round = 0;
  const h = await harness({
    verify: (call) => {
      if (!call.isResult) return spec(['old A']);
      round += 1;
      return round === 1 ? spec(['old A', 'new B']) : spec(['old A']);
    },
    worker: async (job, api, count) => {
      if (count === 2) await h.m.store.update(job.id, { verifierTimeoutSec: 61 });
      write(join(job.workspacePath, 'src', 'new.txt'), `worker ${count}\n`);
      return { status: 'DONE' };
    },
  });
  try {
    const started = await start(h, { verifierTimeoutSec: 60 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    assert.deepEqual(
      h.calls.map((call) => call.isResult),
      [true, false, true, false],
      'the second round measured the snapshot again',
    );
    assert.deepEqual(
      h.calls.map((call) => call.options.timeoutSec),
      [60, 60, 61, 61],
    );
    assert.equal((await h.m.store.get(started.jobId)).verify.baseline.baseline.cached, false);
  } finally {
    h.finish();
  }
});

test('a passing result needs no baseline run and no second worktree', async () => {
  const h = await harness({ verify: () => spec([]) });
  try {
    const started = await start(h);
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    assert.equal(h.calls.length, 1);
    assert.equal(h.creates(), 1, "only the job's own worktree was created");
    const job = await h.m.store.get(started.jobId);
    assert.deepEqual(job.verify.baseline, { mode: 'baseline-diff', status: 'skipped', reason: 'result-passed' });
    assert.doesNotMatch(done.report, /baseline-diff/);
  } finally {
    h.finish();
  }
});

test('unparseable failing output is inconclusive: VERIFY_FAILED, no repair round, no further worker spend', async () => {
  const h = await harness({ verify: () => unparseable() });
  try {
    const started = await start(h);
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    assert.equal(h.workers.length, 1);
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.rounds, 0);
    assert.equal(job.verify.verdict, 'FAIL');
    assert.equal(job.verify.baseline.status, 'inconclusive');
    assert.equal(job.verify.baseline.reason, 'unparseable-output');
    assert.match(done.report, /baseline-diff: INCONCLUSIVE \(unparseable-output\) - treated as a failure; no repair round was spent\./);
    assert.doesNotMatch(
      done.report.split('\n').find((line) => line.startsWith('next:')),
      /repair/,
      'the report never advertises a repair the server will not start',
    );
    assert.equal(done.verifyBaseline.reason, 'unparseable-output');
  } finally {
    h.finish();
  }
});

test('a green baseline with a failing result is a regression the worker can repair, using the raw verifier output', async () => {
  let round = 0;
  const h = await harness({
    verify: (call) => {
      if (!call.isResult) return spec([], 0);
      round += 1;
      return round === 1 ? unparseable() : spec([], 0);
    },
  });
  try {
    const started = await start(h);
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    assert.equal(h.workers.length, 2, 'a real regression is repairable');
    assert.equal(h.workers[1].defects[0], 'Verifier failed:\nboom\n', 'with no parseable names the defect is the raw output');
    assert.equal(h.calls.filter((call) => !call.isResult).length, 1);
  } finally {
    h.finish();
  }
});

test('long verifier output reaches the repair worker as its failing lines and tail, not its head', async () => {
  let round = 0;
  const noise = 'a passing line of runner output\n'.repeat(400);
  const stdout = `${noise}a.ts(1,1): error TS2304: early\n${noise}a.ts(9,1): error TS2304: last\nBuild stopped.\n`;
  const long = () => ({ command: 'verify', verdict: 'FAIL', result: { code: 1, sandbox: 'macos', stdout, stderr: 'a warning\n' } });
  const h = await harness({
    verify: (call) => {
      if (!call.isResult) return spec([], 0);
      round += 1;
      return round === 1 ? long() : spec([], 0);
    },
  });
  try {
    const started = await start(h);
    await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    const [defect] = h.workers[1].defects;
    assert.match(defect, /^Verifier failed:\nstderr:\na warning/);
    assert.match(defect, /Failing lines:\na\.ts\(1,1\): error TS2304: early\n/);
    assert.ok(defect.endsWith('error TS2304: last\nBuild stopped.\n'), defect.slice(-200));
    assert.ok(defect.length <= 4000, String(defect.length));
  } finally {
    h.finish();
  }
});

test('a regression against a green baseline is recorded with its parsed names and never passes', async () => {
  const h = await harness({
    verify: (call) => (call.isResult ? spec(['now broken']) : spec([], 0)),
    worker: async () => ({ status: 'DONE' }),
  });
  try {
    const started = await start(h, { maxRepairRounds: 0 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    const baseline = (await h.m.store.get(started.jobId)).verify.baseline;
    assert.equal(baseline.status, 'compared');
    assert.equal(baseline.regression, true);
    assert.deepEqual(baseline.newFailures, ['now broken']);
    assert.match(
      done.report,
      /baseline-diff: the untouched snapshot passed but the result failed \(exit 1\) · 1 failing test\(s\) parsed\n {2}\| now broken/,
    );
  } finally {
    h.finish();
  }
});

test('a baseline run that times out or whose worktree cannot be made is inconclusive, never a pass', async () => {
  const timedOut = await harness({
    verify: (call) =>
      call.isResult
        ? spec(['old A'])
        : { command: 'verify', verdict: 'FAIL', result: { code: null, timedOut: true, sandbox: 'macos', stdout: '✖ old A\n' } },
  });
  try {
    const started = await start(timedOut);
    const done = await timedOut.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    assert.equal(timedOut.workers.length, 1);
    assert.equal((await timedOut.m.store.get(started.jobId)).verify.baseline.reason, 'baseline-timed-out');
    assert.match(done.report, /raise verifierTimeoutSec/);
    assert.equal(worktrees(timedOut.repo).length, 1);
  } finally {
    timedOut.finish();
  }

  const throwing = await harness({
    verify: (call) => {
      if (call.isResult) return spec(['old A']);
      throw new Error('runner exploded');
    },
  });
  try {
    const started = await start(throwing);
    const done = await throwing.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    assert.equal(throwing.workers.length, 1);
    const job = await throwing.m.store.get(started.jobId);
    assert.equal(job.verify.baseline.reason, 'baseline-unavailable');
    assert.equal(job.verifyBaselineWorkspacePath, undefined);
    assert.equal(worktrees(throwing.repo).length, 1, 'the baseline worktree is removed even when the runner throws');
  } finally {
    throwing.finish();
  }

  const noWorktree = await harness({ verify: () => spec(['old A']), config: { failCreateAfter: 1 } });
  try {
    const started = await start(noWorktree);
    const done = await noWorktree.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    assert.equal(noWorktree.calls.length, 1, 'no baseline run without a baseline worktree');
    assert.equal((await noWorktree.m.store.get(started.jobId)).verify.baseline.reason, 'baseline-unavailable');
  } finally {
    noWorktree.finish();
  }
});

test('a baseline run that did not finish is never cached: a later verification measures the snapshot again', async () => {
  const timeout = { command: 'verify', verdict: 'FAIL', result: { code: null, timedOut: true, sandbox: 'macos', stdout: '✖ old A\n' } };
  for (const failure of ['timeout', 'no-worktree', 'throw']) {
    let baselines = 0;
    const h = await harness({
      verify: (call) => {
        if (call.isResult) return spec(['old A']);
        baselines += 1;
        if (baselines > 1 || failure === 'no-worktree') return spec(['old A']);
        if (failure === 'throw') throw new Error('runner exploded');
        return timeout;
      },
      // Creates: 1 is the worker's worktree, 2 the first baseline copy.
      config: failure === 'no-worktree' ? { failCreateAt: [2] } : {},
    });
    try {
      const started = await start(h);
      const first = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
      assert.equal(first.status, 'VERIFY_FAILED', failure);
      assert.equal((await h.m.store.get(started.jobId)).verify.baseline.status, 'inconclusive', failure);
      const createsAfterFirst = h.creates();

      await h.m.repair(started.jobId, ['measure the snapshot again']);
      const second = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
      assert.equal(second.status, 'DONE_VERIFIED', `${failure}: ${JSON.stringify((await h.m.store.get(started.jobId)).verify?.baseline)}`);
      const job = await h.m.store.get(started.jobId);
      assert.equal(job.verify.baseline.baseline.cached, false, failure);
      assert.equal(job.verify.baseline.baseline.failures, 1, failure);
      assert.equal(h.calls.filter((call) => !call.isResult).length, failure === 'no-worktree' ? 1 : 2, failure);
      assert.ok(h.creates() > createsAfterFirst, `${failure}: the second verification created a fresh baseline worktree`);
      assert.equal(worktrees(h.repo).length, 1, failure);
    } finally {
      h.finish();
    }
  }
});

test('cancelling during the baseline run ends CANCELLED and leaves no baseline worktree', async () => {
  let enteredBaseline;
  const entered = new Promise((resolve) => {
    enteredBaseline = resolve;
  });
  const h = await harness({
    verify: async (call) => {
      if (call.isResult) return spec(['old A']);
      enteredBaseline();
      await new Promise((resolve) => call.options.signal.addEventListener('abort', resolve, { once: true }));
      return {
        command: 'verify',
        verdict: 'FAIL',
        result: { code: null, signal: 'SIGTERM', cancelled: true, sandbox: 'macos', stdout: '' },
      };
    },
  });
  try {
    const started = await start(h);
    await entered;
    assert.equal(
      (await h.m.store.get(started.jobId)).verifyBaselineWorkspacePath,
      h.calls[1].options.cwd,
      'the copy is recorded before it is used',
    );
    await h.m.cancel(started.jobId);
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'CANCELLED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyBaselineWorkspacePath, undefined);
    assert.equal(existsSync(h.calls[1].options.cwd), false);
    assert.equal(worktrees(h.repo).length, 1);
    assert.equal(existsSync(join(h.repo, 'src', 'new.txt')), false, 'a cancelled job never integrates');
    assert.equal(h.workers.length, 1);
  } finally {
    h.finish();
  }
});

test('crash recovery removes an orphaned baseline worktree and refuses a forged path', async () => {
  const h = await harness({ verify: () => spec([]) });
  const forged = await mkdtemp(join(tmpdir(), 'offload-forged-baseline-'));
  try {
    write(join(forged, 'precious.txt'), 'keep\n');
    const started = await start(h);
    assert.equal((await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC })).status, 'DONE_VERIFIED');
    const job = await h.m.store.get(started.jobId);
    const orphan = createIsolatedWorktree({ repoPath: h.repo, baselineTree: job.before });
    assert.equal(worktrees(h.repo).length, 2);
    await h.m.store.update(started.jobId, { verifyBaselineWorkspacePath: orphan.path });
    assert.equal(await h.m.cleanupWorkspace(started.jobId), true);
    assert.equal(existsSync(orphan.path), false, 'the orphan copy is removed');
    assert.equal(worktrees(h.repo).length, 1);
    assert.equal((await h.m.store.get(started.jobId)).verifyBaselineWorkspacePath, undefined);

    await h.m.store.update(started.jobId, { verifyBaselineWorkspacePath: forged });
    assert.equal(await h.m.cleanupWorkspace(started.jobId), false, 'a path outside the server-created layout is rejected');
    assert.equal(await readFile(join(forged, 'precious.txt'), 'utf8'), 'keep\n');
    const after = await h.m.store.get(started.jobId);
    assert.equal(after.verifyBaselineWorkspacePath, forged, 'the field stays so the failure is visible and retryable');
    assert.match(after.workspaceCleanupError, /could not be completed/);
  } finally {
    cleanup(forged);
    h.finish();
  }
});

test('verifier options: the baseline mode defaults to a 300 s limit per run, runs share one sandbox shape, and the standard mode is unchanged', async () => {
  const withMode = async (extra) => {
    const h = await harness({ verify: (call) => (call.isResult ? spec(['old A', 'new B']) : spec(['old A'])) });
    try {
      const started = await start(h, { maxRepairRounds: 0, denyRead: ['secret/**'], extraWritable: ['cache/**'], ...extra });
      await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
      return h.calls;
    } finally {
      h.finish();
    }
  };
  const shape = (call) => ({
    denyRead: call.options.denyRead,
    writable: call.options.writablePaths.map((path) => relative(call.options.cwd, path)),
    readable: call.options.readablePaths.length,
    requireSandbox: call.options.requireSandbox,
    allowNetwork: call.options.allowNetwork,
  });
  const defaults = await withMode({});
  assert.equal(defaults.length, 2);
  assert.deepEqual(
    defaults.map((call) => call.options.timeoutSec),
    [300, 300],
  );
  assert.deepEqual(shape(defaults[0]), shape(defaults[1]));
  assert.deepEqual(shape(defaults[0]).writable, [join('src', '**'), join('cache', '**')]);
  assert.equal(defaults[0].options.requireSandbox, true);
  assert.deepEqual(shape(defaults[0]).denyRead, ['secret/**']);
  assert.equal(typeof defaults[0].options.onOutput, 'function');
  assert.equal(typeof defaults[1].options.onOutput, 'function');

  const explicit = await withMode({ verifierTimeoutSec: 120 });
  assert.deepEqual(
    explicit.map((call) => call.options.timeoutSec),
    [120, 120],
  );

  const standard = await withMode({ verifierMode: undefined });
  assert.equal(standard.length, 1, 'the standard verifier never runs a baseline');
  assert.equal(Object.hasOwn(standard[0].options, 'timeoutSec'), false, 'the standard verifier keeps the runner default');
  assert.equal(Object.hasOwn(standard[0].options, 'onOutput'), false);
  assert.equal(Object.hasOwn(standard[0].options, 'outputCap'), false);
  const standardTimeout = await withMode({ verifierMode: 'standard', verifierTimeoutSec: 45 });
  assert.equal(standardTimeout[0].options.timeoutSec, 45);
  assert.equal(Object.hasOwn(standardTimeout[0].options, 'onOutput'), false);
});

test('an environment failure introduced with the new failures wins, but the same noise in the snapshot is not blamed', async () => {
  const eperm = "Error: EPERM: operation not permitted, mkdtemp '/tmp/zzz-XXXXXX'";
  // New environment failure: the snapshot has no such line.
  const fresh = await harness({
    verify: (call) => (call.isResult ? spec(['old A', 'new B'], 1, `${eperm}\n`) : spec(['old A'])),
  });
  try {
    const started = await start(fresh);
    const done = await fresh.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    assert.equal(fresh.workers.length, 1, 'no repair round for an environment failure');
    assert.equal(done.verifyEnvironment.kind, 'temp-dir-denied');
    assert.match(done.report, /Hard-coded \/tmp is not writable in the verifier/);
  } finally {
    fresh.finish();
  }

  // The same environment line already appears in the untouched snapshot's run:
  // it did not cause the new failure, so the worker may still repair it.
  let round = 0;
  const preexisting = await harness({
    verify: (call) => {
      if (!call.isResult) return spec(['old A'], 1, `${eperm}\n`);
      round += 1;
      return round === 1 ? spec(['old A', 'new B'], 1, `${eperm}\n`) : spec(['old A'], 1, `${eperm}\n`);
    },
  });
  try {
    const started = await start(preexisting);
    const done = await preexisting.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    assert.equal(preexisting.workers.length, 2);
    assert.deepEqual(defectLines(preexisting.workers[1].defects[0]), ['- new B']);
  } finally {
    preexisting.finish();
  }
});

test('a run that stopped early is inconclusive: identical transcripts never become DONE_VERIFIED', async () => {
  // Real pytest -x output: the run stops at the first (pre-existing) failure and never reaches the worker's new test.
  const pytestX = (command, stdout) => ({
    command,
    verdict: 'FAIL',
    result: { code: 1, sandbox: 'macos', durationMs: 5, stdout, stderr: '' },
  });
  const stopped = [
    '=========================== short test summary info ============================',
    'FAILED test_a.py::test_old_fail - assert False',
    '!!!!!!!!!!!!!!!!!!!!!!!!!! stopping after 1 failures !!!!!!!!!!!!!!!!!!!!!!!!!!!',
    '1 failed in 0.01s',
    '',
  ].join('\n');
  const cases = [
    ['pytest -x', 'verify', () => pytestX('verify', stopped)],
    // go prints nothing about -failfast: the command flag is what marks the run.
    ['go -failfast', 'go test -failfast ./...', () => spec(['TestOld'])],
  ];
  for (const [name, testCommand, output] of cases) {
    const h = await harness({ verify: () => output() });
    try {
      const started = await start(h, { testCommand });
      const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
      assert.equal(done.status, 'VERIFY_FAILED', name);
      assert.equal(h.workers.length, 1, `${name}: no repair round`);
      const job = await h.m.store.get(started.jobId);
      assert.equal(job.verify.baseline.status, 'inconclusive', name);
      assert.equal(job.verify.baseline.reason, 'stopped-early', name);
      assert.match(done.report, /baseline-diff: INCONCLUSIVE \(stopped-early\)/, name);
      assert.match(done.report, /--no-fail-fast/, name);
    } finally {
      h.finish();
    }
  }
  // A snapshot run that stopped early lists only the failures it reached, so the result's extra name is not
  // proven new: no repair round is spent on it.
  const partial = await harness({ verify: (call) => (call.isResult ? spec(['old A', 'new B']) : spec(['old A'])) });
  try {
    const started = await start(partial, { testCommand: 'go test -failfast ./...' });
    const done = await partial.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    assert.equal(partial.workers.length, 1);
    assert.equal((await partial.m.store.get(started.jobId)).verify.baseline.reason, 'stopped-early');
  } finally {
    partial.finish();
  }
  // The same two runs without a stop marker or flag still compare and pass.
  const clean = await harness({ verify: () => spec(['TestOld']) });
  try {
    const started = await start(clean, { testCommand: 'go test ./...' });
    assert.equal((await clean.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC })).status, 'DONE_VERIFIED');
  } finally {
    clean.finish();
  }
});

test('a baseline that cannot be compared keeps the shared environment failure instead of blaming the worker', async () => {
  const missing = "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zz-missing' imported from /x/a.js\n";
  const out = () => ({ command: 'verify', verdict: 'FAIL', result: { code: 1, sandbox: 'macos', stdout: '', stderr: missing } });
  const h = await harness({ verify: () => out() });
  try {
    const started = await start(h);
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verify.baseline.status, 'inconclusive', 'neither run printed a recognised failure list');
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    assert.equal(done.verifyEnvironment.kind, 'missing-package');
    assert.equal(h.workers.length, 1);
  } finally {
    h.finish();
  }
});

test('mixed environment noise classifies the same in both runs whatever order it prints', async () => {
  const other = "Error: EPERM: operation not permitted, open '/opt/homebrew/etc/openssl@3/openssl.cnf'";
  const temp = "Error: EPERM: operation not permitted, mkdtemp '/tmp/zzz-XXXXXX'";
  let round = 0;
  const h = await harness({
    verify: (call) => {
      if (!call.isResult) return spec(['old A'], 1, `${temp}\n${other}\n`);
      round += 1;
      // The result prints the unrelated denial first; the snapshot printed the temp one first.
      return round === 1 ? spec(['old A', 'new B'], 1, `${other}\n${temp}\n`) : spec(['old A'], 1, `${temp}\n${other}\n`);
    },
  });
  try {
    const started = await start(h);
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED', 'the shared noise is not blamed, so the worker repairs the new failure');
    assert.deepEqual(defectLines(h.workers[1].defects[0]), ['- new B']);
  } finally {
    h.finish();
  }
});

test('a job cancelled just before the baseline run never creates a baseline worktree', async () => {
  let id;
  const h = await harness({
    verify: async (call) => {
      assert.equal(call.isResult, true, 'the baseline run must not start');
      // The result run finishes normally, then the job is cancelled before its baseline run begins.
      await h.m.cancel(id);
      return spec(['old A']);
    },
  });
  try {
    const started = await start(h);
    id = started.jobId;
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'CANCELLED');
    assert.equal(h.creates(), 1, 'only the worker workspace was created');
    assert.equal(h.calls.length, 1);
    assert.equal(worktrees(h.repo).length, 1);
  } finally {
    h.finish();
  }
});

test('baseline-diff validation, public echo and durable round trip', async () => {
  const base = { task: 'x', ownedPaths: ['src/**'], testCommand: 'true' };
  assert.doesNotThrow(() => validateJobRequest({ ...base, verifierMode: 'baseline-diff', verifierTimeoutSec: 5 }));
  assert.doesNotThrow(() => validateJobRequest({ ...base, verifierMode: 'standard', verifierTimeoutSec: 1800 }));
  assert.throws(
    () => validateJobRequest({ ...base, verifierMode: 'Baseline-Diff' }),
    /^Error: verifierMode must be standard or baseline-diff$/,
  );
  for (const verifierTimeoutSec of [4, 1801, 5.5, '9', Number.POSITIVE_INFINITY])
    assert.throws(
      () => validateJobRequest({ ...base, verifierTimeoutSec }),
      /^Error: verifierTimeoutSec must be an integer from 5 to 1800$/,
    );
  assert.throws(
    () => validateJobRequest({ ...base, verifierMode: 'baseline-diff', unsafePolicyOnlyVerifier: true }),
    /baseline-diff verification requires the macOS sandbox and cannot use unsafePolicyOnlyVerifier/,
  );
  assert.throws(
    () => validateJobRequest({ task: 'r', mode: 'report', verifierMode: 'baseline-diff' }),
    /report jobs do not use verifier sandbox options/,
  );
  assert.throws(
    () => validateJobRequest({ task: 'r', mode: 'report', verifierTimeoutSec: 60 }),
    /report jobs do not use verifier sandbox options/,
  );

  // A manager with no isolated worktrees cannot run a baseline.
  const repo = makeRepo();
  const plain = new JobManager({
    store: new JobStore({ gitDir: await mkdtemp(join(tmpdir(), 'offload-baseline-plain-')) }),
    snapshots: gitSnapshots(),
    worker: { run: async () => ({ status: 'DONE' }) },
    config: { repoPath: repo, git: { branch: async () => 'main', head: async () => 'a'.repeat(40) } },
  });
  try {
    await assert.rejects(
      () => plain.start({ ...base, repoPath: repo, verifierMode: 'baseline-diff' }),
      /baseline-diff verification requires an isolated private worktree/,
    );
    await assert.rejects(
      () => plain.start({ task: 'x', ownedPaths: ['src/**'], repoPath: repo, verifierMode: 'baseline-diff' }),
      /baseline-diff verification requires a testCommand/,
    );
    assert.equal(
      plain.public({ id: 'j', repoPath: repo, status: 'DONE_VERIFIED', verifierMode: 'baseline-diff' }).verifierMode,
      'baseline-diff',
    );
    assert.equal(Object.hasOwn(plain.public({ id: 'j', repoPath: repo, status: 'DONE_VERIFIED' }), 'verifierMode'), false);
    const hostile = plain.public({
      id: 'j',
      repoPath: repo,
      status: 'VERIFY_FAILED',
      verify: {
        baseline: {
          mode: 'baseline-diff',
          status: 'compared',
          newFailureCount: 3,
          newFailures: ['evil\n\u001b[31mred', ...Array.from({ length: 80 }, (_, index) => `n${index}`)],
          preexisting: -4,
          secret: 'leak',
          reason: 'Not Valid!',
        },
      },
    });
    assert.equal(hostile.verifyBaseline.newFailures.length, 50);
    assert.equal(hostile.verifyBaseline.newFailures[0], 'evil red');
    assert.equal(hostile.verifyBaseline.preexisting, 0);
    assert.equal(Object.hasOwn(hostile.verifyBaseline, 'secret'), false);
    assert.equal(Object.hasOwn(hostile.verifyBaseline, 'reason'), false);
    assert.equal(
      plain.public({ id: 'j', repoPath: repo, status: 'X', verify: { baseline: { mode: 'other', status: 'compared' } } }).verifyBaseline,
      undefined,
    );
  } finally {
    cleanup(repo);
  }
});

test(
  'end to end with the real sandboxed runner: node:test output flows through the streaming parser',
  {
    skip: !HOMEBREW_NODE ? 'requires a Homebrew Node on macOS' : !sandboxAvailable() && MACOS_SANDBOX_SKIP_REASON,
  },
  async () => {
    const run = async ({ added, expectStatus, expectNew }) => {
      const repo = makeRepo();
      write(join(repo, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
      write(
        join(repo, 'test', 'old.test.mjs'),
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('always failing', () => assert.equal(1, 2));\n",
      );
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'old failing test']);
      const gitDir = await mkdtemp(join(tmpdir(), 'offload-baseline-e2e-'));
      const m = new JobManager({
        store: new JobStore({ gitDir }),
        snapshots: gitSnapshots(),
        worker: {
          run: async (job) => {
            write(join(job.workspacePath, 'test', 'new.test.mjs'), added);
            return { status: 'DONE' };
          },
        },
        runner: new Runner({ defaults: { sandbox: true } }),
        config: {
          repoPath: repo,
          git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
          applyPatch: gitPatchApplier,
          isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
        },
      });
      try {
        const started = await m.start({
          task: 'add a test',
          ownedPaths: ['test/new.test.mjs'],
          repoPath: repo,
          testCommand: 'node --test test/old.test.mjs test/new.test.mjs',
          verifierMode: 'baseline-diff',
          maxRepairRounds: 0,
        });
        const done = await m.wait(started.jobId, { timeoutSec: TERMINAL_WAIT_SEC });
        const job = await m.store.get(started.jobId);
        assert.equal(done.status, expectStatus, JSON.stringify(job.verify?.baseline));
        assert.equal(job.verify.result.sandbox, 'macos');
        assert.equal(job.verify.baseline.status, 'compared');
        assert.equal(job.verify.baseline.preexisting, 1);
        assert.equal(job.verify.baseline.baseline.failures, 1);
        assert.deepEqual(job.verify.baseline.newFailures, expectNew);
        assert.equal(job.verify.baseline.format, 'node-spec');
        assert.equal(job.verifyBaselineWorkspacePath, undefined);
        assert.equal(worktrees(repo).length, 1);
      } finally {
        cleanup(repo);
      }
    };
    await run({
      added: "import test from 'node:test';\ntest('fresh passing', () => {});\n",
      expectStatus: 'DONE_VERIFIED',
      expectNew: [],
    });
    await run({
      added: "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fresh failing', () => assert.equal(1, 2));\n",
      expectStatus: 'VERIFY_FAILED',
      expectNew: ['fresh failing'],
    });
  },
);

test('a timed-out or unsandboxed result run skips the baseline and keeps the standard outcome', async () => {
  let round = 0;
  const timedOut = await harness({
    verify: () => {
      round += 1;
      return round === 1
        ? { command: 'verify', verdict: 'FAIL', result: { code: null, timedOut: true, sandbox: 'macos', stdout: '✖ partial\n' } }
        : spec([]);
    },
  });
  try {
    const started = await start(timedOut);
    const done = await timedOut.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED', 'a result timeout keeps the ordinary repair path');
    assert.equal(timedOut.calls.filter((call) => !call.isResult).length, 0, 'a timeout proves nothing, so no baseline is run');
    assert.equal(timedOut.workers.length, 2);
    assert.equal(timedOut.workers[1].defects[0].startsWith('Verifier failed:\n'), true);
  } finally {
    timedOut.finish();
  }

  const unsandboxed = await harness({
    verify: () => ({ command: 'verify', verdict: 'FAIL', result: { code: 1, sandbox: 'policy-only', stdout: '✖ x\nℹ fail 1\n' } }),
  });
  try {
    const started = await start(unsandboxed);
    const done = await unsandboxed.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    assert.equal(unsandboxed.calls.length, 1);
    assert.equal((await unsandboxed.m.store.get(started.jobId)).verify.baseline.reason, 'sandbox-unavailable');
    assert.match(done.report, /baseline-diff: skipped \(the verifier did not run under the macOS sandbox\)/);
  } finally {
    unsandboxed.finish();
  }
});

/**
 * `node --test` (Node 26) output for `denied` sandbox-refused fixture tests and
 * `passing` tests: details appear only in the end-of-run recap.
 */
const denied = (count, durationMs, { passing = 0, code = 1 } = {}) => {
  const names = Array.from({ length: count }, (_, index) => (index % 2 ? `fixture repo ${index}` : `spawns worker ${index}`));
  const recap = names.flatMap((name, index) => [
    `test at test/suite.test.mjs:${index + 3}:1`,
    `✖ ${name} (1ms)`,
    index % 2 ? '  Error: fatal: not a git repository (or any of the parent directories): .git' : '  Error: spawn git EPERM',
    "    code: 'EPERM',",
    '',
  ]);
  return {
    command: 'verify',
    verdict: code === 0 ? 'PASS' : 'FAIL',
    result: {
      code,
      sandbox: 'macos',
      durationMs,
      stdout: [
        ...names.map((name) => `✖ ${name} (1ms)`),
        ...Array.from({ length: passing }, (_, index) => `✔ passes ${index} (1ms)`),
        `ℹ tests ${count + passing}`,
        `ℹ pass ${passing}`,
        `ℹ fail ${count}`,
        '',
        '✖ failing tests:',
        '',
        ...recap,
      ].join('\n'),
      stderr: '',
    },
  };
};
// A 60 KiB test file: at the default 200 ms/KiB its runs are expected to take at least 12 s.
const SUITE = 'node --test test/suite.test.mjs';
const SUITE_SOURCE = `// fixture\n${'x'.repeat(60 * 1024)}\n`;
const withSuite = () => {
  const repo = makeRepo();
  write(join(repo, 'test', 'suite.test.mjs'), SUITE_SOURCE);
  return repo;
};

test('identical sandbox-denial failures that dominate two implausibly fast runs end VERIFY_ENV_FAILED, never DONE_VERIFIED', async () => {
  const h = await harness({ repo: withSuite(), verify: () => denied(70, 40, { passing: 11 }) });
  try {
    const started = await start(h, { testCommand: SUITE });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verify.verdict, 'FAIL', 'the plain "no new failures" comparison is not turned into a pass');
    assert.equal(job.verify.baseline.status, 'inconclusive');
    assert.equal(job.verify.baseline.reason, 'environment-dominated');
    assert.equal(job.verify.baseline.preexisting, 70);
    assert.equal(job.verify.baseline.expectedMs, Math.round((Buffer.byteLength(SUITE_SOURCE) / 1024) * 200));
    assert.equal(job.verifyEnvironment.kind, 'sandbox-dominated');
    assert.equal(job.applied, undefined, 'nothing is integrated on an environment failure');
    assert.equal(h.workers.length, 1, 'no repair round is spent');
    assert.equal(done.verifyBaseline.reason, 'environment-dominated');
    assert.deepEqual(
      [done.verifyBaseline.result.passed, done.verifyBaseline.result.detailedFailures, done.verifyBaseline.result.deniedFailures],
      [11, 70, 70],
    );
    assert.equal(done.verifyEnvironment.kind, 'sandbox-dominated');
    assert.match(
      done.report,
      /verify: `verify` FAIL \(exit 1\) · baseline-diff INCONCLUSIVE \(environment-dominated\): 70 identical failure\(s\)/,
    );
    assert.match(
      done.report,
      /baseline-diff: INCONCLUSIVE \(environment-dominated\) - 70 failing now vs 70 in the untouched snapshot, 11 passing/,
    );
    assert.doesNotMatch(done.report, /tolerated/);
  } finally {
    h.finish();
  }
});

test('a fast suite whose tests mostly pass keeps tolerating its few sandbox-refused fixtures as DONE_VERIFIED', async () => {
  const h = await harness({ repo: withSuite(), verify: () => denied(2, 110, { passing: 200 }) });
  try {
    const started = await start(h, { testCommand: SUITE });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    assert.equal(done.verifyBaseline.status, 'compared');
    assert.match(done.report, /via baseline-diff: 2 pre-existing failure\(s\) tolerated, 0 new/);
    assert.doesNotMatch(done.report, /environment-dominated/);
  } finally {
    h.finish();
  }
});

test('the same denial failures in runs that took as long as the files suggest still compare as DONE_VERIFIED', async () => {
  const h = await harness({ repo: withSuite(), verify: () => denied(70, 5_000, { passing: 11 }) });
  try {
    const started = await start(h, { testCommand: SUITE });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    assert.equal(done.verifyBaseline.status, 'compared');
    assert.doesNotMatch(done.report, /environment-dominated|verify duration warning/);
  } finally {
    h.finish();
  }
});

test('configured thresholds are validated and recorded per job, and a low msPerKiB keeps the comparison', async () => {
  const h = await harness({ repo: withSuite(), verify: () => denied(70, 40, { passing: 11 }) });
  try {
    await assert.rejects(start(h, { testCommand: SUITE, verifierDuration: { minFraction: 2 } }), /verifierDuration must be/);
    await assert.rejects(start(h, { testCommand: SUITE, verifierDuration: { other: 1 } }), /verifierDuration must be/);
    // 60 KiB at 1 ms/KiB expects 60 ms; 25% of that is under the 40 ms runs.
    const started = await start(h, { testCommand: SUITE, verifierDuration: { msPerKiB: 1 } });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    assert.deepEqual((await h.m.store.get(started.jobId)).verifierDuration, { msPerKiB: 1 });
  } finally {
    h.finish();
  }
});

test('a zero fraction turns off both the dominated check and the duration warnings', async () => {
  const h = await harness({
    repo: withSuite(),
    verify: (call) => denied(70, call.isResult ? 40 : 2_000, { passing: 11 }),
  });
  try {
    // At the default fraction the 40 ms result run would warn against the 2 s snapshot run.
    const started = await start(h, { testCommand: SUITE, verifierDuration: { minFraction: 0 } });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED');
    assert.equal(done.verifyDurationWarnings, undefined);
    assert.doesNotMatch(done.report, /verify duration warning|environment-dominated/);
  } finally {
    h.finish();
  }
});

test('a result run far shorter than the untouched-snapshot run carries a duration warning', async () => {
  const h = await harness({
    verify: (call) => ({
      ...spec(['suite > old A']),
      result: { ...spec(['suite > old A']).result, durationMs: call.isResult ? 100 : 2_000 },
    }),
  });
  try {
    const started = await start(h);
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'DONE_VERIFIED', 'the warning is advisory');
    assert.deepEqual(done.verifyDurationWarnings, [
      { run: 'result', durationMs: 100, expectedMs: 2_000, source: 'snapshot', minFraction: 0.25 },
    ]);
    assert.match(
      done.report,
      /verify duration warning: the result run took 0\.1s, under 25% of the 2s expected from the untouched-snapshot run/,
    );
  } finally {
    h.finish();
  }
});

test('a passing run far shorter than recent passing runs of the same command warns; a timed-out run does not', async () => {
  let next = { code: 0, durationMs: 40_000 };
  const h = await harness({
    verify: () => ({
      command: 'verify',
      verdict: next.code === 0 && !next.timedOut ? 'PASS' : 'FAIL',
      result: { sandbox: 'macos', stdout: '', stderr: '', ...next },
    }),
  });
  const run = async () => h.m.wait((await start(h, { verifierMode: 'standard', maxRepairRounds: 0 })).jobId, { timeoutSec: TIMEOUT_SEC });
  try {
    const first = await run();
    assert.equal(first.status, 'DONE_VERIFIED');
    assert.equal(first.verifyDurationWarnings, undefined, 'no history yet');
    next = { code: 0, durationMs: 1_000 };
    const second = await run();
    assert.equal(second.status, 'DONE_VERIFIED');
    assert.deepEqual(second.verifyDurationWarnings, [
      { run: 'result', durationMs: 1_000, expectedMs: 40_000, source: 'history', minFraction: 0.25 },
    ]);
    assert.match(
      second.report,
      /verify duration warning: the result run took 1s, under 25% of the 40s expected from the median of recent passing runs/,
    );
    next = { code: null, durationMs: 1_000, timedOut: true };
    const third = await run();
    assert.notEqual(third.status, 'DONE_VERIFIED');
    assert.equal(third.verifyDurationWarnings, undefined, 'a run that was stopped is not judged by its length');
  } finally {
    h.finish();
  }
});

test('Core records Config.verifier thresholds on write jobs as server-derived settings, never on report jobs', async () => {
  const repo = withSuite();
  const config = {
    default: 'test',
    profiles: { test: { provider: 'test', model: 'test-model' } },
    providers: { test: { type: 'openai-chat', keyRef: 'env:IGNORED', baseUrl: 'https://example.test' } },
    limits: { maxTurns: 2, timeoutMinutes: 1, maxUsd: 1 },
  };
  const coreWith = (verifier) =>
    createCore({
      config: {
        loaded: { disabled: false, repoConfig: {}, config: { ...config, ...(verifier ? { verifier } : {}) } },
        skillHealth: (options) => installedSkillHealth({ ...options, home: repo, env: {} }),
        probeVerifierTemp: async () => ({ status: 'writable' }),
        isolation: { create: createIsolatedWorktree, open: openIsolatedWorktree, cleanup: cleanupIsolatedWorktree },
      },
      worker: { run: async () => ({ status: 'DONE', summary: 'ok' }) },
      runner: { verify: async (command) => ({ command, verdict: 'PASS', result: { code: 0, sandbox: 'macos' } }) },
    });
  const configured = coreWith({ minDurationFraction: 0.1, expectedMsPerKiB: 40 });
  const plain = coreWith();
  try {
    const job = await configured.start({ task: 'x', ownedPaths: ['src/**'], repoPath: repo, testCommand: SUITE });
    await configured.wait(job.jobId, { repoPath: repo, timeoutSec: TERMINAL_WAIT_SEC });
    assert.deepEqual((await configured.manager.store.get(job.jobId)).verifierDuration, { minFraction: 0.1, msPerKiB: 40 });
    const report = await configured.start({ mode: 'report', task: 'analyze', repoPath: repo });
    await configured.wait(report.jobId, { repoPath: repo, timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal((await configured.manager.store.get(report.jobId)).verifierDuration, undefined);
    // A caller cannot supply its own thresholds.
    const forged = await plain.start({
      task: 'x',
      ownedPaths: ['src/**'],
      repoPath: repo,
      testCommand: SUITE,
      verifierDuration: { minFraction: 0 },
    });
    await plain.wait(forged.jobId, { repoPath: repo, timeoutSec: TERMINAL_WAIT_SEC });
    assert.equal((await plain.manager.store.get(forged.jobId)).verifierDuration, undefined);
  } finally {
    await configured.shutdown({ timeoutMs: 2_000 });
    await plain.shutdown({ timeoutMs: 2_000 });
    cleanup(repo);
  }
});

/**
 * A standard-mode verifier run cannot compare against a snapshot, so the only
 * evidence that its failures are the sandbox and not the change is the run
 * itself: denial-dominated failures plus a corroboration that it never got to
 * test the code. No repair round can change what the sandbox denies.
 */
test('standard mode: denial-dominated failures at 40ms on a 60 KiB suite end VERIFY_ENV_FAILED with no repair round', async () => {
  const h = await harness({ repo: withSuite(), verify: () => denied(70, 40, { passing: 11 }) });
  try {
    const started = await start(h, { testCommand: SUITE, verifierMode: 'standard' });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verify.verdict, 'FAIL');
    assert.equal(job.verify.baseline, undefined, 'no snapshot comparison is recorded in standard mode');
    assert.equal(job.verifyEnvironment.kind, 'sandbox-dominated');
    assert.match(job.verifyEnvironment.detail, /^70 of 70 failing test\(s\) printed a sandbox denial as their error/);
    assert.match(job.verifyEnvironment.detail, /corroborated by a run far shorter than the tested files suggest\./);
    assert.equal(h.workers.length, 1, 'no repair round is spent');
    assert.equal(h.calls.length, 1, 'and no baseline run either');
    assert.equal(done.verifyEnvironment.kind, 'sandbox-dominated');
    assert.match(done.report, /verifier environment: 70 of 70 failing test\(s\)/);
  } finally {
    h.finish();
  }
});

// A suite that probes the host's processes, as the incident's node --test did.
const CHILD_PROCESS_SOURCE = `import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
export const identity = () => promisify(execFile)('ps', ['-p', String(process.pid), '-o', 'lstart']);
// fixture
${'x'.repeat(60 * 1024)}
`;
const withChildProcessSuite = () => {
  const repo = makeRepo();
  write(join(repo, 'test', 'suite.test.mjs'), CHILD_PROCESS_SOURCE);
  return repo;
};

test('standard mode: a slow denial-dominated run that the start-time preflight flagged for child processes still ends VERIFY_ENV_FAILED', async () => {
  const h = await harness({ repo: withChildProcessSuite(), verify: () => denied(70, 600_000, { passing: 11 }) });
  try {
    const started = await start(h, { testCommand: SUITE, verifierMode: 'standard' });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verify.result.durationMs, 600_000, 'the run was not fast');
    assert.equal(
      (job.verifierPreflight?.warnings ?? []).some((warning) => warning.code === 'child-process'),
      true,
      'the start-time preflight warned about the suite spawning child processes',
    );
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    assert.equal(job.verifyEnvironment.kind, 'sandbox-dominated');
    assert.match(job.verifyEnvironment.detail, /corroborated by the start-time preflight child-process\/process-inspection warning\./);
    assert.doesNotMatch(job.verifyEnvironment.detail, /far shorter|duration warning/);
    assert.equal(h.workers.length, 1, 'no repair round is spent');
    assert.match(done.report, /verifier environment/);
  } finally {
    h.finish();
  }
});

// Ordinary test failures: the details are assertions, not sandbox denials.
const ASSERTION_OUTPUT = `✖ adds (1ms)
✔ subtracts (1ms)
ℹ tests 2
ℹ pass 1
ℹ fail 1

✖ failing tests:

test at test/suite.test.mjs:3:1
✖ adds (1ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  
  3 !== 4
`;
const assertionFailure = () => ({
  command: 'verify',
  verdict: 'FAIL',
  result: { code: 1, sandbox: 'macos', durationMs: 40, stdout: ASSERTION_OUTPUT, stderr: '' },
});

test('standard mode: ordinary assertion failures are still repaired', async () => {
  let verifyCalls = 0;
  const h = await harness({
    repo: withSuite(),
    verify: (call) => {
      // The untouched snapshot passes: the failure is the change's, so it is repaired.
      if (!call.isResult) return spec([], 0);
      verifyCalls += 1;
      return verifyCalls === 1 ? assertionFailure() : spec([], 0);
    },
  });
  try {
    const started = await start(h, { testCommand: SUITE, verifierMode: 'standard' });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(verifyCalls, 2);
    assert.equal(snapshotCalls(h).length, 1, 'the unchanged failing test cost one snapshot run, which did not excuse it');
    assert.equal(h.workers.length, 2, 'one repair round');
    assert.equal(done.status, 'DONE_VERIFIED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment, undefined);
    assert.match(h.workers[1].defects[0], /^Verifier failed:/);
    assert.match(h.workers[1].defects[0], /AssertionError/);
    assert.doesNotMatch(done.report, /sandbox-dominated|verifier environment/);
  } finally {
    h.finish();
  }
});

// A standard-mode suite whose passes outnumber its failures and whose failures
// print no sandbox denial: only the job's own diff and the untouched snapshot
// can show that a repair round cannot help.
const TEST_FILE = `import { describe, it } from 'node:test';
describe('suite', () => {
  it('old A', () => {
    check('a');
  });
  it('old B', () => {
    check('b');
  });
});
`;
const withTestFile = () => {
  const repo = makeRepo();
  write(join(repo, 'src', 't.test.mjs'), TEST_FILE);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'tests']);
  return repo;
};
const OLD = ['suite > old A', 'suite > old B'];
const snapshotCalls = (h) => h.calls.filter((call) => !call.isResult);
const editOldA = (job) => {
  write(join(job.workspacePath, 'src', 't.test.mjs'), TEST_FILE.replace("check('a');", "check('a2');"));
  return { status: 'DONE' };
};

test('standard mode: failures in tests the job did not change that fail identically on the snapshot end VERIFY_ENV_FAILED with no repair round', async () => {
  const h = await harness({ repo: withTestFile(), verify: () => spec(OLD) });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verify.verdict, 'FAIL', 'never flipped to a pass');
    assert.equal(job.verifyEnvironment.kind, 'preexisting-unchanged');
    assert.equal(
      job.verifyEnvironment.detail,
      '2 failing test(s), none changed by this job, fail identically on the untouched start snapshot (suite > old A; suite > old B); a repair round cannot fix them: check them in the primary checkout',
    );
    assert.equal(job.verify.baseline.status, 'compared');
    assert.equal(job.verify.baseline.newFailureCount, 0);
    assert.equal(job.verify.baseline.preexisting, 2);
    assert.equal(job.verify.baseline.baseline.failures, 2);
    assert.equal(job.rounds || 0, 0);
    assert.equal(h.workers.length, 1, 'no repair round is spent');
    assert.equal(snapshotCalls(h).length, 1, 'one run of the untouched snapshot');
    assert.equal(h.calls.length, 2);
    assert.equal(done.verifyEnvironment.kind, 'preexisting-unchanged');
    assert.match(done.report, /verifier environment: 2 failing test\(s\), none changed by this job/);
    assert.match(
      done.report.split('\n').find((line) => line.startsWith('next:')),
      /· apply \(after your own check\)/,
    );
  } finally {
    h.finish();
  }
});

test('standard mode: a failing test whose body the job edited takes the ordinary repair path with no snapshot run', async () => {
  const h = await harness({ repo: withTestFile(), verify: () => spec(OLD), worker: editOldA });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment, undefined);
    assert.equal(job.verify.baseline, undefined);
    assert.equal(job.rounds, 1);
    assert.equal(h.workers.length, 2, 'the repair round ran');
    assert.equal(snapshotCalls(h).length, 0, 'the snapshot was never run');
  } finally {
    h.finish();
  }
});

test('standard mode: a new failure absent on the snapshot takes the ordinary repair path', async () => {
  const h = await harness({ repo: withTestFile(), verify: (call) => spec(call.isResult ? [...OLD, 'suite > new C'] : OLD) });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment, undefined);
    assert.equal(job.verify.baseline, undefined, 'the unfavourable comparison is not recorded');
    assert.equal(job.rounds, 1);
    assert.equal(h.workers.length, 2);
    assert.equal(snapshotCalls(h).length, 1, 'the snapshot run is cached across rounds');
  } finally {
    h.finish();
  }
});

test('standard mode: unparseable output keeps the ordinary repair path with no snapshot run', async () => {
  const h = await harness({ repo: withTestFile(), verify: () => unparseable() });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment, undefined);
    assert.equal(job.rounds, 1);
    assert.equal(h.workers.length, 2);
    assert.equal(snapshotCalls(h).length, 0);
  } finally {
    h.finish();
  }
});

const OK_TEST_FILE = `import { it } from 'node:test';
it('fine', () => {});
`;
const withTwoSuites = () => {
  const repo = withTestFile();
  write(join(repo, 'src', 'ok.test.mjs'), OK_TEST_FILE);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'second suite']);
  return repo;
};

test('standard mode: a preexisting-unchanged failure in one of two suites records the applyThenVerify command that excludes it', async () => {
  const h = await harness({ repo: withTwoSuites(), verify: () => spec(OLD) });
  try {
    const started = await start(h, {
      verifierMode: 'standard',
      maxRepairRounds: 1,
      testCommand: 'node --test src/t.test.mjs src/ok.test.mjs',
    });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment.kind, 'preexisting-unchanged');
    // No failure output names a file, so the suite is found by the leaf name literal.
    assert.equal(job.verifyEnvironment.applyThenVerify, 'node --test src/ok.test.mjs');
    assert.deepEqual(job.verifyEnvironment.excludes, ['src/t.test.mjs']);
    assert.equal(job.verifyEnvironment.narrowing, undefined);
    assert.equal(job.verifyEnvironment.failingTests, undefined, 'the scratch failing-test list is never stored');
    assert.equal(done.verifyEnvironment.applyThenVerify, 'node --test src/ok.test.mjs');
    assert.match(
      done.report,
      /The only check that can pass in the verifier now excludes src\/t\.test\.mjs: after reviewing the diff, call offload_apply with applyThenVerify `node --test src\/ok\.test\.mjs`, and run the excluded suite\(s\) yourself in the primary checkout\./,
    );
    assert.ok(
      done.report
        .split('\n')
        .find((line) => line.startsWith('next:'))
        .startsWith('next: offload_apply with applyThenVerify `node --test src/ok.test.mjs` · '),
      'the narrowed apply is the first next action',
    );
  } finally {
    h.finish();
  }
});

test('standard mode: when every suite the command names fails, the narrowing reason and excludes are recorded instead of a command', async () => {
  const h = await harness({ repo: withTwoSuites(), verify: () => spec(OLD) });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1, testCommand: 'node --test src/t.test.mjs' });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment.kind, 'preexisting-unchanged');
    assert.equal(job.verifyEnvironment.applyThenVerify, undefined);
    assert.deepEqual(job.verifyEnvironment.excludes, ['src/t.test.mjs']);
    assert.equal(job.verifyEnvironment.narrowing, 'every test file the command names would be dropped');
    assert.match(
      done.report,
      /No narrowed command could be derived \(every test file the command names would be dropped\): drop src\/t\.test\.mjs from the check by hand, or run the suite in the primary and pass verifiedBy\./,
    );
    assert.match(
      done.report.split('\n').find((line) => line.startsWith('next:')),
      /^next: (?!offload_apply with applyThenVerify)/,
    );
  } finally {
    h.finish();
  }
});

// The three harness runs below share nothing, so they run concurrently and add
// about one harness's time to this long file instead of three.
test.describe('standard mode: fixed-failure and silent-PASS reporting', { concurrency: true }, () => {
  test.it('standard mode: a preexisting-unchanged job that fixed some snapshot failures says so and keeps the counts', async () => {
    const snapshot = [...OLD, 'suite > gone C'];
    const h = await harness({ repo: withTestFile(), verify: (call) => spec(call.isResult ? OLD : snapshot) });
    try {
      const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
      const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
      assert.equal(done.status, 'VERIFY_ENV_FAILED');
      const job = await h.m.store.get(started.jobId);
      assert.equal(job.verifyEnvironment.kind, 'preexisting-unchanged');
      assert.equal(job.verifyEnvironment.fixed, 1);
      assert.equal(job.verifyEnvironment.snapshotFailures, 3);
      assert.ok(
        job.verifyEnvironment.detail.endsWith('; this job fixed 1 of the 3 failure(s) the untouched start snapshot had and added none'),
      );
      assert.equal(done.verifyEnvironment.fixed, 1);
      assert.equal(done.verifyEnvironment.snapshotFailures, 3);
      assert.ok(
        done.report.includes(
          'This job fixed 1 of the 3 failing test(s) on the start snapshot and added no new failure; the 2 still failing were already failing before it.',
        ),
      );
    } finally {
      h.finish();
    }
  });

  const SILENT_WARNING = 'verify warning: the testCommand exited 0 with no output';
  const passRun = (stdout, stderr = '') => ({
    command: 'verify',
    verdict: 'PASS',
    result: { code: 0, sandbox: 'macos', durationMs: 7, stdout, stderr },
  });

  test.it('standard mode: a PASS with no output is flagged silentPass and the report warns; the status is unchanged', async () => {
    const h = await harness({ verify: () => passRun('  \n', '\n') });
    try {
      const started = await start(h, { verifierMode: 'standard' });
      const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
      assert.equal(done.status, 'DONE_VERIFIED');
      const job = await h.m.store.get(started.jobId);
      assert.equal(job.verify.verdict, 'PASS');
      assert.equal(job.verify.silentPass, true);
      assert.ok(done.report.split('\n').some((line) => line.startsWith(`${SILENT_WARNING}, so no test may have run`)));
    } finally {
      h.finish();
    }
  });

  test.it('standard mode: a PASS with output carries no silentPass flag and no warning', async () => {
    const h = await harness({ verify: () => passRun('# pass 2\n') });
    try {
      const started = await start(h, { verifierMode: 'standard' });
      const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
      assert.equal(done.status, 'DONE_VERIFIED');
      const job = await h.m.store.get(started.jobId);
      assert.equal(job.verify.silentPass, undefined);
      assert.equal(done.report.split('\n').filter((line) => line.startsWith('verify warning:')).length, 0);
    } finally {
      h.finish();
    }
  });
});

// A hard-coded /tmp mkdtemp denial in the failure output classifies the run
// temp-dir-denied before the snapshot comparison is considered.
const TEMP_DENIAL = "Error: EPERM: operation not permitted, mkdtemp '/tmp/job-run-staging-abc'\n";
const TEMP_SUFFIX = '; their failures are temp-dir-denied (hard-coded system temp path)';
const TEMP_ADVICE_SENTENCE =
  'Hard-coded /tmp is not writable in the verifier; tests must use os.tmpdir()/$TMPDIR and forward the environment to child processes.';

test('standard mode: temp-dir-denied failures that are unchanged and identical on the snapshot end preexisting-unchanged with the cause, tolerate names and fixed count', async () => {
  const snapshot = [...OLD, 'suite > gone C'];
  const h = await harness({ repo: withTestFile(), verify: (call) => spec(call.isResult ? OLD : snapshot, 1, TEMP_DENIAL) });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment.kind, 'preexisting-unchanged');
    assert.equal(job.verifyEnvironment.cause, 'temp-dir-denied');
    assert.deepEqual(job.verifyEnvironment.tolerate, OLD);
    assert.equal(job.verifyEnvironment.fixed, 1);
    assert.equal(job.verifyEnvironment.snapshotFailures, 3);
    assert.ok(job.verifyEnvironment.detail.endsWith(TEMP_SUFFIX));
    assert.equal(done.verifyEnvironment.cause, 'temp-dir-denied');
    assert.deepEqual(done.verifyEnvironment.tolerate, OLD);
    assert.equal(h.workers.length, 1, 'no repair round is spent');
    assert.equal(snapshotCalls(h).length, 1);
    assert.ok(done.report.includes(TEMP_ADVICE_SENTENCE));
    assert.ok(
      done.report.includes(
        'This job fixed 1 of the 3 failing test(s) on the start snapshot and added no new failure; the 2 still failing were already failing before it.',
      ),
    );
    assert.ok(
      done.report.includes(
        ' Or apply with applyThenVerify `verify` and applyThenVerifyTolerate ["suite > old A", "suite > old B"] after confirming they fail only on the hard-coded temp path.',
      ),
    );
  } finally {
    h.finish();
  }
});

test('standard mode: temp-dir-denied failures in a test the job edited stay temp-dir-denied', async () => {
  const h = await harness({ repo: withTestFile(), verify: () => spec(OLD, 1, TEMP_DENIAL), worker: editOldA });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment.kind, 'temp-dir-denied');
    assert.equal(job.verifyEnvironment.cause, undefined);
    assert.equal(job.verifyEnvironment.tolerate, undefined);
    assert.ok(!job.verifyEnvironment.detail.endsWith(TEMP_SUFFIX));
    assert.equal(done.verifyEnvironment.kind, 'temp-dir-denied');
  } finally {
    h.finish();
  }
});

// ✗ lines are not a format the builtin collector reads, unlike `FAIL <name>` (go).
const CUSTOM_TEMPLATES = { failureLine: '✗ {file} › {name}', summaryLine: '[TEST RUNNER] {passed} passed, {failed} failed' };
const customRun = (extra = '') => ({
  command: 'verify',
  verdict: 'FAIL',
  result: {
    code: 1,
    sandbox: 'macos',
    durationMs: 7,
    stdout: `✗ src/t.test.mjs › old A\n✗ src/t.test.mjs › old B\n${extra}[TEST RUNNER] 5 passed, 2 failed\n`,
    stderr: '',
  },
});

test('standard mode: an unparsed custom runner with no repo testOutput records the suggested testOutput on the environment and in the report', async () => {
  const h = await harness({ repo: withTestFile(), verify: () => customRun(TEMP_DENIAL) });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    // Intentionally changed: a temp-dir-denied run whose failures are unchanged and identical
    // on the snapshot is now compared with templates inferred from the run's own output.
    assert.equal(job.verifyEnvironment.kind, 'preexisting-unchanged');
    assert.equal(job.verifyEnvironment.cause, 'temp-dir-denied');
    assert.equal(job.verifyEnvironment.testOutputInferred, true);
    assert.deepEqual(job.verifyEnvironment.tolerate, INCIDENT_NAMES);
    assert.deepEqual(job.verifyEnvironment.testOutputSuggestion, CUSTOM_TEMPLATES);
    assert.deepEqual(done.verifyEnvironment.testOutputSuggestion, CUSTOM_TEMPLATES);
    assert.equal(snapshotCalls(h).length, 1, 'the snapshot was run and compared');
    assert.ok(
      done.report.includes(
        `adding "testOutput": {"failureLine": "✗ {file} › {name}", "summaryLine": "[TEST RUNNER] {passed} passed, {failed} failed"} to .offload.json would make them explicit.`,
      ),
    );
  } finally {
    h.finish();
  }
});

test('standard mode: with a repo .offload.json testOutput, a custom runner is compared and classified preexisting-unchanged', async () => {
  const repo = withTestFile();
  write(join(repo, '.offload.json'), JSON.stringify({ testOutput: CUSTOM_TEMPLATES }));
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'testOutput']);
  const h = await harness({ repo, verify: () => customRun(TEMP_DENIAL) });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment.kind, 'preexisting-unchanged');
    assert.equal(job.verifyEnvironment.cause, 'temp-dir-denied');
    assert.equal(job.verifyEnvironment.testOutputSuggestion, undefined, 'the repo already sets testOutput');
    assert.equal(snapshotCalls(h).length, 1, 'the snapshot was run and compared');
    assert.equal(h.workers.length, 1);
  } finally {
    h.finish();
  }
});

// The incident's runner shape: `FAIL <file> :: <name>:` plus a bracketed summary.
const INCIDENT_TEMPLATES = { failureLine: 'FAIL {file} :: {name}:', summaryLine: '[TEST RUNNER] {passed} passed, {failed} failed' };
const incidentRun = (extra = '') => ({
  command: 'verify',
  verdict: 'FAIL',
  result: {
    code: 1,
    sandbox: 'macos',
    durationMs: 7,
    stdout: `FAIL src/t.test.mjs :: old A:\nFAIL src/t.test.mjs :: old B:\n${extra}[TEST RUNNER] 5 passed, 2 failed\n`,
    stderr: '',
  },
});
const INCIDENT_NAMES = ['src/t.test.mjs :: old A', 'src/t.test.mjs :: old B'];

test('standard mode: the incident runner output without repo testOutput gets the exact suggested templates', async () => {
  const h = await harness({ repo: withTestFile(), verify: () => incidentRun(TEMP_DENIAL) });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    // Intentionally changed: the temp-dir-denied failures are now named from inferred templates.
    assert.equal(job.verifyEnvironment.kind, 'preexisting-unchanged');
    assert.equal(job.verifyEnvironment.cause, 'temp-dir-denied');
    assert.equal(job.verifyEnvironment.testOutputInferred, true);
    assert.deepEqual(job.verifyEnvironment.tolerate, INCIDENT_NAMES);
    assert.deepEqual(job.verifyEnvironment.testOutputSuggestion, INCIDENT_TEMPLATES);
    assert.match(job.verifyEnvironment.detail, /; failure names were inferred from the runner output \(no \.offload\.json testOutput\)$/);
    assert.equal(snapshotCalls(h).length, 1, 'the snapshot was run once');
    assert.equal(h.workers.length, 1, 'no repair round was spent');
    assert.ok(
      done.report.includes(
        `adding "testOutput": {"failureLine": "FAIL {file} :: {name}:", "summaryLine": "[TEST RUNNER] {passed} passed, {failed} failed"} to .offload.json would make them explicit.`,
      ),
    );
    assert.ok(done.report.includes("The failure names were inferred from the runner's output (no .offload.json testOutput)"));
  } finally {
    h.finish();
  }
});

test('standard mode: failures that are not temp-dir-denied keep the previous behaviour with no repo testOutput', async () => {
  const h = await harness({ repo: withTestFile(), verify: () => incidentRun() });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    const job = await h.m.store.get(started.jobId);
    assert.notEqual(job.verifyEnvironment?.kind, 'preexisting-unchanged');
    assert.equal(job.verifyEnvironment?.testOutputInferred, undefined);
    assert.equal(snapshotCalls(h).length, 0, 'no snapshot comparison was attempted for an unparsed custom runner');
    assert.equal(done.verifyEnvironment?.testOutputInferred, undefined);
  } finally {
    h.finish();
  }
});

const RUNNER_SOURCE = [
  "import s0 from './tests/diag.js';",
  'let passed = 0;',
  'let failed = 0;',
  'for (const t of s0) {',
  '  try {',
  '    t.run();',
  '    passed += 1;',
  '  } catch {',
  '    failed += 1;',
  '    console.log(`FAIL ${t.file} :: ${t.name}:`);',
  '  }',
  '}',
  'console.log(`[TEST RUNNER] ${passed} passed, ${failed} failed`);',
  '',
].join('\n');
const RUNNER_COMMAND = 'node --import ./scripts/stubs/register.mjs scripts/test-runner.js';
const runnerRepo = (testOutput) => {
  const repo = makeRepo();
  write(join(repo, 'scripts/stubs/register.mjs'), '');
  write(join(repo, 'scripts/test-runner.js'), RUNNER_SOURCE);
  write(
    join(repo, 'scripts/tests/diag.js'),
    "import { mkdtempSync } from 'node:fs';\nexport default [{ name: 'd', run: () => mkdtempSync('/tmp/diag-') }];\n",
  );
  if (testOutput) write(join(repo, '.offload.json'), JSON.stringify({ testOutput }));
  return repo;
};
const runnerRequest = (h) => ({
  task: 'runner job',
  ownedPaths: ['scripts/tests/**'],
  repoPath: h.repo,
  testCommand: RUNNER_COMMAND,
  verifierMode: 'standard',
});

test('start: a blocked custom runner with no repo testOutput names the suggested testOutput on refusal and records it when accepted', async () => {
  const h = await harness({ repo: runnerRepo(), verify: () => unparseable(0) });
  try {
    await assert.rejects(
      () => h.m.start(runnerRequest(h), { launch: false }),
      (error) => {
        assert.match(error.message, /verifier preflight refused the start/);
        assert.ok(
          error.message.includes(
            `failureLine "FAIL {file} :: {name}:", summaryLine "[TEST RUNNER] {passed} passed, {failed} failed" were inferred from the runner source`,
          ) && error.message.includes('with no .offload.json edit needed'),
          error.message,
        );
        return true;
      },
    );
    const accepted = await h.m.start({ ...runnerRequest(h), acceptVerifierBlockers: true }, { launch: false });
    assert.equal(accepted.verifierPreflight.blockersAccepted, true);
    assert.equal(accepted.verifierPreflight.customRunner, 'scripts/test-runner.js');
    assert.deepEqual(accepted.verifierPreflight.testOutputSuggestion, { ...INCIDENT_TEMPLATES, inferred: 'runner-source' });
    const stored = await h.m.store.get(accepted.jobId);
    assert.deepEqual(stored.verifierPreflight.testOutputSuggestion, { ...INCIDENT_TEMPLATES, inferred: 'runner-source' });
    await h.m.cancel(accepted.jobId);
  } finally {
    h.finish();
  }
});

test('start: a repo .offload.json testOutput suppresses the runner-source suggestion', async () => {
  const h = await harness({ repo: runnerRepo(INCIDENT_TEMPLATES), verify: () => unparseable(0) });
  try {
    await assert.rejects(
      () => h.m.start(runnerRequest(h), { launch: false }),
      (error) => {
        assert.match(error.message, /verifier preflight refused the start/);
        assert.equal(error.message.includes('"testOutput"'), false, error.message);
        return true;
      },
    );
    const accepted = await h.m.start({ ...runnerRequest(h), acceptVerifierBlockers: true }, { launch: false });
    assert.equal(accepted.verifierPreflight.blockersAccepted, true);
    assert.equal(accepted.verifierPreflight.testOutputSuggestion, undefined);
    await h.m.cancel(accepted.jobId);
  } finally {
    h.finish();
  }
});

test('standard mode: the incident runner with a repo testOutput and a /tmp denial is preexisting-unchanged with the temp-dir cause and tolerate names', async () => {
  const repo = withTestFile();
  write(join(repo, '.offload.json'), JSON.stringify({ testOutput: INCIDENT_TEMPLATES }));
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'incident testOutput']);
  const h = await harness({ repo, verify: () => incidentRun(TEMP_DENIAL) });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment.kind, 'preexisting-unchanged');
    assert.equal(job.verifyEnvironment.cause, 'temp-dir-denied');
    assert.deepEqual(job.verifyEnvironment.tolerate, INCIDENT_NAMES);
    assert.equal(job.verifyEnvironment.testOutputSuggestion, undefined);
    assert.equal(snapshotCalls(h).length, 1);
    assert.equal(h.workers.length, 1);
    assert.ok(
      done.report.includes(
        ' Or apply with applyThenVerify `verify` and applyThenVerifyTolerate ["src/t.test.mjs :: old A", "src/t.test.mjs :: old B"] after confirming they fail only on the hard-coded temp path.',
      ),
    );
  } finally {
    h.finish();
  }
});

test('standard mode: the incident runner with a repo testOutput and no sandbox denial is compared as preexisting-unchanged', async () => {
  const repo = withTestFile();
  write(join(repo, '.offload.json'), JSON.stringify({ testOutput: INCIDENT_TEMPLATES }));
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'incident testOutput']);
  const h = await harness({ repo, verify: () => incidentRun() });
  try {
    const started = await start(h, { verifierMode: 'standard', maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verifyEnvironment.kind, 'preexisting-unchanged');
    assert.equal(job.verifyEnvironment.cause, undefined);
    assert.deepEqual(job.verifyEnvironment.tolerate, INCIDENT_NAMES);
  } finally {
    h.finish();
  }
});

// baseline-diff with a custom runner: templates inferred from its source, a refusal when nothing can parse it.
const DENIED_TMP = "Error: EPERM: operation not permitted, mkdir '/tmp/fixture'";
const runnerOutput = (names, passed = 3) => ({
  command: 'verify',
  verdict: 'FAIL',
  result: {
    code: 1,
    sandbox: 'macos',
    durationMs: 7,
    stdout: `${names.map((name) => `FAIL a.js :: ${name}:\n  ${DENIED_TMP}`).join('\n')}\n[TEST RUNNER] ${passed} passed, ${names.length} failed\n`,
    stderr: '',
  },
});
const baselineRunnerRequest = (extra = {}) => ({
  task: 'baseline runner job',
  ownedPaths: ['src/**'],
  testCommand: RUNNER_COMMAND,
  verifierMode: 'baseline-diff',
  maxRepairRounds: 1,
  ...extra,
});
const plainRunnerRepo = (source = "console.log('plain');\n") => {
  const repo = makeRepo();
  write(join(repo, 'scripts/plain-runner.js'), source);
  return repo;
};
const PLAIN_COMMAND = 'node scripts/plain-runner.js';

test('baseline-diff with an inferable custom runner applies the templates to both runs and names the new failure', async () => {
  const h = await harness({
    repo: runnerRepo(),
    verify: (call) => (call.isResult ? runnerOutput(['shared A', 'shared B', 'brand new']) : runnerOutput(['shared A', 'shared B'])),
  });
  try {
    const started = await h.m.start({ ...baselineRunnerRequest(), repoPath: h.repo });
    assert.deepEqual(started.verifierPreflight.testOutputSuggestion, { ...INCIDENT_TEMPLATES, inferred: 'runner-source', applied: true });
    await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    const job = await h.m.store.get(started.jobId);
    const lines = verifierPreflightLines(job.verifierPreflight).join('\n');
    assert.ok(lines.includes('applied testOutput templates inferred from the runner source to both verifier runs'), lines);
    assert.equal(lines.includes('baseline-diff cannot parse'), false);
    assert.equal(job.verifierPreflight.testOutputSuggestion.applied, true);
    assert.equal(job.verify.baseline.status, 'compared');
    assert.deepEqual(job.verify.baseline.newFailures, ['a.js :: brand new']);
    assert.equal(job.verify.baseline.preexisting, 2);
    assert.equal(job.verify.baseline.newFailureCount, 1);
    assert.equal(job.verify.baseline.baseline.failures, 2);
    assert.equal(job.verify.verdict, 'FAIL');
    // The temp denials the snapshot shares do not turn a new failure into VERIFY_ENV_FAILED.
    assert.equal(job.status, 'VERIFY_FAILED');
  } finally {
    h.finish();
  }
});

test('baseline-diff with a repo testOutput keeps using it and adds no runner-source suggestion', async () => {
  const h = await harness({
    repo: runnerRepo(INCIDENT_TEMPLATES),
    verify: (call) => (call.isResult ? runnerOutput(['shared A', 'brand new']) : runnerOutput(['shared A'])),
  });
  try {
    const started = await h.m.start({ ...baselineRunnerRequest(), repoPath: h.repo });
    assert.equal(started.verifierPreflight.testOutputSuggestion, undefined);
    assert.equal(
      verifierPreflightLines((await h.m.store.get(started.jobId)).verifierPreflight)
        .join('\n')
        .includes('cannot parse'),
      false,
    );
    await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verify.baseline.status, 'compared');
    assert.deepEqual(job.verify.baseline.newFailures, ['a.js :: brand new']);
  } finally {
    h.finish();
  }
});

test('baseline-diff refuses an unparseable, unowned runner before a job exists, and acceptVerifierBlockers overrides with a warning', async () => {
  const h = await harness({ repo: plainRunnerRepo(), verify: () => unparseable(1) });
  try {
    const request = baselineRunnerRequest({ testCommand: PLAIN_COMMAND, repoPath: h.repo });
    await assert.rejects(
      () => h.m.start(request, { launch: false }),
      (error) => {
        assert.match(error.message, /would end INCONCLUSIVE \(unparseable-output\)/);
        assert.match(error.message, /acceptVerifierBlockers: true/);
        assert.match(error.message, /"testOutput"/);
        return true;
      },
    );
    assert.equal((await h.m.store.list({ limit: 100 })).length, 0, 'no job was created');
    const accepted = await h.m.start({ ...request, acceptVerifierBlockers: true }, { launch: false });
    assert.equal(accepted.verifierPreflight.blockersAccepted, true);
    assert.match(accepted.verifierPreflight.baselineDiffNote, /baseline-diff will be inconclusive/);
    await h.m.cancel(accepted.jobId);
  } finally {
    h.finish();
  }
});

test('baseline-diff does not refuse an owned runner or one that mentions a parseable format, but warns', async () => {
  for (const [source, extra] of [
    ["console.log('plain');\n", { ownedPaths: ['src/**', 'scripts/plain-runner.js'] }],
    ["// runs node:test under the hood\nconsole.log('plain');\n", {}],
  ]) {
    const h = await harness({ repo: plainRunnerRepo(source), verify: () => unparseable(1) });
    try {
      const started = await h.m.start(baselineRunnerRequest({ testCommand: PLAIN_COMMAND, repoPath: h.repo, ...extra }), { launch: false });
      assert.equal(started.verifierPreflight.blockersAccepted, undefined);
      assert.match(started.verifierPreflight.baselineDiffNote, /baseline-diff may be inconclusive/);
      await h.m.cancel(started.jobId);
    } finally {
      h.finish();
    }
  }
});

test('an unparseable baseline-diff comparison lists new and also-in-snapshot failure lines in the record and report', async () => {
  const h = await harness({
    repo: plainRunnerRepo(),
    verify: (call) => ({
      command: 'verify',
      verdict: 'FAIL',
      result: {
        code: 1,
        sandbox: 'macos',
        durationMs: 7,
        stdout: call.isResult ? '✗ shared one (4ms)\n✗ brand new one\n' : '✗ shared one (9ms)\n',
        stderr: '',
      },
    }),
  });
  try {
    const started = await h.m.start(
      baselineRunnerRequest({ testCommand: PLAIN_COMMAND, repoPath: h.repo, acceptVerifierBlockers: true, maxRepairRounds: 0 }),
    );
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verify.baseline.status, 'inconclusive');
    assert.equal(job.verify.baseline.reason, 'unparseable-output');
    assert.equal(job.verify.verdict, 'FAIL');
    assert.deepEqual(job.verify.baseline.unparsedFailures, { comparable: true, new: ['✗ brand new one'], shared: ['✗ shared one'] });
    assert.ok(done.report.includes('  | ✗ brand new one'), done.report);
    assert.ok(done.report.includes('  | ✗ shared one'), done.report);
    assert.match(done.report, /unparsed failure-shaped output lines not in the snapshot run output \(new\) \(not proven test names\):/);
    assert.match(done.report, /unparsed failure-shaped output lines also in the snapshot run output \(also in snapshot\)/);
  } finally {
    h.finish();
  }
});

/** node:test spec output whose only failure is `old` with the given error. */
const specWithError = (message) => ({
  command: 'verify',
  verdict: 'FAIL',
  result: {
    code: 1,
    sandbox: 'macos',
    durationMs: 7,
    stdout: `✖ fix me (1ms)\nℹ tests 4\nℹ pass 3\nℹ fail 1\n\n✖ failing tests:\n\ntest at t.test.mjs:3:1\n✖ fix me (1ms)\n  AssertionError [ERR_ASSERTION]: ${message}\n      at TestContext.<anonymous> (file:///x/t.test.mjs:4:5)\n`,
    stderr: '',
  },
});

test('a test that still fails with a different error is a changed failure: not DONE_VERIFIED, reported and repaired by name', async () => {
  const h = await harness({
    verify: (call) => (call.isResult ? specWithError('now fails on field b') : specWithError('failed on field a')),
  });
  try {
    const started = await start(h, { maxRepairRounds: 1 });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.equal(job.verify.verdict, 'FAIL');
    assert.equal(job.verify.baseline.status, 'compared');
    assert.equal(job.verify.baseline.newFailureCount, 0);
    assert.equal(job.verify.baseline.changedFailureCount, 1);
    const [changed] = job.verify.baseline.changedFailures;
    assert.equal(changed.name, 'fix me');
    assert.match(changed.before.headline, /failed on field a/);
    assert.match(changed.after.headline, /now fails on field b/);
    assert.match(done.report, /still failing, different error: fix me/);
    assert.match(done.report, /was: AssertionError \[ERR_ASSERTION\]: failed on field a/);
    assert.match(done.report, /now: AssertionError \[ERR_ASSERTION\]: now fails on field b/);
    assert.equal(h.workers.length, 2, 'the changed failure keeps ordinary repair eligibility');
    const text = h.workers[1].defects[0];
    assert.match(text, /still failing, different error/);
    assert.match(text, /- fix me\n {2}was: AssertionError \[ERR_ASSERTION\]: failed on field a/);
    assert.match(text, /\n {2}now: AssertionError \[ERR_ASSERTION\]: now fails on field b/);
  } finally {
    h.finish();
  }
});

test('the same failure with only volatile text different still ends DONE_VERIFIED', async () => {
  const h = await harness({
    verify: (call) => specWithError(`took ${call.isResult ? 12 : 98}.4ms for ${call.isResult ? 'aaaa1111bbbb2222' : 'cccc3333dddd4444'}`),
  });
  try {
    const started = await start(h);
    assert.equal((await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC })).status, 'DONE_VERIFIED');
  } finally {
    h.finish();
  }
});

test('standard mode: a custom runner /tmp denial takes clean tolerate names from the runner source and offers the full-command apply first', async () => {
  const denial = "Error: EPERM: operation not permitted, mkdtemp '/tmp/diag-'";
  const output = `FAIL tests/diag.js :: d: ${denial}\n[TEST RUNNER] 1 passed, 1 failed\n`;
  const h = await harness({
    repo: runnerRepo(),
    verify: () => ({ command: RUNNER_COMMAND, verdict: 'FAIL', result: { code: 1, sandbox: 'macos', stdout: output, stderr: '' } }),
  });
  try {
    git(h.repo, ['add', '.']);
    git(h.repo, ['commit', '-m', 'runner']);
    const started = await h.m.start({ ...runnerRequest(h), ownedPaths: ['src/**'], acceptVerifierBlockers: true });
    const done = await h.m.wait(started.jobId, { timeoutSec: TIMEOUT_SEC });
    assert.equal(done.status, 'VERIFY_ENV_FAILED');
    const job = await h.m.store.get(started.jobId);
    assert.deepEqual(job.verifyEnvironment.testOutputSuggestion, INCIDENT_TEMPLATES);
    assert.deepEqual(job.verifyEnvironment.tolerate, ['tests/diag.js :: d']);
    const next = done.report.split('\n').find((line) => line.startsWith('next:'));
    assert.ok(
      next.startsWith(`next: offload_apply with applyThenVerify \`${RUNNER_COMMAND}\` and applyThenVerifyTolerate ["tests/diag.js :: d"]`),
      done.report,
    );
  } finally {
    h.finish();
  }
});
