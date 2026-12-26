import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { openStore } from '../server/db.js';
import { createApp } from '../server/index.js';

let server, baseUrl, store, tmpDir;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atoms-test-pub-'));
  store = openStore(path.join(tmpDir, 'test.db'));
  const config = {
    baseUrl: 'http://127.0.0.1:1',
    apiKey: '',
    model: 'model-a',
    models: ['model-a', 'model-b'],
    customHeaders: {},
    port: 0,
    dataDir: tmpDir,
    maxIterations: 3,
  };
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

test('publish → public URL → update → unpublish, with view stats', async () => {
  const p = (await j('POST', '/api/projects', { name: 'P' })).json.data;

  // nothing to publish yet
  assert.equal((await j('POST', `/api/projects/${p.id}/publish`)).status, 400);

  store.writeFile(p.id, 'index.html', '<!doctype html><html><head><title>V1</title></head><body><h1>v1</h1><script src="/app.js"></script></body></html>');
  store.writeFile(p.id, 'app.js', 'window.__v = 1;');

  const pub = await j('POST', `/api/projects/${p.id}/publish`);
  assert.equal(pub.status, 200);
  assert.match(pub.json.data.slug, /^[a-z0-9]{8}$/);
  assert.equal(pub.json.data.url, `/s/${pub.json.data.slug}/`);
  const slug = pub.json.data.slug;

  // public page serves the published snapshot with SDK injected
  const page = await fetch(`${baseUrl}/s/${slug}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<h1>v1<\/h1>/);
  assert.match(html, /data-atoms-sdk/);
  assert.match(html, /src="\.\/app\.js"/);
  const setCookie = page.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('atoms_vid='));
  const visitorCookie = setCookie.split(';')[0]; // atoms_vid=...

  const js = await fetch(`${baseUrl}/s/${slug}/app.js`, { headers: { cookie: visitorCookie } });
  assert.equal(await js.text(), 'window.__v = 1;');

  // editing the project does NOT change the public page until Update (publish again)
  store.writeFile(p.id, 'index.html', '<!doctype html><html><head><title>V2</title></head><body><h1>v2</h1></body></html>');
  const before = await (await fetch(`${baseUrl}/s/${slug}/`, { headers: { cookie: visitorCookie } })).text();
  assert.match(before, /<h1>v1<\/h1>/);

  const updated = await j('POST', `/api/projects/${p.id}/publish`);
  assert.equal(updated.json.data.slug, slug); // stable URL
  const afterUpdate = await (await fetch(`${baseUrl}/s/${slug}/`, { headers: { cookie: visitorCookie } })).text();
  assert.match(afterUpdate, /<h1>v2<\/h1>/);

  // stats: 3 views, 1 unique visitor when cookie is reused; 2 when a new visitor arrives
  const stats1 = await j('GET', `/api/projects/${p.id}`);
  assert.equal(stats1.json.data.publication.views, 3);
  assert.equal(stats1.json.data.publication.uniqueVisitors, 1);
  const page2 = await fetch(`${baseUrl}/s/${slug}/`);
  await page2.text();
  const stats2 = await j('GET', `/api/projects/${p.id}`);
  assert.equal(stats2.json.data.publication.views, 4);
  assert.equal(stats2.json.data.publication.uniqueVisitors, 2);

  // unknown slug → 404
  assert.equal((await fetch(`${baseUrl}/s/nosuchslug/`)).status, 404);

  // unpublish removes the public page
  const un = await j('POST', `/api/projects/${p.id}/unpublish`);
  assert.equal(un.json.data.unpublished, true);
  assert.equal((await fetch(`${baseUrl}/s/${slug}/`)).status, 404);
  assert.equal((await j('GET', `/api/projects/${p.id}`)).json.data.publication, null);
});

test('attachments upload, list, delete, and chat message validation', async () => {
  const p = (await j('POST', '/api/projects', { name: 'A' })).json.data;

  assert.equal((await j('POST', `/api/projects/${p.id}/attachments`, { name: '', data: 'x' })).status, 400);
  assert.equal((await j('POST', `/api/projects/${p.id}/attachments`, { name: 'a.txt' })).status, 400);

  const created = await j('POST', `/api/projects/${p.id}/attachments`, { name: 'spec.md', mime: 'text/markdown', data: '# 需求\n做一个记账本' });
  assert.equal(created.status, 201);
  const aid = created.json.data.id;
  assert.equal(created.json.data.size, Buffer.byteLength('# 需求\n做一个记账本'));

  const list = await j('GET', `/api/projects/${p.id}/attachments`);
  assert.equal(list.json.data.length, 1);
  assert.equal(list.json.data[0].name, 'spec.md');
  assert.equal(list.json.data[0].data, undefined); // list omits content

  // chat without API key still returns 503 before touching the model
  const chat = await j('POST', `/api/projects/${p.id}/chat`, { message: '按附件实现', attachments: [aid], model: 'model-b' });
  assert.equal(chat.status, 503);

  const del = await j('DELETE', `/api/projects/${p.id}/attachments/${aid}`);
  assert.equal(del.json.data.deleted, true);
  assert.equal((await j('GET', `/api/projects/${p.id}/attachments`)).json.data.length, 0);
});

test('health exposes configurable model list and project model can be stored', async () => {
  const h = await j('GET', '/api/health');
  assert.deepEqual(h.json.models, ['model-a', 'model-b']);
  const p = (await j('POST', '/api/projects', {})).json.data;
  assert.equal(store.setProjectModel(p.id, 'model-b'), true);
  assert.equal(store.getProject(p.id).model, 'model-b');

  // PATCH /api/projects/:id accepts model, rejects unknown models
  const ok = await j('PATCH', `/api/projects/${p.id}`, { model: 'model-a' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.data.model, 'model-a');
  assert.equal((await j('PATCH', `/api/projects/${p.id}`, { model: 'nope' })).status, 400);
  assert.equal((await j('PATCH', `/api/projects/${p.id}`, {})).status, 400);

  // preview SDK reports runtime errors, unhandled rejections and console.error to the host
  store.writeFile(p.id, 'index.html', '<!doctype html><html><head></head><body><h1>x</h1></body></html>');
  const preview = await (await fetch(`${baseUrl}/preview/${p.id}/`)).text();
  assert.match(preview, /atoms:preview-error/);
  assert.match(preview, /atoms:preview-console/);
  assert.match(preview, /unhandledrejection/);
});
