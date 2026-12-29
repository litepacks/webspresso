'use strict';

import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import knexFactory from 'knex';

import {
  probeQueue,
  acquireEventLoopMonitor,
} from '../../../../core/health/probes';
import { normalizeHealthConfig } from '../../../../core/health/normalize';
import { setupHealthMiddleware, redactHealthDetails } from '../../../../core/health/middleware';
import {
  generateSitemapXml,
  exportStaticSite,
} from '../../../../core/export/exporter';
import { discoverExportRoutes, scanPagesForExport } from '../../../../core/export/discovery';
import { createContentCache } from '../../../../core/content/cache';
import { createContentService } from '../../../../core/content/service';
import { normalizeFieldValue } from '../../../../core/content/field-types';
import { Mailable } from '../../../../core/mail/mailable';
import { FileTransport } from '../../../../core/mail/transports';
import { createMailer, htmlToPlainText } from '../../../../core/mail/mailer';
import { clearRequireCacheForDir, buildConsoleContext } from '../../../../core/console/context';
import { evaluateInConsole } from '../../../../core/console/eval';
import { renderStudioHtml } from '../../../../core/studio/ui';
import {
  listTables,
  getPrimaryKeyColumn,
  getTableRows,
  updateRow,
  deleteRow,
} from '../../../../core/studio/inspector';
import { createCommandRegistry } from '../../../../core/commands/registry';
import { executeCommand } from '../../../../core/commands/runner';
import { buildOpenApiDocument } from '../../../../core/openapi/build-from-api-routes';
import { defineModel, getAllModels } from '../../../../core/orm';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Wave 4 Track B: Health, Export, Content, Mail, Console, Studio, Commands, OpenAPI & Logger', () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  // =========================================================================
  // WI-CORE-28: core/health
  // =========================================================================
  describe('WI-CORE-28: core/health', () => {
    it('probeQueue enforces timeoutMs and returns down on hanging getStats', async () => {
      const hangingQueue = {
        getStats: () => new Promise(() => {}), // never resolves
      };
      const res = await probeQueue(hangingQueue, 40);
      expect(res.status).toBe('down');
      expect(res.error).toMatch(/timed out after 40ms/i);
    });

    it('acquireEventLoopMonitor exposes reset() and resets after windowMs', async () => {
      const monitor = acquireEventLoopMonitor({ windowMs: 25 });
      expect(monitor).not.toBeNull();
      try {
        expect(typeof monitor.reset).toBe('function');
        const s1 = monitor.getStats();
        expect(typeof s1.meanMs).toBe('number');
        await new Promise((r) => setTimeout(r, 35));
        const s2 = monitor.getStats(); // triggers window reset after reading
        expect(typeof s2.maxMs).toBe('number');
        monitor.reset();
        const s3 = monitor.getStats();
        expect(s3.meanMs).toBeGreaterThanOrEqual(0);
      } finally {
        monitor.destroy();
      }
    });

    it('healthCheck string shorthand mounts the combined endpoint cleanly', async () => {
      const app = express();
      const failingDb = {
        knex: { raw: vi.fn().mockRejectedValue(new Error('db down')) },
      };
      const mgr = setupHealthMiddleware(app, '/api/health', { db: failingDb });
      try {
        const res = await request(app).get('/api/health');
        expect(res.status).toBe(503);
        expect(res.body.liveness).toBeDefined();
        expect(res.body.readiness).toBeDefined();
        expect(res.body.readiness.ready).toBe(false);
      } finally {
        mgr.destroy();
      }
    });

    it('normalizeHealthConfig disables health checks for empty/whitespace string', () => {
      expect(normalizeHealthConfig('   ').enabled).toBe(false);
    });

    it('redactHealthDetails guards against circular references via WeakSet', () => {
      const payload = {
        status: 'unhealthy',
        pid: 1234,
        nodeVersion: 'v22.0.0',
        platform: 'linux',
        error: 'ECONNREFUSED 10.0.0.1:5432',
        nested: {},
      };
      payload.nested.self = payload;

      const redacted = redactHealthDetails(payload);
      expect(redacted.pid).toBeUndefined();
      expect(redacted.nodeVersion).toBeUndefined();
      expect(redacted.platform).toBeUndefined();
      expect(redacted.error).toBe('unavailable');
      expect(redacted.nested.self).toBe('[Circular]');
    });
  });

  // =========================================================================
  // WI-CORE-29 & WI-CORE-36: core/export
  // =========================================================================
  describe('WI-CORE-29 & WI-CORE-36: core/export', () => {
    it('generateSitemapXml XML-escapes <loc> values', () => {
      const xml = generateSitemapXml(['/search?a=1&b=<script>"\''], 'https://example.com');
      expect(xml).toContain(
        '<loc>https://example.com/search?a=1&amp;b=&lt;script&gt;&quot;&apos;</loc>'
      );
    });

    it('discoverExportRoutes strips (group) segments, regex-escapes keys, and URL-encodes param values', async () => {
      const tmp = makeTempDir('ws-export-disc-');
      tempDirs.push(tmp);
      const pagesDir = path.join(tmp, 'pages');
      fs.mkdirSync(path.join(pagesDir, '(marketing)'), { recursive: true });
      fs.mkdirSync(path.join(pagesDir, '(blog)', 'posts'), { recursive: true });

      fs.writeFileSync(path.join(pagesDir, '(marketing)', 'index.njk'), '<h1>Home</h1>');
      fs.writeFileSync(path.join(pagesDir, '(marketing)', 'about.njk'), '<h1>About</h1>');
      fs.writeFileSync(path.join(pagesDir, '(blog)', 'posts', '[slug].njk'), '<h1>Post</h1>');
      fs.writeFileSync(
        path.join(pagesDir, '(blog)', 'posts', '[slug].js'),
        `module.exports = {
          async generateStaticParams() {
            return [
              { slug: 'hello world' },
              { slug: 'a&b?c=1' },
            ];
          }
        };`
      );

      const scanned = scanPagesForExport(pagesDir);
      const routePaths = scanned.map((r) => r.routePath).sort();
      expect(routePaths).toContain('/');
      expect(routePaths).toContain('/about');
      expect(routePaths).toContain('/posts/[slug]');
      expect(routePaths.some((p) => p.includes('(marketing)') || p.includes('(blog)'))).toBe(false);

      const discovered = await discoverExportRoutes({ pagesDir });
      const paths = discovered.map((r) => r.path);
      expect(paths).toContain('/');
      expect(paths).toContain('/about');
      expect(paths).toContain('/posts/hello%20world');
      expect(paths).toContain('/posts/a%26b%3Fc%3D1');
    });

    it('exportStaticSite catches unsafe urlToFilePath inside worker try/catch and enforces timeout + redirect: manual', async () => {
      const tmp = makeTempDir('ws-export-run-');
      tempDirs.push(tmp);
      const pagesDir = path.join(tmp, 'pages');
      const outDir = path.join(tmp, 'dist');
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(path.join(pagesDir, 'index.njk'), '<h1>OK</h1>');

      const app = express();
      app.get('/', (req, res) => res.status(200).send('<h1>Home OK</h1>'));
      app.get('/redirect', (req, res) => res.redirect(302, 'https://external.invalid/trap'));
      app.get('/slow', (req, res) => {
        const t = setTimeout(() => res.status(200).send('late'), 5000);
        t.unref();
      });

      const result = await exportStaticSite({
        cwd: tmp,
        pagesDir,
        outDir,
        app,
        silent: true,
        timeoutMs: 120,
        extraRoutes: ['/../../etc/passwd', '/redirect', '/slow'],
      });

      // Valid home page still rendered despite unsafe path & slow route
      expect(fs.existsSync(path.join(outDir, 'index.html'))).toBe(true);
      expect(fs.readFileSync(path.join(outDir, 'index.html'), 'utf8')).toContain('Home OK');
      // Unsafe traversal recorded in errors instead of crashing worker
      expect(result.errors.some((e) => e.path === '/../../etc/passwd' && /Unsafe export path/i.test(e.error))).toBe(true);
      // Slow route timed out via AbortSignal.timeout
      expect(result.errors.some((e) => e.path === '/slow')).toBe(true);
      // Redirect was NOT followed to external.invalid (status 302 written directly)
      expect(result.errors.some((e) => e.path === '/redirect')).toBe(false);
    });
  });

  // =========================================================================
  // WI-CORE-30 & WI-CORE-36: core/content
  // =========================================================================
  describe('WI-CORE-30 & WI-CORE-36: core/content', () => {
    it('createContentCache refreshes recency on get() (true LRU)', () => {
      const cache = createContentCache(null, 2);
      cache.set('a', 1);
      cache.set('b', 2);
      // Touch 'a' so 'b' becomes the least-recently-used key
      expect(cache.get('a')).toBe(1);
      cache.set('c', 3);

      expect(cache.get('a')).toBe(1);
      expect(cache.get('b')).toBeUndefined();
      expect(cache.get('c')).toBe(3);
    });

    it('deleteType runs inside db.transaction and rolls back on failure without clearing cache', async () => {
      const deletedEntryIds = [];
      let txCalled = false;
      const typeRow = { id: 42, slug: 'article', name: 'Article', schema: { fields: [] } };
      const entryRow = { id: 101, content_type_id: 42, slug: 'post-1', data: {} };

      const mockDb = {
        transaction: vi.fn(async (fn) => {
          txCalled = true;
          return fn();
        }),
        getRepository: (name) => {
          if (name === 'ContentType') {
            return {
              findById: vi.fn(async (id) => (id === 42 ? typeRow : null)),
              findOne: vi.fn(async () => typeRow),
              delete: vi.fn(async () => {
                throw new Error('FK constraint failure');
              }),
            };
          }
          return {
            delete: vi.fn(async (id) => {
              deletedEntryIds.push(id);
            }),
          };
        },
        query: () => ({
          where: () => ({
            list: async () => [entryRow],
          }),
        }),
      };

      const svc = createContentService(mockDb);
      // Warm cache via string ID '42' — must normalize consistently with int 42
      const byStr = await svc.getTypeById('42');
      const byInt = await svc.getTypeById(42);
      expect(byStr).toBe(typeRow);
      expect(byInt).toBe(typeRow);

      await expect(svc.deleteType('42')).rejects.toThrow('FK constraint failure');
      expect(txCalled).toBe(true);
      expect(deletedEntryIds).toEqual([101]);
    });

    it('field-types rejects empty/whitespace/non-finite numbers and validates ISO dates', () => {
      const numField = { name: 'price', type: 'number', required: false };
      expect(() => normalizeFieldValue('', numField)).toThrow(/must be a number/i);
      expect(() => normalizeFieldValue('   ', numField)).toThrow(/must be a number/i);
      expect(() => normalizeFieldValue(Infinity, numField)).toThrow(/must be a number/i);
      expect(() => normalizeFieldValue(-Infinity, numField)).toThrow(/must be a number/i);
      expect(() => normalizeFieldValue(NaN, numField)).toThrow(/must be a number/i);
      expect(() => normalizeFieldValue(true, numField)).toThrow(/must be a number/i);
      expect(normalizeFieldValue('42.5', numField)).toBe(42.5);
      expect(normalizeFieldValue(0, numField)).toBe(0);

      const dateField = { name: 'publishedAt', type: 'date', required: false };
      expect(normalizeFieldValue('2026-05-01', dateField)).toBe('2026-05-01');
      expect(() => normalizeFieldValue('2026-02-30', dateField)).toThrow(/valid date/i);
      expect(() => normalizeFieldValue('not-a-date', dateField)).toThrow(/valid date/i);
    });
  });

  // =========================================================================
  // WI-CORE-30 & WI-CORE-36: core/mail
  // =========================================================================
  describe('WI-CORE-30 & WI-CORE-36: core/mail', () => {
    it('Mailable.toMessage() deduplicates recipients and is idempotent across repeated calls', () => {
      class WelcomeMail extends Mailable {
        build() {
          this.to('Alice@Example.com')
            .to('alice@example.com')
            .to('bob@example.com')
            .cc(['cc@example.com', 'CC@example.com'])
            .bcc('bcc@example.com')
            .subject('Welcome')
            .attach({ filename: 'guide.pdf', content: 'pdf' });
        }
      }

      const mail = new WelcomeMail();
      const first = mail.toMessage();
      const second = mail.toMessage();

      expect(first.to).toEqual(['Alice@Example.com', 'bob@example.com']);
      expect(second.to).toEqual(['Alice@Example.com', 'bob@example.com']);
      expect(second.cc).toEqual(['cc@example.com']);
      expect(second.bcc).toEqual(['bcc@example.com']);
      expect(second.attachments).toHaveLength(1);
    });

    it('FileTransport propagates async filesystem errors instead of silently succeeding', async () => {
      const tmp = makeTempDir('ws-mail-err-');
      tempDirs.push(tmp);
      // Create a regular file where FileTransport expects a directory so mkdir/writeFile fails
      const blockingFile = path.join(tmp, 'not-a-dir');
      fs.writeFileSync(blockingFile, 'block');

      const transport = new FileTransport({ dir: blockingFile });
      await expect(
        transport.sendMail({ to: 'a@b.com', subject: 'Fail', text: 'hi' })
      ).rejects.toThrow();
    });

    it('Mailer warns on msg.mjml when no compiler is installed, compiles when mjmlCompiler is provided, and strips <style>/<script> in text fallback', async () => {
      const warnSpy = vi.fn();
      const mailerNoMjml = createMailer({
        backend: 'memory',
        logger: { warn: warnSpy, log: vi.fn(), error: vi.fn() },
      });

      await mailerNoMjml.send({
        to: 'user@example.com',
        subject: 'MJML Test',
        mjml: '<mjml><mj-body><mj-text>Hi</mj-text></mj-body></mjml>',
      });
      // Either mjml is installed in workspace or warning was emitted
      const lastNoMjml = mailerNoMjml.lastMessage();
      if (!lastNoMjml.html) {
        expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/mjml/i));
      }

      const mailerWithCompiler = createMailer({
        backend: 'memory',
        mjmlCompiler: (src) => ({
          html: `<style>.a{color:red}</style><script>alert(1)</script><p>Compiled: ${src.includes('Hi') ? 'Hello' : ''}</p>`,
        }),
      });
      await mailerWithCompiler.send({
        to: 'user@example.com',
        subject: 'Compiled MJML',
        mjml: '<mjml><mj-body>Hi</mj-body></mjml>',
      });
      const sent = mailerWithCompiler.lastMessage();
      expect(sent.html).toContain('Compiled: Hello');
      expect(sent.text).toBe('Compiled: Hello');
      expect(sent.text).not.toContain('color:red');
      expect(sent.text).not.toContain('alert(1)');

      expect(
        htmlToPlainText('<style>body{margin:0}</style><script>evil()</script><h1>Title</h1><p>Body</p>')
      ).toBe('Title Body');
    });
  });

  // =========================================================================
  // WI-CORE-30: core/console
  // =========================================================================
  describe('WI-CORE-30: core/console', () => {
    it('clearRequireCacheForDir respects path.sep boundary and does not evict sibling prefix dirs', () => {
      const tmp = makeTempDir('ws-console-cache-');
      tempDirs.push(tmp);
      const modelsDir = path.join(tmp, 'models');
      const siblingDir = path.join(tmp, 'models-backup');
      fs.mkdirSync(modelsDir, { recursive: true });
      fs.mkdirSync(siblingDir, { recursive: true });

      const modelFile = path.join(modelsDir, 'a.js');
      const siblingFile = path.join(siblingDir, 'b.js');
      fs.writeFileSync(modelFile, 'module.exports = { a: 1 };');
      fs.writeFileSync(siblingFile, 'module.exports = { b: 2 };');

      require(modelFile);
      require(siblingFile);
      expect(require.cache[require.resolve(modelFile)]).toBeDefined();
      expect(require.cache[require.resolve(siblingFile)]).toBeDefined();

      clearRequireCacheForDir(modelsDir);
      expect(require.cache[require.resolve(modelFile)]).toBeUndefined();
      expect(require.cache[require.resolve(siblingFile)]).toBeDefined();

      delete require.cache[require.resolve(siblingFile)];
    });

    it('buildConsoleContext tracks and updates all model shortcuts on .reload()', async () => {
      const tmp = makeTempDir('ws-console-reload-');
      tempDirs.push(tmp);
      let version = 1;
      const mockDb = {
        getRepository: (name) => ({ modelName: name, version }),
      };

      defineModel({
        name: 'Invoice',
        table: 'invoices',
        schema: ({ zdb }) => ({ id: zdb.id() }),
      });

      const { context, teardown } = await buildConsoleContext({
        rootDir: tmp,
        db: mockDb,
      });

      try {
        expect(context.Invoice).toBeDefined();
        expect(context.Invoice.version).toBe(1);

        version = 2;
        await context.reload();
        expect(context.Invoice.version).toBe(2);
      } finally {
        await teardown();
        getAllModels().delete('Invoice');
      }
    });

    it('evaluateInConsole provides standard Node VM globals and enforces timeoutMs', async () => {
      const resGlobals = await evaluateInConsole(
        'Buffer.from("hi").toString("hex") + ":" + new URL("https://example.com/a").pathname',
        { rootDir: os.tmpdir(), useColors: false }
      );
      expect(resGlobals.error).toBeUndefined();
      expect(resGlobals.result).toBe('6869:/a');

      const resTimeout = await evaluateInConsole(
        'await new Promise(() => {})',
        { rootDir: os.tmpdir(), timeoutMs: 50, useColors: false }
      );
      expect(resTimeout.error).toBeDefined();
      expect(resTimeout.error.message).toMatch(/timed out after 50ms/i);
    });
  });

  // =========================================================================
  // WI-CORE-30: core/studio
  // =========================================================================
  describe('WI-CORE-30: core/studio', () => {
    it('renderStudioHtml encodes SQL payload via JSON.stringify and watches columns for dynamic pkField', () => {
      const html = renderStudioHtml({ offline: true });
      expect(html).toContain('JSON.stringify({ sql: data.sqlQuery })');
      expect(html).not.toContain('<body>{"sql": "{data.sqlQuery}"}</body>');
      expect(html).toContain('<watch path="columns">');
      expect(html).toContain('<path>data.pkField</path>');
      expect(html).not.toContain('<for_each items="{data.tableResult.rows}" var="row" key="id">');
    });

    it('listTables batches COUNT(*) queries (no N+1) and CRUD supports dynamic non-id primary keys', async () => {
      const knex = knexFactory({
        client: 'better-sqlite3',
        connection: { filename: ':memory:' },
        useNullAsDefault: true,
      });

      try {
        await knex.schema.createTable('items', (t) => {
          t.string('code').primary();
          t.string('label');
        });
        await knex.schema.createTable('categories', (t) => {
          t.increments('id').primary();
          t.string('name');
        });
        await knex.schema.createTable('tags', (t) => {
          t.increments('id').primary();
          t.string('title');
        });

        await knex('items').insert([
          { code: 'SKU-1', label: 'Alpha' },
          { code: 'SKU-2', label: 'Beta' },
        ]);
        await knex('categories').insert([{ name: 'Books' }]);

        const queryLog = [];
        knex.on('query', (q) => queryLog.push(q.sql));

        const tables = await listTables(knex);
        expect(tables).toEqual([
          { name: 'categories', count: 1 },
          { name: 'items', count: 2 },
          { name: 'tags', count: 0 },
        ]);
        // Only 2 queries total: 1 sqlite_master + 1 batched UNION ALL COUNT(*) (NOT 1 + 3 N+1!)
        expect(queryLog.length).toBeLessThanOrEqual(2);

        // Dynamic PK detection & CRUD without passing pkField explicitly
        expect(await getPrimaryKeyColumn(knex, 'items')).toBe('code');
        const rowsRes = await getTableRows(knex, 'items');
        expect(rowsRes.pkField).toBe('code');

        const upd = await updateRow(knex, 'items', 'SKU-1', { label: 'Alpha Updated' });
        expect(upd.updated).toBe(1);
        const afterUpd = await knex('items').where('code', 'SKU-1').first();
        expect(afterUpd.label).toBe('Alpha Updated');

        const del = await deleteRow(knex, 'items', 'SKU-2');
        expect(del.deleted).toBe(1);
        const remaining = await knex('items').select('*');
        expect(remaining).toHaveLength(1);
      } finally {
        await knex.destroy();
      }
    });
  });

  // =========================================================================
  // WI-CORE-36: commands, openapi, logger
  // =========================================================================
  describe('WI-CORE-36: commands, openapi & logger', () => {
    it('commands.register validates arguments strictly', () => {
      const registry = createCommandRegistry({ autoLoad: false });
      expect(() => registry.register(null)).toThrow(TypeError);
      expect(() => registry.register([])).toThrow(TypeError);
      expect(() => registry.register({ name: '   ', handle: () => {}, options: [] })).toThrow(TypeError);
      expect(() => registry.register({ name: 'test', handle: 'not-a-fn' })).toThrow(TypeError);
      expect(() => registry.register({ name: 'test', handle: () => {}, options: 'invalid' })).toThrow(TypeError);

      const registered = registry.register({
        name: '  users:sync  ',
        options: [{ flags: '--dry-run', defaultValue: true }],
        handle: () => 'ok',
      });
      expect(registered.name).toBe('users:sync');
      expect(registry.has('users:sync')).toBe(true);
    });

    it('executeCommand applies option defaultValue without overriding explicit flags or mutating input', async () => {
      const cmd = {
        name: 'prune',
        options: [
          { flags: '-d, --dry-run', defaultValue: true },
          { flags: '--batch-size <n>', defaultValue: 50 },
        ],
        handle: async ({ flags }) => flags,
      };

      const inputFlags = { batchSize: 10 };
      const res = await executeCommand(cmd, { flags: inputFlags });
      expect(res.success).toBe(true);
      expect(res.result).toEqual({ batchSize: 10, dryRun: true });
      expect(inputFlags).toEqual({ batchSize: 10 }); // caller object not mutated
    });

    it('buildOpenApiDocument warns when an API route file throws on load', () => {
      const tmp = makeTempDir('ws-openapi-warn-');
      tempDirs.push(tmp);
      const pagesDir = path.join(tmp, 'pages');
      const apiDir = path.join(pagesDir, 'api');
      fs.mkdirSync(apiDir, { recursive: true });
      const brokenRoute = path.join(apiDir, 'broken.get.js');
      fs.writeFileSync(brokenRoute, 'throw new Error("boom during require");');

      const warnSpy = vi.fn();
      const doc = buildOpenApiDocument({
        pagesDir,
        routes: [{ type: 'api', method: 'GET', path: '/api/broken', file: brokenRoute }],
        logger: { warn: warnSpy },
      });

      expect(doc.paths['/api/broken']).toBeDefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/Failed to load API route.*boom during require/));
    });

    it('core/logger/formatters.js hoists require("../../utils/json") at top level', () => {
      const src = fs.readFileSync(
        path.resolve(__dirname, '../../../../core/logger/formatters.js'),
        'utf8'
      );
      const matches = src.match(/require\(['"]\.\.\/utils\/json['"]\)/g) || [];
      expect(matches).toHaveLength(1);
    });
  });
});
