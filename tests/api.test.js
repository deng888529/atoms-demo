import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { openStore } from '../server/db.js';
import { createApp } from '../server/index.js';

let server, baseUrl, store, tmpDir;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atoms-test-'));
  store = openStore(path.join(tmpDir, 'test.db'));
  const config = { baseUrl: 'http://127.0.0.1:1', apiKey: '', model: 'test-model', customHeaders: {}, port: 0, dataDir: tmpDir, maxIterations: 3 };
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

test('health and project CRUD', async () => {
  const h = await j('GET', '/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.json.ok, true);
  assert.equal(h.json.llmConfigured, false);

  const created = await j('POST', '/api/projects', { name: '记账本' });
  assert.equal(created.status, 201);
  const id = created.json.data.id;

  const list = await j('GET', '/api/projects');
  assert.ok(list.json.data.some((p) => p.id === id));

  const renamed = await j('PATCH', `/api/projects/${id}`, { name: '我的记账本' });
  assert.equal(renamed.json.data.name, '我的记账本');

  const one = await j('GET', `/api/projects/${id}`);
  assert.equal(one.json.data.name, '我的记账本');
  assert.equal(one.json.data.agentRunning, false);
  assert.deepEqual(one.json.data.files, []);

  const del = await j('DELETE', `/api/projects/${id}`);
  assert.equal(del.status, 200);
  const gone = await j('GET', `/api/projects/${id}`);
  assert.equal(gone.status, 404);
});

test('chat without API key returns a clear 503', async () => {
  const p = (await j('POST', '/api/projects', {})).json.data;
  const res = await j('POST', `/api/projects/${p.id}/chat`, { message: '做一个待办清单' });
  assert.equal(res.status, 503);
  assert.match(res.json.error, /ANTHROPIC_API_KEY/);
});

test('preview serves files, injects SDK, handles SPA fallback and traversal', async () => {
  const p = (await j('POST', '/api/projects', {})).json.data;
  store.writeFile(p.id, 'index.html', '<!doctype html><html><head><title>T</title><link rel="stylesheet" href="/styles.css"></head><body><h1 class="app">Hi</h1><script src="/app.js"></script></body></html>');
  store.writeFile(p.id, 'styles.css', 'h1{color:red}');
  store.writeFile(p.id, 'app.js', 'document.querySelector("h1").textContent = "Loaded";');

  const index = await fetch(`${baseUrl}/preview/${p.id}/`);
  assert.equal(index.status, 200);
  const html = await index.text();
  assert.match(html, /data-atoms-sdk/);
  assert.match(html, new RegExp(`/api/app/${p.id}/data`));
  assert.match(html, /href="\.\/styles\.css"/);
  assert.match(html, /src="\.\/app\.js"/);

  const css = await fetch(`${baseUrl}/preview/${p.id}/styles.css`);
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(await css.text(), 'h1{color:red}');

  const js = await fetch(`${baseUrl}/preview/${p.id}/app.js`);
  assert.match(js.headers.get('content-type'), /javascript/);

  // unknown non-file path falls back to index.html (SPA)
  const fb = await fetch(`${baseUrl}/preview/${p.id}/settings`);
  assert.equal(fb.status, 200);
  assert.match(await fb.text(), /data-atoms-sdk/);

  // traversal
  const trav = await fetch(`${baseUrl}/preview/${p.id}/..%2f..%2fetc%2fpasswd`);
  assert.equal(trav.status, 400);

  // empty project shows friendly empty state
  const empty = (await j('POST', '/api/projects', {})).json.data;
  const e = await fetch(`${baseUrl}/preview/${empty.id}/`);
  assert.equal(e.status, 404);
  assert.match(await e.text(), /等待你的第一个想法/);
});

test('generated app data API: full CRUD + validation + isolation', async () => {
  const a = (await j('POST', '/api/projects', { name: 'A' })).json.data;
  const b = (await j('POST', '/api/projects', { name: 'B' })).json.data;

  const c1 = await j('POST', `/api/app/${a.id}/data/todos`, { title: '写代码', done: false });
  assert.equal(c1.status, 201);
  const id = c1.json.data.id;
  assert.equal(c1.json.data.title, '写代码');
  assert.ok(id.startsWith('r_'));

  const c2 = await j('POST', `/api/app/${a.id}/data/todos`, { title: '喝咖啡', done: false });
  await j('POST', `/api/app/${b.id}/data/todos`, { title: '其他项目' });

  const list = await j('GET', `/api/app/${a.id}/data/todos`);
  assert.equal(list.json.data.length, 2);
  assert.equal(list.json.data[0].title, '喝咖啡');

  const one = await j('GET', `/api/app/${a.id}/data/todos/${id}`);
  assert.equal(one.json.data.title, '写代码');

  const patch = await j('PATCH', `/api/app/${a.id}/data/todos/${id}`, { done: true });
  assert.equal(patch.json.data.done, true);
  assert.equal(patch.json.data.title, '写代码');

  // invalid collection name and non-object body
  assert.equal((await j('GET', `/api/app/${a.id}/data/bad.name`)).status, 400);
  assert.equal((await j('POST', `/api/app/${a.id}/data/todos`, [1, 2])).status, 400);

  // host UI data explorer endpoint sees the same data
  const proj = await j('GET', `/api/projects/${a.id}`);
  assert.deepEqual(proj.json.data.collections, [{ collection: 'todos', count: 2 }]);
  const hostList = await j('GET', `/api/projects/${a.id}/data/todos`);
  assert.equal(hostList.json.data.length, 2);
  const hostDel = await j('DELETE', `/api/projects/${a.id}/data/todos/${c2.json.data.id}`);
  assert.equal(hostDel.status, 200);
  assert.equal((await j('GET', `/api/app/${a.id}/data/todos`)).json.data.length, 1);

  // record from project A is invisible through project B
  assert.equal((await j('GET', `/api/app/${b.id}/data/todos/${id}`)).status, 404);
  assert.equal((await j('DELETE', `/api/app/${b.id}/data/todos/${id}`)).status, 404);
});

test('snapshots: create, list, restore via API', async () => {
  const p = (await j('POST', '/api/projects', {})).json.data;
  store.writeFile(p.id, 'index.html', '<h1>v1</h1>');
  const snap = await j('POST', `/api/projects/${p.id}/snapshots`, { label: 'v1 存档' });
  assert.equal(snap.status, 201);
  store.writeFile(p.id, 'index.html', '<h1>v2</h1>');

  const list = await j('GET', `/api/projects/${p.id}/snapshots`);
  assert.equal(list.json.data.length, 1);

  const restore = await j('POST', `/api/projects/${p.id}/snapshots/${snap.json.data.id}/restore`);
  assert.equal(restore.json.data.restored, 1);
  assert.equal(store.getFile(p.id, 'index.html').content, '<h1>v1</h1>');

  assert.equal((await j('POST', `/api/projects/${p.id}/snapshots/99999/restore`)).status, 404);
});

test('static host UI files are served', async () => {
  const index = await fetch(`${baseUrl}/`);
  assert.equal(index.status, 200);
  const html = await index.text();
  assert.match(html, /Atoms · AI 应用构建器/);
  assert.equal((await fetch(`${baseUrl}/styles.css`)).headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal((await fetch(`${baseUrl}/app.js`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/nope.html`)).status, 404);
});
