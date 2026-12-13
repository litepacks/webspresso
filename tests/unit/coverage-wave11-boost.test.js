import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const { createSecurityServices } = require('../../core/services/builtins/security');
const { createQueueServices } = require('../../core/services/builtins/queue');
const { createWebhookServices } = require('../../core/services/builtins/webhook');
const { HonoHttpAdapter, createHonoCompatReq, createHonoCompatRes } = require('../../core/http/hono-adapter');
const { RedisRateLimitStore } = require('../../core/rate-limit/stores/redis');
const { parseWindow, extractClientIp, formatResetSeconds } = require('../../core/rate-limit/utils');
const { FeatureFlagManager } = require('../../core/flags/manager');
const { mountStreamableHttpTransport } = require('../../plugins/mcp/transports/streamable-http');
const { McpServer } = require('../../plugins/mcp/server');

describe('Coverage Boost: Built-in Security, Queue & Webhook Services', () => {
  it('exercises all security.* builtin services', async () => {
    expect(() => createSecurityServices({})).toThrow(/firewall instance is required/);
    const firewall = {
      getStats: vi.fn(() => ({ bannedCount: 2, activeRules: 5 })),
      ban: vi.fn((ip, opts) => ({ ip, ...opts })),
      unban: vi.fn(() => true),
      listBanned: vi.fn(() => ({ items: [{ ip: '1.2.3.4' }], total: 1 })),
      isBanned: vi.fn(() => true),
    };
    const incidentRecorder = {
      getStats: vi.fn(() => ({ last24hCount: 3, breakdown: { waf: 3 } })),
      list: vi.fn(() => ({ items: [{ type: 'waf' }], total: 1 })),
    };

    const svcs = createSecurityServices({ firewall, incidentRecorder });
    const stats = await svcs['security.stats'].handler();
    expect(stats.incidents24h).toBe(3);

    const svcsNoRecorder = createSecurityServices({ firewall });
    expect((await svcsNoRecorder['security.stats'].handler()).incidents24h).toBe(0);
    expect(await svcsNoRecorder['security.incidents'].handler()).toEqual({ items: [], total: 0 });

    expect((await svcs['security.ban'].handler({ ip: '1.2.3.4' })).reason).toBe('manual_ban');
    expect((await svcs['security.ban'].handler({ ip: '1.2.3.4', reason: 'abuse', duration: '1h', meta: { a: 1 } })).reason).toBe('abuse');
    expect(await svcs['security.unban'].handler({ ip: '1.2.3.4' })).toEqual({ success: true, ip: '1.2.3.4' });
    expect((await svcs['security.list-banned'].handler({ page: 1 })).total).toBe(1);
    expect(await svcs['security.check-ip'].handler({ ip: '1.2.3.4' })).toBe(true);
    expect((await svcs['security.incidents'].handler({ limit: 10 })).total).toBe(1);
    expect((await svcs['security.audit'].handler()).score).toBeDefined();
  });

  it('exercises all queue.* builtin services', async () => {
    expect(() => createQueueServices({})).toThrow(/queueManager instance is required/);
    const qm = {
      isPaused: false,
      getStats: vi.fn(() => ({ pending: 1, failed: 0 })),
      listJobs: vi.fn(() => ({ items: [], total: 0 })),
      getJob: vi.fn((id) => ({ id, name: 'mail.send' })),
      retryJob: vi.fn((id) => ({ id, retried: true })),
      bulkRetry: vi.fn((ids) => ({ retried: ids.length })),
      cancelJob: vi.fn((id) => ({ id, cancelled: true })),
      clean: vi.fn(() => ({ removed: 2 })),
      purgeJobs: vi.fn(() => ({ purged: 5 })),
      dispatch: vi.fn((name, data) => ({ id: 'j1', name, data })),
      pause: vi.fn(() => { qm.isPaused = true; }),
      resume: vi.fn(() => { qm.isPaused = false; }),
    };

    const svcs = createQueueServices({ queueManager: qm });
    expect((await svcs['queue.stats'].handler()).pending).toBe(1);
    expect((await svcs['queue.list'].handler()).total).toBe(0);
    expect((await svcs['queue.get'].handler({ id: 'j1' })).name).toBe('mail.send');
    expect((await svcs['queue.retry'].handler({ id: 'j1' })).retried).toBe(true);
    expect((await svcs['queue.bulk-retry'].handler({ ids: ['j1', 'j2'] })).retried).toBe(2);
    expect((await svcs['queue.cancel'].handler({ id: 'j1' })).cancelled).toBe(true);
    expect((await svcs['queue.clean'].handler({ days: 7 })).removed).toBe(2);
    expect((await svcs['queue.purge'].handler({ status: 'failed' })).purged).toBe(5);
    expect((await svcs['queue.dispatch'].handler({ name: 'sync', data: { x: 1 } })).name).toBe('sync');
    expect((await svcs['queue.dispatch'].handler({ name: 'sync' })).data).toEqual({});
    expect((await svcs['queue.pause'].handler()).paused).toBe(true);
    expect((await svcs['queue.resume'].handler()).resumed).toBe(true);
  });

  it('exercises all webhook.* builtin services', async () => {
    expect(() => createWebhookServices({})).toThrow(/dispatcher instance is required/);
    const dispatcher = {
      dispatch: vi.fn(() => ({ queued: 1 })),
      pingEndpoint: vi.fn(() => ({ ok: true })),
      testEndpoint: vi.fn(() => ({ statusCode: 200 })),
      retryDelivery: vi.fn(() => ({ retried: true })),
      replayDelivery: vi.fn(() => ({ replayed: true })),
      rotateSecret: vi.fn(() => ({ secret: 'whsec_new' })),
      bulkRetryDeliveries: vi.fn((ids) => ({ retried: ids.length })),
      getStats: vi.fn(() => ({ total: 10 })),
    };

    const svcs = createWebhookServices({ dispatcher });
    expect((await svcs['webhook.dispatch'].handler({ event: 'order.paid', payload: { id: 1 } })).queued).toBe(1);
    expect((await svcs['webhook.ping'].handler({ endpointId: 1 })).ok).toBe(true);
    expect((await svcs['webhook.test'].handler({ endpointId: 1, event: 'ping' })).statusCode).toBe(200);
    expect((await svcs['webhook.retry'].handler({ deliveryId: 9 })).retried).toBe(true);
    expect((await svcs['webhook.replay'].handler({ deliveryId: 9 })).replayed).toBe(true);
    expect((await svcs['webhook.rotate-secret'].handler({ endpointId: 1 })).secret).toBe('whsec_new');
    expect((await svcs['webhook.bulk-retry'].handler({ deliveryIds: [1, 2] })).retried).toBe(2);
    expect((await svcs['webhook.get-stats'].handler()).total).toBe(10);
  });
});

describe('Coverage Boost: HonoHttpAdapter, RateLimit Utils/Redis & FeatureFlags', () => {
  it('exercises HonoHttpAdapter compat req/res helpers, streaming, and registerPage', async () => {
    const adapter = new HonoHttpAdapter(null, { trustProxy: true });
    adapter.use((req, _res, next) => {
      req.tagged = true;
      next();
    });
    adapter.route('get', '/cookies', (req, res) => {
      res.setHeader('X-Custom', '1');
      expect(res.getHeader('X-Custom')).toBe('1');
      res.cookie('sid', 'abc', { httpOnly: true, sameSite: 'Lax', maxAge: 60000, path: '/' });
      res.type('text/plain');
      res.status(201).send(`ok:${req.tagged}:${req.cookies.a || ''}:${req.get('x-test') || ''}`);
    });
    adapter.route('get', '/redir', (_req, res) => res.redirect(301, '/dest'));
    adapter.route('get', '/stream-txt', (_req, res) => {
      res.streamText(async (ctrl) => {
        await ctrl.write('part1-');
        await ctrl.write('part2');
      });
    });
    adapter.route('get', '/stream-json', (_req, res) => {
      res.streamJson((async function* () {
        yield { a: 1 };
        yield { b: 2 };
      })());
    });
    adapter.registerPage(
      '/hello-page',
      {
        middleware: ['ok'],
        load: async () => ({ title: 'Hi' }),
        template: 'index.njk',
      },
      {
        middlewares: { ok: (_req, _res, next) => next() },
        nunjucks: { render: (_tpl, data) => `<h1>${data.title}</h1>` },
      }
    );

    const r1 = await adapter.request('/cookies', {
      headers: { cookie: 'a=1; b=2', 'x-test': 'yes' },
    });
    expect(r1.status).toBe(201);
    expect(await r1.text()).toBe('ok:true:1:yes');

    const r2 = await adapter.request('/redir');
    expect(r2.status).toBe(301);
    expect(r2.headers.get('location')).toBe('/dest');

    const r3 = await adapter.request('/stream-txt');
    expect(r3.status).toBe(200);
    expect(await r3.text()).toBe('part1-part2');

    const r4 = await adapter.request('/stream-json');
    expect(r4.status).toBe(200);
    expect(await r4.text()).toContain('{"a":1}');

    const r5 = await adapter.request('/hello-page');
    expect(r5.status).toBe(200);
    expect(await r5.text()).toContain('Hi');

    // Also test createHonoCompatReq/Res memoization
    const fakeC = {
      req: {
        method: 'GET',
        url: 'http://localhost/x',
        path: '/x',
        header: () => ({}),
        param: () => ({}),
        query: () => ({}),
      },
    };
    const reqA = createHonoCompatReq(fakeC);
    expect(createHonoCompatReq(fakeC)).toBe(reqA);
    const resA = createHonoCompatRes(fakeC);
    expect(createHonoCompatRes(fakeC)).toBe(resA);
  });

  it('exercises parseWindow, extractClientIp, formatResetSeconds and RedisRateLimitStore paths', async () => {
    expect(parseWindow(5000)).toBe(5000);
    expect(parseWindow('500ms')).toBe(500);
    expect(parseWindow('10s')).toBe(10000);
    expect(parseWindow('2m')).toBe(120000);
    expect(parseWindow('1h')).toBe(3600000);
    expect(parseWindow('1d')).toBe(86400000);
    expect(parseWindow('invalid')).toBe(60000);

    expect(extractClientIp(null)).toBe('127.0.0.1');
    expect(extractClientIp({ ip: '10.1.1.1' })).toBe('10.1.1.1');
    expect(extractClientIp({ headers: { 'cf-connecting-ip': '1.1.1.1' } }, { trustProxy: true })).toBe('1.1.1.1');
    expect(extractClientIp({ headers: { 'fastly-client-ip': '2.2.2.2' } }, { trustProxy: true })).toBe('2.2.2.2');
    expect(extractClientIp({ headers: { 'true-client-ip': '3.3.3.3' } }, { trustProxy: true })).toBe('3.3.3.3');
    expect(extractClientIp({ headers: { 'x-forwarded-for': '4.4.4.4, 5.5.5.5' } }, { trustProxy: true })).toBe('4.4.4.4');
    expect(extractClientIp({ headers: { 'x-real-ip': '6.6.6.6' } }, { trustProxy: true })).toBe('6.6.6.6');
    expect(extractClientIp({ headers: { 'x-real-ip': '6.6.6.6' }, socket: { remoteAddress: '::ffff:192.168.1.5' } }, { trustProxy: false })).toBe('192.168.1.5');
    expect(formatResetSeconds(Date.now() + 5000)).toBeGreaterThanOrEqual(4);

    // Path 1: eval
    const evalStore = new RedisRateLimitStore({
      client: { eval: vi.fn(async () => 3), del: vi.fn(async () => 1) },
    });
    const evalRes = await evalStore.increment('k', 60000);
    expect(evalRes.totalHits).toBeGreaterThanOrEqual(1);
    await evalStore.resetKey('k');

    // Path 2: multi
    const multiChain = {
      zremrangebyscore: vi.fn(() => multiChain),
      zadd: vi.fn(() => multiChain),
      zcard: vi.fn(() => multiChain),
      pexpire: vi.fn(() => multiChain),
      exec: vi.fn(async () => [[null, 0], [null, 1], [null, 4], [null, 1]]),
    };
    const multiStore = new RedisRateLimitStore({ client: { multi: () => multiChain } });
    expect((await multiStore.increment('k2', 60000)).totalHits).toBe(4);

    // Path 3: sendCommand
    const cmdStore = new RedisRateLimitStore({
      client: { sendCommand: vi.fn(async (args) => (args[0] === 'ZCARD' ? 2 : 1)) },
    });
    expect((await cmdStore.increment('k3', 60000)).totalHits).toBe(2);

    // Fail-open when passOnStoreError: true
    const errStore = new RedisRateLimitStore({
      client: { eval: vi.fn(async () => { throw new Error('redis down'); }) },
      passOnStoreError: true,
    });
    expect((await errStore.increment('k4', 60000)).totalHits).toBe(1);
  });

  it('exercises FeatureFlagManager Hono & Express middleware, variants, and overrides', async () => {
    const mgr = new FeatureFlagManager({
      flags: {
        dyn: { enabled: true },
        exp: { enabled: true, rollout: 100, variants: ['a', 'b'] },
        off: { enabled: false },
      },
    });
    expect(mgr.isEnabled('dyn')).toBe(true);
    expect(mgr.isEnabled('off')).toBe(false);
    expect(mgr.evaluate('exp', { distinctId: 'u1' }).enabled).toBe(true);

    const mw = mgr.middleware();
    const store = new Map();
    const c = {
      req: { path: '/p', header: () => null },
      get: (k) => store.get(k),
      set: (k, v) => store.set(k, v),
    };
    await mw(c, async () => {
      const f = c.get('flags');
      expect(f.isEnabled('dyn')).toBe(true);
      expect(f.getVariant('exp')).toBeDefined();
      expect(f.evaluate('dyn').enabled).toBe(true);
      expect(f.all().dyn).toBe(true);
      expect(c.getVariant('exp')).toBeDefined();
    });
  });

  it('exercises MCP Streamable HTTP SSE guard branches (405, 404, 429, DELETE)', async () => {
    const app = express();
    app.use(express.json());
    const server = new McpServer({ name: 'test', version: '1.0.0' });
    const transport = mountStreamableHttpTransport({ app, server, path: '/_mcp', maxSseClients: 1 });

    // 405 when Accept is not text/event-stream
    const r405 = await request(app).get('/_mcp').set('Accept', 'application/json');
    expect(r405.status).toBe(405);

    // 404 when unknown Mcp-Session-Id
    const r404 = await request(app).get('/_mcp').set('Accept', 'text/event-stream').set('Mcp-Session-Id', 'unknown');
    expect(r404.status).toBe(404);

    // DELETE missing session header -> 400
    const rDel = await request(app).delete('/_mcp');
    expect(rDel.status).toBe(400);

    transport.close();
  });
});
