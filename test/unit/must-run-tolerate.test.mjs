import test from 'node:test';
import assert from 'node:assert/strict';
import { computeMustRunTolerate, compactVerifierPreflight } from '../../src/verifier-preflight.mjs';

const finding = (testName, extra = {}) => ({ code: 'system-temp-write', path: 'tests/a.js', mustRun: true, testName, ...extra });
const value = (blocking, extra = {}) => ({ status: 'blocking', warnings: [], customRunner: 'scripts/r.js', blocking, ...extra });
const FILE_TEMPLATE = 'FAIL {file} :: {name}:';
const COMMAND = 'node scripts/r.js tests/a.js';

test('computeMustRunTolerate names file-prefixed entries, deduped, when the template has {file}', () => {
  const result = computeMustRunTolerate(value([finding('one'), finding('one'), finding('two')]), COMMAND, FILE_TEMPLATE);
  assert.deepEqual(result, { applyThenVerify: COMMAND, applyThenVerifyTolerate: ['a.js :: one', 'a.js :: two'] });
});

test('computeMustRunTolerate uses bare names when the template has no {file}', () => {
  assert.deepEqual(computeMustRunTolerate(value([finding('one')]), COMMAND, 'FAIL {name}:'), {
    applyThenVerify: COMMAND,
    applyThenVerifyTolerate: ['one'],
  });
});

test('computeMustRunTolerate records nothing on any doubt', () => {
  assert.equal(computeMustRunTolerate(value([finding('one'), finding('${dynamic}')]), COMMAND, FILE_TEMPLATE), undefined);
  assert.equal(computeMustRunTolerate(value([finding('one'), finding(undefined)]), COMMAND, FILE_TEMPLATE), undefined);
  assert.equal(computeMustRunTolerate(value([finding('x'.repeat(500))]), COMMAND, FILE_TEMPLATE), undefined);
  assert.equal(computeMustRunTolerate(value([finding('one')]), 'x'.repeat(1001), FILE_TEMPLATE), undefined);
  const many = Array.from({ length: 51 }, (_, index) => finding(`t${index}`));
  assert.equal(computeMustRunTolerate(value(many), COMMAND, FILE_TEMPLATE), undefined);
  const fifty = Array.from({ length: 50 }, (_, index) => finding(`t${index}`));
  assert.equal(computeMustRunTolerate(value(fifty), COMMAND, FILE_TEMPLATE).applyThenVerifyTolerate.length, 50);
  assert.equal(
    computeMustRunTolerate(value([finding('one')], { testNameExclusion: { testName: 'one', command: 'x' } }), COMMAND, FILE_TEMPLATE),
    undefined,
  );
});

test('the compact preflight keeps mustRunTolerate', () => {
  const mustRunTolerate = { applyThenVerify: COMMAND, applyThenVerifyTolerate: ['a.js :: one'] };
  assert.deepEqual(compactVerifierPreflight(value([finding('one')], { mustRunTolerate })).mustRunTolerate, mustRunTolerate);
});
