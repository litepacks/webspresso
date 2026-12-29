/**
 * Webspresso CORS Plugin
 * Zero-dependency CORS middleware & preflight handler
 * @module plugins/cors
 */

/**
 * Configure CORS middleware
 * @param {Object} [options] - CORS configuration
 * @param {string|string[]|RegExp|Function} [options.origin='*'] - Allowed origin(s)
 * @param {string|string[]} [options.methods] - Allowed HTTP methods
 * @param {string|string[]} [options.allowedHeaders] - Allowed request headers
 * @param {string|string[]} [options.exposedHeaders] - Headers exposed to response
 * @param {boolean} [options.credentials=false] - Allow credentials (cookies/authorization headers)
 * @param {number} [options.maxAge=86400] - Access-Control-Max-Age header in seconds
 * @param {boolean} [options.preflightContinue=false] - Pass OPTIONS to next handler
 * @param {number} [options.optionsSuccessStatus=204] - OPTIONS preflight success status
 * @param {string|string[]|boolean} [options.routes=true] - Route prefixes or true for all
 * @returns {Function} Express middleware handler
 */
function createCorsMiddleware(options = {}) {
  const defaults = {
    origin: '*',
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
    exposedHeaders: [],
    credentials: false,
    maxAge: 86400,
    preflightContinue: false,
    optionsSuccessStatus: 204,
    routes: true,
  };

  const config = { ...defaults, ...options };

  const methodsStr = Array.isArray(config.methods)
    ? config.methods.join(',')
    : String(config.methods);

  const allowedHeadersStr = Array.isArray(config.allowedHeaders)
    ? config.allowedHeaders.join(',')
    : String(config.allowedHeaders);

  const exposedHeadersStr = Array.isArray(config.exposedHeaders)
    ? config.exposedHeaders.join(',')
    : String(config.exposedHeaders);

  function isRegExp(val) {
    return (
      val instanceof RegExp ||
      Object.prototype.toString.call(val) === '[object RegExp]' ||
      val?.constructor?.name === 'RegExp'
    );
  }

  function parseHttpOrigin(origin) {
    if (!origin || typeof origin !== 'string' || origin === 'null') {
      return null;
    }
    try {
      const u = new URL(origin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return null;
      }
      return u.origin;
    } catch {
      return null;
    }
  }

  function appendVaryOrigin(res) {
    const existingVary = typeof res.getHeader === 'function' ? res.getHeader('Vary') : null;
    if (!existingVary) {
      res.setHeader('Vary', 'Origin');
    } else {
      const varyStr = Array.isArray(existingVary) ? existingVary.join(', ') : String(existingVary);
      if (!varyStr.toLowerCase().split(',').map((v) => v.trim()).includes('origin')) {
        res.setHeader('Vary', `${varyStr}, Origin`);
      }
    }
  }

  function finishCorsResponse(req, res, next, hasAllowedOrigin) {
    if (exposedHeadersStr) {
      res.setHeader('Access-Control-Expose-Headers', exposedHeadersStr);
    }

    // Preflight OPTIONS request
    if (req.method === 'OPTIONS') {
      if (hasAllowedOrigin) {
        if (methodsStr) {
          res.setHeader('Access-Control-Allow-Methods', methodsStr);
        }
        if (allowedHeadersStr) {
          res.setHeader('Access-Control-Allow-Headers', allowedHeadersStr);
        } else if (req.headers?.['access-control-request-headers']) {
          res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers']);
        }
        if (config.maxAge) {
          res.setHeader('Access-Control-Max-Age', String(config.maxAge));
        }
      }

      if (config.preflightContinue) {
        return next();
      }

      res.statusCode = config.optionsSuccessStatus;
      res.setHeader('Content-Length', '0');
      return res.end();
    }

    return next();
  }

  /**
   * Resolve origin strictly against an explicit allowlist (string, Array, RegExp, or validator function).
   * Never accepts wildcard '*' or boolean `origin: true`.
   */
  function resolveAllowlistedOrigin(reqOrigin, callback) {
    if (!reqOrigin || reqOrigin === 'null') {
      return callback(null, false);
    }
    if (typeof config.origin === 'string') {
      return callback(null, config.origin === reqOrigin ? config.origin : false);
    }
    if (Array.isArray(config.origin)) {
      for (const item of config.origin) {
        if (typeof item === 'string' && item === reqOrigin) {
          return callback(null, item);
        }
        if (isRegExp(item)) {
          item.lastIndex = 0;
          if (item.test(reqOrigin)) {
            const safeOrigin = parseHttpOrigin(reqOrigin);
            return callback(null, safeOrigin || false);
          }
        }
      }
      return callback(null, false);
    }
    if (isRegExp(config.origin)) {
      config.origin.lastIndex = 0;
      if (config.origin.test(reqOrigin)) {
        const safeOrigin = parseHttpOrigin(reqOrigin);
        return callback(null, safeOrigin || false);
      }
      return callback(null, false);
    }
    if (typeof config.origin === 'function') {
      return config.origin(reqOrigin, (err, allowed) => {
        if (err) return callback(err);
        if (allowed === true) {
          const safeOrigin = parseHttpOrigin(reqOrigin);
          return callback(null, safeOrigin || false);
        }
        if (typeof allowed === 'string' && allowed !== '*' && allowed !== 'null') {
          return callback(null, allowed);
        }
        return callback(null, false);
      });
    }
    return callback(null, false);
  }

  const routesList = (config.routes === true || !config.routes)
    ? null
    : (Array.isArray(config.routes) ? config.routes : [config.routes]);

  function shouldApplyToRoute(req) {
    if (!routesList) return true;
    const rawUrl = req.url || '/';
    const qIdx = rawUrl.indexOf('?');
    const reqPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    for (let i = 0; i < routesList.length; i++) {
      if (reqPath.startsWith(routesList[i])) return true;
    }
    return false;
  }

  // Credentials-enabled CORS middleware: strictly requires an explicit allowlist
  // (string, array, RegExp, or custom validator function). Wildcard '*' and `origin: true`
  // are never allowed with credentials: true to prevent cross-origin credential leaks.
  if (config.credentials) {
    const hasExplicitAllowlist =
      (typeof config.origin === 'string' && config.origin !== '*' && config.origin !== 'null') ||
      Array.isArray(config.origin) ||
      isRegExp(config.origin) ||
      typeof config.origin === 'function';

    return (req, res, next) => {
      if (routesList && !shouldApplyToRoute(req)) {
        return next();
      }

      if (!hasExplicitAllowlist) {
        return finishCorsResponse(req, res, next, false);
      }

      const reqOrigin = req.headers?.origin;
      resolveAllowlistedOrigin(reqOrigin, (err, allowedOrigin) => {
        if (err) {
          return next(err);
        }

        const isAllowed = Boolean(allowedOrigin && allowedOrigin !== '*' && allowedOrigin !== 'null');
        if (isAllowed) {
          res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
          appendVaryOrigin(res);
          res.setHeader('Access-Control-Allow-Credentials', 'true');
        }

        return finishCorsResponse(req, res, next, isAllowed);
      });
    };
  }

  // Fast-path for default global wildcard CORS (`origin: '*'`, no credentials, no route filter)
  if (!routesList && config.origin !== false && (!config.origin || config.origin === '*')) {
    return (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      return finishCorsResponse(req, res, next, true);
    };
  }

  // Non-credentials CORS middleware: never emits Access-Control-Allow-Credentials.
  return (req, res, next) => {
    if (routesList && !shouldApplyToRoute(req)) {
      return next();
    }

    if (config.origin === false) {
      return finishCorsResponse(req, res, next, false);
    }

    if (!config.origin || config.origin === '*') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      return finishCorsResponse(req, res, next, true);
    }

    const reqOrigin = req.headers?.origin;

    if (config.origin === true) {
      const safeOrigin = parseHttpOrigin(reqOrigin);
      if (safeOrigin) {
        res.setHeader('Access-Control-Allow-Origin', safeOrigin);
        appendVaryOrigin(res);
        return finishCorsResponse(req, res, next, true);
      }
      return finishCorsResponse(req, res, next, false);
    }

    resolveAllowlistedOrigin(reqOrigin, (err, allowedOrigin) => {
      if (err) {
        return next(err);
      }

      const isAllowed = Boolean(allowedOrigin && allowedOrigin !== '*' && allowedOrigin !== 'null');
      if (isAllowed) {
        res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
        appendVaryOrigin(res);
      }

      return finishCorsResponse(req, res, next, isAllowed);
    });
  };
}

/**
 * Webspresso CORS Plugin Factory
 * @param {Object} [options] - CORS options
 * @returns {Object} Plugin definition
 */
function corsPlugin(options = {}) {
  return {
    name: 'cors',
    version: '1.0.0',
    options,
    register(ctx) {
      const corsMiddleware = createCorsMiddleware(options);

      if (ctx.middlewares) {
        ctx.middlewares.cors = corsMiddleware;
      }

      const target = ctx.http || ctx.app;
      if (target && options.global !== false && typeof target.use === 'function') {
        target.use(corsMiddleware);
      }
    },
  };
}

corsPlugin.createCorsMiddleware = createCorsMiddleware;

module.exports = corsPlugin;
