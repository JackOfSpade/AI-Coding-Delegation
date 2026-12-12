import { createHash } from 'node:crypto';
import { sseEvents } from './sse.mjs';
import { bestEffort, fetchAbortable, readJsonAbortable } from './abort.mjs';
import {
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  ProviderError,
  checkedBaseUrl as checkedHttpBaseUrl,
  isRedirectError,
  providerErrorDetails,
  retryDelay,
  streamFailureKind,
} from './openai-chat.mjs';
import { assertModelAllowed, isAnthropicModel, modelPolicyViolation } from '../model-policy.mjs';
import {
  MAX_TEXT_CHARS,
  anthropicContentMatchesAssistant,
  cloneAnthropicContent,
  hasAnthropicThinking,
  thinkingPrefixFingerprint,
  validAnthropicContent,
  validText,
  validThinkingPrefix,
} from '../anthropic-content.mjs';
import { MAX_TOOL_ARGUMENT_CHARS, MAX_TOOL_CALLS, largerTruncation, validToolIdentifier } from '../transcript-limits.mjs';

export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const MAX_SSE_EVENT_BYTES = 1_000_000;
const MAX_SSE_ATTEMPT_BYTES = 8_000_000;

const checkedBaseUrl = (baseUrl) => checkedHttpBaseUrl(baseUrl).baseUrl;

function normalizedUsage(input, output) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  if (!input || !count(input.input_tokens) || !count(output?.output_tokens))
    throw new ProviderError('Invalid Anthropic usage record', { kind: 'response' });
  const hit = input.cache_read_input_tokens ?? 0;
  const write = input.cache_creation_input_tokens ?? 0;
  // Anthropic's input_tokens excludes cache reads AND cache writes.
  const totalInput = input.input_tokens + hit + write;
  if (!count(hit) || !count(write) || !count(totalInput) || !count(totalInput + output.output_tokens))
    throw new ProviderError('Invalid Anthropic cache usage', { kind: 'response' });
  return {
    inputTokens: totalInput,
    outputTokens: output.output_tokens,
    cacheHitTokens: hit,
    cacheMissTokens: input.input_tokens + write,
    ...(write ? { cacheWriteTokens: write } : {}),
    totalTokens: totalInput + output.output_tokens,
  };
}

function wireTools(tools) {
  return tools.map((tool) => {
    const functionTool = tool?.function;
    if (
      !functionTool ||
      !validToolIdentifier(functionTool.name, 128) ||
      !validText(functionTool.description ?? '', 8_000) ||
      !functionTool.parameters
    )
      throw new ProviderError('Invalid tool definition');
    return { name: functionTool.name, description: functionTool.description, input_schema: functionTool.parameters };
  });
}

function wireToolChoice(value) {
  if (value === undefined) return undefined;
  if (value?.type === 'tool' && validToolIdentifier(value.name, 128)) return { type: 'tool', name: value.name };
  if (value?.type === 'function' && validToolIdentifier(value.function?.name, 128)) return { type: 'tool', name: value.function.name };
  throw new ProviderError('Invalid Anthropic tool choice');
}

function wireNativeAnthropicContent(value) {
  if (!validAnthropicContent(value)) throw new ProviderError('Invalid Anthropic assistant content');
  return value.map((block) => {
    if (block.type === 'text') return { type: 'text', text: block.text };
    if (block.type === 'thinking') return { type: 'thinking', thinking: block.thinking, signature: block.signature };
    if (block.type === 'redacted_thinking') return { type: 'redacted_thinking', data: block.data };
    try {
      return { type: 'tool_use', id: block.id, name: block.name, input: JSON.parse(block.input) };
    } catch {
      // validAnthropicContent() has already checked this. Keep the provider
      // boundary closed if a hostile caller mutates an input between checks.
      throw new ProviderError('Invalid Anthropic assistant tool JSON');
    }
  });
}

/**
 * Anthropic binds a thinking signature to the conversation before it, so a
 * block whose prefix Offload has since rewritten (old tool output elided in
 * place, or a notice inserted before it) is rejected with HTTP 400. Keep a
 * turn's thinking only while the v2 fingerprint of the transcript before it,
 * under this instance's key scope and replay floor, equals the one recorded
 * when it was produced. A turn with no valid recorded prefix (legacy v1
 * records cannot be trusted) always loses its thinking, as does every turn
 * below the replay floor. Dropping a stale block is what the API recommends.
 */
function replayableAnthropicContent(content, message, messages, index, scope, floor) {
  if (!hasAnthropicThinking(content)) return content;
  const intact =
    index >= floor &&
    validThinkingPrefix(message.thinking_prefix) &&
    message.thinking_prefix === thinkingPrefixFingerprint(messages, index, scope);
  return intact ? content : content.filter((block) => block.type !== 'thinking' && block.type !== 'redacted_thinking');
}

const wireHasThinking = (wire) =>
  wire.messages.some(
    (message) =>
      message.role === 'assistant' &&
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'thinking' || block.type === 'redacted_thinking'),
  );

function wireMessages(messages, scope = '', floor = 0) {
  const system = [];
  const wire = [];
  let toolResults = [];
  const flushToolResults = () => {
    if (!toolResults.length) return;
    // Anthropic requires every tool_result block for an assistant tool-use
    // turn to be in the immediately following user message. The normalized
    // Offload transcript stores one `tool` record per call, so coalesce each
    // contiguous run before serializing it to the Messages API.
    wire.push({ role: 'user', content: toolResults });
    toolResults = [];
  };
  for (const [index, message] of messages.entries()) {
    if (!message || typeof message !== 'object' || !['system', 'user', 'assistant', 'tool'].includes(message.role))
      throw new ProviderError('Invalid transcript message');
    if (message.role === 'tool') {
      if (
        !validToolIdentifier(message.tool_call_id, 512) ||
        !validText(message.content) ||
        (message.name !== undefined && !validToolIdentifier(message.name, 128))
      )
        throw new ProviderError('Invalid tool result');
      toolResults.push({ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content });
      continue;
    }
    flushToolResults();
    if (message.role === 'system') {
      if (!validText(message.content)) throw new ProviderError('Invalid system content');
      system.push({ type: 'text', text: message.content });
      continue;
    }
    if (message.role === 'user') {
      if (!validText(message.content)) throw new ProviderError('Invalid user content');
      wire.push({ role: 'user', content: message.content });
      continue;
    }
    if (message.role === 'assistant') {
      if (!validText(message.content ?? '')) throw new ProviderError('Invalid assistant content');
      if (message.tool_calls !== undefined) {
        if (!Array.isArray(message.tool_calls) || message.tool_calls.length > MAX_TOOL_CALLS)
          throw new ProviderError('Invalid assistant tool calls');
        for (const call of message.tool_calls) {
          if (
            !validToolIdentifier(call?.id, 512) ||
            !validToolIdentifier(call?.function?.name, 128) ||
            !validText(call?.function?.arguments ?? '', MAX_TOOL_ARGUMENT_CHARS)
          )
            throw new ProviderError('Invalid assistant tool call');
          let input;
          try {
            input = JSON.parse(call.function.arguments || '{}');
          } catch {
            throw new ProviderError('Invalid assistant tool call JSON');
          }
          if (!input || Array.isArray(input) || typeof input !== 'object') throw new ProviderError('Invalid assistant tool call JSON');
        }
      }
      const portable = {
        content: message.content ?? '',
        ...(message.tool_calls !== undefined ? { tool_calls: message.tool_calls } : {}),
      };
      const content =
        message.anthropic_content === undefined
          ? [
              ...(message.content ? [{ type: 'text', text: message.content }] : []),
              ...(message.tool_calls ?? []).map((call) => ({
                type: 'tool_use',
                id: call.id,
                name: call.function.name,
                input: JSON.parse(call.function.arguments || '{}'),
              })),
            ]
          : anthropicContentMatchesAssistant(message.anthropic_content, portable)
            ? replayableAnthropicContent(wireNativeAnthropicContent(message.anthropic_content), message, messages, index, scope, floor)
            : (() => {
                throw new ProviderError('Anthropic assistant replay does not match tool transaction');
              })();
      // A capped response whose only output was an unexecutable fragment has
      // nothing to replay, and Anthropic rejects an empty assistant turn; the
      // API merges the now-adjacent user turns.
      if (content.length) wire.push({ role: 'assistant', content });
      continue;
    }
  }
  flushToolResults();
  return { ...(system.length ? { system } : {}), messages: wire };
}

function finishReason(value) {
  if (value === 'max_tokens') return 'length';
  if (value === 'end_turn' || value === 'stop_sequence') return 'stop';
  if (value === 'tool_use') return 'tool_calls';
  return value === undefined || value === null ? undefined : 'other';
}

function creditExhaustedCode(body, status) {
  // Authentication, rate limits and server errors never authorize a route change,
  // even if their body happens to mention a balance.
  if (![400, 402].includes(status)) return false;
  const error = body?.error;
  if (!error || typeof error !== 'object') return false;
  const creditCodes = ['credit_balance_too_low', 'insufficient_credit', 'insufficient_funds'];
  if (error.type !== undefined && ![...creditCodes, 'invalid_request_error', 'billing_error'].includes(error.type)) return false;
  const codes = [error.type, error.code];
  if (codes.some((value) => creditCodes.includes(value))) return true;
  // Anthropic also uses its generic invalid_request_error for this explicit
  // refusal. Match the known sentence, not loose billing/credit keywords.
  return (
    status === 400 &&
    error.type === 'invalid_request_error' &&
    typeof error.message === 'string' &&
    /^Your credit balance is too low to access the Anthropic API\.(?:\s|$)/i.test(error.message)
  );
}

async function responseError(response, signal) {
  let body;
  try {
    body = await readJsonAbortable(response.body, { signal, maxBytes: 65_536 });
  } catch {
    if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
    // Never preserve or expose a provider response body in diagnostics.
  }
  const exhausted = creditExhaustedCode(body, response.status);
  if (isTranscriptCorruption(body))
    return new ProviderError('Provider transcript was corrupt', { kind: 'transcript_corruption', retryable: true });
  return new ProviderError(exhausted ? 'Claude promotional credit is exhausted' : `Chat request failed (HTTP ${response.status})`, {
    status: response.status,
    kind: exhausted ? 'credit_exhausted' : 'http',
    retryable: response.status === 429 || response.status >= 500,
    ...providerErrorDetails(body, { exhausted, status: response.status }),
  });
}

// Classify only a provider error envelope, never worker prose or a local
// persistence error. Do not retain its body in diagnostics.
function isTranscriptCorruption(body) {
  return typeof body?.error?.message === 'string' && /\bcorrupt transcript\b.*\binvalid interior JSON\b/i.test(body.error.message);
}

/** Anthropic Messages adapter normalized to Offload's provider event contract. */
export class AnthropicMessagesProvider {
  constructor({ baseUrl, apiKey, model, fetchImpl = globalThis.fetch, timeoutMs = 300_000, retries = 3, reasoningEffort } = {}) {
    this.baseUrl = checkedBaseUrl(baseUrl);
    if (typeof apiKey !== 'string' || !apiKey) throw new TypeError('apiKey is required');
    if (!isAnthropicModel(model)) throw new TypeError('model must be a concrete Claude Sonnet or Opus model id');
    assertModelAllowed({ type: 'anthropic-messages', baseUrl: this.baseUrl, model });
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 30_000 || timeoutMs > 600_000) throw new TypeError('timeoutMs is invalid');
    if (!Number.isSafeInteger(retries) || retries < 0 || retries > 3) throw new TypeError('retries is invalid');
    this.apiKey = apiKey;
    this.model = model;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    // An explicit job or profile effort; only 'high' is ever passed through.
    this.reasoningEffort = reasoningEffort;
    // Thinking signatures are bound to the key that produced them. Keep only a
    // hash of endpoint+key, never the key itself.
    this.#keyScope = createHash('sha256').update(`offload-anthropic-thinking-scope:${this.baseUrl}\n${apiKey}`).digest('hex').slice(0, 16);
  }
  #keyScope;
  // Thinking on transcript messages below this index is never replayed. It only
  // rises, after Anthropic rejects a replayed thinking block.
  #replayFloor = 0;
  get #thinkingScope() {
    return `${this.#keyScope}:${this.#replayFloor}`;
  }
  async #collect(payload, signal, retryLimit = this.retries) {
    // A cancel or deadline that already fired must not start a request, nor
    // wait for the attempt timer to notice it.
    if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
    let last;
    for (let attempt = 0; attempt <= retryLimit; attempt++) {
      const controller = new AbortController();
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);
      const abort = () => controller.abort(signal?.reason ?? new Error('Aborted'));
      signal?.addEventListener('abort', abort, { once: true });
      try {
        const response = await fetchAbortable(this.fetch, new URL('v1/messages', `${this.baseUrl}/`).href, {
          method: 'POST',
          signal: controller.signal,
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            'x-api-key': this.apiKey,
            'anthropic-version': DEFAULT_ANTHROPIC_VERSION,
          },
          body: JSON.stringify(payload),
        });
        if (!response.ok) throw await responseError(response, controller.signal);
        const events = [];
        for await (const event of sseEvents(response.body, {
          signal: controller.signal,
          maxEventBytes: MAX_SSE_EVENT_BYTES,
          maxAttemptBytes: MAX_SSE_ATTEMPT_BYTES,
        })) {
          try {
            const parsed = JSON.parse(event.data);
            if (parsed?.type === 'error' && isTranscriptCorruption(parsed))
              throw new ProviderError('Provider transcript was corrupt', { kind: 'transcript_corruption', retryable: true });
            events.push(parsed);
          } catch (error) {
            if (error instanceof ProviderError) throw error;
            throw new ProviderError('Invalid JSON in SSE data', { kind: 'sse_protocol' });
          }
        }
        return events;
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        const providerError = timedOut
          ? new ProviderError('Provider request timed out', { kind: 'attempt_timeout', retryable: true, timeoutMs: this.timeoutMs })
          : error instanceof ProviderError
            ? error
            : isRedirectError(error)
              ? new ProviderError('Provider redirect rejected', { kind: 'redirect', retryable: false })
              : new ProviderError('Chat request failed', { kind: streamFailureKind(error) || 'transport', retryable: true });
        providerError.attempts = attempt + 1;
        if (!providerError.retryable || attempt === retryLimit) throw providerError;
        last = providerError;
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
      }
      await retryDelay(Math.min(4_000, 250 * 2 ** attempt) + Math.floor(Math.random() * 125), signal);
    }
    throw last;
  }
  async *chat({ messages, tools, signal, retryLimit, model, max_tokens = 16_384, tool_choice, ...options } = {}) {
    if (!Array.isArray(messages) || !Array.isArray(tools)) throw new TypeError('messages and tools must be arrays');
    if (Object.keys(options).length) throw new ProviderError('Unsupported Anthropic request option');
    if (retryLimit !== undefined && (!Number.isSafeInteger(retryLimit) || retryLimit < 0 || retryLimit > this.retries))
      throw new TypeError('retryLimit is invalid');
    const requestModel = model ?? this.model;
    if (modelPolicyViolation({ type: 'anthropic-messages', baseUrl: this.baseUrl, model: requestModel }))
      throw new ProviderError('Offload model policy rejected Anthropic request', { kind: 'request' });
    if (!Number.isSafeInteger(max_tokens) || max_tokens < 1 || max_tokens > 131_072)
      throw new ProviderError('max_tokens is required for Anthropic requests');
    // Sonnet and Opus 5 and later run workers at medium effort unless the job or
    // profile asked for high. Sent explicitly because API defaults differ.
    const effort = this.reasoningEffort ?? (/^claude-(?:sonnet|opus)-(?:[5-9]|[1-9][0-9])-/.test(requestModel) ? 'medium' : undefined);
    const build = () => {
      const wire = wireMessages(messages, this.#thinkingScope, this.#replayFloor);
      const choice = wireToolChoice(tool_choice);
      const wiredTools = wireTools(tools);
      return {
        wire,
        payload: {
          model: requestModel,
          thinking: { type: 'adaptive' },
          ...(effort ? { output_config: { effort } } : {}),
          cache_control: { type: 'ephemeral' },
          max_tokens,
          stream: true,
          tools: wiredTools,
          ...(choice ? { tool_choice: choice } : {}),
          ...wire,
        },
      };
    };
    let built = build();
    let replayDropped = false;
    let events;
    try {
      events = await this.#collect(built.payload, signal, retryLimit);
    } catch (error) {
      // Anthropic rejected a replayed thinking signature despite the local
      // check. Strip all thinking already in the transcript and retry once.
      if (
        !(error instanceof ProviderError) ||
        error.kind !== 'http' ||
        error.status !== 400 ||
        error.hint !== 'thinking_block' ||
        !wireHasThinking(built.wire)
      )
        throw error;
      this.#replayFloor = Math.max(this.#replayFloor, messages.length);
      built = build();
      replayDropped = true;
      events = await this.#collect(built.payload, signal, retryLimit);
    }
    const flagged = (event) => {
      if (!replayDropped) return event;
      replayDropped = false;
      return { ...event, thinkingReplayDropped: true };
    };
    // The complete stream may be billed even when its tool JSON or replay
    // blocks are unusable. Recover an unambiguous terminal usage envelope
    // before validating output so the loop can account for that failure.
    const starts = events.filter((event) => event?.type === 'message_start');
    const deltas = events.filter((event) => event?.type === 'message_delta');
    let billed;
    if (starts.length === 1 && isAnthropicModel(starts[0].message?.model) && events.some((event) => event?.type === 'message_stop')) {
      try {
        billed = { usage: normalizedUsage(starts[0].message.usage, deltas.at(-1)?.usage), model: starts[0].message.model };
      } catch {
        // Invalid or missing usage cannot establish a billable record.
      }
    }
    let usageYielded = false;
    try {
      let modelName,
        inputUsage,
        outputUsage,
        stop,
        sawStop = false;
      const blocks = new Map();
      for (const event of events) {
        if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string')
          throw new ProviderError('Invalid Anthropic SSE event', { kind: 'response' });
        if (event.type === 'error') throw new ProviderError('Anthropic stream reported an error', { kind: 'response' });
        if (event.type === 'message_start') {
          if (modelName) throw new ProviderError('Duplicate Anthropic message start', { kind: 'sse_protocol' });
          if (!isAnthropicModel(event.message?.model)) throw new ProviderError('Invalid Anthropic response model', { kind: 'response' });
          modelName = event.message.model;
          inputUsage = event.message.usage;
        } else if (event.type === 'content_block_start') {
          const index = event.index;
          if (!Number.isSafeInteger(index) || index < 0 || blocks.has(index))
            throw new ProviderError('Invalid Anthropic content block', { kind: 'response' });
          const block = event.content_block;
          if (block?.type === 'text' && validText(block.text ?? '')) blocks.set(index, { type: 'text', text: block.text ?? '' });
          else if (block?.type === 'tool_use' && validToolIdentifier(block.id, 512) && validToolIdentifier(block.name, 128))
            blocks.set(index, { type: 'tool_use', id: block.id, name: block.name, input: '' });
          else if (block?.type === 'thinking' && validText(block.thinking ?? '') && validText(block.signature ?? ''))
            blocks.set(index, { type: 'thinking', thinking: block.thinking ?? '', signature: block.signature ?? '' });
          else if (block?.type === 'redacted_thinking' && validText(block.data ?? '') && block.data.length > 0)
            blocks.set(index, { type: 'redacted_thinking', data: block.data });
          else throw new ProviderError('Unsupported Anthropic content block', { kind: 'response' });
        } else if (event.type === 'content_block_delta') {
          const block = blocks.get(event.index);
          if (!block || !event.delta || typeof event.delta !== 'object')
            throw new ProviderError('Invalid Anthropic content delta', { kind: 'response' });
          if (block.type === 'text' && event.delta.type === 'text_delta' && validText(event.delta.text ?? '')) {
            block.text += event.delta.text ?? '';
            if (!validText(block.text)) throw new ProviderError('Anthropic text exceeds size limit', { kind: 'response' });
          } else if (
            block.type === 'tool_use' &&
            event.delta.type === 'input_json_delta' &&
            validText(event.delta.partial_json ?? '', MAX_TOOL_ARGUMENT_CHARS)
          ) {
            block.input += event.delta.partial_json ?? '';
            if (block.input.length > MAX_TOOL_ARGUMENT_CHARS)
              throw new ProviderError('Tool arguments exceed size limit', { kind: 'response' });
          } else if (block.type === 'thinking' && event.delta.type === 'thinking_delta' && validText(event.delta.thinking ?? '')) {
            block.thinking += event.delta.thinking ?? '';
            if (!validText(block.thinking)) throw new ProviderError('Anthropic thinking exceeds size limit', { kind: 'response' });
          } else if (block.type === 'thinking' && event.delta.type === 'signature_delta' && validText(event.delta.signature ?? '')) {
            block.signature += event.delta.signature ?? '';
            if (!validText(block.signature))
              throw new ProviderError('Anthropic thinking signature exceeds size limit', { kind: 'response' });
          } else throw new ProviderError('Unsupported Anthropic content delta', { kind: 'response' });
        } else if (event.type === 'message_delta') {
          stop = finishReason(event.delta?.stop_reason);
          outputUsage = event.usage;
        } else if (event.type === 'message_stop') sawStop = true;
      }
      if (!sawStop || !modelName || !inputUsage || !outputUsage)
        throw new ProviderError('Incomplete Anthropic SSE response', { kind: 'sse_protocol' });
      let text = '';
      const toolCalls = [];
      const anthropicContent = [];
      let hasThinking = false;
      let truncatedToolCall;
      for (const [, block] of [...blocks.entries()].sort(([a], [b]) => a - b)) {
        if (block.type === 'text') {
          text += block.text;
          anthropicContent.push({ type: 'text', text: block.text });
        } else if (block.type === 'tool_use') {
          try {
            const parsed = JSON.parse(block.input || '{}');
            if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('invalid');
          } catch {
            // max_tokens can cut a tool call mid-input. That is a completed,
            // billed `length` response, not a malformed one: drop the
            // unexecutable fragment and let output-cap recovery see the reason.
            if (stop === 'length') {
              truncatedToolCall = largerTruncation(truncatedToolCall, block.name, (block.input || '').length, block.input);
              continue;
            }
            throw new ProviderError('Incomplete Anthropic tool JSON', { kind: 'response' });
          }
          toolCalls.push({ id: block.id, name: block.name, arguments: block.input || '{}' });
          anthropicContent.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input || '{}' });
        } else if (block.type === 'thinking') {
          if (!block.signature) {
            // An unsigned (capped) thinking block cannot be replayed; drop it.
            if (stop === 'length') continue;
            throw new ProviderError('Incomplete Anthropic thinking signature', { kind: 'response' });
          }
          hasThinking = true;
          anthropicContent.push({ type: 'thinking', thinking: block.thinking, signature: block.signature });
        } else {
          hasThinking = true;
          anthropicContent.push({ type: 'redacted_thinking', data: block.data });
        }
      }
      if (text.length > MAX_TEXT_CHARS) throw new ProviderError('Anthropic text exceeds size limit', { kind: 'response' });
      if (toolCalls.length > MAX_TOOL_CALLS || new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length)
        throw new ProviderError('Invalid Anthropic tool calls', { kind: 'response' });
      if (toolCalls.reduce((total, call) => total + call.arguments.length, 0) > MAX_TOOL_ARGUMENT_CHARS)
        throw new ProviderError('Tool arguments exceed size limit', { kind: 'response' });
      const replay = hasThinking ? cloneAnthropicContent(anthropicContent) : undefined;
      if (text) yield flagged({ text, model: modelName });
      if (toolCalls.length) yield flagged({ toolCalls, model: modelName });
      // Sonnet's adaptive thinking is on by default. Its native thinking blocks
      // must be sent back unchanged with the next tool_result user turn; retain
      // the complete ordered assistant response only when that protocol applies.
      // thinkingPrefix binds that signature to the request's own transcript,
      // key scope and replay floor, so a later request replays it only while
      // all three are unchanged.
      if (replay)
        yield flagged({
          anthropicContent: replay,
          thinkingPrefix: thinkingPrefixFingerprint(messages, messages.length, this.#thinkingScope),
          model: modelName,
        });
      const usage = normalizedUsage(inputUsage, outputUsage);
      usageYielded = true;
      yield flagged({ usage, model: modelName });
      if (truncatedToolCall) yield flagged({ truncatedToolCall });
      if (stop !== undefined) yield flagged({ providerFinishReason: stop });
    } catch (error) {
      if (billed && !usageYielded) yield billed;
      throw error;
    }
  }
}

export const resolveLatestAnthropicSonnet = (options) => resolveLatestAnthropicModel({ ...options, line: 'sonnet' });
export const resolveLatestAnthropicOpus = (options) => resolveLatestAnthropicModel({ ...options, line: 'opus' });

async function resolveLatestAnthropicModel({ signal: externalSignal, timeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS, ...options } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new TypeError('timeoutMs is invalid');
  const controller = new AbortController();
  const abort = () => controller.abort(externalSignal.reason ?? new Error('Aborted'));
  externalSignal?.addEventListener('abort', abort, { once: true });
  if (externalSignal?.aborted) abort();
  const timer = setTimeout(
    () => controller.abort(new ProviderError('Anthropic Models request timed out', { kind: 'attempt_timeout', timeoutMs })),
    timeoutMs,
  );
  try {
    return await discoverAnthropicModel({ ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', abort);
  }
}

async function discoverAnthropicModel({ baseUrl, apiKey, fetchImpl = globalThis.fetch, signal, line } = {}) {
  const checked = checkedBaseUrl(baseUrl);
  // Anthropic documents newest-first ordering. Keep that provider-defined
  // release order rather than guessing from model-id spelling. Prefer the
  // active-only server-side filter, but retain compatibility with accounts
  // whose Models endpoint has not yet accepted that query parameter.
  const seenCursors = new Set();
  let afterId;
  let activeOnly = true;
  for (let page = 0; page < 32;) {
    const endpoint = new URL('v1/models', `${checked}/`);
    if (activeOnly) endpoint.searchParams.set('lifecycle', 'active');
    if (afterId) endpoint.searchParams.set('after_id', afterId);
    const response = await fetchAbortable(fetchImpl, endpoint.href, {
      headers: { 'x-api-key': apiKey, 'anthropic-version': DEFAULT_ANTHROPIC_VERSION },
      signal,
      redirect: 'error',
    });
    // A few API deployments accepted the Models endpoint before supporting
    // lifecycle filtering. On that precise initial validation failure, retry
    // the ordinary newest-first catalogue and locally reject non-active rows.
    // Do not mask auth, network, pagination, or later-page errors.
    if (!response.ok && activeOnly && page === 0 && response.status === 400) {
      bestEffort(() => response.body?.cancel?.());
      activeOnly = false;
      continue;
    }
    if (!response.ok) throw await responseError(response, signal);
    let body;
    try {
      body = await readJsonAbortable(response.body, { signal });
    } catch {
      if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
      throw new ProviderError('Invalid Anthropic Models response');
    }
    if (!Array.isArray(body?.data)) throw new ProviderError('Invalid Anthropic Models response');
    const model = body.data.find(
      (entry) =>
        entry?.line === line &&
        isAnthropicModel(entry.id) &&
        entry.id.startsWith(`claude-${line}-`) &&
        entry.capabilities?.thinking?.types?.adaptive?.supported !== false &&
        (entry.lifecycle === undefined || entry.lifecycle === 'active'),
    );
    if (model) return model.id;
    if (body.has_more !== true) break;
    if (!validToolIdentifier(body.last_id, 256) || seenCursors.has(body.last_id))
      throw new ProviderError('Invalid Anthropic Models pagination');
    seenCursors.add(body.last_id);
    afterId = body.last_id;
    page += 1;
  }
  throw new ProviderError(`No supported Claude ${line} model is available`);
}
