import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { openStore } from '../server/db.js';
import { createApp } from '../server/index.js';
import { runSandbox, runProjectHandler } from '../server/sandbox.js';

let server, baseUrl, store, tmpDir;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atoms-sandbox-test-'));
  store = openStore(path.join(tmpDir, 'test.db'));
  const config = { baseUrl: 'http://127.0.0.1:1', apiKey: '', model: 'test-model', customHeaders: {}, port: 0, dataDir: tmpDir, maxIterations: 3, sandboxTimeoutMs: 1500 };
  server = createApp({ config, store });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function j(method, url, body) {
  const res = await fetch(baseUrl + url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

const HANDLER = `
async function handle(req, env) {
  if (req.action === 'add') {
    const rec = await env.data.create('todos', { title: req.payload.title, done: false });
    env.log('created', rec.id);
    return { id: rec.id, total: (await env.data.list('todos')).length };
  }
  if (req.action === 'list') return await env.data.list('todos');
  if (req.action === 'boom') throw new Error('handler exploded');
  return { ok: true };
}`;

test('sandbox runs generated server.js with env.data and persists mutations', async () => {
  const p = store.createProject('沙箱测试');
  store.writeFile(p.id, 'server.js', HANDLER);

  const r1 = await j('POST', `/api/app/${p.id}/backend/add`, { title: '写周报' });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.data.total, 1);
  assert.ok(r1.json.data.id);
  assert.equal(r1.json.meta.logs[0].message.startsWith('created '), true);

  // persisted in the project data store
  const rows = store.dataList(p.id, 'todos');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, '写周报');

  const r2 = await j('POST', `/api/app/${p.id}/backend/list`, null);
  assert.equal(r2.status, 200);
  assert.equal(r2.json.data.length, 1);

  // host UI sandbox runner endpoint returns the same result envelope
  const r3 = await j('POST', `/api/projects/${p.id}/sandbox/run`, { action: 'boom', payload: {} });
  assert.equal(r3.status, 200);
  assert.equal(r3.json.data.ok, false);
  assert.match(r3.json.data.error, /handler exploded/);
  assert.ok(r3.json.data.durationMs >= 0);
});

test('sandbox blocks process / require / eval / fetch and enforces timeout', async () => {
  const probe = `
async function handle(req, env) {
  const out = {};
  out.process = typeof process;
  out.require = typeof require;
  out.fetch = typeof fetch;
  try { eval('1+1'); out.eval = 'allowed'; } catch (e) { out.eval = 'blocked'; }
  return out;
}`;
  const res = await runSandbox({ code: probe });
  assert.equal(res.ok, true);
  assert.deepEqual(res.result, { process: 'undefined', require: 'undefined', fetch: 'undefined', eval: 'blocked' });

  const loop = await runSandbox({ code: 'async function handle() { while (true) {} }', timeoutMs: 600 });
  assert.equal(loop.ok, false);
  assert.equal(loop.timeout, true);

  const missing = await runSandbox({ code: 'const x = 1;' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /handle/);
});

test('sandbox endpoints handle missing handler and unknown project', async () => {
  const p = store.createProject('无后端');
  const noHandler = await j('POST', `/api/app/${p.id}/backend/anything`, {});
  assert.equal(noHandler.status, 404);
  assert.match(noHandler.json.error, /server\.js/);

  const runNo = await j('POST', `/api/projects/${p.id}/sandbox/run`, { action: 'x' });
  assert.equal(runNo.status, 400);

  const unknown = await j('POST', '/api/app/p_missing/backend/x', {});
  assert.equal(unknown.status, 404);

  const direct = await runProjectHandler({ store, projectId: p.id, action: 'x' });
  assert.equal(direct.noHandler, true);
});

test('sandbox exposes atomsData / window.atomsData aliases of env.data', async () => {
  const code = `
const local = window.atomsData;
async function handle(req, env) {
  await local.create('notes', { text: 'alias' });
  return { viaEnv: (await env.data.list('notes')).length };
}`;
  const p = store.createProject('别名');
  store.writeFile(p.id, 'server.js', code);
  const r = await j('POST', `/api/app/${p.id}/backend/x`, {});
  assert.equal(r.status, 200);
  assert.equal(r.json.data.viaEnv, 1);
  assert.equal(store.dataList(p.id, 'notes').length, 1);
});

test('preview SDK exposes atomsBackend.call', async () => {
  const p = store.createProject('SDK');
  store.writeFile(p.id, 'server.js', HANDLER);
  store.writeFile(p.id, 'index.html', '<!doctype html><html><head></head><body>hi</body></html>');
  const html = await fetch(`${baseUrl}/preview/${p.id}/`).then((r) => r.text());
  assert.match(html, /window\.atomsBackend/);
  assert.match(html, /call: function \(action, payload\)/);
  assert.match(html, new RegExp(`/api/app/${p.id}/backend`));
});
