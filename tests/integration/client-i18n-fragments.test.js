const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createApp } = require('../../src/server');
const { clearTranslatorCache } = require('../../src/file-router');

describe('WI-I18N-6: Client i18n Hydration & Fragment Locale Propagation Integration', () => {
  let tmpDir;
  let pagesDir;
  let viewsDir;
  let app;
  let prevSupported;
  let prevDefault;

  beforeAll(() => {
    prevSupported = process.env.SUPPORTED_LOCALES;
    prevDefault = process.env.DEFAULT_LOCALE;
    process.env.SUPPORTED_LOCALES = 'en,tr';
    process.env.DEFAULT_LOCALE = 'en';
    clearTranslatorCache();

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-client-i18n-'));
    pagesDir = path.join(tmpDir, 'pages');
    viewsDir = path.join(tmpDir, 'views');

    fs.mkdirSync(path.join(pagesDir, 'locales'), { recursive: true });
    fs.mkdirSync(path.join(pagesDir, 'shop', 'locales'), { recursive: true });
    fs.mkdirSync(path.join(viewsDir, 'partials'), { recursive: true });

    // Global locales
    fs.writeFileSync(
      path.join(pagesDir, 'locales', 'en.json'),
      JSON.stringify({
        common: { save: 'Save', cancel: 'Cancel', fallbackOnly: 'English Fallback' },
        admin_secret: { apiKey: 'SUPER_SECRET_KEY' },
        internal: { note: 'INTERNAL_ONLY' },
      })
    );
    fs.writeFileSync(
      path.join(pagesDir, 'locales', 'tr.json'),
      JSON.stringify({
        common: { save: 'Kaydet', cancel: 'Iptal' },
        admin_secret: { apiKey: 'GIZLI_ANAHTAR' },
      })
    );

    // Route-specific shop locales
    fs.writeFileSync(
      path.join(pagesDir, 'shop', 'locales', 'en.json'),
      JSON.stringify({
        shop: { title: 'Shop', cartTitle: 'Your Cart', routeFallback: 'Free Shipping' },
      })
    );
    fs.writeFileSync(
      path.join(pagesDir, 'shop', 'locales', 'tr.json'),
      JSON.stringify({
        shop: { title: 'Magaza', cartTitle: 'Sepetiniz' },
      })
    );

    // Fragment partial template
    fs.writeFileSync(
      path.join(viewsDir, 'partials', 'cart.njk'),
      '<section class="cart"><h2>{{ t("shop.cartTitle") }}</h2><p>{{ fsy.t("shop.routeFallback") }}</p><button>{{ t("common.save") }}</button></section>'
    );

    // Page 1: /shop with definePage({ clientI18n, fragments })
    fs.writeFileSync(
      path.join(pagesDir, 'shop', 'index.njk'),
      '<!doctype html><html lang="{{ locale }}"><head><title>{{ t("shop.title") }}</title></head><body><h1>{{ t("shop.title") }}</h1>{{ fsy.fragment("cart") | safe }}</body></html>'
    );
    fs.writeFileSync(
      path.join(pagesDir, 'shop', 'index.js'),
      `
      const { definePage, defineFragment } = require(${JSON.stringify(path.resolve(__dirname, '../../index.js'))});
      module.exports = definePage({
        clientI18n: { allow: ['shop', 'common'] },
        fragments: {
          cart: defineFragment({
            template: 'partials/cart.njk',
            dependsOn: ['cart'],
            load: async () => ({}),
          }),
        },
      });
      `
    );

    // Page 2: /manual using fsy.clientI18n() directly in template
    fs.writeFileSync(
      path.join(pagesDir, 'manual.njk'),
      '<!doctype html><html lang="{{ locale }}"><head>{{ fsy.clientI18n({ allow: ["common"] }) }}</head><body>{{ t("common.save") }}</body></html>'
    );

    const created = createApp({
      pagesDir,
      viewsDir,
      silent: true,
    });
    app = created.app;
  });

  afterAll(() => {
    if (prevSupported === undefined) delete process.env.SUPPORTED_LOCALES;
    else process.env.SUPPORTED_LOCALES = prevSupported;
    if (prevDefault === undefined) delete process.env.DEFAULT_LOCALE;
    else process.env.DEFAULT_LOCALE = prevDefault;
    clearTranslatorCache();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-injects scoped clientI18n on SSR ?lang=tr with pre-merged fallback, zero secret leak, and Vary header', async () => {
    const res = await request(app).get('/shop?lang=tr').expect(200);

    expect(res.headers.vary).toContain('Accept-Language');
    expect(res.headers.vary).toContain('X-Webspresso-Locale');
    expect(res.text).toContain('<h1>Magaza</h1>');
    expect(res.text).toContain('<h2>Sepetiniz</h2>');
    expect(res.text).toContain('<p>Free Shipping</p>');

    const match = /<script type="application\/json" id="__webspresso_i18n__">([\s\S]*?)<\/script>/.exec(res.text);
    expect(match).toBeTruthy();
    const hydrated = JSON.parse(match[1]);

    expect(hydrated.locale).toBe('tr');
    expect(hydrated.defaultLocale).toBe('en');
    expect(hydrated.messages.shop.title).toBe('Magaza');
    expect(hydrated.messages.shop.routeFallback).toBe('Free Shipping');
    expect(hydrated.messages.common.save).toBe('Kaydet');
    expect(hydrated.messages.common.fallbackOnly).toBe('English Fallback');
    expect(hydrated.messages.admin_secret).toBeUndefined();
    expect(hydrated.messages.internal).toBeUndefined();
    expect(res.text).not.toContain('SUPER_SECRET_KEY');
    expect(res.text).not.toContain('GIZLI_ANAHTAR');
    expect(res.text).not.toContain('INTERNAL_ONLY');
  });

  it('preserves locale, routeDir, and fallbackTranslations on POST /__webspresso/fragments via X-Webspresso-Locale', async () => {
    const res = await request(app)
      .post('/__webspresso/fragments')
      .set('X-Webspresso-Locale', 'tr')
      .send({
        pagePath: '/shop',
        fragments: [{ instanceId: 'cart:default', name: 'cart', input: {} }],
      })
      .expect(200);

    expect(res.headers.vary).toContain('Accept-Language');
    expect(res.headers.vary).toContain('X-Webspresso-Locale');
    expect(res.body.ok).toBe(true);
    const html = res.body.fragments['cart:default'].html;
    expect(html).toContain('<h2>Sepetiniz</h2>');
    expect(html).toContain('<p>Free Shipping</p>');
    expect(html).toContain('<button>Kaydet</button>');
  });

  it('ignores invalid X-Webspresso-Locale header and falls back to default locale', async () => {
    const res = await request(app)
      .post('/__webspresso/fragments')
      .set('X-Webspresso-Locale', 'invalid_too_long_locale_12345')
      .send({
        pagePath: '/shop',
        fragments: [{ instanceId: 'cart:default', name: 'cart', input: {} }],
      })
      .expect(200);

    const html = res.body.fragments['cart:default'].html;
    expect(html).toContain('<h2>Your Cart</h2>');
    expect(html).toContain('<button>Save</button>');
  });

  it('renders SafeString script tag from fsy.clientI18n() in Nunjucks templates without leaking other namespaces', async () => {
    const res = await request(app).get('/manual?lang=tr').expect(200);

    const match = /<script type="application\/json" id="__webspresso_i18n__">([\s\S]*?)<\/script>/.exec(res.text);
    expect(match).toBeTruthy();
    const hydrated = JSON.parse(match[1]);

    expect(hydrated.locale).toBe('tr');
    expect(hydrated.messages.common.save).toBe('Kaydet');
    expect(hydrated.messages.common.fallbackOnly).toBe('English Fallback');
    expect(hydrated.messages.admin_secret).toBeUndefined();
    expect(hydrated.messages.shop).toBeUndefined();
  });
});
