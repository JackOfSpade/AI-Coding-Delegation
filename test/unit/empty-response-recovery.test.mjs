import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop, EMPTY_RESPONSE_REMINDER, MAX_NO_FINISH_RECOVERIES } from '../../src/agent/loop.mjs';
import { TOOL_DEFINITIONS } from '../../src/agent/tools.mjs';
import { WORKER_COMPLETION_RULE, buildSystemPrompt } from '../../src/agent/prompt.mjs';
import { continuableFailure } from '../../src/failure.mjs';

const call = (name, argText = '{}', id = 'id') => ({ id, name, arguments: argText });
const tools = (seen = []) => ({
  execute: async (name, args) => {
    seen.push(name);
    if (name === 'finish') return { finish: { summary: args.summary, concerns: args.concerns ?? [], testsRun: [] } };
    return name === 'edit_file' ? 'Edited a.md (1 replacement).' : 'ok';
  },
});
// Each step is a list of tool calls, '' for an empty response, or a string of prose.
const scripted = (steps, requests = []) => ({
  async *chat({ messages }) {
    requests.push(structuredClone(messages));
    const step = steps[requests.length - 1];
    if (Array.isArray(step)) yield { toolCalls: step };
    else if (step) yield { text: step };
    yield { providerFinishReason: Array.isArray(step) ? 'tool_calls' : 'other', usage: { inputTokens: 1, outputTokens: 1 } };
  },
});
const edit = (id) => [call('edit_file', '{"path":"a.md","old_string":"a","new_string":"b"}', id)];
const finish = [call('finish', '{"summary":"done","concerns":["one row left"]}', 'f')];
const run = async (steps) => {
  const requests = [];
  const progress = [];
  const seen = [];
  const result = await new AgentLoop({
    provider: scripted(steps, requests),
    tools: tools(seen),
    progress: (event) => {
      if (event.action) progress.push(event.action);
    },
  }).run({ task: 'x' });
  return { result, requests, progress, seen };
};

test('an empty response after an edit is told it was empty, not that it wrote prose, and the worker can still finish', async () => {
  const { result, requests, progress } = await run([edit('e1'), '', finish]);
  assert.equal(result.status, 'DONE');
  assert.deepEqual(result.finish.concerns, ['one row left']);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].at(-2), { role: 'assistant', content: '' });
  assert.deepEqual(requests[2].at(-1), { role: 'user', content: EMPTY_RESPONSE_REMINDER });
  assert.deepEqual(
    progress.filter((action) => /recover/.test(action)),
    ['provider_empty_response_recover'],
  );
  assert.match(EMPTY_RESPONSE_REMINDER, /^Your last response was empty: no text and no tool call/);
  assert.match(EMPTY_RESPONSE_REMINDER, /If a tool call just failed, do not stop there/);
  assert.match(EMPTY_RESPONSE_REMINDER, /call finish as the only tool call now and name anything left undone in finish\.concerns/);
  assert.doesNotMatch(EMPTY_RESPONSE_REMINDER, /prose/);
});

test('prose after an edit still gets the prose reminder', async () => {
  const { result, requests, progress } = await run([edit('e1'), 'All done.', finish]);
  assert.equal(result.status, 'DONE');
  assert.match(requests[2].at(-1).content, /^No tool was called, and prose does not complete the job\./);
  assert.ok(progress.includes('provider_no_finish_recover'));
  assert.ok(!progress.includes('provider_empty_response_recover'));
});

test('two empty responses in a row still fail the round as a continuable no-finish, with no third request', async () => {
  const { result, requests } = await run([edit('e1'), '', '']);
  assert.equal(result.status, 'FAILED');
  assert.equal(result.failureKind, 'no-finish');
  assert.equal(requests.length, 3, 'a reminder is never repeated back to back');
  assert.equal(continuableFailure({ status: 'FAILED', failureKind: result.failureKind, error: result.error }), true);
});

test('a worker that went back to work after a reminder earns one more later, and no more than the bound', async () => {
  assert.equal(MAX_NO_FINISH_RECOVERIES, 2);
  const recovered = await run([edit('e1'), '', edit('e2'), 'Summary.', finish]);
  assert.equal(recovered.result.status, 'DONE');
  assert.equal(recovered.requests.length, 5);
  assert.deepEqual(
    recovered.progress.filter((action) => /recover/.test(action)),
    ['provider_empty_response_recover', 'provider_no_finish_recover'],
  );
  assert.deepEqual(recovered.seen, ['edit_file', 'edit_file', 'finish']);

  const exhausted = await run([edit('e1'), '', edit('e2'), '', edit('e3'), '', finish]);
  assert.equal(exhausted.result.status, 'FAILED');
  assert.equal(exhausted.result.failureKind, 'no-finish');
  assert.equal(exhausted.requests.length, 6, 'the third stop gets no reminder');
});

test('the brief and the finish tool both say an empty response and a failed call do not end the job', async () => {
  assert.match(WORKER_COMPLETION_RULE, /an empty response is the same failure/);
  assert.match(
    WORKER_COMPLETION_RULE,
    /A failed tool call never ends the job: correct it, send it as a smaller call, or call finish and name the change you could not make in finish\.concerns\./,
  );
  const prompt = await buildSystemPrompt({ ownedPaths: ['a.md'], conventions: '' });
  assert.ok(prompt.endsWith(WORKER_COMPLETION_RULE), 'the completion rule stays last, after repository conventions');
  const description = TOOL_DEFINITIONS.find((tool) => tool.function.name === 'finish').function.description;
  assert.match(
    description,
    /If a tool call failed and you cannot make that change, still call finish and name it in concerns; never answer with an empty response\./,
  );
  assert.match(description, /^Call this ALONE/);
});
