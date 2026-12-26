import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, normalizePath } from '../server/db.js';

test('normalizePath blocks traversal and cleans paths', () => {
  assert.equal(normalizePath('index.html'), 'index.html');
  assert.equal(normalizePath('./src/app.js'), 'src/app.js');
  assert.equal(normalizePath('/styles.css'), 'styles.css');
  assert.throws(() => normalizePath('../secret.txt'));
  assert.throws(() => normalizePath('a/../../b'));
  assert.throws(() => normalizePath(''));
});

test('project, message, file, snapshot lifecycle', () => {
  const store = openStore(':memory:');
  const p = store.createProject('Todo');
  assert.equal(store.getProject(p.id).name, 'Todo');

  store.addMessage(p.id, 'user', { kind: 'user', text: '做一个待办清单' });
  store.addMessage(p.id, 'assistant', { kind: 'assistant', text: '完成', steps: [] });
  const msgs = store.listMessages(p.id);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].content.text, '做一个待办清单');

  store.writeFile(p.id, 'index.html', '<h1>v1</h1>');
  store.writeFile(p.id, 'app.js', 'console.log(1)');
  assert.equal(store.listFiles(p.id).length, 2);

  const snap = store.createSnapshot(p.id, 'before change');
  assert.equal(snap.file_count, 2);

  store.writeFile(p.id, 'index.html', '<h1>v2</h1>');
  store.deleteFile(p.id, 'app.js');
  assert.equal(store.getFile(p.id, 'index.html').content, '<h1>v2</h1>');
  assert.equal(store.listFiles(p.id).length, 1);

  const restored = store.restoreSnapshot(p.id, snap.id);
  assert.equal(restored, 2);
  assert.equal(store.getFile(p.id, 'index.html').content, '<h1>v1</h1>');
  assert.equal(store.getFile(p.id, 'app.js').content, 'console.log(1)');
  assert.equal(store.listSnapshots(p.id).length, 1);

  store.deleteProject(p.id);
  assert.equal(store.getProject(p.id), null);
  assert.equal(store.listFiles(p.id).length, 0);
  store.close();
});

test('app data CRUD is isolated per project and collection', () => {
  const store = openStore(':memory:');
  const a = store.createProject('A');
  const b = store.createProject('B');

  const r1 = store.dataCreate(a.id, 'todos', { title: '写周报', done: false });
  store.dataCreate(a.id, 'todos', { title: '健身', done: true });
  store.dataCreate(a.id, 'notes', { body: 'hi' });
  store.dataCreate(b.id, 'todos', { title: 'other project' });

  assert.equal(store.dataList(a.id, 'todos').length, 2);
  assert.equal(store.dataList(a.id, 'notes').length, 1);
  assert.equal(store.dataList(b.id, 'todos').length, 1);
  assert.deepEqual(store.dataCollections(a.id).map((c) => c.collection), ['notes', 'todos']);

  const updated = store.dataUpdate(a.id, 'todos', r1.id, { done: true });
  assert.equal(updated.done, true);
  assert.equal(updated.title, '写周报');
  assert.equal(store.dataGet(a.id, 'todos', r1.id).done, true);
  assert.equal(store.dataUpdate(a.id, 'todos', 'missing', { done: true }), null);

  assert.equal(store.dataDelete(a.id, 'todos', r1.id), true);
  assert.equal(store.dataDelete(a.id, 'todos', r1.id), false);
  assert.equal(store.dataGet(a.id, 'todos', r1.id), null);
  store.close();
});
