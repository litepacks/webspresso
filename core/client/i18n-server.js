'use strict';

/**
 * Server-side Scoped i18n Dictionary Selector & Hydration Script Renderer
 * (`core/client/i18n-server.js`)
 *
 * Security invariants:
 * - Zero-leak opt-in only: positive dot-segment allowlist (`allow` / `keys`).
 * - NO `allowAll` and NO `'*'` wildcard support (rejected/ignored).
 * - Strict segment-boundary matching (`allow: ['admin']` matches `admin` and `admin.*`, NOT `admin_secret`).
 * - Pre-merged with `fallbackTranslations` so client never needs raw server fallback dictionaries.
 * - Max nesting depth 8; strips `__proto__`, `constructor`, `prototype` recursively.
 * - Uses null-prototype objects and `escapeJsonForHtml` (`<`, `>`, `&`, `\u2028`, `\u2029`).
 */

const CLIENT_I18N_ELEMENT_ID = '__webspresso_i18n__';
const FORBIDDEN_I18N_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_I18N_DEPTH = 8;
const MAX_LOCALE_LEN = 16;
const BCP47_LOCALE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
const hasOwn = Object.prototype.hasOwnProperty;

/**
 * Validate a locale tag against strict BCP-47 subset (max 16 chars).
 * @param {unknown} raw
 * @returns {boolean}
 */
function isValidBcp47Locale(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > MAX_LOCALE_LEN) return false;
  return BCP47_LOCALE_RE.test(trimmed);
}

/**
 * Check whether value is a plain object (Object.prototype or null prototype).
 * @param {unknown} val
 * @returns {boolean}
 */
function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Validate and split a positive dot-segment pattern (rejects `*`, empty segments, forbidden keys).
 * @param {unknown} pattern
 * @returns {string[]|null}
 */
function parseSafeSegments(pattern) {
  if (typeof pattern !== 'string') return null;
  const trimmed = pattern.trim();
  if (!trimmed || trimmed === '*' || trimmed.includes('*')) return null;
  const segments = trimmed.split('.');
  if (segments.length === 0 || segments.length > MAX_I18N_DEPTH) return null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || FORBIDDEN_I18N_KEYS.has(seg)) return null;
  }
  return segments;
}

/**
 * Deep-clone a translation subtree into null-prototype objects, enforcing max depth and stripping forbidden keys.
 * Only strings (and nested plain objects of strings) are preserved.
 * @param {unknown} value
 * @param {number} depth
 * @returns {unknown}
 */
function cloneSafeSubtree(value, depth) {
  if (depth >= MAX_I18N_DEPTH) return undefined;
  if (typeof value === 'string') return value;
  if (!isPlainObject(value)) return undefined;

  const out = Object.create(null);
  let hasEntries = false;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!k || FORBIDDEN_I18N_KEYS.has(k)) continue;
    const cloned = cloneSafeSubtree(value[k], depth + 1);
    if (cloned !== undefined) {
      out[k] = cloned;
      hasEntries = true;
    }
  }
  return hasEntries ? out : undefined;
}

/**
 * Deep-merge a safe cloned subtree into a target null-prototype object.
 * @param {Object} target
 * @param {Object} source
 * @param {number} depth
 */
function mergeSafeInto(target, source, depth) {
  if (!isPlainObject(target) || !isPlainObject(source) || depth >= MAX_I18N_DEPTH) return;
  const keys = Object.keys(source);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!k || FORBIDDEN_I18N_KEYS.has(k)) continue;
    const srcVal = source[k];
    if (typeof srcVal === 'string') {
      target[k] = srcVal;
    } else if (isPlainObject(srcVal)) {
      if (isPlainObject(target[k])) {
        mergeSafeInto(target[k], srcVal, depth + 1);
      } else {
        const cloned = cloneSafeSubtree(srcVal, depth + 1);
        if (cloned !== undefined) {
          target[k] = cloned;
        }
      }
    }
  }
}

/**
 * Resolve a dot-segment path from a dictionary (supporting both nested objects and flat dot-keys).
 * @param {Object} dict
 * @param {string[]} segments
 * @returns {unknown}
 */
function resolveBySegments(dict, segments) {
  if (!isPlainObject(dict) || !segments || segments.length === 0) return undefined;

  // 1. Direct flat key match (e.g. dict['admin.title'])
  const joined = segments.join('.');
  if (hasOwn.call(dict, joined) && dict[joined] !== undefined) {
    return dict[joined];
  }

  // 2. Nested traversal
  let curr = dict;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (FORBIDDEN_I18N_KEYS.has(seg)) return undefined;
    if (!isPlainObject(curr) || !hasOwn.call(curr, seg)) return undefined;
    curr = curr[seg];
  }
  return curr;
}

/**
 * Set a value into a null-prototype tree at the given dot-segments, merging plain objects.
 * @param {Object} root
 * @param {string[]} segments
 * @param {unknown} value
 */
function setBySegments(root, segments, value) {
  if (value === undefined || !segments || segments.length === 0 || segments.length > MAX_I18N_DEPTH) {
    return;
  }
  const cloned = cloneSafeSubtree(value, segments.length - 1);
  if (cloned === undefined) return;

  let curr = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (FORBIDDEN_I18N_KEYS.has(seg)) return;
    if (!isPlainObject(curr[seg])) {
      curr[seg] = Object.create(null);
    }
    curr = curr[seg];
  }

  const last = segments[segments.length - 1];
  if (FORBIDDEN_I18N_KEYS.has(last)) return;

  if (isPlainObject(cloned) && isPlainObject(curr[last])) {
    mergeSafeInto(curr[last], cloned, segments.length);
  } else {
    curr[last] = cloned;
  }
}

/**
 * Collect any flat dot-keys from `dict` that match `prefix` at a strict segment boundary
 * (`k === prefix || k.startsWith(prefix + '.')`).
 * @param {Object} target
 * @param {Object} dict
 * @param {string} prefix
 */
function applyMatchingFlatKeys(target, dict, prefix) {
  if (!isPlainObject(dict)) return;
  const prefixWithDot = prefix + '.';
  const keys = Object.keys(dict);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === prefix || k.startsWith(prefixWithDot)) {
      const segs = parseSafeSegments(k);
      if (segs) {
        setBySegments(target, segs, dict[k]);
      }
    }
  }
}

/**
 * Select a strictly scoped client translation dictionary using a positive dot-segment allowlist.
 * Pre-merges `fallbackTranslations` under `translations` so missing keys fall back cleanly.
 *
 * @param {Object} [translations] - Active locale translations
 * @param {Object} [fallbackTranslations] - Fallback locale translations
 * @param {{ allow?: string[], keys?: string[] }} [options]
 * @returns {Object} Null-prototype dictionary containing only allowed keys
 */
function selectClientTranslations(translations, fallbackTranslations, options = {}) {
  const result = Object.create(null);
  if (!options || typeof options !== 'object') {
    return result;
  }

  // Strictly ignore `allowAll` and any `'*'` wildcard.
  const allowList = Array.isArray(options.allow) ? options.allow : [];
  const keysList = Array.isArray(options.keys) ? options.keys : [];
  if (allowList.length === 0 && keysList.length === 0) {
    return result;
  }

  const dicts = [];
  if (isPlainObject(fallbackTranslations)) dicts.push(fallbackTranslations);
  if (isPlainObject(translations) && translations !== fallbackTranslations) dicts.push(translations);
  if (dicts.length === 0) {
    return result;
  }

  // 1. Prefix / namespace allowlist (`allow: ['common', 'cart.checkout']`)
  for (let i = 0; i < allowList.length; i++) {
    const segs = parseSafeSegments(allowList[i]);
    if (!segs) continue;
    const prefix = segs.join('.');

    for (let d = 0; d < dicts.length; d++) {
      const dict = dicts[d];
      const val = resolveBySegments(dict, segs);
      if (val !== undefined) {
        setBySegments(result, segs, val);
      }
      applyMatchingFlatKeys(result, dict, prefix);
    }
  }

  // 2. Exact key allowlist (`keys: ['nav.home', 'actions.save']`)
  for (let i = 0; i < keysList.length; i++) {
    const segs = parseSafeSegments(keysList[i]);
    if (!segs) continue;

    for (let d = 0; d < dicts.length; d++) {
      const val = resolveBySegments(dicts[d], segs);
      if (val !== undefined) {
        setBySegments(result, segs, val);
      }
    }
  }

  return result;
}

/**
 * Escape JSON safely for embedding inside `<script type="application/json">`.
 * Prevents `</script>` breakout, HTML entity issues, and JS line-separator syntax issues.
 *
 * @param {unknown} payload
 * @returns {string}
 */
function escapeJsonForHtml(payload) {
  return JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Render the `<script type="application/json" id="__webspresso_i18n__">` hydration tag.
 *
 * @param {{ locale?: string, defaultLocale?: string, messages?: Object }} [payload]
 * @returns {string}
 */
function renderClientI18nScript(payload = {}) {
  const locale = typeof payload.locale === 'string' && payload.locale.trim()
    ? payload.locale.trim()
    : 'en';
  const defaultLocale = typeof payload.defaultLocale === 'string' && payload.defaultLocale.trim()
    ? payload.defaultLocale.trim()
    : 'en';
  const messages = isPlainObject(payload.messages) ? payload.messages : Object.create(null);

  const json = escapeJsonForHtml({
    locale,
    defaultLocale,
    messages,
  });

  return `<script type="application/json" id="${CLIENT_I18N_ELEMENT_ID}">${json}</script>`;
}

/**
 * Inject the client i18n hydration script tag into an SSR HTML document unless already present.
 *
 * @param {string} html
 * @param {string} scriptTag
 * @returns {string}
 */
function injectClientI18nIntoHtml(html, scriptTag) {
  if (typeof html !== 'string' || !scriptTag) return html;
  if (html.includes(`id="${CLIENT_I18N_ELEMENT_ID}"`) || html.includes(`id='${CLIENT_I18N_ELEMENT_ID}'`)) {
    return html;
  }
  const headCloseIdx = html.search(/<\/head\s*>/i);
  if (headCloseIdx !== -1) {
    return html.slice(0, headCloseIdx) + scriptTag + '\n' + html.slice(headCloseIdx);
  }
  const bodyCloseIdx = html.search(/<\/body\s*>/i);
  if (bodyCloseIdx !== -1) {
    return html.slice(0, bodyCloseIdx) + scriptTag + '\n' + html.slice(bodyCloseIdx);
  }
  return html + '\n' + scriptTag;
}

module.exports = {
  CLIENT_I18N_ELEMENT_ID,
  FORBIDDEN_I18N_KEYS,
  MAX_I18N_DEPTH,
  BCP47_LOCALE_RE,
  isValidBcp47Locale,
  escapeJsonForHtml,
  selectClientTranslations,
  renderClientI18nScript,
  injectClientI18nIntoHtml,
};
