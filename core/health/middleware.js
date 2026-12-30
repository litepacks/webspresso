'use strict';

/**
 * Webspresso Health Check Middleware & Coordinator
 * Exposes /healthz (liveness) and /readyz (readiness) endpoints conforming to cloud & Kubernetes standards.
 *
 * @module core/health/middleware
 */

const { normalizeHealthConfig } = require('./normalize');
const {
  createEventLoopMonitor,
  getSystemMetrics,
  probeDatabase,
  probeQueue,
  probeCustomChecks,
} = require('./probes');

/**
 * Creates a health manager instance coordinating probes and runtime metrics.
 *
 * @param {Object} config - Normalized health configuration
 * @param {Object} [context={}] - Server context (db, queue, shutdownManager)
 * @returns {Object} HealthManager
 */
function createHealthManager(config, context = {}) {
  const eventLoopMonitor = config.eventLoopLag ? createEventLoopMonitor() : null;

  async function getLiveness() {
    const metrics = getSystemMetrics(eventLoopMonitor);
    let status = 'ok';

    if (config.eventLoopLag && metrics.eventLoopLag && config.eventLoopThresholdMs) {
      if (metrics.eventLoopLag.meanMs > config.eventLoopThresholdMs) {
        status = 'degraded';
      }
    }

    return {
      status,
      timestamp: new Date().toISOString(),
      ...metrics,
    };
  }

  async function getReadiness() {
    const shutdownManager = context.shutdownManager || context.app?.shutdownManager;

    // 1. Check if server is currently draining connections during shutdown
    if (shutdownManager && (shutdownManager.isShuttingDown || shutdownManager.isClosed)) {
      return {
        ready: false,
        status: 'draining',
        message: 'Server is currently shutting down and draining active connections',
        timestamp: new Date().toISOString(),
      };
    }

    let isReady = true;
    const checks = {};

    // 2. Check Database connectivity
    if (config.db && context.db) {
      const dbResult = await probeDatabase(context.db, config.timeoutMs);
      checks.database = dbResult;
      if (dbResult.status === 'down') {
        isReady = false;
      }
    }

    // 3. Check Queue readiness
    if (config.queue && context.queue) {
      const queueResult = await probeQueue(context.queue, config.timeoutMs);
      checks.queue = queueResult;
      if (queueResult.status === 'down') {
        isReady = false;
      }
    }

    // 4. Run user-defined custom checks
    if (config.checks && Object.keys(config.checks).length > 0) {
      const customResults = await probeCustomChecks(config.checks, context, config.timeoutMs);
      checks.custom = customResults.results;
      if (!customResults.isHealthy) {
        isReady = false;
      }
    }

    return {
      ready: isReady,
      status: isReady ? 'ready' : 'unhealthy',
      timestamp: new Date().toISOString(),
      checks,
    };
  }

  async function getStatus() {
    const [liveness, readiness] = await Promise.all([getLiveness(), getReadiness()]);
    return {
      status: readiness.ready ? liveness.status : 'unhealthy',
      liveness,
      readiness,
    };
  }

  function destroy() {
    if (eventLoopMonitor) {
      eventLoopMonitor.destroy();
    }
  }

  return {
    config,
    getLiveness,
    getReadiness,
    getStatus,
    destroy,
  };
}

const REDACTED_HEALTH_KEYS = new Set(['nodeVersion', 'pid', 'platform']);

/**
 * Deep-copies a health payload, dropping runtime fingerprint fields and replacing
 * dependency error messages with a generic value. Guarded against circular references.
 * @param {*} value
 * @param {WeakSet<object>} [seen]
 * @returns {*}
 */
function redactHealthDetails(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactHealthDetails(item, seen));
    }
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (REDACTED_HEALTH_KEYS.has(key)) continue;
      out[key] = key === 'error' && typeof val === 'string'
        ? 'unavailable'
        : redactHealthDetails(val, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Mounts standard health check endpoints onto the Express app
 *
 * @param {import('express').Application} app
 * @param {Object} [options] - Health check options or createApp options
 * @param {Object} [context={}] - Server context (db, queue, shutdownManager)
 * @returns {Object|null} Active HealthManager or null if disabled
 */
function setupHealthMiddleware(app, options = {}, context = {}) {
  const config = normalizeHealthConfig(options);
  if (!config.enabled) {
    return null;
  }

  const resolveInstance = (v) => (v && typeof v === 'object' ? v : null);
  const serverContext = {
    ...context,
    app,
    db:
      resolveInstance(context.db) ||
      resolveInstance(options.db) ||
      resolveInstance(config.db) ||
      resolveInstance(app.db) ||
      (app.get ? resolveInstance(app.get('db')) : null),
    queue:
      resolveInstance(context.queue) ||
      resolveInstance(options.queue) ||
      resolveInstance(config.queue) ||
      resolveInstance(app.queue) ||
      (app.get ? resolveInstance(app.get('queue')) : null),
    shutdownManager:
      resolveInstance(context.shutdownManager) ||
      resolveInstance(options.shutdownManager) ||
      resolveInstance(config.shutdownManager) ||
      resolveInstance(app.shutdownManager),
  };

  const healthManager = createHealthManager(config, serverContext);

  // Health endpoints are usually public. Outside development, hide fingerprinting details and raw
  // dependency error messages (which can contain hostnames, ports or file paths) unless opted in.
  const rawOpts = options && typeof options === 'object'
    ? (options.healthCheck ?? options.server?.healthCheck ?? options)
    : null;
  const exposeDetails = rawOpts && typeof rawOpts === 'object' && typeof rawOpts.exposeDetails === 'boolean'
    ? rawOpts.exposeDetails
    : process.env.NODE_ENV !== 'production';
  const publicBody = (body) => (exposeDetails ? body : redactHealthDetails(body));

  // Helper to attach configured headers (Cache-Control: no-store, etc.)
  function applyHealthHeaders(res) {
    if (config.headers && typeof config.headers === 'object') {
      for (const [key, val] of Object.entries(config.headers)) {
        res.setHeader(key, val);
      }
    }
  }

  // Register all health endpoints into a single O(1) Map-dispatched middleware
  // instead of 3 separate Express route regex layers checked on every request.
  const healthRoutes = new Map();

  // 1. Liveness Endpoint (/healthz) — skip if combinedPath claims the same route (e.g. string shorthand)
  if (config.path && config.path !== config.combinedPath) {
    healthRoutes.set(config.path, async (req, res) => {
      try {
        applyHealthHeaders(res);
        const liveness = await healthManager.getLiveness();
        const statusCode = liveness.status === 'ok' ? 200 : 200; // Liveness passes if process responds
        return res.status(statusCode).json(publicBody(liveness));
      } catch (err) {
        return res.status(500).json(publicBody({ status: 'error', error: err.message }));
      }
    });
  }

  // 2. Readiness Endpoint (/readyz)
  if (config.readyPath && config.readyPath !== config.path && config.readyPath !== config.combinedPath) {
    healthRoutes.set(config.readyPath, async (req, res) => {
      try {
        applyHealthHeaders(res);
        const readiness = await healthManager.getReadiness();
        const statusCode = readiness.ready ? 200 : 503;
        return res.status(statusCode).json(publicBody(readiness));
      } catch (err) {
        return res.status(503).json(publicBody({ ready: false, status: 'error', error: err.message }));
      }
    });
  }

  // 3. Combined Diagnostic Endpoint (/health or string shorthand path)
  if (config.combinedPath) {
    healthRoutes.set(config.combinedPath, async (req, res) => {
      try {
        applyHealthHeaders(res);
        const status = await healthManager.getStatus();
        const statusCode = status.readiness.ready ? 200 : 503;
        return res.status(statusCode).json(publicBody(status));
      } catch (err) {
        return res.status(503).json(publicBody({ status: 'error', error: err.message }));
      }
    });
  }

  if (healthRoutes.size > 0) {
    if (typeof app.use === 'function') {
      app.use(function healthEndpointsMiddleware(req, res, next) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return next();
        }
        const rawUrl = req.url;
        let pathname;
        if (typeof rawUrl === 'string' && rawUrl.length > 0 && rawUrl.charCodeAt(0) === 47) {
          const qIdx = rawUrl.indexOf('?');
          pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
        } else {
          pathname = req.path || '/';
        }
        const handler = healthRoutes.get(pathname);
        if (handler) {
          return handler(req, res, next);
        }
        return next();
      });
    } else if (typeof app.get === 'function') {
      for (const [routePath, handler] of healthRoutes.entries()) {
        app.get(routePath, handler);
      }
    }
  }

  // Decorate app for programmatic inspection
  app.healthManager = healthManager;
  app.getHealthStatus = () => healthManager.getStatus();

  // Attach cleanup to shutdownManager
  if (serverContext.shutdownManager && typeof serverContext.shutdownManager.onShutdown === 'function') {
    serverContext.shutdownManager.onShutdown(() => {
      healthManager.destroy();
    });
  }

  return healthManager;
}

module.exports = {
  createHealthManager,
  redactHealthDetails,
  setupHealthMiddleware,
};
