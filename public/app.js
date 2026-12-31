/* Atoms Demo — host UI */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  projects: [],
  project: null, // { ...meta, files, messages, snapshots, collections }
  files: [], // [{ path, content, updated_at }]
  selectedFile: null,
  view: 'preview',
  device: 'desktop',
  streaming: false,
  pendingSteps: [],
  previewReloadTimer: null,
  models: [],
  defaultModel: null,
  designMode: false,
  designSelected: null,
  designCleanup: null,
  consoleLogs: [],
  queue: [],
  pendingAttachments: [],
  codeQuery: '',
  publishBusy: false,
  sandboxAction: 'default',
  sandboxPayload: '{}',
  sandboxResult: null,
};

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...options });
  } catch {
    throw new Error('网络连接失败，请稍后重试');
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `请求失败 (${res.status})`);
  return body?.data;
}

function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), ms);
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Tiny safe markdown renderer: code fences, inline code, bold, line breaks. */
function md(text) {
  const src = String(text || '');
  const fence = /```[^\n]*\n?([\s\S]*?)```/g;
  let html = '';
  let last = 0;
  let m;
  const inline = (chunk) => esc(chunk)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>');
  while ((m = fence.exec(src))) {
    html += inline(src.slice(last, m.index));
    html += `<pre><code>${esc(m[1].replace(/\n$/, ''))}</code></pre>`;
    last = fence.lastIndex;
  }
  html += inline(src.slice(last));
  return html;
}

function timeLabel(ts) {
  const d = new Date(ts);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* ---------- Init ---------- */
async function init() {
  // Bind all handlers synchronously first, so a slow/failed first API call (e.g. cold start)
  // can never leave buttons like 「新建应用」 without listeners.
  $('#btnNew').addEventListener('click', () => { state.project = null; renderAll(); });
  $('#btnToggleSidebar').addEventListener('click', () => $('#sidebar').classList.toggle('open'));

  // welcome ideas
  $$('#ideas .idea').forEach((b) => b.addEventListener('click', () => {
    $('#welcomeInput').value = b.dataset.prompt;
    autoGrow($('#welcomeInput'));
    $('#welcomeInput').focus();
  }));
  bindComposer($('#welcomeInput'), $('#welcomeSend'), submitWelcome);
  bindComposer($('#chatInput'), $('#chatSend'), submitChat);
  $('#chatStop').addEventListener('click', cancelGeneration);

  // tabs / device
  $$('#viewTabs .tab').forEach((t) => t.addEventListener('click', () => setView(t.dataset.view)));
  $$('#deviceToggle button').forEach((b) => b.addEventListener('click', () => setDevice(b.dataset.device)));
  $('#btnReload').addEventListener('click', () => reloadPreview(true));
  $('#btnExport').addEventListener('click', exportApp);
  $('#btnOpenNew').addEventListener('click', () => {
    if (state.project) window.open(`/preview/${state.project.id}/`, '_blank');
  });
  $('#projTitle').addEventListener('click', renameProject);

  // attachments
  $('#chatAttach').addEventListener('click', () => $('#chatFile').click());
  $('#chatFile').addEventListener('change', onPickFiles);

  // design mode / console / publish / model / code search
  $('#btnDesign').addEventListener('click', () => toggleDesignMode(!state.designMode));
  $('#btnPublish').addEventListener('click', openPublishModal);
  $('#publishClose').addEventListener('click', closePublishModal);
  $('#publishModal').addEventListener('click', (e) => { if (e.target.id === 'publishModal') closePublishModal(); });
  $('#modelSelect').addEventListener('change', onModelChange);
  $('#codeSearch').addEventListener('input', (e) => { state.codeQuery = e.target.value.trim(); renderCodeView(); });
  $('#previewFrame').addEventListener('load', () => { if (state.designMode) attachDesignListeners(); });

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'atoms:preview-error') {
      pushConsoleLog('error', d.message + (d.line ? ` (line ${d.line}${d.col ? ':' + d.col : ''})` : ''));
      showPreviewToast(`预览页报错：${d.message}`);
    } else if (d.type === 'atoms:preview-console') {
      pushConsoleLog(d.level || 'error', d.message);
    }
  });

  // Network calls last: UI is already interactive even if the server is still waking up.
  checkHealth();
  loadProjectsWithRetry();
}

async function loadProjectsWithRetry(attempt = 0) {
  try {
    await refreshProjects();
  } catch (err) {
    if (attempt < 3) {
      toast(`加载应用列表失败，正在重试…（${err.message}）`, 1800);
      setTimeout(() => loadProjectsWithRetry(attempt + 1), 1500 * (attempt + 1));
    } else {
      toast(`加载应用列表失败：${err.message}，请刷新页面重试`, 4000);
      renderProjectList();
    }
  }
}

async function checkHealth() {
  try {
    const h = await fetch('/api/health').then((r) => r.json());
    const el = $('#llmStatus');
    el.classList.remove('ok', 'err');
    state.models = Array.isArray(h.models) && h.models.length ? h.models : [h.model];
    state.defaultModel = h.model;
    renderModelSelect();
    if (h.llmConfigured) {
      el.classList.add('ok');
      $('.txt', el).textContent = `模型已就绪 · ${h.model}`;
    } else {
      el.classList.add('err');
      $('.txt', el).textContent = '未配置模型 API Key';
    }
  } catch {
    $('#llmStatus').classList.add('err');
    $('.txt', $('#llmStatus')).textContent = '无法连接服务';
  }
}

function bindComposer(input, btn, onSubmit) {
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      onSubmit();
    }
  });
  input.addEventListener('input', () => autoGrow(input));
  btn.addEventListener('click', onSubmit);
}

function autoGrow(el) {
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
}

/* ---------- Projects ---------- */
async function refreshProjects() {
  state.projects = await api('/api/projects');
  renderProjectList();
}

function renderProjectList() {
  const list = $('#projectList');
  if (!state.projects.length) {
    list.innerHTML = '<div class="proj-empty">还没有应用，点击上方「新建应用」或直接输入想法开始。</div>';
    return;
  }
  list.innerHTML = state.projects.map((p) => `
    <button class="proj-item ${state.project?.id === p.id ? 'active' : ''}" data-id="${p.id}">
      <svg viewBox="0 0 24 24" width="15" height="15"><rect x="4" y="4" width="16" height="16" rx="3.5" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M4.5 9h15" stroke="currentColor" stroke-width="1.8"/></svg>
      <span class="p-name">${esc(p.name)}</span>
      <span class="p-del" data-del="${p.id}" title="删除">
        <svg viewBox="0 0 24 24" width="13" height="13"><path d="M4 7h16M9 7V5h6v2M6 7l1 12h10l1-12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>
      </span>
    </button>`).join('');
  $$('.proj-item', list).forEach((el) => el.addEventListener('click', (e) => {
    if (e.target.closest('.p-del')) return;
    openProject(el.dataset.id);
  }));
  $$('.p-del', list).forEach((el) => el.addEventListener('click', async (e) => {
    e.stopPropagation();
    const id = el.dataset.del;
    const p = state.projects.find((x) => x.id === id);
    if (!confirm(`删除应用「${p?.name || id}」？此操作不可恢复。`)) return;
    try {
      await api(`/api/projects/${id}`, { method: 'DELETE' });
      if (state.project?.id === id) state.project = null;
      await refreshProjects();
      renderAll();
      toast('已删除');
    } catch (err) {
      toast(err.message);
    }
  }));
}

async function openProject(id) {
  try {
    const data = await api(`/api/projects/${id}`);
    state.project = data;
    state.files = await api(`/api/projects/${id}/files`);
    state.selectedFile = state.files.find((f) => f.path === 'index.html')?.path || state.files[0]?.path || null;
    state.pendingSteps = [];
    state.queue = [];
    state.pendingAttachments = [];
    state.consoleLogs = [];
    state.codeQuery = '';
    state.designSelected = null;
    $('#codeSearch').value = '';
    toggleDesignMode(false, true);
    renderQueue();
    renderAttachChips();
    updateConsoleBadge();
    $('#sidebar').classList.remove('open');
    renderAll();
    reloadPreview();
    scrollChatToBottom();
  } catch (err) {
    toast(err.message);
  }
}

function renderAll() {
  renderProjectList();
  const hasProject = Boolean(state.project);
  $('#welcome').classList.toggle('hidden', hasProject);
  $('#workspace').classList.toggle('hidden', !hasProject);
  if (!hasProject) return;
  renderTopbar();
  renderChat();
  renderStage();
}

function renderTopbar() {
  const p = state.project;
  $('#projTitle').textContent = p.name || '未命名应用';
  const fileCount = state.files.length;
  const dataCount = (p.collections || []).reduce((s, c) => s + c.count, 0);
  $('#projMeta').textContent = `${fileCount} 个文件 · ${dataCount} 条数据`;
  renderModelSelect();
  const pub = p.publication;
  const btn = $('#btnPublish');
  btn.classList.toggle('live', Boolean(pub));
  btn.textContent = pub ? '已发布' : '发布';
  btn.title = pub ? `公开链接：${location.origin}/s/${pub.slug}/` : '发布应用，获得公开访问链接';
  if (dataCount === 0 && state.files.length) {
    api(`/api/projects/${p.id}`).then((d) => { if (state.project?.id === d.id) { state.project.collections = d.collections; $('#projMeta').textContent = `${state.files.length} 个文件 · ${d.collections.reduce((s, c) => s + c.count, 0)} 条数据`; } }).catch(() => {});
  }
}

async function renameProject() {
  if (!state.project) return;
  const name = prompt('应用名称', state.project.name);
  if (!name || name.trim() === state.project.name) return;
  try {
    const updated = await api(`/api/projects/${state.project.id}`, { method: 'PATCH', body: JSON.stringify({ name: name.trim() }) });
    state.project.name = updated.name;
    await refreshProjects();
    renderAll();
  } catch (err) {
    toast(err.message);
  }
}

/* ---------- Welcome submit ---------- */
async function submitWelcome() {
  const input = $('#welcomeInput');
  const text = input.value.trim();
  if (!text || state.streaming) return;
  try {
    const project = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: '生成中…' }) });
    input.value = '';
    autoGrow(input);
    await refreshProjects();
    state.project = { ...project, files: [], messages: [], snapshots: [], collections: [] };
    state.files = [];
    renderAll();
    await submitChat(text);
  } catch (err) {
    toast(err.message);
  }
}

/* ---------- Chat ---------- */
function renderChat() {
  const scroll = $('#chatScroll');
  const msgs = state.project?.messages || [];
  if (!msgs.length) {
    scroll.innerHTML = `<div class="empty-hint">描述你想要的网页应用，Atoms 会生成代码并实时预览。<br>例如：「做一个待办清单」「做一个记账本」</div>`;
    return;
  }
  scroll.innerHTML = '';
  for (const m of msgs) scroll.appendChild(renderMessage(m));
  scrollChatToBottom();
}

function renderMessage(m) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${m.role}`;
  if (m.role === 'user') {
    const text = typeof m.content === 'string' ? m.content : m.content?.text || '';
    const atts = typeof m.content === 'object' ? m.content?.attachments || [] : [];
    const attHtml = atts.length
      ? `<div class="msg-attachments">${atts.map((a) => `<span>📎 ${esc(a.name)}</span>`).join('')}</div>`
      : '';
    wrap.innerHTML = `${attHtml}<div class="body">${esc(text)}</div>`;
    return wrap;
  }
  const c = typeof m.content === 'string' ? { text: m.content } : m.content || {};
  wrap.innerHTML = `<div class="avatar">✦</div><div class="body"></div>`;
  const body = $('.body', wrap);
  const stepsEl = document.createElement('div');
  stepsEl.className = 'steps';
  const textEl = document.createElement('div');
  textEl.className = 'msg-text';
  textEl.innerHTML = md(c.text || '');
  if (c.steps?.length) {
    renderStepsFromHistory(stepsEl, c.steps);
    body.appendChild(stepsEl);
  }
  body.appendChild(textEl);
  if (c.usage && (c.usage.input_tokens || c.usage.output_tokens)) {
    const u = document.createElement('div');
    u.className = 'msg-usage';
    u.textContent = usageLabel(c.usage, c.model);
    body.appendChild(u);
  }
  wrap._textEl = textEl;
  return wrap;
}

function renderStepsFromHistory(el, steps) {
  el.innerHTML = '';
  const ends = new Map();
  for (const s of steps) if (s.type === 'tool_end') ends.set(s.id, s);
  for (const s of steps) {
    if (s.type === 'tool_start') {
      const end = ends.get(s.id);
      el.appendChild(stepRow(s.name, s.input, end ? end.ok : false, end?.detail));
    }
  }
}

function stepLabel(name, input = {}) {
  switch (name) {
    case 'write_files': {
      const files = (input.files || []).map((f) => f.path);
      return { icon: '✎', text: `写入 ${files.length} 个文件`, files };
    }
    case 'edit_file': return { icon: '✎', text: `修改 ${input.path || ''}`, files: [] };
    case 'read_file': return { icon: '👁', text: `读取 ${input.path || ''}`, files: [] };
    case 'list_files': return { icon: '▤', text: '查看文件列表', files: [] };
    case 'delete_file': return { icon: '✕', text: `删除 ${input.path || ''}`, files: [] };
    case 'set_project_name': return { icon: '🏷', text: `命名应用：${input.name || ''}`, files: [] };
    default: return { icon: '⚙', text: name, files: [] };
  }
}

function stepRow(name, input, ok, detail) {
  const row = document.createElement('div');
  row.className = `step ${ok === null ? 'running' : ok ? 'done' : 'error'}`;
  const { icon, text, files } = stepLabel(name, input);
  const fileNames = (detail?.files && detail.files.length ? detail.files : files).map((f) => `<span class="s-file">${esc(f)}</span>`).join('、');
  row.innerHTML = `<span class="s-icon">${ok === null ? '◌' : ok ? '✓' : '✕'}</span><span class="s-text">${esc(text)}${fileNames ? '：' + fileNames : ''}</span>`;
  return row;
}

function scrollChatToBottom() {
  const el = $('#chatScroll');
  el.scrollTop = el.scrollHeight;
}

async function submitChat(prefilled, attachmentsOverride) {
  const input = $('#chatInput');
  const text = (typeof prefilled === 'string' ? prefilled : input.value).trim();
  if (!text || !state.project) return;
  const attachments = Array.isArray(attachmentsOverride)
    ? attachmentsOverride.slice()
    : (typeof prefilled === 'string' ? [] : state.pendingAttachments.slice());
  if (typeof prefilled !== 'string') {
    input.value = '';
    autoGrow(input);
    if (!attachmentsOverride) { state.pendingAttachments = []; renderAttachChips(); }
  }
  if (state.streaming) {
    state.queue.push({ text, attachments });
    renderQueue();
    toast('已加入队列，当前任务完成后自动发送');
    return;
  }

  // Design mode: prepend the selected element context to the prompt.
  let finalText = text;
  if (state.designSelected && typeof prefilled !== 'string') {
    finalText = designPrompt(state.designSelected, text);
    state.designSelected = null;
    renderDesignSelection();
    toggleDesignMode(false);
  }

  // optimistic user bubble
  const scroll = $('#chatScroll');
  if (state.project.messages.length === 0) scroll.innerHTML = '';
  const userMsg = { role: 'user', content: { kind: 'user', text, attachments: attachments.map((a) => ({ id: a.id, name: a.name, mime: a.mime, size: a.size })) } };
  state.project.messages.push(userMsg);
  scroll.appendChild(renderMessage(userMsg));

  // streaming assistant bubble
  const assistant = renderMessage({ role: 'assistant', content: { kind: 'assistant', text: '' } });
  const body = $('.body', assistant);
  const thinking = document.createElement('div');
  thinking.className = 'thinking';
  thinking.innerHTML = `<div class="dots"><span></span><span></span><span></span></div><span>Atoms 正在思考…</span>`;
  body.insertBefore(thinking, body.firstChild);
  assistant.classList.add('streaming');
  scroll.appendChild(assistant);
  scrollChatToBottom();

  setStreaming(true);
  state.pendingSteps = [];
  const stepsWrap = document.createElement('div');
  stepsWrap.className = 'steps hidden';
  body.insertBefore(stepsWrap, body.lastChild);

  let streamingText = '';
  const textEl = assistant._textEl;

  const handleEvent = (ev) => {
    if (ev.type === 'thinking') {
      thinking.querySelector('span:last-child').textContent = 'Atoms 正在思考…';
    } else if (ev.type === 'text_delta') {
      streamingText += (streamingText ? '\n' : '') + ev.text;
      textEl.innerHTML = md(streamingText);
      scrollChatToBottom();
    } else if (ev.type === 'tool_start') {
      thinking.classList.add('hidden');
      stepsWrap.classList.remove('hidden');
      const row = stepRow(ev.name, ev.input, null);
      row.dataset.id = ev.id;
      stepsWrap.appendChild(row);
      scrollChatToBottom();
    } else if (ev.type === 'tool_end') {
      const row = $(`.step[data-id="${ev.id}"]`, stepsWrap);
      if (row) row.replaceWith(attachId(stepRow(ev.name, {}, ev.ok, ev.detail), ev.id));
      scrollChatToBottom();
    } else if (ev.type === 'project_name') {
      state.project.name = ev.name;
      renderTopbar();
    } else if (ev.type === 'files_written') {
      schedulePreviewReload();
    } else if (ev.type === 'retry') {
      const label = ev.code === 'rate_limit' ? '模型限流' : ev.code === 'timeout' ? '模型超时' : '模型响应异常';
      const secs = Math.max(0.1, Math.round((ev.delayMs || 0) / 100) / 10);
      thinking.querySelector('span:last-child').textContent = `${label}，${secs} 秒后自动重试（第 ${ev.attempt}/${ev.maxAttempts} 次）…`;
    } else if (ev.type === 'model_fallback') {
      thinking.querySelector('span:last-child').textContent = `主模型不可用，已切换备用模型 ${ev.to} 继续…`;
    } else if (ev.type === 'done') {
      state.project.snapshots = ev.snapshots || state.project.snapshots;
      state.project.messages.push({ role: 'assistant', content: { kind: 'assistant', text: ev.text, usage: ev.usage, model: ev.model }, id: ev.message });
      finishStreaming(assistant, ev.text, stepsWrap);
      if (ev.usage && (ev.usage.input_tokens || ev.usage.output_tokens)) {
        const u = document.createElement('div');
        u.className = 'msg-usage';
        u.textContent = usageLabel(ev.usage, ev.model);
        body.appendChild(u);
      }
      schedulePreviewReload();
      refreshFilesAndMeta();
      refreshProjects();
    } else if (ev.type === 'error') {
      finishStreaming(assistant, `❌ ${ev.error}`, stepsWrap);
      if (ev.projectRemoved) {
        // Nothing was generated: the empty project was cleaned up on the server.
        state.project = null;
        state.files = [];
        state.queue = [];
        state.sandboxResult = null;
        refreshProjects().then(() => renderAll()).catch(() => renderAll());
        toast(ev.error, 5000);
      } else {
        // Partial files were kept: refresh so the user sees what was saved.
        schedulePreviewReload();
        refreshFilesAndMeta();
      }
    } else if (ev.type === 'stopped') {
      finishStreaming(assistant, streamingText || '（已停止生成）', stepsWrap);
    }
  };
  const attachId = (row, id) => { row.dataset.id = id; return row; };

  try {
    const model = $('#modelSelect')?.value || undefined;
    const res = await fetch(`/api/projects/${state.project.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: finalText, attachments: attachments.map((a) => a.id), model }),
    });
    if (!res.ok) {
      const bodyJson = await res.json().catch(() => ({}));
      throw new Error(bodyJson.error || `请求失败 (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const chunk = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) continue;
          try {
            handleEvent(JSON.parse(line.slice(5).trim()));
          } catch (e) {
            console.warn('bad event', e);
          }
        }
      }
    }
  } catch (err) {
    if (!assistant._finished) finishStreaming(assistant, `❌ ${err.message}`, stepsWrap);
  } finally {
    setStreaming(false);
    thinking.classList.add('hidden');
    if (!assistant._finished) finishStreaming(assistant, streamingText || '（已停止）', stepsWrap);
    setTimeout(drainQueue, 80);
  }
}

function drainQueue() {
  if (state.streaming || !state.project || !state.queue.length) return;
  const next = state.queue.shift();
  renderQueue();
  submitChat(next.text, next.attachments || []);
}

function finishStreaming(assistant, text, stepsWrap) {
  if (assistant._finished) return;
  assistant._finished = true;
  assistant.classList.remove('streaming');
  assistant._textEl.innerHTML = md(text);
  if (stepsWrap) stepsWrap.classList.add('hidden');
}

function setStreaming(on) {
  state.streaming = on;
  $('#chatSend').classList.toggle('hidden', false);
  $('#chatSend').title = on ? '加入队列' : '发送';
  $('#chatStop').classList.toggle('hidden', !on);
  $('#chatInput').disabled = false;
  $('#chatInput').placeholder = on
    ? '正在生成中，输入新需求会加入队列，完成后自动发送…'
    : '继续描述修改需求，例如：加一个按优先级排序的功能…';
}

async function cancelGeneration() {
  if (!state.project) return;
  try {
    await api(`/api/projects/${state.project.id}/cancel`, { method: 'POST' });
  } catch { /* ignore */ }
}

async function refreshFilesAndMeta() {
  if (!state.project) return;
  const id = state.project.id;
  try {
    state.files = await api(`/api/projects/${id}/files`);
    const meta = await api(`/api/projects/${id}`);
    if (state.project?.id !== id) return;
    state.project.snapshots = meta.snapshots;
    state.project.collections = meta.collections;
    state.project.name = meta.name;
    state.project.publication = meta.publication;
    state.project.model = meta.model;
    if (!state.selectedFile || !state.files.some((f) => f.path === state.selectedFile)) {
      state.selectedFile = state.files.find((f) => f.path === 'index.html')?.path || state.files[0]?.path || null;
    }
    renderTopbar();
    renderStage();
  } catch { /* ignore */ }
}

/* ---------- Views ---------- */
function setView(view) {
  state.view = view;
  $$('#viewTabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  if (view === 'data') renderDataView();
  if (view === 'history') renderHistoryView();
  if (view === 'code') renderCodeView();
  if (view === 'console') renderConsoleView();
  if (view === 'sandbox') renderSandboxView();
}

function setDevice(device) {
  state.device = device;
  $$('#deviceToggle button').forEach((b) => b.classList.toggle('active', b.dataset.device === device));
  $('#deviceFrame').classList.toggle('mobile', device === 'mobile');
}

function renderStage() {
  if (state.view === 'code') renderCodeView();
  if (state.view === 'data') renderDataView();
  if (state.view === 'history') renderHistoryView();
  if (state.view === 'console') renderConsoleView();
  if (state.view === 'sandbox') renderSandboxView();
}

/* ---------- Preview ---------- */
function reloadPreview(showToast = false) {
  if (!state.project) return;
  detachDesignListeners();
  state.consoleLogs = [];
  state.designSelected = null;
  updateConsoleBadge();
  renderDesignSelection();
  if (state.view === 'console') renderConsoleView();
  const iframe = $('#previewFrame');
  const src = `/preview/${state.project.id}/?t=${Date.now()}`;
  iframe.src = src;
  if (showToast) showPreviewToast('已刷新预览');
  hidePreviewToast();
}

function schedulePreviewReload() {
  clearTimeout(state.previewReloadTimer);
  state.previewReloadTimer = setTimeout(() => reloadPreview(), 500);
}

function showPreviewToast(msg) {
  const el = $('#previewToast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showPreviewToast._t);
  showPreviewToast._t = setTimeout(() => hidePreviewToast(), 4500);
}
function hidePreviewToast() {
  $('#previewToast').classList.add('hidden');
}

function renderCodeView() {
  const tree = $('#fileTree');
  const view = $('#codeView');
  const q = state.codeQuery;
  if (!state.files.length) {
    tree.innerHTML = '';
    view.innerHTML = '<span class="empty-hint">还没有代码文件</span>';
    return;
  }
  if (q) {
    // project-wide search: file name / path / content
    const ql = q.toLowerCase();
    const results = [];
    for (const f of state.files) {
      const lines = String(f.content || '').split('\n');
      const pathHit = f.path.toLowerCase().includes(ql);
      let hits = 0;
      lines.forEach((line, i) => {
        if (hits >= 20) return;
        if (line.toLowerCase().includes(ql)) {
          hits++;
          results.push({ path: f.path, line: i + 1, text: line.trim().slice(0, 120), pathHit });
        }
      });
      if (pathHit && hits === 0) results.push({ path: f.path, line: 0, text: '（文件名匹配）', pathHit: true });
    }
    if (!results.length) {
      tree.innerHTML = `<div class="empty-hint" style="padding:14px 8px">没有匹配「${esc(q)}」的结果</div>`;
    } else {
      tree.innerHTML = results.slice(0, 60).map((r) => `
        <button class="search-result" data-path="${esc(r.path)}" data-line="${r.line}">
          <span class="sr-path">${esc(r.path)}${r.line ? `:${r.line}` : ''}</span>
          <span class="sr-line">${highlight(r.text, q)}</span>
        </button>`).join('');
      $$('.search-result', tree).forEach((b) => b.addEventListener('click', () => {
        state.selectedFile = b.dataset.path;
        renderCodeView();
        const line = Number(b.dataset.line || 0);
        if (line > 0) view.scrollTop = Math.max(0, (line - 2) * 20);
      }));
    }
    const file = state.files.find((f) => f.path === state.selectedFile) || state.files[0];
    if (file) {
      view.innerHTML = file.content.split('\n').map((l) => highlight(l, q)).join('\n');
    }
    return;
  }
  tree.innerHTML = state.files.map((f) => `
    <button class="file-item ${f.path === state.selectedFile ? 'active' : ''}" data-path="${esc(f.path)}">
      <svg viewBox="0 0 24 24" width="13" height="13"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" stroke="currentColor" stroke-width="1.7" fill="none"/><path d="M14 3v5h5" stroke="currentColor" stroke-width="1.7" fill="none"/></svg>
      ${esc(f.path)}
    </button>`).join('');
  $$('.file-item', tree).forEach((b) => b.addEventListener('click', () => {
    state.selectedFile = b.dataset.path;
    renderCodeView();
  }));
  const file = state.files.find((f) => f.path === state.selectedFile) || state.files[0];
  view.textContent = file ? file.content : '';
}

function highlight(text, q) {
  const src = String(text ?? '');
  if (!q) return esc(src);
  const lower = src.toLowerCase();
  const needle = q.toLowerCase();
  let out = '';
  let i = 0;
  while (true) {
    const idx = lower.indexOf(needle, i);
    if (idx === -1) { out += esc(src.slice(i)); break; }
    out += esc(src.slice(i, idx)) + '<mark>' + esc(src.slice(idx, idx + q.length)) + '</mark>';
    i = idx + q.length;
  }
  return out;
}

/* ---------- Data explorer ---------- */
async function renderDataView() {
  const root = $('#dataView');
  if (!state.project) return;
  let collections = state.project.collections || [];
  try {
    const meta = await api(`/api/projects/${state.project.id}`);
    collections = meta.collections;
    state.project.collections = collections;
    renderTopbar();
  } catch { /* ignore */ }
  if (!collections.length) {
    root.innerHTML = `<div class="empty-hint">还没有应用数据。<br>让生成的应用保存数据（比如新增一条待办/笔记），这里就会出现持久化内容。</div>`;
    return;
  }
  root.innerHTML = '';
  for (const c of collections) {
    const records = await api(`/api/projects/${state.project.id}/data/${encodeURIComponent(c.collection)}`);
    const sec = document.createElement('div');
    sec.className = 'data-section';
    sec.innerHTML = `
      <div class="data-section-head">
        <span class="c-name">${esc(c.collection)}</span>
        <span class="c-count">${records.length} 条记录</span>
      </div>
      <div class="record-list">
        ${records.map((r) => {
          const { id, created_at, updated_at, ...rest } = r;
          const pairs = Object.entries(rest).map(([k, v]) => `<b>${esc(k)}</b>: ${esc(typeof v === 'object' ? JSON.stringify(v) : String(v))}`).join(' · ');
          return `<div class="record" data-id="${id}">
            <div class="record-key"><span style="color:var(--text-3)">${esc(id)}</span><br>${pairs}</div>
            <button class="record-del" title="删除记录">
              <svg viewBox="0 0 24 24" width="14" height="14"><path d="M4 7h16M9 7V5h6v2M6 7l1 12h10l1-12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>
            </button>
          </div>`;
        }).join('') || '<div class="empty-hint">空</div>'}
      </div>`;
    $$('.record-del', sec).forEach((b) => b.addEventListener('click', async () => {
      const id = b.closest('.record').dataset.id;
      if (!confirm(`删除记录 ${id}？`)) return;
      await api(`/api/projects/${state.project.id}/data/${encodeURIComponent(c.collection)}/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await renderDataView();
      toast('已删除记录');
    }));
    root.appendChild(sec);
  }
}

/* ---------- History ---------- */
async function renderHistoryView() {
  const root = $('#historyView');
  if (!state.project) return;
  try {
    const meta = await api(`/api/projects/${state.project.id}`);
    state.project.snapshots = meta.snapshots;
  } catch { /* ignore */ }
  const snaps = state.project.snapshots || [];
  root.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
      <div style="color:var(--text-2);font-size:13px">每次对话修改前会自动存档，可一键回滚到任意版本。</div>
      <button class="btn-sm primary" id="btnSnapshot">＋ 保存当前版本</button>
    </div>
    <div class="history-list"></div>`;
  const list = $('.history-list', root);
  if (!snaps.length) {
    list.innerHTML = '<div class="empty-hint">暂无历史版本</div>';
  } else {
    list.innerHTML = snaps.map((s) => `
      <div class="history-item" data-id="${s.id}">
        <div class="h-info">
          <span class="h-label">${esc(s.label)}</span>
          <span class="h-time">${timeLabel(s.created_at)} · ${s.file_count} 个文件</span>
        </div>
        <button class="btn-sm" data-restore="${s.id}">恢复此版本</button>
      </div>`).join('');
    $$('[data-restore]', list).forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('恢复到此版本？当前文件将被替换。')) return;
      try {
        const r = await api(`/api/projects/${state.project.id}/snapshots/${b.dataset.restore}/restore`, { method: 'POST' });
        toast(`已恢复（${r.restored} 个文件）`);
        await refreshFilesAndMeta();
        reloadPreview();
        renderHistoryView();
      } catch (err) {
        toast(err.message);
      }
    }));
  }
  $('#btnSnapshot').addEventListener('click', async () => {
    try {
      await api(`/api/projects/${state.project.id}/snapshots`, { method: 'POST', body: JSON.stringify({ label: `手动存档 ${new Date().toLocaleTimeString('zh-CN')}` }) });
      await renderHistoryView();
      toast('已保存版本');
    } catch (err) {
      toast(err.message);
    }
  });
}

function exportApp() {
  if (!state.project || !state.files.length) return toast('还没有可导出的应用');
  const index = state.files.find((f) => f.path === 'index.html');
  if (!index) return toast('缺少 index.html');
  const blob = new Blob([index.content], { type: 'text/html; charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(state.project.name || 'app').replace(/[^\w一-龥-]+/g, '_')}.html`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast('已导出 index.html');
}

/* ---------- Model selection & usage ---------- */
function renderModelSelect() {
  const sel = $('#modelSelect');
  if (!sel) return;
  if (!state.models.length) { sel.classList.add('hidden'); return; }
  sel.classList.remove('hidden');
  const current = state.project?.model || state.defaultModel || state.models[0];
  sel.innerHTML = state.models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
  if (state.models.includes(current)) sel.value = current;
}

async function onModelChange() {
  if (!state.project) return;
  const model = $('#modelSelect').value;
  try {
    const updated = await api(`/api/projects/${state.project.id}`, { method: 'PATCH', body: JSON.stringify({ model }) });
    state.project.model = updated.model;
    toast(`已切换模型：${model}`);
  } catch (err) {
    toast(err.message);
  }
}

function usageLabel(usage, model) {
  const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
  return `${model ? `${model} · ` : ''}↑ ${fmt(usage.input_tokens)} ↓ ${fmt(usage.output_tokens)} tokens`;
}

/* ---------- Prompt queue ---------- */
function renderQueue() {
  const bar = $('#queueBar');
  if (!state.queue.length) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = state.queue.map((q, i) => `
    <span class="queue-chip">
      <span class="q-wait">排队 ${i + 1}</span>
      <span class="q-text">${esc(q.text)}</span>
      <button data-q="${i}" title="移出队列">✕</button>
    </span>`).join('');
  $$('button[data-q]', bar).forEach((b) => b.addEventListener('click', () => {
    state.queue.splice(Number(b.dataset.q), 1);
    renderQueue();
  }));
}

/* ---------- Attachments ---------- */
function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('读取文件失败'));
    r.readAsDataURL(file);
  });
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}

async function onPickFiles(e) {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  if (!files.length || !state.project) return;
  for (const file of files) {
    try {
      if (file.size > 2_500_000) { toast(`「${file.name}」过大（上限约 3MB）`); continue; }
      const isImage = file.type.startsWith('image/');
      let data;
      if (isImage) {
        const url = await readAsDataURL(file);
        data = url.slice(url.indexOf(',') + 1);
      } else {
        data = await file.text();
      }
      const created = await api(`/api/projects/${state.project.id}/attachments`, {
        method: 'POST',
        body: JSON.stringify({ name: file.name, mime: file.type || (isImage ? 'image/png' : 'text/plain'), data }),
      });
      state.pendingAttachments.push(created);
      renderAttachChips();
      toast(`已添加附件：${file.name}`);
    } catch (err) {
      toast(err.message);
    }
  }
}

function renderAttachChips() {
  const box = $('#attachChips');
  if (!state.pendingAttachments.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  box.innerHTML = state.pendingAttachments.map((a) => `
    <span class="attach-chip">
      <span>${String(a.mime || '').startsWith('image/') ? '🖼' : '📄'}</span>
      <span class="f-name">${esc(a.name)}</span>
      <span class="f-size">${fmtBytes(a.size)}</span>
      <button data-a="${esc(a.id)}" title="移除附件">✕</button>
    </span>`).join('');
  $$('button[data-a]', box).forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.a;
    state.pendingAttachments = state.pendingAttachments.filter((x) => x.id !== id);
    renderAttachChips();
    try { await api(`/api/projects/${state.project.id}/attachments/${id}`, { method: 'DELETE' }); } catch { /* ignore */ }
  }));
}

/* ---------- Preview console + Resolve ---------- */
function pushConsoleLog(level, message) {
  if (!message) return;
  state.consoleLogs.push({ level, message: String(message), ts: Date.now() });
  if (state.consoleLogs.length > 100) state.consoleLogs.shift();
  updateConsoleBadge();
  if (state.view === 'console') renderConsoleView();
}

function updateConsoleBadge() {
  const badge = $('#consoleBadge');
  if (!badge) return;
  const errors = state.consoleLogs.filter((l) => l.level === 'error').length;
  badge.textContent = String(errors);
  badge.classList.toggle('hidden', errors === 0);
}

function renderConsoleView() {
  const root = $('#consoleView');
  const logs = state.consoleLogs;
  const errors = logs.filter((l) => l.level === 'error');
  root.innerHTML = `
    <div class="console-head">
      <div class="c-info">${logs.length ? `预览运行日志 ${logs.length} 条，其中错误 ${errors.length} 条` : '暂无预览日志。页面报错或 console.error 会实时显示在这里。'}</div>
      <div class="c-actions">
        <button class="btn-sm" id="btnConsoleClear" ${logs.length ? '' : 'disabled'}>清空</button>
        <button class="btn-sm primary" id="btnResolve" ${errors.length ? '' : 'disabled'} title="把错误发给 Agent 自动修复">✦ 一键修复</button>
      </div>
    </div>
    <div class="console-list">
      ${logs.length ? logs.map((l) => `<div class="console-item ${l.level === 'error' ? '' : 'info'}"><span class="ci-time">${timeLabel(l.ts)}</span><span>${esc(l.message)}</span></div>`).join('') : '<div class="empty-hint">没有日志</div>'}
    </div>`;
  $('#btnConsoleClear').addEventListener('click', () => {
    state.consoleLogs = [];
    updateConsoleBadge();
    renderConsoleView();
  });
  $('#btnResolve').addEventListener('click', resolvePreviewErrors);
}

/* ---------- Backend sandbox ---------- */
function formatSandboxResult(res) {
  const lines = [`${res.ok ? '✓ 成功' : '✗ 失败'} · 耗时 ${res.durationMs}ms（独立子进程，超时/内存受限）`];
  if (res.error) lines.push(`错误: ${res.error}`);
  if (res.logs && res.logs.length) lines.push(`日志:\n${res.logs.map((l) => `[${l.level}] ${l.message}`).join('\n')}`);
  if (res.ok) lines.push(`返回值:\n${JSON.stringify(res.result, null, 2)}`);
  return lines.join('\n');
}

function renderSandboxView() {
  const root = $('#sandboxView');
  if (!root) return;
  const hasServer = state.files.some((f) => f.path === 'server.js');
  const res = state.sandboxResult;
  root.innerHTML = `
    <div class="sandbox-head">
      <div>${hasServer
        ? '后端逻辑 <b>server.js</b> 在<strong>独立子进程</strong>中执行：node:vm 沙箱（无 process / require / fs / 网络）、3 秒超时、128MB 内存上限；<code>env.data</code> 与前端共享同一份持久化数据。'
        : '当前项目没有 <b>server.js</b> 后端逻辑文件。让 Agent 生成带服务端逻辑的应用后，可在这里直接运行它的 handle(req, env)。'}</div>
    </div>
    <div class="sandbox-form">
      <label for="sandboxAction">action</label>
      <input id="sandboxAction" value="${esc(state.sandboxAction)}" placeholder="default" ${hasServer ? '' : 'disabled'}>
      <label for="sandboxPayload">payload (JSON)</label>
      <textarea id="sandboxPayload" rows="3" ${hasServer ? '' : 'disabled'}>${esc(state.sandboxPayload)}</textarea>
      <div><button class="btn-sm primary" id="btnSandboxRun" ${hasServer ? '' : 'disabled'}>▶ 在沙箱中运行</button></div>
    </div>
    ${res ? `<div class="sandbox-result ${res.ok ? 'ok' : 'err'}">${esc(formatSandboxResult(res))}</div>` : ''}`;
  $('#sandboxAction').addEventListener('input', (e) => { state.sandboxAction = e.target.value; });
  $('#sandboxPayload').addEventListener('input', (e) => { state.sandboxPayload = e.target.value; });
  $('#btnSandboxRun').addEventListener('click', runSandboxAction);
}

async function runSandboxAction() {
  if (!state.project) return;
  let payload;
  try {
    payload = JSON.parse(state.sandboxPayload || 'null');
  } catch {
    toast('payload 不是合法的 JSON');
    return;
  }
  state.sandboxAction = ($('#sandboxAction').value || 'default').trim() || 'default';
  const btn = $('#btnSandboxRun');
  if (btn) { btn.disabled = true; btn.textContent = '运行中…'; }
  try {
    const res = await api(`/api/projects/${state.project.id}/sandbox/run`, {
      method: 'POST',
      body: JSON.stringify({ action: state.sandboxAction, payload }),
    });
    state.sandboxResult = res;
    renderSandboxView();
    if (res.ok) refreshFilesAndMeta();
  } catch (err) {
    state.sandboxResult = { ok: false, error: err.message, durationMs: 0, logs: [] };
    renderSandboxView();
    toast(err.message);
  }
}

function resolvePreviewErrors() {
  const errors = state.consoleLogs.filter((l) => l.level === 'error');
  if (!errors.length || !state.project) return;
  const lines = errors.slice(-8).map((l, i) => `${i + 1}. ${l.message}`).join('\n');
  const msg = `[自动修复请求] 预览页面出现以下运行时报错，请检查相关代码并修复，确保页面可以正常运行：\n${lines}`;
  setView('preview');
  submitChat(msg);
}

/* ---------- Design mode (point & select) ---------- */
function toggleDesignMode(on, silent = false) {
  state.designMode = Boolean(on);
  const btn = $('#btnDesign');
  if (btn) btn.classList.toggle('active', state.designMode);
  if (state.designMode) {
    attachDesignListeners();
    if (!silent) showPreviewToast('设计模式：点击预览中任意元素即可选中它');
  } else {
    detachDesignListeners();
    state.designSelected = null;
    renderDesignSelection();
  }
}

function attachDesignListeners() {
  const iframe = $('#previewFrame');
  let doc = null;
  try { doc = iframe.contentDocument; } catch { doc = null; }
  if (!doc || !doc.body) return;
  detachDesignListeners();
  const win = doc.defaultView;
  const overlay = doc.createElement('div');
  overlay.setAttribute('data-atoms-design', '1');
  overlay.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #5b5bd6;background:rgba(91,91,214,.12);border-radius:3px;display:none;transition:all .04s;';
  doc.body.appendChild(overlay);
  let hovered = null;
  const showBox = (el) => {
    if (!el || el === doc.documentElement || el === doc.body || el === overlay) { overlay.style.display = 'none'; return; }
    const r = el.getBoundingClientRect();
    overlay.style.display = 'block';
    overlay.style.left = `${r.left}px`;
    overlay.style.top = `${r.top}px`;
    overlay.style.width = `${r.width}px`;
    overlay.style.height = `${r.height}px`;
  };
  const onMove = (e) => {
    if (e.target === overlay) return;
    hovered = e.target;
    showBox(e.target);
  };
  const onClick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    const el = e.target === overlay ? hovered : e.target;
    if (!el || el === doc.documentElement || el === doc.body) return;
    selectDesignElement(el);
  };
  const onKey = (e) => { if (e.key === 'Escape') toggleDesignMode(false); };
  const onScroll = () => hovered && showBox(hovered);
  doc.addEventListener('mousemove', onMove, true);
  doc.addEventListener('click', onClick, true);
  doc.addEventListener('keydown', onKey, true);
  win.addEventListener('scroll', onScroll, true);
  state.designCleanup = () => {
    doc.removeEventListener('mousemove', onMove, true);
    doc.removeEventListener('click', onClick, true);
    doc.removeEventListener('keydown', onKey, true);
    win.removeEventListener('scroll', onScroll, true);
    try { overlay.remove(); } catch { /* ignore */ }
  };
}

function detachDesignListeners() {
  if (state.designCleanup) {
    try { state.designCleanup(); } catch { /* ignore */ }
    state.designCleanup = null;
  }
}

function selectDesignElement(el) {
  const doc = el.ownerDocument;
  const tag = el.tagName.toLowerCase();
  const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const outer = el.outerHTML.replace(/\s+/g, ' ').slice(0, 400);
  state.designSelected = { selector: cssSelector(el, doc), tag, text, outer };
  renderDesignSelection();
  showPreviewToast(`已选中 <${tag}>，在左侧输入修改需求即可`);
}

function cssSelector(el, doc) {
  const CSSns = doc.defaultView && doc.defaultView.CSS;
  const escId = (s) => (CSSns && CSSns.escape ? CSSns.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  if (el.id) return '#' + escId(el.id);
  const parts = [];
  let cur = el;
  while (cur && cur.nodeType === 1 && cur.tagName.toLowerCase() !== 'body') {
    let part = cur.tagName.toLowerCase();
    const cls = Array.from(cur.classList || []).filter((c) => !c.startsWith('atoms-')).slice(0, 2);
    if (cls.length) part += '.' + cls.map(escId).join('.');
    if (cur.id) { parts.unshift('#' + escId(cur.id)); break; }
    const parent = cur.parentElement;
    if (parent) {
      const sibs = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
      if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(cur) + 1})`;
    }
    parts.unshift(part);
    cur = parent;
  }
  return parts.join(' > ');
}

function renderDesignSelection() {
  const el = $('#designSelection');
  if (!el) return;
  if (!state.designSelected) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  const s = state.designSelected;
  el.classList.remove('hidden');
  el.innerHTML = `<span>已选中</span><code>${esc(s.selector)}</code>${s.text ? `<span class="d-text">「${esc(s.text)}」</span>` : ''}<button id="designClear" title="取消选中">✕</button>`;
  $('#designClear').addEventListener('click', () => {
    state.designSelected = null;
    renderDesignSelection();
  });
}

function designPrompt(sel, userText) {
  return `[设计模式 · 修改选中元素]\n选择器: ${sel.selector}\n标签: <${sel.tag}>\n文本: ${sel.text || '(无)'}\nHTML: ${sel.outer}\n\n修改需求: ${userText}`;
}

/* ---------- Publish / Update / Unpublish ---------- */
function hasUnpublishedChanges(pub) {
  if (!pub) return false;
  const latest = state.files.reduce((m, f) => Math.max(m, f.updated_at || 0), 0);
  return latest > (pub.updated_at || 0);
}

async function openPublishModal() {
  if (!state.project) return;
  $('#publishModal').classList.remove('hidden');
  renderPublishModal();
  try {
    const meta = await api(`/api/projects/${state.project.id}`);
    if (state.project?.id === meta.id) {
      state.project.publication = meta.publication;
      renderTopbar();
      renderPublishModal();
    }
  } catch { /* ignore */ }
}

function closePublishModal() {
  $('#publishModal').classList.add('hidden');
}

function renderPublishModal() {
  const body = $('#publishBody');
  if (!body || !state.project) return;
  const pub = state.project.publication;
  if (!pub) {
    body.innerHTML = `
      <p class="pub-desc">发布后，这个应用会得到一个公开访问链接（无需登录即可打开），任何人打开链接都能使用应用并共享同一份数据。发布的是当前版本的快照，之后修改代码不会影响线上页面，直到你点击「更新发布」。</p>
      <div class="pub-actions">
        <button class="btn-sm primary" id="pubDo" ${state.publishBusy ? 'disabled' : ''}>${state.publishBusy ? '发布中…' : '发布应用'}</button>
      </div>`;
    $('#pubDo').addEventListener('click', publishNow);
    return;
  }
  const url = `${location.origin}/s/${pub.slug}/`;
  const changed = hasUnpublishedChanges(pub);
  body.innerHTML = `
    <p class="pub-desc">应用已发布，公开链接如下。分享给任何人即可直接访问，无需注册。</p>
    <div class="pub-url-row">
      <input id="pubUrl" readonly value="${esc(url)}">
      <button class="btn-sm" id="pubCopy">复制</button>
      <a class="btn-sm" href="/s/${esc(pub.slug)}/" target="_blank" rel="noopener" style="text-decoration:none;display:inline-flex;align-items:center">打开</a>
    </div>
    <div class="pub-stats">
      <span>访问量 <b>${pub.views ?? 0}</b></span>
      <span>独立访客 <b>${pub.uniqueVisitors ?? 0}</b></span>
      <span>最近发布 <b>${timeLabel(pub.updated_at)}</b></span>
    </div>
    <div class="pub-meta">首次发布于 ${timeLabel(pub.published_at)}${changed ? '<span class="pub-changes">有未发布的新改动</span>' : ''}</div>
    <div class="pub-actions">
      <button class="btn-sm primary" id="pubUpdate" ${state.publishBusy ? 'disabled' : ''}>${state.publishBusy ? '更新中…' : changed ? '更新发布' : '重新发布'}</button>
      <div class="spacer"></div>
      <button class="btn-sm danger" id="pubUnpublish" ${state.publishBusy ? 'disabled' : ''}>取消发布</button>
    </div>`;
  $('#pubCopy').addEventListener('click', () => copyText(url, '已复制公开链接'));
  $('#pubUpdate').addEventListener('click', publishNow);
  $('#pubUnpublish').addEventListener('click', unpublishNow);
}

async function publishNow() {
  if (!state.project || state.publishBusy) return;
  state.publishBusy = true;
  renderPublishModal();
  try {
    const pub = await api(`/api/projects/${state.project.id}/publish`, { method: 'POST' });
    state.project.publication = pub;
    renderTopbar();
    toast('发布成功，链接已生成');
  } catch (err) {
    toast(err.message);
  } finally {
    state.publishBusy = false;
    if (state.project) {
      renderPublishModal();
      renderTopbar();
    }
  }
}

async function unpublishNow() {
  if (!state.project || state.publishBusy) return;
  if (!confirm('取消发布后公开链接将失效，确定继续？')) return;
  state.publishBusy = true;
  try {
    await api(`/api/projects/${state.project.id}/unpublish`, { method: 'POST' });
    state.project.publication = null;
    renderTopbar();
    toast('已取消发布');
    closePublishModal();
  } catch (err) {
    toast(err.message);
  } finally {
    state.publishBusy = false;
  }
}

async function copyText(text, okMsg) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(okMsg);
  } catch {
    toast('复制失败，请手动复制');
  }
}

init();
