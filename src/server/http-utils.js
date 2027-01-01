/**
 * HTTP Utilities & Web Standard Request Adapter
 * Extracted from src/server.js for modular maintainability.
 *
 * @module src/server/http-utils
 */

const zlib = require('zlib');

/**
 * Fast hardware-accelerated Weak ETag generator using native zlib.crc32
 * Up to 13x faster than Express default SHA-1, zero external dependencies.
 * Compliant with RFC 7232 Section 2.3 (Weak Entity Tag).
 * Format: W/"<len-hex>-<crc32-hex>"
 *
 * @param {Buffer|string} body - Response body
 * @param {string} [encoding] - String encoding if body is string
 * @returns {string} RFC 7232 formatted Weak ETag
 */
function fastETag(body, encoding) {
  if (!body || body.length === 0) {
    return 'W/"0-0"';
  }
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, encoding || 'utf8');
  if (buf.length === 0) {
    return 'W/"0-0"';
  }
  if (typeof zlib.crc32 === 'function') {
    return `W/"${buf.length.toString(16)}-${zlib.crc32(buf).toString(16)}"`;
  }
  // Graceful fallback for environments without zlib.crc32
  let h1 = 0x811c9dc5;
  for (let i = 0; i < buf.length; i++) {
    h1 = Math.imul(h1 ^ buf[i], 0x01000193);
  }
  return `W/"${buf.length.toString(16)}-${(h1 >>> 0).toString(16)}"`;
}

/**
 * Middleware to halt processing if request has timed out
 */
function haltOnTimedout(req, res, next) {
  if (!req.timedout) next();
}

/**
 * Replace Express 5's re-parsing `req.query` getter with a per-request memoized accessor.
 * The first read delegates to the inherited getter (honouring the app's `query parser`);
 * later reads return the same object. Assignments (`req.query = …`) keep working.
 * @param {import('express').Request} req
 */
const MEMOIZED_QUERY_VALUE = Symbol('wsQueryValue');
const MEMOIZED_QUERY_DESCRIPTOR = {
  configurable: true,
  enumerable: true,
  get() {
    if (MEMOIZED_QUERY_VALUE in this) {
      return this[MEMOIZED_QUERY_VALUE];
    }
    const url = this.url;
    const parsed = (typeof url === 'string' && url.indexOf('?') === -1)
      ? {}
      : Reflect.get(Object.getPrototypeOf(this), 'query', this);
    this[MEMOIZED_QUERY_VALUE] = parsed;
    return parsed;
  },
  set(value) {
    this[MEMOIZED_QUERY_VALUE] = value;
  },
};

function memoizeRequestQuery(req) {
  if (Object.prototype.hasOwnProperty.call(req, 'query')) return;
  req._wsQueryMemoized = true;
  Object.defineProperty(req, 'query', MEMOIZED_QUERY_DESCRIPTOR);
}

/**
 * Handle a Web Standard Request against an Express application and return a Web Standard Response
 * @param {import('express').Application} app
 * @param {Request} webReq
 * @param {Object} [env]
 * @returns {Promise<Response>}
 */
async function handleWebRequest(app, webReq, env = {}) {
  const http = require('http');
  const { Socket } = require('net');

  return new Promise(async (resolve, reject) => {
    try {
      const socket = new Socket();
      const nodeReq = new http.IncomingMessage(socket);
      const url = new URL(webReq.url, 'http://localhost');
      nodeReq.method = webReq.method || 'GET';
      nodeReq.url = url.pathname + url.search;

      if (webReq.headers && typeof webReq.headers.entries === 'function') {
        for (const [k, v] of webReq.headers.entries()) {
          nodeReq.headers[k.toLowerCase()] = v;
        }
      }

      const nodeRes = new http.ServerResponse(nodeReq);
      const chunks = [];
      let ended = false;
      nodeRes.write = (chunk, encoding, cb) => {
        if (typeof chunk === 'function') {
          cb = chunk;
          chunk = undefined;
          encoding = undefined;
        } else if (typeof encoding === 'function') {
          cb = encoding;
          encoding = undefined;
        }
        if (chunk !== undefined && chunk !== null) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
        }
        if (typeof cb === 'function') cb();
        return true;
      };
      nodeRes.end = (chunk, encoding, cb) => {
        if (typeof chunk === 'function') {
          cb = chunk;
          chunk = undefined;
          encoding = undefined;
        } else if (typeof encoding === 'function') {
          cb = encoding;
          encoding = undefined;
        }
        if (ended) {
          if (typeof cb === 'function') cb();
          return nodeRes;
        }
        ended = true;
        if (chunk !== undefined && chunk !== null) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
        }
        const bodyBuffer = Buffer.concat(chunks);
        const headers = new Headers();
        const rawHeaders = typeof nodeRes.getHeaders === 'function' ? nodeRes.getHeaders() : {};
        for (const [k, v] of Object.entries(rawHeaders)) {
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else if (v !== undefined) {
            headers.set(k, String(v));
          }
        }
        const status = nodeRes.statusCode || 200;
        const isNullBodyStatus = status === 204 || status === 205 || status === 304;
        const response = new Response(isNullBodyStatus ? null : bodyBuffer, {
          status,
          statusText: nodeRes.statusMessage || 'OK',
          headers,
        });
        if (typeof cb === 'function') cb();
        nodeRes.emit('finish');
        resolve(response);
        return nodeRes;
      };

      app(nodeReq, nodeRes, (err) => {
        if (err) reject(err);
        else nodeRes.end();
      });

      if (webReq.body) {
        try {
          const arrayBuf = await webReq.arrayBuffer();
          nodeReq.push(Buffer.from(arrayBuf));
        } catch (_) {}
      }
      nodeReq.push(null);
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  fastETag,
  haltOnTimedout,
  memoizeRequestQuery,
  MEMOIZED_QUERY_VALUE,
  MEMOIZED_QUERY_DESCRIPTOR,
  handleWebRequest,
};
