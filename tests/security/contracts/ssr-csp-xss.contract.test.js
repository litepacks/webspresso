/**
 * SEC-CONTRACT-3: Strict Public CSP (script-src 'self'), Content Plugin CSP & CSRF Cookie XSS
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { createSecurityHeadersMiddleware, DEFAULT_CSP } from '../../../plugins/security/headers';
import contentPlugin from '../../../plugins/content';
import csrfPlugin from '../../../plugins/csrf';

describe('SEC-CONTRACT-3: Public CSP Hardening & CSRF Cookie XSS Prevention', () => {
  describe('Strict Public CSP Defaults', () => {
    it("enforces script-src 'self' without 'unsafe-inline' or 'unsafe-eval' in DEFAULT_CSP", async () => {
      expect(DEFAULT_CSP['script-src']).toEqual(["'self'"]);
      expect(DEFAULT_CSP['script-src']).not.toContain("'unsafe-inline'");
      expect(DEFAULT_CSP['script-src']).not.toContain("'unsafe-eval'");

      const app = express();
      app.use(createSecurityHeadersMiddleware());
      app.get('/', (_req, res) => res.send('<html><body>OK</body></html>'));

      const res = await request(app).get('/').expect(200);
      const csp = res.headers['content-security-policy'];
      expect(csp).toBeDefined();
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("'unsafe-eval'");
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    });

    it("contentPlugin does not globally downgrade script-src to 'unsafe-inline' or 'unsafe-eval'", () => {
      const mockDb = {
        knex: { schema: { hasTable: async () => true } },
        hasModel: () => true,
        registerModel: () => {},
        getRepository: () => ({}),
      };
      const plugin = contentPlugin({ db: mockDb });
      const scriptSrc = plugin.csp?.scriptSrc || [];
      expect(scriptSrc).not.toContain("'unsafe-inline'");
      expect(scriptSrc).not.toContain("'unsafe-eval'");
    });
  });

  describe('CSRF Cookie-Mode Token Validation & HTML Escaping', () => {
    it('regenerates invalid/XSS-payload _csrf cookies and safely escapes csrfInput()', async () => {
      const app = express();
      app.use(cookieParser());

      let csrfInputHelper = null;
      const plugin = csrfPlugin({ cookie: true });
      const ctx = {
        app,
        middlewares: {},
        addHelper: (name, fn) => {
          if (name === 'csrfInput') csrfInputHelper = fn;
        },
      };
      plugin.register(ctx);
      app.use(plugin.api.createMiddleware());

      app.get('/form', (req, res) => {
        res.json({
          token: req.csrfToken(),
          inputHtml: String(csrfInputHelper()),
        });
      });

      const xssCookie = '"><script>alert(1)</script>';
      const res = await request(app)
        .get('/form')
        .set('Cookie', [`_csrf=${encodeURIComponent(xssCookie)}`])
        .expect(200);

      // Must reject malicious cookie value and generate a clean hex token instead
      expect(res.body.token).not.toContain('<script>');
      expect(res.body.token).toMatch(/^[0-9a-f]{64}$/);
      expect(res.body.inputHtml).not.toContain('<script>');
      expect(res.body.inputHtml).toBe(`<input type="hidden" name="_csrf" value="${res.body.token}">`);
    });
  });
});
