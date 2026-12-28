/**
 * SEC-CONTRACT-6: ORM Hidden Fields, Admin CRUD Mass-Assignment & fsy.formFor() Protection
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import { createDatabase, defineModel, zdb, clearRegistry, renderFormFor } from '../../index';
import { adminPanelPlugin } from '../../plugins/admin-panel';

describe.sequential('SEC-CONTRACT-6: Mass-Assignment & model.hidden Protection', () => {
  let db;
  let AccountModel;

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
      table.string('role').defaultTo('admin');
      table.boolean('active').defaultTo(true);
      table.timestamp('created_at');
      table.timestamp('updated_at');
    });

    await db.knex.schema.createTable('accounts', (table) => {
      table.increments('id').primary();
      table.string('name');
      table.string('email');
      table.string('api_secret').nullable();
      table.string('tenant_id').nullable();
      table.timestamp('deleted_at').nullable();
    });

    AccountModel = defineModel({
      name: 'Account',
      table: 'accounts',
      schema: {
        id: zdb.id(),
        name: zdb.string(),
        email: zdb.string(),
        api_secret: zdb.string({ nullable: true }),
        tenant_id: zdb.string({ nullable: true }),
        deleted_at: zdb.timestamp({ nullable: true }),
      },
      hidden: ['api_secret'],
      admin: {
        enabled: true,
        queries: {
          allAccounts: async (repo) => repo.find(),
        },
      },
    });
    db.registerModel(AccountModel);
  });

  afterEach(async () => {
    if (db) await db.destroy();
    clearRegistry();
  });

  function buildAdminApp() {
    const app = express();
    app.use(express.json());
    app.use(session({
      secret: 'sec-contract-6-session-secret-32-chars',
      resave: false,
      saveUninitialized: true,
    }));
    app.use((req, _res, next) => {
      req.session.adminUser = { id: 1, email: 'admin@example.com', role: 'admin' };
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

  it('strips model.hidden, tenant_id, deleted_at, and PK on Admin CRUD create and update', async () => {
    const app = buildAdminApp();

    // Attempt mass-assignment on CREATE
    const createRes = await request(app)
      .post('/_admin/api/models/Account/records')
      .send({
        id: 999,
        name: 'Alice',
        email: 'alice@example.com',
        api_secret: 'INJECTED_SECRET',
        tenant_id: 'other_tenant',
        deleted_at: '2020-01-01T00:00:00.000Z',
      })
      .expect(201);

    const createdId = createRes.body.data.id;
    expect(createdId).not.toBe(999);
    expect(createRes.body.data.api_secret).toBeUndefined();

    // Verify directly in DB that protected fields were NOT written
    const rawRow = await db.knex('accounts').where({ id: createdId }).first();
    expect(rawRow.api_secret).toBeNull();
    expect(rawRow.tenant_id).toBeNull();
    expect(rawRow.deleted_at).toBeNull();

    // Seed protected values directly in DB, then attempt overwrite via UPDATE
    await db.knex('accounts').where({ id: createdId }).update({
      api_secret: 'REAL_SECRET',
      tenant_id: 'tenant_1',
    });

    const updateRes = await request(app)
      .put(`/_admin/api/models/Account/records/${createdId}`)
      .send({
        id: 777,
        name: 'Alice Updated',
        api_secret: 'OVERWRITTEN_SECRET',
        tenant_id: 'tenant_evil',
        deleted_at: '2021-01-01T00:00:00.000Z',
      })
      .expect(200);

    expect(updateRes.body.data.name).toBe('Alice Updated');
    expect(updateRes.body.data.api_secret).toBeUndefined();

    const afterRow = await db.knex('accounts').where({ id: createdId }).first();
    expect(afterRow.id).toBe(createdId);
    expect(afterRow.api_secret).toBe('REAL_SECRET');
    expect(afterRow.tenant_id).toBe('tenant_1');
    expect(afterRow.deleted_at).toBeNull();
  });

  it('sanitizes model.hidden fields in Admin custom queryHandler responses', async () => {
    await db.knex('accounts').insert({
      name: 'Bob',
      email: 'bob@example.com',
      api_secret: 'SUPER_TOP_SECRET_VALUE',
      tenant_id: 't1',
    });

    const app = buildAdminApp();
    const res = await request(app)
      .get('/_admin/api/models/Account/queries/allAccounts')
      .expect(200);

    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.length).toBe(1);
    expect(res.body.data[0].name).toBe('Bob');
    expect(res.body.data[0].api_secret).toBeUndefined();
  });

  it('excludes model.hidden and tenant_id by default in fsy.formFor() / renderFormFor()', () => {
    const html = renderFormFor(AccountModel, { action: '/accounts' });

    expect(html).toContain('name="name"');
    expect(html).toContain('name="email"');
    expect(html).not.toContain('name="api_secret"');
    expect(html).not.toContain('name="tenant_id"');
    expect(html).not.toContain('name="deleted_at"');
    expect(html).not.toContain('name="id"');

    // Explicit opt-in still works
    const optInHtml = renderFormFor(AccountModel, { action: '/accounts', includeHidden: true });
    expect(optInHtml).toContain('name="api_secret"');
  });
});
