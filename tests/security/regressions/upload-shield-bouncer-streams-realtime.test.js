'use strict';

import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { createApp } = require('../../../src/server');
const { uploadPlugin } = require('../../../plugins/upload');
const fileManagerCore = require('../../../plugins/file-manager/core');
const { compileMjml } = require('../../../plugins/email/render');
const { createBruteForceMiddleware } = require('../../../plugins/security/bruteforce');
const { matchIpOrCidr, FirewallManager } = require('../../../plugins/security/firewall');
const { FeatureFlagManager } = require('../../../core/flags/manager');
const { RedisRateLimitStore } = require('../../../core/rate-limit/stores/redis');
const { MemoryRateLimitStore } = require('../../../core/rate-limit/stores/memory');
const { MiniRedisClient } = require('../../../core/auth/redis-session');
const { PolicyManager } = require('../../../core/auth/policy');
const { Bouncer } = require('../../../core/auth/bouncer');
const { createOrmResources } = require('../../../plugins/mcp/providers/orm');
const { createApiTools } = require('../../../plugins/mcp/providers/api');
const { createCompressionMiddleware } = require('../../../core/compression/middleware');
const { createSseStream } = require('../../../core/sse/stream');
const { TextStreamController } = require('../../../core/stream/text-stream');
const { GcpSecretProvider } = require('../../../core/secrets/providers/gcp');
const { RealtimeError } = require('../../../core/realtime/errors');
const { createEventDispatcher } = require('../../../core/events/dispatcher');
const { CircuitBreaker } = require('../../../core/resilience/circuit-breaker');
const { LruCache } = require('../../../core/cache/lru');
const { CdnPurgeClient } = require('../../../core/cache/cdn');
const { extractSubscriptionFields } = require('../../../plugins/polar/src/user-resolver');
const { handlePolarWebhookEvent } = require('../../../plugins/polar/src/webhooks');

describe('Wave-7 Deep Audit Regression Suite', () => {
  describe('1. Upload, File Manager & Email Security', () => {
    it('blocks executable MIME upload even when safe extensionAllowlist is set', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7-upload-'));
      try {
        const app = createApp({
          pagesDir: tmpDir,
          plugins: [
            uploadPlugin({
              uploadDir: tmpDir,
              extensionAllowlist: ['png'],
            }),
          ],
        });

        const res = await request(app)
          .post('/api/upload')
          .attach('file', Buffer.from('<script>alert(1)</script>'), {
            filename: 'evil.png',
            contentType: 'text/html',
          });

        expect(res.status).toBe(415);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('rejects MIME-driven extension spoofing and sanitizes edited SVGs in file-manager', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7-fm-'));
      try {
        await expect(
          fileManagerCore.saveUploadedFile(
            tmpDir,
            '',
            Buffer.from('<h1>xss</h1>'),
            'note.txt',
            'text/html',
            '/uploads',
            { allowedExtensions: ['txt'] }
          )
        ).rejects.toThrow();

        fs.writeFileSync(path.join(tmpDir, 'icon.svg'), '<svg></svg>');
        const evilSvg = Buffer.from('<svg><script>alert(1)</script><circle r="5"/></svg>').toString('base64');
        await fileManagerCore.saveEditedImage(tmpDir, 'icon.svg', `data:image/svg+xml;base64,${evilSvg}`, {
          overwrite: true,
        });
        const written = fs.readFileSync(path.join(tmpDir, 'icon.svg'), 'utf8');
        expect(written).not.toMatch(/<script/i);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('rejects <mj-include> directives by default in compileMjml to prevent LFI', async () => {
      await expect(
        compileMjml('<mjml><mj-body><mj-include path="/etc/passwd" type="html" /></mj-body></mjml>')
      ).rejects.toThrow(/mj-include|mjml is required/i);
    });
  });

  describe('2. Security Shield, Rate Limit & Feature Flags', () => {
    it('normalizes trailing and repeated slashes in brute-force protection', async () => {
      const app = express();
      app.use(createBruteForceMiddleware({ maxAttempts: 2, routes: ['/api/auth/login'] }));
      app.use((req, res) => res.status(401).json({ error: 'bad creds' }));

      await request(app).post('/api/auth/login/').expect(401);
      await request(app).post('//api/auth/login').expect(401);
      const locked = await request(app).post('/api/auth/login');
      expect(locked.status).toBe(429);
    });

    it('does not coerce IPv6 addresses into IPv4 CIDR ranges and bounds violations map', () => {
      expect(matchIpOrCidr('fe80::1', '0.0.0.0/8')).toBe(false);
      expect(matchIpOrCidr('2001:db8::1', '0.0.0.0/16')).toBe(false);
      expect(matchIpOrCidr('10.0.0.5', '10.0.0.0/8')).toBe(true);

      const fw = new FirewallManager({ store: undefined, autoBanThreshold: 100 });
      fw.store.maxEntries = 3;
      fw.recordViolation('1.1.1.1');
      fw.recordViolation('1.1.1.2');
      fw.recordViolation('1.1.1.3');
      fw.recordViolation('1.1.1.4');
      expect(fw.store.violations.size).toBe(3);
    });

    it('supports node-redis v4 camelCase commands and bounds MemoryRateLimitStore', async () => {
      const multiMock = {
        zRemRangeByScore: vi.fn(),
        zAdd: vi.fn(),
        zCard: vi.fn(),
        pExpire: vi.fn(),
        exec: vi.fn().mockResolvedValue([0, 1, 5, 1]),
      };
      const store = new RedisRateLimitStore({
        client: { multi: () => multiMock },
        passOnStoreError: false,
      });
      const res = await store.increment('ip:1', 60000);
      expect(res.totalHits).toBe(5);
      expect(multiMock.zAdd).toHaveBeenCalled();

      const mem = new MemoryRateLimitStore({ maxKeys: 2, maxHitsPerKey: 3 });
      try {
        await mem.increment('a', 60000);
        await mem.increment('b', 60000);
        await mem.increment('c', 60000);
        expect(mem.hits.size).toBe(2);
      } finally {
        mem.destroy();
      }
    });

    it('ignores spoofed X-User-Id header by default and evaluates req.flags lazily after auth', async () => {
      const manager = new FeatureFlagManager({
        flags: { beta: { users: ['admin-1'] } },
      });

      const app = express();
      app.use(manager.middleware());
      app.get('/spoof', (req, res) => {
        res.json({ enabled: req.flags.isEnabled('beta') });
      });
      app.get('/authed', (req, _res, next) => {
        req.user = { id: 'admin-1' };
        next();
      }, (req, res) => {
        res.json({ enabled: req.flags.isEnabled('beta'), all: res.locals.flags() });
      });

      const spoofRes = await request(app).get('/spoof').set('X-User-Id', 'admin-1');
      expect(spoofRes.body.enabled).toBe(false);

      const authRes = await request(app).get('/authed');
      expect(authRes.body.enabled).toBe(true);
      expect(authRes.body.all.beta).toBe(true);
    });
  });

  describe('3. Core Auth, Bouncer & MCP Hardening', () => {
    it('handles unrecognized RESP bytes in MiniRedisClient._parseResp without ReferenceError', () => {
      const client = new MiniRedisClient();
      const parsed = client._parseResp(Buffer.from('~2\r\n'));
      expect(parsed).toEqual({ value: '~2', bytesRead: 4 });
    });

    it('evaluates async gates and policies properly in Bouncer.allowsAsync', async () => {
      const pm = new PolicyManager();
      pm.defineGate('edit-post', async (u, post) => u.id === post.ownerId);
      const bouncer = new Bouncer({ id: 7 }, pm);
      expect(await bouncer.allowsAsync('edit-post', { ownerId: 7 })).toBe(true);
      expect(await bouncer.allowsAsync('edit-post', { ownerId: 9 })).toBe(false);
    });

    it('enforces ORM model whitelist in MCP resources and runs functional route middleware in API tools', async () => {
      const mockDb = {
        getModel: (name) => ({ name, table: name.toLowerCase(), columns: new Map() }),
      };
      const { templates } = createOrmResources({ db: mockDb, models: ['Post'] });
      const modelTemplate = templates[0];
      await expect(modelTemplate.handler('webspresso://models/User', { model: 'User' })).rejects.toThrow(/not allowed/i);

      const tools = createApiTools({
        routes: [
          {
            method: 'POST',
            path: '/api/secret',
            type: 'api',
            apiDef: {
              mcp: true,
              middleware: [
                (_req, res) => {
                  res.status(403).json({ error: 'blocked by middleware' });
                },
              ],
              handler: async () => ({ secret: 'leaked' }),
            },
          },
        ],
      });
      const result = await tools[0].handler({});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('403');
    });
  });

  describe('4. Compression, SSE, TextStream & GCP Secrets', () => {
    it('flushes SSE events immediately without buffering under compression middleware', async () => {
      const app = express();
      app.use(createCompressionMiddleware({ threshold: 1024 }));
      app.get('/events', (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: hello\n\n');
        res.end();
      });

      const res = await request(app).get('/events').set('Accept-Encoding', 'gzip');
      expect(res.status).toBe(200);
      expect(res.text).toContain('data: hello');
    });

    it('preserves record objects with id key in SSE send() and closes iterable createSseStream', async () => {
      const chunks = [];
      let ended = false;
      const mockReq = { on: vi.fn(), removeListener: vi.fn() };
      const mockRes = {
        setHeader: vi.fn(),
        writeHead: vi.fn(),
        write: (c) => { chunks.push(c); return true; },
        end: () => { ended = true; },
        on: vi.fn(),
        removeListener: vi.fn(),
        destroyed: false,
        writableEnded: false,
      };

      async function* gen() {
        yield { id: 42, name: 'Alice' };
      }

      await createSseStream(mockReq, mockRes, gen(), { heartbeatMs: 0 });
      expect(chunks.join('')).toContain('"name":"Alice"');
      expect(ended).toBe(true);
    });

    it('preserves split multi-byte UTF-8 Buffer chunks in TextStreamController', async () => {
      const written = [];
      const mockReq = { on: vi.fn(), removeListener: vi.fn() };
      const mockRes = {
        setHeader: vi.fn(),
        writeHead: vi.fn(),
        write: (c) => { written.push(c); return true; },
        end: vi.fn(),
        on: vi.fn(),
        removeListener: vi.fn(),
        destroyed: false,
        writableEnded: false,
      };
      const ctrl = new TextStreamController(mockReq, mockRes);
      await ctrl.write(Buffer.from([0xf0, 0x9f]));
      await ctrl.write(Buffer.from([0x98, 0x80]));
      expect(Buffer.concat(written).toString('utf8')).toBe('😀');
    });

    it('does not double-append /versions/latest in GcpSecretProvider for full versioned resource names', async () => {
      let requestedUrl = '';
      const provider = new GcpSecretProvider({
        projectId: 'my-proj',
        accessToken: 'tok',
        httpTransport: async (url) => {
          requestedUrl = url;
          return {
            statusCode: 200,
            json: { payload: { data: Buffer.from('val').toString('base64') } },
          };
        },
      });
      const val = await provider.get('projects/my-proj/secrets/my-sec/versions/1');
      expect(val).toBe('val');
      expect(requestedUrl).toContain('projects/my-proj/secrets/my-sec/versions/1:access');
      expect(requestedUrl).not.toContain('/versions/latest');
    });
  });

  describe('5. Realtime, Events, Resilience, Cache/CDN & Polar', () => {
    it('sanitizes secret tokens in RealtimeError.toJSON().cause', () => {
      const err = new RealtimeError('CONNECTION_FAILED', 'failed', new Error('wss://host?token=supersecret123'));
      expect(err.toJSON().cause).not.toContain('supersecret123');
    });

    it('deletes empty once listener buckets and updates hasListeners() in EventDispatcher', () => {
      const d = createEventDispatcher();
      d.once('ephemeral:1', () => {});
      d.emit('ephemeral:1');
      expect(d.hasListeners('ephemeral:1')).toBe(false);
      expect(d.exactListeners.size).toBe(0);
    });

    it('ignores stale CLOSED-epoch failure when CircuitBreaker is in HALF_OPEN', async () => {
      const cb = new CircuitBreaker({ failureThreshold: 1, resetTimeout: 10 });
      let rejectSlow;
      const slowCall = cb.execute(() => new Promise((_r, rej) => { rejectSlow = rej; })).catch(() => {});

      await expect(cb.execute(() => Promise.reject(new Error('fast fail')))).rejects.toThrow();
      expect(cb.state).toBe('OPEN');

      await new Promise((r) => setTimeout(r, 20));
      cb.halfOpen();
      expect(cb.state).toBe('HALF_OPEN');

      // Stale slow call from earlier CLOSED epoch fails now -> must NOT trip HALF_OPEN back to OPEN
      rejectSlow(new Error('stale fail'));
      await slowCall;
      expect(cb.state).toBe('HALF_OPEN');
    });

    it('prevents LruCache.getOrSet from overwriting concurrent delete() and drops stale value on oversize set()', async () => {
      const cache = new LruCache({ maxBytes: 100 });
      let resolveFactory;
      const p = cache.getOrSet('k', () => new Promise((r) => { resolveFactory = r; }));
      cache.delete('k');
      resolveFactory('stale');
      await p;
      expect(cache.get('k')).toBeUndefined();

      cache.set('s', 'small');
      cache.set('s', 'x'.repeat(200));
      expect(cache.get('s')).toBeUndefined();
    });

    it('bounds CdnPurgeClient.purgedHistory', async () => {
      const cdn = new CdnPurgeClient({ provider: 'mock', maxHistory: 3 });
      for (let i = 0; i < 6; i++) {
        await cdn.purgeTags([`t${i}`]);
      }
      expect(cdn.purgedHistory.length).toBe(3);
    });

    it('does not default missing Polar subscription status to active and respects custom fields.tier', async () => {
      const config = {
        userTable: 'users',
        proTierName: 'pro',
        freeTierName: 'free',
        fields: {
          id: 'id',
          tier: 'plan_tier',
          polarStatus: 'polar_status',
          polarCustomerId: 'polar_customer_id',
          polarSubscriptionId: 'polar_subscription_id',
          polarCurrentPeriodEnd: 'polar_current_period_end',
          polarCancelAtPeriodEnd: 'polar_cancel_at_period_end',
        },
        hooks: {},
      };
      const fields = extractSubscriptionFields({ id: 'sub_1' }, {}, config);
      expect(fields.status).toBeNull();

      let updatedPatch = null;
      const mockKnex = () => ({
        where: () => ({
          first: async () => ({ id: 1, plan_tier: 'free' }),
          update: async (p) => { updatedPatch = p; return 1; },
        }),
      });
      await handlePolarWebhookEvent(
        { type: 'subscription.active', data: { id: 'sub_1', status: 'active', metadata: { user_id: '1' } } },
        mockKnex,
        config
      );
      expect(updatedPatch.plan_tier).toBe('pro');
      expect('tier' in updatedPatch).toBe(false);
    });
  });
});
