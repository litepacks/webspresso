/**
 * Webspresso Auth - Express Middleware
 * Authentication and authorization middleware
 * @module core/auth/middleware
 */

let _session = null;
function getSession() {
  if (!_session) _session = require('express-session');
  return _session;
}

let _cookieParser = null;
function getCookieParser() {
  if (!_cookieParser) _cookieParser = require('cookie-parser');
  return _cookieParser;
}

const { authenticateRequest } = require('./authenticate');
const { createListSessionsHandler, createRevokeSessionHandler } = require('./session-manager');

/**
 * Create authentication middleware stack
 * @param {import('./manager').AuthManager} authManager - Auth manager instance
 * @returns {Object} Middleware functions
 */
function createAuthMiddleware(authManager) {
  const config = authManager.config;
  const session = getSession();
  const cookieParser = getCookieParser();

  const sessionConfig = authManager.getSessionConfig();

  if (!sessionConfig.store && process.env.NODE_ENV === 'production') {
    const warnMsg = '[webspresso:auth] Warning: Default MemoryStore is being used in production. It is not designed for production environments and will leak memory under high load. Please configure a persistent session store (e.g. Knex or Redis).';
    if (typeof process !== 'undefined' && typeof process.emitWarning === 'function') {
      process.emitWarning(warnMsg, 'SecurityWarning');
    } else {
      console.warn(warnMsg);
    }
  }

  /**
   * Session middleware
   * Sets up express-session with secure cookie enforcement
   */
  const sessionCookieName = sessionConfig.name || 'connect.sid';
  const saveUninitialized = Boolean(sessionConfig.saveUninitialized);
  const rawSessionMiddleware = session({
    resave: sessionConfig.resave ?? false,
    saveUninitialized,
    ...sessionConfig,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: 'auto',
      ...(sessionConfig.cookie || {}),
    },
  });

  const noop = () => {};
  let lazySessionProtoInstalled = false;

  function materializeLazySession(req) {
    if (!req._wsLazySession) return;
    req._wsLazySession = false;
    const res = req._wsLazySessionRes || req.res;
    req._wsLazySessionRes = null;
    if (res) {
      rawSessionMiddleware(req, res, noop);
    }
  }

  const LAZY_SESSION_DESCRIPTORS = {
    session: {
      configurable: true,
      enumerable: true,
      get() {
        if (!this._wsLazySession) return undefined;
        materializeLazySession(this);
        return Object.prototype.hasOwnProperty.call(this, 'session') ? this.session : undefined;
      },
      set(val) {
        this._wsLazySession = false;
        this._wsLazySessionRes = null;
        Object.defineProperty(this, 'session', {
          value: val,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      },
    },
    sessionID: {
      configurable: true,
      enumerable: true,
      get() {
        if (!this._wsLazySession) return undefined;
        materializeLazySession(this);
        return Object.prototype.hasOwnProperty.call(this, 'sessionID') ? this.sessionID : undefined;
      },
      set(val) {
        this._wsLazySession = false;
        this._wsLazySessionRes = null;
        Object.defineProperty(this, 'sessionID', {
          value: val,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      },
    },
    sessionStore: {
      configurable: true,
      enumerable: true,
      get() {
        if (!this._wsLazySession) return undefined;
        materializeLazySession(this);
        return Object.prototype.hasOwnProperty.call(this, 'sessionStore') ? this.sessionStore : undefined;
      },
      set(val) {
        this._wsLazySession = false;
        this._wsLazySessionRes = null;
        Object.defineProperty(this, 'sessionStore', {
          value: val,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      },
    },
  };

  // Fast-path: bypass express-session on stateless Bearer JWT requests or cookie-less requests
  // (when saveUninitialized is false, session is materialized synchronously on first req.session access)
  const sessionMiddleware = (req, res, next) => {
    const hdrs = req.headers;
    const cookieHdr = hdrs && hdrs.cookie;
    const hasSessionCookie = Boolean(cookieHdr && cookieHdr.includes(sessionCookieName));
    if (!hasSessionCookie) {
      const auth = hdrs && (hdrs.authorization || hdrs.Authorization);
      if (auth && (auth.startsWith('Bearer ') || auth.startsWith('bearer '))) {
        return next();
      }
      if (!saveUninitialized && !Object.prototype.hasOwnProperty.call(req, 'session')) {
        req._wsLazySession = true;
        req._wsLazySessionRes = res;
        if (!lazySessionProtoInstalled) {
          Object.defineProperties(req, LAZY_SESSION_DESCRIPTORS);
        }
        return next();
      }
    }
    return rawSessionMiddleware(req, res, next);
  };

  /**
   * Cookie parser middleware (needed for signed cookies / remember me)
   */
  const sessionSecret = config.session?.secret;
  const baseCookieMiddleware = cookieParser(sessionSecret);
  const cookieMiddleware = (req, res, next) => {
    if (!req.headers || !req.headers.cookie) {
      if (!req.cookies) req.cookies = {};
      if (!req.signedCookies) req.signedCookies = {};
      if (sessionSecret && !req.secret) req.secret = sessionSecret;
      return next();
    }
    if (!req.cookies) {
      return baseCookieMiddleware(req, res, next);
    }
    if (sessionSecret) {
      if (!req.secret) {
        req.secret = sessionSecret;
      }
      if (!req.signedCookies || Object.keys(req.signedCookies).length === 0) {
        req.signedCookies = cookieParser.signedCookies(req.cookies, sessionSecret);
      }
    }
    next();
  };

  const rememberCookieName = config.rememberMe?.cookieName || 'remember_token';
  const hasCreateRequestAuth = typeof authManager.createRequestAuth === 'function';
  let authProtoInstalled = false;
  const AUTH_HELPER_DESC = hasCreateRequestAuth
    ? {
        configurable: true,
        enumerable: true,
        get() {
          const authObj = authManager.createRequestAuth(this, this.res);
          Object.defineProperty(this, 'auth', {
            value: authObj,
            writable: true,
            configurable: true,
            enumerable: true,
          });
          return authObj;
        },
        set(val) {
          Object.defineProperty(this, 'auth', {
            value: val,
            writable: true,
            configurable: true,
            enumerable: true,
          });
        },
      }
    : null;

  function installAuthOnApp(app) {
    if (app && app.request) {
      if (AUTH_HELPER_DESC) {
        Object.defineProperty(app.request, 'auth', AUTH_HELPER_DESC);
        authProtoInstalled = true;
      }
      if (!saveUninitialized) {
        Object.defineProperties(app.request, LAZY_SESSION_DESCRIPTORS);
        lazySessionProtoInstalled = true;
      }
    }
  }

  /**
   * Authenticate middleware
   * Loads user from Bearer JWT header, session, or remember me token
   * Synchronous fast-path for anonymous requests (zero Promise / zero createRequestAuth allocation)
   */
  function authenticate(req, res, next) {
    const hdrs = req.headers;
    const hasAuthHdr = Boolean(hdrs && (hdrs.authorization || hdrs.Authorization));
    const hasSessionUser = Boolean(!req._wsLazySession && req.session && req.session.userId);
    const hasRememberCookie = Boolean(
      (req.signedCookies && req.signedCookies[rememberCookieName]) ||
      (req.cookies && req.cookies[rememberCookieName]) ||
      (hdrs && typeof hdrs.cookie === 'string' && hdrs.cookie.includes(rememberCookieName)) ||
      (!hdrs && authManager.rememberTokens)
    );

    if (!hasAuthHdr && !hasSessionUser && !hasRememberCookie) {
      req.user = null;
      if (AUTH_HELPER_DESC) {
        if (!req.res) req.res = res;
        if (!authProtoInstalled) {
          Object.defineProperty(req, 'auth', AUTH_HELPER_DESC);
        }
      }
      return next();
    }

    return authenticateRequest(req, res, authManager).then(
      () => next(),
      (error) => {
        console.error('Authentication middleware error:', error);
        next();
      }
    );
  }

  /**
   * Require authentication middleware
   * Redirects to login if not authenticated
   * @param {Object} [options] - Options
   * @param {string} [options.redirectTo] - Redirect URL (default: config.routes.login)
   * @param {boolean} [options.api=false] - Return JSON error instead of redirect
   */
  function requireAuth(options = {}) {
    return (req, res, next) => {
      if (!req.user) {
        if (options.api) {
          return res.status(401).json({
            error: 'Unauthorized',
            message: 'Authentication required',
          });
        }

        // Store intended URL for redirect after login
        if (req.session) {
          req.session.intendedUrl = req.originalUrl;
        }

        const redirectTo = options.redirectTo || config.routes.login;
        return res.redirect(redirectTo);
      }
      next();
    };
  }

  /**
   * Require JWT middleware
   * Enforces valid Bearer JWT token in Authorization header
   * @param {Object} [options] - Verification options
   */
  function requireJwt(options = {}) {
    const hasCustomVerifyOpts = Boolean(
      options.issuer ||
      options.audience ||
      options.ignoreExpiration ||
      options.leeway !== undefined ||
      options.clockTolerance !== undefined ||
      options.maxPayloadSize !== undefined
    );

    return async (req, res, next) => {
      const authHeader = req.headers?.authorization || req.headers?.Authorization;
      if (!authHeader || !/^Bearer\s+/i.test(authHeader)) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Bearer token required',
        });
      }

      const token = authHeader.replace(/^Bearer\s+/i, '').trim();

      // Fast-path: reuse payload & user already verified by global authenticate middleware
      if (!hasCustomVerifyOpts && req.token === token && req.jwtPayload) {
        if (options.stateless) {
          req.user = req.jwtPayload;
          return next();
        }
        if (req.jwtPayload.id && typeof authManager.findUserById === 'function') {
          if (req.user) {
            return next();
          }
          // Fall through to DB lookup if global authenticate didn't populate req.user
        } else {
          if (!req.user) req.user = req.jwtPayload;
          return next();
        }
      }

      try {
        const payload = (!hasCustomVerifyOpts && req.token === token && req.jwtPayload)
          ? req.jwtPayload
          : authManager.verifyJwt(token, options);
        req.token = token;
        req.jwtPayload = payload;

        if (payload.id && !options.stateless && typeof authManager.findUserById === 'function') {
          const user = await authManager.findUserById(payload.id);
          if (!user) {
            return res.status(401).json({
              error: 'Unauthorized',
              message: 'User account no longer exists',
            });
          }
          req.user = user;
        } else {
          req.user = payload;
        }

        next();
      } catch (err) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: err.message || 'Invalid JWT token',
        });
      }
    };
  }

  /**
   * Require guest middleware
   * Redirects authenticated users away
   * @param {Object} [options] - Options
   * @param {string} [options.redirectTo] - Redirect URL (default: config.routes.redirectAfterLogin)
   */
  function requireGuest(options = {}) {
    return (req, res, next) => {
      if (req.user) {
        const redirectTo = options.redirectTo || config.routes.redirectAfterLogin;
        return res.redirect(redirectTo);
      }
      next();
    };
  }

  /**
   * Require policy middleware
   * Checks if user can perform action
   * @param {string} action - Action name
   * @param {string} [policy] - Policy name
   * @param {Function} [getResource] - Function to get resource from request: (req) => resource
   */
  function requireCan(action, policy = null, getResource = null) {
    return async (req, res, next) => {
      try {
        const resource = getResource ? await getResource(req) : null;
        
        if (!req.auth.can(action, policy, resource)) {
          if (req.xhr || req.headers.accept?.includes('application/json')) {
            return res.status(403).json({
              error: 'Forbidden',
              message: 'You are not authorized to perform this action',
            });
          }
          return res.status(403).render('error/403', {
            message: 'You are not authorized to perform this action',
          });
        }
        
        // Attach resource to request for later use
        if (resource) {
          req.resource = resource;
        }
        
        next();
      } catch (error) {
        next(error);
      }
    };
  }

  /**
   * Verified email middleware
   * Requires user to have verified email
   * @param {Object} [options] - Options
   * @param {string} [options.redirectTo] - Redirect URL
   * @param {string} [options.field='email_verified_at'] - Field to check
   */
  function requireVerified(options = {}) {
    const field = options.field || 'email_verified_at';
    
    return (req, res, next) => {
      if (!req.user) {
        return requireAuth()(req, res, next);
      }
      
      if (!req.user[field]) {
        if (req.xhr || req.headers.accept?.includes('application/json')) {
          return res.status(403).json({
            error: 'Forbidden',
            message: 'Email verification required',
          });
        }
        
        const redirectTo = options.redirectTo || '/verify-email';
        return res.redirect(redirectTo);
      }
      
      next();
    };
  }

  /**
   * Require Two-Factor Authentication (2FA / TOTP) middleware
   * Checks if user has completed 2FA step if 2FA is required or enabled for the user
   * @param {Object} [options] - Options
   * @param {boolean} [options.always=false] - Always enforce 2FA verification regardless of user flag
   * @param {boolean} [options.api=false] - Return JSON error instead of redirect
   * @param {string} [options.redirectTo] - Redirect URL (default: config.routes.twoFactor || '/2fa')
   * @param {string} [options.redirectToLogin] - Redirect URL if unauthenticated (default: config.routes.login)
   * @param {Function} [options.isUser2FaEnabled] - Custom predicate (user) => boolean
   */
  function require2Fa(options = {}) {
    return (req, res, next) => {
      // 1. Must be logged in or have a pending 2FA authentication session
      if (!req.user && !req.session?.twoFactorPending) {
        if (options.api || req.xhr || req.headers?.accept?.includes('application/json')) {
          return res.status(401).json({
            error: 'Unauthorized',
            message: 'Authentication required',
          });
        }
        if (req.session) {
          req.session.intendedUrl = req.originalUrl;
        }
        const loginUrl = options.redirectToLogin || config.routes.login;
        return res.redirect(loginUrl);
      }

      // 2. Check if 2FA is required for this user or route
      let userRequires2Fa = options.always === true;
      if (!userRequires2Fa) {
        if (typeof options.isUser2FaEnabled === 'function') {
          userRequires2Fa = options.isUser2FaEnabled(req.user);
        } else if (req.user) {
          userRequires2Fa = Boolean(
            req.user.two_factor_enabled ||
            req.user.twoFactorEnabled ||
            req.user.totp_enabled ||
            req.user.totpEnabled
          );
        } else if (req.session?.twoFactorPending) {
          userRequires2Fa = true;
        }
      }

      // If user does not have 2FA enabled and route does not enforce it unconditionally, pass
      if (!userRequires2Fa) {
        return next();
      }

      // 3. Check if 2FA is already verified in this session
      const isVerified = Boolean(
        req.auth?.is2FaVerified?.() ||
        req.session?.twoFactorVerified ||
        req.jwtPayload?.twoFactorVerified
      );

      if (isVerified) {
        return next();
      }

      // 4. Not verified -> reject with 403 or redirect to 2FA verification page
      if (options.api || req.xhr || req.headers?.accept?.includes('application/json')) {
        return res.status(403).json({
          error: 'TwoFactorRequired',
          message: 'Two-factor authentication required',
        });
      }

      if (req.session) {
        req.session.intendedUrl = req.originalUrl;
      }

      const redirectTo = options.redirectTo || config.routes.twoFactor || '/2fa';
      return res.redirect(redirectTo);
    };
  }

  /**
   * Parse middleware string like 'can:edit,post' into middleware function
   * @param {string} middlewareString - Middleware string
   * @returns {Function} Middleware function
   */
  function parseMiddlewareString(middlewareString) {
    const [name, ...params] = middlewareString.split(':');
    const args = params.join(':').split(',');

    switch (name) {
      case 'auth':
        return requireAuth({ api: args.includes('api') });
      
      case 'jwt':
        return requireJwt();
      
      case 'guest':
        return requireGuest();

      case '2fa':
      case 'totp':
        return require2Fa({
          api: args.includes('api'),
          always: args.includes('always'),
        });
      
      case 'can':
        // can:action,policy
        const [action, policy] = args;
        return requireCan(action, policy || null);
      
      case 'verified':
        return requireVerified();
      
      default:
        throw new Error(`Unknown auth middleware: ${name}`);
    }
  }

  return {
    // Core middleware
    session: sessionMiddleware,
    cookie: cookieMiddleware,
    authenticate,
    
    // Guard middleware
    requireAuth,
    requireJwt,
    requireGuest,
    require2Fa,
    requireTotp: require2Fa,
    requireCan,
    requireVerified,
    
    // Utility
    parseMiddlewareString,
    
    // Session handlers
    listSessions: createListSessionsHandler(authManager),
    revokeSession: createRevokeSessionHandler(authManager),

    // Aliases for route config (factories — file-router calls requireAuth(opts) / requireGuest(opts))
    auth: requireAuth,
    jwt: requireJwt,
    guest: requireGuest,
    twoFactor: require2Fa,
    totp: require2Fa,
    installOnApp: installAuthOnApp,
  };
}

/**
 * Setup auth middleware on Express app
 * @param {Object} app - Express app
 * @param {import('./manager').AuthManager} authManager - Auth manager
 * @param {Object} [opts] - Optional setup options
 * @param {string} [opts.cookieSecret] - Fallback cookie secret
 * @returns {Object} Middleware functions for use in routes
 */
function setupAuthMiddleware(app, authManager, opts = {}) {
  const middleware = createAuthMiddleware(authManager);
  if (typeof middleware.installOnApp === 'function') {
    middleware.installOnApp(app);
  }
  const { cookie, session, authenticate } = middleware;
  const sessionSecret =
    (typeof authManager.getSessionConfig === 'function'
      ? authManager.getSessionConfig()?.secret
      : null) ?? authManager.config?.session?.secret ?? opts.cookieSecret;
  const saveUninitialized = Boolean(
    (typeof authManager.getSessionConfig === 'function'
      ? authManager.getSessionConfig()?.saveUninitialized
      : authManager.config?.session?.saveUninitialized)
  );

  // Fuse cookie + session + authenticate into a single Express middleware layer
  // with a zero-closure synchronous fast-path when no Cookie header is present.
  app.use(function webspressoAuthPipeline(req, res, next) {
    const hdrs = req.headers;
    if (!hdrs || !hdrs.cookie) {
      if (!req.cookies) req.cookies = {};
      if (!req.signedCookies) req.signedCookies = {};
      if (sessionSecret && !req.secret) req.secret = sessionSecret;
      const auth = hdrs && (hdrs.authorization || hdrs.Authorization);
      if (auth && (auth.startsWith('Bearer ') || auth.startsWith('bearer '))) {
        return authenticate(req, res, next);
      }
      if (!saveUninitialized) {
        req._wsLazySession = true;
        req._wsLazySessionRes = res;
        return authenticate(req, res, next);
      }
      return session(req, res, (sessionErr) => {
        if (sessionErr) return next(sessionErr);
        authenticate(req, res, next);
      });
    }
    cookie(req, res, (cookieErr) => {
      if (cookieErr) return next(cookieErr);
      session(req, res, (sessionErr) => {
        if (sessionErr) return next(sessionErr);
        authenticate(req, res, next);
      });
    });
  });
  app._webspressoSessionInitialized = true;

  return middleware;
}

module.exports = {
  createAuthMiddleware,
  setupAuthMiddleware,
};
