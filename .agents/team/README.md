# Webspresso Agent Team

This directory defines a structured multi-agent engineering team for Webspresso, coordinated by a **Product Lead** who triages objectives, splits work into clear deliverables, and delegates execution to specialized engineers.

## Team Topology

```mermaid
flowchart TD
    U[User Request] --> PL[Product Lead]
    PL --> DSE[Dependency Security Engineer]
    PL --> ASE[AppSec Engineer]
    DSE --> QA[QA & Security Verifier]
    ASE --> QA
    QA --> PL
```

## Roster

| Role | Agent File | Responsibility |
| :--- | :--- | :--- |
| **Product Lead** | [product-lead.md](./product-lead.md) | Owns triage, work breakdown, delegation, acceptance criteria, and final synthesis. |
| **Dependency Security Engineer** | [dependency-security-engineer.md](./dependency-security-engineer.md) | Resolves `npm audit` and Dependabot vulnerabilities via safe upgrades and `overrides` without breaking peer/dependency boundaries. |
| **AppSec Engineer** | [appsec-engineer.md](./appsec-engineer.md) | Fixes GitHub Code Scanning (CodeQL) alerts and runtime security issues across `core/`, `src/`, and `plugins/`. |
| **Client Behavior & i18n Architect** | [client-i18n-architect.md](./client-i18n-architect.md) | Designs integration between `core/client` and the translation/i18n layer with minimal payload and SSR hydration safety. |
| **Admin Panel UI & Layout Engineer** | [admin-ui-engineer.md](./admin-ui-engineer.md) | Audits and fixes Mithril.js Admin Panel layout, scroll, stacking contexts, and z-index scale contracts. |
| **ORM Core & DX Architect** | [orm-architect.md](./orm-architect.md) | Designs `core/orm/` ergonomics, `zdb` schema/migrations, relations, transactions, and TypeScript inference. |
| **ORM Performance & Scale Engineer** | [orm-perf-engineer.md](./orm-perf-engineer.md) | Audits `core/orm/` query performance, N+1/eager loading, caching, pooling, and batch/streaming throughput. |
| **QA & Security Verifier** | [qa-security-verifier.md](./qa-security-verifier.md) | Runs `npm audit`, `npm run test:security`, `npm run check:types`, `npm run test:fast`, and targeted regression tests. |

## Delegation Protocol

1. **Product Lead** inspects the current state (alerts, audit reports, open issues) and produces a scoped task plan.
2. **Product Lead** delegates independent workstreams in parallel to specialists (e.g., Dependency Security Engineer and AppSec Engineer) with exact file paths, alert IDs, and acceptance criteria.
3. Specialists implement minimal, clean, backward-compatible fixes adhering to Webspresso's internal development invariants (`.agents/skills/webspresso-internal-dev/SKILL.md`).
4. **QA & Security Verifier** validates all fixes against security tests, type checks, and unit test suites.
5. **Product Lead** consolidates results, checks off every acceptance criterion, and reports the final status.
