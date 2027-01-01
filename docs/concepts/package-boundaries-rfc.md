---
title: Package Boundaries RFC (@webspressojs/*)
description: Architectural blueprint defining the boundary between the core webspresso package (subpath exports) and official @webspressojs/* scoped plugins.
---

# Package Boundaries RFC: `webspresso` Core vs. `@webspressojs/*`

> **Status:** Accepted (Pre-v1.0 Architecture Blueprint)  
> **Official npm / GitHub Scope:** `@webspressojs/*` (core package remains unscoped `webspresso`)

---

## 1. Problem Statement

Today, the unscoped `webspresso` npm package bundles 40+ `core/` subsystems, 35+ plugins, and vendored browser assets (e.g. Admin Panel UI assets) inside a single tarball. While lazy getters and optional `peerDependencies` keep runtime cold start fast, shipping every third-party integration inside the core tarball:

- Inflates install size and audit surface for users who only need SSR + ORM + Auth.
- Couples release cadence of third-party integrations (e.g. Polar.sh billing, Excel/CSV, MJML email) to core framework releases.
- Makes it harder for contributors to own a single plugin cleanly.

---

## 2. Decision: Hybrid Subpath + `@webspressojs/*` Model

Webspresso adopts a **two-tier packaging architecture** modeled after the strongest conventions in the Node.js ecosystem (AdonisJS `@adonisjs/*`, Svelte `@sveltejs/*`, Hono subpath exports):

### Tier 1 — Unscoped `webspresso` Core (Subpath Exports)

Everything required to build and ship a secure, production-ready full-stack monolith stays in `webspresso` with clean subpath entrypoints:

| Subpath | Contents |
| :--- | :--- |
| `webspresso` | `createApp`, `definePage`, `defineApi`, `defineModel`, `defineService`, `defineModule`, `zdb`, `useContext`, core plugins (`corsPlugin`, `csrfPlugin`, `rateLimitPlugin`, `mcpPlugin`, `lazyPlugin`) |
| `webspresso/client` | HTML-first Client Behavior (`defineController`, `defineFragment`, `apiResult`, forms, storage, i18n) |
| `webspresso/core/orm` | `createDatabase`, `zdb`, repositories, ambient transactions, migrations, query cache |
| `webspresso/errors` | Semantic HTTP/Domain exceptions, central error boundary, `renderDevErrorHtml` |
| `webspresso/services` | File-based service registry, Zod validation, RBAC guards, ACID transactions |

### Tier 2 — Official Scoped Packages (`@webspressojs/*`)

Heavy UI bundles, media processors, and third-party vendor integrations graduate into independent workspace packages under `@webspressojs/*`:

| Package | Extracted From | Why Separate? |
| :--- | :--- | :--- |
| `@webspressojs/admin` | `plugins/admin-panel/` | Ships compiled SPA UI assets & independent UI release cycle |
| `@webspressojs/polar` | `plugins/polar/` | Third-party billing API (`polar.sh`) with its own webhook schema cadence |
| `@webspressojs/data-exchange` | `plugins/xlsx/`, `plugins/csv/`, `plugins/data-exchange/` | Heavy spreadsheet dependencies (`exceljs`, `csv-parse`) |
| `@webspressojs/email` | `plugins/email/` | `mjml` + `nodemailer` transport & template compilation |
| `@webspressojs/file-manager` | `plugins/file-manager/`, `plugins/upload/` | Media UI, `sharp` image processing, ZIP/storage providers |
| `@webspressojs/realtime` | `core/realtime/`, `plugins/realtime/` | WebSocket, SSE, Socket.IO, Redis Pub/Sub adapters |
| `@webspressojs/webhooks` | `plugins/webhooks/` | Outgoing HMAC webhook dispatcher + delivery admin UI |
| `@webspressojs/security` | `plugins/security/` | WAF, IP firewall, honeypots, Security Cockpit UI |

---

## 3. Zero-Breakage Migration Strategy (`v1.x` → `v2.0`)

1. **No Breaking Imports in `v1.x`:** Existing `import { adminPanelPlugin, polarPlugin } from 'webspresso'` continues working throughout `v1.x` via lazy re-export shims (emitting a one-time deprecation hint only after the `@webspressojs/*` packages are published and stable).
2. **Unified Monorepo Workspace:** All `@webspressojs/*` packages live in `packages/*` within the same repository so CI tests cross-package compatibility on every PR.
3. **Community Plugin Naming:** Community authors can scaffold plugins with `npx webspresso make:plugin <name>` and publish under their own scope or `webspresso-plugin-<name>`.
