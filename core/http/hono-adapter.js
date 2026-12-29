'use strict';

/**
 * Webspresso Hono HTTP Adapter
 * Adapter bridging Webspresso pipelines and routes onto Hono
 * @module core/http/hono-adapter
 */

const EventEmitter = require('events');
const { z } = require('zod');
const { HttpAdapter } = require('./adapter');
const { executeApiPipeline, executePagePipeline } = require('./pipeline');
const { resolveMiddlewares } = require('../../src/routing/middleware-resolver');
const { BadRequestError, normalizeError, toErrorResponseObject } = require('../errors');

/**
 * Parses cookies from cookie header
 * @param {string} cookieHeader
 * @returns {Record<string, string>}
 */
function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      try {
        cookies[key] = decodeURIComponent(val);
      } catch (_) {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

/**
 * Creates an Express-compatible Request abstraction from a Hono Context
 * @param {import('hono').Context} c
 * @returns {Object}
 */
const SHARED_TEXT_ENCODER = new TextEncoder();

function createHonoCompatReq(c, opts = {}) {
  if (c && c._webspressoReq) {
    return c._webspressoReq;
  }

  const rawUrl = c.req.url || '/';
  const pathname = c.req.path || '/';
  let urlProtocol = null;
  if (rawUrl.startsWith('https://')) {
    urlProtocol = 'https';
  } else if (rawUrl.startsWith('http://')) {
    urlProtocol = 'http';
  }

  let protocol = urlProtocol || (c.env?.incoming?.socket?.encrypted ? 'https' : 'http');
  if (opts.trustProxy === true) {
    const forwardedProto = c.req.header('x-forwarded-proto');
    if (forwardedProto) {
      const firstProto = forwardedProto.split(',')[0].trim().toLowerCase();
      if (firstProto === 'http' || firstProto === 'https') {
        protocol = firstProto;
      }
    }
  }

  let _headers = null;
  let _cookies = null;

  const req = {
    method: c.req.method,
    url: rawUrl,
    path: pathname,
    get headers() {
      if (!_headers) {
        _headers = c.req.raw ? Object.fromEntries(c.req.raw.headers.entries()) : (c.req.header() || {});
      }
      return _headers;
    },
    set headers(val) {
      _headers = val;
    },
    signal: c.req.raw?.signal || undefined,
    get params() {
      return this._params || c.req.param() || {};
    },
    set params(val) {
      this._params = val;
    },
    get query() {
      return this._query || c.req.query() || {};
    },
    set query(val) {
      this._query = val;
    },
    body: {},
    get cookies() {
      if (!_cookies) {
        const cookieHeader = c.req.header('cookie') || '';
        _cookies = cookieHeader ? parseCookies(cookieHeader) : {};
      }
      return _cookies;
    },
    set cookies(val) {
      _cookies = val;
    },
    headersSent: false,
    user: null,
    session: null,
    auth: null,
    db: null,
    service: null,
    ip: opts.trustProxy === true
      ? (c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || c.req.header('x-real-ip') || '127.0.0.1')
      : (c.env?.incoming?.socket?.remoteAddress || '127.0.0.1'),
    protocol,
    get(name) {
      return c.req.header(name) ?? null;
    },
    header(name) {
      return c.req.header(name) ?? null;
    },
  };

  if (c) {
    c._webspressoReq = req;
    if (c._webspressoRes && !c._webspressoRes.req) {
      c._webspressoRes.req = req;
    }
  }
  return req;
}

/**
 * Creates an Express-compatible Response abstraction that renders to a Web Response
 * @param {import('hono').Context} c
 * @param {Object} [compatReq]
 * @returns {Object}
 */
function createHonoCompatRes(c, compatReq = null) {
  if (c && c._webspressoRes) {
    if (compatReq && !c._webspressoRes.req) {
      c._webspressoRes.req = compatReq;
    }
    return c._webspressoRes;
  }
  let statusCode = 200;
  const headers = new Headers();
  let bodyContent = null;
  let headersSent = false;
  let writableEnded = false;
  let writableFinished = false;
  let destroyed = false;
  let streamWriter = null;
  const textEncoder = SHARED_TEXT_ENCODER;
  let emitter = null;
  const getEmitter = () => (emitter || (emitter = new EventEmitter()));

  const res = {
    req: compatReq || (c && c._webspressoReq) || null,
    locals: {},
    get statusCode() {
      return statusCode;
    },
    set statusCode(code) {
      statusCode = code;
    },
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return writableEnded;
    },
    get writableFinished() {
      return writableFinished;
    },
    get destroyed() {
      return destroyed;
    },
    on(event, listener) {
      getEmitter().on(event, listener);
      return res;
    },
    once(event, listener) {
      getEmitter().once(event, listener);
      return res;
    },
    off(event, listener) {
      if (emitter) emitter.off(event, listener);
      return res;
    },
    removeListener(event, listener) {
      if (emitter) emitter.removeListener(event, listener);
      return res;
    },
    emit(event, ...args) {
      return emitter ? emitter.emit(event, ...args) : false;
    },
    status(code) {
      statusCode = code;
      return res;
    },
    type(mime) {
      if (!mime) return res;
      let contentType = mime;
      if (mime === 'html') contentType = 'text/html; charset=utf-8';
      else if (mime === 'json') contentType = 'application/json; charset=utf-8';
      else if (mime === 'text' || mime === 'txt') contentType = 'text/plain; charset=utf-8';
      else if (mime === 'css') contentType = 'text/css; charset=utf-8';
      else if (mime === 'js' || mime === 'javascript') contentType = 'application/javascript; charset=utf-8';
      else if (!mime.includes('/')) contentType = `text/${mime}`;
      headers.set('content-type', contentType);
      return res;
    },
    setHeader(name, value) {
      const key = name.toLowerCase();
      if (Array.isArray(value)) {
        headers.delete(key);
        for (const item of value) {
          headers.append(key, String(item));
        }
      } else {
        headers.set(key, String(value));
      }
      return res;
    },
    getHeader(name) {
      return headers.get(name.toLowerCase());
    },
    hasHeader(name) {
      return headers.has(name.toLowerCase());
    },
    removeHeader(name) {
      headers.delete(name.toLowerCase());
      return res;
    },
    getHeaders() {
      const out = {};
      headers.forEach((v, k) => {
        out[k] = v;
      });
      return out;
    },
    flushHeaders() {
      headersSent = true;
      return res;
    },
    cookie(name, value, opts = {}) {
      const safeName = String(name).replace(/[\r\n;=]/g, '');
      const valStr = typeof value === 'object' && value !== null
        ? `j:${JSON.stringify(value)}`
        : String(value ?? '');
      let cookieStr = `${safeName}=${encodeURIComponent(valStr)}`;
      if (opts.maxAge !== undefined && opts.maxAge !== null) {
        const maxAgeSec = Math.floor(Number(opts.maxAge) / 1000);
        if (Number.isFinite(maxAgeSec)) cookieStr += `; Max-Age=${maxAgeSec}`;
      }
      if (opts.expires) {
        const expDate = opts.expires instanceof Date ? opts.expires : new Date(opts.expires);
        if (!isNaN(expDate.getTime())) {
          cookieStr += `; Expires=${expDate.toUTCString()}`;
        }
      }
      if (opts.domain) {
        cookieStr += `; Domain=${String(opts.domain).replace(/[\r\n;]/g, '')}`;
      }
      const cookiePath = opts.path ? String(opts.path).replace(/[\r\n;]/g, '') : '/';
      cookieStr += `; Path=${cookiePath}`;
      if (opts.httpOnly) cookieStr += '; HttpOnly';
      if (opts.secure) cookieStr += '; Secure';
      if (opts.sameSite !== undefined && opts.sameSite !== false && opts.sameSite !== null) {
        if (opts.sameSite === true) {
          cookieStr += '; SameSite=Strict';
        } else {
          const ss = String(opts.sameSite).toLowerCase();
          if (ss === 'strict') cookieStr += '; SameSite=Strict';
          else if (ss === 'lax') cookieStr += '; SameSite=Lax';
          else if (ss === 'none') cookieStr += '; SameSite=None';
          else cookieStr += `; SameSite=${String(opts.sameSite).replace(/[\r\n;]/g, '')}`;
        }
      }
      if (opts.partitioned) cookieStr += '; Partitioned';
      headers.append('set-cookie', cookieStr);
      return res;
    },
    clearCookie(name, opts = {}) {
      return res.cookie(name, '', {
        ...opts,
        expires: new Date(0),
        maxAge: 0,
      });
    },
    redirect(urlOrStatus, maybeUrl) {
      headersSent = true;
      let url;
      let status = 302;
      if (typeof urlOrStatus === 'number') {
        status = urlOrStatus;
        url = maybeUrl;
      } else {
        url = urlOrStatus;
        if (typeof maybeUrl === 'number') status = maybeUrl;
      }
      statusCode = status;
      headers.set('location', url);
      return res.end();
    },
    writeHead(code, reasonOrHeaders, maybeHeaders) {
      statusCode = code;
      const h = typeof reasonOrHeaders === 'object' ? reasonOrHeaders : maybeHeaders;
      if (h) {
        for (const [k, v] of Object.entries(h)) {
          if (v !== undefined) {
            res.setHeader(k, v);
          }
        }
      }
      headersSent = true;
      return res;
    },
    write(chunk, encoding, callback) {
      if (typeof encoding === 'function') {
        callback = encoding;
        encoding = undefined;
      }
      if (writableEnded || destroyed) {
        if (typeof callback === 'function') callback();
        return false;
      }
      headersSent = true;
      if (chunk !== undefined && chunk !== null) {
        if (!streamWriter) {
          const { readable, writable } = new TransformStream();
          streamWriter = writable.getWriter();
          res._streamBody = readable;
        }
        const bytes = chunk instanceof Uint8Array
          ? chunk
          : textEncoder.encode(String(chunk));
        streamWriter.write(bytes).catch(() => {});
      }
      if (typeof callback === 'function') {
        callback();
      }
      return true;
    },
    end(data, encoding, callback) {
      if (typeof data === 'function') {
        callback = data;
        data = undefined;
        encoding = undefined;
      } else if (typeof encoding === 'function') {
        callback = encoding;
        encoding = undefined;
      }
      if (writableEnded) {
        if (typeof callback === 'function') callback();
        return res;
      }
      headersSent = true;
      writableEnded = true;
      if (streamWriter) {
        if (data !== undefined && data !== null) {
          const bytes = data instanceof Uint8Array
            ? data
            : textEncoder.encode(String(data));
          streamWriter.write(bytes).catch(() => {});
        }
        streamWriter.close().catch(() => {});
      } else if (data !== undefined) {
        bodyContent = data;
      }
      writableFinished = true;
      if (emitter) emitter.emit('finish');
      if (typeof callback === 'function') {
        callback();
      }
      if (typeof res._onEnd === 'function') {
        res._onEnd();
      }
      return res;
    },
    destroy(err) {
      if (destroyed) return res;
      destroyed = true;
      if (streamWriter) {
        streamWriter.abort(err).catch(() => {});
      }
      if (emitter) {
        if (err) emitter.emit('error', err);
        emitter.emit('close');
      }
      if (typeof res._onClose === 'function') {
        res._onClose();
      }
      return res;
    },
    sse(sourceOrOptions, maybeOptions) {
      const { createSseStream } = require('../sse/stream');
      return createSseStream(res.req || null, res, sourceOrOptions, maybeOptions);
    },
    json(data) {
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json; charset=utf-8');
      }
      return res.end(JSON.stringify(data));
    },
    send(data) {
      if (typeof data === 'object' && data !== null && !Buffer.isBuffer(data)) {
        return res.json(data);
      }
      return res.end(data);
    },
    streamText(sourceOrCallback, maybeOptions = {}) {
      headersSent = true;
      const contentType = maybeOptions.contentType || 'text/plain; charset=utf-8';
      headers.set('content-type', contentType);
      headers.set('cache-control', 'no-cache, no-transform');
      headers.set('x-content-type-options', 'nosniff');

      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const encoder = new TextEncoder();

      const mapFn = typeof maybeOptions.map === 'function' ? maybeOptions.map : null;

      const controller = {
        async write(chunk) {
          const mapped = mapFn ? mapFn(chunk) : chunk;
          const text = typeof mapped === 'object' && !Buffer.isBuffer(mapped) ? JSON.stringify(mapped) : String(mapped);
          await writer.write(encoder.encode(text));
        },
        async close() {
          await writer.close();
        },
      };

      (async () => {
        try {
          if (typeof sourceOrCallback === 'function') {
            const ret = sourceOrCallback(controller);
            if (ret && typeof ret[Symbol.asyncIterator] === 'function') {
              for await (const chunk of ret) {
                await controller.write(chunk);
              }
            } else if (ret && typeof ret.then === 'function') {
              await ret;
            }
          } else if (sourceOrCallback && typeof sourceOrCallback[Symbol.asyncIterator] === 'function') {
            for await (const chunk of sourceOrCallback) {
              await controller.write(chunk);
            }
          }
        } catch (err) {
          try { await writer.abort(err); } catch (_) {}
          return;
        } finally {
          try { await writer.close(); } catch (_) {}
        }
      })();

      res._streamBody = readable;
      return res;
    },
    streamJson(sourceOrCallback, maybeOptions = {}) {
      return res.streamText(sourceOrCallback, {
        ...maybeOptions,
        contentType: maybeOptions.contentType || 'application/x-ndjson; charset=utf-8',
        map: (item) => (typeof item === 'string' && item.endsWith('\n') ? item : `${JSON.stringify(item)}\n`),
      });
    },
    toResponse() {
      if (res._streamBody) {
        return new Response(res._streamBody, {
          status: statusCode,
          headers,
        });
      }
      return new Response(bodyContent, {
        status: statusCode,
        headers,
      });
    },
  };

  if (c) {
    c._webspressoRes = res;
  }
  return res;
}

class HonoHttpAdapter extends HttpAdapter {
  constructor(app = null, options = {}) {
    let honoInstance = app;
    if (!honoInstance) {
      const { Hono } = require('hono');
      honoInstance = new Hono();
    }
    super(honoInstance, options);
    this.trustProxy = options.trustProxy === true;
  }

  use(...args) {
    if (!this.app || typeof this.app.use !== 'function') {
      throw new Error('HonoHttpAdapter: underlying Hono app does not support .use()');
    }

    let path = '*';
    let handlers = args;
    if (typeof args[0] === 'string') {
      path = args[0];
      handlers = args.slice(1);
    }

    for (const h of handlers) {
      if (typeof h !== 'function') continue;

      if (h.length >= 3) {
        // Express-style middleware (req, res, next)
        this.app.use(path, async (c, next) => {
          const req = createHonoCompatReq(c, { trustProxy: this.trustProxy });
          const res = createHonoCompatRes(c, req);
          let calledNext = false;
          await new Promise((resolve, reject) => {
            let settled = false;
            const done = (err) => {
              if (settled) return;
              settled = true;
              res._onEnd = null;
              res._onClose = null;
              if (err) reject(err);
              else resolve();
            };
            res._onEnd = () => done();
            res._onClose = () => done();

            try {
              const ret = h(req, res, (err) => {
                if (!err) calledNext = true;
                done(err);
              });
              if (ret && typeof ret.then === 'function') {
                ret.catch(done);
              }
            } catch (err) {
              done(err);
            }
          });

          if (res.headersSent || res.destroyed) {
            return res.toResponse();
          }
          if (calledNext) {
            await next();
          }
        });
      } else {
        // Hono middleware (c, next)
        this.app.use(path, h);
      }
    }
    return this;
  }

  route(method, path, ...handlers) {
    const m = (method || '').toLowerCase();
    // Normalize Express bracket parameters: e.g. /api/notes/[id] -> /api/notes/:id
    const honoPath = typeof path === 'string' ? path.replace(/\[([^\[\]]+)\]/g, ':$1') : path;
    const fnHandlers = handlers.filter((h) => typeof h === 'function');
    if (fnHandlers.length === 0) return this;

    const honoHandler = async (c) => {
      const req = createHonoCompatReq(c, { trustProxy: this.trustProxy });
      const res = createHonoCompatRes(c, req);

      const isDev = this.options?.isDev !== undefined
        ? Boolean(this.options.isDev)
        : process.env.NODE_ENV === 'development';

      // Parse body if present
      const contentType = (c.req.header('content-type') || '').toLowerCase();
      if (contentType.includes('application/json')) {
        let rawText = '';
        try {
          rawText = await c.req.text();
        } catch (_) {
          rawText = '';
        }
        if (rawText.trim().length > 0) {
          try {
            req.body = JSON.parse(rawText);
          } catch (parseErr) {
            const badReq = new BadRequestError('Invalid JSON payload', {
              code: 'INVALID_JSON_PAYLOAD',
              cause: parseErr,
              expose: true,
            });
            const payload = toErrorResponseObject(badReq, isDev);
            return c.json(payload, 400);
          }
        } else {
          req.body = {};
        }
      } else if (contentType.includes('application/x-www-form-urlencoded')) {
        try {
          req.body = await c.req.parseBody();
        } catch (_) {
          req.body = {};
        }
      }

      try {
        let lastResult;
        for (let i = 0; i < fnHandlers.length; i++) {
          const handler = fnHandlers[i];
          const isLast = i === fnHandlers.length - 1;
          if (!isLast || handler.length >= 3) {
            let nextCalled = false;
            await new Promise((resolve, reject) => {
              let settled = false;
              const onClose = () => done();
              const done = (err) => {
                if (settled) return;
                settled = true;
                res._onEnd = null;
                if (typeof res.removeListener === 'function') {
                  res.removeListener('close', onClose);
                }
                if (err) reject(err);
                else resolve();
              };
              res._onEnd = () => done();
              if (typeof res.once === 'function') {
                res.once('close', onClose);
              }
              try {
                const ret = handler(req, res, (err) => {
                  if (!err) nextCalled = true;
                  done(err);
                });
                if (ret && typeof ret.then === 'function') {
                  ret.then((val) => {
                    lastResult = val;
                    if (!settled && (res.headersSent || res.destroyed || isLast)) done();
                  }, done);
                } else {
                  lastResult = ret;
                  if (!settled && (res.headersSent || res.destroyed || (isLast && handler.length < 3))) done();
                }
              } catch (err) {
                done(err);
              }
            });
            if (res.headersSent || res.destroyed || !nextCalled) break;
          } else {
            lastResult = await handler(req, res);
            if (res.headersSent) break;
          }
        }

        if (res.headersSent) {
          return res.toResponse();
        }
        if (lastResult !== undefined) {
          if (typeof lastResult === 'object' && lastResult !== null) {
            return c.json(lastResult);
          }
          return c.text(String(lastResult));
        }
        return res.toResponse();
      } catch (err) {
        if (res.headersSent) {
          return res.toResponse();
        }
        const normalized = normalizeError(err, isDev);
        const payload = toErrorResponseObject(normalized, isDev);
        if (normalized.status < 500 && err && typeof err.name === 'string' && err.name && err.name !== 'Error') {
          payload.error = err.name;
        }
        if (err && Array.isArray(err.issues) && (isDev || normalized.status < 500)) {
          payload.issues = err.issues;
        }
        if (normalized.headers && typeof normalized.headers === 'object') {
          for (const [k, v] of Object.entries(normalized.headers)) {
            if (v !== undefined) c.header(k, String(v));
          }
        }
        return c.json(payload, payload.status);
      }
    };

    if (m === 'all') {
      this.app.all(honoPath, honoHandler);
    } else if (typeof this.app[m] === 'function') {
      this.app[m](honoPath, honoHandler);
    } else {
      this.app.on(m.toUpperCase(), honoPath, honoHandler);
    }
    return this;
  }

  _resolveRouteMiddlewares(middlewareConfig, context, routePath) {
    if (!middlewareConfig) return [];
    const list = Array.isArray(middlewareConfig) ? middlewareConfig : [middlewareConfig];
    const registry = (context && context.middlewares) || {};
    for (const item of list) {
      if (typeof item === 'string') {
        const name = item.split(':')[0].trim();
        if (!Object.prototype.hasOwnProperty.call(registry, name)) {
          throw new Error(`Unknown middleware "${item}" for route "${routePath}"`);
        }
      }
    }
    return resolveMiddlewares(list, registry);
  }

  /**
   * Register a defineApi endpoint on Hono using Webspresso's executeApiPipeline
   * @param {string} method - HTTP method
   * @param {string} path - URL path
   * @param {Object} apiDef - API definition from defineApi
   * @param {Object} [context={}] - App / Core context
   */
  registerApi(method, path, apiDef, context = {}) {
    const handler = typeof apiDef === 'function' ? apiDef : (apiDef.handler || apiDef);
    const compiledSchema = apiDef && apiDef.schema
      ? (typeof apiDef.schema === 'function' ? apiDef.schema({ z }) : apiDef.schema)
      : null;
    const middlewares = this._resolveRouteMiddlewares(apiDef && apiDef.middleware, context, path);
    const descriptor = { path, method: method.toUpperCase(), file: 'virtual' };

    return this.route(method, path, async (req, res) => {
      return executeApiPipeline({
        descriptor,
        context,
        apiDef,
        handlerFn: handler,
        compiledSchema,
        middlewares,
        req,
        res,
      });
    });
  }

  /**
   * Register a definePage SSR route on Hono using Webspresso's executePagePipeline
   * @param {string} path - URL path
   * @param {Object} pageDef - Page definition from definePage
   * @param {Object} [context={}] - App / Core context
   */
  registerPage(path, pageDef, context = {}) {
    const descriptor = { path, method: 'GET', file: 'virtual' };
    const middlewares = this._resolveRouteMiddlewares(pageDef && pageDef.middleware, context, path);
    return this.route('get', path, async (req, res) => {
      return executePagePipeline({
        descriptor,
        context,
        pageDef,
        middlewares,
        req,
        res,
        nunjucks: context.nunjucks,
      });
    });
  }

  /**
   * Direct fetch request execution via Hono's app.request()
   * @param {string|Request} input
   * @param {RequestInit} [init]
   * @returns {Promise<Response>}
   */
  async request(input, init) {
    return Promise.resolve(this.app.request(input, init));
  }

  /**
   * Standard Web / Cloudflare Workers Fetch Handler
   * Enables: export default honoAdapter; or export default { fetch: (req, env, ctx) => honoAdapter.fetch(req, env, ctx) }
   * @param {Request} request
   * @param {any} [env]
   * @param {any} [ctx]
   * @returns {Response|Promise<Response>}
   */
  fetch(request, env, ctx) {
    return this.app.fetch(request, env, ctx);
  }

  /**
   * Listen on port using native Node http.createServer with Web Fetch bridge
   * @param {number|string} port
   * @param {Function} [callback]
   */
  listen(port, callback) {
    const http = require('http');
    const server = http.createServer(async (nodeReq, nodeRes) => {
      try {
        const protocol = nodeReq.socket.encrypted ? 'https' : 'http';
        const host = nodeReq.headers.host || `localhost:${port}`;
        const url = `${protocol}://${host}${nodeReq.url}`;

        const maxBodyBytes = this.options?.maxBodyBytes || 10 * 1024 * 1024;
        const rejectTooLarge = () => {
          nodeRes.statusCode = 413;
          nodeRes.setHeader('Connection', 'close');
          if (typeof nodeReq.pause === 'function') {
            nodeReq.pause();
          }
          nodeRes.end('Payload Too Large', () => {
            if (typeof nodeReq.destroy === 'function' && !nodeReq.destroyed) {
              nodeReq.destroy();
            }
          });
        };

        const declaredLength = parseInt(nodeReq.headers['content-length'], 10);
        if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
          rejectTooLarge();
          return;
        }

        const chunks = [];
        let totalBytes = 0;
        for await (const chunk of nodeReq) {
          totalBytes += chunk.length;
          if (totalBytes > maxBodyBytes) {
            rejectTooLarge();
            return;
          }
          chunks.push(chunk);
        }
        const body = chunks.length > 0 && nodeReq.method !== 'GET' && nodeReq.method !== 'HEAD'
          ? Buffer.concat(chunks)
          : undefined;

        const webReq = new Request(url, {
          method: nodeReq.method,
          headers: nodeReq.headers,
          body,
          duplex: 'half',
        });

        const webRes = await Promise.resolve(this.app.fetch(webReq));

        nodeRes.statusCode = webRes.status;
        const setCookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
        webRes.headers.forEach((val, key) => {
          if (key.toLowerCase() === 'set-cookie' && setCookies.length > 0) return;
          nodeRes.setHeader(key, val);
        });
        if (setCookies.length > 0) {
          nodeRes.setHeader('set-cookie', setCookies);
        }

        if (webRes.body && typeof webRes.body.getReader === 'function') {
          const { Readable } = require('stream');
          if (typeof Readable.fromWeb === 'function') {
            await new Promise((resolve, reject) => {
              const nodeStream = Readable.fromWeb(webRes.body);
              let finished = false;
              nodeStream.on('error', (streamErr) => {
                if (!finished) {
                  finished = true;
                  reject(streamErr);
                }
              });
              nodeRes.on('finish', () => {
                finished = true;
                resolve();
              });
              nodeRes.on('close', () => {
                if (!finished) {
                  finished = true;
                  if (typeof nodeStream.destroy === 'function') {
                    nodeStream.destroy();
                  }
                  resolve();
                }
              });
              nodeStream.pipe(nodeRes);
            });
            return;
          }
        }

        const resBuffer = await webRes.arrayBuffer();
        nodeRes.end(Buffer.from(resBuffer));
      } catch (err) {
        if (!nodeRes.headersSent) {
          nodeRes.statusCode = 500;
          nodeRes.end('Internal Server Error');
        } else if (!nodeRes.writableEnded) {
          nodeRes.end();
        }
      }
    });

    return server.listen(port, callback);
  }
}

function createHonoHttpAdapter(app = null, options = {}) {
  return new HonoHttpAdapter(app, options);
}

module.exports = {
  HonoHttpAdapter,
  createHonoHttpAdapter,
  createHonoCompatReq,
  createHonoCompatRes,
};
