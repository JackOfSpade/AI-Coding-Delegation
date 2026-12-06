import test from 'node:test';
import assert from 'node:assert/strict';
import { macosProfile } from '../../src/sandbox.mjs';

const profile = (extra = {}) => macosProfile({ repoPath: '/repo', tempPath: '/tmp/offload-sandbox-x', ...extra });
const randomRules = (text) => text.split('\n').filter((line) => /\/dev\/u?random/.test(line));

test('the verifier profile grants read-only access to the random devices and nothing else under /dev', () => {
  const rules = randomRules(profile({ allowRootMetadata: true }));
  assert.ok(rules.includes('(allow file-read-data (literal "/dev/urandom") (literal "/dev/random"))'), rules.join('\n'));
  assert.ok(rules.includes('(allow file-read-metadata (literal "/dev/urandom") (literal "/dev/random"))'), rules.join('\n'));
  assert.equal(rules.length, 2);
  for (const rule of rules) assert.doesNotMatch(rule, /write|file-read\*|subpath/);
  assert.doesNotMatch(profile({ allowRootMetadata: true }), /subpath "\/dev"|subpath "\/dev\/u?random"/);
});

test('the worker profile grants neither random device', () => {
  assert.deepEqual(randomRules(profile()), []);
  assert.doesNotMatch(profile(), /\/dev\/u?random/);
});
