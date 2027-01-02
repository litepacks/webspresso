import { describe, it, expect, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const request = require('supertest');
const { createSandboxApp } = require('../../examples/live-sandbox/app');

describe('examples/live-sandbox integration smoke', () => {
  let sandbox = null;

  afterAll(async () => {
    if (sandbox && sandbox.db && typeof sandbox.db.destroy === 'function') {
      await sandbox.db.destroy();
    }
  });

  it('serves SSR home, typed /api/notes, /healthz, and read-only /_admin cleanly', async () => {
    sandbox = await createSandboxApp({ logging: false });
    const { app } = sandbox;

    // 1. SSR Home
    const home = await request(app).get('/');
    expect(home.status).toBe(200);
    expect(home.text).toContain('Webspresso in Action');
    expect(home.text).toContain('https://webspresso.ahmets.dev/');
    expect(home.text).toContain('1-Line MCP 2026-07-28 Tools');

    // 2. Typed JSON API (all + filtered)
    const allNotes = await request(app).get('/api/notes');
    expect(allNotes.status).toBe(200);
    expect(allNotes.body.total).toBe(4);

    const mcpNotes = await request(app).get('/api/notes?category=mcp');
    expect(mcpNotes.status).toBe(200);
    expect(mcpNotes.body.total).toBe(1);
    expect(mcpNotes.body.data[0].category).toBe('mcp');

    // 3. Health probe
    const health = await request(app).get('/healthz');
    expect(health.status).toBe(200);

    // 4. Admin Panel SPA (lazy mounted)
    const admin = await request(app).get('/_admin');
    expect([200, 301, 302]).toContain(admin.status);
  });
});
