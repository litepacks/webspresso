import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';

const { createMiniDomEnvironment } = require('../utils/mini-dom');

const {
  selectClientTranslations,
  renderClientI18nScript,
  injectClientI18nIntoHtml,
  escapeJsonForHtml,
} = require('../../core/client/i18n-server');
const { createClientI18n, isValidBcp47Locale } = require('../../core/client/i18n');
const { createClientRuntime, defineController, defineClientService } = require('../../core/client/index');
const { createLiteClientRuntime } = require('../../core/client/lite');
const { createTranslator } = require('../../src/file-router');

describe('WI-I18N-2: Server-scoped dictionary selector (core/client/i18n-server.js)', () => {
  it('enforces positive dot-segment allowlist and blocks wildcards/allowAll', () => {
    const primary = {
      admin: { title: 'Yönetim' },
      admin_secret: { apiKey: 'LEAK' },
      'admin.flat': 'Düz',
      'admin_secret.flat': 'LEAK_FLAT',
      common: { save: 'Kaydet' },
    };
    const fallback = {
      admin: { title: 'Admin', subtitle: 'Panel' },
      common: { save: 'Save', cancel: 'Cancel' },
      secret: { token: 'FALLBACK_LEAK' },
    };

    expect(Object.keys(selectClientTranslations(primary, fallback, {}))).toEqual([]);
    expect(Object.keys(selectClientTranslations(primary, fallback, { allow: ['*'] }))).toEqual([]);
    expect(Object.keys(selectClientTranslations(primary, fallback, { allow: ['admin.*'] }))).toEqual([]);
    expect(Object.keys(selectClientTranslations(primary, fallback, { allowAll: true }))).toEqual([]);

    const scoped = selectClientTranslations(primary, fallback, {
      allow: ['admin'],
      keys: ['common.cancel'],
    });

    expect(Object.getPrototypeOf(scoped)).toBeNull();
    expect(scoped.admin.title).toBe('Yönetim');
    expect(scoped.admin.subtitle).toBe('Panel');
    expect(scoped.admin.flat).toBe('Düz');
    expect(scoped.admin_secret).toBeUndefined();
    expect(scoped.secret).toBeUndefined();
    expect(scoped.common.cancel).toBe('Cancel');
    expect(scoped.common.save).toBeUndefined();
  });

  it('enforces max nesting depth 8 and strips prototype pollution keys', () => {
    const malicious = JSON.parse(
      '{"safe":{"ok":"yes","__proto__":{"polluted":"bad"},"constructor":"bad","prototype":"bad"},"d1":{"d2":{"d3":{"d4":{"d5":{"d6":{"d7":{"d8":"ok","d8obj":{"d9":"dropped"}}}}}}}}}'
    );
    const out = selectClientTranslations(malicious, null, { allow: ['safe', 'd1'] });
    expect(out.safe.ok).toBe('yes');
    expect(Object.prototype.hasOwnProperty.call(out.safe, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(out.safe, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(out.safe, 'prototype')).toBe(false);
    expect(out.d1.d2.d3.d4.d5.d6.d7.d8).toBe('ok');
    expect(out.d1.d2.d3.d4.d5.d6.d7.d8obj).toBeUndefined();
  });

  it('escapes HTML/script breakout characters and deduplicates HTML injection', () => {
    const script = renderClientI18nScript({
      locale: 'tr',
      defaultLocale: 'en',
      messages: { xss: '</script><img src=x>&\u2028\u2029' },
    });
    expect(script).toContain('id="__webspresso_i18n__"');
    expect(script).not.toContain('</script><img');
    expect(script).toContain('\\u003c/script\\u003e');
    expect(script).toContain('\\u0026');
    expect(script).toContain('\\u2028');
    expect(script).toContain('\\u2029');
    expect(escapeJsonForHtml({ a: '<>' })).toBe('{"a":"\\u003c\\u003e"}');

    const html1 = injectClientI18nIntoHtml('<html><head></head><body></body></html>', script);
    expect(html1).toContain(`${script}\n</head>`);
    const html2 = injectClientI18nIntoHtml(html1, script);
    expect(html2).toBe(html1);
  });
});

describe('WI-I18N-3: Browser i18n store & translator parity (core/client/i18n.js)', () => {
  it('hydrates from DOM script tag into null-prototype deeply frozen objects', () => {
    const domEnv = createMiniDomEnvironment();
    try {
      const doc = domEnv.document;
      doc.documentElement.setAttribute('lang', 'tr');
      const scriptEl = doc.createElement('script');
      scriptEl.setAttribute('type', 'application/json');
      scriptEl.setAttribute('id', '__webspresso_i18n__');
      scriptEl.textContent = JSON.stringify({
        locale: 'tr',
        defaultLocale: 'en',
        messages: { common: { hello: 'Merhaba {{name}}' } },
      });
      doc.head.appendChild(scriptEl);

      const store = createClientI18n({ root: doc });
      expect(store.locale).toBe('tr');
      expect(store.defaultLocale).toBe('en');
      expect(store.t('common.hello', { name: 'Ada' })).toBe('Merhaba Ada');
      expect(Object.getPrototypeOf(store.messages)).toBeNull();
      expect(Object.isFrozen(store.messages)).toBe(true);
      expect(Object.isFrozen(store.messages.common)).toBe(true);
      expect(() => {
        store.messages.common.hello = 'Hacked';
      }).toThrow();
    } finally {
      domEnv.restore();
    }
  });

  it('prevents second-order template injection & prototype key lookup (server/client parity)', () => {
    const dict = {
      greet: 'Hello {{user}}',
      proto: '{{constructor}} {{__proto__}} {{toString}}',
      items: { zero: 'No items', one: '1 item', other: '{{count}} items' },
    };
    const serverT = createTranslator(dict, { locale: 'en' });
    const clientStore = createClientI18n({ locale: 'en', messages: dict, hydrate: false });
    const clientT = clientStore.t;

    const payload = { user: '{{secret}}', secret: 'INTERNAL' };
    expect(serverT('greet', payload)).toBe('Hello {{secret}}');
    expect(clientT('greet', payload)).toBe('Hello {{secret}}');

    expect(serverT('proto', { user: 'x' })).toBe('{{constructor}} {{__proto__}} {{toString}}');
    expect(clientT('proto', { user: 'x' })).toBe('{{constructor}} {{__proto__}} {{toString}}');

    expect(serverT('items', { count: 0 })).toBe('No items');
    expect(clientT('items', { count: 0 })).toBe('No items');
    expect(serverT('items', { count: 1 })).toBe('1 item');
    expect(clientT('items', { count: 1 })).toBe('1 item');
    expect(serverT('items', { count: 5 })).toBe('5 items');
    expect(clientT('items', { count: 5 })).toBe('5 items');

    expect(clientT.plural('items', 3)).toBe('3 items');
    expect(clientT.plural(2, { one: '1 cat', other: '{{count}} cats' })).toBe('2 cats');
    expect(clientT.has('greet')).toBe(true);
    expect(clientT.has('missing.key')).toBe(false);
    expect(clientT.has('__proto__')).toBe(false);
  });

  it('formats numbers, currencies, dates, and relative times with Intl APIs', () => {
    const store = createClientI18n({ locale: 'en-US', messages: {}, hydrate: false });
    expect(store.t.number(1234.5)).toBe('1,234.5');
    expect(store.t.currency(42, 'USD')).toContain('$42');
    expect(store.t.date(new Date('2025-01-15T00:00:00Z'))).toContain('2025');
    expect(store.t.relativeTime(-1, 'day')).toBe('yesterday');
  });

  it('validates BCP-47 locale strictly on setLocale() and notifies subscribers', async () => {
    const store = createClientI18n({ locale: 'en', messages: { hi: 'Hi' }, hydrate: false });
    expect(isValidBcp47Locale('tr')).toBe(true);
    expect(isValidBcp47Locale('en-US')).toBe(true);
    expect(isValidBcp47Locale('zh-Hans-CN')).toBe(true);
    expect(isValidBcp47Locale('a'.repeat(17))).toBe(false);
    expect(isValidBcp47Locale('en; evil=1')).toBe(false);
    expect(isValidBcp47Locale('../etc/passwd')).toBe(false);

    await expect(store.setLocale('en; evil=1')).rejects.toThrow(RangeError);
    await expect(store.setLocale('a'.repeat(17))).rejects.toThrow(RangeError);
    await expect(store.setLocale('tr\r\nX-Injected: 1')).rejects.toThrow(RangeError);

    const events = [];
    const unsub = store.subscribe((e) => events.push(e.locale));
    await store.setLocale('tr', { messages: { hi: 'Selam' }, refreshFragments: false });
    expect(store.locale).toBe('tr');
    expect(store.t('hi')).toBe('Selam');
    expect(events).toEqual(['tr']);
    unsub();
  });
});

describe('WI-I18N-4: Runtime, Controller, Service, DevTools & Lite (+0 B) integration', () => {
  let runtime = null;
  let domEnv = null;

  afterEach(() => {
    if (runtime) {
      runtime.destroy();
      runtime = null;
    }
    if (domEnv) {
      domEnv.restore();
      domEnv = null;
    }
  });

  it('wires ctx.t / reactive ctx.locale into controllers, services, and fragment/API headers', async () => {
    domEnv = createMiniDomEnvironment();
    const doc = domEnv.document;
    doc.documentElement.setAttribute('lang', 'en');
    const scriptEl = doc.createElement('script');
    scriptEl.setAttribute('type', 'application/json');
    scriptEl.setAttribute('id', '__webspresso_i18n__');
    scriptEl.textContent = JSON.stringify({
      locale: 'en',
      defaultLocale: 'en',
      messages: { common: { greet: 'Hello {{name}}' } },
    });
    doc.head.appendChild(scriptEl);

    const ctrlDiv = doc.createElement('div');
    ctrlDiv.setAttribute('data-w-controller', 'greeter');
    const spanEl = doc.createElement('span');
    spanEl.setAttribute('data-w-text', 'greeting');
    ctrlDiv.appendChild(spanEl);
    doc.body.appendChild(ctrlDiv);

    const fragDiv = doc.createElement('div');
    fragDiv.setAttribute('data-w-fragment', 'banner');
    fragDiv.setAttribute('data-w-fragment-id', 'banner:1');
    fragDiv.setAttribute('data-w-page', '/home');
    fragDiv.innerHTML = '<span>Banner EN</span>';
    doc.body.appendChild(fragDiv);

    const fetchedRequests = [];
    const mockFetch = vi.fn(async (url, init) => {
      fetchedRequests.push({ url, headers: init?.headers || {} });
      if (String(url).includes('/__webspresso/fragments')) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          json: async () => ({
            ok: true,
            fragments: {
              'banner:1': {
                instanceId: 'banner:1',
                name: 'banner',
                html: '<div data-w-fragment="banner" data-w-fragment-id="banner:1" data-w-page="/home"><span>Banner TR</span></div>',
              },
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ ok: true }),
      };
    });

    const watchedLocales = [];

    runtime = createClientRuntime({
      root: doc,
      fetch: mockFetch,
      syncTabs: false,
      services: {
        notifier: defineClientService({
          create: (ctx) => ({
            getLocale: () => ctx.locale,
            say: (name) => ctx.t('common.greet', { name }),
          }),
        }),
      },
      controllers: {
        greeter: defineController({
          state: () => ({ name: 'World' }),
          computed: {
            greeting: ({ state, t }) => t('common.greet', { name: state.name }),
          },
          connect({ watch, locale }) {
            watchedLocales.push(locale);
            watch(
              () => runtime.locale,
              (next) => watchedLocales.push(next)
            );
          },
        }),
      },
    });

    await runtime.mount();

    const ctrlEl = doc.querySelector('[data-w-controller="greeter"]');
    const inst = runtime.getController(ctrlEl, 'greeter');
    expect(inst.state.greeting).toBe('Hello World');

    const svc = await runtime.services.get('notifier');
    expect(svc.getLocale()).toBe('en');
    expect(svc.say('Dev')).toBe('Hello Dev');

    // Switch locale -> updates computed, watcher, <html lang>, refreshes fragments with X-Webspresso-Locale
    await runtime.setLocale('tr', {
      messages: { common: { greet: 'Merhaba {{name}}' } },
      refreshFragments: true,
    });

    expect(runtime.locale).toBe('tr');
    expect(inst.state.greeting).toBe('Merhaba World');
    expect(svc.getLocale()).toBe('tr');
    expect(svc.say('Dev')).toBe('Merhaba Dev');
    expect(doc.documentElement.getAttribute('lang')).toBe('tr');
    expect(watchedLocales).toContain('tr');

    const fragReq = fetchedRequests.find((r) => String(r.url).includes('/__webspresso/fragments'));
    expect(fragReq).toBeTruthy();
    expect(fragReq.headers['X-Webspresso-Locale']).toBe('tr');

    await runtime.api.get('/api/ping');
    const apiReq = fetchedRequests.find((r) => String(r.url).includes('/api/ping'));
    expect(apiReq).toBeTruthy();
    expect(apiReq.headers['X-Webspresso-Locale']).toBe('tr');
  });

  it('keeps Lite runtime at +0 B overhead (no i18n import) while supporting opt-in options.i18n', () => {
    const liteSrc = fs.readFileSync(path.resolve(__dirname, '../../core/client/lite.js'), 'utf8');
    expect(liteSrc).not.toMatch(/require\(['"]\.\/i18n['"]\)/);

    const optInI18n = createClientI18n({ locale: 'fr', messages: { ok: 'Oui' }, hydrate: false });
    const lite = createLiteClientRuntime({ i18n: optInI18n });
    expect(lite.locale).toBe('fr');
    expect(lite.t('ok')).toBe('Oui');
    lite.destroy();
  });
});
