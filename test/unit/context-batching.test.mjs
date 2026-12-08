import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentContext, ELISION_BATCH_DIVISOR, ELISION_HARD_FACTOR } from '../../src/agent/context.mjs';

const readCall = (id) => ({ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `${id}.md` }) } });
const toolResults = (context) => context.snapshot().filter((message) => message.role === 'tool');
const live = (context) => toolResults(context).filter((message) => !message.elided);
const liveChars = (context) => live(context).reduce((sum, message) => sum + message.content.length, 0);

/** One read per turn; returns how many turns rewrote an earlier message (each is a full prompt-cache rewrite). */
async function readTurns(context, count, size) {
  let rewrites = 0;
  const peaks = [];
  for (let i = 0; i < count; i++) {
    const before = context.snapshot().map((message) => message.content);
    context.add({ role: 'assistant', content: '', tool_calls: [readCall(`r${i}`)] });
    context.addToolResult(`r${i}`, 'x'.repeat(size), 'read_file');
    await context.flush();
    const after = context.snapshot().map((message) => message.content);
    if (before.some((content, index) => content !== after[index])) rewrites++;
    peaks.push(liveChars(context));
  }
  return { rewrites, peak: Math.max(...peaks) };
}

test('large reads no longer elide one result per turn: the recorded 34-turn read-only job rewrites its cache a few times, not 26', async () => {
  // The write-job defaults, and reads of one full read_file page each.
  const context = new AgentContext([{ role: 'system', content: 's' }]);
  const { rewrites, peak } = await readTurns(context, 34, 24_000);
  // Before the change, every turn from the tenth on elided exactly one result.
  assert.ok(rewrites <= 7, `rewrites: ${rewrites}`);
  assert.ok(rewrites >= 3, 'retention still runs');
  // Bounded: the eight retained results plus one batch, never past the hard factor.
  assert.ok(peak <= ELISION_HARD_FACTOR * context.maxToolChars, `peak: ${peak}`);
  assert.ok(peak <= 13 * 24_000, `peak: ${peak}`);
  const kept = live(context);
  assert.ok(kept.length >= context.keepRecentToolResults + 1, 'the recent results and the current transaction are intact');
  assert.equal(toolResults(context).at(-1).elided, undefined);
});

test('a deferred pass waits for a batch worth half of what it leaves, then elides the whole batch at once', async () => {
  assert.equal(ELISION_BATCH_DIVISOR, 2);
  const context = new AgentContext([], { maxToolChars: 96_000, keepRecentToolResults: 8 });
  const elidedAfter = [];
  for (let i = 0; i < 14; i++) {
    context.add({ role: 'assistant', content: '', tool_calls: [readCall(`r${i}`)] });
    context.addToolResult(`r${i}`, 'x'.repeat(24_000), 'read_file');
    await context.flush();
    elidedAfter.push(toolResults(context).filter((message) => message.elided).length);
  }
  // The newest result and the eight before it are always kept. Older ones become eligible one per turn and
  // wait: nine kept results hold 216,000 characters, so a batch must free 108,000, which takes five results.
  assert.deepEqual(elidedAfter.slice(0, 13), new Array(13).fill(0));
  assert.equal(elidedAfter[13], 5);
  assert.deepEqual(
    toolResults(context).map((message) => message.elided === true),
    [...new Array(5).fill(true), ...new Array(9).fill(false)],
    'oldest first',
  );
});

test('small results keep the old behaviour: one pass down to half the limit', async () => {
  const context = new AgentContext([], { maxToolChars: 96_000, keepRecentToolResults: 8 });
  const { rewrites } = await readTurns(context, 49, 2_000);
  assert.equal(rewrites, 1);
  assert.ok(liveChars(context) <= 48_000);
  assert.equal(live(context).length, 23);
});

test('past the hard factor a pass runs whatever its size, so a context of oversized results stays bounded', async () => {
  const context = new AgentContext([], { maxToolChars: 10_000, keepRecentToolResults: 1 });
  const { rewrites, peak } = await readTurns(context, 6, 24_000);
  // The retained window alone is over four times the limit: nothing can be batched, as before.
  assert.equal(rewrites, 4);
  assert.ok(peak <= 3 * 24_000);
});
