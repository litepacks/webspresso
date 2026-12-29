'use strict';

import { describe, it, expect, afterEach } from 'vitest';
const { getClientIp } = require('../../../../core/utils/ip');
const { extractClientIp, RateLimiter, MemoryRateLimitStore } = require('../../../../core/rate-limit');
const { createFeatureFlagManager } = require('../../../../core/flags');
const { renderField } = require('../../../../core/forms/form-builder');

describe('WI-CORE-4: Centralized Proxy-Trust IP Extraction (core/utils/ip.js)', () => {
  it('defaults trustProxy to false when req.app is absent and ignores spoofed headers', () => {
    const req = {
      headers: {
        'x-forwarded-for': '203.0.113.10, 198.51.100.20',
        'x-real-ip': '203.0.113.11',
        'cf-connecting-ip': '203.0.113.12',
        'true-client-ip': '203.0.113.13',
        'fastly-client-ip': '203.0.113.14',
      },
      socket: { remoteAddress: '10.20.30.40' },
    };

    expect(getClientIp(req)).toBe('10.20.30.40');
    expect(getClientIp({ headers: { 'x-forwarded-for': '203.0.113.99' } })).toBe('127.0.0.1');
  });

  it('ignores spoofable CDN headers (CF-Connecting-IP, True-Client-IP, Fastly-Client-IP) by default even when trustProxy is true or numeric', () => {
    const req = {
      headers: {
        'cf-connecting-ip': '198.51.100.1',
        'true-client-ip': '198.51.100.2',
        'fastly-client-ip': '198.51.100.3',
        'x-forwarded-for': '1.2.3.4, 203.0.113.50',
      },
      socket: { remoteAddress: '10.0.0.1' },
    };

    expect(getClientIp(req, { trustProxy: true })).toBe('1.2.3.4');
    expect(getClientIp(req, { trustProxy: 1 })).toBe('203.0.113.50');
  });

  it('honors trustedCdnHeader ONLY when proxy is trusted', () => {
    const req = {
      headers: {
        'cf-connecting-ip': '198.51.100.77',
        'true-client-ip': '198.51.100.88',
        'fastly-client-ip': '198.51.100.99',
        'x-forwarded-for': '203.0.113.50',
      },
      socket: { remoteAddress: '10.0.0.1' },
    };

    // Untrusted proxy (default false) -> trustedCdnHeader MUST still be ignored
    expect(getClientIp(req, { trustedCdnHeader: 'cf-connecting-ip' })).toBe('10.0.0.1');
    expect(getClientIp(req, { trustProxy: false, trustedCdnHeader: 'cf-connecting-ip' })).toBe('10.0.0.1');

    // Trusted proxy + explicit trustedCdnHeader -> honored
    expect(getClientIp(req, { trustProxy: 1, trustedCdnHeader: 'CF-Connecting-IP' })).toBe('198.51.100.77');
    expect(getClientIp(req, { trustProxy: true, trustedCdnHeader: 'true-client-ip' })).toBe('198.51.100.88');
    expect(getClientIp(req, { trustProxy: 1, trustedCdnHeader: ['x-missing', 'fastly-client-ip'] })).toBe('198.51.100.99');
  });

  it('supports numeric trustProxy hop counting right-to-left', () => {
    const req = {
      headers: {
        'x-forwarded-for': '1.1.1.1, 203.0.113.50, 10.0.0.2',
      },
      socket: { remoteAddress: '10.0.0.1' },
    };

    expect(getClientIp(req, { trustProxy: 0 })).toBe('10.0.0.1');
    expect(getClientIp(req, { trustProxy: -1 })).toBe('10.0.0.1');
    expect(getClientIp(req, { trustProxy: 1 })).toBe('10.0.0.2');
    expect(getClientIp(req, { trustProxy: 2 })).toBe('203.0.113.50');
    expect(getClientIp(req, { trustProxy: 5 })).toBe('1.1.1.1');
  });

  it('supports string (loopback/CIDR), array, and function trustProxy settings without Express req.app', () => {
    const fromLoopback = {
      headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.55' },
      socket: { remoteAddress: '127.0.0.1' },
    };
    const fromExternal = {
      headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.55' },
      socket: { remoteAddress: '198.51.100.44' },
    };

    expect(getClientIp(fromLoopback, { trustProxy: 'loopback' })).toBe('203.0.113.55');
    expect(getClientIp(fromExternal, { trustProxy: 'loopback' })).toBe('198.51.100.44');

    const multiHopCidr = {
      headers: { 'x-forwarded-for': '203.0.113.70, 10.0.1.5' },
      socket: { remoteAddress: '10.0.0.1' },
    };
    expect(getClientIp(multiHopCidr, { trustProxy: '10.0.0.0/8' })).toBe('203.0.113.70');
    expect(getClientIp(multiHopCidr, { trustProxy: ['loopback', '10.0.0.0/8'] })).toBe('203.0.113.70');
    expect(getClientIp(multiHopCidr, { trustProxy: (ip) => ip.startsWith('10.') })).toBe('203.0.113.70');
    expect(getClientIp(fromExternal, { trustProxy: (ip) => ip.startsWith('10.') })).toBe('198.51.100.44');
  });

  it('respects Express req.app.get("trust proxy") and trustedCdnHeader only when peer is trusted', () => {
    const untrustedPeer = {
      app: { get: (k) => (k === 'trust proxy' ? 'loopback' : undefined) },
      headers: {
        'x-forwarded-for': '1.2.3.4',
        'cf-connecting-ip': '198.51.100.9',
      },
      ip: '198.51.100.44',
      socket: { remoteAddress: '198.51.100.44' },
    };

    expect(getClientIp(untrustedPeer, { trustedCdnHeader: 'cf-connecting-ip' })).toBe('198.51.100.44');

    const trustedPeer = {
      app: { get: (k) => (k === 'trust proxy' ? 'loopback' : undefined) },
      headers: {
        'x-forwarded-for': '203.0.113.50',
        'cf-connecting-ip': '198.51.100.9',
      },
      ip: '203.0.113.50',
      socket: { remoteAddress: '127.0.0.1' },
    };

    expect(getClientIp(trustedPeer)).toBe('203.0.113.50');
    expect(getClientIp(trustedPeer, { trustedCdnHeader: 'cf-connecting-ip' })).toBe('198.51.100.9');
  });
});

describe('WI-CORE-4: Rate Limiter & Feature Flag Manager Unified IP Contract', () => {
  const stores = [];

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop().destroy();
    }
  });

  it('extractClientIp rejects spoofed headers by default and honors trustProxy + trustedCdnHeader', () => {
    const req = {
      headers: {
        'cf-connecting-ip': '198.51.100.2',
        'true-client-ip': '198.51.100.3',
        'fastly-client-ip': '198.51.100.4',
        'x-forwarded-for': '1.2.3.4, 203.0.113.80',
      },
      socket: { remoteAddress: '::ffff:10.0.0.9' },
    };

    expect(extractClientIp(req)).toBe('10.0.0.9');
    expect(extractClientIp(req, { trustProxy: 1 })).toBe('203.0.113.80');
    expect(extractClientIp(req, { trustProxy: 1, trustedCdnHeader: 'cf-connecting-ip' })).toBe('198.51.100.2');
    expect(extractClientIp(req, { trustedCdnHeader: 'cf-connecting-ip' })).toBe('10.0.0.9');
  });

  it('RateLimiter preserves numeric trustProxy: 1 (does NOT coerce to false) and passes trustedCdnHeader', async () => {
    const store = new MemoryRateLimitStore();
    stores.push(store);

    const limiter = new RateLimiter({
      limit: 1,
      window: '1m',
      store,
      trustProxy: 1,
    });

    expect(limiter.trustProxy).toBe(1);

    // Two different real clients (rightmost XFF), both spoofing the same leftmost IP and CF header
    const makeReq = (realClient) => ({
      headers: {
        'cf-connecting-ip': '198.51.100.99',
        'x-forwarded-for': `1.2.3.4, ${realClient}`,
      },
      socket: { remoteAddress: '10.0.0.1' },
    });

    const makeRes = () => {
      const state = { status: 200, headers: {} };
      return {
        state,
        setHeader: (k, v) => { state.headers[k.toLowerCase()] = v; },
        status: (code) => {
          state.status = code;
          return { json: () => {}, send: () => {} };
        },
      };
    };

    let nextCount = 0;
    await limiter.middleware(makeReq('203.0.113.1'), makeRes(), () => { nextCount++; });
    await limiter.middleware(makeReq('203.0.113.2'), makeRes(), () => { nextCount++; });
    expect(nextCount).toBe(2);

    // Second request from 203.0.113.1 with different spoofed leftmost IP is still blocked
    const blockedRes = makeRes();
    let blockedNext = false;
    await limiter.middleware(
      {
        headers: {
          'cf-connecting-ip': '198.51.100.100',
          'x-forwarded-for': '9.9.9.9, 203.0.113.1',
        },
        socket: { remoteAddress: '10.0.0.1' },
      },
      blockedRes,
      () => { blockedNext = true; }
    );
    expect(blockedNext).toBe(false);
    expect(blockedRes.state.status).toBe(429);
  });

  it('RateLimiter Hono middleware rejects spoofed headers by default and respects trustProxy + trustedCdnHeader', async () => {
    const store1 = new MemoryRateLimitStore();
    const store2 = new MemoryRateLimitStore();
    stores.push(store1, store2);

    const makeHonoCtx = (hdrs, remoteAddr = '10.0.0.5') => ({
      env: { remoteAddr },
      req: {
        path: '/api/data',
        method: 'GET',
        header: (name) => (name ? hdrs[name.toLowerCase()] : hdrs),
      },
      header: () => {},
      text: () => {},
      json: (data, status) => ({ data, status }),
    });

    // Default trustProxy (false): rotating XFF / CF-Connecting-IP from same remoteAddr is blocked on 2nd hit
    const strictLimiter = new RateLimiter({ limit: 1, window: '1m', store: store1 });
    let passed = false;
    await strictLimiter.middleware(
      makeHonoCtx({ 'x-forwarded-for': '203.0.113.1', 'cf-connecting-ip': '198.51.100.1' }),
      async () => { passed = true; }
    );
    expect(passed).toBe(true);

    const second = await strictLimiter.middleware(
      makeHonoCtx({ 'x-forwarded-for': '203.0.113.2', 'cf-connecting-ip': '198.51.100.2' }),
      async () => {}
    );
    expect(second.status).toBe(429);

    // Explicit trustProxy: 1 + trustedCdnHeader: 'cf-connecting-ip'
    const cdnLimiter = new RateLimiter({
      limit: 1,
      window: '1m',
      store: store2,
      trustProxy: 1,
      trustedCdnHeader: 'cf-connecting-ip',
    });
    let cdnPassed = 0;
    await cdnLimiter.middleware(
      makeHonoCtx({ 'cf-connecting-ip': '198.51.100.10' }),
      async () => { cdnPassed++; }
    );
    await cdnLimiter.middleware(
      makeHonoCtx({ 'cf-connecting-ip': '198.51.100.11' }),
      async () => { cdnPassed++; }
    );
    expect(cdnPassed).toBe(2);
  });

  it('FeatureFlagManager rejects spoofed IP headers by default and respects trustProxy + trustedCdnHeader in Express & Hono', async () => {
    const capturedIps = [];
    const flagDef = {
      condition: (ctx) => {
        capturedIps.push(ctx.ip);
        return ctx.ip === '203.0.113.50' || ctx.ip === '198.51.100.77';
      },
    };

    // 1. Default (untrusted proxy) - Express
    const defaultMgr = createFeatureFlagManager({ flags: { ip_gate: flagDef } });
    const reqDefault = {
      headers: {
        'x-forwarded-for': '203.0.113.50',
        'cf-connecting-ip': '198.51.100.77',
      },
      socket: { remoteAddress: '10.0.0.8' },
    };
    await defaultMgr.middleware()(reqDefault, { locals: {} }, () => {});
    expect(reqDefault.hasFeature('ip_gate')).toBe(false);
    expect(capturedIps.at(-1)).toBe('10.0.0.8');

    // 2. Default (untrusted proxy) - Hono
    const honoStore = new Map();
    const honoDefault = {
      env: { remoteAddr: '10.0.0.9' },
      req: {
        path: '/test',
        header: (name) => {
          const map = {
            'x-forwarded-for': '203.0.113.50',
            'cf-connecting-ip': '198.51.100.77',
          };
          return name ? map[name.toLowerCase()] : map;
        },
      },
      set: (k, v) => honoStore.set(k, v),
      get: (k) => honoStore.get(k),
    };
    await defaultMgr.middleware()(honoDefault, async () => {});
    expect(honoDefault.hasFeature('ip_gate')).toBe(false);
    expect(capturedIps.at(-1)).toBe('10.0.0.9');

    // 3. Numeric trustProxy: 1 (ignores CF header, counts right-to-left XFF)
    const hopMgr = createFeatureFlagManager({
      flags: { ip_gate: flagDef },
      trustProxy: 1,
    });
    const reqHop = {
      headers: {
        'cf-connecting-ip': '198.51.100.77',
        'x-forwarded-for': '1.2.3.4, 203.0.113.50',
      },
      socket: { remoteAddress: '10.0.0.8' },
    };
    await hopMgr.middleware()(reqHop, { locals: {} }, () => {});
    expect(reqHop.hasFeature('ip_gate')).toBe(true);
    expect(capturedIps.at(-1)).toBe('203.0.113.50');

    // 4. Explicit trustProxy: 1 + trustedCdnHeader: 'cf-connecting-ip' in Hono
    const cdnMgr = createFeatureFlagManager({
      flags: { ip_gate: flagDef },
      trustProxy: 1,
      trustedCdnHeader: 'cf-connecting-ip',
    });
    const honoCdnStore = new Map();
    const honoCdn = {
      env: { remoteAddr: '10.0.0.9' },
      req: {
        path: '/test',
        header: (name) => {
          const map = {
            'cf-connecting-ip': '198.51.100.77',
            'x-forwarded-for': '1.2.3.4',
          };
          return name ? map[name.toLowerCase()] : map;
        },
      },
      set: (k, v) => honoCdnStore.set(k, v),
      get: (k) => honoCdnStore.get(k),
    };
    await cdnMgr.middleware()(honoCdn, async () => {});
    expect(honoCdn.hasFeature('ip_gate')).toBe(true);
    expect(capturedIps.at(-1)).toBe('198.51.100.77');
  });
});

describe('WI-CORE-6: Form Builder XSS & HTML Attribute Injection Hardening', () => {
  it('blocks malicious HTML attribute keys while preserving valid keys', () => {
    const html = renderField('username', {
      type: 'text',
      attributes: {
        'data-testid': 'user-input',
        'aria-label': 'Username',
        'xml:lang': 'en',
        'onload="alert(1)"': 'x',
        'foo" onclick="x': 'bar',
        'data-x autofocus onfocus=alert(1)': '1',
        '123-bad': 'nope',
        '': 'empty',
      },
    });

    expect(html).toContain('data-testid="user-input"');
    expect(html).toContain('aria-label="Username"');
    expect(html).toContain('xml:lang="en"');
    expect(html).not.toContain('onload');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('onfocus');
    expect(html).not.toContain('autofocus');
    expect(html).not.toContain('123-bad');
  });

  it('coerces textarea rows to a positive integer and neutralizes injection payloads', () => {
    const injected = renderField('bio', {
      type: 'textarea',
      rows: '4" onfocus="alert(1)',
    });
    expect(injected).toContain('rows="4"');
    expect(injected).not.toContain('onfocus');

    const zeroRows = renderField('bio', { type: 'textarea', rows: 0 });
    expect(zeroRows).toContain('rows="4"');

    const negativeRows = renderField('bio', { type: 'textarea', rows: -10 });
    expect(negativeRows).toContain('rows="4"');

    const floatRows = renderField('bio', { type: 'textarea', rows: 6.9 });
    expect(floatRows).toContain('rows="6"');

    const stringIntRows = renderField('bio', { type: 'textarea', rows: '8' });
    expect(stringIntRows).toContain('rows="8"');
  });

  it('escapes errorClass via escapeHtml on checkbox, textarea, select, and standard inputs', () => {
    const maliciousErrorClass = 'is-invalid" onclick="alert(1)';
    const ctx = {
      req: {
        __flash: {
          errors: {
            terms: ['Required'],
            bio: ['Too short'],
            role: ['Invalid'],
            email: ['Bad email'],
          },
        },
      },
    };

    const checkboxHtml = renderField('terms', {
      type: 'checkbox',
      errorClass: maliciousErrorClass,
    }, ctx);
    expect(checkboxHtml).toContain('class="form-check-input is-invalid&quot; onclick=&quot;alert(1)"');
    expect(checkboxHtml).not.toContain('" onclick="');

    const textareaHtml = renderField('bio', {
      type: 'textarea',
      errorClass: maliciousErrorClass,
    }, ctx);
    expect(textareaHtml).toContain('is-invalid&quot; onclick=&quot;alert(1)');
    expect(textareaHtml).not.toContain('" onclick="');

    const selectHtml = renderField('role', {
      type: 'select',
      selectOptions: ['user', 'admin'],
      errorClass: maliciousErrorClass,
    }, ctx);
    expect(selectHtml).toContain('is-invalid&quot; onclick=&quot;alert(1)');
    expect(selectHtml).not.toContain('" onclick="');

    const inputHtml = renderField('email', {
      type: 'email',
      errorClass: maliciousErrorClass,
    }, ctx);
    expect(inputHtml).toContain('is-invalid&quot; onclick=&quot;alert(1)');
    expect(inputHtml).not.toContain('" onclick="');
  });
});
