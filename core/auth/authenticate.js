'use strict';

/**
 * Webspresso Auth - Framework-Agnostic Request Authenticator
 * Resolves user identity from Bearer JWT header, session, or remember-me token
 * @module core/auth/authenticate
 */

/**
 * Authenticate incoming request using the AuthManager
 * Populates req.user, req.auth, req.token, req.jwtPayload
 * @param {Object} req - Request object (requires headers, cookies, session)
 * @param {Object} [res] - Response object (for remember-me cookie update)
 * @param {import('./manager').AuthManager} authManager
 * @returns {Promise<Object|null>} The authenticated user or null
 */
async function authenticateRequest(req, res, authManager) {
  if (!authManager) return null;

  // Initialize req.user as null
  req.user = null;

  // Create request-bound auth helper only when not already provided lazily on req prototype
  if (res && !req.res) req.res = res;
  if (!('auth' in req) && typeof authManager.createRequestAuth === 'function') {
    req.auth = authManager.createRequestAuth(req, res);
  }

  // 1. Check Bearer JWT token header first (case-insensitive per RFC 6750)
  const authHeader = req.headers?.authorization || req.headers?.Authorization;
  if (authHeader) {
    let token = null;
    if (authHeader.startsWith('Bearer ') || authHeader.startsWith('bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (/^Bearer\s+/i.test(authHeader)) {
      token = authHeader.replace(/^Bearer\s+/i, '').trim();
    }
    if (token !== null) {
      try {
        const payload = authManager.verifyJwt(token);
        req.token = token;
        req.jwtPayload = payload;
        if (payload.id && typeof authManager.findUserById === 'function') {
          const user = await authManager.findUserById(payload.id);
          req.user = user || null;
        } else {
          req.user = payload;
        }
        return req.user;
      } catch (jwtErr) {
        // Invalid or expired JWT token header
      }
    }
  }

  // 2. Try to load user from session if not authenticated by JWT
  if (!req.user && !req._wsLazySession && req.session?.userId) {
    let isSessionValid = true;
    if (authManager.sessionManager && req.sessionID) {
      isSessionValid = await authManager.isSessionValid(req.sessionID, req.session.userId);
    }

    if (!isSessionValid) {
      delete req.session.userId;
      delete req.session.loggedInAt;
      delete req.session.twoFactorVerified;
      delete req.session.twoFactorPending;
      delete req.session.twoFactorUserId;
      // Preserve isolated admin panel session if present
      if (req.session.adminUser) {
        if (typeof req.session.save === 'function') {
          req.session.save(() => {});
        }
      } else if (typeof req.session.destroy === 'function') {
        req.session.destroy(() => {});
      }
    } else {
      const user = await authManager.findUserById(req.session.userId);
      if (user) {
        req.user = user;
        if (req.sessionID && authManager.sessionManager) {
          authManager.touchSession(req.sessionID).catch(() => {});
        }
        return req.user;
      } else {
        delete req.session.userId;
        delete req.session.loggedInAt;
        delete req.session.twoFactorVerified;
        delete req.session.twoFactorPending;
        delete req.session.twoFactorUserId;
      }
    }
  }

  // 3. If no user in session or JWT, try remember-me token
  if (!req.user && authManager.rememberTokens && typeof authManager.verifyRememberToken === 'function') {
    const user = await authManager.verifyRememberToken(req, res);
    if (user) {
      // Regenerate session BEFORE attaching req.user to prevent session fixation
      if (req.session && typeof req.session.regenerate === 'function') {
        const preservedAdminUser = req.session.adminUser;
        try {
          await new Promise((resolve, reject) => {
            req.session.regenerate((err) => {
              if (err) {
                reject(err);
              } else {
                if (preservedAdminUser !== undefined) {
                  req.session.adminUser = preservedAdminUser;
                }
                resolve();
              }
            });
          });
        } catch (_) {
          // Fail closed if session regeneration fails
          return null;
        }
      }

      if (req.session) {
        delete req.session.twoFactorVerified;
        delete req.session.twoFactorPending;
        delete req.session.twoFactorUserId;
        req.session.userId = user.id;
        req.session.loggedInAt = Date.now();
      }
      req.user = user;
      if (req.sessionID && authManager.sessionManager) {
        authManager.trackSession(req.sessionID, user.id, req).catch(() => {});
      }
      return req.user;
    }
  }

  return req.user;
}

module.exports = { authenticateRequest };
