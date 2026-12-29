'use strict';

import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { Readable } from 'stream';

const knex = require('knex');
const { defineModel, zdb, createDatabase } = require('../../../core/orm');
const { applyInsertRls, checkUpdateRls } = require('../../../core/orm/scopes');
const { createFlashMiddleware } = require('../../../core/forms/flash');
const { setupHealthMiddleware } = require('../../../core/health/middleware');
const { renderDefaultErrorHtml } = require('../../../core/errors/middleware');
const { ConfigurationError } = require('../../../core/errors');
const { sendEarlyHints } = require('../../../core/early-hints');
const { redactSensitive, formatJson } = require('../../../core/logger/formatters');
const restResourcePlugin = require('../../../plugins/rest-resources');
const { generate: generateCsv, parse: parseCsv, fromModel: csvFromModel } = require('../../../plugins/csv/engine');
const { generate: generateXlsx, parse: parseXlsx, fromModel: xlsxFromModel } = require('../../../plugins/xlsx/engine');
const { createCsvServices } = require('../../../plugins/csv/services');
const { createXlsxServices } = require('../../../plugins/xlsx/services');
const csrfPlugin = require('../../../plugins/csrf');
const corsPlugin = require('../../../plugins/cors');
const { parseAdminModelAudit } = require('../../../plugins/audit-log/parse');
const { createWebspressoClient, generateClientCode } = require('../../../src/dev/client-gen');
const { generateDevToolbar } = require('../../../src/helpers');

describe('Wave-8 Deep Audit Regression Suite', () => {
  describe('1. ORM RLS, Multi-Tenant & Soft-Delete QueryBuilder', () => {
    it('blocks cross-user upsert conflict overwrite and victim data leak under RLS', async () => {
      const kx = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
      try {
        await kx.schema.createTable('w8_docs', (t) => {
          t.increments('id').primary();
          t.integer('user_id').notNullable();
          t.string('title').notNullable();
          t.string('secret').nullable();
        });

        const Doc = defineModel({
          name: 'W8Doc',
          table: 'w8_docs',
          schema: {
            id: zdb.id(),
            user_id: zdb.integer(),
            title: zdb.string(),
            secret: zdb.string().nullable().optional(),
          },
          rls: { userColumn: 'user_id' },
        });

        const db = createDatabase({ knex: kx });
        const victim = await db.getRepository('W8Doc').forUser({ id: 1 }).create({
          user_id: 1,
          title: 'Victim',
          secret: 'TOP_SECRET',
        });

        await expect(
          db.getRepository('W8Doc').forUser({ id: 2 }).upsert({
            id: victim.id,
            user_id: 2,
            title: 'HACKED',
          })
        ).rejects.toThrow(/another user or tenant/i);

        const unchanged = await kx('w8_docs').where('id', victim.id).first();
        expect(unchanged.title).toBe('Victim');
        expect(unchanged.user_id).toBe(1);
      } finally {
        await kx.destroy();
      }
    });

    it('fails closed on missing tenant context in applyInsertRls and checkUpdateRls', async () => {
      const model = { name: 'TenantDoc', rls: { tenantColumn: 'tenant_id' }, scopes: {} };
      await expect(
        applyInsertRls({ tenant_id: 'victim-tenant', title: 'x' }, { user: null, tenantId: undefined }, model)
      ).rejects.toThrow(/Tenant context required/i);

      expect(() =>
        checkUpdateRls({ tenant_id: 'victim-tenant' }, { user: null, tenantId: undefined }, model)
      ).toThrow(/Cannot reassign/i);
    });

    it('permanently deletes soft-deleted rows via QueryBuilder.forceDelete() and onlyTrashed().delete()', async () => {
      const kx = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
      try {
        await kx.schema.createTable('w8_notes', (t) => {
          t.increments('id').primary();
          t.string('title').notNullable();
          t.timestamp('deleted_at').nullable();
        });

        const Note = defineModel({
          name: 'W8Note',
          table: 'w8_notes',
          schema: {
            id: zdb.id(),
            title: zdb.string(),
            deleted_at: zdb.datetime().nullable(),
          },
          softDelete: true,
        });

        const db = createDatabase({ knex: kx });
        const repo = db.getRepository('W8Note');
        const n1 = await repo.create({ title: 'A' });
        const n2 = await repo.create({ title: 'B' });

        await repo.delete(n1.id);
        await repo.delete(n2.id);

        const deleted1 = await repo.query().where('id', n1.id).forceDelete();
        expect(deleted1).toBe(1);

        const deleted2 = await repo.query().onlyTrashed().where('id', n2.id).delete();
        expect(deleted2).toBe(1);

        const remaining = await kx('w8_notes').select('*');
        expect(remaining).toHaveLength(0);
      } finally {
        await kx.destroy();
      }
    });
  });

  describe('2. Flash, Health, Errors, Early Hints & Logger', () => {
    it('rejects unsigned forged flash cookies when secret is configured', () => {
      const mw = createFlashMiddleware({ secret: 'top-secret' });
      const forged = Buffer.from(JSON.stringify({ success: 'FORGED' })).toString('base64url');
      const req = { secret: 'top-secret', signedCookies: {}, cookies: { __ws_flash: forged } };
      const res = { clearCookie: vi.fn(), cookie: vi.fn() };
      mw(req, res, () => {});
      expect(req.flash('success')).toBeUndefined();
    });

    it('does not shadow real app.db/app.queue with boolean config.db/config.queue in setupHealthMiddleware', async () => {
      const fakeApp = {
        db: { knex: { raw: () => Promise.reject(new Error('DB DOWN')) } },
        queue: { getStats: () => Promise.reject(new Error('QUEUE DOWN')) },
        get: vi.fn(),
      };
      const hm = setupHealthMiddleware(fakeApp, { healthCheck: true });
      const readiness = await hm.getReadiness();
      expect(readiness.ready).toBe(false);
      expect(readiness.checks.database.status).toBe('down');
      expect(readiness.checks.queue.status).toBe('down');
    });

    it('masks 500 ConfigurationError messages in production renderDefaultErrorHtml', () => {
      const html = renderDefaultErrorHtml(new ConfigurationError('SECRET_DB_URL=postgres://admin:pw@host'), false);
      expect(html).not.toContain('SECRET_DB_URL');
      expect(html).toContain('Internal Server Error');
    });

    it('does not forward unsanitized hints.link when all links fail validation', () => {
      const writeEarlyHints = vi.fn();
      const res = { writeEarlyHints, headersSent: false };
      const sent = sendEarlyHints(res, { link: ['bad>url\r\nX-Injected: 1'] });
      expect(sent).toBe(false);
      expect(writeEarlyHints).not.toHaveBeenCalled();
    });

    it('preserves Date objects, shared non-circular refs, and BigInt in logger formatters', () => {
      const shared = { id: 1 };
      const now = new Date('2026-01-01T00:00:00.000Z');
      const redacted = redactSensitive({ a: shared, b: shared, createdAt: now });
      expect(redacted.a).toEqual({ id: 1 });
      expect(redacted.b).toEqual({ id: 1 });
      expect(redacted.createdAt).toBe('2026-01-01T00:00:00.000Z');

      const jsonLine = formatJson({ level: 'info', message: 'hi', big: 42n });
      expect(JSON.parse(jsonLine).big).toBe('42');
    });
  });

  describe('3. Plugins: REST Resources, CSV/XLSX, CSRF, CORS & Audit Log', () => {
    it('blocks custom tenant column mass assignment and respects req.db scoped by middleware', async () => {
      const kx = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
      try {
        await kx.schema.createTable('w8_org_items', (t) => {
          t.string('id').primary();
          t.integer('org_id').notNullable();
          t.string('name').notNullable();
        });

        const OrgItem = defineModel({
          name: 'W8OrgItem',
          table: 'w8_org_items',
          schema: {
            id: zdb.uuid({ primary: true }),
            org_id: zdb.integer(),
            name: zdb.string(),
          },
          scopes: { tenant: 'org_id' },
          rest: { enabled: true, path: 'w8-org-items' },
        });

        const db = createDatabase({ knex: kx });
        const app = express();
        app.use(express.json());

        const plugin = restResourcePlugin({
          db,
          basePath: '/api/rest',
          middleware: [
            (req, _res, next) => {
              req.db = (req.db || db).forTenant(10);
              next();
            },
          ],
        });
        plugin.onRoutesReady({
          app,
          db,
          addRoute: (method, routePath, ...handlers) => app[method](routePath, ...handlers),
        });

        const itemUuid = '11111111-1111-4111-8111-111111111111';
        const postRes = await request(app)
          .post('/api/rest/w8-org-items')
          .send({ id: itemUuid, org_id: 999, name: 'Test' });
        expect(postRes.status).toBe(201);
        expect(postRes.body.data.org_id).toBe(10);

        const patchRes = await request(app)
          .patch(`/api/rest/w8-org-items/${itemUuid}`)
          .send({ id: '22222222-2222-4222-8222-222222222222', name: 'Updated' });
        expect(patchRes.status).toBe(200);
        expect(patchRes.body.data.id).toBe(itemUuid);
      } finally {
        await kx.destroy();
      }
    });

    it('sanitizes leading-whitespace/header/object formulas and strips hidden columns in CSV & XLSX', async () => {
      const csv = generateCsv({
        columns: [{ header: '=CMD()', key: 'val' }],
        rows: [{ val: ' =HYPERLINK("http://evil")' }],
      }).toString('utf8');
      expect(csv).toContain("'=CMD()");
      expect(csv).toContain("' =HYPERLINK");

      const badStream = new Readable({
        read() {
          this.destroy(new Error('stream boom'));
        },
      });
      await expect(parseCsv(badStream)).rejects.toThrow('stream boom');

      const fakeRepo = {
        model: { hidden: ['secret'], schema: { shape: { id: {}, secret: {} } } },
        find: async () => [{ id: 1, secret: 'pw' }],
      };
      const csvOut = (await csvFromModel(fakeRepo, {}, { columns: [{ header: 'ID', key: 'id' }, { header: 'Secret', key: 'secret' }] })).toString('utf8');
      expect(csvOut).not.toContain('pw');

      const xlsxBuf = await generateXlsx({
        sheets: [{
          name: 'S',
          columns: [{ header: '+1+1', key: 'f' }],
          rows: [{ f: { formula: 'HYPERLINK("http://evil")' } }],
        }],
      });
      const parsed = await parseXlsx(xlsxBuf);
      expect(String(Object.keys(parsed[0])[0])).toMatch(/^'\+1\+1/);

      // Services accept Buffer input via Zod schema
      const csvSvc = createCsvServices();
      const csvParsed = csvSvc['csv.parse'].schema.parse({ buffer: Buffer.from('a,b\n1,2') });
      expect(Buffer.isBuffer(csvParsed.buffer)).toBe(true);

      const xlsxSvc = createXlsxServices();
      const xlsxParsed = xlsxSvc['xlsx.parse'].schema.parse({ buffer: xlsxBuf });
      expect(Buffer.isBuffer(xlsxParsed.buffer)).toBe(true);

      const xlsxModelBuf = await xlsxFromModel(fakeRepo, {}, { columns: [{ header: 'ID', key: 'id' }, { header: 'Secret', key: 'secret' }] });
      const parsedModel = await parseXlsx(xlsxModelBuf);
      expect(parsedModel[0]).not.toHaveProperty('Secret');
    });

    it('enforces segment boundaries on CSRF ignorePaths and resolves boolean true origin in CORS', async () => {
      const app = express();
      app.use(express.json());
      const csrf = csrfPlugin({ cookie: true, ignorePaths: ['/api/webhook'], global: true });
      csrf.register({ app, middlewares: {}, helpers: {}, addHelper: () => {}, registerMiddleware: () => {}, registerHelper: () => {} });
      app.post('/api/webhook-admin', (_req, res) => res.json({ ok: true }));
      app.post('/api/webhook/stripe', (_req, res) => res.json({ ok: true }));

      await request(app).post('/api/webhook/stripe').expect(200);
      await request(app).post('/api/webhook-admin').expect(403);

      const corsApp = express();
      const cors = corsPlugin({
        origin: (_o, cb) => cb(null, true),
      });
      cors.register({ app: corsApp, registerMiddleware: () => {} });
      corsApp.get('/ping', (_req, res) => res.json({ ok: true }));

      const corsRes = await request(corsApp).get('/ping').set('Origin', 'https://app.example.com');
      expect(corsRes.headers['access-control-allow-origin']).toBe('https://app.example.com');
    });

    it('parses quick-edit, batch-edit, and inline mutations in audit-log', () => {
      expect(parseAdminModelAudit('/_admin', 'PATCH', '/_admin/api/models/Post/records/batch-edit'))
        .toEqual({ action: 'batch_update', resourceModel: 'Post', resourceId: null });
      expect(parseAdminModelAudit('/_admin', 'PATCH', '/_admin/api/models/Post/records/5/quick-edit'))
        .toEqual({ action: 'update', resourceModel: 'Post', resourceId: '5' });
      expect(parseAdminModelAudit('/_admin', 'DELETE', '/_admin/api/models/Post/records/5/inlines/Comment/9'))
        .toEqual({ action: 'delete', resourceModel: 'Comment', resourceId: '9' });
    });
  });

  describe('4. Client-Gen Proxy & Dev Toolbar Escaping', () => {
    it('does not hang on Promise.resolve(client), handles Symbols, and encodes dynamic path segments', async () => {
      let capturedUrl = '';
      const client = createWebspressoClient({
        fetch: async (url) => {
          capturedUrl = url;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });

      const resolved = await Promise.resolve(client);
      expect(resolved).toBe(client);
      expect(client[Symbol.toStringTag]).toBeUndefined();

      await client.api.users('../admin?all=1').get();
      expect(capturedUrl).toBe('/api/users/..%2Fadmin%3Fall%3D1');

      const code = generateClientCode([], { baseUrl: "http://x';alert(1);//" });
      expect(code).not.toContain("|| 'http://x';alert(1);//'");
    });

    it('escapes plugin path/icon and blocks javascript: URLs in generateDevToolbar', () => {
      const html = generateDevToolbar(
        { path: '/', method: 'GET', query: {} },
        {
          plugins: [
            { name: 'Evil', path: 'javascript:alert(1)', icon: '<img src=x onerror=alert(1)>' },
          ],
        }
      );
      expect(html).not.toContain('href="javascript:alert(1)"');
      expect(html).not.toContain('<img src=x onerror=alert(1)>');
    });
  });
});
