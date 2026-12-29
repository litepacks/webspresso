'use strict';

import { describe, it, expect, vi, afterEach } from 'vitest';
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { TextStreamController } = require('../../../../core/stream/text-stream');
const {
  runMiddlewares,
  executeApiPipeline,
  executePagePipeline,
} = require('../../../../core/http/pipeline');
const { createHonoHttpAdapter } = require('../../../../core/http/hono-adapter');
const { sendEarlyHints, createEarlyHintsMiddleware } = require('../../../../core/early-hints');
const { matchesPath } = require('../../../../core/limits/middleware');
const { parseByteSize } = require('../../../../core/limits/normalize');
const { createWebSocketAdapter } = require('../../../../core/realtime/adapters/websocket');
const { createSseAdapter } = require('../../../../core/realtime/adapters/sse');
const { createSocketIoAdapter } = require('../../../../core/realtime/adapters/socket-io');
const { SubscriptionRegistry } = require('../../../../core/realtime/registry');
const { BaseRepository } = require('../../../../core/kernel/base-repository');
const { createEventBus } = require('../../../../core/kernel/events');

function createMockRes(extra = {}) {
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.finished = false;
  res.destroyed = false;
  res.statusCode = 200;
  res._headers = {};
  res._chunks = [];
  res.setHeader = vi.fn((k, v) => {
    res._headers[k.toLowerCase()] = v;
  });
  res.getHeader = vi.fn((k) => res._headers[k.toLowerCase()]);
  res.writeHead = vi.fn((status, headers = {}) => {
    res.statusCode = status;
    for (const [k, v] of Object.entries(headers)) {
      res._headers[k.toLowerCase()] = v;
    }
    res.headersSent = true;
  });
  res.flushHeaders = vi.fn(() => {
    res.headersSent = true;
  });
  res.write = vi.fn((chunk) => {
    res._chunks.push(chunk);
    return true;
  });
  res.end = vi.fn((data) => {
    if (data !== undefined) res._chunks.push(data);
    res.headersSent = true;
    res.writableEnded = true;
    res.finished = true;
    res.emit('finish');
  });
  res.status = vi.fn((code) => {
    res.statusCode = code;
    return res;
  });
  res.json = vi.fn((payload) => {
    res._json = payload;
    res.end(JSON.stringify(payload));
    return res;
  });
  res.send = vi.fn((body) => {
    res._body = body;
    res.end(body);
    return res;
  });
  return Object.assign(res, extra);
}

function createMockReq(extra = {}) {
  const req = new EventEmitter();
  req.method = 'GET';
  req.url = '/';
  req.path = '/';
  req.headers = {};
  req.params = {};
  req.query = {};
  req.body = {};
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  return Object.assign(req, extra);
}

describe('Wave 4 — Track A (WI-CORE-26, WI-CORE-27, WI-CORE-35)', () => {
  const tempDirs = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // WI-CORE-26: TextStreamController
  // =========================================================================
  describe('WI-CORE-26: TextStreamController (core/stream/text-stream.js)', () => {
    it('resolves write() drain wait with false on finish event (never hangs)', async () => {
      const req = createMockReq();
      const res = createMockRes();
      res.write = vi.fn(() => false); // simulate backpressure

      const ctrl = new TextStreamController(req, res);
      const writePromise = ctrl.write('chunk-1');

      res.emit('finish');
      await expect(writePromise).resolves.toBe(false);
    });

    it('resolves write() drain wait with false on close event (never hangs)', async () => {
      const req = createMockReq();
      const res = createMockRes();
      res.write = vi.fn(() => false);

      const ctrl = new TextStreamController(req, res);
      const writePromise = ctrl.write('chunk-1');

      res.emit('close');
      await expect(writePromise).resolves.toBe(false);
    });

    it('ends response cleanly when constructed with a pre-aborted AbortSignal', () => {
      const ac = new AbortController();
      ac.abort();

      const req = createMockReq({ signal: ac.signal });
      const res = createMockRes();

      const ctrl = new TextStreamController(req, res);
      expect(ctrl.isClosed).toBe(true);
      expect(ctrl.isOpen).toBe(false);
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('restores prior socket.timeout when the stream closes', () => {
      const socket = {
        timeout: 30000,
        destroyed: false,
        setTimeout: vi.fn(),
        setNoDelay: vi.fn(),
        setKeepAlive: vi.fn(),
      };
      const req = createMockReq({ socket });
      const res = createMockRes();

      const ctrl = new TextStreamController(req, res);
      expect(socket.setTimeout).toHaveBeenCalledWith(0);

      ctrl.close();
      expect(socket.setTimeout).toHaveBeenLastCalledWith(30000);
    });

    it('does not force Connection: keep-alive on HTTP/2 requests', () => {
      const req = createMockReq({ httpVersionMajor: 2, httpVersionMinor: 0 });
      const res = createMockRes();

      new TextStreamController(req, res);
      expect(res._headers['connection']).toBeUndefined();
    });

    it('does not force Connection: keep-alive during shutdown', () => {
      const req = createMockReq({ app: { isShuttingDown: true } });
      const res = createMockRes();

      new TextStreamController(req, res);
      expect(res._headers['connection']).toBeUndefined();

      const req2 = createMockReq();
      const res2 = createMockRes();
      res2.setHeader('Connection', 'close');
      new TextStreamController(req2, res2);
      expect(res2._headers['connection']).toBe('close');
    });

    it('sets Connection: keep-alive on normal HTTP/1.1 non-shutdown requests', () => {
      const req = createMockReq({ httpVersionMajor: 1, httpVersionMinor: 1 });
      const res = createMockRes();

      new TextStreamController(req, res);
      expect(res._headers['connection']).toBe('keep-alive');
    });
  });

  // =========================================================================
  // WI-CORE-26: HTTP pipeline & Hono adapter
  // =========================================================================
  describe('WI-CORE-26: HTTP pipeline & Hono adapter', () => {
    it('runs auth middleware BEFORE x-webspresso-validate-fields check', async () => {
      const order = [];
      const authMw = (req, res, next) => {
        order.push('auth');
        if (!req.headers.authorization) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        next();
      };

      // Unauthenticated request with validate-fields header must hit 401, not 400
      const reqUnauth = createMockReq({
        method: 'POST',
        headers: { 'x-webspresso-validate-fields': 'email' },
      });
      const resUnauth = createMockRes();

      await executeApiPipeline({
        descriptor: { path: '/api/secret', method: 'POST' },
        apiDef: { validateFields: false },
        handlerFn: () => ({ ok: true }),
        middlewares: [authMw],
        req: reqUnauth,
        res: resUnauth,
      });

      expect(order).toEqual(['auth']);
      expect(resUnauth.statusCode).toBe(401);
      expect(resUnauth._json).toEqual({ error: 'Unauthorized' });

      // Authenticated request then hits 400 FIELD_VALIDATION_NOT_ENABLED
      const reqAuth = createMockReq({
        method: 'POST',
        headers: {
          authorization: 'Bearer ok',
          'x-webspresso-validate-fields': 'email',
        },
      });
      const resAuth = createMockRes();

      await executeApiPipeline({
        descriptor: { path: '/api/secret', method: 'POST' },
        apiDef: { validateFields: false },
        handlerFn: () => ({ ok: true }),
        middlewares: [authMw],
        req: reqAuth,
        res: resAuth,
      });

      expect(resAuth.statusCode).toBe(400);
      expect(resAuth._json.code).toBe('FIELD_VALIDATION_NOT_ENABLED');
    });

    it('runMiddlewares stops cleanly on res close event without hanging', async () => {
      const ran = [];
      const req = createMockReq();
      const res = createMockRes();

      const mw1 = (_req, _res, _next) => {
        ran.push('mw1');
        // Never calls next(); client disconnects instead
        setTimeout(() => {
          _res.destroyed = true;
          _res.emit('close');
        }, 5);
      };
      const mw2 = (_req, _res, next) => {
        ran.push('mw2');
        next();
      };

      await runMiddlewares([mw1, mw2], req, res);
      expect(ran).toEqual(['mw1']);
    });

    it('HonoHttpAdapter settles middleware chain cleanly when res.destroy() emits close', async () => {
      const adapter = createHonoHttpAdapter();
      const ran = [];

      adapter.route(
        'get',
        '/abort-test',
        (_req, res, _next) => {
          ran.push('mw1');
          setTimeout(() => res.destroy(), 5);
        },
        (_req, res) => {
          ran.push('handler');
          res.json({ ok: true });
        }
      );

      const response = await adapter.request('/abort-test');
      expect(response).toBeInstanceOf(Response);
      expect(ran).toEqual(['mw1']);
    });
  });

  // =========================================================================
  // WI-CORE-26: Early Hints HTTP/1.0 guard
  // =========================================================================
  describe('WI-CORE-26: Early Hints HTTP/1.0 guard (core/early-hints/index.js)', () => {
    it('does not send 103 Early Hints to HTTP/1.0 clients in sendEarlyHints', async () => {
      const writeEarlyHints = vi.fn();
      const res = {
        req: { httpVersionMajor: 1, httpVersionMinor: 0 },
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        writeEarlyHints,
      };

      const cb = vi.fn();
      const sent = sendEarlyHints(res, ['/app.css'], cb);
      expect(sent).toBe(false);
      expect(writeEarlyHints).not.toHaveBeenCalled();

      await new Promise((r) => process.nextTick(r));
      expect(cb).toHaveBeenCalledTimes(1);
    });

    it('does not send 103 Early Hints to HTTP/0.9 or string "1.0" clients', () => {
      const writeEarlyHints = vi.fn();
      const res09 = {
        req: { httpVersionMajor: 0, httpVersionMinor: 9 },
        writeEarlyHints,
      };
      const resStr10 = {
        req: { httpVersion: '1.0' },
        writeEarlyHints,
      };

      expect(sendEarlyHints(res09, ['/app.css'])).toBe(false);
      expect(sendEarlyHints(resStr10, ['/app.css'])).toBe(false);
      expect(writeEarlyHints).not.toHaveBeenCalled();
    });

    it('createEarlyHintsMiddleware blocks HTTP/1.0 and allows HTTP/1.1+', () => {
      const mw = createEarlyHintsMiddleware({ links: ['/style.css'] });
      const next = vi.fn();

      const res10 = { writeEarlyHints: vi.fn() };
      const req10 = { method: 'GET', httpVersionMajor: 1, httpVersionMinor: 0 };
      mw(req10, res10, next);
      expect(res10.writeEarlyHints).not.toHaveBeenCalled();
      expect(res10.earlyHints(['/extra.js'])).toBe(false);

      const res11 = { writeEarlyHints: vi.fn() };
      const req11 = { method: 'GET', httpVersionMajor: 1, httpVersionMinor: 1 };
      res11.req = req11;
      mw(req11, res11, next);
      expect(res11.writeEarlyHints).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // WI-CORE-26: Payload Limits regex escaping/caching & parseByteSize
  // =========================================================================
  describe('WI-CORE-26: Limits matchesPath & parseByteSize', () => {
    it('escapes regex metacharacters in parameterized paths', () => {
      expect(matchesPath('/api/v1.0/users/:id/file.json', '/api/v1.0/users/42/file.json')).toBe(true);
      expect(matchesPath('/api/v1.0/users/:id/file.json', '/api/v1X0/users/42/fileXjson')).toBe(false);

      // Metacharacters like parentheses and plus must match literally without ReDoS
      expect(matchesPath('/api/(a+)+/:id', '/api/(a+)+/123')).toBe(true);
      expect(matchesPath('/api/(a+)+/:id', '/api/aaaaaa/123')).toBe(false);
    });

    it('rejects negative, NaN, Infinity, invalid types, and malformed numeric values in parseByteSize', () => {
      expect(() => parseByteSize(-1)).toThrow(RangeError);
      expect(() => parseByteSize(-1024)).toThrow(RangeError);
      expect(() => parseByteSize(NaN)).toThrow(RangeError);
      expect(() => parseByteSize(Infinity)).toThrow(RangeError);
      expect(() => parseByteSize(-Infinity)).toThrow(RangeError);

      expect(() => parseByteSize('-5mb')).toThrow(RangeError);
      expect(() => parseByteSize('-100')).toThrow(RangeError);
      expect(() => parseByteSize('NaN')).toThrow(RangeError);
      expect(() => parseByteSize('Infinity')).toThrow(RangeError);
      expect(() => parseByteSize('1.2.3mb')).toThrow(RangeError);
      expect(() => parseByteSize('100xyz')).toThrow(RangeError);
      expect(() => parseByteSize('100 mb extra')).toThrow(RangeError);

      expect(() => parseByteSize(null)).toThrow(TypeError);
      expect(() => parseByteSize(undefined)).toThrow(TypeError);
      expect(() => parseByteSize({})).toThrow(TypeError);
      expect(() => parseByteSize(true)).toThrow(TypeError);
    });
  });

  // =========================================================================
  // WI-CORE-27: Realtime adapters scoping, pending connect, Socket.IO cleanup
  // =========================================================================
  describe('WI-CORE-27: Realtime adapters (websocket, sse, socket-io)', () => {
    it('WebSocketAdapter emits unscoped frames on "message" instead of broadcasting to channels', async () => {
      class FakeWS {
        constructor() {
          setTimeout(() => this.onopen?.({}), 2);
        }
        send() {}
        close() {}
      }

      const adapter = createWebSocketAdapter({ url: 'wss://test/rt', WebSocket: FakeWS });
      await adapter.connect({ auth: {} });

      const chA = [];
      const chB = [];
      const unscoped = [];

      adapter.subscribe('room:a', {}, { received: (d) => chA.push(d) });
      adapter.subscribe('room:b', {}, { received: (d) => chB.push(d) });
      adapter.on('message', (m) => unscoped.push(m));

      // Raw string unscoped frame
      adapter.socket.onmessage({ data: 'plain-frame' });
      // JSON without matching identifier
      adapter.socket.onmessage({ data: JSON.stringify({ type: 'ping', ts: 1 }) });
      // JSON with unknown identifier
      adapter.socket.onmessage({ data: JSON.stringify({ identifier: 'room:other', data: { x: 1 } }) });
      // Scoped frame for room:a
      adapter.socket.onmessage({ data: JSON.stringify({ identifier: 'room:a', data: { hello: 1 } }) });

      expect(chA).toEqual([{ hello: 1 }]);
      expect(chB).toEqual([]);
      expect(unscoped).toEqual([
        'plain-frame',
        { type: 'ping', ts: 1 },
        { identifier: 'room:other', data: { x: 1 } },
      ]);
    });

    it('WebSocketAdapter rejects pending connect() promise when disconnect() is called', async () => {
      class HangingWS {
        send() {}
        close() {}
      }

      const adapter = createWebSocketAdapter({ url: 'wss://test/rt', WebSocket: HangingWS });
      const connectPromise = adapter.connect({ auth: {} });
      // Wait a tick for async resolveWebSocketUrl
      await new Promise((r) => setTimeout(r, 5));
      adapter.disconnect();

      await expect(connectPromise).rejects.toThrow(/disconnected while connecting/i);
    });

    it('SseAdapter emits unscoped frames on "message" instead of broadcasting to channels', async () => {
      class FakeES {
        constructor() {
          setTimeout(() => this.onopen?.({}), 2);
        }
        close() {}
      }

      const adapter = createSseAdapter({ url: '/events', EventSource: FakeES });
      await adapter.connect({ auth: {} });

      const chA = [];
      const unscoped = [];
      adapter.subscribe('alerts', {}, { received: (d) => chA.push(d) });
      adapter.on('message', (m) => unscoped.push(m));

      adapter.eventSource.onmessage({ data: 'unscoped-text' });
      adapter.eventSource.onmessage({ data: JSON.stringify({ identifier: 'other', data: 123 }) });
      adapter.eventSource.onmessage({ data: JSON.stringify({ identifier: 'alerts', data: 'scoped-ok' }) });

      expect(chA).toEqual(['scoped-ok']);
      expect(unscoped).toEqual(['unscoped-text', { identifier: 'other', data: 123 }]);
    });

    it('SseAdapter rejects pending connect() promise when disconnect() is called', async () => {
      class HangingES {
        close() {}
      }

      const adapter = createSseAdapter({ url: '/events', EventSource: HangingES });
      const connectPromise = adapter.connect({ auth: {} });
      await new Promise((r) => setTimeout(r, 5));
      adapter.disconnect();

      await expect(connectPromise).rejects.toThrow(/disconnected while connecting/i);
    });

    it('SocketIoAdapter rejects pending connect() on disconnect() and cleans up all listeners', async () => {
      class TrackedSocket extends EventEmitter {
        constructor() {
          super();
          this.connected = false;
        }
        off(ev, fn) {
          this.removeListener(ev, fn);
        }
        disconnect() {
          this.connected = false;
        }
      }

      // 1. Pending connect rejection on disconnect
      const sock1 = new TrackedSocket();
      const adapter1 = createSocketIoAdapter({ url: 'http://test', io: () => sock1 });
      const pending = adapter1.connect({ auth: {} });
      await new Promise((r) => setTimeout(r, 5));
      adapter1.disconnect();
      await expect(pending).rejects.toThrow(/disconnected while connecting/i);
      expect(sock1.listenerCount('connect')).toBe(0);
      expect(sock1.listenerCount('disconnect')).toBe(0);
      expect(sock1.listenerCount('connect_error')).toBe(0);
      expect(sock1.listenerCount('message')).toBe(0);

      // 2. Full listener cleanup on unsubscribe & disconnect
      const sock2 = new TrackedSocket();
      const adapter2 = createSocketIoAdapter({
        url: 'http://test',
        io: () => {
          setTimeout(() => {
            sock2.connected = true;
            sock2.emit('connect');
          }, 2);
          return sock2;
        },
      });

      await adapter2.connect({ auth: {} });
      const unscoped = [];
      adapter2.on('message', (m) => unscoped.push(m));
      sock2.emit('message', { sys: 'hello' });
      expect(unscoped).toEqual([{ sys: 'hello' }]);

      const sub1 = adapter2.subscribe('room:1', {}, { received: () => {} });
      adapter2.subscribe('room:2', {}, { received: () => {} });
      expect(sock2.listenerCount('room:1')).toBe(1);
      expect(sock2.listenerCount('room:2')).toBe(1);

      sub1.unsubscribe();
      expect(sock2.listenerCount('room:1')).toBe(0);
      expect(sock2.listenerCount('room:2')).toBe(1);

      adapter2.disconnect();
      expect(sock2.listenerCount('room:2')).toBe(0);
      expect(sock2.listenerCount('connect')).toBe(0);
      expect(sock2.listenerCount('disconnect')).toBe(0);
      expect(sock2.listenerCount('connect_error')).toBe(0);
      expect(sock2.listenerCount('message')).toBe(0);
    });
  });

  // =========================================================================
  // WI-CORE-27: Kernel BaseRepository TOCTOU & EventBus sync throw isolation
  // =========================================================================
  describe('WI-CORE-27: Kernel BaseRepository & EventBus', () => {
    it('BaseRepository.update() re-looks up record by id after async beforeUpdate shifts indices', async () => {
      const bus = createEventBus();
      const repo = new BaseRepository(bus, { resource: 'item' });

      const r1 = await repo.create({ id: 'id-1', name: 'first' });
      const r2 = await repo.create({ id: 'id-2', name: 'second' });
      const r3 = await repo.create({ id: 'id-3', name: 'third' });

      let shifted = false;
      bus.on('orm.item.beforeUpdate', async () => {
        if (!shifted) {
          shifted = true;
          // Delete r1 during async hook, shifting r2 from index 1 -> 0 and r3 from 2 -> 1
          await repo.delete(r1.id);
        }
      });

      const updated = await repo.update(r2.id, { name: 'second-updated' });
      expect(updated.id).toBe('id-2');
      expect(updated.name).toBe('second-updated');

      // Ensure r3 was NOT overwritten by stale index!
      const r3Idx = repo._store.findIndex(r3.id);
      expect(r3Idx).not.toBe(-1);
      expect(repo._store.getAt(r3Idx)).toEqual({ id: 'id-3', name: 'third' });
    });

    it('BaseRepository.update() throws if target record is deleted during beforeUpdate', async () => {
      const bus = createEventBus();
      const repo = new BaseRepository(bus, { resource: 'item' });
      const r1 = await repo.create({ id: 'id-1', name: 'gone' });

      bus.on('orm.item.beforeUpdate', async () => {
        const idx = repo._store.findIndex(r1.id);
        if (idx !== -1) repo._store.deleteAt(idx);
      });

      await expect(repo.update(r1.id, { name: 'new' })).rejects.toThrow('Record not found: id-1');
    });

    it('BaseRepository.delete() re-looks up record by id after async beforeDelete shifts indices', async () => {
      const bus = createEventBus();
      const repo = new BaseRepository(bus, { resource: 'item' });

      const r1 = await repo.create({ id: 'id-1', name: 'first' });
      const r2 = await repo.create({ id: 'id-2', name: 'second' });
      const r3 = await repo.create({ id: 'id-3', name: 'third' });

      let shifted = false;
      bus.on('orm.item.beforeDelete', async (ctx) => {
        if (!shifted && ctx.payload.id === r2.id) {
          shifted = true;
          // Remove r1 directly to shift indices while deleting r2
          const idx1 = repo._store.findIndex(r1.id);
          if (idx1 !== -1) repo._store.deleteAt(idx1);
        }
      });

      await repo.delete(r2.id);

      // r2 must be gone, r3 must still exist intact!
      expect(repo._store.findIndex(r2.id)).toBe(-1);
      const r3Idx = repo._store.findIndex(r3.id);
      expect(r3Idx).not.toBe(-1);
      expect(repo._store.getAt(r3Idx)).toEqual({ id: 'id-3', name: 'third' });
    });

    it('createEventBus().publish() isolates synchronous throws so all subsequent listeners run', async () => {
      const bus = createEventBus();
      const executed = [];

      bus.on('evt', () => {
        executed.push('first-throws');
        throw new Error('sync explosion');
      });
      bus.on('evt', () => {
        executed.push('second-sync');
      });
      bus.on('evt', async () => {
        await Promise.resolve();
        executed.push('third-async');
      });

      await expect(
        bus.publish('evt', bus.buildContext({}, { source: 'system' }))
      ).rejects.toThrow('sync explosion');

      expect(executed).toEqual(['first-throws', 'second-sync', 'third-async']);
    });

    it('createEventBus({ onError }).publish() reports errors via onError and resolves after all listeners run', async () => {
      const reported = [];
      const bus = createEventBus({
        onError: (err, eventName) => reported.push({ msg: err.message, eventName }),
      });
      const executed = [];

      bus.on('evt', () => {
        executed.push(1);
        throw new Error('err-1');
      });
      bus.on('evt', async () => {
        executed.push(2);
        throw new Error('err-2');
      });
      bus.on('evt', () => {
        executed.push(3);
      });

      await bus.publish('evt', bus.buildContext({}, { source: 'system' }));
      expect(executed).toEqual([1, 2, 3]);
      expect(reported).toEqual([
        { msg: 'err-1', eventName: 'evt' },
        { msg: 'err-2', eventName: 'evt' },
      ]);
    });
  });

  // =========================================================================
  // WI-CORE-35: Pipeline non-blocking template check & SubscriptionRegistry fan-out
  // =========================================================================
  describe('WI-CORE-35: Pipeline template check & SubscriptionRegistry fan-out', () => {
    it('executePagePipeline never calls synchronous fs.existsSync on hot request path and caches in non-dev', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webspresso-w4-tpl-'));
      tempDirs.push(dir);
      const tplFile = path.join(dir, 'index.njk');
      fs.writeFileSync(tplFile, '<h1>Hello</h1>', 'utf8');

      const existsSpy = vi.spyOn(fs, 'existsSync');
      const accessSpy = vi.spyOn(fs.promises, 'access');

      const nunjucks = {
        render: (_file, _data, cb) => cb(null, '<h1>Hello</h1>'),
      };
      const descriptor = { path: '/cached-page', file: 'cached-page.js' };

      const req1 = createMockReq({ path: '/cached-page' });
      const res1 = createMockRes();
      await executePagePipeline({
        descriptor,
        context: { isDev: false },
        pageDef: { load: () => ({ title: 'Hi' }) },
        req: req1,
        res: res1,
        nunjucks,
        njkCandidate: tplFile,
      });

      const req2 = createMockReq({ path: '/cached-page' });
      const res2 = createMockRes();
      await executePagePipeline({
        descriptor,
        context: { isDev: false },
        pageDef: { load: () => ({ title: 'Hi' }) },
        req: req2,
        res: res2,
        nunjucks,
        njkCandidate: tplFile,
      });

      expect(res1._body).toBe('<h1>Hello</h1>');
      expect(res2._body).toBe('<h1>Hello</h1>');
      expect(existsSpy).not.toHaveBeenCalledWith(tplFile);
      expect(accessSpy).toHaveBeenCalledTimes(1);
    });

    it('SubscriptionRegistry supports multi-subscriber fan-out without overwriting or premature unsubscribe', () => {
      const registry = new SubscriptionRegistry();
      const adapterSubCalls = [];
      const adapterUnsubCalls = [];

      const onAdapterSubscribe = (sub) => {
        adapterSubCalls.push(sub.key);
        return { unsubscribe: () => {} };
      };
      const onAdapterUnsubscribe = (sub) => {
        adapterUnsubCalls.push(sub.key);
      };

      const received1 = [];
      const received2 = [];
      const connected1 = vi.fn();
      const connected2 = vi.fn();

      const sub1 = registry.register({
        identifier: 'chat:room-1',
        params: { org: 'acme' },
        callbacks: {
          received: (d) => received1.push(d),
          connected: connected1,
        },
        onAdapterSubscribe,
        onAdapterUnsubscribe,
      });

      const sub2 = registry.register({
        identifier: 'chat:room-1',
        params: { org: 'acme' },
        callbacks: {
          received: (d) => received2.push(d),
          connected: connected2,
        },
        onAdapterSubscribe,
        onAdapterUnsubscribe,
      });

      // Single underlying adapter subscription
      expect(adapterSubCalls).toHaveLength(1);
      expect(registry.getAll()).toHaveLength(1);

      // Fan-out to both subscribers
      const channel = registry.get(sub1.key);
      channel.notifyConnected();
      channel.notifyReceived({ text: 'msg-1' });

      expect(connected1).toHaveBeenCalledTimes(1);
      expect(connected2).toHaveBeenCalledTimes(1);
      expect(received1).toEqual([{ text: 'msg-1' }]);
      expect(received2).toEqual([{ text: 'msg-1' }]);

      // Unsubscribing sub1 must NOT tear down the channel for sub2
      sub1.unsubscribe();
      expect(adapterUnsubCalls).toHaveLength(0);
      expect(registry.has(sub1.key)).toBe(true);

      channel.notifyReceived({ text: 'msg-2' });
      expect(received1).toEqual([{ text: 'msg-1' }]);
      expect(received2).toEqual([{ text: 'msg-1' }, { text: 'msg-2' }]);

      // Unsubscribing sub2 (the last subscriber) tears down the underlying channel
      sub2.unsubscribe();
      expect(adapterUnsubCalls).toHaveLength(1);
      expect(registry.has(sub1.key)).toBe(false);
    });
  });
});
