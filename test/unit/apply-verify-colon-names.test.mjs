import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCustomTestOutput } from '../../src/apply-verify.mjs';

const templates = { failureLine: 'FAIL {file} :: {name}:', summaryLine: '[TEST RUNNER] {passed} passed, {failed} failed' };
const SUMMARY = '[TEST RUNNER] 5 passed, 1 failed\n';

test('a {name}: template keeps colons inside the test name and drops the error text', () => {
  const parsed = parseCustomTestOutput(`FAIL a.js :: group: case one: Error: EPERM\n${SUMMARY}`, templates);
  assert.deepEqual(parsed.failures, ['a.js :: group: case one']);
});

test('an AssertionError header after the name is not part of the name', () => {
  const parsed = parseCustomTestOutput(`FAIL a.js :: group: case two: AssertionError [ERR_ASSERTION]: boom\n${SUMMARY}`, templates);
  assert.deepEqual(parsed.failures, ['a.js :: group: case two']);
});

test('a trailing-colon line parses the full name', () => {
  const parsed = parseCustomTestOutput(`FAIL a.js :: group: case three:\n${SUMMARY}`, templates);
  assert.deepEqual(parsed.failures, ['a.js :: group: case three']);
});
