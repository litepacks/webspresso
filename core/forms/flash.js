/**
 * Webspresso - Flash Messages & Old Input Manager (AdonisJS & Django-inspired)
 * Provides session-backed or cookie-backed one-time flash storage across redirects
 * @module core/forms/flash
 */

const { isSensitiveKey } = require('../logger/formatters');

const FLASH_SESSION_KEY = '__ws_flash';
const FLASH_COOKIE_NAME = '__ws_flash';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SANITIZE_DEPTH = 20;
const MAX_FLASH_COOKIE_BYTES = 3584; // 3.5 KB budget (leaves margin under browser 4 KB limit)

/**
 * Recursively strip prototype-pollution keys (__proto__, constructor, prototype)
 * from parsed flash payloads, with optional sensitive-key stripping and cycle protection.
 * @param {any} value
 * @param {number} [depth=0]
 * @param {boolean} [stripSensitive=false]
 * @param {WeakSet<object>} [visited=new WeakSet()]
 * @returns {any}
 */
function sanitizeFlashValue(value, depth = 0, stripSensitive = false, visited = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return null;
  }
  if (visited.has(value)) {
    return null;
  }
  visited.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeFlashValue(item, depth + 1, stripSensitive, visited));
    }
    const clean = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (stripSensitive && isSensitiveKey(key)) continue;
      clean[key] = sanitizeFlashValue(value[key], depth + 1, stripSensitive, visited);
    }
    return clean;
  } finally {
    visited.delete(value);
  }
}

/**
 * Format and normalize errors into a standard `{ fieldName: string[] }` shape
 * using a null-prototype object (`Object.create(null)`) to prevent prototype
 * property collisions/crashes on keys like `constructor`, `toString`, `__proto__`.
 * Supports ZodError, plain object, array, or string error.
 * @param {any} errors
 * @returns {Record<string, string[]>}
 */
function normalizeErrors(errors) {
  const result = Object.create(null);
  if (!errors) return result;

  // 1. ZodError with issues
  if (errors.issues && Array.isArray(errors.issues)) {
    for (const issue of errors.issues) {
      const field = issue.path && issue.path.length > 0 ? issue.path.join('.') : '_form';
      if (!result[field]) result[field] = [];
      result[field].push(issue.message || 'Invalid value');
    }
    return result;
  }

  if (typeof errors.flatten === 'function') {
    const flat = errors.flatten();
    if (flat && flat.fieldErrors && typeof flat.fieldErrors === 'object') {
      for (const [key, val] of Object.entries(flat.fieldErrors)) {
        if (Array.isArray(val)) {
          result[key] = val.map((v) => (typeof v === 'string' ? v : (v && v.message) || String(v)));
        }
      }
    }
    if (flat && Array.isArray(flat.formErrors) && flat.formErrors.length > 0) {
      result._form = flat.formErrors.map((v) => (typeof v === 'string' ? v : String(v)));
    }
    return result;
  }

  // 2. Simple string error
  if (typeof errors === 'string') {
    result._form = [errors];
    return result;
  }

  // 3. Array of strings or objects
  if (Array.isArray(errors)) {
    result._form = errors.map((e) => (typeof e === 'string' ? e : (e && e.message) || String(e)));
    return result;
  }

  // 4. Plain object `{ field: string | string[] }`
  if (typeof errors === 'object') {
    for (const [key, val] of Object.entries(errors)) {
      if (Array.isArray(val)) {
        result[key] = val.map((v) => (typeof v === 'string' ? v : (v && v.message) || String(v)));
      } else if (typeof val === 'string') {
        result[key] = [val];
      } else if (val && typeof val === 'object' && val.message) {
        result[key] = [String(val.message)];
      } else if (val !== null && val !== undefined) {
        result[key] = [String(val)];
      }
    }
    return result;
  }

  result._form = [String(errors)];
  return result;
}

/**
 * Truncate string leaves in a payload to a maximum length (helper for cookie budget enforcement)
 * @param {any} value
 * @param {number} maxStrLen
 * @param {number} [depth=0]
 * @returns {any}
 */
function truncateStrings(value, maxStrLen, depth = 0) {
  if (depth >= MAX_SANITIZE_DEPTH) return null;
  if (typeof value === 'string') {
    return value.length > maxStrLen ? value.slice(0, maxStrLen) : value;
  }
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 10).map((item) => truncateStrings(item, maxStrLen, depth + 1));
  }
  const out = {};
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    out[k] = truncateStrings(value[k], maxStrLen, depth + 1);
  }
  return out;
}

/**
 * Encode flash data for cookie transport (base64url JSON), enforcing the 3.5 KB cookie budget.
 * @param {Object} data
 * @param {number} [maxBytes=MAX_FLASH_COOKIE_BYTES]
 * @returns {string}
 */
function encodeFlashCookie(data, maxBytes = MAX_FLASH_COOKIE_BYTES) {
  const encode = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  try {
    const encoded = encode(data);
    if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) {
      return encoded;
    }

    // Step 1: Drop old input first (preserve errors and flash messages)
    if (data && typeof data === 'object' && 'old' in data) {
      const withoutOld = {};
      for (const key of Object.keys(data)) {
        if (key !== 'old') withoutOld[key] = data[key];
      }
      const encNoOld = encode(withoutOld);
      if (Buffer.byteLength(encNoOld, 'utf8') <= maxBytes) {
        return encNoOld;
      }
      data = withoutOld;
    }

    // Step 2: Progressively truncate long strings
    for (const limit of [256, 128, 64]) {
      const trimmed = truncateStrings(data, limit);
      const encTrimmed = encode(trimmed);
      if (Buffer.byteLength(encTrimmed, 'utf8') <= maxBytes) {
        return encTrimmed;
      }
    }

    // Step 3: Keep only keys that fit within budget
    if (data && typeof data === 'object') {
      const subset = {};
      for (const key of Object.keys(data)) {
        const candidate = { ...subset, [key]: truncateStrings(data[key], 64) };
        if (Buffer.byteLength(encode(candidate), 'utf8') <= maxBytes) {
          subset[key] = candidate[key];
        }
      }
      const encSubset = encode(subset);
      if (Buffer.byteLength(encSubset, 'utf8') <= maxBytes) {
        return encSubset;
      }
    }

    return encode({});
  } catch {
    return '';
  }
}

/**
 * Decode flash data from cookie (sanitized against prototype pollution)
 * @param {string} raw
 * @returns {Object|null}
 */
function decodeFlashCookie(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const json = Buffer.from(raw, 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return sanitizeFlashValue(parsed);
  } catch {
    return null;
  }
}

/**
 * Flash and Old Input Express Middleware
 * @param {Object} [options={}]
 * @param {string} [options.cookieName]
 * @param {boolean} [options.signed]
 * @param {string|string[]} [options.secret]
 * @returns {import('express').RequestHandler}
 */
function createFlashMiddleware(options = {}) {
  const cookieName = options.cookieName || FLASH_COOKIE_NAME;

  // Helpers are created once per middleware and read per-request state from req.__flash /
  // req.__outgoingFlash (`this` is the req or res they are called on), instead of allocating
  // six closures on every request.

  function saveOutgoingFlash(req, res) {
    const outgoingFlash = req.__outgoingFlash;
    if (req.session) {
      req.session[FLASH_SESSION_KEY] = outgoingFlash;
    } else {
      // Remove any previously set cookie with the same name from response headers
      const existing = res.getHeader('Set-Cookie');
      if (existing) {
        const arr = Array.isArray(existing) ? existing : [existing];
        const filtered = arr.filter((c) => !c.startsWith(`${cookieName}=`));
        if (filtered.length > 0) {
          res.setHeader('Set-Cookie', filtered);
        } else {
          res.removeHeader('Set-Cookie');
        }
      }
      const encoded = encodeFlashCookie(outgoingFlash);
      const shouldSign = options.signed !== undefined
        ? Boolean(options.signed)
        : Boolean(req.secret || options.secret);
      const isSecure = options.secure !== undefined
        ? Boolean(options.secure)
        : Boolean(req.secure || process.env.NODE_ENV === 'production');
      const cookieOpts = {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: isSecure,
        maxAge: 300000, // 5 minutes
      };
      if (shouldSign && (req.secret || options.secret)) {
        cookieOpts.signed = true;
      }
      res.cookie(cookieName, encoded, cookieOpts);
    }
  }

  /**
   * Set or get a flash message
   * @this {import('express').Request}
   * @param {string} [key]
   * @param {any} [value]
   * @returns {any}
   */
  const EMPTY_FLASH = Object.freeze(Object.create(null));

  function flash(key, value) {
    if (arguments.length === 0) {
      return this.__flash;
    }
    if (arguments.length === 1) {
      return this.__flash[key];
    }
    if (!this.__outgoingFlash) this.__outgoingFlash = {};
    this.__outgoingFlash[key] = value;
    saveOutgoingFlash(this, this.res);
    return value;
  }

  /**
   * Get old input value from previous request
   * @this {import('express').Request}
   * @param {string} [name]
   * @param {any} [defaultValue=null]
   * @returns {any}
   */
  function old(name, defaultValue = null) {
    const oldInputs = this.__flash.old || {};
    if (!name) return oldInputs;
    return oldInputs[name] !== undefined ? oldInputs[name] : defaultValue;
  }

  /**
   * Flash current request body / input for the next request
   * @this {import('express').Response}
   * @param {Object} [customInput]
   * @returns {import('express').Response}
   */
  function withInput(customInput) {
    const req = this.req;
    const input = customInput || req.body || {};
    // Exclude sensitive fields (separator-insensitive) and prototype-pollution keys recursively
    const sanitized = sanitizeFlashValue(
      typeof input === 'object' && input !== null ? input : {},
      0,
      true
    );

    if (!req.__outgoingFlash) req.__outgoingFlash = {};
    req.__outgoingFlash.old = sanitized;
    saveOutgoingFlash(req, this);
    return this;
  }

  /**
   * Flash validation errors for the next request
   * @this {import('express').Response}
   * @param {any} errors - ZodError, object, array, or string
   * @returns {import('express').Response}
   */
  function withErrors(errors) {
    if (!this.req.__outgoingFlash) this.req.__outgoingFlash = {};
    this.req.__outgoingFlash.errors = normalizeErrors(errors);
    saveOutgoingFlash(this.req, this);
    return this;
  }

  /**
   * Flash a key-value message for the next request
   * @this {import('express').Response}
   * @param {string} key - e.g. 'success', 'warning', 'info'
   * @param {any} message
   * @returns {import('express').Response}
   */
  function withFlash(key, message) {
    if (!this.req.__outgoingFlash) this.req.__outgoingFlash = {};
    this.req.__outgoingFlash[key] = message;
    saveOutgoingFlash(this.req, this);
    return this;
  }

  function attachToPrototypes(app) {
    if (!app) return false;
    if (app.request) {
      app.request.__flash = EMPTY_FLASH;
      app.request.__outgoingFlash = null;
      app.request.flash = flash;
      app.request.old = old;
    }
    if (app.response) {
      app.response.withInput = withInput;
      app.response.withErrors = withErrors;
      app.response.withFlash = withFlash;
    }
    return Boolean(app.request && app.response);
  }

  let protoInstalled = false;

  function flashMiddleware(req, res, next) {
    if (options.secret && !req.secret) {
      req.secret = options.secret;
    }

    // Fast-path: most requests (APIs, probes, static/initial page loads) carry no flash state
    const hasSessionFlash = Boolean(!req._wsLazySession && req.session && req.session[FLASH_SESSION_KEY]);
    const hasSignedCookie = Boolean(req.signedCookies && cookieName in req.signedCookies);
    const hasPlainCookie = Boolean(req.cookies && req.cookies[cookieName]);

    if (!hasSessionFlash && !hasSignedCookie && !hasPlainCookie) {
      if (!protoInstalled || req.flash !== flash) {
        req.__flash = EMPTY_FLASH;
        req.__outgoingFlash = null;
        if (!res.req) res.req = req;
        if (!req.res) req.res = res;
        req.flash = flash;
        req.old = old;
        res.withInput = withInput;
        res.withErrors = withErrors;
        res.withFlash = withFlash;
      }
      return next();
    }

    let incomingFlash = EMPTY_FLASH;

    if (hasSessionFlash) {
      incomingFlash = sanitizeFlashValue(req.session[FLASH_SESSION_KEY]) || EMPTY_FLASH;
      // Delete from session for next request (consume)
      delete req.session[FLASH_SESSION_KEY];
    } else if (hasSignedCookie || hasPlainCookie) {
      const shouldSign = options.signed !== undefined
        ? Boolean(options.signed)
        : Boolean(req.secret || options.secret);

      const isSecure = options.secure !== undefined
        ? Boolean(options.secure)
        : Boolean(req.secure || process.env.NODE_ENV === 'production');
      const clearOpts = {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: isSecure,
      };

      if (hasSignedCookie) {
        const signedVal = req.signedCookies[cookieName];
        incomingFlash = (signedVal && typeof signedVal === 'string') ? (decodeFlashCookie(signedVal) || EMPTY_FLASH) : EMPTY_FLASH;
        res.clearCookie(cookieName, clearOpts);
      } else if (!shouldSign && hasPlainCookie) {
        incomingFlash = decodeFlashCookie(req.cookies[cookieName]) || EMPTY_FLASH;
        res.clearCookie(cookieName, clearOpts);
      }
    }

    // Attach to request context for Nunjucks helpers; outgoing state is lazily allocated on write
    req.__flash = incomingFlash;
    req.__outgoingFlash = null;
    if (!res.req) res.req = req;
    if (!req.res) req.res = res;

    if (!protoInstalled || req.flash !== flash) {
      req.flash = flash;
      req.old = old;
      res.withInput = withInput;
      res.withErrors = withErrors;
      res.withFlash = withFlash;
    }

    next();
  }

  flashMiddleware.installOnApp = (app) => {
    protoInstalled = attachToPrototypes(app);
    return flashMiddleware;
  };

  return flashMiddleware;
}

module.exports = {
  createFlashMiddleware,
  normalizeErrors,
  encodeFlashCookie,
  decodeFlashCookie,
  sanitizeFlashValue,
  FLASH_SESSION_KEY,
  FLASH_COOKIE_NAME,
  MAX_FLASH_COOKIE_BYTES,
};
