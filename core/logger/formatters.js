/**
 * Structured Cloud Logging Formatters & Redaction Engine
 * Generates RFC & Platform compliant payloads for Google Cloud Logging, AWS CloudWatch, JSON, and Local Pretty
 * @module core/logger/formatters
 */

'use strict';

const { safeJsonStringify } = require('../utils/json');

const DEFAULT_REDACT_KEYS = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'authorization',
  'cookie',
  'apikey',
  'api_key',
  'api-key',
  'x-api-key',
  'access_token',
  'refresh_token',
  'private_key',
  'credit_card',
  'creditcard',
  'cvv',
  'ssn',
  '_csrf',
  'csrf',
  'otp',
];

/**
 * Normalize a key for separator-insensitive redaction matching.
 * Strips hyphens, underscores, and whitespace, then lowercases.
 * @param {string} key
 * @returns {string}
 */
function normalizeRedactKey(key) {
  return String(key).toLowerCase().replace(/[-_\s]+/g, '');
}

const NORMALIZED_DEFAULT_REDACT_KEYS = Array.from(
  new Set(DEFAULT_REDACT_KEYS.map(normalizeRedactKey).filter(Boolean))
);

/**
 * Prepare a deduplicated array of normalized redaction patterns.
 * @param {string[]} [redactKeys]
 * @returns {string[]}
 */
function prepareNormalizedKeys(redactKeys) {
  if (!redactKeys || redactKeys === DEFAULT_REDACT_KEYS) {
    return NORMALIZED_DEFAULT_REDACT_KEYS;
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < redactKeys.length; i++) {
    const norm = normalizeRedactKey(redactKeys[i]);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/**
 * Check if a key name matches any sensitive redaction pattern (separator-insensitive).
 * @param {string} key
 * @param {string[]} [redactKeys=DEFAULT_REDACT_KEYS]
 * @returns {boolean}
 */
function isSensitiveKey(key, redactKeys = DEFAULT_REDACT_KEYS) {
  if (typeof key !== 'string' || !key) return false;
  const normalized = normalizeRedactKey(key);
  if (!normalized) return false;
  const patterns = prepareNormalizedKeys(redactKeys);
  for (let i = 0; i < patterns.length; i++) {
    if (normalized.includes(patterns[i])) {
      return true;
    }
  }
  return false;
}

/**
 * Redact sensitive query parameters in a URL or relative path string.
 * Preserves non-sensitive parameters, fragments, and original encoding.
 * @param {string} urlStr
 * @param {string[]} [redactKeys=DEFAULT_REDACT_KEYS]
 * @returns {string}
 */
function redactUrlQuery(urlStr, redactKeys = DEFAULT_REDACT_KEYS) {
  if (typeof urlStr !== 'string' || !urlStr.includes('?')) {
    return urlStr;
  }

  const hashIdx = urlStr.indexOf('#');
  const beforeHash = hashIdx === -1 ? urlStr : urlStr.slice(0, hashIdx);
  const hashPart = hashIdx === -1 ? '' : urlStr.slice(hashIdx);

  const queryIdx = beforeHash.indexOf('?');
  if (queryIdx === -1) {
    return urlStr;
  }

  const base = beforeHash.slice(0, queryIdx);
  const query = beforeHash.slice(queryIdx + 1);
  if (!query) {
    return urlStr;
  }

  const patterns = prepareNormalizedKeys(redactKeys);
  const parts = query.split('&');
  let changed = false;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;

    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
    let decodedKey = rawKey;
    try {
      decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch (_) {
      // Keep rawKey if malformed percent-encoding
    }

    const normKey = normalizeRedactKey(decodedKey);
    let sensitive = false;
    if (normKey) {
      for (let j = 0; j < patterns.length; j++) {
        if (normKey.includes(patterns[j])) {
          sensitive = true;
          break;
        }
      }
    }

    if (sensitive) {
      parts[i] = eqIdx === -1 ? `${rawKey}=[REDACTED]` : `${rawKey}=[REDACTED]`;
      changed = true;
    }
  }

  if (!changed) {
    return urlStr;
  }
  return `${base}?${parts.join('&')}${hashPart}`;
}

/**
 * Internal recursive redaction worker using pre-normalized patterns and WeakSet cycle guard.
 * @param {any} val
 * @param {string[]} patterns
 * @param {WeakSet<object>|Set<any>} visited
 * @returns {any}
 */
function redactValue(val, patterns, visited) {
  if (typeof val === 'bigint') return val.toString();
  if (!val || typeof val !== 'object') return val;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  if (val instanceof RegExp) return val.toString();
  if (visited.has(val)) return '[Circular]';
  visited.add(val);

  try {
    if (Array.isArray(val)) {
      return val.map((item) => redactValue(item, patterns, visited));
    }

    if (val instanceof Set) {
      const arr = [];
      for (const item of val) {
        arr.push(redactValue(item, patterns, visited));
      }
      return arr;
    }

    if (val instanceof Map) {
      const obj = {};
      for (const [k, v] of val.entries()) {
        const keyStr = typeof k === 'string' ? k : String(k);
        const normKey = normalizeRedactKey(keyStr);
        const sensitive = normKey !== '' && patterns.some((p) => normKey.includes(p));
        const safeVal = sensitive ? '[REDACTED]' : redactValue(v, patterns, visited);
        if (keyStr === '__proto__') {
          Object.defineProperty(obj, '__proto__', {
            value: safeVal,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        } else {
          obj[keyStr] = safeVal;
        }
      }
      return obj;
    }

    if (val instanceof Error) {
      const serialized = {
        message: val.message,
        name: val.name,
        stack: val.stack,
        ...(val.code !== undefined ? { code: val.code } : {}),
        ...(val.status !== undefined ? { status: val.status } : {}),
      };
      if (val.cause !== undefined) {
        serialized.cause = redactValue(val.cause, patterns, visited);
      }
      for (const [key, value] of Object.entries(val)) {
        if (
          key === 'message' ||
          key === 'name' ||
          key === 'stack' ||
          key === 'code' ||
          key === 'status' ||
          key === 'cause'
        ) {
          continue;
        }
        const normKey = normalizeRedactKey(key);
        const sensitive = normKey !== '' && patterns.some((p) => normKey.includes(p));
        serialized[key] = sensitive ? '[REDACTED]' : redactValue(value, patterns, visited);
      }
      return serialized;
    }

    const result = {};
    for (const key in val) {
      if (!Object.prototype.hasOwnProperty.call(val, key)) continue;
      const value = val[key];
      const normKey = normalizeRedactKey(key);
      let sensitive = false;
      if (normKey !== '') {
        for (let i = 0; i < patterns.length; i++) {
          if (normKey.includes(patterns[i])) {
            sensitive = true;
            break;
          }
        }
      }
      if (sensitive) {
        result[key] = '[REDACTED]';
      } else if (typeof value === 'bigint') {
        result[key] = value.toString();
      } else if (typeof value === 'object' && value !== null) {
        result[key] = redactValue(value, patterns, visited);
      } else {
        result[key] = value;
      }
    }

    return result;
  } finally {
    visited.delete(val);
  }
}

/**
 * Deeply redact sensitive keys in objects (separator-insensitive, WeakSet cycle guard, Map/Set/Error.cause support)
 * @param {any} val
 * @param {string[]} [redactKeys=DEFAULT_REDACT_KEYS]
 * @param {WeakSet<object>|Set<any>} [visited=new WeakSet()]
 * @returns {any}
 */
function redactSensitive(val, redactKeys = DEFAULT_REDACT_KEYS, visited = new WeakSet()) {
  const patterns = prepareNormalizedKeys(redactKeys);
  return redactValue(val, patterns, visited);
}

const GCP_SEVERITY_MAP = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  fatal: 'CRITICAL',
};

const AWS_LEVEL_MAP = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
  fatal: 'FATAL',
};

/**
 * Format entry for Google Cloud Logging (Cloud Run, GKE, Cloud Functions)
 * Specification: https://cloud.google.com/logging/docs/structured-logging
 * @param {Object} entry
 * @param {Object} [options]
 * @returns {string} JSON string
 */
function formatGcp(entry, options = {}) {
  const {
    level = 'info',
    message = '',
    timestamp = new Date().toISOString(),
    traceContext,
    httpRequest,
    ...meta
  } = entry;

  const projectId = options.project || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCP_PROJECT || '';
  const severity = GCP_SEVERITY_MAP[level] || 'DEFAULT';

  const payload = {
    severity,
    message,
    timestamp,
  };

  // Google Cloud Trace Context
  if (traceContext && traceContext.traceId) {
    payload['logging.googleapis.com/trace'] = projectId
      ? `projects/${projectId}/traces/${traceContext.traceId}`
      : traceContext.traceId;

    if (traceContext.spanId) {
      payload['logging.googleapis.com/spanId'] = traceContext.spanId;
    }
    if (traceContext.sampled !== undefined) {
      payload['logging.googleapis.com/trace_sampled'] = Boolean(traceContext.sampled);
    }
  }

  // Google Cloud HTTP Request specification
  if (httpRequest) {
    const latencySec = typeof httpRequest.latencyMs === 'number'
      ? `${(httpRequest.latencyMs / 1000).toFixed(4)}s`
      : undefined;

    payload.httpRequest = {
      requestMethod: httpRequest.method || 'GET',
      requestUrl: redactUrlQuery(httpRequest.url || '/', options.redact),
      status: httpRequest.status || 200,
      ...(httpRequest.responseSize ? { responseSize: httpRequest.responseSize } : {}),
      ...(httpRequest.userAgent ? { userAgent: httpRequest.userAgent } : {}),
      ...(httpRequest.ip ? { remoteIp: httpRequest.ip } : {}),
      ...(latencySec ? { latency: latencySec } : {}),
    };
  }

  // Merge remaining metadata (redacted)
  const cleanedMeta = redactSensitive(meta, options.redact);
  Object.assign(payload, cleanedMeta);

  return safeJsonStringify(payload);
}

/**
 * Format entry for AWS CloudWatch (App Runner, ECS Fargate, Lambda)
 * @param {Object} entry
 * @param {Object} [options]
 * @returns {string} JSON string
 */
function formatAws(entry, options = {}) {
  const {
    level = 'info',
    message = '',
    timestamp = new Date().toISOString(),
    traceContext,
    httpRequest,
    ...meta
  } = entry;

  const payload = {
    level: AWS_LEVEL_MAP[level] || 'INFO',
    timestamp,
    message,
  };

  if (traceContext) {
    if (traceContext.traceId) payload.requestId = traceContext.traceId;
    if (traceContext.platform === 'aws' && traceContext.raw) {
      payload.xrayTraceId = traceContext.raw;
    }
  }

  if (httpRequest) {
    payload.http = {
      method: httpRequest.method || 'GET',
      path: redactUrlQuery(httpRequest.url || '/', options.redact),
      status: httpRequest.status || 200,
      ...(typeof httpRequest.latencyMs === 'number' ? { durationMs: httpRequest.latencyMs } : {}),
      ...(httpRequest.ip ? { ip: httpRequest.ip } : {}),
      ...(httpRequest.userAgent ? { userAgent: httpRequest.userAgent } : {}),
    };
  }

  const cleanedMeta = redactSensitive(meta, options.redact);
  Object.assign(payload, cleanedMeta);

  return safeJsonStringify(payload);
}

/**
 * Standard JSON format
 * @param {Object} entry
 * @param {Object} [options]
 * @returns {string} JSON string
 */
function formatJson(entry, options = {}) {
  const { level = 'info', message = '', timestamp = new Date().toISOString(), ...meta } = entry;
  const cleanedMeta = redactSensitive(meta, options.redact);
  if (cleanedMeta.httpRequest && typeof cleanedMeta.httpRequest.url === 'string') {
    cleanedMeta.httpRequest.url = redactUrlQuery(cleanedMeta.httpRequest.url, options.redact);
  }
  const payload = {
    timestamp,
    level,
    message,
    ...cleanedMeta,
  };
  return safeJsonStringify(payload);
}

/**
 * Terminal Pretty format for local development
 * @param {Object} entry
 * @returns {string}
 */
function formatPretty(entry, options = {}) {
  const {
    level = 'info',
    message = '',
    timestamp = new Date().toISOString(),
    httpRequest,
    ...meta
  } = entry;

  const timeStr = timestamp.slice(11, 19);

  const colors = {
    debug: '\x1b[90m', // gray
    info: '\x1b[36m',  // cyan
    warn: '\x1b[33m',  // yellow
    error: '\x1b[31m', // red
    fatal: '\x1b[35m', // magenta
    reset: '\x1b[0m',
    dim: '\x1b[2m',
    bold: '\x1b[1m',
    green: '\x1b[32m',
  };

  const lvlColor = colors[level] || colors.info;
  const badge = `${lvlColor}[${level.toUpperCase()}]${colors.reset}`;

  if (httpRequest) {
    const status = httpRequest.status || 200;
    const statusColor = status >= 500 ? colors.error : status >= 400 ? colors.warn : colors.green;
    const latency = httpRequest.latencyMs !== undefined ? `${httpRequest.latencyMs}ms` : '';
    const safeUrl = redactUrlQuery(httpRequest.url || '/', options.redact);
    return `${colors.dim}${timeStr}${colors.reset} ${badge} ${colors.bold}${httpRequest.method}${colors.reset} ${safeUrl} ${statusColor}${status}${colors.reset} ${colors.dim}${latency}${colors.reset}`;
  }

  const hasMeta = Object.keys(meta).length > 0;
  const safeMeta = hasMeta ? redactSensitive(meta, options.redact) : null;
  const metaStr = hasMeta ? ` ${colors.dim}${safeJsonStringify(safeMeta)}${colors.reset}` : '';

  return `${colors.dim}${timeStr}${colors.reset} ${badge} ${message}${metaStr}`;
}

module.exports = {
  DEFAULT_REDACT_KEYS,
  normalizeRedactKey,
  isSensitiveKey,
  redactUrlQuery,
  redactSensitive,
  formatGcp,
  formatAws,
  formatJson,
  formatPretty,
  GCP_SEVERITY_MAP,
  AWS_LEVEL_MAP,
};
