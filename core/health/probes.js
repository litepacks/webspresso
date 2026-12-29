'use strict';

/**
 * Webspresso System & Component Health Probes
 * Gathers system metrics (uptime, memory, event loop delay),
 * tests database and queue availability, and runs user-defined health probes.
 *
 * @module core/health/probes
 */

const { monitorEventLoopDelay } = require('perf_hooks');

/**
 * Formats bytes to human-readable megabytes
 * @param {number} bytes
 * @returns {string}
 */
function formatMb(bytes) {
  if (typeof bytes !== 'number' || isNaN(bytes)) return '0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const DEFAULT_EVENT_LOOP_WINDOW_MS = 60000;

let sharedEventLoopHistogram = null;
let sharedEventLoopRefCount = 0;
let sharedEventLoopWindowStart = 0;

/**
 * Returns the active reference count for the shared event loop monitor.
 * @returns {number}
 */
function getSharedEventLoopMonitorRefCount() {
  return sharedEventLoopRefCount;
}

/**
 * Acquires a reference-counted handle to the shared event loop delay monitor.
 * Prevents duplicate `monitorEventLoopDelay` histograms across health probes and metrics collectors,
 * windows/resets the histogram periodically so stale spikes do not linger forever,
 * and disables the underlying histogram when the last active handle is destroyed/disabled.
 * @param {Object} [options]
 * @param {number} [options.windowMs=60000] - Window duration in ms after which histogram resets
 * @returns {{ getStats: (opts?: { reset?: boolean }) => Object, reset: () => void, destroy: () => void, disable: () => void }|null}
 */
function acquireEventLoopMonitor(options = {}) {
  try {
    const windowMs = typeof options?.windowMs === 'number' && options.windowMs > 0
      ? options.windowMs
      : DEFAULT_EVENT_LOOP_WINDOW_MS;

    if (!sharedEventLoopHistogram) {
      const histogram = monitorEventLoopDelay({ resolution: 20 });
      histogram.enable();
      sharedEventLoopHistogram = histogram;
      sharedEventLoopWindowStart = Date.now();
    }

    sharedEventLoopRefCount += 1;
    let released = false;

    const reset = () => {
      if (released || !sharedEventLoopHistogram) return;
      try {
        if (typeof sharedEventLoopHistogram.reset === 'function') {
          sharedEventLoopHistogram.reset();
        }
        sharedEventLoopWindowStart = Date.now();
      } catch {}
    };

    const release = () => {
      if (released) return;
      released = true;
      sharedEventLoopRefCount = Math.max(0, sharedEventLoopRefCount - 1);
      if (sharedEventLoopRefCount === 0 && sharedEventLoopHistogram) {
        try {
          sharedEventLoopHistogram.disable();
        } catch {}
        sharedEventLoopHistogram = null;
        sharedEventLoopWindowStart = 0;
      }
    };

    return {
      getStats(statsOptions) {
        const histogram = !released ? sharedEventLoopHistogram : null;
        if (!histogram) {
          return { meanMs: 0, maxMs: 0, p50Ms: 0, p99Ms: 0 };
        }
        const rawMean = histogram.mean;
        const rawMax = histogram.max;
        const meanNs = Number.isFinite(rawMean) ? rawMean : 0;
        const maxNs = Number.isFinite(rawMax) ? rawMax : 0;
        const rawP50 = histogram.percentile ? histogram.percentile(50) : 0;
        const rawP99 = histogram.percentile ? histogram.percentile(99) : 0;
        const p50Ns = Number.isFinite(rawP50) ? rawP50 : 0;
        const p99Ns = Number.isFinite(rawP99) ? rawP99 : 0;

        const stats = {
          meanMs: Math.round((meanNs / 1e6) * 100) / 100,
          maxMs: Math.round((maxNs / 1e6) * 100) / 100,
          p50Ms: Math.round((p50Ns / 1e6) * 100) / 100,
          p99Ms: Math.round((p99Ns / 1e6) * 100) / 100,
        };

        const now = Date.now();
        if (statsOptions?.reset === true || (now - sharedEventLoopWindowStart) >= windowMs) {
          reset();
        }

        return stats;
      },
      reset,
      destroy: release,
      disable: release,
    };
  } catch {
    return null;
  }
}

/**
 * Creates (acquires) a lifecycle-managed handle to the shared event loop delay monitor.
 * @param {Object} [options]
 * @returns {{ getStats: (opts?: { reset?: boolean }) => Object, reset: () => void, destroy: () => void, disable: () => void }|null}
 */
function createEventLoopMonitor(options) {
  return acquireEventLoopMonitor(options);
}

/**
 * Collects runtime system health metrics
 * @param {Object} [monitor] - Event loop monitor instance
 * @returns {Object}
 */
function getSystemMetrics(monitor = null) {
  const mem = process.memoryUsage();
  const uptimeSeconds = Math.floor(process.uptime());

  const metrics = {
    uptimeSeconds,
    memory: {
      rss: formatMb(mem.rss),
      heapUsed: formatMb(mem.heapUsed),
      heapTotal: formatMb(mem.heapTotal),
      external: formatMb(mem.external),
      bytes: {
        rss: mem.rss,
        heapUsed: mem.heapUsed,
        heapTotal: mem.heapTotal,
      },
    },
    pid: process.pid,
    nodeVersion: process.version,
    platform: process.platform,
  };

  if (monitor && typeof monitor.getStats === 'function') {
    metrics.eventLoopLag = monitor.getStats();
  }

  return metrics;
}

/**
 * Safely probes database connectivity with timeout
 * @param {Object} db - Webspresso database instance
 * @param {number} [timeoutMs=3000] - Timeout in milliseconds
 * @returns {Promise<{ status: 'up'|'down'|'skipped', latencyMs?: number, error?: string }>}
 */
async function probeDatabase(db, timeoutMs = 3000) {
  if (!db) {
    return { status: 'skipped', message: 'No database configured' };
  }

  const knex = db.knex || db;
  if (!knex || typeof knex.raw !== 'function') {
    return { status: 'up', message: 'Custom database without raw ping' };
  }

  const startTime = Date.now();
  let timer = null;

  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Database ping timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer?.unref === 'function') timer.unref();
    });

    const pingPromise = Promise.resolve(knex.raw('SELECT 1'));
    if (typeof pingPromise.catch === 'function') {
      pingPromise.catch(() => {});
    }

    await Promise.race([pingPromise, timeoutPromise]);
    const latencyMs = Date.now() - startTime;
    return { status: 'up', latencyMs };
  } catch (err) {
    return { status: 'down', error: err.message };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Probes background worker queue readiness with timeout protection
 * @param {Object} queue - Queue instance
 * @param {number} [timeoutMs=3000] - Timeout in milliseconds
 * @returns {Promise<{ status: 'up'|'down'|'skipped', latencyMs?: number, stats?: Object, error?: string }>}
 */
async function probeQueue(queue, timeoutMs = 3000) {
  if (!queue) {
    return { status: 'skipped', message: 'No queue configured' };
  }

  let timer = null;
  const startTime = Date.now();
  try {
    if (typeof queue.getStats === 'function') {
      const effectiveTimeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 3000;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Queue probe timed out after ${effectiveTimeout}ms`));
        }, effectiveTimeout);
        if (typeof timer?.unref === 'function') timer.unref();
      });

      const statsPromise = Promise.resolve().then(() => queue.getStats());
      statsPromise.catch(() => {});

      const stats = await Promise.race([statsPromise, timeoutPromise]);
      return { status: 'up', latencyMs: Date.now() - startTime, stats };
    }
    if (typeof queue.isReady === 'boolean') {
      return { status: queue.isReady ? 'up' : 'down' };
    }
    return { status: 'up' };
  } catch (err) {
    return { status: 'down', error: err.message };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs user-registered custom health checks concurrently
 * @param {Record<string, Function>} checks - Map of named probe functions
 * @param {Object} context - Server context
 * @param {number} [timeoutMs=3000] - Timeout per probe
 * @returns {Promise<{ isHealthy: boolean, results: Record<string, Object> }>}
 */
async function probeCustomChecks(checks = {}, context = {}, timeoutMs = 3000) {
  const entries = Object.entries(checks);
  if (entries.length === 0) {
    return { isHealthy: true, results: {} };
  }

  const results = {};
  let isHealthy = true;

  const promises = entries.map(async ([name, checkFn]) => {
    let timer = null;
    const startTime = Date.now();
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Health check "${name}" timed out after ${timeoutMs}ms`)), timeoutMs);
        if (typeof timer?.unref === 'function') timer.unref();
      });

      const checkPromise = Promise.resolve().then(() => checkFn(context));
      checkPromise.catch(() => {});

      const res = await Promise.race([checkPromise, timeoutPromise]);
      const latencyMs = Date.now() - startTime;

      if (res === false || (res && typeof res === 'object' && res.status === 'down')) {
        isHealthy = false;
        results[name] = { status: 'down', latencyMs, ...(typeof res === 'object' ? res : {}) };
      } else {
        results[name] = { status: 'up', latencyMs, ...(typeof res === 'object' ? res : {}) };
      }
    } catch (err) {
      isHealthy = false;
      results[name] = { status: 'down', error: err.message };
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  await Promise.all(promises);
  return { isHealthy, results };
}

module.exports = {
  formatMb,
  acquireEventLoopMonitor,
  createEventLoopMonitor,
  getSharedEventLoopMonitorRefCount,
  getSystemMetrics,
  probeDatabase,
  probeQueue,
  probeCustomChecks,
};
