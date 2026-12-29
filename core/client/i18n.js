'use strict';

/**
 * Webspresso Browser i18n Store & Translator (`core/client/i18n.js`)
 *
 * Zero-dependency, CSP-safe client i18n store with exact server `createTranslator` parity:
 * - Hydrates from `<script type="application/json" id="__webspresso_i18n__">`
 * - Null-prototype, deeply frozen message dictionaries (strips `__proto__`/`constructor`/`prototype`)
 * - Single-pass static-regex `{{param}}` interpolation with `hasOwnProperty` (plain text only)
 * - `Intl.PluralRules` + `Intl.NumberFormat` / `Intl.DateTimeFormat` / `Intl.RelativeTimeFormat` (LRU cached)
 * - Reactive signal + subscriber integration for `computed`/`effect`/`watch`
 * - Strict BCP-47 locale validation on `setLocale()`
 */

const CLIENT_I18N_ELEMENT_ID = '__webspresso_i18n__';
const FORBIDDEN_I18N_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BCP47_LOCALE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
const INTERPOLATION_RE = /\{\{([^{}]+)\}\}/g;
const MAX_DEPTH = 8;
const MAX_INTL_CACHE = 32;
const SIGNAL_KEY = '__w_i18n_rev';
const hasOwn = Object.prototype.hasOwnProperty;

function isValidBcp47Locale(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  return s.length >= 2 && s.length <= 16 && BCP47_LOCALE_RE.test(s);
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function sanitizeMessages(obj, depth = 0) {
  if (depth >= MAX_DEPTH || !isPlainObject(obj)) return Object.create(null);
  const out = Object.create(null);
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!k || FORBIDDEN_I18N_KEYS.has(k)) continue;
    const v = obj[k];
    if (typeof v === 'string') {
      out[k] = v;
    } else if (isPlainObject(v) && depth + 1 < MAX_DEPTH) {
      out[k] = sanitizeMessages(v, depth + 1);
    }
  }
  return out;
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    deepFreeze(obj[keys[i]]);
  }
  return Object.freeze(obj);
}

function mergeSanitized(base, extra, depth = 0) {
  const out = sanitizeMessages(base, depth);
  if (!isPlainObject(extra) || depth >= MAX_DEPTH) return out;
  const keys = Object.keys(extra);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!k || FORBIDDEN_I18N_KEYS.has(k)) continue;
    const v = extra[k];
    if (typeof v === 'string') {
      out[k] = v;
    } else if (isPlainObject(v) && depth + 1 < MAX_DEPTH) {
      out[k] = isPlainObject(out[k]) ? mergeSanitized(out[k], v, depth + 1) : sanitizeMessages(v, depth + 1);
    }
  }
  return out;
}

function lruGet(map, key) {
  const val = map.get(key);
  if (val !== undefined) {
    map.delete(key);
    map.set(key, val);
  }
  return val;
}

function lruSet(map, key, val) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= MAX_INTL_CACHE) map.delete(map.keys().next().value);
  map.set(key, val);
}

function resolveValue(dict, key) {
  if (!dict || typeof dict !== 'object' || typeof key !== 'string' || !key) return undefined;
  if (FORBIDDEN_I18N_KEYS.has(key)) return undefined;
  if (hasOwn.call(dict, key) && dict[key] !== undefined) return dict[key];
  if (!key.includes('.')) return undefined;
  const parts = key.split('.');
  let curr = dict;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p || FORBIDDEN_I18N_KEYS.has(p)) return undefined;
    if (curr && typeof curr === 'object' && hasOwn.call(curr, p)) {
      curr = curr[p];
    } else {
      return undefined;
    }
  }
  return curr;
}

function readDomI18n(root) {
  const doc = root && typeof root.getElementById === 'function'
    ? root
    : (typeof document !== 'undefined' ? document : null);
  let el = null;
  if (doc && typeof doc.getElementById === 'function') {
    el = doc.getElementById(CLIENT_I18N_ELEMENT_ID);
  } else if (root && typeof root.querySelector === 'function') {
    el = root.querySelector(`#${CLIENT_I18N_ELEMENT_ID}`);
  }
  if (!el || !el.textContent) return null;
  try {
    const parsed = JSON.parse(el.textContent);
    return isPlainObject(parsed) ? parsed : null;
  } catch (_e) {
    return null;
  }
}

function detectInitialLocale(root, fallback = 'en') {
  if (typeof window !== 'undefined' && window.location && window.location.search) {
    try {
      const q = new URLSearchParams(window.location.search).get('lang');
      if (isValidBcp47Locale(q)) return q.trim();
    } catch (_e) {}
  }
  const doc = root && root.documentElement ? root : (typeof document !== 'undefined' ? document : null);
  if (doc && doc.documentElement) {
    const lang = typeof doc.documentElement.getAttribute === 'function'
      ? doc.documentElement.getAttribute('lang')
      : doc.documentElement.lang;
    if (isValidBcp47Locale(lang)) return lang.trim();
  }
  return isValidBcp47Locale(fallback) ? fallback.trim() : 'en';
}

function countLeafKeys(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  let total = 0;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const v = obj[keys[i]];
    total += typeof v === 'string' ? 1 : countLeafKeys(v);
  }
  return total;
}

/**
 * Create a reactive, zero-dependency browser i18n store and translator.
 *
 * @param {object} [options]
 * @param {Document|Element} [options.root]
 * @param {string} [options.locale]
 * @param {string} [options.defaultLocale]
 * @param {Object} [options.messages]
 * @param {{ value: Function, setValue: Function }} [options.signals]
 * @param {(nextLocale: string, opts: object) => Promise<any>|any} [options.onRefreshFragments]
 */
function createClientI18n(options = {}) {
  const domData = options.hydrate !== false ? readDomI18n(options.root) : null;
  const defaultLocale = isValidBcp47Locale(options.defaultLocale)
    ? options.defaultLocale.trim()
    : (domData && isValidBcp47Locale(domData.defaultLocale) ? domData.defaultLocale.trim() : 'en');

  let activeLocale = isValidBcp47Locale(options.locale)
    ? options.locale.trim()
    : (domData && isValidBcp47Locale(domData.locale)
        ? domData.locale.trim()
        : detectInitialLocale(options.root, defaultLocale));

  const initialRaw = domData && isPlainObject(domData.messages)
    ? (isPlainObject(options.messages) ? mergeSanitized(domData.messages, options.messages) : sanitizeMessages(domData.messages))
    : sanitizeMessages(options.messages);

  let activeMessages = deepFreeze(initialRaw);
  let rev = 0;
  let signals = options.signals || null;
  const onRefreshFragments = typeof options.onRefreshFragments === 'function' ? options.onRefreshFragments : null;
  const subscribers = new Set();

  const pluralCache = new Map();
  const numCache = new Map();
  const dateCache = new Map();
  const relCache = new Map();

  function trackRead() {
    if (signals && typeof signals.value === 'function') {
      signals.value(SIGNAL_KEY);
    }
  }

  function bumpSignal() {
    rev += 1;
    if (signals && typeof signals.setValue === 'function') {
      signals.setValue(SIGNAL_KEY, rev);
    }
  }

  function getPluralRules(loc) {
    let pr = lruGet(pluralCache, loc);
    if (!pr) {
      try { pr = new Intl.PluralRules(loc); } catch (_e) { pr = new Intl.PluralRules('en'); }
      lruSet(pluralCache, loc, pr);
    }
    return pr;
  }

  function getIntlFormatter(cache, Ctor, loc, opts) {
    const key = opts ? `${loc}::${JSON.stringify(opts)}` : loc;
    let fmt = lruGet(cache, key);
    if (!fmt) {
      fmt = new Ctor(loc, opts);
      lruSet(cache, key, fmt);
    }
    return fmt;
  }

  function selectPluralForm(forms, count, loc) {
    const countStr = String(count);
    if (!FORBIDDEN_I18N_KEYS.has(countStr) && hasOwn.call(forms, countStr) && typeof forms[countStr] === 'string') {
      return forms[countStr];
    }
    if (count === 0 && hasOwn.call(forms, 'zero') && typeof forms.zero === 'string') {
      return forms.zero;
    }
    const cat = getPluralRules(loc).select(count);
    if (!FORBIDDEN_I18N_KEYS.has(cat) && hasOwn.call(forms, cat) && typeof forms[cat] === 'string') {
      return forms[cat];
    }
    if (hasOwn.call(forms, 'other') && typeof forms.other === 'string') {
      return forms.other;
    }
    const ks = Object.keys(forms);
    for (let i = 0; i < ks.length; i++) {
      if (!FORBIDDEN_I18N_KEYS.has(ks[i]) && typeof forms[ks[i]] === 'string') {
        return forms[ks[i]];
      }
    }
    return undefined;
  }

  function interpolate(str, params) {
    if (!str.includes('{{') || !params || typeof params !== 'object') return str;
    return str.replace(INTERPOLATION_RE, (match, rawKey) => {
      const k = rawKey.trim();
      if (!k || /\s/.test(k) || FORBIDDEN_I18N_KEYS.has(k) || !hasOwn.call(params, k)) return match;
      return String(params[k]);
    });
  }

  function t(key, params, defaultVal) {
    trackRead();
    const defaultValue = typeof params === 'string' ? params : defaultVal;
    const interp = params && typeof params === 'object' ? params : null;
    let value = resolveValue(activeMessages, key);

    if (value && typeof value === 'object' && !Array.isArray(value) && interp) {
      const rawCount = interp.count !== undefined
        ? interp.count
        : (interp.n !== undefined ? interp.n : interp.cardinal);
      if (rawCount !== undefined) {
        const count = Number(rawCount);
        if (!Number.isNaN(count)) {
          const picked = selectPluralForm(value, count, activeLocale);
          value = picked !== undefined ? picked : key;
        }
      }
    }

    if (value === undefined) {
      return defaultValue !== null && defaultValue !== undefined ? defaultValue : key;
    }
    if (typeof value !== 'string') return value;
    return interpolate(value, interp);
  }

  t.plural = function plural(keyOrCount, countOrForms, params) {
    trackRead();
    if (typeof keyOrCount === 'string') {
      const merged = Object.assign(Object.create(null), params && typeof params === 'object' ? params : null, {
        count: Number(countOrForms),
      });
      return t(keyOrCount, merged);
    }
    if (!countOrForms || typeof countOrForms !== 'object') return '';
    const num = Number(keyOrCount);
    const tpl = selectPluralForm(countOrForms, num, activeLocale) || '';
    const allParams = Object.assign(Object.create(null), params && typeof params === 'object' ? params : null, {
      count: num,
    });
    return interpolate(tpl, allParams);
  };

  t.number = function number(val, numOpts) {
    trackRead();
    if (val === null || val === undefined || Number.isNaN(Number(val))) return '';
    try {
      return getIntlFormatter(numCache, Intl.NumberFormat, activeLocale, numOpts).format(Number(val));
    } catch (_e) {
      return String(val);
    }
  };
  t.formatNumber = t.number;

  t.currency = function currency(amount, curr = 'USD', currOpts) {
    trackRead();
    if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return '';
    try {
      return getIntlFormatter(numCache, Intl.NumberFormat, activeLocale, {
        style: 'currency',
        currency: curr,
        ...(currOpts || {}),
      }).format(Number(amount));
    } catch (_e) {
      return `${amount} ${curr}`;
    }
  };
  t.formatCurrency = t.currency;

  t.date = function date(val, dateOpts = { dateStyle: 'medium' }) {
    trackRead();
    if (!val) return '';
    try {
      const d = val instanceof Date ? val : new Date(val);
      if (Number.isNaN(d.getTime())) return '';
      return getIntlFormatter(dateCache, Intl.DateTimeFormat, activeLocale, dateOpts).format(d);
    } catch (_e) {
      return String(val);
    }
  };
  t.formatDate = t.date;

  t.relativeTime = function relativeTime(val, unit = 'day', relOpts = { numeric: 'auto' }) {
    trackRead();
    if (val === null || val === undefined || Number.isNaN(Number(val))) return '';
    try {
      return getIntlFormatter(relCache, Intl.RelativeTimeFormat, activeLocale, relOpts).format(Number(val), unit);
    } catch (_e) {
      return `${val} ${unit}`;
    }
  };
  t.formatRelativeTime = t.relativeTime;

  t.has = function has(key) {
    trackRead();
    return resolveValue(activeMessages, key) !== undefined;
  };
  t.exists = t.has;

  Object.defineProperties(t, {
    locale: { get: () => { trackRead(); return activeLocale; }, enumerable: true },
    messages: { get: () => { trackRead(); return activeMessages; }, enumerable: true },
    translations: { get: () => { trackRead(); return activeMessages; }, enumerable: true },
    defaultLocale: { get: () => defaultLocale, enumerable: true },
  });

  async function setLocale(nextLocale, setOpts = {}) {
    if (!isValidBcp47Locale(nextLocale)) {
      throw new RangeError(`Invalid BCP-47 locale "${String(nextLocale)}".`);
    }
    const clean = nextLocale.trim();
    activeLocale = clean;

    if (setOpts && isPlainObject(setOpts.messages)) {
      activeMessages = deepFreeze(
        setOpts.merge ? mergeSanitized(activeMessages, setOpts.messages) : sanitizeMessages(setOpts.messages)
      );
    }

    if (setOpts.updateHtmlLang !== false) {
      const doc = options.root && options.root.documentElement
        ? options.root
        : (typeof document !== 'undefined' ? document : null);
      if (doc && doc.documentElement) {
        try {
          if (typeof doc.documentElement.setAttribute === 'function') {
            doc.documentElement.setAttribute('lang', clean);
          } else {
            doc.documentElement.lang = clean;
          }
        } catch (_e) {}
      }
    }

    bumpSignal();

    const event = { locale: activeLocale, defaultLocale, messages: activeMessages };
    for (const fn of Array.from(subscribers)) {
      try { fn(event); } catch (_e) {}
    }

    let refreshed = false;
    const refreshHandler = typeof setOpts.onRefreshFragments === 'function'
      ? setOpts.onRefreshFragments
      : onRefreshFragments;
    if (setOpts.refreshFragments !== false && refreshHandler) {
      await refreshHandler(activeLocale, setOpts);
      refreshed = true;
    }

    return { locale: activeLocale, refreshed };
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    subscribers.add(fn);
    return () => { subscribers.delete(fn); };
  }

  function getSnapshot() {
    return {
      locale: activeLocale,
      defaultLocale,
      namespaces: Object.keys(activeMessages),
      keyCount: countLeafKeys(activeMessages),
    };
  }

  return {
    t,
    get locale() {
      trackRead();
      return activeLocale;
    },
    get defaultLocale() {
      return defaultLocale;
    },
    get messages() {
      trackRead();
      return activeMessages;
    },
    setLocale,
    subscribe,
    getSnapshot,
    bindSignals(nextSignals) {
      signals = nextSignals || null;
      if (signals && typeof signals.upsertIfMissing === 'function') {
        signals.upsertIfMissing(SIGNAL_KEY, rev);
      }
    },
  };
}

module.exports = {
  CLIENT_I18N_ELEMENT_ID,
  FORBIDDEN_I18N_KEYS,
  BCP47_LOCALE_RE,
  isValidBcp47Locale,
  readDomI18n,
  createClientI18n,
};
