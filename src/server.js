/**
 * Webspresso Server
 * Express + Nunjucks SSR server with file-based routing
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let _express = null;
function getExpress() {
  if (!_express) _express = require('express');
  return _express;
}
let _helmet = null;
function getHelmet() {
  if (!_helmet) _helmet = require('helmet');
  return _helmet;
}
const {
  DEFAULT_TIMEOUTS,
  normalizeTimeouts,
  createTimeoutMiddleware,
} = require('../core/utils/timeout');

const { createCoreApp } = require('../core/app');
const { setAppContext } = require('./app-context');
const { mountClientRuntime } = require('./client-runtime/mount');
const { resolveClientRuntime } = require('./client-runtime/resolve');
const { mountPages, detectLocale, loadI18n, createTranslator } = require('./file-router');
const { configureAssets, createHelpers, getScriptInjector, AssetManager } = require('./helpers');
let _devReloadMod = null;
function getDevReloadMod() {
  if (!_devReloadMod) _devReloadMod = require('./dev-reload');
  return _devReloadMod;
}

let _bundleMod = null;
function getBundleMod() {
  if (!_bundleMod) _bundleMod = require('./bundle');
  return _bundleMod;
}

let _devProfilerMod = null;
function getDevProfilerMod() {
  if (!_devProfilerMod) _devProfilerMod = require('./dev/profiler');
  return _devProfilerMod;
}

let _devBannerMod = null;
function getDevBannerMod() {
  if (!_devBannerMod) _devBannerMod = require('./dev/banner');
  return _devBannerMod;
}
const {
  getNunjucks,
  configureSafeNunjucks,
  registerDefaultNunjucksFilters,
} = require('./server/nunjucks');
const { resolveTemplateEngine } = require('../core/ssr/template-engine');
const { createFastPathRouter } = require('./server/fast-path');
const {
  getDefaultHelmetConfig,
  defaultErrorPageStyles,
  default404Html,
  default500Html,
  default503Html,
} = require('./server/error-pages');
const {
  fastETag,
  haltOnTimedout,
  memoizeRequestQuery,
  MEMOIZED_QUERY_VALUE,
  MEMOIZED_QUERY_DESCRIPTOR,
  handleWebRequest,
} = require('./server/http-utils');
const { createPluginManager } = require('./plugin-manager');
const { createServiceRegistry } = require('./services');
const { scanRoutes } = require('./discovery/scan-routes');
const { loadRouteManifest } = require('./discovery/route-manifest');
const { loadPrecompiledTemplates } = require('./template/precompile');
const { compileRouteTable } = require('./routing/route-table');
const { mountDiscoveredRoutes } = require('./routing/mount-discovered-routes');
const { discoverModuleDetails } = require('./modules/module-discovery');
const { ShutdownManager, NodeHttpAdapter } = require('../core/shutdown');
const { createCompressionMiddleware } = require('../core/compression');
const { createEarlyHintsMiddleware, earlyHintsHelper } = require('../core/early-hints');
const {
  CircuitBreakerRegistry,
  circuitBreakerRegistry,
  getBreaker,
  retry,
  withRetry,
} = require('../core/resilience');
const { createFlashMiddleware } = require('../core/forms/flash');
const { createBouncerMiddleware, installBouncerOnPrototype } = require('../core/auth/bouncer');
const {
  WebspressoError,
  HttpError,
  NotFoundError,
  RouteNotFoundError,
  RequestAbortedError,
  ValidationError,
  getStatusTitle,
  normalizeError,
  toErrorResponseObject,
  preferJsonErrorResponse,
} = require('../core/errors');
const { setupLimitsMiddleware } = require('../core/limits');

let isWebspressoPackageCache = null;
function checkIsWebspressoPackage() {
  if (process.env.__WEBSPRESSO_TESTING__ === 'true') return true;
  if (isWebspressoPackageCache === null) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
      if (pkg && pkg.name === 'webspresso') {
        isWebspressoPackageCache = true;
      }
    } catch (_) {
      isWebspressoPackageCache = false;
    }
  }
  return isWebspressoPackageCache === true;
}

/**
 * Create and configure the Express app
 * @param {Object} options - Configuration options
 * @param {string} options.pagesDir - Path to pages directory
 * @param {string} options.viewsDir - Path to views directory  
 * @param {string} options.publicDir - Path to public/static directory
 * @param {boolean} options.logging - Enable request logging (default: isDev)
 * @param {Object|boolean} options.helmet - Helmet configuration (default: auto-configured, false to disable)
 * @param {Object} options.middlewares - Named middleware registry for route configs
 * @param {Array} options.plugins - Array of plugin definitions
 * @param {Object} options.assets - Asset manager configuration
 * @param {string} options.assets.manifestPath - Path to asset manifest file (Vite, Webpack)
 * @param {string} options.assets.version - Asset version for cache busting
 * @param {string} options.assets.prefix - URL prefix for assets
 * @param {Object} options.errorPages - Custom error page handlers
 * @param {Function|string} options.errorPages.notFound - Custom 404 handler or template path
 * @param {Function|string} options.errorPages.serverError - Custom 500 handler or template path
 * @param {Function|string} options.errorPages.timeout - Custom timeout handler or template path
 * @param {string|boolean} options.timeout - Request timeout (default: '30s', false to disable)
 * @param {Object} options.auth - Authentication manager instance (from createAuth)
 * @param {Object} options.db - Database instance (exposed as ctx.db to plugins)
 * @param {Object} [options.clientRuntime] - Optional client assets: `{ swup?: boolean|object }`. Overridable by env `WEBSPRESSO_SWUP` (=1 or true). Serves `/__webspresso/client-runtime/*` when enabled.
 * @param {boolean|{enabled?: boolean, stylesheets?: boolean, scripts?: boolean}} [options.pageAssets] - If truthy, route `load()` return values for `stylesheets` and `scripts` are reserved: removed from the root template context and passed as `pageHead` to Nunjucks, with `pageAssets: true` (for layout to emit `<link>` / `<script>`). Default off.
 * @param {function(import('express').Express, Object): void} [options.setupRoutes] - Called after file routes and plugins, before 404 handler
 * @returns {Object} { app, nunjucksEnv, pluginManager, authMiddleware }
 */
function createApp(options = {}) {
  const NODE_ENV = process.env.NODE_ENV || 'production';
  const isDev = options.isDev !== undefined ? Boolean(options.isDev) : (NODE_ENV === 'development');
  const isTest = NODE_ENV === 'test';
  
  const {
    pagesDir: initialPagesDir,
    viewsDir,
    publicDir,
    logging = isDev && !isTest,
    helmet: helmetConfig,
    contentSecurityPolicy: topLevelCspConfig,
    middlewares = {},
    plugins = [],
    assets: assetsConfig = {},
    errorPages = {},
    timeout: timeoutConfig,
    timeouts: timeoutsConfig,
    auth: authManager = null,
    setupRoutes,
    dev: devOpts = {},
    limits: limitsConfig = null,
    healthCheck: healthCheckConfig = null,
  } = options;

  // Centralized global timeout configuration
  const timeouts = normalizeTimeouts(options);

  // Auto-instrument Knex queries for dev profiler (only when logging is enabled)
  if (logging && options.db && options.db.knex) {
    getDevProfilerMod().attachProfilerToKnex(options.db.knex);
  }
  
  if (!initialPagesDir && !options.pages && !options.api && !options.modules && !options.routes && !options.rootDir && options.adapter !== 'hono') {
    throw new Error('pagesDir is required');
  }

  const rootDir = options.rootDir || (() => {
    if (process.env.NODE_ENV === 'test') {
      if (checkIsWebspressoPackage()) return process.cwd();
      return path.resolve(__dirname, '..');
    }
    return process.cwd();
  })();

  let pagesDir = initialPagesDir;
  if (!pagesDir) {
    if (typeof options.pages === 'string') {
      pagesDir = path.isAbsolute(options.pages) ? options.pages : path.join(rootDir, options.pages);
    } else if (typeof options.pages === 'object' && options.pages?.dir) {
      pagesDir = path.isAbsolute(options.pages.dir) ? options.pages.dir : path.join(rootDir, options.pages.dir);
    } else if (fs.existsSync(path.join(rootDir, 'src/pages'))) {
      pagesDir = path.join(rootDir, 'src/pages');
    } else if (fs.existsSync(path.join(rootDir, 'pages'))) {
      pagesDir = path.join(rootDir, 'pages');
    } else {
      pagesDir = path.join(rootDir, 'pages');
    }
  }

  // Create Express application instance
  const express = getExpress();
  const app = express();

  // Create or adopt Core Application instance (services, db, events, cache, breakers, shutdown)
  const core = options.core || createCoreApp({ ...options, plugins: [] });
  const pluginManager = core.pluginManager;
  const shutdownManager = core.shutdownManager;
  const appBreakers = core.breakers;
  const serviceRegistry = core.serviceRegistry;
  const eventDispatcher = core.events;
  const appCache = core.cache;
  
  // Configure asset manager
  const projectBase = publicDir ? path.dirname(path.resolve(publicDir)) : process.cwd();
  const assetOpts = {
    publicDir: publicDir || 'public',
    srcDir: options.srcDir || path.join(projectBase, 'src'),
    pagesDir: pagesDir || 'pages',
    ...assetsConfig
  };
  const appAssetManager = new AssetManager(assetOpts);
  app.assetManager = appAssetManager;
  configureAssets(assetOpts);
  
  const clientRuntime = resolveClientRuntime(options);

  const shutdownConfig = {
    enabled: true,
    mode: isDev ? 'force' : 'graceful',
    timeout: isDev ? 1000 : (timeouts.shutdown !== false ? timeouts.shutdown : 10_000),
    ...(options.shutdown || options.server?.shutdown || {}),
  };

  try {
  // Adopt or resolve Background Queue
  const queueManager = core.queue || (options.queue && typeof options.queue.dispatch === 'function' ? options.queue : null);
  if (queueManager) {
    app.queue = queueManager;
    options.queue = queueManager;
    if (typeof queueManager.setContext === 'function') {
      queueManager.setContext({
        db: options.db ?? null,
        serviceRegistry,
        events: core.events ?? null,
        cache: appCache ?? null,
      });
    }
  }

  setAppContext({
    db: options.db ?? null,
    queue: queueManager ?? null,
    shutdownManager,
    serviceRegistry,
    events: eventDispatcher,
    cache: appCache,
  });
  
  app.core = core;
  app.serviceRegistry = serviceRegistry;
  app.pluginManager = pluginManager;
  app.whenReady = () => pluginManager.whenReady();
  app.events = eventDispatcher;
  app.cache = appCache;
  app.breakers = appBreakers;
  app.getBreaker = (name, opts) => core.getBreaker(name, opts);
  app.breaker = (name, opts) => core.breaker(name, opts);
  app.service = (name, input, opts) => core.service(name, input, opts);
  app.service.call = (name, input, opts) => app.service(name, input, opts);
  app.service.execute = (name, input, opts) => app.service(name, input, opts);
  app.service.invalidate = (name, input, ctx) => serviceRegistry.invalidate(name, input, ctx);
  app.service.clearCache = (name) => serviceRegistry.clearCache(name);
  app.service.invalidateByTag = (tag, serviceName) => serviceRegistry.invalidateByTag(tag, serviceName);
  app.service.invalidateByTags = (tags, serviceName) => serviceRegistry.invalidateByTags(tags, serviceName);
  app.service.invalidateTag = app.service.invalidateByTag;
  app.service.invalidateTags = app.service.invalidateByTags;

  const { renderStream } = require('../core/ssr/stream');
  const { createSseStream } = require('../core/sse/stream');
  const { streamText, streamJson } = require('../core/stream/text-stream');
  const { runWithContext, getContext } = require('../core/context/request');

  let protoQueryMemoized = false;
  let staticHelmetHeaders = null;
  let staticHelmetRemovePoweredBy = false;

  app.use((req, res, next) => {
    // 1. Request draining check during graceful shutdown (allow health/readiness probes through)
    // Check `isShuttingDown` first so normal requests avoid calling Express's `req.path` URL getter.
    if (shutdownManager.isShuttingDown) {
      const isHealthEndpoint = req.path === '/healthz' || req.path === '/readyz' || req.path === '/health' ||
        Boolean(app.healthManager?.config && (req.path === app.healthManager.config.path || req.path === app.healthManager.config.readyPath || req.path === app.healthManager.config.combinedPath));
      if (!isHealthEndpoint) {
        res.set('Connection', 'close');
        if (!res.headersSent) {
          if (preferJsonErrorResponse(req)) {
            return res.status(503).json({ error: 'Service Unavailable', message: 'Server is shutting down', status: 503 });
          }
          return res.status(503).send('Server is shutting down');
        }
        res.on('finish', () => {
          try {
            if (req.socket && !req.socket.destroyed) {
              req.socket.end();
            }
          } catch (e) {}
        });
      }
    }

    // 2. Correlation Request ID (validate and bound incoming header to prevent header/log injection)
    const rawReqId = req.headers && req.headers['x-request-id'];
    const reqId = (typeof rawReqId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(rawReqId))
      ? rawReqId
      : crypto.randomUUID();
    req.id = reqId;
    res.setHeader('X-Request-Id', reqId);

    // 2a. Fused static Helmet security headers (eliminates a separate Express middleware layer)
    if (staticHelmetHeaders) {
      for (let i = 0; i < staticHelmetHeaders.length; i++) {
        res.setHeader(staticHelmetHeaders[i][0], staticHelmetHeaders[i][1]);
      }
      if (staticHelmetRemovePoweredBy) {
        res.removeHeader('X-Powered-By');
      }
    }

    // 2b. Express 5 re-parses the query string (qs.parse) on every `req.query` read.
    // On normal requests this is inherited from app.request prototype (zero per-request defineProperty).
    if (!protoQueryMemoized || req.app !== app) {
      memoizeRequestQuery(req);
    }

    // 3. Request DB, Services, Queue, Events, and Context
    // Inherited from app.request / app.response prototypes on normal requests;
    // only copy as own properties if Express swapped req/res prototypes (e.g. mounted sub-app).
    if (req.app !== app) {
      if (options.db) req.db = options.db;
      if (queueManager) req.queue = queueManager;
      req.events = eventDispatcher;
      req.cache = appCache;
      req.breakers = appBreakers;
      req.retry = retry;
      req.timeouts = timeouts;
      req.breaker = requestBreaker;
      Object.defineProperty(req, 'service', REQUEST_SERVICE_DESCRIPTOR);
      res.renderStream = renderStreamHelper;
      res.sse = sseHelper;
      res.streamText = streamTextHelper;
      res.streamJson = streamJsonHelper;
    }
    const prevContext = req.context;
    const reqCtx = core.createContext(null);
    reqCtx.req = req;
    reqCtx.res = res;
    reqCtx.app = app;
    reqCtx.queue = queueManager ?? null;
    reqCtx.assetManager = appAssetManager;
    if (prevContext) {
      Object.assign(reqCtx, prevContext);
    }
    req.context = reqCtx;

    runWithContext(req.context, next);
  });

  function requestBreaker(name, opts) {
    return appBreakers.getBreaker(name, opts);
  }

  /** Build the request-bound service caller (only when a handler actually touches req.service). */
  function createRequestService(req) {
    const service = (name, input, opts) => core.service(name, input, req.context, opts);
    service.call = service;
    service.execute = service;
    service.invalidate = (name, input, ctx) => serviceRegistry.invalidate(name, input, ctx || req.context);
    service.clearCache = (name) => serviceRegistry.clearCache(name);
    service.invalidateByTag = (tag, serviceName) => serviceRegistry.invalidateByTag(tag, serviceName);
    service.invalidateByTags = (tags, serviceName) => serviceRegistry.invalidateByTags(tags, serviceName);
    service.invalidateTag = service.invalidateByTag;
    service.invalidateTags = service.invalidateByTags;
    return service;
  }

  const REQUEST_SERVICE_DESCRIPTOR = {
    configurable: true,
    enumerable: true,
    get() {
      const service = createRequestService(this);
      Object.defineProperty(this, 'service', { value: service, writable: true, configurable: true, enumerable: true });
      return service;
    },
    set(value) {
      Object.defineProperty(this, 'service', { value, writable: true, configurable: true, enumerable: true });
    },
  };

  function resolveStreamReqRes(receiver) {
    const ctx = getContext();
    const res = receiver && typeof receiver.setHeader === 'function'
      ? receiver
      : (ctx?.res || null);
    const req = (res && res.req) || (receiver && receiver.req) || (ctx?.req || null);
    return { req, res };
  }

  // 4. SSR Streaming Response Helper
  function renderStreamHelper(templatePath, context = {}, renderOptions = {}) {
    const { res } = resolveStreamReqRes(this);
    return renderStream(res || this, templatePath, context, {
      env: nunjucksEnv,
      ...renderOptions,
    });
  }

  // 5. Server-Sent Events (SSE) Response Helper
  function sseHelper(sourceOrOptions, maybeOptions) {
    const { req, res } = resolveStreamReqRes(this);
    return createSseStream(req, res, sourceOrOptions, maybeOptions);
  }

  // 6. Text and NDJSON Streaming Helpers (AI / LLM Tokens)
  function streamTextHelper(sourceOrCallback, maybeOptions) {
    const { req, res } = resolveStreamReqRes(this);
    return streamText(req, res, sourceOrCallback, maybeOptions);
  }

  function streamJsonHelper(sourceOrCallback, maybeOptions) {
    const { req, res } = resolveStreamReqRes(this);
    return streamJson(req, res, sourceOrCallback, maybeOptions);
  }

  // Install shared request/response helpers and app-scoped singletons once on app.request / app.response
  // prototypes (avoids 13 own-property assignments + defineProperty per HTTP request).
  if (app.request) {
    if (options.db) app.request.db = options.db;
    if (queueManager) app.request.queue = queueManager;
    app.request.events = eventDispatcher;
    app.request.cache = appCache;
    app.request.breakers = appBreakers;
    app.request.retry = retry;
    app.request.timeouts = timeouts;
    app.request.breaker = requestBreaker;
    Object.defineProperty(app.request, 'service', REQUEST_SERVICE_DESCRIPTOR);
    const reqProto = Object.getPrototypeOf(app.request);
    const origQueryGetter = reqProto && Object.getOwnPropertyDescriptor(reqProto, 'query')?.get;
    if (origQueryGetter) {
      Object.defineProperty(app.request, 'query', {
        configurable: true,
        enumerable: true,
        get() {
          if (MEMOIZED_QUERY_VALUE in this) {
            return this[MEMOIZED_QUERY_VALUE];
          }
          const url = this.url;
          const parsed = (typeof url === 'string' && url.indexOf('?') === -1)
            ? {}
            : origQueryGetter.call(this);
          this[MEMOIZED_QUERY_VALUE] = parsed;
          return parsed;
        },
        set(value) {
          this[MEMOIZED_QUERY_VALUE] = value;
        },
      });
      app.request._wsQueryMemoized = true;
      protoQueryMemoized = true;
    }
  }
  if (app.response) {
    app.response.renderStream = renderStreamHelper;
    app.response.sse = sseHelper;
    app.response.streamText = streamTextHelper;
    app.response.streamJson = streamJsonHelper;
    app.response.earlyHints = earlyHintsHelper;

    app.response.sendHtml = function fastSendHtml(html) {
      if (typeof html !== 'string') {
        return this.send(html);
      }
      if (!this.getHeader('Content-Type')) {
        this.setHeader('Content-Type', 'text/html; charset=utf-8');
      }
      const req = this.req;
      const reqMethod = req && req.method;
      const len = Buffer.byteLength(html);
      this.setHeader('Content-Length', len);
      if (reqMethod === 'GET' || reqMethod === 'HEAD') {
        const settings = this.app && this.app.settings;
        const etagFn = settings && settings['etag fn'];
        if (typeof etagFn === 'function' && !this.getHeader('ETag')) {
          const etag = etagFn(html, 'utf8');
          if (etag) {
            this.setHeader('ETag', etag);
            const inm = req.headers && req.headers['if-none-match'];
            if (inm && (inm === etag || inm === '*' || inm.includes(etag))) {
              const sc = this.statusCode;
              if ((sc >= 200 && sc < 300) || sc === 304) {
                this.statusCode = 304;
                this.removeHeader('Content-Type');
                this.removeHeader('Content-Length');
                return this.end();
              }
            }
          }
        }
      }
      if (reqMethod === 'HEAD') {
        return this.end();
      }
      return this.end(html);
    };

    // Fast res.json(): read app.settings directly and write via res.end() to bypass Express's
    // res.send() overhead (3x app.get(), charset regex, fresh() parser) while preserving
    // ETag, 304 Not Modified, HEAD, and compression semantics.
    const origResJson = app.response.json;
    if (typeof origResJson === 'function') {
      app.response.json = function fastResJson(obj) {
        const settings = this.app && this.app.settings;
        if (settings && !settings['json replacer'] && !settings['json spaces'] && !settings['json escape']) {
          const body = JSON.stringify(obj);
          if (!this.getHeader('Content-Type')) {
            this.setHeader('Content-Type', 'application/json; charset=utf-8');
          }
          if (body === undefined) {
            return this.end();
          }
          const req = this.req;
          const reqMethod = req && req.method;
          const len = Buffer.byteLength(body);
          this.setHeader('Content-Length', len);
          if (reqMethod === 'GET' || reqMethod === 'HEAD') {
            const etagFn = settings['etag fn'];
            if (typeof etagFn === 'function' && !this.getHeader('ETag')) {
              const etag = etagFn(body, 'utf8');
              if (etag) {
                this.setHeader('ETag', etag);
                const inm = req.headers && req.headers['if-none-match'];
                if (inm && (inm === etag || inm === '*' || inm.includes(etag))) {
                  const sc = this.statusCode;
                  if ((sc >= 200 && sc < 300) || sc === 304) {
                    this.statusCode = 304;
                    this.removeHeader('Content-Type');
                    this.removeHeader('Content-Length');
                    return this.end();
                  }
                }
              }
            }
          }
          if (reqMethod === 'HEAD') {
            return this.end();
          }
          return this.end(body);
        }
        return origResJson.call(this, obj);
      };
    }

    // Fast SSR HTML sender: bypasses Express res.send() overhead (app.get(), charset regex,
    // fresh() parser) while preserving Content-Type, Content-Length, ETag, 304, HEAD, and compression.
    app.response.sendHtml = function fastSendHtml(html) {
      if (typeof html !== 'string') {
        return this.send(html);
      }
      if (!this.getHeader('Content-Type')) {
        this.setHeader('Content-Type', 'text/html; charset=utf-8');
      }
      const req = this.req;
      const reqMethod = req && req.method;
      const len = Buffer.byteLength(html);
      this.setHeader('Content-Length', len);
      if (reqMethod === 'GET' || reqMethod === 'HEAD') {
        const settings = this.app && this.app.settings;
        const etagFn = settings && settings['etag fn'];
        if (typeof etagFn === 'function' && !this.getHeader('ETag')) {
          const etag = etagFn(html, 'utf8');
          if (etag) {
            this.setHeader('ETag', etag);
            const inm = req.headers && req.headers['if-none-match'];
            if (inm && (inm === etag || inm === '*' || inm.includes(etag))) {
              const sc = this.statusCode;
              if ((sc >= 200 && sc < 300) || sc === 304) {
                this.statusCode = 304;
                this.removeHeader('Content-Type');
                this.removeHeader('Content-Length');
                return this.end();
              }
            }
          }
        }
      }
      if (reqMethod === 'HEAD') {
        return this.end();
      }
      return this.end(html);
    };
  }

  // Fast-path static/dynamic route dispatcher & async error wrapper
  const fastPath = createFastPathRouter(app);

  // Security headers with Helmet
  if (helmetConfig !== false) {
    const defaultConfig = getDefaultHelmetConfig(isDev);
    let finalConfig = helmetConfig === undefined || helmetConfig === true
      ? { ...defaultConfig }
      : { ...defaultConfig, ...helmetConfig };

    // Deep-merge CSP directives if user provided helmet.contentSecurityPolicy or top-level options.contentSecurityPolicy
    const mergeCsp = (baseCsp, overrideCsp) => {
      if (overrideCsp === false) return false;
      if (!overrideCsp || typeof overrideCsp !== 'object') return baseCsp;
      if (baseCsp === false) return { ...overrideCsp };
      const baseObj = (baseCsp && typeof baseCsp === 'object') ? baseCsp : {};
      const merged = { ...baseObj, ...overrideCsp };
      if (baseObj.directives || overrideCsp.directives) {
        merged.directives = {
          ...(baseObj.directives || {}),
          ...(overrideCsp.directives || {}),
        };
      }
      return merged;
    };

    if (helmetConfig && typeof helmetConfig === 'object' && helmetConfig.contentSecurityPolicy !== undefined) {
      finalConfig.contentSecurityPolicy = mergeCsp(defaultConfig.contentSecurityPolicy, helmetConfig.contentSecurityPolicy);
    }
    if (topLevelCspConfig !== undefined) {
      finalConfig.contentSecurityPolicy = mergeCsp(finalConfig.contentSecurityPolicy, topLevelCspConfig);
    }
    
    // Collect CSP requirements from plugins (before they're fully registered)
    if (plugins && Array.isArray(plugins) && finalConfig.contentSecurityPolicy) {
      const pluginCspSources = {
        styleSrc: new Set(),
        scriptSrc: new Set(),
        imgSrc: new Set(),
        fontSrc: new Set(),
        connectSrc: new Set(),
        frameSrc: new Set(),
      };
      
      for (const plugin of plugins) {
        if (plugin && plugin.csp) {
          for (const [directive, sources] of Object.entries(plugin.csp)) {
            if (pluginCspSources[directive]) {
              const sourceArray = Array.isArray(sources) ? sources : [sources];
              for (const source of sourceArray) {
                pluginCspSources[directive].add(source);
              }
            }
          }
        }
      }
      
      // Merge plugin CSP sources with default config
      if (finalConfig.contentSecurityPolicy && finalConfig.contentSecurityPolicy.directives) {
        const directives = finalConfig.contentSecurityPolicy.directives;
        for (const [directive, sources] of Object.entries(pluginCspSources)) {
          if (sources.size > 0) {
            const existing = (directives[directive] || []).filter(s => s !== "'none'");
            directives[directive] = [...existing, ...Array.from(sources)];
          }
        }
      }
    }

    const helmetMw = getHelmet()(finalConfig);

    // Check if configuration uses purely static directives (no per-request dynamic functions)
    let isDynamicCsp = false;
    if (finalConfig.contentSecurityPolicy && finalConfig.contentSecurityPolicy.directives) {
      for (const val of Object.values(finalConfig.contentSecurityPolicy.directives)) {
        if (typeof val === 'function') {
          isDynamicCsp = true;
          break;
        }
        if (Array.isArray(val) && val.some((item) => typeof item === 'function')) {
          isDynamicCsp = true;
          break;
        }
      }
    }

    if (!isDynamicCsp) {
      const staticHeaders = {};
      let removePoweredBy = false;
      const dummyRes = {
        setHeader(name, value) {
          staticHeaders[name] = value;
        },
        removeHeader(name) {
          if (name && name.toLowerCase() === 'x-powered-by') {
            removePoweredBy = true;
          }
        },
      };

      try {
        helmetMw({ headers: {} }, dummyRes, () => {});
      } catch (_) {
        // Fallback to standard helmet middleware if mock invocation fails
      }

      const headerEntries = Object.entries(staticHeaders);
      if (headerEntries.length > 0) {
        if (removePoweredBy) {
          app.disable('x-powered-by');
        }
        staticHelmetHeaders = headerEntries;
        staticHelmetRemovePoweredBy = removePoweredBy;
      } else {
        app.use(helmetMw);
      }
    } else {
      app.use(helmetMw);
    }
  }

  // Cloud Metrics & Distributed Tracing (/metrics)
  // Mounted before compressionMiddleware so x-trace-id / traceparent headers are written
  // directly to native res.setHeader without going through compression's setHeader guard.
  const { setupMetricsMiddleware } = require('../core/metrics');
  const metricsOpt = options.metrics ?? options.server?.metrics;
  const metricsManager = setupMetricsMiddleware(app, metricsOpt, {
    db: options.db,
    cache: appCache,
    breakers: core.breakers,
    shutdownManager,
  });
  if (metricsManager) {
    app.metrics = metricsManager.registry;
  }

  // HTTP Response Compression
  const compressionOpt = options.compression ?? options.server?.compression ?? false;
  if (compressionOpt) {
    const compressionConfig = typeof compressionOpt === 'object' ? compressionOpt : {};
    if (compressionConfig.enabled !== false) {
      app.use(createCompressionMiddleware(compressionConfig));
    }
  }

  // HTTP 103 Early Hints (res.earlyHints is already installed on app.response prototype;
  // only mount per-request middleware when default preload links are configured)
  const earlyHintsOpt = options.earlyHints ?? options.server?.earlyHints ?? false;
  if (
    earlyHintsOpt &&
    typeof earlyHintsOpt === 'object' &&
    earlyHintsOpt.enabled !== false &&
    earlyHintsOpt.links
  ) {
    app.use(createEarlyHintsMiddleware(earlyHintsOpt));
  }

  // Structured Cloud Logging & Distributed Trace Context
  const { createLogger, createLogMiddleware, CloudLogger } = require('../core/logger');
  let cloudLogger = null;
  if (options.logger instanceof CloudLogger) {
    cloudLogger = options.logger;
  } else if (options.logger && typeof options.logger === 'object' && options.logger !== console) {
    cloudLogger = createLogger(options.logger);
  } else if (options.logger === true || (!isTest && (process.env.K_SERVICE || process.env.AWS_EXECUTION_ENV))) {
    cloudLogger = createLogger(typeof options.logger === 'object' ? options.logger : {});
  } else if (options.logger) {
    cloudLogger = options.logger;
  }

  if (cloudLogger) {
    app.logger = cloudLogger;
    if (cloudLogger instanceof CloudLogger) {
      app.use(createLogMiddleware(cloudLogger, typeof options.logger === 'object' ? options.logger : {}));
    }
  }

  // Attach normalized timeouts to app (req.timeouts is assigned in the primary request-init middleware)
  app.set('timeouts', timeouts);

  // Request timeout middleware
  if (timeouts.request !== false) {
    app.use(createTimeoutMiddleware(timeouts.request, { requestPrototype: app.request }));
  }
  
  // Trust proxy (fail-closed by default: do NOT trust X-Forwarded-* headers unless explicitly configured via options.trustProxy)
  const trustProxySetting = options.trustProxy !== undefined
    ? options.trustProxy
    : (options.server?.trustProxy !== undefined ? options.server.trustProxy : false);
  if (trustProxySetting !== false) {
    app.set('trust proxy', trustProxySetting);
  } else {
    app.set('trust proxy', false);
  }

  // Fast hardware-accelerated Weak ETag (CRC32 + Hex length) as default
  // Configurable via options.etag or options.server.etag
  const etagSetting = options.etag !== undefined
    ? options.etag
    : (options.server?.etag !== undefined ? options.server.etag : 'fast');

  if (etagSetting === false || etagSetting === null) {
    app.set('etag', false);
  } else if (etagSetting === 'fast' || etagSetting === true) {
    app.set('etag', fastETag);
  } else {
    app.set('etag', etagSetting);
  }
  
  // Configurable payload size limits & DoS protection
  const limitsOpt = options.limits ?? options.server?.limits;
  const limitsWithHooks = (limitsOpt && typeof limitsOpt === 'object')
    ? { ...limitsOpt, _defaultEmptyBody: true, _checkTimedout: timeouts.request !== false }
    : (limitsOpt === undefined ? { _defaultEmptyBody: true, _checkTimedout: timeouts.request !== false } : limitsOpt);
  const activeLimits = setupLimitsMiddleware(app, limitsWithHooks);

  // Fallback only if all global body parsers were disabled
  if (!activeLimits?._bodyDefaultHandled) {
    app.use((req, res, next) => {
      if (timeouts.request !== false && req.timedout) return;
      if (req.body === undefined && (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')) {
        if (!req._skipBodyDefault) {
          req.body = {};
        }
      }
      next();
    });
  }


  // Hardened, prototype-safe Query Parser with DoS depth & parameter limits
  const queryParserOpt = options.queryParser ?? options.server?.queryParser;
  if (queryParserOpt === false) {
    app.set('query parser', false);
  } else if (queryParserOpt === 'simple') {
    app.set('query parser', 'simple');
  } else if (typeof queryParserOpt === 'function') {
    app.set('query parser', queryParserOpt);
  } else {
    const qs = require('qs');
    const parserConfig = (typeof queryParserOpt === 'object' && queryParserOpt !== null) ? queryParserOpt : {};
    const safeDepth = parserConfig.depth !== undefined ? parserConfig.depth : 5;
    const safeParamLimit = parserConfig.parameterLimit !== undefined
      ? parserConfig.parameterLimit
      : (activeLimits?.parameterLimit || 1000);
    const safeArrayLimit = parserConfig.arrayLimit !== undefined ? parserConfig.arrayLimit : 100;
    const safeAllowDots = parserConfig.allowDots !== undefined ? Boolean(parserConfig.allowDots) : true;

    app.set('query parser', function safeExtendedQueryParser(str) {
      return qs.parse(str, {
        depth: safeDepth,
        parameterLimit: safeParamLimit,
        arrayLimit: safeArrayLimit,
        allowDots: safeAllowDots,
        allowPrototypes: false,
      });
    });
  }

  // Cookie parser & Flash messages (AdonisJS & Django-inspired old input and errors)
  const cookieSecret =
    options.secret ||
    options.cookieSecret ||
    options.session?.secret ||
    options.cookies?.secret ||
    (typeof authManager?.getSessionConfig === 'function' ? authManager.getSessionConfig()?.secret : authManager?.config?.session?.secret) ||
    process.env.COOKIE_SECRET ||
    process.env.SESSION_SECRET ||
    undefined;

  if (!authManager) {
    const cookieParser = require('cookie-parser');
    const rawCookieParser = cookieParser(cookieSecret);
    app.use(function fastCookieParser(req, res, next) {
      if (!req.headers || !req.headers.cookie) {
        if (!req.cookies) req.cookies = {};
        if (!req.signedCookies) req.signedCookies = {};
        if (cookieSecret && !req.secret) req.secret = cookieSecret;
        return next();
      }
      return rawCookieParser(req, res, next);
    });
  }

  const flashConfig = typeof options.flash === 'object' ? { ...options.flash } : {};
  if (cookieSecret && flashConfig.secret === undefined) {
    flashConfig.secret = cookieSecret;
  }

  // Native Health & Readiness Probes (/healthz & /readyz)
  const { setupHealthMiddleware } = require('../core/health');
  const healthOpt = options.healthCheck ?? options.server?.healthCheck;
  setupHealthMiddleware(app, healthOpt, {
    db: options.db,
    queue: queueManager || options.queue,
    shutdownManager,
  });
  
  // Authentication middleware (if auth manager provided)
  let authMiddleware = null;
  if (authManager) {
    const { setupAuthMiddleware } = require('../core/auth');
    authMiddleware = setupAuthMiddleware(app, authManager, { cookieSecret });
    
    // Add auth middleware to named middlewares for route config
    middlewares.auth = authMiddleware.auth;
    middlewares.guest = authMiddleware.guest;
    middlewares.jwt = authMiddleware.jwt;
  }

  // Mount flash middleware AFTER auth/session middleware so req.session is available on GET redirects
  const flashMw = createFlashMiddleware(flashConfig);
  if (typeof flashMw.installOnApp === 'function') {
    flashMw.installOnApp(app);
  }
  app.use(flashMw);

  // Feature Flags & Canary Traffic Splitter
  const flagsOpt = options.flags;
  if (flagsOpt) {
    const { createFeatureFlagManager } = require('../core/flags');
    const flagManager = createFeatureFlagManager(typeof flagsOpt === 'object' ? flagsOpt : { flags: flagsOpt });
    app.flags = flagManager;
    app.use(flagManager.middleware());
  } else {
    const noopHasFeature = () => false;
    const noopGetVariant = () => null;
    const noopFlagsEval = Object.freeze({ enabled: false, variant: null, reason: 'no_flags_configured' });
    const noopEmptyObj = Object.freeze({});
    const noopFlags = Object.freeze({
      isEnabled: noopHasFeature,
      getVariant: noopGetVariant,
      evaluate: () => noopFlagsEval,
      all: () => noopEmptyObj,
    });
    if (app.request) {
      app.request.hasFeature = noopHasFeature;
      app.request.getVariant = noopGetVariant;
      app.request.flags = noopFlags;
    } else {
      app.use((req, _res, next) => {
        req.hasFeature = noopHasFeature;
        req.getVariant = noopGetVariant;
        req.flags = noopFlags;
        next();
      });
    }
  }

  // Bouncer authorization: install lazy getter once on app.request prototype to avoid a per-request middleware layer
  if (!installBouncerOnPrototype(app.request)) {
    app.use(createBouncerMiddleware());
  }

  // Under Vitest, shared API fixtures use `fixtureRequireAuth`; default no-op unless overridden.
  const runsUnderVitest = process.env.VITEST === 'true' || process.env.VITEST_WORKER_ID !== undefined;
  if (runsUnderVitest && middlewares.fixtureRequireAuth == null) {
    middlewares.fixtureRequireAuth = (req, res, next) => next();
  }
  
  // Static files (if publicDir provided)
  if (publicDir) {
    const staticMiddleware = express.static(publicDir, {
      maxAge: isDev ? 0 : '1d',
      etag: true
    });
    if (isDev) {
      app.use(staticMiddleware);
    } else {
      // Production fast-path: index top-level entries of publicDir once so API/SSR routes
      // skip express.static's async fs.stat() libuv syscall completely when the first
      // path segment does not exist in publicDir. Sub-paths under existing top-level
      // directories (e.g. /uploads/*, /css/*) still delegate directly to express.static.
      let topLevelEntries = null;
      let hasIndexHtml = false;
      try {
        const resolvedPublic = path.resolve(publicDir);
        if (fs.existsSync(resolvedPublic)) {
          const entries = fs.readdirSync(resolvedPublic);
          topLevelEntries = new Set(entries);
          hasIndexHtml = topLevelEntries.has('index.html');
        } else {
          topLevelEntries = new Set();
        }
      } catch {
        topLevelEntries = null;
      }

      if (topLevelEntries) {
        app.use(function serveStatic(req, res, next) {
          const method = req.method;
          if (method !== 'GET' && method !== 'HEAD') {
            return next();
          }
          const rawUrl = req.url || '/';
          const qIdx = rawUrl.indexOf('?');
          const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
          if (pathname === '/' || pathname === '') {
            return hasIndexHtml ? staticMiddleware(req, res, next) : next();
          }
          const slashIdx = pathname.indexOf('/', 1);
          const firstSeg = slashIdx === -1 ? pathname.slice(1) : pathname.slice(1, slashIdx);
          if (topLevelEntries.has(firstSeg) || firstSeg.includes('%')) {
            return staticMiddleware(req, res, next);
          }
          return next();
        });
      } else {
        app.use(staticMiddleware);
      }
    }
  }

  mountClientRuntime(app, clientRuntime);

  // Development Hot / Live Reload Hub (SSE & CSS hot swap & Template Live Reload)
  const devReloadOption = options.devReload;
  const isDevReloadExplicit = devReloadOption === true || (typeof devReloadOption === 'object' && devReloadOption.enabled === true);
  const isDevReloadDisabled = devReloadOption === false || (typeof devReloadOption === 'object' && devReloadOption.enabled === false) || process.env.WEBSPRESSO_DEV_RELOAD === '0';
  const devReloadEnabled = isDevReloadExplicit || (!isDevReloadDisabled && isDev && !isTest);

  const devReloadHub = devReloadEnabled
    ? getDevReloadMod().createDevReloadHub({
        app,
        publicDir,
        pagesDir,
        viewsDir,
        options: typeof devReloadOption === 'object' ? devReloadOption : {},
        enabled: true,
        logger: logging ? console : null,
        getDevMeta: () => {
          const pluginsList =
            pluginManager && pluginManager.plugins instanceof Map
              ? Array.from(pluginManager.plugins.keys())
              : [];
          const hasDb = Boolean(options.db || core.db || (app.locals && app.locals.db));
          const hasStudio = Boolean(
            hasDb ||
              options.studio ||
              pluginsList.includes('studio') ||
              pluginsList.includes('db-studio')
          );
          const hasAdmin = Boolean(
            pluginsList.includes('admin-panel') ||
              pluginsList.includes('adminPanel') ||
              pluginsList.includes('admin') ||
              app.adminApi ||
              (app.locals && app.locals.adminRegistry)
          );
          const adminPath = (app.locals && app.locals.adminBasePath) || '/_admin';
          return {
            hasDb,
            hasStudio,
            hasAdmin,
            adminPath,
            plugins: pluginsList,
          };
        },
      })
    : null;

  if (devReloadHub) {
    app.devReloadHub = devReloadHub;
    app.broadcastDevReload = (type, payload) => devReloadHub.broadcast(type, payload);
    if (shutdownManager) {
      shutdownManager.registerDisposer('devReload', () => devReloadHub.close(), { phase: 'pre-drain' });
    }
  }

  // Client-side JS incremental bundler (esbuild context() API)
  const bundleOption = options.bundle;
  const isBundleExplicit = bundleOption === true || (typeof bundleOption === 'object' && bundleOption.enabled !== false);
  const isBundleDisabled = bundleOption === false || (typeof bundleOption === 'object' && bundleOption.enabled === false);
  const shouldAutoBundle = bundleOption === undefined && isDev && !isTest && getBundleMod().findDefaultEntryPoints(rootDir).length > 0;

  if ((isBundleExplicit || shouldAutoBundle) && !isBundleDisabled) {
    const bundlerOpts = typeof bundleOption === 'object' ? { ...bundleOption } : {};
    if (!bundlerOpts.cwd) bundlerOpts.cwd = rootDir;
    const devBundler = getBundleMod().createDevBundler(bundlerOpts, devReloadHub);
    app.devBundler = devBundler;

    if (devBundler.isAvailable() && bundlerOpts.watch !== false && isDev && !isTest) {
      if (devReloadHub && typeof devReloadHub.setIgnoreClientFiles === 'function') {
        devReloadHub.setIgnoreClientFiles(true);
      }
      devBundler.startWatch().catch((err) => {
        if (logging) console.error('[Webspresso Bundler] Watch error:', err.message);
      });
    }

    if (shutdownManager) {
      shutdownManager.registerDisposer('devBundler', () => devBundler.dispose());
    }
  }

  // Auto-refresh generated TypeScript types & typed API client in dev mode when models/services/api routes change
  if (isDev && !isTest && options.typegen !== false) {
    const typegenWatchDirs = [
      path.join(rootDir, 'models'),
      path.join(rootDir, 'services'),
      path.join(rootDir, 'pages', 'api'),
    ].filter((d) => fs.existsSync(d));

    if (typegenWatchDirs.length > 0) {
      const typegenWatchers = [];
      let typegenTimer = null;
      const scheduleTypegenRefresh = () => {
        if (typegenTimer) clearTimeout(typegenTimer);
        typegenTimer = setTimeout(() => {
          typegenTimer = null;
          try {
            const { generateTypes } = require('./dev/typegen');
            generateTypes({ rootDir, silent: true });
            const hasGeneratedClient =
              fs.existsSync(path.join(rootDir, '.webspresso', 'client.ts')) ||
              fs.existsSync(path.join(rootDir, 'src', 'client.ts'));
            if (hasGeneratedClient) {
              const { generateClient } = require('./dev/client-gen');
              generateClient({ rootDir, silent: true });
            }
          } catch (_) {}
        }, 250);
        if (typeof typegenTimer.unref === 'function') typegenTimer.unref();
      };

      for (const watchDir of typegenWatchDirs) {
        try {
          const w = fs.watch(watchDir, { recursive: true }, (_evt, filename) => {
            if (!filename || filename.includes('node_modules') || filename.includes('.webspresso')) return;
            scheduleTypegenRefresh();
          });
          w.on('error', () => {});
          typegenWatchers.push(w);
        } catch (_) {}
      }

      if (shutdownManager) {
        shutdownManager.registerDisposer('devTypegen', () => {
          if (typegenTimer) clearTimeout(typegenTimer);
          for (const w of typegenWatchers) {
            try { w.close(); } catch (_) {}
          }
        });
      }
    }
  }

  // Configure Nunjucks with viewsDir priority and circular extension guard
  const templateDirs = [viewsDir, pagesDir].filter(Boolean);
  if (templateDirs.length === 0) {
    templateDirs.push(path.join(rootDir, 'pages'));
  }
  
  // Load precompiled Nunjucks templates if enabled or available
  let precompiledResult = null;
  const usePrecompiled = options.precompiledTemplates === true ||
    (typeof options.precompiledTemplates === 'string') ||
    (options.precompiledTemplates !== false && !isDev);

  if (usePrecompiled) {
    precompiledResult = loadPrecompiledTemplates({
      rootDir,
      bundlePath: typeof options.precompiledTemplates === 'string' ? options.precompiledTemplates : undefined,
    });
    if (precompiledResult) {
      app.precompiledTemplates = precompiledResult.bundle;
    }
  }

  const nunjucksOpts = options.nunjucks || {};
  const { templateEngine, nunjucksEnv } = resolveTemplateEngine(options.templateEngine, {
    templateDirs,
    isDev,
    precompiledLoader: precompiledResult ? precompiledResult.loader : null,
    nunjucksConfig: {
      autoescape: true,
      express: app,
      watch: isDev && !isTest,
      noCache: nunjucksOpts.noCache ?? (isDev || isTest),
      precompiledLoader: precompiledResult ? precompiledResult.loader : null,
      ...nunjucksOpts,
    },
  });
  app.templateEngine = templateEngine;

  if (templateEngine.name === 'nunjucks' && devReloadHub && typeof devReloadHub.attachNunjucks === 'function') {
    devReloadHub.attachNunjucks(nunjucksEnv);
  }

  // Merge module middlewares discovered by core
  if (core.moduleMiddlewares && typeof core.moduleMiddlewares === 'object') {
    Object.assign(middlewares, core.moduleMiddlewares);
  }

  const { createExpressHttpAdapter } = require('../core/http');
  const httpAdapter = createExpressHttpAdapter(app, options);
  app.http = httpAdapter;

  // Register plugins (sync) — middlewares is the same object later passed to mountPages
  const pluginContext = {
    app,
    core,
    http: httpAdapter,
    nunjucksEnv,
    templateEngine,
    options,
    middlewares,
    shutdownManager,
    events: eventDispatcher,
    serviceRegistry,
  };
  pluginManager.registerSync(plugins, pluginContext);
  
  // Request logging & query profiling middleware
  if (logging) {
    const profilerMiddleware = getDevProfilerMod().createDevProfilerMiddleware({
      db: options.db ?? null,
      logger: options.logger || console,
      detectNPlusOne: devOpts.nPlusOne !== false,
      thresholdNPlusOne: devOpts.nPlusOneThreshold ?? 4,
      slowQueryMs: devOpts.slowQueryMs ?? 50,
      verbose: devOpts.verbose ?? false,
      colors: devOpts.colors !== false,
    });
    app.use(profilerMiddleware);
  }
  
  // 1. Scan and compile discovered routes (AOT route manifest or disk scan)
  let discoveredDescriptors = null;
  let loadedManifest = null;

  // In production (or when explicitly requested/enabled via options.routesManifest), attempt loading AOT manifest
  const useManifest = options.routesManifest === true ||
    (typeof options.routesManifest === 'string') ||
    (options.routesManifest !== false && !isDev);

  if (useManifest) {
    const manifestResult = loadRouteManifest({
      rootDir,
      manifestPath: typeof options.routesManifest === 'string' ? options.routesManifest : undefined,
    });
    if (manifestResult) {
      discoveredDescriptors = manifestResult.descriptors;
      loadedManifest = manifestResult.manifest;
      app.routesManifest = loadedManifest;
    }
  }

  if (!discoveredDescriptors) {
    discoveredDescriptors = scanRoutes({
      rootDir,
      pages: options.pages !== undefined ? options.pages : (options.pagesDir ? { dir: options.pagesDir } : true),
      api: options.api,
      modules: options.modules,
    });
  }

  const routeTable = compileRouteTable(discoveredDescriptors, {
    explicitRoutes: options.routes || [],
    isDev,
  });

  // Expose RouteTable on app instance
  app.routes = routeTable;
  app.routeTable = routeTable;

  if (!isTest && routeTable.size > 0) {
    console.log('\nMounting routes:');
  }

  // Fast-Path Static & Dynamic Route Dispatcher (O(1) static & dynamic LRU lookup)
  fastPath.mountDispatcher();

  // Mount discovered routes
  const { routeMetadata: discoveredMeta, registerDynamicDiscoveredRoutes } = mountDiscoveredRoutes(app, routeTable, {
    nunjucks: nunjucksEnv,
    middlewares,
    pluginManager,
    silent: isTest,
    isDev,
    pagesDir: pagesDir ? path.resolve(pagesDir) : null,
    db: options.db ?? null,
    queue: app.queue ?? null,
    events: app.events ?? null,
    cache: app.cache ?? null,
    clientRuntime,
    pageAssets: options.pageAssets,
    serviceRegistry,
    options,
  });

  // 2. Mount classic file-based routes for backwards compatibility (reuses pre-scanned files from discovery)
  let classicRouteMeta = [];
  let registerDynamicFileRoutes = () => {};
  if (pagesDir && fs.existsSync(path.resolve(pagesDir))) {
    const resolvedPagesDir = path.resolve(pagesDir);
    const scannedFiles = (discoveredDescriptors && discoveredDescriptors.scannedPagesDir === resolvedPagesDir)
      ? discoveredDescriptors.scannedPagesFiles
      : null;

    const classicMount = mountPages(app, {
      pagesDir,
      scannedFiles,
      nunjucks: nunjucksEnv,
      middlewares,
      pluginManager,
      silent: isTest,
      db: options.db ?? null,
      clientRuntime,
      pageAssets: options.pageAssets,
      serviceRegistry,
      skipExistingRoutes: routeTable,
      isDev,
    });
    classicRouteMeta = classicMount.routeMetadata || [];
    registerDynamicFileRoutes = classicMount.registerDynamicFileRoutes || (() => {});
  }

  // Combine route metadata for plugin manager
  const allRouteMeta = [...discoveredMeta, ...classicRouteMeta];
  pluginManager.setRoutes(allRouteMeta);

  // The dev banner lists every mounted route: discovered routes plus classic .njk/.js page routes
  const bannerRoutes = [];
  const bannerRouteKeys = new Set();
  for (const r of allRouteMeta) {
    const method = String(r.method || 'GET').toUpperCase();
    const routePath = r.path || r.pattern;
    const key = `${method} ${routePath}`;
    if (!routePath || bannerRouteKeys.has(key)) continue;
    bannerRouteKeys.add(key);
    bannerRoutes.push({ method, path: routePath, type: r.type === 'api' ? 'api' : 'page', source: r.file || '' });
  }
  
  // Call onRoutesReady hook on plugins with full unified context and mount routes
  pluginManager.onRoutesReadySync({
    ...pluginContext,
    pagesDir,
  });

  if (typeof setupRoutes === 'function') {
    setupRoutes(app, {
      nunjucksEnv,
      authMiddleware,
      pluginManager,
      options,
      clientRuntime,
      middlewares,
    });
  }

  // Dynamic / catch-all file routes after plugins and setupRoutes
  registerDynamicFileRoutes();
  registerDynamicDiscoveredRoutes();

  // Helper to create error page context with fsy
  function createErrorContext(req, extraData = {}) {
    const baseUrl = process.env.BASE_URL || `http://localhost:${process.env.PORT || 7331}`;
    const locale = detectLocale(req);
    
    // Create fsy helpers
    const fsy = createHelpers({ req, res: {}, baseUrl, locale });
    
    // Merge plugin helpers
    const pluginHelpers = pluginManager.getHelpers();
    Object.assign(fsy, pluginHelpers);

    // Provide safe i18n translator helper (primary + fallback)
    const defaultLocale = process.env.DEFAULT_LOCALE || 'en';
    const translations = loadI18n(pagesDir, '', locale);
    const fallbackTranslations = (locale !== defaultLocale)
      ? loadI18n(pagesDir, '', defaultLocale)
      : undefined;
    const t = createTranslator(translations, {
      locale,
      fallbackTranslations,
      fallbackLocale: defaultLocale,
    });
    
    return {
      fsy,
      locale,
      t,
      db: options.db ?? null,
      service: (name, input, opts) =>
        serviceRegistry.call(name, input, { req, res: {}, fsy, locale, t, db: options.db ?? null, timeouts }, opts),
      timeouts,
      isDev,
      url: req.url,
      method: req.method,
      ...extraData
    };
  }
  
  // Pre-resolve error templates and loaders once at startup to avoid runtime synchronous fs operations
  const resolved404Template = typeof errorPages.notFound === 'string'
    ? errorPages.notFound
    : ((viewsDir && fs.existsSync(path.join(viewsDir, '404.njk'))) || fs.existsSync(path.join(pagesDir, '404.njk')))
      ? '404.njk'
      : null;

  const config404Path = path.join(pagesDir, '404.js');
  const has404DataLoader = fs.existsSync(config404Path);

  const resolved500Template = typeof errorPages.serverError === 'string'
    ? errorPages.serverError
    : ((viewsDir && fs.existsSync(path.join(viewsDir, '500.njk'))) || fs.existsSync(path.join(pagesDir, '500.njk')))
      ? '500.njk'
      : null;

  const resolved503Template = typeof errorPages.timeout === 'string'
    ? errorPages.timeout
    : ((viewsDir && fs.existsSync(path.join(viewsDir, '503.njk'))) || fs.existsSync(path.join(pagesDir, '503.njk')))
      ? '503.njk'
      : null;

  // 404 handler
  const notFoundHandler = async (req, res) => {
    res.status(404);
    const ctx = createErrorContext(req);
    
    // 1. Custom handler function
    if (typeof errorPages.notFound === 'function') {
      return errorPages.notFound(req, res, ctx);
    }
    
    // 2. Custom or auto-discovered 404 template (pre-resolved at startup)
    const notFoundTemplate = resolved404Template;
    
    if (notFoundTemplate && !preferJsonErrorResponse(req)) {
      try {
        // If pages/404.js exists, execute load() data loader
        if (has404DataLoader) {
          try {
            if (isDev && require.cache[require.resolve(config404Path)]) {
              delete require.cache[require.resolve(config404Path)];
            }
            const config404 = require(config404Path);
            const loadFn = typeof config404 === 'function' ? config404 : config404.load;
            if (typeof loadFn === 'function') {
              const loadData = await loadFn({ req, res, db: ctx.db || null, ctx });
              if (loadData && typeof loadData === 'object') {
                Object.assign(ctx, loadData);
              }
            }
          } catch (loadErr) {
            console.error('Error executing 404.js load():', loadErr);
          }
        }

        const html = nunjucksEnv.render(notFoundTemplate, ctx);
        return res.send(html);
      } catch (e) {
        console.error('Error rendering 404 template:', e);
      }
    }
    
    // Default response
    if (!preferJsonErrorResponse(req)) {
      res.send(default404Html());
    } else {
      res.json({ error: 'Not Found', status: 404 });
    }
  };
  fastPath.sealPostRoutes();
  app.use(notFoundHandler);
  
  let customErrorHandler = null;
  app.setErrorHandler = function(handler) {
    customErrorHandler = typeof handler === 'function' ? handler : null;
    return app;
  };

  // Central Error Handler
  app.use(async (err, req, res, next) => {
    if (res.headersSent) {
      return next(err);
    }
    
    // Client connection aborted
    if (err instanceof RequestAbortedError || req.aborted || (req.socket && req.socket.destroyed)) {
      if (!res.headersSent && !res.writableEnded) {
        try {
          res.end();
        } catch (_) {}
      }
      return;
    }

    // Handle timeout errors
    if (req.timedout) {
      console.error('Request timed out:', req.method, req.url);
      res.status(503);
      const ctx = createErrorContext(req);
      
      // Custom timeout handler
      if (typeof errorPages.timeout === 'function') {
        return errorPages.timeout(req, res, ctx);
      }
      
      // Custom or auto-discovered timeout template (pre-resolved at startup)
      const timeoutTemplate = resolved503Template;

      if (timeoutTemplate && !preferJsonErrorResponse(req)) {
        try {
          const html = nunjucksEnv.render(timeoutTemplate, ctx);
          return res.send(html);
        } catch (e) {
          console.error('Error rendering timeout template:', e);
        }
      }
      
      // Default timeout response
      if (!preferJsonErrorResponse(req)) {
        return res.send(default503Html());
      } else {
        return res.json({ error: 'Request Timeout', status: 503 });
      }
    }

    const normalized = normalizeError(err, isDev);
    const status = normalized.status || 500;

    // Attach custom headers from HttpError if present
    if (normalized.headers && typeof normalized.headers === 'object') {
      for (const [key, value] of Object.entries(normalized.headers)) {
        res.setHeader(key, value);
      }
    }

    // Custom Error Handler hook (app.setErrorHandler)
    if (customErrorHandler) {
      try {
        const handled = await customErrorHandler(err, req, res, next);
        if (res.headersSent || handled === true) {
          return;
        }
      } catch (customErr) {
        console.error('[webspresso] Error in custom error handler:', customErr);
      }
    }

    // Log errors based on severity
    if (status >= 500) {
      if (req && req.logger && typeof req.logger.error === 'function') {
        req.logger.error('Server error: ' + (err.message || String(err)), { error: err });
      } else {
        console.error('Server error:', err);
      }
    } else if (isDev && status >= 400) {
      if (req && req.logger && typeof req.logger.warn === 'function') {
        req.logger.warn(`HTTP ${status}: ${normalized.message}`);
      } else {
        console.warn(`[webspresso] HTTP ${status}:`, normalized.message);
      }
    }

    res.status(status);
    const ctx = createErrorContext(req, {
      error: isDev ? err : { message: normalized.message },
      status,
      normalizedError: normalized,
    });
    
    // Custom handler function
    if (typeof errorPages.serverError === 'function') {
      return errorPages.serverError(err, req, res, ctx);
    }
    
    // Custom or auto-discovered 500 template (pre-resolved at startup)
    const serverErrorTemplate = resolved500Template;

    if (status >= 500 && serverErrorTemplate && !preferJsonErrorResponse(req)) {
      try {
        const html = nunjucksEnv.render(serverErrorTemplate, ctx);
        return res.send(html);
      } catch (e) {
        console.error('Error rendering 500 template:', e);
      }
    }
    
    // Default response
    if (!preferJsonErrorResponse(req)) {
      res.send(default500Html(normalized, isDev));
    } else {
      res.json(toErrorResponseObject(normalized, isDev));
    }
  });

  // Decorate app with shutdown lifecycle helpers
  app.shutdownManager = shutdownManager;
  Object.defineProperty(app, 'isShuttingDown', {
    get: () => shutdownManager.isShuttingDown,
    configurable: true,
    enumerable: true,
  });

  app.onShutdown = function(fn) {
    shutdownManager.onShutdown(fn);
    return app;
  };

  app.close = function(reason) {
    return shutdownManager.close(reason);
  };

  app.enableShutdownHooks = function() {
    shutdownManager.enableShutdownHooks();
    return app;
  };

  app.disableShutdownHooks = function() {
    shutdownManager.disableShutdownHooks();
    return app;
  };

  // Wrap app.listen to register server adapter and signal hooks
  const origListen = app.listen.bind(app);
  app.listen = function(...args) {
    const server = origListen(...args);
    app.server = server;

    // HTTP Server Socket Tuning: prevent 502 race conditions behind Cloudflare / Nginx / AWS ALB
    // Node.js defaults keepAliveTimeout to 5s, whereas Cloudflare/ALB default to 60s idle keep-alive.
    // Note: Node requires headersTimeout > keepAliveTimeout.
    const serverOpts = options.server || {};
    const keepAliveTimeout = serverOpts.keepAliveTimeout != null
      ? serverOpts.keepAliveTimeout
      : 65000;
    const headersTimeout = serverOpts.headersTimeout != null
      ? serverOpts.headersTimeout
      : Math.max(keepAliveTimeout + 1000, 66000);

    if (typeof server.keepAliveTimeout === 'number') {
      server.keepAliveTimeout = keepAliveTimeout;
    }
    if (typeof server.headersTimeout === 'number') {
      server.headersTimeout = headersTimeout;
    }

    const adapter = new NodeHttpAdapter(server);
    shutdownManager.registerAdapter(adapter);

    if (shutdownConfig.enabled !== false && !isTest) {
      shutdownManager.enableShutdownHooks();
    }

    // Development startup banner
    const shouldShowBanner =
      devOpts.banner !== false &&
      options.banner !== false &&
      isDev &&
      !isTest;

    if (shouldShowBanner) {
      server.once('listening', () => {
        getDevBannerMod().printDevBanner({
          app,
          server,
          routeTable: bannerRoutes,
          options,
          db: options.db ?? null,
          serviceRegistry,
          pluginManager,
          logger: options.logger || console,
          showRouteTable: devOpts.routeTable !== false && options.routeTable !== false,
        });
      });
    }

    return server;
  };

  app.printDevBanner = function(opts = {}) {
    getDevBannerMod().printDevBanner({
      app,
      server: app.server,
      routeTable: bannerRoutes,
      options,
      db: options.db ?? null,
      serviceRegistry,
      pluginManager,
      logger: options.logger || console,
      showRouteTable: true,
      ...opts,
    });
  };

  app.formatDevBanner = function(opts = {}) {
    return getDevBannerMod().formatDevBanner({
      app,
      server: app.server,
      routeTable: bannerRoutes,
      options,
      db: options.db ?? null,
      serviceRegistry,
      pluginManager,
      ...opts,
    });
  };

  const originalHandle = typeof app.handle === 'function' ? app.handle : null;
  app.handle = function(reqOrWebReq, resOrEnv, maybeNext) {
    if (
      reqOrWebReq &&
      !reqOrWebReq.socket &&
      typeof Request !== 'undefined' &&
      reqOrWebReq instanceof Request
    ) {
      return handleWebRequest(app, reqOrWebReq, resOrEnv);
    }
    return originalHandle ? originalHandle.call(this, reqOrWebReq, resOrEnv, maybeNext) : null;
  };

  app.inject = async function(injectOpts = {}) {
    const method = injectOpts.method || 'GET';
    const url = injectOpts.url || '/';
    const req = new Request(`http://localhost${url}`, {
      method,
      headers: injectOpts.headers || {},
      body: injectOpts.body && method !== 'GET' && method !== 'HEAD'
        ? (typeof injectOpts.body === 'string' ? injectOpts.body : JSON.stringify(injectOpts.body))
        : undefined,
    });
    const res = await app.handle(req);
    const text = await res.text();
    const headersObj = {};
    if (res.headers && typeof res.headers.forEach === 'function') {
      res.headers.forEach((val, key) => {
        headersObj[key] = val;
      });
    }
    return {
      statusCode: res.status,
      status: res.status,
      headers: headersObj,
      body: text,
      text,
      json: () => JSON.parse(text),
    };
  };

  Object.assign(app, {
    app,
    core,
    http: httpAdapter,
    nunjucksEnv,
    templateEngine,
    pluginManager,
    authMiddleware,
    shutdownManager,
    events: eventDispatcher,
    timeouts,
    close: (reason) => core.close(reason),
  });
  return app;
  } catch (err) {
    try {
      shutdownManager.close('startup_failure');
    } catch (cleanupErr) {
      console.warn('[webspresso] Cleanup error after startup failure:', cleanupErr?.message);
    }
    throw err;
  }
}

// Export for use as library
module.exports = { createApp, fastETag, handleWebRequest };
