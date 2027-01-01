/**
 * Nunjucks Safe Environment, Template Caching & Filter Helpers
 * Extracted from src/server.js for modular maintainability.
 *
 * @module src/server/nunjucks
 */

const fs = require('fs');
const { AsyncLocalStorage } = require('async_hooks');
const { registerClearHook } = require('../njk-frontmatter');

let _nunjucks = null;
function getNunjucks() {
  if (!_nunjucks) _nunjucks = require('nunjucks');
  return _nunjucks;
}

// Async storage for tracking template render call stacks (circular extends guard)
const renderStackStorage = new AsyncLocalStorage();

const MAX_FILTER_INTL_CACHE = 200;
const filterRtfCache = new Map();
const filterCurrencyFmtCache = new Map();

function getCachedFilterRtf(loc) {
  if (typeof Intl === 'undefined' || !Intl.RelativeTimeFormat) return null;
  const key = String(loc || 'en');
  let fmt = filterRtfCache.get(key);
  if (fmt === undefined) {
    fmt = new Intl.RelativeTimeFormat(key, { numeric: 'auto' });
    if (filterRtfCache.size >= MAX_FILTER_INTL_CACHE) {
      const oldest = filterRtfCache.keys().next().value;
      if (oldest !== undefined) filterRtfCache.delete(oldest);
    }
    filterRtfCache.set(key, fmt);
  }
  return fmt;
}

function getCachedFilterCurrencyFmt(loc, curr) {
  if (typeof Intl === 'undefined' || !Intl.NumberFormat) return null;
  const key = `${loc || 'en-US'}::${curr || 'USD'}`;
  let fmt = filterCurrencyFmtCache.get(key);
  if (fmt === undefined) {
    fmt = new Intl.NumberFormat(loc || 'en-US', { style: 'currency', currency: curr || 'USD' });
    if (filterCurrencyFmtCache.size >= MAX_FILTER_INTL_CACHE) {
      const oldest = filterCurrencyFmtCache.keys().next().value;
      if (oldest !== undefined) filterCurrencyFmtCache.delete(oldest);
    }
    filterCurrencyFmtCache.set(key, fmt);
  }
  return fmt;
}

const normalizedTemplateNameCache = new Map();
function normalizeTemplateName(name) {
  if (typeof name !== 'string') return name;
  const cached = normalizedTemplateNameCache.get(name);
  if (cached !== undefined) {
    if (normalizedTemplateNameCache.size >= 256) {
      normalizedTemplateNameCache.delete(name);
      normalizedTemplateNameCache.set(name, cached);
    }
    return cached;
  }
  let normalized = name;
  if (name.includes('\\') || name.includes('views')) {
    normalized = name.replace(/\\/g, '/');
    // Collapse any repeated views/views/... to a single views/ or clean path
    while (/(?:^|\/)views\/(?:\.\/)?views(?:\/|$)/.test(normalized)) {
      normalized = normalized.replace(/((?:^|\/)views)\/(?:\.\/)?views(?=\/|$)/g, '$1');
    }
  }
  if (normalizedTemplateNameCache.size >= 512) {
    const oldest = normalizedTemplateNameCache.keys().next().value;
    if (oldest !== undefined) normalizedTemplateNameCache.delete(oldest);
  }
  normalizedTemplateNameCache.set(name, normalized);
  return normalized;
}

const canonicalKeyCache = new Map();
function canonicalTemplateKey(name) {
  if (typeof name !== 'string') return String(name);
  const cached = canonicalKeyCache.get(name);
  if (cached !== undefined) {
    if (canonicalKeyCache.size >= 256) {
      canonicalKeyCache.delete(name);
      canonicalKeyCache.set(name, cached);
    }
    return cached;
  }
  const norm = normalizeTemplateName(name);
  let key = norm;
  if (typeof norm === 'string' && (norm.startsWith('.') || norm.startsWith('views/'))) {
    // Canonical key strips leading ./ or views/ for cycle detection
    key = norm.replace(/^\.\//, '').replace(/^views\//, '');
  }
  if (canonicalKeyCache.size >= 512) {
    const oldest = canonicalKeyCache.keys().next().value;
    if (oldest !== undefined) canonicalKeyCache.delete(oldest);
  }
  canonicalKeyCache.set(name, key);
  return key;
}

/**
 * Configure Nunjucks environment with circular extends guard and loader protection
 * @param {string|string[]} templateDirs - Template directory paths
 * @param {Object} options - Nunjucks options
 * @returns {import('nunjucks').Environment}
 */
function configureSafeNunjucks(templateDirs, options = {}) {
  const env = getNunjucks().configure(templateDirs, options);
  if (options.precompiledLoader && Array.isArray(env.loaders)) {
    options.precompiledLoader.cache = options.precompiledLoader.cache || {};
    env.loaders.unshift(options.precompiledLoader);
    if (typeof env._initLoaders === 'function') {
      env._initLoaders();
    }
  }
  const origGetTemplate = env.getTemplate.bind(env);
  const origRender = env.render.bind(env);
  const origRenderString = env.renderString.bind(env);

  // Prevent loader.getSource and loader.resolve from producing or failing on nested views/views paths
  if (Array.isArray(env.loaders)) {
    for (const loader of env.loaders) {
      if (loader && typeof loader.getSource === 'function') {
        const origGetSource = loader.getSource.bind(loader);
        loader.getSource = function(name) {
          const clean = normalizeTemplateName(name);
          let res = origGetSource(clean);
          if (res) return res;
          // If clean starts with views/ or ./views/, try stripping it since viewsDir is already in searchPaths
          if (typeof clean === 'string' && /^(?:\.\/)?views\//.test(clean)) {
            const stripped = clean.replace(/^(?:\.\/)?views\//, '');
            res = origGetSource(stripped);
            if (res) {
              if (loader.pathsToNames && res.path) {
                loader.pathsToNames[res.path] = clean;
              }
              return res;
            }
          }
          return null;
        };
      }
      if (loader && typeof loader.resolve === 'function') {
        const origResolve = loader.resolve.bind(loader);
        loader.resolve = function(from, to) {
          const cleanFrom = normalizeTemplateName(from);
          const cleanTo = normalizeTemplateName(to);
          let effectiveTo = cleanTo;
          // If to starts with views/ and from already has views in its path, don't duplicate views
          if (/^(?:\.\/)?views\//.test(effectiveTo) && (cleanFrom.includes('/views/') || cleanFrom.startsWith('views/') || cleanFrom.endsWith('/views'))) {
            effectiveTo = effectiveTo.replace(/^(?:\.\/)?views\//, './');
          }
          const resolved = origResolve(cleanFrom, effectiveTo);
          return normalizeTemplateName(resolved);
        };
      }
    }
  }

  // Production template cache to bypass loader traversal when caching is active
  const productionTemplateCache = (!options.noCache) ? new Map() : null;
  const cycleVerifiedTemplates = (!options.noCache) ? new Set() : null;
  if (productionTemplateCache) {
    registerClearHook(() => {
      productionTemplateCache.clear();
      cycleVerifiedTemplates.clear();
    });
  }

  function wrapTemplateRoot(tmpl, name) {
    if (!tmpl || tmpl._safeWrapped) return;
    tmpl._safeWrapped = true;
    const origRoot = tmpl.rootRenderFunc;
    if (typeof origRoot !== 'function') return;

    const normalizedName = canonicalTemplateKey(name || tmpl.path || 'anonymous');

    tmpl.rootRenderFunc = function(e, context, frame, runtime, renderCb) {
      const store = renderStackStorage.getStore();
      // Fast-path: when no cycle-check ALS store is active (verified prod render), call origRoot directly
      if (!store) {
        return origRoot.call(this, e, context, frame, runtime, renderCb);
      }
      store.stack.push(normalizedName);
      let finished = false;
      const done = (err, out) => {
        if (!finished) {
          finished = true;
          if (store) {
            if (store.stack[store.stack.length - 1] === normalizedName) {
              store.stack.pop();
            } else {
              const idx = store.stack.lastIndexOf(normalizedName);
              if (idx !== -1) store.stack.splice(idx, 1);
            }
          }
        }
        renderCb(err, out);
      };
      try {
        return origRoot.call(this, e, context, frame, runtime, done);
      } catch (ex) {
        if (store) {
          if (store.stack[store.stack.length - 1] === normalizedName) {
            store.stack.pop();
          } else {
            const idx = store.stack.lastIndexOf(normalizedName);
            if (idx !== -1) store.stack.splice(idx, 1);
          }
        }
        throw ex;
      }
    };
  }

  env.getTemplate = function(name, eagerCompile, parentName, ignoreMissing, cb) {
    if (typeof parentName === 'function') {
      cb = parentName;
      parentName = null;
    }
    if (typeof eagerCompile === 'function') {
      cb = eagerCompile;
      eagerCompile = false;
    }

    const store = renderStackStorage.getStore();

    // Production fast-path: skip normalizeTemplateName/canonicalTemplateKey/origGetTemplate on cached hits
    if (!store && productionTemplateCache && typeof name === 'string') {
      const cacheKey = parentName ? `${parentName}\0${name}` : name;
      const cached = productionTemplateCache.get(cacheKey);
      if (cached) {
        if (typeof cb === 'function') {
          cb(null, cached);
          return;
        }
        return cached;
      }
    }

    const cleanName = normalizeTemplateName(name);
    if (store) {
      const cycleKey = canonicalTemplateKey(cleanName);
      if (cycleKey && store.stack.includes(cycleKey)) {
        const cycle = [...store.stack, cycleKey].join(' -> ');
        const err = new Error(`Circular template extension detected: ${cycle}`);
        if (typeof cb === 'function') return cb(err);
        throw err;
      }
    }

    const cacheKey = productionTemplateCache && typeof name === 'string'
      ? (parentName ? `${parentName}\0${name}` : name)
      : null;

    if (!cb && !parentName && productionTemplateCache && typeof cleanName === 'string') {
      const cached = productionTemplateCache.get(cleanName);
      if (cached) return cached;
    }

    const wrappedCb = typeof cb === 'function' ? function(err, tmpl) {
      if (tmpl && !tmpl._safeWrapped) {
        wrapTemplateRoot(tmpl, cleanName);
      }
      if (productionTemplateCache && tmpl && !err) {
        if (cacheKey) productionTemplateCache.set(cacheKey, tmpl);
        if (typeof cleanName === 'string' && !parentName) productionTemplateCache.set(cleanName, tmpl);
      }
      cb(err, tmpl);
    } : undefined;

    // Helper to resolve template with views/ prefix fallbacks
    function fetchTemplate(tmplName, callback) {
      if (callback) {
        origGetTemplate(tmplName, eagerCompile, parentName, false, (err, tmpl) => {
          if (!err && tmpl) return callback(null, tmpl);
          if (typeof tmplName === 'string' && /^(?:\.\/)?views\//.test(tmplName)) {
            const stripped = tmplName.replace(/^(?:\.\/)?views\//, '');
            origGetTemplate(stripped, eagerCompile, parentName, false, (err2, tmpl2) => {
              if (!err2 && tmpl2) return callback(null, tmpl2);
              if (ignoreMissing) return callback(null, null);
              callback(err || err2);
            });
            return;
          }
          if (ignoreMissing) return callback(null, null);
          callback(err);
        });
        return undefined;
      }

      try {
        return origGetTemplate(tmplName, eagerCompile, parentName, false, undefined);
      } catch (err) {
        if (typeof tmplName === 'string' && /^(?:\.\/)?views\//.test(tmplName)) {
          const stripped = tmplName.replace(/^(?:\.\/)?views\//, '');
          try {
            return origGetTemplate(stripped, eagerCompile, parentName, ignoreMissing, undefined);
          } catch (_) {}
        }
        if (ignoreMissing) return null;
        throw err;
      }
    }

    const res = fetchTemplate(cleanName, wrappedCb);
    if (res && !res._safeWrapped) {
      wrapTemplateRoot(res, cleanName);
    }
    if (productionTemplateCache && res && typeof cleanName === 'string' && !parentName) {
      productionTemplateCache.set(cleanName, res);
    }
    return res;
  };

  function enrichTemplateError(err) {
    if (!err || process.env.NODE_ENV === 'production' || err._webspressoEnriched) return err;
    err._webspressoEnriched = true;
    const msg = String(err.message || '');
    const m = msg.match(/\(([^)]+)\)\s*\[Line\s*(\d+),\s*Column\s*(\d+)\]/i);
    if (!m) return err;
    const [, tplFile, lineStr, colStr] = m;
    const lineNum = parseInt(lineStr, 10);
    const colNum = parseInt(colStr, 10);
    try {
      let srcText = null;
      if (fs.existsSync(tplFile)) {
        srcText = fs.readFileSync(tplFile, 'utf8');
      } else if (Array.isArray(env.loaders)) {
        for (const loader of env.loaders) {
          if (loader && typeof loader.getSource === 'function') {
            const loaded = loader.getSource(tplFile);
            if (loaded && typeof loaded.src === 'string') {
              srcText = loaded.src;
              break;
            }
          }
        }
      }
      if (srcText) {
        const lines = srcText.split(/\r?\n/);
        const start = Math.max(0, lineNum - 3);
        const end = Math.min(lines.length, lineNum + 2);
        const frameLines = [];
        for (let i = start; i < end; i++) {
          const num = i + 1;
          const prefix = num === lineNum ? '>' : ' ';
          frameLines.push(`${prefix} ${String(num).padStart(4)} | ${lines[i]}`);
          if (num === lineNum && colNum > 0) {
            frameLines.push(`       | ${' '.repeat(Math.max(0, colNum - 1))}^`);
          }
        }
        err.templateFile = tplFile;
        err.templateLine = lineNum;
        err.templateColumn = colNum;
        err.templateSnippet = frameLines.join('\n');
        err.message = `${msg}\n\n${err.templateSnippet}`;
      }
    } catch (_) {}
    return err;
  }

  env.render = function(name, ctx, cb) {
    // Prod fast-path: once a template has rendered without circular extends, skip ALS & cycle stack overhead
    if (cycleVerifiedTemplates && typeof name === 'string' && cycleVerifiedTemplates.has(name)) {
      if (typeof cb === 'function') {
        return origRender(name, ctx, (err, out) => {
          cb(err ? enrichTemplateError(err) : null, out);
        });
      }
      try {
        return origRender(name, ctx);
      } catch (err) {
        throw enrichTemplateError(err);
      }
    }

    return renderStackStorage.run({ stack: [] }, () => {
      if (typeof cb === 'function') {
        return origRender(name, ctx, (err, out) => {
          if (!err && cycleVerifiedTemplates && typeof name === 'string') {
            cycleVerifiedTemplates.add(name);
          }
          cb(err ? enrichTemplateError(err) : null, out);
        });
      }
      try {
        const out = origRender(name, ctx);
        if (cycleVerifiedTemplates && typeof name === 'string') {
          cycleVerifiedTemplates.add(name);
        }
        return out;
      } catch (err) {
        throw enrichTemplateError(err);
      }
    });
  };

  env.renderString = function(src, ctx, opts, cb) {
    return renderStackStorage.run({ stack: [] }, () => {
      return origRenderString(src, ctx, opts, cb);
    });
  };

  return env;
}

/**
 * Register built-in Webspresso Nunjucks filters (json, t, date, relativeTime,
 * currency, truncate, slugify, classNames) on the given environment.
 * @param {import('nunjucks').Environment} nunjucksEnv
 */
function registerDefaultNunjucksFilters(nunjucksEnv) {
  nunjucksEnv.addFilter('json', (obj) => {
    const raw = JSON.stringify(obj, null, 2);
    if (!raw) return '';
    return raw
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');
  });

  // Translation filter: {{ 'nav.home' | t }} or {{ 'cart.items' | t({ count: 5 }) }}
  nunjucksEnv.addFilter('t', function(key, params, defaultVal) {
    const tFunc = this.ctx?.t || this.ctx?.fsy?.t;
    if (typeof tFunc === 'function') {
      return tFunc(key, params, defaultVal);
    }
    return defaultVal !== undefined && defaultVal !== null ? defaultVal : key;
  });

  nunjucksEnv.addFilter('date', (date, format = 'short') => {
    if (date === null || date === undefined || date === '') return '';
    const d = new Date(date);
    if (Number.isNaN(d.getTime())) return '';
    if (format === 'short') {
      return d.toLocaleDateString();
    }
    if (format === 'long') {
      return d.toLocaleDateString(undefined, {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      });
    }
    if (format === 'iso') {
      return d.toISOString();
    }
    if (format === 'relative') {
      const diffSec = Math.round((d.getTime() - Date.now()) / 1000);
      const rtf = getCachedFilterRtf('en');
      if (!rtf) return d.toLocaleDateString();
      const abs = Math.abs(diffSec);
      if (abs < 60) return rtf.format(diffSec, 'second');
      if (abs < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
      if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour');
      return rtf.format(Math.round(diffSec / 86400), 'day');
    }
    return d.toString();
  });

  nunjucksEnv.addFilter('relativeTime', (date, loc = 'en') => {
    if (date === null || date === undefined || date === '') return '';
    const d = new Date(date);
    if (Number.isNaN(d.getTime())) return '';
    const diffSec = Math.round((d.getTime() - Date.now()) / 1000);
    const rtf = getCachedFilterRtf(loc);
    if (!rtf) return d.toLocaleDateString();
    const abs = Math.abs(diffSec);
    if (abs < 60) return rtf.format(diffSec, 'second');
    if (abs < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
    if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour');
    return rtf.format(Math.round(diffSec / 86400), 'day');
  });

  nunjucksEnv.addFilter('currency', (amount, curr = 'USD', loc = 'en-US') => {
    const num = Number(amount);
    if (!Number.isFinite(num)) return '';
    const nf = getCachedFilterCurrencyFmt(loc, curr);
    if (nf) {
      return nf.format(num);
    }
    return `${num.toFixed(2)} ${curr}`;
  });

  nunjucksEnv.addFilter('truncate', (str, maxLen = 100, suffix = '...') => {
    if (str === null || str === undefined) return '';
    const s = String(str);
    if (s.length <= maxLen) return s;
    return s.slice(0, Math.max(0, maxLen - suffix.length)).trimEnd() + suffix;
  });

  nunjucksEnv.addFilter('slugify', (str) => {
    if (!str) return '';
    return String(str)
      .toLowerCase()
      .trim()
      .replace(/[\s_]+/g, '-')
      .replace(/[^\w-]+/g, '')
      .replace(/--+/g, '-');
  });

  nunjucksEnv.addFilter('classNames', (...args) => {
    const classes = [];
    const visit = (item) => {
      if (!item) return;
      if (typeof item === 'string') {
        classes.push(item);
      } else if (Array.isArray(item)) {
        item.forEach(visit);
      } else if (typeof item === 'object') {
        for (const [k, v] of Object.entries(item)) {
          if (v) classes.push(k);
        }
      }
    };
    args.forEach(visit);
    return classes.join(' ');
  });
}

module.exports = {
  getNunjucks,
  renderStackStorage,
  getCachedFilterRtf,
  getCachedFilterCurrencyFmt,
  normalizeTemplateName,
  canonicalTemplateKey,
  configureSafeNunjucks,
  registerDefaultNunjucksFilters,
};
