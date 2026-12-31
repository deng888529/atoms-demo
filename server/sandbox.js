/**
 * Server-side sandbox for generated backend code (`server.js`).
 *
 * Each call spawns an isolated child Node process (128MB heap cap, no env secrets,
 * wall-clock kill) that evaluates the generated code inside a `node:vm` context with
 * no access to process / require / fs / network. The handler receives a snapshot of
 * the project's data collections via `env.data`; mutations are persisted back after
 * the call returns.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sandbox-runner.js');
const MAX_CODE_BYTES = 200_000;
const MAX_COLLECTION_NAME = /^[a-zA-Z0-9_-]{1,40}$/;

/** Run arbitrary generated JS in a fresh child process. Never throws. */
export function runSandbox({ code, action = 'default', payload = null, data = {}, timeoutMs = 3000, memoryMb = 128 }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    let out = '';
    let errOut = '';
    let child;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child?.kill('SIGKILL');
      } catch { /* ignore */ }
      resolve({ durationMs: Date.now() - started, logs: [], ...res });
    };

    try {
      child = spawn(process.execPath, [`--max-old-space-size=${memoryMb}`, RUNNER], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH || '' },
      });
    } catch (err) {
      return finish({ ok: false, error: `沙箱启动失败: ${err.message}` });
    }

    const timer = setTimeout(() => {
      finish({ ok: false, error: `沙箱执行超时（>${timeoutMs}ms），进程已终止`, timeout: true });
    }, timeoutMs + 800);

    child.stdout.on('data', (d) => {
      out += d;
      if (out.length > 2_000_000) finish({ ok: false, error: '沙箱输出过大' });
    });
    child.stderr.on('data', (d) => {
      errOut += d;
    });
    child.on('error', (err) => finish({ ok: false, error: `沙箱启动失败: ${err.message}` }));
    child.on('close', () => {
      if (settled) return;
      const line = out.trim().split('\n').filter(Boolean).pop();
      if (!line) return finish({ ok: false, error: `沙箱异常退出: ${(errOut || '无输出').slice(0, 300)}` });
      try {
        finish(JSON.parse(line));
      } catch {
        finish({ ok: false, error: `沙箱输出无法解析: ${line.slice(0, 200)}` });
      }
    });
    try {
      child.stdin.end(JSON.stringify({ code, action, payload, data }));
    } catch (err) {
      finish({ ok: false, error: `沙箱输入失败: ${err.message}` });
    }
  });
}

/**
 * Execute the project's `server.js` handler in the sandbox and persist data changes.
 * Returns { ok, result?, logs, error?, durationMs, timeout? }.
 */
export async function runProjectHandler({ store, projectId, action = 'default', payload = null, timeoutMs = 3000 }) {
  const file = store.getFile(projectId, 'server.js');
  if (!file) return { ok: false, error: '项目还没有 server.js 后端逻辑文件', logs: [], durationMs: 0, noHandler: true };
  if (Buffer.byteLength(file.content) > MAX_CODE_BYTES) {
    return { ok: false, error: `server.js 过大（上限 ${MAX_CODE_BYTES} 字节）`, logs: [], durationMs: 0 };
  }
  const snapshot = {};
  for (const c of store.dataCollections(projectId)) {
    snapshot[c.collection] = store.dataList(projectId, c.collection, { limit: 100_000, offset: 0 });
  }
  const res = await runSandbox({ code: file.content, action, payload, data: snapshot, timeoutMs });
  if (res.ok && res.data && typeof res.data === 'object') {
    for (const [collection, records] of Object.entries(res.data)) {
      if (!MAX_COLLECTION_NAME.test(collection) || !Array.isArray(records)) continue;
      if (JSON.stringify(records) === JSON.stringify(snapshot[collection] || [])) continue;
      const clean = records
        .filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && r.id)
        .map((r) => {
          const { id, created_at, updated_at, ...rest } = r;
          return { id, created_at, updated_at, data: rest };
        });
      store.dataReplaceCollection(projectId, collection, clean);
    }
  }
  delete res.data;
  return res;
}
