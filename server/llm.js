/**
 * Thin Anthropic Messages API client (fetch only, no SDK dependency).
 * Works with api.anthropic.com and any Anthropic-compatible proxy.
 */
export async function callModel({ config, system, messages, tools, maxTokens = 8192, signal }) {
  if (!config.apiKey) {
    throw new Error('ANTHROPIC_API_KEY is not configured. Copy .env.example to .env and fill it in.');
  }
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

  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
  } catch (err) {
    throw new Error(`Model request failed: ${err.message}`);
  }
  const text = await res.text();

  // The proxy may answer in SSE format even when stream=false; normalize to one JSON object.
  const payload = parseMaybeSse(text);
  if (!res.ok) {
    const msg = payload?.error?.message || payload?.message || text.slice(0, 300);
    throw new Error(`Model API error (HTTP ${res.status}): ${msg}`);
  }
  if (!payload || !Array.isArray(payload.content)) {
    throw new Error(`Unexpected model response: ${text.slice(0, 300)}`);
  }
  return payload;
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
