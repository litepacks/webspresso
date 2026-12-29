import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import EventEmitter from 'events';

import { createBruteForceMiddleware, BruteForceTracker } from '../../../plugins/security/bruteforce.js';
import { MemoryFirewallStore } from '../../../plugins/security/firewall.js';
import { generateTotpSecret, generateTotp, verifyTotp, verifyHotp, generateHotp } from '../../../core/auth/totp.js';
import { createSignedState, verifySignedState, OAuthClient } from '../../../core/auth/oauth.js';
import { Bouncer, createBouncerMiddleware } from '../../../core/auth/bouncer.js';
import { PolicyManager } from '../../../core/auth/policy.js';
import { createCorsMiddleware } from '../../../plugins/cors.js';
import { createFlashMiddleware, FLASH_COOKIE_NAME } from '../../../core/forms/flash.js';
import { renderField } from '../../../core/forms/form-builder.js';
import { renameItem, saveFileContent, createZipFromPaths } from '../../../plugins/file-manager/core.js';
import { isMetadataAddress } from '../../../plugins/webhooks/sender.js';
import { verifyPolarWebhook, createWebhookRawBodyMiddleware } from '../../../plugins/polar/src/webhooks.js';
import { MiniRedisClient } from '../../../core/auth/redis-session.js';
import { renderStream } from '../../../core/ssr/stream.js';
import { evaluateFlag } from '../../../core/flags/evaluator.js';
import { FeatureFlagManager } from '../../../core/flags/manager.js';
import { RealtimeClient } from '../../../core/realtime/core.js';
import { generateRouteManifest, loadRouteManifest } from '../../../src/discovery/route-manifest.js';

const tempDirs = [];

function makeTempDir(prefix = 'webspresso-wave2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
  }
});

describe('Wave-2 Audit Security & Bugfix Regression Suite', () => {
  describe('1. BruteForce Middleware & Store Hardening', () => {
    it('does not reset POST login failures when GET /login returns 200', () => {
      const mw = createBruteForceMiddleware({
        maxAttempts: 2,
        progressiveDelay: false,
        routes: ['/login', '/_admin/api/auth/login'],
      });

      function invoke(method, url, statusCode) {
        const res = new EventEmitter();
        res.statusCode = statusCode;
        res.headers = {};
        res.setHeader = (k, v) => { res.headers[k] = v; };
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (body) => { res.body = body; return res; };
        let nextCalled = false;
        mw({ method, path: url, url, ip: '203.0.113.10', headers: {} }, res, () => { nextCalled = true; });
        if (nextCalled) res.emit('finish');
        return { res, nextCalled };
      }

      // 1st failed POST
      expect(invoke('POST', '/login', 401).nextCalled).toBe(true);
      // GET /login returns 200 — must NOT reset POST failure counter
      expect(invoke('GET', '/login', 200).nextCalled).toBe(true);
      // 2nd failed POST -> triggers lockout
      expect(invoke('POST', '/login', 401).nextCalled).toBe(true);
      // 3rd POST -> blocked with 429
      const third = invoke('POST', '/login', 401);
      expect(third.nextCalled).toBe(false);
      expect(third.res.statusCode).toBe(429);
    });

    it('enforces maxEntries cap in BruteForceTracker and MemoryFirewallStore', () => {
      const tracker = new BruteForceTracker({ maxEntries: 3 });
      tracker.recordFailure('1.1.1.1');
      tracker.recordFailure('1.1.1.2');
      tracker.recordFailure('1.1.1.3');
      tracker.recordFailure('1.1.1.4');
      expect(tracker.attempts.size).toBe(3);

      const store = new MemoryFirewallStore({ maxEntries: 2 });
      store.setBan('2.2.2.1', { ip: '2.2.2.1', isPermanent: true });
      store.setBan('2.2.2.2', { ip: '2.2.2.2', isPermanent: true });
      store.setBan('2.2.2.3', { ip: '2.2.2.3', isPermanent: true });
      expect(store.banned.size).toBe(2);
    });
  });

  describe('2. TOTP / HOTP Strict Length Validation', () => {
    it('rejects 1-digit or wrong-length tokens when options.digits is omitted', () => {
      const secret = generateTotpSecret();
      const valid = generateTotp(secret);
      expect(verifyTotp(valid, secret)).toBe(true);
      expect(verifyTotp('0', secret)).toBe(false);
      expect(verifyTotp('123', secret)).toBe(false);
      expect(verifyTotp('1234567', secret)).toBe(false);

      const validHotp = generateHotp(secret, 1);
      expect(verifyHotp(validHotp, secret, 1)).toBe(true);
      expect(verifyHotp('5', secret, 1)).toBe(false);
    });
  });

  describe('3. OAuth Encrypted State & GitHub emailVerified', () => {
    it('encrypts PKCE codeVerifier in state so it is not plaintext in URL', () => {
      const secret = 'oauth-super-secret-key-32-chars!!';
      const verifier = 'pkce-super-secret-verifier-value-12345';
      const state = createSignedState({ provider: 'github', codeVerifier: verifier }, secret);

      expect(state.startsWith('v1.')).toBe(true);
      expect(state.split('.').length).toBe(4);
      // Verify plaintext verifier does not appear raw or base64url-encoded
      expect(state).not.toContain(verifier);
      for (const part of state.split('.').slice(1)) {
        const decoded = Buffer.from(part, 'base64url').toString('utf8');
        expect(decoded).not.toContain(verifier);
      }

      const payload = verifySignedState(state, secret);
      expect(payload).not.toBeNull();
      expect(payload.codeVerifier).toBe(verifier);
    });

    it('sets GitHub emailVerified to false when not explicitly verified', () => {
      const client = new OAuthClient({
        secret: 'test-secret',
        providers: { github: { clientId: 'id', clientSecret: 'sec' } },
      });
      const profile = client.providers.github.normalizeProfile({ id: 42, login: 'octo', email: 'octo@example.com' });
      expect(profile.emailVerified).toBe(false);
      const verifiedProfile = client.providers.github.normalizeProfile(
        { id: 42, login: 'octo', email: 'octo@example.com' },
        { emailVerified: true }
      );
      expect(verifiedProfile.emailVerified).toBe(true);
    });
  });

  describe('4. Bouncer & PolicyManager Async Guard + Dynamic User', () => {
    it('does not treat a Promise from an async policy as truthy in sync allows()/can()', async () => {
      const pm = new PolicyManager();
      pm.defineGate('delete-post', async () => false);
      const bouncer = new Bouncer({ id: 1 }, pm);

      expect(bouncer.allows('delete-post')).toBe(false);
      expect(bouncer.allows(async () => false)).toBe(false);
      expect(await bouncer.allowsAsync('delete-post')).toBe(false);
      expect(await bouncer.allowsAsync(async () => false)).toBe(false);

      expect(pm.can({ id: 1 }, 'delete-post')).toBe(false);
    });

    it('createBouncerMiddleware resolves req.user populated by downstream auth middleware', () => {
      const pm = new PolicyManager();
      pm.defineGate('manage', (user) => user?.role === 'admin');
      const mw = createBouncerMiddleware({ policyManager: pm });
      const req = {};
      mw(req, {}, () => {});

      expect(req.bouncer.allows('manage')).toBe(false);
      // Downstream jwt/auth middleware attaches req.user later
      req.user = { id: 7, role: 'admin' };
      expect(req.bouncer.allows('manage')).toBe(true);
    });
  });

  describe('5. CORS origin: false & Vary Header Preservation', () => {
    it('blocks cross-origin when origin is false instead of opening wildcard *', () => {
      const mw = createCorsMiddleware({ origin: false });
      const headers = { Vary: 'Accept-Encoding' };
      const res = {
        getHeader: (k) => headers[k],
        setHeader: (k, v) => { headers[k] = v; },
      };
      mw({ method: 'GET', headers: { origin: 'https://evil.example' } }, res, () => {});
      expect(headers['Access-Control-Allow-Origin']).toBeUndefined();
    });

    it('appends Origin to existing Vary header without overwriting Accept-Encoding', () => {
      const mw = createCorsMiddleware({ origin: ['https://app.example'] });
      const headers = { Vary: 'Accept-Encoding' };
      const res = {
        getHeader: (k) => headers[k],
        setHeader: (k, v) => { headers[k] = v; },
      };
      mw({ method: 'GET', headers: { origin: 'https://app.example' } }, res, () => {});
      expect(headers['Access-Control-Allow-Origin']).toBe('https://app.example');
      expect(headers.Vary).toContain('Accept-Encoding');
      expect(headers.Vary).toContain('Origin');
    });
  });

  describe('6. Forms Flash Signed Cookie & FormBuilder Value Fallback', () => {
    it('ignores unsigned req.cookies when flash signed: true', () => {
      const mw = createFlashMiddleware({ signed: true });
      const forged = JSON.stringify({ messages: { success: ['forged'] } });
      const req = {
        cookies: { [FLASH_COOKIE_NAME]: forged },
        signedCookies: {},
      };
      const res = { clearCookie: vi.fn(), cookie: vi.fn(), locals: {} };
      mw(req, res, () => {});
      expect(req.flash('success')).toBeFalsy();
      expect(res.locals.flash?.success).toBeUndefined();
    });

    it('preserves options.value and options.default when req.old() has no entry', () => {
      const req = { old: () => undefined, __flash: { errors: {} } };
      const htmlWithVal = renderField('title', { value: 'Existing Title' }, { req });
      expect(htmlWithVal).toContain('value="Existing Title"');

      const htmlWithDefault = renderField('status', { default: 'draft' }, { req });
      expect(htmlWithDefault).toContain('value="draft"');
    });
  });

  describe('7. File Manager Rename, SVG Extension Sanitization & ZIP Traversal', () => {
    it('blocks renaming safe text file to dangerous executable extension', async () => {
      const root = makeTempDir();
      fs.writeFileSync(path.join(root, 'notes.txt'), 'hello');
      await expect(renameItem(root, 'notes.txt', 'shell.php')).rejects.toThrow();
      await expect(renameItem(root, 'notes.txt', 'exploit.sh')).rejects.toThrow();
    });

    it('sanitizes SVG content when saveFileContent renames to .svg', async () => {
      const root = makeTempDir();
      fs.writeFileSync(path.join(root, 'icon.txt'), 'placeholder');
      await saveFileContent(root, 'icon.txt', '<svg><script>alert(1)</script><circle r="5"/></svg>', {
        newName: 'icon.svg',
      });
      const saved = fs.readFileSync(path.join(root, 'icon.svg'), 'utf8');
      expect(saved).not.toContain('<script');
      expect(saved).toContain('<circle');
    });

    it('skips dotfiles and symlinks when creating ZIP archive', async () => {
      const root = makeTempDir();
      const outside = makeTempDir();
      fs.mkdirSync(path.join(root, 'bundle'), { recursive: true });
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP_SECRET');
      fs.writeFileSync(path.join(root, 'bundle', '.env'), 'DB_PASS=secret');
      fs.writeFileSync(path.join(root, 'bundle', 'public.txt'), 'ok');
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'bundle', 'link.txt'));

      const zipResult = await createZipFromPaths(root, ['bundle']);
      const zipBuf = Buffer.isBuffer(zipResult) ? zipResult : zipResult.buffer;
      const zipStr = zipBuf.toString('latin1');
      expect(zipStr).toContain('public.txt');
      expect(zipStr).not.toContain('.env');
      expect(zipStr).not.toContain('TOP_SECRET');
    });
  });

  describe('8. Webhook SSRF IPv6 & Polar Replay/Body-Size Protections', () => {
    it('blocks hex IPv4-mapped IPv6 and non-canonical AWS/GCP metadata addresses', () => {
      expect(isMetadataAddress('::ffff:a9fe:a9fe')).toBe(true);
      expect(isMetadataAddress('::ffff:169.254.169.254')).toBe(true);
      expect(isMetadataAddress('fd00:0ec2::0254')).toBe(true);
      expect(isMetadataAddress('fd00:ec2::254')).toBe(true);
      expect(isMetadataAddress('93.184.216.34')).toBe(false);
    });

    it('rejects stale Polar webhook timestamps (>300s old)', () => {
      const secret = 'whsec_test_secret_123';
      const oldTs = String(Math.floor(Date.now() / 1000) - 600);
      const id = 'msg_old_1';
      const body = JSON.stringify({ type: 'order.created' });
      const sig = crypto
        .createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
        .update(`${id}.${oldTs}.${body}`)
        .digest('base64');

      const valid = verifyPolarWebhook(body, {
        'webhook-id': id,
        'webhook-timestamp': oldTs,
        'webhook-signature': `v1,${sig}`,
      }, secret);
      expect(valid).toBe(false);
    });

    it('returns 413 when Polar webhook body exceeds maxBytes', () => {
      const mw = createWebhookRawBodyMiddleware(['/api/polar/webhook'], { maxBytes: 32 });
      const req = new EventEmitter();
      req.path = '/api/polar/webhook';
      req.destroy = vi.fn();
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
      };
      const next = vi.fn();
      mw(req, res, next);
      req.emit('data', Buffer.alloc(64, 'a'));
      expect(res.statusCode).toBe(413);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('9. MiniRedisClient Multi-Byte UTF-8 Buffer Parsing', () => {
    it('parses Turkish / multi-byte UTF-8 bulk strings without corruption', () => {
      const client = new MiniRedisClient();
      const text = 'Şehir: İstanbul ☕ ğüşıöç';
      const byteLen = Buffer.byteLength(text, 'utf8');
      const buf = Buffer.from(`$${byteLen}\r\n${text}\r\n`, 'utf8');
      const parsed = client._parseResp(buf);
      expect(parsed).not.toBeNull();
      expect(parsed.value).toBe(text);
      expect(parsed.bytesRead).toBe(buf.length);
    });
  });

  describe('10. SSR Stream Template Breakout XSS Protection', () => {
    it('escapes </template> sequences inside deferred raw slot HTML', async () => {
      const chunks = [];
      const res = new EventEmitter();
      res.writableEnded = false;
      res.writableFinished = false;
      res.status = () => res;
      res.setHeader = () => {};
      res.flushHeaders = () => {};
      res.write = (c) => { chunks.push(String(c)); };
      res.end = (c) => { if (c) chunks.push(String(c)); res.writableEnded = true; res.writableFinished = true; };

      const req = new EventEmitter();
      res.req = req;
      const env = {
        render: () => '<html><body><div data-ws-slot="bio">Loading...</div></body></html>',
      };
      await renderStream(res, 'index.njk', {}, {
        env,
        defer: {
          bio: Promise.resolve('<p>Hello</p></template><script>alert(1)</script>'),
        },
        escapeHtml: false,
      });

      const output = chunks.join('');
      expect(output).toContain('&lt;/template&gt;');
      expect(output).not.toContain('</p></template><script>');
    });
  });

  describe('11. Feature Flags Rollout-Before-Variants & Dynamic req.user', () => {
    it('evaluates rollout cap before selecting a variant', () => {
      const result = evaluateFlag('exp-checkout', {
        enabled: true,
        rollout: 0,
        variants: [
          { name: 'control', weight: 50 },
          { name: 'treatment', weight: 50 },
        ],
      }, { userId: 'user-123' });

      expect(result.enabled).toBe(false);
      expect(result.variant).toBeNull();
    });

    it('resolves req.user dynamically when auth middleware runs after flags middleware', () => {
      const manager = new FeatureFlagManager({
        flags: {
          'beta-ui': { enabled: true, rollout: 0, roles: ['beta'] },
        },
      });
      const mw = manager.middleware();
      const req = { headers: {} };
      const res = { locals: {} };
      mw(req, res, () => {});

      expect(req.hasFeature('beta-ui')).toBe(false);
      req.user = { id: 9, role: 'beta' };
      expect(req.hasFeature('beta-ui')).toBe(true);
    });
  });

  describe('12. RealtimeClient Subscription Cleanup', () => {
    it('passes the adapter handle back to adapter.unsubscribe()', async () => {
      const unsubscribed = vi.fn();
      let connected = false;
      const adapter = {
        isConnected: () => connected,
        connect: vi.fn(async () => { connected = true; }),
        disconnect: vi.fn(async () => { connected = false; }),
        subscribe: vi.fn(() => ({ unsubscribe: unsubscribed })),
      };
      const client = new RealtimeClient({ adapter, autoConnect: false, isBrowser: true });
      await client.connect();
      const sub = client.subscribe('chat:room1', () => {});
      sub.unsubscribe();
      expect(unsubscribed).toHaveBeenCalledTimes(1);
    });
  });

  describe('13. AOT Route Manifest Serializable moduleConfig Preservation', () => {
    it('preserves module prefix and string middlewares in routes.manifest.json', () => {
      const root = makeTempDir();
      fs.mkdirSync(path.join(root, 'pages'), { recursive: true });
      fs.mkdirSync(path.join(root, 'modules', 'billing', 'api'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'modules', 'billing', 'index.js'),
        `module.exports = { name: 'billing', prefix: '/billing', middleware: ['auth', () => {}] };`
      );
      fs.writeFileSync(
        path.join(root, 'modules', 'billing', 'api', 'invoices.get.js'),
        `module.exports = { handler: (req, res) => res.json([]) };`
      );

      const { manifestPath } = generateRouteManifest({ rootDir: root });
      const loaded = loadRouteManifest({ rootDir: root, manifestPath });
      expect(loaded).not.toBeNull();
      const billingRoute = loaded.descriptors.find((d) => d.module === 'billing');
      expect(billingRoute).toBeDefined();
      expect(billingRoute.moduleConfig.name).toBe('billing');
      expect(billingRoute.moduleConfig.prefix).toBe('/billing');
      expect(billingRoute.moduleConfig.middleware || billingRoute.moduleConfig.middlewares).toEqual(['auth']);
    });
  });
});
