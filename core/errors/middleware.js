/**
 * Central Error Boundary Middleware
 * @module core/errors/middleware
 */

const { normalizeError, toErrorResponseObject } = require('./normalize');
const { RequestAbortedError } = require('./domain');
const { escapeHtml } = require('../utils/html');
const { renderDevErrorHtml } = require('./dev-page');

/**
 * Safely resolve the request pathname from Express req.path or raw http.IncomingMessage req.url
 * @param {import('express').Request | import('http').IncomingMessage | null | undefined} req
 * @returns {string}
 */
function resolveRequestPath(req) {
  if (!req || typeof req !== 'object') {
    return '';
  }
  if (typeof req.path === 'string') {
    return req.path;
  }
  if (typeof req.url === 'string') {
    const queryIdx = req.url.indexOf('?');
    return queryIdx === -1 ? req.url : req.url.slice(0, queryIdx);
  }
  return '';
}

/**
 * Check if the request prefers a JSON error response
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function preferJsonErrorResponse(req) {
  if (!req || typeof req !== 'object') {
    return false;
  }
  const reqPath = resolveRequestPath(req);
  if (reqPath.startsWith('/api/') || reqPath.startsWith('/_admin/api/')) {
    return true;
  }
  const headers = (req.headers && typeof req.headers === 'object') ? req.headers : {};
  const accept = typeof headers['accept'] === 'string' ? headers['accept'] : '';
  if (accept.includes('application/json') && !accept.includes('text/html')) {
    return true;
  }
  return Boolean(req.xhr || headers['x-requested-with'] === 'XMLHttpRequest');
}

/**
 * Default HTML error renderer fallback
 * @param {import('./http').HttpError|Error} err
 * @param {boolean} isDev
 * @param {import('express').Request | null} [req=null]
 * @returns {string}
 */
function renderDefaultErrorHtml(err, isDev, req = null) {
  if (isDev) {
    try {
      return renderDevErrorHtml(err, req);
    } catch (_) {
      // Fall through to minimal HTML card if dev renderer encounters an unexpected error
    }
  }

  const status = err.status || 500;
  const shouldExpose = isDev || err.expose === true || (err.expose !== false && status < 500);
  const message = shouldExpose ? (err.message || 'Internal Server Error') : 'Internal Server Error';
  const stackHtml = isDev && err.stack
    ? `<pre style="background:#1e293b;color:#f87171;padding:16px;border-radius:8px;overflow:auto;font-size:13px;line-height:1.5;">${escapeHtml(err.stack)}</pre>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${status} - ${escapeHtml(message)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 40px 20px; display: flex; justify-content: center; }
    .card { background: #1e293b; padding: 32px; border-radius: 12px; max-width: 650px; width: 100%; border: 1px solid #334155; }
    h1 { margin-top: 0; color: #ef4444; font-size: 24px; }
    p { color: #cbd5e1; line-height: 1.6; }
    a { color: #38bdf8; text-decoration: none; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Error ${status}</h1>
    <p>${escapeHtml(message)}</p>
    ${stackHtml}
    <p><a href="/">← Back to Home</a></p>
  </div>
</body>
</html>`;
}



/**
 * Route error boundary logs through req.logger when available, with graceful console fallback.
 * @param {import('express').Request | null | undefined} req
 * @param {'error'|'warn'} level
 * @param {string} message
 * @param {Object} meta
 * @param {any[]} consoleArgs
 */
function logBoundaryError(req, level, message, meta, consoleArgs) {
  const logger = req && req.logger;
  if (logger && typeof logger[level] === 'function') {
    try {
      logger[level](message, meta);
      return;
    } catch (_) {
      // Fall through to console if custom logger throws
    }
  }
  if (typeof console !== 'undefined' && typeof console[level] === 'function') {
    console[level](...consoleArgs);
  }
}

/**
 * Create Webspresso Central Error Handler Middleware
 * @param {Object} [options]
 * @param {boolean} [options.isDev=false]
 * @param {Function} [options.getCustomHandler]
 * @param {Function} [options.renderHtmlError]
 * @returns {import('express').ErrorRequestHandler}
 */
function createCentralErrorHandler(options = {}) {
  const isDev = Boolean(options.isDev);
  const getCustomHandler = typeof options.getCustomHandler === 'function' ? options.getCustomHandler : () => null;
  const renderHtmlError = typeof options.renderHtmlError === 'function' ? options.renderHtmlError : null;

  return async function centralErrorHandler(err, req, res, next) {
    if (res.headersSent) {
      return next(err);
    }

    // Handle Client Request Aborted
    if (err instanceof RequestAbortedError || (req && (req.aborted || (req.socket && req.socket.destroyed)))) {
      // Do not attempt to write to closed socket
      return;
    }

    // Normalize error
    const normalized = normalizeError(err, isDev);
    const status = normalized.status || 500;

    // Attach custom headers from HttpError if present
    if (
      normalized.headers &&
      typeof normalized.headers === 'object' &&
      !res.headersSent &&
      typeof res.setHeader === 'function'
    ) {
      for (const [key, value] of Object.entries(normalized.headers)) {
        if (value !== undefined) {
          res.setHeader(key, value);
        }
      }
    }

    // Check for custom error handler registered via app.setErrorHandler(...)
    const customHandler = getCustomHandler();
    if (typeof customHandler === 'function') {
      try {
        const handled = await customHandler(err, req, res, next);
        if (res.headersSent || handled === true) {
          return;
        }
      } catch (customErr) {
        // Prevent infinite error loops by logging custom handler error and continuing with fallback
        logBoundaryError(
          req,
          'error',
          '[webspresso] Error in custom error handler',
          { error: customErr },
          ['[webspresso] Error in custom error handler:', customErr]
        );
        if (res.headersSent) {
          return next(err);
        }
      }
    }

    if (res.headersSent) {
      return next(err);
    }

    // Log errors based on severity
    const reqPath = resolveRequestPath(req);
    const reqMethod = (req && req.method) || '';
    const logMeta = {
      status,
      ...(normalized.method || reqMethod ? { method: normalized.method || reqMethod } : {}),
      ...(normalized.route || reqPath ? { route: normalized.route || reqPath } : {}),
      ...(normalized.module ? { module: normalized.module } : {}),
      ...(normalized.source ? { source: normalized.source } : {}),
      ...(normalized.phase ? { phase: normalized.phase } : {}),
      ...(normalized.requestId ? { requestId: normalized.requestId } : {}),
    };

    if (status >= 500) {
      const hasTrace = Boolean(normalized.route || normalized.source);
      const loggerMsg = hasTrace
        ? `[webspresso] Error at ${normalized.method || reqMethod} ${normalized.route || reqPath}`
        : '[webspresso] Server Error';
      const consoleArgs = hasTrace
        ? [
            `[webspresso] 🚨 Error at ${normalized.method || reqMethod} ${normalized.route || reqPath}` +
              (normalized.module ? ` [module: ${normalized.module}]` : '') +
              (normalized.requestId ? ` (reqId: ${normalized.requestId})` : '') +
              `\n  Source: ${normalized.source || 'unknown'}` +
              (normalized.phase ? `\n  Phase:  ${normalized.phase}` : '') +
              `\n`,
            err,
          ]
        : ['[webspresso] Server Error:', err];

      logBoundaryError(req, 'error', loggerMsg, { ...logMeta, error: err }, consoleArgs);
    } else if (isDev && status >= 400) {
      const hasTrace = Boolean(normalized.route || normalized.source);
      const loggerMsg = hasTrace
        ? `[webspresso] HTTP ${status} at ${normalized.method || reqMethod} ${normalized.route || reqPath}: ${normalized.message}`
        : `[webspresso] HTTP ${status}: ${normalized.message}`;
      const consoleArgs = hasTrace
        ? [
            `[webspresso] ⚠️  HTTP ${status} at ${normalized.method || reqMethod} ${normalized.route || reqPath}` +
              (normalized.module ? ` [module: ${normalized.module}]` : '') +
              `: ${normalized.message}`,
          ]
        : [`[webspresso] HTTP ${status}:`, normalized.message];

      logBoundaryError(req, 'warn', loggerMsg, logMeta, consoleArgs);
    }

    res.status(status);

    // Format response (JSON vs HTML)
    if (preferJsonErrorResponse(req)) {
      return res.json(toErrorResponseObject(normalized, isDev));
    }

    if (renderHtmlError) {
      try {
        const html = await renderHtmlError(normalized, req, res);
        if (html && !res.headersSent) {
          return res.send(html);
        }
      } catch (renderErr) {
        logBoundaryError(
          req,
          'error',
          '[webspresso] Error rendering HTML error page',
          { error: renderErr },
          ['[webspresso] Error rendering HTML error page:', renderErr]
        );
        if (res.headersSent) {
          return next(err);
        }
      }
    }

    if (res.headersSent) {
      return next(err);
    }

    return res.send(renderDefaultErrorHtml(normalized, isDev, req));
  };
}

module.exports = {
  preferJsonErrorResponse,
  createCentralErrorHandler,
  renderDefaultErrorHtml,
};
