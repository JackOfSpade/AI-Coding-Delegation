import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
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

// The real JobManager with only the worker and the command verifier injected.
async function harness() {
  const repo = makeRepo();
  const gitDir = await mkdtemp(`${tmpdir()}/offload-psinspect-`);
  const counters = { runs: 0 };
  const manager = new JobManager({
    store: new JobStore({ gitDir }),
    snapshots: gitSnapshots(),
    worker: {
      run: async () => {
        counters.runs += 1;
        return { status: 'DONE', turns: 1 };
      },
    },
    runner: { verify: async () => ({ command: 'x', verdict: 'PASS', result: { code: 0, stdout: '', stderr: '', sandbox: 'macos' } }) },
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
  return { repo, manager, store: manager.store, counters };
}

const STORE = `import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
async function darwinProcessStartIdentity(pid) {
  return execFileAsync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)]);
}
export async function processStartIdentity(pid) {
  return darwinProcessStartIdentity(pid);
}
export async function acquireMutationLease(pid) {
  return processStartIdentity(pid);
}
`;

test('a suite whose every test reaches a ps probe refuses the start before any job exists, unless accepted', async () => {
  const h = await harness();
  try {
    write(join(h.repo, 'lib/store.mjs'), STORE);
    write(join(h.repo, 'lib/index.mjs'), "export * from './store.mjs';\n");
    write(
      join(h.repo, 'test/lease.test.mjs'),
      "import test from 'node:test';\nimport { acquireMutationLease } from '../lib/index.mjs';\ntest('a', async () => {\n  await acquireMutationLease(1);\n});\ntest('b', async () => {\n  await acquireMutationLease(2);\n});\n",
    );
    write(join(h.repo, 'test/other.test.mjs'), "import test from 'node:test';\ntest('x', () => {});\n");
    const testCommand = 'node --test test/lease.test.mjs test/other.test.mjs';
    const before = (await h.store.list({ limit: 100 })).length;
    await assert.rejects(
      () => h.manager.start({ repoPath: h.repo, task: 'w', ownedPaths: ['src/**'], testCommand }, { launch: false }),
      (error) => {
        assert.match(error.message, /verifier preflight refused the start/);
        assert.match(error.message, /A suite that reaches a ps probe in every test cannot pass in the verifier\./);
        assert.match(error.message, /test\/lease\.test\.mjs: this suite cannot pass in the verifier/);
        assert.match(error.message, /probe at lib\/store\.mjs:5/);
        assert.match(error.message, /drop test\/lease\.test\.mjs from testCommand: `node --test test\/other\.test\.mjs`/);
        return true;
      },
    );
    assert.equal((await h.store.list({ limit: 100 })).length, before, 'no job record exists');
    assert.equal(h.counters.runs, 0);
    const accepted = await h.manager.start(
      { repoPath: h.repo, task: 'w', ownedPaths: ['src/**'], testCommand, acceptVerifierBlockers: true },
      { launch: false },
    );
    assert.equal(accepted.verifierPreflight.blockersAccepted, true);
    assert.equal(accepted.verifierPreflight.status, 'blocking');
    const finding = accepted.verifierPreflight.findings.find((entry) => entry.code === 'process-inspection-suite');
    assert.equal(finding.path, 'test/lease.test.mjs');
    assert.equal(finding.probe, 'lib/store.mjs');
    assert.equal(finding.probeLine, 5);
    assert.equal(finding.tests, 2);
    assert.match(
      (await h.manager.job(accepted.jobId)).report,
      /verifier blocker: test\/lease\.test\.mjs: this suite cannot pass in the verifier/,
    );
    await h.manager.cancel(accepted.jobId);
    // A suite with a test that never reaches the probe is a process-inspection-tests blocker too.
    write(
      join(h.repo, 'test/mixed.test.mjs'),
      "import test from 'node:test';\nimport { acquireMutationLease } from '../lib/index.mjs';\ntest('a', async () => {\n  await acquireMutationLease(1);\n});\ntest('b', () => {});\n",
    );
    const mixedRequest = { repoPath: h.repo, task: 'w', ownedPaths: ['src/**'], testCommand: 'node --test test/mixed.test.mjs' };
    await assert.rejects(
      () => h.manager.start(mixedRequest, { launch: false }),
      (error) => {
        assert.match(error.message, /test\/mixed\.test\.mjs: 1 of 2 test\(s\) reach the ps process-identity probe/);
        return true;
      },
    );
    const mixed = await h.manager.start({ ...mixedRequest, acceptVerifierBlockers: true }, { launch: false });
    assert.equal(mixed.verifierPreflight.status, 'blocking');
    assert.equal(mixed.verifierPreflight.counts.blocking, 1);
    await h.manager.cancel(mixed.jobId);
  } finally {
    cleanup(h.repo);
  }
});

test('a partial-reach ps probe drops only that suite from a runner command at start', async () => {
  const h = await harness();
  try {
    write(join(h.repo, 'apps/store.js'), STORE);
    write(join(h.repo, 'scripts/test-dependencies.js'), "export { acquireMutationLease, plainValue } from '../apps/store.js';\n");
    write(
      join(h.repo, 'scripts/tests/patches.js'),
      "import { acquireMutationLease, plainValue } from '../test-dependencies.js';\nexport default [\n  { name: 'a', run: async () => { await acquireMutationLease(1); } },\n  { name: 'b', run: async () => { plainValue(); } },\n  { name: 'c', run: async () => { await acquireMutationLease(3); } },\n];\n",
    );
    write(join(h.repo, 'scripts/tests/writes.js'), "export default [{ name: 'w', run: async () => {} }];\n");
    write(join(h.repo, 'scripts/tests/diagnostics.js'), "export default [{ name: 'd', run: async () => {} }];\n");
    write(
      join(h.repo, 'scripts/test-runner.js'),
      "import patches from './tests/patches.js';\nimport writes from './tests/writes.js';\nimport diagnostics from './tests/diagnostics.js';\nconst wanted = process.argv.slice(2);\nconst suites = { 'patches.js': patches, 'writes.js': writes, 'diagnostics.js': diagnostics };\nfor (const name of wanted) for (const test of suites[name]) await test.run();\n",
    );
    const request = {
      repoPath: h.repo,
      task: 'w',
      ownedPaths: ['src/**'],
      testCommand: 'node scripts/test-runner.js writes.js patches.js diagnostics.js',
    };
    await assert.rejects(
      () => h.manager.start(request, { launch: false }),
      (error) => {
        assert.match(error.message, /scripts\/tests\/patches\.js/);
        assert.match(error.message, /2 of 3 test\(s\)/);
        assert.match(error.message, /node scripts\/test-runner\.js writes\.js diagnostics\.js/);
        return true;
      },
    );
    const started = await h.manager.start({ ...request, acceptVerifierBlockers: true }, { launch: false });
    const preflight = started.verifierPreflight;
    assert.equal(preflight.counts.blocking, 1);
    assert.equal(preflight.blockersAccepted, true);
    const finding = preflight.findings.find((entry) => entry.code === 'process-inspection-tests');
    assert.equal(finding.path, 'scripts/tests/patches.js');
    assert.equal(finding.probe, 'apps/store.js');
    assert.equal(finding.tests, 2);
    assert.equal(finding.of, 3);
    assert.deepEqual(preflight.drop, ['scripts/tests/patches.js']);
    assert.equal(preflight.suggestedTestCommand, 'node scripts/test-runner.js writes.js diagnostics.js');
    await h.manager.cancel(started.jobId);
  } finally {
    cleanup(h.repo);
  }
});

test('a testCommand that runs an export-only suite directly is refused at start and names the project runner command', async () => {
  const h = await harness();
  try {
    write(
      join(h.repo, 'package.json'),
      `${JSON.stringify({ type: 'module', scripts: { 'test:unit': 'node --import ./scripts/register.mjs scripts/test-runner.js' } })}\n`,
    );
    write(join(h.repo, 'scripts/register.mjs'), 'export {};\n');
    write(join(h.repo, 'scripts/tests/base64.js'), "export default [\n  { name: 'a', run() {} },\n  { name: 'b', run() {} },\n];\n");
    write(
      join(h.repo, 'scripts/test-runner.js'),
      "import base64 from './tests/base64.js';\nconst suites = { 'base64.js': base64 };\nfor (const name of process.argv.slice(2)) for (const test of suites[name]) await test.run();\n",
    );
    const runner = 'node --import ./scripts/register.mjs scripts/test-runner.js scripts/tests/base64.js';
    await assert.rejects(
      h.manager.start(
        { repoPath: h.repo, task: 'w', ownedPaths: ['src/**'], testCommand: 'node scripts/tests/base64.js' },
        { launch: false },
      ),
      (error) => {
        assert.ok(error.message.startsWith('verifier preflight refused the start: A testCommand that runs only export-only test files'));
        assert.ok(error.message.includes(`run it through the project runner: \`${runner}\``), error.message);
        return true;
      },
    );
    const started = await h.manager.start(
      { repoPath: h.repo, task: 'w', ownedPaths: ['src/**'], testCommand: 'node scripts/tests/base64.js', acceptVerifierBlockers: true },
      { launch: false },
    );
    const preflight = started.verifierPreflight;
    assert.equal(preflight.counts.blocking, 1);
    assert.equal(preflight.blockersAccepted, true);
    // The start-time narrowing is skipped: the suggestion is the runner command, not a dropped file list.
    assert.equal(preflight.suggestedTestCommand, runner);
    assert.equal(preflight.drop, undefined);
    assert.deepEqual(
      { code: preflight.findings[0].code, suite: preflight.findings[0].suite, command: preflight.findings[0].command },
      { code: 'export-only-suite', suite: 'scripts/tests/base64.js', command: runner },
    );
    await h.manager.cancel(started.jobId);
    // The runner command itself is accepted with no export-only blocker.
    const fixed = await h.manager.start({ repoPath: h.repo, task: 'w', ownedPaths: ['src/**'], testCommand: runner }, { launch: false });
    assert.equal(fixed.verifierPreflight.counts.blocking, 0);
    await h.manager.cancel(fixed.jobId);
  } finally {
    cleanup(h.repo);
  }
});
