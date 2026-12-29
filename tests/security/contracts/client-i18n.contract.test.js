/**
 * SEC-CONTRACT-9: Server & Client i18n Security Parity, Allowlist Zero-Leak,
 * Single-Pass Interpolation, Prototype Pollution, HTML Escaping, BCP-47 & Vary
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
import { createTranslator, appendLocaleVaryHeader, detectLocale } from '../../../src/file-router';
import {
  selectClientTranslations,
  renderClientI18nScript,
  escapeJsonForHtml,
  isValidBcp47Locale,
  MAX_I18N_DEPTH,
} from '../../../core/client/i18n-server';
import { createClientI18n } from '../../../core/client/i18n';

describe('SEC-CONTRACT-9: Server & Client i18n Security Contract', () => {
  describe('1. Single-Pass Interpolation (Blocks Second-Order Template Injection)', () => {
    it('prevents second-order {{secret}} injection identically on server and client', () => {
      const dict = { greeting: 'Hello {{user}}!' };
      const params = { user: '{{secret}}', secret: 'INTERNAL_API_KEY' };

      const serverT = createTranslator(dict, { locale: 'en' });
      const clientI18n = createClientI18n({ locale: 'en', messages: dict, hydrate: false });

      const serverOut = serverT('greeting', params);
      const clientOut = clientI18n.t('greeting', params);

      expect(serverOut).toBe('Hello {{secret}}!');
      expect(clientOut).toBe('Hello {{secret}}!');
      expect(serverOut).not.toContain('INTERNAL_API_KEY');
      expect(clientOut).not.toContain('INTERNAL_API_KEY');
    });

    it('uses hasOwnProperty so inherited Object.prototype keys are never interpolated', () => {
      const dict = { msg: '{{toString}} {{constructor}} {{__proto__}} {{valueOf}}' };
      const params = { safe: 'ok' };

      const serverT = createTranslator(dict, { locale: 'en' });
      const clientI18n = createClientI18n({ locale: 'en', messages: dict, hydrate: false });

      expect(serverT('msg', params)).toBe('{{toString}} {{constructor}} {{__proto__}} {{valueOf}}');
      expect(clientI18n.t('msg', params)).toBe('{{toString}} {{constructor}} {{__proto__}} {{valueOf}}');
    });
  });

  describe('2. Prototype Pollution & FORBIDDEN_I18N_KEYS Protection', () => {
    it('blocks __proto__, constructor, and prototype in lookup and plural lookup on server and client', () => {
      const dict = {
        items: {
          one: '{{count}} item',
          other: '{{count}} items',
        },
      };

      const serverT = createTranslator(dict, { locale: 'en' });
      const clientI18n = createClientI18n({ locale: 'en', messages: dict, hydrate: false });

      for (const badKey of ['__proto__', 'constructor', 'prototype', 'items.__proto__', 'items.constructor', 'a.prototype.b']) {
        expect(serverT(badKey)).toBe(badKey);
        expect(clientI18n.t(badKey)).toBe(badKey);
        expect(clientI18n.t.has(badKey)).toBe(false);
      }
    });

    it('strips __proto__, constructor, and prototype during serialization & client hydration and deep-freezes messages', () => {
      const malicious = JSON.parse(
        '{"common":{"ok":"OK","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"evil":1}}}'
      );

      const selected = selectClientTranslations(malicious, null, { allow: ['common'] });
      expect(Object.getPrototypeOf(selected)).toBeNull();
      expect(selected.common.ok).toBe('OK');
      expect(Object.prototype.hasOwnProperty.call(selected.common, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(selected.common, 'constructor')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(selected.common, 'prototype')).toBe(false);
      expect(({}).polluted).toBeUndefined();

      const clientI18n = createClientI18n({ locale: 'en', messages: malicious, hydrate: false });
      expect(Object.getPrototypeOf(clientI18n.messages)).toBeNull();
      expect(Object.isFrozen(clientI18n.messages)).toBe(true);
      expect(Object.isFrozen(clientI18n.messages.common)).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(clientI18n.messages.common, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(clientI18n.messages.common, 'constructor')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(clientI18n.messages.common, 'prototype')).toBe(false);
    });
  });

  describe('3. Positive Dot-Segment Allowlist Zero-Leak & Max Depth Enforcement', () => {
    it('matches only exact dot-segment boundaries (admin.* matches, admin_secret does NOT)', () => {
      const dict = {
        admin: { title: 'Dashboard', nav: { users: 'Users' } },
        admin_secret: { apiKey: 'LEAKED' },
        'admin_secret.token': 'LEAKED_FLAT',
        'admin.badge': 'Admin',
        billing: { secret: 'STRIPE_KEY' },
      };

      const selected = selectClientTranslations(dict, null, { allow: ['admin'] });
      expect(selected.admin.title).toBe('Dashboard');
      expect(selected.admin.nav.users).toBe('Users');
      expect(selected.admin.badge).toBe('Admin');
      expect(selected.admin_secret).toBeUndefined();
      expect(selected['admin_secret.token']).toBeUndefined();
      expect(selected.billing).toBeUndefined();
    });

    it('rejects/ignores wildcard "*" and allowAll options (zero-leak default)', () => {
      const dict = { secret: { key: 'TOP_SECRET' }, public: { hello: 'Hi' } };

      const withStar = selectClientTranslations(dict, null, { allow: ['*', 'secret.*'] });
      expect(Object.keys(withStar)).toHaveLength(0);

      const withAllowAll = selectClientTranslations(dict, null, { allowAll: true });
      expect(Object.keys(withAllowAll)).toHaveLength(0);
    });

    it('enforces MAX_I18N_DEPTH (8) against deeply nested dictionaries', () => {
      expect(MAX_I18N_DEPTH).toBe(8);

      let deep = { leaf: 'too-deep' };
      for (let i = 0; i < 12; i++) {
        deep = { [`lvl${i}`]: deep };
      }

      const selected = selectClientTranslations({ root: deep }, null, { allow: ['root'] });
      // Traverse down; depth > 8 must be pruned
      let curr = selected;
      let depth = 0;
      while (curr && typeof curr === 'object') {
        const ks = Object.keys(curr);
        if (ks.length === 0) break;
        curr = curr[ks[0]];
        depth += 1;
      }
      expect(depth).toBeLessThanOrEqual(MAX_I18N_DEPTH);
    });
  });

  describe('4. Safe HTML Script JSON Escaping', () => {
    it('escapes </script>, <!--, &, \\u2028, and \\u2029 inside renderClientI18nScript()', () => {
      const dangerous = {
        xss: '</script><script>alert(1)</script><!--comment-->\u2028\u2029&',
      };

      const escaped = escapeJsonForHtml(dangerous);
      expect(escaped).not.toContain('</script>');
      expect(escaped).not.toContain('<!--');
      expect(escaped).not.toContain('\u2028');
      expect(escaped).not.toContain('\u2029');
      expect(escaped).toContain('\\u003c/script\\u003e');
      expect(escaped).toContain('\\u003c!--');
      expect(escaped).toContain('\\u2028');
      expect(escaped).toContain('\\u2029');

      const tag = renderClientI18nScript({ locale: 'en', defaultLocale: 'en', messages: dangerous });
      // Only one closing </script> at the very end of the tag
      expect(tag.split('</script>').length).toBe(2);
      expect(tag.endsWith('</script>')).toBe(true);
    });
  });

  describe('5. Strict BCP-47 Validation & Cache-Poisoning Vary Header', () => {
    it('rejects invalid locales (CRLF, path traversal, XSS, >16 chars) in isValidBcp47Locale() and setLocale()', async () => {
      const badLocales = [
        '',
        'a',
        'en\r\nX-Injected: 1',
        '../../etc/passwd',
        '<script>alert(1)</script>',
        'en-US-too-long-tag-12345',
        'en_US',
        '123',
      ];

      const clientI18n = createClientI18n({ locale: 'en', messages: {}, hydrate: false });

      for (const bad of badLocales) {
        expect(isValidBcp47Locale(bad), `Expected "${bad}" to be invalid`).toBe(false);
        await expect(clientI18n.setLocale(bad)).rejects.toThrow(RangeError);
      }

      // Valid BCP-47 locales succeed
      for (const good of ['en', 'tr', 'en-US', 'zh-Hans-CN']) {
        expect(isValidBcp47Locale(good)).toBe(true);
      }
      const res = await clientI18n.setLocale('tr-TR', { refreshFragments: false });
      expect(res.locale).toBe('tr-TR');
    });

    it('rejects malicious X-Webspresso-Locale headers in server detectLocale() and accepts valid supported BCP-47 headers', () => {
      const supported = new Set(['en', 'tr']);
      const badReq = {
        headers: { 'x-webspresso-locale': '../../etc/passwd\r\nEvil: 1' },
        query: {},
        cookies: {},
      };
      expect(detectLocale(badReq, supported, 'en')).toBe('en');

      const goodReq = {
        headers: { 'x-webspresso-locale': 'tr' },
        query: {},
        cookies: {},
      };
      expect(detectLocale(goodReq, supported, 'en')).toBe('tr');
    });

    it('appends Vary: Accept-Language, X-Webspresso-Locale without duplicating or overwriting Vary: *', () => {
      const headers = {};
      const res = {
        getHeader: (k) => headers[k.toLowerCase()],
        setHeader: (k, v) => { headers[k.toLowerCase()] = v; },
      };

      appendLocaleVaryHeader(res);
      expect(headers.vary).toBe('Accept-Language, X-Webspresso-Locale');

      // Calling again does not duplicate
      appendLocaleVaryHeader(res);
      expect(headers.vary).toBe('Accept-Language, X-Webspresso-Locale');

      // Preserves Vary: *
      headers.vary = '*';
      appendLocaleVaryHeader(res);
      expect(headers.vary).toBe('*');
    });
  });
});
