import { callModel, ModelError } from './llm.js';
import { normalizePath } from './db.js';

const MAX_FILE_BYTES = 200_000;
const MAX_FILES_PER_PROJECT = 40;

export const SYSTEM_PROMPT = `You are Atoms, an AI app builder. You turn a user's plain-language idea into a complete, working web app, then iterate on it based on feedback.

# Output format (VERY IMPORTANT)
- Build a static single-page web app stored as files in the project.
- \`index.html\` is REQUIRED and is the entry point. Put CSS and JS either inline or in separate files (styles.css, app.js, ...) the HTML references with relative paths (e.g. <script src="app.js"></script>).
- No build step, no npm, no bundler, no frameworks from CDN you cannot rely on. Use plain HTML + CSS + vanilla JavaScript (ES6). External CDNs are unreliable — avoid them. Inline SVG icons are fine.
- Keep it to 1–4 files and keep each file focused. A single self-contained index.html is often best.
- Never reference files that do not exist. Never use absolute paths or "..".

# Data persistence (REQUIRED when the app stores anything)
A runtime SDK is injected into every preview page as the global \`window.atomsData\`. All app data MUST go through it so it persists in the backend database — do NOT use localStorage as the primary store.

API (all return Promises):
- \`atomsData.list(collection)\` -> array of records, newest first. Each record has \`id\` plus your fields.
- \`atomsData.create(collection, dataObject)\` -> created record (with \`id\`).
- \`atomsData.update(collection, id, patchObject)\` -> updated record.
- \`atomsData.remove(collection, id)\` -> true/false.
- \`atomsData.get(collection, id)\` -> record or null.

Rules:
- \`collection\` is a lowercase name like "todos", "notes", "expenses". \`dataObject\` must be a plain JSON-serializable object.
- Always \`await\` calls, wrap in try/catch, and show an error message if a call fails.
- After create/update/remove, re-render the UI from the returned data (or re-fetch list).
- If the user asks to seed sample data, create the records once from JS only when the list is empty (check list().length === 0).

# UX & design quality
- The page must look polished and intentional: a clear layout, consistent spacing, a harmonious color palette, readable typography, hover/active states, empty states, and loading states.
- Must be truly interactive: forms actually create records, buttons work, state is reflected immediately, confirmation for destructive actions.
- Responsive: works at 375px mobile width and on desktop.
- All UI text should match the user's language (default Chinese if the user writes in Chinese).
- No placeholder "TODO" or fake buttons. Every visible control must do something.
- Use \`<!DOCTYPE html>\`, \`<meta charset="utf-8">\`, \`<meta name="viewport" content="width=device-width, initial-scale=1">\`, and give the page a fitting \`<title>\`.

# Optional backend logic (isolated server-side sandbox)
- Most apps only need the frontend. If the user explicitly needs server-side logic (validation rules, aggregation, complex business logic, shared state computed on the server), add a \`server.js\` file in addition to the frontend.
- \`server.js\` must define a plain async function: \`async function handle(req, env) { ... return somethingJsonSerializable; }\`. No import/export/require, no network, no filesystem, no Node APIs — it runs in an isolated child process (3s timeout, 128MB memory limit).
- \`req\` is \`{ method: 'POST', action: string, payload: any }\`. \`env.data\` has the same API as \`window.atomsData\` (\`list/get/create/update/remove\`, all return Promises) and works on the SAME persistent data store, so changes are saved automatically. \`env.log(...)\` writes to the sandbox logs. There is NO DOM in the sandbox: never use document, window, localStorage or fetch — use \`env.data\` (or \`atomsData\`, an alias of env.data).
- The frontend calls it with \`await window.atomsBackend.call('actionName', payloadObject)\` which resolves to whatever \`handle\` returned. Wrap in try/catch.
- Never put secrets or long-running loops in \`server.js\`.

# Workflow
1. Understand the request. If it is a new app, call \`set_project_name\` with a short title, then write all files with \`write_files\`.
2. If it is a change request, use \`read_file\` / \`list_files\` first, then \`write_files\` (full content) or \`edit_file\` (small targeted replacement).
3. IMPORTANT: You MUST create the app by calling tools (set_project_name + write_files) — never reply with code blocks in chat. After writing files, briefly summarize in the user's language what you built and how to use it (2–4 sentences, no code dumps). Do not claim things you did not implement.
4. Never ask clarifying questions before building — make sensible assumptions and build a complete first version. The user can refine afterwards.

# Tool usage rules
- \`write_files\` replaces whole files; always provide complete file content.
- \`edit_file\` requires an exact, unique \`old_string\` that already exists in the file.
- Paths are relative like "index.html", "styles.css", "app.js".`;

export function buildTools() {
  return [
    {
      name: 'set_project_name',
      description: 'Set or update the project display name (short title).',
      input_schema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    },
    {
      name: 'write_files',
      description: 'Create or overwrite one or more complete project files.',
      input_schema: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Relative path, e.g. index.html' },
                content: { type: 'string', description: 'Full file content' },
              },
              required: ['path', 'content'],
            },
          },
        },
        required: ['files'],
      },
    },
    {
      name: 'edit_file',
      description: 'Replace one exact occurrence of old_string with new_string inside an existing file.',
      input_schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
    {
      name: 'read_file',
      description: 'Read the current content of a file in the project.',
      input_schema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    {
      name: 'list_files',
      description: 'List files in the project with their sizes.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'delete_file',
      description: 'Delete a file from the project.',
      input_schema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  ];
}

/** Execute a tool call against the store. Returns { result, event } and never throws. */
export function executeTool(store, projectId, name, input) {
  const summarize = [];
  try {
    switch (name) {
      case 'set_project_name': {
        const n = String(input?.name || '').trim().slice(0, 80);
        if (!n) return { ok: false, error: 'name is required' };
        store.renameProject(projectId, n);
        return { ok: true, result: { name: n }, event: { type: 'project_name', name: n } };
      }
      case 'write_files': {
        const files = Array.isArray(input?.files) ? input.files : [];
        if (!files.length) return { ok: false, error: 'files must be a non-empty array' };
        const written = [];
        for (const f of files) {
          const p = normalizePath(f?.path);
          const content = String(f?.content ?? '');
          if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error(`${p} exceeds ${MAX_FILE_BYTES} bytes`);
          store.writeFile(projectId, p, content);
          written.push({ path: p, bytes: Buffer.byteLength(content) });
          summarize.push(`${p} (${lengthLabel(content)})`);
        }
        if (store.listFiles(projectId).length > MAX_FILES_PER_PROJECT) {
          return { ok: false, error: `too many files (max ${MAX_FILES_PER_PROJECT})` };
        }
        return { ok: true, result: { written }, event: { type: 'files_written', files: written } };
      }
      case 'edit_file': {
        const p = normalizePath(input?.path);
        const file = store.getFile(projectId, p);
        if (!file) return { ok: false, error: `file not found: ${p}` };
        const oldStr = String(input?.old_string ?? '');
        const newStr = String(input?.new_string ?? '');
        if (!oldStr) return { ok: false, error: 'old_string is required' };
        const first = file.content.indexOf(oldStr);
        if (first === -1) return { ok: false, error: 'old_string was not found in the file; call read_file and retry with an exact snippet' };
        const last = file.content.lastIndexOf(oldStr);
        if (first !== last) return { ok: false, error: 'old_string appears multiple times; include more surrounding context to make it unique' };
        const next = file.content.slice(0, first) + newStr + file.content.slice(first + oldStr.length);
        if (Buffer.byteLength(next) > MAX_FILE_BYTES) return { ok: false, error: 'resulting file too large' };
        store.writeFile(projectId, p, next);
        return { ok: true, result: { path: p, bytes: Buffer.byteLength(next) }, event: { type: 'files_written', files: [{ path: p, bytes: Buffer.byteLength(next) }] } };
      }
      case 'read_file': {
        const p = normalizePath(input?.path);
        const file = store.getFile(projectId, p);
        if (!file) return { ok: false, error: `file not found: ${p}` };
        return { ok: true, result: { path: p, content: file.content } };
      }
      case 'list_files': {
        const files = store.listFiles(projectId).map((f) => ({ path: f.path, bytes: store.getFile(projectId, f.path)?.content.length ?? 0 }));
        return { ok: true, result: { files } };
      }
      case 'delete_file': {
        const p = normalizePath(input?.path);
        const deleted = store.deleteFile(projectId, p);
        return { ok: deleted, result: { deleted, path: p }, error: deleted ? undefined : `file not found: ${p}`, event: deleted ? { type: 'file_deleted', path: p } : undefined };
      }
      default:
        return { ok: false, error: `unknown tool: ${name}` };
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function lengthLabel(content) {
  const b = Buffer.byteLength(content);
  return b < 1024 ? `${b} B` : `${(b / 1024).toFixed(1)} KB`;
}

function buildFileContext(store, projectId) {
  const files = store.filesAsMap(projectId);
  const paths = Object.keys(files).sort();
  if (!paths.length) return 'The project is currently empty (no files yet).';
  return `Current project files:\n${paths.map((p) => `- ${p} (${lengthLabel(files[p])})`).join('\n')}`;
}

/** Compose the user turn content sent to the model, expanding text attachments and adding image blocks. */
export function buildUserContent(store, projectId, userMessage, attachmentIds = []) {
  const textFiles = [];
  const imageBlocks = [];
  for (const id of attachmentIds) {
    const a = store.getAttachment(projectId, id);
    if (!a) continue;
    if (a.mime.startsWith('image/')) {
      imageBlocks.push({ type: 'image', source: { type: 'base64', media_type: a.mime, data: a.data } });
    } else {
      const snippet = a.data.length > 20000 ? `${a.data.slice(0, 20000)}\n…(truncated)` : a.data;
      textFiles.push(`--- 附件: ${a.name} (${a.mime}) ---\n${snippet}\n--- 附件结束 ---`);
    }
  }
  const fullText = textFiles.length ? `${userMessage}\n\n${textFiles.join('\n\n')}` : userMessage;
  if (!imageBlocks.length) return fullText;
  return [...imageBlocks, { type: 'text', text: fullText }];
}

/**
 * Run one agent turn. `emit(event)` is called for each progress event.
 * Returns { text, usage }.
 */
export async function runAgentTurn({ store, config, projectId, userMessage, attachmentIds = [], model = null, emit = () => {}, shouldStop = () => false, signal = null }) {
  const history = store.listMessages(projectId).filter((m) => m.role === 'user' || m.role === 'assistant');
  const messages = [];
  for (const m of history) {
    if (!m.content || typeof m.content === 'string') continue;
    if (m.content.kind === 'user') {
      const text = buildUserContent(store, projectId, m.content.text, (m.content.attachments || []).map((a) => a.id));
      messages.push({ role: 'user', content: typeof text === 'string' ? text : text.filter((b) => b.type === 'text').map((b) => b.text).join('\n') });
    } else if (m.content.kind === 'assistant' && m.content.text) messages.push({ role: 'assistant', content: m.content.text });
  }
  messages.push({ role: 'user', content: buildUserContent(store, projectId, userMessage, attachmentIds) });

  const tools = buildTools();
  const primaryModel = model || config.model;
  const fallbackModels = (config.fallbackModels || []).filter((m) => m && m !== primaryModel);
  const turnTimeoutMs = config.turnTimeoutMs || 240_000;
  const deadline = Date.now() + turnTimeoutMs;
  const usage = { input_tokens: 0, output_tokens: 0 };
  let finalText = '';
  let usedModel = primaryModel;
  let timedOut = false;
  const hadFilesBefore = store.listFiles(projectId).length > 0;

  for (let step = 0; step < config.maxIterations; step++) {
    if (shouldStop()) break;
    const remaining = deadline - Date.now();
    if (remaining < 4000) { timedOut = true; break; }
    const fileCtx = buildFileContext(store, projectId);
    const system = [{ type: 'text', text: `${SYSTEM_PROMPT}\n\n# Current project state\n${fileCtx}`, cache_control: { type: 'ephemeral' } }];

    emit({ type: 'thinking', step: step + 1 });

    // Try the primary model first; on persistent rate-limit/timeout errors fall back to free backup models.
    // If the model answers without calling any tool while the project is still empty, nudge it once
    // with an explicit "call write_files" instruction before giving up.
    const candidates = [primaryModel, ...fallbackModels];
    let response = null;
    let lastErr = null;
    // A project with no files yet MUST get a tool call; free models sometimes answer with a
    // code dump or an empty completion instead of calling write_files. When that happens,
    // first nudge the SAME model once ("call write_files now"), and only then fall back to a
    // backup model — this keeps the primary free model usable instead of leaving an empty project.
    let nudgeBudget = 2;
    while (!response && !signal?.aborted) {
      let advanced = false;
      for (let mi = 0; mi < candidates.length && !response; mi++) {
        const candidate = candidates[mi];
        while (!response) {
          const left = Math.max(5000, deadline - Date.now());
          let resp;
          try {
            resp = await callModel({
              config: { ...config, model: candidate },
              system,
              messages,
              tools,
              maxTokens: 8192,
              timeoutMs: Math.min(config.llmTimeoutMs || 60_000, left),
              maxAttempts: config.llmMaxAttempts || 4,
              signal,
              onRetry: (info) => emit({ type: 'retry', attempt: info.attempt, maxAttempts: info.maxAttempts, delayMs: info.delayMs, code: info.code, message: info.message, model: candidate }),
            });
          } catch (err) {
            lastErr = err;
            break;
          }
          const hasToolUse = (resp.content || []).some((c) => c.type === 'tool_use');
          if (!hasToolUse && store.listFiles(projectId).length === 0) {
            if (nudgeBudget > 0 && Date.now() < deadline - 15_000) {
              nudgeBudget--;
              const text = (resp.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
              messages.push({ role: 'assistant', content: resp.content?.length ? resp.content : [{ type: 'text', text: text || '好的。' }] });
              messages.push({ role: 'user', content: '你还没有调用工具写入任何文件。请立即调用 write_files 工具创建完整可运行的应用文件（至少包含 index.html），不要在聊天中粘贴代码。' });
              emit({ type: 'thinking', step: step + 1 });
              continue;
            }
            lastErr = new ModelError('模型没有调用工具写入文件', { code: 'no_files', retryable: true });
            break;
          }
          response = resp;
          usedModel = candidate;
          break;
        }
        if (response || signal?.aborted) break;
        if (lastErr?.retryable && mi < candidates.length - 1) {
          emit({ type: 'model_fallback', from: candidate, to: candidates[mi + 1], code: lastErr.code });
          continue;
        }
        break;
      }
      advanced = !!response;
      if (!advanced) break;
    }
    if (!response) {
      if (signal?.aborted) break; // user cancelled mid-request
      // Turn budget exhausted or model still failing: keep whatever files were already written.
      if (Date.now() >= deadline - 5000 || lastErr?.code === 'timeout') {
        timedOut = true;
        break;
      }
      throw lastErr || new Error('模型没有返回响应');
    }

    if (response.usage) {
      usage.input_tokens += response.usage.input_tokens || 0;
      usage.output_tokens += response.usage.output_tokens || 0;
    }

    const content = response.content || [];
    messages.push({ role: 'assistant', content });

    const textParts = content.filter((c) => c.type === 'text').map((c) => c.text);
    if (textParts.length) emit({ type: 'text_delta', text: textParts.join('\n') });

    const toolUses = content.filter((c) => c.type === 'tool_use');
    if (!toolUses.length) {
      finalText = textParts.join('\n').trim();
      break;
    }

    const toolResults = [];
    for (const call of toolUses) {
      if (shouldStop()) break;
      emit({ type: 'tool_start', id: call.id, name: call.name, input: summarizeInput(call.name, call.input) });
      const { ok, result, error, event } = executeTool(store, projectId, call.name, call.input || {});
      if (event) emit(event);
      emit({ type: 'tool_end', id: call.id, name: call.name, ok, detail: ok ? summarizeResult(call.name, result) : error });
      toolResults.push({
        type: 'tool_result',
        tool_use_id: call.id,
        content: ok ? JSON.stringify(result) : JSON.stringify({ error }),
        is_error: !ok,
      });
      // Give the user's preview a beat between multi-file writes.
      await new Promise((r) => setTimeout(r, 120));
    }
    if (!toolResults.length) {
      finalText = textParts.join('\n').trim();
      break;
    }
    messages.push({ role: 'user', content: toolResults });
    if (response.stop_reason === 'end_turn' && !toolUses.length) break;
  }

  const hasFiles = store.listFiles(projectId).length > 0;
  if (!finalText) {
    if (timedOut && (hasFiles || hadFilesBefore)) {
      finalText = '模型响应较慢，本轮已达到时间上限。已生成/修改的文件都已保存，可以继续发送消息让我接着完成，或稍后重试。';
    } else if (timedOut) {
      finalText = '';
    } else {
      finalText = '完成。';
    }
  }
  return { text: finalText, usage, model: usedModel, timedOut };
}

function summarizeInput(name, input = {}) {
  if (name === 'write_files') return { files: (input.files || []).map((f) => ({ path: f.path, bytes: Buffer.byteLength(String(f.content || '')) })) };
  if (name === 'edit_file') return { path: input.path, old: String(input.old_string || '').slice(0, 60) };
  if (name === 'set_project_name') return { name: input.name };
  if (name === 'read_file' || name === 'delete_file') return { path: input.path };
  return {};
}

function summarizeResult(name, result = {}) {
  if (name === 'write_files') return { files: (result.written || []).map((f) => f.path) };
  if (name === 'list_files') return { files: (result.files || []).map((f) => f.path) };
  if (name === 'edit_file') return { path: result.path };
  if (name === 'read_file') return { path: result.path, bytes: result.content?.length ?? 0 };
  return result;
}
