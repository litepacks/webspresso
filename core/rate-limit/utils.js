/**
 * Webspresso Core Rate Limit Utilities
 * @module core/rate-limit/utils
 */

'use strict';

const { getClientIp } = require('../utils/ip');
const { parseDurationMs } = require('../utils/time');

/**
 * Parse window duration string or number into milliseconds.
 * Delegates to centralized `core/utils/time.parseDurationMs`.
 * Supports: 500, '500ms', '10s', '1m', '15m', '1h', '1d', '1w'
 * @param {string|number} window
 * @returns {number} duration in milliseconds
 */
function parseWindow(window) {
  return Math.floor(
    parseDurationMs(window, 60000, { defaultUnit: 'ms', allowZero: false, strict: true })
  );
}

/**
 * Extract client IP address from incoming request with safe reverse proxy support.
 * Delegates to the centralized `core/utils/ip.getClientIp` contract.
 * Respects `options.trustProxy`, `options.trustedCdnHeader`, and Express `req.app.get('trust proxy')`.
 *
 * @param {Object} req
 * @param {Object} [options]
 * @param {boolean|number|string|string[]|Function} [options.trustProxy]
 * @param {string|string[]} [options.trustedCdnHeader]
 * @returns {string} client IP
 */
function extractClientIp(req, options = {}) {
  const ip = getClientIp(req, '127.0.0.1', options);
  if (typeof ip === 'string' && ip.trim()) {
    return ip.trim().replace(/^::ffff:/i, '');
  }
  return '127.0.0.1';
}

/**
 * Format reset time as seconds remaining from current timestamp
 * @param {Date|number} resetTime
 * @returns {number} seconds until reset
 */
function formatResetSeconds(resetTime) {
  const targetTime = resetTime instanceof Date ? resetTime.getTime() : Number(resetTime);
  const diffMs = targetTime - Date.now();
  return Math.max(0, Math.ceil(diffMs / 1000));
}

module.exports = {
  parseWindow,
  extractClientIp,
  formatResetSeconds,
};
