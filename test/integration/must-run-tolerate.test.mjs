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

async function harness() {
  const repo = makeRepo();
  const gitDir = await mkdtemp(`${tmpdir()}/offload-must-run-tolerate-`);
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

const COMMAND = 'node scripts/test-runner.js a.js';
const RUNNER = [
  'const files = process.argv.slice(2);',
  'let passed = 0;',
  'let failed = 0;',
  'for (const file of files) {',
  '  for (const test of (await import(`../${file}`)).default) {',
  '    try {',
  '      await test.run();',
  '      passed++;',
  '    } catch (error) {',
  '      failed++;',
  '      console.error(`FAIL ${file} :: ${test.name}:`, error.stack || error.message);',
  '    }',
  '  }',
  '}',
  'console.log(`\\n[TEST RUNNER] ${passed} passed, ${failed} failed`);',
  'process.exit(failed ? 1 : 0);',
  '',
].join('\n');
const SUITE = [
  "import { mkdtempSync } from 'node:fs';",
  'export default [',
  "  { name: 'stages a run', run() { mkdtempSync('/tmp/offload-stage-'); } },",
  "  { name: 'fine', run() {} },",
  '];',
  '',
].join('\n');
const NAMES = ['a.js :: stages a run'];

function fixture(repo) {
  write(join(repo, 'scripts/test-runner.js'), RUNNER);
  write(join(repo, 'a.js'), SUITE);
}

test('an owned system-temp-write blocker on a custom runner records mustRunTolerate and a verifier fix line', async () => {
  const h = await harness();
  try {
    fixture(h.repo);
    const request = { repoPath: h.repo, task: 'w', ownedPaths: ['a.js'], testCommand: COMMAND };
    await assert.rejects(
      () => h.manager.start(request, { launch: false }),
      (error) => {
        assert.ok(error.message.includes('verifier fix:'));
        assert.ok(error.message.includes('verifierMode "baseline-diff"'));
        assert.ok(error.message.includes(JSON.stringify(NAMES)));
        return true;
      },
    );
    const accepted = await h.manager.start({ ...request, acceptVerifierBlockers: true }, { launch: false });
    assert.deepEqual(accepted.verifierPreflight.mustRunTolerate, { applyThenVerify: COMMAND, applyThenVerifyTolerate: NAMES });
    const { report } = await h.manager.job(accepted.jobId);
    assert.ok(report.includes(`applyThenVerifyTolerate ${JSON.stringify(NAMES)}`));
    assert.ok(report.includes('no .offload.json edit is needed'));
    await h.manager.cancel(accepted.jobId);
  } finally {
    cleanup(h.repo);
  }
});
