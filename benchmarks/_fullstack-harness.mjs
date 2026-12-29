/**
 * Shared harness: boots `examples/fullstack-app` on an ephemeral port so every benchmark
 * measures the framework through a realistic, feature-complete application
 * (SSR + loaders, file-based API, services, ORM relations, JWT, compression, metrics...).
 *
 * Not a bench file itself (vitest only collects `*.bench.mjs`).
 */

import { createRequire } from 'node:module';
import { once } from 'node:events';
import http from 'node:http';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);

// Measure production behavior. Vitest runs with NODE_ENV=test, which disables the Nunjucks
// template cache (noCache) and other production caches — benchmarking that would mostly
// measure template recompilation and disk reads. Set before the app modules are loaded.
process.env.NODE_ENV = process.env.BENCH_NODE_ENV || 'production';
// Production enforces strong secrets; use a fresh random one per run.
process.env.APP_SECRET ??= crypto.randomBytes(32).toString('hex');

// Lift the example's rate limits before its limiter modules are loaded.
process.env.LOGIN_RATE_LIMIT ??= '100000000';
process.env.WRITE_RATE_LIMIT ??= '100000000';

export const DEMO_EMAIL = 'admin@example.com';
export const DEMO_PASSWORD = 'secret-password';

/** Fixed dataset so results stay comparable across runs and machines. */
export const BENCH_SEED = { users: 10, posts: 200, commentsPerPost: 3, password: DEMO_PASSWORD };

/**
 * Low-overhead keep-alive HTTP client (avoids Web Fetch Request/Response/Headers wrapping noise).
 * @param {string} host
 * @param {number} port
 * @param {http.Agent} agent
 */
function createHttpClient(host, port, agent) {
  return function httpRequest(reqPath, init = {}, expectStatus = 200) {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body !== undefined && init.body !== null
      ? (Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body)))
      : null;
    const headers = { ...(init.headers || {}) };
    if (body && headers['content-length'] === undefined && headers['Content-Length'] === undefined) {
      headers['content-length'] = String(body.length);
    }

    return new Promise((resolve, reject) => {
      const req = http.request({ host, port, path: reqPath, method, headers, agent }, (res) => {
        const status = res.statusCode || 0;
        const chunks = status !== expectStatus || init.captureBody ? [] : null;
        res.on('data', (chunk) => {
          if (chunks) chunks.push(chunk);
        });
        res.on('end', () => {
          const text = chunks ? Buffer.concat(chunks).toString('utf8') : '';
          if (status !== expectStatus) {
            const snippet = text ? ` — ${text.slice(0, 200)}` : '';
            reject(new Error(`${method} ${reqPath} → ${status} (expected ${expectStatus})${snippet}`));
            return;
          }
          resolve({ status, headers: res.headers, text });
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      if (body) req.end(body);
      else req.end();
    });
  };
}

/**
 * @param {{ listen?: boolean, client?: 'http' | 'fetch', adapter?: 'express' | 'hono' }} [opts]
 *   - `listen: false` for in-process (service / ORM) benches
 *   - `client`: `'http'` (default, low-noise keep-alive `node:http`) or `'fetch'` (`undici`)
 *   - `adapter`: `'express'` (default) or `'hono'`
 */
export async function bootFullstack(opts = {}) {
  const { createFullstackApp } = require('../examples/fullstack-app/app.js');
  const adapter = opts.adapter || process.env.BENCH_ADAPTER || undefined;
  const ctx = await createFullstackApp({
    seed: BENCH_SEED,
    logging: false,
    queueAutoStart: false,
    ...(adapter ? { adapter } : {}),
  });

  const samplePost = (await ctx.app.service('post.list', { page: 1, perPage: 1 })).data[0];
  const maxRow = await ctx.db.knex('posts').max('id as maxId').first();
  const seedMaxPostId = Number(maxRow?.maxId || 0);

  /** Remove any posts inserted during write benchmarks so subsequent read benches stay on the fixed seed. */
  async function resetWriteBloat() {
    if (seedMaxPostId > 0) {
      await ctx.db.knex('posts').where('id', '>', seedMaxPostId).del();
    }
    if (ctx.db.cache && typeof ctx.db.cache.clear === 'function') {
      await ctx.db.cache.clear();
    }
  }

  if (opts.listen === false) {
    return { ...ctx, samplePost, seedMaxPostId, resetWriteBloat, stop: ctx.close };
  }

  const server = ctx.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const clientMode = opts.client || process.env.BENCH_CLIENT || 'http';
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  const rawHttpRequest = createHttpClient('127.0.0.1', port, agent);

  /**
   * Issue a request and fully drain the body (keep-alive connection reuse).
   * Throws on unexpected status so a broken route can never report a "fast" result.
   */
  async function request(reqPath, init = {}, expectStatus = 200) {
    if (clientMode === 'fetch') {
      const res = await fetch(base + reqPath, { redirect: 'manual', ...init });
      const buf = await res.arrayBuffer();
      if (res.status !== expectStatus) {
        const snippet = Buffer.from(buf).toString('utf8').slice(0, 200);
        throw new Error(`${init.method || 'GET'} ${reqPath} → ${res.status} (expected ${expectStatus})${snippet ? ` — ${snippet}` : ''}`);
      }
      return res;
    }
    return rawHttpRequest(reqPath, init, expectStatus);
  }

  async function login() {
    const res = await rawHttpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: DEMO_EMAIL, password: DEMO_PASSWORD }),
      captureBody: true,
    }, 200);
    return JSON.parse(res.text).accessToken;
  }

  async function stop() {
    agent.destroy();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await ctx.close();
  }

  return { ...ctx, base, server, samplePost, seedMaxPostId, resetWriteBloat, request, login, stop };
}

