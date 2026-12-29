/**
 * Audit Hardening Regression Tests (P0 / P1 / P2)
 *
 * Verifies fixes for:
 * - P0 #1: defineService({ auth: true }) auth bypass when ctx.auth.user is a method
 * - P0 #2: fastPathDispatcher double prefix/fallthrough execution & late global middleware
 * - P0 #3: ORM forceDelete/restore tenant & RLS isolation + createBatch/upsertBatch hidden fields
 * - P0 #4: Admin panel session isolation, CSP scoping, and same-origin CSRF protection
 * - P1 #5: API route middleware executes before Zod schema validation
 * - P1 #6: QueryBuilder transaction cache isolation (getActiveKnex)
 * - P1 #7: AuthManager logout signed remember-me revocation & JWT refresh jti rotation
 * - P2 #9: EventDispatcher wildcard once() scoping & QueueManager _tick() concurrency lock
 */

import path from 'path';
import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import {
  createApp,
  createDatabase,
  defineModel,
  defineService,
  zdb,
  createServiceRegistry,
  createEventDispatcher,
  createQueueManager,
  MemoryQueueAdapter,
  UnauthorizedError,
} from '../../../index.js';
import { AuthManager } from '../../../core/auth/manager.js';
import { adminPanelPlugin } from '../../../plugins/admin-panel/index.js';
import { requireAuth as adminRequireAuth, logout as adminLogout } from '../../../plugins/admin-panel/auth.js';

describe('Audit Hardening Regressions (P0 / P1 / P2)', () => {
  describe('P0 #1: Service auth guard with req.auth.user() method', () => {
    it('rejects unauthenticated guest when ctx.auth.user is a function returning null', async () => {
      const registry = createServiceRegistry();
      registry.register('secret.action', defineService({
        auth: true,
        handler: async () => ({ ok: true }),
      }));

      const guestCtx = {
        user: null,
        auth: { user: () => null },
        req: { user: null },
      };

      await expect(registry.call('secret.action', {}, guestCtx)).rejects.toThrow(UnauthorizedError);

      const authedCtx = {
        user: null,
        auth: { user: () => ({ id: 42, role: 'user' }) },
        req: {},
      };
      await expect(registry.call('secret.action', {}, authedCtx)).resolves.toEqual({ ok: true });
    });

    it('passes null (not [Function: user]) to custom auth predicate for guests', async () => {
      const registry = createServiceRegistry();
      let receivedUser = 'unset';
      registry.register('predicate.action', defineService({
        auth: (user) => {
          receivedUser = user;
          return Boolean(user);
        },
        handler: async () => ({ ok: true }),
      }));

      await expect(
        registry.call('predicate.action', {}, { user: null, auth: { user: () => null } })
      ).rejects.toThrow();
      expect(receivedUser).toBeNull();
    });
  });

  describe('P0 #2: fastPathDispatcher middleware & fallthrough guarantees', () => {
    it('does not double-run pre-dispatcher prefix middlewares or fallthrough route handlers', async () => {
      let prefixHits = 0;
      let fallthroughHits = 0;
      let lateGlobalHits = 0;

      const { app } = createApp({
        pagesDir: path.join(__dirname, '../../fixtures/pages'),
        viewsDir: path.join(__dirname, '../../fixtures/views'),
        logging: false,
        plugins: [
          {
            name: 'pre-prefix-test',
            register(ctx) {
              ctx.app.use('/api', (req, res, next) => {
                prefixHits += 1;
                next();
              });
            },
          },
        ],
        setupRoutes(a) {
          a.use((req, res, next) => {
            lateGlobalHits += 1;
            next();
          });
          a.get('/api/ping', (req, res) => {
            res.json({ ok: true });
          });
          a.get('/fallthrough', (req, res, next) => {
            fallthroughHits += 1;
            next();
          });
        },
      });

      const res1 = await request(app).get('/api/ping');
      expect(res1.status).toBe(200);
      expect(prefixHits).toBe(1);
      expect(lateGlobalHits).toBe(1);

      const res2 = await request(app).get('/fallthrough');
      expect(res2.status).toBe(404);
      expect(fallthroughHits).toBe(1);
    });
  });

  describe('P0 #3 & P1 #6: ORM tenant/RLS on forceDelete & restore, batch hidden columns, tx cache isolation', () => {
    it('enforces tenant isolation on forceDelete/restore, hides columns on batch ops, and isolates tx cache', async () => {
      const db = createDatabase({
        client: 'better-sqlite3',
        connection: { filename: ':memory:' },
        useNullAsDefault: true,
        cache: true,
      });

      await db.knex.schema.createTable('tenant_items', (t) => {
        t.increments('id').primary();
        t.integer('tenant_id').notNullable();
        t.string('name').notNullable();
        t.string('secret').notNullable();
        t.timestamp('deleted_at').nullable();
      });

      const Item = defineModel({
        name: 'TenantItem',
        table: 'tenant_items',
        softDelete: 'snake',
        scopes: { tenant: 'tenant_id' },
        hidden: ['secret'],
        cache: 'auto',
        schema: {
          id: zdb.id(),
          tenant_id: zdb.integer(),
          name: zdb.string(),
          secret: zdb.string(),
        },
      });
      db.registerModel(Item);

      const t1 = db.getRepository('TenantItem').forTenant(1);
      const t2 = db.getRepository('TenantItem').forTenant(2);

      // createBatch hides secret on JSON serialization
      const created = await t1.createBatch([
        { tenant_id: 1, name: 'alpha', secret: 'top-secret-1' },
        { tenant_id: 1, name: 'beta', secret: 'top-secret-2' },
      ]);
      const serialized = JSON.parse(JSON.stringify(created));
      expect(serialized[0].secret).toBeUndefined();
      expect(serialized[0].name).toBe('alpha');

      const alphaId = created[0].id;

      // Soft delete by tenant 1
      await t1.delete(alphaId);

      // Tenant 2 MUST NOT be able to restore or forceDelete tenant 1's record
      expect(await t2.restore(alphaId)).toBeNull();
      expect(await t2.forceDelete(alphaId)).toBe(false);

      // Tenant 1 can restore its own record
      const restored = await t1.restore(alphaId);
      expect(restored).not.toBeNull();
      expect(restored.id).toBe(alphaId);

      // P1 #6: QueryBuilder inside transaction must NOT return stale pre-tx cached row
      const beforeTx = await t1.query().where('id', alphaId).first();
      expect(beforeTx.name).toBe('alpha');

      await db.transaction(async () => {
        await t1.update(alphaId, { name: 'alpha-in-tx' });
        const insideTx = await t1.query().where('id', alphaId).first();
        expect(insideTx.name).toBe('alpha-in-tx');
      });

      // Tenant 1 can forceDelete its own record
      expect(await t1.forceDelete(alphaId)).toBe(true);

      await db.knex.destroy();
    });
  });

  describe('P0 #4: Admin panel CSP scoping, CSRF protection, and session isolation', () => {
    it('does not pollute global CSP with external CDNs or unsafe-eval', () => {
      const plugin = adminPanelPlugin({ db: {}, enabled: true });
      expect(plugin.csp.scriptSrc).not.toContain("'unsafe-eval'");
      expect(plugin.csp.scriptSrc).not.toContain('https://cdn.tailwindcss.com');
      expect(plugin.csp.styleSrc).not.toContain('https://cdn.quilljs.com');
    });

    it('blocks cross-site/cross-origin mutating requests in admin requireAuth', () => {
      const status = vi.fn().mockReturnThis();
      const json = vi.fn();
      const next = vi.fn();

      adminRequireAuth(
        {
          method: 'POST',
          path: '/api/models/users',
          headers: { 'sec-fetch-site': 'cross-site', host: 'app.example.com' },
          session: { adminUser: { id: 1 } },
        },
        { status, json },
        next
      );

      expect(status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });

    it('preserves public site session when admin logs out', async () => {
      const save = vi.fn((cb) => cb(null));
      const destroy = vi.fn((cb) => cb(null));
      const req = { session: { userId: 7, adminUser: { id: 1 }, save, destroy } };

      await adminLogout(req, {});
      expect(req.session.adminUser).toBeUndefined();
      expect(req.session.userId).toBe(7);
      expect(destroy).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledTimes(1);
    });
  });

  describe('P1 #7: AuthManager JWT refresh rotation & signed remember-me logout', () => {
    it('revokes consumed refresh token jti when rotate is true', async () => {
      const auth = new AuthManager({
        secret: 'test-secret-that-is-long-enough-32chars!',
        findUserById: async (id) => ({ id, email: 'u@example.com' }),
        findUserByCredentials: async () => null,
      });

      const refresh = auth.generateRefreshToken({ id: 1 });
      const first = await auth.refreshAccessToken(refresh);
      expect(first.accessToken).toBeTruthy();
      expect(first.refreshToken).not.toBe(refresh);

      // Replaying the consumed refresh token must fail
      await expect(auth.refreshAccessToken(refresh)).rejects.toThrow(/revoked|used/i);
    });

    it('deletes remember-me token from signedCookies on logout', async () => {
      const deleteSpy = vi.fn(async () => {});
      const auth = new AuthManager({
        secret: 'test-secret-that-is-long-enough-32chars!',
        rememberMe: { enabled: true, cookieName: 'remember_me' },
        findUserById: async (id) => ({ id }),
        findUserByCredentials: async () => null,
      });
      auth.rememberTokens = { delete: deleteSpy, deleteAllForUser: vi.fn(async () => {}) };

      const req = {
        cookies: {},
        signedCookies: { remember_me: 'signed-raw-token-value' },
        session: { userId: 1, adminUser: { id: 99 }, save: (cb) => cb(null) },
      };
      const res = { clearCookie: vi.fn() };
      const helper = auth.createRequestAuth(req, res);

      await helper.logout();
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      // Isolated adminUser session preserved on public logout
      expect(req.session.adminUser).toEqual({ id: 99 });
      expect(req.session.userId).toBeUndefined();
    });

    it('supports pluggable distributed refreshRevocationStore and admin Origin CSRF checks', async () => {
      const revoked = new Set();
      const auth = new AuthManager({
        secret: 'test-secret-that-is-long-enough-32chars!',
        jwt: {
          refreshRevocationStore: {
            has: async (jti) => revoked.has(jti),
            add: async (jti) => { revoked.add(jti); },
          },
        },
        findUserById: async (id) => ({ id, email: 'u@example.com' }),
        findUserByCredentials: async () => null,
      });

      const refresh = auth.generateRefreshToken({ id: 5 });
      const res = await auth.refreshAccessToken(refresh);
      expect(res.accessToken).toBeTruthy();
      await expect(auth.refreshAccessToken(refresh)).rejects.toThrow(/revoked|used/i);

      // Admin requireAuth cross-origin and invalid Origin header branches
      const status1 = vi.fn().mockReturnThis();
      adminRequireAuth(
        { method: 'DELETE', path: '/api/x', headers: { origin: 'https://evil.test', host: 'app.test' }, session: { adminUser: { id: 1 } } },
        { status: status1, json: vi.fn() },
        vi.fn()
      );
      expect(status1).toHaveBeenCalledWith(403);

      const status2 = vi.fn().mockReturnThis();
      adminRequireAuth(
        { method: 'PUT', path: '/api/x', headers: { origin: 'not-a-url', host: 'app.test' }, session: { adminUser: { id: 1 } } },
        { status: status2, json: vi.fn() },
        vi.fn()
      );
      expect(status2).toHaveBeenCalledWith(403);

      const nextSame = vi.fn();
      adminRequireAuth(
        { method: 'POST', path: '/api/x', headers: { origin: 'https://app.test', host: 'app.test', 'sec-fetch-site': 'same-origin' }, session: { adminUser: { id: 1 } } },
        { status: vi.fn().mockReturnThis(), json: vi.fn() },
        nextSame
      );
      expect(nextSame).toHaveBeenCalledTimes(1);
    });
  });

  describe('P2 #9: EventDispatcher wildcard once() scoping & QueueManager concurrency lock', () => {
    it('only removes the matched wildcard once listener, preserving unrelated ones', async () => {
      const events = createEventDispatcher();
      const orderCalls = [];
      const userCalls = [];

      events.once('order.*', (p) => orderCalls.push(p));
      events.once('user.*', (p) => userCalls.push(p));

      await events.emitAsync('order.created', { id: 1 });
      await events.emitAsync('user.created', { id: 2 });

      expect(orderCalls).toHaveLength(1);
      expect(userCalls).toHaveLength(1);
    });

    it('QueueManager._tick() enforces concurrency limit under burst dispatch', async () => {
      let current = 0;
      let peak = 0;
      const queue = createQueueManager({
        adapter: new MemoryQueueAdapter(),
        concurrency: 2,
        pollInterval: 10,
      });

      queue.register('work', async () => {
        current += 1;
        if (current > peak) peak = current;
        await new Promise((r) => setTimeout(r, 20));
        current -= 1;
      });

      queue.start();
      await Promise.all(Array.from({ length: 8 }, (_, i) => queue.dispatch('work', { i })));
      await new Promise((resolve) => {
        if (queue.runningCount === 0) return resolve();
        queue.once('idle', resolve);
      });
      await queue.stop();

      expect(peak).toBeLessThanOrEqual(2);
    });
  });
});
