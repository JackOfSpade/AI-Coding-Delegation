import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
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
  const gitDir = await mkdtemp(`${tmpdir()}/offload-unknown-scope-`);
  const manager = new JobManager({
    store: new JobStore({ gitDir }),
    snapshots: gitSnapshots(),
    worker: { run: async () => ({ status: 'DONE', turns: 1 }) },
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
  return { repo, manager };
}

const RUNNER = 'node scripts/test-runner.js a.js';
const TEMP = (name) => `import { mkdtempSync } from 'node:fs';\nexport default [() => mkdtempSync('/tmp/${name}-')];\n`;

// The selected suite imports a file over the read limit, so runner scoping is unavailable.
function layout(repo, { certain }) {
  write(
    join(repo, 'scripts/test-runner.js'),
    "import a from './tests/a.js';\nimport u from './tests/u.js';\nconst wanted = process.argv.slice(2);\n",
  );
  writeFileSync(join(repo, 'scripts/big.js'), `export default '${'x'.repeat(2_100_000)}';`);
  write(
    join(repo, 'scripts/tests/a.js'),
    certain
      ? "import '../big.js';\nimport { mkdtempSync } from 'node:fs';\nimport { join } from 'node:path';\nexport default [() => mkdtempSync(join(process.cwd(), '.x-'))];\n"
      : "import '../big.js';\nexport default [];\n",
  );
  write(join(repo, 'scripts/tests/u.js'), TEMP('u'));
}

test('unknown-scope blockers are accepted by acceptUnknownScopeBlockers alone', async () => {
  const h = await harness();
  try {
    layout(h.repo, { certain: false });
    const request = { repoPath: h.repo, task: 'w', ownedPaths: ['src/**'], testCommand: RUNNER };
    await assert.rejects(
      () => h.manager.start(request, { launch: false }),
      (error) => {
        assert.match(error.message, /of unknown scope/);
        assert.match(error.message, /pass acceptUnknownScopeBlockers: true/);
        return true;
      },
    );
    const accepted = await h.manager.start({ ...request, acceptUnknownScopeBlockers: true }, { launch: false });
    assert.equal(accepted.verifierPreflight.blockersAccepted, true);
    assert.equal(accepted.verifierPreflight.acceptedScope, 'unknown');
    assert.equal(accepted.verifierPreflight.unknownScopeBlockers, 1);
    assert.equal(accepted.verifierPreflight.findings[0].scopeUnknown, true);
    assert.match((await h.manager.job(accepted.jobId)).report, /unknown-scope blocking findings accepted/);
    await h.manager.cancel(accepted.jobId);
  } finally {
    cleanup(h.repo);
  }
});

test('a certain blocker refuses acceptUnknownScopeBlockers; acceptVerifierBlockers accepts both', async () => {
  const h = await harness();
  try {
    layout(h.repo, { certain: true });
    const request = { repoPath: h.repo, task: 'w', ownedPaths: ['src/**'], testCommand: RUNNER };
    await assert.rejects(
      () => h.manager.start({ ...request, acceptUnknownScopeBlockers: true }, { launch: false }),
      (error) => {
        assert.match(error.message, /verifier preflight refused the start/);
        assert.ok(error.message.indexOf('scripts/tests/a.js') < error.message.indexOf('of unknown scope'));
        return true;
      },
    );
    const accepted = await h.manager.start({ ...request, acceptVerifierBlockers: true }, { launch: false });
    assert.equal(accepted.verifierPreflight.blockersAccepted, true);
    assert.equal(accepted.verifierPreflight.acceptedScope, undefined);
    assert.equal(accepted.verifierPreflight.counts.blocking, 2);
    assert.equal(accepted.verifierPreflight.unknownScopeBlockers, 1);
    await h.manager.cancel(accepted.jobId);
  } finally {
    cleanup(h.repo);
  }
});
