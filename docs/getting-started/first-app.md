---
title: First Application (15-Minute Tutorial)
description: Build a full-stack Webspresso app in 15 minutes — file-based SSR, zdb ORM, instant Admin Panel SPA, HTML-first client behavior, and 1-line MCP.
---

# Your First Webspresso App in 15 Minutes

> **Goal:** Go from an empty folder to a full-stack Node.js application with a SQLite database (`zdb` ORM), an instant `/_admin` dashboard, a typed JSON API exposed as an MCP tool for AI agents, and HTML-first interactive UI — in under 15 minutes.

---

## Step 1 — Scaffold Your Project (2 min)

Webspresso ships with opinionated starter kits and first-class TypeScript + ESM support (`--ts`):

```bash
# Option A: Full-stack SaaS starter (ORM + Admin SPA + 1-Line MCP + Polar-ready)
npx webspresso new my-saas --kit saas --ts --install
cd my-saas

# Option B: HTML-First Interactive starter (SSR + core/client + Fragments)
npx webspresso new my-app --kit interactive --ts --install
cd my-app
```

Copy `.env.example` to `.env` and start the development server:

```bash
cp .env.example .env
npm run dev
```

Open **`http://localhost:7331`** in your browser. `webspresso dev` automatically runs:
- File watching (`server.ts` / `server.js`, `pages/`, `models/`, `services/`, `config/`)
- Browser SSE live-reload for `.njk` templates and CSS
- Live `typegen` regeneration for `.webspresso/types.d.ts` and `.webspresso/api.d.ts`

---

## Step 2 — Define a `zdb` Model (3 min)

In Webspresso, models are your **single source of truth** for database columns, validation, repositories, and Admin Panel UI.

Inspect or edit `models/Note.ts`:

```typescript
import { defineModel, zdb } from 'webspresso';

export const Note = defineModel({
  name: 'Note',
  table: 'notes',
  timestamps: true, // createdAt & updatedAt
  softDelete: true, // deletedAt + safe soft-delete scopes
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
```

Generate and run your SQLite migration:

```bash
npx webspresso db:makemigrations
npx webspresso db:migrate
```

---

## Step 3 — Explore the Instant Admin Panel SPA (2 min)

Visit **`http://localhost:7331/_admin`**.

Because `config/app.ts` registers `adminPanelPlugin({ db, lazy: true })`, every `defineModel()` schema automatically gets:
- Searchable, paginated CRUD tables
- Typed create/edit forms generated from `zdb` columns
- Soft-delete trash & restore
- Zero cold-start cost (`lazy: true` mounts `/_admin` on first access)

---

## Step 4 — Build a Typed API + 1-Line MCP Tool (3 min)

All API endpoints live under `pages/api/` with HTTP method suffixes (`.get.ts`, `.post.ts`, `.delete.ts`).

Open `pages/api/notes.post.ts`:

```typescript
import { defineApi } from 'webspresso';

export default defineApi({
  // Expose this route automatically as an MCP 2026-07-28 tool!
  mcp: {
    name: 'notes_create',
    description: 'Create a new note in the workspace',
  },
  schema: ({ z }) => ({
    body: z.object({
      title: z.string().min(1, 'Title is required').max(200),
      content: z.string().min(1, 'Content is required'),
    }),
  }),
  async handler(req, res) {
    // req.input.body is validated by Zod; req.db uses the Repository pattern
    const note = await req.db.getRepository('Note').create(req.input.body);
    return res.status(201).json({ data: note });
  },
});
```

Test it via `curl`:

```bash
curl -X POST http://localhost:7331/api/notes \
  -H "Content-Type: application/json" \
  -d '{"title":"Hello Webspresso","content":"Built in 15 minutes"}'
```

And because `mcpPlugin({ path: '/_mcp' })` is mounted, Claude, Cursor, or Antigravity can immediately discover and invoke `notes_create` over Streamable HTTP (`http://localhost:7331/_mcp`) or Stdio (`npx webspresso mcp`).

---

## Step 5 — Add an SSR Page & HTML-First Client Behavior (3 min)

Create a companion loader `pages/notes.ts` alongside `pages/notes.njk`:

```typescript
// pages/notes.ts
export async function load({ db }: { db: any }) {
  const notes = await db.getRepository('Note').find();
  return { notes };
}
```

```html
<!-- pages/notes.njk -->
{% extends "layout.njk" %}

{% block content %}
<div class="max-w-3xl mx-auto py-8 px-4" data-w-controller="notes">
  <h1 class="text-2xl font-bold mb-4">Workspace Notes</h1>
  <ul class="space-y-2">
    {% for note in notes %}
      <li class="p-4 bg-white rounded border shadow-sm">
        <div class="font-semibold">{{ note.title }}</div>
        <p class="text-sm text-gray-600 mt-1">{{ note.content }}</p>
      </li>
    {% else %}
      <li class="text-gray-500">No notes yet.</li>
    {% endfor %}
  </ul>
</div>
{% endblock %}
```

Want zero-SPA-boilerplate interactivity? Co-locate `pages/notes.client.ts` using `defineController` and return `apiResult(note, { invalidate: ['notes'] })` from your API route — Webspresso automatically refreshes matching `defineFragment` regions on the page. See the [Client Behavior Guide](../guides/client-behavior.md).

---

## Step 6 — Meet the Dev Error Inspector (2 min)

Try throwing `new Error('Testing dev overlay')` inside any page loader in development mode and reload the browser. Webspresso renders its built-in **Dev Error Inspector** with:
- Highlighted source code frames (app frames separated from vendor/node frames)
- Redacted Request headers, query params, and body inspector
- One-click **Copy for AI** button generating a clean Markdown diagnostic prompt

In production (`NODE_ENV=production`), stack traces and internal error messages are automatically masked.

---

## Next Steps

- **[Project Structure](project-structure.md)** — Understand `pages/`, `models/`, `services/`, `jobs/`, and `config/`.
- **[Database & ORM Guide](../guides/database-and-orm.md)** — Relations, eager loading, scopes, and ambient ACID transactions.
- **[Client Behavior & SSR Fragments](../guides/client-behavior.md)** — Interactive controllers, typed forms, and auto-revalidation.
- **[Deployment Guide](deployment.md)** — Production builds (`webspresso build`), `deploy:check`, and graceful shutdown.
