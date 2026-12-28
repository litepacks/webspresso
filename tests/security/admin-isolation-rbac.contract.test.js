/**
 * SEC-CONTRACT-5: Admin Session Isolation, Fail-Closed RBAC & Cross-Site Protection
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import { createDatabase, defineModel, zdb, clearRegistry } from '../../index';
import { adminPanelPlugin } from '../../plugins/admin-panel';

describe.sequential('SEC-CONTRACT-5: Admin Session Isolation & Fail-Closed RBAC', () => {
  let db;

  beforeEach(async () => {
    clearRegistry();
    db = createDatabase({
      client: 'better-sqlite3',
      connection: ':memory:',
      useNullAsDefault: true,
      models: './tests/fixtures/models-empty',
    });

    await db.knex.schema.createTable('admin_users', (table) => {
      table.increments('id').primary();
      table.string('email').unique();
      table.string('password');
      table.string('name');
      table.string('role');
      table.boolean('active').defaultTo(true);
      table.timestamp('created_at');
      table.timestamp('updated_at');
    });
  });

  afterEach(async () => {
    if (db) await db.destroy();
    clearRegistry();
  });

  function buildAdminTestApp(sessionRole) {
    const app = express();
    app.use(express.json());
    app.use(session({
      secret: 'sec-contract-5-session-secret-32-chars',
      resave: false,
      saveUninitialized: true,
    }));

    // Inject test admin session with specified role (including undefined / '' / 'editor' / 'admin')
    app.use((req, _res, next) => {
      if (sessionRole !== 'UNAUTHENTICATED') {
        req.session.adminUser = {
          id: 1,
          email: 'staff@example.com',
          name: 'Staff',
          ...(sessionRole === 'OMIT_ROLE' ? {} : { role: sessionRole }),
        };
      }
      next();
    });

    const plugin = adminPanelPlugin({ db, path: '/_admin' });
    const ctx = {
      app,
      db,
      addRoute: (method, routePath, ...handlers) => app[method.toLowerCase()](routePath, ...handlers),
      addHelper: () => {},
      usePlugin: () => null,
    };

    plugin.register(ctx);
    plugin.onRoutesReady(ctx);
    return app;
  }

  it('denies access (403) when adminUser.role is undefined (fail-closed RBAC)', async () => {
    const app = buildAdminTestApp('OMIT_ROLE');

    const res = await request(app).get('/_admin/api/admins').expect(403);
    expect(res.body.error).toMatch(/forbidden|admin role required/i);
  });

  it('denies access (403) when adminUser.role is empty string or non-string', async () => {
    const appEmpty = buildAdminTestApp('');
    await request(appEmpty).get('/_admin/api/admins').expect(403);

    const appNull = buildAdminTestApp(null);
    await request(appNull).get('/_admin/api/admins').expect(403);

    const appNum = buildAdminTestApp(123);
    await request(appNum).get('/_admin/api/admins').expect(403);
  });

  it('denies access (403) for non-admin staff roles such as editor or viewer', async () => {
    const appEditor = buildAdminTestApp('editor');
    await request(appEditor).get('/_admin/api/admins').expect(403);
    await request(appEditor)
      .post('/_admin/api/extensions/settings')
      .send({ siteName: 'Hacked' })
      .expect(403);
  });

  it('allows access when adminUser.role is admin or superadmin', async () => {
    const appAdmin = buildAdminTestApp('admin');
    const res1 = await request(appAdmin)
      .post('/_admin/api/extensions/settings')
      .send({ siteName: 'Webspresso' });
    expect(res1.status).not.toBe(401);
    expect(res1.status).not.toBe(403);

    const appSuper = buildAdminTestApp('superadmin');
    const res2 = await request(appSuper)
      .post('/_admin/api/extensions/settings')
      .send({ siteName: 'Webspresso' });
    expect(res2.status).not.toBe(401);
    expect(res2.status).not.toBe(403);
  });

  it('rejects unauthenticated requests to admin API routes with 401', async () => {
    const appUnauth = buildAdminTestApp('UNAUTHENTICATED');
    await request(appUnauth).get('/_admin/api/admins').expect(401);
  });
});
