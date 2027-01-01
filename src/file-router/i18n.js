/**
 * Webspresso File Router - i18n, Locale Detection & Translator Engine
 * Extracted from src/file-router.js for modular maintainability.
 *
 * @module src/file-router/i18n
 */

const fs = require('fs');
const path = require('path');
const { escapeRegExp } = require('../../core/utils/regex');
const { isValidBcp47Locale } = require('../../core/client/i18n-server');
const { lruGet, lruSet } = require('./route-utils');

const EMPTY_OBJECT = Object.freeze({});
const MAX_INTL_CACHE = 500;
const MAX_PARAM_REGEX_CACHE = 500;
const MAX_I18N_CACHE = 500;
const MAX_TRANSLATOR_CACHE = 1000;
const MAX_KEY_PARTS_CACHE = 1000;
const MAX_PLURAL_RULES_CACHE = 100;

const i18nCache = new Map();
const mergedI18nCache = new Map();
const translatorCache = new Map();
const paramRegexCache = new Map();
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

function clearI18nCaches() {
  translatorCache.clear();
  intlNumberFormatCache.clear();
  intlDateTimeFormatCache.clear();
  intlRelativeTimeFormatCache.clear();
  i18nCache.clear();
  mergedI18nCache.clear();
  pluralRulesCache.clear();
  KEY_PARTS_CACHE.clear();
  paramRegexCache.clear();
}

module.exports = {
  MAX_TRANSLATOR_CACHE,
  translatorCache,
  clearI18nCaches,
  getCachedNumberFormat,
  getCachedDateTimeFormat,
  getCachedRelativeTimeFormat,
  parseSupportedLocaleSet,
  getDefaultLocale,
  normalizeLocaleCandidate,
  pickMatchingLocale,
  loadI18nFile,
  loadI18n,
  getPluralRules,
  appendLocaleVaryHeader,
  resolveTranslationValue,
  createTranslator,
  detectLocale,
};
