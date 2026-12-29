'use strict';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const crypto = require('crypto');

const {
  signJwt,
  verifyJwt,
  clearJwtCache,
  HS256_HEADER_BASE64URL,
} = require('../../../../core/auth/jwt');
const { base64UrlEncode, hmacSha256 } = require('../../../../core/utils/crypto');
const { hashScrypt, verifyScrypt, SCRYPT_LIMITS } = require('../../../../core/auth/hash');
const { AuthManager, quickAuth } = require('../../../../core/auth');
const {
  SessionManager,
  createListSessionsHandler,
  createRevokeSessionHandler,
} = require('../../../../core/auth/session-manager');
const { authenticateRequest } = require('../../../../core/auth/authenticate');
const { createMagicLinkRequestHandler } = require('../../../../core/auth/magic-link');
const { SecretManager } = require('../../../../core/secrets/manager');
const { MemorySecretProvider } = require('../../../../core/secrets/providers/memory');
const { GcpSecretProvider, sanitizeErrorBody } = require('../../../../core/secrets/providers/gcp');
const { AwsSecretProvider } = require('../../../../core/secrets/providers/aws');
const { RedisRateLimitStore } = require('../../../../core/rate-limit/stores/redis');
const { LruCache } = require('../../../../core/cache/lru');

const TEST_SECRET = 'wave3-super-secure-secret-key-at-least-32-chars!!';

describe('Wave 3 Security Hardening (WI-CORE-20, WI-CORE-21, WI-CORE-22, WI-CORE-18)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    clearJwtCache();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  // ============================================================================
  // WI-CORE-20: JWT, Hash, quickAuth, AuthManager Refresh Revocation
  // ============================================================================
  describe('WI-CORE-20: JWT HMAC-Before-Parse & Hashed Cache Keys', () => {
    it('verifies HMAC signature BEFORE calling JSON.parse on payload (fail-closed)', () => {
      const parseSpy = vi.spyOn(JSON, 'parse');
      const malformedPayload = base64UrlEncode('{not-valid-json');
      const forgedToken = `${HS256_HEADER_BASE64URL}.${malformedPayload}.invalid-signature`;

      expect(() => verifyJwt(forgedToken, TEST_SECRET)).toThrow('Invalid JWT signature');
      // With standard HS256 header fast-path + HMAC-before-parse, JSON.parse must never be called
      expect(parseSpy).not.toHaveBeenCalled();
    });

    it('throws Invalid JWT payload JSON only when signature is valid but payload JSON is malformed', () => {
      const malformedPayload = base64UrlEncode('{bad-json');
      const sig = hmacSha256(`${HS256_HEADER_BASE64URL}.${malformedPayload}`, TEST_SECRET, 'base64url');
      const signedBadToken = `${HS256_HEADER_BASE64URL}.${malformedPayload}.${sig}`;

      expect(() => verifyJwt(signedBadToken, TEST_SECRET)).toThrow('Invalid JWT payload JSON');
    });

    it('rejects valid signature with non-object JSON payload (e.g. array or primitive)', () => {
      const arrayPayload = base64UrlEncode('[1,2,3]');
      const sig = hmacSha256(`${HS256_HEADER_BASE64URL}.${arrayPayload}`, TEST_SECRET, 'base64url');
      const token = `${HS256_HEADER_BASE64URL}.${arrayPayload}.${sig}`;

      expect(() => verifyJwt(token, TEST_SECRET)).toThrow('Invalid JWT payload JSON');
    });

    it('isolates JWT verification cache per secret without storing raw secret keys and supports Buffer secrets', () => {
      const secretA = 'secret-alpha-0123456789-0123456789';
      const secretB = 'secret-bravo-0123456789-0123456789';
      const token = signJwt({ userId: 42 }, secretA);

      expect(verifyJwt(token, secretA).userId).toBe(42);
      expect(() => verifyJwt(token, secretB)).toThrow('Invalid JWT signature');

      const bufSecret = Buffer.from(secretA, 'utf8');
      expect(verifyJwt(token, bufSecret).userId).toBe(42);
    });
  });

  describe('WI-CORE-20: Constant-Time Dummy Verify in quickAuth', () => {
    it('executes dummy scrypt verification when user is not found to mitigate timing enumeration', async () => {
      // timingSafeEqual is only reached after scrypt derivation completes inside verifyScrypt
      const timingSafeSpy = vi.spyOn(crypto, 'timingSafeEqual');
      const fakeDb = {
        getRepository: () => ({
          findById: vi.fn().mockResolvedValue(null),
          findOne: vi.fn().mockResolvedValue(null),
          update: vi.fn().mockResolvedValue(null),
        }),
      };

      const auth = quickAuth({
        db: fakeDb,
        rememberMe: false,
        session: { secret: TEST_SECRET },
      });

      const user = await auth.findUserByCredentials('missing@example.com', 'some-password');
      expect(user).toBeNull();
      expect(timingSafeSpy).toHaveBeenCalledTimes(1);
    });

    it('authenticates valid user and rejects invalid password normally', async () => {
      const hashedPassword = await hashScrypt('correct-horse-battery-staple');
      const fakeUser = { id: 1, email: 'alice@example.com', password: hashedPassword };
      const fakeDb = {
        getRepository: () => ({
          findById: vi.fn().mockResolvedValue(fakeUser),
          findOne: vi.fn().mockImplementation(async (q) => (q.email === 'alice@example.com' ? fakeUser : null)),
          update: vi.fn().mockResolvedValue(fakeUser),
        }),
      };

      const auth = quickAuth({
        db: fakeDb,
        rememberMe: false,
        session: { secret: TEST_SECRET },
      });

      expect(await auth.findUserByCredentials('alice@example.com', 'correct-horse-battery-staple')).toEqual(fakeUser);
      expect(await auth.findUserByCredentials('alice@example.com', 'wrong-password')).toBeNull();
    });
  });

  describe('WI-CORE-20: Scrypt Parameter Bounds in verifyScrypt', () => {
    it('rejects maliciously crafted scrypt hashes exceeding N/r/p/maxMem limits without invoking crypto.scrypt', async () => {
      const scryptSpy = vi.spyOn(crypto, 'scrypt');
      const saltHex = '00'.repeat(16);
      const keyHex = '00'.repeat(64);

      const maliciousHashes = [
        `$scrypt$N=33554432,r=8,p=1$${saltHex}$${keyHex}`, // N > maxN
        `$scrypt$N=1000,r=8,p=1$${saltHex}$${keyHex}`, // N not power of 2
        `$scrypt$N=1024,r=64,p=1$${saltHex}$${keyHex}`, // r > maxR
        `$scrypt$N=1024,r=8,p=64$${saltHex}$${keyHex}`, // p > maxP
        `$scrypt$N=262144,r=16,p=1$${saltHex}$${keyHex}`, // 128 * N * r = 512MB > maxMem
      ];

      for (const badHash of maliciousHashes) {
        const result = await verifyScrypt('password', badHash);
        expect(result).toBe(false);
      }

      expect(scryptSpy).not.toHaveBeenCalled();
      expect(SCRYPT_LIMITS.maxMem).toBe(128 * 1024 * 1024);
    });

    it('still verifies legitimate scrypt hashes', async () => {
      const hashed = await hashScrypt('valid-pass-123');
      expect(await verifyScrypt('valid-pass-123', hashed)).toBe(true);
      expect(await verifyScrypt('wrong-pass', hashed)).toBe(false);
    });
  });

  describe('WI-CORE-20: Refresh Token Revocation Store & Transient DB Failure Safety', () => {
    it('warns once in production when using in-memory refreshRevocationStore', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      process.env.NODE_ENV = 'production';

      const auth = new AuthManager({
        findUserById: async (id) => ({ id, email: 'u@example.com' }),
        findUserByCredentials: async () => null,
        jwt: { enabled: true, secret: TEST_SECRET },
      });

      const rt1 = auth.generateRefreshToken({ id: 1, email: 'u@example.com' });
      const res1 = await auth.refreshAccessToken(rt1);
      await auth.refreshAccessToken(res1.refreshToken);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain('in-memory JWT refresh token revocation store');
    });

    it('does not burn refresh token JTI if findUserById throws a transient DB error', async () => {
      let shouldFail = true;
      const auth = new AuthManager({
        findUserById: async (id) => {
          if (shouldFail) {
            throw new Error('ECONNRESET: transient DB error');
          }
          return { id, email: 'u@example.com' };
        },
        findUserByCredentials: async () => null,
        jwt: { enabled: true, secret: TEST_SECRET },
      });

      const refreshToken = auth.generateRefreshToken({ id: 7, email: 'u@example.com' });

      // First attempt fails due to DB error
      await expect(auth.refreshAccessToken(refreshToken)).rejects.toThrow('transient DB error');

      // DB recovers: retry with the SAME refresh token MUST succeed
      shouldFail = false;
      const result = await auth.refreshAccessToken(refreshToken);
      expect(result.user.id).toBe(7);
      expect(result.accessToken).toBeTruthy();
      expect(result.refreshToken).toBeTruthy();

      // Now that it succeeded, replaying the old refresh token MUST fail
      await expect(auth.refreshAccessToken(refreshToken)).rejects.toThrow(/already been used or revoked/);
    });

    it('still blocks concurrent replay of the same refresh token while DB lookup is in flight', async () => {
      let resolveDb;
      const auth = new AuthManager({
        findUserById: () => new Promise((resolve) => { resolveDb = resolve; }),
        findUserByCredentials: async () => null,
        jwt: { enabled: true, secret: TEST_SECRET },
      });

      const refreshToken = auth.generateRefreshToken({ id: 9, email: 'u@example.com' });
      const p1 = auth.refreshAccessToken(refreshToken);
      const p2 = auth.refreshAccessToken(refreshToken);

      await expect(p2).rejects.toThrow(/already been used or revoked/);

      resolveDb({ id: 9, email: 'u@example.com' });
      const res1 = await p1;
      expect(res1.user.id).toBe(9);
    });
  });

  // ============================================================================
  // WI-CORE-21: Session Store Wiring, Physical Revocation, Login Order, 500s
  // ============================================================================
  describe('WI-CORE-21: RedisSessionStore Persistence & Physical Session Revocation', () => {
    it('persists auto-created RedisSessionStore and wires it into sessionManager', () => {
      const mockRedisClient = {
        get: vi.fn(),
        set: vi.fn(),
        del: vi.fn(),
        expire: vi.fn(),
        sadd: vi.fn(),
        srem: vi.fn(),
        smembers: vi.fn().mockResolvedValue([]),
        sismember: vi.fn().mockResolvedValue(0),
      };

      const auth = new AuthManager({
        findUserById: async () => null,
        findUserByCredentials: async () => null,
        sessionTracking: true,
        session: {
          secret: TEST_SECRET,
          storeType: 'redis',
          redisClient: mockRedisClient,
        },
      });

      const cfg1 = auth.getSessionConfig();
      const cfg2 = auth.getSessionConfig();

      expect(cfg1.store).toBeDefined();
      expect(cfg2.store).toBe(cfg1.store);
      expect(auth.sessionManager.sessionStore).toBe(cfg1.store);
    });

    it('destroys physical sessions on revokeOtherSessions and revokeAllSessions while preserving adminUser isolation', async () => {
      const storeData = new Map([
        ['sid-current', { userId: 1, loggedInAt: 100 }],
        ['sid-other-normal', { userId: 1, loggedInAt: 200 }],
        ['sid-other-admin', { userId: 1, loggedInAt: 300, twoFactorVerified: true, adminUser: { id: 99, role: 'superadmin' } }],
      ]);

      const mockSessionStore = {
        get: vi.fn((sid, cb) => cb(null, storeData.has(sid) ? { ...storeData.get(sid) } : null)),
        set: vi.fn((sid, sess, cb) => {
          storeData.set(sid, sess);
          cb(null);
        }),
        destroy: vi.fn((sid, cb) => {
          storeData.delete(sid);
          cb(null);
        }),
      };

      const sm = new SessionManager({ sessionStore: mockSessionStore });
      await sm.track('sid-current', 1, { headers: {} });
      await sm.track('sid-other-normal', 1, { headers: {} });
      await sm.track('sid-other-admin', 1, { headers: {} });

      await sm.revokeOtherSessions(1, 'sid-current');

      // Current session untouched
      expect(storeData.has('sid-current')).toBe(true);
      // Normal other session destroyed physically
      expect(storeData.has('sid-other-normal')).toBe(false);
      // Admin-sharing session scrubbed of user fields, NOT destroyed, adminUser preserved
      expect(storeData.has('sid-other-admin')).toBe(true);
      expect(storeData.get('sid-other-admin').adminUser).toEqual({ id: 99, role: 'superadmin' });
      expect(storeData.get('sid-other-admin').userId).toBeUndefined();
      expect(storeData.get('sid-other-admin').twoFactorVerified).toBeUndefined();

      // Now revokeAllSessions destroys remaining current session
      await sm.revokeAllSessions(1);
      expect(storeData.has('sid-current')).toBe(false);
    });
  });

  describe('WI-CORE-21: Session Fixation & 2FA Clearing on Login and Remember-Me', () => {
    it('regenerates session BEFORE setting req.user or remember-me cookie, and clears stale 2FA state', async () => {
      const events = [];
      const rememberTokens = {
        create: vi.fn(async () => { events.push('remember:create'); }),
        find: vi.fn(),
        delete: vi.fn(),
        deleteAllForUser: vi.fn(),
      };

      const auth = new AuthManager({
        findUserById: async (id) => ({ id, email: 'a@b.com' }),
        findUserByCredentials: async () => null,
        rememberTokens,
        session: { secret: TEST_SECRET },
      });

      const req = {
        user: null,
        session: {
          adminUser: { id: 50, role: 'admin' },
          twoFactorVerified: true,
          twoFactorPending: true,
          regenerate: vi.fn((cb) => {
            events.push('session:regenerate');
            // Simulate express-session replacing req.session with a fresh object
            req.session = { regenerate: req.session.regenerate };
            cb(null);
          }),
        },
      };
      const res = { cookie: vi.fn() };
      const reqAuth = auth.createRequestAuth(req, res);

      await reqAuth.login({ id: 5, email: 'a@b.com' }, { remember: true });

      expect(events).toEqual(['session:regenerate', 'remember:create']);
      expect(req.user).toEqual({ id: 5, email: 'a@b.com' });
      expect(req.session.userId).toBe(5);
      expect(req.session.adminUser).toEqual({ id: 50, role: 'admin' });
      expect(req.session.twoFactorVerified).toBeUndefined();
      expect(req.session.twoFactorPending).toBeUndefined();
    });

    it('does not set req.user or remember-me cookie when session.regenerate fails', async () => {
      const rememberTokens = {
        create: vi.fn(),
        find: vi.fn(),
        delete: vi.fn(),
        deleteAllForUser: vi.fn(),
      };

      const auth = new AuthManager({
        findUserById: async () => null,
        findUserByCredentials: async () => null,
        rememberTokens,
        session: { secret: TEST_SECRET },
      });

      const req = {
        user: null,
        session: {
          regenerate: vi.fn((cb) => cb(new Error('redis down'))),
        },
      };
      const res = { cookie: vi.fn() };
      const reqAuth = auth.createRequestAuth(req, res);

      await expect(reqAuth.login({ id: 5 }, { remember: true })).rejects.toThrow('Session regeneration failed');
      expect(req.user).toBeNull();
      expect(rememberTokens.create).not.toHaveBeenCalled();
    });

    it('authenticateRequest preserves adminUser on invalid session and regenerates session on remember-me', async () => {
      const auth = new AuthManager({
        findUserById: async (id) => ({ id, email: 'rem@example.com' }),
        findUserByCredentials: async () => null,
        rememberTokens: {
          create: vi.fn(),
          find: vi.fn(),
          delete: vi.fn(),
          deleteAllForUser: vi.fn(),
        },
        sessionTracking: true,
        session: { secret: TEST_SECRET },
      });

      // Case 1: Invalidated user session with adminUser present
      const req1 = {
        headers: {},
        sessionID: 'revoked-sid',
        session: {
          userId: 1,
          twoFactorVerified: true,
          adminUser: { id: 99 },
          save: vi.fn((cb) => cb && cb(null)),
          destroy: vi.fn(),
        },
      };
      await authenticateRequest(req1, {}, auth);
      expect(req1.user).toBeNull();
      expect(req1.session.destroy).not.toHaveBeenCalled();
      expect(req1.session.save).toHaveBeenCalled();
      expect(req1.session.adminUser).toEqual({ id: 99 });
      expect(req1.session.userId).toBeUndefined();
      expect(req1.session.twoFactorVerified).toBeUndefined();

      // Case 2: Remember-me login regenerates session and clears stale 2FA
      vi.spyOn(auth, 'verifyRememberToken').mockResolvedValue({ id: 42, email: 'rem@example.com' });
      const req2 = {
        headers: {},
        sessionID: 'old-sid',
        session: {
          adminUser: { id: 88 },
          twoFactorVerified: true,
          regenerate: vi.fn((cb) => {
            req2.sessionID = 'new-sid';
            req2.session = { regenerate: req2.session.regenerate };
            cb(null);
          }),
        },
      };
      const authed = await authenticateRequest(req2, {}, auth);
      expect(authed).toEqual({ id: 42, email: 'rem@example.com' });
      expect(req2.sessionID).toBe('new-sid');
      expect(req2.session.adminUser).toEqual({ id: 88 });
      expect(req2.session.twoFactorVerified).toBeUndefined();
      expect(req2.session.userId).toBe(42);
    });
  });

  describe('WI-CORE-21: Routing 500s Through core/errors Boundary', () => {
    it('routes errors to next(err) in session-manager and magic-link handlers when next is provided', async () => {
      const dbErr = new Error('SENSITIVE_SQL_DETAILS: table users locked');
      const mockAuth = {
        listSessions: vi.fn().mockRejectedValue(dbErr),
        revokeSession: vi.fn().mockRejectedValue(dbErr),
        requestMagicLink: vi.fn().mockRejectedValue(dbErr),
      };

      const next1 = vi.fn();
      await createListSessionsHandler(mockAuth)({ user: { id: 1 } }, {}, next1);
      expect(next1).toHaveBeenCalledWith(dbErr);

      const next2 = vi.fn();
      await createRevokeSessionHandler(mockAuth)({ user: { id: 1 }, body: { sessionId: 's1' } }, {}, next2);
      expect(next2).toHaveBeenCalledWith(dbErr);

      const next3 = vi.fn();
      await createMagicLinkRequestHandler(mockAuth)({ body: { email: 'a@b.com' } }, {}, next3);
      expect(next3).toHaveBeenCalledWith(dbErr);
    });

    it('masks 500 error details in production when called without next()', async () => {
      process.env.NODE_ENV = 'production';
      const dbErr = new Error('INTERNAL_DB_CREDENTIALS_LEAK');
      const mockAuth = {
        listSessions: vi.fn().mockRejectedValue(dbErr),
        requestMagicLink: vi.fn().mockRejectedValue(dbErr),
      };

      const makeRes = () => {
        const r = { statusCode: 200, body: null };
        r.status = (c) => { r.statusCode = c; return r; };
        r.json = (b) => { r.body = b; return r; };
        return r;
      };

      const res1 = makeRes();
      await createListSessionsHandler(mockAuth)({ user: { id: 1 } }, res1);
      expect(res1.statusCode).toBe(500);
      expect(JSON.stringify(res1.body)).not.toContain('INTERNAL_DB_CREDENTIALS_LEAK');

      const res2 = makeRes();
      await createMagicLinkRequestHandler(mockAuth)({ body: { email: 'a@b.com' } }, res2);
      expect(res2.statusCode).toBe(500);
      expect(JSON.stringify(res2.body)).not.toContain('INTERNAL_DB_CREDENTIALS_LEAK');
    });
  });

  // ============================================================================
  // WI-CORE-22 & WI-CORE-18: Secrets Manager, GCP/AWS Providers, Redis Rate Limit
  // ============================================================================
  describe('WI-CORE-22: SecretManager Literal Dotted Fallback, Opt-In Env, Bounded LRU & Stampede Protection', () => {
    it('falls back to literal lookup for dotted secret names when no JSON bundle matches', async () => {
      const manager = new SecretManager({
        provider: new MemorySecretProvider({
          secrets: {
            'app.db.password': 'super-literal-pass',
            'prod/bundle': JSON.stringify({ API_KEY: 'bundle-key' }),
          },
        }),
      });

      expect(await manager.get('app.db.password')).toBe('super-literal-pass');
      expect(await manager.get('prod/bundle.API_KEY')).toBe('bundle-key');
      expect(await manager.get('prod/bundle.MISSING')).toBeNull();
    });

    it('keeps process.env fallback opt-in (disabled by default)', async () => {
      process.env.FALLBACK_ONLY_SECRET = 'from-env';
      const managerDefault = new SecretManager({
        provider: new MemorySecretProvider({ secrets: {} }),
      });

      expect(await managerDefault.get('FALLBACK_ONLY_SECRET')).toBeNull();
      expect(await managerDefault.get('FALLBACK_ONLY_SECRET', { envFallback: true })).toBe('from-env');

      const managerOptIn = new SecretManager({
        provider: new MemorySecretProvider({ secrets: {} }),
        envFallback: true,
      });
      expect(await managerOptIn.get('FALLBACK_ONLY_SECRET')).toBe('from-env');
    });

    it('uses bounded LruCache with getOrSet stampede protection', async () => {
      let resolveFetch;
      const mockProvider = {
        get: vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; })),
      };

      const manager = new SecretManager({
        provider: mockProvider,
        maxCacheEntries: 2,
      });
      expect(manager.cacheStore).toBeInstanceOf(LruCache);

      // Fire 5 concurrent requests for the same key -> only 1 provider.get() call
      const promises = Array.from({ length: 5 }, () => manager.get('STAMPEDE_KEY'));
      resolveFetch('shared-secret-value');
      const results = await Promise.all(promises);

      expect(results).toEqual(Array(5).fill('shared-secret-value'));
      expect(mockProvider.get).toHaveBeenCalledTimes(1);

      // Verify bounded LRU eviction when maxCacheEntries is exceeded
      mockProvider.get.mockResolvedValueOnce('v2').mockResolvedValueOnce('v3');
      await manager.get('KEY_2');
      await manager.get('KEY_3');
      expect(manager.cacheStore.size).toBe(2);
      expect(manager.cacheStore.has('STAMPEDE_KEY')).toBe(false);
    });
  });

  describe('WI-CORE-22 & WI-CORE-18: GCP & AWS Providers', () => {
    it('GCP refreshes access token and retries once on HTTP 401', async () => {
      let secretAttempt = 0;
      const mockTransport = vi.fn().mockImplementation(async (url, opts) => {
        if (url.includes('metadata.google.internal')) {
          return {
            statusCode: 200,
            json: { access_token: 'fresh-token-2', expires_in: 3600 },
            data: '{"access_token":"fresh-token-2"}',
          };
        }
        secretAttempt++;
        if (secretAttempt === 1) {
          expect(opts.headers.Authorization).toBe('Bearer stale-token-1');
          return { statusCode: 401, json: { error: 'UNAUTHENTICATED' }, data: 'Unauthorized' };
        }
        expect(opts.headers.Authorization).toBe('Bearer fresh-token-2');
        return {
          statusCode: 200,
          json: { payload: { data: Buffer.from('recovered-secret').toString('base64') } },
          data: '{}',
        };
      });

      const provider = new GcpSecretProvider({
        projectId: 'my-proj',
        token: 'stale-token-1',
        httpTransport: mockTransport,
      });

      const val = await provider.get('MY_SECRET');
      expect(val).toBe('recovered-secret');
      expect(secretAttempt).toBe(2);
    });

    it('truncates and redacts sensitive fields in GCP and AWS API error messages', async () => {
      const longSensitiveBody = JSON.stringify({
        error: 'PermissionDenied',
        access_token: 'ya29.super-secret-oauth-token',
        SecretString: 'db-super-password-123',
        details: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig AKIAIOSFODNN7EXAMPLE ' + 'x'.repeat(500),
      });

      const gcp = new GcpSecretProvider({
        projectId: 'proj',
        token: 'tok',
        httpTransport: vi.fn().mockResolvedValue({ statusCode: 500, data: longSensitiveBody, json: null }),
      });

      let gcpErr;
      try {
        await gcp.get('MY_SECRET');
      } catch (e) {
        gcpErr = e;
      }
      expect(gcpErr).toBeDefined();
      expect(gcpErr.message).not.toContain('ya29.super-secret-oauth-token');
      expect(gcpErr.message).not.toContain('db-super-password-123');
      expect(gcpErr.message).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(gcpErr.message).toContain('[truncated]');

      const aws = new AwsSecretProvider({
        accessKeyId: 'KEY',
        secretAccessKey: 'SECRET',
        httpTransport: vi.fn().mockResolvedValue({ statusCode: 500, data: longSensitiveBody, json: null }),
      });

      let awsErr;
      try {
        await aws.get('MY_SECRET');
      } catch (e) {
        awsErr = e;
      }
      expect(awsErr).toBeDefined();
      expect(awsErr.message).not.toContain('db-super-password-123');
      expect(awsErr.message).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(awsErr.message).toContain('[truncated]');
      expect(sanitizeErrorBody('Bearer secret-abc')).toBe('Bearer [REDACTED]');
    });

    it('AWS supports SDK v3 Command construction via options.Command / createCommand and detects SDK v3 clients', async () => {
      class FakeGetSecretValueCommand {
        constructor(input) {
          this.input = input;
          this.isV3Command = true;
        }
      }

      const v3Client = {
        config: {},
        middlewareStack: {},
        send: vi.fn(async (cmd) => {
          expect(cmd).toBeInstanceOf(FakeGetSecretValueCommand);
          expect(cmd.input).toEqual({ SecretId: 'v3-secret' });
          return { SecretString: 'v3-secret-value' };
        }),
      };

      const provider = new AwsSecretProvider({
        client: v3Client,
        Command: FakeGetSecretValueCommand,
      });

      expect(await provider.get('v3-secret')).toBe('v3-secret-value');
      expect(v3Client.send).toHaveBeenCalledTimes(1);
    });
  });

  describe('WI-CORE-22: Atomic Redis Rate Limit Store', () => {
    it('uses atomic Lua script via client.eval when supported (ioredis & node-redis v4)', async () => {
      const ioredisClient = {
        eval: vi.fn().mockResolvedValue(4),
      };
      const store1 = new RedisRateLimitStore({ client: ioredisClient, prefix: 'rl:' });
      const res1 = await store1.increment('ip1', 60000);
      expect(res1.totalHits).toBe(4);
      expect(ioredisClient.eval).toHaveBeenCalledTimes(1);
      expect(ioredisClient.eval.mock.calls[0][1]).toBe(1);
      expect(ioredisClient.eval.mock.calls[0][2]).toBe('rl:ip1');

      const nodeRedisV4Client = {
        zRemRangeByScore: vi.fn(),
        eval: vi.fn().mockResolvedValue(7),
      };
      const store2 = new RedisRateLimitStore({ client: nodeRedisV4Client, prefix: 'rl:' });
      const res2 = await store2.increment('ip2', 60000);
      expect(res2.totalHits).toBe(7);
      expect(nodeRedisV4Client.eval).toHaveBeenCalledTimes(1);
      expect(nodeRedisV4Client.eval.mock.calls[0][1]).toMatchObject({ keys: ['rl:ip2'] });
    });

    it('uses atomic MULTI/EXEC for fixed-bucket incr+pexpire and over sendCommand', async () => {
      const multiCounter = {
        incr: vi.fn().mockReturnThis(),
        pexpire: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 2], [null, 1]]),
      };
      const counterClient = { multi: vi.fn().mockReturnValue(multiCounter) };
      const store1 = new RedisRateLimitStore({ client: counterClient, prefix: 'rl:' });
      const res1 = await store1.increment('k1', 10000);
      expect(res1.totalHits).toBe(2);
      expect(multiCounter.incr).toHaveBeenCalledTimes(1);
      expect(multiCounter.pexpire).toHaveBeenCalledTimes(1);

      const sentCommands = [];
      const rawClient = {
        sendCommand: vi.fn(async (args) => {
          sentCommands.push(args[0]);
          if (args[0] === 'EXEC') return [0, 1, 5, 1];
          return 'OK';
        }),
      };
      const store2 = new RedisRateLimitStore({ client: rawClient, prefix: 'rl:' });
      const res2 = await store2.increment('k2', 10000);
      expect(res2.totalHits).toBe(5);
      expect(sentCommands).toEqual(['MULTI', 'ZREMRANGEBYSCORE', 'ZADD', 'ZCARD', 'PEXPIRE', 'EXEC']);
    });

    it('heals immortal keys when incr fallback detects pttl < 0', async () => {
      const mockClient = {
        incr: vi.fn().mockResolvedValue(5), // Not 1, simulating missed first pexpire
        pttl: vi.fn().mockResolvedValue(-1), // Immortal key!
        pexpire: vi.fn().mockResolvedValue(1),
      };

      const store = new RedisRateLimitStore({ client: mockClient, prefix: 'rl:' });
      const res = await store.increment('immortal-key', 15000);

      expect(res.totalHits).toBe(5);
      expect(mockClient.pttl).toHaveBeenCalledTimes(1);
      expect(mockClient.pexpire).toHaveBeenCalledTimes(1);
    });
  });
});
