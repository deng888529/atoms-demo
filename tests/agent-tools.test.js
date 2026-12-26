import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/db.js';
import { executeTool } from '../server/agent.js';
import { injectSdk, fixAbsoluteUrls } from '../server/preview.js';

test('write_files / read_file / edit_file / delete_file work through tools', () => {
  const store = openStore(':memory:');
  const p = store.createProject('T');

  const w = executeTool(store, p.id, 'write_files', {
    files: [
      { path: 'index.html', content: '<html><head></head><body><h1>Hi</h1><script src="/app.js"></script></body></html>' },
      { path: './app.js', content: 'const a = 1;\nconst b = 1;\n' },
    ],
  });
  assert.equal(w.ok, true);
  assert.deepEqual(w.result.written.map((f) => f.path), ['index.html', 'app.js']);
  assert.equal(w.event.type, 'files_written');

  const r = executeTool(store, p.id, 'read_file', { path: 'index.html' });
  assert.equal(r.ok, true);
  assert.match(r.result.content, /<h1>Hi<\/h1>/);

  // non-unique old_string must be rejected with a helpful error
  const dup = executeTool(store, p.id, 'edit_file', { path: 'app.js', old_string: 'const a = 1;', new_string: 'x' });
  assert.equal(dup.ok, true); // unique actually — a vs b differ
  const bad = executeTool(store, p.id, 'edit_file', { path: 'app.js', old_string: 'NOT THERE', new_string: 'x' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not found/);

  // traversal must fail
  const trav = executeTool(store, p.id, 'write_files', { files: [{ path: '../evil.js', content: 'x' }] });
  assert.equal(trav.ok, false);

  const rename = executeTool(store, p.id, 'set_project_name', { name: '待办清单' });
  assert.equal(rename.ok, true);
  assert.equal(store.getProject(p.id).name, '待办清单');

  const list = executeTool(store, p.id, 'list_files', {});
  assert.equal(list.ok, true);
  assert.equal(list.result.files.length, 2);

  const del = executeTool(store, p.id, 'delete_file', { path: 'app.js' });
  assert.equal(del.ok, true);
  assert.equal(store.listFiles(p.id).length, 1);
  store.close();
});

test('edit_file requires a single match', () => {
  const store = openStore(':memory:');
  const p = store.createProject('T');
  executeTool(store, p.id, 'write_files', { files: [{ path: 'a.js', content: 'x();\nx();' }] });
  const res = executeTool(store, p.id, 'edit_file', { path: 'a.js', old_string: 'x();', new_string: 'y();' });
  assert.equal(res.ok, false);
  assert.match(res.error, /multiple/);
  const ok = executeTool(store, p.id, 'edit_file', { path: 'a.js', old_string: 'x();\nx();', new_string: 'y();' });
  assert.equal(ok.ok, true);
  assert.equal(store.getFile(p.id, 'a.js').content, 'y();');
  store.close();
});

test('preview injects SDK and normalizes absolute URLs', () => {
  const html = '<html><head><link href="/styles.css"></head><body><script src="/app.js"></script></body></html>';
  const fixed = fixAbsoluteUrls(html);
  assert.ok(fixed.includes('href="./styles.css"'));
  assert.ok(fixed.includes('src="./app.js"'));

  const out = injectSdk(fixed, 'p_abc');
  assert.ok(out.indexOf('data-atoms-sdk') < out.indexOf('styles.css'));
  assert.ok(out.includes('/api/app/p_abc/data'));
  assert.ok(out.includes('window.atomsData'));

  // fragment without <head> still gets the SDK
  const frag = injectSdk('<h1>hi</h1>', 'p_x');
  assert.ok(frag.includes('data-atoms-sdk'));
  assert.ok(frag.includes('<h1>hi</h1>'));
});
