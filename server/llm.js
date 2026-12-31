/**
 * Thin Anthropic Messages API client (fetch only, no SDK dependency).
 * Works with api.anthropic.com and any Anthropic-compatible proxy.
 *
 * Includes retry with exponential backoff (honouring Retry-After) for rate limits (429),
 * 5xx and network/timeout errors, plus per-attempt timeouts.
 */

export class ModelError extends Error {
  constructor(message, { code = 'unknown', status = 0, retryable = false, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'ModelError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Turn a model error into a short, user-facing Chinese message. */
export function friendlyModelError(err) {
  const code = err?.code || 'unknown';
  if (code === 'rate_limit') return '模型服务限流（免费模型有频率限制），已自动重试仍失败，请稍后重试';
  if (code === 'model_unavailable' || code === 'server') return '模型服务暂时不可用（免费模型高峰期限流），已自动重试并尝试备用模型仍失败，请稍后重试';
  if (code === 'timeout') return '模型响应超时，已自动重试仍失败，请稍后重试';
  if (code === 'auth') return '模型 API Key 无效或无权限，请检查 ANTHROPIC_API_KEY';
  if (code === 'network') return '无法连接模型服务，请检查网络后重试';
  if (code === 'empty_response' || code === 'no_files') return '模型没有调用工具生成文件（免费模型偶发不稳定），已尝试备用模型仍失败，请再试一次';
  if (code === 'aborted') return '已停止生成';
  return err?.message || '模型调用失败';
}

function parseRetryAfter(value) {
  if (!value) return 0;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ModelError('aborted', { code: 'aborted' }));
    const onAbort = () => {
      clearTimeout(t);
      reject(new ModelError('aborted', { code: 'aborted' }));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function callOnce({ config, system, messages, tools, maxTokens, signal, timeoutMs }) {
  const url = `${config.baseUrl}/v1/messages`;
  const headers = {
    'content-type': 'application/json',
    'x-api-key': config.apiKey,
    'anthropic-version': '2023-06-01',
    ...config.customHeaders,
  };
  const body = {
    model: config.model,
    max_tokens: maxTokens,
    system,
    messages,
    ...(tools && tools.length ? { tools } : {}),
  };

  const attemptSignal = timeoutMs > 0
    ? (signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs))
    : signal;

  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: attemptSignal });
  } catch (err) {
    if (signal?.aborted) throw new ModelError('aborted', { code: 'aborted' });
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new ModelError(`Model request timed out after ${timeoutMs}ms`, { code: 'timeout', retryable: true });
    }
    throw new ModelError(`Model request failed: ${err.message}`, { code: 'network', retryable: true });
  }
  const text = await res.text();

  // The proxy may answer in SSE format even when stream=false; normalize to one JSON object.
  const payload = parseMaybeSse(text);
  if (!res.ok) {
    const msg = payload?.error?.message || payload?.message || text.slice(0, 300);
    const status = res.status;
    const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
    if (status === 429) throw new ModelError(`Model API error (HTTP 429): ${msg}`, { code: 'rate_limit', status, retryable: true, retryAfterMs });
    if (status === 401 || status === 403) throw new ModelError(`Model API error (HTTP ${status}): ${msg}`, { code: 'auth', status, retryable: false });
    if (status >= 500 || status === 408) throw new ModelError(`Model API error (HTTP ${status}): ${msg}`, { code: 'server', status, retryable: true, retryAfterMs });
    // Some gateways report an overloaded/retired model as a 400 "Unsupported model" — retry and fall back.
    if (/unsupported model|model .*not (found|exist|supported)|overloaded/i.test(msg)) {
      throw new ModelError(`Model API error (HTTP ${status}): ${msg}`, { code: 'model_unavailable', status, retryable: true });
    }
    throw new ModelError(`Model API error (HTTP ${status}): ${msg}`, { code: 'bad_request', status, retryable: false });
  }
  if (!payload || !Array.isArray(payload.content)) {
    throw new ModelError(`Unexpected model response: ${text.slice(0, 300)}`, { code: 'bad_response', retryable: true });
  }
  return payload;
}

export async function callModel({
  config,
  system,
  messages,
  tools,
  maxTokens = 8192,
  signal,
  timeoutMs = config.llmTimeoutMs || 60_000,
  maxAttempts = config.llmMaxAttempts || 4,
  onRetry = null,
  sleep = sleepAbortable,
}) {
  if (!config.apiKey) {
    throw new ModelError('ANTHROPIC_API_KEY is not configured. Copy .env.example to .env and fill it in.', { code: 'auth' });
  }
  const baseDelayMs = config.llmRetryBaseMs ?? 1500;
  const maxDelayMs = config.llmRetryMaxMs ?? 10_000;
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await callOnce({ config, system, messages, tools, maxTokens, signal, timeoutMs });
    } catch (err) {
      lastErr = err;
      if (signal?.aborted || !err.retryable || attempt >= maxAttempts) throw err;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = Math.min(maxDelayMs, Math.max(err.retryAfterMs || 0, backoff));
      onRetry?.({ attempt, maxAttempts, delayMs, code: err.code, status: err.status, message: err.message });
      await sleep(delayMs, signal);
    }
  }
  throw lastErr;
}

function parseMaybeSse(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  // SSE fallback: accumulate content blocks from events.
  let message = null;
  const blocks = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let ev;
    try {
      ev = JSON.parse(data);
    } catch {
      continue;
    }
    if (ev.type === 'message_start') message = ev.message;
    else if (ev.type === 'content_block_start') blocks[ev.index] = { ...ev.content_block };
    else if (ev.type === 'content_block_delta') {
      const b = blocks[ev.index];
      if (b && ev.delta?.type === 'text_delta') b.text = (b.text || '') + ev.delta.text;
      if (b && ev.delta?.type === 'input_json_delta') b._json = (b._json || '') + ev.delta.partial_json;
    } else if (ev.type === 'content_block_stop') {
      const b = blocks[ev.index];
      if (b && b.type === 'tool_use' && b._json) {
        try {
          b.input = JSON.parse(b._json);
        } catch {
          b.input = {};
        }
        delete b._json;
      }
    } else if (ev.type === 'message_delta') {
      if (message) message.stop_reason = ev.delta?.stop_reason ?? message.stop_reason;
    }
  }
  if (!message) return null;
  return { ...message, content: blocks.filter(Boolean) };
}
