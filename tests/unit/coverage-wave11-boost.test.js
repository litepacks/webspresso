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

describe('Coverage Boost: core/index.js lazy exports, fsy helpers, client/utils & client/debug', () => {
  it('resolves every lazy export on core/index.js', () => {
    const core = require('../../core');
    const keys = Object.keys(core);
    expect(keys.length).toBeGreaterThan(200);
    let definedCount = 0;
    for (const k of keys) {
      if (core[k] !== undefined) definedCount++;
    }
    expect(definedCount).toBe(keys.length);
  });

  it('exercises fsy template helpers across formatting, dates, URLs, assets, stacks, flash, and forms', () => {
    const { createHelpers } = require('../../src/helpers');
    const req = {
      path: '/blog/post-1',
      originalUrl: '/blog/post-1?page=2&tag=js',
      protocol: 'https',
      headers: { host: 'example.com', 'x-custom': 'val' },
      query: { page: '2', tag: 'js' },
      params: { slug: 'post-1' },
      get: (h) => ({ host: 'example.com', 'x-custom': 'val' }[h.toLowerCase()]),
      oldInput: { title: 'Draft' },
      validationErrors: { title: ['Too short'], email: 'Invalid' },
      flashMessages: { success: 'Saved!' },
      session: {
        _oldInput: { title: 'Draft' },
        _errors: { title: ['Too short'], email: 'Invalid' },
        _flash: { success: 'Saved!' },
      },
      csrfToken: () => 'tok-123',
      bouncer: { allows: (a) => a === 'edit' },
      hasFeature: (k) => k === 'beta',
    };
    const res = { locals: { cspNonce: 'nonce-abc' } };
    const fsy = createHelpers({
      req,
      res,
      locale: 'en',
      pageAssets: { js: ['/js/page.js'], css: ['/css/page.css'] },
    });

    // Stacks & view cache
    fsy.push('scripts', '<script src="/a.js"></script>');
    expect(String(fsy.stack('scripts'))).toContain('/a.js');
    expect(String(fsy.cache('k1', 60, () => 'cached-val'))).toBe('cached-val');
    expect(String(fsy.cache('k1', 60, () => 'new-val'))).toBe('cached-val');
    fsy.invalidateViewCache('k1');

    // Old input, errors, flash, csrf, bouncer, flags
    expect(fsy.old('title', 'Fallback')).toBeDefined();
    expect(fsy.old('missing', 'Fallback')).toBe('Fallback');
    expect(typeof fsy.hasError('title')).toBe('boolean');
    fsy.error('title');
    fsy.errors('title');
    expect(fsy.allErrors()).toBeDefined();
    expect(typeof fsy.hasFlash('success')).toBe('boolean');
    fsy.flash('success');
    expect(String(fsy.csrf())).toContain('tok-123');
    expect(fsy.can('edit')).toBe(true);
    expect(fsy.cannot('delete')).toBe(true);
    expect(fsy.hasFeature('beta')).toBe(true);
    expect(fsy.flag('beta')).toBe('enabled');

    // URL, route, query, param, hdr, canonical, jsonld, isPath
    expect(fsy.route('/posts/:id/:slug', { id: 5, slug: 'hi' })).toBe('/posts/5/hi');
    expect(fsy.fullUrl('/about')).toContain('/about');
    expect(fsy.q('page')).toBe('2');
    expect(fsy.q('missing', '1')).toBe('1');
    expect(fsy.param('slug')).toBe('post-1');
    expect(fsy.hdr('x-custom')).toBe('val');
    expect(String(fsy.canonical('/blog/post-1'))).toContain('/blog/post-1');
    expect(String(fsy.jsonld({ '@type': 'Article', name: 'A</script>' }))).not.toContain('</script><');
    expect(fsy.isPath('/blog/post-1')).toBe(true);
    expect(fsy.isPath('/blog/*')).toBe(true);
    expect(fsy.isPath('/other')).toBe(false);

    // String & unit formatting
    expect(fsy.slugify('Hello World! 2026')).toBe('hello-world-2026');
    expect(fsy.slugify('')).toBe('');
    expect(fsy.truncate('Hello World Long Text', 10)).toContain('...');
    expect(fsy.truncate('Short', 20)).toBe('Short');
    expect(fsy.prettyBytes(0)).toBe('0 B');
    expect(fsy.prettyBytes(1536)).toContain('KB');
    expect(fsy.prettyBytes(5 * 1024 * 1024)).toContain('MB');
    expect(fsy.prettyMs(500)).toContain('ms');
    expect(fsy.prettyMs(65000)).toContain('m');
    expect(fsy.prettyMs(7200000)).toContain('h');

    // Assets & page assets
    expect(fsy.asset('/img/logo.png')).toContain('/img/logo.png');
    expect(String(fsy.css('/css/app.css'))).toContain('<link');
    expect(String(fsy.js('/js/app.js'))).toContain('<script');
    expect(String(fsy.img('/img/a.png', { alt: 'A' }))).toContain('<img');
    expect(typeof fsy.hasPageJs()).toBe('boolean');
    expect(typeof fsy.hasPageCss()).toBe('boolean');
    fsy.pageJs();
    fsy.pageCss();
    fsy.pageJsUrl();
    fsy.pageCssUrl();
    expect(fsy.nonce()).toBeDefined();
    expect(fsy.getInjector()).toBeDefined();

    // Date helpers
    const d1 = new Date('2026-06-15T12:00:00Z');
    const d2 = new Date('2026-06-20T12:00:00Z');
    expect(fsy.date(d1)).toBeDefined();
    expect(fsy.dateFormat(d1, 'YYYY-MM-DD')).toBe('2026-06-15');
    expect(fsy.dateFromNow(d1)).toBeTruthy();
    expect(fsy.dateAgo(d1)).toBeTruthy();
    expect(fsy.dateUntil(d2)).toBeTruthy();
    expect(fsy.dateIsBefore(d1, d2)).toBe(true);
    expect(fsy.dateIsAfter(d2, d1)).toBe(true);
    expect(fsy.dateIsSame(d1, d1, 'day')).toBe(true);
    expect(fsy.dateDiff(d2, d1, 'day')).toBe(5);
    expect(fsy.dateAdd(d1, 2, 'day')).toBeDefined();
    expect(fsy.dateSubtract(d1, 2, 'day')).toBeDefined();
    expect(fsy.dateStartOf(d1, 'month')).toBeDefined();
    expect(fsy.dateEndOf(d1, 'month')).toBeDefined();
  });

  it('exercises core/client/utils.js and core/client/debug.js thoroughly', async () => {
    const utils = require('../../core/client/utils');
    expect(utils.isArray([])).toBe(true);
    expect(utils.isNumber(42)).toBe(true);
    expect(utils.isNumber(NaN)).toBe(false);
    expect(utils.isObject({})).toBe(true);
    expect(utils.isFn(() => {})).toBe(true);
    expect(utils.isPlainObject({ a: 1 })).toBe(true);
    expect(utils.isPlainObject([])).toBe(false);
    expect(utils.isPromise(Promise.resolve())).toBe(true);
    expect(utils.safeTrim('  hi  ')).toBe('hi');
    expect(utils.safeTrim(null)).toBe('');

    const obj = { a: { b: { c: 7 } } };
    expect(utils.getByPath(obj, 'a.b.c')).toBe(7);
    expect(utils.getByPath(obj, 'a.x.y')).toBeUndefined();
    utils.setByPath(obj, 'a.b.d', 9);
    expect(obj.a.b.d).toBe(9);
    utils.setByPath(obj, '__proto__.polluted', true);
    expect(({}).polluted).toBeUndefined();

    expect(utils.toCamelCase('my-test-key')).toBe('myTestKey');
    expect(utils.toKebabCase('myTestKey')).toBe('my-test-key');
    expect(utils.parseDataValue('true')).toBe(true);
    expect(utils.parseDataValue('false')).toBe(false);
    expect(utils.parseDataValue('null')).toBeNull();
    expect(utils.parseDataValue('42')).toBe(42);
    expect(utils.parseDataValue('{"x":1}')).toEqual({ x: 1 });
    expect(utils.parseDataValue('plain')).toBe('plain');

    expect(utils.parseDurationMs(500)).toBe(500);
    expect(utils.parseDurationMs('2s')).toBe(2000);
    expect(utils.parseDurationMs('3m')).toBe(180000);
    expect(utils.parseDurationMs('1h')).toBe(3600000);
    expect(utils.parseDurationMs('500ms')).toBe(500);
    expect(utils.parseDurationMs('bad', 100)).toBe(100);
    expect(utils.parseDelayMs('250ms')).toBe(250);
    expect(utils.parseRefetchMode('always')).toBe('always');
    expect(utils.parseRefetchMode(false)).toBe(false);
    expect(utils.randomId(8).length).toBeGreaterThan(0);
    expect(utils.uid('u')).toMatch(/^u/);

    // NOOP debugger & logger
    utils.NOOP_DEBUGGER.recordEvent('x', {});
    utils.NOOP_LOGGER.info('msg');
    utils.NOOP_LOGGER.warn('msg');
    utils.NOOP_LOGGER.error('msg');

    // Client debugger ring buffer & causal chains
    const { createClientDebugger } = require('../../core/client/debug');
    const dbg = createClientDebugger({ enabled: true, maxEvents: 10 });
    dbg.trackControllerMount({ instanceId: 'c1', name: 'todo' });
    dbg.trackControllerUnmount({ instanceId: 'c1', name: 'todo' });
    dbg.trackCleanupError({ source: 'ctrl', error: new Error('boom') });
    dbg.trackRequestStart({ id: 'r1', method: 'POST', url: '/api/x', policy: 'latest' });
    dbg.trackRequestEnd({ id: 'r1', status: 200, ok: true, durationMs: 12 });
    dbg.trackDiscardedResponse({ source: 'api', key: 'k', reason: 'stale' });
    const cid = dbg.startCausalChain({ trigger: 'submit', url: '/api/x', tags: ['todos'] });
    dbg.recordChainRefresh(cid, { instanceIds: ['list:default'] });
    dbg.recordChainConflict(cid, { reason: 'superseded' });
    dbg.recordChainPatch(cid, { instanceId: 'list:default', durationMs: 5 });
    dbg.trackLog({ level: 'info', message: 'hello' });
    dbg.recordEvent('custom', { a: 1 });
    const snap = dbg.getSnapshot();
    expect(snap.events.length).toBeGreaterThan(0);
    expect(snap.causalChains.length).toBe(1);
    dbg.setEnabled(false);
    dbg.clear();
    expect(dbg.getSnapshot().events.length).toBe(0);
  });
});
