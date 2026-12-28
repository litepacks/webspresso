/**
 * OAuth 2.0 & Social Login Plugin for Webspresso
 * Zero external dependencies: powered by native node:crypto and global fetch
 * RFC 6749 (OAuth 2.0), RFC 7636 (PKCE), signed anti-CSRF state tokens, and dual auth integration
 * @module plugins/oauth
 */

const { OAuthClient, OAuthError, createOAuthClient } = require('../../core/auth/oauth');

/**
 * Resolve effective redirect URI for a provider
 * Uses configured redirectUri or derives dynamically from request headers/host
 * 
 * @param {import('express').Request} req
 * @param {string} providerName
 * @param {Object} providerConfig
 * @param {string} pathPrefix
 * @returns {string}
 */
function resolveRedirectUri(req, providerName, providerConfig, pathPrefix) {
  if (providerConfig.redirectUri) {
    return providerConfig.redirectUri;
  }

  const trustProxy = Boolean(req.app && typeof req.app.get === 'function' && req.app.get('trust proxy'));
  const rawForwardedProto = trustProxy ? req.headers['x-forwarded-proto'] : null;
  const forwardedProto = rawForwardedProto ? String(rawForwardedProto).split(',')[0].trim() : null;
  const proto = forwardedProto || (req.connection?.encrypted ? 'https' : req.protocol) || 'http';
  const rawForwardedHost = trustProxy ? req.headers['x-forwarded-host'] : null;
  const forwardedHost = rawForwardedHost ? String(rawForwardedHost).split(',')[0].trim() : null;
  const host = forwardedHost || req.headers.host;
  const cleanPrefix = pathPrefix.startsWith('/') ? pathPrefix : `/${pathPrefix}`;
  return `${proto}://${host}${cleanPrefix}/${providerName}/callback`;
}

/**
 * Webspresso OAuth Plugin Factory
 * 
 * @param {Object} [options]
 * @param {OAuthClient} [options.client] - Optional pre-instantiated OAuthClient instance
 * @param {Record<string, Object>} [options.providers] - Provider configurations (google, github, etc.)
 * @param {string} [options.secret] - State token signing secret
 * @param {string} [options.pathPrefix='/auth'] - Base path prefix for OAuth routes
 * @param {boolean} [options.routes=true] - Mount automatic /:provider and /:provider/callback routes
 * @param {boolean} [options.pkce=true] - Enable RFC 7636 PKCE
 * @param {number} [options.stateTtlMs=600000] - State TTL in milliseconds (default 10 mins)
 * @param {string} [options.defaultReturnTo='/'] - Default redirect URL after successful login
 * @param {string} [options.failureRedirect='/login'] - Default redirect URL on failure
 * @param {string[]} [options.allowedRedirectOrigins] - Absolute origins `returnTo` may point to
 *   (default: none — only same-site paths such as '/dashboard' are honoured)
 * @param {Function} [options.findOrCreateUser] - (params: { provider, profile, tokens, stateData, req, res, db }) => Promise<User>
 * @param {Function} [options.onSuccess] - (params: { provider, user, profile, tokens, stateData, req, res, client }) => Promise<void|any>
 * @param {Function} [options.onError] - (params: { error, provider, req, res, client }) => Promise<void|any>
 * @param {Object} [options.db] - Optional Database instance
 * @returns {Object} Webspresso Plugin Definition
 */
function oauthPlugin(options = {}) {
  const {
    pathPrefix = '/auth',
    routes: mountRoutes = true,
    pkce = true,
    defaultReturnTo = '/',
    failureRedirect = '/login',
    stateTtlMs = 10 * 60 * 1000,
    providers = {},
    secret,
    allowedRedirectOrigins = [],
  } = options;

  // OAuthClient resolves OAUTH_SECRET / SESSION_SECRET and enforces a strong secret in production
  const client = options.client || createOAuthClient({
    secret,
    stateTtlMs,
    providers,
  });

  const allowedOrigins = new Set(
    (Array.isArray(allowedRedirectOrigins) ? allowedRedirectOrigins : [])
      .map((o) => {
        try { return new URL(o).origin; } catch { return null; }
      })
      .filter(Boolean)
  );

  /**
   * Only same-site paths or explicitly allowed origins may be used after login,
   * otherwise /auth/google?returnTo=https://evil.example becomes an open redirect.
   * @param {*} value
   * @returns {string}
   */
  function safeReturnTo(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return defaultReturnTo;
    // Same-site path: '/x' but not protocol-relative '//host' or '/\\host'
    if (value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') && !/[\r\n]/.test(value)) {
      return value;
    }
    try {
      const url = new URL(value);
      if ((url.protocol === 'https:' || url.protocol === 'http:') && allowedOrigins.has(url.origin)) {
        return url.href;
      }
    } catch {}
    return defaultReturnTo;
  }

  /**
   * Handle OAuth failure response
   */
  async function handleFailure(err, providerName, req, res, next) {
    if (typeof options.onError === 'function') {
      try {
        const hookResult = await options.onError({
          error: err,
          provider: providerName,
          req,
          res,
          client,
        });
        if (res.headersSent || hookResult === false) {
          return;
        }
      } catch (hookErr) {
        console.error('[oauthPlugin] onError hook error:', hookErr);
      }
    }

    const acceptsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('application/json')) || req.query.format === 'json';
    if (acceptsJson) {
      return res.status(400).json({
        error: err.code || 'OAUTH_ERROR',
        message: err.message,
        details: err.details || null,
      });
    }

    const failureBase = options.failureRedirect || failureRedirect;
    const url = new URL(failureBase, 'http://localhost');
    url.searchParams.set('error', err.code || 'oauth_failed');
    url.searchParams.set('message', err.message);

    const redirectTarget = `${url.pathname}${url.search}`;
    return res.redirect(redirectTarget);
  }

  /**
   * Handle OAuth success response
   */
  async function handleSuccess(result, req, res, next) {
    const { provider, user: profile, tokens, stateData } = result;

    let appUser = null;
    const db = req.db || options.db;
    if (typeof options.findOrCreateUser === 'function') {
      appUser = await options.findOrCreateUser({
        provider,
        profile,
        tokens,
        stateData,
        req,
        res,
        db,
      });
    }

    const effectiveUser = appUser || profile;

    if (typeof options.onSuccess === 'function') {
      const hookResult = await options.onSuccess({
        provider,
        user: effectiveUser,
        profile,
        tokens,
        stateData,
        req,
        res,
        client,
      });

      if (res.headersSent || hookResult === false) {
        return;
      }
    }

    // Default Session / Dual-auth login integration
    if (effectiveUser) {
      req.user = effectiveUser;
      if (req.auth && typeof req.auth.login === 'function') {
        try {
          await req.auth.login(effectiveUser);
        } catch (authErr) {
          console.warn('[oauthPlugin] req.auth.login failed:', authErr.message);
        }
      }
    }

    // JSON response for API/mobile clients
    const acceptsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('application/json')) || req.query.format === 'json';
    if (acceptsJson) {
      let jwtToken = undefined;
      if (req.auth && typeof req.auth.generateUserToken === 'function' && effectiveUser) {
        try {
          jwtToken = req.auth.generateUserToken(effectiveUser);
        } catch {}
      }

      return res.json({
        success: true,
        provider,
        user: effectiveUser,
        token: jwtToken,
        tokens,
      });
    }

    const targetUrl = safeReturnTo(stateData?.returnTo);
    return res.redirect(targetUrl);
  }

  return {
    name: 'oauth',
    version: '1.0.0',
    description: 'Zero-dependency OAuth 2.0 & Social Login plugin for Webspresso',

    api: {
      client,
      getProvider: (name) => client.getProvider(name),
      getProviderNames: () => client.getProviderNames(),
      getAuthorizationUrl: (provider, opts) => client.getAuthorizationUrl(provider, opts),
      exchangeCode: (provider, params) => client.exchangeCode(provider, params),
      fetchUserProfile: (provider, tokens) => client.fetchUserProfile(provider, tokens),
      handleCallback: (provider, params) => client.handleCallback(provider, params),
    },

    register(ctx) {
      // 1. Attach req.oauth and helper methods to every incoming request
      ctx.app.use((req, res, next) => {
        req.oauth = client;

        req.getOAuthAuthorizationUrl = (providerName, opts = {}) => {
          const providerConfig = client.getProvider(providerName);
          const redirectUri = opts.redirectUri || resolveRedirectUri(req, providerName, providerConfig, pathPrefix);
          return client.getAuthorizationUrl(providerName, {
            redirectUri,
            pkce,
            ...opts,
          });
        };

        req.handleOAuthCallback = (providerName, params = {}) => {
          const providerConfig = client.getProvider(providerName);
          const redirectUri = params.redirectUri || resolveRedirectUri(req, providerName, providerConfig, pathPrefix);
          return client.handleCallback(providerName, {
            redirectUri,
            ...params,
          });
        };

        next();
      });

      // 2. Register named route middleware: middleware: ['oauth']
      if (ctx.middlewares) {
        ctx.middlewares.oauth = (providerName) => async (req, res, next) => {
          req.oauthProvider = providerName;
          next();
        };
      }

      // 3. Register template helper: fsy.oauthUrl('google', { returnTo: '/profile' })
      ctx.addHelper('oauthUrl', (providerName, helperOpts = {}) => {
        const cleanPrefix = pathPrefix.startsWith('/') ? pathPrefix : `/${pathPrefix}`;
        const base = `${cleanPrefix}/${providerName}`;
        const params = new URLSearchParams();
        if (helperOpts.returnTo) params.set('returnTo', helperOpts.returnTo);
        if (helperOpts.scope) {
          params.set('scope', Array.isArray(helperOpts.scope) ? helperOpts.scope.join(' ') : helperOpts.scope);
        }
        const qs = params.toString();
        return qs ? `${base}?${qs}` : base;
      });
    },

    onRoutesReady(ctx) {
      if (!mountRoutes) return;

      const cleanPrefix = pathPrefix.startsWith('/') ? pathPrefix : `/${pathPrefix}`;

      const OAUTH_NONCE_COOKIE = '__ws_oauth_nonce';
      const crypto = require('crypto');
      const { safeCompare } = require('../../core/utils/crypto');

      function readCookieValue(req, name) {
        if (req.cookies && typeof req.cookies[name] === 'string') {
          return req.cookies[name];
        }
        const header = req.headers?.cookie;
        if (typeof header !== 'string') return null;
        for (const part of header.split(';')) {
          const eqIdx = part.indexOf('=');
          if (eqIdx === -1) continue;
          const k = part.slice(0, eqIdx).trim();
          if (k === name) {
            try {
              return decodeURIComponent(part.slice(eqIdx + 1).trim());
            } catch {
              return null;
            }
          }
        }
        return null;
      }

      // Initiation Route: GET /auth/:provider
      ctx.addRoute('get', `${cleanPrefix}/:provider`, async (req, res, next) => {
        const providerName = req.params.provider;
        if (!client.getProviderNames().includes(providerName)) {
          return next();
        }

        try {
          const providerConfig = client.getProvider(providerName);
          const redirectUri = resolveRedirectUri(req, providerName, providerConfig, pathPrefix);

          const returnTo = safeReturnTo(req.query.returnTo || req.query.redirect);
          const extraState = req.query.state ? { customState: req.query.state } : {};
          const csrfNonce = crypto.randomBytes(16).toString('hex');
          const stateData = {
            returnTo,
            _nonce: csrfNonce,
            ...extraState,
          };

          if (req.session) {
            req.session[OAUTH_NONCE_COOKIE] = csrfNonce;
          }

          if (typeof res.cookie === 'function') {
            const isSecure = Boolean(req.secure || process.env.NODE_ENV === 'production');
            res.cookie(OAUTH_NONCE_COOKIE, csrfNonce, {
              httpOnly: true,
              sameSite: 'lax',
              secure: isSecure,
              maxAge: 10 * 60 * 1000,
              path: cleanPrefix,
            });
          }

          const scopes = req.query.scope ? req.query.scope.split(/[\s,]+/) : undefined;

          const { url } = client.getAuthorizationUrl(providerName, {
            redirectUri,
            scopes,
            stateData,
            pkce,
          });

          return res.redirect(url);
        } catch (err) {
          return handleFailure(err, providerName, req, res, next);
        }
      });

      // Callback Route: GET /auth/:provider/callback
      ctx.addRoute('get', `${cleanPrefix}/:provider/callback`, async (req, res, next) => {
        const providerName = req.params.provider;
        if (!client.getProviderNames().includes(providerName)) {
          return next();
        }

        // Provider reported error (e.g. user cancelled)
        if (req.query.error) {
          const errorMsg = req.query.error_description || req.query.error;
          const oauthErr = new OAuthError(
            `OAuth error from ${providerName}: ${errorMsg}`,
            req.query.error,
            req.query
          );
          return handleFailure(oauthErr, providerName, req, res, next);
        }

        const { code, state } = req.query;
        if (!code || !state) {
          const missingErr = new OAuthError(
            'Missing OAuth authorization code or state parameter',
            'INVALID_CALLBACK'
          );
          return handleFailure(missingErr, providerName, req, res, next);
        }

        try {
          const providerConfig = client.getProvider(providerName);
          const redirectUri = resolveRedirectUri(req, providerName, providerConfig, pathPrefix);

          const result = await client.handleCallback(providerName, {
            code,
            state,
            redirectUri,
          });

          // Verify browser-bound CSRF nonce (fail-closed)
          // Note: OAuthClient.handleCallback() returns state payload in `result.stateData`
          const stateObj = (result && (result.stateData || result.state)) || {};
          const expectedNonce = typeof stateObj._nonce === 'string' && stateObj._nonce.length > 0
            ? stateObj._nonce
            : null;
          const cookieNonce = readCookieValue(req, OAUTH_NONCE_COOKIE);
          const sessionNonce = (req.session && typeof req.session[OAUTH_NONCE_COOKIE] === 'string')
            ? req.session[OAUTH_NONCE_COOKIE]
            : null;
          const boundNonce = cookieNonce || sessionNonce;

          if (typeof res.clearCookie === 'function' && (cookieNonce || expectedNonce)) {
            res.clearCookie(OAUTH_NONCE_COOKIE, {
              path: cleanPrefix,
              httpOnly: true,
              sameSite: 'lax',
              secure: Boolean(req.secure || process.env.NODE_ENV === 'production'),
            });
          }
          if (req.session && OAUTH_NONCE_COOKIE in req.session) {
            delete req.session[OAUTH_NONCE_COOKIE];
          }

          if (expectedNonce || boundNonce) {
            if (!expectedNonce || !boundNonce || !safeCompare(String(boundNonce), String(expectedNonce))) {
              throw new OAuthError('OAuth CSRF state mismatch', 'CSRF_MISMATCH');
            }
          }

          return handleSuccess(result, req, res, next);
        } catch (err) {
          return handleFailure(err, providerName, req, res, next);
        }
      });
    },
  };
}

oauthPlugin.oauthPlugin = oauthPlugin;
oauthPlugin.OAuthClient = OAuthClient;
oauthPlugin.OAuthError = OAuthError;
oauthPlugin.createOAuthClient = createOAuthClient;

module.exports = oauthPlugin;
module.exports.oauthPlugin = oauthPlugin;
module.exports.OAuthClient = OAuthClient;
module.exports.OAuthError = OAuthError;
module.exports.createOAuthClient = createOAuthClient;
