import { describe, it, expect, vi, afterEach } from 'vitest';

const { pick, omit, deepClone } = require('../../../../core/utils/object');
const { parseDurationSec, parseDurationMs } = require('../../../../core/utils/time');
const { parseWindow } = require('../../../../core/rate-limit/utils');
const { parseTtlMs: secretsParseTtlMs } = require('../../../../core/secrets/manager');
const core = require('../../../../core');

const { RedisSessionStore, InMemoryRedisClient } = require('../../../../core/auth/redis-session');
const { createKvSessionTracker } = require('../../../../core/auth/sessions');
const { MemoryRateLimitStore } = require('../../../../core/rate-limit/stores/memory');
const { RedisRateLimitStore } = require('../../../../core/rate-limit/stores/redis');
const { RateLimiter, createRateLimiter } = require('../../../../core/rate-limit/limiter');
const { renderFormFor } = require('../../../../core/forms/form-builder');

const { QueueManager } = require('../../../../core/queue/manager');
const { TaskScheduler } = require('../../../../core/queue/scheduler');
const { SqsQueueAdapter } = require('../../../../core/queue/adapters/sqs');
const { PubSubQueueAdapter } = require('../../../../core/queue/adapters/pubsub');
const { CircuitBreakerRegistry } = require('../../../../core/resilience/registry');
const {
  createAppContext,
  runWithAppContext,
  setAppContext,
  getAppContext,
  getDb,
  hasDb,
  resetAppContext,
} = require('../../../../core/context/app-context');

describe('Wave 4 Track C: Utils, Exports, Scale-Out, Rate Limit, Forms, Queue & Context', () => {
  afterEach(() => {
    resetAppContext();
  });

  // =========================================================================
  // WI-CORE-31: Object utils, Time utils & unified duration parsing, core/index.js
  // =========================================================================
  describe('WI-CORE-31: core/utils/object.js', () => {
    it('pick ignores inherited prototype properties and blocks forbidden keys', () => {
      const proto = { inherited: 'secret' };
      const obj = Object.create(proto);
      obj.a = 1;
      obj.b = 2;

      const picked = pick(obj, ['a', 'inherited', 'toString', '__proto__', 'constructor', 'prototype']);
      expect(picked).toEqual({ a: 1 });
      expect(Object.prototype.hasOwnProperty.call(picked, 'inherited')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(picked, 'toString')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(picked, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(picked, 'constructor')).toBe(false);
    });

    it('omit ignores inherited prototype properties and strips forbidden keys', () => {
      const proto = { leaked: 'nope' };
      const obj = Object.create(proto);
      obj.a = 1;
      obj.b = 2;
      Object.defineProperty(obj, '__proto__', { value: { polluted: true }, enumerable: true });

      const omitted = omit(obj, ['b']);
      expect(omitted).toEqual({ a: 1 });
      expect(Object.prototype.hasOwnProperty.call(omitted, 'leaked')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(omitted, '__proto__')).toBe(false);
      expect(({}).polluted).toBeUndefined();
    });

    it('deepClone handles circular object and array references without stack overflow', () => {
      const obj = { name: 'root', nested: { count: 1 }, list: [1, 2] };
      obj.self = obj;
      obj.nested.parent = obj;
      obj.list.push(obj.list);

      const cloned = deepClone(obj);
      expect(cloned).not.toBe(obj);
      expect(cloned.name).toBe('root');
      expect(cloned.self).toBe(cloned);
      expect(cloned.nested).not.toBe(obj.nested);
      expect(cloned.nested.parent).toBe(cloned);
      expect(cloned.list).not.toBe(obj.list);
      expect(cloned.list[2]).toBe(cloned.list);
    });
  });

  describe('WI-CORE-31: Unified duration parsing & NaN/Infinity guards', () => {
    it('parseDurationSec guards NaN, Infinity, and -Infinity while preserving finite numbers', () => {
      expect(parseDurationSec(NaN, 120)).toBe(120);
      expect(parseDurationSec(Infinity, 120)).toBe(120);
      expect(parseDurationSec(-Infinity, 120)).toBe(120);
      expect(parseDurationSec(-10, 120)).toBe(-10);
      expect(parseDurationSec(0, 120)).toBe(0);
      expect(parseDurationSec('15m')).toBe(900);
    });

    it('parseDurationMs guards NaN and Infinity and supports unified options', () => {
      expect(parseDurationMs(NaN, 5000)).toBe(5000);
      expect(parseDurationMs(Infinity, 5000)).toBe(5000);
      expect(parseDurationMs(-Infinity, 5000)).toBe(5000);
      expect(parseDurationMs('1.5s')).toBe(1500);
      expect(parseDurationMs('500', 1000, { defaultUnit: 'ms' })).toBe(500);
      expect(parseDurationMs(0, 1000, { allowZero: true })).toBe(0);
    });

    it('rate-limit parseWindow and secrets parseTtlMs delegate cleanly to core/utils/time', () => {
      expect(parseWindow('15m')).toBe(900_000);
      expect(parseWindow('500')).toBe(500);
      expect(parseWindow('1.5s')).toBe(1500);
      expect(parseWindow('1w')).toBe(604_800_000);
      expect(parseWindow(NaN)).toBe(60_000);
      expect(parseWindow(Infinity)).toBe(60_000);
      expect(parseWindow('10x')).toBe(60_000);

      expect(secretsParseTtlMs('5m')).toBe(300_000);
      expect(secretsParseTtlMs('500')).toBe(500);
      expect(secretsParseTtlMs(0)).toBe(0);
      expect(secretsParseTtlMs(-10)).toBe(0);
      expect(secretsParseTtlMs(NaN)).toBe(300_000);
      expect(secretsParseTtlMs(Infinity)).toBe(300_000);
      expect(secretsParseTtlMs('invalid')).toBe(300_000);
    });
  });

  describe('WI-CORE-31: core/index.js lazy getters & built-in service factories', () => {
    it('exports all 3 previously missing built-in service factories', () => {
      expect(typeof core.createWebhookServices).toBe('function');
      expect(typeof core.createQueueServices).toBe('function');
      expect(typeof core.createSecurityServices).toBe('function');
    });

    it('exports lazy getters for all missing core/* subsystems without breaking existing rateLimit fn', () => {
      const expectedNamespaces = [
        'compression',
        'console',
        'earlyHints',
        'export',
        'staticExport',
        'forms',
        'health',
        'kernel',
        'limits',
        'openapi',
        'plugins',
        'rateLimiter',
        'realtime',
        'shutdown',
        'sse',
        'ssr',
        'stream',
        'studio',
        'utils',
        'validation',
      ];
      for (const ns of expectedNamespaces) {
        const desc = Object.getOwnPropertyDescriptor(core, ns);
        expect(desc, `descriptor for core.${ns}`).toBeDefined();
        expect(typeof desc.get, `lazy getter for core.${ns}`).toBe('function');
        expect(core[ns]).toBeTruthy();
      }
      // Backward compatibility: core.rateLimit remains the middleware factory function
      expect(typeof core.rateLimit).toBe('function');
    });
  });

  // =========================================================================
  // WI-CORE-32: Non-blocking Redis SCAN & paginated KV list
  // =========================================================================
  describe('WI-CORE-32: Redis SCAN & KV pagination', () => {
    it('RedisSessionStore uses SCAN instead of blocking KEYS across all/length/clear', async () => {
      const keysSpy = vi.fn(() => {
        throw new Error('KEYS should not be called when SCAN is available');
      });
      const delSpy = vi.fn(async () => 1);
      const data = {
        'sess:a': JSON.stringify({ user: 1 }),
        'sess:b': JSON.stringify({ user: 2 }),
        'sess:c': JSON.stringify({ user: 3 }),
      };
      const scanSpy = vi.fn(async (cursor) => {
        if (cursor === '0') return ['2', ['sess:a', 'sess:b']];
        return ['0', ['sess:b', 'sess:c']]; // includes duplicate 'sess:b' to verify deduplication
      });

      const mockClient = {
        scan: scanSpy,
        keys: keysSpy,
        get: vi.fn(async (k) => data[k] || null),
        del: delSpy,
      };

      const store = new RedisSessionStore({ client: mockClient, prefix: 'sess:' });

      const allSessions = await new Promise((resolve, reject) =>
        store.all((err, res) => (err ? reject(err) : resolve(res)))
      );
      expect(keysSpy).not.toHaveBeenCalled();
      expect(scanSpy).toHaveBeenCalledTimes(2);
      expect(allSessions).toHaveLength(3);

      const len = await new Promise((resolve, reject) =>
        store.length((err, res) => (err ? reject(err) : resolve(res)))
      );
      expect(len).toBe(3);

      await new Promise((resolve, reject) =>
        store.clear((err) => (err ? reject(err) : resolve()))
      );
      expect(delSpy).toHaveBeenCalledWith('sess:a', 'sess:b', 'sess:c', expect.any(Function));
    });

    it('InMemoryRedisClient implements cursor-based scan()', async () => {
      const client = new InMemoryRedisClient();
      await client.set('sess:1', 'a');
      await client.set('sess:2', 'b');
      await client.set('sess:3', 'c');

      const [c1, b1] = await client.scan('0', 'MATCH', 'sess:*', 'COUNT', 2);
      expect(b1).toHaveLength(2);
      expect(c1).not.toBe('0');

      const [c2, b2] = await client.scan(c1, 'MATCH', 'sess:*', 'COUNT', 2);
      expect(b2).toHaveLength(1);
      expect(c2).toBe('0');
    });

    it('RedisRateLimitStore.resetAll uses SCAN instead of KEYS', async () => {
      const keysSpy = vi.fn(() => {
        throw new Error('KEYS should not be called');
      });
      const delSpy = vi.fn(async () => 2);
      const scanSpy = vi.fn(async (cursor) => {
        if (cursor === '0') return ['1', ['rl:ip1']];
        return ['0', ['rl:ip2']];
      });

      const store = new RedisRateLimitStore({
        client: { scan: scanSpy, keys: keysSpy, del: delSpy },
        prefix: 'rl:',
      });

      await store.resetAll();
      expect(keysSpy).not.toHaveBeenCalled();
      expect(scanSpy).toHaveBeenCalledTimes(2);
      expect(delSpy).toHaveBeenCalledWith('rl:ip1', 'rl:ip2');
    });

    it('createKvSessionTracker paginates kv.list until list_complete is true', async () => {
      const backing = new Map([
        ['sess:s1', JSON.stringify({ session_id: 's1', user_id: 42, last_active_at: '2026-01-01T00:00:00Z' })],
        ['sess:s2', JSON.stringify({ session_id: 's2', user_id: 42, last_active_at: '2026-01-02T00:00:00Z' })],
        ['sess:s3', JSON.stringify({ session_id: 's3', user_id: 42, last_active_at: '2026-01-03T00:00:00Z' })],
      ]);

      const listSpy = vi.fn(async ({ cursor } = {}) => {
        if (!cursor) {
          return { keys: [{ name: 'sess:s1' }], list_complete: false, cursor: 'page2' };
        }
        if (cursor === 'page2') {
          return { keys: [{ name: 'sess:s2' }], list_complete: false, cursor: 'page3' };
        }
        return { keys: [{ name: 'sess:s3' }], list_complete: true };
      });

      const kv = {
        list: listSpy,
        get: async (k) => backing.get(k) || null,
        put: async (k, v) => backing.set(k, v),
        delete: async (k) => backing.delete(k),
      };

      const tracker = createKvSessionTracker(kv, { prefix: 'sess:' });
      const sessions = await tracker.list(42, 's2');
      expect(listSpy).toHaveBeenCalledTimes(3);
      expect(sessions.map((s) => s.session_id)).toEqual(['s3', 's2', 's1']);
      expect(sessions.find((s) => s.session_id === 's2').is_current).toBe(true);

      const revoked = await tracker.revokeOthers(42, 's2');
      expect(revoked).toBe(2);
      expect(backing.has('sess:s1')).toBe(false);
      expect(backing.has('sess:s2')).toBe(true);
      expect(backing.has('sess:s3')).toBe(false);
    });
  });

  // =========================================================================
  // WI-CORE-33: True LRU memory rate limit store, RateLimiter.destroy(), Hono skip*, Form multipart
  // =========================================================================
  describe('WI-CORE-33: Rate limit LRU, destroy(), Hono skipFailed/skipSuccessful & Form multipart', () => {
    it('MemoryRateLimitStore refreshes key recency on hit (true LRU)', async () => {
      const store = new MemoryRateLimitStore({ maxKeys: 2, cleanupIntervalMs: 60000 });
      try {
        await store.increment('k1', 60000);
        await store.increment('k2', 60000);
        // Touch k1 so k2 becomes the least-recently-used key
        await store.increment('k1', 60000);
        // Insert k3 -> should evict k2, NOT k1
        await store.increment('k3', 60000);

        expect(store.hits.has('k1')).toBe(true);
        expect(store.hits.has('k2')).toBe(false);
        expect(store.hits.has('k3')).toBe(true);
      } finally {
        store.destroy();
      }
    });

    it('RateLimiter.destroy() and createRateLimiter().destroy() clean up underlying store', () => {
      const mw = createRateLimiter({ limit: 5, window: '1m' });
      expect(typeof mw.limiter.destroy).toBe('function');
      expect(typeof mw.destroy).toBe('function');
      expect(mw.limiter.store._cleanupTimer).not.toBeNull();

      mw.destroy();
      expect(mw.limiter.store._cleanupTimer).toBeNull();
    });

    it('RateLimiter honors skipFailedRequests and skipSuccessfulRequests in Hono adapter', async () => {
      const createHonoContext = (status) => {
        const headers = {};
        return {
          req: {
            header: () => ({}),
            path: '/api/test',
            method: 'GET',
          },
          res: { status },
          env: { remoteAddr: '10.0.0.1' },
          header: (k, v) => { headers[k] = v; },
          text: (body, code) => ({ body, code }),
          json: (body, code) => ({ body, code }),
          _headers: headers,
        };
      };

      const failLimiter = new RateLimiter({ limit: 1, window: '1m', skipFailedRequests: true });
      try {
        const c1 = createHonoContext(500);
        await failLimiter.middleware(c1, async () => { c1.res.status = 500; });
        // Failed request was decremented, so next request should still be allowed (remaining: 0, not 429)
        const c2 = createHonoContext(200);
        const res2 = await failLimiter.middleware(c2, async () => { c2.res.status = 200; });
        expect(res2).toBeUndefined();
        expect(c2._headers['ratelimit-remaining']).toBe('0');
      } finally {
        failLimiter.destroy();
      }

      const successLimiter = new RateLimiter({ limit: 1, window: '1m', skipSuccessfulRequests: true });
      try {
        const c1 = createHonoContext(200);
        await successLimiter.middleware(c1, async () => { c1.res.status = 200; });
        // Successful request was decremented, so next request is allowed
        const c2 = createHonoContext(200);
        const res2 = await successLimiter.middleware(c2, async () => { c2.res.status = 200; });
        expect(res2).toBeUndefined();
        expect(c2._headers['ratelimit-remaining']).toBe('0');
      } finally {
        successLimiter.destroy();
      }
    });

    it('renderFormFor auto-sets enctype="multipart/form-data" when model contains file fields', () => {
      const modelWithFile = {
        columns: new Map([
          ['title', { type: 'string', nullable: false }],
          ['avatar', { type: 'file', nullable: true }],
        ]),
      };
      const htmlWithFile = renderFormFor(modelWithFile, { action: '/upload' });
      expect(htmlWithFile).toContain('enctype="multipart/form-data"');
      expect(htmlWithFile).toContain('type="file"');

      const modelWithoutFile = {
        columns: new Map([
          ['title', { type: 'string', nullable: false }],
        ]),
      };
      const htmlWithoutFile = renderFormFor(modelWithoutFile, { action: '/save' });
      expect(htmlWithoutFile).not.toContain('enctype=');

      // Explicit override is respected
      const htmlOverride = renderFormFor(modelWithFile, { action: '/upload', enctype: '' });
      expect(htmlOverride).not.toContain('enctype=');
    });
  });

  // =========================================================================
  // WI-CORE-34: Queue/Scheduler .unref(), maxBreakers, SQS/PubSub eviction, app-context isolation
  // =========================================================================
  describe('WI-CORE-34: Timers, bounded maps & per-app context isolation', () => {
    it('QueueManager and TaskScheduler .unref() timers by default and honor keepAlive: true', async () => {
      const qUnref = new QueueManager({ autoStart: false, pollInterval: 100 });
      qUnref.define('noop', async () => {});
      qUnref.start();
      qUnref._scheduleNextTick(5000);
      expect(qUnref._timer.hasRef()).toBe(false);

      qUnref.scheduler.schedule('*/5 * * * *', 'noop');
      expect(qUnref.scheduler._timer.hasRef()).toBe(false);
      await qUnref.stop();

      const qKeepAlive = new QueueManager({ autoStart: false, pollInterval: 100, keepAlive: true });
      qKeepAlive.define('noop', async () => {});
      qKeepAlive.start();
      qKeepAlive._scheduleNextTick(5000);
      expect(qKeepAlive._timer.hasRef()).toBe(true);

      qKeepAlive.scheduler.schedule('*/5 * * * *', 'noop');
      expect(qKeepAlive.scheduler._timer.hasRef()).toBe(true);
      await qKeepAlive.stop();
    });

    it('CircuitBreakerRegistry enforces optional maxBreakers cap with LRU eviction', () => {
      const registry = new CircuitBreakerRegistry({ maxBreakers: 2 });
      const b1 = registry.getBreaker('svc-a');
      const b2 = registry.getBreaker('svc-b');
      expect(b1).toBeDefined();
      expect(b2).toBeDefined();

      // Access svc-a so svc-b becomes LRU
      expect(registry.getBreaker('svc-a')).toBe(b1);

      // Adding svc-c should evict svc-b
      registry.getBreaker('svc-c');
      expect(registry.hasBreaker('svc-a')).toBe(true);
      expect(registry.hasBreaker('svc-b')).toBe(false);
      expect(registry.hasBreaker('svc-c')).toBe(true);
    });

    it('SqsQueueAdapter bounds receiptHandles map via maxReceiptHandles', async () => {
      let counter = 0;
      const adapter = new SqsQueueAdapter({
        queueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/test',
        maxReceiptHandles: 2,
        sqsClient: {
          ReceiveMessage: async () => {
            counter++;
            return {
              Messages: [
                {
                  MessageId: `m${counter}`,
                  ReceiptHandle: `rh-${counter}`,
                  Body: JSON.stringify({ id: `j${counter}`, name: 'email', data: {} }),
                },
              ],
            };
          },
        },
      });

      await adapter.dequeue(['email']);
      await adapter.dequeue(['email']);
      await adapter.dequeue(['email']);

      expect(adapter.receiptHandles.size).toBe(2);
      expect(adapter.receiptHandles.has('j1')).toBe(false);
      expect(adapter.receiptHandles.has('j2')).toBe(true);
      expect(adapter.receiptHandles.has('j3')).toBe(true);
    });

    it('PubSubQueueAdapter bounds ackIds map via maxAckIds', async () => {
      let counter = 0;
      const adapter = new PubSubQueueAdapter({
        projectId: 'proj',
        topic: 'jobs',
        subscription: 'jobs-sub',
        maxAckIds: 2,
        httpTransport: async () => {
          counter++;
          return {
            statusCode: 200,
            json: {
              receivedMessages: [
                {
                  ackId: `ack-${counter}`,
                  message: {
                    messageId: `pm${counter}`,
                    data: Buffer.from(JSON.stringify({ id: `p${counter}`, name: 'email', data: {} })).toString('base64'),
                  },
                },
              ],
            },
          };
        },
      });

      await adapter.dequeue(['email']);
      await adapter.dequeue(['email']);
      await adapter.dequeue(['email']);

      expect(adapter.ackIds.size).toBe(2);
      expect(adapter.ackIds.has('p1')).toBe(false);
      expect(adapter.ackIds.has('p2')).toBe(true);
      expect(adapter.ackIds.has('p3')).toBe(true);
    });

    it('createAppContext isolates multiple apps without overwriting process-wide context', async () => {
      const globalDb = { name: 'global-db' };
      const dbA = { name: 'app-a-db' };
      const dbB = { name: 'app-b-db' };

      setAppContext({ db: globalDb });

      const appA = createAppContext({ db: dbA });
      const appB = createAppContext({ db: dbB });

      expect(getDb()).toBe(globalDb);
      expect(appA.getDb()).toBe(dbA);
      expect(appB.getDb()).toBe(dbB);

      // ALS isolation via appCtx.run() and runWithAppContext()
      const seen = await Promise.all([
        appA.run(async () => {
          await new Promise((r) => setTimeout(r, 10));
          return { db: getDb().name, hasDb: hasDb(), ctxDb: getAppContext().db.name };
        }),
        runWithAppContext(appB, async () => {
          await new Promise((r) => setTimeout(r, 5));
          return { db: getDb().name, hasDb: hasDb(), ctxDb: getAppContext().db.name };
        }),
      ]);

      expect(seen[0]).toEqual({ db: 'app-a-db', hasDb: true, ctxDb: 'app-a-db' });
      expect(seen[1]).toEqual({ db: 'app-b-db', hasDb: true, ctxDb: 'app-b-db' });

      // Middleware attaches isolated app context and binds ALS for downstream handlers
      const reqA = {};
      let downstreamDb = null;
      appA.attachDbMiddleware(reqA, {}, () => {
        downstreamDb = getDb();
      });
      expect(reqA.db).toBe(dbA);
      expect(downstreamDb).toBe(dbA);

      // Global context untouched
      expect(getDb()).toBe(globalDb);
    });
  });
});
