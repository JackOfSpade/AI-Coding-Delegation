import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AnthropicMessagesProvider } from '../../src/provider/anthropic-messages.mjs';
import { ProviderError } from '../../src/provider/openai-chat.mjs';
import { CreditFallbackProvider } from '../../src/provider/fallback.mjs';
import { thinkingPrefixFingerprint } from '../../src/anthropic-content.mjs';

// A strict fake of Anthropic's signature rule: every thinking block carries a
// signature bound to the key and to the exact conversation before it. Any
// replay whose wire prefix differs from the one it was signed over is a 400.
const BASE_URL = 'https://api.anthropic.com';
const MODEL = 'claude-sonnet-5-5';
const TOOLS = [{ type: 'function', function: { name: 'read_file', description: 'read a file', parameters: { type: 'object' } } }];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const sign = (apiKey, system, wire) => sha(apiKey + JSON.stringify({ system, messages: wire }));
const keyScope = (apiKey) => sha(`offload-anthropic-thinking-scope:${BASE_URL}\n${apiKey}`).slice(0, 16);

const errorResponse = (status, message, type = 'invalid_request_error') =>
  new Response(JSON.stringify({ type: 'error', error: { type, message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const thinkingMessage = (k) => `messages.${k}.content.0: Invalid \`signature\` in \`thinking\` block`;
const thinkingBlocks = (body) =>
  body.messages.flatMap((message, index) =>
    message.role === 'assistant' && Array.isArray(message.content)
      ? message.content.filter((block) => block.type === 'thinking').map((block) => ({ index, signature: block.signature }))
      : [],
  );
const thinkingSigs = (body) => thinkingBlocks(body).map((block) => block.signature);

function strictServer() {
  const server = { requests: [], statuses: [], script: [], rejectThinking: false };
  const reply = (response) => {
    server.statuses.push(response.status);
    return response;
  };
  server.fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const key = init.headers['x-api-key'];
    server.requests.push(body);
    const scripted = server.script.shift();
    if (scripted) return reply(scripted(body));
    const blocks = thinkingBlocks(body);
    if (server.rejectThinking && blocks.length) return reply(errorResponse(400, thinkingMessage(blocks[0].index)));
    for (const block of blocks)
      if (block.signature !== sign(key, body.system, body.messages.slice(0, block.index)))
        return reply(errorResponse(400, thinkingMessage(block.index)));
    const id = `toolu_${key}_${server.requests.length}`;
    const events = [
      { type: 'message_start', message: { model: MODEL, usage: { input_tokens: 5 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: 'think', signature: sign(key, body.system, body.messages) },
      },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id, name: 'read_file' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a.js"}' } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ];
    return reply(
      new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
  };
  return server;
}

const providerFor = (server, apiKey = 'key-a', extra = {}) =>
  new AnthropicMessagesProvider({ baseUrl: BASE_URL, apiKey, model: MODEL, retries: 0, fetchImpl: server.fetchImpl, ...extra });

async function collect(provider, messages) {
  const events = [];
  for await (const event of provider.chat({ messages, tools: TOOLS })) events.push(event);
  return events;
}
function appendTurn(messages, events) {
  const calls = events.find((event) => event.toolCalls).toolCalls;
  const content = events.find((event) => event.anthropicContent);
  messages.push({
    role: 'assistant',
    content: '',
    tool_calls: calls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })),
    anthropic_content: content.anthropicContent,
    thinking_prefix: content.thinkingPrefix,
  });
  for (const call of calls) messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: `result of ${call.id}` });
}
async function step(provider, messages) {
  const events = await collect(provider, messages);
  appendTurn(messages, events);
  return events;
}
const start = () => [
  { role: 'system', content: 'worker rules' },
  { role: 'user', content: 'Inspect a.js.' },
];
const sigOf = (message) => message.anthropic_content.find((block) => block.type === 'thinking').signature;
const assistantShapes = (body) =>
  body.messages.filter((message) => message.role === 'assistant').map((message) => message.content.map((block) => block.type));

test('the strict fake accepts the provider output replayed intact and returns a signed thinking turn with thinkingPrefix', async () => {
  const server = strictServer();
  const provider = providerFor(server);
  const messages = start();
  const first = await step(provider, messages);
  const produced = first.find((event) => event.anthropicContent);
  assert.match(produced.thinkingPrefix, /^[0-9a-f]{16}$/);
  assert.equal(produced.thinkingPrefix, thinkingPrefixFingerprint(start(), 2, `${keyScope('key-a')}:0`));
  await step(provider, messages);
  await collect(provider, messages);
  assert.deepEqual(server.statuses, [200, 200, 200]);
  // Both earlier turns were replayed with their own signatures.
  assert.deepEqual(thinkingSigs(server.requests[2]), [sigOf(messages[2]), sigOf(messages[4])]);
});

test('the strict fake rejects a thinking block replayed after a notice was inserted before its turn', async () => {
  const server = strictServer();
  const messages = start();
  const provider = providerFor(server);
  await step(provider, messages);
  await step(provider, messages);
  // Wire: user0, a1(1), tool_result(2); a2 was signed over exactly those three.
  const stale = [
    ...server.requests[1].messages,
    { role: 'user', content: 'notice' },
    { role: 'assistant', content: messages[4].anthropic_content.filter((block) => block.type === 'thinking') },
  ];
  const response = await server.fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': 'key-a' },
    body: JSON.stringify({ system: server.requests[1].system, messages: stale }),
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { type: 'error', error: { type: 'invalid_request_error', message: thinkingMessage(4) } });
});

test('a notice inserted before an assistant turn that never saw it drops that turn thinking and Anthropic accepts the request', async () => {
  const server = strictServer();
  const provider = providerFor(server);
  const messages = start();
  await step(provider, messages);
  await step(provider, messages);
  // sys0 user1 a1(2) r1(3) a2(4) r2(5): the notice lands before a2, which was produced without it.
  messages.splice(4, 0, { role: 'user', content: 'notice' });
  await collect(provider, messages);
  assert.deepEqual(server.statuses, [200, 200, 200]);
  assert.deepEqual(thinkingSigs(server.requests[2]), [sigOf(messages[2])]);
  assert.deepEqual(assistantShapes(server.requests[2]), [['thinking', 'tool_use'], ['tool_use']]);
});

test('eliding an earlier tool result drops the thinking of the later turn that saw it in full; the earlier turn is kept', async () => {
  const server = strictServer();
  const provider = providerFor(server);
  const messages = start();
  await step(provider, messages);
  await step(provider, messages);
  // sys0 user1 a1(2) r1(3) a2(4) r2(5): r1 is rewritten in place after a2 was produced.
  messages[3] = { ...messages[3], content: '[tool output elided: 16 chars; request a narrower read if needed]', elided: true };
  await collect(provider, messages);
  assert.deepEqual(server.statuses, [200, 200, 200]);
  assert.deepEqual(thinkingSigs(server.requests[2]), [sigOf(messages[2])]);
  assert.deepEqual(assistantShapes(server.requests[2]), [['thinking', 'tool_use'], ['tool_use']]);
  // A turn produced after the elision records it and is replayed next time.
  appendTurn(messages, await collect(provider, messages));
  await collect(provider, messages);
  assert.deepEqual(server.statuses, [200, 200, 200, 200, 200]);
  assert.deepEqual(thinkingSigs(server.requests[4]), [sigOf(messages[2]), sigOf(messages[6])]);
});

test('GPT -> Sonnet hop: earlier turns without anthropic_content replay without thinking and are accepted', async () => {
  const server = strictServer();
  const provider = providerFor(server);
  const gptTurn = (id) => ({
    role: 'assistant',
    content: '',
    tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }],
    openai_reasoning: [{ type: 'reasoning', id: `rs_${id}`, encrypted_content: `ENC-${id}`, summary: [] }],
  });
  const result = (id) => ({ role: 'tool', tool_call_id: id, name: 'read_file', content: `result of ${id}` });
  const messages = [...start(), gptTurn('call_1'), result('call_1'), gptTurn('call_2'), result('call_2')];
  const first = await collect(provider, messages);
  assert.deepEqual(server.statuses, [200]);
  assert.deepEqual(thinkingSigs(server.requests[0]), []);
  assert.deepEqual(assistantShapes(server.requests[0]), [['tool_use'], ['tool_use']]);
  assert.equal(
    first.some((event) => 'thinkingReplayDropped' in event),
    false,
  );
  // The Sonnet turn produced after the hop is replayed; the GPT turns still carry none.
  appendTurn(messages, first);
  await collect(provider, messages);
  assert.deepEqual(server.statuses, [200, 200]);
  assert.deepEqual(thinkingSigs(server.requests[1]), [sigOf(messages[6])]);
});

test('Anthropic key A -> key B hop through CreditFallbackProvider never replays key A thinking under key B', async () => {
  const serverA = strictServer();
  const serverB = strictServer();
  const fallback = new CreditFallbackProvider({
    routes: [
      { provider: providerFor(serverA, 'key-a'), model: MODEL },
      { provider: providerFor(serverB, 'key-b'), model: MODEL },
    ],
  });
  const messages = start();
  await step(fallback, messages);
  await step(fallback, messages);
  assert.equal(fallback.stage, 0);
  assert.deepEqual(thinkingSigs(serverA.requests[1]), [sigOf(messages[2])]);
  // Key A is out of credit on the third request (it still sees A's own valid thinking).
  serverA.script.push(() => errorResponse(400, 'Your credit balance is too low to access the Anthropic API.'));
  await step(fallback, messages);
  assert.equal(fallback.stage, 1);
  assert.deepEqual(serverA.statuses, [200, 200, 400]);
  assert.deepEqual(thinkingSigs(serverA.requests[2]), [sigOf(messages[2]), sigOf(messages[4])]);
  assert.equal(serverB.requests.length, 1);
  assert.deepEqual(thinkingSigs(serverB.requests[0]), []);
  assert.deepEqual(assistantShapes(serverB.requests[0]), [['tool_use'], ['tool_use']]);
  assert.deepEqual(serverB.statuses, [200]);
  // Key B's own thinking is replayed afterwards; key A's still is not.
  await collect(fallback, messages);
  assert.deepEqual(serverB.statuses, [200, 200]);
  assert.deepEqual(thinkingSigs(serverB.requests[1]), [sigOf(messages[6])]);
});

test('a missing, v1 or malformed thinking_prefix drops the thinking, while the recorded one keeps it', async () => {
  const server = strictServer();
  const provider = providerFor(server);
  const messages = start();
  await step(provider, messages);
  const v1 = sha('offload-thinking-prefix-v1:').slice(0, 16);
  const variants = [
    ['missing', undefined],
    ['v1', v1],
    ['malformed', 'not-hex'],
    ['uppercase', messages[2].thinking_prefix.toUpperCase()],
    ['other scope', thinkingPrefixFingerprint(start(), 2, `${keyScope('key-b')}:0`)],
  ];
  assert.notEqual(v1, messages[2].thinking_prefix);
  for (const [label, prefix] of variants) {
    const variant = messages.map((message) => ({ ...message }));
    if (prefix === undefined) delete variant[2].thinking_prefix;
    else variant[2].thinking_prefix = prefix;
    await collect(provider, variant);
    assert.deepEqual(thinkingSigs(server.requests.at(-1)), [], label);
    assert.deepEqual(assistantShapes(server.requests.at(-1)), [['tool_use']], label);
    assert.equal(server.statuses.at(-1), 200, label);
  }
  await collect(provider, messages);
  assert.deepEqual(thinkingSigs(server.requests.at(-1)), [sigOf(messages[2])]);
  assert.equal(server.statuses.at(-1), 200);
});

const stripThinking = (body) => ({
  ...body,
  messages: body.messages.map((message) =>
    message.role === 'assistant' ? { ...message, content: message.content.filter((block) => block.type !== 'thinking') } : message,
  ),
});

test('a thinking rejection retries once without any earlier thinking, flags the first event, and keeps stripping', async () => {
  const server = strictServer();
  const provider = providerFor(server, 'key-a', { retries: 2 });
  const messages = start();
  await step(provider, messages);
  await step(provider, messages);
  server.rejectThinking = true;
  const events = await collect(provider, messages);
  // Two replayed blocks were rejected (400); the single retry carried none.
  assert.deepEqual(server.statuses, [200, 200, 400, 200]);
  assert.equal(thinkingSigs(server.requests[2]).length, 2);
  assert.deepEqual(thinkingSigs(server.requests[3]), []);
  assert.deepEqual(server.requests[3], stripThinking(server.requests[2]));
  assert.equal(server.requests[3].thinking.type, 'adaptive');
  assert.equal(events[0].thinkingReplayDropped, true);
  assert.ok(events[0].toolCalls, 'the flag rides on the first yielded event');
  assert.equal(events.slice(1).filter((event) => 'thinkingReplayDropped' in event).length, 0);
  // The same instance keeps stripping on the next request: one fetch, no flag, no retry.
  const next = await collect(provider, messages);
  assert.deepEqual(server.statuses, [200, 200, 400, 200, 200]);
  assert.deepEqual(thinkingSigs(server.requests[4]), []);
  assert.equal(
    next.some((event) => 'thinkingReplayDropped' in event),
    false,
  );
  // Thinking produced by the retry is bound to the raised floor and is replayable.
  const floor = messages.length;
  const produced = events.find((event) => event.anthropicContent);
  assert.equal(produced.thinkingPrefix, thinkingPrefixFingerprint(messages, floor, `${keyScope('key-a')}:${floor}`));
  assert.notEqual(produced.thinkingPrefix, thinkingPrefixFingerprint(messages, floor, `${keyScope('key-a')}:0`));
  server.rejectThinking = false;
  appendTurn(messages, events);
  await collect(provider, messages);
  assert.equal(server.statuses.at(-1), 200);
  assert.deepEqual(thinkingSigs(server.requests.at(-1)), [sigOf(messages[floor])]);
  assert.equal(server.requests.length, 6);
});

test('a thinking rejection on both attempts makes exactly two fetches and throws the retry error', async () => {
  const server = strictServer();
  const provider = providerFor(server, 'key-a', { retries: 2 });
  const messages = start();
  await step(provider, messages);
  server.script.push(() => errorResponse(400, thinkingMessage(1)));
  server.script.push(() => errorResponse(400, thinkingMessage(1)));
  await assert.rejects(
    () => collect(provider, messages),
    (error) => error instanceof ProviderError && error.status === 400 && error.hint === 'thinking_block' && error.kind === 'http',
  );
  assert.equal(server.requests.length, 3);
  assert.deepEqual(server.statuses, [200, 400, 400]);
  assert.deepEqual(thinkingSigs(server.requests[1]), [sigOf(messages[2])]);
  assert.deepEqual(thinkingSigs(server.requests[2]), []);
  // The retry's own (different) error is the one thrown. A new instance has not
  // raised its floor, so it still replays the thinking on its first attempt.
  server.script.push(() => errorResponse(400, thinkingMessage(1)));
  server.script.push(() => errorResponse(400, 'max_tokens: must be positive'));
  await assert.rejects(
    () => collect(providerFor(server, 'key-a', { retries: 2 }), [...messages]),
    (error) => error instanceof ProviderError && error.status === 400 && error.hint === undefined && error.kind === 'http',
  );
  assert.equal(server.requests.length, 5);
});

test('a thinking-worded 400 with no thinking in the wire is rethrown unchanged without a retry', async () => {
  const server = strictServer();
  const provider = providerFor(server);
  server.script.push(() => errorResponse(400, thinkingMessage(0)));
  await assert.rejects(
    () => collect(provider, start()),
    (error) => error instanceof ProviderError && error.status === 400 && error.hint === 'thinking_block' && error.attempts === 1,
  );
  assert.equal(server.requests.length, 1);
  // Thinking that the local check already dropped is not "in the wire" either.
  const messages = start();
  await step(provider, messages);
  delete messages[2].thinking_prefix;
  server.script.push(() => errorResponse(400, thinkingMessage(2)));
  await assert.rejects(
    () => collect(provider, messages),
    (error) => error.hint === 'thinking_block',
  );
  assert.equal(server.requests.length, 3);
});

test('a non-thinking 400 or a credit-exhaustion 400 with thinking in the wire is never retried', async () => {
  const server = strictServer();
  const provider = providerFor(server);
  const messages = start();
  await step(provider, messages);
  server.script.push(() => errorResponse(400, 'tool_use ids must be unique'));
  await assert.rejects(
    () => collect(provider, messages),
    (error) => error instanceof ProviderError && error.kind === 'http' && error.status === 400 && error.hint === 'tool_pairing',
  );
  assert.equal(server.requests.length, 2);
  assert.deepEqual(thinkingSigs(server.requests[1]), [sigOf(messages[2])]);
  server.script.push(() => errorResponse(400, 'Your credit balance is too low to access the Anthropic API.'));
  await assert.rejects(
    () => collect(provider, messages),
    (error) => error instanceof ProviderError && error.kind === 'credit_exhausted' && error.hint === undefined,
  );
  assert.equal(server.requests.length, 3);
  // A thinking-worded error with another status is not a signature rejection either.
  server.script.push(() => errorResponse(500, thinkingMessage(2), 'api_error'));
  await assert.rejects(
    () => collect(provider, messages),
    (error) => error.status === 500,
  );
  assert.equal(server.requests.length, 4);
  // The replay floor never moved: the next ordinary request still replays the thinking.
  await collect(provider, messages);
  assert.deepEqual(thinkingSigs(server.requests.at(-1)), [sigOf(messages[2])]);
  assert.equal(server.statuses.at(-1), 200);
});
