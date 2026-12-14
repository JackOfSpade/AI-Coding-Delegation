import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../../src/store.mjs';
import { JobManager } from '../../src/job-manager.mjs';
import { gitSnapshots } from '../../src/core.mjs';
import { cleanup, git, makeRepo, write } from '../unit/helpers.mjs';

test('a denied write in an env-selected suite refuses the start before any job exists', async () => {
  const repo = makeRepo();
  try {
    write(
      join(repo, 'scripts/run-tests.mjs'),
      "const only = process.env.TEST_SUITES;\nconst dir = new URL('./tests/', import.meta.url);\n",
    );
    write(join(repo, 'scripts/tests/app.js'), "import { mkdtempSync } from 'node:fs';\nexport default [() => mkdtempSync('/tmp/app-')];\n");
    const manager = new JobManager({
      store: new JobStore({ gitDir: await mkdtemp(`${tmpdir()}/offload-env-suites-`) }),
      snapshots: gitSnapshots(),
      worker: { run: async () => assert.fail('no worker may start') },
      runner: { verify: async () => assert.fail('no verifier may run') },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
      },
    });
    await assert.rejects(
      () =>
        manager.start(
          { repoPath: repo, task: 'w', ownedPaths: ['src/**'], testCommand: 'TEST_SUITES=app node scripts/run-tests.mjs' },
          { launch: false },
        ),
      /verifier preflight refused the start[\s\S]*scripts\/tests\/app\.js:2/,
    );
  } finally {
    cleanup(repo);
  }
});

test('an earlier failure that names the runner never suggests a testCommand without it', async () => {
  const repo = makeRepo();
  try {
    write(join(repo, 'scripts/run-tests.mjs'), "import './tests/a.js';\nimport './tests/b.js';\n");
    write(join(repo, 'scripts/tests/a.js'), 'export default [];\n');
    write(join(repo, 'scripts/tests/b.js'), 'export default [];\n');
    let files;
    const manager = new JobManager({
      store: new JobStore({ gitDir: await mkdtemp(`${tmpdir()}/offload-env-suites-`) }),
      snapshots: gitSnapshots(),
      worker: { run: async () => ({ status: 'DONE', turns: 1 }) },
      runner: { verify: async () => ({ command: 'x', verdict: 'PASS', result: { code: 0, stdout: '', stderr: '' } }) },
      config: {
        repoPath: repo,
        git: { branch: async (path) => git(path, ['branch', '--show-current']), head: async (path) => git(path, ['rev-parse', 'HEAD']) },
      },
    });
    manager.verifierEnvironmentFailures = async () => [{ jobId: 'oj-earlier', kind: 'temp-dir-denied', files, advice: 'Exclude.' }];
    const start = async (failed) => {
      files = failed;
      const job = await manager.start(
        { repoPath: repo, task: 'w', ownedPaths: ['src/**'], testCommand: 'node scripts/run-tests.mjs' },
        { launch: false },
      );
      const full = await manager.job(job.jobId, { detail: 'full' });
      await manager.cancel(job.jobId);
      return { preflight: job.verifierPreflight, report: full.report };
    };
    for (const failed of [['scripts/run-tests.mjs'], ['scripts/run-tests.mjs', 'scripts/tests/a.js']]) {
      const { preflight, report } = await start(failed);
      assert.equal(preflight.suggestedTestCommand, undefined);
      assert.equal(preflight.drop?.includes('scripts/run-tests.mjs') ?? false, false);
      assert.doesNotMatch(report, /drop [^\n]*scripts\/run-tests\.mjs/);
    }
    assert.match((await start(['scripts/run-tests.mjs'])).report, /named only scripts\/run-tests\.mjs, which testCommand runs, so keep it/);
  } finally {
    cleanup(repo);
  }
});
