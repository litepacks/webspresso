/**
 * Admin Panel Auth & Profile API Handlers
 * Extracted from plugins/admin-panel/api.js for modular maintainability.
 * @module plugins/admin-panel/handlers/auth
 */

const { sanitizeForOutput } = require('../../../core/orm/utils');
const { checkAdminExists, setupAdmin, login, logout } = require('../auth');

function createAuthHandlers({ AdminUserRepo, hashPassword, comparePassword, rateLimiter, getModelFromDb }) {
  /**
   * Check if admin user exists
   */
    async function checkHandler(req, res) {
    try {
      if (!AdminUserRepo) {
        return res.json({ exists: false });
      }
      const exists = await checkAdminExists(AdminUserRepo);
      res.json({ exists });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Setup first admin user
   */
  async function setupHandler(req, res) {
    try {
      if (!AdminUserRepo || !hashPassword) {
        return res.status(500).json({ error: 'Admin user system not initialized' });
      }

      const { email, password, name } = req.body;

      if (!email || !password || !name) {
        return res.status(400).json({ error: 'Email, password, and name are required' });
      }

      const admin = await setupAdmin(AdminUserRepo, { email, password, name }, hashPassword);
      
      // Regenerate session ID to prevent session fixation while preserving any public site session keys
      if (req.session && typeof req.session.regenerate === 'function') {
        const preserved = {};
        for (const key of Object.keys(req.session)) {
          if (key !== 'cookie' && key !== 'adminUser') {
            preserved[key] = req.session[key];
          }
        }
        await new Promise((resolve, reject) => {
          req.session.regenerate((err) => {
            if (err) return reject(err);
            Object.assign(req.session, preserved);
            req.session.adminUser = admin;
            resolve();
          });
        });
      } else if (req.session) {
        req.session.adminUser = admin;
      }
      
      res.json({ success: true, user: admin });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  }

  /**
   * Login handler
   */
  async function loginHandler(req, res) {
    try {
      const blockStatus = rateLimiter.isBlocked(req);
      if (blockStatus.blocked) {
        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', String(blockStatus.retryAfter));
        }
        return res.status(429).json({
          error: blockStatus.message,
          retryAfter: blockStatus.retryAfter,
        });
      }

      if (!AdminUserRepo || !comparePassword) {
        return res.status(500).json({ error: 'Admin user system not initialized' });
      }

      const { email, password } = req.body || {};

      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required' });
      }

      const user = await login(AdminUserRepo, email, password, comparePassword);

      if (!user) {
        rateLimiter.recordFailure(req);
        return res.status(401).json({ error: 'Invalid credentials' });
      }

      rateLimiter.recordSuccess(req);

      // Regenerate session ID to prevent session fixation while preserving any public site session keys
      if (req.session && typeof req.session.regenerate === 'function') {
        const preserved = {};
        for (const key of Object.keys(req.session)) {
          if (key !== 'cookie' && key !== 'adminUser') {
            preserved[key] = req.session[key];
          }
        }
        await new Promise((resolve, reject) => {
          req.session.regenerate((err) => {
            if (err) return reject(err);
            Object.assign(req.session, preserved);
            req.session.adminUser = user;
            resolve();
          });
        });
      } else {
        req.session.adminUser = user;
      }

      res.json({ success: true, user });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Logout handler
   */
  async function logoutHandler(req, res) {
    try {
      await logout(req, res);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Get current user
   */
  function meHandler(req, res) {
    if (req.session && req.session.adminUser) {
      res.json({ user: req.session.adminUser });
    } else {
      res.status(401).json({ error: 'Not authenticated' });
    }
  }

  /**
   * Update current user profile
   */
  async function updateProfileHandler(req, res) {
    try {
      if (!req.session || !req.session.adminUser) {
        return res.status(401).json({ error: 'Not authenticated' });
      }

      const userId = req.session.adminUser.id;
      const { name, email, currentPassword, newPassword } = req.body || {};

      if (!AdminUserRepo) {
        return res.status(500).json({ error: 'Admin user system not initialized' });
      }

      const user = await AdminUserRepo.findById(userId);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      const updateData = {};

      if (name && typeof name === 'string' && name.trim()) {
        updateData.name = name.trim();
      }

      if (email && typeof email === 'string' && email.trim() && email.trim() !== user.email) {
        const existing = await AdminUserRepo.query().where('email', email.trim()).whereNot('id', userId).first();
        if (existing) {
          return res.status(400).json({ error: 'Email is already in use by another user' });
        }
        updateData.email = email.trim();
      }

      if (newPassword) {
        if (!currentPassword) {
          return res.status(400).json({ error: 'Current password is required to set a new password' });
        }
        if (!comparePassword) {
          return res.status(500).json({ error: 'Password comparison helper not available' });
        }
        const isValid = await comparePassword(currentPassword, user.password);
        if (!isValid) {
          return res.status(400).json({ error: 'Current password is incorrect' });
        }
        if (typeof newPassword !== 'string' || newPassword.length < 6) {
          return res.status(400).json({ error: 'New password must be at least 6 characters long' });
        }
        updateData.password = await hashPassword(newPassword, 10);
      }

      if (Object.keys(updateData).length > 0) {
        await AdminUserRepo.update(userId, updateData);
      }

      const updatedUser = await AdminUserRepo.findById(userId);
      const sanitized = sanitizeForOutput(updatedUser, getModelFromDb('AdminUser') || { hidden: ['password'] });
      if (sanitized) delete sanitized.password;

      req.session.adminUser = {
        ...req.session.adminUser,
        name: updatedUser.name,
        email: updatedUser.email,
      };

      res.json({ success: true, user: sanitized });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  return {
    checkHandler,
    setupHandler,
    loginHandler,
    logoutHandler,
    meHandler,
    updateProfileHandler,
  };
}

module.exports = { createAuthHandlers };
