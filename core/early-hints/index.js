'use strict';

/**
 * Webspresso HTTP 103 Early Hints Module
 * Zero-dependency RFC 8288 / RFC 8297 compliant Early Hints dispatcher.
 * Preloads critical assets (CSS, JS, Fonts) before SSR rendering finishes to optimize TTFB, FCP and LCP.
 *
 * @module core/early-hints
 */

const EXTENSION_AS_MAP = {
  '.css': 'style',
  '.js': 'script',
  '.mjs': 'script',
  '.cjs': 'script',
  '.woff2': 'font',
  '.woff': 'font',
  '.ttf': 'font',
  '.otf': 'font',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.webp': 'image',
  '.avif': 'image',
  '.svg': 'image',
  '.gif': 'image',
  '.ico': 'image',
  '.json': 'fetch',
  '.mp4': 'video',
  '.webm': 'video',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.ogg': 'audio',
};

/**
 * Infers the resource `as` type based on file extension
 * @param {string} url - Resource URL or path
 * @returns {string|null}
 */
function inferAsType(url) {
  if (typeof url !== 'string' || !url) return null;
  const cleanUrl = url.split('?')[0].split('#')[0];
  const lastDot = cleanUrl.lastIndexOf('.');
  if (lastDot === -1) return null;
  const ext = cleanUrl.slice(lastDot).toLowerCase();
  return EXTENSION_AS_MAP[ext] || null;
}

/**
 * Formats a single link candidate into an RFC 8288 Link header string
 * @param {string|Object} item - URL string or link options object
 * @returns {string|null}
 */
function sanitizeHeaderToken(value) {
  const clean = String(value || '').trim();
  return /^[a-z0-9-]+$/i.test(clean) ? clean : null;
}

function sanitizeQuotedParam(value) {
  return String(value || '').replace(/[\r\n\u0000-\u001f"\\]/g, '').trim();
}

function formatLink(item) {
  if (!item) return null;

  // Already a serialized RFC 8288 Link header
  if (typeof item === 'string') {
    const trimmed = item.replace(/[\r\n\u0000-\u001f]/g, '').trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('<') && trimmed.includes('>')) {
      return trimmed;
    }
    if (trimmed.includes('>')) return null;
    const deducedAs = inferAsType(trimmed);
    const parts = [`<${trimmed}>`, 'rel=preload'];
    if (deducedAs) {
      parts.push(`as=${deducedAs}`);
      if (deducedAs === 'font') {
        parts.push('crossorigin');
      }
    }
    return parts.join('; ');
  }

  if (typeof item === 'object') {
    const rawUrl = item.url || item.href;
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const url = rawUrl.replace(/[\r\n\u0000-\u001f]/g, '').trim();
    if (!url || url.includes('>')) return null;

    const rel = sanitizeHeaderToken(item.rel || 'preload') || 'preload';
    const parts = [`<${url}>`, `rel=${rel}`];

    const rawAsType = item.as || (rel === 'preload' ? inferAsType(url) : null);
    const asType = rawAsType ? sanitizeHeaderToken(rawAsType) : null;
    if (asType) {
      parts.push(`as=${asType}`);
    }

    const co = item.crossOrigin !== undefined ? item.crossOrigin : item.crossorigin;
    if (co === true || co === '' || co === 'anonymous') {
      parts.push('crossorigin');
    } else if (co === 'use-credentials') {
      parts.push('crossorigin=use-credentials');
    } else if (asType === 'font' && rel === 'preload' && co === undefined) {
      // Browsers require CORS for font preloads regardless of origin
      parts.push('crossorigin');
    }

    if (item.type) {
      const safeType = sanitizeQuotedParam(item.type);
      if (safeType) parts.push(`type="${safeType}"`);
    }

    if (item.media) {
      const safeMedia = sanitizeQuotedParam(item.media);
      if (safeMedia) parts.push(`media="${safeMedia}"`);
    }

    const fetchPriority = item.fetchPriority || item.fetchpriority;
    if (fetchPriority) {
      const safePriority = sanitizeHeaderToken(fetchPriority);
      if (safePriority) parts.push(`fetchpriority=${safePriority}`);
    }

    const noPush = item.noPush !== undefined ? item.noPush : item.nopush;
    if (noPush) {
      parts.push('nopush');
    }

    return parts.join('; ');
  }

  return null;
}

/**
 * Normalizes one or more link items into an array of RFC 8288 Link header strings
 * @param {string|Object|Array<string|Object>} links
 * @returns {string[]}
 */
function formatLinkHeader(links) {
  if (!links) return [];
  const list = Array.isArray(links) ? links : [links];
  const out = [];

  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string' && item.includes(',') && !item.startsWith('<')) {
      // Comma-separated list of simple URLs
      const splitUrls = item.split(',').map((s) => s.trim()).filter(Boolean);
      for (const u of splitUrls) {
        const formatted = formatLink(u);
        if (formatted) out.push(formatted);
      }
      continue;
    }
    const formatted = formatLink(item);
    if (formatted) {
      out.push(formatted);
    }
  }

  return out;
}

/**
 * Detects HTTP/1.0 (or older) clients where informational 1xx responses like 103 Early Hints
 * are forbidden by RFC 8297 / RFC 9110.
 *
 * @param {import('http').IncomingMessage|Object} req
 * @returns {boolean}
 */
function isHttp10OrOlder(req) {
  if (!req || typeof req !== 'object') return false;
  if (typeof req.httpVersionMajor === 'number') {
    if (req.httpVersionMajor < 1) return true;
    if (req.httpVersionMajor === 1 && typeof req.httpVersionMinor === 'number' && req.httpVersionMinor < 1) {
      return true;
    }
    return false;
  }
  if (typeof req.httpVersion === 'string') {
    const parts = req.httpVersion.split('.');
    const maj = Number(parts[0]);
    const min = Number(parts[1]);
    if (Number.isFinite(maj) && (maj < 1 || (maj === 1 && Number.isFinite(min) && min < 1))) {
      return true;
    }
  }
  return false;
}

/**
 * Safely sends HTTP 103 Early Hints before the final response is generated.
 * Handles Node.js runtime variations, HTTP/1.0 clients, headersSent state, and socket closure gracefully.
 *
 * @param {import('http').ServerResponse} res - Node HTTP ServerResponse
 * @param {string|Object|Array<string|Object>} hints - Links or hints map
 * @param {Function} [callback] - Optional completion callback
 * @returns {boolean} Whether Early Hints were dispatched
 */
function sendEarlyHints(res, hints, callback) {
  const cb = typeof callback === 'function' ? callback : null;

  if (!res || typeof res.writeEarlyHints !== 'function') {
    if (cb) process.nextTick(cb);
    return false;
  }

  if (isHttp10OrOlder(res.req)) {
    if (cb) process.nextTick(cb);
    return false;
  }

  if (res.headersSent || res.writableEnded || res.destroyed) {
    if (cb) process.nextTick(cb);
    return false;
  }

  let payload = null;

  if (Array.isArray(hints) || typeof hints === 'string') {
    const formattedLinks = formatLinkHeader(hints);
    if (formattedLinks.length === 0) {
      if (cb) process.nextTick(cb);
      return false;
    }
    payload = { link: formattedLinks };
  } else if (typeof hints === 'object' && hints !== null) {
    if (hints.url || hints.href) {
      const formatted = formatLink(hints);
      if (!formatted) {
        if (cb) process.nextTick(cb);
        return false;
      }
      payload = { link: [formatted] };
    } else {
      payload = { ...hints };
      const rawLink = payload.link || payload.Link;
      if (rawLink) {
        const formatted = formatLinkHeader(rawLink);
        if (payload.Link) delete payload.Link;
        if (formatted.length > 0) {
          payload.link = formatted;
        } else {
          delete payload.link;
          if (Object.keys(payload).length === 0) {
            if (cb) process.nextTick(cb);
            return false;
          }
        }
      }
    }
  } else {
    if (cb) process.nextTick(cb);
    return false;
  }

  try {
    res.writeEarlyHints(payload, (err) => {
      if (cb) cb(err || null);
    });
    return true;
  } catch (err) {
    if (cb) cb(err);
    return false;
  }
}

const EARLY_HINTS_REQ_KEY = Symbol('webspresso.earlyHintsReq');

function earlyHintsHelper(links, cb) {
  const req = this[EARLY_HINTS_REQ_KEY] || this.req;
  if (isHttp10OrOlder(req)) {
    if (typeof cb === 'function') process.nextTick(cb);
    return false;
  }
  return sendEarlyHints(this, links, cb);
}

/**
 * Creates an Express middleware for HTTP 103 Early Hints
 * Attaches `res.earlyHints(links, cb)` to every response and optionally sends default hints on GET/HEAD requests.
 *
 * @param {boolean|Object} [options={}] - Early hints configuration
 * @param {boolean} [options.enabled=true] - Whether early hints are enabled
 * @param {string[]|Function} [options.links] - Default preload links for all GET/HEAD requests
 * @returns {Function} Express middleware
 */
function createEarlyHintsMiddleware(options = {}) {
  const opts = typeof options === 'boolean' ? { enabled: options } : (options || {});
  const enabled = opts.enabled !== false;
  const defaultLinks = opts.links || null;

  return function earlyHintsMiddleware(req, res, next) {
    // Attach shared res.earlyHints helper (zero per-request closure allocation)
    if (!res.earlyHints) {
      res[EARLY_HINTS_REQ_KEY] = req;
      res.earlyHints = earlyHintsHelper;
    }

    if (enabled && defaultLinks && !isHttp10OrOlder(req) && (req.method === 'GET' || req.method === 'HEAD')) {
      try {
        const linksToSend = typeof defaultLinks === 'function' ? defaultLinks(req) : defaultLinks;
        if (linksToSend) {
          sendEarlyHints(res, linksToSend);
        }
      } catch (err) {
        // Early hints must never break normal request flow
        if (process.env.NODE_ENV === 'development') {
          console.warn('[EarlyHints] Failed to evaluate default links:', err.message);
        }
      }
    }

    next();
  };
}

module.exports = {
  EXTENSION_AS_MAP,
  inferAsType,
  formatLink,
  formatLinkHeader,
  sendEarlyHints,
  earlyHintsHelper,
  createEarlyHintsMiddleware,
};
