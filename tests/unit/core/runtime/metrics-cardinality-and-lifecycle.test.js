'use strict';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { createTempDir, cleanupDir } from '../../../utils';

const {
  MetricsRegistry,
  createMetricsRegistry,
  Counter,
  Gauge,
  Histogram,
  labelsKey,
  formatPrometheusValue,
  DEFAULT_MAX_SERIES,
  OVERFLOW_LABELS,
} = require('../../../../core/metrics/registry');
const {
  normalizeMetricsConfig,
  createMetricsManager,
  setupMetricsMiddleware,
} = require('../../../../core/metrics/middleware');
const {
  collectSystemMetrics,
  disposeCollectors,
} = require('../../../../core/metrics/collectors');
const {
  acquireEventLoopMonitor,
  createEventLoopMonitor,
  getSharedEventLoopMonitorRefCount,
} = require('../../../../core/health/probes');
const { createHealthManager } = require('../../../../core/health/middleware');
const { normalizeHealthConfig } = require('../../../../core/health/normalize');
const { exportStaticSite } = require('../../../../core/export/exporter');
const { buildConsoleContext } = require('../../../../core/console/context');

describe('WI-CORE-16: Metrics Cardinality, Shared Event-Loop Monitor, Exporter & Console Lifecycle', () => {
  // =========================================================================
  // 1. Metrics Cardinality & Unmatched 2xx Collapsing
  // =========================================================================
  describe('1. Metrics Middleware Cardinality Protection', () => {
    it('collapses unmatched 2xx routes to __unmatched__ to prevent cardinality explosion', async () => {
      const app = express();
      const manager = setupMetricsMiddleware(app, { enabled: true, collectDefault: false });

      // Matched Express route
      app.get('/users/:id', (req, res) => {
        res.status(200).json({ id: req.params.id });
      });

      // Mounted sub-router
      const apiRouter = express.Router();
      apiRouter.get('/items/:slug', (req, res) => {
        res.status(200).json({ slug: req.params.slug });
      });
      app.use('/api', apiRouter);

      // Catch-all middleware returning 200 (like express.static or SPA fallback) without req.route
      app.use((_req, res) => {
        res.status(200).type('text/plain').send('static-ok');
      });

      const agent = request(app);
      await agent.get('/users/1');
      await agent.get('/users/2');
      await agent.get('/api/items/alpha');
      await agent.get('/arbitrary/path/a');
      await agent.get('/arbitrary/path/b');
      await agent.get('/arbitrary/path/c');

      expect(manager.requestsTotal.get({ method: 'GET', route: '/users/:id', status: '200' })).toBe(2);
      expect(manager.requestsTotal.get({ method: 'GET', route: '/api/items/:slug', status: '200' })).toBe(1);
      expect(manager.requestsTotal.get({ method: 'GET', route: '__unmatched__', status: '200' })).toBe(3);

      // Arbitrary paths must NOT exist as individual series
      expect(manager.requestsTotal.get({ method: 'GET', route: '/arbitrary/path/a', status: '200' })).toBe(0);
      expect(manager.requestsTotal.get({ method: 'GET', route: '/arbitrary/path/b', status: '200' })).toBe(0);

      manager.destroy();
    });

    it('normalizes maxSeries with default 2000 and wires it to MetricsRegistry', () => {
      expect(normalizeMetricsConfig(true).maxSeries).toBe(DEFAULT_MAX_SERIES);
      expect(DEFAULT_MAX_SERIES).toBe(2000);

      const custom = normalizeMetricsConfig({ enabled: true, maxSeries: 50 });
      expect(custom.maxSeries).toBe(50);

      const manager = createMetricsManager({ enabled: true, maxSeries: 5 });
      expect(manager.registry.maxSeries).toBe(5);
      expect(manager.requestsTotal.maxSeries).toBe(5);
      expect(manager.requestDuration.maxSeries).toBe(5);
      manager.destroy();
    });
  });

  // =========================================================================
  // 2. Registry maxSeries, Overflow Bucket, labelsKey & Prometheus Values
  // =========================================================================
  describe('2. Metrics Registry Cardinality Cap, Delimiter Collisions & Formatting', () => {
    it('enforces maxSeries on Counter and routes excess series to __overflow__ bucket', () => {
      const counter = new Counter('req_total', 'Requests', { maxSeries: 3 });

      counter.inc({ route: '/a' }, 1);
      counter.inc({ route: '/b' }, 2);
      counter.inc({ route: '/c' }, 3);
      // Updating existing series still works at capacity
      counter.inc({ route: '/a' }, 4);

      // Excess unseen series route into overflow bucket
      counter.inc({ route: '/d' }, 5);
      counter.inc({ route: '/e' }, 6);
      counter.inc({ route: '/f' }, 7);

      expect(counter.values.size).toBe(4); // 3 tracked + 1 overflow
      expect(counter.get({ route: '/a' })).toBe(5);
      expect(counter.get({ route: '/b' })).toBe(2);
      expect(counter.get({ route: '/c' })).toBe(3);
      expect(counter.get({ route: '/d' })).toBe(0);
      expect(counter.get(OVERFLOW_LABELS)).toBe(18);
      expect(counter.toPrometheus()).toContain('req_total{__overflow__="true"} 18');
    });

    it('enforces maxSeries on Gauge (set, inc, dec) with overflow bucket', () => {
      const gauge = new Gauge('active_sessions', 'Active sessions', { maxSeries: 2 });

      gauge.set({ tenant: 't1' }, 10);
      gauge.set({ tenant: 't2' }, 20);
      // Updating existing series works
      gauge.inc({ tenant: 't1' }, 5);
      // Unseen series route to overflow
      gauge.inc({ tenant: 't3' }, 3);
      gauge.inc({ tenant: 't4' }, 4);
      gauge.dec({ tenant: 't5' }, 2);

      expect(gauge.values.size).toBe(3); // 2 tracked + 1 overflow
      expect(gauge.get({ tenant: 't1' })).toBe(15);
      expect(gauge.get({ tenant: 't2' })).toBe(20);
      expect(gauge.get(OVERFLOW_LABELS)).toBe(5);

      // set() on unseen series also targets overflow without growing map
      gauge.set({ tenant: 't6' }, 99);
      expect(gauge.values.size).toBe(3);
      expect(gauge.get(OVERFLOW_LABELS)).toBe(99);
    });

    it('enforces maxSeries on Histogram with overflow bucket', () => {
      const hist = new Histogram('latency_seconds', 'Latency', [0.1, 1], { maxSeries: 2 });

      hist.observe({ route: '/r1' }, 0.05);
      hist.observe({ route: '/r2' }, 0.5);
      // Updating existing series works
      hist.observe({ route: '/r1' }, 0.2);

      // Unseen series go into overflow bucket
      hist.observe({ route: '/r3' }, 0.02);
      hist.observe({ route: '/r4' }, 2.0);

      expect(hist.series.size).toBe(3); // 2 tracked + 1 overflow
      const prom = hist.toPrometheus();
      expect(prom).toContain('latency_seconds_count{__overflow__="true"} 2');
      expect(prom).toContain('latency_seconds_sum{__overflow__="true"} 2.02');
      expect(prom).toContain('latency_seconds_bucket{__overflow__="true",le="0.1"} 1');
    });

    it('prevents labelsKey delimiter collisions across arbitrary label keys and values', () => {
      // Previously both produced "a=1,b=2"
      expect(labelsKey({ a: '1,b=2' })).not.toBe(labelsKey({ a: '1', b: '2' }));

      // Previously both produced "a=1=2"
      expect(labelsKey({ 'a=1': '2' })).not.toBe(labelsKey({ a: '1=2' }));

      // Length-prefixed delimiter injection attempt
      expect(labelsKey({ a: '1;1:b=1:2' })).not.toBe(labelsKey({ a: '1', b: '2' }));

      // Order invariance preserved
      expect(labelsKey({ b: '2', a: '1' })).toBe(labelsKey({ a: '1', b: '2' }));

      // Verify Counter keeps colliding label sets completely separate
      const counter = new Counter('collision_test');
      counter.inc({ a: '1,b=2' }, 10);
      counter.inc({ a: '1', b: '2' }, 20);
      expect(counter.get({ a: '1,b=2' })).toBe(10);
      expect(counter.get({ a: '1', b: '2' })).toBe(20);
      expect(counter.values.size).toBe(2);
    });

    it('formats NaN, +Inf, and -Inf according to Prometheus exposition spec', () => {
      expect(formatPrometheusValue(NaN)).toBe('NaN');
      expect(formatPrometheusValue(Infinity)).toBe('+Inf');
      expect(formatPrometheusValue(-Infinity)).toBe('-Inf');
      expect(formatPrometheusValue(42.5)).toBe('42.5');

      const gauge = new Gauge('special_values', 'Special float values');
      gauge.set({ kind: 'nan' }, NaN);
      gauge.set({ kind: 'pos_inf' }, Infinity);
      gauge.set({ kind: 'neg_inf' }, -Infinity);

      const prom = gauge.toPrometheus();
      expect(prom).toContain('special_values{kind="nan"} NaN');
      expect(prom).toContain('special_values{kind="pos_inf"} +Inf');
      expect(prom).toContain('special_values{kind="neg_inf"} -Inf');
      expect(prom).not.toContain(' Infinity');
      expect(prom).not.toContain(' -Infinity');

      // Counter ignores NaN and Infinity so monotonic counts cannot be poisoned
      const counter = new Counter('monotonic_counter');
      counter.inc(5);
      counter.inc(NaN);
      counter.inc(Infinity);
      counter.inc(-Infinity);
      expect(counter.get()).toBe(5);

      // Histogram ignores NaN and formats +Inf sum cleanly
      const hist = new Histogram('special_hist', 'Special hist', [1]);
      hist.observe(NaN);
      expect(hist.series.size).toBe(0);
      hist.observe(Infinity);
      expect(hist.toPrometheus()).toContain('special_hist_sum +Inf');
      expect(hist.toPrometheus()).toContain('special_hist_count 1');
    });
  });

  // =========================================================================
  // 3. Shared Lifecycle-Managed Event Loop Monitor
  // =========================================================================
  describe('3. Shared Lifecycle-Managed Event Loop Monitor', () => {
    afterEach(() => {
      disposeCollectors();
    });

    it('shares a single reference-counted monitor across health and metrics and disables cleanly on teardown', () => {
      const baseRef = getSharedEventLoopMonitorRefCount();

      const h1 = createEventLoopMonitor();
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef + 1);

      const h2 = acquireEventLoopMonitor();
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef + 2);

      // Both handles produce valid stats
      expect(typeof h1.getStats().p99Ms).toBe('number');
      expect(typeof h2.getStats().p50Ms).toBe('number');

      // Idempotent destroy/disable on h1
      h1.destroy();
      h1.destroy();
      h1.disable();
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef + 1);
      expect(h1.getStats()).toEqual({ meanMs: 0, maxMs: 0, p50Ms: 0, p99Ms: 0 });

      // h2 still works until destroyed
      expect(typeof h2.getStats().meanMs).toBe('number');
      h2.disable();
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef);

      // Re-acquiring after full release works cleanly
      const h3 = acquireEventLoopMonitor();
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef + 1);
      expect(typeof h3.getStats().maxMs).toBe('number');
      h3.destroy();
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef);
    });

    it('releases monitor handles from both healthManager and metricsManager on shutdown', () => {
      const baseRef = getSharedEventLoopMonitorRefCount();
      const shutdownCallbacks = [];
      const mockShutdownManager = {
        onShutdown: (fn) => shutdownCallbacks.push(fn),
      };

      const healthManager = createHealthManager(normalizeHealthConfig(true), {});
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef + 1);

      const app = express();
      const metricsManager = setupMetricsMiddleware(
        app,
        { enabled: true, collectDefault: true },
        { shutdownManager: mockShutdownManager }
      );
      // Lazily acquired on first scrape
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef + 1);

      metricsManager.getPrometheusMetrics();
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef + 2);

      // Trigger shutdown callbacks + healthManager.destroy()
      for (const cb of shutdownCallbacks) cb();
      healthManager.destroy();

      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef);
    });

    it('disposeCollectors releases the standalone collectSystemMetrics monitor handle', () => {
      const baseRef = getSharedEventLoopMonitorRefCount();
      const registry = createMetricsRegistry();

      collectSystemMetrics(registry);
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef + 1);

      disposeCollectors();
      expect(getSharedEventLoopMonitorRefCount()).toBe(baseRef);
    });
  });

  // =========================================================================
  // 4. Static Exporter Lifecycle & DB Resolution Order
  // =========================================================================
  describe('4. Static Exporter Resource Cleanup & DB Resolution Order', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = createTempDir('webspresso-wave2-export');
    });

    afterEach(() => {
      cleanupDir(tmpDir);
    });

    it('resolves created.db before discoverExportRoutes and calls appClose in finally', async () => {
      const pagesDir = path.join(tmpDir, 'pages');
      const outDir = path.join(tmpDir, 'dist');
      fs.mkdirSync(path.join(pagesDir, 'items'), { recursive: true });

      fs.writeFileSync(path.join(pagesDir, 'items', '[id].njk'), '<p>Item</p>');
      fs.writeFileSync(
        path.join(pagesDir, 'items', '[id].js'),
        `module.exports = {
          async generateStaticParams({ db }) {
            if (!db || !db.items) {
              throw new Error('DB was not resolved before discoverExportRoutes');
            }
            return db.items.map((id) => ({ id }));
          }
        };`
      );

      const closeSpy = vi.fn().mockResolvedValue(undefined);
      const mockApp = express();
      mockApp.get('/items/:id', (req, res) => {
        const safeId = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
        res.status(200).type('text/plain').send(`Item ${safeId}`);
      });

      const exportOptions = {
        cwd: tmpDir,
        pagesDir,
        outDir,
        copyAssets: false,
        silent: true,
        createApp: () => ({
          app: mockApp,
          db: { items: ['alpha', 'beta'] },
          close: closeSpy,
        }),
      };

      const result = await exportStaticSite(exportOptions);

      expect(result.rendered).toBe(2);
      expect(result.errors).toEqual([]);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledWith('static_export_complete');
      // Caller options object must not be mutated
      expect(exportOptions.db).toBeUndefined();
      expect(fs.readFileSync(path.join(outDir, 'items', 'alpha', 'index.html'), 'utf8')).toContain('Item alpha');
    });

    it('calls appClose even when zero routes are discovered', async () => {
      const pagesDir = path.join(tmpDir, 'pages');
      const outDir = path.join(tmpDir, 'dist');
      fs.mkdirSync(pagesDir, { recursive: true });

      const closeSpy = vi.fn().mockResolvedValue(undefined);
      const mockApp = express();

      const result = await exportStaticSite({
        cwd: tmpDir,
        pagesDir,
        outDir,
        copyAssets: false,
        silent: true,
        createApp: () => ({
          app: mockApp,
          close: closeSpy,
        }),
      });

      expect(result.total).toBe(0);
      expect(result.rendered).toBe(0);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it('does NOT close a caller-supplied options.app but still uses options.app.db for discovery', async () => {
      const pagesDir = path.join(tmpDir, 'pages');
      const outDir = path.join(tmpDir, 'dist');
      fs.mkdirSync(path.join(pagesDir, 'docs'), { recursive: true });

      fs.writeFileSync(path.join(pagesDir, 'docs', '[slug].njk'), '<p>Doc</p>');
      fs.writeFileSync(
        path.join(pagesDir, 'docs', '[slug].js'),
        `module.exports = {
          async generateStaticParams({ db }) {
            return (db && db.slugs ? db.slugs : []).map((slug) => ({ slug }));
          }
        };`
      );

      const callerCloseSpy = vi.fn();
      const callerApp = express();
      callerApp.db = { slugs: ['intro'] };
      callerApp.close = callerCloseSpy;
      callerApp.get('/docs/:slug', (req, res) => {
        const safeSlug = String(req.params.slug || '').replace(/[^a-zA-Z0-9_-]/g, '');
        res.status(200).type('text/plain').send(`Doc ${safeSlug}`);
      });

      const result = await exportStaticSite({
        cwd: tmpDir,
        pagesDir,
        outDir,
        copyAssets: false,
        silent: true,
        app: callerApp,
      });

      expect(result.rendered).toBe(1);
      expect(callerCloseSpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 5. Console Context Teardown Hygiene
  // =========================================================================
  describe('5. Console Context Teardown & Handle Cleanup', () => {
    it('tears down owned console resources cleanly and idempotently without starting background polling', async () => {
      const onTeardownSpy = vi.fn();
      const appCloseSpy = vi.fn().mockResolvedValue(undefined);

      const { context, teardown } = await buildConsoleContext({
        rootDir: __dirname,
        env: 'test',
        app: { close: appCloseSpy },
        closeApp: true,
        onTeardown: onTeardownSpy,
      });

      // Default queue must NOT auto-start background timers in console mode
      if (context.queue && typeof context.queue.isRunning === 'boolean') {
        expect(context.queue.isRunning).toBe(false);
      }

      // Add entries to cache and listeners to events to verify cleanup
      context.cache.set('k1', 'v1');
      expect(context.cache.size).toBe(1);

      const listener = vi.fn();
      context.events.on('test.event', listener);

      const queueStopSpy = context.queue && typeof context.queue.stop === 'function'
        ? vi.spyOn(context.queue, 'stop')
        : null;

      await teardown();
      // Idempotent second call must not re-run teardown
      await teardown();

      expect(onTeardownSpy).toHaveBeenCalledTimes(1);
      expect(appCloseSpy).toHaveBeenCalledTimes(1);
      expect(context.cache.size).toBe(0);
      if (queueStopSpy) {
        expect(queueStopSpy).toHaveBeenCalledTimes(1);
      }
    });

    it('does not destroy caller-provided db or app (when closeApp is not set)', async () => {
      const callerDbDestroy = vi.fn();
      const callerAppClose = vi.fn();

      const { teardown } = await buildConsoleContext({
        rootDir: __dirname,
        env: 'test',
        db: {
          getRepository: () => ({}),
          knex: { destroy: callerDbDestroy },
          close: callerDbDestroy,
        },
        app: { close: callerAppClose },
      });

      await teardown();

      expect(callerDbDestroy).not.toHaveBeenCalled();
      expect(callerAppClose).not.toHaveBeenCalled();
    });
  });
});
