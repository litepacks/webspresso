# Webspresso Live Sandbox

Zero-setup, **read-only** live demo showcasing Webspresso's 5 core pillars using an in-memory SQLite database:

- **SSR Home (`/`)**: File-based Nunjucks SSR + companion `load()`
- **Typed JSON API (`/api/notes`)**: Zod-validated query filtering (`?category=ssr|orm|mcp|client`)
- **MCP `2026-07-28` (`/_mcp`)**: `sandbox_notes_list` auto-exposed via `defineApi({ mcp: { ... } })`
- **Read-Only Admin Panel SPA (`/_admin`)**: Instant CRUD browser with `readOnly: true` safety
- **Cloud Health Probes (`/healthz`, `/readyz`)**

## Run Locally

```bash
node examples/live-sandbox/server.js
```

Open `http://localhost:7331`.
