import test from 'node:test';
import assert from 'node:assert/strict';
import { compactReport } from '../../src/report.mjs';

const NAMES = ['a.js :: stages a run', 'a.js :: cleans up'];
const job = (environment, extra = {}) => ({
  id: 'oj-tol',
  status: 'VERIFY_ENV_FAILED',
  mode: 'write',
  workspacePath: '/w',
  before: 'a'.repeat(40),
  workspaceAfter: 'b'.repeat(40),
  files: [{ path: 'src/a.js', status: 'M' }],
  revertFiles: ['src/a.js'],
  testCommand: 'node scripts/test-runner.js a.js',
  verify: { command: 'node scripts/test-runner.js a.js', verdict: 'FAIL', result: { code: 1, sandbox: 'macos' } },
  verifyEnvironment: { kind: 'preexisting-unchanged', cause: 'temp-dir-denied', detail: '2 failing', tolerate: NAMES, ...environment },
  ...extra,
});
const nextLine = (report) => report.split('\n').find((line) => line.startsWith('next:'));

test('a complete clean tolerate list makes the full-testCommand tolerate apply the first next action', () => {
  const report = compactReport(job({ failingCount: 2, applyThenVerify: 'node scripts/test-runner.js other.js', excludes: ['a.js'] }));
  const next = nextLine(report);
  assert.ok(next, report);
  assert.ok(
    next.startsWith(
      `next: offload_apply with applyThenVerify \`node scripts/test-runner.js a.js\` and applyThenVerifyTolerate [${NAMES.map((name) => JSON.stringify(name)).join(', ')}] · offload_apply with applyThenVerify \`node scripts/test-runner.js other.js\``,
    ),
    next,
  );
});

test('an incomplete tolerate list (fewer names than failing tests) is not offered first', () => {
  const report = compactReport(job({ failingCount: 5, applyThenVerify: 'node scripts/test-runner.js other.js', excludes: ['a.js'] }));
  const next = nextLine(report) ?? '';
  assert.equal(next.includes('applyThenVerifyTolerate'), false, next);
});
