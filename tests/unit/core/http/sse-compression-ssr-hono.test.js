'use strict';

import { describe, it, expect, vi, afterEach } from 'vitest';
const EventEmitter = require('events');
const http = require('http');
const zlib = require('zlib');
const express = require('express');
const request = require('supertest');
const nunjucks = require('nunjucks');

const { ServerSentEventsStream, createSseStream } = require('../../../../core/sse/stream');
const { createCompressionMiddleware } = require('../../../../core/compression/middleware');
const { createHtmlStream, renderStream } = require('../../../../core/ssr/stream');
const { executePagePipeline } = require('../../../../core/http/pipeline');
const {
  HonoHttpAdapter,
  createHonoCompatReq,
  createHonoCompatRes,
} = require('../../../../core/http/hono-adapter');
const { NotFoundError } = require('../../../../core/errors');

function createMockEnv(templates = {}) {
  const loader = new nunjucks.Loader();
  loader.getSource = (name) => {
    if (Object.prototype.hasOwnProperty.call(templates, name)) {
      return { src: templates[name], path: name, noCache: true };
    }
    return null;
  };
  return new nunjucks.Environment(loader, { autoescape: true });
}

function collectStream(readable) {
  return new Promise((resolve, reject) => {
    let out = '';
    readable.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    readable.on('end', () => resolve(out));
    readable.on('error', reject);
  });
}

afterEach(() => {
  vi.useRealTimers();
});

// ============================================================================
// WI-CORE-10: SSE Stream Reliability (core/sse/stream.js)
// ============================================================================
describe('WI-CORE-10: SSE Stream Reliability', () => {
  it('keeps POST SSE stream open after request body finishes reading (Node 16+ req.complete)', async () => {
    const app = express();
    app.use(express.json());

    app.post('/api/chat-sse', async (req, res) => {
      const sse = createSseStream(req, res, { heartbeat: false });
      expect(sse.isOpen).toBe(true);
      expect(sse.isClosed).toBe(false);

      // Simulate async LLM token delivery after body-parser completed reading req
      await new Promise((r) => setTimeout(r, 15));
      const ok1 = await sse.send({ prompt: req.body.prompt, token: 'hello' }, 'token', 1);
      await new Promise((r) => setTimeout(r, 15));
      const ok2 = await sse.send({ token: 'world' }, 'token', 2);

      expect(ok1).toBe(true);
      expect(ok2).toBe(true);
      sse.close();
    });

    const res = await request(app)
      .post('/api/chat-sse')
      .send({ prompt: 'hi' })
      .expect(200)
      .expect('Content-Type', /text\/event-stream/);

    expect(res.text).toContain('id: 1\nevent: token\ndata: {"prompt":"hi","token":"hello"}\n\n');
    expect(res.text).toContain('id: 2\nevent: token\ndata: {"token":"world"}\n\n');
  });

  it('ignores req close when req.complete === true, but closes on res close or req aborted', () => {
    const mockReq = new EventEmitter();
    mockReq.complete = false;
    const mockRes = new EventEmitter();
    mockRes.headersSent = true;
    mockRes.write = vi.fn().mockReturnValue(true);
    mockRes.end = vi.fn();

    const sse = new ServerSentEventsStream(mockReq, mockRes, { heartbeat: false });

    // Body finishes reading on Node 16+: req.complete becomes true, then req emits 'close'
    mockReq.complete = true;
    mockReq.emit('close');
    expect(sse.isOpen).toBe(true);
    expect(sse.isClosed).toBe(false);

    // Client disconnects -> res emits 'close'
    mockRes.emit('close');
    expect(sse.isOpen).toBe(false);
    expect(sse.isClosed).toBe(true);
  });

  it('wires AbortSignal for both pre-aborted and mid-stream cancellation', async () => {
    // 1. Pre-aborted signal
    const preAborted = new AbortController();
    preAborted.abort(new Error('already aborted'));
    const res1 = new EventEmitter();
    res1.headersSent = false;
    res1.writeHead = vi.fn();
    res1.write = vi.fn();
    res1.end = vi.fn();

    const sse1 = new ServerSentEventsStream(null, res1, {
      signal: preAborted.signal,
      heartbeat: 1000,
    });
    expect(sse1.isOpen).toBe(false);
    expect(sse1.isClosed).toBe(true);
    expect(res1.writeHead).not.toHaveBeenCalled();

    // 2. Mid-stream abort
    vi.useFakeTimers();
    const ac = new AbortController();
    const res2 = new EventEmitter();
    res2.headersSent = true;
    res2.write = vi.fn().mockReturnValue(true);
    res2.end = vi.fn();

    const sse2 = new ServerSentEventsStream(null, res2, {
      signal: ac.signal,
      heartbeat: 5000,
    });
    const closeSpy = vi.fn();
    sse2.on('close', closeSpy);

    ac.abort();
    expect(sse2.isOpen).toBe(false);
    expect(sse2.isClosed).toBe(true);
    expect(res2.end).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Heartbeat must not fire after abort
    vi.advanceTimersByTime(10000);
    expect(res2.write).not.toHaveBeenCalled();
  });

  it('unblocks drain wait on finish, close, and AbortSignal without hanging', async () => {
    // Case A: res emits 'finish' while waiting for drain
    const resA = new EventEmitter();
    resA.headersSent = true;
    resA.write = vi.fn().mockReturnValue(false);
    resA.end = vi.fn();

    const sseA = new ServerSentEventsStream(null, resA, { heartbeat: false });
    const pA = sseA.send('chunk-a');
    resA.emit('finish');
    await expect(pA).resolves.toBe(false);
    expect(resA.listenerCount('drain')).toBe(0);
    expect(resA.listenerCount('finish')).toBe(0);

    // Case B: AbortSignal aborts while waiting for drain
    const ac = new AbortController();
    const resB = new EventEmitter();
    resB.headersSent = true;
    resB.write = vi.fn().mockReturnValue(false);
    resB.end = vi.fn();

    const sseB = new ServerSentEventsStream(null, resB, {
      heartbeat: false,
      signal: ac.signal,
    });
    const pB = sseB.send('chunk-b');
    ac.abort();
    await expect(pB).resolves.toBe(false);
    expect(resB.listenerCount('drain')).toBe(0);
  });

  it('guards heartbeat writes against stalled sockets when res.writableNeedDrain is true', () => {
    vi.useFakeTimers();
    const mockRes = new EventEmitter();
    mockRes.headersSent = true;
    mockRes.writableNeedDrain = true;
    mockRes.write = vi.fn().mockReturnValue(true);
    mockRes.end = vi.fn();

    const sse = new ServerSentEventsStream(null, mockRes, { heartbeat: 1000 });

    // Stalled socket: timer fires but heartbeat is skipped
    vi.advanceTimersByTime(3000);
    expect(mockRes.write).not.toHaveBeenCalled();
    expect(sse.heartbeat('ping')).toBe(false);

    // Socket drains: heartbeat resumes
    mockRes.writableNeedDrain = false;
    vi.advanceTimersByTime(1000);
    expect(mockRes.write).toHaveBeenCalledTimes(1);
    expect(mockRes.write).toHaveBeenCalledWith(': ping\n\n');

    sse.close();
  });
});

// ============================================================================
// WI-CORE-11: Compression & Streaming Backpressure
// ============================================================================
describe('WI-CORE-11: Compression & Streaming Backpressure', () => {
  it('does not emit synthetic drain events on res from compressStream.on("drain")', async () => {
    const mw = createCompressionMiddleware({ threshold: 16, encodings: ['gzip'] });
    const req = { method: 'GET', headers: { 'accept-encoding': 'gzip' } };
    const res = new EventEmitter();
    const headers = new Map();
    const written = [];
    let allowWrite = false; // simulate backpressured downstream socket

    res.statusCode = 200;
    res.setHeader = (k, v) => headers.set(k.toLowerCase(), v);
    res.getHeader = (k) => headers.get(k.toLowerCase());
    res.removeHeader = (k) => headers.delete(k.toLowerCase());
    res.writeHead = vi.fn();
    res.write = (chunk) => {
      written.push(Buffer.from(chunk));
      return allowWrite;
    };
    let resolveEnd;
    const endedPromise = new Promise((resolve) => {
      resolveEnd = resolve;
    });
    const origEnd = vi.fn(() => {
      resolveEnd();
    });
    res.end = origEnd;

    const emitSpy = vi.spyOn(res, 'emit');
    await new Promise((resolve) => mw(req, res, resolve));

    res.setHeader('Content-Type', 'text/plain');
    // Write > 64KB to force zlib internal buffering and emit its own drain
    const largeChunk = 'x'.repeat(64 * 1024);
    res.write(largeChunk);
    res.write(largeChunk);

    await new Promise((r) => setTimeout(r, 30));

    // Must NOT have emitted any synthetic 'drain' on res while socket is backpressured
    const syntheticDrains = emitSpy.mock.calls.filter(([ev]) => ev === 'drain');
    expect(syntheticDrains.length).toBe(0);

    // Now simulate real socket drain
    allowWrite = true;
    res.emit('drain');
    res.end();

    await Promise.race([
      endedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for origEnd')), 2000)),
    ]);
    expect(origEnd).toHaveBeenCalled();
    const compressed = Buffer.concat(written);
    const decompressed = zlib.gunzipSync(compressed).toString('utf8');
    expect(decompressed.length).toBe(128 * 1024);
  });

  it('honors res._noCompression / res.compress(false) pre-threshold without buffering', async () => {
    const mw = createCompressionMiddleware({ threshold: 1024, encodings: ['gzip'] });
    const req = { method: 'GET', headers: { 'accept-encoding': 'gzip' } };
    const res = new EventEmitter();
    const headers = new Map();
    const rawWrites = [];

    res.statusCode = 200;
    res.setHeader = (k, v) => headers.set(k.toLowerCase(), v);
    res.getHeader = (k) => headers.get(k.toLowerCase());
    res.removeHeader = (k) => headers.delete(k.toLowerCase());
    res.writeHead = vi.fn();
    res.write = (chunk) => {
      rawWrites.push(chunk.toString('utf8'));
      return true;
    };
    const origEnd = vi.fn();
    res.end = origEnd;

    await new Promise((resolve) => mw(req, res, resolve));

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.compress(false);

    // Small 12-byte chunk (< 1024 threshold) must flush immediately, NOT buffer!
    res.write('<div>hi</div>');
    expect(rawWrites).toEqual(['<div>hi</div>']);
    expect(res.getHeader('Content-Encoding')).toBeUndefined();

    res.end();
    expect(origEnd).toHaveBeenCalledTimes(1);
  });

  it('renderStream() opts out of compression so SSR shell flushes immediately', async () => {
    const env = createMockEnv({
      'page.njk': '<html><body><div data-stream-target="slow"></div></body></html>',
    });

    const app = express();
    app.use(createCompressionMiddleware({ threshold: 1024, encodings: ['gzip'] }));

    let resolveSlow;
    const slowPromise = new Promise((r) => { resolveSlow = r; });

    app.get('/stream', async (req, res) => {
      await renderStream(res, 'page.njk', {}, {
        env,
        defer: { slow: slowPromise },
      });
    });

    const server = app.listen(0);
    try {
      const { port } = server.address();
      const receivedChunks = [];

      await new Promise((resolve, reject) => {
        const clientReq = http.get(
          { hostname: '127.0.0.1', port, path: '/stream', headers: { 'Accept-Encoding': 'gzip' } },
          (clientRes) => {
            expect(clientRes.headers['content-encoding']).toBeUndefined();
            clientRes.on('data', (chunk) => {
              const text = chunk.toString('utf8');
              receivedChunks.push(text);
              // Shell arrived BEFORE slowPromise resolved!
              if (receivedChunks.length === 1) {
                expect(text).toContain('data-stream-target="slow"');
                resolveSlow('loaded-content');
              }
            });
            clientRes.on('end', resolve);
            clientRes.on('error', reject);
          }
        );
        clientReq.on('error', reject);
      });

      const fullHtml = receivedChunks.join('');
      expect(fullHtml).toContain('loaded-content');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('renderStream() enforces res.write() backpressure by pausing until drain', async () => {
    const env = createMockEnv({
      'bp.njk': '<html><div data-stream-target="a"></div><div data-stream-target="b"></div></html>',
    });

    const mockRes = new EventEmitter();
    const headers = new Map();
    const chunks = [];
    let writeCount = 0;

    mockRes.headersSent = false;
    mockRes.writableEnded = false;
    mockRes.destroyed = false;
    mockRes.status = vi.fn().mockReturnValue(mockRes);
    mockRes.setHeader = (k, v) => headers.set(k.toLowerCase(), v);
    mockRes.getHeader = (k) => headers.get(k.toLowerCase());
    mockRes.flushHeaders = () => { mockRes.headersSent = true; };
    mockRes.write = vi.fn((chunk) => {
      writeCount += 1;
      chunks.push(chunk.toString('utf8'));
      // Apply backpressure on the very first write (shell)
      return writeCount > 1;
    });
    mockRes.end = vi.fn(() => {
      mockRes.writableEnded = true;
      mockRes.writableFinished = true;
    });

    const renderPromise = renderStream(mockRes, 'bp.njk', {}, {
      env,
      defer: {
        a: Promise.resolve('alpha'),
        b: Promise.resolve('beta'),
      },
    });

    // Wait briefly: stream should be paused after first write waiting for drain
    await new Promise((r) => setTimeout(r, 25));
    expect(writeCount).toBe(1);
    expect(mockRes.listenerCount('drain')).toBe(1);

    // Emit drain -> remaining deferred chunks should flush and end
    mockRes.emit('drain');
    await renderPromise;

    expect(mockRes.end).toHaveBeenCalledTimes(1);
    expect(mockRes.listenerCount('drain')).toBe(0);
    const html = chunks.join('');
    expect(html).toContain('alpha');
    expect(html).toContain('beta');
  });
});

// ============================================================================
// WI-CORE-12: SSR Streaming XSS, Error Masking & Pipeline Wiring
// ============================================================================
describe('WI-CORE-12: SSR Streaming XSS, Error Masking & Pipeline Wiring', () => {
  it('escapes safeKeyJs for <, >, &, \\u2028, \\u2029 in both success and error-template slot paths', async () => {
    const env = createMockEnv({
      'page.njk': '<div>shell</div>',
      'err.njk': '<span>fallback</span>',
    });

    const maliciousKey = '</script><script>alert(1)</script>&\u2028\u2029';
    const stream = createHtmlStream({
      env,
      templatePath: 'page.njk',
      defer: {
        [maliciousKey]: {
          promise: Promise.reject(new Error('boom')),
          errorTemplate: 'err.njk',
        },
        [`ok-${maliciousKey}`]: Promise.resolve('safe'),
      },
    });

    const html = await collectStream(stream);
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html).toContain('\\u003c/script\\u003e\\u003cscript\\u003ealert(1)\\u003c/script\\u003e\\u0026\\u2028\\u2029');
    const scriptChunks = html.split('<script>').slice(1).map((part) => part.split('</script>')[0]);
    expect(scriptChunks.length).toBe(2);
    for (const s of scriptChunks) {
      expect(s).not.toContain('\u2028');
      expect(s).not.toContain('\u2029');
    }
  });

  it('masks raw deferred slot error messages in production HTML comments', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const env = createMockEnv({ 'page.njk': '<div>shell</div>' });
      const stream = createHtmlStream({
        env,
        templatePath: 'page.njk',
        defer: {
          secretSlot: Promise.reject(new Error('ECONNREFUSED postgres://admin:supersecret@db:5432')),
        },
      });

      const html = await collectStream(stream);
      expect(html).not.toContain('supersecret');
      expect(html).not.toContain('ECONNREFUSED');
      expect(html).toContain('<!-- Slot Error (secretSlot): Deferred slot failed -->');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('wires maybeInjectClientI18n (once) and req.signal into streaming executePagePipeline', async () => {
    const env = createMockEnv({
      'stream-i18n.njk': '<html><head><title>Test</title></head><body><div data-stream-target="part"></div></body></html>',
      'part.njk': '<p>{{ part }}</p>',
    });

    const ac = new AbortController();
    const mockReq = new EventEmitter();
    mockReq.method = 'GET';
    mockReq.path = '/stream-i18n';
    mockReq.url = '/stream-i18n';
    mockReq.headers = { 'accept-language': 'en' };
    mockReq.params = {};
    mockReq.query = {};
    mockReq.signal = ac.signal;

    const mockRes = new EventEmitter();
    const headers = new Map();
    const chunks = [];
    mockRes.req = mockReq;
    mockRes.locals = {};
    mockRes.headersSent = false;
    mockRes.writableEnded = false;
    mockRes.destroyed = false;
    mockRes.status = vi.fn().mockReturnValue(mockRes);
    mockRes.setHeader = (k, v) => headers.set(k.toLowerCase(), v);
    mockRes.getHeader = (k) => headers.get(k.toLowerCase());
    mockRes.flushHeaders = () => { mockRes.headersSent = true; };
    mockRes.write = (c) => { chunks.push(c.toString('utf8')); return true; };
    mockRes.end = () => { mockRes.writableEnded = true; mockRes.writableFinished = true; };

    await executePagePipeline({
      descriptor: { path: '/stream-i18n', file: 'stream-i18n.njk', type: 'page' },
      context: { isDev: false, options: {} },
      pageDef: {
        stream: true,
        clientI18n: { keys: ['hello'] },
        load: async () => ({
          defer: {
            part: { promise: Promise.resolve('world'), template: 'part.njk' },
          },
        }),
      },
      req: mockReq,
      res: mockRes,
      nunjucks: env,
      njkCandidate: 'stream-i18n.njk',
      hasNjkTemplate: true,
    });

    const html = chunks.join('');
    // Client i18n script should be injected exactly once (on shell, not duplicated on slot)
    const i18nMatches = html.match(/__webspresso_i18n__/g) || [];
    expect(i18nMatches.length).toBe(1);
    expect(html).toContain('<p>world</p>');
  });
});

// ============================================================================
// WI-CORE-13: Hono Adapter Hardening (core/http/hono-adapter.js)
// ============================================================================
describe('WI-CORE-13: Hono Adapter Hardening', () => {
  it('routes 500s through core/errors and masks internal details in production', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const adapter = new HonoHttpAdapter(null, { isDev: false });

      adapter.route('get', '/boom', () => {
        const err = new Error('SELECT * FROM secrets WHERE key = "abc"');
        err.details = { sql: 'secret' };
        throw err;
      });

      adapter.route('get', '/not-found', () => {
        throw new NotFoundError('Item does not exist');
      });

      adapter.route('get', '/bad-status', () => {
        const err = new Error('weird status');
        err.status = 999;
        throw err;
      });

      const r500 = await adapter.request('/boom');
      expect(r500.status).toBe(500);
      const body500 = await r500.json();
      expect(body500.message).toBe('Internal Server Error');
      expect(body500.stack).toBeUndefined();
      expect(body500.details).toBeUndefined();
      expect(JSON.stringify(body500)).not.toContain('SELECT * FROM secrets');

      const r404 = await adapter.request('/not-found');
      expect(r404.status).toBe(404);
      const body404 = await r404.json();
      expect(body404.message).toBe('Item does not exist');
      expect(body404.code).toBe('NOT_FOUND');

      const rClamped = await adapter.request('/bad-status');
      expect(rClamped.status).toBe(500);
      const bodyClamped = await rClamped.json();
      expect(bodyClamped.message).toBe('Internal Server Error');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('returns 400 on malformed JSON instead of silently falling back to {}', async () => {
    const adapter = new HonoHttpAdapter(null, { isDev: false });
    const handlerSpy = vi.fn((req, res) => res.json({ received: req.body }));

    adapter.route('post', '/json-test', handlerSpy);

    const badRes = await adapter.request('/json-test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"broken": ',
    });
    expect(badRes.status).toBe(400);
    const badBody = await badRes.json();
    expect(badBody.code).toBe('INVALID_JSON_PAYLOAD');
    expect(handlerSpy).not.toHaveBeenCalled();

    // Empty body with application/json still works as {}
    const emptyRes = await adapter.request('/json-test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '',
    });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ received: {} });
  });

  it('sets Connection: close and destroys request socket on 413 Payload Too Large in listen()', async () => {
    const adapter = new HonoHttpAdapter(null, { maxBodyBytes: 64 });
    adapter.route('post', '/upload', (req, res) => res.json({ ok: true }));

    const server = adapter.listen(0);
    await new Promise((r) => server.once('listening', r));
    try {
      const { port } = server.address();
      const response = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/upload',
            method: 'POST',
            headers: {
              'Content-Type': 'text/plain',
              'Connection': 'keep-alive',
            },
          },
          (res) => {
            let body = '';
            res.on('data', (c) => { body += c.toString('utf8'); });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
          }
        );
        req.on('error', (err) => {
          // Ignore ECONNRESET after response if socket destroyed
          if (err.code !== 'ECONNRESET') reject(err);
        });
        req.end('A'.repeat(256));
      });

      expect(response.status).toBe(413);
      expect(response.headers.connection).toBe('close');
      expect(response.body).toContain('Payload Too Large');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('fixes req.protocol (URL & trustProxy) and res.cookie() / res.clearCookie()', () => {
    const makeCtx = (url, hdrs = {}) => ({
      req: {
        method: 'GET',
        url,
        path: '/test',
        header: (name) => {
          if (!name) return hdrs;
          return hdrs[name.toLowerCase()] ?? null;
        },
        param: () => ({}),
        query: () => ({}),
      },
    });

    const httpsReq = createHonoCompatReq(makeCtx('https://example.com/test'), { trustProxy: false });
    expect(httpsReq.protocol).toBe('https');

    const untrustedProxy = createHonoCompatReq(
      makeCtx('http://example.com/test', { 'x-forwarded-proto': 'https' }),
      { trustProxy: false }
    );
    expect(untrustedProxy.protocol).toBe('http');

    const trustedProxy = createHonoCompatReq(
      makeCtx('http://example.com/test', { 'x-forwarded-proto': 'https, http' }),
      { trustProxy: true }
    );
    expect(trustedProxy.protocol).toBe('https');

    const res = createHonoCompatRes(makeCtx('https://example.com/test'), httpsReq);
    expect(res.req).toBe(httpsReq);

    const exp = new Date('2030-01-01T00:00:00.000Z');
    res.cookie('sid', 'abc', {
      maxAge: 60000,
      expires: exp,
      domain: 'example.com',
      path: '/app',
      httpOnly: true,
      secure: true,
      sameSite: true,
      partitioned: true,
    });
    res.clearCookie('old', { path: '/app' });

    const webRes = res.toResponse();
    const cookies = webRes.headers.getSetCookie();
    expect(cookies.length).toBe(2);
    expect(cookies[0]).toContain('sid=abc');
    expect(cookies[0]).toContain('Max-Age=60');
    expect(cookies[0]).toContain('Expires=Tue, 01 Jan 2030 00:00:00 GMT');
    expect(cookies[0]).toContain('Domain=example.com');
    expect(cookies[0]).toContain('Path=/app');
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[0]).toContain('Secure');
    expect(cookies[0]).toContain('SameSite=Strict');
    expect(cookies[0]).toContain('Partitioned');

    expect(cookies[1]).toContain('old=');
    expect(cookies[1]).toContain('Max-Age=0');
    expect(cookies[1]).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  });

  it('supports SSE and SSR streaming parity via res.write()/res.end() and res.req on Hono', async () => {
    const adapter = new HonoHttpAdapter();
    const env = createMockEnv({
      'hono.njk': '<div><span data-stream-target="msg"></span></div>',
    });

    adapter.route('get', '/hono-sse', async (req, res) => {
      expect(res.req).toBe(req);
      const sse = createSseStream(req, res, { heartbeat: false });
      await sse.send({ hello: 'hono' }, 'greet', 1);
      sse.close();
    });

    adapter.route('get', '/hono-ssr', async (req, res) => {
      await renderStream(res, 'hono.njk', {}, {
        env,
        defer: { msg: Promise.resolve('streamed-on-hono') },
      });
    });

    const sseRes = await adapter.request('/hono-sse');
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await sseRes.text();
    expect(sseText).toContain('id: 1\nevent: greet\ndata: {"hello":"hono"}\n\n');

    const ssrRes = await adapter.request('/hono-ssr');
    expect(ssrRes.status).toBe(200);
    expect(ssrRes.headers.get('content-type')).toContain('text/html');
    const ssrText = await ssrRes.text();
    expect(ssrText).toContain('data-stream-target="msg"');
    expect(ssrText).toContain('streamed-on-hono');
  });
});
