/**
 * Development Error Page Renderer (Ignition / Youch-style)
 *
 * Zero-dependency, rich HTML error inspector rendered ONLY in development mode.
 * Features:
 * - Parsed V8 stack frames with App vs Vendor/Node-internal filtering
 * - Inline source code frames around each throwing line
 * - Redacted Request / Headers / Query / Params / Body / Context inspector
 * - One-click "Copy for AI" Markdown diagnostic prompt
 *
 * @module core/errors/dev-page
 */

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { escapeHtml } = require('../utils/html');

const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024; // 2 MB guard
const MAX_JSON_PREVIEW_CHARS = 8000;
const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_RE =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|csrf-token|password|passwd|pwd|secret|token|access_token|refresh_token|id_token|api_key|apikey|private_key|client_secret|credit_card|card_number|cvv|ssn)$/i;

/**
 * Safely serialize JSON for embedding inside a <script> tag without </script> breakout.
 * @param {any} value
 * @returns {string}
 */
function safeInlineJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Deeply redact sensitive keys and cap recursion/size for safe display.
 * @param {any} value
 * @param {number} [depth=0]
 * @param {WeakSet<object>} [seen]
 * @returns {any}
 */
function redactSensitiveData(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 500 ? `${value.slice(0, 500)}… (${value.length} chars)` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  if (depth >= 4) return '[Max Depth]';

  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);

    if (Array.isArray(value)) {
      const slice = value.slice(0, 50).map((item) => redactSensitiveData(item, depth + 1, seen));
      if (value.length > 50) slice.push(`… (+${value.length - 50} more)`);
      return slice;
    }

    const out = {};
    const keys = Object.keys(value).slice(0, 60);
    for (const key of keys) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = REDACTED;
      } else {
        try {
          out[key] = redactSensitiveData(value[key], depth + 1, seen);
        } catch (_) {
          out[key] = '[Unreadable]';
        }
      }
    }
    return out;
  }

  return String(value);
}

/**
 * Format an object safely as pretty JSON string with size limit.
 * @param {any} data
 * @returns {string}
 */
function safePrettyJson(data) {
  try {
    const str = JSON.stringify(redactSensitiveData(data), null, 2);
    if (!str) return '{}';
    return str.length > MAX_JSON_PREVIEW_CHARS
      ? `${str.slice(0, MAX_JSON_PREVIEW_CHARS)}\n… (truncated)`
      : str;
  } catch (_) {
    return '[Unable to serialize]';
  }
}

/**
 * Normalize a file path or file:// URL from a V8 stack frame.
 * @param {string} rawFile
 * @returns {string}
 */
function normalizeFrameFile(rawFile) {
  if (!rawFile) return '';
  if (rawFile.startsWith('file://')) {
    try {
      return fileURLToPath(rawFile);
    } catch (_) {
      return rawFile;
    }
  }
  return rawFile;
}

/**
 * Parse a V8 Error.stack string into structured stack frames.
 * @param {string} stack
 * @param {string} [cwd=process.cwd()]
 * @returns {Array<{ fn: string, file: string, displayFile: string, line: number, column: number, isVendor: boolean, isInternal: boolean, raw: string }>}
 */
function parseStackFrames(stack, cwd = process.cwd()) {
  if (!stack || typeof stack !== 'string') return [];

  const lines = stack.split('\n');
  const frames = [];
  // Matches:
  //   at fnName (file:line:col)
  //   at async fnName (file:line:col)
  //   at file:line:col
  const frameRe = /^\s*at\s+(?:(async\s+)?(.+?)\s+\((.+?):(\d+):(\d+)\)|(.+?):(\d+):(\d+))\s*$/;

  for (const rawLine of lines) {
    const m = frameRe.exec(rawLine);
    if (!m) continue;

    const isNamed = Boolean(m[3]);
    const fn = isNamed ? `${m[1] || ''}${m[2]}`.trim() : '<anonymous>';
    const rawFile = isNamed ? m[3] : m[6];
    const line = Number(isNamed ? m[4] : m[7]);
    const column = Number(isNamed ? m[5] : m[8]);
    const file = normalizeFrameFile(rawFile);

    const isInternal =
      file.startsWith('node:') ||
      file.startsWith('internal/') ||
      file === '<anonymous>' ||
      !Number.isFinite(line) ||
      line <= 0;

    const isVendor = isInternal || file.includes(`${path.sep}node_modules${path.sep}`) || file.includes('/node_modules/');

    let displayFile = file;
    if (!isInternal && cwd && file.startsWith(cwd)) {
      displayFile = path.relative(cwd, file) || file;
    }

    frames.push({
      fn,
      file,
      displayFile,
      line,
      column: Number.isFinite(column) ? column : 1,
      isVendor,
      isInternal,
      raw: rawLine.trim(),
    });
  }

  return frames;
}

/**
 * Read ±contextLines around a line in a local source file safely.
 * @param {string} filePath
 * @param {number} targetLine
 * @param {number} [contextLines=7]
 * @returns {{ startLine: number, targetLine: number, lines: Array<{ number: number, content: string, isTarget: boolean }> } | null}
 */
function readCodeFrame(filePath, targetLine, contextLines = 7) {
  if (!filePath || !Number.isFinite(targetLine) || targetLine <= 0) return null;
  if (filePath.startsWith('node:') || filePath.startsWith('internal/')) return null;

  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_SOURCE_FILE_BYTES) return null;

    const content = fs.readFileSync(filePath, 'utf8');
    const allLines = content.split(/\r?\n/);
    if (targetLine > allLines.length) return null;

    const startLine = Math.max(1, targetLine - contextLines);
    const endLine = Math.min(allLines.length, targetLine + contextLines);
    const lines = [];

    for (let n = startLine; n <= endLine; n++) {
      lines.push({
        number: n,
        content: allLines[n - 1] ?? '',
        isTarget: n === targetLine,
      });
    }

    return { startLine, targetLine, lines };
  } catch (_) {
    return null;
  }
}

/**
 * Extract safe, redacted request diagnostics without materializing lazy sessions.
 * @param {any} req
 * @returns {Object}
 */
function extractRequestDiagnostics(req) {
  if (!req || typeof req !== 'object') {
    return null;
  }

  const method = typeof req.method === 'string' ? req.method : 'GET';
  const rawUrl = typeof req.originalUrl === 'string'
    ? req.originalUrl
    : (typeof req.url === 'string' ? req.url : '');
  const reqPath = typeof req.path === 'string' ? req.path : rawUrl.split('?')[0];

  const headers = req.headers && typeof req.headers === 'object'
    ? redactSensitiveData(req.headers)
    : {};

  const query = req.query && typeof req.query === 'object' && Object.keys(req.query).length > 0
    ? redactSensitiveData(req.query)
    : null;

  const params = req.params && typeof req.params === 'object' && Object.keys(req.params).length > 0
    ? redactSensitiveData(req.params)
    : null;

  const body = req.body !== undefined && req.body !== null &&
    (typeof req.body !== 'object' || Object.keys(req.body).length > 0)
    ? redactSensitiveData(req.body)
    : null;

  const validatedInput = req.input && typeof req.input === 'object' && Object.keys(req.input).length > 0
    ? redactSensitiveData(req.input)
    : null;

  // Never trigger lazy express-session descriptor on anonymous requests
  let userSummary = null;
  if (req.user && typeof req.user === 'object') {
    userSummary = {
      ...(req.user.id !== undefined ? { id: req.user.id } : {}),
      ...(req.user.email !== undefined ? { email: req.user.email } : {}),
      ...(req.user.role !== undefined ? { role: req.user.role } : {}),
    };
  }

  return {
    method,
    url: rawUrl || reqPath || '/',
    path: reqPath || '/',
    ip: req.ip || (req.socket && req.socket.remoteAddress) || null,
    requestId: req.id || req.requestId || headers['x-request-id'] || null,
    headers,
    query,
    params,
    body,
    input: validatedInput,
    user: userSummary,
  };
}

/**
 * Build a concise, structured Markdown diagnostic prompt for AI assistants.
 * @param {Object} payload
 * @returns {string}
 */
function buildAiErrorMarkdown({ err, status, errorName, message, frames, primaryFrame, primaryCode, reqInfo }) {
  const parts = [];
  parts.push(`## Webspresso Dev Error Report`);
  parts.push('');
  parts.push(`- **Error**: \`${errorName}\` (HTTP \`${status}\`${err.code ? `, code: \`${err.code}\`` : ''})`);
  parts.push(`- **Message**: ${message}`);
  if (reqInfo) {
    parts.push(`- **Request**: \`${reqInfo.method} ${reqInfo.url}\``);
  }
  if (err.route || err.module || err.phase || err.source) {
    const meta = [
      err.route ? `route=\`${err.route}\`` : null,
      err.module ? `module=\`${err.module}\`` : null,
      err.phase ? `phase=\`${err.phase}\`` : null,
      err.source ? `source=\`${err.source}\`` : null,
    ].filter(Boolean);
    if (meta.length) parts.push(`- **Context**: ${meta.join(', ')}`);
  }

  if (primaryFrame) {
    parts.push('');
    parts.push(`### Location`);
    parts.push(`\`${primaryFrame.displayFile}:${primaryFrame.line}:${primaryFrame.column}\` in \`${primaryFrame.fn}\``);
  }

  if (primaryCode && primaryCode.lines.length) {
    parts.push('');
    parts.push('```js');
    for (const l of primaryCode.lines) {
      const marker = l.isTarget ? '>' : ' ';
      parts.push(`${marker} ${String(l.number).padStart(4, ' ')} | ${l.content}`);
    }
    parts.push('```');
  }

  const appFrames = frames.filter((f) => !f.isVendor).slice(0, 10);
  if (appFrames.length) {
    parts.push('');
    parts.push('### Application Stack Trace');
    parts.push('```text');
    for (const f of appFrames) {
      parts.push(`at ${f.fn} (${f.displayFile}:${f.line}:${f.column})`);
    }
    parts.push('```');
  } else if (err.stack) {
    parts.push('');
    parts.push('### Stack Trace');
    parts.push('```text');
    parts.push(err.stack.split('\n').slice(0, 12).join('\n'));
    parts.push('```');
  }

  if (err.details) {
    parts.push('');
    parts.push('### Error Details');
    parts.push('```json');
    parts.push(safePrettyJson(err.details));
    parts.push('```');
  }

  if (reqInfo && (reqInfo.query || reqInfo.params || reqInfo.body)) {
    parts.push('');
    parts.push('### Redacted Request Payload');
    parts.push('```json');
    parts.push(safePrettyJson({
      ...(reqInfo.params ? { params: reqInfo.params } : {}),
      ...(reqInfo.query ? { query: reqInfo.query } : {}),
      ...(reqInfo.body ? { body: reqInfo.body } : {}),
    }));
    parts.push('```');
  }

  parts.push('');
  parts.push('Please explain the root cause and propose a minimal fix.');
  return parts.join('\n');
}

/**
 * Render a key-value table section safely.
 * @param {string} title
 * @param {Record<string, any> | null} obj
 * @returns {string}
 */
function renderKeyValueSection(title, obj) {
  if (!obj || typeof obj !== 'object' || Object.keys(obj).length === 0) {
    return '';
  }
  const rows = Object.entries(obj)
    .map(([k, v]) => {
      const valStr = typeof v === 'string' ? v : JSON.stringify(v);
      return `<tr><td class="kv-key">${escapeHtml(k)}</td><td class="kv-val"><code>${escapeHtml(valStr)}</code></td></tr>`;
    })
    .join('');

  return `<section class="panel-section">
    <h3 class="section-title">${escapeHtml(title)}</h3>
    <div class="table-wrap"><table class="kv-table"><tbody>${rows}</tbody></table></div>
  </section>`;
}

/**
 * Render a single code frame as HTML.
 * @param {Object} frame
 * @param {Object|null} codeFrame
 * @returns {string}
 */
function renderCodeFrameHtml(frame, codeFrame) {
  if (!frame) {
    return `<div class="empty-code">No stack frames available for this error.</div>`;
  }

  const header = `<div class="code-header">
    <span class="code-file" title="${escapeHtml(frame.file)}">${escapeHtml(frame.displayFile)}</span>
    <span class="code-loc">:${frame.line}:${frame.column}</span>
    <span class="code-fn">${escapeHtml(frame.fn)}</span>
  </div>`;

  if (!codeFrame || !codeFrame.lines.length) {
    return `${header}<div class="empty-code">Source preview unavailable for <code>${escapeHtml(frame.displayFile)}</code>.</div>`;
  }

  const linesHtml = codeFrame.lines
    .map((l) => {
      const cls = l.isTarget ? 'code-line is-target' : 'code-line';
      return `<div class="${cls}"><span class="ln">${l.number}</span><span class="lc">${escapeHtml(l.content || ' ')}</span></div>`;
    })
    .join('');

  return `${header}<div class="code-body">${linesHtml}</div>`;
}

/**
 * Render the rich Ignition/Youch-style development HTML error page.
 *
 * @param {Error & Record<string, any>} err
 * @param {import('express').Request | null} [req=null]
 * @param {Object} [options]
 * @param {string} [options.cwd]
 * @returns {string}
 */
function renderDevErrorHtml(err, req = null, options = {}) {
  const cwd = options.cwd || process.cwd();
  const status = err.status || 500;
  const errorName = err.name || 'Error';
  const message = err.message || 'Internal Server Error';
  const frames = parseStackFrames(err.stack || '', cwd);

  // Pick first application frame as default active frame, otherwise frame 0
  let primaryIndex = frames.findIndex((f) => !f.isVendor);
  if (primaryIndex === -1 && frames.length > 0) primaryIndex = 0;

  // Read code frames for all app frames + primary frame (cap at 12 files for speed)
  let filesRead = 0;
  const enrichedFrames = frames.map((frame, idx) => {
    let codeFrame = null;
    if ((!frame.isVendor || idx === primaryIndex) && filesRead < 12) {
      codeFrame = readCodeFrame(frame.file, frame.line);
      if (codeFrame) filesRead++;
    }
    return { ...frame, index: idx, codeFrame };
  });

  const primaryFrame = primaryIndex >= 0 ? enrichedFrames[primaryIndex] : null;
  const reqInfo = extractRequestDiagnostics(req);
  const aiMarkdown = buildAiErrorMarkdown({
    err,
    status,
    errorName,
    message,
    frames: enrichedFrames,
    primaryFrame,
    primaryCode: primaryFrame ? primaryFrame.codeFrame : null,
    reqInfo,
  });

  const hasAppFrames = enrichedFrames.some((f) => !f.isVendor);
  const vendorCount = enrichedFrames.filter((f) => f.isVendor).length;

  // Sidebar frame buttons
  const frameListHtml = enrichedFrames.length
    ? enrichedFrames
        .map((f) => {
          const active = f.index === primaryIndex ? ' is-active' : '';
          const vendor = f.isVendor ? ' is-vendor' : ' is-app';
          const hiddenStyle = f.isVendor && hasAppFrames ? ' style="display:none;"' : '';
          return `<button type="button" class="frame-item${active}${vendor}" data-frame-idx="${f.index}"${hiddenStyle}>
            <div class="frame-fn">${escapeHtml(f.fn)}</div>
            <div class="frame-file">${escapeHtml(f.displayFile)}<span class="frame-line">:${f.line}</span></div>
          </button>`;
        })
        .join('')
    : `<div class="empty-frames">No stack frames captured.</div>`;

  // Pre-rendered code frame panels (zero runtime HTML string building needed)
  const codePanelsHtml = enrichedFrames.length
    ? enrichedFrames
        .map((f) => {
          const style = f.index === primaryIndex ? '' : ' style="display:none;"';
          return `<div class="code-panel" data-code-panel="${f.index}"${style}>${renderCodeFrameHtml(f, f.codeFrame)}</div>`;
        })
        .join('')
    : `<div class="code-panel">${renderCodeFrameHtml(null, null)}</div>`;

  // Context metadata
  const errorMeta = {
    Name: errorName,
    Status: String(status),
    ...(err.code ? { Code: String(err.code) } : {}),
    ...(err.route ? { Route: String(err.route) } : {}),
    ...(err.module ? { Module: String(err.module) } : {}),
    ...(err.phase ? { Phase: String(err.phase) } : {}),
    ...(err.source ? { Source: String(err.source) } : {}),
    ...(err.requestId ? { 'Request ID': String(err.requestId) } : {}),
  };

  const runtimeMeta = {
    'Node.js': process.version,
    Platform: `${process.platform} (${process.arch})`,
    Environment: process.env.NODE_ENV || 'development',
    CWD: cwd,
    'Memory RSS': `${Math.round(process.memoryUsage().rss / (1024 * 1024))} MB`,
  };

  const detailsBlock = err.details
    ? `<section class="panel-section">
        <h3 class="section-title">Validation / Error Details</h3>
        <pre class="json-pre">${escapeHtml(safePrettyJson(err.details))}</pre>
      </section>`
    : '';

  const causeBlock = err.cause
    ? `<section class="panel-section">
        <h3 class="section-title">Error Cause</h3>
        <pre class="json-pre">${escapeHtml(err.cause instanceof Error ? (err.cause.stack || err.cause.message) : safePrettyJson(err.cause))}</pre>
      </section>`
    : '';

  const requestTabHtml = reqInfo
    ? [
        renderKeyValueSection('Overview', {
          Method: reqInfo.method,
          URL: reqInfo.url,
          Path: reqInfo.path,
          ...(reqInfo.ip ? { IP: reqInfo.ip } : {}),
          ...(reqInfo.requestId ? { 'Request ID': reqInfo.requestId } : {}),
        }),
        renderKeyValueSection('Route Params', reqInfo.params),
        renderKeyValueSection('Query Parameters', reqInfo.query),
        reqInfo.body
          ? `<section class="panel-section"><h3 class="section-title">Request Body (Redacted)</h3><pre class="json-pre">${escapeHtml(safePrettyJson(reqInfo.body))}</pre></section>`
          : '',
        reqInfo.input
          ? `<section class="panel-section"><h3 class="section-title">Validated Input (req.input)</h3><pre class="json-pre">${escapeHtml(safePrettyJson(reqInfo.input))}</pre></section>`
          : '',
        renderKeyValueSection('Authenticated User', reqInfo.user),
        renderKeyValueSection('Headers (Redacted)', reqInfo.headers),
      ].join('')
    : `<div class="empty-code">No HTTP request object was attached to this error render.</div>`;

  const rawStackHtml = err.stack
    ? `<pre style="background:#0b1120;color:#fca5a5;padding:16px;border-radius:8px;overflow:auto;font-size:12.5px;line-height:1.55;margin:0;border:1px solid #1e293b;">${escapeHtml(err.stack)}</pre>`
    : `<div class="empty-code">No stack trace available.</div>`;

  const reqBadge = reqInfo
    ? `<span class="badge badge-req">${escapeHtml(reqInfo.method)} ${escapeHtml(reqInfo.path)}</span>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${status} ${escapeHtml(errorName)} — ${escapeHtml(message)}</title>
  <style>
    :root {
      --bg: #090d16;
      --surface: #111827;
      --surface-2: #161f32;
      --border: #1f2a40;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #ef4444;
      --accent-soft: rgba(239, 68, 68, 0.14);
      --blue: #38bdf8;
      --green: #34d399;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); line-height: 1.5; }
    .topbar {
      background: linear-gradient(180deg, #161d2f 0%, #111827 100%);
      border-bottom: 1px solid var(--border);
      padding: 20px 28px;
    }
    .topbar-inner { max-width: 1280px; margin: 0 auto; }
    .meta-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }
    .badge { display: inline-flex; align-items: center; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; font-family: var(--mono); }
    .badge-status { background: var(--accent-soft); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.35); }
    .badge-name { background: rgba(56, 189, 248, 0.12); color: var(--blue); border: 1px solid rgba(56, 189, 248, 0.25); }
    .badge-req { background: rgba(148, 163, 184, 0.12); color: #cbd5e1; border: 1px solid var(--border); }
    .badge-dev { background: rgba(250, 204, 21, 0.12); color: #fde047; border: 1px solid rgba(250, 204, 21, 0.25); margin-left: auto; }
    .header-main { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 16px; }
    h1.err-msg { margin: 0; font-size: 22px; font-weight: 700; color: #fff; word-break: break-word; max-width: 900px; }
    .header-actions { display: flex; gap: 10px; align-items: center; }
    .btn {
      display: inline-flex; align-items: center; gap: 6px; padding: 8px 14px; border-radius: 8px;
      font-size: 13px; font-weight: 600; cursor: pointer; border: 1px solid var(--border);
      background: var(--surface-2); color: var(--text); text-decoration: none; transition: background .15s, border-color .15s;
    }
    .btn:hover { background: #1e293b; border-color: #334155; }
    .btn-ai { background: rgba(56, 189, 248, 0.14); border-color: rgba(56, 189, 248, 0.4); color: #7dd3fc; }
    .btn-ai:hover { background: rgba(56, 189, 248, 0.24); }
    .btn-ai.copied { background: rgba(52, 211, 153, 0.18); border-color: rgba(52, 211, 153, 0.5); color: var(--green); }
    .main { max-width: 1280px; margin: 20px auto 48px; padding: 0 28px; }
    .tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--border); margin-bottom: 18px; }
    .tab-btn {
      background: transparent; border: none; color: var(--muted); padding: 10px 16px; font-size: 13.5px;
      font-weight: 600; cursor: pointer; border-bottom: 2px solid transparent; transition: color .15s, border-color .15s;
    }
    .tab-btn:hover { color: var(--text); }
    .tab-btn.is-active { color: #fff; border-bottom-color: var(--blue); }
    .tab-panel { display: none; }
    .tab-panel.is-active { display: block; }
    .stack-grid { display: grid; grid-template-columns: 340px 1fr; gap: 18px; align-items: start; }
    @media (max-width: 900px) { .stack-grid { grid-template-columns: 1fr; } }
    .frames-card, .code-card, .panel-section {
      background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden;
    }
    .frames-toolbar {
      display: flex; align-items: center; justify-content: space-between; padding: 10px 14px;
      border-bottom: 1px solid var(--border); font-size: 12px; color: var(--muted); background: var(--surface-2);
    }
    .vendor-toggle { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; user-select: none; }
    .frame-list { max-height: 520px; overflow-y: auto; }
    .frame-item {
      display: block; width: 100%; text-align: left; background: transparent; border: none;
      border-bottom: 1px solid var(--border); padding: 10px 14px; cursor: pointer; color: var(--text);
      transition: background .12s;
    }
    .frame-item:hover { background: rgba(255, 255, 255, 0.03); }
    .frame-item.is-active { background: var(--accent-soft); border-left: 3px solid var(--accent); padding-left: 11px; }
    .frame-item.is-vendor { opacity: 0.68; }
    .frame-fn { font-family: var(--mono); font-size: 12.5px; font-weight: 600; color: #e2e8f0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .frame-file { font-family: var(--mono); font-size: 11.5px; color: var(--muted); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .frame-line { color: var(--blue); }
    .code-header {
      display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 12px 16px;
      background: var(--surface-2); border-bottom: 1px solid var(--border); font-family: var(--mono); font-size: 12.5px;
    }
    .code-file { color: #e2e8f0; font-weight: 600; word-break: break-all; }
    .code-loc { color: var(--accent); font-weight: 700; }
    .code-fn { color: var(--muted); margin-left: auto; font-size: 12px; }
    .code-body { overflow-x: auto; padding: 10px 0; font-family: var(--mono); font-size: 13px; line-height: 1.65; background: #0b1120; }
    .code-line { display: flex; padding: 0 16px; white-space: pre; }
    .code-line.is-target { background: rgba(239, 68, 68, 0.18); border-left: 3px solid var(--accent); padding-left: 13px; }
    .ln { width: 48px; flex-shrink: 0; color: #64748b; user-select: none; text-align: right; padding-right: 16px; }
    .code-line.is-target .ln { color: #fca5a5; font-weight: 700; }
    .lc { color: #e2e8f0; }
    .empty-code, .empty-frames { padding: 20px; color: var(--muted); font-size: 13.5px; }
    .panel-section { margin-bottom: 16px; }
    .section-title { margin: 0; padding: 10px 16px; font-size: 12.5px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); background: var(--surface-2); border-bottom: 1px solid var(--border); }
    .table-wrap { overflow-x: auto; }
    .kv-table { width: 100%; border-collapse: collapse; font-size: 13px; }
    .kv-table tr { border-bottom: 1px solid var(--border); }
    .kv-table tr:last-child { border-bottom: none; }
    .kv-key { width: 220px; padding: 9px 16px; color: var(--muted); font-family: var(--mono); font-size: 12px; vertical-align: top; }
    .kv-val { padding: 9px 16px; color: #e2e8f0; font-family: var(--mono); font-size: 12.5px; word-break: break-all; }
    .json-pre { margin: 0; padding: 14px 16px; overflow-x: auto; font-family: var(--mono); font-size: 12.5px; line-height: 1.55; color: #cbd5e1; background: #0b1120; }
    .raw-stack-wrap { margin-top: 18px; }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="meta-row">
        <span class="badge badge-status">HTTP ${status}</span>
        <span class="badge badge-name">${escapeHtml(errorName)}</span>
        ${reqBadge}
        <span class="badge badge-dev">DEV MODE</span>
      </div>
      <div class="header-main">
        <h1 class="err-msg">${escapeHtml(message)}</h1>
        <div class="header-actions">
          <button type="button" id="ws-copy-ai-btn" class="btn btn-ai">Copy for AI</button>
          <a href="/" class="btn">← Home</a>
        </div>
      </div>
    </div>
  </header>

  <main class="main">
    <nav class="tabs" role="tablist">
      <button type="button" class="tab-btn is-active" data-tab="stack" role="tab">Stack &amp; Code</button>
      <button type="button" class="tab-btn" data-tab="request" role="tab">Request</button>
      <button type="button" class="tab-btn" data-tab="context" role="tab">Context &amp; Runtime</button>
    </nav>

    <section class="tab-panel is-active" data-panel="stack">
      <div class="stack-grid">
        <aside class="frames-card">
          <div class="frames-toolbar">
            <span>Stack Frames (${enrichedFrames.length})</span>
            ${vendorCount > 0 && hasAppFrames
              ? `<label class="vendor-toggle"><input type="checkbox" id="ws-toggle-vendor"> Show vendor (${vendorCount})</label>`
              : ''}
          </div>
          <div class="frame-list">${frameListHtml}</div>
        </aside>
        <div class="code-column">
          <div class="code-card">${codePanelsHtml}</div>
          <div class="raw-stack-wrap">
            <section class="panel-section">
              <h3 class="section-title">Raw Stack Trace</h3>
              <div style="padding:12px;">${rawStackHtml}</div>
            </section>
          </div>
        </div>
      </div>
    </section>

    <section class="tab-panel" data-panel="request">
      ${requestTabHtml}
    </section>

    <section class="tab-panel" data-panel="context">
      ${renderKeyValueSection('Error Metadata', errorMeta)}
      ${detailsBlock}
      ${causeBlock}
      ${renderKeyValueSection('Runtime Environment', runtimeMeta)}
    </section>
  </main>

  <script>
    (function () {
      var aiPrompt = ${safeInlineJson(aiMarkdown)};

      // Tabs
      var tabBtns = document.querySelectorAll('.tab-btn');
      var tabPanels = document.querySelectorAll('.tab-panel');
      tabBtns.forEach(function (btn) {
        btn.addEventListener('click', function () {
          var target = btn.getAttribute('data-tab');
          tabBtns.forEach(function (b) { b.classList.toggle('is-active', b === btn); });
          tabPanels.forEach(function (p) { p.classList.toggle('is-active', p.getAttribute('data-panel') === target); });
        });
      });

      // Frame switching
      var frameItems = document.querySelectorAll('.frame-item');
      var codePanels = document.querySelectorAll('.code-panel');
      frameItems.forEach(function (item) {
        item.addEventListener('click', function () {
          var idx = item.getAttribute('data-frame-idx');
          frameItems.forEach(function (el) { el.classList.toggle('is-active', el === item); });
          codePanels.forEach(function (p) {
            p.style.display = p.getAttribute('data-code-panel') === idx ? '' : 'none';
          });
        });
      });

      // Vendor toggle
      var vendorToggle = document.getElementById('ws-toggle-vendor');
      if (vendorToggle) {
        vendorToggle.addEventListener('change', function () {
          var show = vendorToggle.checked;
          document.querySelectorAll('.frame-item.is-vendor').forEach(function (el) {
            el.style.display = show ? '' : 'none';
          });
        });
      }

      // Copy for AI
      var copyBtn = document.getElementById('ws-copy-ai-btn');
      if (copyBtn) {
        copyBtn.addEventListener('click', function () {
          function markCopied() {
            copyBtn.textContent = '✓ Copied for AI!';
            copyBtn.classList.add('copied');
            setTimeout(function () {
              copyBtn.textContent = 'Copy for AI';
              copyBtn.classList.remove('copied');
            }, 2200);
          }
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(aiPrompt).then(markCopied).catch(fallbackCopy);
          } else {
            fallbackCopy();
          }
          function fallbackCopy() {
            var ta = document.createElement('textarea');
            ta.value = aiPrompt;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand('copy'); markCopied(); } catch (_) {}
            document.body.removeChild(ta);
          }
        });
      }
    })();
  </script>
</body>
</html>`;
}

module.exports = {
  renderDevErrorHtml,
  parseStackFrames,
  readCodeFrame,
  redactSensitiveData,
  extractRequestDiagnostics,
  buildAiErrorMarkdown,
};
