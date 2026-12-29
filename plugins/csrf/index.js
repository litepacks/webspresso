/**
 * CSRF protection plugin — session/cookie double-submit CSRF validation + Nunjucks helpers
 * @module plugins/csrf
 */

const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const cookieParser = require('cookie-parser');
const nunjucks = require('nunjucks');

// Storage to pass the active request to Nunjucks template helpers in a thread-safe manner
const csrfStorage = new AsyncLocalStorage();

const NOOP = () => {};
const EMPTY_OBJECT = Object.freeze({});
const ignoreRegexCache = new Map();

const { safeCompare, randomToken } = require('../../core/utils/crypto');
const { globToRegExp } = require('../../core/utils/regex');
const { getContext } = require('../../core/context/request');

/**
 * Check if the request path matches any ignore patterns
 * @param {import('express').Request} req
 * @param {Array<string|RegExp|Function>} ignorePaths
 * @returns {boolean}
 */
function isIgnored(req, ignorePaths) {
  if (!ignorePaths || !Array.isArray(ignorePaths)) return false;
  const rawPath = (req.path || '').replace(/\/+/g, '/');
  const normPath = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;

  for (const pattern of ignorePaths) {
    if (typeof pattern === 'string') {
      if (pattern.includes('*')) {
        let regex = ignoreRegexCache.get(pattern);
        if (regex === undefined) {
          regex = globToRegExp(pattern, { separator: '/' });
          if (ignoreRegexCache.size < 500) {
            ignoreRegexCache.set(pattern, regex);
          }
        }
        if (regex.test(rawPath) || regex.test(normPath)) return true;
      } else {
        // Segment-boundary prefix matching (e.g. '/api/webhook' matches '/api/webhook/stripe' but NOT '/api/webhook-admin')
        const normPattern = pattern.replace(/\/+/g, '/').replace(/\/+$/, '') || '/';
        if (normPath === normPattern || normPath.startsWith(normPattern === '/' ? '/' : `${normPattern}/`)) {
          return true;
        }
      }
    } else if (pattern instanceof RegExp) {
      if (pattern.test(rawPath)) return true;
    } else if (typeof pattern === 'function') {
      if (pattern(req)) return true;
    }
  }
  return false;
}

/**
 * Nunjucks Helper: Get raw CSRF token
 * @returns {string}
 */
function csrfToken() {
  const req = csrfStorage.getStore() || getContext()?.req;
  if (req && typeof req.csrfToken === 'function') {
    return req.csrfToken();
  }
  return '';
}

const VALID_CSRF_TOKEN_RE = /^[A-Za-z0-9._-]{8,128}$/;

function escapeHtmlAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Nunjucks Helper: Get hidden input HTML element with CSRF token
 * @returns {nunjucks.runtime.SafeString}
 */
function csrfInput() {
  const token = csrfToken();
  if (!token) return '';
  return new nunjucks.runtime.SafeString(
    `<input type="hidden" name="_csrf" value="${escapeHtmlAttr(token)}">`
  );
}

/**
 * CSRF Plugin
 * @param {Object} [options]
 * @param {boolean|Object} [options.cookie=false] - Cookie options. If true or object, cookie-based storage is used.
 * @param {string} [options.cookie.key='_csrf'] - Cookie name.
 * @param {boolean} [options.cookie.signed=false] - Whether to sign the cookie.
 * @param {string} [options.cookie.path='/'] - Cookie path.
 * @param {boolean} [options.cookie.httpOnly=true] - Cookie httpOnly flag.
 * @param {boolean} [options.cookie.secure] - Cookie secure flag.
 * @param {'lax'|'strict'|'none'} [options.cookie.sameSite='lax'] - Cookie SameSite policy.
 * @param {number} [options.cookie.maxAge] - Cookie maxAge.
 * @param {string} [options.sessionKey='csrfToken'] - Session key name.
 * @param {string[]} [options.methods=['POST', 'PUT', 'DELETE', 'PATCH']] - Methods to protect.
 * @param {Array<string|RegExp|Function>} [options.ignorePaths=[]] - Routes to skip verification.
 * @param {boolean} [options.global=false] - Mount CSRF middleware globally on all routes.
 * @param {string} [options.errorMessage='Invalid or missing CSRF token'] - Error message on failure.
 * @param {number} [options.errorStatus=403] - HTTP status code on failure.
 */
function csrfPlugin(options = {}) {
  const {
    cookie = false,
    sessionKey = 'csrfToken',
    methods = ['POST', 'PUT', 'DELETE', 'PATCH'],
    ignorePaths = [],
    global: applyGlobal = false,
    errorMessage = 'Invalid or missing CSRF token',
    errorStatus = 403,
  } = options;

  // Resolve cookie vs session mode
  const cookieEnabled = options.mode === 'cookie' ? true : (options.mode === 'session' ? false : !!cookie);
  const cookieOpts = typeof cookie === 'object' ? cookie : {};
  const cookieKey = cookieOpts.key || '_csrf';
  const cookieOptions = {
    httpOnly: cookieOpts.httpOnly !== undefined ? cookieOpts.httpOnly : true,
    path: cookieOpts.path || '/',
    secure: cookieOpts.secure !== undefined ? cookieOpts.secure : (process.env.NODE_ENV === 'production'),
    sameSite: cookieOpts.sameSite || 'lax',
    signed: !!cookieOpts.signed,
  };
  if (cookieOpts.maxAge !== undefined) {
    cookieOptions.maxAge = cookieOpts.maxAge;
  }

  const cookieSecret = cookieOptions.signed ? (cookieOpts.secret || options.secret || process.env.SESSION_SECRET) : undefined;
  const parseCookies = cookieParser(cookieSecret);

  /**
   * Internal middleware creator
   * @param {Object} [overrideOpts]
   */
  function createMiddleware(overrideOpts = EMPTY_OBJECT) {
    const activeMethods = overrideOpts.methods || methods;
    const activeMethodSet = new Set(activeMethods);
    const activeIgnorePaths = overrideOpts.ignorePaths || ignorePaths;

    return (req, res, next) => {
      // Determine if cookie or session storage should be used
      const useCookie = cookieEnabled || !req.session;

      // Initialize cookie parser dynamically if needed (including when signed cookies require req.secret)
      if (useCookie && (!req.cookies || (cookieOptions.signed && (!req.signedCookies || !req.secret)))) {
        parseCookies(req, res, NOOP);
      }

      // 1. Retrieve or generate secret token
      let csrfTokenValue;
      if (useCookie) {
        const rawCookieToken = cookieOptions.signed ? req.signedCookies?.[cookieKey] : req.cookies?.[cookieKey];
        csrfTokenValue = (typeof rawCookieToken === 'string' && VALID_CSRF_TOKEN_RE.test(rawCookieToken))
          ? rawCookieToken
          : null;
        if (!csrfTokenValue) {
          csrfTokenValue = randomToken(32, 'hex');
          const isHttps = req.secure || req.headers?.['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production' || process.env.COOKIE_SECURE === 'true';
          const effectiveCookieOptions = {
            httpOnly: true,
            sameSite: 'lax',
            ...cookieOptions,
            secure: cookieOpts.secure !== undefined ? cookieOpts.secure : isHttps,
          };
          res.cookie(cookieKey, csrfTokenValue, effectiveCookieOptions);
        }
      } else {
        // Session based
        if (!req.session[sessionKey]) {
          req.session[sessionKey] = randomToken(32, 'hex');
        }
        csrfTokenValue = req.session[sessionKey];
      }

      // Define standard req.csrfToken()
      req.csrfToken = () => csrfTokenValue;

      // 2. Perform CSRF verification for mutating HTTP methods
      const method = req.method ? req.method.toUpperCase() : 'GET';
      if (activeMethodSet.has(method) && !isIgnored(req, activeIgnorePaths)) {
        const body = req.body && typeof req.body === 'object' ? req.body : EMPTY_OBJECT;
        const query = req.query && typeof req.query === 'object' ? req.query : EMPTY_OBJECT;
        const rawSubmitted = (
          body._csrf ||
          query._csrf ||
          req.headers['x-csrf-token'] ||
          req.headers['xsrf-token'] ||
          req.headers['x-xsrf-token']
        );
        const submitted = typeof rawSubmitted === 'string' ? rawSubmitted : null;

        if (!submitted || !safeCompare(submitted, csrfTokenValue)) {
          res.status(errorStatus);
          if (typeof req.accepts === 'function' && req.accepts('html') && !req.path.startsWith('/api')) {
            return res.send(`<h1>${errorStatus} Forbidden</h1><p>${errorMessage}</p>`);
          } else {
            return res.json({ error: errorMessage });
          }
        }
      }

      // 3. Skip nested AsyncLocalStorage.run() when Webspresso's requestContextStorage already tracks this req
      const ambientCtx = getContext();
      if (ambientCtx && ambientCtx.req === req) {
        return next();
      }
      csrfStorage.run(req, () => {
        next();
      });
    };
  }

  return {
    name: 'csrf',
    version: '1.0.0',
    description: 'CSRF protection plugin for Webspresso with cookie/session storage and template helpers',

    api: {
      createMiddleware,
    },

    register(ctx) {
      // Register named route middleware
      ctx.middlewares.csrf = (routeOpts = {}) => createMiddleware(routeOpts);

      // Register template helpers
      ctx.addHelper('csrfToken', csrfToken);
      ctx.addHelper('csrfInput', csrfInput);

      // If global validation is enabled, mount the middleware globally
      const target = ctx.http || ctx.app;
      if (applyGlobal && target && typeof target.use === 'function') {
        target.use(createMiddleware());
      }
    },
  };
}

module.exports = csrfPlugin;
module.exports.csrfPlugin = csrfPlugin;
module.exports.safeCompare = safeCompare;
csrfPlugin.safeCompare = safeCompare;
