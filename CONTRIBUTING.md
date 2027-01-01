# Contributing to Webspresso

Thank you for your interest in contributing to **Webspresso**! Whether you are fixing a bug, improving documentation, building a plugin, or tightening TypeScript types, your work helps move Webspresso toward a rock-solid `v1.0` ecosystem.

---

## Prerequisites

- **Node.js >= 20** (Node 20 LTS recommended — see `.nvmrc`)
- **npm** (uses `package-lock.json`)

---

## Local Setup

```bash
git clone https://github.com/litepacks/webspresso.git
cd webspresso
npm ci
```

If native addons (`better-sqlite3`, `bcrypt`, `sharp`) need rebuilding for your Node version:

```bash
npm run rebuild:native
```

---

## Development & Verification Commands

Before opening a pull request, run the relevant verification suites:

```bash
# Run targeted unit tests during development
npx vitest run tests/unit/core/

# Run full test suite (unit + integration + security)
npm test

# Verify TypeScript declarations & smoke tests
npm run check:types

# Validate documentation build & links
npm run docs:doctor

# Run performance benchmarks locally
npm run bench
```

---

## Architectural Conventions

1. **Zero Regression Policy**: Every bug fix or feature must include unit or integration test coverage and pass `npm test` + `npm run check:types`.
2. **Minimal External Dependencies**: Core subsystems (auth/JWT, errors, compression, shutdown, MCP, rate-limiting) rely on native Node.js modules (`crypto`, `path`, `fs`, `events`, `zlib`, `async_hooks`). Heavy optional integrations belong in `optional` `peerDependencies` and lazy-loaded plugins.
3. **Dual CJS & ESM Compatibility**: Public exports in `index.js`, `core/client/index.js`, and `core/orm/index.js` must remain compatible with both `require('webspresso')` and `import { ... } from 'webspresso'` (via `index.mjs` and subpath `.mjs` wrappers).
4. **TypeScript Parity**: Public API additions or signature changes must be reflected in `index.d.ts` (and `core/client/index.d.ts` for client exports) and pass `npm run check:types`.
5. **Documentation Sync**: When adding or changing user-facing features, update the corresponding guide in `docs/` and keep `README.md`, `docs/README.md`, and `llms.txt` accurate.

---

## Pull Request Checklist

- [ ] Focused scope (one logical change per PR)
- [ ] Unit / integration tests added or updated
- [ ] `npm test` passes locally
- [ ] `npm run check:types` passes with zero errors
- [ ] Documentation updated where applicable
- [ ] No breaking changes to existing public APIs without an explicit RFC / migration note

---

## Security Issues

Please **do not** open public GitHub issues for security vulnerabilities. Follow the disclosure process in [SECURITY.md](SECURITY.md).
