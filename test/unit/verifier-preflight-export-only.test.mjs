import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compactVerifierPreflight,
  preflightVerifier,
  verifierBlockingMessage,
  verifierPreflightLines,
} from '../../src/verifier-preflight.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'offload-export-only-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  return { root, write };
}

const NODE_FLAGS = '--max-old-space-size=4096 --import ./scripts/test-stubs/register.mjs';
const RUNNER_SCRIPT = `node ${NODE_FLAGS} scripts/test-runner.js`;
const RUNNER_SOURCE =
  "import base64 from './tests/base64.js';\nimport('./tests/other.js');\nconst suites = { 'base64.js': base64 };\nfor (const name of process.argv.slice(2)) for (const test of suites[name] ?? []) await test.run();\n";
const SUITE_SOURCE = "export default [\n  { name: 'one', run() {} },\n  { name: 'two', run() {} },\n];\n";

function jobSearch(t, { withScript = true } = {}) {
  const { root, write } = fixture(t);
  if (withScript) write('package.json', JSON.stringify({ scripts: { 'test:unit': RUNNER_SCRIPT } }));
  write('scripts/test-stubs/register.mjs', 'export {};\n');
  write('scripts/test-runner.js', RUNNER_SOURCE);
  write('scripts/tests/base64.js', SUITE_SOURCE);
  write('scripts/tests/other.js', "export default [{ name: 'three', run() {} }];\n");
  return { root, write };
}

const exportOnly = (result) => (result.blocking ?? []).filter((finding) => finding.code === 'export-only-suite');
const FIRST_COMMAND = `${RUNNER_SCRIPT} scripts/tests/base64.js`;

test('(a) a testCommand that runs an export-only suite directly is blocked with the project runner command', (t) => {
  const { root } = jobSearch(t);
  const result = preflightVerifier({ repoPath: root, testCommand: 'node scripts/tests/base64.js' });
  assert.equal(result.status, 'blocking');
  assert.deepEqual(exportOnly(result), [
    {
      code: 'export-only-suite',
      path: 'testCommand',
      suite: 'scripts/tests/base64.js',
      tests: 2,
      runner: 'scripts/test-runner.js',
      command: FIRST_COMMAND,
    },
  ]);
  assert.equal(result.suggestedTestCommand, FIRST_COMMAND);
});

test('(b) node --test over several export-only suites flags each and lists them all in the command', (t) => {
  const { root } = jobSearch(t);
  const result = preflightVerifier({ repoPath: root, testCommand: 'node --test scripts/tests/base64.js scripts/tests/other.js' });
  const command = `${RUNNER_SCRIPT} scripts/tests/base64.js scripts/tests/other.js`;
  assert.deepEqual(exportOnly(result), [
    {
      code: 'export-only-suite',
      path: 'testCommand',
      suite: 'scripts/tests/base64.js',
      tests: 2,
      runner: 'scripts/test-runner.js',
      command,
    },
    {
      code: 'export-only-suite',
      path: 'testCommand',
      suite: 'scripts/tests/other.js',
      tests: 1,
      runner: 'scripts/test-runner.js',
      command,
    },
  ]);
  assert.equal(result.suggestedTestCommand, command);
});

test('(c) the project runner command itself is not flagged', (t) => {
  const { root } = jobSearch(t);
  const result = preflightVerifier({ repoPath: root, testCommand: FIRST_COMMAND });
  assert.deepEqual(exportOnly(result), []);
  assert.equal(result.suggestedTestCommand, undefined);
  const viaScript = preflightVerifier({ repoPath: root, testCommand: 'npm run test:unit' });
  assert.deepEqual(exportOnly(viaScript), []);
});

test('(d) a node:test file that calls test() and it() is not flagged', (t) => {
  const { root, write } = jobSearch(t);
  write(
    'test/real.test.mjs',
    "import test, { it } from 'node:test';\ntest('a', () => {});\nit('b', () => {});\nexport default [{ name: 'x', run() {} }];\n",
  );
  const direct = preflightVerifier({ repoPath: root, testCommand: 'node test/real.test.mjs' });
  assert.deepEqual(exportOnly(direct), []);
  const viaTestFlag = preflightVerifier({ repoPath: root, testCommand: 'node --test test/real.test.mjs' });
  assert.deepEqual(exportOnly(viaTestFlag), []);
});

test('(e) an export-only suite with no runner anywhere is blocked without a command', (t) => {
  const { root, write } = fixture(t);
  write('scripts/tests/base64.js', SUITE_SOURCE);
  const result = preflightVerifier({ repoPath: root, testCommand: 'node scripts/tests/base64.js' });
  assert.deepEqual(exportOnly(result), [{ code: 'export-only-suite', path: 'testCommand', suite: 'scripts/tests/base64.js', tests: 2 }]);
  assert.equal(result.suggestedTestCommand, undefined);
  const message = verifierBlockingMessage(result);
  assert.ok(message.includes('A testCommand that runs only export-only test files executes no test, so a pass would prove nothing.'));
  assert.ok(
    message.includes(
      "verifier blocker: testCommand runs scripts/tests/base64.js directly, but it only exports its 2 test(s) as objects and runs none, so the verifier would pass with no test run — run it through the project's test runner instead",
    ),
    message,
  );
  assert.ok(!message.includes('writes the verifier sandbox is certain to deny'));
});

test('(e2) a runner found only by scanning the repo (no package script) supplies the command', (t) => {
  const { root } = jobSearch(t, { withScript: false });
  const result = preflightVerifier({ repoPath: root, testCommand: 'node scripts/tests/base64.js' });
  assert.deepEqual(exportOnly(result), [
    {
      code: 'export-only-suite',
      path: 'testCommand',
      suite: 'scripts/tests/base64.js',
      tests: 2,
      runner: 'scripts/test-runner.js',
      command: 'node scripts/test-runner.js scripts/tests/base64.js',
    },
  ]);
});

test('(f) the refusal message, the lines and the compact view carry the command', (t) => {
  const { root } = jobSearch(t);
  const result = preflightVerifier({ repoPath: root, testCommand: 'node scripts/tests/base64.js' });
  const line = `verifier blocker: testCommand runs scripts/tests/base64.js directly, but it only exports its 2 test(s) as objects and runs none, so the verifier would pass with no test run — run it through the project runner: \`${FIRST_COMMAND}\``;
  const message = verifierBlockingMessage(result).split(' | ');
  assert.equal(
    message[0],
    'verifier preflight refused the start: A testCommand that runs only export-only test files executes no test, so a pass would prove nothing.',
  );
  assert.ok(message.includes(line), message.join('\n'));
  assert.ok(verifierPreflightLines(result).includes(line), verifierPreflightLines(result).join('\n'));
  const view = compactVerifierPreflight(result).findings[0];
  assert.equal(view.code, 'export-only-suite');
  assert.equal(view.suite, 'scripts/tests/base64.js');
  assert.equal(view.tests, 2);
  assert.equal(view.runner, 'scripts/test-runner.js');
  assert.equal(view.command, FIRST_COMMAND);
});
