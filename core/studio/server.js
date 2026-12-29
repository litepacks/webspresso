'use strict';

/**
 * Webspresso DB Studio HTTP Server
 * Serves the Studio UI and provides REST APIs for database management
 * @module core/studio/server
 */

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { spawn } = require('child_process');
const {
  listTables,
  getTableSchema,
  getTableRows,
  insertRow,
  updateRow,
  deleteRow,
  executeRawQuery,
} = require('./inspector');
const { renderStudioHtml } = require('./ui');

const DEFAULT_ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Extract normalized lowercase hostname (without port) from a Host header value.
 * @param {string} hostHeader
 * @returns {string}
 */
function extractHostname(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return '';
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endIdx = trimmed.indexOf(']');
    return endIdx !== -1 ? trimmed.slice(0, endIdx + 1) : trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx !== -1 ? trimmed.slice(0, colonIdx) : trimmed;
}

/**
 * Timing-safe string comparison helper.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Guard against accidental unauthenticated DB Studio exposure in production.
 * @param {Object} options
 */
function assertProductionSafety(options = {}) {
  if (process.env.NODE_ENV !== 'production') return;

  const optedIn = options.allowInProduction === true ||
    process.env.WEBSPRESSO_STUDIO_ALLOW_PRODUCTION === 'true';
  if (!optedIn) {
    throw new Error(
      '[DB Studio] Refusing to start in production without explicit opt-in (allowInProduction: true) and authentication (auth middleware or token).'
    );
  }

  const hasAuth = typeof options.auth === 'function' ||
    Boolean(options.token) ||
    Boolean(process.env.WEBSPRESSO_STUDIO_TOKEN);
  if (!hasAuth) {
    throw new Error(
      '[DB Studio] Authentication (options.auth middleware or options.token) is required when running in production.'
    );
  }
}

/**
 * Creates the Studio Express application instance
 * @param {Object} options
 * @param {import('knex').Knex} options.knex
 * @returns {import('express').Express}
 */
function createStudioApp(options = {}) {
  assertProductionSafety(options);

  const knex = options.knex || (options.db ? options.db.knex : null);
  if (!knex) {
    throw new Error('[DB Studio] Knex instance is required to start Studio.');
  }

  const app = express();
  app.use(express.json());

  const csrfToken = typeof options.csrfToken === 'string' && options.csrfToken.length > 0
    ? options.csrfToken
    : crypto.randomBytes(32).toString('hex');
  const requireCsrfToken = options.requireCsrfToken === true;

  // Build Host allowlist (prevents DNS rebinding)
  const allowedHosts = new Set(DEFAULT_ALLOWED_HOSTS);
  if (options.host && typeof options.host === 'string' && options.host !== '0.0.0.0' && options.host !== '::') {
    allowedHosts.add(extractHostname(options.host));
  }
  if (Array.isArray(options.allowedHosts)) {
    for (const h of options.allowedHosts) {
      if (typeof h === 'string' && h.trim()) {
        allowedHosts.add(extractHostname(h));
      }
    }
  }

  // Host header validation (DNS rebinding defense)
  app.use((req, res, next) => {
    const hostHeader = req.headers.host;
    if (hostHeader) {
      const hostname = extractHostname(hostHeader);
      if (!allowedHosts.has(hostname)) {
        return res.status(403).json({ error: 'Forbidden: invalid Host header' });
      }
    }
    return next();
  });

  // Optional authentication guard (mandatory in production)
  const studioToken = options.token || process.env.WEBSPRESSO_STUDIO_TOKEN || null;
  if (typeof options.auth === 'function') {
    app.use('/_studio/api', options.auth);
  } else if (studioToken) {
    app.use('/_studio/api', (req, res, next) => {
      const authHeader = req.headers.authorization || '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const headerToken = typeof req.headers['x-studio-token'] === 'string' ? req.headers['x-studio-token'].trim() : '';
      const provided = bearer || headerToken;
      if (!provided || !safeEqual(provided, String(studioToken))) {
        return res.status(401).json({ error: 'Unauthorized: valid Studio token required' });
      }
      return next();
    });
  }

  // Origin / Referer / Sec-Fetch-Site / CSRF protection on mutating & SQL routes
  app.use('/_studio/api', (req, res, next) => {
    const isMutating = MUTATING_METHODS.has(req.method) || req.path === '/query';
    if (!isMutating) return next();

    const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].toLowerCase()
      : '';
    if (secFetchSite === 'cross-site') {
      return res.status(403).json({ error: 'Forbidden: cross-site request blocked' });
    }

    const requestHost = (req.headers.host || '').trim().toLowerCase();
    const requestHostname = extractHostname(requestHost);

    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originUrl;
      try {
        originUrl = new URL(origin);
      } catch {
        return res.status(403).json({ error: 'Forbidden: invalid Origin header' });
      }
      const originHost = originUrl.host.toLowerCase();
      const originHostname = extractHostname(originHost);
      const matchesHost = requestHost ? originHost === requestHost : allowedHosts.has(originHostname);
      if (!matchesHost || !allowedHosts.has(originHostname)) {
        return res.status(403).json({ error: 'Forbidden: cross-origin request blocked' });
      }
    } else if (req.headers.referer) {
      let refererUrl;
      try {
        refererUrl = new URL(req.headers.referer);
      } catch {
        return res.status(403).json({ error: 'Forbidden: invalid Referer header' });
      }
      const refererHost = refererUrl.host.toLowerCase();
      const refererHostname = extractHostname(refererHost);
      const matchesHost = requestHost ? refererHost === requestHost : allowedHosts.has(refererHostname);
      if (!matchesHost || !allowedHosts.has(refererHostname)) {
        return res.status(403).json({ error: 'Forbidden: cross-origin referer blocked' });
      }
    }

    // Reject browser simple-request CSRF content-types on JSON routes
    const contentType = typeof req.headers['content-type'] === 'string'
      ? req.headers['content-type'].toLowerCase()
      : '';
    if (
      contentType &&
      (contentType.includes('application/x-www-form-urlencoded') ||
        contentType.includes('multipart/form-data') ||
        contentType.includes('text/plain'))
    ) {
      return res.status(415).json({ error: 'Unsupported Media Type: application/json is required' });
    }

    // Validate X-Studio-CSRF-Token when required or when explicitly supplied
    const providedCsrf = typeof req.headers['x-studio-csrf-token'] === 'string'
      ? req.headers['x-studio-csrf-token'].trim()
      : '';
    if (requireCsrfToken || providedCsrf) {
      if (!providedCsrf || !safeEqual(providedCsrf, csrfToken)) {
        return res.status(403).json({ error: 'Forbidden: invalid CSRF token' });
      }
    }

    return next();
  });

  // Track active SSE connections so server.close() can terminate them cleanly
  const sseClients = new Set();
  function closeSseClients() {
    for (const client of Array.from(sseClients)) {
      try {
        client.close();
      } catch (_) {}
    }
    sseClients.clear();
  }
  app.closeSseClients = closeSseClients;
  app.studioCsrfToken = csrfToken;

  // UI routes
  const handleHtml = (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderStudioHtml({
      csrfToken,
      tailwindSrc: options.tailwindSrc,
      tailwindIntegrity: options.tailwindIntegrity,
      euixSrc: options.euixSrc,
      euixIntegrity: options.euixIntegrity,
      offline: options.offline,
    }));
  };

  app.get('/', handleHtml);
  app.get('/_studio', handleHtml);

  // API routes
  app.get('/_studio/api/tables', async (req, res, next) => {
    try {
      const tables = await listTables(knex);
      res.json(tables);
    } catch (err) {
      next(err);
    }
  });

  app.get('/_studio/api/tables/:table/schema', async (req, res, next) => {
    try {
      const schema = await getTableSchema(knex, req.params.table);
      res.json(schema);
    } catch (err) {
      next(err);
    }
  });

  app.get('/_studio/api/tables/:table/rows', async (req, res, next) => {
    try {
      const result = await getTableRows(knex, req.params.table, req.query);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/_studio/api/tables/:table/rows', async (req, res, next) => {
    try {
      const result = await insertRow(knex, req.params.table, req.body);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.put('/_studio/api/tables/:table/rows/:id', async (req, res, next) => {
    try {
      const pkField = req.query.pk || 'id';
      const result = await updateRow(knex, req.params.table, req.params.id, req.body, pkField);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/_studio/api/tables/:table/rows/:id', async (req, res, next) => {
    try {
      const pkField = req.query.pk || 'id';
      const result = await deleteRow(knex, req.params.table, req.params.id, pkField);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/_studio/api/query', async (req, res, next) => {
    try {
      const { sql, bindings = [] } = req.body || {};
      if (!sql || typeof sql !== 'string') {
        return res.status(400).json({ error: 'SQL query string is required.' });
      }
      if (!Array.isArray(bindings)) {
        return res.status(400).json({ error: 'Bindings must be an array.' });
      }
      const result = await executeRawQuery(knex, sql, bindings);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Telemetry & Metrics
  app.get('/_studio/api/telemetry', async (req, res, next) => {
    try {
      const data = await getTelemetrySnapshot(knex, options);
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  // Server-Sent Events (SSE) Live Telemetry Stream
  app.get('/_studio/api/live', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    let closed = false;
    let timer = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      sseClients.delete(clientHandle);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch (_) {}
      }
    };

    const clientHandle = { res, close: cleanup };
    sseClients.add(clientHandle);

    req.on('close', cleanup);
    res.on('close', cleanup);

    const sendData = async () => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        const snapshot = await getTelemetrySnapshot(knex, options);
        if (!closed && !res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
        }
      } catch (_) {}
    };

    await sendData();
    if (!closed && !res.writableEnded && !res.destroyed) {
      timer = setInterval(sendData, 1500);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    }
  });

  // Circuit Breaker reset action
  app.post('/_studio/api/breakers/:name/reset', (req, res) => {
    try {
      const { circuitBreakerRegistry } = require('../resilience');
      const { name } = req.params;
      if (circuitBreakerRegistry.hasBreaker(name)) {
        const breaker = circuitBreakerRegistry.getBreaker(name);
        breaker.reset();
        return res.json({ success: true, name, state: 'CLOSED' });
      }
      return res.status(404).json({ error: `Breaker '${name}' not found.` });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // Background Queue actions
  app.post('/_studio/api/queue/:action', async (req, res) => {
    const queueManager = options.queue || (options.app && options.app.queue);
    if (!queueManager) {
      return res.status(400).json({ error: 'Queue is not configured.' });
    }
    const { action } = req.params;
    if (action === 'pause' && typeof queueManager.pause === 'function') {
      queueManager.pause();
      return res.json({ success: true, isPaused: true });
    }
    if (action === 'resume' && typeof queueManager.resume === 'function') {
      queueManager.resume();
      return res.json({ success: true, isPaused: false });
    }
    return res.status(400).json({ error: `Unknown queue action: ${action}` });
  });

  // Central error handler
  app.use((err, req, res, next) => {
    res.status(500).json({ error: err.message });
  });

  return app;
}

/**
 * Collects runtime telemetry snapshot (memory, DB pool, circuit breakers, queue)
 * @param {import('knex').Knex} knex
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
async function getTelemetrySnapshot(knex, options = {}) {
  const mem = process.memoryUsage();
  const memory = {
    rssMb: +(mem.rss / (1024 * 1024)).toFixed(2),
    heapUsedMb: +(mem.heapUsed / (1024 * 1024)).toFixed(2),
    heapTotalMb: +(mem.heapTotal / (1024 * 1024)).toFixed(2),
    externalMb: +(mem.external / (1024 * 1024)).toFixed(2),
  };

  const poolObj = knex && knex.client ? knex.client.pool : null;
  const pool = {
    client: (knex && knex.client && (knex.client.dialect || (knex.client.config && knex.client.config.client))) || 'unknown',
    used: poolObj && typeof poolObj.numUsed === 'function' ? poolObj.numUsed() : 0,
    free: poolObj && typeof poolObj.numFree === 'function' ? poolObj.numFree() : 0,
    pending: poolObj && typeof poolObj.numPendingAcquires === 'function' ? poolObj.numPendingAcquires() : 0,
  };

  // Circuit Breakers
  let breakers = [];
  try {
    const { circuitBreakerRegistry } = require('../resilience');
    const stats = circuitBreakerRegistry.getStats();
    breakers = Object.entries(stats).map(([name, s]) => ({
      name,
      state: s.state || 'CLOSED',
      failures: s.failures || 0,
      successes: s.successes || 0,
      totalCalls: s.totalCalls || 0,
      failureRate: s.failureRate || 0,
      lastFailureTime: s.lastFailureTime || null,
    }));
  } catch (_) {}

  // Queue stats
  let queue = { enabled: false };
  const queueManager = options.queue || (options.app && options.app.queue);
  if (queueManager && typeof queueManager.getStats === 'function') {
    try {
      const qStats = await queueManager.getStats();
      queue = {
        enabled: true,
        ...qStats,
      };
    } catch (_) {
      queue = { enabled: true, error: 'Failed to fetch queue stats' };
    }
  }

  return {
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    nodeVersion: process.version,
    pid: process.pid,
    memory,
    pool,
    breakers,
    queue,
  };
}

/**
 * Attempts to open URL in user's default browser
 * @param {string} url
 */
function openBrowser(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return;
    }
    if (!/^[a-zA-Z0-9.:/?#\[\]@!$&'()*+,;=-]+$/.test(url)) {
      return;
    }
  } catch (_) {
    return;
  }

  const platform = process.platform;
  try {
    if (platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else if (platform === 'win32') {
      spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (_) {}
}

/**
 * Starts the Webspresso DB Studio server
 * @param {Object} options
 * @param {import('knex').Knex} [options.knex]
 * @param {Object} [options.db]
 * @param {number} [options.port=4567]
 * @param {string} [options.host='127.0.0.1']
 * @param {boolean} [options.open=false]
 * @param {boolean} [options.silent=false]
 * @returns {Promise<{ server: import('http').Server, url: string, close: () => Promise<void> }>}
 */
async function startStudio(options = {}) {
  const app = createStudioApp(options);
  const server = http.createServer(app);
  const host = options.host || '127.0.0.1';
  const port = options.port !== undefined ? options.port : 4567;
  const silent = options.silent === true;
  const shouldOpen = options.open === true;

  // Ensure SSE streams & intervals are closed if server.close() is invoked directly
  const origServerClose = server.close.bind(server);
  server.close = (cb) => {
    if (typeof app.closeSseClients === 'function') {
      app.closeSseClients();
    }
    const ret = origServerClose(cb);
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
    return ret;
  };
  server.on('close', () => {
    if (typeof app.closeSseClients === 'function') {
      app.closeSseClients();
    }
  });

  await new Promise((resolve, reject) => {
    server.listen(port, host, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });

  const actualPort = server.address().port;
  const url = `http://${host}:${actualPort}`;

  if (!silent) {
    console.log(`\n🔍 Webspresso DB Studio running at: ${url}`);
    console.log(`   Press Ctrl+C to stop.\n`);
  }

  if (shouldOpen) {
    openBrowser(url);
  }

  return {
    server,
    url,
    csrfToken: app.studioCsrfToken,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

module.exports = {
  createStudioApp,
  startStudio,
  openBrowser,
  getTelemetrySnapshot,
};
