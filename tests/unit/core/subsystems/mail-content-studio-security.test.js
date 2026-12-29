'use strict';

/**
 * Wave 2 Track D2 — Subsystem Security & Reliability Regression Tests
 * Covers WI-CORE-17 + Studio SSE lifecycle (WI-CORE-16):
 * 1. core/mail (production fail-fast, MemoryTransport maxMessages cap, CRLF header injection)
 * 2. core/content (URL/image protocol allowlist, default rich-text sanitization, attribute escaping)
 * 3. core/studio (production guard, auth, Host/Origin/CSRF checks, pinned CDN/SRI, column allowlist, SSE cleanup)
 * 4. core/realtime/adapters/redis ('disconnected' event + reconnect trigger, ioredis vs node-redis API separation)
 * 5. core/kernel/view (path traversal guard, template XSS escaping, prototype traversal guard)
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { EventEmitter } = require('events');

const { MemoryTransport, resolveTransport } = require('../../../../core/mail/transports');
const { createMailer, assertNoHeaderInjection } = require('../../../../core/mail/mailer');
const { normalizeFieldValue, defaultSanitizeRichHtml } = require('../../../../core/content/field-types');
const { wrapEditable, wrapEntryBlock } = require('../../../../core/content/renderer');
const { createStudioApp, startStudio } = require('../../../../core/studio/server');
const { renderStudioHtml, DEFAULT_TAILWIND_CDN, DEFAULT_EUIX_CDN } = require('../../../../core/studio/ui');
const { insertRow, updateRow, deleteRow, getTableRows } = require('../../../../core/studio/inspector');
const { createRedisAdapter } = require('../../../../core/realtime/adapters/redis');
const { createRealtime } = require('../../../../core/realtime');
const { createViewEngine, renderTemplate } = require('../../../../core/kernel/view');
const { SecurityError } = require('../../../../core/errors');
const { createDatabase } = require('../../../../core/orm');

describe('WI-CORE-17: core/mail security & bounded memory', () => {
  const origNodeEnv = process.env.NODE_ENV;
  const origSmtpHost = process.env.SMTP_HOST;

  afterEach(() => {
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    if (origSmtpHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = origSmtpHost;
  });

  it('fails fast in production when SMTP_HOST and explicit transport are unset', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.SMTP_HOST;

    expect(() => resolveTransport({})).toThrow(/SMTP_HOST.*required in production/i);
  });

  it('still permits explicit backend in production and falls back to MemoryTransport in test/dev', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.SMTP_HOST;
    expect(resolveTransport({ backend: 'memory' })).toBeInstanceOf(MemoryTransport);

    process.env.NODE_ENV = 'development';
    expect(resolveTransport({})).toBeInstanceOf(MemoryTransport);
  });

  it('bounds MemoryTransport outbox via maxMessages ring buffer', async () => {
    const transport = new MemoryTransport({ maxMessages: 3 });

    for (let i = 1; i <= 5; i++) {
      await transport.sendMail({
        to: `user${i}@example.com`,
        subject: `Msg #${i}`,
        text: `Body ${i}`,
      });
    }

    const outbox = transport.getOutbox();
    expect(outbox).toHaveLength(3);
    expect(outbox.map((m) => m.subject)).toEqual(['Msg #3', 'Msg #4', 'Msg #5']);
    expect(transport.lastMessage().subject).toBe('Msg #5');
  });

  it('rejects CRLF and NUL header injection across all header-bearing mail fields', async () => {
    const mailer = createMailer({ backend: 'memory' });

    const maliciousPayloads = [
      { to: 'victim@example.com\r\nBcc: attacker@evil.com', subject: 'Hi' },
      { to: ['ok@example.com', 'bad@example.com\nCc: evil@evil.com'], subject: 'Hi' },
      { to: { address: 'ok@example.com', name: 'Alice\r\nX-Injected: 1' }, subject: 'Hi' },
      { to: 'ok@example.com', from: 'sender@example.com\r\nX-Evil: true', subject: 'Hi' },
      { to: 'ok@example.com', cc: 'cc@example.com\r\nBcc: spy@evil.com', subject: 'Hi' },
      { to: 'ok@example.com', bcc: 'bcc@example.com\nX-Inject: 1', subject: 'Hi' },
      { to: 'ok@example.com', replyTo: 'reply@example.com\r\nSubject: Pwned', subject: 'Hi' },
      { to: 'ok@example.com', subject: 'Hello\r\nBcc: attacker@evil.com' },
      { to: 'ok@example.com', subject: 'Hello\0World' },
      { to: 'ok@example.com', subject: 'Hi', headers: { 'X-Custom': 'val\r\nX-Evil: 1' } },
      { to: 'ok@example.com', subject: 'Hi', headers: { 'X-Bad\r\nHeader': 'val' } },
    ];

    for (const payload of maliciousPayloads) {
      await expect(mailer.send(payload)).rejects.toThrow(/Invalid email header/i);
    }

    expect(mailer.getOutbox()).toHaveLength(0);

    // Valid mail still succeeds
    expect(() => assertNoHeaderInjection({
      to: 'valid@example.com',
      from: { address: 'noreply@example.com', name: 'Webspresso' },
      subject: 'Welcome!',
      headers: { 'X-Request-Id': 'abc-123' },
    })).not.toThrow();
  });
});

describe('WI-CORE-17: core/content XSS & protocol hardening', () => {
  it('blocks dangerous protocols in url and image fields', () => {
    const urlField = { name: 'link', type: 'url' };
    const imgField = { name: 'avatar', type: 'image' };

    const dangerous = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '//evil.com/phish',
      '/\\evil.com/phish',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
    ];

    for (const bad of dangerous) {
      expect(() => normalizeFieldValue(bad, urlField)).toThrow();
      expect(() => normalizeFieldValue(bad, imgField)).toThrow();
    }
  });

  it('allows http:, https:, and safe relative paths in url and image fields', () => {
    const urlField = { name: 'link', type: 'url' };
    const imgField = { name: 'avatar', type: 'image' };

    expect(normalizeFieldValue('https://example.com/page', urlField)).toBe('https://example.com/page');
    expect(normalizeFieldValue('http://example.com', urlField)).toBe('http://example.com');
    expect(normalizeFieldValue('/docs/getting-started', urlField)).toBe('/docs/getting-started');
    expect(normalizeFieldValue('./relative', urlField)).toBe('./relative');
    expect(normalizeFieldValue('#section-1', urlField)).toBe('#section-1');

    expect(normalizeFieldValue('https://cdn.example.com/a.png', imgField)).toBe('https://cdn.example.com/a.png');
    expect(normalizeFieldValue('/uploads/hero.png', imgField)).toBe('/uploads/hero.png');
    expect(normalizeFieldValue('uploads/hero.png', imgField)).toBe('uploads/hero.png');
  });

  it('sanitizes rich-text fields by default to prevent Stored XSS', () => {
    const richField = { name: 'body', type: 'rich-text' };
    const dirty = '<p>Hello <strong>World</strong></p><script>alert(1)</script><img src="x" onerror="alert(2)"><a href="javascript:alert(3)">click</a>';
    const clean = normalizeFieldValue(dirty, richField);

    expect(clean).toContain('<p>Hello <strong>World</strong></p>');
    expect(clean).not.toContain('<script>');
    expect(clean).not.toContain('onerror');
    expect(clean).not.toContain('javascript:');
    expect(defaultSanitizeRichHtml('<iframe src="https://evil.com"></iframe><p>ok</p>')).toBe('<p>ok</p>');
  });

  it('escapes HTML attributes in wrapEditable and wrapEntryBlock', () => {
    const editable = wrapEditable('Safe Text', {
      entryId: '1" onmouseover="alert(1)',
      typeSlug: 'post" onclick="alert(2)',
      field: 'title" data-x="y',
      label: 'Label "quoted" <script>',
      isAdmin: true,
    });

    expect(editable).not.toContain('" onmouseover="');
    expect(editable).not.toContain('" onclick="');
    expect(editable).toContain('&quot;');
    expect(editable).toContain('&lt;script&gt;');

    const block = wrapEntryBlock('<p>Inner</p>', {
      entryId: '5"><script>x</script>',
      typeSlug: 'hero" onfocus="evil()',
      isAdmin: true,
    });

    expect(block).not.toContain('<script>x</script>');
    expect(block).not.toContain('" onfocus="');
    expect(block).toContain('&quot;');
  });
});

describe('WI-CORE-17 & WI-CORE-16: core/studio security, column allowlist & SSE cleanup', () => {
  let db;
  let knex;
  const origNodeEnv = process.env.NODE_ENV;
  const origAllowProd = process.env.WEBSPRESSO_STUDIO_ALLOW_PRODUCTION;
  const origStudioToken = process.env.WEBSPRESSO_STUDIO_TOKEN;

  beforeEach(async () => {
    db = createDatabase({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      cache: false,
    });
    knex = db.knex;
    await knex.schema.createTable('items', (t) => {
      t.increments('id').primary();
      t.string('name').notNullable();
    });
    await knex('items').insert([{ id: 1, name: 'Widget' }]);
  });

  afterEach(async () => {
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    if (origAllowProd === undefined) delete process.env.WEBSPRESSO_STUDIO_ALLOW_PRODUCTION;
    else process.env.WEBSPRESSO_STUDIO_ALLOW_PRODUCTION = origAllowProd;
    if (origStudioToken === undefined) delete process.env.WEBSPRESSO_STUDIO_TOKEN;
    else process.env.WEBSPRESSO_STUDIO_TOKEN = origStudioToken;
    if (db) await db.destroy();
  });

  it('blocks production startup without explicit opt-in and authentication', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.WEBSPRESSO_STUDIO_ALLOW_PRODUCTION;
    delete process.env.WEBSPRESSO_STUDIO_TOKEN;

    expect(() => createStudioApp({ knex })).toThrow(/Refusing to start in production/i);
    expect(() => createStudioApp({ knex, allowInProduction: true })).toThrow(/Authentication.*required/i);

    // Succeeds with explicit opt-in + token and enforces token auth
    const studio = await startStudio({
      knex,
      port: 0,
      host: '127.0.0.1',
      silent: true,
      allowInProduction: true,
      token: 'super-secret-studio-token',
    });

    try {
      const unauth = await fetch(`${studio.url}/_studio/api/tables`);
      expect(unauth.status).toBe(401);

      const authRes = await fetch(`${studio.url}/_studio/api/tables`, {
        headers: { Authorization: 'Bearer super-secret-studio-token' },
      });
      expect(authRes.status).toBe(200);
    } finally {
      await studio.close();
    }
  });

  it('blocks DNS rebinding (invalid Host), cross-origin Origin/Referer, Sec-Fetch-Site, and bad CSRF token', async () => {
    const studio = await startStudio({
      knex,
      port: 0,
      host: '127.0.0.1',
      silent: true,
      requireCsrfToken: true,
    });

    const port = studio.server.address().port;

    try {
      // 1. Invalid Host header (DNS rebinding) via raw http.request
      const badHostStatus = await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          path: '/_studio/api/tables',
          method: 'GET',
          headers: { Host: 'attacker.evil.com' },
        }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
      });
      expect(badHostStatus).toBe(403);

      // 2. Cross-origin Origin on SQL route
      const badOrigin = await fetch(`${studio.url}/_studio/api/query`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example.com',
          'X-Studio-CSRF-Token': studio.csrfToken,
        },
        body: JSON.stringify({ sql: 'SELECT 1' }),
      });
      expect(badOrigin.status).toBe(403);

      // 3. Cross-site Sec-Fetch-Site on mutating route
      const badSecFetch = await fetch(`${studio.url}/_studio/api/tables/items/rows`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'cross-site',
          'X-Studio-CSRF-Token': studio.csrfToken,
        },
        body: JSON.stringify({ name: 'X' }),
      });
      expect(badSecFetch.status).toBe(403);

      // 4. Form-encoded simple CSRF POST rejected with 415
      const formPost = await fetch(`${studio.url}/_studio/api/query`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Studio-CSRF-Token': studio.csrfToken,
        },
        body: 'sql=DROP+TABLE+items',
      });
      expect(formPost.status).toBe(415);

      // 5. Missing/invalid CSRF token when requireCsrfToken: true
      const missingCsrf = await fetch(`${studio.url}/_studio/api/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1' }),
      });
      expect(missingCsrf.status).toBe(403);

      // 6. Valid same-origin request with valid CSRF token succeeds
      const validReq = await fetch(`${studio.url}/_studio/api/query`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: studio.url,
          'X-Studio-CSRF-Token': studio.csrfToken,
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS ok' }),
      });
      expect(validReq.status).toBe(200);
    } finally {
      await studio.close();
    }
  });

  it('pins CDN script versions in ui.js and supports SRI & offline mode', () => {
    const html = renderStudioHtml({
      csrfToken: 'tok"123',
      tailwindIntegrity: 'sha384-tailwindhash',
      euixIntegrity: 'sha384-euixhash',
    });

    expect(html).not.toContain('@latest');
    expect(html).not.toContain('@tailwindcss/browser@4"');
    expect(html).toContain(DEFAULT_TAILWIND_CDN);
    expect(html).toContain(DEFAULT_EUIX_CDN);
    expect(html).toContain('crossorigin="anonymous"');
    expect(html).toContain('integrity="sha384-tailwindhash"');
    expect(html).toContain('integrity="sha384-euixhash"');
    expect(html).toContain('content="tok&quot;123"');

    const offlineHtml = renderStudioHtml({ offline: true });
    expect(offlineHtml).not.toContain('https://unpkg.com/');
  });

  it('validates CRUD column names against schema and rejects unknown/unsafe identifiers', async () => {
    await expect(insertRow(knex, 'items', { nonexistent_col: 'x' })).rejects.toThrow(/Unknown column/i);
    await expect(insertRow(knex, 'items', { 'name; DROP TABLE items--': 'x' })).rejects.toThrow(/Invalid column name/i);
    await expect(insertRow(knex, 'items', JSON.parse('{"__proto__":{"polluted":true}}'))).rejects.toThrow(/Invalid column name/i);
    await expect(updateRow(knex, 'items', 1, { bad_col: 'x' }, 'id')).rejects.toThrow(/Unknown column/i);
    await expect(updateRow(knex, 'items', 1, { name: 'ok' }, 'unknown_pk')).rejects.toThrow(/Unknown primary key column/i);
    await expect(deleteRow(knex, 'items', 1, 'unknown_pk')).rejects.toThrow(/Unknown primary key column/i);
    await expect(getTableRows(knex, 'items', { sort: 'nonexistent' })).rejects.toThrow(/Unknown sort column/i);

    // Valid column operations still work
    const res = await insertRow(knex, 'items', { name: 'Gadget' });
    expect(res.success).toBe(true);
  });

  it('closes active SSE clients cleanly when studio.close() is called', async () => {
    const studio = await startStudio({
      knex,
      port: 0,
      host: '127.0.0.1',
      silent: true,
    });

    // Open an active SSE stream without aborting it from the client side
    const res = await fetch(`${studio.url}/_studio/api/live`);
    expect(res.status).toBe(200);
    const reader = res.body.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);

    // studio.close() must terminate active SSE streams promptly (no hang)
    const start = Date.now();
    await studio.close();
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(2000);

    // Stream should now end cleanly
    const nextChunk = await reader.read().catch(() => ({ done: true }));
    expect(nextChunk.done).toBe(true);
  });
});

describe('WI-CORE-17: core/realtime/adapters/redis disconnect & API separation', () => {
  it('emits "disconnected" (not "close") on subClient close and triggers RealtimeClient reconnect', async () => {
    const subEmitter = new EventEmitter();
    subEmitter.subscribe = vi.fn();
    subEmitter.unsubscribe = vi.fn();

    const pubClient = { publish: vi.fn(async () => {}) };

    const adapter = createRedisAdapter({
      pubClient,
      subClient: subEmitter,
      clientType: 'ioredis',
    });

    const disconnectedEvents = [];
    adapter.on('disconnected', (reason) => disconnectedEvents.push(reason));

    const client = createRealtime({
      adapter,
      isBrowser: true,
      autoConnect: false,
      reconnect: { enabled: true, initialDelay: 5, maxDelay: 10, maxAttempts: 2 },
    });

    const reconnectingSpy = vi.fn();
    client.on('reconnecting', reconnectingSpy);

    await client.connect();
    expect(adapter.isConnected()).toBe(true);

    // Simulate unexpected Redis connection drop
    subEmitter.emit('close');

    expect(adapter.isConnected()).toBe(false);
    expect(disconnectedEvents.length).toBe(1);
    expect(reconnectingSpy).toHaveBeenCalledTimes(1);

    client.destroy();
  });

  it('calls ioredis subscribe(channel) with 1 arg and node-redis subscribe(channel, listener) with 2 args', async () => {
    // 1. ioredis style
    const ioredisSub = new EventEmitter();
    ioredisSub.subscribe = vi.fn(async () => 1);
    ioredisSub.unsubscribe = vi.fn(async () => 0);

    const ioredisAdapter = createRedisAdapter({
      pubClient: { publish: vi.fn() },
      subClient: ioredisSub,
    });
    await ioredisAdapter.connect();

    const ioReceived = [];
    const ioSub = ioredisAdapter.subscribe('chat', {}, { received: (d) => ioReceived.push(d) });
    expect(ioredisSub.subscribe).toHaveBeenCalledWith('webspresso:rt:chat');
    expect(ioredisSub.subscribe.mock.calls[0].length).toBe(1);

    ioredisSub.emit('message', 'webspresso:rt:chat', JSON.stringify({ type: 'message', data: { hi: 1 } }));
    expect(ioReceived).toEqual([{ hi: 1 }]);
    ioSub.unsubscribe();
    expect(ioredisSub.unsubscribe).toHaveBeenCalledWith('webspresso:rt:chat');
    await ioredisAdapter.destroy();

    // 2. node-redis v4+ style (has pSubscribe / isOpen)
    const nodeRedisHandlers = new Map();
    const nodeRedisSub = new EventEmitter();
    nodeRedisSub.isOpen = true;
    nodeRedisSub.pSubscribe = vi.fn();
    nodeRedisSub.subscribe = vi.fn(async (ch, listener) => {
      nodeRedisHandlers.set(ch, listener);
    });
    nodeRedisSub.unsubscribe = vi.fn(async (ch, listener) => {
      if (nodeRedisHandlers.get(ch) === listener) {
        nodeRedisHandlers.delete(ch);
      }
    });

    const nodeRedisAdapter = createRedisAdapter({
      pubClient: { publish: vi.fn(), isOpen: true },
      subClient: nodeRedisSub,
    });
    await nodeRedisAdapter.connect();

    // Should NOT attach 'message' EventEmitter listener on node-redis v4 client
    expect(nodeRedisSub.listenerCount('message')).toBe(0);

    const nrReceived = [];
    const nrSub = nodeRedisAdapter.subscribe('alerts', {}, { received: (d) => nrReceived.push(d) });
    expect(nodeRedisSub.subscribe).toHaveBeenCalledTimes(1);
    expect(nodeRedisSub.subscribe.mock.calls[0].length).toBe(2);
    expect(typeof nodeRedisSub.subscribe.mock.calls[0][1]).toBe('function');

    // Deliver message via node-redis v4 callback
    nodeRedisHandlers.get('webspresso:rt:alerts')(JSON.stringify({ type: 'message', data: { ok: true } }));
    expect(nrReceived).toEqual([{ ok: true }]);

    nrSub.unsubscribe();
    expect(nodeRedisSub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(typeof nodeRedisSub.unsubscribe.mock.calls[0][1]).toBe('function');
    expect(nodeRedisHandlers.size).toBe(0);
    await nodeRedisAdapter.destroy();
  });
});

describe('WI-CORE-17: core/kernel/view traversal & XSS hardening', () => {
  it('blocks path traversal in namespace and view name with SecurityError', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-view-sec-'));
    try {
      const secretFile = path.join(tmpDir, 'secret.html');
      fs.writeFileSync(secretFile, 'TOP_SECRET');
      const viewsDir = path.join(tmpDir, 'views');
      fs.mkdirSync(path.join(viewsDir, 'plugins', 'demo', 'pages'), { recursive: true });

      const engine = createViewEngine({ appViews: viewsDir });
      engine.registerPluginViews('demo', { namespace: 'demo', pages: { ok: 'OK' } });

      expect(() => engine.renderView('demo::../../../secret', {})).toThrow(SecurityError);
      expect(() => engine.renderView('../secret::index', {})).toThrow(SecurityError);
      expect(() => engine.renderView('demo::..\\..\\secret', {})).toThrow(SecurityError);
      expect(() => engine.renderView('demo::/etc/passwd', {})).toThrow(SecurityError);
      expect(() => engine.renderPartial('demo::../secret', {})).toThrow(SecurityError);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('escapes HTML by default in renderTemplate while preserving layout content slot', () => {
    const xss = renderTemplate('Hello {{ name }}!', { name: '<script>alert(1)</script>' });
    expect(xss).toBe('Hello &lt;script&gt;alert(1)&lt;/script&gt;!');

    const raw = renderTemplate('Raw {{{ html }}}', { html: '<b>bold</b>' });
    expect(raw).toBe('Raw <b>bold</b>');

    const engine = createViewEngine({});
    engine.registerPluginViews('p', {
      namespace: 'app',
      layouts: { main: '<main title="{{ title }}">{{ content }}</main>' },
      pages: { home: '<p>{{ user }}</p>' },
    });

    const out = engine.renderView(
      'app::home',
      { title: 'A"B', user: '<img onerror=alert(1)>' },
      { layout: 'app::main' }
    );
    expect(out).toBe('<main title="A&quot;B"><p>&lt;img onerror=alert(1)&gt;</p></main>');
  });

  it('blocks prototype traversal (__proto__, constructor, prototype, inherited keys) in renderTemplate', () => {
    expect(renderTemplate('{{ constructor.name }}', {})).toBe('');
    expect(renderTemplate('{{ __proto__.toString }}', {})).toBe('');
    expect(renderTemplate('{{ prototype }}', {})).toBe('');
    expect(renderTemplate('{{ toString }}', {})).toBe('');
    expect(renderTemplate('{{ a.constructor.constructor }}', { a: {} })).toBe('');
  });
});
