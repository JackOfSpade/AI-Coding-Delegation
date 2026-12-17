import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../../src/store.mjs';
import { JobManager } from '../../src/job-manager.mjs';
import { gitPatchApplier, gitSnapshots } from '../../src/core.mjs';
import { findSourceReaders, sourceReadersLine } from '../../src/source-readers.mjs';
import { compactReport } from '../../src/report.mjs';
import {
  cleanupIsolatedWorktree,
  createIsolatedWorktree,
  integrateRecordedTree,
  openIsolatedWorktree,
  pinJobTrees,
} from '../../src/worktree.mjs';
import { cleanup, git, makeRepo, write } from '../unit/helpers.mjs';

function fixture() {
  const repo = makeRepo();
  write(join(repo, 'src/view.jsx'), 'export const View = 1;\n');
  write(join(repo, 'src/other.js'), 'export const other = 1;\n');
  // Relative to the test file, to the repository root, and a plain import.
  write(join(repo, 'scripts/tests/relative.js'), "readFileSync(new URL('../../src/view.jsx', import.meta.url));\n");
  write(join(repo, 'scripts/tests/rooted.js'), "fs.readFileSync(path.resolve('src/other.js'), 'utf8');\n");
  write(join(repo, 'scripts/tests/imports.js'), "import { View } from '../../src/view.jsx';\nreadFileSync(temp);\n");
  write(join(repo, 'scripts/tests/named.js'), "readFileSync('src/view.jsx');\n");
  return repo;
}
const OWNED = ['src/**'];
const COMMAND = 'node scripts/test-runner.js named.js';

test('findSourceReaders names only the suites testCommand skips that read an owned source', () => {
  const repo = fixture();
  try {
    assert.deepEqual(findSourceReaders({ repoPath: repo, ownedPaths: OWNED, testCommand: COMMAND }), {
      files: [
        { path: 'scripts/tests/relative.js', reads: ['src/view.jsx'] },
        { path: 'scripts/tests/rooted.js', reads: ['src/other.js'] },
      ],
      total: 2,
    });
    assert.equal(findSourceReaders({ repoPath: repo, ownedPaths: OWNED, testCommand: 'npm test' }), undefined);
    assert.equal(findSourceReaders({ repoPath: repo, ownedPaths: OWNED }).total, 3);
    assert.equal(findSourceReaders({ repoPath: repo, ownedPaths: OWNED, testCommand: 'node --test scripts/tests' }), undefined);
  } finally {
    cleanup(repo);
  }
});

test('the finished line keeps only suites that read a changed file', () => {
  const found = {
    files: [
      { path: 'a.test.js', reads: ['src/view.jsx'] },
      { path: 'b.test.js', reads: ['src/other.js'] },
    ],
  };
  const line = sourceReadersLine(found, { changed: ['src/other.js'] });
  assert.match(line, /^source-reader warning: 1 test file\(s\).*\(src\/other\.js\): b\.test\.js; run them in the primary checkout$/);
  assert.equal(sourceReadersLine(found, { changed: ['README.md'] }), '');
  const report = compactReport({ id: 'x', status: 'DONE_VERIFIED', files: [{ path: 'src/view.jsx', status: 'M' }], sourceReaders: found });
  assert.ok(report.includes('(src/view.jsx): a.test.js'), report);
  assert.equal(report.includes('b.test.js'), false, report);
});

test('start warns about source-reading suites through the real manager', async () => {
  const repo = fixture();
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'fixture']);
  const gitDir = await mkdtemp(`${tmpdir()}/offload-source-readers-`);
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
  try {
    const started = await manager.start({ repoPath: repo, task: 'w', ownedPaths: OWNED, testCommand: COMMAND }, { launch: false });
    const warning = started.warnings.find((line) => line.startsWith('source-reader warning:'));
    assert.ok(warning.includes('scripts/tests/relative.js, scripts/tests/rooted.js'), warning);
    assert.ok(warning.endsWith('add them to testCommand'), warning);
    const { report } = await manager.job(started.jobId);
    assert.ok(report.includes('scripts/tests/rooted.js'), report);
    await manager.cancel(started.jobId);
  } finally {
    cleanup(repo);
  }
});
