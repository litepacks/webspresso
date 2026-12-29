'use strict';

/**
 * Webspresso - Zero-Dependency Time & Duration Utilities
 * Fast, robust duration parsing and formatting helpers for cache TTL, JWT expiration, timeouts, and delays.
 * @module core/utils/time
 */

/**
 * Parses duration / TTL input into seconds.
 * Compatible with core/auth/jwt parseDuration contract.
 *
 * @param {string|number|unknown} duration - Duration string (e.g. '10s', '15m', '2h', '7d', '500') or seconds number
 * @param {number} [defaultSec=3600] - Default seconds if input is invalid or missing
 * @returns {number} Seconds
 */
function parseDurationSec(duration, defaultSec = 3600) {
  if (typeof duration === 'number') {
    return Number.isFinite(duration) ? duration : defaultSec;
  }
  if (typeof duration !== 'string') {
    return defaultSec;
  }

  const match = duration.trim().match(/^(\d+(?:\.\d+)?)\s*([smhdw])?$/i);
  if (!match) {
    const parsed = parseInt(duration, 10);
    return Number.isFinite(parsed) ? parsed : defaultSec;
  }

  const value = parseFloat(match[1]);
  if (!Number.isFinite(value)) {
    return defaultSec;
  }
  const unit = (match[2] || 's').toLowerCase();

  switch (unit) {
    case 's': return value;
    case 'm': return value * 60;
    case 'h': return value * 3600;
    case 'd': return value * 86400;
    case 'w': return value * 604800;
    default: return value;
  }
}

/**
 * Parses TTL / duration input into milliseconds.
 * Compatible with src/services/memoize parseTtlMs contract.
 *
 * @param {string|number|boolean|unknown} ttl - Duration string ('5s', '1m', '2h', '1d', '100'), ms number, or boolean
 * @param {number} [defaultMs=60000] - Default milliseconds if input is invalid or missing
 * @param {Object} [options] - Optional parsing modifiers for callers with distinct bare-number/zero semantics
 * @param {'s'|'ms'} [options.defaultUnit='s'] - Unit assumed for unitless numeric strings
 * @param {boolean} [options.allowZero=false] - Whether 0 is accepted as a valid duration instead of falling back to defaultMs
 * @param {boolean} [options.strict=false] - Disable trailing-character parseInt fallback
 * @returns {number} Milliseconds
 */
function parseDurationMs(ttl, defaultMs = 60000, options = {}) {
  const defaultUnit = options.defaultUnit || 's';
  const allowZero = options.allowZero === true;
  const strict = options.strict === true;

  if (typeof ttl === 'number') {
    if (!Number.isFinite(ttl)) {
      return defaultMs;
    }
    if (allowZero ? ttl >= 0 : ttl > 0) {
      return ttl;
    }
    return defaultMs;
  }
  if (ttl === true || ttl === false || ttl === null || ttl === undefined || ttl === '') {
    return defaultMs;
  }
  if (typeof ttl === 'string') {
    const match = ttl.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|[smhdw])?$/i);
    if (match) {
      const val = parseFloat(match[1]);
      if (!Number.isFinite(val)) {
        return defaultMs;
      }
      const unit = (match[2] || defaultUnit).toLowerCase();
      let ms;
      switch (unit) {
        case 'ms': ms = val; break;
        case 's': ms = val * 1_000; break;
        case 'm': ms = val * 60_000; break;
        case 'h': ms = val * 3_600_000; break;
        case 'd': ms = val * 86_400_000; break;
        case 'w': ms = val * 604_800_000; break;
        default: ms = val * 1_000; break;
      }
      return (allowZero ? ms >= 0 : ms > 0) ? ms : defaultMs;
    }
    if (!strict) {
      const num = parseInt(ttl, 10);
      if (Number.isFinite(num) && (allowZero ? num >= 0 : num > 0)) {
        return num;
      }
    }
  }
  return defaultMs;
}

/**
 * Returns a Promise that resolves after the specified milliseconds.
 *
 * @param {number} ms - Milliseconds to sleep
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

module.exports = {
  parseDurationSec,
  parseDurationMs,
  parseDuration: parseDurationSec,
  parseTtlMs: parseDurationMs,
  sleep,
};
