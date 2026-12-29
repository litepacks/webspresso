import { describe, it, expect, vi, afterEach } from 'vitest';
import EventEmitter from 'events';
import path from 'path';

import { defineModel, clearRegistry, zdb, ModelEvents, Hooks } from '../../../core/orm/index.js';
import { OrmCacheLayer } from '../../../core/orm/cache/layer.js';
import { createRlsMiddleware } from '../../../plugins/rls/index.js';
import healthCheckPlugin from '../../../plugins/health-check.js';
import { generateSitemapXml, escapeXml } from '../../../plugins/sitemap.js';
import { getClientIp } from '../../../core/utils/ip.js';
import { urlToFilePath } from '../../../core/export/exporter.js';
import { ServerSentEventsStream } from '../../../core/sse/stream.js';
import { TextStreamController } from '../../../core/stream/text-stream.js';
import { getTableRows, updateRow, deleteRow } from '../../../core/studio/inspector.js';
import { formatPretty } from '../../../core/logger/formatters.js';
import { globToRegExp } from '../../../core/utils/regex.js';
import { formatLink } from '../../../core/early-hints/index.js';
import { defineModule } from '../../../src/modules/define-module.js';

describe('Wave-5 Audit Security, Reliability & Memory-Leak Regression Suite', () => {
  afterEach(() => {
    clearRegistry();
  });

  describe('1. ORM Cache Relations Key, Custom Columns & Model Hook Cleanup', () => {
    it('differentiates findAllFingerprint when withs relations differ', () => {
      const layer = new OrmCacheLayer({
        provider: { get: () => null, set: () => {}, getSizeStats: () => ({ entries: 0, tags: 0 }) },
      });
      const model = { name: 'Post', table: 'posts' };
      const k1 = layer.findAllFingerprint(model, {}, [], []);
      const k2 = layer.findAllFingerprint(model, {}, [], ['author']);
      expect(k1).not.toBe(k2);
    });

    it('preserves custom timestamps/softDelete column names and unregisters hooks cleanly', () => {
      const hookFn = vi.fn();
      const m = defineModel({
        name: 'CustomAudit',
        table: 'custom_audits',
        schema: { id: zdb.id(), title: zdb.string() },
        timestamps: { createdAt: 'inserted_on', updatedAt: 'modified_on' },
        softDelete: { deletedAt: 'removed_on' },
        hooks: { [Hooks.AFTER_FIND]: hookFn },
      });
      expect(m._createdCol).toBe('inserted_on');
      expect(m._updatedCol).toBe('modified_on');
      expect(m._deletedCol).toBe('removed_on');

      expect(ModelEvents.hasListeners('CustomAudit', Hooks.AFTER_FIND)).toBe(true);
      clearRegistry();
      expect(ModelEvents.hasListeners('CustomAudit', Hooks.AFTER_FIND)).toBe(false);
    });
  });

  describe('2. RLS Lazy Auth Resolution, Async authorize() & Sitemap XML Escaping', () => {
    it('resolves req.user lazily in createRlsMiddleware when auth runs after global RLS', () => {
      const captured = [];
      const baseDb = {
        getRepository: (name, ctx) => {
          captured.push(ctx);
          return { name, ctx };
        },
      };
      const mw = createRlsMiddleware();
      const req = { db: baseDb, user: null };
      mw(req, {}, () => {});

      // Auth middleware runs later and sets req.user
      req.user = { id: 77, tenant_id: 'acme' };
      req.db.getRepository('Invoice');
      expect(captured[0].user).toEqual({ id: 77, tenant_id: 'acme' });
      expect(captured[0].tenantId).toBe('acme');
    });

    it('awaits async authorize(req) in healthCheckPlugin so Promise<false> returns 403', async () => {
      let handler;
      const plugin = healthCheckPlugin({
        authorize: async () => false,
      });
      plugin.onRoutesReady({
        addRoute: (_method, _path, fn) => { handler = fn; },
      });

      const res = {
        statusCode: 200,
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; return this; },
      };
      await handler({}, res);
      expect(res.statusCode).toBe(403);
    });

    it('escapes XML special chars in sitemap lastmod, changefreq, priority and non-strings', () => {
      expect(escapeXml(123)).toBe('123');
      const xml = generateSitemapXml([
        {
          loc: 'https://example.com/',
          lastmod: '2026-01-01</lastmod><evil/>',
          changefreq: 'daily<tag>',
          priority: '0.9&bad',
        },
      ]);
      expect(xml).not.toContain('<evil/>');
      expect(xml).toContain('&lt;/lastmod&gt;&lt;evil/&gt;');
      expect(xml).toContain('daily&lt;tag&gt;');
      expect(xml).toContain('0.9&amp;bad');
    });
  });

  describe('3. Client IP Anti-Spoofing & Static Export Path Traversal', () => {
    it('ignores X-Forwarded-For when Express trust proxy is false', () => {
      const req = {
        app: { get: (k) => (k === 'trust proxy' ? false : undefined) },
        headers: { 'x-forwarded-for': '198.51.100.99' },
        ip: '127.0.0.1',
        socket: { remoteAddress: '127.0.0.1' },
      };
      expect(getClientIp(req)).toBe('127.0.0.1');

      const trustedReq = {
        ...req,
        app: { get: (k) => (k === 'trust proxy' ? true : undefined) },
      };
      expect(getClientIp(trustedReq)).toBe('198.51.100.99');
    });

    it('rejects path traversal in urlToFilePath()', () => {
      const outDir = path.resolve('/tmp/webspresso-export-out');
      expect(() => urlToFilePath('/../../etc/passwd', outDir, true)).toThrow(/outside output directory/i);
      expect(urlToFilePath('/blog/post-1', outDir, true)).toBe(path.join(outDir, 'blog', 'post-1', 'index.html'));
    });
  });

  describe('4. SSE & TextStream Programmatic close() Cleanup', () => {
    it('emits close event and marks closed on programmatic SSE and TextStream close()', () => {
      const req1 = new EventEmitter();
      const res1 = new EventEmitter();
      res1.writableEnded = false;
      res1.destroyed = false;
      res1.setHeader = () => {};
      res1.flushHeaders = () => {};
      res1.write = () => true;
      res1.end = () => { res1.writableEnded = true; };

      const sse = new ServerSentEventsStream(req1, res1, { heartbeatMs: 0 });
      const sseClosed = vi.fn();
      sse.on('close', sseClosed);
      sse.close();
      expect(sseClosed).toHaveBeenCalledTimes(1);

      const req2 = new EventEmitter();
      const res2 = new EventEmitter();
      res2.writableEnded = false;
      res2.destroyed = false;
      res2.setHeader = () => {};
      res2.flushHeaders = () => {};
      res2.write = () => true;
      res2.end = () => { res2.writableEnded = true; };

      const txt = new TextStreamController(req2, res2);
      const txtClosed = vi.fn();
      txt.on('close', txtClosed);
      txt.close();
      expect(txtClosed).toHaveBeenCalledTimes(1);
    });
  });

  describe('5. Studio SQL Identifiers, Logger Redaction, Regex ReDoS, Early Hints & defineModule', () => {
    it('rejects unsafe SQL identifiers in studio inspector', async () => {
      await expect(getTableRows({}, 'users; DROP TABLE users')).rejects.toThrow(/Invalid table name/);
      await expect(updateRow({}, 'users', 1, {}, { role: 'admin' })).rejects.toThrow(/Invalid primary key/);
      await expect(deleteRow({}, 'users', 1, 'id; --')).rejects.toThrow(/Invalid primary key/);
    });

    it('redacts sensitive keys and handles circular objects in formatPretty()', () => {
      const circular = { password: 'super-secret-password', name: 'alice' };
      circular.self = circular;
      const out = formatPretty({ level: 'info', message: 'login', ...circular });
      expect(out).not.toContain('super-secret-password');
      expect(out).toContain('[REDACTED]');
    });

    it('collapses repeated * in globToRegExp() to prevent ReDoS', () => {
      const re = globToRegExp('a****b', { separator: null });
      expect(re.source).toBe('^a.*b$');
      const reSlash = globToRegExp('/a/****/b', { separator: '/' });
      expect(reSlash.source).toBe('^\\/a\\/.*\\/b$');
    });

    it('rejects > and strips CR/LF in early-hints formatLink()', () => {
      expect(formatLink({ url: '/app.js>; rel=evil' })).toBeNull();
      const safe = formatLink({ url: '/app.js\r\nX-Injected: 1', rel: 'preload', as: 'script' });
      expect(safe).not.toContain('\r');
      expect(safe).not.toContain('\n');
    });

    it('returns async onInit Promise from defineModule register(ctx)', async () => {
      let resolved = false;
      const modFactory = defineModule({
        name: 'async-mod',
        onInit: async () => {
          await new Promise((r) => setTimeout(r, 10));
          resolved = true;
        },
      });
      const plugin = modFactory();
      const ret = plugin.register({});
      expect(ret && typeof ret.then === 'function').toBe(true);
      await ret;
      expect(resolved).toBe(true);
    });
  });
});
