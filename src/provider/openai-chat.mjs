import { sseJson } from './sse.mjs';
import { bestEffort, fetchAbortable, readJsonAbortable } from './abort.mjs';
import { assertModelAllowed, isOpenAIEndpoint, modelPolicyViolation } from '../model-policy.mjs';
import { plainObject } from '../plain-object.mjs';
import {
  MAX_MESSAGE_CHARS,
  MAX_TOOL_ARGUMENT_CHARS,
  MAX_TOOL_CALLS,
  largerTruncation,
  validToolIdentifier,
} from '../transcript-limits.mjs';

export const DEFAULT_ATTEMPT_TIMEOUT_MS = 300_000;

// A provider failure's `reason` is a slug of our own constant message, never
// provider text: a closed lowercase alphabet with a hard length cap.
const PROVIDER_FAILURE_REASON = /^[a-z][a-z0-9_]{0,63}$/;
export const providerFailureReason = (message) => {
  // Split on non-alphanumeric runs rather than trimming underscores with an
  // anchored regex, which backtracks polynomially on long separator runs.
  const words = String(message ?? '')
    .slice(0, 256)
    .toLowerCase()
    .split(/[^a-z0-9]/)
    .filter(Boolean);
  let slug = '';
  for (const word of words) {
    const next = slug ? `${slug}_${word}` : word;
    if (next.length > 64) break;
    slug = next;
  }
  return PROVIDER_FAILURE_REASON.test(slug) ? slug : undefined;
};
export const safeProviderFailureReason = (value) => (typeof value === 'string' && PROVIDER_FAILURE_REASON.test(value) ? value : undefined);

// A provider-defined error type/code is kept only when it is a short slug, and
// the hint only from our own closed vocabulary. Never free provider text.
const PROVIDER_ERROR_SLUG = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
export const PROVIDER_FAILURE_HINTS = Object.freeze([
  'usage_limit',
  'credit_wording',
  'context_length',
  'thinking_block',
  'tool_pairing',
  'cache_control',
  'request_size',
]);
export const safeProviderErrorSlug = (value) => (typeof value === 'string' && PROVIDER_ERROR_SLUG.test(value) ? value : undefined);
export const safeProviderFailureHint = (value) => (PROVIDER_FAILURE_HINTS.includes(value) ? value : undefined);

/**
 * Details of a parsed provider error body: the provider's own error type and
 * code (validated slugs) and a closed-vocabulary hint computed from the message
 * with our own patterns. The message text itself is never returned.
 */
export function providerErrorDetails(body, { exhausted = false, status } = {}) {
  // Details are recorded only for a non-retryable client error (4xx except
  // 429) and for every credit_exhausted classification.
  const clientError = Number.isSafeInteger(status) && status >= 400 && status < 500 && status !== 429;
  if (!exhausted && !clientError) return {};
  const error = body && typeof body === 'object' ? body.error : undefined;
  if (!error || typeof error !== 'object') return {};
  const details = {};
  const errorType = safeProviderErrorSlug(error.type);
  if (errorType) details.errorType = errorType;
  const errorCode = safeProviderErrorSlug(error.code);
  if (errorCode) details.errorCode = errorCode;
  const message = typeof error.message === 'string' ? error.message.slice(0, 4096) : '';
  if (!exhausted && /\b(usage limits?|spend(ing)? limits?)\b/i.test(message)) details.hint = 'usage_limit';
  else if (!exhausted && /\b(credit|balance|billing|quota|insufficient[_ ]funds|payment)\b/i.test(message)) details.hint = 'credit_wording';
  else if (/\b(prompt is too long|context (window|length)|maximum context|too many tokens)\b/i.test(message))
    details.hint = 'context_length';
  else if (/\b(thinking|redacted_thinking|signature)\b/i.test(message)) details.hint = 'thinking_block';
  else if (/\b(tool_use|tool_result|tool_use_id|tool_call_id|tool calls?)\b/i.test(message)) details.hint = 'tool_pairing';
  else if (/\bcache_control\b/i.test(message)) details.hint = 'cache_control';
  else if (/\b(too large|too many|exceeds? the maximum|maximum of \d+)\b/i.test(message)) details.hint = 'request_size';
  return details;
}

export class ProviderError extends Error {
  constructor(
    message = 'Provider request failed',
    { status, retryable = false, kind = 'request', attempts, timeoutMs, errorType, errorCode, hint } = {},
  ) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.retryable = retryable;
    // These fields are intentionally a closed, small vocabulary. They cross
    // the worker boundary and must never contain a fetch/SSE error, endpoint,
    // request body, or provider response text.
    this.kind = [
      'request',
      'response',
      'http',
      'transport',
      'attempt_timeout',
      'redirect',
      'sse_protocol',
      'sse_limit',
      'credit_exhausted',
      'transcript_corruption',
    ].includes(kind)
      ? kind
      : 'request';
    // `request` and `response` are catch-all kinds; keep which of our own
    // checks failed so the cause survives past the worker boundary.
    if (this.kind === 'request' || this.kind === 'response') this.reason = providerFailureReason(message);
    if (Number.isSafeInteger(attempts) && attempts > 0 && attempts <= 16) this.attempts = attempts;
    if (this.kind === 'attempt_timeout' && Number.isSafeInteger(timeoutMs) && timeoutMs >= 30_000 && timeoutMs <= 600_000)
      this.timeoutMs = timeoutMs;
    const safeType = safeProviderErrorSlug(errorType);
    if (safeType) this.errorType = safeType;
    const safeCode = safeProviderErrorSlug(errorCode);
    if (safeCode) this.errorCode = safeCode;
    const safeHint = safeProviderFailureHint(hint);
    if (safeHint) this.hint = safeHint;
  }
}

/**
 * A complete, billed response whose streamed tool-call JSON did not parse
 * (DeepSeek Flash emits this on large writes). Closed list of the adapters'
 * own reason slugs: the response was not ambiguous, only malformed.
 */
export const MALFORMED_TOOL_JSON_REASONS = Object.freeze(
  new Set(['incomplete_tool_json', 'incomplete_anthropic_tool_json', 'incomplete_tool_call_missing_id_or_function_name']),
);
export const isMalformedToolJsonFailure = (failure) =>
  !!failure && failure.kind === 'response' && MALFORMED_TOOL_JSON_REASONS.has(failure.reason);

export function providerFailure(error) {
  if (!(error instanceof ProviderError)) return undefined;
  const result = { kind: error.kind, retryable: error.retryable === true };
  if (Number.isSafeInteger(error.attempts) && error.attempts > 0 && error.attempts <= 16) result.attempts = error.attempts;
  if (error.kind === 'attempt_timeout' && Number.isSafeInteger(error.timeoutMs) && error.timeoutMs >= 30_000 && error.timeoutMs <= 600_000)
    result.timeoutMs = error.timeoutMs;
  if (error.kind === 'http' && Number.isSafeInteger(error.status) && error.status >= 100 && error.status <= 599)
    result.status = error.status;
  const reason = safeProviderFailureReason(error.reason);
  if (reason) result.reason = reason;
  const errorType = safeProviderErrorSlug(error.errorType);
  if (errorType) result.errorType = errorType;
  const errorCode = safeProviderErrorSlug(error.errorCode);
  if (errorCode) result.errorCode = errorCode;
  const hint = safeProviderFailureHint(error.hint);
  if (hint) result.hint = hint;
  return result;
}
// Remove the listener on both paths. Retries can be numerous and long-lived;
// retaining one once-listener per completed retry is an avoidable leak.
export const retryDelay = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    let settled = false;
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      fn(value);
    };
    const abort = () => settle(reject, signal.reason ?? new Error('Aborted'));
    const timer = setTimeout(() => settle(resolve), ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
export const positive = (value, name, fallback) => {
  value ??= fallback;
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer`);
  return value;
};
export const isLoopbackHost = (hostname) => {
  const host = String(hostname)
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
};
export const validModel = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1F\x7F]/.test(value);
// This is intentionally narrower than an OpenAI-compatible URL or a model
// name prefix.  The focused-write override depends on DeepSeek's documented
// thinking/tool-choice interaction, so a proxy or a future, unknown model
// must retain the ordinary provider contract.
const OFFICIAL_DEEPSEEK_FOCUS_MODELS = new Set(['deepseek-flash']);
const supportsForcedImplementationFocus = (parsed, model) =>
  parsed.protocol === 'https:' &&
  parsed.hostname.toLowerCase() === 'api.deepseek.com' &&
  parsed.port === '' &&
  parsed.pathname === '/' &&
  OFFICIAL_DEEPSEEK_FOCUS_MODELS.has(model);
export { validToolIdentifier };
export const PROVIDER_FINISH_REASONS = new Set(['stop', 'length', 'tool_calls', 'function_call', 'content_filter', 'other']);
// Finish reasons are diagnostics only. Keep their persisted vocabulary closed
// so provider-defined strings (which can be arbitrary text) never cross the
// worker boundary verbatim.
export function normalizeProviderFinishReason(value) {
  if (value === undefined || value === null || typeof value !== 'string') return undefined;
  return PROVIDER_FINISH_REASONS.has(value) ? value : 'other';
}
export const streamFailureKind = (error) => {
  const message = String(error?.message || '');
  if (/^SSE (?:event|attempt) exceeds configured size limit$/.test(message)) return 'sse_limit';
  if (/^(?:SSE response has no body|Invalid JSON in SSE data|SSE stream ended without \[DONE\])$/.test(message)) return 'sse_protocol';
  return undefined;
};

// Node's fetch reports a refused redirect as `TypeError: fetch failed` whose
// cause says "unexpected redirect", so inspect both messages.
export const isRedirectError = (error) => /redirect/i.test(String(error?.message)) || /redirect/i.test(String(error?.cause?.message));

// OpenAI may echo the dated snapshot of the requested alias; it is the same priced model.
export const normalizeOpenAISnapshot = (model, requestModel) =>
  typeof model === 'string' && model.startsWith(requestModel) && /^-\d{4}-\d{2}-\d{2}$/.test(model.slice(requestModel.length))
    ? requestModel
    : model;

export function checkedBaseUrl(baseUrl) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new TypeError('baseUrl must be an http(s) URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new TypeError('baseUrl must be an http(s) URL');
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname))
    throw new TypeError('baseUrl must use HTTPS unless its host is loopback');
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new TypeError('baseUrl must not contain credentials, query, or fragment');
  return { parsed, baseUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}` };
}

// Context may retain local metadata (for display or durability), but the
// provider receives only fields in the Chat Completions wire schema. In
// particular DeepSeek's tool messages document no `name` field.
export function wireMessages(messages, { reasoning = true } = {}) {
  return messages.map((message) => {
    if (!message || typeof message !== 'object' || typeof message.role !== 'string') throw new ProviderError('Invalid transcript message');
    if (message.role === 'system' || message.role === 'user') {
      if (typeof message.content !== 'string' || message.content.length > MAX_MESSAGE_CHARS)
        throw new ProviderError('Invalid transcript content');
      return { role: message.role, content: message.content };
    }
    if (message.role === 'assistant') {
      if (typeof message.content !== 'string' || message.content.length > MAX_MESSAGE_CHARS)
        throw new ProviderError('Invalid assistant content');
      const output = { role: 'assistant', content: message.content };
      if (message.reasoning_content !== undefined) {
        if (
          message.reasoning_content !== null &&
          (typeof message.reasoning_content !== 'string' || message.reasoning_content.length > MAX_MESSAGE_CHARS)
        )
          throw new ProviderError('Invalid assistant reasoning');
        if (reasoning) output.reasoning_content = message.reasoning_content;
      }
      if (message.tool_calls !== undefined) {
        if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0 || message.tool_calls.length > MAX_TOOL_CALLS)
          throw new ProviderError('Invalid assistant tool calls');
        output.tool_calls = message.tool_calls.map((call) => {
          if (
            !call ||
            !validToolIdentifier(call.id, 512) ||
            !validToolIdentifier(call.function?.name, 128) ||
            typeof call.function?.arguments !== 'string' ||
            call.function.arguments.length > MAX_TOOL_ARGUMENT_CHARS
          )
            throw new ProviderError('Invalid assistant tool call');
          return { id: call.id, type: 'function', function: { name: call.function.name, arguments: call.function.arguments } };
        });
        if (new Set(output.tool_calls.map((call) => call.id)).size !== output.tool_calls.length)
          throw new ProviderError('Invalid assistant tool calls');
      }
      return output;
    }
    if (message.role === 'tool') {
      if (
        !validToolIdentifier(message.tool_call_id, 512) ||
        typeof message.content !== 'string' ||
        message.content.length > MAX_MESSAGE_CHARS
      )
        throw new ProviderError('Invalid tool result');
      return { role: 'tool', tool_call_id: message.tool_call_id, content: message.content };
    }
    throw new ProviderError('Invalid transcript role');
  });
}

// Wire providers have used both OpenAI's prompt/completion names and the
// input/output spellings.  Accept either vocabulary, but never silently pick
// one out of an ambiguous response: a finite budget needs one authoritative
// counter for each billable direction.
const MISSING_USAGE_FIELD = Symbol('missing usage field');
const oneAlias = (source, names, label, { required = false } = {}) => {
  const present = names.filter((name) => Object.hasOwn(source, name));
  if (!present.length) {
    if (required) throw new ProviderError(`Missing usage.${label}`);
    return MISSING_USAGE_FIELD;
  }
  if (present.length !== 1) throw new ProviderError(`Ambiguous usage.${label}`);
  return source[present[0]];
};

const validUsageCounter = (value) => Number.isSafeInteger(value) && value >= 0;
// Some OpenAI-compatible providers redundantly report cache hits at both the
// top level and in prompt-token details.  Treat matching counters as one
// authoritative value, but never resolve a disagreement or malformed value by
// picking whichever representation happens to be checked first.
const reconcileDuplicateCounter = (nested, direct, label) => {
  if (nested === MISSING_USAGE_FIELD) return direct;
  if (direct === MISSING_USAGE_FIELD) return nested;
  if (!validUsageCounter(nested) || !validUsageCounter(direct) || nested !== direct) throw new ProviderError(`Conflicting usage.${label}`);
  return nested;
};

export function normalizeUsage(usage) {
  if (!plainObject(usage)) throw new ProviderError('Invalid SSE usage');
  const detailValue = oneAlias(usage, ['prompt_tokens_details', 'input_tokens_details'], 'details');
  const details = detailValue === MISSING_USAGE_FIELD ? {} : detailValue;
  if (!plainObject(details)) throw new ProviderError('Invalid usage.details');
  const inputTokens = oneAlias(usage, ['prompt_tokens', 'input_tokens'], 'inputTokens', { required: true });
  const outputTokens = oneAlias(usage, ['completion_tokens', 'output_tokens'], 'outputTokens', { required: true });
  for (const [name, value] of Object.entries({ inputTokens, outputTokens }))
    if (!Number.isSafeInteger(value) || value < 0) throw new ProviderError(`Invalid usage.${name}`);
  const nestedHit = oneAlias(details, ['cached_tokens', 'cache_hit_tokens'], 'cacheHitTokens');
  const directHit = oneAlias(usage, ['cache_hit_tokens', 'prompt_cache_hit_tokens'], 'cacheHitTokens');
  const cacheHitTokens = reconcileDuplicateCounter(nestedHit, directHit, 'cacheHitTokens');
  const normalizedCacheHitTokens = cacheHitTokens === MISSING_USAGE_FIELD ? 0 : cacheHitTokens;
  const nestedMiss = oneAlias(details, ['cache_miss_tokens'], 'cacheMissTokens');
  const directMiss = oneAlias(usage, ['cache_miss_tokens', 'prompt_cache_miss_tokens'], 'cacheMissTokens');
  if (nestedMiss !== MISSING_USAGE_FIELD && directMiss !== MISSING_USAGE_FIELD) throw new ProviderError('Ambiguous usage.cacheMissTokens');
  const cacheMissTokens =
    nestedMiss !== MISSING_USAGE_FIELD
      ? nestedMiss
      : directMiss !== MISSING_USAGE_FIELD
        ? directMiss
        : Math.max(0, inputTokens - normalizedCacheHitTokens);
  const totalValue = oneAlias(usage, ['total_tokens'], 'totalTokens');
  const totalTokens = totalValue === MISSING_USAGE_FIELD ? inputTokens + outputTokens : totalValue;
  if (
    !validUsageCounter(normalizedCacheHitTokens) ||
    !Number.isSafeInteger(cacheMissTokens) ||
    cacheMissTokens < 0 ||
    normalizedCacheHitTokens + cacheMissTokens !== inputTokens
  )
    throw new ProviderError('Invalid cache usage');
  if (!Number.isSafeInteger(totalTokens) || totalTokens < 0 || totalTokens !== inputTokens + outputTokens)
    throw new ProviderError('Invalid usage.totalTokens');
  return { inputTokens, outputTokens, cacheHitTokens: normalizedCacheHitTokens, cacheMissTokens, totalTokens };
}

const OPENAI_CREDIT_CODES = new Set(['credit_balance_exhausted', 'insufficient_quota']);
// Client errors whose envelope can explain a non-retryable refusal.
const ERROR_DETAIL_STATUSES = new Set([400, 402, 404, 409, 413, 422]);
// Only the explicit error envelope qualifies; the body is read within a small
// bound and is never retained or echoed.
export async function readErrorBody(response, signal) {
  try {
    return await readJsonAbortable(response.body, { signal, maxBytes: 65_536 });
  } catch {
    return undefined;
  }
}
export function openAICreditBody(body) {
  const error = body?.error;
  return (
    Boolean(error) &&
    typeof error === 'object' &&
    !Array.isArray(error) &&
    (OPENAI_CREDIT_CODES.has(error.code) || error.type === 'insufficient_quota')
  );
}
export async function openAICreditExhausted(response, signal) {
  return openAICreditBody(await readErrorBody(response, signal));
}

function billableChatUsage(chunks, { openai, requestModel }) {
  const records = chunks.filter((chunk) => chunk?.usage != null);
  if (records.length !== 1) return undefined;
  try {
    const models = chunks
      .filter((chunk) => validModel(chunk?.model))
      .map((chunk) => (openai ? normalizeOpenAISnapshot(chunk.model, requestModel) : chunk.model));
    return {
      usage: normalizeUsage(records[0].usage),
      model: models[0] ?? requestModel,
      ...(new Set(models).size > 1 ? { modelConflict: true } : {}),
    };
  } catch {
    return undefined;
  }
}

function* chatResponseEvents(chunks, { openai, requestModel }) {
  const calls = new Map();
  let assistantChars = 0;
  let model,
    usageSeen = false,
    modelConflict = false,
    conflictReported = false,
    providerFinishReason;
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) throw new ProviderError('Invalid SSE response chunk');
    if (chunk?.model !== undefined && !validModel(chunk.model)) throw new ProviderError('Invalid response model');
    // OpenAI may echo the dated snapshot of the requested alias; it is the same priced model.
    if (openai && chunk.model !== undefined) chunk.model = normalizeOpenAISnapshot(chunk.model, requestModel);
    if (chunk.choices !== undefined) {
      if (!Array.isArray(chunk.choices)) throw new ProviderError('Invalid SSE response choices');
      const choice = chunk.choices[0];
      if (
        choice !== undefined &&
        (!choice ||
          typeof choice !== 'object' ||
          Array.isArray(choice) ||
          (choice.delta !== undefined && (!choice.delta || typeof choice.delta !== 'object' || Array.isArray(choice.delta))))
      )
        throw new ProviderError('Invalid SSE response choices');
      if (choice && Object.hasOwn(choice, 'finish_reason')) {
        const normalizedFinishReason = normalizeProviderFinishReason(choice.finish_reason);
        if (normalizedFinishReason !== undefined)
          providerFinishReason =
            providerFinishReason === undefined || providerFinishReason === normalizedFinishReason ? normalizedFinishReason : 'other';
      }
    }
    if (chunk.model !== undefined) {
      if (model !== undefined && model !== chunk.model) modelConflict = true;
      model ??= chunk.model;
    }
    const delta = chunk?.choices?.[0]?.delta ?? {};
    const echoedModel = chunk.model ?? model;
    const conflict = modelConflict ? { modelConflict: true } : {};
    // OpenAI-compatible streaming tool-call chunks (including DeepSeek's)
    // may carry `content: null` while the assistant emits no text.
    if (delta.content !== undefined && delta.content !== null && typeof delta.content !== 'string')
      throw new ProviderError('Invalid response content');
    if (delta.reasoning_content !== undefined && delta.reasoning_content !== null && typeof delta.reasoning_content !== 'string')
      throw new ProviderError('Invalid response reasoning');
    if (delta.reasoning !== undefined && delta.reasoning !== null && typeof delta.reasoning !== 'string')
      throw new ProviderError('Invalid response reasoning');
    const hasReasoningContent = Object.hasOwn(delta, 'reasoning_content');
    const hasReasoningAlias = Object.hasOwn(delta, 'reasoning');
    if (hasReasoningContent && hasReasoningAlias && delta.reasoning_content !== delta.reasoning)
      throw new ProviderError('Conflicting response reasoning aliases');
    assistantChars += (delta.content?.length ?? 0) + ((hasReasoningContent ? delta.reasoning_content : delta.reasoning)?.length ?? 0);
    if (assistantChars > MAX_MESSAGE_CHARS) throw new ProviderError('Response exceeds assistant size limit', { kind: 'response' });
    if (delta.content) {
      if (modelConflict) conflictReported = true;
      yield { text: delta.content, model: echoedModel, ...conflict };
    }
    // DeepSeek uses an explicit null reasoning_content for non-thinking
    // tool calls. It is part of the assistant message shape and must be
    // replayed exactly, rather than silently dropped or replaced with an
    // invented empty string on a later request.
    const responseReasoning = hasReasoningContent ? delta.reasoning_content : delta.reasoning;
    if (responseReasoning !== undefined) {
      if (modelConflict) conflictReported = true;
      yield { reasoning: responseReasoning, model: echoedModel, ...conflict };
    }
    if (delta.tool_calls !== undefined && !Array.isArray(delta.tool_calls)) throw new ProviderError('Invalid tool call list');
    for (const part of delta.tool_calls ?? []) {
      if (
        !part ||
        typeof part !== 'object' ||
        Array.isArray(part) ||
        (part.type !== undefined && part.type !== 'function') ||
        (part.function !== undefined && (!part.function || typeof part.function !== 'object' || Array.isArray(part.function)))
      )
        throw new ProviderError('Invalid tool call fragment');
      if (!Number.isSafeInteger(part.index) || part.index < 0) throw new ProviderError('Tool call is missing a valid index');
      if (!calls.has(part.index) && calls.size >= MAX_TOOL_CALLS) throw new ProviderError('Too many tool calls');
      const prior = calls.get(part.index) ?? { id: '', name: '', arguments: '' };
      if (part.id !== undefined && !validToolIdentifier(part.id, 512)) throw new ProviderError('Tool call id fragment is invalid');
      if (part.function?.name !== undefined && !validToolIdentifier(part.function.name, 128))
        throw new ProviderError('Tool call name fragment is invalid');
      if (part.id !== undefined && prior.id && part.id !== prior.id) throw new ProviderError('Conflicting tool call id fragments');
      if (part.function?.name !== undefined && prior.name && part.function.name !== prior.name)
        throw new ProviderError('Conflicting tool call name fragments');
      prior.id ||= part.id ?? '';
      prior.name ||= part.function?.name ?? '';
      if (part.function?.arguments !== undefined && typeof part.function.arguments !== 'string')
        throw new ProviderError('Tool arguments fragment must be a string');
      prior.arguments += part.function?.arguments ?? '';
      if (prior.arguments.length > MAX_TOOL_ARGUMENT_CHARS) throw new ProviderError('Tool arguments exceed size limit');
      calls.set(part.index, prior);
    }
    // With include_usage enabled, a completed request has one aggregate
    // record. Multiple records would double-charge callers that account per
    // turn, so reject rather than silently accumulating them.
    if (chunk.usage != null) {
      if (!chunk.usage || typeof chunk.usage !== 'object' || Array.isArray(chunk.usage) || usageSeen)
        throw new ProviderError(usageSeen ? 'Duplicate SSE usage record' : 'Invalid SSE usage');
      usageSeen = true;
      if (modelConflict) conflictReported = true;
      yield { usage: normalizeUsage(chunk.usage), model: echoedModel, ...conflict };
    }
  }
  const toolCalls = [];
  let truncatedToolCall;
  for (const [, call] of [...calls.entries()].sort(([left], [right]) => left - right)) {
    let complete = Boolean(call.id && call.name);
    if (complete)
      try {
        JSON.parse(call.arguments || '{}');
      } catch {
        complete = false;
      }
    if (complete) toolCalls.push(call);
    else if (providerFinishReason === 'length')
      truncatedToolCall = largerTruncation(truncatedToolCall, call.name, (call.arguments || '').length, call.arguments);
    // An output cap can cut a tool call mid-arguments. That is a completed,
    // billed `length` response, not a malformed one: drop the unexecutable
    // fragment and let the loop's output-cap recovery see the finish reason.
    else if (providerFinishReason !== 'length')
      throw new ProviderError(call.id && call.name ? 'Incomplete tool JSON' : 'Incomplete tool call: missing id or function name', {
        kind: 'response',
      });
  }
  if (toolCalls.reduce((total, call) => total + call.arguments.length, 0) > MAX_TOOL_ARGUMENT_CHARS)
    throw new ProviderError('Tool arguments exceed size limit', { kind: 'response' });
  if (toolCalls.length) {
    if (modelConflict) conflictReported = true;
    yield { toolCalls, model, ...(modelConflict ? { modelConflict: true } : {}) };
  }
  // A provider may append a metadata-only chunk after the terminal usage
  // record. Surface that conflict too: otherwise a loop would account the
  // response yet proceed to execute a previously accumulated tool call.
  if (modelConflict && !conflictReported) yield { model, modelConflict: true };
  if (truncatedToolCall) yield { truncatedToolCall };
  if (providerFinishReason !== undefined) yield { providerFinishReason };
}

/**
 * Shared retry/abort state machine for the OpenAI-compatible adapters: one
 * POST per attempt with a per-attempt deadline, bounded retries with backoff,
 * and safe (body-free) error mapping. `readBody` consumes a successful body.
 */
export async function collectAttempts({
  fetchImpl,
  baseUrl,
  path,
  headers,
  apiKey,
  payload,
  timeoutMs,
  retryLimit,
  externalSignal,
  readBody,
}) {
  if (externalSignal?.aborted) throw externalSignal.reason ?? new Error('Aborted');
  let last;
  for (let attempt = 0; attempt <= retryLimit; attempt++) {
    const controller = new AbortController();
    let attemptTimedOut = false;
    const timer = setTimeout(() => {
      attemptTimedOut = true;
      controller.abort();
    }, timeoutMs);
    const abort = () => controller.abort(externalSignal.reason ?? new Error('Aborted'));
    externalSignal?.addEventListener('abort', abort, { once: true });
    try {
      // `baseUrl` is the provider's API base, not its origin. DeepSeek's
      // documented base is the origin while OpenAI-compatible deployments
      // commonly supply a path ending in `/v1`; append only the operation.
      const endpoint = new URL(path, `${baseUrl}/`).href;
      const response = await fetchAbortable(fetchImpl, endpoint, {
        method: 'POST',
        signal: controller.signal,
        redirect: 'error',
        headers: {
          ...headers,
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
      });
      // Provider response bodies may contain an echoed prompt, credentials,
      // or other untrusted data.  Never put them in an error/log path.
      if (!response.ok) {
        // Only request-shaped client errors carry a diagnosable envelope (and an
        // OpenAI 429 may carry a credit code); the bounded body is reduced to
        // validated details and never retained. Authentication and server
        // failures stay cancelled unread.
        const readable =
          ERROR_DETAIL_STATUSES.has(response.status) || (isOpenAIEndpoint(baseUrl) && [400, 402, 429].includes(response.status));
        const body = readable ? await readErrorBody(response, controller.signal) : undefined;
        if (isOpenAIEndpoint(baseUrl) && [400, 402, 429].includes(response.status) && openAICreditBody(body))
          throw new ProviderError('OpenAI API credit is exhausted', {
            status: response.status,
            kind: 'credit_exhausted',
            retryable: false,
            ...providerErrorDetails(body, { exhausted: true, status: response.status }),
          });
        bestEffort(() => response.body?.cancel?.());
        throw new ProviderError(`Chat request failed (HTTP ${response.status})`, {
          status: response.status,
          retryable: response.status === 429 || response.status >= 500,
          kind: 'http',
          ...providerErrorDetails(body, { status: response.status }),
        });
      }
      return await readBody(response.body, controller.signal);
    } catch (error) {
      if (externalSignal?.aborted) throw externalSignal.reason ?? error;
      // This controller belongs solely to the per-attempt timeout.  Keep it
      // distinct from a caller cancellation or AgentLoop wall deadline,
      // both of which arrive through externalSignal above.
      // Fetch/SSE errors can include arbitrary remote text too.  Preserve
      // only our status-bearing ProviderError; otherwise expose a generic
      // safe error, without retaining an error cause that logs may inspect.
      const redirect = isRedirectError(error);
      const providerError = attemptTimedOut
        ? // A provider-owned attempt deadline is the one ambiguous failure
          // we may retry for uncapped callers. Finite-budget AgentLoops pass
          // retryLimit: 0, so they still make exactly one POST attempt.
          new ProviderError('Provider request timed out', { kind: 'attempt_timeout', retryable: true, timeoutMs })
        : error instanceof ProviderError
          ? error
          : new ProviderError(redirect ? 'Provider redirect rejected' : 'Chat request failed', {
              kind: redirect ? 'redirect' : streamFailureKind(error) || 'transport',
              retryable: !redirect,
            });
      providerError.attempts = attempt + 1;
      if (!providerError.retryable || attempt === retryLimit) throw providerError;
      last = providerError;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', abort);
    }
    await retryDelay(Math.min(4_000, 250 * 2 ** attempt) + Math.floor(Math.random() * 125), externalSignal);
  }
  throw last;
}

/** OpenAI chat-completions adapter. A whole successful attempt is buffered
 * before yielding: retrying a broken stream can therefore never duplicate a
 * previously emitted delta. The request timeout stays live through body EOF. */
export class OpenAIChatProvider {
  constructor({
    baseUrl,
    apiKey,
    model,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
    retries = 3,
    headers = {},
    reasoningEffort,
    thinking,
    maxSseEventBytes = 1_000_000,
    maxSseAttemptBytes = 8_000_000,
  } = {}) {
    const { parsed, baseUrl: normalizedBaseUrl } = checkedBaseUrl(baseUrl);
    if (!validModel(model)) throw new TypeError('model is required and must be a short control-free string');
    assertModelAllowed({ baseUrl: parsed.href, model });
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    if (apiKey !== undefined && typeof apiKey !== 'string') throw new TypeError('apiKey must be a string');
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) throw new TypeError('headers must be an object');
    this.baseUrl = normalizedBaseUrl;
    this.apiKey = apiKey;
    this.model = model;
    this.fetch = fetchImpl;
    this.timeoutMs = positive(timeoutMs, 'timeoutMs', DEFAULT_ATTEMPT_TIMEOUT_MS);
    if (!this.timeoutMs) throw new TypeError('timeoutMs must be positive');
    this.retries = positive(retries, 'retries', 3);
    this.headers = headers;
    this.reasoningEffort = reasoningEffort;
    this.thinking = thinking;
    // AgentLoop treats this as an opt-in capability, never as a heuristic.
    // Bind it to each request model: callers can override a provider's
    // constructor model on a chat call. It is safe to expose because it
    // returns only a boolean, never endpoint or credential material.
    this.supportsForcedImplementationFocusFor = (requestModel) =>
      requestModel === model && supportsForcedImplementationFocus(parsed, requestModel);
    this.maxSseEventBytes = positive(maxSseEventBytes, 'maxSseEventBytes', 1_000_000);
    this.maxSseAttemptBytes = positive(maxSseAttemptBytes, 'maxSseAttemptBytes', 8_000_000);
    if (!this.maxSseEventBytes || !this.maxSseAttemptBytes) throw new TypeError('SSE limits must be positive');
  }
  #collect(payload, externalSignal, retryLimit = this.retries) {
    return collectAttempts({
      fetchImpl: this.fetch,
      baseUrl: this.baseUrl,
      path: 'chat/completions',
      headers: this.headers,
      apiKey: this.apiKey,
      payload,
      timeoutMs: this.timeoutMs,
      retryLimit,
      externalSignal,
      readBody: async (body, signal) => {
        const chunks = [];
        for await (const chunk of sseJson(body, { signal, maxEventBytes: this.maxSseEventBytes, maxAttemptBytes: this.maxSseAttemptBytes }))
          chunks.push(chunk);
        return chunks;
      },
    });
  }
  async *chat({ messages, tools, signal, retryLimit, ...options } = {}) {
    if (!Array.isArray(messages) || !Array.isArray(tools)) throw new TypeError('messages and tools must be arrays');
    if (retryLimit !== undefined && (!Number.isSafeInteger(retryLimit) || retryLimit < 0 || retryLimit > this.retries))
      throw new TypeError('retryLimit must be an integer from 0 to configured retries');
    const { thinking: requestedThinking, stream: requestedStream, stream_options: requestedStreamOptions, ...rawOptions } = options;
    const openai = isOpenAIEndpoint(this.baseUrl);
    const { max_tokens: maxTokens, ...withoutMaxTokens } = rawOptions;
    const requestOptions = openai && maxTokens !== undefined ? { ...withoutMaxTokens, max_completion_tokens: maxTokens } : rawOptions;
    if (requestedStream !== undefined || requestedStreamOptions !== undefined)
      throw new ProviderError('stream options are controlled by the provider adapter');
    const requestModel = requestOptions.model ?? this.model;
    if (!validModel(requestModel)) throw new ProviderError('Invalid request model');
    const modelViolation = modelPolicyViolation({ baseUrl: this.baseUrl, model: requestModel });
    if (modelViolation) throw new ProviderError(`Offload model policy: ${modelViolation}`, { kind: 'model-policy' });
    // DeepSeek's thinking mode rejects (HTTP 400, "reasoning_content ... must
    // be passed back") a transcript with an assistant tool-call turn whose
    // reasoning_content is missing or null. A conversation that began on
    // another route (Anthropic thinking blocks, encrypted OpenAI reasoning)
    // and hopped here on credit exhaustion has exactly such turns, and so does
    // a disabled-thinking DeepSeek tool call. There is no provider-issued
    // reasoning to send back and none may be invented, so the adapter's
    // default thinking yields to a non-thinking request for that transcript.
    // An explicit per-request thinking choice is never overridden.
    const unreplayableThinking =
      !openai &&
      requestedThinking === undefined &&
      this.thinking?.type === 'enabled' &&
      messages.some(
        (message) => message?.role === 'assistant' && message.tool_calls?.length && typeof message.reasoning_content !== 'string',
      );
    const thinking = openai ? undefined : unreplayableThinking ? { type: 'disabled' } : (requestedThinking ?? this.thinking);
    const reasoningEffort = requestOptions.reasoning_effort ?? (unreplayableThinking ? undefined : this.reasoningEffort);
    if (thinking?.type === 'enabled' && (options.tool_choice === 'required' || typeof options.tool_choice === 'object'))
      throw new ProviderError('Thinking mode does not support required or named tool_choice');
    const chunks = await this.#collect(
      {
        ...requestOptions,
        model: requestModel,
        messages: wireMessages(messages, { reasoning: !openai }),
        tools,
        stream: true,
        stream_options: { include_usage: true },
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        ...(thinking ? { thinking } : {}),
      },
      signal,
      retryLimit,
    );
    let events;
    try {
      events = [...chatResponseEvents(chunks, { openai, requestModel })];
    } catch (error) {
      // The transport already completed and may be billed despite unusable
      // output. Report one unambiguous aggregate before surfacing its failure.
      const billed = billableChatUsage(chunks, { openai, requestModel });
      if (billed) yield billed;
      throw error;
    }
    yield* events;
  }
}
export const createOpenAIChatProvider = (options) => new OpenAIChatProvider(options);
