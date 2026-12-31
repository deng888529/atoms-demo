/**
 * Sandbox runner — executed as a separate child process by server/sandbox.js.
 * Reads a job JSON from stdin, runs the generated `server.js` handler inside a
 * `node:vm` context (no process / require / fs / network), and prints one JSON line.
 *
 * Job:  { code, action, payload, data: { collection: [records] } }
 * Out:  { ok, result?, logs, data, error? }
 */
import vm from 'node:vm';
import fs from 'node:fs';

const MAX_LOGS = 100;
const MAX_LOG_LEN = 500;

const logs = [];
function fmt(a) {
  if (typeof a === 'string') return a;
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
}
function pushLog(level, args) {
  if (logs.length >= MAX_LOGS) return;
  logs.push({ level, message: args.map(fmt).join(' ').slice(0, MAX_LOG_LEN) });
}

function clone(x) {
  return JSON.parse(JSON.stringify(x === undefined ? null : x));
}

function makeDataApi(snapshot) {
  let seq = 0;
  const uid = () => `r_${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const check = (c) => {
    if (typeof c !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(c)) throw new Error('invalid collection name');
    return c;
  };
  const bucket = (c) => (Array.isArray(snapshot[c]) ? snapshot[c] : (snapshot[c] = []));
  return {
    async list(collection) {
      return clone(bucket(check(collection)).slice().sort((a, b) => (b.created_at || 0) - (a.created_at || 0)));
    },
    async get(collection, id) {
      const r = bucket(check(collection)).find((x) => x.id === id);
      return r ? clone(r) : null;
    },
    async create(collection, data) {
      const now = Date.now();
      const rec = { ...clone(data && typeof data === 'object' && !Array.isArray(data) ? data : {}), id: uid(), created_at: now, updated_at: now };
      bucket(check(collection)).push(rec);
      return clone(rec);
    },
    async update(collection, id, patch) {
      const r = bucket(check(collection)).find((x) => x.id === id);
      if (!r) return null;
      Object.assign(r, clone(patch && typeof patch === 'object' ? patch : {}));
      r.id = id;
      r.updated_at = Date.now();
      return clone(r);
    },
    async remove(collection, id) {
      const arr = bucket(check(collection));
      const i = arr.findIndex((x) => x.id === id);
      if (i < 0) return false;
      arr.splice(i, 1);
      return true;
    },
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function main() {
  const job = JSON.parse(fs.readFileSync(0, 'utf8'));
  const code = String(job.code || '');
  const action = String(job.action || 'default');
  const payload = job.payload === undefined ? null : job.payload;
  const data = job.data && typeof job.data === 'object' ? job.data : {};

  const env = {
    data: makeDataApi(data),
    log: (...a) => pushLog('log', a),
  };

  // Only safe, deterministic globals are exposed. No process/require/fs/net/fetch.
  // `atomsData` / `window.atomsData` are aliases of env.data (same API, same store) so generated
  // handlers that copy the frontend pattern still work; there is no real DOM or window here.
  const sandbox = {
    atomsData: env.data,
    window: { atomsData: env.data },
    console: {
      log: (...a) => pushLog('log', a),
      info: (...a) => pushLog('info', a),
      warn: (...a) => pushLog('warn', a),
      error: (...a) => pushLog('error', a),
    },
    setTimeout: (fn, ms, ...args) => setTimeout(fn, Math.min(Number(ms) || 0, 500), ...args),
    clearTimeout,
    queueMicrotask,
  };
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });

  const wrapper = `(async () => {\n${code}\n;return typeof handle === 'function' ? handle : null;\n})()`;
  const handleFn = await withTimeout(new vm.Script(wrapper, { filename: 'server.js' }).runInContext(context, { timeout: 1500 }), 2000, 'handler load');
  if (typeof handleFn !== 'function') {
    return { ok: false, error: 'server.js 必须定义 async function handle(req, env)', logs };
  }
  const req = { method: 'POST', action, payload: clone(payload) };
  const result = await withTimeout(Promise.resolve(handleFn(req, env)), 2000, 'handler');
  let safeResult;
  try {
    safeResult = clone(result === undefined ? null : result);
  } catch (e) {
    return { ok: false, error: `handle 返回值无法序列化: ${e.message}`, logs };
  }
  return { ok: true, result: safeResult, logs, data };
}

main()
  .then((out) => {
    process.stdout.write(JSON.stringify(out) + '\n');
    process.exit(0);
  })
  .catch((err) => {
    const message = String(err && err.message ? err.message : err).slice(0, 500);
    process.stdout.write(JSON.stringify({ ok: false, error: message, logs }) + '\n');
    process.exit(0);
  });
