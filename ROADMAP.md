# Webspresso Roadmap to v1.0 & Beyond

This roadmap outlines the concrete engineering, developer experience (DX), and ecosystem milestones taking Webspresso from `0.0.x` to a stable, production-grade `v1.0` full-stack Node.js framework.

---

## Positioning & Core Contract

Webspresso is an **AI-native, batteries-included full-stack monolith for Node.js** built around **5 hero pillars**:

1. **File-Based SSR & Typed APIs** (`pages/`, `pages/api/*.post.js`, streaming Nunjucks)
2. **`zdb` ORM & Ambient Transactions** (`defineModel`, repositories, `AsyncLocalStorage` ACID propagation)
3. **Dual Auth & Instant Admin SPA** (Session + HS256 JWT rotation + `/_admin`)
4. **HTML-First Client Behavior** (`core/client`, `defineController`, `defineFragment`, `apiResult` invalidation)
5. **1-Line MCP (`2026-07-28`)** (`defineApi({ mcp: true })`, `mcpPlugin`, `webspresso mcp`)

---

## Phase 1 — Trust, Clarity & Stability Gate (Pre-`1.0.0-rc.1`)

- [x] **Dual ESM + CJS Entrypoints**: Native `import { createApp, defineApi, zdb, mcpPlugin } from 'webspresso'` without eager plugin loading (`index.esm.mjs`, `core/client/index.mjs`, `core/orm/index.mjs`).
- [x] **Subpath Type Declarations**: Point `webspresso/client` and `webspresso/core/client` to dedicated `core/client/index.d.ts`.
- [x] **Docs & Package Hygiene**: Align `package.json` metadata/keywords, `README.md`, `llms.txt`, and `docs/README.md` (remove stale example links, publish CI benchmark baseline snapshot).
- [x] **Community Governance**: Ship `CONTRIBUTING.md` and `ROADMAP.md`.
- [x] **Hosted Documentation & Live Sandbox Prep**: Wired `https://webspresso.ahmets.dev/` across package metadata/docs, verified `docboot` production build (`npm run docs:build`), and created the read-only `examples/live-sandbox` app (`/_admin`, `/_mcp`, `/api/notes`, `/healthz`).
- [x] **Core vs. Official Plugins Boundary (RFC)**: Formalized the hybrid packaging model (`webspresso/*` subpath exports for core + `@webspressojs/*` scoped packages for heavy/third-party official plugins like `@webspressojs/admin`, `@webspressojs/polar`, `@webspressojs/data-exchange`) in [`docs/concepts/package-boundaries-rfc.md`](docs/concepts/package-boundaries-rfc.md).
- [x] **SemVer & LTS Policy**: Published explicit `v1.0.0` SemVer 2.0, deprecation window (1 minor + 90 days), and 24-month LTS security policy in `SECURITY.md`.

---

## Phase 2 — First-15-Minute DX & `v1.0.0` Launch

- [x] **Opinionated Starter Kits in `webspresso new`**:
  - `--ts` first-class TypeScript + ESM project template
  - `--kit saas` (Dual Auth + Polar-ready billing + Admin Panel + 1-line MCP + Tailwind)
  - `--kit interactive` (SSR + `core/client` controller/fragments + `apiResult` + esbuild scripts)
- [ ] **Signature Dev Experience**:
  - [x] Rich developer error overlay in `core/errors/` (`core/errors/dev-page.js`: source code frames, app/vendor frame filtering, redacted request/context inspector, and "Copy for AI" button)
  - [x] Automatic `.njk` browser live-reload (`devReload`), `server.ts` support, and auto `typegen` watcher inside `webspresso dev`
- [x] **Canonical 15-Minute Tutorial**: Single end-to-end guide (`docs/getting-started/first-app.md`) from `webspresso new --kit saas --ts` → `defineModel` → `/_admin` → `core/client` fragment refresh → `mcp: true`.
- [ ] **`v1.0.0` Release**: SemVer `1.0.0` tag, 90-second launch demo video, and comparison guides (*Webspresso vs AdonisJS*, *Webspresso vs Next.js for Solo SaaS*).

---

## Phase 3 — Long-Term Solidity & Ecosystem Flywheel (`v1.1+`)

- [x] **Core Decomposition (Wave 1)**: Broke down the 3 largest core god-files with zero regressions:
  - `src/server.js`: `3,116 → 1,775 LOC` (−43%) across `src/server/{nunjucks,error-pages,http-utils,fast-path}.js`
  - `src/file-router.js`: `2,493 → 1,411 LOC` (−43.4%) across `src/file-router/{route-utils,i18n}.js`
  - `core/orm/repository.js`: `2,082 → 1,468 LOC` (−29.5%) across `core/orm/{repository-helpers,repository-cascade}.js`
- [x] **ORM Type Inference Hardening (Wave 1)**: Upgraded `Repository<T, TCreate>`, unified `ScopedDatabaseView` (`db.query(Model)`, `db.forTenant().query(Model)`), typed `SchemaDiffChange` / `MigrationManager`, and added `renderDevErrorHtml` declaration (verified via `tests/ts-smoke/smoke.ts`).
- [x] **Modernized Admin & Template Adapters**: Decomposed `plugins/admin-panel/api.js` (`1,742 → 986 LOC`, −43.4%) into `handlers/{auth,inlines-and-relations,bulk-and-actions}.js`, added declarative `relationManagers` & validated `action.modal` schemas, and introduced pluggable `TemplateEngineAdapter` (`createCustomTemplateAdapter` / `createNunjucksAdapter` / `createApp({ templateEngine })`).
- [x] **Plugin Ecosystem Generator**: `webspresso make:plugin <name> [--ts] [--with-test]` generator (`bin/commands/make-plugin.js`).
- [ ] **Plugin Directory & Showcase**: Curated plugin directory and "Built with Webspresso" showcase.
