/**
 * Webspresso Feature Flag Manager
 * Orchestrates flag storage, context evaluation, middleware injection, and route guards.
 * @module core/flags/manager
 */

'use strict';

const { MemoryFlagStore } = require('./store');
const { evaluateFlag } = require('./evaluator');
const { NotFoundError, ForbiddenError } = require('../errors');
const { getClientIp } = require('../utils/ip');

class FeatureFlagManager {
  /**
   * @param {Object} [options]
   * @param {Object|string} [options.flags] - Initial flags map or file path
   * @param {Object} [options.store] - Custom flag store instance
   * @param {string} [options.envPrefix='FEATURE_'] - Environment variable prefix
   * @param {Function} [options.identify] - Custom function to extract distinct ID from request
   */
  constructor(options = {}) {
    this.store = options.store || new MemoryFlagStore(options.flags);
    this.envPrefix = options.envPrefix || 'FEATURE_';
    this.trustProxy = options.trustProxy;
    this.trustedCdnHeader = options.trustedCdnHeader;
    this.identify = typeof options.identify === 'function'
      ? options.identify
      : ((req) => {
          const authUser = req?.auth
            ? (typeof req.auth.user === 'function' ? req.auth.user() : req.auth.user)
            : null;
          const userId = req?.user?.id || req?.user?.userId || authUser?.id || authUser?.userId || req?.session?.userId;
          if (userId) return userId;
          if (options.trustUserIdHeader === true) {
            const headerVal = (req && typeof req.header === 'function' ? req.header('x-user-id') : null)
              || (req && typeof req.get === 'function' ? req.get('x-user-id') : null)
              || (req?.headers ? req.headers['x-user-id'] : null)
              || req?.raw?.headers?.get?.('x-user-id');
            if (headerVal) return headerVal;
          }
          return getClientIp(req, 'anonymous', {
            trustProxy: this.trustProxy,
            trustedCdnHeader: this.trustedCdnHeader,
          });
        });

    // Bind methods for direct extraction
    this.middleware = this.middleware.bind(this);
  }

  /**
   * Check if a feature flag is enabled for the given context
   * @param {string} flagKey
   * @param {Object} [context]
   * @returns {boolean}
   */
  isEnabled(flagKey, context = {}) {
    const def = this.store.get(flagKey);
    const res = evaluateFlag(flagKey, def, context, { envPrefix: this.envPrefix });
    return res.enabled;
  }

  /**
   * Get active variant name for a multivariate feature flag
   * @param {string} flagKey
   * @param {Object} [context]
   * @returns {string|null}
   */
  getVariant(flagKey, context = {}) {
    const def = this.store.get(flagKey);
    const res = evaluateFlag(flagKey, def, context, { envPrefix: this.envPrefix });
    return res.enabled ? res.variant : null;
  }

  /**
   * Full evaluation of a flag with metadata and decision reason
   * @param {string} flagKey
   * @param {Object} [context]
   * @returns {{ enabled: boolean, variant: string|null, reason: string, bucket?: number }}
   */
  evaluate(flagKey, context = {}) {
    const def = this.store.get(flagKey);
    return evaluateFlag(flagKey, def, context, { envPrefix: this.envPrefix });
  }

  /**
   * Evaluate all registered flags for the given context
   * @param {Object} [context]
   * @returns {Record<string, boolean>}
   */
  getAllFlags(context = {}) {
    const all = this.store.getAll();
    const result = {};
    for (const key of Object.keys(all)) {
      result[key] = this.isEnabled(key, context);
    }
    return result;
  }

  /**
   * Set or update a feature flag
   * @param {string} flagKey
   * @param {Object|boolean} definition
   */
  setFlag(flagKey, definition) {
    this.store.set(flagKey, definition);
  }

  /**
   * Remove a feature flag
   * @param {string} flagKey
   * @returns {boolean}
   */
  removeFlag(flagKey) {
    return this.store.delete(flagKey);
  }

  /**
   * Create a scoped flags object bound to a specific request/context
   * @param {Object} context
   */
  forContext(context = {}) {
    return {
      isEnabled: (key) => this.isEnabled(key, context),
      getVariant: (key) => this.getVariant(key, context),
      evaluate: (key) => this.evaluate(key, context),
      all: () => this.getAllFlags(context),
    };
  }

  /**
   * Build a normalized evaluation context from an Express/Node request
   * @param {Object} req
   * @returns {Object}
   */
  buildContext(req) {
    const authUser = req?.auth
      ? (typeof req.auth.user === 'function' ? req.auth.user() : req.auth.user)
      : null;
    const ip = getClientIp(req, '127.0.0.1', {
      trustProxy: this.trustProxy,
      trustedCdnHeader: this.trustedCdnHeader,
    });
    return {
      user: req?.user || authUser || null,
      session: req?.session || null,
      ip,
      distinctId: this.identify(req),
      path: req?.path,
      query: req?.query,
    };
  }

  /**
   * Build a normalized evaluation context from a Hono context
   * @param {Object} c
   * @returns {Object}
   */
  buildHonoContext(c) {
    const user = c?.get?.('user') || c?.req?.user || null;
    const rawHeaders = typeof c?.req?.header === 'function' ? c.req.header() : undefined;
    const honoReq = {
      headers: rawHeaders && typeof rawHeaders === 'object' ? rawHeaders : (c?.req?.headers || {}),
      header: typeof c?.req?.header === 'function' ? (name) => c.req.header(name) : undefined,
      socket: c?.env?.remoteAddr ? { remoteAddress: c.env.remoteAddr } : undefined,
    };
    const ip = getClientIp(honoReq, '127.0.0.1', {
      trustProxy: this.trustProxy,
      trustedCdnHeader: this.trustedCdnHeader,
    });
    const customId = this.identify ? this.identify({ ...c?.req, ...honoReq, user, ip }) : null;
    const distinctId =
      (customId && customId !== 'anonymous' ? customId : null) ||
      user?.id ||
      user?.email ||
      undefined;
    return {
      user,
      distinctId,
      ip,
      path: c?.req?.path || '/',
    };
  }

  /**
   * Universal Express & Hono Middleware
   */
  middleware() {
    return async (reqOrC, resOrNext, maybeNext) => {
      // 1. Hono signature: (c, next)
      const isHono = typeof reqOrC?.set === 'function' && typeof reqOrC?.get === 'function' && typeof resOrNext === 'function' && maybeNext === undefined;

      if (isHono) {
        const c = reqOrC;
        const next = resOrNext;

        const lazyFlags = {
          isEnabled: (key, customCtx) => this.isEnabled(key, Object.assign(this.buildHonoContext(c), customCtx)),
          getVariant: (key, customCtx) => this.getVariant(key, Object.assign(this.buildHonoContext(c), customCtx)),
          evaluate: (key, customCtx) => this.evaluate(key, Object.assign(this.buildHonoContext(c), customCtx)),
          all: (customCtx) => this.getAllFlags(Object.assign(this.buildHonoContext(c), customCtx)),
        };

        if (typeof c.set === 'function') {
          c.set('flags', lazyFlags);
          c.set('hasFeature', (key, customCtx) => lazyFlags.isEnabled(key, customCtx));
          c.set('getVariant', (key, customCtx) => lazyFlags.getVariant(key, customCtx));
        }
        c.hasFeature = (key, customCtx) => lazyFlags.isEnabled(key, customCtx);
        c.getVariant = (key, customCtx) => lazyFlags.getVariant(key, customCtx);

        return next();
      }

      // 2. Express signature: (req, res, next)
      const req = reqOrC;
      const res = resOrNext;
      const next = maybeNext || (() => {});

      // Lazily evaluate context so route-level auth middleware (e.g. jwt/auth) is reflected
      const flagsContext = {
        isEnabled: (key) => this.isEnabled(key, this.buildContext(req)),
        getVariant: (key) => this.getVariant(key, this.buildContext(req)),
        evaluate: (key) => this.evaluate(key, this.buildContext(req)),
        all: () => this.getAllFlags(this.buildContext(req)),
      };
      req.flags = flagsContext;
      req.hasFeature = (key, customCtx) => this.isEnabled(key, Object.assign(this.buildContext(req), customCtx));
      req.getVariant = (key, customCtx) => this.getVariant(key, Object.assign(this.buildContext(req), customCtx));

      if (res && res.locals) {
        res.locals.hasFeature = req.hasFeature;
        res.locals.getVariant = req.getVariant;
        res.locals.flags = flagsContext.all;
      }

      return next();
    };
  }

  /**
   * Route Guard Middleware: blocks access if feature is disabled
   * @param {string} flagKey
   * @param {Object} [options]
   * @param {number} [options.statusCode=404]
   * @param {string} [options.message]
   * @param {Function} [options.fallback]
   * @returns {Function}
   */
  guard(flagKey, options = {}) {
    const statusCode = options.statusCode || 404;
    const message = options.message || (statusCode === 403 ? 'Forbidden' : 'Not Found');

    return (reqOrC, resOrNext, maybeNext) => {
      const isHono = typeof reqOrC?.set === 'function' && typeof reqOrC?.get === 'function' && typeof resOrNext === 'function' && maybeNext === undefined;
      if (isHono) {
        const c = reqOrC;
        const next = resOrNext;
        const isEnabled = typeof c.get === 'function' && typeof c.get('hasFeature') === 'function'
          ? c.get('hasFeature')(flagKey)
          : (typeof c.hasFeature === 'function' ? c.hasFeature(flagKey) : this.isEnabled(flagKey, this.buildHonoContext(c)));

        if (isEnabled) {
          return next();
        }

        if (typeof options.fallback === 'function') {
          return options.fallback(c, next);
        }

        return c.json(
          options.message ? { error: options.message } : {
            error: statusCode === 403 ? 'Forbidden' : 'Not Found',
            message,
            feature: flagKey,
          },
          statusCode
        );
      }

      const req = reqOrC;
      const res = resOrNext;
      const next = maybeNext || (() => {});
      const isEnabled = typeof req?.hasFeature === 'function'
        ? req.hasFeature(flagKey)
        : this.isEnabled(flagKey, this.buildContext(req));

      if (isEnabled) {
        return next();
      }

      if (typeof options.fallback === 'function') {
        return options.fallback(req, res, next);
      }

      if (res && typeof res.status === 'function') {
        return res.status(statusCode).json(
          options.message ? { error: options.message } : {
            error: statusCode === 403 ? 'Forbidden' : 'Not Found',
            message,
            feature: flagKey,
          }
        );
      }

      if (statusCode === 403) {
        return next(new ForbiddenError(message));
      }
      return next(new NotFoundError(message));
    };
  }
}

/**
 * Factory to create a FeatureFlagManager instance
 * @param {Object} [options]
 * @returns {FeatureFlagManager}
 */
function createFeatureFlagManager(options = {}) {
  return new FeatureFlagManager(options);
}

module.exports = {
  FeatureFlagManager,
  createFeatureFlagManager,
};
