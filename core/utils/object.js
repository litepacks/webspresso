'use strict';

/**
 * Webspresso - Zero-Dependency Object & Array Utilities
 * Safe property picking, omission, array wrapping, and deep cloning.
 * @module core/utils/object
 */

/**
 * Ensure a value is wrapped in an array.
 * Returns empty array for null or undefined.
 * Returns array as-is if already an array.
 * Wraps any other value in a single-element array.
 *
 * @template T
 * @param {T|T[]|null|undefined} value - Value to ensure as array
 * @returns {T[]}
 * @example
 * ensureArray(null) // -> []
 * ensureArray(undefined) // -> []
 * ensureArray('foo') // -> ['foo']
 * ensureArray(['bar']) // -> ['bar']
 */
function ensureArray(value) {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Pick specific own keys from an object.
 * Ignores inherited prototype properties and blocks prototype pollution keys.
 *
 * @param {Record<string, any>|null|undefined} obj - Source object
 * @param {string[]|string} keys - Keys to pick
 * @returns {Record<string, any>} Object with picked keys
 */
function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') {
    return {};
  }
  const result = {};
  const keyList = Array.isArray(keys) ? keys : [keys];
  for (const key of keyList) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      result[key] = obj[key];
    }
  }
  return result;
}

/**
 * Omit specific keys from an object.
 * Only copies own enumerable properties and blocks prototype pollution keys.
 *
 * @param {Record<string, any>|null|undefined} obj - Source object
 * @param {string[]|string} keys - Keys to omit
 * @returns {Record<string, any>} Object without omitted keys
 */
function omit(obj, keys) {
  if (!obj || typeof obj !== 'object') {
    return {};
  }
  const result = {};
  const omitSet = new Set(Array.isArray(keys) ? keys : [keys]);
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    if (!omitSet.has(key)) {
      result[key] = obj[key];
    }
  }
  return result;
}

/**
 * Deep clone an object, array, or Date instance safely.
 * Guards against circular references via WeakMap and strips prototype pollution keys
 * (__proto__, constructor, prototype).
 *
 * @template T
 * @param {T} obj - Target object to clone
 * @param {WeakMap<object, any>} [seen] - Internal cycle guard map
 * @returns {T} Cloned copy
 */
function deepClone(obj, seen = new WeakMap()) {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  if (obj instanceof Date) {
    return new Date(obj.getTime());
  }
  if (seen.has(obj)) {
    return seen.get(obj);
  }
  if (Array.isArray(obj)) {
    const arr = [];
    seen.set(obj, arr);
    for (let i = 0; i < obj.length; i++) {
      arr[i] = deepClone(obj[i], seen);
    }
    return arr;
  }
  const cloned = {};
  seen.set(obj, cloned);
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    cloned[key] = deepClone(obj[key], seen);
  }
  return cloned;
}

module.exports = {
  ensureArray,
  pick,
  omit,
  deepClone,
};
