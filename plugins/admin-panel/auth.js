/**
 * Authentication Middleware
 * Session-based authentication for admin panel
 * @module plugins/admin-panel/auth
 */

/**
 * Check if admin user exists in database
 * @param {Object} adminUserRepo - AdminUser repository
 * @returns {Promise<boolean>}
 */
async function checkAdminExists(adminUserRepo) {
  try {
    const count = await adminUserRepo.count();
    return count > 0;
  } catch (error) {
    // Table might not exist yet
    return false;
  }
}

let _setupAdminLock = Promise.resolve();

/**
 * Create first admin user
 * @param {Object} adminUserRepo - AdminUser repository
 * @param {Object} data - User data { email, password, name }
 * @param {Function} hashPassword - Password hashing function (bcrypt)
 * @returns {Promise<Object>} Created admin user
 */
async function setupAdmin(adminUserRepo, data, hashPassword) {
  const { email, password, name } = data;
  
  if (!email || !password || !name) {
    throw new Error('Email, password, and name are required');
  }

  // Hash password before acquiring lock so the critical section stays minimal
  const hashedPassword = await hashPassword(password, 10);

  let releaseLock;
  const prevLock = _setupAdminLock;
  _setupAdminLock = new Promise((resolve) => {
    releaseLock = resolve;
  });

  await prevLock;
  try {
    // Check if admin already exists
    const exists = await checkAdminExists(adminUserRepo);
    if (exists) {
      throw new Error('Admin user already exists');
    }

    // Create admin user
    const admin = await adminUserRepo.create({
      email,
      password: hashedPassword,
      name,
      role: 'admin',
      active: true,
    });

    // Remove password from response
    delete admin.password;

    return admin;
  } finally {
    releaseLock();
  }
}

/**
 * Verify password against hash
 * @param {string} password - Plain password
 * @param {string} hash - Hashed password
 * @param {Function} compare - Password comparison function (bcrypt.compare)
 * @returns {Promise<boolean>}
 */
async function verifyPassword(password, hash, compare) {
  return await compare(password, hash);
}

// Precomputed dummy hashes matching either bcrypt or native scrypt fallback to mitigate timing attacks
const DUMMY_BCRYPT_HASH = '$2b$10$wKzS8Vp0qXn8mY2bQv5eUu6R.kZbN8vA8Y7o7u4d1w2x3y4z5a6b7';
const DUMMY_SCRYPT_HASH = `${'0'.repeat(32)}:${'0'.repeat(128)}`;
let _hasBcrypt = false;
try {
  require.resolve('bcrypt');
  _hasBcrypt = true;
} catch {
  try {
    require.resolve('bcryptjs');
    _hasBcrypt = true;
  } catch {
    _hasBcrypt = false;
  }
}
const DUMMY_HASH = _hasBcrypt ? DUMMY_BCRYPT_HASH : DUMMY_SCRYPT_HASH;

/**
 * Login user and set session
 * @param {Object} adminUserRepo - AdminUser repository
 * @param {string} email - User email
 * @param {string} password - User password
 * @param {Function} compare - Password comparison function
 * @returns {Promise<Object|null>} User object or null if invalid
 */
async function login(adminUserRepo, email, password, compare) {
  // Find user by email
  const user = await adminUserRepo.query().where('email', email).first();
  
  if (!user || !user.active) {
    if (typeof compare === 'function') {
      try {
        await Promise.resolve(compare(password, DUMMY_HASH));
      } catch {
        // Ignore timing dummy comparison errors
      }
    }
    return null;
  }

  // Verify password
  const isValid = await verifyPassword(password, user.password, compare);
  
  if (!isValid) {
    return null;
  }

  // Remove password from response
  const { password: _, ...userWithoutPassword } = user;
  
  return userWithoutPassword;
}

/**
 * Logout user (clear session)
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @returns {Promise<void>}
 */
async function logout(req, res) {
  return new Promise((resolve, reject) => {
    if (!req || !req.session) {
      return resolve();
    }
    const hasPublicSession = Boolean(req.session.userId || req.session.user);
    if (hasPublicSession || typeof req.session.destroy !== 'function') {
      // Preserve public site session isolation — only remove adminUser
      delete req.session.adminUser;
      if (typeof req.session.save === 'function') {
        req.session.save((err) => (err ? reject(err) : resolve()));
      } else {
        resolve();
      }
      return;
    }
    req.session.destroy((err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

/**
 * Require authentication middleware
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @param {Function} next - Express next
 */
function requireAuth(req, res, next) {
  if (req.session && req.session.adminUser) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const headers = req.headers || {};
      const secFetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();
      if (secFetchSite === 'cross-site') {
        return res.status(403).json({ error: 'Forbidden: Cross-site request blocked' });
      }
      const origin = headers.origin;
      const host = headers.host;
      if (origin && host) {
        try {
          const parsedOrigin = new URL(origin);
          if (parsedOrigin.host !== host) {
            return res.status(403).json({ error: 'Forbidden: Cross-origin request blocked' });
          }
        } catch (_) {
          return res.status(403).json({ error: 'Forbidden: Invalid Origin header' });
        }
      }
    }
    return next();
  }
  
  // If it's an API request, return JSON error
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  // Otherwise redirect to login (handled by frontend)
  return res.status(401).json({ error: 'Unauthorized', redirect: '/_admin/login' });
}

/**
 * Optional auth middleware (doesn't fail if not authenticated)
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @param {Function} next - Express next
 */
function optionalAuth(req, res, next) {
  // Just pass through, frontend will handle auth state
  next();
}

module.exports = {
  checkAdminExists,
  setupAdmin,
  verifyPassword,
  login,
  logout,
  requireAuth,
  optionalAuth,
};
