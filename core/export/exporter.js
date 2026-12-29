'use strict';

/**
 * Webspresso Static Site Exporter & Prerendering Engine
 * Prerenders SSR pages into static HTML files for zero-cost hosting on Cloudflare Pages, S3, etc.
 * @module core/export/exporter
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { discoverExportRoutes } = require('./discovery');

/**
 * Copies directory contents recursively
 * @param {string} src
 * @param {string} dest
 */
function copyDirRecursive(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });

  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Determines output file path for a URL
 * @param {string} urlPath
 * @param {string} outDir
 * @param {boolean} [cleanUrls=true]
 * @returns {string}
 */
function urlToFilePath(urlPath, outDir, cleanUrls = true) {
  const root = path.resolve(outDir);
  const raw = String(urlPath || '');
  const qIdx = raw.indexOf('?');
  const hIdx = raw.indexOf('#');
  const cutIdx = qIdx === -1 ? hIdx : (hIdx === -1 ? qIdx : Math.min(qIdx, hIdx));
  const cleanPath = cutIdx === -1 ? raw : raw.slice(0, cutIdx);

  let target;
  if (cleanPath === '/' || cleanPath === '') {
    target = path.resolve(root, 'index.html');
  } else if (cleanPath === '/404' || cleanPath === '/404.html') {
    target = path.resolve(root, '404.html');
  } else {
    const rel = cleanPath.startsWith('/') ? cleanPath.slice(1) : cleanPath;
    if (cleanUrls) {
      target = path.resolve(root, rel, 'index.html');
    } else if (rel.endsWith('.html')) {
      target = path.resolve(root, rel);
    } else {
      target = path.resolve(root, `${rel}.html`);
    }
  }

  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Unsafe export path outside output directory: "${urlPath}"`);
  }

  return target;
}

/**
 * Escapes XML special characters for safe inclusion in sitemap.xml
 * @param {string} str
 * @returns {string}
 */
function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Generates sitemap.xml content for prerendered routes
 * @param {Array<string>} urls
 * @param {string} baseUrl
 * @returns {string}
 */
function generateSitemapXml(urls, baseUrl) {
  let end = baseUrl.length;
  while (end > 0 && baseUrl.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  const base = baseUrl.slice(0, end);
  const items = urls
    .filter((u) => u !== '/404')
    .map((url) => {
      const loc = escapeXml(`${base}${url === '/' ? '/' : url}`);
      return `  <url>\n    <loc>${loc}</loc>\n    <changefreq>daily</changefreq>\n  </url>`;
    });

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items.join('\n')}\n</urlset>\n`;
}

/**
 * Prerenders Webspresso application into static site files
 * @param {Object} options
 * @param {string} [options.cwd=process.cwd()] - Current working directory
 * @param {import('express').Express} [options.app] - Existing Express application instance
 * @param {Function} [options.createApp] - createApp factory function
 * @param {Object} [options.serverConfig={}] - Configuration passed to createApp if app not provided
 * @param {string} [options.pagesDir] - Pages directory (default: 'pages' in cwd)
 * @param {string} [options.publicDir] - Public static assets directory (default: 'public' in cwd)
 * @param {string} [options.outDir='dist'] - Output directory
 * @param {boolean} [options.clean=true] - Clean outDir before export
 * @param {boolean} [options.cleanUrls=true] - Generate /path/index.html instead of /path.html
 * @param {boolean} [options.copyAssets=true] - Copy public/ assets to outDir
 * @param {boolean} [options.sitemap=false] - Generate sitemap.xml
 * @param {string} [options.baseUrl=''] - Base URL for sitemap.xml
 * @param {number} [options.concurrency=5] - Parallel render requests
 * @param {Array<string>} [options.extraRoutes=[]] - Additional routes to render
 * @param {boolean} [options.silent=false] - Suppress log output
 * @param {Object} [options.db] - Database instance for static param generators
 * @returns {Promise<{ total: number, rendered: number, skipped: number, errors: Array<any>, outDir: string, durationMs: number }>}
 */
async function exportStaticSite(options = {}) {
  const startTime = Date.now();
  const cwd = path.resolve(options.cwd || process.cwd());
  const outDir = path.resolve(cwd, options.outDir || 'dist');
  const pagesDir = path.resolve(cwd, options.pagesDir || 'pages');
  const publicDir = path.resolve(cwd, options.publicDir || 'public');
  const clean = options.clean !== false;
  const cleanUrls = options.cleanUrls !== false;
  const copyAssets = options.copyAssets !== false;
  const sitemap = options.sitemap || Boolean(options.baseUrl);
  const baseUrl = options.baseUrl || 'https://example.com';
  const concurrency = Math.max(1, parseInt(options.concurrency, 10) || 5);
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
    ? options.timeoutMs
    : 30000;
  const silent = options.silent === true;
  const extraRoutes = options.extraRoutes || [];

  const log = silent ? () => {} : console.log.bind(console);
  const logError = silent ? () => {} : console.error.bind(console);

  log(`\n🚀 Exporting static site to "${path.relative(cwd, outDir)}"...`);

  // 1. Prepare target directory
  if (clean && fs.existsSync(outDir)) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outDir, { recursive: true });

  // 2. Resolve or initialize Express Application BEFORE route discovery so created.db is available
  let appInstance = options.app || null;
  let createdApp = false;
  let serverInstance = null;
  let appClose = null;
  let resolvedDb = options.db ||
    (appInstance && (appInstance.db || (typeof appInstance.get === 'function' ? appInstance.get('db') : null))) ||
    null;

  if (!appInstance) {
    const createAppFn = options.createApp || require('../../src/server').createApp;
    const config = Object.assign(
      {
        cwd,
        pagesDir,
        publicDir,
        server: { silent: true },
      },
      options.serverConfig || {}
    );
    const created = await createAppFn(config);
    createdApp = true;
    appInstance = (created && created.app) || created;

    if (created && typeof created.close === 'function') {
      appClose = () => created.close('static_export_complete');
    } else if (appInstance && typeof appInstance.close === 'function') {
      appClose = () => appInstance.close('static_export_complete');
    } else if (appInstance && appInstance.shutdownManager && typeof appInstance.shutdownManager.close === 'function') {
      appClose = () => appInstance.shutdownManager.close('static_export_complete');
    }

    if (!resolvedDb) {
      resolvedDb = (created && created.db) ||
        (appInstance && appInstance.db) ||
        (appInstance && typeof appInstance.get === 'function' ? appInstance.get('db') : null) ||
        null;
    }
  }

  let discoveredRoutes = [];
  const renderedUrls = [];
  const errors = [];
  let renderedCount = 0;

  try {
    // 3. Discover routes using resolved DB (available even when created by createApp)
    discoveredRoutes = await discoverExportRoutes({
      pagesDir,
      db: resolvedDb,
      extraRoutes,
    });

    if (discoveredRoutes.length === 0) {
      log('⚠️  No static renderable page routes discovered.');
      return {
        total: 0,
        rendered: 0,
        skipped: 0,
        errors: [],
        outDir,
        durationMs: Date.now() - startTime,
      };
    }

    log(`📄 Discovered ${discoveredRoutes.length} route(s) to prerender.`);

    // 4. Start ephemeral HTTP listener
    serverInstance = http.createServer(appInstance);
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        serverInstance.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        serverInstance.removeListener('error', onError);
        resolve();
      };
      serverInstance.once('error', onError);
      serverInstance.once('listening', onListening);
      serverInstance.listen(0, '127.0.0.1');
    });

    const { port } = serverInstance.address();
    const hostUrl = `http://127.0.0.1:${port}`;

    // 5. Render routes with concurrency pool
    const queue = [...discoveredRoutes];
    const worker = async () => {
      while (queue.length > 0) {
        const item = queue.shift();
        if (!item) break;

        try {
          const targetUrl = `${hostUrl}${item.path}`;
          const destFile = urlToFilePath(item.path, outDir, cleanUrls);

          const fetchOptions = {
            redirect: 'manual',
            headers: {
              'User-Agent': 'Webspresso-Static-Exporter',
              'Accept': 'text/html,application/xhtml+xml,application/xml,application/json,*/*',
            },
          };
          if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            fetchOptions.signal = AbortSignal.timeout(timeoutMs);
          }

          const res = await fetch(targetUrl, fetchOptions);

          if (res.status >= 400 && !item.isNotFound && item.path !== '/404') {
            const errBody = await res.text();
            throw new Error(`HTTP ${res.status}: Failed to render "${item.path}". Response: ${errBody.slice(0, 100)}`);
          }

          const body = await res.text();
          fs.mkdirSync(path.dirname(destFile), { recursive: true });
          fs.writeFileSync(destFile, body, 'utf8');

          renderedUrls.push(item.path);
          renderedCount++;
          log(`  ✓ Prerendered: ${item.path} -> ${path.relative(outDir, destFile)}`);
        } catch (err) {
          logError(`  ❌ Error prerendering ${item.path}:`, err.message);
          errors.push({ path: item.path, error: err.message });
        }
      }
    };

    const workers = [];
    for (let i = 0; i < concurrency; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    // 6. Copy public assets if requested
    if (copyAssets && fs.existsSync(publicDir)) {
      log('📦 Copying public assets...');
      copyDirRecursive(publicDir, outDir);
      log(`  ✓ Assets copied from ${path.relative(cwd, publicDir)}/`);
    }

    // 7. Generate sitemap.xml if requested
    if (sitemap && renderedUrls.length > 0) {
      const sitemapPath = path.join(outDir, 'sitemap.xml');
      const xml = generateSitemapXml(renderedUrls, baseUrl);
      fs.writeFileSync(sitemapPath, xml, 'utf8');
      log(`  ✓ Generated: sitemap.xml (${renderedUrls.length} URLs)`);
    }
  } finally {
    // Graceful close of ephemeral HTTP server
    if (serverInstance && serverInstance.listening) {
      await new Promise((resolve) => {
        serverInstance.close(resolve);
        if (typeof serverInstance.closeIdleConnections === 'function') {
          serverInstance.closeIdleConnections();
        }
      });
    }
    // Tear down app resources (DB, caches, monitors, plugins) when created by exporter
    if (createdApp && typeof appClose === 'function') {
      try {
        await appClose();
      } catch (_) {}
    }
  }

  const durationMs = Date.now() - startTime;
  log(`\n✨ Static export complete in ${durationMs}ms: ${renderedCount}/${discoveredRoutes.length} pages rendered.\n`);

  return {
    total: discoveredRoutes.length,
    rendered: renderedCount,
    skipped: discoveredRoutes.length - renderedCount - errors.length,
    errors,
    outDir,
    durationMs,
  };
}

module.exports = {
  copyDirRecursive,
  escapeXml,
  urlToFilePath,
  generateSitemapXml,
  exportStaticSite,
};
