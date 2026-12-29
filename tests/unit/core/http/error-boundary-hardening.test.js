/**
 * Wave 1 Track C (WI-CORE-5) Regression Tests:
 * - HTTP error status clamping & safe production masking in normalizeError()
 * - CircuitBreakerOpenError & CircuitBreakerTimeoutError default expose: false
 * - centralErrorHandler guards for nullable req.path and non-standard res.setHeader
 * @vitest-environment node
 */

import { describe, it, expect, vi } from 'vitest';

const { HttpError, WebspressoError } = require('../../../../core/errors');
const {
  CircuitBreakerOpenError: DomainCircuitBreakerOpenError,
  CircuitBreakerTimeoutError: DomainCircuitBreakerTimeoutError,
} = require('../../../../core/errors/domain');
const {
  CircuitBreakerOpenError: ResilienceCircuitBreakerOpenError,
  CircuitBreakerTimeoutError: ResilienceCircuitBreakerTimeoutError,
} = require('../../../../core/resilience/errors');
const {
  normalizeError,
  toErrorResponseObject,
} = require('../../../../core/errors/normalize');
const {
  preferJsonErrorResponse,
  createCentralErrorHandler,
} = require('../../../../core/errors/middleware');

describe('WI-CORE-5: Core HTTP & Error Boundary Hardening', () => {
  describe('normalizeError() HTTP status code clamping', () => {
    const invalidStatuses = [
      { label: '0', value: 0 },
      { label: 'negative (-1)', value: -1 },
      { label: '200 (2xx)', value: 200 },
      { label: '399 (below 400)', value: 399 },
      { label: '600 (above 599)', value: 600 },
      { label: '999 (out of range)', value: 999 },
      { label: 'NaN', value: Number.NaN },
      { label: 'Infinity', value: Number.POSITIVE_INFINITY },
      { label: '404.5 (non-integer float)', value: 404.5 },
      { label: '"ENOENT" (string)', value: 'ENOENT' },
    ];

    it.each(invalidStatuses)(
      'clamps Error with invalid status=$label to 500 with expose: false in production',
      ({ value }) => {
        const raw = new Error('Internal secret database details');
        raw.status = value;
        raw.expose = true;

        const normalized = normalizeError(raw, false);

        expect(normalized).toBeInstanceOf(HttpError);
        expect(normalized.status).toBe(500);
        expect(normalized.statusCode).toBe(500);
        expect(normalized.expose).toBe(false);
        expect(normalized.message).toBe('Internal Server Error');

        const payload = toErrorResponseObject(normalized, false);
        expect(payload.status).toBe(500);
        expect(payload.error).toBe('Internal Server Error');
        expect(payload.message).toBe('Internal Server Error');
        expect(JSON.stringify(payload)).not.toContain('Internal secret database details');
      }
    );

    it.each(invalidStatuses)(
      'clamps plain object with invalid status=$label to 500 with expose: false in production',
      ({ value }) => {
        const raw = { status: value, message: 'Sensitive plain object detail', expose: true };

        const normalized = normalizeError(raw, false);

        expect(normalized).toBeInstanceOf(HttpError);
        expect(normalized.status).toBe(500);
        expect(normalized.expose).toBe(false);
        expect(normalized.message).toBe('Internal Server Error');
      }
    );

    it.each([0, 200, 999, Number.NaN, 404.5])(
      'clamps HttpError/WebspressoError with invalid status=%s to 500 with expose: false',
      (invalidStatus) => {
        const err = new HttpError(invalidStatus, 'Leaked internal state', { expose: true });
        const normalized = normalizeError(err, false);

        expect(normalized).toBeInstanceOf(HttpError);
        expect(normalized.status).toBe(500);
        expect(normalized.expose).toBe(false);
        expect(normalized.message).toBe('Internal Server Error');

        const webErr = new WebspressoError('Leaked base error', { status: invalidStatus });
        const normWeb = normalizeError(webErr, false);
        expect(normWeb.status).toBe(500);
        expect(normWeb.expose).toBe(false);
      }
    );

    it('falls back to valid numeric statusCode when status is a non-numeric string like ENOENT', () => {
      const err = new Error('Resource missing');
      err.status = 'ENOENT';
      err.statusCode = 404;

      const normalized = normalizeError(err, false);
      expect(normalized.status).toBe(404);
      expect(normalized.expose).toBe(true);
      expect(normalized.message).toBe('Resource missing');
    });

    it('clamps invalid statusCode when status is absent', () => {
      const err = new Error('Weird statusCode');
      err.statusCode = 200;

      const normalized = normalizeError(err, false);
      expect(normalized.status).toBe(500);
      expect(normalized.expose).toBe(false);
      expect(normalized.message).toBe('Internal Server Error');
    });

    it.each([400, 401, 403, 404, 422, 429, 499, 500, 502, 503, 504, 599])(
      'preserves valid HTTP error integer status code %d',
      (validStatus) => {
        const err = new Error(`Error ${validStatus}`);
        err.status = validStatus;

        const normalized = normalizeError(err, false);
        expect(normalized.status).toBe(validStatus);
        expect(normalized.expose).toBe(validStatus < 500);

        const plainNormalized = normalizeError({ status: validStatus, message: `Plain ${validStatus}` }, false);
        expect(plainNormalized.status).toBe(validStatus);
        expect(plainNormalized.expose).toBe(validStatus < 500);
      }
    );

    it('preserves original message in dev mode when status is clamped to 500', () => {
      const err = new Error('Dev debug info');
      err.status = 999;

      const normalized = normalizeError(err, true);
      expect(normalized.status).toBe(500);
      expect(normalized.expose).toBe(false);
      expect(normalized.message).toBe('Dev debug info');

      const payload = toErrorResponseObject(normalized, true);
      expect(payload.status).toBe(500);
      expect(payload.message).toBe('Dev debug info');
    });
  });

  describe('CircuitBreaker errors default expose: false & production masking', () => {
    const errorPairs = [
      {
        label: 'core/resilience/errors',
        OpenError: ResilienceCircuitBreakerOpenError,
        TimeoutError: ResilienceCircuitBreakerTimeoutError,
      },
      {
        label: 'core/errors/domain',
        OpenError: DomainCircuitBreakerOpenError,
        TimeoutError: DomainCircuitBreakerTimeoutError,
      },
    ];

    describe.each(errorPairs)('$label', ({ OpenError, TimeoutError }) => {
      it('defaults CircuitBreakerOpenError to expose: false and masks breaker name in production', () => {
        const err = new OpenError('internal-payments-db-primary', 30000);

        expect(err.status).toBe(503);
        expect(err.code).toBe('CIRCUIT_BREAKER_OPEN');
        expect(err.expose).toBe(false);
        expect(err.breakerName).toBe('internal-payments-db-primary');

        const prodPayload = toErrorResponseObject(err, false);
        expect(prodPayload).toEqual({
          status: 503,
          error: 'Service Unavailable',
          message: 'Service Unavailable',
          code: 'CIRCUIT_BREAKER_OPEN',
        });
        expect(JSON.stringify(prodPayload)).not.toContain('internal-payments-db-primary');

        const devPayload = toErrorResponseObject(err, true);
        expect(devPayload.message).toContain('internal-payments-db-primary');
      });

      it('defaults CircuitBreakerTimeoutError to expose: false and masks breaker name in production', () => {
        const err = new TimeoutError('internal-fraud-rpc', 2500);

        expect(err.status).toBe(504);
        expect(err.code).toBe('CIRCUIT_BREAKER_TIMEOUT');
        expect(err.expose).toBe(false);
        expect(err.breakerName).toBe('internal-fraud-rpc');

        const prodPayload = toErrorResponseObject(err, false);
        expect(prodPayload).toEqual({
          status: 504,
          error: 'Gateway Timeout',
          message: 'Gateway Timeout',
          code: 'CIRCUIT_BREAKER_TIMEOUT',
        });
        expect(JSON.stringify(prodPayload)).not.toContain('internal-fraud-rpc');
        expect(JSON.stringify(prodPayload)).not.toContain('2500');

        const devPayload = toErrorResponseObject(err, true);
        expect(devPayload.message).toContain('internal-fraud-rpc');
      });

      it('allows explicit expose: true override via options', () => {
        const openErr = new OpenError('public-api', 5000, { expose: true });
        expect(openErr.expose).toBe(true);
        expect(toErrorResponseObject(openErr, false).message).toContain('public-api');

        const timeoutErr = new TimeoutError('public-api', 1500, { expose: true });
        expect(timeoutErr.expose).toBe(true);
        expect(toErrorResponseObject(timeoutErr, false).message).toContain('public-api');
      });
    });

    it('masks CircuitBreakerOpenError through centralErrorHandler in production', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const handler = createCentralErrorHandler({ isDev: false });
        const req = { path: '/api/checkout', headers: {} };
        const res = {
          headersSent: false,
          status: vi.fn().mockReturnThis(),
          json: vi.fn().mockReturnThis(),
          send: vi.fn().mockReturnThis(),
          setHeader: vi.fn(),
        };

        await handler(
          new ResilienceCircuitBreakerOpenError('stripe-vault-internal', 10000),
          req,
          res,
          vi.fn()
        );

        expect(res.status).toHaveBeenCalledWith(503);
        const body = res.json.mock.calls[0][0];
        expect(body.status).toBe(503);
        expect(body.message).toBe('Service Unavailable');
        expect(JSON.stringify(body)).not.toContain('stripe-vault-internal');
      } finally {
        consoleSpy.mockRestore();
      }
    });
  });

  describe('centralErrorHandler null/non-standard req & res guards', () => {
    it('preferJsonErrorResponse safely handles null/undefined req, missing req.path, and missing req.headers', () => {
      expect(preferJsonErrorResponse(null)).toBe(false);
      expect(preferJsonErrorResponse(undefined)).toBe(false);
      expect(preferJsonErrorResponse({})).toBe(false);
      expect(preferJsonErrorResponse({ path: undefined, headers: undefined })).toBe(false);
      expect(preferJsonErrorResponse({ path: null, headers: null })).toBe(false);
      expect(preferJsonErrorResponse({ url: '/api/orders?limit=10', headers: {} })).toBe(true);
      expect(preferJsonErrorResponse({ url: '/_admin/api/users', headers: {} })).toBe(true);
      expect(preferJsonErrorResponse({ url: '/dashboard?tab=1', headers: {} })).toBe(false);
    });

    it('handles raw IncomingMessage-like req without req.path cleanly without throwing', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const handler = createCentralErrorHandler({ isDev: false });
        const rawReq = {
          url: '/api/raw-endpoint?foo=bar',
          method: 'POST',
          headers: {},
        };
        const res = {
          headersSent: false,
          status: vi.fn().mockReturnThis(),
          json: vi.fn().mockReturnThis(),
          send: vi.fn().mockReturnThis(),
          setHeader: vi.fn(),
        };

        const err = new Error('Boom');
        err.source = 'raw-handler.js';

        await expect(handler(err, rawReq, res, vi.fn())).resolves.not.toThrow();
        expect(res.status).toHaveBeenCalledWith(500);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            status: 500,
            error: 'Internal Server Error',
            message: 'Internal Server Error',
          })
        );
      } finally {
        consoleSpy.mockRestore();
      }
    });

    it('handles req with neither req.path nor req.url nor req.headers cleanly', async () => {
      const handler = createCentralErrorHandler({ isDev: false });
      const minimalReq = {};
      const res = {
        headersSent: false,
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
        send: vi.fn().mockReturnThis(),
        setHeader: vi.fn(),
      };

      const err = new HttpError(404, 'Missing');
      await expect(handler(err, minimalReq, res, vi.fn())).resolves.not.toThrow();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.send).toHaveBeenCalled();
    });

    it('guards missing or non-callable res.setHeader when HttpError has custom headers', async () => {
      const handler = createCentralErrorHandler({ isDev: false });
      const req = { path: '/api/rate-limit', headers: {} };
      const partialRes = {
        headersSent: false,
        // intentionally no setHeader function
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
        send: vi.fn().mockReturnThis(),
      };

      const err = new HttpError(429, 'Too many requests', {
        headers: { 'Retry-After': '60' },
      });

      await expect(handler(err, req, partialRes, vi.fn())).resolves.not.toThrow();
      expect(partialRes.status).toHaveBeenCalledWith(429);
      expect(partialRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 429,
          message: 'Too many requests',
        })
      );
    });

    it('does not call res.setHeader if res.headersSent is true', async () => {
      const handler = createCentralErrorHandler({ isDev: false });
      const req = { path: '/api/sent', headers: {} };
      const res = {
        headersSent: true,
        setHeader: vi.fn(),
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
      };
      const next = vi.fn();
      const err = new HttpError(429, 'Too many requests', {
        headers: { 'Retry-After': '60' },
      });

      await handler(err, req, res, next);
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(err);
    });
  });
});
