import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop } from '../../src/agent/loop.mjs';
import { AgentContext } from '../../src/agent/context.mjs';
import { thinkingPrefixFingerprint } from '../../src/anthropic-content.mjs';
import { autoExtensionNotice, noEditSteerNotice, withAutoExtension } from '../../src/core.mjs';

const call = (name, argText = '{}', id = 'id') => ({ id, name, arguments: argText });
const FINISH = { finish: { summary: 'done', concerns: [], testsRun: [] } };
const tools = { execute: async (name) => (name === 'finish' ? FINISH : 'file contents') };
const THINKING = [
  { type: 'thinking', thinking: 'Read the file first.', signature: 'signed-thought' },
  { type: 'tool_use', id: 'read', name: 'read_file', input: '{"path":"a"}' },
];
// Turn 1 is a thinking assistant tool call (extra fields ride on the anthropicContent event); later turns read once more or finish.
const thinkingProvider = (requests, { extra = {}, turns = 2 } = {}) => {
  let turn = 0;
  return {
    async *chat({ messages }) {
      requests.push(structuredClone(messages));
      turn++;
      if (turn === 1) {
        yield { toolCalls: [call('read_file', '{"path":"a"}', 'read')] };
        yield { anthropicContent: THINKING, ...extra };
        return;
      }
      if (turn < turns) {
        yield { toolCalls: [call('read_file', '{"path":"b"}', `read${turn}`)] };
        return;
      }
      yield { toolCalls: [call('finish', '{"summary":"done"}', 'finish')] };
    },
  };
};
const roles = (messages) => messages.map((message) => message.role);

for (const [label, answer, notice] of [
  ['extension', { wrapUp: true, extraTurns: 40 }, autoExtensionNotice(40, false)],
  ['no-edit steer', { steer: 'no-edits', turnsUsed: 20, maxTurns: 50 }, noEditSteerNotice(20, 50)],
]) {
  test(`the ${label} notice is stored after the thinking turn's tool result and before the next assistant turn`, async () => {
    const requests = [];
    const context = new AgentContext();
    const ref = {};
    let answered = false;
    const progress = withAutoExtension(
      async (event) => {
        if (event.action !== 'provider_request_pending' || answered) return undefined;
        answered = true;
        return answer;
      },
      () => ref.loop,
      context,
      false,
    );
    ref.loop = new AgentLoop({ provider: thinkingProvider(requests), context, tools, progress });
    const result = await ref.loop.run({ task: 'inspect' });
    assert.equal(result.status, 'DONE');
    const stored = context.snapshot();
    assert.deepEqual(roles(stored).slice(0, 5), ['user', 'assistant', 'tool', 'user', 'assistant']);
    assert.deepEqual(stored[1].anthropic_content, THINKING);
    assert.deepEqual(stored[2].tool_call_id, 'read');
    assert.deepEqual(stored[3], { role: 'user', content: notice });
    assert.equal(stored.filter((message) => message.content === notice).length, 1, 'stored exactly once');
    assert.equal(requests.length, 2);
    assert.equal(
      requests[0].some((message) => message.content === notice),
      false,
      'the first request never carried the notice',
    );
    assert.deepEqual(roles(requests[1]), ['user', 'assistant', 'tool', 'user']);
    assert.deepEqual(requests[1].at(-1), { role: 'user', content: notice });
    assert.equal(requests[1][2].role, 'tool');
    // The replayed thinking turn is preceded by exactly what its request carried.
    assert.deepEqual(requests[1].slice(0, 3), [...stored.slice(0, 3)]);
    assert.deepEqual(requests[0], [{ role: 'user', content: 'inspect' }]);
  });
}

test('queueNotice rejects a non-string or empty value', () => {
  const loop = new AgentLoop({ provider: thinkingProvider([]), tools });
  for (const bad of [undefined, null, 5, '', {}, ['x'], true]) assert.throws(() => loop.queueNotice(bad), TypeError, JSON.stringify(bad));
});

test('queued notices are added in order on the next turn only', async () => {
  const requests = [];
  const context = new AgentContext();
  let queued = false;
  const loop = new AgentLoop({
    provider: thinkingProvider(requests, { turns: 3 }),
    context,
    tools,
    progress: async (event) => {
      if (event.action !== 'provider_request_pending' || queued) return undefined;
      queued = true;
      loop.queueNotice('first notice');
      loop.queueNotice('second notice');
      return undefined;
    },
  });
  assert.equal((await loop.run({ task: 'inspect' })).status, 'DONE');
  const stored = context.snapshot();
  assert.deepEqual(roles(stored).slice(0, 6), ['user', 'assistant', 'tool', 'user', 'user', 'assistant']);
  assert.deepEqual(
    stored.slice(3, 5).map((message) => message.content),
    ['first notice', 'second notice'],
  );
  assert.equal(stored.filter((message) => message.content === 'first notice' || message.content === 'second notice').length, 2);
  assert.equal(requests.length, 3);
  assert.deepEqual(
    requests[0].filter((message) => message.role === 'user').map((message) => message.content),
    ['inspect'],
  );
  const userContents = (messages) => messages.filter((message) => message.role === 'user').map((message) => message.content);
  assert.deepEqual(userContents(requests[1]), ['inspect', 'first notice', 'second notice']);
  assert.deepEqual(userContents(requests[2]), ['inspect', 'first notice', 'second notice'], 'not re-added on the turn after');
});

const runThinking = async (extra, { progress } = {}) => {
  const requests = [];
  const context = new AgentContext();
  const result = await new AgentLoop({ provider: thinkingProvider(requests, { extra }), context, tools, progress }).run({
    task: 'inspect',
  });
  return { requests, result, stored: context.snapshot() };
};

test('thinking_prefix is the provider-supplied prefix when one was received', async () => {
  const prefix = 'abcdef0123456789';
  const { requests, result, stored } = await runThinking({ thinkingPrefix: prefix });
  assert.equal(result.status, 'DONE');
  assert.notEqual(thinkingPrefixFingerprint(requests[0]), prefix, 'the fallback would have produced a different value');
  assert.equal(stored[1].thinking_prefix, prefix);
});

test('thinking_prefix falls back to the computed fingerprint without a provider prefix', async () => {
  const { requests, stored } = await runThinking({});
  assert.equal(stored[1].thinking_prefix, thinkingPrefixFingerprint(requests[0]));
});

test('a malformed thinkingPrefix or non-boolean thinkingReplayDropped is rejected', async () => {
  for (const extra of [
    { thinkingPrefix: 'ABCDEF0123456789' },
    { thinkingPrefix: 'abcdef012345678' },
    { thinkingPrefix: 'abcdef01234567890' },
    { thinkingPrefix: 'g'.repeat(16) },
    { thinkingPrefix: 1234567890123456 },
    { thinkingPrefix: null },
    { thinkingReplayDropped: 'yes' },
    { thinkingReplayDropped: 1 },
    { thinkingReplayDropped: null },
  ])
    await assert.rejects(runThinking(extra), /Provider yielded invalid event/, JSON.stringify(extra));
});

test('provider_thinking_replay_dropped is emitted exactly once for a request that reported it', async () => {
  const events = [];
  const requests = [];
  let turn = 0;
  const provider = {
    async *chat({ messages }) {
      requests.push(structuredClone(messages));
      turn++;
      if (turn === 1) {
        // Reported on two events of the same request: still a single notification.
        yield { thinkingReplayDropped: true, toolCalls: [call('read_file', '{"path":"a"}', 'read')] };
        yield { thinkingReplayDropped: true };
        yield { thinkingReplayDropped: false };
        return;
      }
      yield { toolCalls: [call('finish', '{"summary":"done"}', 'finish')] };
    },
  };
  const result = await new AgentLoop({ provider, tools, progress: async (event) => void events.push(event) }).run({ task: 'inspect' });
  assert.equal(result.status, 'DONE');
  assert.deepEqual(
    events.filter((event) => event.action === 'provider_thinking_replay_dropped'),
    [{ turn: 1, action: 'provider_thinking_replay_dropped' }],
  );
});

test('no provider_thinking_replay_dropped is emitted when nothing was reported', async () => {
  const events = [];
  const { result } = await runThinking({ thinkingReplayDropped: false }, { progress: async (event) => void events.push(event) });
  assert.equal(result.status, 'DONE');
  assert.deepEqual(
    events.filter((event) => event.action === 'provider_thinking_replay_dropped'),
    [],
  );
});

const bigTranscript = () => {
  const messages = [{ role: 'user', content: 'task' }];
  for (let index = 0; index < 4; index++) {
    messages.push(
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `c${index}`, type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }],
      },
      { role: 'tool', tool_call_id: `c${index}`, name: 'read_file', content: `${index}`.repeat(2000) },
    );
  }
  return messages;
};
const MARKER = /^\[tool output elided: 2000 chars; request a narrower read if needed\]$/;
// Every tool message of a yielded snapshot is either the untouched original or the marker with elided: true.
const assertElisionFlags = (snapshot, original, expectedElided) => {
  const toolIndexes = snapshot.flatMap((message, index) => (message.role === 'tool' ? [index] : []));
  assert.equal(toolIndexes.length, 4);
  const elided = toolIndexes.filter((index) => MARKER.test(snapshot[index].content));
  assert.equal(elided.length, expectedElided);
  for (const index of toolIndexes) {
    if (elided.includes(index)) assert.equal(snapshot[index].elided, true, `message ${index} carries elided: true`);
    else assert.deepEqual(snapshot[index], original[index], `message ${index} is untouched`);
  }
};

test('ordinary and deep budget projections mark every elided clone and leave the live context alone', () => {
  const context = new AgentContext(bigTranscript(), { keepRecentToolResults: 2 });
  const original = context.snapshot();
  assert.deepEqual(original, bigTranscript());
  const ordinary = [...context.providerBudgetElisionSnapshots()];
  assert.equal(ordinary.length, 1, 'one older result is beyond the retained two');
  assert.equal(ordinary[0].elidedToolResults, 1);
  assertElisionFlags(ordinary[0].messages, original, 1);
  const deep = [...context.providerBudgetDeepElisionSnapshots()];
  assert.deepEqual(
    deep.map((candidate) => candidate.elidedToolResults),
    [2, 3],
  );
  deep.forEach((candidate, offset) => assertElisionFlags(candidate.messages, original, offset + 2));
  // The newest transaction's result is never touched in any projection.
  for (const candidate of [...ordinary, ...deep]) assert.deepEqual(candidate.messages.at(-1), original.at(-1));
  assert.deepEqual(context.snapshot(), original, 'the durable context is unchanged');
  assert.equal(
    context.snapshot().some((message) => message.elided === true),
    false,
  );
});
