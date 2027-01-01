export const DEFAULT_GEMINI_MODEL = 'gemini-3.1-flash-lite';
export const DEEPSEEK_V4_FLASH_MODEL = 'deepseek-v4-flash';
export const DEFAULT_DEEPSEEK_API_BASE_URL = 'https://api.deepseek.com';

const TRANSIENT_DEEPSEEK_STATUSES = new Set([429, 500, 502, 503, 504]);
// Reasoning effort levels this client is willing to send. 'high' and 'max' are the
// values it has always used; the lower levels exist so an operator can trade depth
// for latency when reasoning is overrunning the request timeout.
const DEEPSEEK_REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'max']);

export class AIProviderError extends Error {
  constructor(message, {
    code = 'AI_PROVIDER_ERROR',
    status = 502,
    retryable = false,
    notProcessed = false,
    retryAfterMs,
    usageMetadata
  } = {}) {
    super(message);
    this.name = 'AIProviderError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    // True only when the provider provably never ran the request (refused
    // connection, rejected before processing): a token reservation for it may
    // be released. Anything else may have consumed upstream tokens (#138).
    this.notProcessed = notProcessed;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    if (usageMetadata !== undefined) this.usageMetadata = usageMetadata;
  }
}

export function getAIProviderForModel(model) {
  const normalized = typeof model === 'string' ? model.trim() : '';
  if (normalized === DEEPSEEK_V4_FLASH_MODEL) return 'deepseek';
  if (/^gemini-[a-z0-9][a-z0-9.-]*$/i.test(normalized)) return 'gemini';
  return null;
}

export function isSupportedAIModel(model) {
  return getAIProviderForModel(model) !== null;
}

export function getCachedAIReportForModel(cached, model) {
  if (!cached || typeof cached !== 'object') return null;

  if (cached.aiReports && typeof cached.aiReports === 'object' && cached.aiReports[model]) {
    return cached.aiReports[model];
  }

  if (cached.aiModel === model && cached.aiReport) {
    return cached.aiReport;
  }

  // Cache entries written before model-aware caching were produced by the
  // repository's long-standing default model.
  if (!cached.aiModel && model === DEFAULT_GEMINI_MODEL && cached.aiReport) {
    return cached.aiReport;
  }

  return null;
}

export function normalizeDeepSeekApiBaseUrl(value = DEFAULT_DEEPSEEK_API_BASE_URL) {
  let candidate = String(value || DEFAULT_DEEPSEEK_API_BASE_URL).trim();
  if (!/^https?:\/\//i.test(candidate)) candidate = `https://${candidate}`;

  const parsed = new URL(candidate);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AIProviderError('DeepSeek API URL must use HTTP or HTTPS', {
      code: 'DEEPSEEK_INVALID_BASE_URL',
      status: 500
    });
  }
  const isLocalhost = parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !isLocalhost) {
    throw new AIProviderError('DeepSeek API URL must use HTTPS outside localhost', {
      code: 'DEEPSEEK_INVALID_BASE_URL',
      status: 500
    });
  }

  parsed.hash = '';
  parsed.search = '';
  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  return parsed.toString().replace(/\/$/, '');
}

function deepSeekChatCompletionsUrl(baseUrl) {
  const normalized = normalizeDeepSeekApiBaseUrl(baseUrl);
  return normalized.endsWith('/chat/completions')
    ? normalized
    : `${normalized}/chat/completions`;
}

function safeInteger(value) {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
}

async function readDeepSeekError(response) {
  let body = '';
  try {
    body = await response.text();
  } catch {
    return `DeepSeek request failed with HTTP ${response.status}`;
  }

  try {
    const parsed = JSON.parse(body);
    const message = parsed?.error?.message || parsed?.message;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  } catch {
    // Fall back to a bounded plain-text message below.
  }

  const bounded = body.trim().replace(/\s+/g, ' ').slice(0, 500);
  return bounded || `DeepSeek request failed with HTTP ${response.status}`;
}

// Retry-After in ms, from delta seconds or an HTTP-date; undefined without a
// usable one.
function retryAfterMsOf(response) {
  const raw = String(response.headers?.get?.('retry-after') ?? '').trim();
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.round(Number(raw) * 1000);
  const at = /^[a-z]/i.test(raw) ? Date.parse(raw) : NaN;
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

// The longest Retry-After an adapter waits out. The DeepSeek leg waits longer:
// it is the last one of the chain, so giving up on it fails the request, while
// the others only fall through to the next provider.
const MAX_RETRY_WAIT_MS = 2_000;
const MAX_FINAL_RETRY_WAIT_MS = 10_000;
// Time a retry still needs after the wait to be worth starting.
const MIN_RETRY_ATTEMPT_MS = 5_000;

// How long to wait before the next attempt, or null when there should be none:
// attempts are used up, or the provider asked for more time than this leg may
// wait. Retrying earlier than asked would only be refused again (issue #207).
function retryDelayMs(response, attempt, maxRetries, { maxWaitMs = MAX_RETRY_WAIT_MS, remainingMs } = {}) {
  if (attempt >= maxRetries) return null;
  const retryAfter = retryAfterMsOf(response);
  if (retryAfter === undefined) return Math.min(250 * (2 ** attempt), 2_000);
  if (retryAfter > maxWaitMs) return null;
  if (remainingMs && retryAfter + MIN_RETRY_ATTEMPT_MS > remainingMs()) return null;
  return retryAfter;
}

// Sum of two normalized usage blocks (issue #260): a retried call reports the
// tokens of every attempt the provider metered, not only the last one.
export function addUsageMetadata(a, b) {
  if (!a) return b;
  if (!b) return a;
  const sum = key => {
    const x = a[key];
    const y = b[key];
    if (x === undefined && y === undefined) return undefined;
    return (x || 0) + (y || 0);
  };
  return {
    promptTokenCount: sum('promptTokenCount'),
    candidatesTokenCount: sum('candidatesTokenCount'),
    totalTokenCount: sum('totalTokenCount'),
    cachedContentTokenCount: sum('cachedContentTokenCount') || 0,
    thoughtsTokenCount: sum('thoughtsTokenCount') || 0
  };
}

function chatUsageMetadata(usage = {}) {
  return {
    promptTokenCount: safeInteger(usage.prompt_tokens),
    candidatesTokenCount: safeInteger(usage.completion_tokens),
    totalTokenCount: safeInteger(usage.total_tokens),
    cachedContentTokenCount: safeInteger(usage.prompt_tokens_details?.cached_tokens) || 0,
    thoughtsTokenCount: safeInteger(usage.completion_tokens_details?.reasoning_tokens) || 0
  };
}

// Ends early when the signal aborts; the next fetch then rejects with the abort.
function wait(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export async function generateDeepSeekContent(request, {
  apiKey,
  baseUrl = DEFAULT_DEEPSEEK_API_BASE_URL,
  fetchImpl = globalThis.fetch,
  maxRetries = 2,
  reasoningEffort = 'high',
  thinkingEnabled = true,
  signal,
  // What is left of this leg's time, in ms (server/aiDeadline.js).
  remainingMs,
  sleepImpl = wait,
  // Usage already consumed by an earlier attempt of this call (internal).
  priorUsage
} = {}) {
  if (request?.model !== DEEPSEEK_V4_FLASH_MODEL) {
    throw new AIProviderError('Unsupported DeepSeek model', {
      code: 'UNSUPPORTED_AI_MODEL',
      status: 500
    });
  }
  if (!apiKey) {
    throw new AIProviderError('DEEPSEEK_API_KEY is not configured', {
      code: 'AI_NOT_CONFIGURED',
      status: 503
    });
  }
  if (typeof fetchImpl !== 'function') {
    throw new AIProviderError('Fetch is unavailable for the DeepSeek provider', {
      code: 'AI_NOT_CONFIGURED',
      status: 503
    });
  }

  const config = request.config || {};
  const prompt = typeof request.contents === 'string'
    ? request.contents
    : JSON.stringify(request.contents ?? '');
  const messages = [];
  if (config.systemInstruction) {
    messages.push({ role: 'system', content: String(config.systemInstruction) });
  }
  messages.push({ role: 'user', content: prompt });

  const enabled = thinkingEnabled !== false;
  // Anything outside the known set collapses to 'high' — the long-standing default —
  // so an unrecognised value can never reach the provider as an invalid argument.
  const effort = DEEPSEEK_REASONING_EFFORTS.has(reasoningEffort) ? reasoningEffort : 'high';
  const body = {
    model: DEEPSEEK_V4_FLASH_MODEL,
    messages,
    stream: false,
    thinking: { type: enabled ? 'enabled' : 'disabled' }
  };

  const maxTokens = safeInteger(config.maxOutputTokens);
  if (maxTokens) body.max_tokens = maxTokens;
  if (config.responseMimeType === 'application/json') {
    body.response_format = { type: 'json_object' };
  }
  if (enabled) {
    body.reasoning_effort = effort;
  } else if (Number.isFinite(config.temperature)) {
    body.temperature = Math.min(Math.max(config.temperature, 0), 2);
  }

  const endpoint = deepSeekChatCompletionsUrl(baseUrl);
  let response;
  let lastNetworkError;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal
      });
      lastNetworkError = null;
    } catch (error) {
      lastNetworkError = error;
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || attempt >= maxRetries) {
        break;
      }
      await sleepImpl(Math.min(250 * (2 ** attempt), 2_000), signal);
      continue;
    }

    if (response.ok) break;
    const delayMs = TRANSIENT_DEEPSEEK_STATUSES.has(response.status) ? retryDelayMs(response, attempt, maxRetries, { maxWaitMs: MAX_FINAL_RETRY_WAIT_MS, remainingMs }) : null;
    if (delayMs === null) {
      const message = await readDeepSeekError(response);
      throw new AIProviderError(message, {
        code: response.status === 401 ? 'AI_AUTH_FAILED' : 'AI_UPSTREAM_ERROR',
        status: response.status,
        retryable: TRANSIENT_DEEPSEEK_STATUSES.has(response.status)
      });
    }
    await sleepImpl(delayMs, signal);
  }

  if (lastNetworkError) {
    const timedOut = lastNetworkError?.name === 'AbortError' || lastNetworkError?.name === 'TimeoutError';
    throw new AIProviderError(timedOut ? 'DeepSeek request timed out' : 'DeepSeek request failed', {
      code: timedOut ? 'AI_TIMEOUT' : 'AI_UPSTREAM_ERROR',
      status: timedOut ? 504 : 502,
      retryable: true
    });
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new AIProviderError('DeepSeek returned an invalid response', {
      code: 'INVALID_AI_RESPONSE',
      status: 502
    });
  }

  const choice = data?.choices?.[0];
  const text = typeof choice?.message?.content === 'string'
    ? choice.message.content.trim()
    : '';
  const usage = data?.usage || {};
  const attemptUsage = {
    promptTokenCount: safeInteger(usage.prompt_tokens),
    candidatesTokenCount: safeInteger(usage.completion_tokens),
    totalTokenCount: safeInteger(usage.total_tokens),
    cachedContentTokenCount: safeInteger(usage.prompt_cache_hit_tokens) || 0,
    thoughtsTokenCount: safeInteger(usage.completion_tokens_details?.reasoning_tokens) || 0
  };
  // The empty attempt still ran and was billed (issue #260).
  const usageMetadata = addUsageMetadata(priorUsage, attemptUsage);
  if (!text) {
    // DeepSeek documents rare empty JSON-mode responses and recommends retrying.
    // Reuse at most one of the bounded retry attempts for that condition.
    if (maxRetries > 0) {
      return generateDeepSeekContent(request, {
        apiKey,
        baseUrl,
        fetchImpl,
        maxRetries: 0,
        reasoningEffort,
        thinkingEnabled,
        signal,
        sleepImpl,
        priorUsage: usageMetadata
      });
    }
    throw new AIProviderError('DeepSeek returned an empty response', {
      code: 'INVALID_AI_RESPONSE',
      status: 502,
      usageMetadata
    });
  }

  const finishReason = String(choice.finish_reason || 'UNKNOWN').toUpperCase();

  return {
    text,
    modelVersion: typeof data.model === 'string' ? data.model : request.model,
    usageMetadata,
    candidates: [{ content: { parts: [{ text }] }, finishReason }]
  };
}

// ---------------------------------------------------------------------------
// OpenRouter fallback provider (OpenAI-compatible chat completions).
//
// Used by server.js as a failover when the primary DeepSeek account cannot
// serve requests (e.g. "Insufficient Balance", auth revoked). Free-tier models
// on OpenRouter are slugged with a `:free` suffix and configurable via
// OPENROUTER_FREE_MODEL.
// ---------------------------------------------------------------------------

export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_OPENROUTER_FREE_MODEL = 'deepseek/deepseek-chat-v3.1:free';

const TRANSIENT_OPENROUTER_STATUSES = new Set([429, 500, 502, 503]);

export function normalizeOpenRouterBaseUrl(value = DEFAULT_OPENROUTER_BASE_URL) {
  return String(value || DEFAULT_OPENROUTER_BASE_URL).trim().replace(/\/+$/, '');
}

export async function generateOpenRouterContent(request, {
  apiKey,
  baseUrl = DEFAULT_OPENROUTER_BASE_URL,
  model = DEFAULT_OPENROUTER_FREE_MODEL,
  fetchImpl = globalThis.fetch,
  maxRetries = 1,
  signal,
  sleepImpl = wait
} = {}) {
  if (!apiKey) {
    throw new AIProviderError('OPENROUTER_API_KEY is not configured', {
      code: 'AI_NOT_CONFIGURED',
      status: 503
    });
  }
  if (typeof fetchImpl !== 'function') {
    throw new AIProviderError('Fetch is unavailable for the OpenRouter provider', {
      code: 'AI_NOT_CONFIGURED',
      status: 503
    });
  }
  if (!model) {
    throw new AIProviderError('OPENROUTER_FREE_MODEL is not configured', {
      code: 'AI_NOT_CONFIGURED',
      status: 503
    });
  }

  const config = request.config || {};
  const prompt = typeof request.contents === 'string'
    ? request.contents
    : JSON.stringify(request.contents ?? '');
  const messages = [];
  if (config.systemInstruction) {
    messages.push({ role: 'system', content: String(config.systemInstruction) });
  }
  messages.push({ role: 'user', content: prompt });

  const body = {
    model,
    messages,
    stream: false
  };
  // Analysis reports parse strict JSON; lighter callers (stats narrative)
  // opt out because many free providers reject structured-output requests.
  if (config.jsonObjectMode !== false) {
    body.response_format = { type: 'json_object' };
  }
  const maxTokens = safeInteger(config.maxOutputTokens);
  if (maxTokens) body.max_tokens = maxTokens;
  if (Number.isFinite(config.temperature)) {
    body.temperature = Math.min(Math.max(config.temperature, 0), 2);
  }

  let response;
  let lastNetworkError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      response = await fetchImpl(`${normalizeOpenRouterBaseUrl(baseUrl)}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://bsod.windowsforum.com',
          'X-Title': 'BSOD Analyzer'
        },
        body: JSON.stringify(body),
        signal
      });
      lastNetworkError = null;
    } catch (error) {
      lastNetworkError = error;
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || attempt >= maxRetries) break;
      await sleepImpl(Math.min(250 * (2 ** attempt), 2_000), signal);
      continue;
    }

    if (response.ok) break;
    const delayMs = TRANSIENT_OPENROUTER_STATUSES.has(response.status) ? retryDelayMs(response, attempt, maxRetries) : null;
    if (delayMs === null) {
      const message = await readDeepSeekError(response); // same shape: {error:{message}} or text
      throw new AIProviderError(message, {
        code: response.status === 401 ? 'AI_AUTH_FAILED' : 'AI_UPSTREAM_ERROR',
        status: response.status,
        retryable: TRANSIENT_OPENROUTER_STATUSES.has(response.status)
      });
    }
    await sleepImpl(delayMs, signal);
  }

  if (lastNetworkError) {
    const timedOut = lastNetworkError?.name === 'AbortError' || lastNetworkError?.name === 'TimeoutError';
    throw new AIProviderError(timedOut ? 'OpenRouter request timed out' : 'OpenRouter request failed', {
      code: timedOut ? 'AI_TIMEOUT' : 'AI_UPSTREAM_ERROR',
      status: timedOut ? 504 : 502,
      retryable: true
    });
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new AIProviderError('OpenRouter returned an invalid response', {
      code: 'INVALID_AI_RESPONSE',
      status: 502
    });
  }
  if (data?.error) {
    throw new AIProviderError(data.error.message || 'OpenRouter request failed', {
      code: 'AI_UPSTREAM_ERROR',
      status: 502
    });
  }

  const choice = data?.choices?.[0];
  const text = typeof choice?.message?.content === 'string'
    ? choice.message.content.trim()
    : '';
  if (!text) {
    throw new AIProviderError('OpenRouter returned an empty response', {
      code: 'INVALID_AI_RESPONSE',
      status: 502
    });
  }

  const usage = data.usage || {};
  const finishReason = String(choice.finish_reason || 'UNKNOWN').toUpperCase();
  return {
    text,
    modelVersion: typeof data.model === 'string' ? data.model : model,
    usageMetadata: {
      promptTokenCount: safeInteger(usage.prompt_tokens),
      candidatesTokenCount: safeInteger(usage.completion_tokens),
      totalTokenCount: safeInteger(usage.total_tokens),
      cachedContentTokenCount: 0,
      thoughtsTokenCount: 0
    },
    candidates: [{ content: { parts: [{ text }] }, finishReason }]
  };
}

// ---------------------------------------------------------------------------
// OpenAI provider — used first each UTC day while the data-sharing incentive
// (complimentary token) quota for the free-eligible model group remains.
// Responses carry a `service_tier` field: incentive traffic surfaces a
// "data sharing ..." value there, which isOpenAIFreeTier() recognizes.
// Reasoning-model rules apply: max_completion_tokens (never max_tokens) and
// no temperature override.
// ---------------------------------------------------------------------------

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
// Reads an OpenAI-style chat-completions stream (`stream: true`,
// `stream_options.include_usage`) and rebuilds the object a non-streaming call
// returns, so the adapters' existing usage, tier and empty-answer handling
// applies unchanged. `onDelta` receives each piece of content as it arrives.
// The usage chunk (sent last, with no choices) is what quota settlement needs.
// Lines are parsed whole, so an event split across network reads is fine, and
// comment or `event:` lines are ignored.
const MAX_STREAM_BYTES = 2_000_000;

export async function readChatCompletionStream(response, { onDelta } = {}) {
  const reader = response.body?.getReader?.();
  if (!reader) throw new AIProviderError('The provider did not return a stream', { code: 'INVALID_AI_RESPONSE', status: 502 });
  const decoder = new TextDecoder();
  let buffer = '';
  let received = 0;
  let content = '';
  let model = null;
  let serviceTier = null;
  let usage = null;
  let finishReason = null;
  let sawDone = false;

  const handleLine = line => {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') { sawDone = true; return; }
    let chunk;
    try { chunk = JSON.parse(payload); } catch { return; }
    if (chunk?.error) {
      throw new AIProviderError(String(chunk.error.message || 'The provider reported an error mid-stream').slice(0, 300), { code: 'AI_UPSTREAM_ERROR', status: 502 });
    }
    if (typeof chunk?.model === 'string') model = chunk.model;
    if (typeof chunk?.service_tier === 'string') serviceTier = chunk.service_tier;
    if (chunk?.usage && typeof chunk.usage === 'object') usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    const piece = choice.delta?.content;
    if (typeof piece === 'string' && piece) {
      content += piece;
      onDelta?.(piece);
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value?.byteLength || 0;
    if (received > MAX_STREAM_BYTES) {
      try { await reader.cancel(); } catch { /* already closing */ }
      throw new AIProviderError('The provider stream was too large', { code: 'INVALID_AI_RESPONSE', status: 502 });
    }
    buffer += decoder.decode(value, { stream: true });
    for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
      handleLine(buffer.slice(0, newline).replace(/\r$/, ''));
      buffer = buffer.slice(newline + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) handleLine(buffer.replace(/\r$/, ''));

  return {
    model,
    service_tier: serviceTier,
    usage: usage || {},
    choices: [{ message: { content }, finish_reason: finishReason || (sawDone ? 'stop' : null) }]
  };
}

export const DEFAULT_OPENAI_FREE_MODEL = 'gpt-6-luna';
export const DEFAULT_EXPERIENTIAL_BASE_URL = 'https://api.experientiallabs.ai/v1';
export const DEFAULT_EXPERIENTIAL_MODEL = 'gpt-6-luna';

// OpenAI-compatible tokenizers start from UTF-8 bytes and merge them, so the
// byte length plus a fixed Chat Completions envelope is a conservative upper
// bound. This is deliberately separate from the char/4 display estimate: a
// quota reservation must never rely on friendly-text token density.
export function conservativeChatInputTokenReservation(systemInstruction, contents) {
  const system = String(systemInstruction || '');
  const prompt = typeof contents === 'string' ? contents : JSON.stringify(contents ?? '');
  return Math.max(1, Buffer.byteLength(system, 'utf8') + Buffer.byteLength(prompt, 'utf8') + 32);
}

const TRANSIENT_OPENAI_STATUSES = new Set([429, 500, 502, 503]);

export function isOpenAIFreeTier(tier) {
  // Verified live: complimentary traffic reports service_tier "incentivized-tier"
  // on the Usage API/chat responses ("data sharing incentive ..." is only the
  // dashboard label). Unknown/absent tiers are treated as billed.
  return typeof tier === 'string' && (/data.shar/i.test(tier) || /^incentivized/i.test(tier));
}

export async function generateOpenAIContent(request, {
  apiKey,
  baseUrl = DEFAULT_OPENAI_BASE_URL,
  model = DEFAULT_OPENAI_FREE_MODEL,
  fetchImpl = globalThis.fetch,
  maxRetries = 1,
  signal,
  sleepImpl = wait,
  // Streams the answer: each piece of content is passed here as it arrives.
  // Retries happen only before the stream starts.
  onDelta
} = {}) {
  if (!apiKey) {
    throw new AIProviderError('OPENAI_API_KEY is not configured', {
      code: 'AI_NOT_CONFIGURED',
      status: 503
    });
  }
  if (typeof fetchImpl !== 'function') {
    throw new AIProviderError('Fetch is unavailable for the OpenAI provider', {
      code: 'AI_NOT_CONFIGURED',
      status: 503
    });
  }

  const config = request.config || {};
  const prompt = typeof request.contents === 'string'
    ? request.contents
    : JSON.stringify(request.contents ?? '');
  const messages = [];
  if (config.systemInstruction) {
    messages.push({ role: 'system', content: String(config.systemInstruction) });
  }
  messages.push({ role: 'user', content: prompt });

  const streaming = typeof onDelta === 'function';
  const body = {
    model,
    messages,
    stream: streaming
  };
  if (streaming) body.stream_options = { include_usage: true };
  // Analysis reports parse strict JSON; lighter callers (stats narrative)
  // opt out because many free providers reject structured-output requests.
  if (config.jsonObjectMode !== false) {
    body.response_format = { type: 'json_object' };
  }
  const maxTokens = safeInteger(config.maxOutputTokens);
  if (maxTokens) body.max_completion_tokens = maxTokens;

  let response;
  let lastNetworkError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      response = await fetchImpl(`${String(baseUrl || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal
      });
      lastNetworkError = null;
    } catch (error) {
      lastNetworkError = error;
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || attempt >= maxRetries) break;
      await sleepImpl(Math.min(250 * (2 ** attempt), 2_000), signal);
      continue;
    }

    if (response.ok) break;

    // A 429 carrying insufficient_quota means the complimentary daily tokens
    // (or account balance) are gone — permanent for today, never retried.
    let errorPayload = null;
    if (response.status === 429 || response.status === 401 || response.status === 403) {
      try { errorPayload = await response.clone().json(); } catch { /* body not JSON */ }
    }
    const quotaType = errorPayload?.error?.type === 'insufficient_quota'
      || errorPayload?.error?.code === 'insufficient_quota';
    if (quotaType) {
      throw new AIProviderError(errorPayload?.error?.message || 'OpenAI quota exhausted', {
        code: 'AI_QUOTA_EXHAUSTED',
        status: response.status,
        retryable: false
      });
    }
    const delayMs = TRANSIENT_OPENAI_STATUSES.has(response.status) ? retryDelayMs(response, attempt, maxRetries) : null;
    if (delayMs === null) {
      const message = await readDeepSeekError(response); // same {error:{message}} shape
      throw new AIProviderError(message, {
        code: response.status === 401 || response.status === 403 ? 'AI_AUTH_FAILED' : 'AI_UPSTREAM_ERROR',
        status: response.status,
        retryable: TRANSIENT_OPENAI_STATUSES.has(response.status)
      });
    }
    await sleepImpl(delayMs, signal);
  }

  if (lastNetworkError) {
    const timedOut = lastNetworkError?.name === 'AbortError' || lastNetworkError?.name === 'TimeoutError';
    throw new AIProviderError(timedOut ? 'OpenAI request timed out' : 'OpenAI request failed', {
      code: timedOut ? 'AI_TIMEOUT' : 'AI_UPSTREAM_ERROR',
      status: timedOut ? 504 : 502,
      retryable: true
    });
  }

  let data;
  try {
    data = streaming ? await readChatCompletionStream(response, { onDelta }) : await response.json();
  } catch (error) {
    if (error instanceof AIProviderError) throw error;
    const aborted = error?.name === 'AbortError' || error?.name === 'TimeoutError';
    throw new AIProviderError(aborted ? 'OpenAI request timed out' : 'OpenAI returned an invalid response', {
      code: aborted ? 'AI_TIMEOUT' : 'INVALID_AI_RESPONSE',
      status: aborted ? 504 : 502,
      retryable: aborted
    });
  }
  if (data?.error) {
    throw new AIProviderError(data.error.message || 'OpenAI request failed', {
      code: 'AI_UPSTREAM_ERROR',
      status: 502
    });
  }

  const choice = data?.choices?.[0];
  const text = typeof choice?.message?.content === 'string'
    ? choice.message.content.trim()
    : '';
  const serviceTier = typeof data?.service_tier === 'string' ? data.service_tier : null;
  const usageMetadata = chatUsageMetadata(data?.usage || {});
  if (!text) {
    // The completion ran and was billed (e.g. reasoning used the whole output
    // budget): carry the tier and usage so the free-tier latch and tally see
    // it (issue #258).
    const error = new AIProviderError('OpenAI returned an empty response', {
      code: 'INVALID_AI_RESPONSE',
      status: 502,
      usageMetadata
    });
    error.serviceTier = serviceTier;
    throw error;
  }

  const finishReason = String(choice.finish_reason || 'UNKNOWN').toUpperCase();
  return {
    text,
    modelVersion: typeof data.model === 'string' ? data.model : model,
    serviceTier,
    usageMetadata,
    candidates: [{ content: { parts: [{ text }] }, finishReason }]
  };
}

// Experiential Labs is an OpenAI-compatible Chat Completions gateway. Keep
// this adapter separate from the OpenAI adapter so provider identity remains
// explicit in logs, quota accounting, and fallback decisions.
//
// Only an explicit quota or credit signal latches the route off (issue #138):
// a 402, or a 429 whose error code or message says so. Any other 429 is a
// short rate limit, retried after Retry-After and then reported as
// AI_RATE_LIMITED for a brief back-off.
const EXPERIENTIAL_QUOTA_SIGNAL = /quota|credit|insufficient|billing|exhaust|daily|hourly|per\s*(?:day|hour)|free[\s-]*tier/i;
const PRE_CONNECT_NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

export async function generateExperientialContent(request, {
  apiKey,
  baseUrl = DEFAULT_EXPERIENTIAL_BASE_URL,
  model = DEFAULT_EXPERIENTIAL_MODEL,
  fetchImpl = globalThis.fetch,
  maxRetries = 1,
  signal,
  sleepImpl = wait,
  // Streams the answer (OpenAI-style SSE, verified against the hosted API):
  // each piece of content is passed here as it arrives. Retries happen only
  // before the stream starts.
  onDelta
} = {}) {
  if (!apiKey) {
    throw new AIProviderError('EXPLABS_API_KEY is not configured', {
      code: 'AI_NOT_CONFIGURED',
      status: 503
    });
  }
  if (typeof fetchImpl !== 'function') {
    throw new AIProviderError('Fetch is unavailable for the Experiential provider', {
      code: 'AI_NOT_CONFIGURED',
      status: 503
    });
  }

  const config = request.config || {};
  const prompt = typeof request.contents === 'string'
    ? request.contents
    : JSON.stringify(request.contents ?? '');
  const messages = [];
  if (config.systemInstruction) {
    messages.push({ role: 'system', content: String(config.systemInstruction) });
  }
  messages.push({ role: 'user', content: prompt });

  const streaming = typeof onDelta === 'function';
  const body = { model, messages, stream: streaming };
  if (streaming) body.stream_options = { include_usage: true };
  if (config.jsonObjectMode !== false) {
    body.response_format = { type: 'json_object' };
  }
  const maxTokens = safeInteger(config.maxOutputTokens);
  if (maxTokens) body.max_completion_tokens = maxTokens;

  let response;
  let lastNetworkError;
  // A retried 5xx may have run on the provider (issue #260): its reported
  // usage is added to the result, and one without usage is counted so the
  // caller keeps that attempt's reservation estimate.
  let retriedUsage;
  let unmeteredAttempts = 0;
  // Every error goes through here (issue #273): it carries the usage of the
  // attempts that may have run, and is `notProcessed` only when no attempt
  // reached the provider. `finalRan` marks a failing attempt that may itself
  // have run without reporting usage.
  const fail = (message, { notProcessed = false, usageMetadata = retriedUsage, finalRan = false, ...options }) => {
    const priorRan = retriedUsage !== undefined || unmeteredAttempts > 0;
    const error = new AIProviderError(message, {
      ...options,
      notProcessed: notProcessed && !priorRan,
      usageMetadata
    });
    const unmetered = unmeteredAttempts + (finalRan ? 1 : 0);
    if (unmetered > 0) error.unmeteredAttempts = unmetered;
    return error;
  };
  const readFailedUsage = async failed => {
    try {
      const usage = (await failed.json())?.usage;
      return usage && typeof usage === 'object' ? chatUsageMetadata(usage) : null;
    } catch {
      return null;
    }
  };
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      response = await fetchImpl(`${String(baseUrl || DEFAULT_EXPERIENTIAL_BASE_URL).replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal
      });
      lastNetworkError = null;
    } catch (error) {
      lastNetworkError = error;
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || attempt >= maxRetries) break;
      await sleepImpl(Math.min(250 * (2 ** attempt), 2_000), signal);
      continue;
    }

    if (response.ok) break;
    if (response.status === 401 || response.status === 403 || response.status === 402 || response.status === 429) {
      let errorPayload = null;
      try { errorPayload = await response.clone().json(); } catch { /* bounded text below */ }
      const message = errorPayload?.error?.message || errorPayload?.message || `Experiential request failed with HTTP ${response.status}`;
      const errorText = `${errorPayload?.error?.code || ''} ${errorPayload?.error?.type || ''} ${message}`;
      if (response.status === 429 && !EXPERIENTIAL_QUOTA_SIGNAL.test(errorText)) {
        const delayMs = retryDelayMs(response, attempt, maxRetries);
        if (delayMs !== null) {
          await sleepImpl(delayMs, signal);
          continue;
        }
        throw fail(String(message).slice(0, 500), {
          code: 'AI_RATE_LIMITED',
          status: 429,
          retryable: true,
          notProcessed: true,
          retryAfterMs: retryAfterMsOf(response)
        });
      }
      const quota = response.status === 402 || response.status === 429 || /quota|credit|limit|exhaust/i.test(String(message));
      const dailyQuota = /daily|per\s*day|day(?:ly)?\s*(?:quota|limit|cap)/i.test(String(message));
      throw fail(String(message).slice(0, 500), {
        code: quota ? (dailyQuota ? 'AI_DAILY_QUOTA_EXHAUSTED' : 'AI_QUOTA_EXHAUSTED') : 'AI_AUTH_FAILED',
        status: response.status,
        retryable: false,
        notProcessed: true
      });
    }
    const serverError = [500, 502, 503, 504].includes(response.status);
    if (!serverError) {
      // A 4xx is a rejection before processing.
      throw fail(await readDeepSeekError(response), {
        code: 'AI_UPSTREAM_ERROR',
        status: response.status,
        retryable: false,
        notProcessed: response.status >= 400 && response.status < 500
      });
    }
    // A 5xx may come after processing: count its usage, or the attempt.
    const delayMs = retryDelayMs(response, attempt, maxRetries);
    const failedUsage = await readFailedUsage(delayMs === null ? response.clone() : response);
    if (failedUsage) retriedUsage = addUsageMetadata(retriedUsage, failedUsage);
    else unmeteredAttempts += 1;
    if (delayMs === null) {
      throw fail(await readDeepSeekError(response), {
        code: 'AI_UPSTREAM_ERROR',
        status: response.status,
        // Stopped only because the provider asked for a longer wait.
        retryable: attempt < maxRetries
      });
    }
    await sleepImpl(delayMs, signal);
  }

  if (lastNetworkError) {
    const timedOut = lastNetworkError?.name === 'AbortError' || lastNetworkError?.name === 'TimeoutError';
    // A timeout leaves the provider generating; only a connection that was
    // never established provably cost nothing.
    const preConnect = !timedOut && PRE_CONNECT_NETWORK_CODES.has(lastNetworkError?.cause?.code ?? lastNetworkError?.code);
    throw fail(timedOut ? 'Experiential request timed out' : 'Experiential request failed', {
      code: timedOut ? 'AI_TIMEOUT' : 'AI_UPSTREAM_ERROR',
      status: timedOut ? 504 : 502,
      retryable: true,
      notProcessed: preConnect,
      finalRan: !preConnect
    });
  }

  let data;
  try {
    data = streaming ? await readChatCompletionStream(response, { onDelta }) : await response.json();
  } catch (error) {
    // The stream broke after the provider began: it ran, so keep the reservation.
    const aborted = error?.name === 'AbortError' || error?.name === 'TimeoutError';
    throw fail(error instanceof AIProviderError ? error.message : aborted ? 'Experiential request timed out' : 'Experiential returned an invalid response', {
      code: error instanceof AIProviderError ? error.code : aborted ? 'AI_TIMEOUT' : 'INVALID_AI_RESPONSE',
      status: aborted ? 504 : 502,
      retryable: aborted,
      finalRan: true
    });
  }
  if (data?.error) {
    throw fail(data.error.message || 'Experiential request failed', {
      code: 'AI_UPSTREAM_ERROR',
      status: 502,
      finalRan: true
    });
  }

  const usageMetadata = addUsageMetadata(retriedUsage, chatUsageMetadata(data.usage || {}));
  const choice = data?.choices?.[0];
  const text = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
  if (!text) {
    // The model ran (e.g. reasoning used up the output budget): carry the
    // usage so the caller settles the reservation instead of releasing it.
    throw fail('Experiential returned an empty response', {
      code: 'INVALID_AI_RESPONSE',
      status: 502,
      usageMetadata
    });
  }

  const finishReason = String(choice.finish_reason || 'UNKNOWN').toUpperCase();
  const result = {
    text,
    modelVersion: typeof data.model === 'string' ? data.model : model,
    usageMetadata,
    candidates: [{ content: { parts: [{ text }] }, finishReason }]
  };
  if (unmeteredAttempts > 0) result.unmeteredAttempts = unmeteredAttempts;
  return result;
}
