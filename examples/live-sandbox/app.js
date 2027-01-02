'use strict';

/**
 * Webspresso Live Sandbox — Zero-Setup Read-Only Demo Application
 *
 * Uses an in-memory SQLite database pre-seeded with realistic demo data so it
 * can be deployed safely as a public sandbox (read-only Admin Panel SPA +
 * live MCP 2026-07-28 Streamable HTTP endpoint + typed JSON API + SSR + Health probes).
 */

const path = require('path');
const {
  createApp,
  createDatabase,
  defineModel,
  zdb,
  adminPanelPlugin,
  mcpPlugin,
} = require('../..');

function defineSandboxModels() {
  return defineModel({
    name: 'SandboxNote',
    table: 'sandbox_notes',
    timestamps: true,
    schema: {
      id: zdb.id(),
      title: zdb.string(200),
      category: zdb.string(64),
      summary: zdb.text(),
      featured: zdb.boolean().default(false),
    },
    admin: {
      enabled: true,
      readOnly: true,
      label: 'Demo Notes',
      listColumns: ['id', 'title', 'category', 'featured'],
      searchFields: ['title', 'category', 'summary'],
    },
  });
}

async function seedSandboxDb(db) {
  const hasTable = await db.knex.schema.hasTable('sandbox_notes');
  if (!hasTable) {
    await db.knex.schema.createTable('sandbox_notes', (t) => {
      t.increments('id').primary();
      t.string('title', 200).notNullable();
      t.string('category', 64).notNullable();
      t.text('summary').notNullable();
      t.boolean('featured').defaultTo(false);
      t.timestamp('createdAt').defaultTo(db.knex.fn.now());
      t.timestamp('updatedAt').defaultTo(db.knex.fn.now());
    });
  }

  const repo = db.getRepository('SandboxNote');
  const existing = await repo.count();
  if (existing === 0) {
    const samples = [
      {
        title: 'File-Based SSR + Streaming',
        category: 'ssr',
        summary: 'Zero router boilerplate: pages/*.njk + companion load() with chunked streaming.',
        featured: true,
      },
      {
        title: 'zdb ORM + Ambient ACID Transactions',
        category: 'orm',
        summary: 'Single-source-of-truth models with repositories, eager loading, and AsyncLocalStorage transactions.',
        featured: true,
      },
      {
        title: '1-Line MCP 2026-07-28 Tools',
        category: 'mcp',
        summary: 'Add mcp: true to defineApi() to expose typed JSON-Schema tools at /_mcp or webspresso mcp.',
        featured: true,
      },
      {
        title: 'HTML-First Client Behavior',
        category: 'client',
        summary: 'Co-located defineController, data-w-active, bootClient({ api }), and automatic fragment invalidation.',
        featured: false,
      },
    ];
    for (const item of samples) {
      await repo.create(item);
    }
  }
}

async function createSandboxApp(options = {}) {
  defineSandboxModels();

  const db = createDatabase({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
  });

  await seedSandboxDb(db);

  const instance = createApp({
    db,
    pagesDir: path.join(__dirname, 'pages'),
    viewsDir: path.join(__dirname, 'views'),
    healthCheck: true,
    logging: options.logging ?? false,
    server: {
      compression: true,
      shutdown: { enabled: true, timeout: 10000 },
    },
    plugins: [
      adminPanelPlugin({ db, lazy: true }),
      mcpPlugin({ path: '/_mcp' }),
    ],
  });

  return { ...instance, db };
}

module.exports = { createSandboxApp };
