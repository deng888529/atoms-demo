import fs from 'node:fs';
import path from 'node:path';

/** Minimal .env loader (KEY=value lines, # comments, optional quotes). Existing env vars win. */
export function loadEnvFile(file = '.env') {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

export function getConfig() {
  const baseUrl = (process.env.ANTHROPIC_BASE_URL || 'https://open.bigmodel.cn/api/anthropic').replace(/\/+$/, '');
  const apiKey = process.env.ANTHROPIC_API_KEY || '';
  const model = process.env.ATOMS_MODEL || 'glm-4-flash';
  const models = (process.env.ATOMS_MODELS || model)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const customHeaders = {};
  for (const line of (process.env.ANTHROPIC_CUSTOM_HEADERS || '').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) customHeaders[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const fallbackModels = (process.env.ATOMS_FALLBACK_MODELS ?? (baseUrl.includes('bigmodel.cn') ? 'glm-4.5-flash,glm-4-flash-250414,glm-4.7-flash' : ''))
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== model);
  return {
    baseUrl,
    apiKey,
    model,
    models: models.includes(model) ? models : [model, ...models],
    fallbackModels,
    customHeaders,
    port: Number(process.env.PORT || 3000),
    dataDir: process.env.ATOMS_DATA_DIR || path.resolve(process.cwd(), 'data'),
    maxIterations: Number(process.env.ATOMS_MAX_ITERATIONS || 18),
    llmTimeoutMs: Number(process.env.ATOMS_LLM_TIMEOUT_MS || 60_000),
    llmMaxAttempts: Number(process.env.ATOMS_LLM_MAX_ATTEMPTS || 4),
    turnTimeoutMs: Number(process.env.ATOMS_TURN_TIMEOUT_MS || 240_000),
    sandboxTimeoutMs: Number(process.env.ATOMS_SANDBOX_TIMEOUT_MS || 3000),
  };
}
