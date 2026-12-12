/**
 * Webspresso RLS Plugin — Dynamic Model Row-Level Security
 * Automatically bridges request authentication (req.user, req.auth, req.tenantId)
 * to ORM repositories with role-based bypass and route-level overrides.
 * Zero external dependencies.
 * @module plugins/rls
 */

/**
 * Default user extractor from HTTP request
 * @param {import('express').Request} req
 * @returns {Object|null}
 */
function defaultGetUser(req) {
  if (!req) return null;
  return req.user || req.adminUser || (req.auth && req.auth.user) || null;
}

/**
 * Default tenant extractor from HTTP request
 * @param {import('express').Request} req
 * @param {Object|null} [user]
 * @returns {unknown|null}
 */
function defaultGetTenantId(req, user) {
  if (!req) return null;
  if (req.tenantId !== undefined && req.tenantId !== null) return req.tenantId;
  if (req.tenant !== undefined && req.tenant !== null) return req.tenant;
  if (user && typeof user === 'object') {
    if (user.tenant_id !== undefined && user.tenant_id !== null) return user.tenant_id;
    if (user.tenantId !== undefined && user.tenantId !== null) return user.tenantId;
    if (user.organization_id !== undefined && user.organization_id !== null) return user.organization_id;
    if (user.organizationId !== undefined && user.organizationId !== null) return user.organizationId;
  }
  return null;
}

/**
 * Create Express middleware for Row Level Security
 * Wraps req.db methods to automatically inject authenticated user and tenant context
 *
 * @param {Object} [options]
 * @param {string[]|Function|false} [options.bypassRoles=['admin', 'superadmin']] - Roles that bypass RLS
 * @param {Function} [options.getUser] - Custom user extractor (req) => user
 * @param {Function} [options.getTenantId] - Custom tenant extractor (req, user) => tenantId
 * @param {boolean} [options.enabled=true] - Whether RLS middleware is active
 * @returns {Function} Express middleware handler
 */
function createRlsMiddleware(options = {}) {
  const {
    bypassRoles = ['admin', 'superadmin'],
    getUser = defaultGetUser,
    getTenantId = defaultGetTenantId,
    enabled = true,
  } = options;

  return (req, res, next) => {
    if (!enabled) return next();

    const resolveRlsContext = (customContext = {}) => {
      const user = typeof getUser === 'function' ? getUser(req) : null;
      const tenantId = typeof getTenantId === 'function' ? getTenantId(req, user) : null;

      let isBypassed = false;
      if (user && bypassRoles) {
        if (typeof bypassRoles === 'function') {
          isBypassed = Boolean(bypassRoles(user, req));
        } else if (Array.isArray(bypassRoles)) {
          const uRole = user.role || user.roleName || user.type;
          const uRoles = Array.isArray(user.roles) ? user.roles : (uRole ? [uRole] : []);
          isBypassed = bypassRoles.some((r) => uRoles.includes(r));
        }
      }

      return {
        user,
        tenantId: customContext.tenantId !== undefined ? customContext.tenantId : tenantId,
        rlsDisabled: isBypassed || customContext.rlsDisabled === true,
        ...customContext,
      };
    };

    // Wrap req.db (using base db if already wrapped so route-level RLS overrides global options cleanly)
    if (req.db && typeof req.db.getRepository === 'function') {
      const baseDb = req.db._rlsBaseDb || req.db;
      const origGetRepo = baseDb.getRepository.bind(baseDb);
      const origQuery = baseDb.query ? baseDb.query.bind(baseDb) : null;
      const origCreateRepo = baseDb.createRepository ? baseDb.createRepository.bind(baseDb) : null;

      const reqDb = Object.create(baseDb);
      reqDb._rlsWrapped = true;
      reqDb._rlsBaseDb = baseDb;

      reqDb.getRepository = (modelName, customContext = {}) => {
        return origGetRepo(modelName, resolveRlsContext(customContext));
      };

      if (origCreateRepo) {
        reqDb.createRepository = (model, customContext = {}) => {
          return origCreateRepo(model, resolveRlsContext(customContext));
        };
      }

      if (origQuery) {
        reqDb.query = (modelName, customContext = {}) => {
          return origQuery(modelName, resolveRlsContext(customContext));
        };
      }

      req.db = reqDb;
    }

    next();
  };
}

/**
 * Webspresso RLS Plugin Factory
 *
 * @param {Object} [options] - Plugin configuration options
 * @param {boolean} [options.global=true] - Mount global middleware on app
 * @param {string[]|Function|false} [options.bypassRoles=['admin', 'superadmin']] - Global roles bypassing RLS
 * @param {Function} [options.getUser] - Custom user extractor
 * @param {Function} [options.getTenantId] - Custom tenant extractor
 * @param {boolean} [options.enabled=true] - Enabled flag
 * @returns {Object} Webspresso Plugin Definition
 */
function rlsPlugin(options = {}) {
  const { global: applyGlobal = true, ...pluginDefaults } = options;

  return {
    name: 'rls',
    version: '1.0.0',
    description: 'Dynamic Model Row-Level Security (RLS) with automatic request context binding',
    options,

    api: {
      createMiddleware: (routeOpts = {}) =>
        createRlsMiddleware({ ...pluginDefaults, ...routeOpts }),
    },

    register(ctx) {
      // Named middleware for route definitions: middleware: ['rls']
      if (ctx.middlewares) {
        ctx.middlewares.rls = (routeOpts = {}) =>
          createRlsMiddleware({ ...pluginDefaults, ...routeOpts });
      }

      // Global middleware (mounted by default unless global: false)
      if (applyGlobal && ctx.app) {
        ctx.app.use(createRlsMiddleware(options));
      }
    },
  };
}

rlsPlugin.rlsPlugin = rlsPlugin;
rlsPlugin.createRlsMiddleware = createRlsMiddleware;

module.exports = rlsPlugin;
module.exports.rlsPlugin = rlsPlugin;
module.exports.createRlsMiddleware = createRlsMiddleware;
