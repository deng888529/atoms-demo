import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_project ON messages(project_id, id);
CREATE TABLE IF NOT EXISTS files (
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, path)
);
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  label TEXT NOT NULL,
  files_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_project ON snapshots(project_id, id);
CREATE TABLE IF NOT EXISTS app_data (
  project_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, collection, record_id)
);
CREATE TABLE IF NOT EXISTS publications (
  project_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  files_json TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS publish_visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_visits_project ON publish_visits(project_id, ts);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_project ON attachments(project_id, created_at);
`;

/** Safe relative path check: no absolute paths, no `..`, no backslashes. */
export function normalizePath(p) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('path is required');
  const cleaned = p.replace(/\\/g, '/').replace(/^\.?\//, '').trim();
  const parts = cleaned.split('/').filter(Boolean);
  if (!parts.length || parts.some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`invalid path: ${p}`);
  }
  return parts.join('/');
}

export function openStore(dbFile) {
  if (dbFile !== ':memory:') fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);

  const now = () => Date.now();
  const uid = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;

  const store = {
    db,
    close: () => db.close(),

    // ---- projects ----
    createProject(name = 'Untitled app') {
      const id = uid('p');
      const t = now();
      db.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, name, t, t);
      return { id, name, created_at: t, updated_at: t };
    },
    listProjects() {
      return db.prepare('SELECT id, name, model, created_at, updated_at FROM projects ORDER BY updated_at DESC').all();
    },
    getProject(id) {
      return db.prepare('SELECT id, name, model, created_at, updated_at FROM projects WHERE id = ?').get(id) || null;
    },
    setProjectModel(id, model) {
      return db.prepare('UPDATE projects SET model = ? WHERE id = ?').run(model, id).changes > 0;
    },
    renameProject(id, name) {
      const r = db.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(name, now(), id);
      return r.changes > 0;
    },
    deleteProject(id) {
      db.prepare('DELETE FROM messages WHERE project_id = ?').run(id);
      db.prepare('DELETE FROM files WHERE project_id = ?').run(id);
      db.prepare('DELETE FROM snapshots WHERE project_id = ?').run(id);
      db.prepare('DELETE FROM app_data WHERE project_id = ?').run(id);
      db.prepare('DELETE FROM publications WHERE project_id = ?').run(id);
      db.prepare('DELETE FROM publish_visits WHERE project_id = ?').run(id);
      db.prepare('DELETE FROM attachments WHERE project_id = ?').run(id);
      return db.prepare('DELETE FROM projects WHERE id = ?').run(id).changes > 0;
    },

    // ---- messages ----
    addMessage(projectId, role, content) {
      const t = now();
      const r = db
        .prepare('INSERT INTO messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)')
        .run(projectId, role, typeof content === 'string' ? content : JSON.stringify(content), t);
      db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(t, projectId);
      return { id: Number(r.lastInsertRowid), project_id: projectId, role, content, created_at: t };
    },
    listMessages(projectId) {
      return db
        .prepare('SELECT id, role, content, created_at FROM messages WHERE project_id = ? ORDER BY id ASC')
        .all(projectId)
        .map((m) => ({ ...m, content: safeParse(m.content) }));
    },

    // ---- files ----
    listFiles(projectId) {
      return db.prepare('SELECT path, updated_at FROM files WHERE project_id = ? ORDER BY path').all(projectId);
    },
    getFile(projectId, p) {
      return db.prepare('SELECT path, content, updated_at FROM files WHERE project_id = ? AND path = ?').get(projectId, p) || null;
    },
    writeFile(projectId, p, content) {
      const t = now();
      db.prepare(
        `INSERT INTO files (project_id, path, content, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`
      ).run(projectId, p, content, t);
      db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(t, projectId);
      return { path: p, updated_at: t };
    },
    deleteFile(projectId, p) {
      return db.prepare('DELETE FROM files WHERE project_id = ? AND path = ?').run(projectId, p).changes > 0;
    },
    filesAsMap(projectId) {
      const out = {};
      for (const f of db.prepare('SELECT path, content FROM files WHERE project_id = ?').all(projectId)) out[f.path] = f.content;
      return out;
    },

    // ---- snapshots ----
    createSnapshot(projectId, label) {
      const files = store.filesAsMap(projectId);
      const t = now();
      const r = db
        .prepare('INSERT INTO snapshots (project_id, label, files_json, created_at) VALUES (?, ?, ?, ?)')
        .run(projectId, label, JSON.stringify(files), t);
      return { id: Number(r.lastInsertRowid), project_id: projectId, label, file_count: Object.keys(files).length, created_at: t };
    },
    listSnapshots(projectId) {
      return db
        .prepare('SELECT id, project_id, label, files_json, created_at FROM snapshots WHERE project_id = ? ORDER BY id DESC')
        .all(projectId)
        .map((s) => ({
          id: s.id,
          project_id: s.project_id,
          label: s.label,
          file_count: Object.keys(safeParse(s.files_json, {})).length,
          created_at: s.created_at,
        }));
    },
    restoreSnapshot(projectId, snapshotId) {
      const snap = db.prepare('SELECT files_json FROM snapshots WHERE project_id = ? AND id = ?').get(projectId, snapshotId);
      if (!snap) return null;
      const files = safeParse(snap.files_json, {});
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM files WHERE project_id = ?').run(projectId);
        const t = now();
        const stmt = db.prepare('INSERT INTO files (project_id, path, content, updated_at) VALUES (?, ?, ?, ?)');
        for (const [p, c] of Object.entries(files)) stmt.run(projectId, p, c, t);
        db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(t, projectId);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return Object.keys(files).length;
    },

    // ---- generated app data ----
    dataList(projectId, collection, { limit = 200, offset = 0 } = {}) {
      return db
        .prepare('SELECT record_id, data, created_at, updated_at FROM app_data WHERE project_id = ? AND collection = ? ORDER BY created_at DESC LIMIT ? OFFSET ?')
        .all(projectId, collection, limit, offset)
        .map((r) => ({ id: r.record_id, ...safeParse(r.data, {}), created_at: r.created_at, updated_at: r.updated_at }));
    },
    dataGet(projectId, collection, recordId) {
      const r = db.prepare('SELECT record_id, data, created_at, updated_at FROM app_data WHERE project_id = ? AND collection = ? AND record_id = ?').get(projectId, collection, recordId);
      return r ? { id: r.record_id, ...safeParse(r.data, {}), created_at: r.created_at, updated_at: r.updated_at } : null;
    },
    dataCreate(projectId, collection, data) {
      const id = uid('r');
      const t = now();
      const payload = { ...data };
      delete payload.id;
      db.prepare('INSERT INTO app_data (project_id, collection, record_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        projectId, collection, id, JSON.stringify(payload), t, t
      );
      return { id, ...payload, created_at: t, updated_at: t };
    },
    dataUpdate(projectId, collection, recordId, data) {
      const cur = store.dataGet(projectId, collection, recordId);
      if (!cur) return null;
      const payload = { ...cur, ...data };
      delete payload.id;
      delete payload.created_at;
      delete payload.updated_at;
      const t = now();
      db.prepare('UPDATE app_data SET data = ?, updated_at = ? WHERE project_id = ? AND collection = ? AND record_id = ?').run(
        JSON.stringify(payload), t, projectId, collection, recordId
      );
      return { id: recordId, ...payload, created_at: cur.created_at, updated_at: t };
    },
    dataDelete(projectId, collection, recordId) {
      return db.prepare('DELETE FROM app_data WHERE project_id = ? AND collection = ? AND record_id = ?').run(projectId, collection, recordId).changes > 0;
    },
    dataCollections(projectId) {
      return db
        .prepare('SELECT collection, COUNT(*) AS count FROM app_data WHERE project_id = ? GROUP BY collection ORDER BY collection')
        .all(projectId);
    },
    /** Replace a collection with the given records (used to persist sandbox `env.data` mutations). */
    dataReplaceCollection(projectId, collection, records) {
      const t = now();
      const del = db.prepare('DELETE FROM app_data WHERE project_id = ? AND collection = ?');
      const ins = db.prepare('INSERT INTO app_data (project_id, collection, record_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
      db.exec('BEGIN');
      try {
        del.run(projectId, collection);
        for (const r of records) {
          ins.run(projectId, collection, r.id, JSON.stringify(r.data || {}), r.created_at || t, r.updated_at || t);
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return records.length;
    },

    // ---- publications (Publish / Update / Unpublish) ----
    publishProject(projectId, slug = null) {
      const t = now();
      const files = store.filesAsMap(projectId);
      if (!Object.keys(files).length) return null;
      const existing = db.prepare('SELECT * FROM publications WHERE project_id = ?').get(projectId);
      if (existing) {
        db.prepare('UPDATE publications SET files_json = ?, updated_at = ? WHERE project_id = ?').run(JSON.stringify(files), t, projectId);
        return store.getPublication(projectId);
      }
      let finalSlug = slug || randomSlug();
      while (db.prepare('SELECT 1 FROM publications WHERE slug = ?').get(finalSlug)) finalSlug = randomSlug();
      db.prepare('INSERT INTO publications (project_id, slug, files_json, published_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
        projectId, finalSlug, JSON.stringify(files), t, t
      );
      return store.getPublication(projectId);
    },
    getPublication(projectId) {
      const p = db.prepare('SELECT * FROM publications WHERE project_id = ?').get(projectId);
      if (!p) return null;
      const stats = store.publicationStats(projectId);
      return {
        project_id: p.project_id,
        slug: p.slug,
        published_at: p.published_at,
        updated_at: p.updated_at,
        ...stats,
      };
    },
    getPublicationBySlug(slug) {
      const p = db.prepare('SELECT * FROM publications WHERE slug = ?').get(slug);
      if (!p) return null;
      return { ...p, files: safeParse(p.files_json, {}) };
    },
    unpublishProject(projectId) {
      return db.prepare('DELETE FROM publications WHERE project_id = ?').run(projectId).changes > 0;
    },
    recordVisit(projectId, visitorId) {
      db.prepare('INSERT INTO publish_visits (project_id, visitor_id, ts) VALUES (?, ?, ?)').run(projectId, visitorId, now());
    },
    publicationStats(projectId) {
      const views = db.prepare('SELECT COUNT(*) AS n FROM publish_visits WHERE project_id = ?').get(projectId).n;
      const uniqueVisitors = db.prepare('SELECT COUNT(DISTINCT visitor_id) AS n FROM publish_visits WHERE project_id = ?').get(projectId).n;
      return { views, uniqueVisitors };
    },

    // ---- attachments (chat context uploads) ----
    addAttachment(projectId, { name, mime, data }) {
      const id = uid('a');
      const t = now();
      const size = Buffer.byteLength(data, 'utf8');
      db.prepare('INSERT INTO attachments (id, project_id, name, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        id, projectId, name, mime, size, data, t
      );
      return { id, project_id: projectId, name, mime, size, created_at: t };
    },
    listAttachments(projectId) {
      return db
        .prepare('SELECT id, name, mime, size, created_at FROM attachments WHERE project_id = ? ORDER BY created_at DESC')
        .all(projectId);
    },
    getAttachment(projectId, id) {
      return db.prepare('SELECT * FROM attachments WHERE project_id = ? AND id = ?').get(projectId, id) || null;
    },
    deleteAttachment(projectId, id) {
      return db.prepare('DELETE FROM attachments WHERE project_id = ? AND id = ?').run(projectId, id).changes > 0;
    },
  };

  return store;
}

function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
  if (!cols.includes('model')) db.exec('ALTER TABLE projects ADD COLUMN model TEXT');
}

function randomSlug() {
  return crypto.randomBytes(4).toString('hex').slice(0, 8);
}

function safeParse(str, fallback = null) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback ?? str;
  }
}
