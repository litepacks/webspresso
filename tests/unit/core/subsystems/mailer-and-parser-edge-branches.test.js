import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { createMailer } = require('../../../../core/mail/mailer');
const { urlToFilePath, generateSitemapXml } = require('../../../../core/export/exporter');
const { createClientI18n } = require('../../../../core/client/i18n');
const { normalizeEntryData } = require('../../../../core/content/field-types');

describe('Branch coverage for Wave 4 linear parsers & edge paths', () => {
  it('exercises mailer htmlToPlainText edge cases (unclosed script/style/tag, whitespace end tags)', async () => {
    const sent = [];
    const mailer = createMailer({
      transport: {
        async sendMail(msg) {
          sent.push(msg);
          return { messageId: 'ok' };
        },
      },
      from: 'noreply@example.com',
    });

    await mailer.send({
      to: 'a@example.com',
      subject: 'Test 1',
      html: '<style type="text/css">body{color:red}</style ><script >alert(1)</script ><p>Hello <b>World</b></p>',
    });
    expect(sent[0].text).toBe('Hello World');

    await mailer.send({
      to: 'a@example.com',
      subject: 'Test 2',
      html: '<p>Before</p><script>unclosed script',
    });
    expect(sent[1].text).toBe('Before');

    await mailer.send({
      to: 'a@example.com',
      subject: 'Test 3',
      html: '<p>Keep</p><style>unclosed style',
    });
    expect(sent[2].text).toBe('Keep');

    await mailer.send({
      to: 'a@example.com',
      subject: 'Test 4',
      html: 'Plain<unclosed-tag',
    });
    expect(sent[3].text).toBe('Plain');

    await mailer.send({
      to: 'a@example.com',
      subject: 'Test 5',
      html: '<script>x</script',
    });
    expect(sent[4].text).toBe('');

    await mailer.send({
      to: 'a@example.com',
      subject: 'Test 6',
      html: '<style>x</style',
    });
    expect(sent[5].text).toBe('');

    await mailer.send({
      to: 'a@example.com',
      subject: 'Test 7',
      html: '',
      text: '',
    });
    expect(sent[6].text).toBe('');
  });

  it('exercises exporter urlToFilePath and generateSitemapXml query/hash/slash branches', () => {
    expect(urlToFilePath('/?a=1#top', '/tmp/out')).toBe('/tmp/out/index.html');
    expect(urlToFilePath('/#onlyhash', '/tmp/out')).toBe('/tmp/out/index.html');
    expect(urlToFilePath('/docs?x=1', '/tmp/out', true)).toBe('/tmp/out/docs/index.html');
    expect(urlToFilePath('/docs.html#sec', '/tmp/out', false)).toBe('/tmp/out/docs.html');
    expect(urlToFilePath('/about', '/tmp/out', false)).toBe('/tmp/out/about.html');
    expect(urlToFilePath('/404', '/tmp/out')).toBe('/tmp/out/404.html');
    expect(urlToFilePath('', '/tmp/out')).toBe('/tmp/out/index.html');

    const xml = generateSitemapXml(['/', '/about', '/404'], 'https://example.com///');
    expect(xml).toContain('<loc>https://example.com/</loc>');
    expect(xml).toContain('<loc>https://example.com/about</loc>');
    expect(xml).not.toContain('/404');
  });

  it('exercises client i18n interpolation whitespace, forbidden keys, and missing params', () => {
    const i18n = createClientI18n({
      locale: 'en',
      messages: {
        greet: 'Hi {{ name }}, {{   }}, {{ a b }}, {{ __proto__ }}, {{ missing }}!',
      },
    });
    expect(i18n.t('greet', { name: 'Ada' })).toBe(
      'Hi Ada, {{   }}, {{ a b }}, {{ __proto__ }}, {{ missing }}!'
    );
  });

  it('exercises content field-types URL/image/rich-text/number validation branches', () => {
    const fields = [
      { name: 'link', type: 'url' },
      { name: 'img', type: 'image' },
      { name: 'n', type: 'number' },
    ];
    const ok = normalizeEntryData({ link: 'https://example.com/a', img: '/images/a.png', n: 42 }, fields);
    expect(ok.link).toBe('https://example.com/a');
    expect(ok.img).toBe('/images/a.png');
    expect(ok.n).toBe(42);
    expect(() => normalizeEntryData({ link: '//evil.com' }, [{ name: 'link', type: 'url' }])).toThrow();
    expect(() => normalizeEntryData({ link: 'javascript:alert(1)' }, [{ name: 'link', type: 'url' }])).toThrow();
    expect(() => normalizeEntryData({ link: 'https://a.com\nfoo' }, [{ name: 'link', type: 'url' }])).toThrow();
    expect(() => normalizeEntryData({ n: '' }, [{ name: 'n', type: 'number' }])).toThrow(/must be a number/);
    expect(() => normalizeEntryData({ n: Infinity }, [{ name: 'n', type: 'number' }])).toThrow(/must be a number/);
  });
});
