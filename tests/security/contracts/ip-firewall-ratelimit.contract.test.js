/**
 * SEC-CONTRACT-2: Client IP Extraction & Anti-Spoofing (Firewall / Rate-Limit / Server)
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../../../src/server';
import { getClientIp } from '../../../core/utils/ip';
import { extractClientIp, RateLimiter } from '../../../core/rate-limit';
import { securityPlugin } from '../../../plugins/security';

const PAGES_DIR = path.join(__dirname, '../../fixtures/route-order/pages');
const VIEWS_DIR = path.join(__dirname, '../../fixtures/route-order/views');

describe.sequential('SEC-CONTRACT-2: Client IP Anti-Spoofing & Trust Proxy Contract', () => {
  describe('Server default trustProxy (fail-closed)', () => {
    it('defaults trustProxy to false in createApp() so spoofed X-Forwarded-For is ignored', async () => {
      const { app } = createApp({
        pagesDir: PAGES_DIR,
        viewsDir: VIEWS_DIR,
        setupRoutes: (expressApp) => {
          expressApp.get('/whoami', (req, res) => {
            res.json({
              reqIp: req.ip,
              clientIp: getClientIp(req),
              rateLimitIp: extractClientIp(req),
              protocol: req.protocol,
            });
          });
        },
      });

      const res = await request(app)
        .get('/whoami')
        .set('X-Forwarded-For', '203.0.113.200')
        .set('X-Real-IP', '198.51.100.77')
        .set('CF-Connecting-IP', '198.51.100.88')
        .set('X-Forwarded-Proto', 'https')
        .expect(200);

      expect(res.body.reqIp).not.toBe('203.0.113.200');
      expect(res.body.clientIp).not.toBe('203.0.113.200');
      expect(res.body.clientIp).not.toBe('198.51.100.77');
      expect(res.body.rateLimitIp).not.toBe('203.0.113.200');
      expect(res.body.rateLimitIp).not.toBe('198.51.100.88');
      expect(res.body.protocol).toBe('http');
    });

    it('uses right-to-left hop counting when trustProxy is 1 so leftmost spoofed XFF is ignored', async () => {
      const { app } = createApp({
        pagesDir: PAGES_DIR,
        viewsDir: VIEWS_DIR,
        trustProxy: 1,
        setupRoutes: (expressApp) => {
          expressApp.get('/whoami', (req, res) => {
            res.json({
              reqIp: req.ip,
              clientIp: getClientIp(req),
              rateLimitIp: extractClientIp(req),
            });
          });
        },
      });

      // Client spoofs "1.2.3.4", reverse proxy appends real client "203.0.113.50"
      const res = await request(app)
        .get('/whoami')
        .set('X-Forwarded-For', '1.2.3.4, 203.0.113.50')
        .expect(200);

      expect(res.body.reqIp).toBe('203.0.113.50');
      expect(res.body.clientIp).toBe('203.0.113.50');
      expect(res.body.rateLimitIp).toBe('203.0.113.50');
    });
  });

  describe('getClientIp() & extractClientIp() hop counting and untrusted proxy rules', () => {
    it('ignores X-Forwarded-For and X-Real-IP when options.trustProxy is false', () => {
      const req = {
        headers: {
          'x-forwarded-for': '203.0.113.1, 198.51.100.2',
          'x-real-ip': '203.0.113.9',
          'cf-connecting-ip': '203.0.113.10',
        },
        socket: { remoteAddress: '::ffff:10.20.30.40' },
      };

      expect(getClientIp(req, { trustProxy: false })).toBe('::ffff:10.20.30.40');
      expect(extractClientIp(req, { trustProxy: false })).toBe('10.20.30.40');
    });

    it('respects numeric hop count right-to-left in both getClientIp() and extractClientIp()', () => {
      const req = {
        headers: {
          'x-forwarded-for': '1.1.1.1, 203.0.113.50, 10.0.0.2',
        },
        socket: { remoteAddress: '10.0.0.1' },
      };

      // 1 trusted hop -> rightmost entry
      expect(getClientIp(req, { trustProxy: 1 })).toBe('10.0.0.2');
      expect(extractClientIp(req, { trustProxy: 1 })).toBe('10.0.0.2');

      // 2 trusted hops -> 2nd from right (real client behind 2 proxies; leftmost spoofed 1.1.1.1 ignored)
      expect(getClientIp(req, { trustProxy: 2 })).toBe('203.0.113.50');
      expect(extractClientIp(req, { trustProxy: 2 })).toBe('203.0.113.50');
    });

    it('ignores X-Forwarded-For when req.app.get("trust proxy") is false', () => {
      const req = {
        app: { get: (k) => (k === 'trust proxy' ? false : undefined) },
        headers: {
          'x-forwarded-for': '203.0.113.99',
          'cf-connecting-ip': '203.0.113.88',
        },
        socket: { remoteAddress: '192.0.2.15' },
      };

      expect(getClientIp(req)).toBe('192.0.2.15');
      expect(extractClientIp(req)).toBe('192.0.2.15');
    });

    it('defers to Express req.ip when trust proxy is a CIDR/loopback subnet string', () => {
      const req = {
        app: { get: (k) => (k === 'trust proxy' ? 'loopback' : undefined) },
        headers: { 'x-forwarded-for': '1.2.3.4' },
        ip: '198.51.100.44', // Express proxy-addr rejected non-loopback peer
        socket: { remoteAddress: '198.51.100.44' },
      };

      expect(getClientIp(req)).toBe('198.51.100.44');
      expect(extractClientIp(req)).toBe('198.51.100.44');
    });
  });

  describe('RateLimiter & Security Firewall Anti-Spoofing Integration', () => {
    it('prevents bypassing RateLimiter via rotating X-Forwarded-For headers when proxy is untrusted', async () => {
      const limiter = new RateLimiter({ limit: 2, windowMs: 60000, trustProxy: false });
      const { app } = createApp({
        pagesDir: PAGES_DIR,
        viewsDir: VIEWS_DIR,
        trustProxy: false,
        setupRoutes: (expressApp) => {
          expressApp.get('/limited', limiter.middleware, (req, res) => {
            res.json({ ok: true });
          });
        },
      });

      await request(app).get('/limited').set('X-Forwarded-For', '198.51.100.1').expect(200);
      await request(app).get('/limited').set('X-Forwarded-For', '198.51.100.2').expect(200);
      // 3rd request from same peer with a newly spoofed XFF MUST be rate-limited (429)
      await request(app).get('/limited').set('X-Forwarded-For', '198.51.100.3').expect(429);

      limiter.store.destroy();
    });

    it('prevents bypassing Security Firewall blacklist via spoofed X-Forwarded-For headers', async () => {
      const { app } = createApp({
        pagesDir: PAGES_DIR,
        viewsDir: VIEWS_DIR,
        trustProxy: false,
        plugins: [
          securityPlugin({
            firewall: {
              blacklist: ['127.0.0.1'],
            },
            headers: false,
            waf: false,
            honeypot: false,
            bruteForce: false,
            adminPanel: false,
          }),
        ],
        setupRoutes: (expressApp) => {
          expressApp.get('/protected', (req, res) => res.json({ ok: true }));
        },
      });

      // Localhost is blacklisted; spoofing X-Forwarded-For to a public IP must NOT bypass the firewall
      await request(app)
        .get('/protected')
        .set('X-Forwarded-For', '203.0.113.10')
        .set('CF-Connecting-IP', '203.0.113.11')
        .expect(403);
    });
  });
});
