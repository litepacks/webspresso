/**
 * HTTP redirect plugin — runs in register() before file-based routes.
 * @module plugins/redirect
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const { stripTrailingSlash, ensureTrailingSlash } = require('../../core/utils/url');
const { ensureArray } = require('../../core/utils/object');

/**
 * @param {string} to
 * @returns {boolean}
 */
function isExternalTarget(to) {
  if (!to || typeof to !== 'string') return false;
  const t = to.trim();
  // Protocol-relative (//, \\, /\, \/) or URL schemes (http:, https:, javascript:, data:, vbscript:, etc.)
  return (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t) ||
    t.startsWith('//') ||
    t.startsWith('\\\\') ||
    t.startsWith('/\\') ||
    t.startsWith('\\/') ||
    t.startsWith('\\')
  );
}

/**
 * @param {'strip'|'add'|false|undefined} mode
 * @param {string} path
 * @returns {string}
 */
function normalizePathForTrailingSlash(mode, path) {
  if (!path || mode === false || mode == null) return path;
  if (path === '/') return path;
  if (mode === 'strip') {
    return stripTrailingSlash(path, { preserveRoot: true });
  }
  if (mode === 'add') {
    return ensureTrailingSlash(path);
  }
  return path;
}

/**
 * @param {object} rule
 * @param {object} pluginOpts
 * @returns {object|null} compiled rule or null if invalid / disallowed external
 */
function compileRule(rule, pluginOpts) {
  if (!rule || typeof rule.to !== 'string' || rule.to.trim() === '') {
    console.warn('[redirect] Skipping rule: missing `to`');
    return null;
  }

  const to = rule.to.trim();
  const external = isExternalTarget(to);
  if (external && !pluginOpts.allowExternal) {
    console.warn('[redirect] Skipping rule: external `to` requires allowExternal: true', rule.from);
    return null;
  }

  let status = rule.status != null ? Number(rule.status) : pluginOpts.defaultStatus;
  if (!REDIRECT_STATUSES.has(status)) {
    status = pluginOpts.defaultStatus;
  }

  let matchAnyMethod = false;
  /** @type {Set<string>|null} */
  let methodSet = null;
  if (rule.methods === '*') {
    matchAnyMethod = true;
  } else if (Array.isArray(rule.methods) && rule.methods.length > 0) {
    methodSet = new Set(rule.methods.map((m) => String(m).toUpperCase()));
  } else {
    methodSet = new Set(pluginOpts.defaultMethods.map((m) => String(m).toUpperCase()));
  }

  const trailing = pluginOpts.trailingSlash;

  if (typeof rule.from === 'string') {
    const fromRaw = rule.from.trim();
    const fromNorm = normalizePathForTrailingSlash(trailing, fromRaw);
    return {
      kind: 'string',
      fromNorm,
      fromRaw,
      to,
      status,
      external,
      matchAnyMethod,
      methodSet,
      trailing,
    };
  }

  if (rule.from instanceof RegExp || Object.prototype.toString.call(rule.from) === '[object RegExp]' || rule.from?.constructor?.name === 'RegExp') {
    return {
      kind: 'regex',
      from: rule.from,
      to,
      status,
      external,
      matchAnyMethod,
      methodSet,
      trailing,
    };
  }

  console.warn('[redirect] Skipping rule: `from` must be string or RegExp');
  return null;
}

/**
 * @param {object} compiled
 * @param {string} pathForMatch
 * @param {string} rawPath
 * @returns {boolean}
 */
function pathMatches(compiled, pathForMatch, rawPath) {
  if (compiled.kind === 'string') {
    if (pathForMatch === compiled.fromNorm) return true;
    if (!compiled.trailing) {
      const a = stripTrailingSlash(rawPath, { preserveRoot: true });
      const b = stripTrailingSlash(compiled.fromRaw, { preserveRoot: true });
      if (a === b) return true;
    }
    return false;
  }
  if (compiled.from.global || compiled.from.sticky) {
    compiled.from.lastIndex = 0;
  }
  return compiled.from.test(pathForMatch);
}

/**
 * @param {object} compiled
 * @param {string} method
 * @returns {boolean}
 */
function methodMatches(compiled, method) {
  const m = method.toUpperCase();
  if (compiled.matchAnyMethod) return true;
  if (compiled.methodSet) return compiled.methodSet.has(m);
  return false;
}

/**
 * @param {object} options
 * @param {Array<{from: string|RegExp, to: string, status?: number, methods?: string[]|'*'}>} [options.rules]
 * @param {number} [options.defaultStatus=302]
 * @param {boolean} [options.preserveQuery=true]
 * @param {boolean} [options.allowExternal=false]
 * @param {'strip'|'add'|false} [options.trailingSlash=false]
 * @param {string[]} [options.defaultMethods=['GET','HEAD']]
 * @returns {{ name: string, version: string, description: string, register: Function }}
 */
function redirectPlugin(options = {}) {
  const opts = options || {};
  const {
    rules = [],
    defaultStatus = 302,
    preserveQuery = true,
    allowExternal = false,
    trailingSlash = false,
    defaultMethods = ['GET', 'HEAD'],
  } = opts;

  const pluginOpts = {
    defaultStatus: REDIRECT_STATUSES.has(Number(defaultStatus)) ? Number(defaultStatus) : 302,
    preserveQuery,
    allowExternal,
    trailingSlash,
    defaultMethods: Array.isArray(defaultMethods) && defaultMethods.length > 0 ? defaultMethods : ['GET', 'HEAD'],
  };

  const compiled = [];
  const stringRulesMap = new Map();
  let hasRegexRules = false;

  const ruleList = ensureArray(rules);
  for (const rule of ruleList) {
    const c = compileRule(rule, pluginOpts);
    if (!c) continue;
    compiled.push(c);
    if (c.kind === 'string') {
      const keys = [c.fromNorm];
      if (!c.trailing) {
        const alt = stripTrailingSlash(c.fromRaw, { preserveRoot: true });
        if (!keys.includes(alt)) keys.push(alt);
      }
      for (const k of keys) {
        let list = stringRulesMap.get(k);
        if (!list) {
          list = [];
          stringRulesMap.set(k, list);
        }
        list.push(c);
      }
    } else {
      hasRegexRules = true;
    }
  }

  function redirectMiddleware(req, res, next) {
    if (!req) return next();
    const rawUrl = req.url;
    let rawPath;
    if (typeof rawUrl === 'string' && rawUrl.length > 0 && rawUrl.charCodeAt(0) === 47) {
      const qi = rawUrl.indexOf('?');
      rawPath = qi === -1 ? rawUrl : rawUrl.slice(0, qi);
    } else {
      rawPath = req.path || '/';
    }

    // Fast O(1) path when all configured rules are string-based and no trailingSlash normalization is active
    if (!hasRegexRules && !pluginOpts.trailingSlash) {
      let candidates = stringRulesMap.get(rawPath);
      if (!candidates && rawPath.length > 1 && rawPath.charCodeAt(rawPath.length - 1) === 47) {
        candidates = stringRulesMap.get(stripTrailingSlash(rawPath, { preserveRoot: true }));
      }
      if (!candidates) {
        return next();
      }
      const method = req.method || 'GET';
      for (const c of candidates) {
        if (!methodMatches(c, method)) continue;
        if (!pathMatches(c, rawPath, rawPath)) continue;

        let location = c.to;
        if (pluginOpts.preserveQuery && !location.includes('?')) {
          const full = req.originalUrl || rawUrl || '';
          const qi = full.indexOf('?');
          if (qi !== -1) {
            location += full.slice(qi);
          }
        }
        res.redirect(c.status, location);
        return;
      }
      return next();
    }

    const pathForMatch = normalizePathForTrailingSlash(pluginOpts.trailingSlash, rawPath);
    const method = req.method || 'GET';

    // Fast O(1) path when all configured rules are string based
    if (!hasRegexRules) {
      const candidates = stringRulesMap.get(pathForMatch) || (!pluginOpts.trailingSlash ? stringRulesMap.get(stripTrailingSlash(rawPath, { preserveRoot: true })) : null);
      if (candidates) {
        for (const c of candidates) {
          if (!methodMatches(c, method)) continue;
          if (!pathMatches(c, pathForMatch, rawPath)) continue;

          let location = c.to;
          if (pluginOpts.preserveQuery && !location.includes('?')) {
            const full = req.originalUrl || rawUrl || '';
            const qi = full.indexOf('?');
            if (qi !== -1) {
              location += full.slice(qi);
            }
          }
          res.redirect(c.status, location);
          return;
        }
      }
      return next();
    }

    // Linear path when regex rules are present to preserve definition order
    for (const c of compiled) {
      if (!methodMatches(c, method)) continue;
      if (!pathMatches(c, pathForMatch, rawPath)) continue;

      let location = c.to;
      if (pluginOpts.preserveQuery && !location.includes('?')) {
        const full = req.originalUrl || req.url || '';
        const qi = full.indexOf('?');
        if (qi !== -1) {
          location += full.slice(qi);
        }
      }
      res.redirect(c.status, location);
      return;
    }
    next();
  }

  return {
    name: 'redirect',
    version: '1.0.0',
    description: 'Configurable HTTP redirects before file-based routes',

    register(ctx) {
      if (compiled.length === 0) {
        return;
      }
      const target = ctx.http || ctx.app;
      if (target && typeof target.use === 'function') {
        target.use(redirectMiddleware);
      }
    },
  };
}

module.exports = { redirectPlugin };
