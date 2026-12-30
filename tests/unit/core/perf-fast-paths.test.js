'use strict';

import { describe, it, expect, vi, afterEach } from 'vitest';
import EventEmitter from 'events';

const {
  scheduleCoarseTimeout,
  cancelCoarseTimeout,
  createTimeoutMiddleware,
} = require('../../../core/utils/timeout');
const { MemoryRateLimitStore } = require('../../../core/rate-limit/stores/memory');
const { AuthManager } = require('../../../core/auth/manager');
const { createAuthMiddleware } = require('../../../core/auth/middleware');
const validation = require('../../../core/validation');
const {
  descriptorToZod,
  compileServiceSchema,
  validateServiceInput,
} = require('../../../core/services/validator');
const { detectLocale, createTranslator } = require('../../../src/file-router');
const { createMetricsRegistry } = require('../../../core/metrics');
const webspresso = require('../../../index');

describe('Performance fast-path branch coverage & regressions', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Coarse timer wheel (core/utils/timeout.js)', () => {
    it('handles < 1000ms native timers and >= 1000ms coarse wheel timers, firing and cancelling cleanly', () => {
      vi.useFakeTimers();

      // Native path (< 1000ms): fires
      const fastFn = vi.fn();
      const fastHandle = scheduleCoarseTimeout(50, fastFn);
      vi.advanceTimersByTime(60);
      expect(fastFn).toHaveBeenCalledTimes(1);
      cancelCoarseTimeout(fastHandle);
      cancelCoarseTimeout(null);

      // Native path (< 1000ms): cancelled before firing
      const fastCancelFn = vi.fn();
      const fastCancelHandle = scheduleCoarseTimeout(200, fastCancelFn);
      cancelCoarseTimeout(fastCancelHandle);
      vi.advanceTimersByTime(300);
      expect(fastCancelFn).not.toHaveBeenCalled();

      // Coarse wheel path (>= 1000ms): fires on tick and stops interval when drained
      const coarseFn = vi.fn();
      const coarseHandle = scheduleCoarseTimeout(1000, coarseFn);
      vi.advanceTimersByTime(1250);
      expect(coarseFn).toHaveBeenCalledTimes(1);
      cancelCoarseTimeout(coarseHandle);

      // Coarse wheel path (>= 1000ms): cancelled before firing
      const coarseCancelFn = vi.fn();
      const coarseCancelHandle = scheduleCoarseTimeout(1500, coarseCancelFn);
      cancelCoarseTimeout(coarseCancelHandle);
      cancelCoarseTimeout(coarseCancelHandle); // idempotent double cancel
      vi.advanceTimersByTime(2000);
      expect(coarseCancelFn).not.toHaveBeenCalled();

      // Coarse wheel callback throwing does not break the wheel
      const throwingHandle = scheduleCoarseTimeout(1000, () => {
        throw new Error('boom');
      });
      const siblingFn = vi.fn();
      scheduleCoarseTimeout(1000, siblingFn);
      vi.advanceTimersByTime(1300);
      expect(siblingFn).toHaveBeenCalledTimes(1);
      cancelCoarseTimeout(throwingHandle);
    });

    it('aborts state.controller on premature client close when req.signal was accessed', () => {
      const mw = createTimeoutMiddleware(5000);
      const req = new EventEmitter();
      const res = new EventEmitter();
      res.writableEnded = false;
      const next = vi.fn();

      mw(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);

      const signal = req.signal;
      expect(signal.aborted).toBe(false);

      // Premature close without writableEnded should abort signal
      res.emit('close');
      expect(signal.aborted).toBe(true);
    });

    it('does not throw on premature client close when req.signal was never accessed', () => {
      const mw = createTimeoutMiddleware(5000);
      const req = new EventEmitter();
      const res = new EventEmitter();
      res.writableEnded = false;
      const next = vi.fn();

      mw(req, res, next);
      expect(() => res.emit('close')).not.toThrow();
    });
  });

  describe('MemoryRateLimitStore HitBucket & compaction (core/rate-limit/stores/memory.js)', () => {
    it('upgrades legacy array entries, compacts dead prefix, evicts on maxKeys, decrements, and sweeps', async () => {
      const store = new MemoryRateLimitStore({
        cleanupIntervalMs: 60_000,
        maxKeys: 4,
        maxHitsPerKey: 100,
      });

      try {
        const now = Date.now();

        // Legacy array upgrade path
        store.hits.set('legacy', [now - 10]);
        const upgraded = store.incrementSync('legacy', 60_000);
        expect(upgraded.totalHits).toBe(2);
        expect(store.hits.get('legacy').length).toBe(2);

        // Dead prefix compaction path (head >= 64 && head * 2 >= len)
        const oldHits = Array.from({ length: 70 }, () => now - 10_000);
        oldHits.push(now - 5);
        store.hits.set('compact', oldHits);
        const compacted = store.incrementSync('compact', 1000);
        expect(compacted.totalHits).toBe(2);
        expect(store.hits.get('compact').head).toBe(0);
        expect(store.hits.get('compact').length).toBe(2);

        // All-expired reset path
        store.hits.set('expired', [now - 10_000, now - 9_000]);
        const resetRes = store.incrementSync('expired', 1000);
        expect(resetRes.totalHits).toBe(1);

        // maxKeys eviction & recency refresh (hits.size >= maxKeys >> 1)
        store.incrementSync('k1', 60_000);
        store.incrementSync('k2', 60_000);
        store.incrementSync('k3', 60_000);
        expect(store.hits.size).toBeLessThanOrEqual(4);

        // Decrement on HitBucket, legacy array, and missing key
        await store.decrement('missing');
        store.hits.set('arr-dec', [now]);
        await store.decrement('arr-dec');
        expect(store.hits.has('arr-dec')).toBe(false);

        await store.decrement('k3');
        expect(store.hits.has('k3')).toBe(false);

        // Sweep null, empty bucket, stale, and fresh entries
        store.hits.set('null-entry', null);
        store.hits.set('empty-arr', []);
        store.hits.set('stale-arr', [now - 999_999]);
        store.sweep();
        expect(store.hits.has('null-entry')).toBe(false);
        expect(store.hits.has('empty-arr')).toBe(false);
        expect(store.hits.has('stale-arr')).toBe(false);
      } finally {
        store.destroy();
      }
    });
  });

  describe('Auth middleware stateless Bearer bypass & cookie fast-path (core/auth/middleware.js)', () => {
    it('bypasses express-session on stateless Bearer requests without session cookie', () => {
      const authManager = new AuthManager({
        findUserById: async () => null,
        findUserByCredentials: async () => null,
        session: { secret: 'a-very-strong-test-secret-for-unit-tests-1234', name: 'ws.sid' },
      });
      const { session: sessionMiddleware, cookie: cookieMiddleware } = createAuthMiddleware(authManager);

      // Stateless Bearer without cookie header -> bypasses express-session
      const reqBearer = { headers: { authorization: 'Bearer fake.jwt.token' } };
      const resBearer = { getHeader: () => undefined, setHeader: () => {} };
      const nextBearer = vi.fn();
      sessionMiddleware(reqBearer, resBearer, nextBearer);
      expect(nextBearer).toHaveBeenCalledTimes(1);
      expect(reqBearer.session).toBeUndefined();

      // Lowercase bearer with unrelated cookie -> still bypasses
      const reqLower = { headers: { Authorization: 'bearer fake.jwt.token', cookie: 'theme=dark' } };
      const nextLower = vi.fn();
      sessionMiddleware(reqLower, resBearer, nextLower);
      expect(nextLower).toHaveBeenCalledTimes(1);
      expect(reqLower.session).toBeUndefined();

      // Cookie middleware fast-path when no cookie header
      const reqNoCookie = { headers: {} };
      const nextCookie = vi.fn();
      cookieMiddleware(reqNoCookie, resBearer, nextCookie);
      expect(nextCookie).toHaveBeenCalledTimes(1);
      expect(reqNoCookie.cookies).toEqual({});
      expect(reqNoCookie.signedCookies).toEqual({});
      expect(reqNoCookie.secret).toBe('a-very-strong-test-secret-for-unit-tests-1234');

      // Cookie middleware when req.cookies already populated
      const reqPreParsed = { headers: { cookie: 'a=1' }, cookies: { a: '1' } };
      const nextPre = vi.fn();
      cookieMiddleware(reqPreParsed, resBearer, nextPre);
      expect(nextPre).toHaveBeenCalledTimes(1);
      expect(reqPreParsed.signedCookies).toEqual({});
    });
  });

  describe('Lazy Zod validation & service descriptors (core/validation & core/services/validator)', () => {
    it('lazily loads zod, exposes ZodError.errors, and validates all descriptor types', async () => {
      const z = validation.z;
      expect(typeof z.object).toBe('function');

      // applySchema fast-paths (null, empty, valid, invalid)
      const reqEmpty = { body: {}, params: {}, query: {} };
      validation.applySchema(reqEmpty, null);
      expect(reqEmpty.input.body).toBeUndefined();

      const reqNoFields = { body: {}, params: {}, query: {} };
      validation.applySchema(reqNoFields, {});
      expect(reqNoFields.input.body).toBeUndefined();

      const reqValid = { body: { name: 'Ada' }, params: {}, query: {} };
      validation.applySchema(reqValid, { body: z.object({ name: z.string() }) });
      expect(reqValid.input.body.name).toBe('Ada');

      const parsed = z.string().safeParse(123);
      expect(parsed.success).toBe(false);
      expect(Array.isArray(parsed.error.issues)).toBe(true);

      // Service descriptor compilation across all primitive types
      const types = ['string', 'number', 'boolean', 'email', 'uuid', 'nanoid', 'array', 'object', 'date', 'function', 'any', 'string?'];
      for (const t of types) {
        expect(descriptorToZod(t)).toBeTruthy();
      }

      const compiled = compileServiceSchema({
        name: 'string',
        age: { type: 'number', optional: true },
        custom: (v) => typeof v === 'string',
        fallback: 42,
      });
      const out = await validateServiceInput(compiled, { name: 'Ada', custom: 'ok', fallback: 'x' });
      expect(out.name).toBe('Ada');
    });
  });

  describe('i18n detectLocale & translation resolution (src/file-router.js)', () => {
    it('handles query URL, own mock query, header, Accept-Language, and memoized dotted keys', () => {
      const supported = new Set(['en', 'tr', 'de']);

      expect(detectLocale({ url: '/?lang=tr', query: { lang: 'tr' }, headers: {} }, supported, 'en')).toBe('tr');
      expect(detectLocale({ url: '/', query: { lang: 'de' }, headers: {} }, supported, 'en')).toBe('de');
      expect(detectLocale({ url: '/', headers: { 'x-webspresso-locale': 'tr' } }, supported, 'en')).toBe('tr');
      expect(detectLocale({ url: '/', headers: { 'accept-language': 'de-DE,de;q=0.9,en;q=0.5' } }, supported, 'en')).toBe('de');
      expect(detectLocale({ url: '/', headers: {} }, supported, 'en')).toBe('en');

      const t = createTranslator(
        { nested: { deep: { msg: 'Merhaba {{name}}' } } },
        { locale: 'tr', fallbackTranslations: { flat: 'Hello', nested: { deep: { msg: 'Hi {{name}}' } } } }
      );

      expect(t('nested.deep.msg', { name: 'Ali' })).toBe('Merhaba Ali');
      expect(t('nested.deep.msg', { name: 'Veli' })).toBe('Merhaba Veli'); // cache hit
      expect(t('flat')).toBe('Hello'); // fallback to default locale
      expect(t('missing.dotted.key')).toBe('missing.dotted.key'); // miss memo
      expect(t('missing.dotted.key')).toBe('missing.dotted.key'); // miss memo hit
      expect(t('__proto__.polluted')).toBe('__proto__.polluted');
    });
  });

  describe('Metrics unlabeled fast-paths & lazy root barrel (core/metrics & index.js)', () => {
    it('exercises unlabeled and labeled Counter/Gauge/Histogram and root barrel lazy getters', () => {
      const reg = createMetricsRegistry();
      const c = reg.counter('test_counter', 'help');
      c.inc();
      c.inc({ env: 'test' }, 2);

      const g = reg.gauge('test_gauge', 'help');
      g.set(10);
      g.inc(5);
      g.dec(3);
      g.set({ env: 'test' }, 7);
      g.inc({ env: 'test' }, 2);
      g.dec({ env: 'test' }, 1);

      const h = reg.histogram('test_hist', 'help', [0.1, 1]);
      h.observe(0.05);
      h.observe({ env: 'test' }, 0.5);

      const prom = reg.formatPrometheus();
      expect(prom).toContain('test_counter 1');
      expect(prom).toContain('test_gauge 12');
      expect(prom).toContain('test_hist_count 1');
      expect(reg.formatJson()).toBeTruthy();

      // Root barrel lazy getters (first access + cached second access for every lazyMod)
      const rootKeys = [
        'createCoreApp', 'CoreApp', 'resolveClientRuntime', 'CLIENT_RUNTIME_BASE',
        'context', 'appContext', 'requestContext', 'attachDbMiddleware', 'getAppContext', 'getDb', 'hasDb',
        'getShutdownManager', 'hasShutdownManager', 'getServiceRegistry', 'hasServiceRegistry', 'getCache', 'hasCache',
        'resetAppContext', 'setAppContext', 'requestContextStorage', 'runWithContext', 'withContext', 'getContext',
        'useContext', 'useDb', 'useAuth', 'useUser', 'useLogger', 'useReq', 'useRes', 'useParams', 'useQuery',
        'useService', 'useQueue', 'useCache', 'useBreaker', 'useTransaction',
        'services', 'createServiceRegistry', 'defineService', 'service', 'ServiceRegistry', 'memoize', 'parseTtlMs',
        'stableCacheKey', 'sanitizeInput', 'maskSensitiveData', 'discoverServices', 'filePathToServiceName',
        'toCamelCase', 'validateServiceInput', 'executeService',
        'ShutdownManager', 'NodeHttpAdapter',
        'errors', 'WebspressoError', 'HttpError', 'BadRequestError', 'UnauthorizedError', 'ForbiddenError',
        'NotFoundError', 'MethodNotAllowedError', 'ConflictError', 'PayloadTooLargeError', 'UnsupportedMediaTypeError',
        'UnprocessableEntityError', 'RequestTimeoutError', 'TooManyRequestsError', 'ServiceUnavailableError',
        'GatewayTimeoutError', 'CircuitBreakerOpenError', 'CircuitBreakerTimeoutError', 'ValidationError',
        'ConfigurationError', 'PluginError', 'SecurityError', 'RequestError', 'RequestAbortedError',
        'RouterError', 'RouteNotFoundError', 'RouteGenerationError', 'normalizeError', 'toErrorResponseObject',
        'mountPages', 'filePathToRoute', 'extractMethodFromFilename', 'isRouteGroupSegment', 'stripRouteGroups',
        'scanDirectory', 'loadI18n', 'createTranslator', 'detectLocale', 'parseNjkFrontmatter',
        'frontmatterToPatches', 'loadNjkRouteTemplate', 'clearNjkFrontmatterCaches',
        'createHelpers', 'utils', 'AssetManager', 'configureAssets', 'getAssetManager',
        'PluginManager', 'createPluginManager', 'getPluginManager', 'resetPluginManager',
        'definePage', 'page', 'defineApi', 'api', 'defineModule', 'module',
        'scanRoutes', 'discoverAppRoutes', 'generateRouteManifest', 'loadRouteManifest', 'parseFileRoute',
        'compileRouteTable', 'RouteTable', 'mountDiscoveredRoutes',
        'cascading', 'getDirectoryChain', 'templateHasExtends', 'findCascadingMiddlewareFiles',
        'loadCascadingMiddlewares', 'runMiddleware', 'runMiddlewareChain', 'findCascadingLayouts',
        'executeCascadingLayoutLoads', 'applyCascadingLayouts', 'findNearestErrorBoundary',
        'findNearestLoadingTemplate', 'clearCascadingCaches',
        'resolveMiddlewares', 'translateValidationIssues', 'getTranslatorForRequest',
        'HttpAdapter', 'ExpressHttpAdapter', 'createExpressHttpAdapter', 'HonoHttpAdapter', 'createHonoHttpAdapter',
        'runMiddlewares', 'createPipelineRunner', 'enrichRouteError', 'executeApiPipeline', 'executePagePipeline',
        'createFlashMiddleware', 'normalizeErrors', 'renderField', 'renderFormFor',
        'Bouncer', 'createBouncer', 'createBouncerMiddleware',
        'definePolicy', 'defineGate', 'can', 'cannot', 'authorize',
        'EventDispatcher', 'createEventDispatcher', 'events', 'Signal', 'defineSignal', 'defineListener', 'loadListeners',
        'fetchWithTimeout', 'safeCompare', 'sha256', 'hmacSha256', 'randomToken', 'randomId',
        'base64UrlEncode', 'base64UrlDecode', 'escapeHtml', 'unescapeHtml',
        'walkDirectory', 'walkDirectoryDetailed', 'stripTrailingSlash', 'ensureLeadingSlash',
        'ensureTrailingSlash', 'stripLeadingSlash', 'joinUrl', 'escapeRegExp', 'escapeRegex', 'globToRegExp',
        'parseDurationSec', 'parseDuration', 'parseDurationMs', 'sleep',
        'safeJsonParse', 'safeJsonStringify', 'isValidJson',
        'toSnakeCase', 'snakeToCamel', 'camelToSnake', 'toKebabCase', 'toPascalCase',
        'ensureArray', 'pick', 'omit', 'deepClone',
        'DEFAULT_TIMEOUTS', 'normalizeTimeouts', 'withTimeout', 'createTimeoutMiddleware', 'TimeoutError',
        'defineFragment', 'apiResult', 'isApiResultEnvelope', 'sendApiResult',
      ];
      for (const k of rootKeys) {
        expect(webspresso[k]).toBeDefined();
        expect(webspresso[k]).toBeDefined(); // hit cached branch
      }
    });
  });

  describe('Template helpers & AssetManager comprehensive branch coverage (src/helpers.js)', () => {
    it('exercises date, formatting, URL, asset, flash, form, stack, and security helpers', () => {
      const { createHelpers, utils, AssetManager } = require('../../../src/helpers');

      // AssetManager paths
      const am = new AssetManager({
        version: '2.0.0',
        prefix: 'https://cdn.example.com/',
        manifest: { 'app.js': 'app.abc123.js', '/styles.css': '/styles.xyz.css' },
      });
      expect(am.resolve('/app.js')).toContain('cdn.example.com');
      expect(am.resolve('/styles.css')).toContain('styles');
      expect(am.resolve('')).toContain('cdn.example.com');
      expect(am.css('/styles.css', { media: 'screen', crossorigin: 'anonymous', integrity: 'sha384-x' })).toContain('<link');
      expect(am.js('/app.js', { defer: true, async: false, type: 'module', nonce: 'n1', crossorigin: true })).toContain('<script');
      expect(am.img('/pic.png', { alt: 'A "quote" & <tag>', width: 100, height: 50, lazy: true, class: 'hero' })).toContain('<img');
      expect(am.img('/pic.png', { lazy: false })).toContain('<img');

      const amNoVer = new AssetManager({ version: null, prefix: '' });
      expect(amNoVer.resolve('/plain.css')).toBe('/plain.css');
      expect(amNoVer.resolve('/plain.css?a=1')).toBe('/plain.css?a=1');

      // createHelpers with rich req/res/locals
      const req = {
        url: '/blog/hello?page=2&tag=js&empty=',
        originalUrl: '/blog/hello?page=2&tag=js&empty=',
        path: '/blog/hello',
        protocol: 'https',
        hostname: 'example.com',
        query: { page: '2', tag: 'js' },
        params: { slug: 'hello' },
        headers: { host: 'example.com', 'x-custom': 'val', 'user-agent': 'vitest' },
        get(name) { return this.headers[String(name).toLowerCase()]; },
        csrfToken: () => 'tok-123',
        bouncer: {
          allowsSync: (ability) => ability === 'edit',
          deniesSync: (ability) => ability !== 'edit',
        },
        flags: {
          isEnabled: (name) => name === 'beta',
          getVariant: (name) => (name === 'beta' ? 'v2' : null),
        },
        oldInput: { title: 'Draft' },
        validationErrors: { title: ['Too short'], email: ['Invalid'] },
        flashMessages: { success: ['Saved!'], info: ['Hello'] },
        session: {
          _flash: { success: ['Saved!'], info: 'Hello' },
          _oldInput: { title: 'Draft' },
          _errors: { title: ['Too short'], email: 'Invalid' },
        },
      };
      const res = {
        locals: {
          cspNonce: 'nonce-abc',
          flash: { success: ['Saved!'] },
          oldInput: { title: 'Draft' },
          errors: { title: ['Too short'], email: ['Invalid'] },
        },
      };

      const h = createHelpers({ req, res, locale: 'en', t: (k) => k });

      // Formatting helpers
      expect(utils.slugify('Hello, World! Türkçe 123')).toBeTruthy();
      expect(utils.slugify('')).toBe('');
      expect(utils.truncate('Hello world from webspresso', 10)).toContain('...');
      expect(utils.truncate('Short', 20)).toBe('Short');
      expect(utils.truncate('', 10)).toBe('');
      expect(utils.prettyBytes(0)).toBe('0 B');
      expect(utils.prettyBytes(512)).toContain('B');
      expect(utils.prettyBytes(1536)).toContain('KB');
      expect(utils.prettyBytes(2 * 1024 * 1024)).toContain('MB');
      expect(utils.prettyBytes(3 * 1024 * 1024 * 1024)).toContain('GB');
      expect(utils.prettyBytes(2 * 1024 ** 4)).toContain('TB');
      expect(utils.prettyMs(500)).toContain('ms');
      expect(utils.prettyMs(2500)).toContain('s');
      expect(utils.prettyMs(90_000)).toContain('m');
      expect(utils.prettyMs(7_200_000)).toContain('h');
      expect(utils.prettyMs(172_800_000)).toContain('h');

      // URL / Path / Query / Header helpers
      expect(h.path()).toBe('/blog/hello');
      expect(h.isPath('/blog/hello')).toBe(true);
      expect(h.isPath('/blog/*')).toBe(true);
      expect(h.isPath('/other')).toBe(false);
      expect(h.q('page')).toBe('2');
      expect(h.q('missing', 'def')).toBe('def');
      expect(h.param('slug')).toBe('hello');
      expect(h.param('missing', 'x')).toBe('x');
      expect(h.hdr('x-custom')).toBe('val');
      expect(h.hdr('x-missing', 'd')).toBe('d');
      expect(h.url('/about', { ref: 'nav', empty: undefined })).toContain('/about');
      expect(h.fullUrl('/about')).toContain('/about');
      expect(h.localeUrl('tr')).toContain('lang=tr');
      expect(h.canonical()).toContain('/blog/hello');
      expect(h.jsonld({ '@type': 'Article', headline: '</script><script>' })).toContain('application/ld+json');

      // Date helpers (cached Intl formatters + arithmetic + relative)
      const d1 = new Date('2026-06-15T12:30:00Z');
      const d2 = new Date('2026-06-20T12:30:00Z');
      expect(h.date(d1)).toBeTruthy();
      expect(h.date(null)).toBeTruthy();
      expect(h.date('invalid-date')).toBeTruthy();
      expect(h.dateFormat(d1, 'YYYY-MM-DD HH:mm:ss')).toContain('2026');
      expect(h.dateFormat(d1, 'short')).toBeTruthy();
      expect(h.dateFormat(d1, 'medium')).toBeTruthy();
      expect(h.dateFormat(d1, 'long')).toBeTruthy();
      expect(h.dateFormat(d1, 'full')).toBeTruthy();
      expect(h.dateFormat(d1, 'YYYY-MM-DD')).toContain('2026-06-15');
      expect(typeof h.dateFormat(null)).toBe('string');
      expect(h.dateFromNow(new Date(Date.now() - 5000))).toBeTruthy();
      expect(h.dateFromNow(new Date(Date.now() - 120_000))).toBeTruthy();
      expect(h.dateFromNow(new Date(Date.now() - 7_200_000))).toBeTruthy();
      expect(h.dateFromNow(new Date(Date.now() - 86_400_000 * 3))).toBeTruthy();
      expect(h.dateFromNow(new Date(Date.now() + 86_400_000 * 3))).toBeTruthy();
      expect(h.dateAgo(new Date(Date.now() - 60_000))).toBeTruthy();
      expect(h.dateUntil(new Date(Date.now() + 60_000))).toBeTruthy();
      expect(h.dateIsBefore(d1, d2)).toBe(true);
      expect(h.dateIsAfter(d2, d1)).toBe(true);
      expect(h.dateIsSame(d1, d1, 'day')).toBe(true);
      expect(h.dateIsSame(d1, d2, 'month')).toBe(true);
      expect(h.dateIsSame(d1, d2, 'year')).toBe(true);
      expect(h.dateDiff(d2, d1, 'days')).toBe(5);
      expect(h.dateDiff(d2, d1, 'hours')).toBe(120);
      expect(h.dateDiff(d2, d1, 'minutes')).toBe(7200);
      expect(h.dateDiff(d2, d1, 'seconds')).toBe(432000);
      expect(h.dateAdd(d1, 2, 'days')).toBeTruthy();
      expect(h.dateAdd(d1, 2, 'hours')).toBeTruthy();
      expect(h.dateAdd(d1, 2, 'minutes')).toBeTruthy();
      expect(h.dateAdd(d1, 2, 'months')).toBeTruthy();
      expect(h.dateAdd(d1, 1, 'years')).toBeTruthy();
      expect(h.dateSubtract(d2, 2, 'days')).toBeTruthy();
      expect(h.dateStartOf(d1, 'day')).toBeTruthy();
      expect(h.dateStartOf(d1, 'month')).toBeTruthy();
      expect(h.dateStartOf(d1, 'year')).toBeTruthy();
      expect(h.dateEndOf(d1, 'day')).toBeTruthy();
      expect(h.dateEndOf(d1, 'month')).toBeTruthy();
      expect(h.dateEndOf(d1, 'year')).toBeTruthy();

      // Stacks, CSRF, Flash, Form state, Flags, Bouncer, Nonce, ClientContext
      h.push('scripts', '<script>1</script>');
      h.push('scripts', '<script>2</script>');
      expect(String(h.stack('scripts'))).toContain('<script>1</script>');
      expect(String(h.stack('empty-stack'))).toBe('');
      expect(String(h.csrf())).toContain('tok-123');
      expect(h.nonce()).toBe('nonce-abc');
      expect(h.old('title', 'fallback')).toBeTruthy();
      expect(h.old('missing', 'fallback')).toBe('fallback');
      expect(typeof h.hasError('title')).toBe('boolean');
      expect(Array.isArray(h.errors('title'))).toBe(true);
      expect(h.allErrors()).toBeDefined();
      expect(typeof h.hasFlash('success')).toBe('boolean');
      h.flash('success');
      expect(typeof h.hasFeature('beta')).toBe('boolean');
      h.flag('beta');
      expect(typeof h.can('edit')).toBe('boolean');
      expect(typeof h.cannot('delete')).toBe('boolean');
      expect(String(h.clientContext({ user: 'ada' }))).toContain('ada');
      expect(h.asset('/app.js')).toBeTruthy();
      expect(String(h.css('/app.css'))).toContain('<link');
      expect(String(h.js('/app.js'))).toContain('<script');
      expect(String(h.img('/a.png', { alt: 'a' }))).toContain('<img');
    });
  });

  describe('HonoHttpAdapter compat req/res branch coverage (core/http/hono-adapter.js)', () => {
    it('handles status, json, send, html, redirect, headers, cookies, and error handling', async () => {
      const { createHonoHttpAdapter } = require('../../../core/http');
      const adapter = createHonoHttpAdapter();

      adapter.get('/json', (req, res) => {
        res.setHeader('X-One', '1');
        res.cookie('sid', 'abc', { httpOnly: true, secure: true, sameSite: 'strict', path: '/', maxAge: 60000, domain: 'example.com', expires: new Date(Date.now() + 60000) });
        res.clearCookie('old');
        res.status(201).json({
          ok: true,
          q: req.query.foo,
          hdr: req.get('x-test'),
          method: req.method,
          path: req.path,
        });
      });

      adapter.get('/html', (req, res) => {
        res.type('html').send('<h1>Hi</h1>');
      });

      adapter.get('/redirect', (req, res) => {
        res.redirect(301, '/html');
      });

      adapter.get('/status-only', (req, res) => {
        res.status(204).end();
      });

      adapter.post('/echo', (req, res) => {
        res.json({ body: req.body });
      });

      const r1 = await adapter.fetch(new Request('http://localhost/json?foo=bar', { headers: { 'x-test': 'yes' } }));
      expect(r1.status).toBe(201);
      expect(await r1.json()).toMatchObject({ ok: true, q: 'bar', hdr: 'yes' });

      const r2 = await adapter.fetch(new Request('http://localhost/html'));
      expect(r2.status).toBe(200);
      expect(await r2.text()).toBe('<h1>Hi</h1>');

      const r3 = await adapter.fetch(new Request('http://localhost/redirect'));
      expect(r3.status).toBe(301);
      expect(r3.headers.get('location')).toBe('/html');

      const r4 = await adapter.fetch(new Request('http://localhost/status-only'));
      expect(r4.status).toBe(204);

      const r5 = await adapter.fetch(new Request('http://localhost/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hello: 'world' }),
      }));
      expect(r5.status).toBe(200);
    });
  });

  describe('Wave 2-5 Structural Fast-Paths (sendHtml, lazy session, runWithContext, static, redirect, safeClone)', () => {
    it('covers fastSendHtml (string, Buffer fallback, HEAD, ETag 304) and production serveStatic fast-path', async () => {
      const fs = require('fs');
      const path = require('path');
      const os = require('os');
      const request = require('supertest');
      const { createApp } = require('../../../index.js');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-wave5-'));
      const pagesDir = path.join(tmpDir, 'pages');
      const publicDir = path.join(tmpDir, 'public');
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.mkdirSync(publicDir, { recursive: true });
      fs.writeFileSync(path.join(pagesDir, 'index.njk'), '<h1>Home</h1>');
      fs.writeFileSync(path.join(publicDir, 'hello.txt'), 'static-ok');

      try {
        const app = createApp({ pagesDir, publicDir, logging: false, isDev: false });
        app.get('/buf-html', (req, res) => res.sendHtml(Buffer.from('<p>buf</p>')));
        app.post('/post-static', (req, res) => res.json({ ok: true }));

        // SSR GET + ETag 304 + HEAD
        const r1 = await request(app).get('/');
        expect(r1.status).toBe(200);
        expect(r1.text).toContain('Home');
        const etag = r1.headers.etag;
        if (etag) {
          const r304 = await request(app).get('/').set('If-None-Match', etag);
          expect(r304.status).toBe(304);
        }
        const rHead = await request(app).head('/');
        expect(rHead.status).toBe(200);

        // Non-string sendHtml fallback
        const rBuf = await request(app).get('/buf-html');
        expect(rBuf.status).toBe(200);

        // Static file hit, %-encoded static path, and POST bypass
        const rStatic = await request(app).get('/hello.txt');
        expect(rStatic.status).toBe(200);
        expect(rStatic.text).toBe('static-ok');

        const rEnc = await request(app).get('/hello%2Etxt');
        expect(rEnc.status).toBe(200);

        const rPost = await request(app).post('/post-static').send({});
        expect(rPost.status).toBe(200);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('covers lazy express-session prototype getters/setters and runWithContext same-store fast-path', async () => {
      const express = require('express');
      const fs = require('fs');
      const path = require('path');
      const os = require('os');
      const request = require('supertest');
      const { createAuth, setupAuthMiddleware } = require('../../../core/auth');
      const { runWithContext, getContext } = require('../../../core/context/request');

      // runWithContext same-store bypass (both 2-arg and 4-arg)
      const sharedCtx = { reqId: 'ctx-1' };
      const nestedResult = runWithContext(sharedCtx, () => {
        const direct2 = runWithContext(sharedCtx, () => getContext().reqId);
        const direct4 = runWithContext(sharedCtx, (a, b) => `${getContext().reqId}:${a}:${b}`, 'x', 'y');
        return `${direct2}|${direct4}`;
      });
      expect(nestedResult).toBe('ctx-1|ctx-1:x:y');

      // Lazy session materialization via req.session, req.sessionID, req.sessionStore and setters
      const auth = createAuth({
        findUserById: async () => null,
        findUserByCredentials: async () => null,
        session: { secret: 'test-lazy-session-secret-1234567890', saveUninitialized: false },
        jwt: { secret: 'test-lazy-jwt-secret-1234567890' },
      });
      const app = express();
      setupAuthMiddleware(app, auth);

      app.get('/anon', (req, res) => res.json({ lazy: Boolean(req._wsLazySession), user: req.user }));
      app.get('/touch-sid', (req, res) => res.json({ hasSid: Boolean(req.sessionID), hasStore: Boolean(req.sessionStore) }));
      app.get('/write-session', (req, res) => {
        req.session.theme = 'dark';
        res.json({ theme: req.session.theme });
      });
      app.get('/override-session', (req, res) => {
        req.session = { custom: true };
        req.sessionID = 'custom-sid';
        req.sessionStore = { custom: true };
        res.json({ custom: req.session.custom, sid: req.sessionID, store: req.sessionStore.custom });
      });

      const rAnon = await request(app).get('/anon');
      expect(rAnon.body).toEqual({ lazy: true, user: null });

      const rSid = await request(app).get('/touch-sid');
      expect(rSid.body).toEqual({ hasSid: true, hasStore: true });

      const rWrite = await request(app).get('/write-session');
      expect(rWrite.body).toEqual({ theme: 'dark' });

      const rOverride = await request(app).get('/override-session');
      expect(rOverride.body).toEqual({ custom: true, sid: 'custom-sid', store: true });
    });

    it('covers redirectMiddleware O(1) rawUrl & Hono URL fast-paths and safeClone deep/exotic fallbacks', () => {
      const { redirectPlugin } = require('../../../plugins/redirect');
      const { safeClone } = require('../../../core/services/memoize');

      // redirectPlugin string fast-path: exact match, trailing slash, query preserve, Hono full URL, miss
      const plugin = redirectPlugin({
        rules: [{ from: '/old', to: '/new', status: 301 }],
        preserveQuery: true,
      });
      let mw = null;
      plugin.register({ app: { use(fn) { mw = fn; } } });
      expect(typeof mw).toBe('function');

      const redirects = [];
      const mkRes = () => ({ redirect(s, loc) { redirects.push({ s, loc }); } });
      const next = vi.fn();

      mw({ method: 'GET', url: '/old?a=1', originalUrl: '/old?a=1' }, mkRes(), next);
      mw({ method: 'GET', url: '/old/', originalUrl: '/old/' }, mkRes(), next);
      mw({ method: 'GET', url: 'http://localhost/old', path: '/old', originalUrl: '/old' }, mkRes(), next);
      mw({ method: 'GET', url: '/miss', originalUrl: '/miss' }, mkRes(), next);
      mw({ method: 'POST', url: '/old', originalUrl: '/old' }, mkRes(), next);

      expect(redirects).toEqual([
        { s: 301, loc: '/new?a=1' },
        { s: 301, loc: '/new' },
        { s: 301, loc: '/new' },
      ]);
      expect(next).toHaveBeenCalledTimes(2);

      // safeClone: plain array-of-objects, Date, Buffer, deep > 8 levels, Map/Set
      const buf = Buffer.from('abc');
      const now = new Date('2026-01-01T00:00:00Z');
      const shallow = safeClone({ rows: [{ id: 1, dt: now }, now, 42], buf, dt: now });
      expect(shallow.rows[0].id).toBe(1);
      expect(shallow.buf.toString()).toBe('abc');
      expect(shallow.buf).not.toBe(buf);

      // Deeply nested (>8 levels) falls back cleanly
      let deep = { leaf: 1 };
      for (let i = 0; i < 10; i++) deep = { child: deep };
      const clonedDeep = safeClone(deep);
      expect(clonedDeep).toEqual(deep);
      expect(clonedDeep).not.toBe(deep);

      // Map/Set fallback
      const exotic = { map: new Map([['k', 1]]), set: new Set([1, 2]), re: /abc/gi };
      const clonedExotic = safeClone(exotic);
      expect(clonedExotic.map.get('k')).toBe(1);
      expect(clonedExotic.set.has(2)).toBe(true);
    });

    it('covers core/orm/errors.js driver normalization & semantic error classes + hidden.js multi-hidden & custom-proto toJSON', () => {
      const {
        OrmError,
        UniqueConstraintError,
        ForeignKeyError,
        NotNullError,
        OptimisticLockError,
        normalizeDbError,
      } = require('../../../core/orm/errors');
      const { applyHiddenSerialization } = require('../../../core/orm/hidden');

      // Direct semantic error constructors
      const ormErr = new OrmError('db fail', { model: 'User' });
      expect(ormErr.name).toBe('OrmError');
      expect(ormErr.model).toBe('User');
      expect(new OrmError('plain').code).toBe('ORM_ERROR');

      const optErr = new OptimisticLockError(undefined, { model: 'Post', recordId: 5, expectedVersion: 2 });
      expect(optErr.recordId).toBe(5);
      expect(optErr.expectedVersion).toBe(2);
      expect(new OptimisticLockError().recordId).toBeNull();

      // Already-normalized or null errors pass through
      expect(normalizeDbError(null)).toBeNull();
      expect(normalizeDbError(ormErr)).toBe(ormErr);
      const generic = new Error('network down');
      expect(normalizeDbError(generic)).toBe(generic);

      // Unique constraint across Postgres, SQLite, MySQL, and detail extraction
      expect(normalizeDbError({ code: '23505', detail: 'Key (email)=(a@b.com) already exists.', constraint: 'users_email_uq' }, 'User')).toBeInstanceOf(UniqueConstraintError);
      expect(normalizeDbError({ code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'UNIQUE constraint failed: users.slug' }, 'Post').column).toBe('slug');
      expect(normalizeDbError({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY', message: 'pk' })).toBeInstanceOf(UniqueConstraintError);
      expect(normalizeDbError({ code: 'ER_DUP_ENTRY', message: 'Duplicate entry', column: 'code' })).toBeInstanceOf(UniqueConstraintError);
      expect(normalizeDbError({ errno: 1062, message: 'dup' })).toBeInstanceOf(UniqueConstraintError);
      expect(normalizeDbError({ code: 'SQLITE_CONSTRAINT', message: 'UNIQUE constraint failed: email' })).toBeInstanceOf(UniqueConstraintError);
      expect(normalizeDbError({ message: 'duplicate key value violates unique constraint' })).toBeInstanceOf(UniqueConstraintError);
      expect(normalizeDbError({ code: '23505', detail: 'Key (bad no eq) text Key (id)=(1)' }).column).toBe('id');
      expect(normalizeDbError({ code: '23505', detail: 'Key (unclosed' }).column).toBeNull();

      // Foreign key constraint across Postgres, SQLite, MySQL
      expect(normalizeDbError({ code: '23503', detail: 'Key (author_id)=(99) is not present' }, 'Post')).toBeInstanceOf(ForeignKeyError);
      expect(normalizeDbError({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY', message: 'FOREIGN KEY constraint failed' })).toBeInstanceOf(ForeignKeyError);
      expect(normalizeDbError({ code: 'ER_NO_REFERENCED_ROW', message: 'fk' })).toBeInstanceOf(ForeignKeyError);
      expect(normalizeDbError({ code: 'ER_NO_REFERENCED_ROW_2', message: 'fk' })).toBeInstanceOf(ForeignKeyError);
      expect(normalizeDbError({ code: 'ER_ROW_IS_REFERENCED', message: 'fk' })).toBeInstanceOf(ForeignKeyError);
      expect(normalizeDbError({ code: 'ER_ROW_IS_REFERENCED_2', message: 'fk' })).toBeInstanceOf(ForeignKeyError);
      expect(normalizeDbError({ errno: 1451, message: 'fk' })).toBeInstanceOf(ForeignKeyError);
      expect(normalizeDbError({ errno: 1452, message: 'fk' })).toBeInstanceOf(ForeignKeyError);
      expect(normalizeDbError({ code: 'SQLITE_CONSTRAINT', message: 'FOREIGN KEY constraint failed: posts.cat_id' }, 'Post').column).toBe('cat_id');
      expect(normalizeDbError({ message: 'violates foreign key constraint' })).toBeInstanceOf(ForeignKeyError);

      // NOT NULL constraint across Postgres, SQLite, MySQL
      expect(normalizeDbError({ code: '23502', column: 'title' }, 'Post')).toBeInstanceOf(NotNullError);
      expect(normalizeDbError({ code: 'SQLITE_CONSTRAINT_NOTNULL', message: 'NOT NULL constraint failed: posts.title' })).toBeInstanceOf(NotNullError);
      expect(normalizeDbError({ code: 'ER_BAD_NULL_ERROR', message: 'cannot be null' })).toBeInstanceOf(NotNullError);
      expect(normalizeDbError({ errno: 1048, message: 'null' })).toBeInstanceOf(NotNullError);
      expect(normalizeDbError({ code: 'SQLITE_CONSTRAINT', message: 'NOT NULL constraint failed: name' })).toBeInstanceOf(NotNullError);
      expect(normalizeDbError({ message: 'violates not-null constraint' })).toBeInstanceOf(NotNullError);

      // hidden.js single-hidden and multi-hidden on both plain and custom-prototype records
      const singleModel = { name: 'SingleHide', hidden: ['secret'], relations: {} };
      const multiModel = { name: 'MultiHide', hidden: ['secret', 'token'], relations: {} };
      const customProto = { inherited: 'skip-me' };
      const rSingleCustom = Object.assign(Object.create(customProto), { id: 1, secret: 'x' });
      const rMultiPlain = { id: 2, secret: 'x', token: 'y', ok: true };
      const rMultiCustom = Object.assign(Object.create(customProto), { id: 3, secret: 'x', token: 'y', ok: true });

      applyHiddenSerialization(singleModel, rSingleCustom);
      applyHiddenSerialization(multiModel, rMultiPlain);
      applyHiddenSerialization(multiModel, rMultiCustom);

      expect(JSON.parse(JSON.stringify(rSingleCustom))).toEqual({ id: 1 });
      expect(JSON.parse(JSON.stringify(rMultiPlain))).toEqual({ id: 2, ok: true });
      expect(JSON.parse(JSON.stringify(rMultiCustom))).toEqual({ id: 3, ok: true });
    });

    it('covers core/studio/inspector.js dialect detection, listTables, and getTableSchema branches', async () => {
      const { getDialect, listTables, getTableSchema } = require('../../../core/studio/inspector');

      expect(getDialect({ client: { dialect: 'pg' } })).toBe('postgres');
      expect(getDialect({ client: { dialect: 'mysql2' } })).toBe('mysql');
      expect(getDialect({ client: { config: { client: 'd1' } } })).toBe('sqlite');
      expect(getDialect({ client: {} })).toBe('sqlite');

      // Postgres listTables & getTableSchema
      const pgKnex = {
        client: { dialect: 'postgres' },
        raw: vi.fn(async (sql) => {
          if (sql.includes('information_schema.tables')) {
            return { rows: [{ name: 'users', count: '12' }, { table_name: 'posts', count: 0 }] };
          }
          if (sql.includes('information_schema.columns')) {
            return { rows: [{ column_name: 'id', data_type: 'INTEGER', is_nullable: 'NO', column_default: null }] };
          }
          return { rows: [{ column_name: 'id' }] };
        }),
      };
      expect(await listTables(pgKnex)).toEqual([
        { name: 'users', count: 12 },
        { name: 'posts', count: 0 },
      ]);
      expect(await getTableSchema(pgKnex, 'users')).toEqual([
        { name: 'id', type: 'integer', nullable: false, defaultValue: null, isPrimaryKey: true },
      ]);

      // MySQL listTables (primary + fallback SHOW TABLES + per-table count fallback) & columnInfo
      const mysqlKnex = Object.assign(
        (tbl) => ({
          count: async () => [{ c: 3 }],
          columnInfo: async () => ({ id: { type: 'int', nullable: false, defaultValue: null }, name: { nullable: true } }),
        }),
        {
          client: { dialect: 'mysql' },
          raw: vi.fn(async (sql) => {
            if (sql.includes('information_schema')) return [[{ name: 'orders', count: 7 }]];
            return [[]];
          }),
        }
      );
      expect(await listTables(mysqlKnex)).toEqual([{ name: 'orders', count: 7 }]);
      expect(await getTableSchema(mysqlKnex, 'orders')).toHaveLength(2);

      // MySQL fallback when information_schema throws & UNION ALL throws -> per-table count
      const mysqlFallbackKnex = Object.assign(
        (tbl) => ({
          count: async () => {
            if (tbl === 'broken') throw new Error('bad view');
            return [{ count: 4 }];
          },
        }),
        {
          client: { dialect: 'mariadb' },
          raw: vi.fn(async (sql) => {
            if (sql.includes('information_schema')) throw new Error('denied');
            if (sql === 'SHOW TABLES') return [[{ Tables_in_db: 'items' }, { Tables_in_db: 'broken' }]];
            throw new Error('union failed');
          }),
        }
      );
      expect(await listTables(mysqlFallbackKnex)).toEqual([
        { name: 'items', count: 4 },
        { name: 'broken', count: 0 },
      ]);

      // SQLite empty table list & invalid table name
      const emptySqlite = { client: { dialect: 'sqlite3' }, raw: vi.fn(async () => []) };
      expect(await listTables(emptySqlite)).toEqual([]);
      await expect(getTableSchema(emptySqlite, 'bad-name!')).rejects.toThrow('Invalid table name');
    });

    it('covers core/client/debug.js (summarizePayloadSafely, active/lazy debugger, ring eviction, logger)', () => {
      const {
        createClientDebugger,
        createClientLogger,
        summarizePayloadSafely,
      } = require('../../../core/client/debug');

      // summarizePayloadSafely across null, primitives, Array, Object (redacted & unredacted), Blob, FormData
      expect(summarizePayloadSafely(null)).toBeNull();
      expect(summarizePayloadSafely(undefined)).toBeUndefined();
      expect(summarizePayloadSafely('secret')).toBe('[string]');
      expect(summarizePayloadSafely([1, 2, 3])).toEqual({ type: 'Array', length: 3 });
      expect(summarizePayloadSafely({ a: 1, password: 'x' }, false)).toEqual({ type: 'Object', keys: ['a', 'password'] });
      expect(summarizePayloadSafely({ a: 1, password: 'x', api_key: 'k' }, true)).toEqual({
        a: '[OMITTED_VALUE]',
        password: '[REDACTED]',
        api_key: '[REDACTED]',
      });
      if (typeof Blob !== 'undefined') {
        expect(summarizePayloadSafely(new Blob(['hi'], { type: 'text/plain' }))).toMatchObject({ type: 'Blob', size: 2 });
        expect(summarizePayloadSafely(new Blob(['hi']))).toMatchObject({ type: 'Blob', mimeType: 'application/octet-stream' });
      }
      if (typeof FormData !== 'undefined') {
        const fd = new FormData();
        fd.append('email', 'a@b.com');
        fd.append('email', 'c@d.com');
        expect(summarizePayloadSafely(fd)).toEqual({ type: 'FormData', fields: ['email'] });
      }

      // Active debugger with maxEvents=2 to exercise ring-buffer evictions + failing customLogger
      const dbg = createClientDebugger({
        enabled: true,
        maxEvents: 2,
        logger: () => { throw new Error('logger boom'); },
      });
      expect(dbg.enabled).toBe(true);
      dbg.trackControllerMount('c1', 'Counter', { tagName: 'DIV', isConnected: true });
      dbg.trackControllerMount('c2', 'Modal', null);
      dbg.trackControllerUnmount('c2', 'Modal');
      dbg.trackCleanupError('c1', 'Counter', 'unmount', new Error('cleanup err'));
      dbg.trackCleanupError('c1', 'Counter', 'unmount', 'string err');
      dbg.trackCleanupError('c1', 'Counter', 'unmount', 'evict err');

      dbg.trackRequestStart({ requestId: 'r1', key: 'k1', method: 'post', url: '/a', payload: { x: 1 } });
      dbg.trackRequestEnd('r1', { status: 'ok', httpStatus: 200 });
      dbg.trackRequestEnd('missing-r', {});

      dbg.trackDiscardedResponse({ source: 'fragment', key: 'f1', instanceId: 'c1', reason: 'stale', version: 1, currentVersion: 2, url: '/f' });
      dbg.trackDiscardedResponse({});
      dbg.trackDiscardedResponse({ reason: 'aborted' });

      const ch1 = dbg.startCausalChain({ method: 'post', url: '/items', requestId: 'r1', tags: ['items'], status: 201 });
      const ch2 = dbg.startCausalChain({});
      const ch3 = dbg.startCausalChain({ tags: ['other'] });
      dbg.recordChainRefresh(ch3, {
        fragmentIds: ['f1'],
        matchedFragments: ['f1'],
        skippedFragments: [],
        activeFragmentTags: ['items'],
        status: 'ok',
        loadMs: 5,
        renderMs: 3,
        totalServerMs: 8,
      });
      dbg.recordChainRefresh(null, { error: new Error('fail') });
      dbg.recordChainConflict(ch3, { fragmentName: 'f1', instanceId: 'c1', reason: 'conflict', attributes: ['data-x'] });
      dbg.recordChainConflict(null, {});
      dbg.recordChainPatch(ch3, { instanceId: 'c1', fragmentName: 'f1', patchMs: 2, loadMs: 5, renderMs: 3 });
      dbg.recordChainPatch(ch3, { instanceId: 'c1' });
      dbg.recordChainPatch(null, { instanceId: 'c1' });
      dbg.recordEvent('custom:evt', { ok: true });

      dbg.trackLog({ level: 'debug', source: 'ui', message: 'm1', data: { token: 't', ok: 1 } });
      dbg.trackLog({ level: 'invalid-level', message: 'm2' });
      dbg.trackLog({});

      const snap = dbg.getSnapshot();
      expect(snap.activeControllers).toHaveLength(1);
      expect(snap.causalChains.length).toBeLessThanOrEqual(2);
      dbg.setEnabled(false);
      expect(dbg.enabled).toBe(false);
      dbg.clear();
      expect(dbg.getSnapshot().events).toHaveLength(0);

      // Lazy proxy debugger (disabled -> calls before & after setEnabled(true))
      const lazyDbg = createClientDebugger();
      expect(lazyDbg.enabled).toBe(false);
      lazyDbg.trackControllerMount('x', 'X', null);
      lazyDbg.trackControllerUnmount('x', 'X');
      lazyDbg.trackCleanupError('x', 'X', 'p', 'e');
      expect(lazyDbg.trackRequestStart({ requestId: 'lr1' }).status).toBe('in-flight');
      expect(lazyDbg.trackRequestEnd('lr1', {}).status).toBe('completed');
      expect(lazyDbg.trackDiscardedResponse({ reason: 'stale' }).reason).toBe('stale');
      expect(lazyDbg.startCausalChain({})).toBe('');
      lazyDbg.recordChainRefresh('', {});
      lazyDbg.recordChainPatch('', {});
      lazyDbg.recordChainConflict('', {});
      expect(lazyDbg.recordEvent('e', {})).toBeNull();
      expect(lazyDbg.getSnapshot().enabled).toBe(false);
      lazyDbg.clear();

      lazyDbg.setEnabled(true);
      expect(lazyDbg.enabled).toBe(true);
      lazyDbg.trackControllerMount('x', 'X', null);
      lazyDbg.trackControllerUnmount('x', 'X');
      lazyDbg.trackCleanupError('x', 'X', 'p', 'e');
      lazyDbg.trackRequestStart({ requestId: 'lr2' });
      lazyDbg.trackRequestEnd('lr2', {});
      lazyDbg.trackDiscardedResponse({ reason: 'stale' });
      const lch = lazyDbg.startCausalChain({ url: '/u' });
      lazyDbg.recordChainRefresh(lch, {});
      lazyDbg.recordChainPatch(lch, {});
      lazyDbg.recordChainConflict(lch, {});
      lazyDbg.recordEvent('e', {});
      lazyDbg.trackLog({ level: 'warn', message: 'hi' });
      expect(lazyDbg.getSnapshot().enabled).toBe(true);
      lazyDbg.setEnabled(false);
      lazyDbg.clear();

      // Client logger (console: false & console: true)
      const logSilent = createClientLogger(lazyDbg, 'test', { console: false });
      logSilent.debug('d', { a: 1 });
      logSilent.info('i');
      logSilent.warn('w');
      logSilent.error('e');
      logSilent.log('l');
    });

    it('covers plugins/security/index.js, core/realtime/core.js, and core/studio/inspector.js CRUD/raw query branches', async () => {
      const { securityPlugin } = require('../../../plugins/security');
      const { RealtimeClient } = require('../../../core/realtime/core');
      const {
        getTableRows,
        insertRow,
        updateRow,
        deleteRow,
        executeRawQuery,
      } = require('../../../core/studio/inspector');

      // 1. securityPlugin register + api + onRoutesReady + disabled sub-features
      const appMock = {
        _mw: [],
        _settings: {},
        use(fn) { this._mw.push(fn); },
        set(k, v) { this._settings[k] = v; },
      };
      const regMock = { _s: new Map(), has(k) { return this._s.has(k); }, register(k, v) { this._s.set(k, v); } };
      const sec = securityPlugin({ headers: {}, firewall: {}, honeypot: {}, bruteForce: {}, incidents: {} });
      const ctxMock = { app: appMock, serviceRegistry: regMock };
      sec.register(ctxMock);
      expect(sec.api.getFirewall()).toBeTruthy();
      expect(sec.api.getIncidentRecorder()).toBeTruthy();
      sec.api.ban('1.2.3.4', { reason: 'test' });
      expect(sec.api.isBanned('1.2.3.4').banned).toBe(true);
      expect(sec.api.listBanned().total).toBeGreaterThanOrEqual(1);
      expect(sec.api.getStats()).toBeTruthy();
      expect(sec.api.audit(appMock)).toBeTruthy();
      sec.api.unban('1.2.3.4');
      expect(sec.api.isBanned('1.2.3.4').banned).toBe(false);

      // Exercise request security middleware
      const secReq = {};
      appMock._mw[appMock._mw.length - 1](secReq, {}, () => {});
      expect(secReq.security.isBanned('1.2.3.4').banned).toBe(false);
      secReq.security.ban('5.6.7.8');
      secReq.security.unban('5.6.7.8');

      // onRoutesReady with adminApi & adminPanel: false
      const registeredModules = [];
      sec.onRoutesReady({ usePlugin: () => ({ registerModule: (m) => registeredModules.push(m) }) });
      expect(registeredModules.length).toBe(1);

      const secMinimal = securityPlugin({ headers: false, firewall: false, honeypot: false, bruteForce: false, adminPanel: false });
      secMinimal.register({ app: null });
      secMinimal.onRoutesReady({});

      // 2. RealtimeClient lifecycle, capabilities, subscribe, send, perform, reconnect, reauthenticate, destroy
      expect(() => new RealtimeClient({})).toThrow();
      let connected = false;
      const adapter = {
        capabilities: { send: true, perform: true },
        isConnected: () => connected,
        connect: vi.fn(async () => { connected = true; }),
        disconnect: vi.fn(() => { connected = false; }),
        subscribe: vi.fn((id, params, cbs) => {
          cbs.connected();
          cbs.received({ msg: 'hi' });
          return { unsubscribe: vi.fn(), send: vi.fn(), perform: vi.fn() };
        }),
        send: vi.fn(),
        perform: vi.fn(),
      };
      const rt = new RealtimeClient({ adapter, autoConnect: false, isBrowser: true });
      const events = [];
      rt.on('connected', () => events.push('connected'));
      rt.on('reconnected', () => events.push('reconnected'));
      rt.once('disconnected', () => events.push('disconnected'));
      const noopH = () => {};
      rt.on('error', noopH);
      rt.off('error', noopH);

      await rt.connect();
      expect(rt.isConnected()).toBe(true);
      const sub = rt.subscribe('chat', { room: '1' }, { received: () => {} });
      sub.send({ text: 'hello' });
      sub.perform('ping', { n: 1 });
      await rt.reconnect();
      await rt.reauthenticate();
      sub.unsubscribe();
      rt.disconnect();
      expect(events).toContain('connected');
      expect(events).toContain('reconnected');
      expect(events).toContain('disconnected');

      // Destroyed guards + SSR guard
      const ssrRt = new RealtimeClient({ adapter, autoConnect: false, isBrowser: false });
      await ssrRt.connect();
      await ssrRt.reauthenticate();
      rt.destroy();
      expect(rt.isConnected()).toBe(false);
      await expect(rt.connect()).rejects.toThrow();
      await expect(rt.reconnect()).rejects.toThrow();
      await expect(rt.reauthenticate()).rejects.toThrow();
      expect(() => rt.subscribe('x')).toThrow();

      // 3. studio/inspector CRUD + executeRawQuery branches
      const makeBuilder = () => {
        const b = {
          where: vi.fn(() => b),
          orWhere: vi.fn(() => b),
          orderBy: vi.fn(() => b),
          limit: vi.fn(() => b),
          offset: vi.fn(() => b),
          clone: vi.fn(() => b),
          count: vi.fn(async () => [{ c: 2 }]),
          insert: vi.fn(async () => [1]),
          update: vi.fn(async () => 1),
          delete: vi.fn(async () => 1),
          then: (resolve) => resolve([{ id: 1, title: 'Hi' }]),
        };
        return b;
      };
      const studioKnex = Object.assign(() => makeBuilder(), {
        client: { dialect: 'sqlite3' },
        raw: vi.fn(async (sql) => {
          if (sql.startsWith('PRAGMA')) {
            return [
              { name: 'id', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 1 },
              { name: 'title', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
            ];
          }
          if (sql === 'SELECT_OBJ') return { rows: [{ a: 1 }], rowCount: 1 };
          if (sql === 'SELECT_RES') return { results: [{ b: 2 }], meta: { changes: 1 } };
          if (sql === 'SELECT_SINGLE') return { ok: true };
          return [{ x: 1 }];
        }),
      });

      const pageRes = await getTableRows(studioKnex, 'posts', { page: 1, limit: 10, sort: 'title', order: 'desc', search: 'hi' });
      expect(pageRes.total).toBe(2);
      expect(pageRes.pkField).toBe('id');
      await expect(getTableRows(studioKnex, 'posts', { sort: 'unknown_col' })).rejects.toThrow();

      expect((await insertRow(studioKnex, 'posts', { title: 'New' })).success).toBe(true);
      expect((await updateRow(studioKnex, 'posts', 1, { title: 'Upd' })).updated).toBe(1);
      expect((await deleteRow(studioKnex, 'posts', 1)).deleted).toBe(1);
      await expect(updateRow(studioKnex, 'posts', 1, { title: 'x' }, 'bad_pk')).rejects.toThrow();
      await expect(deleteRow(studioKnex, 'posts', 1, 'bad_pk')).rejects.toThrow();

      expect((await executeRawQuery(studioKnex, 'SELECT 1')).rows).toEqual([{ x: 1 }]);
      expect((await executeRawQuery(studioKnex, 'SELECT_OBJ')).rows).toEqual([{ a: 1 }]);
      expect((await executeRawQuery(studioKnex, 'SELECT_RES')).rows).toEqual([{ b: 2 }]);
      expect((await executeRawQuery(studioKnex, 'SELECT_SINGLE')).rows).toEqual([{ ok: true }]);
      await expect(executeRawQuery(studioKnex, 123)).rejects.toThrow(TypeError);
    });
  });
});
