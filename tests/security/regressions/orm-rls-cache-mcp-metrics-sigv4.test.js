import { describe, it, expect, vi, afterEach } from 'vitest';
import EventEmitter from 'events';

import { createDatabase, defineModel, clearRegistry, zdb } from '../../../core/orm/index.js';
import { scopeFingerprint } from '../../../core/orm/cache/fingerprint.js';
import { OrmCacheLayer } from '../../../core/orm/cache/layer.js';
import { LruCache } from '../../../core/cache/lru.js';
import { createMcpAuthMiddleware } from '../../../plugins/mcp/auth.js';
import { MetricsRegistry, formatLabels } from '../../../core/metrics/registry.js';
import { collectResilienceMetrics } from '../../../core/metrics/collectors.js';
import { createMetricsManager } from '../../../core/metrics/middleware.js';
import { signAwsV4Request } from '../../../core/secrets/providers/aws.js';
import { RedisQueueAdapter } from '../../../core/queue/adapters/redis.js';
import { createHonoCompatRes } from '../../../core/http/hono-adapter.js';
import { apiResult } from '../../../core/client/server-fragments.js';
import { detectLocale } from '../../../src/file-router.js';
import { watch } from '../../../core/client/controller.js';
import { generateRandomPassword } from '../../../plugins/admin-panel/modules/user-management.js';

describe('Wave-3 Audit Security, Reliability & DX Regression Suite', () => {
  afterEach(() => {
    clearRegistry();
  });

  describe('1. ORM Scope Isolation, RLS Fail-Closed & Cursor Pagination', () => {
    it('prevents orWhere from bypassing tenant and soft-delete global scopes', async () => {
      const db = createDatabase({ client: 'better-sqlite3', connection: ':memory:', useNullAsDefault: true });
      await db.knex.schema.createTable('tickets', (t) => {
        t.increments('id').primary();
        t.string('tenant_id').notNullable();
        t.string('status').notNullable();
        t.string('priority').notNullable();
        t.timestamp('deleted_at').nullable();
      });

      const Ticket = defineModel({
        name: 'Ticket',
        table: 'tickets',
        schema: {
          id: zdb.id(),
          tenant_id: zdb.string(),
          status: zdb.string(),
          priority: zdb.string(),
          deleted_at: zdb.datetime().nullable().optional(),
        },
        scopes: { tenant: 'tenant_id', softDelete: true },
      });
      db.registerModel(Ticket);

      await db.knex('tickets').insert([
        { tenant_id: 't1', status: 'open', priority: 'low', deleted_at: null },
        { tenant_id: 't1', status: 'closed', priority: 'high', deleted_at: new Date().toISOString() },
        { tenant_id: 't2', status: 'closed', priority: 'high', deleted_at: null },
      ]);

      const repo = db.getRepository('Ticket').forTenant('t1');
      const rows = await repo.query().where('status', 'open').orWhere('priority', 'high').list();
      expect(rows).toHaveLength(1);
      expect(rows[0].tenant_id).toBe('t1');
      expect(rows[0].deleted_at).toBeNull();

      await db.destroy();
    });

    it('fails closed on RLS tenantColumn when authenticated user lacks tenant_id', async () => {
      const db = createDatabase({ client: 'better-sqlite3', connection: ':memory:', useNullAsDefault: true });
      await db.knex.schema.createTable('secrets', (t) => {
        t.increments('id').primary();
        t.string('tenant_id').notNullable();
        t.string('label').notNullable();
      });

      const Secret = defineModel({
        name: 'Secret',
        table: 'secrets',
        schema: {
          id: zdb.id(),
          tenant_id: zdb.string(),
          label: zdb.string(),
        },
        rls: { tenantColumn: 'tenant_id' },
      });
      db.registerModel(Secret);

      await db.knex('secrets').insert([
        { tenant_id: 't1', label: 'A' },
        { tenant_id: 't2', label: 'B' },
      ]);

      const repo = db.getRepository('Secret').forUser({ id: 99 }); // Authenticated user with no tenant_id
      const rows = await repo.query().list();
      expect(rows).toEqual([]);

      await db.destroy();
    });

    it('bypasses ORM query cache when model defines RLS and includes userId/rlsDisabled in scopeFingerprint', () => {
      const fp = scopeFingerprint({ tenantId: 't1', user: { id: 7 }, rlsDisabled: true });
      expect(fp.userId).toBe(7);
      expect(fp.rlsDisabled).toBe(true);

      const layer = new OrmCacheLayer({
        provider: { get: () => null, set: () => {}, getSizeStats: () => ({ entries: 0, tags: 0 }) },
        defaultStrategy: 'smart',
      });
      expect(layer.shouldBypassRead({ name: 'Doc', rls: { userColumn: 'user_id' }, cache: true }, {})).toBe(true);
    });

    it('cursorPaginate returns hasMore=true even when limit equals maxLimit', async () => {
      const db = createDatabase({ client: 'better-sqlite3', connection: ':memory:', useNullAsDefault: true });
      await db.knex.schema.createTable('items', (t) => {
        t.increments('id').primary();
        t.string('title').notNullable();
      });

      const Item = defineModel({
        name: 'Item',
        table: 'items',
        schema: { id: zdb.id(), title: zdb.string() },
        queryLimits: { maxLimit: 2 },
      });
      db.registerModel(Item);

      await db.knex('items').insert([{ title: 'A' }, { title: 'B' }, { title: 'C' }]);

      const repo = db.getRepository('Item');
      const page = await repo.query().cursorPaginate({ limit: 2 });
      expect(page.data).toHaveLength(2);
      expect(page.hasMore).toBe(true);
      expect(page.nextCursor).toBe(page.data[1].id);

      await db.destroy();
    });
  });

  describe('2. LruCache Stale Write Prevention & Circular safeClone', () => {
    it('prevents stale in-flight getOrSet from repopulating cache after clear()', async () => {
      const cache = new LruCache({ maxEntries: 10 });
      let resolveFactory;
      const pending = cache.getOrSet('k1', () => new Promise((r) => { resolveFactory = r; }));
      cache.clear();
      resolveFactory('stale-value');
      await pending;
      expect(cache.get('k1')).toBeUndefined();
    });

    it('handles circular object with non-structuredCloneable function without stack overflow', () => {
      const cache = new LruCache({ maxEntries: 10, clone: true });
      const obj = { fn: () => 1 };
      obj.self = obj;
      cache.set('circ', obj);
      const out = cache.get('circ');
      expect(out.self).toBe(out);
    });
  });

  describe('3. MCP localhostOnly Anti-Spoofing', () => {
    it('rejects remote socket IP even when Host header is spoofed as localhost', async () => {
      const mw = createMcpAuthMiddleware({ localhostOnly: true });
      const req = {
        hostname: 'localhost',
        socket: { remoteAddress: '203.0.113.55' },
        headers: { host: 'localhost' },
      };
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
      };
      const next = vi.fn();
      await mw(req, res, next);
      expect(res.statusCode).toBe(403);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('4. Metrics Security, Cardinality & Resilience Collector', () => {
    it('escapes newlines in Prometheus formatLabels to prevent exposition injection', () => {
      const formatted = formatLabels({ route: '/ok"\nforged_metric 1' });
      expect(formatted).not.toContain('\n');
      expect(formatted).toContain('\\n');
    });

    it('collapses 404 unmatched paths to __unmatched__ and decrements activeRequests on close', () => {
      const { requestMiddleware, registry } = createMetricsManager({ enabled: true });

      const req = { method: 'GET', path: '/random-scanner-9999', headers: {} };
      const res = new EventEmitter();
      res.statusCode = 404;
      res.getHeader = () => null;
      res.setHeader = () => {};
      requestMiddleware(req, res, () => {});
      res.emit('finish');

      const output = registry.formatPrometheus();
      expect(output).toContain('route="__unmatched__"');
      expect(output).not.toContain('random-scanner-9999');

      // Aborted connection (close without finish) must not leak activeRequests
      const res2 = new EventEmitter();
      res2.getHeader = () => null;
      res2.setHeader = () => {};
      requestMiddleware({ method: 'GET', path: '/abort', headers: {} }, res2, () => {});
      res2.emit('close');
      const activeText = registry.formatPrometheus();
      expect(activeText).toContain('webspresso_http_active_requests 0');
    });

    it('collects circuit breaker failedCalls idempotently', () => {
      const registry = new MetricsRegistry();
      const breakers = {
        breakers: new Map([
          ['payments', { state: 'OPEN', metrics: { failedCalls: 4 } }],
        ]),
      };
      collectResilienceMetrics(registry, breakers);
      collectResilienceMetrics(registry, breakers); // second scrape must be idempotent
      const text = registry.formatPrometheus();
      expect(text).toContain('webspresso_circuit_breaker_failures_total{name="payments"} 4');
    });
  });

  describe('5. AWS SigV4 Single Authorization Header & Atomic Redis Delayed Promotion', () => {
    it('emits only one authorization header (no duplicate Authorization/authorization)', () => {
      const headers = signAwsV4Request({
        method: 'POST',
        url: 'https://secretsmanager.us-east-1.amazonaws.com/',
        region: 'us-east-1',
        service: 'secretsmanager',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        body: '{}',
      });
      const authKeys = Object.keys(headers).filter((k) => k.toLowerCase() === 'authorization');
      expect(authKeys).toHaveLength(1);
    });

    it('RedisQueueAdapter._promoteDelayed claims via zrem before zadd and skips if already claimed', async () => {
      const order = [];
      const mockClient = {
        zrangebyscore: vi.fn().mockResolvedValue(['job-1', 'job-2']),
        zrem: vi.fn(async (_k, id) => {
          order.push(`zrem:${id}`);
          return id === 'job-1' ? 1 : 0; // job-2 already claimed by another worker
        }),
        zadd: vi.fn(async (_k, _score, id) => {
          order.push(`zadd:${id}`);
          return 1;
        }),
        get: vi.fn(async (key) => JSON.stringify({ id: key.split(':').pop(), priority: 10 })),
      };
      const adapter = new RedisQueueAdapter({ client: mockClient });
      await adapter._promoteDelayed();
      expect(order).toEqual(['zrem:job-1', 'zadd:job-1', 'zrem:job-2']);
    });
  });

  describe('6. Hono Adapter, apiResult, i18n, Client watch() & Admin Password CSPRNG', () => {
    it('preserves Max-Age=0 in Hono cookie() and emits NDJSON newlines in streamJson()', async () => {
      const res = createHonoCompatRes();
      res.cookie('session', '', { maxAge: 0, httpOnly: true });
      expect(res.getHeader('set-cookie')).toContain('Max-Age=0');

      const resStream = createHonoCompatRes();
      resStream.streamJson((async function* () {
        yield { a: 1 };
        yield { b: 2 };
      })());
      const webRes = resStream.toResponse();
      const text = await webRes.text();
      expect(text).toBe('{"a":1}\n{"b":2}\n');
    });

    it('apiResult accepts single string invalidate tag', () => {
      const env = apiResult({ ok: true }, { invalidate: 'notes' });
      expect(env.__isWebspressoApiResult).toBe(true);
      expect(env.invalidate).toEqual(['notes']);
    });

    it('detectLocale honors multi-language Accept-Language q weights', () => {
      const req = { headers: { 'accept-language': 'fr-FR,tr;q=0.9,en;q=0.8' } };
      const locale = detectLocale(req, new Set(['en', 'tr']), 'en');
      expect(locale).toBe('tr');
    });

    it('watch() with { immediate: true, once: true } runs cleanly without TDZ ReferenceError', () => {
      const calls = [];
      let value = 42;
      const stop = watch(() => value, (val) => calls.push(val), { immediate: true, once: true });
      expect(typeof stop).toBe('function');
      expect(calls).toEqual([42]);
    });

    it('generateRandomPassword generates non-empty passwords of requested length', () => {
      const pw = generateRandomPassword(16);
      expect(pw).toHaveLength(16);
    });
  });
});
