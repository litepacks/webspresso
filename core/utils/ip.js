'use strict';

/**
 * Normalize IPv4-mapped IPv6 addresses (e.g. `::ffff:127.0.0.1` -> `127.0.0.1`).
 * @param {string} ip
 * @returns {string}
 */
function stripIpv4MappedPrefix(ip) {
  if (typeof ip !== 'string') return '';
  return ip.replace(/^::ffff:/i, '');
}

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
 * Case-insensitive header lookup supporting Express (`req.headers`, `req.get`),
 * Hono (`req.header`), and plain request mocks.
 * @param {Object} req
 * @param {string} name
 * @returns {string|string[]|undefined}
 */
function getHeader(req, name) {
  if (!req || !name || typeof name !== 'string') return undefined;
  const lower = name.toLowerCase();
  const headers = req.headers;
  if (headers && typeof headers === 'object') {
    if (headers[lower] !== undefined) return headers[lower];
    if (headers[name] !== undefined) return headers[name];
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) {
        return headers[key];
      }
    }
  }
  if (typeof req.get === 'function') {
    const val = req.get(lower);
    if (val !== undefined && val !== null) return val;
  }
  if (typeof req.header === 'function') {
    const val = req.header(lower);
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

/**
 * Extract an explicitly opted-in CDN header IP (e.g. `CF-Connecting-IP`, `True-Client-IP`, `Fastly-Client-IP`).
 * Only called when proxy trust is already established and `trustedCdnHeader` is explicitly configured.
 * @param {Object} req
 * @param {string|string[]|undefined} trustedCdnHeader
 * @returns {string|null}
 */
function getTrustedCdnIp(req, trustedCdnHeader) {
  if (!trustedCdnHeader) return null;
  const headerNames = Array.isArray(trustedCdnHeader) ? trustedCdnHeader : [trustedCdnHeader];
  for (const headerName of headerNames) {
    if (typeof headerName !== 'string' || !headerName.trim()) continue;
    const raw = getHeader(req, headerName.trim());
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string' && item.trim()) {
          return item.trim();
        }
      }
    } else if (typeof raw === 'string' && raw.trim()) {
      return raw.trim();
    }
  }
  return null;
}

/**
 * Extract raw peer socket remote address (ignoring req.ip and proxy headers).
 * @param {Object} req
 * @returns {string|null}
 */
function getPeerSocketIp(req) {
  const connAddr = req.connection && req.connection.remoteAddress;
  if (connAddr && typeof connAddr === 'string' && connAddr.trim()) {
    return connAddr.trim();
  }

  const sockAddr = req.socket && req.socket.remoteAddress;
  if (sockAddr && typeof sockAddr === 'string' && sockAddr.trim()) {
    return sockAddr.trim();
  }

  const infoAddr = req.info && req.info.remoteAddress;
  if (infoAddr && typeof infoAddr === 'string' && infoAddr.trim()) {
    return infoAddr.trim();
  }

  return null;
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

  const peerIp = getPeerSocketIp(req);
  if (peerIp) return peerIp;

  return defaultFallback;
}

/**
 * Parse a dotted-quad IPv4 address into an unsigned 32-bit integer, or null if invalid.
 * @param {string} ip
 * @returns {number|null}
 */
function parseIpv4Int(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (let i = 0; i < 4; i++) {
    if (!/^\d+$/.test(parts[i])) return null;
    const octet = Number(parts[i]);
    if (octet < 0 || octet > 255) return null;
    num = ((num << 8) | octet) >>> 0;
  }
  return num;
}

/**
 * Test whether an IPv4 address belongs to an IPv4 CIDR block (e.g. `10.0.0.0/8`).
 * @param {string} ip
 * @param {string} cidr
 * @returns {boolean}
 */
function matchIpv4Cidr(ip, cidr) {
  const slashIdx = cidr.indexOf('/');
  if (slashIdx === -1) return false;
  const base = cidr.slice(0, slashIdx).trim();
  const prefixStr = cidr.slice(slashIdx + 1).trim();
  if (!/^\d+$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return false;
  const ipInt = parseIpv4Int(ip);
  const baseInt = parseIpv4Int(base);
  if (ipInt === null || baseInt === null) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

/**
 * Evaluate a single Express-compatible trust-proxy subnet/IP rule against an IP.
 * Supports `'loopback'`, `'linklocal'`, `'uniquelocal'`, exact IPs, and IPv4 CIDRs.
 * @param {string} rawIp
 * @param {string} rule
 * @returns {boolean}
 */
function matchesSubnetRule(rawIp, rule) {
  if (!rawIp || !rule) return false;
  const ip = stripIpv4MappedPrefix(rawIp.trim()).toLowerCase();
  const normalizedRule = stripIpv4MappedPrefix(rule.trim()).toLowerCase();
  if (!ip || !normalizedRule) return false;

  if (normalizedRule === 'loopback') {
    return ip === '::1' || ip === '127.0.0.1' || matchIpv4Cidr(ip, '127.0.0.0/8');
  }
  if (normalizedRule === 'linklocal') {
    return matchIpv4Cidr(ip, '169.254.0.0/16') || ip.startsWith('fe80:');
  }
  if (normalizedRule === 'uniquelocal') {
    return (
      matchIpv4Cidr(ip, '10.0.0.0/8')
      || matchIpv4Cidr(ip, '172.16.0.0/12')
      || matchIpv4Cidr(ip, '192.168.0.0/16')
      || ip.startsWith('fc')
      || ip.startsWith('fd')
    );
  }
  if (normalizedRule.includes('/')) {
    return matchIpv4Cidr(ip, normalizedRule);
  }
  return ip === normalizedRule;
}

/**
 * Evaluate whether a proxy peer IP is trusted under string, string[], or Function trustProxy settings.
 * @param {string} peerIp
 * @param {string|string[]|Function} trustProxySetting
 * @param {number} [hopIndex=0]
 * @returns {boolean}
 */
function isPeerTrusted(peerIp, trustProxySetting, hopIndex = 0) {
  if (!peerIp) return false;
  if (typeof trustProxySetting === 'function') {
    return Boolean(trustProxySetting(peerIp, hopIndex));
  }
  if (typeof trustProxySetting === 'string') {
    return trustProxySetting
      .split(',')
      .some((rule) => matchesSubnetRule(peerIp, rule));
  }
  if (Array.isArray(trustProxySetting)) {
    return trustProxySetting.some(
      (rule) => typeof rule === 'string' && matchesSubnetRule(peerIp, rule)
    );
  }
  return false;
}

/**
 * Universal Client IP Extraction Utility
 * Safely extracts client IP address with proxy trust validation, right-to-left hop counting,
 * explicit opt-in CDN header support, header normalizations, and customizable fallbacks.
 *
 * Security behavior:
 * - Respects `options.trustProxy` or Express `req.app.get('trust proxy')`.
 * - Defaults `trustProxy` to `false` when `req.app` is absent (fail-closed; never trusts
 *   `X-Forwarded-For`, `X-Real-IP`, or CDN headers blindly).
 * - When `trustProxy` is `false` / `0`, ignores `X-Forwarded-For`, `X-Real-IP`, and CDN headers.
 * - Never trusts spoofable CDN headers (`CF-Connecting-IP`, `True-Client-IP`, `Fastly-Client-IP`)
 *   unless proxy is trusted AND `options.trustedCdnHeader` is explicitly configured.
 * - When `trustProxy` is a positive number (e.g. `1`), uses Express `req.ip` or counts hops
 *   from the RIGHT of `X-Forwarded-For` so attacker-prepended leftmost entries cannot spoof IP.
 * - When `trustProxy` is a CIDR/subnet string (e.g. `'loopback'`), array, or predicate function,
 *   defers to Express `req.ip` (evaluated by `proxy-addr`) when `req.app` is present, or validates
 *   the peer socket address before trusting forwarded headers when `req.app` is absent.
 *
 * @param {Object} [req] - Express / Hono / Node.js HTTP request object
 * @param {any} [fallback='127.0.0.1'] - Fallback value or options object `{ trustProxy, trustedCdnHeader, fallback }`
 * @param {Object} [maybeOptions] - Optional settings `{ trustProxy?: boolean | number | string | string[] | Function, trustedCdnHeader?: string | string[] }`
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
    && ('trustProxy' in fallback || 'fallback' in fallback || 'trustedCdnHeader' in fallback)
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

  const hasApp = Boolean(req.app && typeof req.app.get === 'function');
  const trustProxySetting = (options && options.trustProxy !== undefined)
    ? options.trustProxy
    : (hasApp ? req.app.get('trust proxy') : false);
  const trustedCdnHeader = options && options.trustedCdnHeader;

  // Untrusted proxy: NEVER read X-Forwarded-For / X-Real-IP / CDN headers
  if (!trustProxySetting) {
    return getDirectIp(req, defaultFallback);
  }

  // Subnet/CIDR string (e.g. 'loopback'), array, or predicate function:
  if (
    typeof trustProxySetting === 'string'
    || Array.isArray(trustProxySetting)
    || typeof trustProxySetting === 'function'
  ) {
    const peerIp = getPeerSocketIp(req);

    if (hasApp) {
      if (trustedCdnHeader) {
        const peerTrusted = peerIp
          ? (isPeerTrusted(peerIp, trustProxySetting, 0) || Boolean(req.ip && req.ip.trim() !== peerIp))
          : false;
        if (peerTrusted) {
          const cdnIp = getTrustedCdnIp(req, trustedCdnHeader);
          if (cdnIp) return cdnIp;
        }
      }
      return getDirectIp(req, defaultFallback);
    }

    // Without Express req.app: verify peer socket address against trustProxySetting
    if (!peerIp || !isPeerTrusted(peerIp, trustProxySetting, 0)) {
      return getDirectIp(req, defaultFallback);
    }

    const cdnIp = getTrustedCdnIp(req, trustedCdnHeader);
    if (cdnIp) return cdnIp;

    const ips = parseForwardedFor(getHeader(req, 'x-forwarded-for'));
    if (ips.length > 0) {
      for (let i = ips.length - 1, hop = 1; i >= 0; i--, hop++) {
        if (!isPeerTrusted(ips[i], trustProxySetting, hop)) {
          return ips[i];
        }
      }
      return ips[0];
    }

    const realIp = getHeader(req, 'x-real-ip');
    if (realIp && typeof realIp === 'string' && realIp.trim()) {
      return realIp.trim();
    }

    return getDirectIp(req, defaultFallback);
  }

  // Numeric hop count (e.g. trustProxy: 1):
  // If Express already computed req.ip via proxy-addr, prefer req.ip (unless explicit trustedCdnHeader matches);
  // otherwise count hops from the RIGHT of X-Forwarded-For to prevent leftmost spoofing.
  if (typeof trustProxySetting === 'number') {
    if (!Number.isFinite(trustProxySetting) || trustProxySetting <= 0) {
      return getDirectIp(req, defaultFallback);
    }

    const cdnIp = getTrustedCdnIp(req, trustedCdnHeader);
    if (cdnIp) return cdnIp;

    if (hasApp && req.ip && typeof req.ip === 'string' && req.ip.trim()) {
      return req.ip.trim();
    }

    const ips = parseForwardedFor(getHeader(req, 'x-forwarded-for'));
    if (ips.length > 0) {
      const idx = Math.max(0, ips.length - Math.floor(trustProxySetting));
      return ips[idx];
    }

    const realIp = getHeader(req, 'x-real-ip');
    if (realIp && typeof realIp === 'string' && realIp.trim()) {
      return realIp.trim();
    }

    return getDirectIp(req, defaultFallback);
  }

  // trustProxySetting === true: trust proxy headers
  if (trustProxySetting === true) {
    const cdnIp = getTrustedCdnIp(req, trustedCdnHeader);
    if (cdnIp) return cdnIp;

    const ips = parseForwardedFor(getHeader(req, 'x-forwarded-for'));
    if (ips.length > 0) {
      return ips[0];
    }

    const realIp = getHeader(req, 'x-real-ip');
    if (realIp && typeof realIp === 'string') {
      const trimmed = realIp.trim();
      if (trimmed) return trimmed;
    }
  }

  return getDirectIp(req, defaultFallback);
}

module.exports = {
  getClientIp,
};
