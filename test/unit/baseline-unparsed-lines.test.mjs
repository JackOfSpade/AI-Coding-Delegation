import test from 'node:test';
import assert from 'node:assert/strict';
import { compareFailureRuns, createFailureCollector, describeBaseline } from '../../src/verify-baseline.mjs';

const run = (text, { roots = [] } = {}) => {
  const collector = createFailureCollector({ roots });
  collector.push(text, 'stdout');
  return { code: 1, sandboxed: true, truncated: false, parsed: collector.finish() };
};

test('collector keeps failure-shaped lines with paths, temp dirs and durations normalised', () => {
  const parsed = run(
    [
      '✗ a in /w/offload-sandbox-AbC123/x (12ms)',
      'ok fine',
      '  FAIL /root1/src/t.js took 4.5ms',
      'FAILED thing',
      '× cross',
      '✖ heavy',
      'not ok 3 - tap name # time=1.2ms',
    ].join('\n'),
    { roots: ['/root1'] },
  ).parsed;
  assert.deepEqual(parsed.failureLines, [
    '✗ a in /w/offload-sandbox-<id>/x',
    'FAIL <ws>/src/t.js took <t>',
    'FAILED thing',
    '× cross',
    '✖ heavy',
    'not ok 3 - tap name',
  ]);
});

test('collector bounds the number and length of failure lines', () => {
  const collector = createFailureCollector();
  for (let i = 0; i < 500; i += 1) collector.push(`✗ failure number ${i}\n`);
  collector.push(`✗ ${'x'.repeat(3000)}\n`);
  const lines = collector.finish().failureLines;
  assert.equal(lines.length, 200);
  assert.ok(lines.every((line) => line.length <= 240));
});

test('an unparseable comparison splits failure lines into new and also-in-snapshot without changing the verdict', () => {
  const baseline = run('✗ shared one (3ms)\n✗ shared two\n');
  const result = run('✗ shared one (9ms)\n✗ brand new\n✗ shared two\n');
  const decision = compareFailureRuns({ baseline, result });
  assert.equal(decision.status, 'inconclusive');
  assert.equal(decision.reason, 'unparseable-output');
  assert.equal(decision.pass, false);
  assert.deepEqual(decision.unparsedFailures.new, ['✗ brand new']);
  assert.deepEqual(decision.unparsedFailures.shared, ['✗ shared one', '✗ shared two']);
  const described = describeBaseline(decision, { baseline, result });
  assert.deepEqual(described.unparsedFailures, { comparable: true, new: ['✗ brand new'], shared: ['✗ shared one', '✗ shared two'] });
});

test('a snapshot run with no output labels the lines not comparable instead of new', () => {
  const baseline = run('');
  const result = run('✗ something\n');
  const decision = compareFailureRuns({ baseline, result });
  assert.equal(decision.reason, 'unparseable-output');
  assert.equal(decision.unparsedFailures.comparable, false);
  assert.deepEqual(decision.unparsedFailures.new, []);
  assert.deepEqual(decision.unparsedFailures.notComparable, ['✗ something']);
});

test('a comparable result carries no unparsed lines', () => {
  const baseline = run('✖ a\nℹ fail 1\n');
  const result = run('✖ a\n✖ b\nℹ fail 2\n');
  const decision = compareFailureRuns({ baseline, result });
  assert.equal(decision.status, 'compared');
  assert.equal(decision.unparsedFailures, undefined);
  assert.equal(describeBaseline(decision, { baseline, result }).unparsedFailures, undefined);
});
