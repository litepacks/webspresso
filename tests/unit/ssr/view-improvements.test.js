import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import nunjucks from 'nunjucks';
import { PassThrough } from 'stream';

const { createHtmlStream, renderStream } = require('../../../core/ssr/stream');
const { createHelpers } = require('../../../src/helpers');
const { createViewEngine } = require('../../../core/kernel/view');
const { createApp } = require('../../../index');

describe('Views, SSR Streaming & Nunjucks DX Improvements', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webspresso-views-'));
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves async fragment placeholders inside renderStream via transformHtml', async () => {
    fs.writeFileSync(path.join(tmpDir, 'page.njk'), '<div><!--FRAG:list--></div>');
    const env = nunjucks.configure(tmpDir, { autoescape: true, noCache: true });

    const chunks = [];
    const mockRes = new PassThrough();
    mockRes.status = () => mockRes;
    mockRes.setHeader = () => {};
    mockRes.on('data', (c) => chunks.push(c.toString('utf8')));

    await renderStream(mockRes, 'page.njk', {}, {
      env,
      transformHtml: async (html) => html.replace('<!--FRAG:list-->', '<ul><li>Item 1</li></ul>'),
    });

    expect(chunks.join('')).toBe('<div><ul><li>Item 1</li></ul></div>');
  });

  it('escapes nonce attributes and error comment delimiters in createHtmlStream', async () => {
    fs.writeFileSync(path.join(tmpDir, 'shell.njk'), '<div data-stream-target="bad"></div>');
    const env = nunjucks.configure(tmpDir, { autoescape: true, noCache: true });

    const stream = createHtmlStream({
      env,
      templatePath: 'shell.njk',
      nonce: 'abc" onload="alert(1)',
      defer: {
        bad: Promise.reject(new Error('boom --> <script>alert(1)</script>')),
      },
    });

    const out = await new Promise((resolve, reject) => {
      const buf = [];
      stream.on('data', (c) => buf.push(c.toString('utf8')));
      stream.on('end', () => resolve(buf.join('')));
      stream.on('error', reject);
    });

    expect(out).toContain('<!-- Slot Error (bad): boom --&gt; <script>alert(1)</script> -->');
    expect(out).not.toContain('nonce="abc" onload=');
  });

  it('supports fsy.push() and fsy.stack() with deduplication', () => {
    const fsy = createHelpers({ req: { path: '/' } });

    expect(fsy.push('scripts', '<script src="/a.js"></script>')).toBe('');
    expect(fsy.push('scripts', '<script src="/a.js"></script>')).toBe(''); // deduped
    expect(fsy.push('scripts', '<script src="/b.js"></script>')).toBe('');

    const out = String(fsy.stack('scripts'));
    expect(out).toBe('<script src="/a.js"></script>\n<script src="/b.js"></script>');
    expect(String(fsy.stack('missing'))).toBe('');
  });

  it('renders isolated fsy.component() without leaking parent template scope', () => {
    fs.mkdirSync(path.join(tmpDir, 'components'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'components', 'badge.njk'),
      '<span class="badge">{{ label }}|{{ secret or "NO_LEAK" }}|{{ slot }}</span>'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'main.njk'),
      '<div>{{ fsy.component("badge", { label: "New" }, "<b>!</b>") }}</div>'
    );

    const env = nunjucks.configure(tmpDir, { autoescape: true, noCache: true });
    const fsy = createHelpers({ req: { path: '/' }, nunjucksEnv: env });

    const html = env.render('main.njk', { fsy, secret: 'TOP_SECRET' });
    expect(html).toBe('<div><span class="badge">New|NO_LEAK|<b>!</b></span></div>');
    expect(html).not.toContain('TOP_SECRET');
  });

  it('caches and invalidates HTML fragments with fsy.cache() and fsy.invalidateViewCache()', () => {
    const fsy = createHelpers({ req: { path: '/' } });
    let renderCount = 0;

    const first = String(fsy.cache('nav-test', { ttl: '5m', tags: ['nav-tag'] }, () => {
      renderCount += 1;
      return `<nav>v${renderCount}</nav>`;
    }));
    const second = String(fsy.cache('nav-test', { ttl: '5m', tags: ['nav-tag'] }, () => {
      renderCount += 1;
      return `<nav>v${renderCount}</nav>`;
    }));

    expect(first).toBe('<nav>v1</nav>');
    expect(second).toBe('<nav>v1</nav>');
    expect(renderCount).toBe(1);

    fsy.invalidateViewCache('nav-tag');

    const third = String(fsy.cache('nav-test', { ttl: '5m', tags: ['nav-tag'] }, () => {
      renderCount += 1;
      return `<nav>v${renderCount}</nav>`;
    }));
    expect(third).toBe('<nav>v2</nav>');
    expect(renderCount).toBe(2);
  });

  it('registers built-in SSR filters and enriches dev-mode template errors with source snippets', () => {
    const pagesDir = path.join(tmpDir, 'pages');
    const viewsDir = path.join(tmpDir, 'views');
    fs.mkdirSync(pagesDir, { recursive: true });
    fs.mkdirSync(viewsDir, { recursive: true });

    fs.writeFileSync(
      path.join(viewsDir, 'filters.njk'),
      [
        '{{ 1234.5 | currency("USD", "en-US") }}',
        '{{ "Hello World Extension" | truncate(12) }}',
        '{{ "Hello World!" | slugify }}',
        '{{ ["btn", { "btn-active": true, "hidden": false }] | classNames }}',
        '{{ "" | date }}',
      ].join('|')
    );

    fs.writeFileSync(
      path.join(viewsDir, 'broken.njk'),
      '<h1>Title</h1>\n<p>{{ unclosed </p>\n<footer>End</footer>'
    );

    const { nunjucksEnv } = createApp({
      rootDir: tmpDir,
      pagesDir,
      viewsDir,
      logging: false,
    });

    const rendered = nunjucksEnv.render('filters.njk', {});
    expect(rendered).toBe('$1,234.50|Hello Wor...|hello-world|btn btn-active|');

    let caught = null;
    try {
      nunjucksEnv.render('broken.njk', {});
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(caught.templateLine).toBe(2);
    expect(caught.templateSnippet).toContain('unclosed');
  });

  it('bounds kernel view templateCache with LRU eviction', () => {
    const engine = createViewEngine({ cache: true });
    const inlinePages = {};
    for (let i = 0; i < 600; i++) {
      inlinePages[`p${i}`] = `<p>${i}</p>`;
    }
    engine.registerPluginViews('test-ns', { namespace: 'test-ns', pages: inlinePages });

    for (let i = 0; i < 600; i++) {
      expect(engine.renderView(`test-ns::p${i}`, {})).toBe(`<p>${i}</p>`);
    }
  });
});
