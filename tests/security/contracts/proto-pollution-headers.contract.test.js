/**
 * SEC-CONTRACT-8: Fragment Origin vs Host Verification & X-Request-Id Validation
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { createApp } from '../../../src/server';
import { createFragmentRefreshHandler } from '../../../core/client/server-fragments';

const PAGES_DIR = path.join(__dirname, '../../fixtures/route-order/pages');
const VIEWS_DIR = path.join(__dirname, '../../fixtures/route-order/views');

describe.sequential('SEC-CONTRACT-8: Fragment Origin Check & X-Request-Id Bounds', () => {
  describe('POST /__webspresso/fragments Origin vs Host Verification', () => {
    function createFragmentApp() {
      const app = express();
      app.use(express.json());
      const rateLimit = require('express-rate-limit');
      app.use(rateLimit({ windowMs: 60000, max: 100 }));
      const handler = createFragmentRefreshHandler({
        getPageEntries: () => [],
        nunjucksEnv: { renderString: () => '' },
        buildFsy: () => ({}),
        buildContext: () => ({}),
      });
      app.post('/__webspresso/fragments', handler);
      app.use((err, _req, res, _next) => {
        res.status(err.statusCode || err.status || 500).json({ error: err.message });
      });
      return app;
    }

    it('rejects cross-origin POST /__webspresso/fragments with 403 Forbidden', async () => {
      const app = createFragmentApp();

      const res = await request(app)
        .post('/__webspresso/fragments')
        .set('Host', 'app.example.com')
        .set('Origin', 'https://evil.attacker.com')
        .send({ pagePath: '/', fragments: [{ name: 'cart', instanceId: 'cart:1' }] })
        .expect(403);

      expect(res.body.error).toMatch(/cross-origin/i);
    });

    it('rejects malformed or null Origin header on POST /__webspresso/fragments with 403', async () => {
      const app = createFragmentApp();

      await request(app)
        .post('/__webspresso/fragments')
        .set('Host', 'app.example.com')
        .set('Origin', 'null')
        .send({ pagePath: '/', fragments: [{ name: 'cart', instanceId: 'cart:1' }] })
        .expect(403);
    });

    it('allows proxy-compatible same-host Origin (https Origin matching Host header)', async () => {
      const app = createFragmentApp();

      // Same host passes Origin check (proceeds to page lookup -> 404 since getPageEntries is empty, NOT 403)
      const res = await request(app)
        .post('/__webspresso/fragments')
        .set('Host', 'app.example.com:8443')
        .set('Origin', 'https://app.example.com:8443')
        .send({ pagePath: '/', fragments: [{ name: 'cart', instanceId: 'cart:1' }] });

      expect(res.status).not.toBe(403);
    });
  });

  describe('X-Request-Id Validation & Length Bounding', () => {
    it('reflects valid bounded X-Request-Id headers', async () => {
      const { app } = createApp({
        pagesDir: PAGES_DIR,
        viewsDir: VIEWS_DIR,
        setupRoutes: (expressApp) => {
          expressApp.get('/ping', (req, res) => res.json({ id: req.id }));
        },
      });

      const validId = 'req_trace-2026.01-abc123';
      const res = await request(app)
        .get('/ping')
        .set('X-Request-Id', validId)
        .expect(200);

      expect(res.headers['x-request-id']).toBe(validId);
      expect(res.body.id).toBe(validId);
    });

    it('replaces invalid, overly long, or injection-attempt X-Request-Id with a fresh UUID', async () => {
      const { app } = createApp({
        pagesDir: PAGES_DIR,
        viewsDir: VIEWS_DIR,
        setupRoutes: (expressApp) => {
          expressApp.get('/ping', (req, res) => res.json({ id: req.id }));
        },
      });

      const invalidPayloads = [
        'a'.repeat(129),
        'bad id with spaces',
        '<script>alert(1)</script>',
        'id;X-Injected:1',
      ];

      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

      for (const bad of invalidPayloads) {
        const res = await request(app)
          .get('/ping')
          .set('X-Request-Id', bad)
          .expect(200);

        expect(res.headers['x-request-id']).not.toBe(bad);
        expect(res.headers['x-request-id']).toMatch(uuidRe);
        expect(res.body.id).toBe(res.headers['x-request-id']);
      }
    });
  });
});
