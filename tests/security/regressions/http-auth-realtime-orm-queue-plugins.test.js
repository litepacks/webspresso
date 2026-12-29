import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { HonoHttpAdapter, createHonoCompatReq } = require('../../../core/http/hono-adapter');
const { authenticateRequest } = require('../../../core/auth/authenticate');
const { createAuthMiddleware } = require('../../../core/auth/middleware');
const { AuthManager } = require('../../../core/auth/manager');
const { SocketIoAdapter } = require('../../../core/realtime/adapters/socket-io');
const { RedisAdapter } = require('../../../core/realtime/adapters/redis');
const { applyInsertTenant, checkUpdateRls, createScopeContext } = require('../../../core/orm/scopes');
const { MemoryRateLimitStore } = require('../../../core/rate-limit/stores/memory');
const { RedisRateLimitStore } = require('../../../core/rate-limit/stores/redis');
const { RateLimiter } = require('../../../core/rate-limit/limiter');
const { getDefaultSecretManager, resolveSecret } = require('../../../core/secrets');
const { TaskScheduler } = require('../../../core/queue/scheduler');
const { FeatureFlagManager } = require('../../../core/flags/manager');
const { registerAuthEmailRoutes } = require('../../../plugins/email/auth-bridge');
const { renderSource } = require('../../../plugins/email/render');
const { createMailPreviewHandlers } = require('../../../plugins/email/preview-handler');
const fileManagerCore = require('../../../plugins/file-manager/core');
const { createFileManagerApiHandlers } = require('../../../plugins/file-manager/api-handlers');
const { WebhookDispatcher } = require('../../../plugins/webhooks/dispatcher');
const EventEmitter = require('events');

const tempDirs = [];
function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webspresso-w10-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
  }
});

describe('Audit Wave-10: HTTP, Auth & Realtime', () => {
  it('HonoHttpAdapter.registerApi resolves named middlewares and compiles functional Zod schemas', async () => {
    const adapter = new HonoHttpAdapter();
    const handlerSpy = vi.fn((req, res) => res.json({ ok: true, body: req.input.body }));
    const authGuard = (req, res, next) => {
      if (!req.headers['x-auth']) return res.status(401).json({ error: 'Unauthorized' });
      return next();
    };

    // Unknown middleware name must fail loudly
    expect(() =>
      adapter.registerApi('post', '/bad', { middleware: ['nonexistent'], handler: handlerSpy }, { middlewares: {} })
    ).toThrow(/Unknown middleware/);

    adapter.registerApi(
      'post',
      '/items',
      {
        middleware: ['auth'],
        schema: ({ z }) => ({ body: z.object({ name: z.string().min(3) }) }),
        handler: handlerSpy,
      },
      { middlewares: { auth: authGuard } }
    );

    // 1. Unauthenticated -> 401
    const r1 = await adapter.request('/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ok' }),
    });
    expect(r1.status).toBe(401);
    expect(handlerSpy).not.toHaveBeenCalled();

    // 2. Authenticated but invalid body -> 400 (Zod schema compiled)
    const r2 = await adapter.request('/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-auth': '1' },
      body: JSON.stringify({ name: 'a' }),
    });
    expect(r2.status).toBe(400);
    expect(handlerSpy).not.toHaveBeenCalled();

    // 3. Authenticated + valid body -> 200
    const r3 = await adapter.request('/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-auth': '1' },
      body: JSON.stringify({ name: 'widget' }),
    });
    expect(r3.status).toBe(200);
    expect(handlerSpy).toHaveBeenCalledTimes(1);
  });

  it('createHonoCompatReq ignores X-Forwarded-For unless trustProxy is true', () => {
    const fakeC = {
      req: {
        method: 'GET',
        url: 'http://localhost/test',
        path: '/test',
        header: (name) => {
          if (!name) return { 'x-forwarded-for': '9.9.9.9' };
          return name.toLowerCase() === 'x-forwarded-for' ? '9.9.9.9' : null;
        },
        param: () => ({}),
        query: () => ({}),
      },
    };
    const untrusted = createHonoCompatReq({ ...fakeC }, { trustProxy: false });
    expect(untrusted.ip).toBe('127.0.0.1');

    const trusted = createHonoCompatReq({ ...fakeC }, { trustProxy: true });
    expect(trusted.ip).toBe('9.9.9.9');
  });

  it('deleted user JWT is rejected by requireJwt and authenticateRequest even without authManager.db', async () => {
    const authManager = new AuthManager({
      findUserById: vi.fn(async () => null),
      findUserByCredentials: async () => null,
      jwt: { secret: 'w10-test-jwt-secret-key-32-bytes!!' },
      session: { secret: 'w10-test-session-secret-32-bytes!!' },
    });
    const token = authManager.signJwt({ id: 42, role: 'admin' });

    const req1 = { headers: { authorization: `Bearer ${token}` } };
    await authenticateRequest(req1, {}, authManager);
    expect(req1.user).toBeNull();

    const { requireJwt } = createAuthMiddleware(authManager);
    const mw = requireJwt();
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
    const next = vi.fn();
    await mw({ headers: { authorization: `Bearer ${token}` } }, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('completePasswordReset revokes active sessions and remember-me tokens', async () => {
    const revokeAllSessions = vi.fn(async () => {});
    const deleteAllRemember = vi.fn(async () => {});
    const authManager = new AuthManager({
      findUserById: async (id) => ({ id, email: 'a@b.com' }),
      findUserByCredentials: async () => null,
      updateUser: vi.fn(async () => {}),
      authTokens: {
        create: async () => {},
        find: async () => ({
          user_id: 7,
          type: 'password_reset',
          token_hash: 'h',
          expires_at: new Date(Date.now() + 60000),
        }),
        delete: async () => 1,
        deleteAllForUser: async () => {},
      },
      rememberTokens: {
        create: async () => {},
        find: async () => null,
        delete: async () => 1,
        deleteAllForUser: deleteAllRemember,
      },
    });
    authManager.sessionManager = { revokeAllSessions };
    authManager.revokeAllSessions = revokeAllSessions;

    await authManager.completePasswordReset('raw-token', 'NewStrongPass123!');
    expect(revokeAllSessions).toHaveBeenCalledWith(7);
    expect(deleteAllRemember).toHaveBeenCalledWith(7);
  });

  it('verifyRememberToken atomically claims token and blocks concurrent replay', async () => {
    let deletedOnce = false;
    const createRememberSpy = vi.fn(async () => {});
    const authManager = new AuthManager({
      findUserById: async (id) => ({ id, email: 'u@x.com' }),
      findUserByCredentials: async () => null,
      rememberMe: { enabled: true },
      rememberTokens: {
        create: createRememberSpy,
        find: async () => ({ user_id: 1, expires_at: new Date(Date.now() + 60000) }),
        delete: async () => {
          if (deletedOnce) return 0;
          deletedOnce = true;
          return 1;
        },
        deleteAllForUser: async () => {},
      },
    });

    const req = { signedCookies: { remember_token: 'abc' } };
    const res = { cookie: vi.fn(), clearCookie: vi.fn() };
    const [u1, u2] = await Promise.all([
      authManager.verifyRememberToken(req, res),
      authManager.verifyRememberToken(req, res),
    ]);
    const succeeded = [u1, u2].filter(Boolean);
    expect(succeeded).toHaveLength(1);
    expect(createRememberSpy).toHaveBeenCalledTimes(1);
  });

  it('SocketIoAdapter.unsubscribe detaches individual eventHandler even when sibling subscriptions exist', () => {
    const offSpy = vi.fn();
    const emitSpy = vi.fn();
    const adapter = new SocketIoAdapter();
    adapter.socket = {
      connected: true,
      on: vi.fn(),
      off: offSpy,
      emit: emitSpy,
    };

    const sub1 = adapter.subscribe('room', { id: 1 }, { received: vi.fn() });
    const sub2 = adapter.subscribe('room', { id: 2 }, { received: vi.fn() });

    sub1.unsubscribe();
    expect(offSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy).not.toHaveBeenCalledWith('unsubscribe', expect.anything());

    sub2.unsubscribe();
    expect(offSpy).toHaveBeenCalledTimes(2);
    expect(emitSpy).toHaveBeenCalledWith('unsubscribe', { identifier: 'room', params: { id: 2 } });
  });

  it('RedisAdapter.disconnect does not quit caller-owned pubClient and cleans up subClient listeners', async () => {
    const subEmitter = new EventEmitter();
    subEmitter.quit = vi.fn(async () => {});
    subEmitter.unsubscribe = vi.fn(async () => {});

    const pubClient = {
      quit: vi.fn(async () => {}),
      duplicate: () => subEmitter,
    };

    const adapter = new RedisAdapter({ redis: pubClient });
    await adapter.connect();
    expect(subEmitter.listenerCount('message')).toBe(1);

    await adapter.disconnect();
    expect(pubClient.quit).not.toHaveBeenCalled();
    expect(subEmitter.quit).toHaveBeenCalledTimes(1);
    expect(subEmitter.listenerCount('message')).toBe(0);
  });
});

describe('Audit Wave-10: ORM, Rate-Limit, Secrets, Queue & Flags', () => {
  it('enforces context tenant_id on insert and blocks cross-tenant update reassignment', () => {
    const model = { name: 'Invoice', scopes: { tenant: 'tenant_id' } };
    const ctx = { ...createScopeContext(), tenantId: 'tenantA' };

    const inserted = applyInsertTenant({ amount: 100, tenant_id: 'tenantB' }, ctx, model);
    expect(inserted.tenant_id).toBe('tenantA');

    expect(() => checkUpdateRls({ tenant_id: 'tenantB' }, ctx, model)).toThrow(/Cannot reassign tenant_id/);
    expect(() => checkUpdateRls({ tenant_id: 'tenantA', amount: 200 }, ctx, model)).not.toThrow();
  });

  it('MemoryRateLimitStore.sweep does not evict active multi-hour/daily windows after 1 hour', async () => {
    const store = new MemoryRateLimitStore();
    const dayMs = 24 * 60 * 60 * 1000;
    await store.increment('k1', dayMs);
    // Simulate hit 2 hours ago (within 24h window, > 1h old)
    store.hits.set('k1', [Date.now() - 2 * 60 * 60 * 1000]);
    store.sweep();
    expect(store.hits.has('k1')).toBe(true);
    store.destroy();
  });

  it('RateLimiter ignores spoofed X-Forwarded-For on raw HTTP requests when trustProxy is false', async () => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 60000, trustProxy: false });
    const mw = limiter.middleware.bind(limiter);

    const makeReq = (xff) => ({
      headers: { 'x-forwarded-for': xff, 'cf-connecting-ip': xff },
      socket: { remoteAddress: '10.0.0.5' },
    });
    const makeRes = () => ({
      statusCode: 200,
      setHeader() {},
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    });

    const next1 = vi.fn();
    await mw(makeReq('1.1.1.1'), makeRes(), next1);
    expect(next1).toHaveBeenCalled();

    const res2 = makeRes();
    const next2 = vi.fn();
    await mw(makeReq('2.2.2.2'), res2, next2);
    expect(res2.statusCode).toBe(429);
    expect(next2).not.toHaveBeenCalled();
    limiter.store.destroy();
  });

  it('RedisRateLimitStore bounds _lastBucketKeys in fallback path', async () => {
    const store = new RedisRateLimitStore({
      client: { incr: async () => 1, pexpire: async () => 1 },
    });
    store.maxTrackedKeys = 5;
    for (let i = 0; i < 20; i++) {
      await store.increment(`ip-${i}`, 60000);
    }
    expect(store._lastBucketKeys.size).toBeLessThanOrEqual(5);
  });

  it('resolveSecret(name, options) preserves configured defaultSecretManager singleton', async () => {
    const customMgr = getDefaultSecretManager({ provider: 'env', prefix: 'W10_TEST_' });
    process.env.W10_TEST_API_KEY = 'secret-val';
    const val = await resolveSecret('API_KEY', { required: true });
    expect(val).toBe('secret-val');
    expect(getDefaultSecretManager()).toBe(customMgr);
    delete process.env.W10_TEST_API_KEY;
  });

  it('TaskScheduler clears overlap lock when a scheduled job emits job:cancelled', async () => {
    const queue = new EventEmitter();
    queue.isRunning = false;
    queue.dispatch = vi.fn(async () => ({ id: 'job-99' }));
    const scheduler = new TaskScheduler(queue, { autoStart: false });
    const entry = scheduler.schedule('* * * * *', 'sync.job');
    entry.isRunning = true;
    entry.activeJobId = 'job-99';
    entry.activeJobIds = new Set(['job-99']);

    queue.emit('job:cancelled', { id: 'job-99', name: 'sync.job' });
    expect(entry.isRunning).toBe(false);
    expect(entry.activeJobIds.size).toBe(0);
    scheduler.destroy();
  });

  it('FeatureFlagManager Hono middleware targets authenticated user IDs without shadowing as anonymous', async () => {
    const mgr = new FeatureFlagManager({
      flags: { beta: { enabled: true, users: ['user-42'] } },
    });
    const mw = mgr.middleware();
    const store = new Map();
    const c = {
      req: { path: '/app', header: () => null },
      get: (k) => store.get(k),
      set: (k, v) => store.set(k, v),
    };
    await mw(c, async () => {
      // Simulate downstream auth middleware setting user AFTER flags.middleware()
      store.set('user', { id: 'user-42' });
      expect(c.hasFeature('beta')).toBe(true);
    });
  });
});

describe('Audit Wave-10: Plugins & Security', () => {
  it('email auth-bridge invokes middleware factories instead of passing uninvoked factories', async () => {
    const routes = [];
    const guestInner = vi.fn((_req, _res, next) => next());
    const authInner = vi.fn((_req, _res, next) => next());
    const guestFactory = vi.fn(() => guestInner);
    const authFactory = vi.fn(() => authInner);

    registerAuthEmailRoutes({
      authManager: { requestPasswordReset: async () => {} },
      ctx: {
        middlewares: { guest: guestFactory, auth: authFactory },
        addRoute: (method, routePath, ...handlers) => routes.push({ method, routePath, handlers }),
      },
      authEmailsConfig: { registerRoutes: true, magicLink: { enabled: true } },
    });

    expect(guestFactory).toHaveBeenCalled();
    expect(authFactory).toHaveBeenCalledWith({ api: true });
    const forgot = routes.find((r) => r.routePath.endsWith('/forgot-password'));
    expect(forgot.handlers[0]).toBe(guestInner);
  });

  it('fileManager rename enforces allowedExtensions and sanitizes SVG content; quota uses calculateStorageUsage', async () => {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, 'payload.txt'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect/></svg>');

    // 1. Blocked by allowedExtensions
    await expect(
      fileManagerCore.renameItem(dir, 'payload.txt', 'payload.svg', { allowedExtensions: ['txt', 'png'] })
    ).rejects.toThrow(/not allowed/i);

    // 2. Allowed .svg rename sanitizes script tags
    await fileManagerCore.renameItem(dir, 'payload.txt', 'payload.svg', { allowedExtensions: ['txt', 'svg'] });
    const content = fs.readFileSync(path.join(dir, 'payload.svg'), 'utf8');
    expect(content).not.toContain('<script>');

    // 3. saveFileContent with maxTotalStorageBytes does not crash with getStorageUsage undefined
    const handlers = createFileManagerApiHandlers({
      baseDir: dir,
      maxTotalStorageBytes: 1024 * 1024,
    });
    fs.writeFileSync(path.join(dir, 'note.txt'), 'hello');
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
    await handlers.saveFileContent({ body: { path: 'note.txt', content: 'updated', overwrite: true } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('email renderSource HTML-escapes {{var}} in HTML/MJML and preview HTML sets CSP sandbox', async () => {
    const out = await renderSource({ html: '<p>Hello {{name}}</p>' }, { name: '<script>alert(1)</script>' });
    expect(out.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(out.html).not.toContain('<script>');

    const preview = createMailPreviewHandlers({
      mailer: {
        getOutbox: () => [{ id: '1', html: '<p>Hi</p>' }],
        clearOutbox: () => {},
      },
    });
    const headers = {};
    const res = {
      setHeader: (k, v) => { headers[k.toLowerCase()] = v; },
      send: vi.fn(),
      status() { return this; },
    };
    preview.getMessageHtmlHandler({ params: { id: '1' } }, res);
    expect(headers['content-security-policy']).toBe('sandbox');
  });

  it('WebhookDispatcher parses JSON-string endpoint.headers before merging in executeDelivery', async () => {
    const origFetch = global.fetch;
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => 'ok',
    }));
    global.fetch = fetchSpy;
    try {
      const dispatcher = new WebhookDispatcher({ db: null });
      dispatcher.resolveKnex = () => null;
      await dispatcher.executeDelivery({
        endpoint: {
          id: 1,
          url: 'https://example.com/hook',
          secret: 'sec',
          headers: JSON.stringify({ 'X-Custom': 'from-db' }),
        },
        deliveryId: 'd1',
        event: 'order.created',
        payload: { id: 1 },
        headers: { 'X-Test': '1' },
      });
      const sentHeaders = fetchSpy.mock.calls[0][1].headers;
      expect(sentHeaders['X-Custom']).toBe('from-db');
      expect(sentHeaders['X-Test']).toBe('1');
      expect(sentHeaders['0']).toBeUndefined();
    } finally {
      global.fetch = origFetch;
    }
  });
});
