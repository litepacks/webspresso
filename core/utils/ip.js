'use strict';

/**
 * Parse an X-Forwarded-For header (string or string[]) into a flat array of trimmed non-empty IPs.
 * @param {string|string[]} forwarded
 * @returns {string[]}
 */
function parseForwardedFor(forwarded) {
  if (!forwarded) return [];
  const rawList = Array.isArray(forwarded) ? forwarded : [forwarded];
  const ips = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    for (const part of item.split(',')) {
      const trimmed = part.trim();
      if (trimmed) ips.push(trimmed);
    }
  }
  return ips;
}

/**
 * Extract socket/peer IP address from req (ignoring spoofable proxy headers).
 * @param {Object} req
 * @param {any} defaultFallback
 * @returns {any}
 */
function getDirectIp(req, defaultFallback) {
  if (req.ip && typeof req.ip === 'string') {
    const trimmed = req.ip.trim();
    if (trimmed) return trimmed;
  }

  const connAddr = req.connection && req.connection.remoteAddress;
  if (connAddr && typeof connAddr === 'string') {
    const trimmed = connAddr.trim();
    if (trimmed) return trimmed;
  }

  const sockAddr = req.socket && req.socket.remoteAddress;
  if (sockAddr && typeof sockAddr === 'string') {
    const trimmed = sockAddr.trim();
    if (trimmed) return trimmed;
  }

  const infoAddr = req.info && req.info.remoteAddress;
  if (infoAddr && typeof infoAddr === 'string') {
    const trimmed = infoAddr.trim();
    if (trimmed) return trimmed;
  }

  return defaultFallback;
}

/**
 * Universal Client IP Extraction Utility
 * Safely extracts client IP address with proxy trust validation, right-to-left hop counting,
 * header normalizations, and customizable fallbacks.
 *
 * Security behavior:
 * - Respects `options.trustProxy` or Express `req.app.get('trust proxy')`.
 * - When `trustProxy` is `false` / `0`, ignores `X-Forwarded-For` and `X-Real-IP`.
 * - When `trustProxy` is a positive number (e.g. `1`), uses Express `req.ip` or counts hops
 *   from the RIGHT of `X-Forwarded-For` so attacker-prepended leftmost entries cannot spoof IP.
 * - When `trustProxy` is a CIDR/subnet string (e.g. `'loopback'`), array, or predicate function,
 *   defers to Express `req.ip` (evaluated by `proxy-addr`) instead of trusting raw headers.
 *
 * @param {Object} [req] - Express / Node.js HTTP request object
 * @param {any} [fallback='127.0.0.1'] - Fallback value or options object `{ trustProxy, fallback }`
 * @param {Object} [maybeOptions] - Optional settings `{ trustProxy?: boolean | number | string | string[] | Function }`
 * @returns {any}
 */
function getClientIp(req, fallback, maybeOptions) {
  let defaultFallback = '127.0.0.1';
  let options = null;

  if (
    arguments.length === 2
    && fallback
    && typeof fallback === 'object'
    && !Array.isArray(fallback)
    && ('trustProxy' in fallback || 'fallback' in fallback)
  ) {
    options = fallback;
    defaultFallback = 'fallback' in options ? options.fallback : '127.0.0.1';
  } else {
    if (arguments.length > 1) defaultFallback = fallback;
    if (arguments.length > 2 && maybeOptions && typeof maybeOptions === 'object') {
      options = maybeOptions;
    }
  }

  if (!req || typeof req !== 'object') {
    return defaultFallback;
  }

  const headers = req.headers;
  const hasApp = Boolean(req.app && typeof req.app.get === 'function');
  const trustProxySetting = (options && options.trustProxy !== undefined)
    ? options.trustProxy
    : (hasApp ? req.app.get('trust proxy') : true);

  // Untrusted proxy: NEVER read X-Forwarded-For / X-Real-IP
  if (!trustProxySetting) {
    return getDirectIp(req, defaultFallback);
  }

  // Subnet/CIDR string (e.g. 'loopback'), array, or function:
  // Defer to Express's proxy-addr evaluated req.ip (never bypass CIDR check via raw XFF)
  if (
    typeof trustProxySetting === 'string'
    || Array.isArray(trustProxySetting)
    || typeof trustProxySetting === 'function'
  ) {
    return getDirectIp(req, defaultFallback);
  }

  // Numeric hop count (e.g. trustProxy: 1):
  // If Express already computed req.ip via proxy-addr, prefer req.ip;
  // otherwise count hops from the RIGHT of X-Forwarded-For to prevent leftmost spoofing.
  if (typeof trustProxySetting === 'number') {
    if (!Number.isFinite(trustProxySetting) || trustProxySetting <= 0) {
      return getDirectIp(req, defaultFallback);
    }

    if (hasApp && req.ip && typeof req.ip === 'string' && req.ip.trim()) {
      return req.ip.trim();
    }

    let forwarded = headers ? (headers['x-forwarded-for'] || headers['X-Forwarded-For']) : undefined;
    if (!forwarded && typeof req.get === 'function') {
      forwarded = req.get('x-forwarded-for');
    }
    const ips = parseForwardedFor(forwarded);
    if (ips.length > 0) {
      const idx = Math.max(0, ips.length - Math.floor(trustProxySetting));
      return ips[idx];
    }

    let realIp = headers ? (headers['x-real-ip'] || headers['X-Real-IP']) : undefined;
    if (!realIp && typeof req.get === 'function') {
      realIp = req.get('x-real-ip');
    }
    if (realIp && typeof realIp === 'string' && realIp.trim()) {
      return realIp.trim();
    }

    return getDirectIp(req, defaultFallback);
  }

  // trustProxySetting === true: trust proxy headers
  let forwarded = headers ? (headers['x-forwarded-for'] || headers['X-Forwarded-For']) : undefined;
  if (!forwarded && typeof req.get === 'function') {
    forwarded = req.get('x-forwarded-for');
  }
  const ips = parseForwardedFor(forwarded);
  if (ips.length > 0) {
    return ips[0];
  }

  let realIp = headers ? (headers['x-real-ip'] || headers['X-Real-IP']) : undefined;
  if (!realIp && typeof req.get === 'function') {
    realIp = req.get('x-real-ip');
  }
  if (realIp && typeof realIp === 'string') {
    const trimmed = realIp.trim();
    if (trimmed) return trimmed;
  }

  return getDirectIp(req, defaultFallback);
}

module.exports = {
  getClientIp,
};
