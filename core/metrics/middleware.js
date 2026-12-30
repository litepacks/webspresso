/**
 * HTTP Metrics & Distributed Tracing Middleware for Webspresso
 * Instruments incoming requests, binds W3C/GCP/AWS trace IDs, and exposes Prometheus /metrics.
 *
 * @module core/metrics/middleware
 */

'use strict';

const crypto = require('crypto');
const { safeCompare } = require('../utils/crypto');
const { MetricsRegistry, DEFAULT_MAX_SERIES } = require('./registry');
const {
  collectSystemMetrics,
  collectDatabaseMetrics,
  collectCacheMetrics,
  collectResilienceMetrics,
} = require('./collectors');
const { acquireEventLoopMonitor } = require('../health/probes');
const { extractTraceContext, formatW3cTraceparent } = require('../logger/trace');

/**
 * 32 lowercase hex chars (W3C trace-id width) from a pooled random UUID.
 * @returns {string}
 */
function randomHex32() {
  return crypto.randomUUID().replace(/-/g, '');
}

/**
 * Normalize metrics configuration options
 * @param {Object|boolean} options
 * @returns {Object}
 */
function normalizeMetricsConfig(options) {
  const envEnabled = process.env.METRICS_ENABLED === 'true';
  // Opt-in: only `metrics: true`, a config object (unless enabled: false) or METRICS_ENABLED=true.
  // An omitted option must not expose /metrics and /metrics.json.
  const isEnabled = options === true ||
    Boolean(options && typeof options === 'object' && options.enabled !== false) ||
    envEnabled;

  const raw = typeof options === 'object' && options !== null ? options : {};

  return {
    enabled: isEnabled,
    path: raw.path || '/metrics',
    collectDefault: raw.collectDefault !== false,
    traceHeader: raw.traceHeader !== false,
    auth: raw.auth || null, // string token, or { token: '...' }
    buckets: Array.isArray(raw.buckets) ? raw.buckets : [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    maxSeries: typeof raw.maxSeries === 'number' && Number.isFinite(raw.maxSeries) && raw.maxSeries > 0
      ? Math.floor(raw.maxSeries)
      : DEFAULT_MAX_SERIES,
  };
}

/**
 * Creates metrics manager and returns middleware and registry
 * @param {Object} [options]
 * @param {Object} [context={}]
 * @returns {Object}
 */
function createMetricsManager(options = {}, context = {}) {
  const config = normalizeMetricsConfig(options);
  const registry = new MetricsRegistry({ maxSeries: config.maxSeries });
  let eventLoopMonitor = null;

  function ensureEventLoopMonitor() {
    if (!eventLoopMonitor) {
      eventLoopMonitor = acquireEventLoopMonitor();
    }
    return eventLoopMonitor;
  }

  function destroy() {
    if (eventLoopMonitor) {
      try {
        eventLoopMonitor.destroy();
      } catch (_) {}
      eventLoopMonitor = null;
    }
  }

  // Core HTTP metrics
  const requestsTotal = registry.counter(
    'webspresso_http_requests_total',
    'Total number of HTTP requests processed'
  );

  const requestDuration = registry.histogram(
    'webspresso_http_request_duration_seconds',
    'HTTP request duration in seconds',
    config.buckets
  );

  const activeRequests = registry.gauge(
    'webspresso_http_active_requests',
    'Current active in-flight HTTP requests'
  );

  const spanPool = Buffer.allocUnsafe(4096);
  let spanPoolOffset = spanPool.length;
  function fastSpanId16() {
    if (spanPoolOffset + 8 > spanPool.length) {
      crypto.randomFillSync(spanPool);
      spanPoolOffset = 0;
    }
    const hex = spanPool.toString('hex', spanPoolOffset, spanPoolOffset + 8);
    spanPoolOffset += 8;
    return hex;
  }

  const metricsJsonPath = `${config.path}.json`;
  const hasJsonAlias = !config.path.endsWith('.json');
  const METRICS_STATE = Symbol('wsMetricsState');
  let scrapeHandler = null;

  function onMetricsClose() {
    const state = this[METRICS_STATE];
    if (state && !state.decremented) {
      state.decremented = true;
      activeRequests.dec();
    }
  }

  function onMetricsFinish() {
    if (typeof this.removeListener === 'function') {
      this.removeListener('close', onMetricsClose);
    }
    const state = this[METRICS_STATE];
    if (!state) return;
    try {
      const req = state.req;
      const durationSec = (performance.now() - state.startMs) * 0.001;
      const method = req.method || 'GET';
      const status = String(this.statusCode || 200);

      // Extract normalized route path; collapse all unmatched routes (including 2xx) to prevent cardinality DoS
      let route;
      if (req.route && req.route.path) {
        route = req.baseUrl ? `${req.baseUrl}${req.route.path}` : String(req.route.path);
      } else {
        route = '__unmatched__';
      }

      const durKey = `6:method=${method.length}:${method};5:route=${route.length}:${route}`;
      const reqKey = `${durKey};6:status=${status.length}:${status}`;
      requestsTotal.incPrekeyed(reqKey, () => ({ method, route, status }), 1);
      requestDuration.observePrekeyed(durKey, () => ({ method, route }), durationSec);
    } finally {
      if (!state.decremented) {
        state.decremented = true;
        activeRequests.dec();
      }
    }
  }

  /**
   * Request instrumenter middleware
   */
  function requestMiddleware(req, res, next) {
    // 1. Distributed Tracing Propagation (share extracted context with CloudLogger)
    const hdrs = req.headers;
    let traceCtx = req._wsTraceCtx;
    if (!traceCtx && hdrs && (
      hdrs['traceparent'] ||
      hdrs['x-cloud-trace-context'] ||
      hdrs['x-amzn-trace-id'] ||
      hdrs['x-trace-id'] ||
      hdrs['x-request-id']
    )) {
      traceCtx = req._wsTraceCtx = extractTraceContext(req);
    }

    // Reuse req.id when it is already a v4 UUID (36 chars) from server middleware to avoid an
    // extra crypto.randomUUID() call on every request.
    let traceId = traceCtx ? traceCtx.traceId : null;
    let fastGeneratedTrace = false;
    if (!traceId) {
      const rid = req.id;
      if (typeof rid === 'string' && rid.length === 36 && rid.charCodeAt(8) === 45 && rid.charCodeAt(13) === 45) {
        traceId = rid.replace(/-/g, '').toLowerCase();
        fastGeneratedTrace = true;
      } else {
        traceId = randomHex32();
        fastGeneratedTrace = true;
      }
    }
    const fastGeneratedSpan = !(traceCtx && traceCtx.spanId);
    const spanId = fastGeneratedSpan ? fastSpanId16() : traceCtx.spanId;

    req.traceId = traceId;
    req.spanId = spanId;
    req.metrics = registry;

    if (config.traceHeader) {
      if (!res.getHeader('x-trace-id')) {
        res.setHeader('x-trace-id', traceId);
      }
      if (!res.getHeader('traceparent')) {
        if (fastGeneratedTrace && fastGeneratedSpan) {
          res.setHeader('traceparent', `00-${traceId}-${spanId}-01`);
        } else {
          const sampled = (traceCtx && traceCtx.platform !== 'generic') ? Boolean(traceCtx.sampled) : true;
          res.setHeader('traceparent', formatW3cTraceparent({ traceId, spanId, sampled }));
        }
      }
    }

    // Skip metrics tracking for /metrics endpoints without invoking Express's req.path URL parser;
    // dispatch GET/HEAD scrape requests directly to eliminate 2 per-request Express route layers.
    const rawUrl = req.url;
    let reqPathname;
    if (typeof rawUrl === 'string' && rawUrl.length > 0 && rawUrl.charCodeAt(0) === 47) {
      const qPos = rawUrl.indexOf('?');
      reqPathname = qPos === -1 ? rawUrl : rawUrl.slice(0, qPos);
    } else {
      reqPathname = req.path || '';
    }
    if (reqPathname === config.path || (hasJsonAlias && reqPathname === metricsJsonPath)) {
      if (scrapeHandler && (req.method === 'GET' || req.method === 'HEAD')) {
        return scrapeHandler(req, res);
      }
      return next();
    }

    activeRequests.inc();
    res[METRICS_STATE] = { req, startMs: performance.now(), decremented: false };
    res.once('finish', onMetricsFinish);
    res.once('close', onMetricsClose);

    next();
  }

  /**
   * Generate metrics payload on scrape
   * @param {Object} [scrapeContext]
   * @returns {string} Prometheus formatted string
   */
  function getPrometheusMetrics(scrapeContext = {}) {
    const ctx = { ...context, ...scrapeContext };

    if (config.collectDefault) {
      collectSystemMetrics(registry, ensureEventLoopMonitor());
      collectDatabaseMetrics(registry, ctx.db);
      collectCacheMetrics(registry, ctx.cache);
      collectResilienceMetrics(registry, ctx.breakers);
    }

    return registry.formatPrometheus();
  }

  /**
   * Generate metrics JSON payload
   * @param {Object} [scrapeContext]
   * @returns {Record<string, any>}
   */
  function getJsonMetrics(scrapeContext = {}) {
    const ctx = { ...context, ...scrapeContext };

    if (config.collectDefault) {
      collectSystemMetrics(registry, ensureEventLoopMonitor());
      collectDatabaseMetrics(registry, ctx.db);
      collectCacheMetrics(registry, ctx.cache);
      collectResilienceMetrics(registry, ctx.breakers);
    }

    return registry.formatJson();
  }

  return {
    config,
    registry,
    requestMiddleware,
    getPrometheusMetrics,
    getJsonMetrics,
    requestsTotal,
    requestDuration,
    activeRequests,
    destroy,
    _setScrapeHandler(fn) {
      scrapeHandler = fn;
    },
  };
}

/**
 * Mount metrics endpoint onto Express application
 * @param {import('express').Application} app
 * @param {Object|boolean} [options]
 * @param {Object} [context={}]
 * @returns {Object|null} Metrics manager or null if disabled
 */
function setupMetricsMiddleware(app, options, context = {}) {
  const config = normalizeMetricsConfig(options);
  if (!config.enabled) {
    return null;
  }

  const manager = createMetricsManager(config, {
    ...context,
    app,
    db: context.db || app.db || (app.get ? app.get('db') : null),
    cache: context.cache || app.cache || (app.get ? app.get('cache') : null),
    breakers: context.breakers || app.breakers,
  });

  // Attach tracking middleware
  app.use(manager.requestMiddleware);

  if (!config.auth && process.env.NODE_ENV === 'production') {
    const warnMsg = `[webspresso:metrics] ${config.path} is publicly readable. Set metrics: { auth: process.env.METRICS_TOKEN } or restrict it at the proxy.`;
    if (typeof process.emitWarning === 'function') {
      process.emitWarning(warnMsg, 'SecurityWarning');
    } else {
      console.warn(warnMsg);
    }
  }

  // Mount scrape endpoint
  const metricsHandler = (req, res) => {
    // Optional auth verification (fail closed if auth object is configured without a valid token)
    if (config.auth) {
      const expectedToken = typeof config.auth === 'string' ? config.auth : config.auth.token;
      if (!expectedToken || typeof expectedToken !== 'string' || !expectedToken.trim()) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="Metrics"');
        return res.status(401).send('Unauthorized');
      }
      const authHeader = req.headers['authorization'] || '';
      const providedToken = authHeader.replace(/^Bearer\s+/i, '').trim();

      if (!safeCompare(String(providedToken), String(expectedToken))) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="Metrics"');
        return res.status(401).send('Unauthorized');
      }
    }

    const acceptsJson = req.path.endsWith('.json') || (req.headers.accept && req.headers.accept.includes('application/json'));

    if (acceptsJson) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(200).json(manager.getJsonMetrics());
    }

    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    return res.status(200).send(manager.getPrometheusMetrics());
  };

  // Dispatch /metrics and /metrics.json directly inside requestMiddleware to avoid 2 Express route layers
  manager._setScrapeHandler(metricsHandler);

  const shutdownManager = context.shutdownManager || app.shutdownManager;
  if (shutdownManager && typeof shutdownManager.onShutdown === 'function') {
    shutdownManager.onShutdown(() => {
      manager.destroy();
    });
  }

  return manager;
}

module.exports = {
  normalizeMetricsConfig,
  createMetricsManager,
  setupMetricsMiddleware,
};
