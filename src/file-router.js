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
const { escapeRegExp } = require('../core/utils/regex');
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

const CLIENT_FILE_RE = /\.(?:client\.(?:js|ts|mjs|cjs|jsx|tsx)|d\.ts)$/i;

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

/**
 * Zero-allocation bounded Map LRU helpers
 */
function lruGet(map, key, maxSize = 256) {
  const val = map.get(key);
  if (val !== undefined && map.size >= (maxSize >> 1)) {
    map.delete(key);
    map.set(key, val);
  }
  return val;
}

function lruSet(map, key, val, maxSize) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, val);
}

const MAX_INTL_CACHE = 500;
const MAX_PARAM_REGEX_CACHE = 500;
const MAX_FILE_ROUTE_CACHE = 5000;
const MAX_I18N_CACHE = 500;
const MAX_TRANSLATOR_CACHE = 1000;
const MAX_KEY_PARTS_CACHE = 1000;
const MAX_PLURAL_RULES_CACHE = 100;
const MAX_CONFIG_CACHE = 1000;

// Cache for i18n files (key: filePath, value: { mtime, data })
const i18nCache = new Map();

// Cache for merged i18n (key: `${pagesDir}::${routeDir}::${locale}`, value: { globalMtime, routeMtime, data })
const mergedI18nCache = new Map();

// Cache for translator instances in production
const translatorCache = new Map();

function clearTranslatorCache() {
  translatorCache.clear();
  intlNumberFormatCache.clear();
  intlDateTimeFormatCache.clear();
  intlRelativeTimeFormatCache.clear();
  filePathToRouteCache.clear();
  i18nCache.clear();
  mergedI18nCache.clear();
  pluralRulesCache.clear();
  KEY_PARTS_CACHE.clear();
  paramRegexCache.clear();
  configCache.clear();
}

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

// Cache for API filename -> { method, baseName } (basename keys; stable per process)
const methodFromFilenameCache = new Map();

// Cache for translation param replacement regexes
const paramRegexCache = new Map();

// Caches for file-to-route resolution and Intl formatters
const filePathToRouteCache = new Map();
const intlNumberFormatCache = new Map();
const intlDateTimeFormatCache = new Map();
const intlRelativeTimeFormatCache = new Map();

function getCachedNumberFormat(locale, opts) {
  const key = opts ? `${locale}::${JSON.stringify(opts)}` : locale;
  let fmt = lruGet(intlNumberFormatCache, key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, opts);
    lruSet(intlNumberFormatCache, key, fmt, MAX_INTL_CACHE);
  }
  return fmt;
}

function getCachedDateTimeFormat(locale, opts) {
  const key = opts ? `${locale}::${JSON.stringify(opts)}` : locale;
  let fmt = lruGet(intlDateTimeFormatCache, key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, opts);
    lruSet(intlDateTimeFormatCache, key, fmt, MAX_INTL_CACHE);
  }
  return fmt;
}

function getCachedRelativeTimeFormat(locale, opts) {
  const key = opts ? `${locale}::${JSON.stringify(opts)}` : locale;
  let fmt = lruGet(intlRelativeTimeFormatCache, key);
  if (!fmt) {
    fmt = new Intl.RelativeTimeFormat(locale, opts);
    lruSet(intlRelativeTimeFormatCache, key, fmt, MAX_INTL_CACHE);
  }
  return fmt;
}

const MAX_LOCALE_LEN = 16;

let cachedSupportedLocalesRaw = null;
let cachedSupportedLocaleSet = null;
let cachedDefaultLocaleKey = null;
let cachedDefaultLocale = 'en';

/** @returns {Set<string>} */
function parseSupportedLocaleSet() {
  const raw = process.env.SUPPORTED_LOCALES || 'en';
  if (raw === cachedSupportedLocalesRaw && cachedSupportedLocaleSet !== null) {
    return cachedSupportedLocaleSet;
  }
  cachedSupportedLocalesRaw = raw;
  cachedSupportedLocaleSet = new Set(
    raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  );
  return cachedSupportedLocaleSet;
}

/**
 * Get default locale matching supported set
 * @param {Set<string>} [supported]
 * @returns {string}
 */
function getDefaultLocale(supported = parseSupportedLocaleSet()) {
  const rawDef = process.env.DEFAULT_LOCALE || 'en';
  const rawSupp = process.env.SUPPORTED_LOCALES || 'en';
  const key = rawDef + '|' + rawSupp;
  if (key === cachedDefaultLocaleKey && cachedDefaultLocale) {
    return cachedDefaultLocale;
  }
  cachedDefaultLocaleKey = key;
  const defaultCand = normalizeLocaleCandidate(rawDef);
  cachedDefaultLocale =
    pickMatchingLocale(defaultCand, supported)
    ?? (supported.has('en') ? 'en' : [...supported][0])
    ?? 'en';
  return cachedDefaultLocale;
}

/**
 * @param {string} raw
 * @returns {string|null}
 */
function normalizeLocaleCandidate(raw) {
  let s = String(raw).trim().toLowerCase().split(';')[0].split(',')[0].trim().replace(/_/g, '-');
  if (s.length < 1 || s.length > MAX_LOCALE_LEN) {
    return null;
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s)) {
    return null;
  }
  return s;
}

/**
 * @param {string|null} normalized
 * @param {Set<string>} supported
 * @returns {string|null}
 */
function pickMatchingLocale(normalized, supported) {
  if (!normalized) {
    return null;
  }
  if (supported.has(normalized)) {
    return normalized;
  }
  const base = normalized.split('-')[0];
  if (supported.has(base)) {
    return base;
  }
  return null;
}

/**
 * Linear-time conversion of [...x] → * then [x] → :x (filesystem route segments only).
 * @param {string} route
 */
function rewriteDynamicRouteMarkers(route) {
  let i = 0;
  let out = '';
  const n = route.length;
  while (i < n) {
    const open = route.indexOf('[', i);
    if (open === -1) {
      out += route.slice(i);
      break;
    }
    out += route.slice(i, open);
    const close = route.indexOf(']', open + 1);
    if (close === -1) {
      out += route.slice(open);
      break;
    }
    const inner = route.slice(open + 1, close);
    let repl;
    if (inner.startsWith('...')) {
      const paramName = inner.length > 3 ? inner.slice(3) : 'splat';
      repl = '*' + paramName;
    } else if (inner.length > 0 && inner.indexOf('[') === -1) {
      repl = ':' + inner;
    } else {
      repl = route.slice(open, close + 1);
    }
    out += repl;
    i = close + 1;
  }
  return out;
}


/**
 * Checks if a path segment is a route group, e.g. '(marketing)', '(auth)'.
 * Route groups are enclosed in parentheses and do not affect the public URL path.
 * @param {string} segment
 * @returns {boolean}
 */
function isRouteGroupSegment(segment) {
  return (
    typeof segment === 'string' &&
    segment.length > 2 &&
    segment.charCodeAt(0) === 40 /* '(' */ &&
    segment.charCodeAt(segment.length - 1) === 41 /* ')' */
  );
}

/**
 * Strips route group segments from a slash-separated route path.
 * E.g., '(marketing)/about' -> 'about'
 *       '/(auth)/login' -> '/login'
 *       '/(marketing)/(sub)/page' -> '/page'
 *       '(marketing)/index' -> 'index'
 * @param {string} route
 * @returns {string}
 */
function stripRouteGroups(route) {
  if (!route || typeof route !== 'string' || !route.includes('(')) {
    return route;
  }
  const hadLeadingSlash = route.startsWith('/');
  const rawSegments = route.split('/');
  const filtered = rawSegments.filter((seg) => !isRouteGroupSegment(seg));

  if (filtered.length === 0 || (filtered.length === 1 && filtered[0] === '')) {
    return hadLeadingSlash ? '/' : '';
  }

  let res = filtered.join('/');
  if (hadLeadingSlash && !res.startsWith('/')) {
    res = '/' + res;
  }
  return res;
}

/**
 * Checks if a file path belongs to an API route, accounting for optional parent route groups.
 * E.g., 'api/users.get.js' -> true
 *       'api/(v1)/users.get.js' -> true
 *       '(marketing)/api/newsletter.post.js' -> true
 *       'about.njk' -> false
 * @param {string} file
 * @returns {boolean}
 */
function isApiRouteFile(file) {
  if (!file || typeof file !== 'string') return false;
  const normalized = file.split(/[/\\]/).join('/');
  if (normalized.startsWith('api/')) return true;
  const parts = normalized.split('/');
  const apiIndex = parts.indexOf('api');
  if (apiIndex > 0) {
    const prefix = parts.slice(0, apiIndex);
    if (prefix.every(isRouteGroupSegment)) {
      return true;
    }
  }
  return false;
}

/**
 * Convert a file path to an Express route pattern
 * @param {string} filePath - Relative path from pages/
 * @param {string} ext - File extension (.njk or .js)
 * @returns {string} Express route pattern
 */
function filePathToRoute(filePath, ext) {
  const cacheKey = filePath + '::' + ext;
  const cached = lruGet(filePathToRouteCache, cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  // Remove extension
  let route = filePath.replace(ext, '');
  
  // Normalize path separators to forward slashes (handle both / and \)
  route = route.split(path.sep).join('/');
  route = route.split('\\').join('/'); // Also handle literal backslashes

  // Strip route group segments (e.g. (marketing), (auth), (dashboard))
  route = stripRouteGroups(route);
  
  // Handle index files
  if (route.endsWith('/index')) {
    route = route.slice(0, -6) || '/';
  } else if (route === 'index' || route === '') {
    route = '/';
  }
  
  // Convert [param] / [...param] without regex backtracking hazards
  route = rewriteDynamicRouteMarkers(route);

  // Ensure leading slash
  if (!route.startsWith('/')) {
    route = '/' + route;
  }
  
  lruSet(filePathToRouteCache, cacheKey, route, MAX_FILE_ROUTE_CACHE);

  return route;
}

/**
 * Metadata for ordering route registration: more specific Express paths must be
 * registered before less specific ones (static before dynamic; more literal
 * segments before fewer; deeper paths before shallower among same class).
 * @param {string} routePath
 * @returns {{ tier: number, literalSegCount: number, paramSegCount: number, depth: number, routePath: string }}
 */
function routeRegistrationMeta(routePath) {
  let pathHasStar = false;
  let pathHasColon = false;
  let depth = 0;
  let literalSegCount = 0;
  let paramSegCount = 0;

  const s = routePath;
  const n = s.length;
  let i = 0;
  while (i < n) {
    while (i < n && s.charCodeAt(i) === 47 /* / */) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && s.charCodeAt(i) !== 47) i++;

    depth++;
    let segHasStar = false;
    let segHasColon = false;
    for (let j = start; j < i; j++) {
      const c = s.charCodeAt(j);
      if (c === 42 /* * */) segHasStar = true;
      else if (c === 58 /* : */) segHasColon = true;
    }
    if (segHasStar) pathHasStar = true;
    if (segHasColon) pathHasColon = true;

    if (segHasStar) {
      // Same as: seg === '*' || (seg.length > 0 && seg.includes('*'))
      continue;
    }
    if (segHasColon) paramSegCount += 1;
    else literalSegCount += 1;
  }

  let tier;
  if (pathHasStar) tier = 2;
  else if (pathHasColon) tier = 1;
  else tier = 0;

  return {
    tier,
    literalSegCount,
    paramSegCount,
    depth,
    routePath,
  };
}

/**
 * Compare two routes for registration order (negative if a before b).
 * @param {{ routePath: string }} a
 * @param {{ routePath: string }} b
 */
function compareRouteRegistrationOrder(a, b) {
  const ma = a._regMeta || (a._regMeta = routeRegistrationMeta(a.routePath));
  const mb = b._regMeta || (b._regMeta = routeRegistrationMeta(b.routePath));
  if (ma.tier !== mb.tier) return ma.tier - mb.tier;
  if (ma.literalSegCount !== mb.literalSegCount) {
    return mb.literalSegCount - ma.literalSegCount;
  }
  if (ma.depth !== mb.depth) return mb.depth - ma.depth;
  if (ma.paramSegCount !== mb.paramSegCount) return ma.paramSegCount - mb.paramSegCount;
  return ma.routePath < mb.routePath ? -1 : (ma.routePath > mb.routePath ? 1 : 0);
}

/**
 * Extract HTTP method from API filename
 * @param {string} filename - Filename like health.get.js
 * @returns {{ method: string, baseName: string }}
 */
function extractMethodFromFilename(filename) {
  const hit = methodFromFilenameCache.get(filename);
  if (hit !== undefined) {
    return hit;
  }

  const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
  const parts = filename.replace('.js', '').split('.');
  let result;

  if (parts.length > 1) {
    const lastPart = parts[parts.length - 1].toLowerCase();
    if (methods.includes(lastPart)) {
      result = {
        method: lastPart,
        baseName: parts.slice(0, -1).join('.'),
      };
    }
  }

  if (!result) {
    result = { method: 'get', baseName: parts.join('.') };
  }

  methodFromFilenameCache.set(filename, result);
  return result;
}

/**
 * Whether `load()` return values for `stylesheets` and `scripts` are promoted to
 * `pageHead` in Nunjucks (see `createApp({ pageAssets })`), with optional automatic
 * per-route script/stylesheet discovery.
 * @param {boolean|{enabled?: boolean, stylesheets?: boolean, scripts?: boolean, auto?: boolean}|null|undefined} raw
 * @returns {{ enabled: boolean, stylesheets: boolean, scripts: boolean, auto: boolean }}
 */
function resolvePageAssets(raw) {
  if (raw === true) {
    return { enabled: true, stylesheets: true, scripts: true, auto: true };
  }
  if (raw == null || raw === false) {
    return { enabled: false, stylesheets: false, scripts: false, auto: false };
  }
  if (typeof raw === 'object') {
    const on = raw.enabled !== false;
    if (!on) {
      return { enabled: false, stylesheets: false, scripts: false, auto: false };
    }
    return {
      enabled: true,
      stylesheets: raw.stylesheets !== false,
      scripts: raw.scripts !== false,
      auto: raw.auto !== false,
    };
  }
  return { enabled: false, stylesheets: false, scripts: false, auto: false };
}

/**
 * @param {unknown} v
 * @returns {unknown[]}
 */
function toList(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * @param {{ enabled: boolean, stylesheets: boolean, scripts: boolean, auto?: boolean }} cfg
 * @param {Object} data
 * @param {{ file?: string, routePath?: string }} [routeInfo={}]
 * @param {Object|null} [assetManager=null]
 * @returns {{ data: Object, pageHead: { stylesheets: unknown[], scripts: unknown[] }|null, pageAssets: boolean }}
 */
function applyPageAssetsToTemplateData(cfg, data, routeInfo = {}, assetManager = null) {
  if (!cfg || !cfg.enabled) {
    return { data, pageHead: null, pageAssets: false };
  }
  const out = { ...data };
  let styles = [];
  let scriptItems = [];
  if (cfg.stylesheets && Object.prototype.hasOwnProperty.call(out, 'stylesheets')) {
    styles = toList(out.stylesheets);
    delete out.stylesheets;
  }
  if (cfg.scripts && Object.prototype.hasOwnProperty.call(out, 'scripts')) {
    scriptItems = toList(out.scripts);
    delete out.scripts;
  }

  // Auto-discover page assets from route if enabled
  if (cfg.auto && assetManager && (routeInfo.file || routeInfo.routePath)) {
    const candidates = typeof assetManager.getRouteAssetCandidates === 'function'
      ? assetManager.getRouteAssetCandidates(routeInfo.file, routeInfo.routePath)
      : [];

    if (cfg.stylesheets) {
      for (const cand of candidates) {
        if (typeof assetManager.hasPageCss === 'function' && assetManager.hasPageCss(cand)) {
          const cssUrl = assetManager.pageCssUrl(cand);
          const already = styles.some((s) => (typeof s === 'string' ? s === cssUrl : s?.href === cssUrl));
          if (!already) {
            styles.push(cssUrl);
          }
          break;
        }
      }
    }

    if (cfg.scripts) {
      for (const cand of candidates) {
        if (typeof assetManager.hasPageJs === 'function' && assetManager.hasPageJs(cand)) {
          const jsUrl = assetManager.pageJsUrl(cand);
          const already = scriptItems.some((s) => (typeof s === 'string' ? s === jsUrl : s?.src === jsUrl));
          if (!already) {
            scriptItems.push({ src: jsUrl, defer: true });
          }
          break;
        }
      }
    }
  }

  return {
    data: out,
    pageHead: { stylesheets: styles, scripts: scriptItems },
    pageAssets: true,
  };
}

/**
 * Recursively scan a directory for files
 * @param {string} dir - Directory to scan
 * @param {string} baseDir - Base directory for relative paths
 * @returns {string[]} Array of relative file paths
 */
function scanDirectory(dir, baseDir = dir) {
  const files = [];
  
  if (!fs.existsSync(dir)) {
    return files;
  }
  
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(baseDir, fullPath);
    
    if (entry.isDirectory()) {
      // Skip locales directories
      if (entry.name === 'locales') continue;
      files.push(...scanDirectory(fullPath, baseDir));
    } else if (entry.isFile()) {
      // Skip files starting with _ or browser .client.* / .d.ts files
      if (entry.name.startsWith('_') || CLIENT_FILE_RE.test(entry.name)) continue;
      files.push(relativePath);
    }
  }
  
  return files;
}

/**
 * Load i18n JSON file with caching
 * @param {string} filePath - Path to JSON file
 * @param {boolean} [isDev=false] - Whether in development mode
 * @returns {Object} Parsed JSON or empty object
 */
function loadI18nFile(filePath, isDev = (process.env.NODE_ENV !== 'production')) {
  if (!isDev) {
    const cached = lruGet(i18nCache, filePath);
    if (cached) {
      return cached.data;
    }
    if (!fs.existsSync(filePath)) {
      lruSet(i18nCache, filePath, { mtime: 0, data: EMPTY_OBJECT }, MAX_I18N_CACHE);
      return EMPTY_OBJECT;
    }
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const data = JSON.parse(content);
      lruSet(i18nCache, filePath, { mtime: 0, data }, MAX_I18N_CACHE);
      return data;
    } catch (err) {
      console.error('Error loading i18n file:', filePath, err.message);
      lruSet(i18nCache, filePath, { mtime: 0, data: EMPTY_OBJECT }, MAX_I18N_CACHE);
      return EMPTY_OBJECT;
    }
  }

  if (!fs.existsSync(filePath)) {
    return EMPTY_OBJECT;
  }
  
  try {
    const stats = fs.statSync(filePath);
    const cached = lruGet(i18nCache, filePath);
    
    if (cached && cached.mtime >= stats.mtimeMs) {
      return cached.data;
    }
    
    const content = fs.readFileSync(filePath, 'utf-8');
    const data = JSON.parse(content);
    
    lruSet(i18nCache, filePath, { mtime: stats.mtimeMs, data }, MAX_I18N_CACHE);
    return data;
  } catch (err) {
    console.error('Error loading i18n file:', filePath, err.message);
    return EMPTY_OBJECT;
  }
}

/**
 * Load merged i18n translations for a route
 * @param {string} pagesDir - Pages directory path
 * @param {string} routeDir - Route directory path
 * @param {string} locale - Locale code
 * @param {boolean} [isDev=false] - Whether in development mode
 * @returns {Object} Merged translations
 */
function loadI18n(pagesDir, routeDir, locale, isDev = (process.env.NODE_ENV !== 'production')) {
  const cacheKey = `${pagesDir}::${routeDir}::${locale}`;

  if (!isDev) {
    const mergedCached = lruGet(mergedI18nCache, cacheKey);
    if (mergedCached) {
      return mergedCached.data;
    }
  }

  // Load global translations
  const globalPath = path.join(pagesDir, 'locales', `${locale}.json`);
  const globalTranslations = loadI18nFile(globalPath, isDev);
  
  // Load route-specific translations
  const routePath = path.join(routeDir, 'locales', `${locale}.json`);
  const routeTranslations = loadI18nFile(routePath, isDev);
  
  const gEmpty = globalTranslations === EMPTY_OBJECT || !globalTranslations || Object.keys(globalTranslations).length === 0;
  const rEmpty = routeTranslations === EMPTY_OBJECT || !routeTranslations || Object.keys(routeTranslations).length === 0;

  if (gEmpty && rEmpty) {
    if (!isDev) lruSet(mergedI18nCache, cacheKey, { gm: 0, rm: 0, data: EMPTY_OBJECT }, MAX_I18N_CACHE);
    return EMPTY_OBJECT;
  }
  if (gEmpty) {
    if (!isDev) lruSet(mergedI18nCache, cacheKey, { gm: 0, rm: 0, data: routeTranslations }, MAX_I18N_CACHE);
    return routeTranslations;
  }
  if (rEmpty) {
    if (!isDev) lruSet(mergedI18nCache, cacheKey, { gm: 0, rm: 0, data: globalTranslations }, MAX_I18N_CACHE);
    return globalTranslations;
  }

  const gCached = lruGet(i18nCache, globalPath);
  const rCached = lruGet(i18nCache, routePath);
  const gm = gCached?.mtime ?? 0;
  const rm = rCached?.mtime ?? 0;

  const mergedCached = lruGet(mergedI18nCache, cacheKey);
  if (mergedCached && mergedCached.gm === gm && mergedCached.rm === rm) {
    return mergedCached.data;
  }

  // Deep merge plain objects: route-specific overrides global while preserving sibling nested keys
  function deepMergeTranslations(baseObj, overrideObj) {
    if (!baseObj || typeof baseObj !== 'object' || Array.isArray(baseObj)) return overrideObj;
    if (!overrideObj || typeof overrideObj !== 'object' || Array.isArray(overrideObj)) return overrideObj;
    const merged = { ...baseObj };
    for (const [k, v] of Object.entries(overrideObj)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (
        v && typeof v === 'object' && !Array.isArray(v) &&
        merged[k] && typeof merged[k] === 'object' && !Array.isArray(merged[k])
      ) {
        merged[k] = deepMergeTranslations(merged[k], v);
      } else {
        merged[k] = v;
      }
    }
    return merged;
  }

  const data = deepMergeTranslations(globalTranslations, routeTranslations);
  lruSet(mergedI18nCache, cacheKey, { gm, rm, data }, MAX_I18N_CACHE);
  return data;
}

// Cache for Intl.PluralRules instances
const pluralRulesCache = new Map();

function getPluralRules(locale) {
  let pr = lruGet(pluralRulesCache, locale);
  if (!pr) {
    try {
      pr = new Intl.PluralRules(locale);
    } catch {
      pr = new Intl.PluralRules('en');
    }
    lruSet(pluralRulesCache, locale, pr, MAX_PLURAL_RULES_CACHE);
  }
  return pr;
}

const KEY_PARTS_CACHE = new Map();

const FORBIDDEN_I18N_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const INTERPOLATION_RE = /\{\{([^{}]+)\}\}/g;
const hasOwn = Object.prototype.hasOwnProperty;

/**
 * Append `Accept-Language` and `X-Webspresso-Locale` to the response `Vary` header
 * without duplicating existing entries or overwriting `Vary: *`.
 * @param {Object} res
 */
const LOCALE_VARY_DEFAULT = 'Accept-Language, X-Webspresso-Locale';

function appendLocaleVaryHeader(res) {
  if (!res || res.headersSent || typeof res.setHeader !== 'function') return;
  const existing = typeof res.getHeader === 'function' ? res.getHeader('Vary') : null;
  if (!existing) {
    res.setHeader('Vary', LOCALE_VARY_DEFAULT);
    return;
  }
  if (existing === LOCALE_VARY_DEFAULT || existing === '*') return;
  if (typeof existing === 'string') {
    const trimmed = existing.trim();
    if (!trimmed) {
      res.setHeader('Vary', LOCALE_VARY_DEFAULT);
      return;
    }
    const lower = trimmed.toLowerCase();
    if (lower === '*') return;
    const hasLang = lower.includes('accept-language');
    const hasLoc = lower.includes('x-webspresso-locale');
    if (hasLang && hasLoc) return;
    if (!hasLang && !hasLoc) {
      res.setHeader('Vary', `${trimmed}, ${LOCALE_VARY_DEFAULT}`);
      return;
    }
    res.setHeader('Vary', hasLang ? `${trimmed}, X-Webspresso-Locale` : `${trimmed}, Accept-Language`);
    return;
  }
  const currentList = [];
  if (Array.isArray(existing)) {
    for (const item of existing) {
      for (const part of String(item).split(',')) {
        const trimmed = part.trim();
        if (trimmed) currentList.push(trimmed);
      }
    }
  }
  const seen = new Set(currentList.map((h) => h.toLowerCase()));
  if (seen.has('*')) return;
  for (const needed of ['Accept-Language', 'X-Webspresso-Locale']) {
    if (!seen.has(needed.toLowerCase())) {
      currentList.push(needed);
      seen.add(needed.toLowerCase());
    }
  }
  res.setHeader('Vary', currentList.join(', '));
}

const TRANSLATION_RESOLVED_CACHE = new WeakMap();

function resolveTranslationValue(dict, key) {
  if (!dict || typeof dict !== 'object' || typeof key !== 'string') return undefined;
  if (FORBIDDEN_I18N_KEYS.has(key)) return undefined;
  if (Object.prototype.hasOwnProperty.call(dict, key) && dict[key] !== undefined) return dict[key];
  if (!key.includes('.')) return undefined;

  // O(1) per-dictionary memoization for dotted translation paths (avoids repeated split + walk)
  let dictCache = TRANSLATION_RESOLVED_CACHE.get(dict);
  if (dictCache !== undefined) {
    const cachedVal = dictCache.get(key);
    if (cachedVal !== undefined) {
      return cachedVal === NOT_FOUND_I18N ? undefined : cachedVal;
    }
  }

  let parts = lruGet(KEY_PARTS_CACHE, key, MAX_KEY_PARTS_CACHE);
  if (!parts) {
    parts = key.split('.');
    lruSet(KEY_PARTS_CACHE, key, parts, MAX_KEY_PARTS_CACHE);
  }

  let curr = dict;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (FORBIDDEN_I18N_KEYS.has(part)) return undefined;
    if (curr && typeof curr === 'object' && Object.prototype.hasOwnProperty.call(curr, part)) {
      curr = curr[part];
    } else {
      curr = undefined;
      break;
    }
  }

  if (dictCache === undefined) {
    dictCache = new Map();
    TRANSLATION_RESOLVED_CACHE.set(dict, dictCache);
  }
  if (dictCache.size < 2048) {
    dictCache.set(key, curr === undefined ? NOT_FOUND_I18N : curr);
  }
  return curr;
}

const NOT_FOUND_I18N = Symbol('webspresso.i18nNotFound');

/**
 * Create a translation helper function with pluralization, fallback, and formatting support
 * @param {Object} translations - Primary locale translations dictionary
 * @param {Object|string} [options] - Options object or locale string
 * @param {string} [options.locale='en'] - Active locale code
 * @param {Object} [options.fallbackTranslations] - Fallback translations dictionary
 * @param {string} [options.fallbackLocale='en'] - Fallback locale code
 * @returns {Function} Translation function `t`
 */
function createTranslator(translations = {}, options = EMPTY_OBJECT) {
  const opts = typeof options === 'string' ? { locale: options } : (options || EMPTY_OBJECT);
  const locale = opts.locale || 'en';
  const fallbackTranslations = opts.fallbackTranslations || null;
  const hasDistinctFallback = Boolean(fallbackTranslations && fallbackTranslations !== translations);

  let primaryCache = translations && typeof translations === 'object'
    ? TRANSLATION_RESOLVED_CACHE.get(translations)
    : undefined;
  let fallbackCache = hasDistinctFallback && typeof fallbackTranslations === 'object'
    ? TRANSLATION_RESOLVED_CACHE.get(fallbackTranslations)
    : undefined;

  function t(key, params = EMPTY_OBJECT, defaultVal = null) {
    const defaultValue = typeof params === 'string' ? params : defaultVal;
    const interpolationParams = typeof params === 'object' && params !== null ? params : EMPTY_OBJECT;

    let value;
    if (primaryCache !== undefined) {
      const cached = primaryCache.get(key);
      if (cached !== undefined) {
        value = cached === NOT_FOUND_I18N ? undefined : cached;
      } else {
        value = resolveTranslationValue(translations, key);
      }
    } else {
      value = resolveTranslationValue(translations, key);
      if (translations && typeof translations === 'object') {
        primaryCache = TRANSLATION_RESOLVED_CACHE.get(translations);
      }
    }

    // If missing in primary locale, fallback to fallback translations
    if (value === undefined && hasDistinctFallback) {
      if (fallbackCache !== undefined) {
        const cached = fallbackCache.get(key);
        value = cached !== undefined
          ? (cached === NOT_FOUND_I18N ? undefined : cached)
          : resolveTranslationValue(fallbackTranslations, key);
      } else {
        value = resolveTranslationValue(fallbackTranslations, key);
        if (typeof fallbackTranslations === 'object') {
          fallbackCache = TRANSLATION_RESOLVED_CACHE.get(fallbackTranslations);
        }
      }
    }

    // Handle Pluralization if value is an object (or when count is passed)
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const count = interpolationParams.count !== undefined
        ? Number(interpolationParams.count)
        : (interpolationParams.n !== undefined
          ? Number(interpolationParams.n)
          : (interpolationParams.cardinal !== undefined ? Number(interpolationParams.cardinal) : undefined));

      if (count !== undefined && !Number.isNaN(count)) {
        const countStr = String(count);
        if (!FORBIDDEN_I18N_KEYS.has(countStr) && hasOwn.call(value, countStr) && typeof value[countStr] === 'string') {
          value = value[countStr];
        } else if (count === 0 && hasOwn.call(value, 'zero') && typeof value.zero === 'string') {
          value = value.zero;
        } else {
          const category = getPluralRules(locale).select(count);
          if (!FORBIDDEN_I18N_KEYS.has(category) && hasOwn.call(value, category) && typeof value[category] === 'string') {
            value = value[category];
          } else if (hasOwn.call(value, 'other') && typeof value.other === 'string') {
            value = value.other;
          } else {
            let firstString;
            for (const k of Object.keys(value)) {
              if (!FORBIDDEN_I18N_KEYS.has(k) && typeof value[k] === 'string') {
                firstString = value[k];
                break;
              }
            }
            value = firstString !== undefined ? firstString : key;
          }
        }
      }
    }

    if (value === undefined) {
      return defaultValue !== null && defaultValue !== undefined ? defaultValue : key;
    }

    if (typeof value !== 'string') {
      return value;
    }

    // Single-pass static-regex interpolation prevents second-order template injection
    // and prototype-key lookup (e.g. `{ user: '{{secret}}', secret: 'INTERNAL' }`).
    if (value.includes('{{') && interpolationParams && interpolationParams !== EMPTY_OBJECT) {
      value = value.replace(INTERPOLATION_RE, (match, rawKey) => {
        const paramKey = rawKey.trim();
        if (!paramKey || /\s/.test(paramKey) || FORBIDDEN_I18N_KEYS.has(paramKey)) return match;
        if (!hasOwn.call(interpolationParams, paramKey)) return match;
        return String(interpolationParams[paramKey]);
      });
    }

    return value;
  }

  // Attach metadata & native formatting helpers to `t`
  t.locale = locale;
  t.translations = translations;
  t.fallbackTranslations = fallbackTranslations;
  t.fallbackLocale = opts.fallbackLocale || 'en';

  t.number = function formatNumber(num, numOpts) {
    if (num === null || num === undefined || Number.isNaN(Number(num))) return '';
    try {
      return getCachedNumberFormat(locale, numOpts).format(Number(num));
    } catch {
      return String(num);
    }
  };
  t.formatNumber = t.number;

  t.currency = function formatCurrency(amount, currency = 'USD', currOpts = {}) {
    if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return '';
    try {
      return getCachedNumberFormat(locale, { style: 'currency', currency, ...currOpts }).format(Number(amount));
    } catch {
      return `${amount} ${currency}`;
    }
  };
  t.formatCurrency = t.currency;

  t.date = function formatDate(date, dateOpts = { dateStyle: 'medium' }) {
    if (!date) return '';
    try {
      const d = date instanceof Date ? date : new Date(date);
      if (Number.isNaN(d.getTime())) return '';
      return getCachedDateTimeFormat(locale, dateOpts).format(d);
    } catch {
      return String(date);
    }
  };
  t.formatDate = t.date;

  t.relativeTime = function formatRelativeTime(val, unit = 'day', relOpts = { numeric: 'auto' }) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return '';
    try {
      return getCachedRelativeTimeFormat(locale, relOpts).format(Number(val), unit);
    } catch {
      return `${val} ${unit}`;
    }
  };
  t.formatRelativeTime = t.relativeTime;

  t.plural = function inlinePlural(count, forms, params = {}) {
    if (!forms || typeof forms !== 'object') return '';
    const num = Number(count);
    const countStr = String(num);
    let template = (!FORBIDDEN_I18N_KEYS.has(countStr) && hasOwn.call(forms, countStr) && typeof forms[countStr] === 'string')
      ? forms[countStr]
      : undefined;
    if (typeof template !== 'string') {
      if (num === 0 && hasOwn.call(forms, 'zero') && typeof forms.zero === 'string') {
        template = forms.zero;
      } else {
        const category = getPluralRules(locale).select(num);
        if (!FORBIDDEN_I18N_KEYS.has(category) && hasOwn.call(forms, category) && typeof forms[category] === 'string') {
          template = forms[category];
        } else if (hasOwn.call(forms, 'other') && typeof forms.other === 'string') {
          template = forms.other;
        } else {
          let firstForm = '';
          for (const k of Object.keys(forms)) {
            if (!FORBIDDEN_I18N_KEYS.has(k) && typeof forms[k] === 'string') {
              firstForm = forms[k];
              break;
            }
          }
          template = firstForm;
        }
      }
    }
    const allParams = Object.assign(Object.create(null), { count: num }, params && typeof params === 'object' ? params : EMPTY_OBJECT);
    return template.replace(INTERPOLATION_RE, (match, rawKey) => {
      const k = rawKey.trim();
      if (!k || /\s/.test(k) || FORBIDDEN_I18N_KEYS.has(k)) return match;
      if (!hasOwn.call(allParams, k)) return '';
      return String(allParams[k] ?? '');
    });
  };

  t.has = function hasKey(key) {
    if (typeof key !== 'string' || FORBIDDEN_I18N_KEYS.has(key)) return false;
    if (translations && hasOwn.call(translations, key) && translations[key] !== undefined) return true;
    if (key.includes('.')) {
      if (primaryCache !== undefined) {
        const cached = primaryCache.get(key);
        if (cached !== undefined) {
          if (cached !== NOT_FOUND_I18N) return true;
        } else if (resolveTranslationValue(translations, key) !== undefined) {
          return true;
        }
      } else {
        const val = resolveTranslationValue(translations, key);
        if (translations && typeof translations === 'object') {
          primaryCache = TRANSLATION_RESOLVED_CACHE.get(translations);
        }
        if (val !== undefined) return true;
      }
    }
    if (hasDistinctFallback) {
      if (hasOwn.call(fallbackTranslations, key) && fallbackTranslations[key] !== undefined) return true;
      if (key.includes('.')) {
        if (fallbackCache !== undefined) {
          const cached = fallbackCache.get(key);
          if (cached !== undefined) return cached !== NOT_FOUND_I18N;
        }
        const val = resolveTranslationValue(fallbackTranslations, key);
        if (typeof fallbackTranslations === 'object') {
          fallbackCache = TRANSLATION_RESOLVED_CACHE.get(fallbackTranslations);
        }
        if (val !== undefined) return true;
      }
    }
    return false;
  };
  t.exists = t.has;

  return t;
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
 * Detect locale from request
 * @param {Object} req - Express request
 * @param {Set<string>} [supported] - Optional precomputed supported locales set
 * @param {string} [def] - Optional precomputed default locale
 * @returns {string} Locale code
 */
function detectLocale(req, supported = parseSupportedLocaleSet(), def = getDefaultLocale(supported)) {
  if (req) {
    const rawUrl = req.url;
    // Skip triggering Express req.query getter when URL has no query string
    // (unless req.query is an own data property on a mock req without our memoized getter)
    if (
      !rawUrl ||
      rawUrl.indexOf('?') !== -1 ||
      (!req._wsQueryMemoized && Object.prototype.hasOwnProperty.call(req, 'query'))
    ) {
      const qLang = req.query && req.query.lang;
      if (qLang != null && qLang !== '') {
        const q = normalizeLocaleCandidate(String(qLang));
        const hit = pickMatchingLocale(q, supported);
        if (hit) {
          return hit;
        }
      }
    }
  }

  // Fast direct header read on Node IncomingMessage (avoids 2x req.get() + toLowerCase() per request)
  const hdrs = req && req.headers;
  const explicitLocaleHeader = hdrs
    ? (hdrs['x-webspresso-locale'] || hdrs['X-Webspresso-Locale'])
    : (req && typeof req.get === 'function' ? req.get('X-Webspresso-Locale') : null);
  if (explicitLocaleHeader && isValidBcp47Locale(String(explicitLocaleHeader))) {
    const normalized = normalizeLocaleCandidate(String(explicitLocaleHeader));
    const hit = pickMatchingLocale(normalized, supported);
    if (hit) {
      return hit;
    }
  }

  const acceptLanguage = hdrs
    ? (hdrs['accept-language'] || hdrs['Accept-Language'])
    : (req && typeof req.get === 'function' ? req.get('Accept-Language') : null);
  if (acceptLanguage) {
    const candidates = String(acceptLanguage)
      .split(',')
      .map((part, idx) => {
        const trimmed = part.trim();
        if (!trimmed) return null;
        const [rawTag, ...params] = trimmed.split(';');
        let q = 1;
        for (const p of params) {
          const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
          if (m) {
            const parsed = parseFloat(m[1]);
            if (Number.isFinite(parsed)) q = parsed;
          }
        }
        return { tag: rawTag.trim(), q, idx };
      })
      .filter((entry) => entry && entry.tag && entry.q > 0)
      .sort((a, b) => (b.q - a.q) || (a.idx - b.idx));

    for (const entry of candidates) {
      const a = normalizeLocaleCandidate(entry.tag);
      const hit = pickMatchingLocale(a, supported);
      if (hit) {
        return hit;
      }
    }
  }

  return def;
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

