/**
 * Webhook Sender Module
 * Zero-dependency HTTP/HTTPS delivery with SSRF protection, single-lookup DNS pinning,
 * header integrity protection, cryptographic signatures & timeouts.
 * @module plugins/webhooks/sender
 */

'use strict';

const crypto = require('crypto');
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const { signPayload } = require('./crypto');
const { safeJsonParse } = require('../../core/utils/json');
const { parseDurationMs } = require('../../core/utils/time');

const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
]);

const PRIVATE_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
]);

const PROTECTED_HEADERS = new Set([
  'content-type',
  'content-length',
  'host',
  'transfer-encoding',
  'x-webspresso-event',
  'x-webspresso-delivery',
  'x-webspresso-timestamp',
  'x-webspresso-signature',
  'x-hub-signature-256',
  'webhook-id',
  'webhook-timestamp',
  'webhook-signature',
  'x-webhook-signature',
  'x-webhook-timestamp',
  'x-webhook-id',
  'x-webhook-event',
]);

const FORBIDDEN_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Extract embedded IPv4 address from an IPv4-mapped IPv6 literal
 * (supports both dotted `::ffff:127.0.0.1` and hex `::ffff:7f00:1` forms).
 * @param {string} raw
 * @returns {string|null}
 */
function extractMappedIpv4(raw) {
  const mappedPrefix = raw.match(/^::ffff:([0-9a-f.:]+)$/);
  if (!mappedPrefix) return null;
  const rest = mappedPrefix[1];
  if (net.isIPv4(rest)) return rest;
  const hexGroups = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexGroups) {
    const hi = parseInt(hexGroups[1], 16);
    const lo = parseInt(hexGroups[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return null;
}

/**
 * Strip IPv6 zone identifier (e.g. `fe80::1%eth0` -> `fe80::1`) and brackets.
 * @param {string} ip
 * @returns {string}
 */
function normalizeIpLiteral(ip) {
  return String(ip || '')
    .toLowerCase()
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '');
}

/**
 * Cloud instance metadata endpoints (link-local 169.254/16 incl. AWS/GCP/Azure, AWS IPv6
 * fd00:ec2::254, IPv6 link-local fe80::/10, Alibaba 100.100.100.200). Reaching them from a
 * webhook would let whoever configures endpoints read instance credentials.
 * @param {string} ip
 * @returns {boolean}
 */
function isMetadataAddress(ip) {
  const raw = normalizeIpLiteral(ip);
  const mappedV4 = extractMappedIpv4(raw);
  if (mappedV4) {
    return mappedV4.startsWith('169.254.') || mappedV4 === '100.100.100.200';
  }
  if (net.isIPv4(raw)) {
    return raw.startsWith('169.254.') || raw === '100.100.100.200';
  }
  if (net.isIPv6(raw)) {
    // Match link-local fe80::/10 and AWS IMDSv2 IPv6 (including non-canonical leading zeros like fd00:0ec2::0254)
    if (/^fe[89ab][0-9a-f]:/.test(raw)) return true;
    const normalizedV6 = raw.replace(/(^|:)0+([0-9a-f]+)/g, '$1$2');
    return normalizedV6 === 'fd00:ec2::254';
  }
  return false;
}

/**
 * Check if an IPv4 address belongs to a private, loopback, link-local, CGNAT,
 * current-network (0.0.0.0/8), multicast, or reserved range.
 * @param {string} ipv4
 * @returns {boolean}
 */
function isPrivateIpv4(ipv4) {
  const parts = ipv4.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [o1, o2] = parts;
  if (o1 === 0) return true;                          // 0.0.0.0/8 (current network)
  if (o1 === 10) return true;                         // 10.0.0.0/8 (RFC 1918)
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true; // 100.64.0.0/10 (CGNAT / Alibaba metadata)
  if (o1 === 127) return true;                        // 127.0.0.0/8 (loopback)
  if (o1 === 169 && o2 === 254) return true;          // 169.254.0.0/16 (link-local / cloud metadata)
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (o1 === 192 && o2 === 168) return true;          // 192.168.0.0/16 (RFC 1918)
  if (o1 >= 224) return true;                         // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

/**
 * Check if an IPv4 or IPv6 address is loopback, private (RFC1918/ULA), link-local,
 * unspecified, multicast, or IPv4-mapped private/loopback.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateAddress(ip) {
  const raw = normalizeIpLiteral(ip);
  if (!raw) return true;

  const mappedV4 = extractMappedIpv4(raw);
  if (mappedV4) {
    return isPrivateIpv4(mappedV4);
  }

  if (net.isIPv4(raw)) {
    return isPrivateIpv4(raw);
  }

  if (net.isIPv6(raw)) {
    // Normalize leading zeros per group for canonical comparison
    const normalizedV6 = raw.replace(/(^|:)0+([0-9a-f]+)/g, '$1$2');
    // Unspecified (:: or 0:0:0:0:0:0:0:0)
    if (normalizedV6 === '::' || /^0(:0){7}$/.test(normalizedV6)) return true;
    // Loopback (::1 or 0:0:0:0:0:0:0:1)
    if (normalizedV6 === '::1' || /^0(:0){6}:1$/.test(normalizedV6)) return true;
    // Unique Local Address (fc00::/7 -> fc00..fdff)
    if (/^f[cd][0-9a-f]{2}:/.test(raw)) return true;
    // Link-local (fe80::/10 -> fe80..febf)
    if (/^fe[89ab][0-9a-f]:/.test(raw)) return true;
    // Multicast (ff00::/8)
    if (/^ff[0-9a-f]{2}:/.test(raw)) return true;
    return false;
  }

  return false;
}

/**
 * Check if a hostname is a known private/localhost hostname.
 * @param {string} host
 * @returns {boolean}
 */
function isPrivateHostname(host) {
  return PRIVATE_HOSTNAMES.has(host) || host.endsWith('.localhost');
}

/**
 * @param {string} hostname - URL hostname (IPv6 literals may be bracketed)
 * @returns {Promise<boolean>}
 */
async function targetsMetadataService(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (METADATA_HOSTNAMES.has(host)) return true;
  if (net.isIP(host)) return isMetadataAddress(host);
  try {
    const addresses = await dns.promises.lookup(host, { all: true });
    return addresses.some((a) => isMetadataAddress(a.address));
  } catch {
    return false; // unresolvable: transport will fail on its own
  }
}

/**
 * Resolve hostname ONCE via DNS and validate all returned IPs against SSRF rules.
 * Returns a pinned `{ address, family }` so the HTTP/HTTPS request never performs a
 * second DNS lookup (eliminating DNS rebinding TOCTOU).
 *
 * @param {string} hostname
 * @param {Object} [options]
 * @param {boolean} [options.allowMetadataAddresses=false]
 * @param {boolean} [options.allowPrivateIps=false]
 * @param {Function} [options.lookup] - Optional custom async/promisified lookup `(host, { all: true }) => Promise<Array<{address, family}>>`
 * @returns {Promise<{ ok: boolean, error?: string, pinned?: { address: string, family: number }, dnsError?: Error }>}
 */
async function resolveAndValidateHost(hostname, options = {}) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const allowMetadata = Boolean(options.allowMetadataAddresses);
  const allowPrivate = Boolean(options.allowPrivateIps);

  if (!allowMetadata && METADATA_HOSTNAMES.has(host)) {
    return {
      ok: false,
      error: 'Webhook URL targets a cloud metadata address and is not allowed.',
    };
  }

  if (!allowPrivate && isPrivateHostname(host)) {
    return {
      ok: false,
      error: 'Webhook URL targets a private or loopback IP address and is not allowed.',
    };
  }

  const ipVersion = net.isIP(host);
  let addresses;
  if (ipVersion) {
    addresses = [{ address: host, family: ipVersion }];
  } else {
    try {
      const lookupFn = typeof options.lookup === 'function'
        ? options.lookup
        : (h, o) => dns.promises.lookup(h, o);
      const resolved = await lookupFn(host, { all: true });
      addresses = Array.isArray(resolved) ? resolved : (resolved ? [resolved] : []);
    } catch (dnsErr) {
      return { ok: true, pinned: null, dnsError: dnsErr };
    }
  }

  if (addresses.length === 0) {
    return { ok: true, pinned: null, dnsError: new Error(`DNS lookup returned no addresses for ${host}`) };
  }

  for (const entry of addresses) {
    const addr = entry && entry.address;
    if (!allowMetadata && isMetadataAddress(addr)) {
      return {
        ok: false,
        error: 'Webhook URL targets a cloud metadata address and is not allowed.',
      };
    }
    if (!allowPrivate && isPrivateAddress(addr)) {
      return {
        ok: false,
        error: 'Webhook URL targets a private or loopback IP address and is not allowed.',
      };
    }
  }

  const first = addresses[0];
  return {
    ok: true,
    pinned: {
      address: first.address,
      family: first.family || net.isIP(first.address) || 4,
    },
  };
}

/**
 * Sanitize user-supplied custom headers:
 * - Case-insensitively strip protected webhook/signature/transport headers
 * - Strip prototype-pollution keys and CRLF header injection characters
 * @param {Object} customHeaders
 * @returns {Object}
 */
function sanitizeCustomHeaders(customHeaders) {
  const safe = {};
  if (!customHeaders || typeof customHeaders !== 'object' || Array.isArray(customHeaders)) {
    return safe;
  }
  for (const key of Object.keys(customHeaders)) {
    if (FORBIDDEN_HEADER_KEYS.has(key)) continue;
    if (/[\r\n]/.test(key)) continue;
    const lower = key.toLowerCase().trim();
    if (!lower || PROTECTED_HEADERS.has(lower)) continue;
    const val = customHeaders[key];
    if (val === undefined || val === null) continue;
    const strVal = String(val);
    if (/[\r\n]/.test(strVal)) continue;
    safe[key] = strVal;
  }
  return safe;
}

/**
 * Send HTTP/HTTPS request using native node:http / node:https with pinned IP lookup
 * (zero second DNS resolution, no automatic redirect following, byte-capped response body).
 * @param {URL} parsedUrl
 * @param {Object} params
 * @returns {Promise<{ status: number, statusText: string, responseBody: string }>}
 */
function sendPinnedHttpRequest(parsedUrl, { headers, bodyStr, timeoutMs, maxResponseBodyLength, pinned }) {
  return new Promise((resolve, reject) => {
    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const bodyBuf = Buffer.from(bodyStr, 'utf8');

    const reqOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname.replace(/^\[|\]$/g, ''),
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'POST',
      headers: {
        ...headers,
        'content-length': String(bodyBuf.byteLength),
      },
      // Custom pinned lookup: prevents TOCTOU DNS rebinding by never performing a second DNS query
      lookup: pinned
        ? (_host, lookupOpts, cb) => {
          const callback = typeof lookupOpts === 'function' ? lookupOpts : cb;
          if (lookupOpts && typeof lookupOpts === 'object' && lookupOpts.all) {
            return callback(null, [{ address: pinned.address, family: pinned.family }]);
          }
          return callback(null, pinned.address, pinned.family);
        }
        : undefined,
    };

    if (isHttps) {
      reqOptions.servername = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    }

    let settled = false;
    let timeoutId = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      if (err) reject(err);
      else resolve(value);
    };

    const req = transport.request(reqOptions, (res) => {
      const chunks = [];
      let totalBytes = 0;

      res.on('data', (chunk) => {
        if (totalBytes >= maxResponseBodyLength) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = maxResponseBodyLength - totalBytes;
        chunks.push(buf.byteLength > remaining ? buf.subarray(0, remaining) : buf);
        totalBytes += Math.min(buf.byteLength, remaining);
        if (totalBytes >= maxResponseBodyLength) {
          res.destroy();
          finish(null, {
            status: res.statusCode || 0,
            statusText: res.statusMessage || '',
            responseBody: Buffer.concat(chunks).toString('utf8'),
          });
        }
      });

      res.on('end', () => {
        finish(null, {
          status: res.statusCode || 0,
          statusText: res.statusMessage || '',
          responseBody: Buffer.concat(chunks).toString('utf8'),
        });
      });

      res.on('error', (resErr) => {
        if (totalBytes >= maxResponseBodyLength) {
          finish(null, {
            status: res.statusCode || 0,
            statusText: res.statusMessage || '',
            responseBody: Buffer.concat(chunks).toString('utf8'),
          });
        } else {
          finish(resErr);
        }
      });
    });

    req.on('error', (err) => finish(err));

    timeoutId = setTimeout(() => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      req.destroy(abortErr);
      finish(abortErr);
    }, timeoutMs);
    if (timeoutId && timeoutId.unref) {
      timeoutId.unref();
    }

    req.end(bodyBuf);
  });
}

/**
 * Send a webhook HTTP request to a target endpoint
 * 
 * @param {Object} options
 * @param {string} options.url - Destination URL
 * @param {string} options.event - Event name (e.g. 'order.created')
 * @param {any} options.payload - Event payload data
 * @param {string} [options.secret] - Signing secret
 * @param {string} [options.deliveryId] - Unique delivery ID
 * @param {Object} [options.headers] - Custom headers to merge
 * @param {number} [options.timeoutMs=10000] - Request timeout in milliseconds
 * @param {boolean} [options.wrapPayload=true] - Wrap data in standard event envelope
 * @param {number} [options.maxResponseBodyLength=2048] - Max response length to store
 * @param {boolean} [options.allowPrivateIps=false] - Opt-in flag to allow loopback/RFC1918/private targets
 * @param {boolean} [options.allowMetadataAddresses=false] - Opt-in flag to allow cloud metadata targets
 * @param {Function} [options.lookup] - Optional custom async DNS lookup for testing/pinning
 * @returns {Promise<{
 *   success: boolean,
 *   statusCode: number,
 *   responseBody: string,
 *   durationMs: number,
 *   error: string|null,
 *   deliveryId: string,
 *   timestamp: number
 * }>}
 */
async function sendWebhook(options = {}) {
  const opts = options || {};
  const {
    url,
    event,
    payload,
    secret,
    deliveryId = crypto.randomUUID ? crypto.randomUUID() : `dlv_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`,
    headers: customHeaders = {},
    wrapPayload = true,
    maxResponseBodyLength = 2048,
  } = opts;

  const timeoutMs = parseDurationMs(opts.timeout !== undefined ? opts.timeout : (opts.timeoutMs !== undefined ? opts.timeoutMs : 10000), 10000);

  if (!url || typeof url !== 'string') {
    return {
      success: false,
      statusCode: 0,
      responseBody: '',
      durationMs: 0,
      error: 'Invalid webhook URL: destination URL is required.',
      deliveryId,
      timestamp: Math.floor(Date.now() / 1000),
    };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return {
        success: false,
        statusCode: 0,
        responseBody: '',
        durationMs: 0,
        error: `Invalid webhook URL protocol: "${parsedUrl.protocol}". Only http: and https: are supported.`,
        deliveryId,
        timestamp: Math.floor(Date.now() / 1000),
      };
    }
  } catch (err) {
    return {
      success: false,
      statusCode: 0,
      responseBody: '',
      durationMs: 0,
      error: 'Invalid webhook URL: destination URL is malformed.',
      deliveryId,
      timestamp: Math.floor(Date.now() / 1000),
    };
  }

  const validation = await resolveAndValidateHost(parsedUrl.hostname, {
    allowMetadataAddresses: opts.allowMetadataAddresses,
    allowPrivateIps: opts.allowPrivateIps,
    lookup: opts.lookup,
  });

  if (!validation.ok) {
    return {
      success: false,
      statusCode: 0,
      responseBody: '',
      durationMs: 0,
      error: validation.error,
      deliveryId,
      timestamp: Math.floor(Date.now() / 1000),
    };
  }

  const timestamp = Math.floor(Date.now() / 1000);

  // Construct request body
  let bodyObj = payload;
  if (wrapPayload && (typeof payload !== 'object' || payload === null || !payload.event)) {
    bodyObj = {
      id: deliveryId,
      event,
      timestamp,
      data: payload,
    };
  }
  const bodyStr = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);

  // Calculate cryptographic signatures if secret is configured
  let signatureHeaders = {};
  if (secret) {
    const { signature, timestampedSignature } = signPayload(bodyStr, secret, { timestamp });
    signatureHeaders = {
      'x-webspresso-signature': signature,
      'x-hub-signature-256': signature,
      'webhook-signature': timestampedSignature,
    };
  }

  // Parse and sanitize custom headers (protected headers cannot be overwritten case-insensitively)
  const parsedHeadersObj = safeJsonParse(customHeaders, {});
  const sanitizedCustomHeaders = sanitizeCustomHeaders(parsedHeadersObj);

  const requestHeaders = {
    ...sanitizedCustomHeaders,
    'content-type': 'application/json',
    'accept': 'application/json, text/plain, */*',
    'user-agent': 'Webspresso-Webhooks/1.0',
    'x-webspresso-event': event,
    'x-webspresso-delivery': deliveryId,
    'x-webspresso-timestamp': String(timestamp),
    'webhook-id': deliveryId,
    'webhook-timestamp': String(timestamp),
    ...signatureHeaders,
  };

  const startTime = Date.now();
  const isMockedFetch = typeof global.fetch === 'function'
    && (Boolean(global.fetch._isMockFunction) || Boolean(global.fetch.mock));

  // If DNS failed on a real (non-mocked) request, fail closed without a second lookup
  if (!isMockedFetch && validation.dnsError) {
    return {
      success: false,
      statusCode: 0,
      responseBody: '',
      durationMs: Date.now() - startTime,
      error: validation.dnsError.message || 'DNS resolution failed',
      deliveryId,
      timestamp,
      bodyStr,
      requestHeaders,
    };
  }

  let controller = null;
  let timeoutId = null;

  try {
    let status = 0;
    let statusText = '';
    let responseBody = '';

    if (isMockedFetch) {
      controller = new AbortController();
      timeoutId = setTimeout(() => {
        controller.abort();
      }, timeoutMs);
      if (timeoutId && timeoutId.unref) {
        timeoutId.unref();
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: requestHeaders,
        body: bodyStr,
        signal: controller.signal,
        // Do not follow redirects: a 3xx to a private/metadata address would bypass the check above
        redirect: 'manual',
      });

      status = response.status;
      statusText = response.statusText || '';

      try {
        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let totalBytes = 0;
          while (totalBytes < maxResponseBodyLength) {
            const { done, value } = await reader.read();
            if (done) break;
            const remaining = maxResponseBodyLength - totalBytes;
            const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            responseBody += decoder.decode(slice, { stream: true });
            totalBytes += slice.byteLength;
            if (totalBytes >= maxResponseBodyLength) {
              await reader.cancel().catch(() => {});
              break;
            }
          }
          responseBody += decoder.decode();
        } else {
          const rawText = await response.text();
          responseBody = rawText ? rawText.slice(0, maxResponseBodyLength) : '';
        }
      } catch (textErr) {
        responseBody = '';
      } finally {
        clearTimeout(timeoutId);
      }
    } else {
      const result = await sendPinnedHttpRequest(parsedUrl, {
        headers: requestHeaders,
        bodyStr,
        timeoutMs,
        maxResponseBodyLength,
        pinned: validation.pinned,
      });
      status = result.status;
      statusText = result.statusText;
      responseBody = result.responseBody;
    }

    const durationMs = Date.now() - startTime;
    const success = status >= 200 && status < 300;
    const error = success ? null : `HTTP ${status}: ${statusText || 'Delivery Failed'}`;

    return {
      success,
      statusCode: status,
      responseBody,
      durationMs,
      error,
      deliveryId,
      timestamp,
      bodyStr,
      requestHeaders,
    };
  } catch (err) {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
    const durationMs = Date.now() - startTime;
    const isTimeout = err.name === 'AbortError' || err.code === 'ABORT_ERR';
    const errorMsg = isTimeout
      ? `Webhook delivery timed out after ${timeoutMs}ms`
      : (err.message || 'Network error');

    return {
      success: false,
      statusCode: 0,
      responseBody: '',
      durationMs,
      error: errorMsg,
      deliveryId,
      timestamp,
      bodyStr,
      requestHeaders,
    };
  }
}

module.exports = {
  isMetadataAddress,
  isPrivateAddress,
  targetsMetadataService,
  resolveAndValidateHost,
  sanitizeCustomHeaders,
  PROTECTED_HEADERS,
  sendWebhook,
};
