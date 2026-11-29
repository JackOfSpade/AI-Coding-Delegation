import test from 'node:test';
import assert from 'node:assert/strict';
import { CreditFallbackProvider } from '../../src/provider/fallback.mjs';
import { ProviderError } from '../../src/provider/openai-chat.mjs';
import { MAX_PROVIDER_ROUTES } from '../../src/model-policy.mjs';

const exhausted = (model, calls) => ({
  async *chat(request) {
    calls.push(request.model);
    throw new ProviderError('credit exhausted', { kind: 'credit_exhausted', status: 400 });
  },
});
const answers = (model, calls) => ({
  async *chat(request) {
    calls.push(request.model);
    yield { model };
  },
});

test('a four-route chain tries both keys of one provider before the last route', async () => {
  assert.equal(MAX_PROVIDER_ROUTES, 4);
  const calls = [];
  const transitions = [];
  const provider = new CreditFallbackProvider({
    routes: [
      { provider: exhausted('gpt', calls), model: 'gpt' },
      { provider: exhausted('claude-a', calls), model: 'claude-a' },
      { provider: exhausted('claude-b', calls), model: 'claude-b' },
      { provider: answers('flash', calls), model: 'flash' },
    ],
    onTransition: async (stage) => transitions.push(stage),
  });
  const events = [];
  for await (const event of provider.chat({ messages: [] })) events.push(event);
  assert.deepEqual(calls, ['gpt', 'claude-a', 'claude-b', 'flash']);
  assert.deepEqual(transitions, [1, 2, 3]);
  assert.deepEqual(events, [{ model: 'flash' }]);
  assert.equal(provider.activeModel, 'flash');
});

test('the second key answering stops the chain before the last route', async () => {
  const calls = [];
  const provider = new CreditFallbackProvider({
    routes: [
      { provider: exhausted('gpt', calls), model: 'gpt' },
      { provider: exhausted('claude-a', calls), model: 'claude-a' },
      { provider: answers('claude-b', calls), model: 'claude-b' },
      { provider: answers('flash', calls), model: 'flash' },
    ],
  });
  for await (const _event of provider.chat({ messages: [] }));
  assert.deepEqual(calls, ['gpt', 'claude-a', 'claude-b']);
  assert.equal(provider.stage, 2);
});

test('a non-credit failure on the first key never reaches the second key', async () => {
  const calls = [];
  const provider = new CreditFallbackProvider({
    routes: [
      { provider: exhausted('gpt', calls), model: 'gpt' },
      {
        provider: {
          async *chat(request) {
            calls.push(request.model);
            throw new ProviderError('bad request', { kind: 'http', status: 400 });
          },
        },
        model: 'claude-a',
      },
      { provider: answers('claude-b', calls), model: 'claude-b' },
      { provider: answers('flash', calls), model: 'flash' },
    ],
  });
  await assert.rejects(async () => {
    for await (const _event of provider.chat({ messages: [] }));
  }, /bad request/);
  assert.deepEqual(calls, ['gpt', 'claude-a']);
});

test('more than four routes is refused', () => {
  const route = (model) => ({ provider: answers(model, []), model });
  assert.throws(() => new CreditFallbackProvider({ routes: ['a', 'b', 'c', 'd', 'e'].map(route) }), /2 to 4 routes/);
});
