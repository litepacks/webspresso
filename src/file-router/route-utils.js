/**
 * Webspresso File Router - Route Path Parsing, Sorting, Page Assets & Directory Scanner
 * Extracted from src/file-router.js for modular maintainability.
 *
 * @module src/file-router/route-utils
 */

const fs = require('fs');
const path = require('path');
const { getAssetManager } = require('../helpers');

const CLIENT_FILE_RE = /.(?:client.(?:js|ts|mjs|cjs|jsx|tsx)|d.ts)$/i;
const MAX_FILE_ROUTE_CACHE = 5000;
const filePathToRouteCache = new Map();
const methodFromFilenameCache = new Map();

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

function clearRouteUtilsCache() {
  filePathToRouteCache.clear();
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

module.exports = {
  CLIENT_FILE_RE,
  lruGet,
  lruSet,
  filePathToRouteCache,
  methodFromFilenameCache,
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
};
