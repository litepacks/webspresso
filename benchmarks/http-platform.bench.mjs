/**
 * Platform / middleware overhead benchmarks against examples/fullstack-app:
 * health probes, metrics exposition, redirects, CORS preflight and response compression.
 */

import { afterAll, bench, describe } from 'vitest';
import { bootFullstack } from './_fullstack-harness.mjs';

const app = await bootFullstack();
afterAll(() => app.stop());

const getHealthz = app.prepareRequest('/healthz');
const getReadyz = app.prepareRequest('/readyz');
const getMetrics = app.prepareRequest('/metrics');
const getBlogRedirect = app.prepareRequest('/blog', undefined, 301);
const optionsCors = app.prepareRequest('/api/posts', {
  method: 'OPTIONS',
  headers: {
    origin: 'https://client.example.com',
    'access-control-request-method': 'POST',
  },
}, 204);
const getPostsIdentity = app.prepareRequest('/posts', { headers: { 'accept-encoding': 'identity' } });
const getPostsGzip = app.prepareRequest('/posts', { headers: { 'accept-encoding': 'gzip' } });
const getPostsBr = app.prepareRequest('/posts', { headers: { 'accept-encoding': 'br' } });

describe('Platform: probes & plugins (fullstack-app)', () => {
  bench('GET /healthz — liveness probe (pipeline floor)', async () => {
    await getHealthz();
  });

  bench('GET /readyz — readiness probe (DB + queue checks)', async () => {
    await getReadyz();
  });

  bench('GET /metrics — Prometheus exposition', async () => {
    await getMetrics();
  });

  bench('GET /blog — redirectPlugin 301', async () => {
    await getBlogRedirect();
  });

  bench('OPTIONS /api/posts — corsPlugin preflight', async () => {
    await optionsCors();
  });
});

describe('Platform: response compression on GET /posts (fullstack-app)', () => {
  bench('identity', async () => {
    await getPostsIdentity();
  });

  bench('gzip', async () => {
    await getPostsGzip();
  });

  bench('br', async () => {
    await getPostsBr();
  });
});

