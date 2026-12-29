'use strict';

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { Writable } from 'stream';
import express from 'express';
import request from 'supertest';

const {
  redactSensitive,
  redactUrlQuery,
  isSensitiveKey,
  normalizeRedactKey,
  formatGcp,
  formatAws,
  formatJson,
  formatPretty,
} = require('../../../../core/logger/formatters');

const {
  parseW3cTraceparent,
  formatW3cTraceparent,
  extractTraceContext,
} = require('../../../../core/logger/trace');

const {
  createLogger,
  createLogMiddleware,
} = require('../../../../core/logger');

const {
  setupMetricsMiddleware,
} = require('../../../../core/metrics/middleware');

const {
  createCentralErrorHandler,
} = require('../../../../core/errors/middleware');
const { NotFoundError } = require('../../../../core/errors');

const {
  createFlashMiddleware,
  normalizeErrors,
  encodeFlashCookie,
  decodeFlashCookie,
  MAX_FLASH_COOKIE_BYTES,
} = require('../../../../core/forms/flash');

class MemoryStream extends Writable {
  constructor() {
    super();
    this.lines = [];
  }
  _write(chunk, _encoding, callback) {
    this.lines.push(chunk.toString().trim());
    callback();
  }
}

describe('Wave 3 — WI-CORE-18: Shared Redaction, Traceparent, Logger, Error Boundary & Flash', () => {
  // =========================================================================
  // 1. core/logger/formatters.js
  // =========================================================================
  describe('core/logger/formatters — Redaction & Serialization', () => {
    it('redacts sensitive keys separator-insensitively (-, _, spaces, casing)', () => {
      const input = {
        'api-key': 'k1',
        'x-api-key': 'k2',
        'X-API-KEY': 'k3',
        api_key: 'k4',
        apiKey: 'k5',
        'api key': 'k6',
        password: 'p1',
        user_password: 'p2',
        passwd: 'p3',
        passphrase: 'p4',
        token: 't1',
        'access-token': 't2',
        refresh_token: 't3',
        secret: 's1',
        'client-secret': 's2',
        ssn: '123-45-6789',
        user_ssn: '999-99-9999',
        cvv: '123',
        'card-cvv': '456',
        _csrf: 'csrf1',
        'x-csrf-token': 'csrf2',
        otp: '654321',
        totp: '111222',
        authorization: 'Bearer xyz',
        cookie: 'sid=abc',
        'set-cookie': 'sid=def',
        'credit-card': '4111-1111',
        'private-key': '-----BEGIN KEY-----',
        safeName: 'Alice',
        orderId: 42,
      };

      const cleaned = redactSensitive(input);
      for (const key of Object.keys(input)) {
        if (key === 'safeName' || key === 'orderId') {
          expect(cleaned[key]).toBe(input[key]);
        } else {
          expect(cleaned[key]).toBe('[REDACTED]');
        }
      }
    });

    it('supports custom redactKeys separator-insensitively and ignores empty patterns', () => {
      expect(normalizeRedactKey('X-Custom_Key Name')).toBe('xcustomkeyname');
      expect(isSensitiveKey('my-custom-field', ['my_custom_field', ''])).toBe(true);
      expect(isSensitiveKey('normalField', ['my_custom_field', ''])).toBe(false);

      const cleaned = redactSensitive(
        { 'my-custom-field': 'top-secret', normalField: 'ok' },
        ['my_custom_field', '']
      );
      expect(cleaned['my-custom-field']).toBe('[REDACTED]');
      expect(cleaned.normalField).toBe('ok');
    });

    it('redactUrlQuery redacts sensitive query parameters while preserving non-sensitive params and hash', () => {
      const url = 'https://example.com/cb?page=2&token=abc123&x-api-key=secret&api%2Dkey=enc&sort=asc#section';
      const redacted = redactUrlQuery(url);
      expect(redacted).toBe(
        'https://example.com/cb?page=2&token=[REDACTED]&x-api-key=[REDACTED]&api%2Dkey=[REDACTED]&sort=asc#section'
      );

      // Relative URL without hash
      expect(redactUrlQuery('/auth/verify?otp=999888&email=a@b.com')).toBe(
        '/auth/verify?otp=[REDACTED]&email=a@b.com'
      );

      // No query string or no sensitive params -> unchanged
      expect(redactUrlQuery('/api/items')).toBe('/api/items');
      expect(redactUrlQuery('/api/items?page=1&limit=20')).toBe('/api/items?page=1&limit=20');
      expect(redactUrlQuery(null)).toBeNull();
    });

    it('redacts sensitive query parameters in httpRequest.url across all formatters', () => {
      const entry = {
        level: 'info',
        message: 'GET /auth/cb',
        httpRequest: {
          method: 'GET',
          url: '/auth/cb?code=ok&access_token=topsecret&x-api-key=mykey',
          status: 200,
          latencyMs: 12,
        },
      };

      const gcp = JSON.parse(formatGcp(entry));
      expect(gcp.httpRequest.requestUrl).toBe('/auth/cb?code=ok&access_token=[REDACTED]&x-api-key=[REDACTED]');

      const aws = JSON.parse(formatAws(entry));
      expect(aws.http.path).toBe('/auth/cb?code=ok&access_token=[REDACTED]&x-api-key=[REDACTED]');

      const json = JSON.parse(formatJson(entry));
      expect(json.httpRequest.url).toBe('/auth/cb?code=ok&access_token=[REDACTED]&x-api-key=[REDACTED]');

      const pretty = formatPretty(entry);
      expect(pretty).toContain('access_token=[REDACTED]');
      expect(pretty).toContain('x-api-key=[REDACTED]');
      expect(pretty).not.toContain('topsecret');
      expect(pretty).not.toContain('mykey');
    });

    it('handles circular references with WeakSet guard without falsely flagging shared DAG refs', () => {
      const shared = { id: 1, token: 'secret' };
      const dag = { first: shared, second: shared };
      const cleanedDag = redactSensitive(dag);
      expect(cleanedDag.first).toEqual({ id: 1, token: '[REDACTED]' });
      expect(cleanedDag.second).toEqual({ id: 1, token: '[REDACTED]' });

      const cyclic = { name: 'root' };
      cyclic.self = cyclic;
      const cleanedCyclic = redactSensitive(cyclic);
      expect(cleanedCyclic.name).toBe('root');
      expect(cleanedCyclic.self).toBe('[Circular]');
    });

    it('serializes Map and Set cleanly with nested redaction and cycle protection', () => {
      const map = new Map([
        ['user', 'bob'],
        ['x-api-key', 'secret-map-key'],
        ['nested', { password: 'pw', ok: true }],
      ]);
      const set = new Set(['alpha', { ssn: '111-22-3333', safe: 7 }]);

      const cleaned = redactSensitive({ map, set });
      expect(cleaned.map).toEqual({
        user: 'bob',
        'x-api-key': '[REDACTED]',
        nested: { password: '[REDACTED]', ok: true },
      });
      expect(cleaned.set).toEqual(['alpha', { ssn: '[REDACTED]', safe: 7 }]);

      // Ensure Map with __proto__ key does not pollute Object.prototype
      const protoMap = new Map([['__proto__', { polluted: true }]]);
      const cleanedProto = redactSensitive(protoMap);
      expect(({}).polluted).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(cleanedProto, '__proto__')).toBe(true);
    });

    it('serializes Error.cause recursively, redacts sensitive Error fields, and guards circular causes', () => {
      const rootCause = new Error('DB auth failed');
      rootCause.code = 'EAUTH';
      rootCause.password = 'db-pass';

      const topErr = new Error('Request failed', { cause: rootCause });
      topErr.status = 500;
      topErr.apiKey = 'leaked-key';

      const cleaned = redactSensitive({ err: topErr });
      expect(cleaned.err.message).toBe('Request failed');
      expect(cleaned.err.status).toBe(500);
      expect(cleaned.err.apiKey).toBe('[REDACTED]');
      expect(cleaned.err.cause.message).toBe('DB auth failed');
      expect(cleaned.err.cause.code).toBe('EAUTH');
      expect(cleaned.err.cause.password).toBe('[REDACTED]');

      // Circular cause
      const selfErr = new Error('Loop');
      selfErr.cause = selfErr;
      const cleanedLoop = redactSensitive(selfErr);
      expect(cleanedLoop.cause).toBe('[Circular]');
    });
  });

  // =========================================================================
  // 2. W3C traceparent parsing & emission + aborted request logging
  // =========================================================================
  describe('core/logger/trace & core/metrics/middleware — W3C traceparent', () => {
    it('strictly validates W3C traceparent (lowercase hex, non-zero IDs, version, sampled flag)', () => {
      // Valid sampled=true
      const valid1 = parseW3cTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
      expect(valid1).toMatchObject({
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        sampled: true,
        platform: 'w3c',
      });

      // Valid sampled=false
      const valid0 = parseW3cTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00');
      expect(valid0.sampled).toBe(false);

      // Invalid: uppercase hex
      expect(parseW3cTraceparent('00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01')).toBeNull();
      // Invalid: all-zero trace-id
      expect(parseW3cTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull();
      // Invalid: all-zero parent-id
      expect(parseW3cTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01')).toBeNull();
      // Invalid: version ff
      expect(parseW3cTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull();
      // Invalid: version 00 with trailing fields
      expect(parseW3cTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra')).toBeNull();
      // Valid: future version 01 with trailing fields
      const future = parseW3cTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra');
      expect(future).not.toBeNull();
      expect(future.sampled).toBe(true);
    });

    it('formatW3cTraceparent emits valid non-zero lowercase hex even for invalid inputs', () => {
      const fromInvalid = formatW3cTraceparent({
        traceId: 'not-valid-hex-id',
        spanId: '0000000000000000',
        sampled: false,
      });
      expect(fromInvalid).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);
      expect(fromInvalid).not.toContain('00000000000000000000000000000000');
      expect(fromInvalid).not.toContain('-0000000000000000-');

      const fromValid = formatW3cTraceparent({
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        sampled: true,
      });
      expect(fromValid).toBe('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    });

    it('metrics middleware preserves unsampled W3C flag and rejects non-hex x-request-id in traceparent', async () => {
      const app = express();
      setupMetricsMiddleware(app, true);
      app.get('/ping', (_req, res) => res.json({ ok: true }));

      // 1. Incoming unsampled traceparent -> must emit -00
      const unsampledHeader = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00';
      const res1 = await request(app).get('/ping').set('traceparent', unsampledHeader);
      expect(res1.headers['traceparent']).toBe(unsampledHeader);

      // 2. Non-hex x-request-id -> x-trace-id kept, traceparent must still be valid W3C hex
      const res2 = await request(app).get('/ping').set('x-request-id', 'custom-req-xyz');
      expect(res2.headers['x-trace-id']).toBe('custom-req-xyz');
      expect(res2.headers['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

      // 3. Invalid all-zero incoming traceparent -> replaced with valid non-zero traceparent
      const res3 = await request(app)
        .get('/ping')
        .set('traceparent', '00-00000000000000000000000000000000-00f067aa0ba902b7-01');
      expect(res3.headers['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      expect(res3.headers['traceparent']).not.toContain('00000000000000000000000000000000');
    });

    it('extractTraceContext ignores invalid W3C traceparent and falls back safely', () => {
      const ctx = extractTraceContext({
        headers: {
          traceparent: '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
        },
      });
      expect(ctx.platform).toBe('generic');
      expect(ctx.traceId).not.toBe('00000000000000000000000000000000');
    });
  });

  describe('core/logger/index — Aborted Request Logging', () => {
    it('logs aborted requests on res close when !res.writableEnded without duplicating on finish', () => {
      const stream = new MemoryStream();
      const logger = createLogger({ format: 'json', stream });
      const mw = createLogMiddleware(logger);

      // Case 1: Aborted request (close fires without finish, writableEnded === false)
      const req1 = { method: 'POST', originalUrl: '/api/upload?token=secret123', headers: { 'user-agent': 'test' }, ip: '127.0.0.1' };
      const res1 = new EventEmitter();
      res1.writableEnded = false;
      res1.statusCode = 200;

      mw(req1, res1, () => {});
      res1.emit('close');

      expect(stream.lines).toHaveLength(1);
      const abortEntry = JSON.parse(stream.lines[0]);
      expect(abortEntry.level).toBe('warn');
      expect(abortEntry.aborted).toBe(true);
      expect(abortEntry.message).toContain('ABORTED');
      expect(abortEntry.httpRequest.aborted).toBe(true);
      expect(abortEntry.httpRequest.url).toBe('/api/upload?token=[REDACTED]');

      // Case 2: Normal request (finish fires, then close fires) -> only 1 log entry
      const req2 = { method: 'GET', originalUrl: '/api/ok', headers: {}, ip: '127.0.0.1' };
      const res2 = new EventEmitter();
      res2.writableEnded = true;
      res2.statusCode = 200;

      mw(req2, res2, () => {});
      res2.emit('finish');
      res2.emit('close');

      expect(stream.lines).toHaveLength(2);
      const okEntry = JSON.parse(stream.lines[1]);
      expect(okEntry.level).toBe('info');
      expect(okEntry.aborted).toBeUndefined();
    });
  });

  // =========================================================================
  // 3. core/errors/middleware.js — Route error logs to req.logger
  // =========================================================================
  describe('core/errors/middleware — req.logger Integration', () => {
    it('routes 500 and dev 4xx logs to req.logger instead of console', async () => {
      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const handler = createCentralErrorHandler({ isDev: true });
        const mockLogger = {
          error: vi.fn(),
          warn: vi.fn(),
        };

        const makeRes = () => ({
          headersSent: false,
          statusCode: 200,
          setHeader: vi.fn(),
          status(code) { this.statusCode = code; return this; },
          json(body) { this.body = body; return this; },
          send(body) { this.body = body; return this; },
        });

        // 500 error -> req.logger.error
        const res500 = makeRes();
        await handler(
          new Error('Database crashed'),
          { method: 'POST', path: '/api/orders', headers: {}, logger: mockLogger },
          res500,
          () => {}
        );
        expect(res500.statusCode).toBe(500);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(consoleErrSpy).not.toHaveBeenCalled();

        // 404 error in dev -> req.logger.warn
        const res404 = makeRes();
        await handler(
          new NotFoundError('Order missing'),
          { method: 'GET', path: '/api/orders/99', headers: {}, logger: mockLogger },
          res404,
          () => {}
        );
        expect(res404.statusCode).toBe(404);
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(consoleWarnSpy).not.toHaveBeenCalled();
      } finally {
        consoleErrSpy.mockRestore();
        consoleWarnSpy.mockRestore();
      }
    });

    it('falls back gracefully to console.error when req.logger is absent or throws', async () => {
      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const handler = createCentralErrorHandler({ isDev: false });
        const makeRes = () => ({
          headersSent: false,
          statusCode: 200,
          setHeader: vi.fn(),
          status(code) { this.statusCode = code; return this; },
          json(body) { this.body = body; return this; },
          send(body) { this.body = body; return this; },
        });

        // No req.logger
        const res1 = makeRes();
        await handler(new Error('Boom 1'), { method: 'GET', path: '/api/a', headers: {} }, res1, () => {});
        expect(res1.statusCode).toBe(500);
        expect(consoleErrSpy).toHaveBeenCalledTimes(1);

        // Throwing req.logger
        const res2 = makeRes();
        const brokenLogger = { error: () => { throw new Error('logger down'); } };
        await handler(
          new Error('Boom 2'),
          { method: 'GET', path: '/api/b', headers: {}, logger: brokenLogger },
          res2,
          () => {}
        );
        expect(res2.statusCode).toBe(500);
        expect(consoleErrSpy).toHaveBeenCalledTimes(2);
      } finally {
        consoleErrSpy.mockRestore();
      }
    });
  });

  // =========================================================================
  // 4. core/forms/flash.js
  // =========================================================================
  describe('core/forms/flash — Null Prototype, req.res, Redaction & 3.5 KB Cookie Budget', () => {
    it('normalizeErrors uses Object.create(null) and survives constructor, toString, __proto__ keys', () => {
      const zodLike = {
        issues: [
          { path: ['constructor'], message: 'Bad constructor' },
          { path: ['toString'], message: 'Bad toString' },
          { path: ['__proto__'], message: 'Bad proto' },
          { path: ['email'], message: 'Invalid email' },
        ],
      };

      const normalized = normalizeErrors(zodLike);
      expect(Object.getPrototypeOf(normalized)).toBeNull();
      expect(normalized.constructor).toEqual(['Bad constructor']);
      expect(normalized.toString).toEqual(['Bad toString']);
      expect(normalized['__proto__']).toEqual(['Bad proto']);
      expect(normalized.email).toEqual(['Invalid email']);
      expect(({}).polluted).toBeUndefined();

      // Plain object with prototype-like keys
      const plainNormalized = normalizeErrors({
        constructor: 'err1',
        toString: ['err2'],
      });
      expect(Object.getPrototypeOf(plainNormalized)).toBeNull();
      expect(plainNormalized.constructor).toEqual(['err1']);
      expect(plainNormalized.toString).toEqual(['err2']);
    });

    it('sets req.res = res so req.flash(key, value) works safely without Express pre-wiring', () => {
      const mw = createFlashMiddleware();
      const req = { headers: {} };
      const cookiesSet = {};
      const res = {
        getHeader: () => undefined,
        setHeader: vi.fn(),
        removeHeader: vi.fn(),
        cookie: (name, val) => { cookiesSet[name] = val; },
        clearCookie: vi.fn(),
      };

      mw(req, res, () => {});
      expect(req.res).toBe(res);
      expect(res.req).toBe(req);

      // Should not throw when calling req.flash(key, value)
      req.flash('success', 'Profile saved');
      expect(cookiesSet.__ws_flash).toBeDefined();
      expect(decodeFlashCookie(cookiesSet.__ws_flash)).toEqual({ success: 'Profile saved' });
    });

    it('withInput redacts sensitive fields separator-insensitively and recursively', () => {
      const mw = createFlashMiddleware();
      const req = {
        headers: {},
        body: {
          email: 'alice@example.com',
          password: 'pw1',
          password_confirmation: 'pw1',
          'api-key': 'k1',
          'x-api-key': 'k2',
          token: 't1',
          secret: 's1',
          ssn: '123-45-6789',
          cvv: '999',
          _csrf: 'csrf-tok',
          otp: '123456',
          profile: {
            displayName: 'Alice',
            credit_card: '4111',
          },
        },
      };
      let savedCookie = '';
      const res = {
        getHeader: () => undefined,
        setHeader: vi.fn(),
        removeHeader: vi.fn(),
        cookie: (_name, val) => { savedCookie = val; },
        clearCookie: vi.fn(),
      };

      mw(req, res, () => {});
      res.withInput();

      const decoded = decodeFlashCookie(savedCookie);
      expect(decoded.old).toEqual({
        email: 'alice@example.com',
        profile: {
          displayName: 'Alice',
        },
      });
    });

    it('enforces 3.5 KB (3584 bytes) cookie budget by dropping old input first and truncating if needed', () => {
      expect(MAX_FLASH_COOKIE_BYTES).toBe(3584);

      // Case 1: Large `old` input + compact `errors` & `warning` -> drops `old`, preserves `errors` & `warning`
      const payload1 = {
        old: { bio: 'A'.repeat(10000) },
        errors: { email: ['Invalid email'] },
        warning: 'Please fix errors',
      };
      const enc1 = encodeFlashCookie(payload1);
      expect(Buffer.byteLength(enc1, 'utf8')).toBeLessThanOrEqual(MAX_FLASH_COOKIE_BYTES);
      const dec1 = decodeFlashCookie(enc1);
      expect(dec1.old).toBeUndefined();
      expect(dec1.errors).toEqual({ email: ['Invalid email'] });
      expect(dec1.warning).toBe('Please fix errors');

      // Case 2: Huge errors & flash messages -> still strictly <= 3584 bytes and valid JSON
      const hugeErrors = {};
      for (let i = 0; i < 100; i++) {
        hugeErrors[`field_${i}`] = ['E'.repeat(200)];
      }
      const enc2 = encodeFlashCookie({ errors: hugeErrors, notice: 'N'.repeat(5000) });
      expect(Buffer.byteLength(enc2, 'utf8')).toBeLessThanOrEqual(MAX_FLASH_COOKIE_BYTES);
      const dec2 = decodeFlashCookie(enc2);
      expect(dec2).not.toBeNull();
      expect(typeof dec2).toBe('object');
    });
  });
});
