/**
 * SEC-CONTRACT-1: Auth, Session, JWT, OAuth CSRF Nonce & Flash Cookie Hardening
 * @vitest-environment node
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import nunjucks from 'nunjucks';
import { oauthPlugin } from '../../../plugins/oauth';
import { verifySignedState } from '../../../core/auth/oauth';
import { createFlashMiddleware, decodeFlashCookie } from '../../../core/forms/flash';
import { signJwt, verifyJwt } from '../../../core/auth/jwt';

describe('SEC-CONTRACT-1: OAuth CSRF Nonce, JWT & Flash Cookie Hardening', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function setupOAuthApp(options = {}) {
    const app = express();
    app.use(cookieParser());
    app.use((req, res, next) => {
      req.auth = {
        user: null,
        login: vi.fn().mockResolvedValue(undefined),
        generateUserToken: vi.fn().mockReturnValue('mock-jwt'),
      };
      next();
    });

    const plugin = oauthPlugin({
      secret: 'sec-contract-1-oauth-secret-key-32-chars',
      providers: {
        google: {
          clientId: 'google-client-id',
          clientSecret: 'google-client-secret',
          redirectUri: 'http://localhost/auth/google/callback',
        },
      },
      ...options,
    });

    const ctx = {
      app,
      nunjucksEnv: nunjucks.configure({ autoescape: true }),
      middlewares: {},
      addHelper: vi.fn(),
      addRoute: (method, path, ...handlers) => app[method.toLowerCase()](path, ...handlers),
    };

    plugin.register(ctx);
    plugin.onRoutesReady(ctx);
    return { app, plugin };
  }

  function mockGoogleOAuthExchange() {
    global.fetch = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ access_token: 'fake-token', token_type: 'Bearer' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          sub: 'uid-123',
          email: 'victim@example.com',
          name: 'Victim User',
        }),
      });
  }

  describe('OAuth Browser-Bound CSRF Nonce (Fail-Closed)', () => {
    it('embeds _nonce in signed stateData and sets HttpOnly SameSite=Lax cookie on initiation', async () => {
      const { app } = setupOAuthApp();

      const res = await request(app).get('/auth/google?returnTo=/dashboard').expect(302);
      const location = new URL(res.headers.location);
      const state = location.searchParams.get('state');
      const payload = verifySignedState(state, 'sec-contract-1-oauth-secret-key-32-chars');

      expect(payload.data._nonce).toMatch(/^[0-9a-f]{32}$/);
      const cookies = res.headers['set-cookie'] || [];
      const nonceCookie = cookies.find((c) => c.startsWith('__ws_oauth_nonce='));
      expect(nonceCookie).toBeDefined();
      expect(nonceCookie).toContain(`__ws_oauth_nonce=${payload.data._nonce}`);
      expect(nonceCookie).toContain('HttpOnly');
      expect(nonceCookie).toContain('SameSite=Lax');
    });

    it('rejects callback with CSRF_MISMATCH when browser nonce cookie is missing (login-CSRF replay)', async () => {
      let capturedError = null;
      const { app } = setupOAuthApp({
        onError: ({ error, res }) => {
          capturedError = error;
          res.status(403).json({ code: error.code, message: error.message });
        },
      });

      // Attacker initiates OAuth to obtain a valid signed state carrying _nonce
      const initRes = await request(app).get('/auth/google').expect(302);
      const state = new URL(initRes.headers.location).searchParams.get('state');

      mockGoogleOAuthExchange();

      // Victim visits callback URL WITHOUT the attacker's __ws_oauth_nonce cookie
      const cbRes = await request(app)
        .get(`/auth/google/callback?code=attacker-code&state=${encodeURIComponent(state)}`)
        .expect(403);

      expect(cbRes.body.code).toBe('CSRF_MISMATCH');
      expect(capturedError?.code).toBe('CSRF_MISMATCH');
    });

    it('rejects callback with CSRF_MISMATCH when browser nonce cookie does not match stateData._nonce', async () => {
      const { app } = setupOAuthApp({
        onError: ({ error, res }) => {
          res.status(403).json({ code: error.code, message: error.message });
        },
      });

      const initRes = await request(app).get('/auth/google').expect(302);
      const state = new URL(initRes.headers.location).searchParams.get('state');

      mockGoogleOAuthExchange();

      const cbRes = await request(app)
        .get(`/auth/google/callback?code=valid-code&state=${encodeURIComponent(state)}`)
        .set('Cookie', ['__ws_oauth_nonce=00000000000000000000000000000000'])
        .expect(403);

      expect(cbRes.body.code).toBe('CSRF_MISMATCH');
    });

    it('accepts callback when __ws_oauth_nonce cookie matches stateData._nonce and clears the cookie', async () => {
      const { app } = setupOAuthApp();

      const initRes = await request(app).get('/auth/google?returnTo=/account').expect(302);
      const state = new URL(initRes.headers.location).searchParams.get('state');
      const cookies = initRes.headers['set-cookie'];

      mockGoogleOAuthExchange();

      const cbRes = await request(app)
        .get(`/auth/google/callback?code=valid-code&state=${encodeURIComponent(state)}`)
        .set('Cookie', cookies)
        .expect(302);

      expect(cbRes.headers.location).toBe('/account');
      const cleared = (cbRes.headers['set-cookie'] || []).find((c) => c.startsWith('__ws_oauth_nonce=;'));
      expect(cleared).toBeDefined();
    });

    it('rejects callback when browser carries an active nonce cookie but state lacks _nonce', async () => {
      const { app, plugin } = setupOAuthApp({
        onError: ({ error, res }) => {
          res.status(403).json({ code: error.code });
        },
      });

      const { state } = plugin.api.getAuthorizationUrl('google', { stateData: { returnTo: '/' } });
      mockGoogleOAuthExchange();

      const cbRes = await request(app)
        .get(`/auth/google/callback?code=valid-code&state=${encodeURIComponent(state)}`)
        .set('Cookie', ['__ws_oauth_nonce=abcdef1234567890abcdef1234567890'])
        .expect(403);

      expect(cbRes.body.code).toBe('CSRF_MISMATCH');
    });
  });

  describe('Flash Cookie Hardening (__ws_flash)', () => {
    it('sets Secure, HttpOnly, and SameSite=Lax flags on __ws_flash in production', async () => {
      process.env.NODE_ENV = 'production';

      const app = express();
      app.use(cookieParser('prod-flash-secret-32-chars-minimum'));
      app.use(createFlashMiddleware());

      app.post('/submit', (req, res) => {
        res.withFlash('notice', 'Saved').redirect('/done');
      });

      const res = await request(app).post('/submit').expect(302);
      const cookies = res.headers['set-cookie'] || [];
      const flashCookie = cookies.find((c) => c.startsWith('__ws_flash='));

      expect(flashCookie).toBeDefined();
      expect(flashCookie).toContain('HttpOnly');
      expect(flashCookie).toContain('SameSite=Lax');
      expect(flashCookie).toContain('Secure');
    });

    it('strips prototype-pollution keys (__proto__, constructor, prototype) when decoding flash JSON', () => {
      const maliciousPayload = '{"notice":"ok","__proto__":{"polluted":true},"constructor":{"prototype":{"evil":1}},"nested":{"prototype":{"bad":true},"safe":"yes"}}';
      const encoded = Buffer.from(maliciousPayload, 'utf8').toString('base64url');

      const decoded = decodeFlashCookie(encoded);

      expect(decoded).toBeDefined();
      expect(decoded.notice).toBe('ok');
      expect(decoded.nested.safe).toBe('yes');
      expect(Object.prototype.hasOwnProperty.call(decoded, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(decoded, 'constructor')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(decoded.nested, 'prototype')).toBe(false);
      expect(({}).polluted).toBeUndefined();
      expect(({}).evil).toBeUndefined();
      expect(({}).bad).toBeUndefined();
    });

    it('rejects non-object top-level JSON values in flash cookies', () => {
      const arrayEncoded = Buffer.from('[1,2,3]', 'utf8').toString('base64url');
      const primEncoded = Buffer.from('"hello"', 'utf8').toString('base64url');
      expect(decodeFlashCookie(arrayEncoded)).toBeNull();
      expect(decodeFlashCookie(primEncoded)).toBeNull();
    });
  });

  describe('JWT Contract Baseline', () => {
    it('rejects tampered or alg:none JWT tokens', () => {
      const secret = 'jwt-contract-test-secret-key-32-chars';
      const token = signJwt({ sub: '42', role: 'user' }, secret, { expiresIn: '5m' });
      const verified = verifyJwt(token, secret);
      expect(verified.sub).toBe('42');

      // Forged alg:none token
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(JSON.stringify({ sub: '1', role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
      expect(() => verifyJwt(`${header}.${body}.`, secret)).toThrow();
    });
  });
});
