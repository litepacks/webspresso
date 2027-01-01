/**
 * Starter Kits & TypeScript/ESM Scaffolding for `webspresso new`
 *
 * Supported kits:
 * - `minimal`     : Clean SSR + file-based routing starter (default)
 * - `saas`        : Full-stack SaaS starter (ORM + Dual Auth + Admin SPA + MCP 2026-07-28 + Polar-ready)
 * - `interactive` : HTML-first reactive starter (SSR + core/client controllers + fragments + apiResult)
 *
 * Supported modes:
 * - `--ts`        : First-class TypeScript + native ESM (`"type": "module"`, `tsconfig.json`, `tsx`)
 *
 * @module bin/utils/starter-kits
 */

const fs = require('fs');
const path = require('path');

const VALID_KITS = ['minimal', 'saas', 'interactive'];

/**
 * Write a file, ensuring parent directory exists.
 * @param {string} filePath
 * @param {string} content
 */
function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

/**
 * Update package.json in place via mutator callback.
 * @param {string} projectPath
 * @param {(pkg: Record<string, any>) => void} mutator
 */
function updatePackageJson(projectPath, mutator) {
  const pkgPath = path.join(projectPath, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  mutator(pkg);
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
}

/**
 * Build TypeScript + ESM core entry files (`tsconfig.json`, `server.ts`, `config/*.ts`).
 * Removes the default CJS `server.js` and `config/*.js` files so the project is cleanly TS-first.
 *
 * @param {string} projectPath
 * @param {Object} opts
 * @param {string} opts.projectName
 * @param {string} opts.kit
 * @param {boolean} opts.useDatabase
 * @param {string|null} opts.databaseType
 */
function applyTypeScriptScaffold(projectPath, { kit = 'minimal', useDatabase = false, databaseType = null }) {
  // Remove default CJS bootstrap files
  for (const rel of ['server.js', 'config/load-env.js', 'config/env.schema.js', 'config/app.js']) {
    const full = path.join(projectPath, rel);
    if (fs.existsSync(full)) fs.unlinkSync(full);
  }

  // tsconfig.json
  const tsconfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noEmit: true,
      esModuleInterop: true,
      skipLibCheck: true,
      resolveJsonModule: true,
      allowImportingTsExtensions: true,
      types: ['node'],
    },
    include: [
      '*.ts',
      'config/**/*.ts',
      'pages/**/*.ts',
      'models/**/*.ts',
      'services/**/*.ts',
      '.webspresso/**/*.d.ts',
    ],
    exclude: ['node_modules', 'dist', 'public'],
  };
  writeFile(path.join(projectPath, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2) + '\n');

  // config/load-env.ts
  writeFile(
    path.join(projectPath, 'config', 'load-env.ts'),
    `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load env files in order: .env, .env.local, .env.<NODE_ENV>, .env.<NODE_ENV>.local
 */
export function loadEnv(rootDir?: string): void {
  const root = rootDir || path.resolve(__dirname, '..');
  const loadFile = (name: string) => {
    const full = path.join(root, name);
    if (fs.existsSync(full)) {
      dotenv.config({ path: full, override: true });
    }
  };
  loadFile('.env');
  loadFile('.env.local');
  const mode = process.env.NODE_ENV || 'development';
  loadFile(\`.env.\${mode}\`);
  loadFile(\`.env.\${mode}.local\`);
}
`
  );

  // config/env.schema.ts
  const saasEnvFields =
    kit === 'saas'
      ? `  SESSION_SECRET: z.string().min(16).default('dev-session-secret-change-in-production'),
  JWT_SECRET: z.string().min(16).default('dev-jwt-secret-change-in-production'),
  POLAR_ACCESS_TOKEN: z.string().optional(),
  POLAR_WEBHOOK_SECRET: z.string().optional(),
`
      : '';

  writeFile(
    path.join(projectPath, 'config', 'env.schema.ts'),
    `import { z } from 'zod';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(7331),
  DEFAULT_LOCALE: z.string().min(1).default('en'),
  SUPPORTED_LOCALES: z.string().min(1).default('en,de'),
  BASE_URL: z.string().url().default('http://localhost:7331'),
  DATABASE_URL: z.string().optional(),
${saasEnvFields}});

export type AppEnv = z.infer<typeof envSchema>;

let _parsed: AppEnv | null = null;

export function parseEnv(): AppEnv {
  if (_parsed) return _parsed;
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error('Invalid environment variables:');
    console.error(result.error.format());
    process.exit(1);
  }
  _parsed = result.data;
  return _parsed;
}
`
  );

  // config/app.ts (kit-specific plugins will be wired below if saas/interactive)
  writeFile(
    path.join(projectPath, 'config', 'app.ts'),
    buildAppConfigTs({ kit, useDatabase })
  );

  // server.ts
  writeFile(
    path.join(projectPath, 'server.ts'),
    `import { loadEnv } from './config/load-env.ts';
loadEnv();

import { createApp } from 'webspresso';
import { getCreateAppOptions } from './config/app.ts';
import { parseEnv } from './config/env.schema.ts';

const env = parseEnv();
const { app } = createApp(getCreateAppOptions());

app.listen(env.PORT, () => {
  console.log(\`🚀 Server running at http://localhost:\${env.PORT}\`);
});
`
  );

  // Convert webspresso.db.js to ESM-friendly export if DB is enabled
  if (useDatabase && databaseType) {
    const dbJsPath = path.join(projectPath, 'webspresso.db.js');
    if (fs.existsSync(dbJsPath)) {
      const raw = fs.readFileSync(dbJsPath, 'utf-8');
      fs.writeFileSync(dbJsPath, raw.replace(/^module\.exports\s*=/m, 'export default'));
    }
  }

  // Update package.json for ESM + TypeScript
  updatePackageJson(projectPath, (pkg) => {
    pkg.type = 'module';
    pkg.main = 'server.ts';
    pkg.scripts = pkg.scripts || {};
    pkg.scripts.dev = 'tsx watch server.ts';
    pkg.scripts.start = 'webspresso build && tsx server.ts';
    pkg.scripts.typecheck = 'tsc --noEmit';
    pkg.scripts.typegen = 'webspresso typegen';
    pkg.devDependencies = pkg.devDependencies || {};
    pkg.devDependencies.typescript = '^5.6.3';
    pkg.devDependencies['@types/node'] = '^20.14.0';
    pkg.devDependencies.tsx = '^4.19.0';
  });
}

function buildAppConfigTs({ kit, useDatabase }) {
  if (kit === 'saas') {
    return `import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDatabase,
  adminPanelPlugin,
  mcpPlugin,
  rateLimitPlugin,
  polarPlugin,
} from 'webspresso';
import type { CreateAppOptions } from 'webspresso';
import { parseEnv } from './env.schema.ts';
import dbConfig from '../webspresso.db.js';
import '../models/User.ts';
import '../models/Note.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function getCreateAppOptions(): CreateAppOptions {
  const env = parseEnv();
  const rootDir = path.resolve(__dirname, '..');
  const db = createDatabase(dbConfig);

  const plugins = [
    rateLimitPlugin(),
    adminPanelPlugin({ db, lazy: true }),
    mcpPlugin({ path: '/_mcp' }),
  ];

  // Automatically enable Polar.sh billing when POLAR_ACCESS_TOKEN is configured
  if (env.POLAR_ACCESS_TOKEN) {
    plugins.push(
      polarPlugin({
        accessToken: env.POLAR_ACCESS_TOKEN,
        webhookSecret: env.POLAR_WEBHOOK_SECRET || '',
      })
    );
  }

  return {
    db,
    pagesDir: path.join(rootDir, 'pages'),
    viewsDir: path.join(rootDir, 'views'),
    publicDir: path.join(rootDir, 'public'),
    healthCheck: true,
    server: {
      compression: true,
      shutdown: { enabled: true, timeout: 10000 },
    },
    plugins,
  };
}
`;
  }

  if (kit === 'interactive') {
    return `import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase } from 'webspresso';
import type { CreateAppOptions } from 'webspresso';
import { parseEnv } from './env.schema.ts';
import dbConfig from '../webspresso.db.js';
import '../models/Task.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function getCreateAppOptions(): CreateAppOptions {
  parseEnv();
  const rootDir = path.resolve(__dirname, '..');
  const db = createDatabase(dbConfig);

  return {
    db,
    pagesDir: path.join(rootDir, 'pages'),
    viewsDir: path.join(rootDir, 'views'),
    publicDir: path.join(rootDir, 'public'),
    server: {
      compression: true,
      shutdown: { enabled: true, timeout: 10000 },
    },
  };
}
`;
  }

  return `import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDatabase } from 'webspresso';
import type { CreateAppOptions } from 'webspresso';
import { parseEnv } from './env.schema.ts';
${useDatabase ? "import dbConfig from '../webspresso.db.js';\n" : ''}
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function getCreateAppOptions(): CreateAppOptions {
  parseEnv();
  const rootDir = path.resolve(__dirname, '..');
  const options: CreateAppOptions = {
    pagesDir: path.join(rootDir, 'pages'),
    viewsDir: path.join(rootDir, 'views'),
    publicDir: path.join(rootDir, 'public'),
  };
${useDatabase
    ? `  if (fs.existsSync(path.join(rootDir, 'webspresso.db.js'))) {
    options.db = createDatabase(dbConfig);
  }\n`
    : '  void fs;\n  void createDatabase;\n'}  return options;
}
`;
}

/**
 * Scaffold the `--kit saas` starter kit:
 * - ORM models: User, Note (with timestamps, softDelete, relations)
 * - API routes with 1-line MCP (`defineApi({ mcp: true })`): GET/POST /api/notes
 * - Pre-wired Admin Panel SPA (`/_admin`), MCP server (`/_mcp`), Rate Limit, Healthz, Polar-ready hook
 * - SaaS landing page (`pages/index.njk`)
 *
 * @param {string} projectPath
 * @param {Object} opts
 * @param {string} opts.projectName
 * @param {boolean} opts.useTs
 */
function applySaasKit(projectPath, { projectName, useTs }) {
  const ext = useTs ? 'ts' : 'js';

  // models/User
  writeFile(
    path.join(projectPath, 'models', `User.${ext}`),
    useTs
      ? `import { defineModel, zdb } from 'webspresso';

export const User = defineModel({
  name: 'User',
  table: 'users',
  timestamps: true,
  schema: {
    id: zdb.id(),
    email: zdb.email().unique(),
    name: zdb.string(120),
    role: zdb.string(32).default('member'),
    plan: zdb.string(32).default('free'),
  },
});

export default User;
`
      : `const { defineModel, zdb } = require('webspresso');

module.exports = defineModel({
  name: 'User',
  table: 'users',
  timestamps: true,
  schema: {
    id: zdb.id(),
    email: zdb.email().unique(),
    name: zdb.string(120),
    role: zdb.string(32).default('member'),
    plan: zdb.string(32).default('free'),
  },
});
`
  );

  // models/Note
  writeFile(
    path.join(projectPath, 'models', `Note.${ext}`),
    useTs
      ? `import { defineModel, zdb } from 'webspresso';

export const Note = defineModel({
  name: 'Note',
  table: 'notes',
  timestamps: true,
  softDelete: true,
  schema: {
    id: zdb.id(),
    title: zdb.string(200),
    content: zdb.text(),
    userId: zdb.integer().optional(),
  },
  relations: {
    user: { type: 'belongsTo', model: 'User', foreignKey: 'userId' },
  },
});

export default Note;
`
      : `const { defineModel, zdb } = require('webspresso');

module.exports = defineModel({
  name: 'Note',
  table: 'notes',
  timestamps: true,
  softDelete: true,
  schema: {
    id: zdb.id(),
    title: zdb.string(200),
    content: zdb.text(),
    userId: zdb.integer().optional(),
  },
  relations: {
    user: { type: 'belongsTo', model: 'User', foreignKey: 'userId' },
  },
});
`
  );

  // pages/api/notes.get
  writeFile(
    path.join(projectPath, 'pages', 'api', `notes.get.${ext}`),
    useTs
      ? `import { defineApi } from 'webspresso';

export default defineApi({
  mcp: {
    name: 'notes_list',
    description: 'List notes stored in the SaaS workspace',
  },
  async handler(req, res) {
    const notes = await req.db.getRepository('Note').find();
    return res.json({ data: notes });
  },
});
`
      : `const { defineApi } = require('webspresso');

module.exports = defineApi({
  mcp: {
    name: 'notes_list',
    description: 'List notes stored in the SaaS workspace',
  },
  async handler(req, res) {
    const notes = await req.db.getRepository('Note').find();
    return res.json({ data: notes });
  },
});
`
  );

  // pages/api/notes.post
  writeFile(
    path.join(projectPath, 'pages', 'api', `notes.post.${ext}`),
    useTs
      ? `import { defineApi } from 'webspresso';

export default defineApi({
  mcp: {
    name: 'notes_create',
    description: 'Create a new note in the SaaS workspace',
  },
  schema: ({ z }) => ({
    body: z.object({
      title: z.string().min(1, 'Title is required').max(200),
      content: z.string().min(1, 'Content is required'),
    }),
  }),
  async handler(req, res) {
    const note = await req.db.getRepository('Note').create(req.input.body);
    return res.status(201).json({ data: note });
  },
});
`
      : `const { defineApi } = require('webspresso');

module.exports = defineApi({
  mcp: {
    name: 'notes_create',
    description: 'Create a new note in the SaaS workspace',
  },
  schema: ({ z }) => ({
    body: z.object({
      title: z.string().min(1, 'Title is required').max(200),
      content: z.string().min(1, 'Content is required'),
    }),
  }),
  async handler(req, res) {
    const note = await req.db.getRepository('Note').create(req.input.body);
    return res.status(201).json({ data: note });
  },
});
`
  );

  // CJS config/app.js & env.schema.js (when not --ts; TS version already wired by buildAppConfigTs)
  if (!useTs) {
    writeFile(
      path.join(projectPath, 'config', 'app.js'),
      `const path = require('path');
const {
  createDatabase,
  adminPanelPlugin,
  mcpPlugin,
  rateLimitPlugin,
  polarPlugin,
} = require('webspresso');
const { parseEnv } = require('./env.schema');
const dbConfig = require('../webspresso.db');

// Register ORM models
require('../models/User');
require('../models/Note');

function getCreateAppOptions() {
  const env = parseEnv();
  const rootDir = path.resolve(__dirname, '..');
  const db = createDatabase(dbConfig);

  const plugins = [
    rateLimitPlugin(),
    adminPanelPlugin({ db, lazy: true }),
    mcpPlugin({ path: '/_mcp' }),
  ];

  // Automatically enable Polar.sh billing when POLAR_ACCESS_TOKEN is set
  if (env.POLAR_ACCESS_TOKEN) {
    plugins.push(
      polarPlugin({
        accessToken: env.POLAR_ACCESS_TOKEN,
        webhookSecret: env.POLAR_WEBHOOK_SECRET || '',
      })
    );
  }

  return {
    db,
    pagesDir: path.join(rootDir, 'pages'),
    viewsDir: path.join(rootDir, 'views'),
    publicDir: path.join(rootDir, 'public'),
    healthCheck: true,
    server: {
      compression: true,
      shutdown: { enabled: true, timeout: 10000 },
    },
    plugins,
  };
}

module.exports = getCreateAppOptions;
`
    );
  }

  // Append SaaS env vars to .env.example
  const envExamplePath = path.join(projectPath, '.env.example');
  const existingEnv = fs.existsSync(envExamplePath) ? fs.readFileSync(envExamplePath, 'utf-8') : '';
  fs.writeFileSync(
    envExamplePath,
    existingEnv +
      `SESSION_SECRET=dev-session-secret-change-in-production
JWT_SECRET=dev-jwt-secret-change-in-production
# Optional: enable Polar.sh billing automatically
# POLAR_ACCESS_TOKEN=polar_oat_...
# POLAR_WEBHOOK_SECRET=whsec_...
`
  );

  // SaaS landing page
  writeFile(
    path.join(projectPath, 'pages', 'index.njk'),
    `{% extends "layout.njk" %}

{% block content %}
<div class="px-4 py-12 sm:px-6 lg:px-8 max-w-4xl mx-auto">
  <span class="inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-blue-50 text-blue-700 border border-blue-200">
    Webspresso SaaS Kit
  </span>
  <h1 class="mt-4 text-4xl font-bold text-gray-900">${projectName}</h1>
  <p class="mt-3 text-lg text-gray-600">
    Pre-wired with <code>zdb</code> ORM, Admin Panel SPA, 1-line MCP <code>2026-07-28</code>, health probes, and Polar.sh billing hooks.
  </p>

  <div class="mt-8 grid grid-cols-1 sm:grid-cols-2 gap-4">
    <a href="/_admin" class="block p-5 bg-white rounded-lg border border-gray-200 hover:border-blue-400 shadow-sm">
      <h2 class="font-semibold text-gray-900">Admin Panel SPA →</h2>
      <p class="mt-1 text-sm text-gray-500">Manage Users &amp; Notes out of the box at <code>/_admin</code>.</p>
    </a>
    <a href="/api/notes" class="block p-5 bg-white rounded-lg border border-gray-200 hover:border-blue-400 shadow-sm">
      <h2 class="font-semibold text-gray-900">Typed Notes API + MCP →</h2>
      <p class="mt-1 text-sm text-gray-500"><code>GET/POST /api/notes</code> exposed automatically at <code>/_mcp</code>.</p>
    </a>
    <a href="/healthz" class="block p-5 bg-white rounded-lg border border-gray-200 hover:border-blue-400 shadow-sm">
      <h2 class="font-semibold text-gray-900">Health &amp; Readiness Probes →</h2>
      <p class="mt-1 text-sm text-gray-500">Kubernetes/Cloud-ready <code>/healthz</code> and <code>/readyz</code>.</p>
    </a>
    <div class="p-5 bg-white rounded-lg border border-gray-200 shadow-sm">
      <h2 class="font-semibold text-gray-900">Polar.sh Billing Ready</h2>
      <p class="mt-1 text-sm text-gray-500">Set <code>POLAR_ACCESS_TOKEN</code> in <code>.env</code> to activate checkout &amp; webhooks.</p>
    </div>
  </div>
</div>
{% endblock %}
`
  );
}

/**
 * Scaffold the `--kit interactive` starter kit:
 * - ORM model: Task
 * - HTML-first SSR page (`pages/index.njk`) + co-located `pages/index.client.ts` (`defineController`)
 * - Server-rendered fragment (`pages/_fragments/task-list.njk` + `defineFragment`)
 * - API routes returning `apiResult(data, { invalidate: ['tasks'] })`
 * - Zero-config esbuild scripts in `package.json` (`build:client`, `watch:js`)
 *
 * @param {string} projectPath
 * @param {Object} opts
 * @param {string} opts.projectName
 * @param {boolean} opts.useTs
 */
function applyInteractiveKit(projectPath, { projectName, useTs }) {
  const ext = useTs ? 'ts' : 'js';

  // models/Task
  writeFile(
    path.join(projectPath, 'models', `Task.${ext}`),
    useTs
      ? `import { defineModel, zdb } from 'webspresso';

export const Task = defineModel({
  name: 'Task',
  table: 'tasks',
  timestamps: true,
  schema: {
    id: zdb.id(),
    title: zdb.string(200),
    completed: zdb.boolean().default(false),
  },
});

export default Task;
`
      : `const { defineModel, zdb } = require('webspresso');

module.exports = defineModel({
  name: 'Task',
  table: 'tasks',
  timestamps: true,
  schema: {
    id: zdb.id(),
    title: zdb.string(200),
    completed: zdb.boolean().default(false),
  },
});
`
  );

  // pages/_fragments/task-list.(js|ts)
  writeFile(
    path.join(projectPath, 'pages', '_fragments', `task-list.${ext}`),
    useTs
      ? `import { defineFragment } from 'webspresso/client';

export default defineFragment({
  key: 'task-list',
  tags: ['tasks'],
  async load({ db }) {
    const tasks = await db.getRepository('Task').find();
    return { tasks };
  },
});
`
      : `const { defineFragment } = require('webspresso/client');

module.exports = defineFragment({
  key: 'task-list',
  tags: ['tasks'],
  async load({ db }) {
    const tasks = await db.getRepository('Task').find();
    return { tasks };
  },
});
`
  );

  // pages/_fragments/task-list.njk
  writeFile(
    path.join(projectPath, 'pages', '_fragments', 'task-list.njk'),
    `<ul class="divide-y divide-gray-200 bg-white rounded-lg border border-gray-200">
  {% for task in tasks %}
  <li class="flex items-center justify-between px-4 py-3">
    <span class="{% if task.completed %}line-through text-gray-400{% else %}text-gray-900{% endif %}">
      {{ task.title }}
    </span>
    <button
      type="button"
      data-w-on="click:toggle"
      data-task-id="{{ task.id }}"
      class="text-xs font-medium px-2.5 py-1 rounded border border-gray-300 hover:bg-gray-50"
    >
      {% if task.completed %}Undo{% else %}Done{% endif %}
    </button>
  </li>
  {% else %}
  <li class="px-4 py-6 text-center text-sm text-gray-500">No tasks yet. Add your first task above!</li>
  {% endfor %}
</ul>
`
  );

  // pages/api/tasks.post
  writeFile(
    path.join(projectPath, 'pages', 'api', `tasks.post.${ext}`),
    useTs
      ? `import { defineApi, apiResult } from 'webspresso';

export default defineApi({
  schema: ({ z }) => ({
    body: z.object({
      title: z.string().min(1, 'Task title is required').max(200),
    }),
  }),
  async handler(req, res) {
    const task = await req.db.getRepository('Task').create({
      title: req.input.body.title,
      completed: false,
    });
    return res.status(201).json(apiResult(task, { invalidate: ['tasks'] }));
  },
});
`
      : `const { defineApi, apiResult } = require('webspresso');

module.exports = defineApi({
  schema: ({ z }) => ({
    body: z.object({
      title: z.string().min(1, 'Task title is required').max(200),
    }),
  }),
  async handler(req, res) {
    const task = await req.db.getRepository('Task').create({
      title: req.input.body.title,
      completed: false,
    });
    return res.status(201).json(apiResult(task, { invalidate: ['tasks'] }));
  },
});
`
  );

  // pages/api/tasks/[id]/toggle.post
  writeFile(
    path.join(projectPath, 'pages', 'api', 'tasks', '[id]', `toggle.post.${ext}`),
    useTs
      ? `import { defineApi, apiResult, NotFoundError } from 'webspresso';

export default defineApi({
  async handler(req, res) {
    const repo = req.db.getRepository('Task');
    const task = await repo.findById(req.params.id);
    if (!task) throw new NotFoundError('Task not found');

    const updated = await repo.update(task.id, { completed: !task.completed });
    return res.json(apiResult(updated, { invalidate: ['tasks'] }));
  },
});
`
      : `const { defineApi, apiResult, NotFoundError } = require('webspresso');

module.exports = defineApi({
  async handler(req, res) {
    const repo = req.db.getRepository('Task');
    const task = await repo.findById(req.params.id);
    if (!task) throw new NotFoundError('Task not found');

    const updated = await repo.update(task.id, { completed: !task.completed });
    return res.json(apiResult(updated, { invalidate: ['tasks'] }));
  },
});
`
  );

  // pages/index.client.ts (always TypeScript for browser client behavior)
  writeFile(
    path.join(projectPath, 'pages', 'index.client.ts'),
    `import { defineController } from 'webspresso/client';

export default defineController({
  state: () => ({
    title: '',
    saving: false,
    error: '',
  }),
  actions: {
    async create(ctx, event) {
      event?.preventDefault();
      const title = ctx.state.title.trim();
      if (!title || ctx.state.saving) return;

      ctx.state.saving = true;
      ctx.state.error = '';
      try {
        await ctx.api.post('/api/tasks', { title });
        ctx.state.title = '';
      } catch (err: any) {
        ctx.state.error = err?.message || 'Failed to create task';
      } finally {
        ctx.state.saving = false;
      }
    },

    async toggle(ctx, event) {
      const btn = (event?.currentTarget as HTMLElement | null);
      const id = btn?.dataset?.taskId;
      if (!id) return;
      await ctx.api.post(\`/api/tasks/\${encodeURIComponent(id)}/toggle\`, {});
    },
  },
});
`
  );

  // pages/index.(js|ts) loader
  writeFile(
    path.join(projectPath, 'pages', `index.${ext}`),
    useTs
      ? `export async function load({ db }: { db: any }) {
  const tasks = await db.getRepository('Task').find();
  return { tasks };
}
`
      : `module.exports = {
  async load({ db }) {
    const tasks = await db.getRepository('Task').find();
    return { tasks };
  },
};
`
  );

  // pages/index.njk
  writeFile(
    path.join(projectPath, 'pages', 'index.njk'),
    `{% extends "layout.njk" %}

{% block content %}
<div class="px-4 py-10 max-w-2xl mx-auto" data-w-controller="index">
  <span class="inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
    Webspresso Interactive Kit (HTML-First)
  </span>
  <h1 class="mt-3 text-3xl font-bold text-gray-900">${projectName}</h1>
  <p class="mt-1 text-gray-600">
    Reactive <code>defineController</code> + SSR <code>defineFragment</code> + automatic <code>apiResult</code> invalidation.
  </p>

  <form data-w-on="submit:create" class="mt-6 flex gap-2">
    <input
      type="text"
      name="title"
      data-w-model="title"
      placeholder="Add a new task..."
      class="flex-1 rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
    >
    <button
      type="submit"
      class="px-4 py-2 rounded-md bg-blue-600 text-white text-sm font-medium hover:bg-blue-700"
    >
      Add Task
    </button>
  </form>

  <div class="mt-6" data-w-fragment="task-list" data-w-tags="tasks">
    {% include "_fragments/task-list.njk" %}
  </div>
</div>
{% endblock %}
`
  );

  // CJS config/app.js (when not --ts)
  if (!useTs) {
    writeFile(
      path.join(projectPath, 'config', 'app.js'),
      `const path = require('path');
const { createDatabase } = require('webspresso');
const { parseEnv } = require('./env.schema');
const dbConfig = require('../webspresso.db');

require('../models/Task');

function getCreateAppOptions() {
  parseEnv();
  const rootDir = path.resolve(__dirname, '..');
  return {
    db: createDatabase(dbConfig),
    pagesDir: path.join(rootDir, 'pages'),
    viewsDir: path.join(rootDir, 'views'),
    publicDir: path.join(rootDir, 'public'),
    server: {
      compression: true,
      shutdown: { enabled: true, timeout: 10000 },
    },
  };
}

module.exports = getCreateAppOptions;
`
    );
  }

  // Add esbuild client scripts to package.json
  updatePackageJson(projectPath, (pkg) => {
    pkg.devDependencies = pkg.devDependencies || {};
    pkg.devDependencies.esbuild = '^0.24.0';
    pkg.scripts = pkg.scripts || {};
    pkg.scripts['build:client'] =
      'esbuild pages/index.client.ts --bundle --format=esm --outfile=public/js/index.client.js --minify';
    pkg.scripts['watch:js'] =
      'esbuild pages/index.client.ts --bundle --format=esm --outfile=public/js/index.client.js --watch';
  });
}

module.exports = {
  VALID_KITS,
  applyTypeScriptScaffold,
  applySaasKit,
  applyInteractiveKit,
};
