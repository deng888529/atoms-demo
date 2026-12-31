import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { callModel, ModelError } from '../server/llm.js';
import { runAgentTurn } from '../server/agent.js';
import { openStore } from '../server/db.js';

let mock, mockUrl, tmpDir, store;
const calls = [];

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atoms-llm-test-'));
  store = openStore(path.join(tmpDir, 'test.db'));
  mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      calls.push(body);
      const reply = (status, obj, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(obj));
      };
      if (body.model === 'rate-limited') {
        return reply(429, { error: { message: 'too many requests' } }, { 'retry-after': '0' });
      }
      if (body.model === 'flaky') {
        const n = calls.filter((c) => c.model === 'flaky').length;
        if (n <= 2) return reply(429, { error: { message: 'rate limited' } }, { 'retry-after': '0' });
        return reply(200, { content: [{ type: 'text', text: 'recovered' }], usage: { input_tokens: 1, output_tokens: 2 }, stop_reason: 'end_turn' });
      }
      if (body.model === 'unauthorized') return reply(401, { error: { message: 'bad key' } });
      if (body.model === 'primary-free') {
        // first call writes files, but only after being rate limited; simulate persistent 429 for primary
        return reply(429, { error: { message: 'quota' } }, { 'retry-after': '0' });
      }
      if (body.model === 'lazy-free') {
        // behaves like glm-4-flash: calls set_project_name, then answers with text only;
        // only writes files after an explicit nudge message.
        const msgs = body.messages || [];
        const nudge = JSON.stringify(msgs[msgs.length - 1] || {}).includes('write_files 工具');
        if (nudge) {
          return reply(200, {
            content: [{ type: 'tool_use', id: 'tu2', name: 'write_files', input: { files: [{ path: 'index.html', content: '<!doctype html><html><body>nudged</body></html>' }] } }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 1, output_tokens: 1 },
          });
        }
        const hasToolResult = JSON.stringify(msgs).includes('tool_result');
        if (!hasToolResult) {
          return reply(200, { content: [{ type: 'tool_use', id: 'tu1', name: 'set_project_name', input: { name: '懒模型' } }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } });
        }
        return reply(200, { content: [{ type: 'text', text: '已完成，请查看。' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
      }
      if (body.model === 'backup-free') {
        const hasToolResult = JSON.stringify(body.messages).includes('tool_result');
        if (!hasToolResult) {
          return reply(200, {
            content: [{ type: 'tool_use', id: 'tu1', name: 'write_files', input: { files: [{ path: 'index.html', content: '<!doctype html><html><body>ok</body></html>' }] } }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 1, output_tokens: 1 },
          });
        }
        return reply(200, { content: [{ type: 'text', text: '已生成 index.html' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
      }
      return reply(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  mockUrl = `http://127.0.0.1:${mock.address().port}`;
});

after(async () => {
  await new Promise((r) => mock.close(r));
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const baseConfig = () => ({
  baseUrl: mockUrl,
  apiKey: 'test-key',
  model: 'flaky',
  customHeaders: {},
  llmRetryBaseMs: 5,
  llmRetryMaxMs: 20,
  llmMaxAttempts: 4,
  llmTimeoutMs: 5000,
});

test('callModel retries on 429 and succeeds', async () => {
  calls.length = 0;
  const retries = [];
  const res = await callModel({
    config: baseConfig(),
    system: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    onRetry: (info) => retries.push(info),
  });
  assert.equal(res.content[0].text, 'recovered');
  assert.equal(calls.filter((c) => c.model === 'flaky').length, 3);
  assert.equal(retries.length, 2);
  assert.equal(retries[0].code, 'rate_limit');
  assert.equal(retries[0].attempt, 1);
});

test('callModel gives up after maxAttempts with a rate_limit error', async () => {
  calls.length = 0;
  const config = { ...baseConfig(), model: 'rate-limited', llmMaxAttempts: 2 };
  await assert.rejects(
    () => callModel({ config, system: 's', messages: [{ role: 'user', content: 'hi' }] }),
    (err) => err instanceof ModelError && err.code === 'rate_limit' && err.retryable === true
  );
  assert.equal(calls.filter((c) => c.model === 'rate-limited').length, 2);
});

test('callModel does not retry auth errors', async () => {
  calls.length = 0;
  const config = { ...baseConfig(), model: 'unauthorized', llmMaxAttempts: 3 };
  await assert.rejects(
    () => callModel({ config, system: 's', messages: [{ role: 'user', content: 'hi' }] }),
    (err) => err instanceof ModelError && err.code === 'auth'
  );
  assert.equal(calls.filter((c) => c.model === 'unauthorized').length, 1);
});

test('agent falls back to a backup model on persistent rate limit and still writes files', async () => {
  calls.length = 0;
  const events = [];
  const p = store.createProject('降级测试');
  const config = {
    ...baseConfig(),
    model: 'primary-free',
    fallbackModels: ['backup-free'],
    maxIterations: 4,
    turnTimeoutMs: 30_000,
  };
  const result = await runAgentTurn({
    store,
    config,
    projectId: p.id,
    userMessage: '做一个页面',
    emit: (e) => events.push(e),
  });
  assert.equal(result.model, 'backup-free');
  assert.match(result.text, /已生成/);
  assert.equal(store.getFile(p.id, 'index.html')?.content.includes('ok'), true);
  assert.ok(events.some((e) => e.type === 'model_fallback' && e.from === 'primary-free' && e.to === 'backup-free'));
  assert.ok(events.some((e) => e.type === 'retry' && e.code === 'rate_limit'));
});

test('agent nudges the same model when it replies without writing files', async () => {
  calls.length = 0;
  const p = store.createProject('提醒测试');
  const config = { ...baseConfig(), model: 'lazy-free', fallbackModels: [], maxIterations: 4, turnTimeoutMs: 30_000 };
  const result = await runAgentTurn({ store, config, projectId: p.id, userMessage: '做一个页面' });
  assert.equal(result.model, 'lazy-free');
  assert.equal(store.getFile(p.id, 'index.html')?.content.includes('nudged'), true);
  assert.equal(calls.filter((c) => c.model === 'lazy-free').length, 4);
});
