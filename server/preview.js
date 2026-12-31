import path from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

export function contentTypeFor(p) {
  return MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
}

/**
 * The runtime SDK injected into every preview page.
 * It talks to the host API, scoped to the project id, so generated apps get real persistence
 * without any auth or configuration.
 */
export function buildSdkScript(projectId) {
  const base = `/api/app/${encodeURIComponent(projectId)}/data`;
  const backendBase = `/api/app/${encodeURIComponent(projectId)}/backend`;
  return `<script data-atoms-sdk>
(function () {
  var BASE = ${JSON.stringify(base)};
  var BACKEND = ${JSON.stringify(backendBase)};
  async function req(url, options) {
    var res = await fetch(url, Object.assign({ headers: { 'content-type': 'application/json' } }, options || {}));
    var body = await res.json().catch(function () { return null; });
    if (!res.ok) throw new Error((body && body.error) || ('Request failed: ' + res.status));
    return body && body.data;
  }
  window.atomsData = {
    list: function (collection) { return req(BASE + '/' + encodeURIComponent(collection)); },
    get: function (collection, id) { return req(BASE + '/' + encodeURIComponent(collection) + '/' + encodeURIComponent(id)); },
    create: function (collection, data) {
      return req(BASE + '/' + encodeURIComponent(collection), { method: 'POST', body: JSON.stringify(data || {}) });
    },
    update: function (collection, id, patch) {
      return req(BASE + '/' + encodeURIComponent(collection) + '/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify(patch || {}) });
    },
    remove: function (collection, id) {
      return req(BASE + '/' + encodeURIComponent(collection) + '/' + encodeURIComponent(id), { method: 'DELETE' });
    }
  };
  window.atomsBackend = {
    call: function (action, payload) {
      return req(BACKEND + '/' + encodeURIComponent(action), { method: 'POST', body: JSON.stringify(payload === undefined ? null : payload) });
    }
  };
  function report(type, payload) {
    try {
      if (window.parent && window.parent !== window) window.parent.postMessage(Object.assign({ type: type, projectId: ${JSON.stringify(projectId)} }, payload || {}), '*');
    } catch (_) {}
  }
  window.addEventListener('error', function (e) {
    report('atoms:preview-error', { message: String(e.message || 'Script error'), source: e.filename || '', line: e.lineno || 0, col: e.colno || 0 });
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    report('atoms:preview-error', { message: 'Unhandled promise rejection: ' + String(r && r.message ? r.message : r) });
  });
  var origConsoleError = console.error;
  console.error = function () {
    try {
      var args = Array.prototype.slice.call(arguments).map(function (a) {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch (_) { return String(a); }
      });
      report('atoms:preview-console', { level: 'error', message: args.join(' ') });
    } catch (_) {}
    return origConsoleError.apply(console, arguments);
  };
})();
</script>`;
}

/** Inject the SDK as the first script inside <head> so it exists before app code runs. */
export function injectSdk(html, projectId) {
  const sdk = buildSdkScript(projectId);
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}\n${sdk}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}\n<head>${sdk}</head>`);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${sdk}</head><body>${html}</body></html>`;
}

/** Rewrite root-absolute asset URLs (src="/app.js") to be relative to the preview base. */
export function fixAbsoluteUrls(html) {
  return html
    .replace(/(\s(?:src|href)\s*=\s*["'])\/(?!\/)/gi, '$1./')
    .replace(/url\(\s*(["']?)\/(?!\/)/gi, 'url($1./');
}
