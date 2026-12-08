import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { JobStore } from '../../src/store.mjs';
import { JobManager } from '../../src/job-manager.mjs';
import { gitPatchApplier, gitSnapshots } from '../../src/core.mjs';
import { Runner } from '../../src/runner.mjs';
import { sandboxAvailable } from '../../src/sandbox.mjs';
import {
  cleanupIsolatedWorktree,
  createIsolatedWorktree,
  integrateRecordedTree,
  openIsolatedWorktree,
  pinJobTrees,
} from '../../src/worktree.mjs';
import { cleanup, git, makeRepo, write } from '../unit/helpers.mjs';

// applyThenVerifyFormat ("format then check"): a job whose only failure is a
// formatter's check mode. These drive a real isolated-worktree manager, so the
// private copy, the recapture of the retained diff, the apply, the read-only
// check and the revert are the production ones; only the worker and the
// command runner are injected (the last test uses the real sandboxed Runner).

const WAIT_SEC = 55;
const JOB_COMMAND = 'npx prettier --check src/a.js src/b.js';
const FORMAT = 'npx prettier --write src/a.js src/b.js';
const UNFORMATTED = 'export const a=1\n';
const FORMATTED = 'export const a = 1;\n';
const B_BYTES = 'export const b = 2;\n';
const PRETTIER_STDERR = '[warn] src/a.js\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.\n';
const SKIP_REASON = 'requires an available macOS sandbox';

const green = (extra = {}) => ({
  verdict: 'PASS',
  result: { code: 0, stdout: 'ok\n', stderr: '', sandbox: 'macos', durationMs: 120, ...extra },
});
const red = (extra = {}) => ({
  verdict: 'FAIL',
  result: { code: 1, stdout: 'Checking formatting...\n', stderr: PRETTIER_STDERR, sandbox: 'macos', durationMs: 90, ...extra },
});
/** What a formatter does: rewrite the job's file in whatever directory it is run in. */
const prettierWrite = (options) => (write(join(options.cwd, 'src', 'a.js'), FORMATTED), green());

/**
 * A job that wrote one unformatted and one formatted file and whose own
 * verifier (a formatter check) failed. `format` and `check` stand in for the
 * two apply-time commands and see the directory each one runs in.
 */
async function harness({ format = prettierWrite, check = () => green(), worker, leases, ownedPaths = ['src/**'] } = {}) {
  const repo = makeRepo();
  const gitDir = await mkdtemp(`${tmpdir()}/offload-applyformat-`);
  const calls = [];
  const manager = new JobManager({
    store: new JobStore({ gitDir }),
    snapshots: gitSnapshots(),
    ...(leases ? { leases } : {}),
    worker: {
      run:
        worker ??
        (async (job) => {
          write(join(job.workspacePath, 'src', 'a.js'), UNFORMATTED);
          write(join(job.workspacePath, 'src', 'b.js'), B_BYTES);
          return { status: 'DONE', turns: 2 };
        }),
    },
    runner: {
      verify: async (command, options) => {
        if (command === JOB_COMMAND) return { command, ...red() };
        calls.push({ command, options, primary: realpathSync.native(options.cwd) === realpathSync.native(repo) });
        const result = command === FORMAT ? await format(options, calls.length) : await check(options, calls.length);
        return { command, ...result };
      },
    },
    config: {
      repoPath: repo,
      git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
      applyPatch: gitPatchApplier,
      isolation: {
        create: createIsolatedWorktree,
        open: openIsolatedWorktree,
        cleanup: cleanupIsolatedWorktree,
        integrateRecorded: integrateRecordedTree,
        pin: pinJobTrees,
      },
    },
  });
  const started = await manager.start({
    task: 'write a and b',
    ownedPaths,
    repoPath: repo,
    testCommand: JOB_COMMAND,
    maxRepairRounds: 0,
  });
  const done = await manager.wait(started.jobId, { timeoutSec: WAIT_SEC, detail: 'full' });
  const store = manager.store;
  const artifact = (name) => store.readArtifact(started.jobId, name);
  return { repo, gitDir, manager, store, calls, id: started.jobId, done, artifact, primary: (name) => join(repo, 'src', name) };
}
const withHarness = async (options, body) => {
  const h = await harness(options);
  try {
    await body(h);
  } finally {
    cleanup(h.repo);
    rmSync(h.gitDir, { recursive: true, force: true });
  }
};
const viaFormat = (extra = {}) => ({
  apply: true,
  applyThenVerify: JOB_COMMAND.replace('npx ', 'npx --no-install '),
  applyThenVerifyFormat: FORMAT,
  ...extra,
});
const CHECK = viaFormat().applyThenVerify;

test('a job that failed only a formatter check is told how to apply it with format then check', async () => {
  await withHarness({}, async (h) => {
    assert.equal(h.done.status, 'VERIFY_FAILED');
    assert.match(
      h.done.report,
      /^formatter check: the verifier output is a formatter's check mode \(files not formatted\), which says nothing about behaviour\. If that is the only failure, review the diff, then offload_apply with applyThenVerify `npx prettier --check src\/a\.js src\/b\.js` and applyThenVerifyFormat set to that formatter's write command on the job's files \(src\/a\.js src\/b\.js\)/m,
    );
  });
});

test('format then check: the formatter runs on a private copy before the apply, and the formatted diff is what lands, is checked and is reverted', async () => {
  const seen = {};
  await withHarness(
    {
      format: (options) => {
        seen.format = options;
        seen.beforeFormat = readFileSync(join(options.cwd, 'src', 'a.js'), 'utf8');
        seen.untouched = readFileSync(join(options.cwd, 'src', 'b.js'), 'utf8');
        return prettierWrite(options);
      },
      check: (options) => {
        seen.check = options;
        seen.checked = readFileSync(join(options.cwd, 'src', 'a.js'), 'utf8');
        return green();
      },
    },
    async (h) => {
      seen.primaryBeforeApply = existsSync(h.primary('a.js'));
      const before = await h.artifact('patch.diff');
      assert.match(before, /\+export const a=1$/m);
      const result = await h.manager.apply(h.id, viaFormat());

      // The formatter: first, in a private writable copy of the job result, sandboxed, offline.
      assert.deepEqual(
        h.calls.map((call) => [call.command, call.primary]),
        [
          [FORMAT, false],
          [CHECK, true],
        ],
      );
      const cwd = seen.format.cwd;
      assert.equal(seen.primaryBeforeApply, false);
      assert.equal(seen.beforeFormat, UNFORMATTED, 'the copy holds the job result');
      assert.equal(seen.untouched, B_BYTES);
      assert.deepEqual(seen.format.writablePaths, [join(cwd, '**')]);
      assert.equal(seen.format.readablePaths[0], dirname(cwd));
      assert.equal(seen.format.requireSandbox, true);
      assert.equal(seen.format.allowNetwork, false);
      assert.equal(seen.format.timeoutMs, 300_000);
      assert.equal(existsSync(cwd), false, 'the copy is removed afterwards');
      // The check: the primary, read-only, already holding the formatted file.
      assert.deepEqual(seen.check.writablePaths, []);
      assert.equal(seen.checked, FORMATTED);

      assert.equal(result.applied, true, JSON.stringify(result));
      assert.equal(result.status, 'DONE_UNVERIFIED');
      assert.equal(result.applyThenVerify.outcome, 'PASSED');
      assert.deepEqual(result.files, ['src/a.js', 'src/b.js']);
      assert.equal(result.format.command, FORMAT);
      assert.deepEqual(result.format.changed, ['src/a.js']);
      assert.equal(readFileSync(h.primary('a.js'), 'utf8'), FORMATTED);
      assert.equal(readFileSync(h.primary('b.js'), 'utf8'), B_BYTES);

      // The retained diff, its revert patch and the job record are the formatted result.
      const job = await h.store.get(h.id);
      assert.equal(job.status, 'DONE_UNVERIFIED');
      assert.equal(job.applyFormat.command, FORMAT);
      assert.deepEqual(job.applyFormat.changed, ['src/a.js']);
      assert.equal(job.applyVerifyScratchPath, undefined);
      assert.deepEqual(job.revertFiles, ['src/a.js', 'src/b.js']);
      assert.deepEqual(job.scopeViolations, []);
      assert.deepEqual(job.verifierMutations, []);
      for (const name of ['patch.diff', 'revert.diff']) {
        const patch = await h.artifact(name);
        assert.match(patch, /\+export const a = 1;$/m, name);
        assert.doesNotMatch(patch, /a=1/, name);
        assert.match(patch, /\+export const b = 2;$/m, name);
      }
      const view = await h.manager.job(h.id);
      assert.deepEqual(view.applyFormat.changed, ['src/a.js']);
      assert.equal(view.applyFormat.changedCount, 1);
      assert.match(
        view.report,
        /^apply format: `npx prettier --write src\/a\.js src\/b\.js` rewrote 1 job file before applying \(src\/a\.js\); the retained diff and its revert patch are the formatted result$/m,
      );
      assert.match(view.report, /^applyThenVerify PASSED /m);
      assert.doesNotMatch(view.report, /^formatter check:/m);

      // offload_revert undoes exactly what landed.
      const reverted = await h.manager.revert(h.id, { apply: true });
      assert.deepEqual([reverted.dryRun, reverted.applied], [false, true], JSON.stringify(reverted));
      assert.equal(existsSync(h.primary('a.js')), false);
      assert.equal(existsSync(h.primary('b.js')), false);
      assert.equal(git(h.repo, ['status', '--porcelain']), '');
    },
  );
});

test('a check that still fails after formatting reverts the primary and keeps the formatted diff for the next apply', async () => {
  let checks = 0;
  await withHarness({ check: () => ((checks += 1) === 1 ? red({ stderr: 'AssertionError: boom\n' }) : green()) }, async (h) => {
    const failed = await h.manager.apply(h.id, viaFormat());
    assert.equal(failed.applied, false);
    assert.equal(failed.reverted, true);
    assert.equal(failed.applyThenVerify.outcome, 'FAILED');
    assert.deepEqual(failed.format.changed, ['src/a.js']);
    assert.equal(existsSync(h.primary('a.js')), false, 'the formatted diff was reverted exactly');
    assert.equal(git(h.repo, ['status', '--porcelain']), '');
    const kept = await h.store.get(h.id);
    assert.equal(kept.status, 'VERIFY_FAILED');
    assert.deepEqual(kept.applyFormat.changed, ['src/a.js']);
    assert.match(await h.artifact('patch.diff'), /\+export const a = 1;$/m);
    const report = (await h.manager.job(h.id)).report;
    assert.match(report, /^apply format: /m);
    assert.match(report, /^applyThenVerify FAILED .*the diff was REVERTED/m);

    // The second attempt finds nothing left to format and lands the same diff.
    const passed = await h.manager.apply(h.id, viaFormat());
    assert.equal(passed.applied, true);
    assert.deepEqual(passed.format.changed, []);
    assert.equal(readFileSync(h.primary('a.js'), 'utf8'), FORMATTED);
    assert.deepEqual((await h.store.get(h.id)).applyFormat.changed, ['src/a.js'], 'the record still names what was rewritten');
    assert.deepEqual(
      h.calls.map((call) => call.command),
      [FORMAT, CHECK, FORMAT, CHECK],
    );
  });
});

test('a formatter that fails, times out, runs unsandboxed or is cancelled refuses the apply with nothing changed', async () => {
  const cases = [
    [
      'exit 2',
      () => ({ verdict: 'FAIL', result: { code: 2, stdout: '', stderr: 'SyntaxError: Unexpected token (3:1)\n', sandbox: 'macos' } }),
      /applyThenVerifyFormat failed \(exit 2\); nothing was applied and the retained diff is unchanged\. Output tail:\nSyntaxError: Unexpected token/,
    ],
    [
      'timeout',
      () => ({ verdict: 'FAIL', result: { code: null, timedOut: true, sandbox: 'macos' } }),
      /applyThenVerifyFormat timed out after 300s; nothing was applied/,
    ],
    [
      'policy-only',
      () => green({ sandbox: 'policy-only' }),
      /applyThenVerifyFormat did not run \(the command did not run under the required macOS sandbox\); nothing was applied/,
    ],
    [
      'throws',
      () => Promise.reject(new Error('spawn sh ENOENT')),
      /applyThenVerifyFormat did not run \(spawn sh ENOENT\); nothing was applied/,
    ],
    [
      'cancelled',
      () => ({ verdict: 'FAIL', result: { code: null, cancelled: true, sandbox: 'macos' } }),
      /applyThenVerifyFormat was cancelled; nothing was applied/,
    ],
  ];
  for (const [name, format, message] of cases) {
    await withHarness({ format: (options) => (write(join(options.cwd, 'src', 'a.js'), FORMATTED), format()) }, async (h) => {
      const patchBefore = await h.artifact('patch.diff');
      const jobBefore = await h.store.get(h.id);
      await assert.rejects(() => h.manager.apply(h.id, viaFormat()), message, name);
      assert.deepEqual(
        h.calls.map((call) => call.command),
        [FORMAT],
        `${name}: the check never ran`,
      );
      assert.equal(existsSync(h.primary('a.js')), false, name);
      assert.equal(git(h.repo, ['status', '--porcelain']), '', name);
      const job = await h.store.get(h.id);
      assert.equal(job.status, 'VERIFY_FAILED', name);
      assert.equal(job.workspaceAfter, jobBefore.workspaceAfter, name);
      assert.equal(job.applyFormat, undefined, name);
      assert.equal(job.applyVerifyIntent, undefined, name);
      assert.equal(job.integrationIntent, undefined, name);
      assert.equal(job.applyVerifyScratchPath, undefined, name);
      assert.equal(await h.artifact('patch.diff'), patchBefore, name);
      // Still applicable afterwards, with or without the formatter.
      assert.equal((await h.manager.apply(h.id)).dryRun, true, name);
    });
  }
});

test('a formatter may only rewrite files the job changed: any other added, removed or changed path refuses the apply', async () => {
  const cases = [
    [
      'a tracked file outside the job',
      (cwd) => write(join(cwd, 'tracked.txt'), 'reformatted\n'),
      /may only rewrite files this job changed, and it changed, added or removed 1 other path \(tracked\.txt\)\. Name the job's files in the command instead of formatting the whole tree; nothing was applied/,
    ],
    ['a new file', (cwd) => write(join(cwd, 'src', 'cache.json'), '{}\n'), /1 other path \(src\/cache\.json\)/],
    ['a deleted job file', (cwd) => rmSync(join(cwd, 'src', 'b.js')), /1 other path \(src\/b\.js\)/],
  ];
  for (const [name, mutate, message] of cases) {
    await withHarness({ format: (options) => (mutate(options.cwd), prettierWrite(options)) }, async (h) => {
      const patchBefore = await h.artifact('patch.diff');
      await assert.rejects(() => h.manager.apply(h.id, viaFormat()), message, name);
      assert.equal(h.calls.length, 1, name);
      assert.equal(existsSync(h.primary('a.js')), false, name);
      assert.equal(git(h.repo, ['status', '--porcelain']), '', name);
      assert.equal(await h.artifact('patch.diff'), patchBefore, name);
      assert.equal((await h.store.get(h.id)).applyFormat, undefined, name);
    });
  }
});

test('a formatter that changes nothing applies the diff as it was, and one that undoes the whole job is refused', async () => {
  await withHarness({ format: () => green() }, async (h) => {
    const patchBefore = await h.artifact('patch.diff');
    const result = await h.manager.apply(h.id, viaFormat());
    assert.equal(result.applied, true);
    assert.deepEqual(result.format.changed, []);
    assert.equal(readFileSync(h.primary('a.js'), 'utf8'), UNFORMATTED);
    assert.equal(await h.artifact('patch.diff'), patchBefore);
    assert.equal((await h.store.get(h.id)).applyFormat, undefined);
    assert.doesNotMatch((await h.manager.job(h.id)).report, /^apply format:/m);
  });
  // The job only edits a file that already exists, and the formatter restores its original bytes.
  await withHarness(
    {
      ownedPaths: ['tracked.txt'],
      worker: async (job) => (write(join(job.workspacePath, 'tracked.txt'), 'base  \n'), { status: 'DONE', turns: 1 }),
      format: (options) => (write(join(options.cwd, 'tracked.txt'), 'base\n'), green()),
    },
    async (h) => {
      const patchBefore = await h.artifact('patch.diff');
      await assert.rejects(
        () => h.manager.apply(h.id, viaFormat()),
        /applyThenVerifyFormat left none of the job changes in place; nothing was applied and the retained diff is unchanged/,
      );
      assert.equal(h.calls.length, 1);
      assert.equal(readFileSync(join(h.repo, 'tracked.txt'), 'utf8'), 'base\n');
      assert.equal(await h.artifact('patch.diff'), patchBefore);
    },
  );
});

test('applyThenVerifyFormat is validated before anything runs, needs a command and the sandbox, and a dry run only names it', async () => {
  const events = [];
  await withHarness(
    { leases: { acquire: async () => void events.push('acquire'), release: async () => void events.push('release') } },
    async (h) => {
      events.length = 0;
      await assert.rejects(
        () => h.manager.apply(h.id, { apply: true, verifiedBy: 'ran prettier by hand', applyThenVerifyFormat: FORMAT }),
        /applyThenVerifyFormat requires applyThenVerify/,
      );
      for (const bad of [' ', 7, 'a\0b', 'x'.repeat(8_193)])
        await assert.rejects(
          () => h.manager.apply(h.id, viaFormat({ applyThenVerifyFormat: bad })),
          /applyThenVerifyFormat must be a non-empty string/,
        );
      await assert.rejects(
        () => h.manager.apply(h.id, viaFormat({ unsafePolicyOnlyVerifier: true })),
        /applyThenVerifyFormat runs only under the macOS sandbox; it cannot be combined with unsafePolicyOnlyVerifier/,
      );
      const dry = await h.manager.apply(h.id, { apply: false, applyThenVerify: CHECK, applyThenVerifyFormat: ` ${FORMAT} ` });
      assert.deepEqual(dry, {
        dryRun: true,
        applied: false,
        files: ['src/a.js', 'src/b.js'],
        fromStatus: 'VERIFY_FAILED',
        applyThenVerify: { command: CHECK, timeoutSec: 300, sandbox: 'required', format: FORMAT },
      });
      assert.equal(h.calls.length, 0);
      assert.deepEqual(events, []);
      assert.equal(existsSync(h.primary('a.js')), false);
      // A real run holds the write lease across the format, the apply and the check.
      await h.manager.apply(h.id, viaFormat({ applyThenVerifyTimeoutSec: 30 }));
      assert.deepEqual(events, ['acquire', 'release']);
      assert.deepEqual(
        h.calls.map((call) => call.options.timeoutMs),
        [30_000, 30_000],
      );
    },
  );
});

test('a host without the sandbox refuses format then check before anything is formatted or applied', async () => {
  await withHarness({}, async (h) => {
    h.manager.runner.sandboxStatus = () => ({ available: false, reason: 'sandbox-exec is unavailable' });
    await assert.rejects(() => h.manager.apply(h.id, viaFormat()), /applyThenVerify requires a macOS sandbox and this host is policy-only/);
    assert.equal(h.calls.length, 0);
    assert.equal((await h.store.get(h.id)).applyFormat, undefined);
  });
});

test('a FAILED no-finish job whose diagnostic verifier failed only the formatter check applies through format then check', async () => {
  await withHarness(
    {
      // The field case: correct edits, then the worker stopped without finish.
      worker: async (job) => {
        write(join(job.workspacePath, 'src', 'a.js'), UNFORMATTED);
        return { status: 'FAILED', turns: 23, failureKind: 'no-finish' };
      },
    },
    async (h) => {
      assert.equal(h.done.status, 'FAILED');
      assert.match(h.done.report, /^formatter check: /m);
      const dry = await h.manager.apply(h.id, { apply: false, applyThenVerify: CHECK, applyThenVerifyFormat: FORMAT });
      assert.equal(dry.failure.kind, 'no-finish');
      assert.equal(dry.applyThenVerify.format, FORMAT);
      const result = await h.manager.apply(h.id, viaFormat());
      assert.equal(result.applied, true, JSON.stringify(result));
      assert.equal(result.previousStatus, 'FAILED');
      assert.equal(result.failure.kind, 'no-finish');
      assert.deepEqual(result.format.changed, ['src/a.js']);
      assert.equal(readFileSync(h.primary('a.js'), 'utf8'), FORMATTED);
      const job = await h.store.get(h.id);
      assert.equal(job.status, 'DONE_UNVERIFIED');
      assert.equal(job.appliedUnverified.applyThenVerify.outcome, 'PASSED', 'a server-run command, not the primary alone, vouches for it');
      assert.equal(job.appliedUnverified.failure.kind, 'no-finish');
    },
  );
});

test('a FAILED job stays applicable after a formatted attempt was reverted: its stored patch still matches its recorded snapshots', async () => {
  let checks = 0;
  await withHarness(
    {
      worker: async (job) => (
        write(join(job.workspacePath, 'src', 'a.js'), UNFORMATTED),
        { status: 'FAILED', turns: 3, failureKind: 'no-finish' }
      ),
      check: () => ((checks += 1) === 1 ? red({ stderr: 'AssertionError: boom\n' }) : green()),
    },
    async (h) => {
      const first = await h.manager.apply(h.id, viaFormat());
      assert.deepEqual([first.applied, first.reverted], [false, true]);
      const kept = await h.store.get(h.id);
      assert.equal(kept.status, 'FAILED');
      assert.equal(kept.failureKind, 'no-finish');
      assert.deepEqual(kept.applyFormat.changed, ['src/a.js']);
      // A FAILED apply proves revert.diff against the recorded trees before it touches the primary.
      const dry = await h.manager.apply(h.id);
      assert.deepEqual([dry.dryRun, dry.files], [true, ['src/a.js']]);
      const second = await h.manager.apply(h.id, { apply: true, applyThenVerify: CHECK });
      assert.equal(second.applied, true, JSON.stringify(second));
      assert.equal(second.format, undefined, 'no formatter was asked for this time');
      assert.equal(readFileSync(h.primary('a.js'), 'utf8'), FORMATTED, 'the formatted diff was kept');
    },
  );
});

test(
  'real sandbox: a formatter rewrites the private copy, cannot reach outside it, and the read-only check sees the formatted file',
  { skip: !sandboxAvailable() && SKIP_REASON },
  async () => {
    const real = new Runner({ defaults: { sandbox: true } });
    const repo = makeRepo();
    const gitDir = await mkdtemp(`${tmpdir()}/offload-applyformat-real-`);
    const outside = join(await mkdtemp(`${tmpdir()}/offload-applyformat-outside-`), 'escaped.txt');
    const manager = new JobManager({
      store: new JobStore({ gitDir }),
      snapshots: gitSnapshots(),
      worker: {
        run: async (job) => (write(join(job.workspacePath, 'src', 'a.js'), UNFORMATTED), { status: 'DONE', turns: 1 }),
      },
      runner: {
        sandboxStatus: (...args) => real.sandboxStatus(...args),
        verify: async (command, options) => (command === JOB_COMMAND ? { command, ...red() } : real.verify(command, options)),
      },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
        applyPatch: gitPatchApplier,
        isolation: {
          create: createIsolatedWorktree,
          open: openIsolatedWorktree,
          cleanup: cleanupIsolatedWorktree,
          integrateRecorded: integrateRecordedTree,
          pin: pinJobTrees,
        },
      },
    });
    try {
      const started = await manager.start({
        task: 'write a',
        ownedPaths: ['src/**'],
        repoPath: repo,
        testCommand: JOB_COMMAND,
        maxRepairRounds: 0,
      });
      await manager.wait(started.jobId, { timeoutSec: WAIT_SEC });
      const id = started.jobId;
      const check = `grep -qx 'export const a = 1;' src/a.js && echo formatted`;
      // A formatter that writes outside its copy is denied, so nothing is applied.
      await assert.rejects(
        () => manager.apply(id, { apply: true, applyThenVerify: check, applyThenVerifyFormat: `echo x > ${JSON.stringify(outside)}` }),
        /applyThenVerifyFormat failed \(exit \d+\); nothing was applied/,
      );
      assert.equal(existsSync(outside), false);
      assert.equal(existsSync(join(repo, 'src', 'a.js')), false);
      // The unformatted diff fails the check and is reverted; formatted first, the same check passes.
      const unformatted = await manager.apply(id, { apply: true, applyThenVerify: check });
      assert.equal(unformatted.applied, false);
      const result = await manager.apply(id, {
        apply: true,
        applyThenVerify: check,
        applyThenVerifyFormat: `printf 'export const a = 1;\\n' > src/a.js`,
      });
      assert.equal(result.applied, true, JSON.stringify(result));
      assert.deepEqual(result.format.changed, ['src/a.js']);
      assert.equal(result.applyThenVerify.ranUnder, 'macos');
      assert.equal(result.applyThenVerify.outputTail, 'formatted');
      assert.equal(readFileSync(join(repo, 'src', 'a.js'), 'utf8'), FORMATTED);
    } finally {
      cleanup(repo);
      rmSync(gitDir, { recursive: true, force: true });
      rmSync(dirname(outside), { recursive: true, force: true });
    }
  },
);
