/**
 * Namespaced view resolution and minimal {{ var }} rendering.
 * @module core/kernel/view
 */

const fs = require('fs');
const path = require('path');
const { ConfigurationError, RouteNotFoundError, SecurityError } = require('../errors');
const { escapeHtml } = require('../utils/html');

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Safely resolve a dotted key path on `data` without prototype traversal.
 * @param {Record<string, any>} data
 * @param {string} keyPath
 * @returns {unknown}
 */
function resolveSafeKeyPath(data, keyPath) {
  if (!data || typeof data !== 'object') return undefined;
  const parts = keyPath.split('.');
  let v = data;
  for (const p of parts) {
    if (FORBIDDEN_PATH_KEYS.has(p)) {
      return undefined;
    }
    if (v == null || typeof v !== 'object' || !Object.prototype.hasOwnProperty.call(v, p)) {
      return undefined;
    }
    v = v[p];
  }
  return v;
}

/**
 * Validate a view namespace or template identifier against path traversal characters/segments.
 * @param {string} segment
 * @param {string} label
 */
function assertSafeViewSegment(segment, label) {
  if (typeof segment !== 'string' || segment.length === 0) {
    throw new SecurityError(`Invalid ${label}: must be a non-empty string`);
  }
  if (segment.includes('\0') || segment.includes('\\') || segment.startsWith('/')) {
    throw new SecurityError(`Path traversal detected in ${label}: "${segment}"`);
  }
  const parts = segment.split('/');
  for (const part of parts) {
    if (part === '..' || part === '.') {
      throw new SecurityError(`Path traversal detected in ${label}: "${segment}"`);
    }
  }
}

/**
 * Resolve a candidate file path and verify it strictly stays within `baseDir`.
 * @param {string} baseDir
 * @param {...string} segments
 * @returns {string}
 */
function resolveContainedPath(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, ...segments);
  const rel = path.relative(resolvedBase, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new SecurityError('View path escapes allowed views root');
  }
  return candidate;
}

/**
 * Render minimal {{ var }} (HTML-escaped) and {{{ var }}} (raw) templates safely.
 * Blocks prototype traversal (__proto__, constructor, prototype, inherited keys).
 * @param {string} template
 * @param {Record<string, any>} data
 * @param {{ rawKeys?: Set<string> }} [options]
 */
function renderTemplate(template, data, options = {}) {
  const rawKeys = options && options.rawKeys instanceof Set ? options.rawKeys : null;

  // 1. Explicit raw triple-mustache {{{ keyPath }}}
  let rendered = template.replace(/\{\{\{\s*([\w.]+)\s*\}\}\}/g, (_, keyPath) => {
    const v = resolveSafeKeyPath(data, keyPath);
    if (v == null || v === false) return '';
    return String(v);
  });

  // 2. Default HTML-escaped double-mustache {{ keyPath }}
  rendered = rendered.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, keyPath) => {
    const v = resolveSafeKeyPath(data, keyPath);
    if (v == null || v === false) return '';
    if (rawKeys && rawKeys.has(keyPath)) {
      return String(v);
    }
    return escapeHtml(v);
  });

  return rendered;
}

/**
 * Parse "namespace::name" → { namespace, name }
 * @param {string} qualified
 */
function parseQualified(qualified) {
  const sep = '::';
  const i = qualified.indexOf(sep);
  if (i === -1) {
    throw new ConfigurationError(`View name must be namespaced ("ns::page"), got: ${qualified}`);
  }
  return {
    namespace: qualified.slice(0, i),
    name: qualified.slice(i + sep.length),
  };
}

/**
 * @param {{
 *   appViews?: string,
 *   themeViews?: string,
 *   cache?: boolean,
 * }} paths
 */
function createViewEngine(paths = {}) {
  const appPluginsRoot = paths.appViews || '';
  const themeRoot = paths.themeViews || '';
  const enableCache = paths.cache !== undefined
    ? Boolean(paths.cache)
    : (process.env.NODE_ENV === 'production' && process.env.__WEBSPRESSO_TESTING__ !== 'true');

  /** @type {Map<string, string|null>} */
  const templateCache = new Map();

  /** @type {Map<string, { pluginName: string, layouts: Record<string,string>, pages: Record<string,string>, partials: Record<string,string> }>} */
  const registry = new Map();

  /**
   * @param {string} pluginName
   * @param {{ namespace: string, layouts?: Record<string,string>, pages?: Record<string,string>, partials?: Record<string,string> }} bundle
   */
  function registerPluginViews(pluginName, bundle) {
    const { namespace } = bundle;
    registry.set(namespace, {
      pluginName,
      layouts: bundle.layouts || {},
      pages: bundle.pages || {},
      partials: bundle.partials || {},
    });
    if (enableCache) {
      templateCache.clear();
    }
  }

  /**
   * Clear the in-memory template cache
   */
  function clearCache() {
    templateCache.clear();
  }

  /**
   * Resolve template body: app override → theme → plugin in-memory bundle.
   * @param {'page'|'layout'|'partial'} kind
   * @param {string} namespace
   * @param {string} id
   * @returns {string|null}
   */
  function resolveTemplate(kind, namespace, id) {
    assertSafeViewSegment(namespace, 'view namespace');
    assertSafeViewSegment(id, 'view name');

    const cacheKey = `${kind}:${namespace}:${id}`;
    if (enableCache && templateCache.has(cacheKey)) {
      return templateCache.get(cacheKey);
    }

    const entry = registry.get(namespace);
    const pluginSlug = entry ? entry.pluginName : namespace;
    assertSafeViewSegment(pluginSlug, 'plugin slug');

    const sub =
      kind === 'layout'
        ? 'layouts'
        : kind === 'partial'
          ? 'partials'
          : 'pages';
    const file = `${id}.html`;

    let template = null;

    if (appPluginsRoot) {
      const appSubRoot = resolveContainedPath(appPluginsRoot, 'plugins', pluginSlug, sub);
      const appPath = resolveContainedPath(appSubRoot, file);
      if (fs.existsSync(appPath)) {
        template = fs.readFileSync(appPath, 'utf8');
      }
    }

    if (template === null && themeRoot) {
      const themeSubRoot = resolveContainedPath(themeRoot, pluginSlug, sub);
      const themePath = resolveContainedPath(themeSubRoot, file);
      if (fs.existsSync(themePath)) {
        template = fs.readFileSync(themePath, 'utf8');
      }
    }

    if (template === null && entry) {
      const dict =
        kind === 'layout'
          ? entry.layouts
          : kind === 'partial'
            ? entry.partials
            : entry.pages;
      const inline = Object.prototype.hasOwnProperty.call(dict, id) ? dict[id] : null;
      if (inline != null) template = inline;
    }

    if (enableCache) {
      if (templateCache.size >= 512) {
        const oldest = templateCache.keys().next().value;
        if (oldest !== undefined) templateCache.delete(oldest);
      }
      templateCache.set(cacheKey, template);
    }

    return template;
  }

  /**
   * @param {string} qualified
   * @param {Record<string, any>} data
   * @param {{ layout?: string }} [options]
   */
  function renderView(qualified, data, options = {}) {
    const { namespace, name } = parseQualified(qualified);
    let body = resolveTemplate('page', namespace, name);
    if (body == null) {
      throw new RouteNotFoundError(`View not found: ${qualified}`);
    }
    body = renderTemplate(body, data);

    if (options.layout) {
      const lq = parseQualified(options.layout);
      const layoutBody = resolveTemplate('layout', lq.namespace, lq.name);
      if (layoutBody == null) {
        throw new RouteNotFoundError(`Layout not found: ${options.layout}`);
      }
      const merged = { ...data, content: body };
      return renderTemplate(layoutBody, merged, { rawKeys: new Set(['content']) });
    }

    return body;
  }

  /**
   * @param {string} qualified
   * @param {Record<string, any>} data
   */
  function renderPartial(qualified, data) {
    const { namespace, name } = parseQualified(qualified);
    const raw = resolveTemplate('partial', namespace, name);
    if (raw == null) {
      throw new RouteNotFoundError(`Partial not found: ${qualified}`);
    }
    return renderTemplate(raw, data);
  }

  return {
    registerPluginViews,
    renderView,
    renderPartial,
    renderTemplate,
    parseQualified,
    clearCache,
    resolveTemplate,
  };
}

module.exports = {
  createViewEngine,
  renderTemplate,
  parseQualified,
};
