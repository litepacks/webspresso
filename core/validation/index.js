/**
 * Webspresso Unified Validation Core
 * Centralized Zod extensions, prototype pollution defense, and schema utilities
 * @module core/validation
 */

const { extendZ, generateNanoid, zodNanoid } = require('../orm/utils/nanoid');

let _zExtended = null;
function getZ() {
  if (_zExtended) return _zExtended;
  const z = require('zod');
  const zExtended = extendZ(z);

  // Ensure asynchronous refinements and superRefinements never leak dangling unhandled rejections
  // if evaluated during a synchronous parse attempt before falling back to async parsing.
  if (z.ZodType && z.ZodType.prototype && typeof z.ZodType.prototype._refinement === 'function' && !z.ZodType.prototype._refinement.__webspresso_wrapped) {
    const origRefinement = z.ZodType.prototype._refinement;
    const wrappedRefinement = function (refinement) {
      const wrapped = (val, ctx) => {
        const res = refinement(val, ctx);
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
        return res;
      };
      return origRefinement.call(this, wrapped);
    };
    wrappedRefinement.__webspresso_wrapped = true;
    z.ZodType.prototype._refinement = wrappedRefinement;
  } else if (z.ZodType && z.ZodType.prototype && typeof z.ZodType.prototype.refine === 'function' && !z.ZodType.prototype.refine.__webspresso_wrapped) {
    const origRefine = z.ZodType.prototype.refine;
    const wrappedRefine = function (check, params) {
      const wrappedCheck = typeof check === 'function'
        ? (val) => {
            const res = check(val);
            if (res && typeof res.catch === 'function') {
              res.catch(() => {});
            }
            return res;
          }
        : check;
      return origRefine.call(this, wrappedCheck, params);
    };
    wrappedRefine.__webspresso_wrapped = true;
    z.ZodType.prototype.refine = wrappedRefine;
  }

  if (z.ZodError && z.ZodError.prototype && !Object.getOwnPropertyDescriptor(z.ZodError.prototype, 'errors')) {
    Object.defineProperty(z.ZodError.prototype, 'errors', {
      get() {
        return this.issues;
      },
      configurable: true,
    });
  }

  _zExtended = zExtended;
  return _zExtended;
}

const MAX_DEPTH = 64;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Check if an object contains dangerous prototype pollution keys.
 * Guarded by MAX_DEPTH and WeakSet cycle detection to prevent stack overflow.
 * @param {*} obj
 * @param {number} [depth=0]
 * @param {WeakSet<object>} [seen]
 * @returns {boolean}
 */
function hasDangerousKeys(obj, depth = 0, seen = null) {
  if (obj === null || typeof obj !== 'object') {
    return false;
  }
  if (depth >= MAX_DEPTH) {
    return false;
  }
  if (seen !== null) {
    if (seen.has(obj)) {
      return false;
    }
    seen.add(obj);
  }

  if (Array.isArray(obj)) {
    const len = obj.length;
    for (let i = 0; i < len; i++) {
      const item = obj[i];
      if (item !== null && typeof item === 'object') {
        if (seen === null) {
          seen = new WeakSet();
          seen.add(obj);
        }
        if (hasDangerousKeys(item, depth + 1, seen)) return true;
      }
    }
    return false;
  }
  for (const key in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return true;
    }
    const val = obj[key];
    if (val !== null && typeof val === 'object') {
      if (seen === null) {
        seen = new WeakSet();
        seen.add(obj);
      }
      if (hasDangerousKeys(val, depth + 1, seen)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Internal recursive sanitizer with depth cap and cycle tracking.
 * @param {*} input
 * @param {number} depth
 * @param {WeakMap<object, *>} seen
 * @returns {*}
 */
function _sanitizeRecursive(input, depth, seen) {
  if (input === null || typeof input !== 'object') {
    return input;
  }
  if (input instanceof Date || input instanceof RegExp || Buffer.isBuffer(input)) {
    return input;
  }
  if (depth >= MAX_DEPTH) {
    return Array.isArray(input) ? [] : {};
  }
  if (seen.has(input)) {
    return seen.get(input);
  }
  if (Array.isArray(input)) {
    const cleanArr = new Array(input.length);
    seen.set(input, cleanArr);
    for (let i = 0; i < input.length; i++) {
      cleanArr[i] = _sanitizeRecursive(input[i], depth + 1, seen);
    }
    return cleanArr;
  }
  const clean = {};
  seen.set(input, clean);
  for (const key of Object.keys(input)) {
    if (DANGEROUS_KEYS.has(key)) {
      continue;
    }
    clean[key] = _sanitizeRecursive(input[key], depth + 1, seen);
  }
  return clean;
}

/**
 * Sanitize input payload against prototype pollution.
 * Guarded by MAX_DEPTH and cycle detection so deeply nested or circular payloads cannot stack-overflow.
 * @param {*} input
 * @returns {*} Sanitized input
 */
function sanitizeInput(input) {
  if (input === null || typeof input !== 'object') {
    return input;
  }
  // Fast flat-object scan: avoids hasDangerousKeys() call on common flat request payloads
  if (!Array.isArray(input)) {
    let seen = null;
    for (const key in input) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return _sanitizeRecursive(input, 0, new WeakMap());
      }
      const val = input[key];
      if (val !== null && typeof val === 'object') {
        if (seen === null) {
          seen = new WeakSet();
          seen.add(input);
        }
        if (hasDangerousKeys(val, 1, seen)) {
          return _sanitizeRecursive(input, 0, new WeakMap());
        }
      }
    }
    return input;
  }
  if (!hasDangerousKeys(input)) {
    return input;
  }
  return _sanitizeRecursive(input, 0, new WeakMap());
}

const validation = {
  get z() {
    return getZ();
  },
  extendZ,
  generateNanoid,
  zodNanoid,
  MAX_DEPTH,
  hasDangerousKeys,
  sanitizeInput,
};

module.exports = validation;

const compiler = require('./compiler');
const apply = require('./apply');
const cache = require('./cache');

Object.assign(validation, {
  // Schema compiler & cache
  compileSchema: compiler.compileSchema,
  invalidateSchema: compiler.invalidateSchema,
  clearAllSchemas: compiler.clearAllSchemas,
  applySchema: apply.applySchema,
  translateValidationIssues: apply.translateValidationIssues,
  schemaCache: cache,

  compiler,
  apply,
  cache,
});

