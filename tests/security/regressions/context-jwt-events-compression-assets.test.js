import { describe, it, expect, vi } from 'vitest';
import EventEmitter from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { runWithContext, useAuth, useUser } from '../../../core/context/request.js';
import { authenticateRequest } from '../../../core/auth/authenticate.js';
import { createAuthMiddleware } from '../../../core/auth/middleware.js';
import { AuthManager } from '../../../core/auth/manager.js';
import { formatMagicLinkHtml } from '../../../core/auth/magic-link.js';
import { EventDispatcher } from '../../../core/events/dispatcher.js';
import { createCompressionMiddleware } from '../../../core/compression/middleware.js';
import { createContentCache } from '../../../core/content/cache.js';
import { detectCountry } from '../../../plugins/site-analytics/geo.js';
import { recaptchaV3ExecuteScript } from '../../../plugins/recaptcha/helpers.js';
import { AssetManager } from '../../../src/helpers.js';
import { formatEnvFile } from '../../../bin/commands/secrets-pull.js';

describe('Wave-4 Audit Security, Reliability & CLI Regression Suite', () => {
  describe('1. Ambient Context useUser() / useAuth() Guest Guard', () => {
    it('returns null for unauthenticated guests even when req.auth.user is a method', () => {
      const req = {
        user: null,
        auth: {
          user() { return req.user || null; },
          check() { return Boolean(req.user); },
          login() {},
          logout() {},
        },
      };
      runWithContext({ req, auth: req.auth, user: req.user }, () => {
        expect(useAuth()).toBeNull();
        expect(useUser()).toBeNull();
      });

      req.user = { id: 7, email: 'a@b.com' };
      runWithContext({ req, auth: req.auth, user: req.user }, () => {
        expect(useUser()).toEqual({ id: 7, email: 'a@b.com' });
      });
    });
  });

  describe('2. Deleted User JWT Rejection & Refresh Token TOCTOU Prevention', () => {
    it('does not fall back to raw JWT payload when user store returns null for deleted user', async () => {
      const authManager = {
        db: {}, // user store configured
        config: { session: { secret: 'test-session-secret-32-chars-long!' } },
        verifyJwt: () => ({ id: 42, email: 'deleted@example.com', role: 'admin' }),
        findUserById: vi.fn().mockResolvedValue(null),
        createRequestAuth: () => ({ user: () => null }),
        getSessionConfig: () => ({ secret: 'test-session-secret-32-chars-long!' }),
      };

      const req = { headers: { authorization: 'Bearer fake.jwt.token' } };
      await authenticateRequest(req, {}, authManager);
      expect(req.user).toBeNull();

      const { requireJwt } = createAuthMiddleware(authManager);
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
      };
      const next = vi.fn();
      await requireJwt()(req, res, next);
      expect(res.statusCode).toBe(401);
      expect(next).not.toHaveBeenCalled();
    });

    it('prevents concurrent TOCTOU replay in refreshAccessToken()', async () => {
      const manager = new AuthManager({
        jwt: { secret: 'wave4-secret-key-for-refresh-testing-32!' },
        session: { secret: 'wave4-session-secret-key-for-testing-32!' },
        findUserById: vi.fn(async (id) => {
          await new Promise((r) => setTimeout(r, 15));
          return { id, email: 'u@example.com', role: 'user' };
        }),
        findUserByCredentials: vi.fn().mockResolvedValue(null),
      });

      const refreshToken = manager.generateRefreshToken({ id: 5, email: 'u@example.com' });
      const results = await Promise.allSettled([
        manager.refreshAccessToken(refreshToken),
        manager.refreshAccessToken(refreshToken),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
    });

    it('escapes HTML injection in formatMagicLinkHtml', () => {
      const html = formatMagicLinkHtml({
        name: '<img src=x onerror=alert(1)>',
        magicLinkUrl: 'https://example.com/verify?t=1" onclick="alert(1)',
      });
      expect(html).not.toContain('<img src=x');
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(html).not.toContain('onclick="alert(1)');
    });
  });

  describe('3. EventDispatcher No Infinite Recursion on onAny/* Throw', () => {
    it('does not stack overflow when an onAny or wildcard * listener throws', () => {
      const logger = { error: vi.fn() };
      const dispatcher = new EventDispatcher({ logger });
      dispatcher.onAny(() => {
        throw new Error('boom-any');
      });
      dispatcher.on('*', () => {
        throw new Error('boom-wildcard');
      });
      expect(() => dispatcher.emit('order.created', { id: 1 })).not.toThrow();
      expect(logger.error).toHaveBeenCalled();
    });
  });

  describe('4. Compression Middleware Overloaded write/end Callback Args', () => {
    it('handles res.end(cb) and res.write(chunk, cb) without TypeError', () => {
      const mw = createCompressionMiddleware({ threshold: 1024 });
      const req = { headers: { 'accept-encoding': 'gzip' } };
      const res = new EventEmitter();
      res.statusCode = 200;
      const headers = {};
      res.getHeader = (k) => headers[k.toLowerCase()];
      res.setHeader = (k, v) => { headers[k.toLowerCase()] = v; };
      res.removeHeader = (k) => { delete headers[k.toLowerCase()]; };
      res.write = vi.fn(() => true);
      res.end = vi.fn((cb) => { if (typeof cb === 'function') cb(); });

      mw(req, res, () => {});

      const writeCb = vi.fn();
      const endCb = vi.fn();
      expect(() => res.write('hello', writeCb)).not.toThrow();
      expect(() => res.end(endCb)).not.toThrow();
      expect(writeCb).toHaveBeenCalledTimes(1);
      expect(endCb).toHaveBeenCalledTimes(1);
    });
  });

  describe('5. Content Cache Cap, Site-Analytics Geo & Recaptcha Script Breakout', () => {
    it('enforces maxEntries cap in createContentCache()', () => {
      const cache = createContentCache(null, 3);
      cache.set('a', 1);
      cache.set('b', 2);
      cache.set('c', 3);
      cache.set('d', 4);
      expect(cache.get('a')).toBeUndefined();
      expect(cache.get('d')).toBe(4);
    });

    it('rejects malformed >2-char X-Country headers in detectCountry()', () => {
      expect(detectCountry({ headers: { 'x-country': 'TR' } })).toBe('TR');
      expect(detectCountry({ headers: { 'x-country': 'INVALID_COUNTRY' } })).toBeNull();
      expect(detectCountry({ headers: { 'cf-ipcountry': '123' } })).toBeNull();
    });

    it('prevents </script> breakout in recaptchaV3ExecuteScript()', () => {
      const out = recaptchaV3ExecuteScript({
        siteKey: 'key',
        action: 'login</script><script>alert(1)</script>',
        inputId: 'tok</script>',
      });
      expect(out).not.toContain('</script><script>alert(1)');
      expect(out).toContain('\\u003c/script\\u003e');
    });
  });

  describe('6. AssetManager CDN Protocol & secrets:pull Env Key Validation', () => {
    it('preserves https:// protocol in AssetManager.resolve() for Vite/esbuild manifests', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-asset-'));
      try {
        const manifestPath = path.join(tmpDir, 'manifest.json');
        fs.writeFileSync(
          manifestPath,
          JSON.stringify({ 'app.js': { file: 'assets/app-123.js' } }),
          'utf8'
        );
        const manager = new AssetManager({
          manifestPath,
          prefix: 'https://cdn.example.com/',
        });
        expect(manager.resolve('app.js')).toBe('https://cdn.example.com/assets/app-123.js');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('skips invalid env keys and escapes CR in formatEnvFile()', () => {
      const out = formatEnvFile({
        VALID_KEY: 'hello\r\nworld',
        'BAD\nINJECTED=1': 'evil',
      });
      expect(out).toContain('VALID_KEY="hello\\r\\nworld"');
      expect(out).not.toContain('INJECTED=1');
    });
  });
});
