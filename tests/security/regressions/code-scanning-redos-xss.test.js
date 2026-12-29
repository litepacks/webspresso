/**
 * Code Scanning & CodeQL Security Hardening Tests
 *
 * Verifies fixes for:
 * - Polynomial ReDoS in controller path derivation (Alerts #161 - #167)
 * - Trailing slash trimming ReDoS (Alerts #168, #169)
 * - Mini-dom HTML parser ReDoS & malformed tag resilience (Alert #170)
 * - Script tag filtering in offline-vendor test (Alert #160)
 * - DOM XSS prevention in form redirect handlers (Alerts #171, #172)
 * - Rate limiting on internal fragment endpoints (Alerts #173 - #176)
 * - Safe request body defaulting and CSRF separation (Alert #177)
 * - Polynomial ReDoS in client-gen pathToSegments (Alert #183)
 * - Polynomial ReDoS in ORM Postgres constraint error extraction (Alert #184)
 * - Polynomial ReDoS in ORM QueryBuilder withCount alias parsing (Alert #185)
 * - Polynomial ReDoS in AssetManager prefix trailing slash trimming (Alert #186)
 * - CORS credential leak prevention when origin: true / '*' with credentials: true (Alert #187)
 * - Scrypt KDF key derivation for OAuth encrypted state tokens (Alerts #188, #189)
 * - Complete URL scheme blocking (javascript:, vbscript:, data:) in Datastar bindings (Alert #190)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { deriveControllerNameFromPath } from '../../../core/client/controller';
import { isSafeRedirectUrl, createFormHandle } from '../../../core/client/forms';
import { createDatastarAdapter } from '../../../core/client/adapter/datastar';
import { createSignedState, verifySignedState, OAuthError } from '../../../core/auth/oauth';
import corsPlugin from '../../../plugins/cors';
import { AssetManager } from '../../../src/helpers';
import { normalizeDbError } from '../../../core/orm/errors';
import { QueryBuilder } from '../../../core/orm/query-builder';
import { pathToSegments } from '../../../src/dev/client-gen';
import { createMiniDomEnvironment } from '../../utils/mini-dom';

describe('Code Scanning Security Hardening', () => {
  describe('deriveControllerNameFromPath (ReDoS & Path Parsing)', () => {
    it('derives controller names correctly for standard paths', () => {
      expect(deriveControllerNameFromPath('pages/index.client.js')).toBe('index');
      expect(deriveControllerNameFromPath('pages/settings/profile.client.ts')).toBe('settings--profile');
      expect(deriveControllerNameFromPath('views/components/dropdown.client.ts')).toBe('dropdown');
      expect(deriveControllerNameFromPath('views/modals/confirm-dialog.client.js')).toBe('confirm-dialog');
    });

    it('handles deep paths and src prefixes', () => {
      expect(deriveControllerNameFromPath('/repo/src/views/components/forms/color-picker.client.tsx')).toBe('forms--color-picker');
      expect(deriveControllerNameFromPath('src/pages/dashboard/analytics.client.js')).toBe('dashboard--analytics');
      expect(deriveControllerNameFromPath('pages/todos/[id].client.ts')).toBe('todos--id');
    });

    it('does not choke or hang on pathological ReDoS attack inputs', () => {
      const maliciousPrefix = 'src/'.repeat(500) + 'views/components/' + 'a/'.repeat(500) + 'widget.client.js';
      const start = Date.now();
      const result = deriveControllerNameFromPath(maliciousPrefix);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(100); // Must resolve in < 100ms with linear O(N) execution
      expect(result).toContain('widget');
    });

    it('returns empty string for invalid or non-string paths', () => {
      expect(deriveControllerNameFromPath(null)).toBe('');
      expect(deriveControllerNameFromPath(undefined)).toBe('');
      expect(deriveControllerNameFromPath(123)).toBe('');
    });
  });

  describe('Mini-DOM HTML Parsing & ReDoS Resistance', () => {
    it('parses nested tags, attributes, and text correctly', () => {
      const dom = createMiniDomEnvironment(`
        <div id="wrapper" class="container">
          <!-- Sample comment -->
          <h1>Title</h1>
          <input type="text" name="query" value="search>term" />
          <button data-action="submit">Click</button>
        </div>
      `);

      const wrapper = dom.document.getElementById('wrapper');
      expect(wrapper).not.toBeNull();
      expect(wrapper.getAttribute('class')).toBe('container');
      const input = wrapper.querySelector('input');
      expect(input.getAttribute('value')).toBe('search>term');
      const button = wrapper.querySelector('button');
      expect(button.textContent).toBe('Click');
    });

    it('safely handles pathological repeated open tags without polynomial backtracking', () => {
      const pathological = '<div '.repeat(1000) + 'test="123"';
      const start = Date.now();
      const dom = createMiniDomEnvironment(pathological);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(150);
      expect(dom.document.body).toBeDefined();
    });

    it('parses self-closing tags and ignores doctype', () => {
      const html = '<!DOCTYPE html><html><body><img src="test.png"/><hr/></body></html>';
      const dom = createMiniDomEnvironment(html);
      expect(dom.document.querySelector('img')).not.toBeNull();
      expect(dom.document.querySelector('hr')).not.toBeNull();
    });
  });

  describe('DOM XSS Prevention in Form Submits', () => {
    let originalWindow;
    beforeEach(() => {
      originalWindow = globalThis.window;
    });
    afterEach(() => {
      globalThis.window = originalWindow;
    });

    it('isSafeRedirectUrl validates URL protocols strictly', () => {
      expect(isSafeRedirectUrl('/dashboard')).toBe(true);
      expect(isSafeRedirectUrl('/todos?filter=active#section')).toBe(true);
      expect(isSafeRedirectUrl('https://example.com/checkout')).toBe(true);
      expect(isSafeRedirectUrl('http://localhost:3000/done')).toBe(true);

      expect(isSafeRedirectUrl('javascript:alert(1)')).toBe(false);
      expect(isSafeRedirectUrl('javascript://alert(1)')).toBe(false);
      expect(isSafeRedirectUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
      expect(isSafeRedirectUrl('vbscript:msgbox(1)')).toBe(false);
      expect(isSafeRedirectUrl('//attacker.com/evil')).toBe(false);
      expect(isSafeRedirectUrl('/\\attacker.com')).toBe(false);
      expect(isSafeRedirectUrl('\\\\attacker.com')).toBe(false);
      expect(isSafeRedirectUrl('')).toBe(false);
      expect(isSafeRedirectUrl(null)).toBe(false);
    });

    it('blocks dangerous protocol redirection in createFormHandle submission', async () => {
      const dom = createMiniDomEnvironment(`
        <form id="xss-form" data-w-redirect="javascript:alert(document.cookie)">
          <input name="field" value="val" />
          <button type="submit">Submit</button>
        </form>
      `);

      let navigatedTo = null;
      dom.window.location = {
        pathname: '/test',
        href: 'http://localhost:3000/test',
        assign: (url) => { navigatedTo = url; },
      };
      globalThis.window = dom.window;

      const formEl = dom.document.getElementById('xss-form');
      const form = createFormHandle(formEl, {
        api: {
          request: async () => ({ success: true }),
        },
      });

      await form.submit();
      // Must NOT have assigned the javascript: URL
      expect(navigatedTo).toBeNull();
    });

    it('allows safe relative URLs in createFormHandle submission', async () => {
      const dom = createMiniDomEnvironment(`
        <form id="safe-form" data-w-redirect="/dashboard?success=true">
          <input name="field" value="val" />
          <button type="submit">Submit</button>
        </form>
      `);

      let navigatedTo = null;
      dom.window.location = {
        pathname: '/test',
        href: 'http://localhost:3000/test',
        assign: (url) => { navigatedTo = url; },
      };
      globalThis.window = dom.window;

      const formEl = dom.document.getElementById('safe-form');
      const form = createFormHandle(formEl, {
        api: {
          request: async () => ({ success: true }),
        },
      });

      await form.submit();
      expect(navigatedTo).toBe('/dashboard?success=true');
    });
  });

  describe('Fragment Rate Limiting Protection', () => {
    it('rate limiting middleware is mounted on fragment refresh endpoints', async () => {
      const { mountDiscoveredRoutes } = await import('../../../src/routing/mount-discovered-routes');
      const mockApp = {
        getCalls: [],
        postCalls: [],
        get(path, ...handlers) { this.getCalls.push({ path, handlers }); },
        post(path, ...handlers) { this.postCalls.push({ path, handlers }); },
      };

      mountDiscoveredRoutes(mockApp, { routes: [] }, { nunjucks: {} });

      const fragmentGet = mockApp.getCalls.find(c => c.path === '/__webspresso/fragments');
      const fragmentPost = mockApp.postCalls.find(c => c.path === '/__webspresso/fragments');

      expect(fragmentGet).toBeDefined();
      expect(fragmentPost).toBeDefined();
      // Should have rate limiter middleware before handler
      expect(fragmentGet.handlers.length).toBe(2);
      expect(fragmentPost.handlers.length).toBe(2);
      expect(typeof fragmentGet.handlers[0]).toBe('function');
      expect(typeof fragmentPost.handlers[0]).toBe('function');
    });
  });

  describe('ORM & Client-Gen ReDoS Resistance (Alerts #183 - #185)', () => {
    it('pathToSegments handles pathological repeated slashes in linear time (Alert #183)', () => {
      expect(pathToSegments('/api/notes/:id/')).toEqual(['api', 'notes', ':id']);
      expect(pathToSegments('///api///notes///')).toEqual(['api', 'notes']);

      const malicious = '/'.repeat(50000) + 'api/' + '/'.repeat(50000);
      const start = Date.now();
      const result = pathToSegments(malicious);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(100);
      expect(result).toEqual(['api']);
    });

    it('normalizeDbError extracts Postgres constraint column in linear time (Alert #184)', () => {
      const pgErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
        detail: 'Key (email)=(a@b.com) already exists.',
      });
      const normalized = normalizeDbError(pgErr, 'User');
      expect(normalized.column).toBe('email');

      const multiKeyErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
        detail: 'Key (ignored) prefix Key (username)=(alice) already exists.',
      });
      expect(normalizeDbError(multiKeyErr, 'User').column).toBe('username');

      const maliciousErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
        detail: 'Key (' + 'Key (('.repeat(10000),
      });
      const start = Date.now();
      const res = normalizeDbError(maliciousErr, 'User');
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(100);
      expect(res.column).toBeNull();
    });

    it('QueryBuilder.withCount parses aliases in linear time (Alert #185)', () => {
      const qb = new QueryBuilder(null, { name: 'User', table: 'users', relations: {} });
      qb.withCount('posts', 'comments as commentCount', 'likes   AS   total_likes');
      expect(qb.state.withCounts).toEqual([
        { relation: 'posts', alias: 'posts_count' },
        { relation: 'comments', alias: 'commentCount' },
        { relation: 'likes', alias: 'total_likes' },
      ]);

      const malicious = 'a' + ' '.repeat(50000) + 'b';
      const start = Date.now();
      qb.withCount(malicious);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(100);
    });
  });

  describe('CodeQL Alerts #186 - #190 Security Hardening', () => {
    it('AssetManager.resolve trims trailing slashes on prefix in linear time (Alert #186)', () => {
      const am = new AssetManager({ prefix: 'https://cdn.example.com///' });
      am.manifest = { 'app.js': { file: 'assets/app-123.js' } };
      expect(am.resolve('app.js')).toBe('https://cdn.example.com/assets/app-123.js');

      const pathologicalPrefix = '/'.repeat(50000) + 'a';
      const amAttack = new AssetManager({ prefix: pathologicalPrefix });
      amAttack.manifest = { 'app.js': { file: 'assets/app-123.js' } };

      const start = Date.now();
      const resolved = amAttack.resolve('app.js');
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(100);
      expect(resolved).toBe(pathologicalPrefix + '/assets/app-123.js');
    });

    it('CORS middleware never reflects arbitrary origins or * with credentials: true (Alert #187)', async () => {
      const appTrue = express();
      appTrue.use(corsPlugin.createCorsMiddleware({ origin: true, credentials: true }));
      appTrue.get('/secret', (_req, res) => res.json({ ok: true }));

      const resTrue = await request(appTrue).get('/secret').set('Origin', 'https://evil.example');
      expect(resTrue.headers['access-control-allow-origin']).toBeUndefined();
      expect(resTrue.headers['access-control-allow-credentials']).toBeUndefined();

      const appWild = express();
      appWild.use(corsPlugin.createCorsMiddleware({ origin: '*', credentials: true }));
      appWild.get('/secret', (_req, res) => res.json({ ok: true }));

      const resWild = await request(appWild).get('/secret').set('Origin', 'https://evil.example');
      expect(resWild.headers['access-control-allow-origin']).toBeUndefined();
      expect(resWild.headers['access-control-allow-credentials']).toBeUndefined();

      const appAllowlist = express();
      appAllowlist.use(corsPlugin.createCorsMiddleware({ origin: ['https://trusted.example'], credentials: true }));
      appAllowlist.get('/secret', (_req, res) => res.json({ ok: true }));

      const resAllowed = await request(appAllowlist).get('/secret').set('Origin', 'https://trusted.example');
      expect(resAllowed.headers['access-control-allow-origin']).toBe('https://trusted.example');
      expect(resAllowed.headers['access-control-allow-credentials']).toBe('true');
    });

    it('OAuth state encryption derives AES-256-GCM key via scrypt KDF and verifies round-trip (Alerts #188, #189)', () => {
      const secret = 'super-strong-oauth-secret-key-for-kdf-testing-12345';
      const token = createSignedState({ provider: 'github', codeVerifier: 'pkce-verifier-xyz' }, secret);

      expect(token.startsWith('v1.')).toBe(true);
      expect(token.split('.')).toHaveLength(4);
      // Plaintext codeVerifier must never appear in the encrypted state token
      expect(token).not.toContain('pkce-verifier-xyz');

      const decoded = verifySignedState(token, secret);
      expect(decoded.provider).toBe('github');
      expect(decoded.codeVerifier).toBe('pkce-verifier-xyz');

      expect(() => verifySignedState(token, 'wrong-secret-key-99999')).toThrow(OAuthError);
    });

    it('Datastar URL attribute binding blocks all data:, javascript:, and vbscript: schemes (Alert #190)', () => {
      const domEnv = createMiniDomEnvironment();
      const doc = domEnv.document;
      const root = doc.createElement('div');

      const cases = [
        ['aDataPlain', 'a', 'href', 'data:text/plain;base64,SGVsbG8='],
        ['aDataHtml', 'a', 'href', '  DaTa:text/html,<script>alert(1)</script>'],
        ['aDataGeneric', 'a', 'href', 'data:;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='],
        ['aJsCtrl', 'a', 'href', '\t\n JaVaScRiPt:alert(1)'],
        ['aVbs', 'a', 'href', 'vbscript:msgbox(1)'],
        ['aSafeHttps', 'a', 'href', 'https://webspresso.dev/docs'],
        ['aSafeRel', 'a', 'href', '/dashboard?tab=security'],
      ];

      const initialState = {};
      const elements = {};
      for (const [key, tag, attr, value] of cases) {
        initialState[key] = value;
        const el = doc.createElement(tag);
        el.setAttribute(`data-w-attr:${attr}`, key);
        root.appendChild(el);
        elements[key] = el;
      }
      doc.body.appendChild(root);

      const adapter = createDatastarAdapter();
      const { state } = adapter.createIsolatedControllerState('codeql:190', initialState);
      const cleanup = adapter.bindControllerDom({
        instanceId: 'codeql:190',
        rootEl: root,
        state,
        isConnected: () => true,
        invokeAction: () => {},
      });

      expect(elements.aDataPlain.getAttribute('href')).toBeNull();
      expect(elements.aDataHtml.getAttribute('href')).toBeNull();
      expect(elements.aDataGeneric.getAttribute('href')).toBeNull();
      expect(elements.aJsCtrl.getAttribute('href')).toBeNull();
      expect(elements.aVbs.getAttribute('href')).toBeNull();
      expect(elements.aSafeHttps.getAttribute('href')).toBe('https://webspresso.dev/docs');
      expect(elements.aSafeRel.getAttribute('href')).toBe('/dashboard?tab=security');

      if (typeof cleanup === 'function') cleanup();
    });
  });
});
