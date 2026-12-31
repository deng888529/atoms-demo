import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFile, getConfig } from './config.js';
import { openStore } from './db.js';
import { runAgentTurn } from './agent.js';
import { friendlyModelError } from './llm.js';
import { runProjectHandler } from './sandbox.js';
import { contentTypeFor, injectSdk, fixAbsoluteUrls } from './preview.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

export function createApp({ config, store }) {
  /** projectId -> { controller, cancelled } */
  const activeTurns = new Map();

  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: err.message || 'internal error' });
      else res.end();
    }
  });

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    const method = req.method;

    // ---------- health ----------
    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, model: config.model, models: config.models || [config.model], llmConfigured: Boolean(config.apiKey) });
    }

    // ---------- projects ----------
    if (pathname === '/api/projects' && method === 'GET') {
      return sendJson(res, 200, { data: store.listProjects() });
    }
    if (pathname === '/api/projects' && method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 201, { data: store.createProject(body?.name || '未命名应用') });
    }

    let m = pathname.match(/^\/api\/projects\/([\w-]+)$/);
    if (m) {
      const id = m[1];
      const project = store.getProject(id);
      if (!project) return sendJson(res, 404, { error: 'project not found' });
      if (method === 'GET') {
        return sendJson(res, 200, {
          data: {
            ...project,
            files: store.listFiles(id),
            messages: store.listMessages(id),
            snapshots: store.listSnapshots(id),
            collections: store.dataCollections(id),
            publication: store.getPublication(id),
            attachments: store.listAttachments(id),
            agentRunning: activeTurns.has(id),
          },
        });
      }
      if (method === 'PATCH') {
        const body = await readJson(req);
        let changed = false;
        if (body?.name !== undefined) {
          const name = String(body.name || '').trim().slice(0, 80);
          if (!name) return sendJson(res, 400, { error: 'name is required' });
          store.renameProject(id, name);
          changed = true;
        }
        if (body?.model !== undefined) {
          const allowedModels = config.models || [config.model];
          if (!allowedModels.includes(body.model)) return sendJson(res, 400, { error: 'model not allowed' });
          store.setProjectModel(id, body.model);
          changed = true;
        }
        if (!changed) return sendJson(res, 400, { error: 'nothing to update' });
        return sendJson(res, 200, { data: store.getProject(id) });
      }
      if (method === 'DELETE') {
        const turn = activeTurns.get(id);
        if (turn) turn.controller.abort();
        store.deleteProject(id);
        return sendJson(res, 200, { data: { deleted: true } });
      }
    }

    // ---------- chat (SSE over POST) ----------
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/chat$/);
    if (m && method === 'POST') {
      const id = m[1];
      if (!store.getProject(id)) return sendJson(res, 404, { error: 'project not found' });
      const body = await readJson(req);
      const message = String(body?.message || '').trim();
      if (!message) return sendJson(res, 400, { error: 'message is required' });
      if (activeTurns.has(id)) return sendJson(res, 409, { error: 'agent is already running for this project' });
      if (!config.apiKey) return sendJson(res, 503, { error: '模型 API Key 未配置：请在 .env 中设置 ANTHROPIC_API_KEY' });

      const allowedModels = config.models || [config.model];
      let model = null;
      if (body?.model && allowedModels.includes(body.model)) {
        model = body.model;
        store.setProjectModel(id, model);
      } else if (store.getProject(id).model && allowedModels.includes(store.getProject(id).model)) {
        model = store.getProject(id).model;
      }
      const attachmentIds = Array.isArray(body?.attachments)
        ? body.attachments.filter((a) => typeof a === 'string' && store.getAttachment(id, a))
        : [];

      return chatSse(req, res, id, message, { model, attachmentIds });
    }

    m = pathname.match(/^\/api\/projects\/([\w-]+)\/cancel$/);
    if (m && method === 'POST') {
      const turn = activeTurns.get(m[1]);
      if (turn) turn.controller.abort();
      return sendJson(res, 200, { data: { cancelled: Boolean(turn) } });
    }

    // ---------- files ----------
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/files$/);
    if (m && method === 'GET') {
      const id = m[1];
      if (!store.getProject(id)) return sendJson(res, 404, { error: 'project not found' });
      const files = store.listFiles(id).map((f) => ({ ...f, content: store.getFile(id, f.path).content }));
      return sendJson(res, 200, { data: files });
    }
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/files\/content$/);
    if (m && method === 'GET') {
      const id = m[1];
      const file = store.getFile(id, url.searchParams.get('path') || '');
      if (!file) return sendJson(res, 404, { error: 'file not found' });
      return sendJson(res, 200, { data: file });
    }

    // ---------- server-side sandbox (generated backend logic) ----------
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/sandbox\/run$/);
    if (m && method === 'POST') {
      const id = m[1];
      if (!store.getProject(id)) return sendJson(res, 404, { error: 'project not found' });
      const body = await readJson(req);
      const action = String(body?.action || 'default').slice(0, 80);
      const result = await runProjectHandler({
        store,
        projectId: id,
        action,
        payload: body?.payload === undefined ? null : body.payload,
        timeoutMs: config.sandboxTimeoutMs || 3000,
      });
      if (result.noHandler) return sendJson(res, 400, { error: result.error });
      return sendJson(res, 200, { data: result });
    }

    // ---------- snapshots ----------
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/snapshots$/);
    if (m) {
      const id = m[1];
      if (!store.getProject(id)) return sendJson(res, 404, { error: 'project not found' });
      if (method === 'GET') return sendJson(res, 200, { data: store.listSnapshots(id) });
      if (method === 'POST') {
        const body = await readJson(req);
        const label = String(body?.label || '').trim().slice(0, 60) || `手动存档 ${new Date().toLocaleTimeString('zh-CN')}`;
        return sendJson(res, 201, { data: store.createSnapshot(id, label) });
      }
    }
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/snapshots\/(\d+)\/restore$/);
    if (m && method === 'POST') {
      const id = m[1];
      if (!store.getProject(id)) return sendJson(res, 404, { error: 'project not found' });
      const count = store.restoreSnapshot(id, Number(m[2]));
      if (count === null) return sendJson(res, 404, { error: 'snapshot not found' });
      return sendJson(res, 200, { data: { restored: count } });
    }

    // ---------- publication (Publish / Update / Unpublish) ----------
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/publish$/);
    if (m && method === 'POST') {
      const id = m[1];
      if (!store.getProject(id)) return sendJson(res, 404, { error: 'project not found' });
      const pub = store.publishProject(id);
      if (!pub) return sendJson(res, 400, { error: '应用还没有任何文件，先生成后再发布' });
      return sendJson(res, 200, { data: { ...pub, url: `/s/${pub.slug}/` } });
    }
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/unpublish$/);
    if (m && method === 'POST') {
      const id = m[1];
      if (!store.getProject(id)) return sendJson(res, 404, { error: 'project not found' });
      return sendJson(res, 200, { data: { unpublished: store.unpublishProject(id) } });
    }

    // ---------- attachments ----------
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/attachments$/);
    if (m) {
      const id = m[1];
      if (!store.getProject(id)) return sendJson(res, 404, { error: 'project not found' });
      if (method === 'GET') return sendJson(res, 200, { data: store.listAttachments(id) });
      if (method === 'POST') {
        const body = await readJson(req);
        const name = String(body?.name || '').trim().slice(0, 120);
        const mime = String(body?.mime || 'text/plain').slice(0, 80);
        const data = typeof body?.data === 'string' ? body.data : '';
        if (!name || !data) return sendJson(res, 400, { error: 'name and data are required' });
        if (Buffer.byteLength(data, 'utf8') > 3_000_000) return sendJson(res, 413, { error: '附件过大（上限约 3MB）' });
        return sendJson(res, 201, { data: store.addAttachment(id, { name, mime, data }) });
      }
    }
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/attachments\/([\w-]+)$/);
    if (m && method === 'DELETE') {
      return sendJson(res, 200, { data: { deleted: store.deleteAttachment(m[1], m[2]) } });
    }

    // ---------- public published site ----------
    m = pathname.match(/^\/s\/([\w-]+)(\/.*)?$/);
    if (m && method === 'GET') return servePublished(req, res, m[1], m[2] || '/');

    // ---------- generated app backend (sandboxed server.js handler) ----------
    m = pathname.match(/^\/api\/app\/([\w-]+)\/backend\/([^/]+)$/);
    if (m && method === 'POST') {
      const id = m[1];
      if (!store.getProject(id)) return sendJson(res, 404, { error: 'app not found' });
      const body = await readJson(req);
      const action = decodeURIComponent(m[2]).slice(0, 80);
      const result = await runProjectHandler({
        store,
        projectId: id,
        action,
        payload: body,
        timeoutMs: config.sandboxTimeoutMs || 3000,
      });
      if (!result.ok) {
        return sendJson(res, result.noHandler ? 404 : 400, { error: result.error, logs: result.logs || [] });
      }
      return sendJson(res, 200, { data: result.result ?? null, meta: { logs: result.logs || [], durationMs: result.durationMs } });
    }

    // ---------- generated app data API (for generated apps) ----------
    m = pathname.match(/^\/api\/app\/([\w-]+)\/data\/([^/]+)(?:\/([^/]+))?$/);
    if (m) return handleAppData(req, res, m[1], decodeURIComponent(m[2]), m[3] ? decodeURIComponent(m[3]) : null, method);

    // ---------- generated app data API (for host UI data explorer) ----------
    m = pathname.match(/^\/api\/projects\/([\w-]+)\/data\/([^/]+)(?:\/([^/]+))?$/);
    if (m) {
      if (!store.getProject(m[1])) return sendJson(res, 404, { error: 'project not found' });
      return handleAppData(req, res, m[1], decodeURIComponent(m[2]), m[3] ? decodeURIComponent(m[3]) : null, method);
    }

    // ---------- preview ----------
    m = pathname.match(/^\/preview\/([\w-]+)(\/.*)?$/);
    if (m && method === 'GET') return servePreview(res, m[1], m[2] || '/');

    // ---------- static host UI ----------
    if (method === 'GET') return serveStatic(res, pathname);

    return sendJson(res, 404, { error: 'not found' });
  }

  function chatSse(req, res, projectId, message, { model = null, attachmentIds = [] } = {}) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    // Heartbeat keeps proxies (Render/nginx) from closing long-running SSE connections.
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15_000);

    const controller = new AbortController();
    activeTurns.set(projectId, { controller, cancelled: false });
    const steps = [];
    const startedAt = Date.now();

    const emit = (event) => {
      if (event.type === 'tool_start' || event.type === 'tool_end' || event.type === 'thinking') steps.push(event);
      send(event);
    };

    const attachedMeta = attachmentIds.map((aid) => {
      const a = store.getAttachment(projectId, aid);
      return a ? { id: a.id, name: a.name, mime: a.mime, size: a.size } : null;
    }).filter(Boolean);
    store.addMessage(projectId, 'user', { kind: 'user', text: message, attachments: attachedMeta, model });

    (async () => {
      try {
        // Snapshot before each change so the user can always roll back.
        if (store.listFiles(projectId).length > 0) {
          store.createSnapshot(projectId, `自动存档 · 修改前 ${new Date().toLocaleTimeString('zh-CN')}`);
        }
        const result = await runAgentTurn({
          store,
          config,
          projectId,
          userMessage: message,
          attachmentIds,
          model,
          emit,
          shouldStop: () => controller.signal.aborted,
          signal: controller.signal,
        });
        const finalText = result.text;
        const usage = result.usage;
        const usedModel = result.model || model || config.model;
        if (controller.signal.aborted) {
          store.addMessage(projectId, 'assistant', { kind: 'assistant', text: '（已停止生成）', steps, stopped: true });
          send({ type: 'stopped' });
        } else if (!finalText && !store.listFiles(projectId).length) {
          // Nothing was generated at all: treat as a failure so the user can retry cleanly.
          throw Object.assign(new Error('模型没有生成任何文件，请再试一次'), { code: 'empty_response' });
        } else {
          const assistantMsg = store.addMessage(projectId, 'assistant', { kind: 'assistant', text: finalText, steps, usage, model: usedModel, durationMs: Date.now() - startedAt, ...(result.timedOut ? { timedOut: true } : {}) });
          send({ type: 'done', message: assistantMsg.id, text: finalText, usage, model: usedModel, files: store.listFiles(projectId).map((f) => f.path), snapshots: store.listSnapshots(projectId), timedOut: Boolean(result.timedOut) });
        }
      } catch (err) {
        const msg = friendlyModelError(err);
        const files = store.listFiles(projectId).map((f) => f.path);
        // If the project is still completely empty, remove it so no empty projects are left behind.
        const projectRemoved = files.length === 0 && store.listMessages(projectId).length <= 2;
        if (projectRemoved) {
          store.deleteProject(projectId);
          send({ type: 'error', error: msg, projectRemoved: true });
        } else {
          store.addMessage(projectId, 'assistant', { kind: 'assistant', text: `❌ ${msg}`, steps, error: true });
          send({ type: 'error', error: msg, files });
        }
      } finally {
        clearInterval(heartbeat);
        activeTurns.delete(projectId);
        if (!res.writableEnded) res.end();
      }
    })();

    req.on('close', () => {
      // Client disconnected: stop the model loop if it is still running.
      const t = activeTurns.get(projectId);
      if (t && t.controller === controller) controller.abort();
    });
  }

  async function handleAppData(req, res, projectId, collection, recordId, method) {
    if (!store.getProject(projectId)) return sendJson(res, 404, { error: 'app not found' });
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(collection)) return sendJson(res, 400, { error: 'invalid collection name' });

    if (!recordId) {
      if (method === 'GET') return sendJson(res, 200, { data: store.dataList(projectId, collection) });
      if (method === 'POST') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'body must be a JSON object' });
        return sendJson(res, 201, { data: store.dataCreate(projectId, collection, body) });
      }
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    if (method === 'GET') {
      const rec = store.dataGet(projectId, collection, recordId);
      return rec ? sendJson(res, 200, { data: rec }) : sendJson(res, 404, { error: 'record not found' });
    }
    if (method === 'PATCH' || method === 'PUT') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'body must be a JSON object' });
      const rec = store.dataUpdate(projectId, collection, recordId, body);
      return rec ? sendJson(res, 200, { data: rec }) : sendJson(res, 404, { error: 'record not found' });
    }
    if (method === 'DELETE') {
      const ok = store.dataDelete(projectId, collection, recordId);
      return ok ? sendJson(res, 200, { data: { deleted: true } }) : sendJson(res, 404, { error: 'record not found' });
    }
    return sendJson(res, 405, { error: 'method not allowed' });
  }

  function servePreview(res, projectId, subPath) {
    if (!store.getProject(projectId)) return sendText(res, 404, 'App not found');
    let rel = subPath === '/' ? 'index.html' : subPath.replace(/^\/+/, '');
    rel = decodeURIComponent(rel);
    if (rel.includes('..')) return sendText(res, 400, 'Bad path');
    let file = store.getFile(projectId, rel);
    if (!file && !path.extname(rel)) file = store.getFile(projectId, `${rel}/index.html`);
    if (!file) file = store.getFile(projectId, 'index.html');
    if (!file) {
      return sendText(res, 404, emptyStateHtml(), 'text/html; charset=utf-8');
    }
    if (file.path.endsWith('.html') || file.path.endsWith('.htm')) {
      const html = injectSdk(fixAbsoluteUrls(file.content), projectId);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(html);
    }
    res.writeHead(200, { 'content-type': contentTypeFor(file.path), 'cache-control': 'no-store' });
    return res.end(file.content);
  }

  function servePublished(req, res, slug, subPath) {
    const pub = store.getPublicationBySlug(slug);
    if (!pub) return sendText(res, 404, 'Not found', 'text/plain; charset=utf-8');
    // visitor tracking (cookie-based unique visitor id)
    const cookies = parseCookies(req.headers.cookie || '');
    let visitorId = cookies.atoms_vid;
    const extraHeaders = {};
    if (!visitorId) {
      visitorId = Math.random().toString(36).slice(2) + Date.now().toString(36);
      extraHeaders['set-cookie'] = `atoms_vid=${visitorId}; Path=/; Max-Age=31536000; SameSite=Lax`;
    }

    let rel = subPath === '/' ? 'index.html' : subPath.replace(/^\/+/, '');
    rel = decodeURIComponent(rel);
    if (rel.includes('..')) return sendText(res, 400, 'Bad path');
    let content = pub.files[rel];
    if (content === undefined && !path.extname(rel)) content = pub.files[`${rel}/index.html`];
    if (content === undefined) content = pub.files['index.html'];
    if (content === undefined) return sendText(res, 404, 'Not found');
    if (rel.endsWith('.html') || rel.endsWith('.htm') || content.trim().toLowerCase().startsWith('<!doctype html')) {
      // count one view per HTML document load (not per static asset request)
      store.recordVisit(pub.project_id, visitorId);
      const html = injectSdk(fixAbsoluteUrls(content), pub.project_id);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...extraHeaders });
      return res.end(html);
    }
    res.writeHead(200, { 'content-type': contentTypeFor(rel), 'cache-control': 'no-cache', ...extraHeaders });
    return res.end(content);
  }

  function serveStatic(res, pathname) {
    let rel = pathname === '/' ? '/index.html' : pathname;
    rel = decodeURIComponent(rel).replace(/\/+$/, '') || '/index.html';
    const target = path.resolve(PUBLIC_DIR, `.${rel}`);
    if (!target.startsWith(PUBLIC_DIR + path.sep) && target !== PUBLIC_DIR) return sendText(res, 403, 'Forbidden');
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return sendText(res, 404, 'Not found');
    res.writeHead(200, { 'content-type': contentTypeFor(target), 'cache-control': 'no-cache' });
    return fs.createReadStream(target).pipe(res);
  }

  return server;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function emptyStateHtml() {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{height:100%;margin:0;font-family:system-ui,-apple-system,"PingFang SC",sans-serif;background:#f7f7f8;color:#444;display:flex;align-items:center;justify-content:center}
.box{text-align:center;max-width:320px}.icon{font-size:44px;margin-bottom:12px}h2{font-size:17px;margin:0 0 8px;color:#1f2328}p{font-size:14px;line-height:1.7;margin:0;color:#8a8f98}</style></head>
<body><div class="box"><div class="icon">✦</div><h2>等待你的第一个想法</h2><p>在左侧输入你想要的网页应用，Atoms 会为你生成代码并在这里实时预览。</p></div></body></html>`;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    let tooLarge = false;
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 4_000_000) tooLarge = true;
    });
    req.on('end', () => {
      if (tooLarge) return resolve(null);
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

// ---------- CLI entry ----------
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  loadEnvFile(path.join(ROOT, '.env'));
  const config = getConfig();
  const store = openStore(path.join(config.dataDir, 'atoms.db'));
  const server = createApp({ config, store });
  server.listen(config.port, () => {
    console.log(`\n  ✦ Atoms Demo is running`);
    console.log(`  → http://localhost:${config.port}`);
    console.log(`  model: ${config.model} | llm configured: ${Boolean(config.apiKey)}\n`);
  });
}
