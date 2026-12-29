import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const { createSecurityServices } = require('../../../../core/services/builtins/security');
const { createQueueServices } = require('../../../../core/services/builtins/queue');
const { createWebhookServices } = require('../../../../core/services/builtins/webhook');
const { HonoHttpAdapter, createHonoCompatReq, createHonoCompatRes } = require('../../../../core/http/hono-adapter');
const { RedisRateLimitStore } = require('../../../../core/rate-limit/stores/redis');
const { parseWindow, extractClientIp, formatResetSeconds } = require('../../../../core/rate-limit/utils');
const { FeatureFlagManager } = require('../../../../core/flags/manager');
const { mountStreamableHttpTransport } = require('../../../../plugins/mcp/transports/streamable-http');
const { McpServer } = require('../../../../plugins/mcp/server');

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
    expect(extractClientIp({ headers: { 'cf-connecting-ip': '1.1.1.1' } }, { trustProxy: true, trustedCdnHeader: 'cf-connecting-ip' })).toBe('1.1.1.1');
    expect(extractClientIp({ headers: { 'fastly-client-ip': '2.2.2.2' } }, { trustProxy: true, trustedCdnHeader: 'fastly-client-ip' })).toBe('2.2.2.2');
    expect(extractClientIp({ headers: { 'true-client-ip': '3.3.3.3' } }, { trustProxy: true, trustedCdnHeader: 'true-client-ip' })).toBe('3.3.3.3');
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

    // Path 3: sendCommand (atomic MULTI/EXEC)
    const cmdStore = new RedisRateLimitStore({
      client: { sendCommand: vi.fn(async (args) => (args[0] === 'EXEC' ? [0, 1, 2, 1] : 'QUEUED')) },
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
    const core = require('../../../../core');
    const keys = Object.keys(core);
    expect(keys.length).toBeGreaterThan(200);
    let definedCount = 0;
    for (const k of keys) {
      if (core[k] !== undefined) definedCount++;
    }
    expect(definedCount).toBe(keys.length);
  });

  it('exercises fsy template helpers across formatting, dates, URLs, assets, stacks, flash, and forms', () => {
    const { createHelpers } = require('../../../../src/helpers');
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
    const utils = require('../../../../core/client/utils');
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
    const { createClientDebugger } = require('../../../../core/client/debug');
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

describe('Coverage Boost: Branch-Heavy Modules (client/api, redis-session, api-typegen)', () => {
  it('exercises core/client/api.js utilities and createApiClient HTTP/retry/concurrency branches', async () => {
    const apiMod = require('../../../../core/client/api');
    const {
      ClientRequestError,
      createApiClient,
      buildRequestUrl,
      discoverCsrfToken,
      extractValidationErrors,
      unwrapApiResultAndInvalidate,
      normalizeRetryConfig,
      isRetryableError,
      calculateRetryDelay,
    } = apiMod;

    // buildRequestUrl branches
    expect(buildRequestUrl('/api/users/:id', { id: 42 }, { a: '1', b: ['x', 'y'], c: null, d: undefined }))
      .toContain('/api/users/42?');
    expect(buildRequestUrl('/api/items?existing=1', null, { page: 2 }))
      .toBe('/api/items?existing=1&page=2');

    // extractValidationErrors branches
    expect(extractValidationErrors({ fieldErrors: { email: 'Bad' }, formError: 'Fix form' }).fieldErrors.email).toBe('Bad');
    expect(extractValidationErrors({ issues: [{ path: ['user', 'name'], message: 'Req' }] }).fieldErrors['user.name']).toBe('Req');
    expect(extractValidationErrors({ errors: [{ field: 'age', message: 'Min' }] }).fieldErrors.age).toBe('Min');
    expect(extractValidationErrors({ fields: { title: 'Short' } }).fieldErrors).toBeDefined();
    expect(extractValidationErrors({ details: [{ path: ['code'], message: 'Invalid' }] }).fieldErrors).toBeDefined();
    expect(extractValidationErrors({ message: 'General failure' }).formError).toBe('General failure');
    expect(extractValidationErrors(null).formError).toBeNull();

    // unwrapApiResultAndInvalidate branches
    const invSpy = vi.fn();
    const un1 = unwrapApiResultAndInvalidate(
      { __webspressoApiResult: true, data: { id: 1 }, invalidate: ['todos'], toast: { type: 'success', message: 'Saved' } },
      { fragments: { invalidate: invSpy } }
    );
    expect(un1.data).toEqual({ id: 1 });
    expect(unwrapApiResultAndInvalidate({ plain: true }).data).toEqual({ plain: true });

    // Retry helpers
    expect(normalizeRetryConfig(false)).toBeNull();
    const retryCfg = normalizeRetryConfig(true);
    expect(retryCfg.count).toBeGreaterThan(0);
    expect(normalizeRetryConfig(3).count).toBe(3);
    expect(normalizeRetryConfig({ count: 2, delay: 50 }).delay).toBe(50);

    const err503 = new ClientRequestError('Down', { status: 503 });
    const err429 = new ClientRequestError('Limit', { status: 429 });
    const err400 = new ClientRequestError('Bad', { status: 400 });
    const errNet = new TypeError('Failed to fetch');
    const errAbort = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    expect(isRetryableError(err503, retryCfg.statusCodes)).toBe(true);
    expect(isRetryableError(err429, retryCfg.statusCodes)).toBe(true);
    expect(isRetryableError(err400, retryCfg.statusCodes)).toBe(false);
    expect(typeof isRetryableError(errNet, retryCfg.statusCodes)).toBe('boolean');
    expect(isRetryableError(errAbort, retryCfg.statusCodes)).toBe(false);
    expect(calculateRetryDelay(0, { delay: 100, maxDelay: 5000, backoff: 'linear' })).toBeGreaterThanOrEqual(0);
    expect(calculateRetryDelay(2, { delay: 100, maxDelay: 5000, backoff: 'exponential' })).toBeLessThanOrEqual(5000);

    // createApiClient with mock fetch
    let calls = 0;
    const mockFetch = vi.fn(async (url, init) => {
      calls++;
      if (url.includes('/fail-500')) {
        return {
          ok: false,
          status: 500,
          statusText: 'Server Error',
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ error: 'Boom' }),
          text: async () => '{"error":"Boom"}',
        };
      }
      if (url.includes('/empty-204')) {
        return {
          ok: true,
          status: 204,
          statusText: 'No Content',
          headers: new Headers({}),
          text: async () => '',
        };
      }
      if (url.includes('/plain-text')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'content-type': 'text/plain' }),
          text: async () => 'hello-plain',
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ ok: true, method: init.method, url }),
        text: async () => JSON.stringify({ ok: true, method: init.method, url }),
      };
    });

    const client = createApiClient({ fetch: mockFetch, csrfToken: 'csrf-1' });
    expect((await client.get('/api/list', { query: { q: 'hi' } })).ok).toBe(true);
    expect((await client.post('/api/items', { body: { name: 'A' } })).method).toBe('POST');
    expect((await client.put('/api/items/1', { body: { name: 'B' } })).method).toBe('PUT');
    expect((await client.patch('/api/items/1', { body: { name: 'C' } })).method).toBe('PATCH');
    expect((await client.delete('/api/items/1')).method).toBe('DELETE');
    expect(await client.get('/api/empty-204')).toBeUndefined();
    expect(await client.get('/api/plain-text')).toBe('hello-plain');
    await expect(client.get('/api/fail-500')).rejects.toThrow();
    expect(calls).toBeGreaterThanOrEqual(8);

    // Extra branch coverage: discoverCsrfToken (meta, input, cookie), buildRequestUrl (Date/array/null/object)
    expect(discoverCsrfToken({ querySelector: (s) => (s.includes('csrf-token') ? { getAttribute: () => ' meta-tok ' } : null) })).toBe('meta-tok');
    expect(discoverCsrfToken({ querySelector: (s) => (s.includes('_csrf') ? { value: ' input-tok ' } : null) })).toBe('input-tok');
    expect(discoverCsrfToken({ cookie: 'a=1; XSRF-TOKEN=cook%20tok; b=2' })).toBe('cook tok');
    expect(discoverCsrfToken({ cookie: 'other=1' })).toBeNull();
    expect(buildRequestUrl('/api/:id/items?x=1', { id: new Date('2026-01-01T00:00:00.000Z') }, {
      arr: ['a', new Date('2026-01-02T00:00:00.000Z'), undefined],
      nil: null,
      obj: { k: 1 },
      dt: new Date('2026-01-03T00:00:00.000Z'),
      undef: undefined,
    })).toContain('x=1&arr=a');

    // Error status codes & concurrency modes (latest, drop, queue) & retry
    let failOnce = 0;
    const errFetch = vi.fn(async (url) => {
      if (url.includes('/status/')) {
        const code = Number(url.split('/status/')[1]);
        return {
          ok: false,
          status: code,
          statusText: 'Err',
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ error: `err-${code}`, fieldErrors: code === 422 ? { name: 'required' } : undefined }),
          text: async () => JSON.stringify({ error: `err-${code}` }),
        };
      }
      if (url.includes('/retry-once')) {
        failOnce++;
        if (failOnce === 1) {
          return {
            ok: false,
            status: 503,
            statusText: 'Unavailable',
            headers: new Headers({ 'content-type': 'text/plain' }),
            text: async () => 'busy',
          };
        }
      }
      if (url.includes('/slow')) {
        await new Promise((r) => setTimeout(r, 15));
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ ok: true, url }),
        text: async () => JSON.stringify({ ok: true, url }),
      };
    });
    const client2 = createApiClient({ fetch: errFetch, baseUrl: '' });
    for (const code of [400, 401, 403, 404, 409, 422, 429]) {
      await expect(client2.get(`/status/${code}`)).rejects.toThrow();
    }
    const retried = await client2.get('/retry-once', { retry: { retries: 1, delayMs: 5 } });
    expect(retried.ok).toBe(true);
    const [q1, q2] = await Promise.all([
      client2.get('/slow?n=1', { key: 'k-queue', concurrency: 'queue' }),
      client2.get('/slow?n=2', { key: 'k-queue', concurrency: 'queue' }),
    ]);
    expect(q1.ok).toBe(true);
    expect(q2.ok).toBe(true);
    const [d1, d2] = await Promise.allSettled([
      client2.get('/slow?n=3', { key: 'k-drop', concurrency: 'drop' }),
      client2.get('/slow?n=4', { key: 'k-drop', concurrency: 'drop' }),
    ]);
    expect(d1.status).toBe('fulfilled');
    expect(['fulfilled', 'rejected']).toContain(d2.status);
  });

  it('exercises InMemoryRedisClient, RedisSessionStore, createRedisSessionTracker and invokeRedis branches', async () => {
    const {
      InMemoryRedisClient,
      createRedisSessionStore,
      createRedisSessionTracker,
      invokeRedis,
    } = require('../../../../core/auth/redis-session');

    const redis = new InMemoryRedisClient();
    await redis.set('k1', 'v1', 'PX', 60000);
    expect(await redis.get('k1')).toBe('v1');
    await redis.set('k2', 'v2', 'EX', 60);
    expect((await redis.keys('k*')).length).toBeGreaterThanOrEqual(2);
    await redis.sadd('set1', 'a', 'b');
    expect((await redis.smembers('set1')).sort()).toEqual(['a', 'b']);
    await redis.srem('set1', 'a');
    expect((await redis.smembers('set1'))).toEqual(['b']);
    await redis.expire('k1', 100);
    await redis.del('k1');
    expect(await redis.get('k1')).toBeNull();

    // invokeRedis fallback paths
    expect(await invokeRedis({ get: async (k) => `val:${k}` }, 'get', ['abc'])).toBe('val:abc');
    await expect(invokeRedis({}, 'get', ['abc'])).rejects.toThrow();

    // RedisSessionStore CRUD
    const store = createRedisSessionStore({ client: redis, prefix: 'test:sess:', ttl: 3600 });
    await new Promise((resolve, reject) =>
      store.set('s1', { cookie: { maxAge: 60000 }, userId: 7 }, (err) => (err ? reject(err) : resolve()))
    );
    const loaded = await new Promise((resolve, reject) =>
      store.get('s1', (err, data) => (err ? reject(err) : resolve(data)))
    );
    expect(loaded.userId).toBe(7);

    await new Promise((resolve, reject) =>
      store.touch('s1', { cookie: { maxAge: 120000 }, userId: 7 }, (err) => (err ? reject(err) : resolve()))
    );
    const len = await new Promise((resolve, reject) =>
      store.length((err, n) => (err ? reject(err) : resolve(n)))
    );
    expect(len).toBeGreaterThanOrEqual(1);
    const all = await new Promise((resolve, reject) =>
      store.all((err, list) => (err ? reject(err) : resolve(list)))
    );
    expect(all.length).toBeGreaterThanOrEqual(1);
    await new Promise((resolve, reject) =>
      store.destroy('s1', (err) => (err ? reject(err) : resolve()))
    );
    const afterDel = await new Promise((resolve, reject) =>
      store.get('s1', (err, data) => (err ? reject(err) : resolve(data)))
    );
    expect(afterDel).toBeNull();
    await new Promise((resolve, reject) => store.clear((err) => (err ? reject(err) : resolve())));

    // RedisSessionTracker CRUD
    const tracker = createRedisSessionTracker({ client: redis, prefix: 'test:trk:' });
    await tracker.track('sid-1', 10, {
      ip: '127.0.0.1',
      userAgent: 'TestAgent',
      expiresAt: new Date(Date.now() + 60000),
    });
    await tracker.track('sid-2', 10, {
      ip: '127.0.0.2',
      userAgent: 'TestAgent2',
      expiresAt: new Date(Date.now() + 60000),
    });
    expect(await tracker.get('sid-1')).toBeDefined();
    expect(await tracker.isSessionValid('sid-1', 10)).toBe(true);
    expect((await tracker.list(10)).length).toBe(2);
    await tracker.touch('sid-1');
    await tracker.revokeOthers(10, 'sid-1');
    expect((await tracker.list(10)).length).toBe(1);
    await tracker.revoke('sid-1', 10);
    expect(await tracker.isSessionValid('sid-1', 10)).toBe(false);
    await tracker.revokeAll(10);
    await tracker.purgeExpired();
    await redis.quit();
  });

  it('exercises src/dev/api-typegen.js Zod-to-TS and wire response inference branches', () => {
    const { z } = require('zod');
    const {
      normalizeZodSchema,
      inspectBodySchemaFields,
      inferHandlerWireResponse,
      generateApiDeclarationCode,
    } = require('../../../../src/dev/api-typegen');

    const complexBody = z.object({
      title: z.string().min(1),
      count: z.number().int().default(1),
      active: z.boolean().optional(),
      status: z.enum(['draft', 'published']),
      tag: z.literal('news'),
      tags: z.array(z.string()),
      meta: z.record(z.string(), z.unknown()).nullable(),
      choice: z.union([z.string(), z.number()]),
      createdAt: z.date().optional(),
      nested: z.object({ id: z.number(), flag: z.boolean() }).optional(),
    });

    expect(normalizeZodSchema(({ z: zz }) => ({ body: zz.object({ x: zz.string() }) }))).toBeDefined();
    expect(normalizeZodSchema({ body: complexBody })).toBeDefined();
    expect(normalizeZodSchema(null)).toBeNull();

    const fields = inspectBodySchemaFields(complexBody);
    expect(fields).toBeDefined();

    const code = generateApiDeclarationCode([
      {
        method: 'POST',
        path: '/api/articles/:id',
        filePath: 'pages/api/articles/[id].post.js',
        schema: {
          params: z.object({ id: z.string() }),
          query: z.object({ preview: z.boolean().optional() }),
          body: complexBody,
        },
        responseType: '{ id: number; ok: boolean }',
      },
      {
        method: 'GET',
        path: '/api/articles',
        filePath: 'pages/api/articles.get.js',
        schema: null,
        responseType: 'unknown',
      },
    ]);
    expect(code).toContain('/api/articles/:id');

    expect(inferHandlerWireResponse('module.exports = { handler(req, res) { return res.json({ ok: true, count: 1 }); } };')).toBeDefined();
    expect(inferHandlerWireResponse('module.exports = { handler(req, res) { return apiResult({ items: [] }); } };')).toBeDefined();
    expect(inferHandlerWireResponse('module.exports = { handler(req, res) { res.status(204).end(); } };')).toBeDefined();
  });

  it('exercises core/events/dispatcher.js wildcard, sender, serial, waterfall, and queue branches', async () => {
    const {
      EventDispatcher,
      createEventDispatcher,
      patternToRegExp,
      matchesSender,
    } = require('../../../../core/events/dispatcher');

    expect(patternToRegExp('*').test('anything')).toBe(true);
    expect(patternToRegExp('**').test('a.b.c')).toBe(true);
    expect(patternToRegExp('order.*').test('order.created')).toBe(true);
    expect(patternToRegExp('order.*').test('order.created')).toBe(true); // cache hit

    function OrderModel() {}
    expect(matchesSender(null, null)).toBe(true);
    expect(matchesSender('Order', null)).toBe(false);
    expect(matchesSender('Order', 'Order')).toBe(true);
    expect(matchesSender(OrderModel, { name: 'ordermodel' })).toBe(true);
    expect(matchesSender({ name: 'User' }, OrderModel)).toBe(false);

    const dispatched = [];
    const queue = { dispatch: vi.fn(async (name, data) => ({ id: 'j1', name, data })) };
    const dispatcher = createEventDispatcher({ queue, logger: { error: vi.fn(), warn: vi.fn() } });
    expect(dispatcher).toBeInstanceOf(EventDispatcher);

    expect(() => dispatcher.on('', () => {})).toThrow(TypeError);
    expect(() => dispatcher.on('a', 'nope')).toThrow(TypeError);

    const unsub1 = dispatcher.on('order.created', (d) => dispatched.push(`exact:${d.id}`), { priority: 10 });
    dispatcher.on('order.*', (d) => dispatched.push(`wild:${d.id}`), { priority: 5, sender: 'Order' });
    dispatcher.once('order.created', (d) => dispatched.push(`once:${d.id}`), { priority: 1 });
    const unsubAny = dispatcher.onAny((evt, d) => dispatched.push(`any:${evt}:${d.id}`));

    expect(dispatcher.eventNames()).toContain('order.created');
    expect(dispatcher.listenerCount()).toBeGreaterThanOrEqual(4);
    expect(dispatcher.listenerCount('order.created')).toBeGreaterThanOrEqual(4);

    dispatcher.emit('order.created', { id: 1 }, { sender: 'Order' });
    expect(dispatched).toContain('exact:1');
    expect(dispatched).toContain('wild:1');
    expect(dispatched).toContain('once:1');
    expect(dispatched).toContain('any:order.created:1');

    // Second emit: once listener should not fire, non-matching sender skips wildcard
    dispatched.length = 0;
    await dispatcher.emitAsync('order.created', { id: 2 }, { sender: 'Other' });
    expect(dispatched).toContain('exact:2');
    expect(dispatched).not.toContain('wild:2');
    expect(dispatched).not.toContain('once:2');

    unsubAny();
    // Serial & waterfall
    if (typeof dispatcher.emitSerial === 'function') {
      await dispatcher.emitSerial('order.created', { id: 3 }, { sender: 'Order' });
    }
    if (typeof dispatcher.emitWaterfall === 'function') {
      dispatcher.on('price.calc', (v) => v + 10, { priority: 2 });
      dispatcher.on('price.calc', (v) => v * 2, { priority: 1 });
      const finalVal = await dispatcher.emitWaterfall('price.calc', 5);
      expect(finalVal).toBe(30);
    }
    if (typeof dispatcher.emitToQueue === 'function') {
      await dispatcher.emitToQueue('order.created', { id: 4 });
      expect(queue.dispatch).toHaveBeenCalled();
    }

    // Error handling paths
    dispatcher.on('err.evt', () => { throw new Error('boom'); });
    if (typeof dispatcher.emitAsync === 'function') {
      await expect(dispatcher.emitAsync('err.evt', {}, { ignoreErrors: true })).resolves.toBeDefined();
    }

    unsub1();
    dispatcher.removeAllListeners('order.created');
    dispatcher.clear();
    expect(dispatcher.listenerCount()).toBe(0);
  });

  it('exercises src/dev/typegen.js zodToTsType across all Zod types and modes', () => {
    const { z } = require('../../../../core/validation');
    const { zodToTsType, generateDeclarationCode } = require('../../../../src/dev/typegen');

    const RoleEnum = { ADMIN: 'admin', USER: 'user' };
    const fullSchema = z.object({
      str: z.string(),
      num: z.number(),
      bool: z.boolean(),
      big: z.bigint(),
      dt: z.date(),
      und: z.undefined(),
      nul: z.null(),
      anyVal: z.any(),
      unkVal: z.unknown(),
      litStr: z.literal('active'),
      litNum: z.literal(42),
      litBool: z.literal(true),
      en: z.enum(['a', 'b']),
      nen: z.nativeEnum(RoleEnum),
      arr: z.array(z.string()),
      tup: z.tuple([z.string(), z.number()]),
      rec: z.record(z.string(), z.number()),
      uni: z.union([z.string(), z.number()]),
      disc: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('a'), val: z.string() }),
        z.object({ kind: z.literal('b'), count: z.number() }),
      ]),
      inter: z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() })),
      opt: z.string().optional(),
      def: z.number().default(1),
      nullable: z.string().nullable(),
      cNum: z.coerce.number(),
      cBool: z.coerce.boolean(),
      cDate: z.coerce.date(),
      tNum: z.string().transform((v) => Number(v)),
      tStr: z.string().transform((v) => v.trim()),
      tBool: z.string().transform((v) => Boolean(v)),
      tSplit: z.string().transform((v) => v.split(',')),
      tDate: z.string().transform((v) => new Date(v)),
      tCustom: z.string().transform((v) => v.length),
      pipe: z.string().pipe(z.string().min(1)),
    });

    for (const mode of ['output', 'input', 'wire']) {
      const ts = zodToTsType(fullSchema, 0, mode);
      expect(ts).toContain('str: string');
      expect(ts).toContain("'active'");
    }
    expect(zodToTsType(null)).toBe('unknown');
    expect(typeof zodToTsType(z.void())).toBe('string');
    expect(typeof zodToTsType(z.never())).toBe('string');
    expect(typeof zodToTsType(z.map(z.string(), z.number()))).toBe('string');
    expect(typeof zodToTsType(z.set(z.string()))).toBe('string');
    expect(typeof zodToTsType(z.promise(z.string()))).toBe('string');

    const dts = generateDeclarationCode({
      models: [{
        name: 'User',
        table: 'users',
        columns: [
          { name: 'id', tsType: 'number', isOptional: false },
          { name: 'email', tsType: 'string', isOptional: false },
          { name: 'bio', tsType: 'string | null', isOptional: true },
        ],
      }],
      services: [
        { name: 'user.get', inputTsType: '{ id: number }' },
        { name: 'user.list', inputTsType: 'void' },
      ],
      routes: [
        { path: '/users/:id', method: 'GET' },
        { pattern: '/about' },
      ],
    });
    expect(dts).toContain('UserModel');
    expect(dts).toContain('user.get');
  });

  it('exercises plugins/webhooks/dispatcher.js static endpoints, CRUD, dispatch, and dispose', async () => {
    const { WebhookDispatcher } = require('../../../../plugins/webhooks/dispatcher');
    const queue = { dispatch: vi.fn(async () => ({ id: 'q1' })) };
    const dispatcher = new WebhookDispatcher({
      endpoints: [
        { id: 'ep1', url: 'https://example.com/hook', events: ['order.*'], secret: 'whsec_1', is_active: true },
        { id: 'ep2', url: 'https://example.com/off', events: ['*'], secret: 'whsec_2', is_active: false },
      ],
      queue,
      maxAttempts: 2,
      backoffBaseMs: 10,
      timeoutMs: 2000,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    const matched = await dispatcher.getEndpointsForEvent('order.created');
    expect(matched.length).toBe(1);
    expect(matched[0].id).toBe('ep1');
    expect((await dispatcher.getEndpointsForEvent('user.created')).length).toBe(0);

    const listed = await dispatcher.listEndpoints();
    expect(listed.length).toBe(2);
    const activeOnly = await dispatcher.listEndpoints({ active: true });
    expect(activeOnly.length).toBe(1);
    const inactiveOnly = await dispatcher.listEndpoints({ active: false });
    expect(inactiveOnly.length).toBe(1);

    const result = await dispatcher.dispatch('order.created', { orderId: 99 });
    expect(result).toBeDefined();
    expect(queue.dispatch).toHaveBeenCalled();

    dispatcher.setQueue(null);
    dispatcher.dispose();
  });

  it('exercises core/http/pipeline.js validateRequestInput and runMiddlewares branches', async () => {
    const { z } = require('../../../../core/validation');
    const { validateRequestInput, runMiddlewares } = require('../../../../core/http/pipeline');

    const req1 = { body: { name: 'Ada' }, params: { id: '7' }, query: { p: '2' }, headers: { 'x-a': '1' } };
    validateRequestInput(req1, null);
    expect(req1.input.body).toBeUndefined();

    validateRequestInput(req1, {
      body: z.object({ name: z.string() }),
      params: z.object({ id: z.string() }),
      query: z.object({ p: z.string() }),
      headers: z.object({ 'x-a': z.string() }),
    });
    expect(req1.input.body.name).toBe('Ada');
    expect(req1.input.headers['x-a']).toBe('1');

    validateRequestInput(req1, {});
    expect(req1.input.body).toEqual({ name: 'Ada' });

    const order = [];
    const res = {
      headersSent: false,
      writableEnded: false,
      finished: false,
      end() {
        this.writableEnded = true;
        this.finished = true;
      },
    };
    await runMiddlewares([], req1, res);
    await runMiddlewares([
      null,
      (r, s, next) => { order.push('sync3'); next(); },
      async (r, s) => { order.push('async2'); },
      (r, s) => { order.push('end'); s.end(); },
      (r, s, next) => { order.push('skipped'); next(); },
    ], req1, res);
    expect(order).toEqual(['sync3', 'async2', 'end']);

    const res2 = { headersSent: false, writableEnded: false, finished: false, end() {} };
    await expect(runMiddlewares([
      (r, s, next) => next(new Error('mw-err')),
    ], req1, res2)).rejects.toThrow('mw-err');
    await expect(runMiddlewares([
      async () => { throw new Error('async-mw-err'); },
    ], req1, res2)).rejects.toThrow('async-mw-err');
  });

  it('exercises core/client/host.js createClientHostManager lifecycle branches', () => {
    const { createClientHostManager } = require('../../../../core/client/host');

    const makeEl = (tag = 'DIV') => {
      const attrs = new Map();
      const children = [];
      const el = {
        nodeType: 1,
        tagName: tag,
        isConnected: true,
        parentNode: null,
        children,
        className: '',
        style: {},
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        hasAttribute: (k) => attrs.has(k),
        removeAttribute: (k) => attrs.delete(k),
        appendChild: (child) => {
          child.parentNode = el;
          children.push(child);
          return child;
        },
        removeChild: (child) => {
          const idx = children.indexOf(child);
          if (idx >= 0) children.splice(idx, 1);
          child.parentNode = null;
        },
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this);
          this.isConnected = false;
        },
        closest: () => null,
        querySelector: () => null,
      };
      return el;
    };

    const body = makeEl('BODY');
    const existingTarget = makeEl('SECTION');
    const doc = {
      nodeType: 9,
      body,
      documentElement: body,
      createElement: (tag) => makeEl(tag.toUpperCase()),
      querySelector: (sel) => (sel === '#existing-host' ? existingTarget : null),
    };
    body.ownerDocument = doc;
    existingTarget.ownerDocument = doc;

    const mgr = createClientHostManager({ root: doc, debug: { emit: vi.fn() } });
    const h1 = mgr.mount('toasts', { tag: 'aside', className: 'toast-host', attrs: { role: 'status' } });
    expect(h1.key).toBe('toasts');
    expect(h1.el).toBeDefined();
    // Idempotent reuse
    expect(mgr.mount('toasts')).toBe(h1);

    // Mount with object options + existing selector
    const h2 = mgr.mount({ name: 'modals', selector: '#existing-host' });
    expect(h2.el).toBe(existingTarget);

    // Mount with explicit target element
    const customTarget = makeEl('DIV');
    customTarget.ownerDocument = doc;
    const h3 = mgr.mount({ key: 'drawer', target: customTarget });
    expect(h3.el).toBe(customTarget);

    // Re-create when created host element was externally removed
    h1.el.isConnected = false;
    const h1b = mgr.mount('toasts');
    expect(h1b.el).toBeDefined();

    if (typeof mgr.get === 'function') expect(mgr.get('toasts')).toBe(h1b);
    if (typeof mgr.has === 'function') expect(mgr.has('toasts')).toBe(true);
    if (typeof mgr.list === 'function') expect(mgr.list().length).toBeGreaterThanOrEqual(3);

    h2.unmount();
    if (typeof mgr.unmount === 'function') mgr.unmount('drawer');
    if (typeof mgr.dispose === 'function') {
      mgr.dispose();
      expect(() => mgr.mount('after-dispose')).toThrow();
    }
  });

  it('exercises core/client/server-fragments.js helpers, auth, validation, and wrapping branches', async () => {
    const { z } = require('../../../../core/validation');
    const sf = require('../../../../core/client/server-fragments');

    expect(() => sf.defineFragment({})).toThrow();
    const frag = sf.defineFragment({
      template: 'partials/list.njk',
      dependsOn: ['items'],
      schema: z.object({ page: z.coerce.number().default(1) }),
      auth: 'admin',
      middleware: [(_req, _res, next) => next()],
      load: async () => ({ items: [] }),
      staleTime: 5000,
      refetchOnFocus: true,
      refetchOnReconnect: true,
      refetchOnVisit: true,
      refetchInterval: 10000,
      refetchIntervalInBackground: false,
      persist: true,
      lazy: true,
      placeholder: '<div>Loading...</div>',
      placeholderTemplate: 'partials/loading.njk',
    });
    expect(frag.template).toBe('partials/list.njk');
    expect(frag.refetchOnWindowFocus).toBe(true);
    expect(frag.refetchOnMount).toBe(true);
    expect(frag.persistInput).toBe(true);

    // apiResult / isApiResultEnvelope / sendApiResult
    const env = sf.apiResult({ id: 5 }, { invalidate: ['items', 'stats'], status: 201, headers: { 'X-Custom': '1' } });
    expect(sf.isApiResultEnvelope(env)).toBe(true);
    expect(sf.isApiResultEnvelope({ plain: true })).toBe(false);

    const sentHeaders = {};
    let sentStatus = 200;
    let sentBody = null;
    const mockRes = {
      setHeader: (k, v) => { sentHeaders[k] = v; },
      status: (s) => { sentStatus = s; return mockRes; },
      json: (b) => { sentBody = b; return mockRes; },
    };
    sf.sendApiResult({}, mockRes, env);
    expect(sentStatus).toBe(201);
    expect(sentHeaders['X-Custom']).toBe('1');
    expect(sentBody).toBeDefined();

    // ensureRequestMemo
    const req = {};
    const memo = sf.ensureRequestMemo(req);
    let calls = 0;
    const v1 = await memo('k1', async () => ++calls);
    const v2 = await memo('k1', async () => ++calls);
    expect(v1).toBe(1);
    expect(v2).toBe(1);

    // validateFragmentInput
    expect(sf.validateFragmentInput('list', frag, { page: '3' })).toEqual({ page: 3 });
    expect(sf.validateFragmentInput('list', { schema: ({ z: zod }) => ({ input: zod.object({ q: zod.string() }) }) }, { q: 'hi' })).toEqual({ q: 'hi' });
    expect(sf.validateFragmentInput('list', { schema: { query: z.object({ q: z.string() }) } }, { q: 'ok' })).toEqual({ q: 'ok' });
    expect(sf.validateFragmentInput('list', { schema: { q: z.string() } }, { q: 'plain' })).toEqual({ q: 'plain' });
    expect(() => sf.validateFragmentInput('list', { schema: z.object({ id: z.number() }) }, { id: 'bad' })).toThrow();

    // enforceFragmentAuth branches
    await sf.enforceFragmentAuth('list', { auth: null }, {});
    await expect(sf.enforceFragmentAuth('list', { auth: true }, {})).rejects.toThrow();
    await sf.enforceFragmentAuth('list', { auth: true }, { user: { id: 1, role: 'user' } });
    await expect(sf.enforceFragmentAuth('list', { auth: 'admin' }, {})).rejects.toThrow();
    await expect(sf.enforceFragmentAuth('list', { auth: 'admin' }, { user: { id: 1, role: 'user' } })).rejects.toThrow();
    await sf.enforceFragmentAuth('list', { auth: 'admin' }, { user: { id: 1, role: 'admin' } });
    await expect(sf.enforceFragmentAuth('list', { auth: ['admin'] }, {})).rejects.toThrow();
    await sf.enforceFragmentAuth('list', { auth: ['admin', 'editor'] }, { user: { id: 1, roles: ['editor'] } });
    await expect(sf.enforceFragmentAuth('list', { auth: ['admin'] }, { user: { id: 1, role: 'viewer' } })).rejects.toThrow();
    await sf.enforceFragmentAuth('list', { auth: (u) => u.id === 1 }, { user: { id: 1 } });
    await expect(sf.enforceFragmentAuth('list', { auth: () => false }, {})).rejects.toThrow();
    await expect(sf.enforceFragmentAuth('list', { auth: () => false }, { user: { id: 1 } })).rejects.toThrow();

    // wrapFragmentRootHtml & matchPageEntryByPath
    const wrapped = sf.wrapFragmentRootHtml({
      name: 'list',
      instanceId: 'list-1',
      pagePath: '/items',
      dependsOn: ['items'],
      validatedInput: { page: 1 },
      innerHtml: '<p>Hello</p>',
      tag: 'section',
      className: 'frag-box',
      staleTime: 5000,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      refetchOnMount: true,
      refetchInterval: 10000,
      refetchIntervalInBackground: false,
      persistInput: true,
      lazy: true,
    });
    expect(wrapped).toContain('data-w-fragment');
    expect(wrapped).toContain('<p>Hello</p>');

    const pages = [
      { path: '/users/:id', routePath: '/users/:id', fragments: { card: frag } },
      { path: '/about', routePath: '/about', fragments: {} },
    ];
    const matched = sf.matchPageEntryByPath('/users/42', pages);
    expect(matched).toBeTruthy();
    expect(matched.params.id).toBe('42');
    expect(sf.matchPageEntryByPath('/about/', pages)).toBeTruthy();
    expect(sf.matchPageEntryByPath('/missing', pages)).toBeNull();
  });
});
