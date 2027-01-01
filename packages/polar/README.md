# `@webspressojs/polar`

Official **Polar.sh** subscription billing plugin for [Webspresso](https://github.com/litepacks/webspresso) — checkout sessions, customer portal, HMAC webhook verification, CSP directives, and subscription tier sync.

## Installation

```bash
npm install webspresso @webspressojs/polar
```

## Usage (ESM or CommonJS)

```ts
import { createApp, createDatabase, rateLimitPlugin } from 'webspresso';
import { polarPlugin, mergePolarCspDirectives } from '@webspressojs/polar';

const db = createDatabase(dbConfig);

const { app } = createApp({
  db,
  helmet: {
    contentSecurityPolicy: {
      directives: mergePolarCspDirectives(),
    },
  },
  plugins: [
    rateLimitPlugin(),
    polarPlugin({
      accessToken: process.env.POLAR_ACCESS_TOKEN,
      webhookSecret: process.env.POLAR_WEBHOOK_SECRET,
      plans: {
        pro: process.env.POLAR_PRO_PRODUCT_ID!,
      },
    }),
  ],
});
```

## Documentation

- [Polar.sh Billing Guide](https://github.com/litepacks/webspresso/blob/current/docs/guides/polar-billing.md)
- [Polar Production Checklist](https://github.com/litepacks/webspresso/blob/current/docs/guides/polar-production-checklist.md)
- [Package Boundaries RFC (`@webspressojs/*`)](https://github.com/litepacks/webspresso/blob/current/docs/concepts/package-boundaries-rfc.md)
