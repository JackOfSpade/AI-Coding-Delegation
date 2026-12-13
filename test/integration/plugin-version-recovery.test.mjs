import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../../src/store.mjs';
import { JobManager } from '../../src/job-manager.mjs';
import { gitPatchApplier, gitSnapshots } from '../../src/core.mjs';
import {
  cleanupIsolatedWorktree,
  createIsolatedWorktree,
  integrateRecordedTree,
  openIsolatedWorktree,
  pinJobTrees,
} from '../../src/worktree.mjs';
import { cleanup, git, makeRepo, write } from '../unit/helpers.mjs';

// Three gaps one real session hit, driven through a real isolated-worktree
// manager (only the worker and the command runner are injected):
// - a job that edits a SKILL.md could never end DONE_VERIFIED, because the
//   plugin manifests' content version was outside its scope;
// - a round that queued its one capped-output recovery and then stopped on its
//   budget reservation (the request never sent) could not be continued;
// - a named assertion correction needed a failed applyThenVerify first, and
//   was refused outright while a finish recovery was unresolved.

const WAIT_SEC = 55;
const CHECK = 'node check.js';
const REFRESH = 'node scripts/plugin-version.mjs';
const MANIFESTS = ['plugins/offload/plugin.json', 'plugins/offload/.codex-plugin/plugin.json'];
const SKILL = 'plugins/offload/skills/offload_economy/SKILL.md';
const STALE = '{ "version": "1.0.0+codex.0000000000000000" }\n';
const FRESH = '{ "version": "1.0.0+codex.1111111111111111" }\n';
const pass = (stdout = 'ok\n') => ({ command: CHECK, verdict: 'PASS', result: { code: 0, stdout, stderr: '', sandbox: 'macos' } });
const fail = (stderr = 'AssertionError: expected 42\n') => ({
  command: CHECK,
  verdict: 'FAIL',
  result: { code: 1, stdout: '', stderr, sandbox: 'macos' },
});

async function harness({ worker, check, plugin = false }) {
  const repo = makeRepo();
  if (plugin) {
    write(join(repo, 'scripts/plugin-version.mjs'), '// rewrites the manifests\n');
    for (const manifest of MANIFESTS) write(join(repo, manifest), STALE);
    write(join(repo, SKILL), 'old skill\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'plugin']);
  }
  const gitDir = await mkdtemp(`${tmpdir()}/offload-plugin-recovery-`);
  const counters = { runs: 0, checks: [], jobs: [] };
  const manager = new JobManager({
    store: new JobStore({ gitDir }),
    snapshots: gitSnapshots(),
    worker: {
      run: async (job, api) => {
        counters.runs += 1;
        counters.jobs.push(structuredClone(job));
        return worker(job, counters.runs, api);
      },
    },
    runner: {
      verify: async (command, options) => {
        counters.checks.push({ command, options });
        return check(command, options);
      },
    },
    config: {
      repoPath: repo,
      git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
      applyPatch: (...args) => gitPatchApplier(...args),
      isolation: {
        create: createIsolatedWorktree,
        open: openIsolatedWorktree,
        cleanup: cleanupIsolatedWorktree,
        integrateRecorded: integrateRecordedTree,
        pin: pinJobTrees,
      },
    },
  });
  const settle = (jobId) => manager.wait(jobId, { timeoutSec: WAIT_SEC, detail: 'full' });
  return { repo, manager, store: manager.store, counters, settle };
}
const nextLine = (report) => report.split('\n').find((line) => line.startsWith('next: ')) ?? '';
const nextItems = (report) =>
  nextLine(report)
    .slice('next: '.length)
    .split(' · ')
    .map((item) => item.trim());

// --- 1. plugin content version ------------------------------------------------

// The fake version script: rewrites both manifests in the worktree it runs in,
// as `npm run plugin:version` does, and prints the script's own "updated" line.
const pluginCheck = (command, options) => {
  if (command === REFRESH) {
    for (const manifest of MANIFESTS) write(join(options.cwd, manifest), FRESH);
    return pass('updated plugin.json, .codex-plugin/plugin.json to +codex.1111111111111111\n');
  }
  // The content-version check: fails while either manifest is stale.
  const stale = MANIFESTS.filter((manifest) => readFileSync(join(options.cwd, manifest), 'utf8') !== FRESH);
  return stale.length ? fail(`AssertionError: run npm run plugin:version after changing plugins/offload\n${stale.join('\n')}\n`) : pass();
};
const editSkill = async (job) => {
  write(join(job.workspacePath, SKILL), 'new skill\n');
  return { status: 'DONE', turns: 2, costUsd: 0.1 };
};

test('a job that owns a SKILL.md owns the plugin manifests implicitly, the server refreshes them before verifying, and the job ends DONE_VERIFIED', async () => {
  const h = await harness({ plugin: true, worker: editSkill, check: pluginCheck });
  try {
    const started = await h.manager.start({
      task: 'edit the skill',
      ownedPaths: ['plugins/offload/skills/**'],
      testCommand: CHECK,
      repoPath: h.repo,
    });
    assert.deepEqual((await h.store.get(started.jobId)).ownedPaths, ['plugins/offload/skills/**', ...MANIFESTS]);
    assert.deepEqual(started.impliedOwnedPaths, MANIFESTS);
    assert.equal(started.warnings.length, 1);
    assert.ok(started.warnings[0].startsWith(`implied ownership: ${MANIFESTS.join(', ')} added to ownedPaths`));
    const done = await h.settle(started.jobId);
    assert.equal(done.status, 'DONE_VERIFIED', done.report);
    // The refresh ran first, once, with the job's write scope (which covers the manifests).
    assert.deepEqual(
      h.counters.checks.map((call) => call.command),
      [REFRESH, CHECK],
    );
    const refreshCall = h.counters.checks[0];
    for (const manifest of MANIFESTS) assert.ok(refreshCall.options.writablePaths.includes(join(refreshCall.options.cwd, manifest)));
    assert.equal(refreshCall.options.requireSandbox, true);
    const job = await h.store.get(started.jobId);
    assert.deepEqual(job.pluginVersionRefresh, { status: 'updated', round: 0 });
    assert.deepEqual(job.verifierMutations ?? [], [], 'the refresh precedes the pre-verifier snapshot, so it is worker output');
    assert.deepEqual(done.pluginVersionRefresh, { status: 'updated', round: 0 });
    assert.ok(
      done.report
        .split('\n')
        .includes(
          `implied ownership: ${MANIFESTS.join(', ')} (plugin content-version manifests); plugin version: manifests rewritten by \`${REFRESH}\` in the worktree before verifying`,
        ),
    );
    // Integrated: the primary carries the skill edit and the refreshed manifests.
    assert.equal(readFileSync(join(h.repo, SKILL), 'utf8'), 'new skill\n');
    for (const manifest of MANIFESTS) assert.equal(readFileSync(join(h.repo, manifest), 'utf8'), FRESH);
  } finally {
    await h.manager.shutdown?.();
    cleanup(h.repo);
  }
});

test('without the version script nothing is implied and no refresh runs', async () => {
  const h = await harness({ plugin: true, worker: editSkill, check: pluginCheck });
  try {
    git(h.repo, ['rm', '-q', 'scripts/plugin-version.mjs']);
    git(h.repo, ['commit', '-q', '-m', 'no script']);
    const started = await h.manager.start({
      task: 'edit the skill',
      ownedPaths: ['plugins/offload/skills/**'],
      testCommand: CHECK,
      repoPath: h.repo,
      maxRepairRounds: 0,
    });
    assert.deepEqual((await h.store.get(started.jobId)).ownedPaths, ['plugins/offload/skills/**']);
    assert.equal(started.impliedOwnedPaths, undefined);
    assert.equal(started.warnings, undefined);
    const done = await h.settle(started.jobId);
    assert.equal(done.status, 'VERIFY_FAILED');
    assert.deepEqual(
      h.counters.checks.map((call) => call.command),
      [CHECK],
    );
    assert.equal(done.pluginVersionRefresh, undefined);
    assert.ok(!done.report.split('\n').some((line) => line.startsWith('implied ownership:') || line.startsWith('plugin version:')));
  } finally {
    await h.manager.shutdown?.();
    cleanup(h.repo);
  }
});

test('a job that owns only unrelated paths implies nothing, and one that already owns the manifests gets no warning', async () => {
  const h = await harness({ plugin: true, worker: async () => ({ status: 'DONE' }), check: () => pass() });
  try {
    const unrelated = await h.manager.start({ task: 'w', ownedPaths: ['src/**'], repoPath: h.repo }, { launch: false });
    assert.deepEqual((await h.store.get(unrelated.jobId)).ownedPaths, ['src/**']);
    assert.equal(unrelated.impliedOwnedPaths, undefined);
    await h.manager.cancel(unrelated.jobId);
    const explicit = await h.manager.start({ task: 'w', ownedPaths: ['plugins/offload/**'], repoPath: h.repo }, { launch: false });
    assert.deepEqual((await h.store.get(explicit.jobId)).ownedPaths, ['plugins/offload/**']);
    assert.equal(explicit.impliedOwnedPaths, undefined);
    assert.equal(explicit.warnings, undefined);
    await h.manager.cancel(explicit.jobId);
  } finally {
    await h.manager.shutdown?.();
    cleanup(h.repo);
  }
});

test('a job whose ownedPaths already cover the manifests is refreshed too, but only when it changed the plugin', async () => {
  const h = await harness({
    plugin: true,
    worker: async (job) => {
      if (job.task === 'edit the skill') return editSkill(job);
      write(join(job.workspacePath, 'plugins/notes.md'), 'unrelated\n');
      return { status: 'DONE', turns: 1, costUsd: 0.1 };
    },
    check: (command, options) => (options.cwd && command === REFRESH ? pluginCheck(command, options) : pass()),
  });
  try {
    const run = async (task) => {
      const started = await h.manager.start({ task, ownedPaths: ['plugins/**'], testCommand: CHECK, repoPath: h.repo });
      assert.equal(started.impliedOwnedPaths, undefined);
      return h.settle(started.jobId);
    };
    const unrelated = await run('add a note');
    assert.equal(unrelated.status, 'DONE_VERIFIED', unrelated.report);
    assert.equal(unrelated.pluginVersionRefresh, undefined);
    assert.deepEqual(
      h.counters.checks.map((call) => call.command),
      [CHECK],
    );
    const done = await run('edit the skill');
    assert.equal(done.status, 'DONE_VERIFIED', done.report);
    assert.deepEqual(done.pluginVersionRefresh, { status: 'updated', round: 0 });
    assert.deepEqual(
      h.counters.checks.map((call) => call.command),
      [CHECK, REFRESH, CHECK],
    );
    for (const manifest of MANIFESTS) assert.equal(readFileSync(join(h.repo, manifest), 'utf8'), FRESH);
  } finally {
    await h.manager.shutdown?.();
    cleanup(h.repo);
  }
});

test('a failing refresh is recorded and leaves the verifier to report the stale version', async () => {
  const h = await harness({
    plugin: true,
    worker: editSkill,
    check: (command, options) =>
      command === REFRESH
        ? { command, verdict: 'FAIL', result: { code: 2, stdout: '', stderr: 'boom\n', sandbox: 'macos' } }
        : pluginCheck(command, options),
  });
  try {
    const started = await h.manager.start({
      task: 'edit the skill',
      ownedPaths: ['plugins/offload/skills/**'],
      testCommand: CHECK,
      repoPath: h.repo,
      maxRepairRounds: 0,
    });
    const done = await h.settle(started.jobId);
    assert.equal(done.status, 'VERIFY_FAILED');
    assert.deepEqual(done.pluginVersionRefresh, { status: 'failed', round: 0, exitCode: 2 });
    assert.ok(
      done.report.includes(
        `plugin version: \`${REFRESH}\` FAILED in the worktree (exit 2) before verifying; the manifests were left as the worker made them`,
      ),
    );
    for (const manifest of MANIFESTS) assert.equal(readFileSync(join(h.repo, manifest), 'utf8'), STALE);
  } finally {
    await h.manager.shutdown?.();
    cleanup(h.repo);
  }
});

// --- 2 and 3. a queued capped recovery and the named assertion pass ------------

const A = 'export const a = 1;\n';
// One round that queued its capped-output recovery and was then stopped by its
// budget reservation before sending it.
const queuedThenBudget = async (job, api) => {
  write(join(job.workspacePath, 'src/a.js'), A);
  await api.progress({ action: 'provider_capped_finish_recovery_queued', cappedFinishRecovery: 'queued' });
  return {
    status: 'BUDGET',
    turns: 5,
    costUsd: 1,
    error: 'Remaining budget cannot cover a conservative prompt and minimum response reservation',
  };
};

test('a BUDGET stop with a queued, never-sent capped recovery is resumable by continue (no note), but not by repair', async () => {
  const seenRecovery = [];
  const h = await harness({
    worker: async (job, round, api) => {
      seenRecovery.push(job.cappedFinishRecovery);
      if (round === 1) return queuedThenBudget(job, api);
      // The resumed round sends exactly the queued request.
      await api.progress({ action: 'provider_capped_finish_recover', cappedFinishRecovery: 'consumed' });
      await api.progress({ action: 'provider_capped_implementation_recovery_settled', cappedFinishRecovery: 'settled' });
      return { status: 'DONE', turns: 1, costUsd: 0.2 };
    },
    check: () => pass(),
  });
  try {
    const started = await h.manager.start({
      task: 'w',
      ownedPaths: ['src/**'],
      testCommand: CHECK,
      repoPath: h.repo,
      budget: { maxUsd: 1 },
    });
    const stopped = await h.settle(started.jobId);
    assert.equal(stopped.status, 'BUDGET', stopped.report);
    assert.deepEqual(stopped.continuation, { resumable: true, queuedRecovery: true });
    assert.ok(
      stopped.report
        .split('\n')
        .some((line) => line.startsWith('continuation: the round stopped after queuing its one capped-output recovery request')),
    );
    assert.doesNotMatch(stopped.report, /continuation: BLOCKED/);
    const next = nextItems(stopped.report);
    assert.ok(next.includes('continue'), next.join(' | '));
    assert.ok(!next.includes('repair'), 'an ordinary repair would append defects to the queued tail');
    await assert.rejects(
      () => h.manager.repair(started.jobId, ['do more'], { launch: false }),
      /unresolved capped implementation recovery/,
    );
    const continued = await h.manager.continue(started.jobId, { extraUsd: 1, note: 'finish up' });
    assert.equal(continued.warnings.length, 1);
    assert.match(continued.warnings[0], /^queued capped-output recovery: .*never billed\); your note was not sent/);
    const done = await h.settle(started.jobId);
    assert.equal(done.status, 'DONE_VERIFIED', done.report);
    assert.deepEqual(seenRecovery, [undefined, 'queued'], 'the second round resumed the queued recovery');
    assert.equal((await h.store.get(started.jobId)).cappedFinishRecovery, 'settled');
  } finally {
    await h.manager.shutdown?.();
    cleanup(h.repo);
  }
});

test('a capped recovery that may already have been sent stays blocked for continue', async () => {
  const h = await harness({
    worker: async (job, round, api) => {
      write(join(job.workspacePath, 'src/a.js'), A);
      await api.progress({ action: 'provider_capped_finish_recovery_queued', cappedFinishRecovery: 'queued' });
      await api.progress({ action: 'provider_capped_finish_recover', cappedFinishRecovery: 'consumed' });
      return { status: 'BUDGET', turns: 5, costUsd: 1, error: 'budget' };
    },
    check: () => pass(),
  });
  try {
    const started = await h.manager.start({
      task: 'w',
      ownedPaths: ['src/**'],
      testCommand: CHECK,
      repoPath: h.repo,
      budget: { maxUsd: 1 },
    });
    const stopped = await h.settle(started.jobId);
    assert.equal(stopped.status, 'BUDGET', stopped.report);
    assert.equal(stopped.continuation.resumable, false);
    assert.match(stopped.report, /continuation: BLOCKED/);
    await assert.rejects(() => h.manager.continue(started.jobId, { extraUsd: 1 }), /unresolved capped implementation recovery/);
  } finally {
    await h.manager.shutdown?.();
    cleanup(h.repo);
  }
});

test('a named assertion pass follows a failed server verifier, even with a queued recovery, and starts clean', async () => {
  const h = await harness({
    worker: async (job, round, api) => {
      if (round === 1) {
        write(join(job.workspacePath, 'src/a.js'), 'export const a = 1;\nexport const expected = 41;\n');
        await api.progress({ action: 'provider_capped_finish_recovery_queued', cappedFinishRecovery: 'queued' });
        return { status: 'DONE', turns: 3, costUsd: 0.5 };
      }
      assert.deepEqual(job.ownedPaths, ['src/a.js']);
      assert.equal(job.cappedFinishRecovery, undefined, 'the fresh assertion conversation abandons the queued request');
      assert.match(api.defects[0], /^Fix only these named assertions in src\/a\.js\./);
      write(join(job.workspacePath, 'src/a.js'), 'export const a = 1;\nexport const expected = 42;\n');
      return { status: 'DONE', turns: 1, costUsd: 0.1 };
    },
    check: (command, options) => (readFileSync(join(options.cwd, 'src/a.js'), 'utf8').includes('expected = 42') ? pass() : fail()),
  });
  try {
    const started = await h.manager.start({
      task: 'w',
      ownedPaths: ['src/**'],
      testCommand: CHECK,
      repoPath: h.repo,
      budget: { maxUsd: 3 },
    });
    const failed = await h.settle(started.jobId);
    assert.equal(failed.status, 'VERIFY_FAILED');
    assert.equal((await h.store.get(started.jobId)).rounds || 0, 0, 'the queued recovery suppressed the automatic repair');
    const next = nextItems(failed.report);
    assert.ok(!next.includes('repair'));
    assert.ok(
      next.some((item) => item.startsWith('repair with assertionPaths [job-owned changed files]')),
      next.join(' | '),
    );
    // Only a literal changed file the job owns.
    await assert.rejects(
      () => h.manager.repair(started.jobId, ['x'], { assertionPaths: ['src/b.js'], launch: false }),
      /assertionPaths must name/,
    );
    await h.manager.repair(started.jobId, ['src/a.js: expected should be 42, the spec value'], { assertionPaths: ['src/a.js'] });
    const done = await h.settle(started.jobId);
    assert.equal(done.status, 'DONE_VERIFIED', done.report);
    assert.equal(readFileSync(join(h.repo, 'src/a.js'), 'utf8'), 'export const a = 1;\nexport const expected = 42;\n');
  } finally {
    await h.manager.shutdown?.();
    cleanup(h.repo);
  }
});

test('assertionPaths still needs a failed server-run check', async () => {
  const h = await harness({ worker: (job, _round, api) => queuedThenBudget(job, api), check: () => pass() });
  try {
    const started = await h.manager.start({
      task: 'w',
      ownedPaths: ['src/**'],
      testCommand: CHECK,
      repoPath: h.repo,
      budget: { maxUsd: 3 },
    });
    const stopped = await h.settle(started.jobId);
    assert.equal(stopped.status, 'BUDGET', stopped.report);
    assert.equal((await h.store.get(started.jobId)).verify.verdict, 'PASS', 'the budget-stop verifier passed on the retained diff');
    await assert.rejects(
      () => h.manager.repair(started.jobId, ['x'], { assertionPaths: ['src/a.js'], launch: false }),
      /assertionPaths requires a failed check the server ran/,
    );
  } finally {
    await h.manager.shutdown?.();
    cleanup(h.repo);
  }
});
