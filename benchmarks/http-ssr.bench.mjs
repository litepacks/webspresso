/**
 * End-to-end SSR benchmarks against examples/fullstack-app.
 *
 * Every request travels the full stack: HTTP → middleware (security headers, metrics,
 * request context) → file router → loader → services → ORM/SQLite → Nunjucks → response.
 */

import { afterAll, bench, describe } from 'vitest';
import { bootFullstack } from './_fullstack-harness.mjs';

const app = await bootFullstack();
afterAll(() => app.stop());

const slug = app.samplePost.slug;
const getAbout = app.prepareRequest('/about');
const getHome = app.prepareRequest('/');
const getPostsPage3 = app.prepareRequest('/posts?page=3');
const getPostsCategory = app.prepareRequest('/posts?category=engineering');
const getPostDetail = app.prepareRequest(`/posts/${slug}`);
const getNotFound = app.prepareRequest('/does-not-exist', undefined, 404);

describe('SSR: page rendering (fullstack-app)', () => {
  bench('GET /about — static template, no loader', async () => {
    await getAbout();
  });

  bench('GET / — 3 composed services (2 memoized) + partials', async () => {
    await getHome();
  });

  bench('GET /posts?page=3 — paginated ORM query + eager loading', async () => {
    await getPostsPage3();
  });

  bench('GET /posts?category=engineering — filtered listing', async () => {
    await getPostsCategory();
  });

  bench('GET /posts/:slug — detail with author, category, comments', async () => {
    await getPostDetail();
  });

  bench('GET /does-not-exist — custom 404 template', async () => {
    await getNotFound();
  });
});

