'use strict';

/**
 * Webspresso Payload Limits Middleware
 * Zero-dependency body size enforcement, DoS protection, and raw body capture.
 *
 * @module core/limits/middleware
 */

let _express = null;
function getExpress() {
  if (!_express) {
    _express = require('express');
  }
  return _express;
}
const { normalizeLimits } = require('./normalize');

const MAX_PATH_REGEX_CACHE = 500;
const _paramPathRegexCache = new Map();

/**
 * Escapes RegExp metacharacters in a literal path segment.
 * @param {string} segment
 * @returns {string}
 */
function escapeRegExpSegment(segment) {
  return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compiles and caches an Express-style parameterized path pattern (e.g. /api/users/:id/upload)
 * with regex metacharacters safely escaped.
 *
 * @param {string} pattern
 * @returns {RegExp|null}
 */
function compileParamPathRegex(pattern) {
  if (_paramPathRegexCache.has(pattern)) {
    return _paramPathRegexCache.get(pattern);
  }

  const segments = pattern.split('/').map((seg) => {
    if (seg.startsWith(':') && seg.length > 1) {
      return '[^/]+';
    }
    return escapeRegExpSegment(seg);
  });

  let compiled = null;
  try {
    compiled = new RegExp(`^${segments.join('/')}$`);
  } catch {
    compiled = null;
  }

  if (_paramPathRegexCache.size >= MAX_PATH_REGEX_CACHE) {
    const oldestKey = _paramPathRegexCache.keys().next().value;
    _paramPathRegexCache.delete(oldestKey);
  }
  _paramPathRegexCache.set(pattern, compiled);
  return compiled;
}

/**
 * Checks if a given URL pathname matches a path pattern (string, glob wildcard, or RegExp).
 *
 * @param {string|RegExp|Function} pattern
 * @param {string} pathname
 * @returns {boolean}
 */
function matchesPath(pattern, pathname) {
  if (!pathname || !pattern) return false;

  if (typeof pattern === 'function') {
    try {
      return Boolean(pattern(pathname));
    } catch {
      return false;
    }
  }

  if (pattern instanceof RegExp) {
    return pattern.test(pathname);
  }

  if (typeof pattern !== 'string') return false;

  // Exact match
  if (pattern === pathname) return true;

  // Wildcard match (e.g. /api/webhooks/* or /api/webhooks/**)
  if (pattern.endsWith('/**')) {
    const base = pattern.slice(0, -3);
    return pathname === base || pathname.startsWith(base.endsWith('/') ? base : `${base}/`);
  }
  if (pattern.endsWith('/*')) {
    const base = pattern.slice(0, -2);
    return pathname === base || pathname.startsWith(base.endsWith('/') ? base : `${base}/`);
  }

  // Parameterized express pattern: /api/users/:id/upload
  if (pattern.includes(':')) {
    const regex = compileParamPathRegex(pattern);
    return regex ? regex.test(pathname) : false;
  }

  return false;
}

/**
 * Determines whether body parsing should be skipped for the incoming request.
 *
 * @param {import('express').Request} req
 * @param {Array<string|RegExp|Function>} excludeList
 * @returns {boolean}
 */
function shouldSkipBodyParser(req, excludeList) {
  if (!Array.isArray(excludeList) || excludeList.length === 0) {
    return false;
  }
  const currentPath = req.path || '';
  const originalUrl = req.originalUrl ? req.originalUrl.split('?')[0] : '';

  return excludeList.some(
    (pattern) => matchesPath(pattern, currentPath) || matchesPath(pattern, originalUrl)
  );
}

/**
 * Determines whether raw body buffer should be captured into `req.rawBody`.
 *
 * @param {import('express').Request} req
 * @param {boolean|Array<string|RegExp>|Function} captureSetting
 * @returns {boolean}
 */
function shouldCaptureRawBody(req, captureSetting) {
  if (!captureSetting) return false;
  if (captureSetting === true) return true;

  if (typeof captureSetting === 'function') {
    try {
      return Boolean(captureSetting(req));
    } catch {
      return false;
    }
  }

  if (Array.isArray(captureSetting)) {
    const currentPath = req.path || '';
    const originalUrl = req.originalUrl ? req.originalUrl.split('?')[0] : '';
    return captureSetting.some(
      (pattern) => matchesPath(pattern, currentPath) || matchesPath(pattern, originalUrl)
    );
  }

  return false;
}

/**
 * Creates route-level limits middleware executing custom body parsers.
 *
 * @param {Object} [routeOptions]
 * @returns {import('express').RequestHandler}
 */
function createLimitsMiddleware(routeOptions = {}) {
  const express = getExpress();
  const limits = normalizeLimits(routeOptions);
  const parsers = [];

  function makeVerify(userVerify) {
    return (req, res, buf, encoding) => {
      if (typeof userVerify === 'function') {
        userVerify(req, res, buf, encoding);
      }
      if (shouldCaptureRawBody(req, limits.captureRawBody)) {
        req.rawBody = buf;
      }
    };
  }

  if (limits.json.enabled) {
    parsers.push(
      express.json({
        ...limits.json.options,
        limit: limits.json.limit,
        strict: limits.json.strict,
        verify: makeVerify(limits.json.verify),
      })
    );
  }

  if (limits.urlencoded.enabled) {
    parsers.push(
      express.urlencoded({
        ...limits.urlencoded.options,
        limit: limits.urlencoded.limit,
        extended: limits.urlencoded.extended,
        parameterLimit: limits.urlencoded.parameterLimit,
        verify: makeVerify(limits.urlencoded.verify),
      })
    );
  }

  if (limits.raw.enabled) {
    parsers.push(
      express.raw({
        ...limits.raw.options,
        limit: limits.raw.limit,
        type: limits.raw.type,
        verify: makeVerify(limits.raw.verify),
      })
    );
  }

  if (limits.text.enabled) {
    parsers.push(
      express.text({
        ...limits.text.options,
        limit: limits.text.limit,
        type: limits.text.type,
        verify: makeVerify(limits.text.verify),
      })
    );
  }

  return function routeLimitsMiddleware(req, res, next) {
    if (shouldSkipBodyParser(req, limits.exclude)) {
      return next();
    }

    let idx = 0;
    function runNextParser(err) {
      if (err) return next(err);
      if (idx >= parsers.length) return next();
      const parser = parsers[idx++];
      parser(req, res, runNextParser);
    }

    runNextParser();
  };
}

/**
 * Mounts payload limits and body parsing middleware onto an Express application.
 *
 * @param {import('express').Application} app
 * @param {Object} [options]
 * @returns {Object} Normalized limits configuration
 */
function setupLimitsMiddleware(app, options = {}) {
  const express = getExpress();
  const limits = normalizeLimits(options);

  // Expose limits on app instance for introspection
  app.limits = limits;
  if (typeof app.set === 'function') {
    app.set('webspresso.limits', limits);
  }

  const allExcludes = [...limits.exclude];

  // 1. Mount route-specific overrides (mounted first so they take precedence)
  if (limits.routes && typeof limits.routes === 'object') {
    for (const [routePattern, routeConfig] of Object.entries(limits.routes)) {
      if (routeConfig === false) {
        // Entirely exclude this route from global body parsing
        allExcludes.push(routePattern);
      } else if (routeConfig && typeof routeConfig === 'object') {
        // Exclude from global body parsers so route override is authoritative (e.g. json: false)
        allExcludes.push(routePattern);
        // Inherit top-level captureRawBody if route override didn't specify one
        const effectiveRouteConfig = {
          ...routeConfig,
          captureRawBody: routeConfig.captureRawBody || limits.captureRawBody,
        };
        const routeMw = createLimitsMiddleware(effectiveRouteConfig);
        // Wrap with matchesPath predicate instead of app.use(routePattern, ...) for Express 5 wildcard safety
        app.use(function matchedRouteLimits(req, res, next) {
          const currentPath = req.path || '';
          const originalUrl = req.originalUrl ? req.originalUrl.split('?')[0] : '';
          if (matchesPath(routePattern, currentPath) || matchesPath(routePattern, originalUrl)) {
            return routeMw(req, res, next);
          }
          return next();
        });
      }
    }
  }

  // 2. Setup Global Body Parsers with exclusion checking and raw body capture
  function globalVerify(userVerify) {
    return (req, res, buf, encoding) => {
      if (typeof userVerify === 'function') {
        userVerify(req, res, buf, encoding);
      }
      if (shouldCaptureRawBody(req, limits.captureRawBody)) {
        req.rawBody = buf;
      }
    };
  }

  const hasExcludes = allExcludes.length > 0;
  const globalParsers = [];

  if (limits.json.enabled) {
    globalParsers.push(express.json({
      ...limits.json.options,
      limit: limits.json.limit,
      strict: limits.json.strict,
      verify: globalVerify(limits.json.verify),
    }));
  }

  if (limits.urlencoded.enabled) {
    globalParsers.push(express.urlencoded({
      ...limits.urlencoded.options,
      limit: limits.urlencoded.limit,
      extended: limits.urlencoded.extended,
      parameterLimit: limits.urlencoded.parameterLimit,
      verify: globalVerify(limits.urlencoded.verify),
    }));
  }

  if (limits.raw.enabled) {
    globalParsers.push(express.raw({
      ...limits.raw.options,
      limit: limits.raw.limit,
      type: limits.raw.type,
      verify: globalVerify(limits.raw.verify),
    }));
  }

  if (limits.text.enabled) {
    globalParsers.push(express.text({
      ...limits.text.options,
      limit: limits.text.limit,
      type: limits.text.type,
      verify: globalVerify(limits.text.verify),
    }));
  }

  const defaultEmptyBody = Boolean(options && typeof options === 'object' && options._defaultEmptyBody);
  const checkTimedout = Boolean(options && typeof options === 'object' && options._checkTimedout);

  function finishBodyParsing(req, next, err) {
    if (err) return next(err);
    if (checkTimedout && req.timedout) return;
    if (
      defaultEmptyBody &&
      req.body === undefined &&
      (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') &&
      !req._skipBodyDefault
    ) {
      req.body = {};
    }
    return next();
  }

  if (globalParsers.length > 0) {
    // Named `jsonParser` when JSON parsing is enabled to preserve middleware introspection contracts
    const bodyParserMiddleware = limits.json.enabled
      ? function jsonParser(req, res, next) {
          if (req._body) return finishBodyParsing(req, next);
          // Fast-path: skip all body parsers in 1 check for bodyless GET/HEAD/DELETE requests
          const hdrs = req.headers;
          if (!hdrs['content-length'] && !hdrs['transfer-encoding']) {
            return finishBodyParsing(req, next);
          }
          if (hasExcludes && shouldSkipBodyParser(req, allExcludes)) {
            return finishBodyParsing(req, next);
          }
          let idx = 0;
          const runNext = (err) => {
            if (err || req._body || idx >= globalParsers.length) {
              return finishBodyParsing(req, next, err);
            }
            const parser = globalParsers[idx++];
            parser(req, res, runNext);
          };
          runNext();
        }
      : function unifiedBodyParsers(req, res, next) {
          if (req._body) return finishBodyParsing(req, next);
          const hdrs = req.headers;
          if (!hdrs['content-length'] && !hdrs['transfer-encoding']) {
            return finishBodyParsing(req, next);
          }
          if (hasExcludes && shouldSkipBodyParser(req, allExcludes)) {
            return finishBodyParsing(req, next);
          }
          let idx = 0;
          const runNext = (err) => {
            if (err || req._body || idx >= globalParsers.length) {
              return finishBodyParsing(req, next, err);
            }
            const parser = globalParsers[idx++];
            parser(req, res, runNext);
          };
          runNext();
        };
    app.use(bodyParserMiddleware);
    limits._bodyDefaultHandled = true;
  }

  return limits;
}

module.exports = {
  matchesPath,
  shouldSkipBodyParser,
  shouldCaptureRawBody,
  createLimitsMiddleware,
  setupLimitsMiddleware,
};
