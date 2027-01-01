import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createTempDir, cleanupDir } = require('../utils');
const { createClientRuntime, ClientRequestError } = require('../../core/client');
const { createDatastarAdapter } = require('../../core/client/adapter/datastar');
const { fingerprintStaticAssets } = require('../../src/bundle/fingerprint');
const { AssetManager } = require('../../src/helpers');

/**
 * Minimal DOM element stub for testing data-w-active / data-w-class / data-w-attr without jsdom.
 */
function createMiniElement(tag, attrs = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const classSet = new Set((attrs.class || '').split(/\s+/).filter(Boolean));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    isConnected: true,
    children: [],
    parentNode: null,
    style: {},
    get attributes() {
      return Array.from(attrMap.entries()).map(([name, value]) => ({ name, value }));
    },
    hasAttribute(name) {
      return attrMap.has(name);
    },
    getAttribute(name) {
      return attrMap.has(name) ? attrMap.get(name) : null;
    },
    setAttribute(name, val) {
      attrMap.set(name, String(val));
      if (name === 'class') {
        classSet.clear();
        for (const t of String(val).split(/\s+/).filter(Boolean)) classSet.add(t);
      }
    },
    removeAttribute(name) {
      attrMap.delete(name);
    },
    classList: {
      add(...tokens) {
        for (const t of tokens) classSet.add(t);
        attrMap.set('class', Array.from(classSet).join(' '));
      },
      remove(...tokens) {
        for (const t of tokens) classSet.delete(t);
        attrMap.set('class', Array.from(classSet).join(' '));
      },
      toggle(token, force) {
        const shouldHave = force !== undefined ? Boolean(force) : !classSet.has(token);
        if (shouldHave) classSet.add(token);
        else classSet.delete(token);
        attrMap.set('class', Array.from(classSet).join(' '));
        return shouldHave;
      },
      contains(token) {
        return classSet.has(token);
      },
    },
    querySelectorAll() {
      return el.children;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  return el;
}

describe('Client Behavior & Asset Ergonomics RFC', () => {
  const tempDirs = [];
  const makeTemp = () => {
    const dir = createTempDir('ws-ergo-');
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length) cleanupDir(tempDirs.pop());
    delete process.env.ASSETS_VERSION;
  });

  describe('1. bootClient({ api }) — Secure API Client', () => {
    it('injects same-origin CSRF header, dynamic async headers, Idempotency-Key, beforeRequest, and onError', async () => {
      const captured = [];
      const mockFetch = vi.fn(async (url, init) => {
        captured.push({ url, init });
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          async text() {
            return JSON.stringify({ data: { published: true } });
          },
        };
      });

      const onError = vi.fn();
      const runtime = createClientRuntime({
        syncTabs: false,
        api: {
          fetch: mockFetch,
          timeoutMs: 15000,
          csrf: {
            cookie: () => 'csrf-secret-123',
            header: 'X-CSRF-Token',
            methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
          },
          headers: async (req) => ({
            'X-Owner-Token': `owner-for-${req.url}`,
          }),
          beforeRequest: (req) => {
            req.headers['X-Trace'] = 'trace-1';
            return req;
          },
          onError,
        },
      });

      // Same-origin POST with ergonomic `{ body, idempotencyKey, timeoutMs }` envelope
      const res = await runtime.api.post('/api/creations/123/publish', {
        body: { name: 'Golb', authorName: 'Ahmet' },
        idempotencyKey: 'idem-abc-1',
        timeoutMs: 5000,
      });

      expect(res).toEqual({ data: { published: true } });
      expect(captured).toHaveLength(1);
      expect(captured[0].init.headers['X-CSRF-Token']).toBe('csrf-secret-123');
      expect(captured[0].init.headers['X-Owner-Token']).toBe('owner-for-/api/creations/123/publish');
      expect(captured[0].init.headers['Idempotency-Key']).toBe('idem-abc-1');
      expect(captured[0].init.headers['X-Trace']).toBe('trace-1');
      expect(JSON.parse(captured[0].init.body)).toEqual({ name: 'Golb', authorName: 'Ahmet' });
      expect(onError).not.toHaveBeenCalled();

      // Cross-origin POST MUST NOT leak CSRF token!
      await runtime.api.post('https://external-analytics.example.com/events', { ok: true });
      expect(captured).toHaveLength(2);
      expect(captured[1].init.headers['X-CSRF-Token']).toBeUndefined();
    });

    it('normalizes 5xx/HTML errors safely without leaking raw HTML body and marks retryable', async () => {
      const mockFetch = vi.fn(async () => ({
        ok: false,
        status: 502,
        headers: new Map([['content-type', 'text/html']]),
        async text() {
          return '<!DOCTYPE html><html><body>502 Bad Gateway Internal Stack</body></html>';
        },
      }));

      const onError = vi.fn();
      const runtime = createClientRuntime({
        syncTabs: false,
        api: { fetch: mockFetch, onError },
      });

      let caught = null;
      try {
        await runtime.api.get('/api/status');
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ClientRequestError);
      expect(caught.status).toBe(502);
      expect(caught.retryable).toBe(true);
      expect(caught.message).toBe('Server error. Please try again.');
      expect(caught.message).not.toContain('<!DOCTYPE');
      expect(caught.data).toBeNull();
      expect(onError).toHaveBeenCalledTimes(1);
    });
  });

  describe('2. webspresso build & fsy.asset() — Static File Fingerprinting', () => {
    it('hashes public/css/style.css and configured fingerprint files into manifest.json and resolves via AssetManager', () => {
      const tmp = makeTemp();
      const publicDir = path.join(tmp, 'public');
      fs.mkdirSync(path.join(publicDir, 'css'), { recursive: true });
      fs.mkdirSync(path.join(publicDir, 'dist'), { recursive: true });

      fs.writeFileSync(path.join(publicDir, 'css', 'style.css'), 'body { color: #24221f; }');
      fs.writeFileSync(path.join(publicDir, 'theme-init.js'), 'window.__theme = "dark";');
      // Existing esbuild JS entry in manifest must be preserved
      fs.writeFileSync(
        path.join(publicDir, 'dist', 'manifest.json'),
        JSON.stringify({ 'js/main.js': '/dist/main.GA5JBVU5.js' })
      );

      const res = fingerprintStaticAssets({
        cwd: tmp,
        publicDir,
        files: ['theme-init.js'],
      });

      expect(res.count).toBe(2);
      expect(res.fingerprinted['css/style.css']).toMatch(/^\/css\/style\.css\?v=[0-9a-f]{8}$/);
      expect(res.fingerprinted['theme-init.js']).toMatch(/^\/theme-init\.js\?v=[0-9a-f]{8}$/);

      // Production AssetManager reads hashed manifest entries and preserves JS entries
      const prodAssets = new AssetManager({
        publicDir,
        manifestPath: res.manifestPath,
        isDev: false,
      });
      expect(prodAssets.asset('js/main.js')).toBe('/dist/main.GA5JBVU5.js');
      expect(prodAssets.asset('css/style.css')).toBe(res.fingerprinted['css/style.css']);
      expect(prodAssets.asset('theme-init.js')).toBe(res.fingerprinted['theme-init.js']);

      // Dev AssetManager omits manifest query hashes so edits reload cleanly
      const devAssets = new AssetManager({
        publicDir,
        manifestPath: res.manifestPath,
        isDev: true,
      });
      expect(devAssets.asset('css/style.css')).toBe('/css/style.css');

      // ASSETS_VERSION global fallback works for unhashed static files in production
      process.env.ASSETS_VERSION = '20270101';
      const versionedAssets = new AssetManager({ publicDir, isDev: false });
      expect(versionedAssets.asset('other.js')).toBe('/other.js?v=20270101');
    });
  });

  describe('3. Declarative Active Class Binding (data-w-active / data-w-class / data-w-attr)', () => {
    it('toggles active/inactive classes and aria-pressed reactively with CSP-safe expressions', () => {
      const adapter = createDatastarAdapter();
      const { state } = adapter.createIsolatedControllerState(
        'toolbar_1',
        { tool: 'pen', isSymmetryOn: false },
        () => true
      );

      const root = createMiniElement('div');
      const penBtn = createMiniElement('button', {
        'data-w-active': "tool === 'pen'",
        'data-w-active-class': 'bg-[#24221f] text-white',
        'data-w-inactive-class': 'text-[#5c574f]',
      });
      const eraserBtn = createMiniElement('button', {
        'data-w-active': "tool === 'eraser'",
        'data-w-active-class': 'bg-[#24221f] text-white',
        'data-w-inactive-class': 'text-[#5c574f]',
      });
      const symBtn = createMiniElement('button', {
        'data-w-class:bg-ink': 'isSymmetryOn',
        'data-w-attr:aria-pressed': 'isSymmetryOn',
      });

      penBtn.parentNode = root;
      penBtn.parentElement = root;
      eraserBtn.parentNode = root;
      eraserBtn.parentElement = root;
      symBtn.parentNode = root;
      symBtn.parentElement = root;
      root.children = [penBtn, eraserBtn, symBtn];

      const dispose = adapter.bindControllerDom({
        instanceId: 'toolbar_1',
        rootEl: root,
        state,
        isConnected: () => true,
      });

      // Initial state: tool === 'pen', isSymmetryOn === false
      expect(penBtn.classList.contains('bg-[#24221f]')).toBe(true);
      expect(penBtn.classList.contains('text-white')).toBe(true);
      expect(penBtn.classList.contains('text-[#5c574f]')).toBe(false);
      expect(eraserBtn.classList.contains('bg-[#24221f]')).toBe(false);
      expect(eraserBtn.classList.contains('text-[#5c574f]')).toBe(true);
      expect(symBtn.classList.contains('bg-ink')).toBe(false);
      expect(symBtn.getAttribute('aria-pressed')).toBe('false');

      // Switch tool -> 'eraser' and symmetry -> true
      state.tool = 'eraser';
      state.isSymmetryOn = true;

      expect(penBtn.classList.contains('bg-[#24221f]')).toBe(false);
      expect(penBtn.classList.contains('text-[#5c574f]')).toBe(true);
      expect(eraserBtn.classList.contains('bg-[#24221f]')).toBe(true);
      expect(eraserBtn.classList.contains('text-white')).toBe(true);
      expect(eraserBtn.classList.contains('text-[#5c574f]')).toBe(false);
      expect(symBtn.classList.contains('bg-ink')).toBe(true);
      expect(symBtn.getAttribute('aria-pressed')).toBe('true');

      dispose();
    });
  });
});
