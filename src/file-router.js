/**
 * Webspresso File-Based Router
 * Scans pages/ directory and registers routes automatically
 */

const fs = require('fs');
const path = require('path');
const { compileSchema, invalidateSchema } = require('../core/compileSchema');
const { applySchema } = require('../core/applySchema');
const { translateValidationIssues, getTranslatorForRequest } = require('./api/validation-i18n');
const { createHelpers, getAssetManager } = require('./helpers');
const {
  loadNjkRouteTemplate,
  parseNjkFrontmatter,
  frontmatterToPatches,
  clearNjkFrontmatterCaches,
  registerClearHook,
} = require('./njk-frontmatter');
const { renderStream } = require('../core/ssr/stream');
const {
  loadCascadingMiddlewares,
  runMiddlewareChain,
  findCascadingLayouts,
  executeCascadingLayoutLoads,
  applyCascadingLayouts,
  findNearestErrorBoundary,
  findNearestLoadingTemplate,
  templateHasExtends,
} = require('./routing/cascading');
const {
  isMiddlewareFactory,
  resolveNamedMiddleware,
  resolveMiddlewares,
} = require('./routing/middleware-resolver');
const {
  apiResult,
  isApiResultEnvelope,
  sendApiResult,
  ensureRequestMemo,
  attachSsrFragmentHelper,
  resolvePendingSsrFragments,
  createFragmentRefreshHandler,
} = require('../core/client/server-fragments');
const {
  isValidBcp47Locale,
  selectClientTranslations,
  renderClientI18nScript,
  injectClientI18nIntoHtml,
} = require('../core/client/i18n-server');


const NOOP = () => {};
const EMPTY_OBJECT = Object.freeze({});

/**
 * Handles directory-level error boundaries (_error.njk and companion _error.js)
 * @returns {Promise<boolean>} True if rendered, false if unhandled
 */
async function handleDirectoryErrorBoundary({
  err,
  route,
  req,
  res,
  ctx,
  absolutePagesDir,
  nunjucks,
  isDev,
  compiledStringTemplateCache,
  baseHelpers,
}) {
  if (res.headersSent) {
    return false;
  }

  const errorBoundary = findNearestErrorBoundary(absolutePagesDir, route.file, isDev);
  if (!errorBoundary) {
    return false;
  }

  const statusCode =
    err?.status ||
    err?.statusCode ||
    (typeof err?.getStatus === 'function' ? err.getStatus() : null) ||
    500;

  try {
    let errorData = {};
    let errorConfig = null;

    if (errorBoundary.configPath) {
      try {
        if (isDev && require.cache[require.resolve(errorBoundary.configPath)]) {
          delete require.cache[require.resolve(errorBoundary.configPath)];
        }
        const mod = require(errorBoundary.configPath);
        errorConfig = mod?.default || mod;
        const loadFn = typeof errorConfig === 'function' ? errorConfig : errorConfig?.load;
        if (typeof loadFn === 'function') {
          const loaded = await loadFn({
            req,
            res,
            error: err,
            ctx,
            db: req.db,
          });
          if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
            Object.assign(errorData, loaded);
          }
        }
      } catch (loadErr) {
        console.error(`[webspresso] Error in _error.js loader "${errorBoundary.configPath}":`, loadErr.message);
      }
    }

    const njkTpl = loadNjkRouteTemplate(errorBoundary.fullPath, isDev);
    if (njkTpl.dataPatch && Object.keys(njkTpl.dataPatch).length > 0) {
      Object.assign(errorData, njkTpl.dataPatch);
    }

    const isProduction = process.env.NODE_ENV === 'production';
    const maskServerError = !isDev && isProduction && statusCode >= 500 && err?.expose !== true;
    const safeErrorMessage = maskServerError ? 'Internal Server Error' : (err?.message || 'An error occurred');
    const errorRenderContext = {
      ...(ctx?.data || {}),
      ...errorData,
      error: {
        message: safeErrorMessage,
        status: statusCode,
        statusCode,
        code: maskServerError ? 'INTERNAL_SERVER_ERROR' : (err?.code || 'ERROR'),
        name: maskServerError ? 'Error' : (err?.name || 'Error'),
        details: maskServerError ? undefined : err?.details,
        fields: maskServerError ? undefined : err?.fields,
        stack: isDev ? err?.stack : undefined,
      },
      route: {
        routePath: route.routePath,
        file: route.file,
      },
      meta: Object.assign({}, ctx?.meta, {
        title: errorData.title || `Error ${statusCode}`,
        description: errorData.description || safeErrorMessage,
      }),
      locale: ctx?.locale,
      t: ctx?.t,
      fsy: ctx?.fsy || (typeof createHelpers === 'function' ? createHelpers({ req, res, locale: ctx?.locale || 'en' }) : {}),
      clientRuntime: ctx?.clientRuntime,
      req: {
        path: req.path,
        query: req.query,
        params: req.params,
        method: req.method,
        url: req.url,
      },
      isDev,
    };

    let html;
    if (njkTpl.useStringRender && njkTpl.templateBody != null) {
      if (typeof nunjucks.Template === 'function') {
        let compiled = isDev ? null : compiledStringTemplateCache.get(errorBoundary.fullPath);
        if (!compiled || (isDev && compiled._templateBody !== njkTpl.templateBody)) {
          compiled = new nunjucks.Template(njkTpl.templateBody, nunjucks, errorBoundary.fullPath);
          compiled._templateBody = njkTpl.templateBody;
          compiledStringTemplateCache.set(errorBoundary.fullPath, compiled);
        }
        html = compiled.render(errorRenderContext);
      } else if (typeof nunjucks.renderString === 'function') {
        html = nunjucks.renderString(njkTpl.templateBody, errorRenderContext, { path: errorBoundary.fullPath });
      } else {
        html = nunjucks.render(errorBoundary.errorRelPath, errorRenderContext);
      }
    } else {
      html = nunjucks.render(errorBoundary.errorRelPath, errorRenderContext);
    }

    const shouldApplyLayout = errorConfig?.layout !== false &&
      errorData?.layout !== false &&
      !templateHasExtends(njkTpl.templateBody, errorBoundary.fullPath, isDev);

    if (shouldApplyLayout) {
      const errorLayouts = findCascadingLayouts(absolutePagesDir, errorBoundary.errorRelPath, isDev);
      if (errorLayouts.length > 0) {
        const layoutCtx = { data: { ...errorRenderContext } };
        await executeCascadingLayoutLoads(errorLayouts, req, layoutCtx, isDev);
        const mergedLayoutContext = { ...errorRenderContext, ...(layoutCtx.data || {}) };
        html = applyCascadingLayouts(nunjucks, errorLayouts, html, mergedLayoutContext, isDev);
      }
    }

    res.status(statusCode);
    res.send(html);
    return true;
  } catch (renderErr) {
    console.error(`[webspresso] Failed rendering error boundary "${errorBoundary.errorRelPath}":`, renderErr);
    return false;
  }
}
const EMPTY_ARRAY = Object.freeze([]);

function sharedCtxSse(sourceOrOptions, maybeOptions) {
  return this.res && typeof this.res.sse === 'function' ? this.res.sse(sourceOrOptions, maybeOptions) : null;
}
function sharedCtxStreamText(sourceOrCallback, maybeOptions) {
  return this.res && typeof this.res.streamText === 'function' ? this.res.streamText(sourceOrCallback, maybeOptions) : null;
}
function sharedCtxStreamJson(sourceOrCallback, maybeOptions) {
  return this.res && typeof this.res.streamJson === 'function' ? this.res.streamJson(sourceOrCallback, maybeOptions) : null;
}
function sharedFileRouterResApiResult(data, meta) {
  return sendApiResult(this.req, this, apiResult(data, meta));
}


const {
  CLIENT_FILE_RE,
  lruGet,
  lruSet,
  clearRouteUtilsCache,
  rewriteDynamicRouteMarkers,
  isRouteGroupSegment,
  stripRouteGroups,
  isApiRouteFile,
  filePathToRoute,
  routeRegistrationMeta,
  compareRouteRegistrationOrder,
  extractMethodFromFilename,
  resolvePageAssets,
  toList,
  applyPageAssetsToTemplateData,
  scanDirectory,
} = require('./file-router/route-utils');
const {
  MAX_TRANSLATOR_CACHE,
  translatorCache,
  clearI18nCaches,
  parseSupportedLocaleSet,
  getDefaultLocale,
  loadI18n,
  appendLocaleVaryHeader,
  createTranslator,
  detectLocale,
} = require('./file-router/i18n');

const MAX_CONFIG_CACHE = 1000;

// Cache for route configs in production
const configCache = new Map();

// Dev-only: avoid require() on every SSR request when the .js file is unchanged (mtime)
const routeConfigDevCache = new Map();

// Cache for compiled frontmatter string templates (key: fullPath, value: compiled Template)
const compiledStringTemplateCache = new Map();

function clearCompiledStringTemplateCache() {
  compiledStringTemplateCache.clear();
}

if (typeof registerClearHook === 'function') {
  registerClearHook(clearCompiledStringTemplateCache);
}

function clearTranslatorCache() {
  clearI18nCaches();
  clearRouteUtilsCache();
  configCache.clear();
}

/**
 * Load route config module
 * @param {string} configPath - Path to config .js file
 * @param {boolean} isDev - Is development mode
 * @returns {Object|null} Route config or null
 */
function loadRouteConfig(configPath, isDev) {
  if (!isDev) {
    if (configCache.has(configPath)) {
      return lruGet(configCache, configPath);
    }
    if (!fs.existsSync(configPath)) {
      lruSet(configCache, configPath, null, MAX_CONFIG_CACHE);
      return null;
    }
    try {
      const config = require(configPath);
      lruSet(configCache, configPath, config, MAX_CONFIG_CACHE);
      return config;
    } catch (err) {
      console.error('Error loading route config:', configPath, err.message);
      lruSet(configCache, configPath, null, MAX_CONFIG_CACHE);
      return null;
    }
  }

  if (!fs.existsSync(configPath)) {
    routeConfigDevCache.delete(configPath);
    return null;
  }

  try {
    const stats = fs.statSync(configPath);
    const devCached = routeConfigDevCache.get(configPath);
    if (devCached && devCached.mtime >= stats.mtimeMs) {
      return devCached.config;
    }
    if (require.cache[require.resolve(configPath)]) {
      delete require.cache[require.resolve(configPath)];
    }
    const config = require(configPath);
    routeConfigDevCache.set(configPath, { mtime: stats.mtimeMs, config });
    return config;
  } catch (err) {
    console.error('Error loading route config:', configPath, err.message);
    return null;
  }
}

/**
 * Load global hooks
 * @param {string} pagesDir - Pages directory path
 * @param {boolean} isDev - Is development mode
 * @returns {Object|null} Global hooks or null
 */
function loadGlobalHooks(pagesDir, isDev) {
  const hooksPath = path.join(pagesDir, '_hooks.js');
  return loadRouteConfig(hooksPath, isDev);
}

/**
 * Execute a hook if it exists
 * @param {Object} hooks - Hooks object
 * @param {string} hookName - Hook name
 * @param {Object} ctx - Context object
 */
function executeHook(hooks, hookName, ctx, ...extra) {
  if (!hooks || typeof hooks[hookName] !== 'function') {
    return;
  }
  return hooks[hookName](ctx, ...extra);
}

function runHooks(globalHooks, routeHooks, hookName, ctx, ...extra) {
  const gFn = globalHooks ? globalHooks[hookName] : undefined;
  const rFn = routeHooks ? routeHooks[hookName] : undefined;
  if (typeof gFn !== 'function' && typeof rFn !== 'function') return;
  return (async () => {
    if (typeof gFn === 'function') {
      const gRes = gFn(ctx, ...extra);
      if (gRes && typeof gRes.then === 'function') await gRes;
    }
    if (typeof rFn === 'function') {
      const rRes = rFn(ctx, ...extra);
      if (rRes && typeof rRes.then === 'function') await rRes;
    }
  })();
}


/**
 * Mount all pages as routes on the Express app
 * @param {Object} app - Express app
 * @param {Object} options - Options
 * @param {string} options.pagesDir - Pages directory path
 * @param {Object} options.nunjucks - Nunjucks environment
 * @param {Object} options.middlewares - Named middleware registry
 * @param {Object} options.pluginManager - Plugin manager instance
 * @param {boolean} options.silent - Suppress console output
 * @param {Object} options.db - Database instance (exposed as ctx.db in load/meta)
 * @param {{ alpine?: boolean, swup?: boolean }} [options.clientRuntime] - Passed to Nunjucks as `clientRuntime` (default both false)
 * @param {boolean|{enabled?: boolean, stylesheets?: boolean, scripts?: boolean}} [options.pageAssets] - If set, `load()` may return `stylesheets` / `scripts` promoted to `pageHead` in templates
 * @returns {Array} Route metadata for plugins
 */
function mountPages(app, options) {
  const {
    pagesDir,
    nunjucks,
    middlewares = {},
    pluginManager = null,
    silent = false,
    db = null,
    clientRuntime: clientRuntimeOpt = null,
    pageAssets: pageAssetsOpt = null,
    serviceRegistry = null,
  } = options;
  const pageAssetsResolved = resolvePageAssets(pageAssetsOpt);
  const clientRuntime = clientRuntimeOpt && typeof clientRuntimeOpt === 'object'
    ? { alpine: !!clientRuntimeOpt.alpine, swup: !!clientRuntimeOpt.swup }
    : { alpine: false, swup: false };
  // createApp() passes its own decision (NODE_ENV === 'development' or options.isDev). The env
  // fallback only applies to direct mountPages() callers; without it, NODE_ENV=test or an unset
  // NODE_ENV re-required API handlers and re-read templates from disk on every request.
  const isDev = options.isDev !== undefined
    ? Boolean(options.isDev)
    : process.env.NODE_ENV !== 'production';
  const log = silent ? NOOP : console.log.bind(console);
  
  // Get absolute path to pages directory
  const absolutePagesDir = path.resolve(pagesDir);

  // Single-pass directory scanner with startup collision & case-sensitivity checks (0 statSync calls)
  function getGenericSegment(name) {
    if (name.startsWith('[') && name.endsWith(']')) {
      const inner = name.slice(1, -1);
      if (inner.startsWith('...')) return '*';
      return ':param';
    }
    return name;
  }

  function scanAndCheckDir(dirPath, relativeDir = '', isApi = false) {
    if (!fs.existsSync(dirPath)) return [];
    let children;
    try {
      children = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (_) {
      return [];
    }
    const kept = [];
    const files = [];

    for (const entry of children) {
      const child = entry.name;
      if (child.startsWith('_') || child === 'locales' || CLIENT_FILE_RE.test(child)) continue;
      const fullPath = path.join(dirPath, child);
      const relPath = relativeDir ? path.join(relativeDir, child) : child;

      // 1. Check case-sensitivity issues
      if (child !== child.toLowerCase()) {
        console.warn(`[webspresso] WARNING: Path "pages/${relPath.split(path.sep).join('/')}" contains uppercase letters. Use lowercase to avoid routing issues on case-sensitive filesystems.`);
      }

      if (entry.isDirectory()) {
        if (child === 'api' && relativeDir === '') {
          files.push(...scanAndCheckDir(fullPath, relPath, true));
        } else {
          files.push(...scanAndCheckDir(fullPath, relPath, isApi));
          if (!isApi) {
            kept.push({ name: child, isDir: true, original: child });
          }
        }
      } else if (entry.isFile()) {
        files.push(relPath);
        const ext = path.extname(child);
        if (isApi) {
          if (ext === '.js') {
            const base = path.basename(child, ext);
            kept.push({ name: base, isDir: false, original: child });
          }
        } else {
          if (ext === '.njk') {
            const base = path.basename(child, ext);
            kept.push({ name: base, isDir: false, original: child });
          }
        }
      }
    }

    // 2. Check dynamic route collisions
    const groups = new Map();
    for (const item of kept) {
      const normalized = getGenericSegment(item.name);
      if (!groups.has(normalized)) {
        groups.set(normalized, []);
      }
      groups.get(normalized).push(item);
    }

    for (const [norm, items] of groups.entries()) {
      if (items.length > 1) {
        const namesList = items.map(item => `"${item.original}"`).join(' and ');
        console.warn(`[webspresso] WARNING: Dynamic route collision in "pages/${relativeDir.split(path.sep).join('/')}": ${namesList} resolve to the same segment "${norm}" and will conflict at runtime.`);
      }
    }

    return files;
  }

  // Load global hooks
  const globalHooks = loadGlobalHooks(absolutePagesDir, isDev);
  
  // Single-pass scan for files and checks (bypassed if pre-scanned files provided by discovery phase)
  const files = (Array.isArray(options.scannedFiles) && options.scannedFiles.length >= 0)
    ? options.scannedFiles
    : scanAndCheckDir(absolutePagesDir, '');
  const filesSet = new Set(files);
  
  // Separate SSR pages and API routes
  const ssrRoutes = [];
  const apiRoutes = [];
  
  for (const file of files) {
    if (CLIENT_FILE_RE.test(file)) continue;
    const ext = path.extname(file);
    const isApi = isApiRouteFile(file);
    
    if (isApi && ext === '.js') {
      // API route
      const { method, baseName } = extractMethodFromFilename(path.basename(file));
      const dirPart = path.dirname(file);
      const routePath = dirPart === '.' 
        ? `/${baseName}` 
        : `/${dirPart}/${baseName}`.split(path.sep).join('/');
      
      apiRoutes.push({
        file,
        method,
        routePath: filePathToRoute(routePath, ''),
        fullPath: path.join(absolutePagesDir, file)
      });
    } else if (ext === '.njk') {
      // SSR page
      const routePath = filePathToRoute(file, '.njk');
      const configRel = file.replace(/\.njk$/, '.js');
      const hasCompanionConfig = filesSet.has(configRel);
      const configPath = path.join(absolutePagesDir, configRel);
      const routeDir = path.dirname(path.join(absolutePagesDir, file));
      
      ssrRoutes.push({
        file,
        routePath,
        fullPath: path.join(absolutePagesDir, file),
        configPath,
        hasCompanionConfig,
        routeDir
      });
    }
  }
  
  // Sort routes: static before dynamic before catch-all; then more literal segments, then deeper paths
  const sortRoutes = (routes) => routes.sort(compareRouteRegistrationOrder);
  sortRoutes(apiRoutes);
  sortRoutes(ssrRoutes);

  // Check for duplicate route bindings
  const registeredRouteMap = new Map();
  for (const r of [...apiRoutes, ...ssrRoutes]) {
    const key = `${(r.method || 'GET').toUpperCase()} ${r.routePath}`;
    if (registeredRouteMap.has(key)) {
      const existing = registeredRouteMap.get(key);
      console.warn(`[webspresso] WARNING: Duplicate route detected: ${key} in "${r.file}" conflicts with existing route in "${existing.file}".`);
    } else {
      registeredRouteMap.set(key, r);
    }
  }

  const apiStatic = apiRoutes.filter((r) => routeRegistrationMeta(r.routePath).tier === 0);
  const apiDynamic = apiRoutes.filter((r) => routeRegistrationMeta(r.routePath).tier !== 0);
  const ssrStatic = ssrRoutes.filter((r) => routeRegistrationMeta(r.routePath).tier === 0);
  const ssrDynamic = ssrRoutes.filter((r) => routeRegistrationMeta(r.routePath).tier !== 0);

  const API_CTX_TR_KEY = Symbol('wsApiCtxTr');
  const API_CTX_DESCRIPTORS = {
    query: {
      configurable: true,
      enumerable: true,
      get() {
        return this.req.query || {};
      },
    },
    service: {
      configurable: true,
      enumerable: true,
      get() {
        return this.req.service;
      },
    },
    locale: {
      configurable: true,
      enumerable: true,
      get() {
        let tr = this[API_CTX_TR_KEY];
        if (!tr) {
          tr = getTranslatorForRequest(this.req, this._trOpts);
          this[API_CTX_TR_KEY] = tr;
        }
        return tr.locale;
      },
    },
    t: {
      configurable: true,
      enumerable: true,
      get() {
        let tr = this[API_CTX_TR_KEY];
        if (!tr) {
          tr = getTranslatorForRequest(this.req, this._trOpts);
          this[API_CTX_TR_KEY] = tr;
        }
        return tr.t;
      },
    },
    sse: {
      configurable: true,
      enumerable: true,
      get() {
        const res = this.res;
        return (sourceOrOptions, maybeOptions) =>
          res && typeof res.sse === 'function' ? res.sse(sourceOrOptions, maybeOptions) : null;
      },
    },
    streamText: {
      configurable: true,
      enumerable: true,
      get() {
        const res = this.res;
        return (sourceOrCallback, maybeOptions) =>
          res && typeof res.streamText === 'function' ? res.streamText(sourceOrCallback, maybeOptions) : null;
      },
    },
    streamJson: {
      configurable: true,
      enumerable: true,
      get() {
        const res = this.res;
        return (sourceOrCallback, maybeOptions) =>
          res && typeof res.streamJson === 'function' ? res.streamJson(sourceOrCallback, maybeOptions) : null;
      },
    },
  };

  /** Register API routes (shared by static phase and dynamic phase). */
  const registerApiRoutes = (routes) => {
    for (const route of routes) {
      if (options.skipExistingRoutes && options.skipExistingRoutes.has(route.method || 'GET', route.routePath)) {
        continue;
      }
      let handlerFn = null;
      let preResolvedMw = null;
      let lastRouteMtime = null;
      let lastMiddlewareSig = null;
      let preCompiledSchema = null;
      const hasWildcard = route.routePath.includes('*');
      const routeDir = route.routeDir || (route.fullPath ? path.dirname(route.fullPath) : '');
      const trOpts = { pagesDir: absolutePagesDir, routeDir, isDev };
      let cachedCascadingMw = null;

      // In production, eager-load to compile schemas & fail fast at startup
      if (!isDev) {
        let handler;
        try {
          handler = require(route.fullPath);
        } catch (loadErr) {
          console.error(`Failed to load API route ${route.file}:`, loadErr);
          continue;
        }
        handlerFn = typeof handler === 'function' ? handler : handler.default || handler.handler;
        if (typeof handlerFn !== 'function') {
          console.warn(`API route ${route.file} does not export a function`);
          continue;
        }
        preResolvedMw = handler.middleware
          ? resolveMiddlewares(handler.middleware, middlewares)
          : EMPTY_ARRAY;
        cachedCascadingMw = loadCascadingMiddlewares(absolutePagesDir, route.file, middlewares, false);
        try {
          preCompiledSchema = compileSchema(route.fullPath, handler);
        } catch (schemaErr) {
          console.error(`API schema compile error ${route.routePath}:`, schemaErr);
        }
      }
      
      app[route.method](route.routePath, async (req, res, next) => {
        try {
          if (hasWildcard && req.params) {
            for (const val of Object.values(req.params)) {
              if (Array.isArray(val) && req.params[0] === undefined) {
                req.params[0] = val.join('/');
                break;
              }
            }
          }
          // Same instance as createApp({ db }) / getAppContext().db — available to handler & route middleware
          if (db != null && !req.db) {
            req.db = db;
          }
          // Use `in` check to avoid eagerly triggering app.request's lazy `service` getter
          if (serviceRegistry != null && !('service' in req)) {
            req.service = (name, input, opts) =>
              serviceRegistry.call(name, input, { req, res, db }, opts);
          }

          let fn = handlerFn;
          let compiledSchema = preCompiledSchema;

          // Reload handler and schema in dev mode
          if (isDev) {
            if (require.cache[require.resolve(route.fullPath)]) {
              delete require.cache[require.resolve(route.fullPath)];
            }
            let currentHandler;
            try {
              currentHandler = require(route.fullPath);
            } catch (err) {
              console.error(`Failed to load API route ${route.file}:`, err);
              return res.status(500).json({
                error: 'Internal Server Error',
                message: isDev ? `Failed to load API route: ${err.message}` : 'Internal Server Error',
              });
            }
            fn = typeof currentHandler === 'function' 
              ? currentHandler 
              : currentHandler.default || currentHandler.handler;

            if (typeof fn !== 'function') {
              // A helper module living in pages/api is not a route: answer 404 instead of a 500
              if (isDev) {
                console.warn(`API route ${route.file} exports no handler; responding 404. Prefix helper files with "_" to keep them out of routing.`);
              }
              return next();
            }

            // In dev mode, re-resolve middleware when file is modified or middleware config changes.
            // When unchanged across requests, preserve resolved instances (e.g. stateful in-memory rate limiters).
            let fileMtime = null;
            try {
              fileMtime = fs.statSync(route.fullPath).mtimeMs;
            } catch (_) {}

            const rawMw = currentHandler.middleware;
            const mwSig = Array.isArray(rawMw)
              ? rawMw.map((m) => (typeof m === 'string' ? m : (Array.isArray(m) ? JSON.stringify(m) : (m?.name || 'fn')))).join(',')
              : (typeof rawMw === 'string' ? rawMw : (rawMw ? 'custom' : 'none'));

            if (preResolvedMw === null || fileMtime !== lastRouteMtime || mwSig !== lastMiddlewareSig) {
              preResolvedMw = currentHandler.middleware
                ? resolveMiddlewares(currentHandler.middleware, middlewares)
                : EMPTY_ARRAY;
              lastRouteMtime = fileMtime;
              lastMiddlewareSig = mwSig;
            }

            invalidateSchema(route.fullPath);
            try {
              compiledSchema = compileSchema(route.fullPath, currentHandler);
            } catch (schemaErr) {
              console.error(`API schema compile error ${route.routePath}:`, schemaErr);
              res.status(500).json({ error: 'Internal Server Error', message: schemaErr.message });
              return;
            }
          }

          const routeMw = preResolvedMw || EMPTY_ARRAY;

          // Run cascading folder middlewares (_middleware.js) before schema validation (auth & rate-limit first)
          const cascadingMw = isDev
            ? loadCascadingMiddlewares(absolutePagesDir, route.file, middlewares, true)
            : cachedCascadingMw;
          if (cascadingMw && cascadingMw.length) {
            await runMiddlewareChain(cascadingMw, req, res);
            if (res.headersSent) return;
          }

          // Run route middlewares before schema validation (prevents unauthenticated schema probing & rate-limit bypass)
          if (routeMw.length) {
            await runMiddlewareChain(routeMw, req, res);
            if (res.headersSent) return;
          }

          try {
            applySchema(req, compiledSchema);
          } catch (err) {
            if (err && (err.name === 'ZodError' || Array.isArray(err.issues))) {
              const translatedIssues = translateValidationIssues(err.issues, {
                req,
                pagesDir: absolutePagesDir,
                routeDir,
                isDev,
              });
              // Same envelope as other framework errors (status/error/message/code) plus issues
              appendLocaleVaryHeader(res);
              return res.status(400).json({
                status: 400,
                error: 'Validation Error',
                message: 'Validation Error',
                code: 'VALIDATION_ERROR',
                issues: translatedIssues,
              });
            }
            throw err;
          }

          appendLocaleVaryHeader(res);

          const apiCtx = (err) => next(err);
          apiCtx.req = req;
          apiCtx.res = res;
          apiCtx.next = next;
          apiCtx.params = req.params || {};
          apiCtx.body = req.body || {};
          apiCtx.input = req.input;
          apiCtx.db = db;
          apiCtx.result = apiResult;
          apiCtx.apiResult = apiResult;
          apiCtx._trOpts = trOpts;
          Object.defineProperties(apiCtx, API_CTX_DESCRIPTORS);

          ensureRequestMemo(req, apiCtx);
          if (res && !res.apiResult) {
            res.apiResult = sharedFileRouterResApiResult;
          }

          const result = await fn(req, res, apiCtx);
          if (res && !res.headersSent && !res.writableEnded && !res.finished) {
            if (isApiResultEnvelope(result)) {
              sendApiResult(req, res, result);
            } else if (result !== undefined && result !== res && result !== req && typeof res.json === 'function') {
              res.json(result);
            }
          }
        } catch (err) {
          console.error(`API error ${route.routePath}:`, err);
          const hookCtx = { req, res, error: err };
          try {
            await executeHook(globalHooks, 'onError', hookCtx, err);
          } catch (hookErr) {
            console.error('Error in onError hook:', hookErr);
          }
          return next(err);
        }
      });
      
      log(`  ${route.method.toUpperCase()} ${route.routePath} -> ${route.file}`);
    }
  };

  /** Register SSR GET routes (shared by static phase and dynamic phase). */
  const registerSsrRoutes = (routes) => {
    for (const route of routes) {
      if (options.skipExistingRoutes && options.skipExistingRoutes.has('GET', route.routePath)) {
        continue;
      }
      const mountConfig = (!isDev && route.hasCompanionConfig)
        ? loadRouteConfig(route.configPath, false)
        : null;
      let preResolvedPageMw = mountConfig?.middleware
        ? resolveMiddlewares(mountConfig.middleware, middlewares)
        : (!isDev ? EMPTY_ARRAY : null);
      let lastPageConfigMtime = null;
      let lastPageMwSig = null;
      const staticRouteHooks = mountConfig?.hooks || EMPTY_OBJECT;
      const staticHasAnyHooks = Boolean(
        (globalHooks && Object.keys(globalHooks).length > 0) ||
        (staticRouteHooks && Object.keys(staticRouteHooks).length > 0)
      );
      const isWildcardRoute = route.routePath.includes('*');
      const hasPageAssetsEnabled = Boolean(pageAssetsResolved && pageAssetsResolved.enabled);

      app.get(route.routePath, async (req, res, next) => {
        try {
          if (isWildcardRoute && req.params) {
            for (const val of Object.values(req.params)) {
              if (Array.isArray(val) && req.params[0] === undefined) {
                req.params[0] = val.join('/');
                break;
              }
            }
          }
          // Detect locale
          const supported = parseSupportedLocaleSet();
          const defaultLocale = getDefaultLocale(supported);
          const locale = detectLocale(req, supported, defaultLocale);
          appendLocaleVaryHeader(res);
          
          // Load translations (primary + fallback)
          let t;
          if (!isDev) {
            const transKey = `${absolutePagesDir}::${route.routeDir}::${locale}::${defaultLocale}`;
            t = lruGet(translatorCache, transKey);
            if (!t) {
              const translations = loadI18n(absolutePagesDir, route.routeDir, locale, false);
              const fallbackTranslations = (locale !== defaultLocale)
                ? loadI18n(absolutePagesDir, route.routeDir, defaultLocale, false)
                : EMPTY_OBJECT;
              t = createTranslator(translations, {
                locale,
                fallbackTranslations,
                fallbackLocale: defaultLocale,
              });
              lruSet(translatorCache, transKey, t, MAX_TRANSLATOR_CACHE);
            }
          } else {
            const translations = loadI18n(absolutePagesDir, route.routeDir, locale, true);
            const fallbackTranslations = (locale !== defaultLocale)
              ? loadI18n(absolutePagesDir, route.routeDir, defaultLocale, true)
              : EMPTY_OBJECT;
            t = createTranslator(translations, {
              locale,
              fallbackTranslations,
              fallbackLocale: defaultLocale,
            });
          }
          
          // Load route config
          const config = isDev
            ? (route.hasCompanionConfig ? loadRouteConfig(route.configPath, true) : null)
            : mountConfig;
          const routeHooks = isDev ? (config?.hooks || EMPTY_OBJECT) : staticRouteHooks;
          if (isDev) {
            const configMtime = (route.hasCompanionConfig && route.configPath)
              ? (routeConfigDevCache.get(route.configPath)?.mtime ?? null)
              : null;
            const rawMw = config?.middleware;
            const mwSig = Array.isArray(rawMw)
              ? rawMw.map((m) => (typeof m === 'string' ? m : (Array.isArray(m) ? JSON.stringify(m) : (m?.name || 'fn')))).join(',')
              : (typeof rawMw === 'string' ? rawMw : (rawMw ? 'custom' : 'none'));

            if (preResolvedPageMw === null || configMtime !== lastPageConfigMtime || mwSig !== lastPageMwSig) {
              preResolvedPageMw = config?.middleware
                ? resolveMiddlewares(config.middleware, middlewares)
                : EMPTY_ARRAY;
              lastPageConfigMtime = configMtime;
              lastPageMwSig = mwSig;
            }
          }
          const pageMw = preResolvedPageMw || EMPTY_ARRAY;
        
        // Create context with plugin helpers merged
        const baseHelpers = createHelpers({ req, res, locale, t, defaultLocale });
        const pluginStaticHelpers = pluginManager ? pluginManager.getHelpers() : EMPTY_OBJECT;
        const contentApi = pluginManager ? pluginManager.getPluginAPI('content') : null;
        let pluginDynamicHelpers = null;
        if (pluginManager) {
          if (contentApi?.createRequestHelpers) {
            const buildHelpers = contentApi.createRequestHelpers();
            pluginDynamicHelpers = { content: buildHelpers(req) };
          }
          if (typeof pluginManager.getRequestHelpers === 'function') {
            const reqHelpers = pluginManager.getRequestHelpers(req);
            if (reqHelpers) {
              pluginDynamicHelpers = Object.assign(pluginDynamicHelpers || {}, reqHelpers);
            }
          }
        }
        
        const njkTpl = loadNjkRouteTemplate(route.fullPath, isDev);
        const hasMetaI18n = Boolean(
          (t.translations && t.translations.meta) ||
          (t.fallbackTranslations && t.fallbackTranslations.meta)
        );
        const metaTitle = hasMetaI18n ? t('meta.title') : 'meta.title';
        const metaDesc = hasMetaI18n ? t('meta.description') : 'meta.description';

        const ctx = {
          req,
          res,
          db,
          path: route.routePath,
          file: route.file,
          routeDir: route.routeDir,
          locale,
          t,
          service: (name, input, opts) => {
            if (serviceRegistry) {
              return serviceRegistry.call(name, input, ctx, opts);
            }
            throw new Error(`Services not configured. Cannot call service '${name}'.`);
          },
          data: njkTpl.dataPatch ? { ...njkTpl.dataPatch } : {},
          meta: {
            title: metaTitle !== 'meta.title' ? metaTitle : null,
            description: metaDesc !== 'meta.description' ? metaDesc : null,
            indexable: true,
            canonical: null,
            ...njkTpl.metaPatch,
          },
          fsy: pluginDynamicHelpers
            ? Object.assign(baseHelpers, pluginStaticHelpers, pluginDynamicHelpers)
            : (pluginStaticHelpers !== EMPTY_OBJECT ? Object.assign(baseHelpers, pluginStaticHelpers) : baseHelpers),
          clientRuntime,
        };
        
        ensureRequestMemo(req, ctx);
        ctx.ctx = ctx;
        req.context = ctx;
        req.ctx = ctx;
        req.req = req;
        req.res = res;
        if (db && !req.db) req.db = db;
        // Use `in` check so we don't eagerly trigger app.request's lazy `service` getter
        if (!('service' in req)) req.service = ctx.service;

        const hasAnyHooks = isDev
          ? Boolean(
              (globalHooks && Object.keys(globalHooks).length > 0) ||
              (routeHooks && Object.keys(routeHooks).length > 0)
            )
          : staticHasAnyHooks;
        let hookPromise;
        if (hasAnyHooks) {
          hookPromise = runHooks(globalHooks, routeHooks, 'onRequest', ctx);
          if (hookPromise) await hookPromise;
          hookPromise = runHooks(globalHooks, routeHooks, 'onRoute', ctx);
          if (hookPromise) await hookPromise;
          hookPromise = runHooks(globalHooks, routeHooks, 'beforeMiddleware', ctx);
          if (hookPromise) await hookPromise;
        }
        
        // Run cascading folder middlewares (_middleware.js) — cached per route in production
        const cascadingMw = !isDev && route._cachedCascadingMw !== undefined
          ? route._cachedCascadingMw
          : (() => {
              const resMw = loadCascadingMiddlewares(absolutePagesDir, route.file, middlewares, isDev);
              if (!isDev) route._cachedCascadingMw = resMw;
              return resMw;
            })();
        if (cascadingMw.length) {
          await runMiddlewareChain(cascadingMw, req, res);
          if (res.headersSent) return;
        }

        // Run route middleware
        if (pageMw.length) {
          await runMiddlewareChain(pageMw, req, res);
          if (res.headersSent) return;
        }
        
        if (hasAnyHooks) {
          hookPromise = runHooks(globalHooks, routeHooks, 'afterMiddleware', ctx);
          if (hookPromise) await hookPromise;
        }
        
        // Execute hooks: beforeLoad
        if (contentApi && db && contentApi.getContentService) {
          ctx.content = contentApi.getContentService(db);
        }
        if (hasAnyHooks) {
          hookPromise = runHooks(globalHooks, routeHooks, 'beforeLoad', ctx);
          if (hookPromise) await hookPromise;
        }
        
        // Find cascading layouts (_layout.njk) — cached per route in production
        const cascadingLayouts = !isDev && route._cachedCascadingLayouts !== undefined
          ? route._cachedCascadingLayouts
          : (() => {
              const resLayouts = findCascadingLayouts(absolutePagesDir, route.file, isDev);
              if (!isDev) route._cachedCascadingLayouts = resLayouts;
              return resLayouts;
            })();

        // Run cascading _layout.js load() functions in top-down order (outermost first)
        if (cascadingLayouts.length > 0) {
          await executeCascadingLayoutLoads(cascadingLayouts, req, ctx, isDev);
        }

        // Run load function
        if (config?.load && typeof config.load === 'function') {
          const loadData = await config.load(req, ctx);
          if (loadData && typeof loadData === 'object' && !Array.isArray(loadData)) {
            Object.assign(ctx.data, loadData);
          }
        }
        
        if (hasAnyHooks) {
          hookPromise = runHooks(globalHooks, routeHooks, 'afterLoad', ctx);
          if (hookPromise) await hookPromise;
        }
        
        // Run meta function
        if (config?.meta && typeof config.meta === 'function') {
          const metaData = await config.meta(req, ctx);
          if (metaData && typeof metaData === 'object' && !Array.isArray(metaData)) {
            Object.assign(ctx.meta, metaData);
          }
        }
        
        if (hasAnyHooks) {
          hookPromise = runHooks(globalHooks, routeHooks, 'beforeRender', ctx);
          if (hookPromise) await hookPromise;
        }
        
        let pageAssetBundle = null;
        if (hasPageAssetsEnabled) {
          pageAssetBundle = applyPageAssetsToTemplateData(
            pageAssetsResolved,
            ctx.data,
            {
              file: route.file,
              routePath: route.routePath,
            },
            ctx.fsy?.assetManager || getAssetManager()
          );
          ctx.data = pageAssetBundle.data;
        }
        const rawSsrUrl = req.url || '/';
        const ssrQIdx = rawSsrUrl.indexOf('?');
        const ssrPath = ssrQIdx === -1 ? rawSsrUrl : rawSsrUrl.slice(0, ssrQIdx);
        const renderContext = {
          ...ctx.data,
          meta: ctx.meta,
          locale: ctx.locale,
          t: ctx.t,
          fsy: ctx.fsy,
          clientRuntime: ctx.clientRuntime,
          req: {
            path: ssrPath,
            query: req.query,
            params: req.params
          }
        };
        if (pageAssetBundle && pageAssetBundle.pageAssets) {
          renderContext.pageAssets = true;
          renderContext.pageHead = pageAssetBundle.pageHead;
        }

        attachSsrFragmentHelper({
          req,
          res,
          ctx,
          pageMod: config,
          pagePath: route.routePath,
          nunjucksEnv: nunjucks,
          fsy: ctx.fsy,
          getRenderCtx: () => renderContext,
        });
        
        // Render the template (cache normalized templatePath & nearestLoading in production)
        const templatePath = route._cachedTemplatePath || (route._cachedTemplatePath = route.file.split(path.sep).join('/'));
        const nearestLoading = !isDev && route._cachedNearestLoading !== undefined
          ? route._cachedNearestLoading
          : (() => {
              const found = findNearestLoadingTemplate(absolutePagesDir, route.file, isDev);
              if (!isDev) route._cachedNearestLoading = found;
              return found;
            })();
        if (nearestLoading) {
          renderContext.loadingTemplate = nearestLoading.loadingRelPath;
        }

        // SSR Streaming mode (chunked transfer)
        if (config?.stream || ctx.data?.__stream || ctx.data?.stream || ctx.defer || ctx.data?.defer) {
          const streamDefer = ctx.defer || ctx.data?.defer || ctx.data?.__defer || {};
          const status = (route.routePath === '/404' || route.file === '404.njk') ? 404 : 200;
          const shouldApplyLayout = config?.layout !== false &&
            ctx.data?.layout !== false &&
            ctx.meta?.layout !== false &&
            !templateHasExtends(njkTpl.templateBody, route.fullPath, isDev);

          return await renderStream(res, templatePath, renderContext, {
            env: nunjucks,
            defer: streamDefer,
            status,
            loadingTemplate: nearestLoading?.loadingRelPath,
            layouts: shouldApplyLayout && cascadingLayouts.length > 0 ? cascadingLayouts : undefined,
          });
        }

        let html;
        if (njkTpl.useStringRender && njkTpl.templateBody != null) {
          if (typeof nunjucks.Template === 'function') {
            let compiled = isDev ? null : compiledStringTemplateCache.get(route.fullPath);
            if (!compiled || (isDev && compiled._templateBody !== njkTpl.templateBody)) {
              compiled = new nunjucks.Template(njkTpl.templateBody, nunjucks, route.fullPath);
              compiled._templateBody = njkTpl.templateBody;
              compiledStringTemplateCache.set(route.fullPath, compiled);
            }
            html = compiled.render(renderContext);
          } else if (typeof nunjucks.renderString === 'function') {
            html = nunjucks.renderString(njkTpl.templateBody, renderContext, { path: route.fullPath });
          } else {
            html = nunjucks.render(templatePath, renderContext);
          }
        } else {
          html = nunjucks.render(templatePath, renderContext);
        }

        // Apply cascading nested layouts if not opted-out and template does not extend another template
        const shouldApplyLayout = config?.layout !== false &&
          ctx.data?.layout !== false &&
          ctx.meta?.layout !== false &&
          !templateHasExtends(njkTpl.templateBody, route.fullPath, isDev);

        if (shouldApplyLayout && cascadingLayouts.length > 0) {
          html = applyCascadingLayouts(nunjucks, cascadingLayouts, html, renderContext, isDev);
        }

        if (req.__pendingSsrFragments && req.__pendingSsrFragments.length > 0) {
          html = await resolvePendingSsrFragments(html, req);
        }

        if (config?.clientI18n && typeof config.clientI18n === 'object') {
          const clientMessages = selectClientTranslations(
            t.translations,
            t.fallbackTranslations,
            config.clientI18n
          );
          const i18nScriptTag = renderClientI18nScript({
            locale,
            defaultLocale,
            messages: clientMessages,
          });
          html = injectClientI18nIntoHtml(html, i18nScriptTag);
        }

        if (pluginManager) {
          const contentApi = pluginManager.getPluginAPI('content');
          if (contentApi?.maybeInjectInlineEdit) {
            html = contentApi.maybeInjectInlineEdit(req, html);
          }
        }
        
        // Execute hooks: afterRender
        ctx.html = html;
        if (hasAnyHooks) {
          hookPromise = runHooks(globalHooks, routeHooks, 'afterRender', ctx);
          if (hookPromise) await hookPromise;
        }
        
        if (route.routePath === '/404' || route.file === '404.njk') {
          res.status(404);
        }
        if (typeof res.sendHtml === 'function') {
          res.sendHtml(ctx.html);
        } else {
          res.send(ctx.html);
        }
      } catch (err) {
        console.error(`SSR error ${route.routePath}:`, err);
        
        // Execute onError hook
        const hookCtx = { req, res, error: err };
        try {
          await executeHook(globalHooks, 'onError', hookCtx, err);
        } catch (hookErr) {
          console.error('Error in onError hook:', hookErr);
        }
        
        const handled = await handleDirectoryErrorBoundary({
          err,
          route,
          req,
          res,
          ctx: req.context || hookCtx,
          absolutePagesDir,
          nunjucks,
          isDev,
          compiledStringTemplateCache,
        });

        if (handled) return;

        return next(err);
      }
    });
    
    log(`  GET ${route.routePath} -> ${route.file}`);
    }
  };

  // Mount SSR Fragment Refresh Endpoint (`/__webspresso/fragments`)
  app.__ssrPageEntries = ssrRoutes.map((r) => ({
    routePath: r.routePath,
    file: r.file,
    routeDir: r.routeDir,
    getPageMod: () => (r.hasCompanionConfig ? loadRouteConfig(r.configPath, isDev) : null),
    cascadingMiddlewares: loadCascadingMiddlewares(absolutePagesDir, r.file, middlewares, isDev),
  }));

  if (!app.__fragmentRefreshMounted) {
    app.__fragmentRefreshMounted = true;
    const fragmentRefreshHandler = createFragmentRefreshHandler({
      getPageEntries: () => [
        ...(app.__ssrPageEntries || []),
        ...(app.__discoveredPageEntries || []),
      ],
      nunjucksEnv: nunjucks,
      buildFsy: (req, entry) => {
        const supported = parseSupportedLocaleSet();
        const defaultLocale = getDefaultLocale(supported);
        const locale = detectLocale(req, supported, defaultLocale);
        const routeDir = entry?.routeDir
          || (entry?.file ? path.dirname(path.isAbsolute(entry.file) ? entry.file : path.resolve(absolutePagesDir, entry.file)) : '');
        const translations = loadI18n(absolutePagesDir, routeDir, locale, isDev);
        const fallbackTranslations = (locale !== defaultLocale)
          ? loadI18n(absolutePagesDir, routeDir, defaultLocale, isDev)
          : EMPTY_OBJECT;
        const t = createTranslator(translations, {
          locale,
          fallbackTranslations,
          fallbackLocale: defaultLocale,
        });
        const baseHelpers = createHelpers({ req, res: req.res, locale, t, defaultLocale });
        const pluginStaticHelpers = pluginManager ? pluginManager.getHelpers() : EMPTY_OBJECT;
        return { ...baseHelpers, ...pluginStaticHelpers };
      },
      buildContext: (req, res, { fsy }) => {
        const locale = (fsy && fsy.locale) || detectLocale(req);
        const t = (fsy && fsy.t) || createTranslator(EMPTY_OBJECT, { locale });
        const ctx = {
          req,
          res,
          db,
          fsy,
          locale,
          t,
          params: req.params || {},
          query: req.query || {},
          user: req.user,
          auth: req.auth,
          session: req.session,
          service: (name, input, opts) => {
            if (serviceRegistry) {
              return serviceRegistry.call(name, input, ctx, opts);
            }
            throw new Error(`Services not configured. Cannot call service '${name}'.`);
          },
        };
        ctx.ctx = ctx;
        req.context = ctx;
        req.ctx = ctx;
        req.req = req;
        req.res = res;
        if (db && !req.db) req.db = db;
        if (!req.service) req.service = ctx.service;
        return ctx;
      },
      resolveMiddlewareList: (mwList) => resolveMiddlewares(mwList, middlewares),
    });

    let fragmentLimiter;
    try {
      const expressRateLimit = require('express-rate-limit');
      const rateLimitFn = expressRateLimit.rateLimit || expressRateLimit;
      if (typeof rateLimitFn === 'function') {
        fragmentLimiter = rateLimitFn({
          windowMs: 60000,
          limit: 300,
          standardHeaders: 'draft-7',
          legacyHeaders: false,
          skip: () => process.env.NODE_ENV === 'test',
        });
      }
    } catch (_e) {
      // Fall back to built-in core/rate-limit when express-rate-limit peer is not installed
    }
    if (!fragmentLimiter) {
      const { rateLimit } = require('../core/rate-limit');
      fragmentLimiter = rateLimit({
        window: 60000,
        limit: 300,
        skip: () => process.env.NODE_ENV === 'test',
      });
    }

    if (typeof app.get === 'function') {
      app.get('/__webspresso/fragments', fragmentLimiter, fragmentRefreshHandler);
    }
    if (typeof app.post === 'function') {
      app.post('/__webspresso/fragments', fragmentLimiter, fragmentRefreshHandler);
    }
  }

  // Static / literal file routes first so plugins can register reserved paths (e.g. /_admin)
  // before catch-all dynamics like /:slug shadow them.
  registerApiRoutes(apiStatic);
  registerSsrRoutes(ssrStatic);

  const registerDynamicFileRoutes = () => {
    registerApiRoutes(apiDynamic);
    registerSsrRoutes(ssrDynamic);
  };

  // Return route metadata for plugins
  const routeMetadata = [
    ...ssrRoutes.map(r => ({
      type: 'ssr',
      method: 'get',
      pattern: r.routePath,
      file: r.file,
      isDynamic: r.routePath.includes(':') || r.routePath.includes('*')
    })),
    ...apiRoutes.map(r => ({
      type: 'api',
      method: r.method,
      pattern: r.routePath,
      file: r.file,
      isDynamic: r.routePath.includes(':') || r.routePath.includes('*')
    }))
  ];

  return { routeMetadata, registerDynamicFileRoutes };
}

module.exports = {
  mountPages,
  filePathToRoute,
  extractMethodFromFilename,
  isRouteGroupSegment,
  stripRouteGroups,
  scanDirectory,
  loadI18n,
  createTranslator,
  detectLocale,
  appendLocaleVaryHeader,
  isValidBcp47Locale,
  resolveMiddlewares,
  routeRegistrationMeta,
  compareRouteRegistrationOrder,
  resolvePageAssets,
  applyPageAssetsToTemplateData,
  parseNjkFrontmatter,
  frontmatterToPatches,
  loadNjkRouteTemplate,
  clearNjkFrontmatterCaches,
  compiledStringTemplateCache,
  clearCompiledStringTemplateCache,
  translatorCache,
  clearTranslatorCache,
  translateValidationIssues,
  getTranslatorForRequest,
};

