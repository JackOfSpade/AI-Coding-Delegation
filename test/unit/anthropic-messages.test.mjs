import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  AnthropicMessagesProvider,
  resolveLatestAnthropicSonnet,
  resolveLatestAnthropicOpus,
} from '../../src/provider/anthropic-messages.mjs';
import { ProviderError, providerFailure } from '../../src/provider/openai-chat.mjs';
import { CreditFallbackProvider } from '../../src/provider/fallback.mjs';
import { thinkingPrefixFingerprint } from '../../src/anthropic-content.mjs';
import { resolveLatestDeepSeekFlash } from '../../src/provider/model-discovery.mjs';

const sseResponse = (events) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });

test('Anthropic Messages provider translates the local transcript and normalizes an SSE response', async () => {
  let endpoint, request;
  const provider = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-sonnet-5-5',
    retries: 0,
    fetchImpl: async (url, init) => {
      endpoint = url;
      request = { ...init, body: JSON.parse(init.body) };
      return sseResponse([
        { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 11, cache_read_input_tokens: 2 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
        { type: 'message_stop' },
      ]);
    },
  });
  const events = [];
  for await (const event of provider.chat({
    messages: [
      { role: 'system', content: 'local-only worker' },
      { role: 'user', content: 'say hello' },
    ],
    tools: [{ type: 'function', function: { name: 'finish', description: 'finish safely', parameters: { type: 'object' } } }],
  }))
    events.push(event);
  assert.equal(endpoint, 'https://api.anthropic.com/v1/messages');
  assert.equal(request.redirect, 'error');
  assert.equal(request.headers['x-api-key'], 'test-key');
  assert.equal(request.body.model, 'claude-sonnet-5-5');
  assert.deepEqual(request.body.cache_control, { type: 'ephemeral' });
  assert.deepEqual(request.body.thinking, { type: 'adaptive' });
  assert.deepEqual(request.body.output_config, { effort: 'medium' });
  assert.equal(request.body.max_tokens, 16_384);
  assert.deepEqual(request.body.system, [{ type: 'text', text: 'local-only worker' }]);
  assert.deepEqual(request.body.messages, [{ role: 'user', content: 'say hello' }]);
  assert.deepEqual(events, [
    { text: 'hello', model: 'claude-sonnet-5-5' },
    {
      usage: { inputTokens: 13, outputTokens: 3, cacheHitTokens: 2, cacheMissTokens: 11, totalTokens: 16 },
      model: 'claude-sonnet-5-5',
    },
    { providerFinishReason: 'stop' },
  ]);
});

test('Anthropic Messages provider sends parallel tool results in one immediate user message', async () => {
  let request;
  const provider = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-sonnet-5-5',
    retries: 0,
    fetchImpl: async (_url, init) => {
      request = JSON.parse(init.body);
      return sseResponse([
        { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 11 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'done' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]);
    },
  });
  for await (const _ of provider.chat({
    messages: [
      { role: 'user', content: 'Read both files.' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'toolu_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } },
          { id: 'toolu_b', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.js"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'toolu_a', name: 'read_file', content: 'contents of a' },
      { role: 'tool', tool_call_id: 'toolu_b', name: 'read_file', content: 'contents of b' },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', description: 'read a file', parameters: { type: 'object' } } }],
  })) {
  }
  assert.deepEqual(request.messages, [
    { role: 'user', content: 'Read both files.' },
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'toolu_a', name: 'read_file', input: { path: 'a.js' } },
        { type: 'tool_use', id: 'toolu_b', name: 'read_file', input: { path: 'b.js' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_a', content: 'contents of a' },
        { type: 'tool_result', tool_use_id: 'toolu_b', content: 'contents of b' },
      ],
    },
  ]);
});

test('Anthropic Messages provider preserves adaptive thinking blocks for the following tool-result turn', async () => {
  const requests = [];
  let turn = 0;
  const provider = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-sonnet-5-5',
    retries: 0,
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      turn++;
      if (turn === 1)
        return sseResponse([
          { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 10 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Inspect the file first.' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'thought-signature' } },
          { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_read', name: 'read_file' } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a.js"}' } },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } },
          { type: 'message_stop' },
        ]);
      return sseResponse([
        { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 20 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'done' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]);
    },
  });
  const first = [];
  for await (const event of provider.chat({
    messages: [{ role: 'user', content: 'Inspect a.js.' }],
    tools: [{ type: 'function', function: { name: 'read_file', description: 'read a file', parameters: { type: 'object' } } }],
  }))
    first.push(event);
  const replay = first.find((event) => event.anthropicContent)?.anthropicContent;
  assert.deepEqual(replay, [
    { type: 'thinking', thinking: 'Inspect the file first.', signature: 'thought-signature' },
    { type: 'tool_use', id: 'toolu_read', name: 'read_file', input: '{"path":"a.js"}' },
  ]);
  for await (const _ of provider.chat({
    messages: [
      { role: 'user', content: 'Inspect a.js.' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'toolu_read', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }],
        anthropic_content: replay,
        thinking_prefix: first.find((event) => event.anthropicContent).thinkingPrefix,
      },
      { role: 'tool', tool_call_id: 'toolu_read', name: 'read_file', content: 'export const a = 1;' },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', description: 'read a file', parameters: { type: 'object' } } }],
  })) {
  }
  assert.deepEqual(requests[1].messages, [
    { role: 'user', content: 'Inspect a.js.' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Inspect the file first.', signature: 'thought-signature' },
        { type: 'tool_use', id: 'toolu_read', name: 'read_file', input: { path: 'a.js' } },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: 'export const a = 1;' }] },
  ]);
});

test('Anthropic discovery chooses the newest listed concrete Sonnet model and refuses a credit error', async () => {
  const endpoints = [];
  const selected = await resolveLatestAnthropicSonnet({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    fetchImpl: async (url) => {
      endpoints.push(url);
      return new Response(
        JSON.stringify({
          data: [
            { id: 'claude-sonnet-5-5', line: 'sonnet' },
            { id: 'claude-sonnet-5-4', line: 'sonnet' },
          ],
        }),
      );
    },
  });
  assert.equal(selected, 'claude-sonnet-5-5');
  assert.equal(new URL(endpoints[0]).searchParams.get('lifecycle'), 'active');
  const pagedEndpoints = [];
  const paged = await resolveLatestAnthropicSonnet({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    fetchImpl: async (url) => {
      pagedEndpoints.push(url);
      return pagedEndpoints.length === 1
        ? new Response(JSON.stringify({ data: [{ id: 'claude-opus-5-5', line: 'opus' }], has_more: true, last_id: 'claude-opus-5-5' }))
        : new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-5-5', line: 'sonnet' }] }));
    },
  });
  assert.equal(paged, 'claude-sonnet-5-5');
  assert.equal(new URL(pagedEndpoints[1]).searchParams.get('after_id'), 'claude-opus-5-5');
  const compatibilityEndpoints = [];
  const compatible = await resolveLatestAnthropicSonnet({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    fetchImpl: async (url) => {
      compatibilityEndpoints.push(url);
      return compatibilityEndpoints.length === 1
        ? new Response(JSON.stringify({ error: { type: 'invalid_request_error' } }), { status: 400 })
        : new Response(
            JSON.stringify({
              data: [
                { id: 'claude-sonnet-5-4', line: 'sonnet', lifecycle: 'deprecated' },
                { id: 'claude-sonnet-5-3', line: 'sonnet', lifecycle: 'active' },
              ],
            }),
          );
    },
  });
  assert.equal(compatible, 'claude-sonnet-5-3');
  assert.equal(new URL(compatibilityEndpoints[0]).searchParams.get('lifecycle'), 'active');
  assert.equal(new URL(compatibilityEndpoints[1]).searchParams.has('lifecycle'), false);
  const provider = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-sonnet-5-5',
    retries: 0,
    fetchImpl: async () => new Response(JSON.stringify({ error: { type: 'credit_balance_too_low' } }), { status: 400 }),
  });
  await assert.rejects(
    async () => {
      for await (const _ of provider.chat({ messages: [], tools: [] })) {
      }
    },
    (error) => error instanceof ProviderError && error.kind === 'credit_exhausted',
  );
});

test('credit fallback switches once and keeps the concrete fallback model for the job', async () => {
  const seen = [];
  const provider = new CreditFallbackProvider({
    routes: [
      {
        provider: {
          async *chat() {
            throw new ProviderError('credit exhausted', { kind: 'credit_exhausted' });
          },
        },
        model: 'claude-sonnet-5-5',
      },
      {
        provider: {
          async *chat(request) {
            seen.push(request.model);
            yield { text: 'fallback', model: 'deepseek-flash' };
          },
        },
        model: 'deepseek-flash',
      },
    ],
  });
  const first = [];
  for await (const event of provider.chat({ messages: [], tools: [] })) first.push(event);
  assert.deepEqual(first, [{ text: 'fallback', model: 'deepseek-flash' }]);
  assert.equal(provider.fallbackUsed, true);
  assert.equal(provider.allowsResponseModel('claude-sonnet-5-5', 'deepseek-flash'), true);
  const second = [];
  for await (const event of provider.chat({ messages: [], tools: [] })) second.push(event);
  assert.deepEqual(seen, ['deepseek-flash', 'deepseek-flash']);
  assert.deepEqual(second, [{ text: 'fallback', model: 'deepseek-flash' }]);
});

test('DeepSeek discovery snapshots only the provider-maintained Flash route', async () => {
  let endpoint, init;
  const model = await resolveLatestDeepSeekFlash({
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'test-key',
    fetchImpl: async (url, options) => {
      endpoint = url;
      init = options;
      return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-flash' }] }));
    },
  });
  assert.equal(model, 'deepseek-flash');
  assert.equal(endpoint, 'https://api.deepseek.com/models');
  assert.equal(init.headers.authorization, 'Bearer test-key');
  await assert.rejects(
    () =>
      resolveLatestDeepSeekFlash({
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'test-key',
        fetchImpl: async () => new Response('{"data":[]}'),
      }),
    /No provider-maintained DeepSeek Flash model/,
  );
});

test('Opus discovery filters by line and uses provider release order across pages', async () => {
  const urls = [];
  const model = await resolveLatestAnthropicOpus({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    fetchImpl: async (url) => {
      urls.push(url);
      return new Response(
        JSON.stringify(
          urls.length === 1
            ? { data: [{ id: 'claude-sonnet-5-5', line: 'sonnet' }], has_more: true, last_id: 'claude-sonnet-5-5' }
            : {
                data: [
                  { id: 'claude-opus-5-5', line: 'opus' },
                  { id: 'claude-opus-4-8', line: 'opus' },
                ],
              },
        ),
      );
    },
  });
  assert.equal(model, 'claude-opus-5-5');
  assert.equal(new URL(urls[1]).searchParams.get('after_id'), 'claude-sonnet-5-5');
});

for (const streaming of [false, true]) {
  test(`provider transcript corruption is classified without leaking its body (${streaming ? 'SSE' : 'HTTP'})`, async () => {
    let requests = 0;
    const body = { type: 'error', error: { type: 'api_error', message: 'corrupt transcript: invalid interior JSON private-body' } };
    const provider = new AnthropicMessagesProvider({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'test-key',
      model: 'claude-opus-5-5',
      retries: 1,
      fetchImpl: async () => {
        requests++;
        return streaming ? sseResponse([body]) : new Response(JSON.stringify(body), { status: 400 });
      },
    });
    await assert.rejects(
      async () => {
        for await (const _ of provider.chat({ messages: [], tools: [], retryLimit: 0 })) {
          /* finite jobs do not auto-spend */
        }
      },
      (error) =>
        error instanceof ProviderError &&
        error.kind === 'transcript_corruption' &&
        error.retryable === true &&
        error.message === 'Provider transcript was corrupt',
    );
    assert.equal(requests, 1);
  });
}

test('an unrelated provider 400 error is never a transcript-corruption retry', async () => {
  const provider = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-opus-5-5',
    retries: 1,
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'invalid request' } }), { status: 400 }),
  });
  await assert.rejects(
    async () => {
      for await (const _ of provider.chat({ messages: [], tools: [] })) {
        /* consume */
      }
    },
    (error) => error.kind === 'http' && error.retryable === false,
  );
});

test('automatic worker caching retains the growing prefix and counts disjoint Anthropic cache tokens', async () => {
  const requests = [];
  const provider = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-opus-5-5',
    retries: 0,
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return sseResponse([
        {
          type: 'message_start',
          message: {
            model: 'claude-opus-5-5',
            usage:
              requests.length === 1
                ? { input_tokens: 10, cache_creation_input_tokens: 5000 }
                : { input_tokens: 2, cache_read_input_tokens: 5000, cache_creation_input_tokens: 20 },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ok' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
        { type: 'message_stop' },
      ]);
    },
  });
  const messages = [{ role: 'user', content: 'long stable prefix '.repeat(2000) }];
  const usages = [];
  for await (const event of provider.chat({ messages, tools: [] })) if (event.usage) usages.push(event.usage);
  messages.push({ role: 'assistant', content: 'ok' }, { role: 'user', content: 'continue' });
  for await (const event of provider.chat({ messages, tools: [] })) if (event.usage) usages.push(event.usage);
  for (const request of requests) assert.deepEqual(request.cache_control, { type: 'ephemeral' });
  assert.deepEqual(requests[1].messages.slice(0, 1), requests[0].messages);
  assert.deepEqual(usages, [
    { inputTokens: 5010, cacheHitTokens: 0, cacheMissTokens: 5010, cacheWriteTokens: 5000, outputTokens: 3, totalTokens: 5013 },
    { inputTokens: 5022, cacheHitTokens: 5000, cacheMissTokens: 22, cacheWriteTokens: 20, outputTokens: 3, totalTokens: 5025 },
  ]);
});

test('invalid Anthropic cache counters fail closed', async () => {
  for (const usage of [
    { input_tokens: 1, cache_creation_input_tokens: -1 },
    { input_tokens: 1, cache_read_input_tokens: 1.5 },
    { input_tokens: Number.MAX_SAFE_INTEGER, cache_read_input_tokens: 1 },
  ]) {
    const provider = new AnthropicMessagesProvider({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'test-key',
      model: 'claude-opus-5-5',
      retries: 0,
      fetchImpl: async () =>
        sseResponse([
          { type: 'message_start', message: { model: 'claude-opus-5-5', usage } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
          { type: 'message_stop' },
        ]),
    });
    await assert.rejects(async () => {
      for await (const _ of provider.chat({ messages: [], tools: [] })) {
      }
    }, /cache usage/);
  }
});

/** A 200 response whose SSE body sends one event and then never ends, until its request is aborted. */
const hangingFetch =
  (counter) =>
  async (_url, { signal }) => {
    counter.fetches += 1;
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 1 } } })}\n\n`),
        );
        signal.addEventListener('abort', () => controller.error(signal.reason ?? new Error('aborted')), { once: true });
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
const drain = async (provider, options = {}) => {
  for await (const _ of provider.chat({ messages: [{ role: 'user', content: 'x' }], tools: [], ...options })) {
  }
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('Anthropic: a response body that hangs mid-stream ends at attemptTimeoutMs as attempt_timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const counter = { fetches: 0 };
  const provider = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-sonnet-5-5',
    timeoutMs: 300_000,
    retries: 0,
    fetchImpl: hangingFetch(counter),
  });
  let outcome;
  const pending = drain(provider).then(
    () => (outcome = 'resolved'),
    (error) => (outcome = error),
  );
  for (let index = 0; index < 5; index += 1) await settle();
  assert.equal(counter.fetches, 1);
  t.mock.timers.tick(299_999);
  for (let index = 0; index < 5; index += 1) await settle();
  assert.equal(outcome, undefined, 'still within the attempt limit');
  t.mock.timers.tick(1);
  await pending;
  assert.ok(outcome instanceof ProviderError, String(outcome));
  assert.equal(outcome.kind, 'attempt_timeout');
  assert.equal(outcome.timeoutMs, 300_000);
  assert.equal(outcome.attempts, 1);
});

test('Anthropic: an already-aborted signal sends no request, and a cancel mid-stream ends it at once', async () => {
  const counter = { fetches: 0 };
  const provider = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-sonnet-5-5',
    timeoutMs: 300_000,
    retries: 3,
    fetchImpl: hangingFetch(counter),
  });
  const cancelled = new Error('job cancelled');
  await assert.rejects(drain(provider, { signal: AbortSignal.abort(cancelled) }), (error) => error === cancelled);
  assert.equal(counter.fetches, 0, 'nothing was sent after the cancel');
  const controller = new AbortController();
  const started = Date.now();
  const pending = drain(provider, { signal: controller.signal });
  setTimeout(() => controller.abort(cancelled), 50);
  await assert.rejects(pending, (error) => error === cancelled, 'the cancel, not a retry or a timeout, ends the request');
  assert.ok(Date.now() - started < 2_000);
  assert.equal(counter.fetches, 1, 'a cancel is never retried');
});

// Regression: oj-20261021-458f1a7c. A capped continuation that ran out of
// max_tokens mid tool_use failed as an opaque `request` provider failure
// instead of reaching the loop's output-cap recovery.
const cappedProvider = (events) =>
  new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-opus-5-5',
    retries: 0,
    fetchImpl: async () => sseResponse(events),
  });
const collect = async (provider, messages = [{ role: 'user', content: 'Edit a.js.' }]) => {
  const events = [];
  for await (const event of provider.chat({
    messages,
    tools: [{ type: 'function', function: { name: 'write_file', description: 'write a file', parameters: { type: 'object' } } }],
  }))
    events.push(event);
  return events;
};
const truncatedToolUse = (stopReason) => [
  { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Write the file.' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
  { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_write', name: 'write_file' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a.js","content":"export const' } },
  { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 16_384 } },
  { type: 'message_stop' },
];

test('Anthropic: max_tokens mid tool_use drops the fragment and reports a length finish', async () => {
  const events = await collect(cappedProvider(truncatedToolUse('max_tokens')));
  assert.equal(
    events.some((event) => event.toolCalls),
    false,
  );
  assert.deepEqual(events.find((event) => event.anthropicContent)?.anthropicContent, [
    { type: 'thinking', thinking: 'Write the file.', signature: 'sig' },
  ]);
  assert.deepEqual(events.at(-1), { providerFinishReason: 'length' });
});

const toolUseBlock = (index, id, name, partial) => [
  { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name } },
  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: partial } },
];
const cutStream = (blocks, stopReason) => [
  { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10 } } },
  ...blocks.flat(),
  { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 16_384 } },
  { type: 'message_stop' },
];

test('Anthropic: a length stop that cuts write_file yields one truncatedToolCall with the exact partial length just before the finish', async () => {
  const partial = '{"path":"a.js","content":"export const';
  const events = await collect(cappedProvider(cutStream([toolUseBlock(0, 'toolu_w', 'write_file', partial)], 'max_tokens')));
  assert.equal(
    events.some((event) => event.toolCalls),
    false,
  );
  assert.equal(events.filter((event) => event.truncatedToolCall).length, 1);
  assert.deepEqual(events.at(-2), { truncatedToolCall: { name: 'write_file', chars: partial.length } });
  assert.deepEqual(events.at(-1), { providerFinishReason: 'length' });
});

test('Anthropic: a length stop that cuts finish keeps its partial input for report salvage', async () => {
  const partial = '{"summary":"s","report":"Finding';
  const events = await collect(cappedProvider(cutStream([toolUseBlock(0, 'toolu_f', 'finish', partial)], 'max_tokens')));
  assert.deepEqual(
    events.filter((event) => event.truncatedToolCall),
    [{ truncatedToolCall: { name: 'finish', chars: partial.length, partial } }],
  );
});

test('Anthropic: with two truncated calls the larger one is reported', async () => {
  const small = '{"path":"s.js"';
  const large = '{"path":"big.js","content":"' + 'x'.repeat(500);
  const events = await collect(
    cappedProvider(
      cutStream([toolUseBlock(0, 'toolu_a', 'edit_file', small), toolUseBlock(1, 'toolu_b', 'write_file', large)], 'max_tokens'),
    ),
  );
  assert.deepEqual(
    events.filter((event) => event.truncatedToolCall),
    [{ truncatedToolCall: { name: 'write_file', chars: large.length } }],
  );
  assert.deepEqual(events.at(-1), { providerFinishReason: 'length' });
});

test('Anthropic: a complete non-length tool call yields no truncatedToolCall event', async () => {
  const events = await collect(
    cappedProvider(cutStream([toolUseBlock(0, 'toolu_w', 'write_file', '{"path":"a.js","content":"x"}')], 'tool_use')),
  );
  assert.equal(
    events.some((event) => 'truncatedToolCall' in event),
    false,
  );
  assert.equal(events.find((event) => event.toolCalls).toolCalls.length, 1);
  assert.deepEqual(events.at(-1), { providerFinishReason: 'tool_calls' });
});

test('Anthropic: incomplete tool JSON without a cap is a non-retryable response failure with a redacted reason', async () => {
  await assert.rejects(collect(cappedProvider(truncatedToolUse('tool_use'))), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.deepEqual(providerFailure(error), {
      kind: 'response',
      retryable: false,
      reason: 'incomplete_anthropic_tool_json',
    });
    return true;
  });
});

test('Anthropic: an unsigned thinking block cut by max_tokens is dropped and never replayed as an empty turn', async () => {
  const events = await collect(
    cappedProvider([
      { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Still planning' } },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 16_384 } },
      { type: 'message_stop' },
    ]),
  );
  assert.equal(
    events.some((event) => event.anthropicContent || event.text || event.toolCalls),
    false,
  );
  assert.deepEqual(events.at(-1), { providerFinishReason: 'length' });
  let request;
  const replay = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-opus-5-5',
    retries: 0,
    fetchImpl: async (_url, init) => {
      request = JSON.parse(init.body);
      return sseResponse(truncatedToolUse('max_tokens'));
    },
  });
  await collect(replay, [
    { role: 'user', content: 'Edit a.js.' },
    { role: 'assistant', content: '' },
    { role: 'user', content: 'Continue using an allowed tool call.' },
  ]);
  assert.deepEqual(request.messages, [
    { role: 'user', content: 'Edit a.js.' },
    { role: 'user', content: 'Continue using an allowed tool call.' },
  ]);
});

for (const [label, status, error, exhausted] of [
  [
    'explicit balance message',
    400,
    { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.' },
    true,
  ],
  ['payment failure without exhaustion', 402, { type: 'billing_error', message: 'Payment method declined' }, false],
  ['explicit credit code on 402', 402, { type: 'billing_error', code: 'insufficient_credit' }, true],
  ['code behind generic type', 400, { type: 'invalid_request_error', code: 'insufficient_credit' }, true],
  ['unrelated invalid request', 400, { type: 'invalid_request_error', message: 'Invalid tool schema' }, false],
  ['credit mention only', 400, { type: 'invalid_request_error', message: 'Please check your credits or billing settings' }, false],
  [
    'authentication with balance text',
    401,
    { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' },
    false,
  ],
  ['authentication envelope with credit code', 400, { type: 'authentication_error', code: 'insufficient_credit' }, false],
  ['authentication code', 403, { type: 'insufficient_credit' }, false],
  ['server failure', 500, { type: 'credit_balance_too_low' }, false],
  ['unsupported request', 400, { type: 'invalid_request_error', message: 'Thinking is not supported' }, false],
])
  test(`exhaustion classification: ${label}`, async () => {
    const provider = new AnthropicMessagesProvider({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'test-key',
      model: 'claude-sonnet-5-5',
      retries: 0,
      fetchImpl: async () => new Response(JSON.stringify({ error }), { status }),
    });
    await assert.rejects(
      async () => {
        for await (const _ of provider.chat({ messages: [], tools: [] })) {
        }
      },
      (failure) => {
        assert.equal(failure.kind, exhausted ? 'credit_exhausted' : 'http');
        assert.doesNotMatch(JSON.stringify(providerFailure(failure)), /Plans|Billing|balance|schema/);
        return true;
      },
    );
  });

async function anthropicFailure(status, error) {
  const provider = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-sonnet-5-5',
    retries: 0,
    fetchImpl: async () => new Response(JSON.stringify({ type: 'error', error }), { status }),
  });
  try {
    for await (const _ of provider.chat({ messages: [], tools: [] })) {
    }
  } catch (failure) {
    return failure;
  }
  throw new Error('expected the provider to fail');
}

for (const [label, message, hint] of [
  ['tool pairing', 'messages.3: tool_use ids must be unique', 'tool_pairing'],
  ['thinking block', 'messages.5.content.0: Invalid `signature` in `thinking` block', 'thinking_block'],
  ['cache control', 'messages.2.content.0: cache_control cannot be set on empty text', 'cache_control'],
  ['request size', 'messages: too many content blocks', 'request_size'],
  ['context length', 'prompt is too long: 210000 tokens > 200000 maximum', 'context_length'],
  ['usage limit', 'You have reached your specified API usage limits. You will regain access on 2026-06-01 at 00:00 UTC.', 'usage_limit'],
  ['credit wording without the exhaustion sentence', 'Your credit balance is low; add credits', 'credit_wording'],
])
  test(`provider error details: 400 ${label} records hint ${hint}`, async () => {
    const failure = await anthropicFailure(400, { type: 'invalid_request_error', message });
    assert.equal(failure.kind, 'http');
    assert.equal(failure.errorType, 'invalid_request_error');
    assert.equal(failure.hint, hint);
    const recorded = providerFailure(failure);
    assert.equal(recorded.errorType, 'invalid_request_error');
    assert.equal(recorded.hint, hint);
    const json = JSON.stringify(recorded);
    assert.doesNotMatch(json, /messages\.|ids must|balance|regain|210000|add credits|empty text|signature|content blocks/);
  });

test('provider error details: the exact exhaustion sentence is credit_exhausted without a hint', async () => {
  const failure = await anthropicFailure(400, {
    type: 'invalid_request_error',
    message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.',
  });
  assert.equal(failure.kind, 'credit_exhausted');
  assert.equal(failure.errorType, 'invalid_request_error');
  assert.equal(failure.hint, undefined);
  assert.equal('hint' in providerFailure(failure), false);
});

test('provider error details: an error type with a space or 100 characters is dropped', async () => {
  for (const type of ['invalid request', 'a'.repeat(100)]) {
    const failure = await anthropicFailure(400, { type, message: 'messages.3: tool_use ids must be unique' });
    assert.equal(failure.errorType, undefined);
    assert.equal('errorType' in providerFailure(failure), false);
    assert.equal(failure.hint, 'tool_pairing');
  }
});

for (const status of [429, 500, 503])
  test(`provider error details: HTTP ${status} records no type, code or hint`, async () => {
    const failure = await anthropicFailure(status, {
      type: 'overloaded_error',
      code: 'busy',
      message: 'messages.3: tool_use ids must be unique',
    });
    assert.equal(failure.kind, 'http');
    const recorded = providerFailure(failure);
    for (const field of ['errorType', 'errorCode', 'hint']) {
      assert.equal(field in recorded, false, field);
      assert.equal(failure[field], undefined, field);
    }
  });

test('fallback refuses partial streams, transport and ordinary HTTP errors', async () => {
  for (const kind of ['http', 'transport', 'partial']) {
    let transitions = 0,
      fallbackCalls = 0;
    const provider = new CreditFallbackProvider({
      routes: [
        {
          provider: {
            async *chat() {
              if (kind === 'partial') yield { text: 'partial' };
              throw new ProviderError('fixed failure', { kind: kind === 'partial' ? 'credit_exhausted' : kind, status: 400 });
            },
          },
          model: 'claude-sonnet-5-5',
        },
        {
          provider: {
            async *chat() {
              fallbackCalls++;
              yield { text: 'unexpected' };
            },
          },
          model: 'deepseek-flash',
        },
      ],
      onTransition: () => {
        transitions++;
      },
    });
    await assert.rejects(async () => {
      for await (const _ of provider.chat({ messages: [] })) {
      }
    });
    assert.equal(transitions, 0);
    assert.equal(fallbackCalls, 0);
  }
});

test('Anthropic output validation failures still yield one terminal billable usage record', async () => {
  const cases = [
    truncatedToolUse('tool_use'),
    [
      { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'unsigned' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
      { type: 'message_stop' },
    ],
    [
      { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10 } } },
      { type: 'content_block_delta', index: 99, delta: { type: 'text_delta', text: 'orphan' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
      { type: 'message_stop' },
    ],
  ];
  for (const stream of cases) {
    const observed = [];
    await assert.rejects(
      async () => {
        for await (const event of cappedProvider(stream).chat({ messages: [], tools: [] })) observed.push(event);
      },
      (error) => error instanceof ProviderError && error.kind === 'response',
    );
    assert.equal(observed.length, 1);
    assert.equal(observed[0].model, 'claude-opus-5-5');
    assert.equal(observed[0].usage.inputTokens, stream[0].message.usage.input_tokens);
    assert.equal(observed[0].usage.outputTokens, stream.at(-2).usage.output_tokens);
  }
});

test('Anthropic discovery cancels abort-ignoring headers, success bodies and error bodies', async () => {
  for (const phase of ['headers', 'body', 'error body']) {
    const controller = new AbortController();
    const reason = new Error('cancel model discovery');
    let releaseHeaders;
    let cancels = 0;
    const body = new ReadableStream({
      cancel() {
        cancels++;
        return new Promise(() => {});
      },
    });
    const response = new Response(body, { status: phase === 'error body' ? 403 : 200 });
    const pending = resolveLatestAnthropicSonnet({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'test-key',
      signal: controller.signal,
      fetchImpl: async () =>
        phase === 'headers'
          ? new Promise((resolve) => {
              releaseHeaders = resolve;
            })
          : response,
    });
    let outcome;
    pending.catch((error) => {
      outcome = error;
    });
    for (let i = 0; i < 10; i++) await settle();
    controller.abort(reason);
    for (let i = 0; i < 10; i++) await settle();
    assert.equal(outcome, reason, `cancellation must not wait for ${phase}`);
    await assert.rejects(pending, (error) => error === reason);
    if (releaseHeaders) {
      releaseHeaders(response);
      for (let i = 0; i < 10; i++) await settle();
    }
    assert.equal(cancels, 1);
  }
  let requests = 0;
  const reason = new Error('pre-cancelled');
  await assert.rejects(
    resolveLatestAnthropicSonnet({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'test-key',
      signal: AbortSignal.abort(reason),
      fetchImpl: async () => {
        requests++;
      },
    }),
    (error) => error === reason,
  );
  assert.equal(requests, 0);
});

test('Anthropic discovery has a deadline even when its transport ignores abort', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let requests = 0;
  const pending = resolveLatestAnthropicSonnet({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    timeoutMs: 30_000,
    fetchImpl: async () => {
      requests++;
      return new Promise(() => {});
    },
  });
  let outcome;
  pending.catch((error) => {
    outcome = error;
  });
  await settle();
  assert.equal(requests, 1);
  t.mock.timers.tick(30_000);
  for (let i = 0; i < 10; i++) await settle();
  assert.equal(outcome?.kind, 'attempt_timeout');
  assert.equal(outcome?.timeoutMs, 30_000);
  await assert.rejects(pending, (error) => error === outcome);
});

test('Anthropic stream errors cannot authorize tool execution even beside terminal metadata', async () => {
  const observed = [];
  const events = [
    { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_write', name: 'write_file' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
    { type: 'error', error: { type: 'overloaded_error', message: 'provider-private-body' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } },
    { type: 'message_stop' },
  ];
  await assert.rejects(
    async () => {
      for await (const event of cappedProvider(events).chat({ messages: [], tools: [] })) observed.push(event);
    },
    (error) => error.kind === 'response' && !error.message.includes('provider-private-body'),
  );
  assert.deepEqual(observed, [
    { usage: { inputTokens: 10, outputTokens: 7, cacheHitTokens: 0, cacheMissTokens: 10, totalTokens: 17 }, model: 'claude-opus-5-5' },
  ]);
});

test('Anthropic discovery rejects explicitly inactive models even when the server accepts its lifecycle filter', async () => {
  const selected = await resolveLatestAnthropicSonnet({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'claude-sonnet-6-0', line: 'sonnet', lifecycle: 'deprecated' },
            { id: 'claude-sonnet-5-5', line: 'sonnet', lifecycle: 'active' },
          ],
        }),
      ),
  });
  assert.equal(selected, 'claude-sonnet-5-5');
});

test('Anthropic aggregate output limits fail before exposing output and preserve its usage', async () => {
  for (const content of [
    [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'x'.repeat(600_000) } },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'y'.repeat(600_000) } },
    ],
    [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'duplicate', name: 'write_file' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'duplicate', name: 'write_file' } },
    ],
  ]) {
    const observed = [];
    const provider = cappedProvider([
      { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10 } } },
      ...content,
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
      { type: 'message_stop' },
    ]);
    await assert.rejects(
      async () => {
        for await (const event of provider.chat({ messages: [], tools: [] })) observed.push(event);
      },
      (error) => error.kind === 'response',
    );
    assert.deepEqual(observed, [
      { usage: { inputTokens: 10, outputTokens: 7, cacheHitTokens: 0, cacheMissTokens: 10, totalTokens: 17 }, model: 'claude-opus-5-5' },
    ]);
  }
});

const anthropicWith = (fetchImpl, extra = {}) =>
  new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-opus-5-5',
    timeoutMs: 30_000,
    retries: 1,
    fetchImpl,
    ...extra,
  });
const drainAnthropic = async (provider, request = {}) => {
  for await (const _ of provider.chat({ messages: [], tools: [], ...request })) {
    /* consume */
  }
};
const flushLoop = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};
const okEvents = () =>
  sseResponse([
    { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 1 } } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]);

test('Anthropic retries wait for a backoff delay instead of re-posting immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let requests = 0;
  const provider = anthropicWith(async () => (++requests === 1 ? new Response('{}', { status: 429 }) : okEvents()));
  const pending = drainAnthropic(provider);
  await flushLoop();
  assert.equal(requests, 1);
  t.mock.timers.tick(249);
  await flushLoop();
  assert.equal(requests, 1, 'still inside the minimum backoff');
  t.mock.timers.tick(251);
  await flushLoop();
  await pending;
  assert.equal(requests, 2);
});

test('cancelling during the Anthropic backoff rejects with the abort reason and posts once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let requests = 0;
  const controller = new AbortController();
  const provider = anthropicWith(async () => {
    requests++;
    return new Response('{}', { status: 429 });
  });
  const reason = new Error('cancelled');
  const outcome = drainAnthropic(provider, { signal: controller.signal }).catch((error) => error);
  await flushLoop();
  controller.abort(reason);
  assert.equal(await outcome, reason);
  assert.equal(requests, 1);
});

test('an oversized Anthropic SSE event is reported as sse_limit, not a generic transport failure', async () => {
  const big = `data: ${'x'.repeat(1_100_000)}\n\n`;
  const provider = anthropicWith(async () => new Response(big, { status: 200 }), { retries: 0 });
  await assert.rejects(
    () => drainAnthropic(provider),
    (error) => error.kind === 'sse_limit' && error.retryable === true && error.message === 'Chat request failed',
  );
});

test('a refused Anthropic redirect is not retried', async () => {
  let requests = 0;
  const provider = anthropicWith(
    async () => {
      requests++;
      throw Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') });
    },
    { retries: 2 },
  );
  await assert.rejects(
    () => drainAnthropic(provider),
    (error) => error.kind === 'redirect' && error.retryable === false && error.attempts === 1,
  );
  assert.equal(requests, 1);
});

test('Anthropic base URL validation shares the OpenAI loopback rules', () => {
  for (const baseUrl of ['http://127.0.0.2:9', 'http://LOCALHOST:9', 'http://[::1]:9'])
    assert.ok(anthropicWith(async () => okEvents(), { baseUrl }));
  assert.throws(() => anthropicWith(async () => okEvents(), { baseUrl: 'http://api.example.test' }), /HTTPS unless/);
  assert.throws(() => anthropicWith(async () => okEvents(), { baseUrl: 'ftp://x' }), /http\(s\) URL/);
});

// oj-20261108-51be0ee2: after Terra -> Sonnet -> Flash credit hops, the first
// Flash request carried Sonnet's tool-call turns (thinking blocks in
// anthropic_content, no reasoning_content) with DeepSeek thinking enabled.
// DeepSeek answers that with HTTP 400 "The `reasoning_content` in the thinking
// mode must be passed back to the API" (reproduced live on 2026-11-07).
test('an Anthropic -> DeepSeek credit hop mid-conversation sends a transcript DeepSeek accepts', async () => {
  const { AgentLoop } = await import('../../src/agent/loop.mjs');
  const { OpenAIChatProvider } = await import('../../src/provider/openai-chat.mjs');
  const anthropicRequests = [];
  const anthropic = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-sonnet-5-5',
    retries: 0,
    fetchImpl: async (_url, init) => {
      anthropicRequests.push(JSON.parse(init.body));
      if (anthropicRequests.length > 1)
        return new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' },
          }),
          { status: 400 },
        );
      return sseResponse([
        { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 10 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Read the file first.' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_read', name: 'read_file' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a.js"}' } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } },
        { type: 'message_stop' },
      ]);
    },
  });
  const deepseekPayloads = [];
  const deepseek = new OpenAIChatProvider({
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'k',
    model: 'deepseek-flash',
    retries: 0,
    thinking: { type: 'enabled' },
    reasoningEffort: 'high',
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      deepseekPayloads.push(payload);
      // DeepSeek's own rule: in thinking mode every assistant tool-call turn
      // must pass its reasoning_content back (an empty string is accepted).
      const missing = payload.messages.some(
        (message) => message.role === 'assistant' && message.tool_calls?.length && typeof message.reasoning_content !== 'string',
      );
      if (payload.thinking?.type !== 'disabled' && missing)
        return new Response(
          JSON.stringify({
            error: {
              message: 'The `reasoning_content` in the thinking mode must be passed back to the API.',
              type: 'invalid_request_error',
            },
          }),
          { status: 400 },
        );
      const chunk = (delta) => `data: ${JSON.stringify({ model: 'deepseek-flash', choices: [{ delta }] })}\n\n`;
      return new Response(
        chunk({
          content: '',
          tool_calls: [
            { index: 0, id: 'call_finish', type: 'function', function: { name: 'finish', arguments: '{"summary":"read a.js"}' } },
          ],
        }) +
          `data: ${JSON.stringify({ model: 'deepseek-flash', choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n` +
          `data: ${JSON.stringify({ model: 'deepseek-flash', choices: [], usage: { prompt_tokens: 30, completion_tokens: 5 } })}\n\n` +
          'data: [DONE]\n\n',
        { status: 200 },
      );
    },
  });
  const transitions = [];
  const provider = new CreditFallbackProvider({
    routes: [
      { provider: anthropic, model: 'claude-sonnet-5-5' },
      { provider: deepseek, model: 'deepseek-flash' },
    ],
    onTransition: (stage) => transitions.push(stage),
  });
  const executed = [];
  const result = await new AgentLoop({
    provider,
    model: 'claude-sonnet-5-5',
    maxTurns: 5,
    tools: {
      execute: async (name, args) => {
        executed.push(name);
        return name === 'finish' ? { finish: { summary: args.summary, concerns: [], testsRun: [] } } : 'contents of a.js';
      },
    },
  }).run({ task: 'Read a.js and finish.' });
  assert.equal(result.status, 'DONE', result.error);
  assert.deepEqual(transitions, [1]);
  assert.deepEqual(executed, ['read_file', 'finish']);
  assert.equal(anthropicRequests.length, 2, 'one tool turn on Sonnet, then the credit refusal');
  assert.equal(deepseekPayloads.length, 1, 'the first Flash request is accepted, never retried');
  const [payload] = deepseekPayloads;
  const replayed = payload.messages.find((message) => message.role === 'assistant');
  assert.deepEqual(
    replayed.tool_calls.map((entry) => entry.id),
    ['toolu_read'],
  );
  assert.equal('reasoning_content' in replayed, false, 'no reasoning is invented for the Sonnet turn');
  assert.equal('anthropic_content' in replayed, false, 'Anthropic thinking blocks never reach DeepSeek');
  assert.deepEqual(payload.thinking, { type: 'disabled' });
  assert.equal('reasoning_effort' in payload, false);
});

test('DeepSeek keeps thinking when every replayed tool-call turn has reasoning, and honors an explicit choice', async () => {
  const { OpenAIChatProvider } = await import('../../src/provider/openai-chat.mjs');
  const payloads = [];
  const provider = new OpenAIChatProvider({
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'k',
    model: 'deepseek-flash',
    retries: 0,
    thinking: { type: 'enabled' },
    reasoningEffort: 'high',
    fetchImpl: async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      return new Response(
        `data: ${JSON.stringify({ model: 'deepseek-flash', choices: [{ delta: { content: 'ok' } }] })}\n\n` +
          `data: ${JSON.stringify({ model: 'deepseek-flash', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n` +
          'data: [DONE]\n\n',
        { status: 200 },
      );
    },
  });
  const transcript = (reasoning) => [
    { role: 'user', content: 'Read a.js.' },
    {
      role: 'assistant',
      content: '',
      ...(reasoning === undefined ? {} : { reasoning_content: reasoning }),
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'x' },
  ];
  const send = async (messages, options = {}) => {
    for await (const _ of provider.chat({ messages, tools: [], ...options }));
    return payloads.at(-1);
  };
  for (const reasoning of ['Read it.', '']) {
    const payload = await send(transcript(reasoning));
    assert.deepEqual(payload.thinking, { type: 'enabled' }, JSON.stringify(reasoning));
    assert.equal(payload.reasoning_effort, 'high');
  }
  for (const reasoning of [undefined, null]) {
    const payload = await send(transcript(reasoning));
    assert.deepEqual(payload.thinking, { type: 'disabled' }, String(reasoning));
    assert.equal('reasoning_effort' in payload, false);
  }
  // A plain prior answer (no tool call) needs no reasoning replay.
  const plain = await send([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'again' },
  ]);
  assert.deepEqual(plain.thinking, { type: 'enabled' });
  // The loop's own explicit disabled-thinking request passes through unchanged.
  const explicit = await send(transcript(undefined), { thinking: { type: 'disabled' }, reasoning_effort: 'none' });
  assert.deepEqual(explicit.thinking, { type: 'disabled' });
  assert.equal(explicit.reasoning_effort, 'none');
});

// Anthropic binds a thinking signature to the conversation before it; Offload
// elides old tool output in place, so a block whose prefix changed must be dropped.
const thoughtTurn = (id, extra = {}) => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }],
  anthropic_content: [
    { type: 'thinking', thinking: `Think about ${id}.`, signature: `sig-${id}` },
    { type: 'tool_use', id, name: 'read_file', input: '{"path":"a.js"}' },
  ],
  ...extra,
});
// The adapter's per-instance scope: sha256 of endpoint and key, plus the replay floor (0).
const TEST_SCOPE = `${createHash('sha256').update('offload-anthropic-thinking-scope:https://api.anthropic.com\ntest-key').digest('hex').slice(0, 16)}:0`;
const readResult = (id, extra = {}) => ({ role: 'tool', tool_call_id: id, name: 'read_file', content: `contents of ${id}`, ...extra });
async function wireOf(messages) {
  let request;
  const provider = new AnthropicMessagesProvider({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    model: 'claude-sonnet-5-5',
    retries: 0,
    fetchImpl: async (_url, init) => {
      request = JSON.parse(init.body);
      return sseResponse([
        { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ok' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]);
    },
  });
  for await (const _ of provider.chat({
    messages,
    tools: [{ type: 'function', function: { name: 'read_file', description: 'read a file', parameters: { type: 'object' } } }],
  })) {
  }
  return request.messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content.map((block) => (block.type === 'thinking' ? `thinking:${block.signature}` : block.type)));
}

test('a thinking block whose prefix was later elided is dropped; untouched and matching ones are replayed', async () => {
  const user = { role: 'user', content: 'Inspect.' };
  const stamp = (messages) => thinkingPrefixFingerprint(messages, messages.length, TEST_SCOPE);
  // Legacy turns (no recorded prefix) cannot be trusted: their thinking is dropped.
  assert.deepEqual(await wireOf([user, thoughtTurn('t1'), readResult('t1'), thoughtTurn('t2'), readResult('t2')]), [
    ['tool_use'],
    ['tool_use'],
  ]);
  // Turns stamped under the current scope with nothing elided are replayed.
  const t1 = thoughtTurn('t1', { thinking_prefix: stamp([user]) });
  const t2 = thoughtTurn('t2', { thinking_prefix: stamp([user, t1, readResult('t1')]) });
  assert.deepEqual(await wireOf([user, t1, readResult('t1'), t2, readResult('t2')]), [
    ['thinking:sig-t1', 'tool_use'],
    ['thinking:sig-t2', 'tool_use'],
  ]);
  // The first result was elided after t2 was produced: t1's prefix is intact, t2's is not.
  const elided = readResult('t1', { content: '[tool output elided: 16 chars; request a narrower read if needed]', elided: true });
  assert.deepEqual(await wireOf([user, t1, elided, t2, readResult('t2')]), [['thinking:sig-t1', 'tool_use'], ['tool_use']]);
  // A turn produced after that elision records it, and stays replayable.
  const before = [user, t1, elided];
  const stamped = thoughtTurn('t2', { thinking_prefix: stamp(before) });
  assert.deepEqual(await wireOf([...before, stamped, readResult('t2')]), [
    ['thinking:sig-t1', 'tool_use'],
    ['thinking:sig-t2', 'tool_use'],
  ]);
  // A turn stamped before the elision no longer matches and is dropped.
  const early = thoughtTurn('t2', { thinking_prefix: stamp([user, t1, readResult('t1')]) });
  assert.deepEqual(await wireOf([...before, early, readResult('t2')]), [['thinking:sig-t1', 'tool_use'], ['tool_use']]);
  // A v1-style / foreign-scope prefix is dropped.
  const foreign = thoughtTurn('t2', { thinking_prefix: thinkingPrefixFingerprint(before, before.length, 'other-scope:0') });
  assert.deepEqual(await wireOf([...before, foreign, readResult('t2')]), [['thinking:sig-t1', 'tool_use'], ['tool_use']]);
});

test('thinkingPrefixFingerprint (v2) depends on the elided set, the message count and the scope, not on content', () => {
  const a = [{ role: 'user', content: 'x' }, readResult('r1'), readResult('r2')];
  const b = [{ role: 'user', content: 'y' }, readResult('r1', { content: 'other' }), readResult('r2')];
  assert.equal(thinkingPrefixFingerprint(a), thinkingPrefixFingerprint(b));
  const elidedFirst = [a[0], { ...a[1], elided: true }, a[2]];
  const elidedSecond = [a[0], a[1], { ...a[2], elided: true }];
  assert.notEqual(thinkingPrefixFingerprint(elidedFirst), thinkingPrefixFingerprint(a));
  assert.notEqual(thinkingPrefixFingerprint(elidedFirst), thinkingPrefixFingerprint(elidedSecond));
  assert.equal(thinkingPrefixFingerprint(elidedSecond, 2), thinkingPrefixFingerprint(a, 2), 'only results before the turn count');
  assert.match(thinkingPrefixFingerprint(a), /^[0-9a-f]{16}$/);
  // The message count before the turn is part of the value: an insertion shifts it.
  assert.notEqual(thinkingPrefixFingerprint(a, 2), thinkingPrefixFingerprint(a, 3));
  assert.equal(thinkingPrefixFingerprint(a), thinkingPrefixFingerprint(a, 3));
  assert.equal(thinkingPrefixFingerprint(a, 99), thinkingPrefixFingerprint(a, 3), 'end is clamped to the transcript length');
  // A notice inserted before the turn changes the count before it, hence the value.
  const withNotice = [...a.slice(0, 1), { role: 'user', content: 'notice' }, ...a.slice(1)];
  assert.notEqual(thinkingPrefixFingerprint(withNotice), thinkingPrefixFingerprint(a));
  assert.equal(thinkingPrefixFingerprint(withNotice, 3), thinkingPrefixFingerprint(a, 3), 'same count, same elided set, same value');
  // The optional scope is part of the value; the default scope is the empty string.
  assert.notEqual(thinkingPrefixFingerprint(a, 3, 'key-a:0'), thinkingPrefixFingerprint(a, 3, 'key-b:0'));
  assert.notEqual(thinkingPrefixFingerprint(a, 3, 'key-a:0'), thinkingPrefixFingerprint(a, 3, 'key-a:3'));
  assert.equal(thinkingPrefixFingerprint(a, 3, ''), thinkingPrefixFingerprint(a));
  // Exact v2 construction; never equal to the v1 value for the same input.
  const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
  assert.equal(thinkingPrefixFingerprint(elidedFirst, 3, 's'), hash('offload-thinking-prefix-v2:s:3:1'));
  assert.notEqual(thinkingPrefixFingerprint(a), hash('offload-thinking-prefix-v1:'));
  assert.notEqual(thinkingPrefixFingerprint(elidedFirst), hash('offload-thinking-prefix-v1:1'));
});
