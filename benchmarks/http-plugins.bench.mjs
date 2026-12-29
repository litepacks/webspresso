/**
 * End-to-end HTTP benchmarks with securityPlugin, csrfPlugin, and corsPlugin enabled.
 */

import { afterAll, bench, describe } from 'vitest';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createApp, securityPlugin, csrfPlugin, corsPlugin } = require('../index.js');

const app = createApp({
  pagesDir: path.resolve(import.meta.dirname, '../tests/fixtures/empty-pages'),
  logging: false,
  helmet: false,
  plugins: [
    securityPlugin({
      waf: true,
      headers: true,
      honeypot: true,
      firewall: { whitelist: ['127.0.0.1', '10.0.0.0/8'], blacklist: ['198.51.100.0/24'] },
    }),
    corsPlugin({ origin: '*' }),
    csrfPlugin({ global: true }),
  ],
});

app.get('/bench/ping', (_req, res) => {
  res.json({ ok: true });
});

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const { port } = server.address();
const agent = new http.Agent({ keepAlive: true, maxSockets: 32, scheduling: 'lifo' });
const noop = () => {};

function req(urlPath, method = 'GET', expectedStatus = 200) {
  return new Promise((resolve, reject) => {
    const r = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, agent }, (res) => {
      res.on('data', noop);
      res.on('end', () => {
        if (res.statusCode !== expectedStatus) {
          reject(new Error(`Expected ${expectedStatus}, got ${res.statusCode} for ${method} ${urlPath}`));
          return;
        }
        resolve();
      });
    });
    r.on('error', reject);
    r.end();
  });
}

await req('/bench/ping');

afterAll(async () => {
  agent.destroy();
  await new Promise((resolve) => server.close(resolve));
});

describe('HTTP Plugins: security + cors + csrf', () => {
  bench('GET /bench/ping — through securityPlugin + corsPlugin + csrfPlugin', async () => {
    await req('/bench/ping', 'GET', 200);
  });

  bench('OPTIONS /bench/ping — CORS preflight through securityPlugin', async () => {
    await req('/bench/ping', 'OPTIONS', 204);
  });
});
