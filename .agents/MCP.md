# Webspresso Model Context Protocol (MCP) Guide

The **Model Context Protocol (MCP)** plugin (`plugins/mcp`) connects Webspresso applications directly to AI agents, IDE assistants (Antigravity, Claude Desktop, Cursor, Zed, Windsurf), and autonomous coding tools.

---

## 1. Overview & Architecture

Webspresso's architecture seamlessly bridges to MCP:
- **Protocol Versions**: Supports **`2026-07-28`** (default, stateless core + `server/discover` + `Mcp-Method` header routing) with automatic negotiation for `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05`.
- **API Endpoints (`pages/api/`) → MCP Tools**: Mark any route with `defineApi({ mcp: true | { name, title, description, annotations, outputSchema } })` to expose it as a typed MCP tool with automatic `params`/`query`/`body` Zod-to-JSON-Schema conversion, HTTP-method annotations, and zero-hop in-process execution. Or bulk-expose via `mcpPlugin({ api: { all: true, include, exclude, readOnly } })`.
- **Services (`services/`) → MCP Tools**: Every service defined in `services/` is automatically converted into an MCP tool with full JSON Schema input validation derived from its Zod `schema`.
- **ORM Models (`models/`) → MCP Tools & Resources**: Models defined with `defineModel` provide query tools (`orm_find`, `orm_findById`, `orm_describe_model` with `readOnlyHint: true`), mutation tools (`orm_create`, `orm_update`, `orm_delete` with `destructiveHint: true`), and resources (`webspresso://models`, `webspresso://models/{model}`, `webspresso://schema`).
- **System Context → MCP Resources**: `webspresso://routes` (file routes, API routes, HTTP methods), `webspresso://services` (catalog of services), and `webspresso://health` (system metrics).
- **Rich Tool Capabilities**: Tool `title`, `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), `outputSchema`, `structuredContent`, `icons`, media helpers (`audio()`, `resourceLink()`), and RFC 5424 protocol logging (`logging/setLevel` + `ctx.log()`).
- **Transports**:
  - **Streamable HTTP (`POST / GET / DELETE /_mcp`)**: Modern single-endpoint transport supporting stateless `2026-07-28` calls (`Mcp-Method`, `MCP-Protocol-Version`), stateful `Mcp-Session-Id` sessions, `202 Accepted` notifications, JSON/SSE response negotiation, server-to-client SSE notification push, and optional RFC 9728 OAuth 2.1 metadata (`/.well-known/oauth-protected-resource`).
  - **Legacy HTTP+SSE (`/_mcp/sse`, `/_mcp/messages`)**: Mounted alongside Streamable HTTP for backward compatibility.
  - **Stdio (`webspresso mcp`)**: Standard input/output JSON-RPC 2.0 lines for local IDEs and CLI.

---

## 2. Using the Plugin in Webspresso App

```javascript
const { createApp, mcpPlugin } = require('webspresso');
const db = require('./models');

const { app } = createApp({
  db,
  plugins: [
    mcpPlugin({
      path: '/_mcp', // default: '/_mcp'
      auth: {
        token: process.env.MCP_SECRET_TOKEN, // Bearer token validation
        localhostOnly: true, // Only allow connections from localhost
        // Optional RFC 9728 OAuth 2.1 Protected Resource Metadata at /.well-known/oauth-protected-resource
        oauthResourceMetadata: {
          resource: 'https://api.example.com/_mcp',
          authorization_servers: ['https://auth.example.com'],
        },
      },
      services: {
        include: ['user.*', 'catalog.*'], // optional filter
        readOnly: false, // set true to disable mutation services
      },
      orm: {
        readOnly: false, // set true to allow only find/describe queries
      },
      api: true, // exposes `defineApi({ mcp: true })` endpoints (or `{ all: true, include, exclude, readOnly }`)
      discovery: true, // auto-discover custom mcp/ folder
    }),
  ],
});
```

---

## 3. CLI Command: `webspresso mcp`

Start the MCP server over Stdio without starting the web server:

```bash
# Start MCP server over stdio
npx webspresso mcp

# Restrict to read-only mode (prevent mutations)
npx webspresso mcp --read-only

# Print configuration snippet for Claude Desktop / Cursor
npx webspresso mcp --print-config
```

### IDE Configuration

Add to `claude_desktop_config.json` or `.cursor/mcp.json` or Antigravity IDE `mcp_config.json`:

```json
{
  "mcpServers": {
    "my-webspresso-app": {
      "command": "npx",
      "args": ["webspresso", "mcp"]
    }
  }
}
```

---

## 4. Custom Tools, Resources, and Prompts (`mcp/` folder)

When `discovery: true` (default), Webspresso scans the project's `mcp/` directory:

```
mcp/
├── tools/
│   └── deploy_preview.js   # exports { name, description, inputSchema, handler }
├── resources/
│   └── docs.js             # exports { uri, name, description, handler }
└── prompts/
    └── review_code.js      # exports { name, description, arguments, handler }
```

### Programmatic Registration via Runtime API
```javascript
const mcp = app.usePlugin('mcp'); // or ctx.mcp inside plugins
const { audio, resourceLink } = require('webspresso/plugins/mcp');

mcp.registerTool({
  name: 'custom_action',
  title: 'Custom Action',
  description: 'Does something custom',
  annotations: { readOnlyHint: true, idempotentHint: true },
  outputSchema: {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
  },
  handler: async (args, ctx) => {
    ctx.log('info', { step: 'running', args });
    return {
      content: [
        { type: 'text', text: 'Done' },
        resourceLink('webspresso://health', 'System Health', { mimeType: 'application/json' }),
      ],
      structuredContent: { ok: true },
    };
  },
});
```
