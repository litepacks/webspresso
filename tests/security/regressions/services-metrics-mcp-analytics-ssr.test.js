import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import EventEmitter from 'events';

const { createServiceRegistry } = require('../../../core/services');
const { createAuthServices } = require('../../../core/services/builtins/auth');
const { createFileManagerServices } = require('../../../core/services/builtins/file-manager');
const { createMediaServices } = require('../../../core/services/builtins/media');
const { createSecurityServices } = require('../../../core/services/builtins/security');
const { createQueueServices } = require('../../../core/services/builtins/queue');
const { createWebhookServices } = require('../../../core/services/builtins/webhook');
const { checkServiceAuth } = require('../../../core/services/executor');
const { setupMetricsMiddleware } = require('../../../core/metrics/middleware');
const { McpServer } = require('../../../plugins/mcp/server');
const { createServiceTools } = require('../../../plugins/mcp/providers/services');
const { createApiTools } = require('../../../plugins/mcp/providers/api');
const { createErrorReportHandler } = require('../../../plugins/site-analytics/client-error-handler');
const { createApp } = require('../../../src/server');
const { createHtmlStream } = require('../../../core/ssr/stream');
const { TextStreamController } = require('../../../core/stream/text-stream');
const { createHelpers } = require('../../../src/helpers');
const { createTranslator } = require('../../../src/file-router');

describe('Audit Wave-11: Core Services & Metrics Security', () => {
  it('isolates cached services by service name and authenticated user ID on shared cacheProvider', async () => {
    const sharedStore = new Map();
    const sharedProvider = {
      get: async (k) => sharedStore.get(k),
      set: async (k, v) => sharedStore.set(k, v),
      has: async (k) => sharedStore.has(k),
      delete: async (k) => sharedStore.delete(k),
      clear: async () => sharedStore.clear(),
    };

    const registry = createServiceRegistry({ cacheProvider: sharedProvider });
    registry.register('admin.secrets', {
      auth: 'admin',
      cache: '5m',
      handler: async () => ({ apiKey: 'sk_live_secret' }),
    });
    registry.register('public.status', {
      cache: '5m',
      handler: async () => ({ ok: true }),
    });
    registry.register('billing.summary', {
      auth: true,
      cache: '5m',
      handler: async (_input, ctx) => ({ owner: ctx.user.id }),
    });

    const secret = await registry.call('admin.secrets', {}, { user: { id: 1, role: 'admin' } });
    expect(secret).toEqual({ apiKey: 'sk_live_secret' });

    const status = await registry.call('public.status', {}, {});
    expect(status).toEqual({ ok: true });

    const billA = await registry.call('billing.summary', {}, { user: { id: 'userA' } });
    const billB = await registry.call('billing.summary', {}, { user: { id: 'userB' } });
    expect(billA).toEqual({ owner: 'userA' });
    expect(billB).toEqual({ owner: 'userB' });
  });

  it('auth.register ignores caller-supplied role and auth.change-password resolves ctx.auth.user()', async () => {
    const createSpy = vi.fn(async (data) => ({ id: 1, ...data }));
    const updateSpy = vi.fn(async (_id, data) => ({ id: 1, ...data }));
    const authServices = createAuthServices();
    let storedHash = '';

    const db = {
      getRepository: () => ({
        findOne: async () => null,
        findById: async () => ({ id: 1, password: storedHash }),
        create: createSpy,
        update: updateSpy,
      }),
    };

    const parsed = authServices['auth.register'].schema.parse({
      email: 'attacker@example.com',
      password: 'Password123!',
      role: 'admin',
    });
    expect(parsed.role).toBeUndefined();
    await authServices['auth.register'].handler(parsed, { db });
    expect(createSpy.mock.calls[0][0].role).toBeUndefined();
    storedHash = createSpy.mock.calls[0][0].password;

    // auth.change-password works when ctx.auth.user is a function
    const res = await authServices['auth.change-password'].handler(
      { currentPassword: 'Password123!', newPassword: 'newPassword123!' },
      { db, auth: { user: () => ({ id: 1 }) } }
    );
    expect(res.success).toBe(true);
  });

  it('fileManager.* and media.* confine baseDir/destDir/filePath and privileged builtins enforce auth: admin', async () => {
    const fm = createFileManagerServices({ baseDir: '/tmp/webspresso-fm-safe' });
    expect(fm['fileManager.getContent'].auth).toBe('admin');
    expect(fm['fileManager.upload'].auth).toBe('admin');
    await expect(
      fm['fileManager.getContent'].handler({ baseDir: '/etc', path: 'passwd' })
    ).rejects.toThrow(/baseDir override/);
    await expect(
      fm['fileManager.upload'].handler({ filePath: '/etc/passwd', originalName: 'leak.txt' })
    ).rejects.toThrow(/filePath must reside/);

    const media = createMediaServices({ destDir: '/tmp/webspresso-media-safe' });
    await expect(
      media['media.delete'].handler({ destDir: '/etc', key: 'passwd' }, {})
    ).rejects.toThrow(/destDir override/);
    await expect(
      media['media.upload'].handler({ filePath: '/etc/passwd', originalName: 'leak.txt' }, {})
    ).rejects.toThrow(/filePath must reside/);

    const sec = createSecurityServices({ firewall: {} });
    expect(sec['security.ban'].auth).toBe('admin');
    expect(sec['security.audit'].auth).toBe('admin');

    const q = createQueueServices({ queueManager: {} });
    expect(q['queue.purge'].auth).toBe('admin');
    expect(q['queue.cancel'].auth).toBe('admin');

    const wh = createWebhookServices({ dispatcher: {} });
    expect(wh['webhook.rotate-secret'].auth).toBe('admin');
    expect(wh['webhook.replay'].auth).toBe('admin');
  });

  it('checkServiceAuth fails closed on unsupported truthy auth config objects', async () => {
    await expect(
      checkServiceAuth({ name: 'x.y', auth: { role: 'admin' } }, {})
    ).rejects.toThrow(/Unsupported auth configuration/);
  });

  it('metrics middleware fails closed when auth object has empty/undefined token', async () => {
    const app = express();
    setupMetricsMiddleware(app, { auth: { token: undefined } }, {});
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(401);
  });
});

describe('Audit Wave-11: MCP & Site Analytics Hardening', () => {
  it('McpServer rejects oversized batches and nested batch arrays', async () => {
    const server = new McpServer({ name: 'test', version: '1.0.0' });
    const nested = await server.handleMessage([[{ jsonrpc: '2.0', id: 1, method: 'ping' }]]);
    expect(Array.isArray(nested)).toBe(true);
    expect(nested[0].error.message).toMatch(/Nested batch arrays/);

    const oversized = Array.from({ length: 55 }, (_, i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'ping',
    }));
    const overRes = await server.handleMessage(oversized);
    expect(overRes.error.message).toMatch(/exceeds limit/);
  });

  it('MCP services provider preserves authenticated req.user instead of escalating to admin', async () => {
    const registry = createServiceRegistry();
    registry.register('admin.only', {
      auth: 'admin',
      handler: async () => ({ secret: true }),
    });
    const tools = createServiceTools({ registry, role: 'admin' });
    const tool = tools.find((t) => t.name === 'service__admin__only');
    await expect(
      tool.handler({}, { req: { user: { id: 42, role: 'viewer' } } })
    ).rejects.toThrow(/Insufficient permissions/);
  });

  it('MCP API provider resolves named middlewares and fails closed on unregistered middleware names', async () => {
    const handlerSpy = vi.fn((_req, res) => res.json({ ok: true }));
    const blockMw = (_req, res) => res.status(401).json({ error: 'Blocked' });

    const tools1 = createApiTools({
      routes: [
        {
          method: 'POST',
          path: '/api/protected',
          type: 'api',
          apiDef: { mcp: true, middleware: ['jwt'], handler: handlerSpy },
        },
      ],
      middlewares: { jwt: blockMw },
    });
    const res1 = await tools1[0].handler({}, {});
    expect(handlerSpy).not.toHaveBeenCalled();
    expect(res1).toBeDefined();

    const tools2 = createApiTools({
      routes: [
        {
          method: 'POST',
          path: '/api/missing-mw',
          type: 'api',
          apiDef: { mcp: true, middleware: ['unknownGuard'], handler: handlerSpy },
        },
      ],
      middlewares: {},
    });
    await expect(tools2[0].handler({}, {})).rejects.toThrow(/not registered/);
  });

  it('site-analytics error report handler blocks cross-site requests and rate-limits floods', async () => {
    const insertSpy = vi.fn(async () => {});
    const fakeKnex = Object.assign(() => ({ insert: insertSpy }), {
      schema: { hasTable: async () => true },
      fn: { now: () => new Date() },
    });
    const handler = createErrorReportHandler({ knex: fakeKnex, maxReportsPerMinute: 2 });
    const makeRes = () => ({
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    });

    const crossRes = makeRes();
    await handler(
      { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: { message: 'x' }, ip: '1.2.3.4' },
      crossRes
    );
    expect(crossRes.statusCode).toBe(403);

    const r1 = makeRes();
    await handler({ method: 'POST', headers: {}, body: { message: 'e1' }, ip: '5.6.7.8' }, r1);
    expect(r1.statusCode).toBe(202);
    const r2 = makeRes();
    await handler({ method: 'POST', headers: {}, body: { message: 'e2' }, ip: '5.6.7.8' }, r2);
    expect(r2.statusCode).toBe(202);
    const r3 = makeRes();
    await handler({ method: 'POST', headers: {}, body: { message: 'e3' }, ip: '5.6.7.8' }, r3);
    expect(r3.statusCode).toBe(429);
  });
});

describe('Audit Wave-11: Server, SSR Stream, TextStream, Helpers & i18n', () => {
  it('fastPathDispatcher enforces RegExp & sub-router guards and scopes array-of-paths accurately', async () => {
    const { app } = createApp({
      pagesDir: '/nonexistent-w11-pages',
      viewsDir: '/nonexistent-w11-views',
      setupRoutes: (a) => {
        a.use(/^\/secret/, (_req, res) => res.status(401).json({ blocked: 'regexp' }));
        a.get('/secret/data', (_req, res) => res.json({ leaked: true }));

        const guardRouter = express.Router();
        guardRouter.use((_req, res) => res.status(403).json({ blocked: 'router' }));
        a.use('/admin-area', guardRouter);
        a.get('/admin-area/panel', (_req, res) => res.json({ leaked: true }));

        a.use(['/priv-a', '/priv-b'], (_req, res) => res.status(403).json({ blocked: 'array' }));
        a.get('/priv-a/x', (_req, res) => res.json({ leaked: true }));
        a.get('/public-ok', (_req, res) => res.json({ ok: true }));
      },
    });

    expect((await request(app).get('/secret/data')).status).toBe(401);
    expect((await request(app).get('/admin-area/panel')).status).toBe(403);
    expect((await request(app).get('/priv-a/x')).status).toBe(403);
    const pubRes = await request(app).get('/public-ok');
    expect(pubRes.status).toBe(200);
    expect(pubRes.body).toEqual({ ok: true });
  });

  it('deferred SSR streaming slots HTML-escape raw/JSON payloads when no slotTemplate is given', async () => {
    const env = { render: () => '<html><body><div data-stream-target="bio"></div></body></html>' };
    const stream = createHtmlStream({
      env,
      templatePath: 'dummy.njk',
      defer: {
        bio: Promise.resolve({ bio: '<img src=x onerror=alert(1)>' }),
      },
    });
    const chunks = [];
    for await (const c of stream) chunks.push(String(c));
    const html = chunks.join('');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('TextStreamController ignores req close after POST body drain and still writes & ends res', async () => {
    const req = new EventEmitter();
    const res = new EventEmitter();
    res.setHeader = vi.fn();
    res.write = vi.fn(() => true);
    res.end = vi.fn(() => { res.writableEnded = true; });
    res.writableEnded = false;
    res.destroyed = false;

    const ctrl = new TextStreamController(req, res);
    // Simulate Node 16+ req 'close' firing when POST body finishes draining
    req.emit('close');
    expect(ctrl.isOpen).toBe(true);
    expect(await ctrl.write('hello')).toBe(true);
    ctrl.close();
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('fsy.localeUrl() collapses leading slashes to prevent protocol-relative open redirects', () => {
    const fsy = createHelpers({ req: { path: '//evil.com/phish', query: {} }, res: {}, locale: 'en' });
    const out = fsy.localeUrl('tr');
    expect(out).toBe('/evil.com/phish?lang=tr');
    expect(out.startsWith('//')).toBe(false);
  });

  it('createTranslator does not match Object.prototype keys like toString or constructor', () => {
    const t = createTranslator({ hello: 'Merhaba' }, { locale: 'tr' });
    expect(t.has('hello')).toBe(true);
    expect(t.has('toString')).toBe(false);
    expect(t.has('constructor')).toBe(false);
    expect(t('toString')).toBe('toString');
  });
});
