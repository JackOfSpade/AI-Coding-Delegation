// Anthropic requires thinking blocks to be replayed byte-for-byte on the
// assistant turn that precedes a tool-result message.  Keep that provider
// protocol state separate from Offload's portable text/tool-call transcript:
// DeepSeek can ignore it, while the Anthropic adapter can reconstruct its
// native content array without exposing arbitrary provider objects.
import { createHash } from 'node:crypto';
import { plainObject } from './plain-object.mjs';
import { MAX_MESSAGE_CHARS, MAX_TOOL_ARGUMENT_CHARS, validToolIdentifier } from './transcript-limits.mjs';

export const MAX_ANTHROPIC_CONTENT_BLOCKS = 128;
export const MAX_ANTHROPIC_TOOL_INPUT_CHARS = MAX_TOOL_ARGUMENT_CHARS;

export const MAX_TEXT_CHARS = MAX_MESSAGE_CHARS;
export const validText = (value, limit = MAX_TEXT_CHARS) =>
  typeof value === 'string' && value.length <= limit && !/[\0\x0b\x0c\x7f]/.test(value);
const onlyKeys = (value, keys) => Object.keys(value).every((key) => keys.includes(key));

function validToolInput(value) {
  if (!validText(value, MAX_ANTHROPIC_TOOL_INPUT_CHARS)) return false;
  try {
    return plainObject(JSON.parse(value || '{}'));
  } catch {
    return false;
  }
}

function validBlock(value) {
  if (!plainObject(value) || typeof value.type !== 'string') return false;
  if (value.type === 'text') return onlyKeys(value, ['type', 'text']) && validText(value.text);
  if (value.type === 'thinking')
    return (
      onlyKeys(value, ['type', 'thinking', 'signature']) &&
      validText(value.thinking) &&
      validText(value.signature) &&
      value.signature.length > 0
    );
  if (value.type === 'redacted_thinking') return onlyKeys(value, ['type', 'data']) && validText(value.data) && value.data.length > 0;
  return (
    value.type === 'tool_use' &&
    onlyKeys(value, ['type', 'id', 'name', 'input']) &&
    validToolIdentifier(value.id, 512) &&
    validToolIdentifier(value.name, 128) &&
    validToolInput(value.input)
  );
}

export function validAnthropicContent(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_ANTHROPIC_CONTENT_BLOCKS && value.every(validBlock);
}

export function cloneAnthropicContent(value) {
  if (!validAnthropicContent(value)) throw new TypeError('invalid Anthropic content');
  return value.map((block) => ({ ...block }));
}

export function anthropicContentChars(value) {
  if (!Array.isArray(value)) return 0;
  return value.reduce((total, block) => {
    if (!block || typeof block !== 'object') return total;
    if (block.type === 'text') return total + String(block.text ?? '').length;
    if (block.type === 'thinking') return total + String(block.thinking ?? '').length + String(block.signature ?? '').length;
    if (block.type === 'redacted_thinking') return total + String(block.data ?? '').length;
    if (block.type === 'tool_use')
      return total + String(block.id ?? '').length + String(block.name ?? '').length + String(block.input ?? '').length;
    return total;
  }, 0);
}

// The portable fields are still the source of truth for tool execution.  A
// native replay record is accepted only when it describes exactly that same
// assistant response, preventing an injected provider-only block from
// changing which tool results the next Anthropic request binds to.
export function anthropicContentMatchesAssistant(value, { content, tool_calls: toolCalls } = {}) {
  if (!validAnthropicContent(value) || !validText(content ?? '')) return false;
  const text = value
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  if (text !== (content ?? '')) return false;
  const nativeCalls = value.filter((block) => block.type === 'tool_use');
  if (toolCalls === undefined) return nativeCalls.length === 0;
  if (!Array.isArray(toolCalls) || nativeCalls.length !== toolCalls.length) return false;
  return nativeCalls.every(
    (block, index) =>
      block.id === toolCalls[index]?.id &&
      block.name === toolCalls[index]?.function?.name &&
      block.input === toolCalls[index]?.function?.arguments,
  );
}

// Anthropic binds each thinking signature to the exact conversation that
// preceded it. Offload elides old tool output in place and may insert notices
// before a turn that never saw them; either rewrites that prefix, and a block
// whose prefix has since changed must not be replayed. The v2 fingerprint
// covers (a) which earlier tool results were elided, (b) how many messages
// preceded the turn (so an insertion before it shifts the value), and (c) an
// optional scope string (the adapter's API key/endpoint and replay floor, so
// thinking is never replayed under another key). The adapter keeps a turn's
// thinking only while the recomputed value equals the one recorded when the
// turn was produced. v1 values never match a v2 value, so legacy records drop.
export const THINKING_PREFIX_PATTERN = /^[0-9a-f]{16}$/;
export const validThinkingPrefix = (value) => typeof value === 'string' && THINKING_PREFIX_PATTERN.test(value);
export const hasAnthropicThinking = (value) =>
  Array.isArray(value) && value.some((block) => block?.type === 'thinking' || block?.type === 'redacted_thinking');
export function thinkingPrefixFingerprint(messages, end = messages?.length ?? 0, scope = '') {
  const elided = [];
  const limit = Math.min(end, Array.isArray(messages) ? messages.length : 0);
  for (let index = 0; index < limit; index += 1)
    if (messages[index]?.role === 'tool' && messages[index].elided === true) elided.push(index);
  return createHash('sha256')
    .update(`offload-thinking-prefix-v2:${scope}:${limit}:${elided.join(',')}`)
    .digest('hex')
    .slice(0, 16);
}
