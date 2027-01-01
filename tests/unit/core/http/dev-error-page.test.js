import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  renderDevErrorHtml,
  parseStackFrames,
  readCodeFrame,
  redactSensitiveData,
  buildAiErrorMarkdown,
} = require('../../../../core/errors/dev-page');
const {
  createCentralErrorHandler,
  renderDefaultErrorHtml,
} = require('../../../../core/errors/middleware');
const { BadRequestError } = require('../../../../core/errors');

describe('Development Error Page (core/errors/dev-page)', () => {
  describe('parseStackFrames', () => {
    it('parses V8 app, vendor, async, and anonymous frames accurately', () => {
      const cwd = '/workspace/app';
      const stack = [
        'Error: Boom',
        '    at async load (/workspace/app/pages/dashboard.js:42:11)',
        '    at /workspace/app/services/user/get.js:18:5',
        '    at Layer.handle (/workspace/app/node_modules/express/lib/router.js:95:5)',
        '    at node:internal/process/task_queues:95:5',
      ].join('\n');

      const frames = parseStackFrames(stack, cwd);
      expect(frames).toHaveLength(4);

      expect(frames[0]).toMatchObject({
        fn: 'async load',
        displayFile: 'pages/dashboard.js',
        line: 42,
        column: 11,
        isVendor: false,
        isInternal: false,
      });

      expect(frames[1]).toMatchObject({
        fn: '<anonymous>',
        displayFile: 'services/user/get.js',
        line: 18,
        column: 5,
        isVendor: false,
      });

      expect(frames[2].isVendor).toBe(true);
      expect(frames[3].isVendor).toBe(true);
      expect(frames[3].isInternal).toBe(true);
    });
  });

  describe('readCodeFrame', () => {
    it('reads surrounding source lines for a real local file and marks the target line', () => {
      const thisFile = path.resolve(__dirname, 'dev-error-page.test.js');
      const frame = readCodeFrame(thisFile, 5, 2);

      expect(frame).not.toBeNull();
      expect(frame.targetLine).toBe(5);
      expect(frame.lines.length).toBeGreaterThanOrEqual(3);
      const target = frame.lines.find((l) => l.isTarget);
      expect(target).toBeDefined();
      expect(target.number).toBe(5);
    });

    it('returns null safely for missing or internal node paths', () => {
      expect(readCodeFrame('node:internal/timers', 10)).toBeNull();
      expect(readCodeFrame('/definitely/does/not/exist/file.js', 10)).toBeNull();
    });
  });

  describe('redactSensitiveData', () => {
    it('redacts sensitive headers and nested payload secrets and handles circular refs', () => {
      const cyclic = { name: 'ok', password: 'super-secret-password' };
      cyclic.self = cyclic;

      const redacted = redactSensitiveData({
        authorization: 'Bearer secret-jwt',
        cookie: 'sid=abc123',
        'x-api-key': 'sk_live_123',
        nested: cyclic,
      });

      expect(redacted.authorization).toBe('[REDACTED]');
      expect(redacted.cookie).toBe('[REDACTED]');
      expect(redacted['x-api-key']).toBe('[REDACTED]');
      expect(redacted.nested.password).toBe('[REDACTED]');
      expect(redacted.nested.name).toBe('ok');
      expect(redacted.nested.self).toBe('[Circular]');
    });
  });

  describe('renderDevErrorHtml & security', () => {
    it('renders source code frames, tabs, Copy for AI button, and escapes XSS / script breakouts', () => {
      const err = new BadRequestError('Invalid </script><img src=x onerror=alert(1)>');
      err.details = [{ field: 'email', message: 'Required' }];

      const req = {
        method: 'POST',
        url: '/checkout?coupon=SAVE10',
        path: '/checkout',
        headers: {
          host: 'localhost:7331',
          authorization: 'Bearer top-secret-token',
          cookie: 'connect.sid=secret-session',
        },
        query: { coupon: 'SAVE10' },
        body: { email: 'test@example.com', password: 'my-secret-password' },
        user: { id: 42, email: 'test@example.com', role: 'admin', passwordHash: 'should-not-appear' },
      };

      const html = renderDevErrorHtml(err, req);

      expect(html).toContain('HTTP 400');
      expect(html).toContain('DEV MODE');
      expect(html).toContain('id="ws-copy-ai-btn"');
      expect(html).toContain('Copy for AI');
      expect(html).toContain('Stack &amp; Code');
      expect(html).toContain('Request');
      expect(html).toContain('Context &amp; Runtime');
      expect(html).toContain('dev-error-page.test.js');
      expect(html).toContain('class="code-line is-target"');
      expect(html).toContain('<pre style=');

      // Sensitive values must be redacted
      expect(html).toContain('[REDACTED]');
      expect(html).not.toContain('top-secret-token');
      expect(html).not.toContain('secret-session');
      expect(html).not.toContain('my-secret-password');
      expect(html).not.toContain('should-not-appear');

      // XSS and </script> breakout must be neutralized
      expect(html).not.toContain('<img src=x onerror=alert(1)>');
      expect(html).not.toContain('Invalid </script>');
    });

    it('builds structured AI Markdown prompt with redacted payload', () => {
      const err = new Error('Database timeout');
      const frames = parseStackFrames(err.stack);
      const md = buildAiErrorMarkdown({
        err,
        status: 500,
        errorName: 'Error',
        message: 'Database timeout',
        frames,
        primaryFrame: frames[0] || null,
        primaryCode: null,
        reqInfo: {
          method: 'POST',
          url: '/orders',
          body: { item: 'coffee', token: '[REDACTED]' },
        },
      });

      expect(md).toContain('## Webspresso Dev Error Report');
      expect(md).toContain('Database timeout');
      expect(md).toContain('POST /orders');
      expect(md).toContain('Please explain the root cause and propose a minimal fix.');
    });

    it('never exposes dev overlay or stack trace in production mode', () => {
      const err = new Error('Sensitive DB crash');
      err.status = 500;
      err.expose = false;

      const html = renderDefaultErrorHtml(err, false, { method: 'GET', path: '/secret', headers: {} });
      expect(html).toContain('Error 500');
      expect(html).toContain('Internal Server Error');
      expect(html).not.toContain('ws-copy-ai-btn');
      expect(html).not.toContain('Sensitive DB crash');
    });

    it('does not materialize lazy req.session when rendering dev error page', async () => {
      let sessionAccessed = false;
      const req = {
        method: 'GET',
        path: '/boom',
        url: '/boom',
        headers: { accept: 'text/html' },
        _wsLazySession: true,
        get session() {
          sessionAccessed = true;
          return {};
        },
      };
      const res = {
        headersSent: false,
        statusCode: 200,
        body: null,
        status(code) {
          this.statusCode = code;
          return this;
        },
        send(payload) {
          this.body = payload;
          this.headersSent = true;
          return this;
        },
      };

      const handler = createCentralErrorHandler({ isDev: true });
      await handler(new Error('Boom in dev'), req, res, () => {});

      expect(sessionAccessed).toBe(false);
      expect(res.statusCode).toBe(500);
      expect(res.body).toContain('ws-copy-ai-btn');
      expect(res.body).toContain('Boom in dev');
    });
  });
});
