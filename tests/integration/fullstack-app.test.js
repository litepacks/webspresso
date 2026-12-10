/**
 * Fullstack Example App End-to-End Integration Tests
 *
 * Boots `examples/fullstack-app` and verifies SSR, file-based API, ORM relations,
 * JWT auth, middleware-before-validation, services, events, redirects, health & metrics.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createFullstackApp } from '../../examples/fullstack-app/app.js';

describe('examples/fullstack-app integration', () => {
  let app;
  let close;
  let sampleSlug;

  beforeAll(async () => {
    process.env.LOGIN_RATE_LIMIT = '1000';
    process.env.WRITE_RATE_LIMIT = '1000';
    const ctx = await createFullstackApp({
      filename: ':memory:',
      seed: { users: 3, posts: 12, commentsPerPost: 2 },
      logging: false,
      queueAutoStart: false,
    });
    app = ctx.app;
    close = ctx.close;
  });

  afterAll(async () => {
    if (close) await close();
  });

  it('renders SSR pages, custom 404, and 301 redirect plugin', async () => {
    const home = await request(app).get('/');
    expect(home.status).toBe(200);
    expect(home.text).toContain('Webspresso Fullstack Example');

    const about = await request(app).get('/about');
    expect(about.status).toBe(200);

    const posts = await request(app).get('/posts?page=1');
    expect(posts.status).toBe(200);
    expect(posts.text).toContain('Posts');

    const redir = await request(app).get('/blog');
    expect(redir.status).toBe(301);
    expect(redir.headers.location).toBe('/posts');

    const missing = await request(app).get('/does-not-exist-xyz');
    expect(missing.status).toBe(404);
  });

  it('serves JSON API endpoints and enforces JWT before Zod validation', async () => {
    const listRes = await request(app).get('/api/posts?page=1&perPage=5');
    expect(listRes.status).toBe(200);
    expect(Array.isArray(listRes.body.data)).toBe(true);
    expect(listRes.body.data.length).toBeGreaterThan(0);
    sampleSlug = listRes.body.data[0].slug;

    // Unauthenticated POST with invalid payload must return 401 (auth middleware before schema validation)
    const unauth = await request(app).post('/api/posts').send({ title: 'x' });
    expect(unauth.status).toBe(401);

    // Invalid login returns 401 via UnauthorizedError
    const badLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'admin@example.com', password: 'wrong' });
    expect(badLogin.status).toBe(401);

    // Valid login issues JWT and hides password column
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'admin@example.com', password: 'secret-password' });
    expect(login.status).toBe(200);
    expect(login.body.accessToken).toBeTruthy();
    expect(login.body.user.password).toBeUndefined();

    // Protected /api/me succeeds with Bearer token
    const me = await request(app)
      .get('/api/me')
      .set('Authorization', `Bearer ${login.body.accessToken}`);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('admin@example.com');

    // Create a post via transactional service
    const cats = await request(app).get('/api/categories');
    expect(cats.status).toBe(200);
    const created = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .send({
        title: 'Integration Test Post',
        body: 'Created during fullstack integration verification.',
        categoryId: cats.body.data[0].id,
      });
    expect(created.status).toBe(201);
    expect(created.body.data.title).toBe('Integration Test Post');
  });

  it('creates comments via apiResult endpoint and renders them on SSR post detail', async () => {
    const commentRes = await request(app)
      .post(`/api/posts/${sampleSlug}/comments`)
      .set('Accept', 'application/json')
      .send({ authorName: 'Alice', body: 'Great write-up!' });

    expect(commentRes.status).toBe(201);
    expect(commentRes.body.data.author_name).toBe('Alice');
    expect(commentRes.body.invalidate).toContain('post-comments');

    const detail = await request(app).get(`/posts/${sampleSlug}`);
    expect(detail.status).toBe(200);
    expect(detail.text).toContain('Alice');
    expect(detail.text).toContain('Great write-up!');
    expect(detail.text).toContain('data-w-form="comment"');
  });

  it('exposes health probes and Prometheus metrics', async () => {
    const healthz = await request(app).get('/healthz');
    expect(healthz.status).toBe(200);

    const readyz = await request(app).get('/readyz');
    expect(readyz.status).toBe(200);

    const metrics = await request(app).get('/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.text).toContain('process_');
  });
});
