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
  const gitDir = await mkdtemp(`${tmpdir()}/offload-must-run-fix-`);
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

const COMMAND = 'node --test test/cwd.test.mjs';
const SUITE =
  "import { mkdtempSync } from 'node:fs';\nimport { join } from 'node:path';\nimport test from 'node:test';\ntest('makes a scratch dir', () => {\n  mkdtempSync(join(process.cwd(), '.coord-career-'));\n});\n";

test('an owned temp-outside-scope blocker leads the refusal and the accepted start with the exact fix', async () => {
  const h = await harness();
  try {
    write(join(h.repo, 'test/cwd.test.mjs'), SUITE);
    const request = { repoPath: h.repo, task: 'w', ownedPaths: ['test/**'], testCommand: COMMAND };
    await assert.rejects(
      () => h.manager.start(request, { launch: false }),
      (error) => {
        assert.ok(error.message.startsWith('verifier fix: re-start with extraWritable [".coord-career-**"]'));
        assert.ok(error.message.includes(`applyThenVerify \`${COMMAND}\` and applyThenVerifyIn "scratch"`));
        assert.ok(error.message.length <= 3_000);
        return true;
      },
    );
    const accepted = await h.manager.start({ ...request, acceptVerifierBlockers: true }, { launch: false });
    assert.deepEqual(accepted.verifierPreflight.mustRunFix, {
      extraWritable: ['.coord-career-**'],
      applyThenVerify: COMMAND,
      applyThenVerifyIn: 'scratch',
    });
    const { report } = await h.manager.job(accepted.jobId);
    assert.match(
      report,
      /verifier fix: this accepted run will end VERIFY_ENV_FAILED unless extraWritable \[".coord-career-\*\*"\] is declared/,
    );
    await h.manager.cancel(accepted.jobId);
  } finally {
    cleanup(h.repo);
  }
});

test('a blocker outside ownedPaths carries no mustRunFix', async () => {
  const h = await harness();
  try {
    write(join(h.repo, 'test/cwd.test.mjs'), SUITE);
    const request = { repoPath: h.repo, task: 'w', ownedPaths: ['src/**'], testCommand: COMMAND, acceptVerifierBlockers: true };
    const accepted = await h.manager.start(request, { launch: false });
    assert.equal(accepted.verifierPreflight.blockersAccepted, true);
    assert.equal(accepted.verifierPreflight.mustRunFix, undefined);
    await h.manager.cancel(accepted.jobId);
  } finally {
    cleanup(h.repo);
  }
});
