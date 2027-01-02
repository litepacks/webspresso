---
title: Webspresso Documentation
description: Official documentation for Webspresso — the AI-native, batteries-included full-stack Node.js framework with file-based SSR & APIs, zdb ORM, dual auth, Admin Panel SPA, HTML-first client behavior, and 1-line MCP.
---

# Webspresso Documentation

Welcome to the official Webspresso documentation (**[webspresso.ahmets.dev](https://webspresso.ahmets.dev/)**). Webspresso is an **AI-native, batteries-included full-stack Node.js framework** combining file-based routing, streaming Nunjucks SSR, a Knex-based `zdb` ORM with ambient transactions, dual authentication, HTML-first client behavior (`core/client`), a customizable Mithril.js SPA Admin Panel, and a built-in MCP `2026-07-28` server (`defineApi({ mcp: true })`).

```bash
# Scaffold a TypeScript + ESM SaaS starter (ORM + Admin SPA + 1-line MCP)
npx webspresso new my-saas --kit saas --ts --install
cd my-saas && npm run dev
```

| Core Pillar | What You Get Out of the Box |
| :--- | :--- |
| **File-Based SSR & Typed APIs** | `pages/*.njk` + `load()` + `pages/api/*.post.js` with Zod schemas and chunked streaming |
| **`zdb` ORM & Ambient Transactions** | `defineModel`, repositories, eager loading, soft deletes, `AsyncLocalStorage` ACID transactions |
| **Dual Auth & Instant Admin SPA** | Session cookies + HS256 JWT rotation + customizable `/_admin` dashboard |
| **HTML-First Client Behavior** | `defineController`, `defineFragment`, `bootClient({ api })`, `data-w-active`, `apiResult` invalidation |
| **1-Line MCP (`2026-07-28`)** | Add `mcp: true` to any `defineApi()` route to expose typed tools at `/_mcp` or `webspresso mcp` |

---

## Documentation Pillars

```text
docs/
├── getting-started/       # "Get Started Fast" (0 -> 1 Walkthroughs)
├── guides/                # "How do I do X?" (Task & Problem Oriented)
├── concepts/              # "How does it work and why?" (Mental Models & Deep Dives)
├── reference/             # "What is the exact API contract?" (Unbiased Spec & Options)
└── examples/              # "Tested, Runnable Projects"
```

---

## 🚀 Getting Started

Start here if you are new to Webspresso or building a new application:

- **[Installation](getting-started/installation.md)** — Node.js requirements, package manager setup, and CLI installation.
- **[First Application](getting-started/first-app.md)** — Scaffold your first project, create pages, write an API route, and start the dev server.
- **[Project Structure](getting-started/project-structure.md)** — Anatomy of a Webspresso application (`pages/`, `views/`, `services/`, `models/`, `config/`).
- **[Deployment](getting-started/deployment.md)** — Production configuration, environment variables, process management, and graceful shutdown.

---

## 📖 Task Guides ("How do I...?")

Task-focused guides for solving specific engineering problems:

- **[File-Based Routing](guides/routing.md)** — Static routes, dynamic parameters (`[id]`), catch-all (`[...slug]`), and per-page assets.
- **[SSR & Templates](guides/ssr-and-templates.md)** — Server-side data loading (`load()`), Nunjucks layouts, `fsy` template helpers, and chunked streaming.
- **[Services Layer](guides/services.md)** — Defining services, Zod validation, declarative auth guards, and ambient ACID transactions.
- **[Database & ORM](guides/database-and-orm.md)** — Defining models (`defineModel`), `zdb` schema builder, repositories API, and Knex migrations.
- **[Dual Authentication](guides/authentication.md)** — Session-based auth cookies for SSR, stateless JWT & refresh token rotation for APIs, 2FA/TOTP, QR codes, and passwordless magic links.
- **[AI & Real-Time Streaming](guides/ai-and-streaming.md)** — LLM token streaming (`res.streamText`, `res.streamJson`), Server-Sent Events (SSE), and client abort cancellation.
- **[Forms & Flash Messages](guides/forms-and-flash.md)** — ModelForm builder (`fsy.field`, `fsy.formFor`), flash messages, and `withOldInput()` across redirects.
- **[Developer Tools & Workflows](guides/developer-tools.md)** — Webspresso DB Studio visual browser, interactive REPL console, and static site export (SSG).
- **API Endpoints** — HTTP method files (`.get.js`, `.post.js`), `req.input` validation, and JSON responses (see [File-Based Routing](guides/routing.md)).
- **[Client Behavior & SSR Fragments](guides/client-behavior.md)** — Co-located `defineController`, `defineFragment`, `apiResult` invalidation, typed forms, and React Query-style auto-revalidation.
- **[Admin Panel SPA](guides/admin-panel.md)** — Registering admin modules, custom Mithril.js components (`component.js`), field renderers, and widgets.
- **[Plugin Ecosystem](reference/plugins.md)** — Official plugins, lifecycle hooks (`register`, `onRoutesReady`), and inter-plugin APIs.
- **[Background Job Queue](guides/queue.md)** — In-memory, Knex DB, Redis, SQS, and Pub/Sub job workers with retries and draining.
- **[Email System](guides/email.md)** — MJML template compilation, Nodemailer transport, and delivery tracking.
- **[File Manager](guides/file-manager.md)** — Media library, image/code editor, batch ZIP operations, and storage quotas.
- **[Data Exchange (CSV & Excel)](guides/data-exchange.md)** — Streaming CSV/XLSX import/export and column mapping.
- **[Webhooks Dispatcher](guides/webhooks.md)** — Outgoing HMAC-SHA256 signed webhooks with wildcard events and exponential retries.
- **[Security Shield & WAF](guides/security.md)** — Native WAF, security headers, IP firewall & auto-ban, honeypots, and brute-force defense.
- **[Polar.sh Billing](guides/polar-billing.md)** — Subscription checkout, customer portal, webhooks, tier sync, and migration via `polarPlugin`.
- **[Polar Production Checklist](guides/polar-production-checklist.md)** — Pre-launch env, webhook, rate limit, external tier hooks, and CSP checklist.

---

## 🧠 Concepts & Architecture ("How does it work and why?")

Deep dives into the mental models, runtime pipeline, and architectural decisions:

- **[System Architecture](concepts/architecture.md)** — Layered architecture, component boundaries, and design principles.
- **[Package Boundaries RFC (`@webspressojs/*`)](concepts/package-boundaries-rfc.md)** — Core subpath exports vs. official `@webspressojs/*` plugin packages and migration strategy.
- **[Request Lifecycle](concepts/request-lifecycle.md)** — End-to-end flow from incoming HTTP socket to template render and response stream.
- **[Service Execution Pipeline](concepts/service-execution-pipeline.md)** — Sanitization, Zod compilation, auth guards, transaction propagation, caching, and execution.
- **[Ambient Transaction Propagation](concepts/transaction-propagation.md)** — How `AsyncLocalStorage` binds Knex transactions across nested services and repositories.
- **Plugin Lifecycle** — Registration order, route readiness, dependency resolution, and graceful teardown.
- **Error Boundary & Exceptions** — Django-inspired exception hierarchy, error masking in production, and custom error boundaries (see [Exceptions Catalog](reference/exceptions.md)).
- **Graceful Shutdown & Draining** — Connection tracking, keep-alive draining, HTTP 503 handling, and reverse-order plugin disposers.
- **Asset Pipeline & Versioning** — Cache-busting, manifest resolution, per-page bundles, and CDN prefixing.

---

## 📚 API Reference ("What is the exact contract?")

Unbiased, complete specification of public APIs verified against TypeScript declarations:

- **[`createApp()` Configuration](reference/create-app.md)** — Complete `CreateAppOptions` parameter reference.
- **[CLI Reference](reference/cli.md)** — All `webspresso` CLI commands, flags, and interactive workflows.
- **Request & Response** — Properties and helpers attached to `req` and `res` (`req.context`, `req.service`, `req.auth`, `res.renderStream`).
- **[Service Definition Spec](reference/service-definition.md)** — `defineService` options, `ServiceDefinition` schema, and `ServiceContext`.
- **[Model & Repository Spec](reference/model-definition.md)** — `defineModel` options, `zdb` column builder types, and `Repository` query methods.
- **[Plugin Ecosystem](reference/plugins.md)** — Official built-in plugins, lifecycle hooks, and configuration overview.
- **Template Helpers Reference** — Complete catalog of `fsy.*` Nunjucks helper functions.
- **[Exceptions Catalog](reference/exceptions.md)** — Error classes, status codes, and payload formats.

---

## 🧪 Examples & Starter Kits

Runnable, tested example projects in `examples/` demonstrating real-world patterns:

- **`examples/basic-ssr`** — Minimal file-based Nunjucks SSR + SQLite setup.
- **`examples/client-behavior`** — HTML-first interactive client controllers (`defineController`), SSR fragments (`defineFragment`), forms, and automatic invalidation.
- **`examples/fullstack-app`** — Feature-complete blog (SSR loaders, JSON API, services, ORM relations, dual auth/JWT, background jobs, events, caching, metrics). All framework benchmarks run against it.
- **`examples/live-sandbox`** — Zero-setup, read-only in-memory SQLite live demo showcasing SSR, `/api/notes`, `/_mcp` (MCP `2026-07-28`), `/_admin` (read-only), and `/healthz`.

---

## 🤖 For AI Coding Agents

If you are an autonomous coding assistant or LLM working on a Webspresso project:
- Read [AGENTS.md](https://github.com/litepacks/webspresso/blob/current/AGENTS.md) for project-level architectural rules and zero regression policies.
- Check [llms.txt](https://github.com/litepacks/webspresso/blob/current/llms.txt) for a machine-readable sitemap of this documentation.

