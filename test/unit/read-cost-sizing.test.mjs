import test from 'node:test';
import assert from 'node:assert/strict';
import {
  READ_CHARS_PER_TOKEN,
  READ_COST_WARN_FRACTION,
  WRITE_RETENTION_MAX,
  buildBudgetSizing,
  estimateReadCostUsd,
  readCostWarning,
  safeBudgetSizing,
  storedWriteRetention,
  writeRetentionChars,
} from '../../src/budget-sizing.mjs';
import { writeAgentContext } from '../../src/core.mjs';
import { AgentContext } from '../../src/agent/context.mjs';

// The rates the field job ran on (USD per 1M tokens).
const rates = { miss: 2, hit: 0.1, write: 2.5 };

test('writeRetentionChars keeps the declared reads plus headroom between 96k and 240k, and is undefined when unknown', () => {
  assert.equal(WRITE_RETENTION_MAX, 240_000);
  assert.equal(writeRetentionChars(0), 96_000);
  assert.equal(writeRetentionChars(40_000), 96_000);
  // The field case: about 120,000 characters of declared notes against the old fixed 96,000.
  assert.equal(writeRetentionChars(120_000), 168_000);
  assert.equal(writeRetentionChars(493_035), 240_000);
  for (const unknown of [undefined, null, -1, 1.5, '120000', Number.NaN])
    assert.equal(writeRetentionChars(unknown), undefined, String(unknown));
});

test('storedWriteRetention clamps a stored value and leaves a job without one on the context default', () => {
  assert.equal(storedWriteRetention(168_000), 168_000);
  assert.equal(storedWriteRetention(10), 96_000);
  assert.equal(storedWriteRetention(9_000_000), 240_000);
  for (const absent of [undefined, 0, -5, 1.5, '168000']) assert.equal(storedWriteRetention(absent), undefined, String(absent));
});

test('a write worker context uses the echoed retention; a legacy job keeps the default', () => {
  const sized = writeAgentContext([], { readChars: 120_000, retentionChars: 168_000 });
  assert.ok(sized instanceof AgentContext);
  assert.equal(sized.maxToolChars, 168_000);
  assert.equal(sized.pinReads, false, 'only report jobs pin their reads');
  assert.equal(writeAgentContext([], { retentionChars: 9_000_000 }).maxToolChars, 240_000);
  const fallback = new AgentContext([]).maxToolChars;
  assert.equal(fallback, 96_000);
  assert.equal(writeAgentContext([], undefined).maxToolChars, fallback);
  assert.equal(writeAgentContext([], { readChars: 120_000 }).maxToolChars, fallback);
  const prior = [{ role: 'user', content: 'earlier round' }];
  assert.deepEqual(writeAgentContext(prior, { retentionChars: 168_000 }).messages, prior, 'a continuation keeps its conversation');
});

test('write jobs echo readChars and retentionChars through the same bounded sizing record', () => {
  const resolved = { maxTurns: 80, turnsSource: 'default', turnPolicy: 'auto', warnings: [] };
  const sizing = buildBudgetSizing({ resolved, files: [], readChars: 120_000, retentionChars: writeRetentionChars(120_000) });
  assert.equal(sizing.readChars, 120_000);
  assert.equal(sizing.retentionChars, 168_000);
  assert.equal(safeBudgetSizing(sizing).retentionChars, 168_000);
});

test('estimateReadCostUsd: one cache write, then cached carry for half the read turns and every later turn', () => {
  const estimate = estimateReadCostUsd({ readChars: 70_000, retentionChars: 118_000, readTurns: 4, turns: 24, rates });
  assert.equal(estimate.tokens, 70_000 / READ_CHARS_PER_TOKEN);
  assert.equal(estimate.overflowChars, 0);
  assert.equal(estimate.retainedChars, undefined);
  // 20,000 tokens written once at $2.50, then carried at $0.10 for 4/2 + 20 turns.
  assert.ok(Math.abs(estimate.usd - (20_000 * 2.5 + 20_000 * 0.1 * 22) / 1e6) < 1e-12);
  assert.ok(Math.abs(estimate.requestUsd - (20_000 * 2) / 1e6) < 1e-12);
  // Without a cache-write rate the uncached input rate prices the first read.
  const uncached = estimateReadCostUsd({ readChars: 70_000, rates: { miss: 2, hit: 0.1 } });
  assert.ok(Math.abs(uncached.usd - (20_000 * 2) / 1e6) < 1e-12);
});

test('estimateReadCostUsd charges reads beyond the retention again: a second read and a cache rewrite per elision batch', () => {
  const kept = estimateReadCostUsd({ readChars: 240_000, retentionChars: 240_000, rates });
  const over = estimateReadCostUsd({ readChars: 480_000, retentionChars: 240_000, rates });
  assert.equal(kept.overflowChars, 0);
  assert.equal(over.overflowChars, 240_000);
  assert.equal(over.retainedChars, 240_000);
  const carried = Math.ceil(240_000 / READ_CHARS_PER_TOKEN);
  // Twice the characters: the first read, the second read of the overflow, and 2 x (240k / 120k) rewrites of the kept context.
  const written = Math.ceil(480_000 / READ_CHARS_PER_TOKEN) + carried + 4 * carried;
  assert.ok(Math.abs(over.usd - (written * 2.5) / 1e6) < 1e-9);
  assert.ok(over.usd > 3 * kept.usd, 'more than proportional to the size');
});

test('estimateReadCostUsd is undefined for unusable inputs and never throws', () => {
  for (const bad of [
    undefined,
    {},
    { readChars: -1, rates },
    { readChars: 1.5, rates },
    { readChars: 10_000 },
    { readChars: 10_000, rates: { miss: 2 } },
    { readChars: 10_000, rates: { miss: Number.NaN, hit: 0.1 } },
    { readChars: 10_000, rates: { miss: -2, hit: 0.1 } },
  ])
    assert.equal(estimateReadCostUsd(bad), undefined, JSON.stringify(bad));
  const loose = estimateReadCostUsd({ readChars: 35_000, retentionChars: 'x', readTurns: -3, turns: 'many', rates });
  assert.ok(Math.abs(loose.usd - (10_000 * 2.5) / 1e6) < 1e-12, 'bad turn counts carry nothing');
});

test('readCostWarning fires on the field job (493 KB of reads on a $5 cap) and names the cost, the share and the fix', () => {
  assert.equal(READ_COST_WARN_FRACTION, 0.25);
  const field = { readChars: 493_035, retentionChars: writeRetentionChars(493_035), readTurns: 24, turns: 55, rates, maxUsd: 5 };
  const warning = readCostWarning(field);
  assert.match(warning, /^declared reads \(~493 KB, about 141k tokens\) are large for budget\.maxUsd 5: /);
  assert.match(warning, /for the sized 55 turns is estimated at \$1\.86 \(37% of maxUsd\) before any edit/);
  assert.match(warning, /they exceed the 240 KB a worker keeps in context, so parts are read and billed again/);
  assert.match(warning, /Narrow relevantPaths with :START-END ranges, split the package, or raise budget\.maxUsd\.$/);
  assert.ok(warning.length <= 400, `fits the bounded echo (${warning.length})`);
  assert.equal(safeBudgetSizing({ maxTurns: 80, turnsSource: 'default', turnPolicy: 'auto', warnings: [warning] }).warnings[0], warning);
  // The same reads on a route at half the price stay under a quarter of the cap.
  assert.equal(readCostWarning({ ...field, rates: { miss: 1, hit: 0.05, write: 1.25 } }), undefined);
});

test('readCostWarning stays silent for the other write jobs of that session and for reads a small cap can afford', () => {
  // Declared reads, sized turns and caps of the jobs that finished (146 KB to 414 KB on $1.50 to $4).
  const others = [
    { readChars: 146_969, readTurns: 7, turns: 32, maxUsd: 1.5 },
    { readChars: 292_123, readTurns: 6, turns: 25, maxUsd: 3.5 },
    { readChars: 119_000, readTurns: 5, turns: 22, maxUsd: 4 },
    { readChars: 137_000, readTurns: 6, turns: 24, maxUsd: 3 },
  ];
  for (const job of others)
    assert.equal(readCostWarning({ ...job, retentionChars: writeRetentionChars(job.readChars), rates }), undefined, JSON.stringify(job));
  assert.equal(readCostWarning({ readChars: 20_000, retentionChars: 96_000, readTurns: 1, turns: 20, rates, maxUsd: 0.5 }), undefined);
});

test('readCostWarning warns without the retention clause when the reads fit in context but not in a small cap', () => {
  const warning = readCostWarning({ readChars: 150_000, retentionChars: 198_000, readTurns: 7, turns: 30, rates, maxUsd: 0.5 });
  assert.match(warning, /^declared reads \(~150 KB, about 43k tokens\) are large for budget\.maxUsd 0\.5: /);
  assert.match(warning, /\(\d+% of maxUsd\) before any edit\. Narrow relevantPaths/);
  assert.doesNotMatch(warning, /keeps in context/);
});

test('readCostWarning needs a usable cap and usable rates', () => {
  const base = { readChars: 493_035, retentionChars: 240_000, readTurns: 24, turns: 55, rates };
  for (const maxUsd of [undefined, 0, -1, Number.NaN, Infinity, '5'])
    assert.equal(readCostWarning({ ...base, maxUsd }), undefined, String(maxUsd));
  assert.equal(readCostWarning({ ...base, maxUsd: 5, rates: undefined }), undefined);
  assert.equal(readCostWarning({ ...base, maxUsd: 5, rates: { miss: undefined, hit: undefined } }), undefined);
  assert.equal(readCostWarning(), undefined);
});
