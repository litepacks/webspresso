/**
 * MCP 2025-11-25 Specification & Streamable HTTP Transport Tests
 */

import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import http from 'http';
import request from 'supertest';
import {
  McpServer,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  ERROR_CODES,
  audio,
  resourceLink,
} from '../../../plugins/mcp/server';
import { mountStreamableHttpTransport } from '../../../plugins/mcp/transports/streamable-http';
import { createMcpAuthMiddleware } from '../../../plugins/mcp/auth';
import { createOrmTools } from '../../../plugins/mcp/providers/orm';
import { mcpPlugin } from '../../../plugins/mcp/index';

describe('MCP 2025-11-25 Server Spec', () => {
  it('negotiates supported protocol versions and falls back to latest for unknown versions', async () => {
    const server = new McpServer({
      name: 'modern-mcp',
      title: 'Modern Webspresso MCP',
      version: '2.0.0',
      icons: [{ src: 'https://example.com/icon.png', mimeType: 'image/png', sizes: ['64x64'] }],
    });

    for (const ver of SUPPORTED_PROTOCOL_VERSIONS) {
      const res = await server.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: ver },
      });
      expect(res.result.protocolVersion).toBe(ver);
      expect(res.result.serverInfo.title).toBe('Modern Webspresso MCP');
      expect(res.result.serverInfo.icons).toHaveLength(1);
    }

    const fallback = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2099-01-01' },
    });
    expect(fallback.result.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it('exposes tool title, annotations, outputSchema, icons, structuredContent, audio, and resource_link', async () => {
    const server = new McpServer();
    server.registerTool({
      name: 'weather_lookup',
      title: 'Weather Lookup',
      description: 'Fetch weather forecast',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      outputSchema: {
        type: 'object',
        properties: { tempC: { type: 'number' } },
        required: ['tempC'],
      },
      icons: [{ src: 'https://example.com/sun.svg', mimeType: 'image/svg+xml' }],
      handler: async ({ city }) => ({
        content: [
          { type: 'text', text: `Sunny in ${city}` },
          audio(Buffer.from('fake-wav'), 'audio/wav'),
          resourceLink(`weather://${city}`, `${city} Forecast`, { mimeType: 'application/json' }),
        ],
        structuredContent: { tempC: 24 },
      }),
    });

    const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tool = listRes.result.tools[0];
    expect(tool.title).toBe('Weather Lookup');
    expect(tool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(tool.outputSchema.properties.tempC.type).toBe('number');
    expect(tool.icons).toHaveLength(1);

    const callRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'weather_lookup', arguments: { city: 'Istanbul' } },
    });
    expect(callRes.result.isError).toBe(false);
    expect(callRes.result.structuredContent).toEqual({ tempC: 24 });
    expect(callRes.result.content[1]).toEqual({
      type: 'audio',
      data: Buffer.from('fake-wav').toString('base64'),
      mimeType: 'audio/wav',
    });
    expect(callRes.result.content[2]).toEqual({
      type: 'resource_link',
      uri: 'weather://Istanbul',
      name: 'Istanbul Forecast',
      mimeType: 'application/json',
    });
  });

  it('handles logging/setLevel and filters notifications/message by severity', async () => {
    const server = new McpServer();
    const emitted = [];
    server.on('notification', (n) => emitted.push(n));

    const badLevel = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'logging/setLevel',
      params: { level: 'verbose' },
    });
    expect(badLevel.error.code).toBe(ERROR_CODES.INVALID_PARAMS);

    const okLevel = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'logging/setLevel',
      params: { level: 'warning' },
    });
    expect(okLevel.result).toEqual({});

    expect(server.log('info', 'ignored')).toBe(false);
    expect(server.log('error', { msg: 'db down' }, 'orm')).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'error', logger: 'orm', data: { msg: 'db down' } },
    });
  });

  it('handles JSON-RPC 2.0 batch requests and omits notification entries', async () => {
    const server = new McpServer();
    const res = await server.handleMessage([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ]);

    expect(Array.isArray(res)).toBe(true);
    expect(res).toHaveLength(2);
    expect(res[0].id).toBe(1);
    expect(res[1].id).toBe(2);
    expect(server.isInitialized).toBe(true);

    const empty = await server.handleMessage([]);
    expect(empty.error.code).toBe(ERROR_CODES.INVALID_REQUEST);
  });

  it('attaches readOnlyHint and destructiveHint annotations to ORM provider tools', () => {
    const tools = createOrmTools({ db: {}, readOnly: false });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.orm_find.annotations.readOnlyHint).toBe(true);
    expect(byName.orm_find.annotations.destructiveHint).toBe(false);
    expect(byName.orm_delete.annotations.destructiveHint).toBe(true);
    expect(byName.orm_delete.annotations.readOnlyHint).toBe(false);
  });
});

describe('MCP Streamable HTTP Transport (POST / GET / DELETE)', () => {
  let transport;
  let httpServer;

  afterEach(async () => {
    if (transport) {
      transport.close();
      transport = null;
    }
    if (httpServer) {
      await new Promise((r) => httpServer.close(r));
      httpServer = null;
    }
  });

  it('manages full session lifecycle: initialize -> 202 notification -> tools/call -> SSE response -> DELETE', async () => {
    const app = express();
    app.use(express.json());
    const server = new McpServer({ name: 'streamable-test' });
    server.registerTool({
      name: 'echo',
      description: 'Echo text',
      handler: async ({ text }, ctx) => {
        ctx.log('info', `echoing ${text}`);
        return { structuredContent: { echoed: text } };
      },
    });

    transport = mountStreamableHttpTransport({
      app,
      server,
      path: '/_mcp',
      oauthResourceMetadata: {
        resource: 'https://api.example.com/_mcp',
        authorization_servers: ['https://auth.example.com'],
      },
    });

    // 1. OAuth 2.1 Protected Resource Metadata
    const metaRes = await request(app).get('/.well-known/oauth-protected-resource');
    expect(metaRes.status).toBe(200);
    expect(metaRes.body.resource).toBe('https://api.example.com/_mcp');

    // 2. Initialize creates Mcp-Session-Id
    const initRes = await request(app)
      .post('/_mcp')
      .set('Accept', 'application/json, text/event-stream')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      });

    expect(initRes.status).toBe(200);
    expect(initRes.body.result.protocolVersion).toBe('2025-11-25');
    const sessionId = initRes.headers['mcp-session-id'];
    expect(sessionId).toBeTruthy();

    // 3. Notification returns 202 Accepted
    const notifRes = await request(app)
      .post('/_mcp')
      .set('Mcp-Session-Id', sessionId)
      .set('MCP-Protocol-Version', '2025-11-25')
      .send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notifRes.status).toBe(202);

    // 4. Unsupported MCP-Protocol-Version returns 400
    const badProto = await request(app)
      .post('/_mcp')
      .set('Mcp-Session-Id', sessionId)
      .set('MCP-Protocol-Version', '1999-01-01')
      .send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(badProto.status).toBe(400);

    // 5. Tool call via JSON response
    const callRes = await request(app)
      .post('/_mcp')
      .set('Mcp-Session-Id', sessionId)
      .set('Accept', 'application/json')
      .send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'echo', arguments: { text: 'merhaba' } },
      });
    expect(callRes.status).toBe(200);
    expect(callRes.body.result.structuredContent).toEqual({ echoed: 'merhaba' });

    // 6. Tool call via SSE-only Accept header
    const sseCallRes = await request(app)
      .post('/_mcp')
      .set('Mcp-Session-Id', sessionId)
      .set('Accept', 'text/event-stream')
      .send({
        jsonrpc: '2.0',
        id: 4,
        method: 'ping',
      });
    expect(sseCallRes.status).toBe(200);
    expect(sseCallRes.headers['content-type']).toContain('text/event-stream');
    expect(sseCallRes.text).toContain('event: message');
    expect(sseCallRes.text).toContain('"id":4');

    // 7. GET without Accept: text/event-stream returns 405
    const badGet = await request(app).get('/_mcp').set('Accept', 'application/json');
    expect(badGet.status).toBe(405);

    // 8. DELETE terminates session (204) and subsequent call returns 404
    const missingDel = await request(app).delete('/_mcp');
    expect(missingDel.status).toBe(400);

    const unknownDel = await request(app).delete('/_mcp').set('Mcp-Session-Id', 'non-existent');
    expect(unknownDel.status).toBe(404);

    const unknownGet = await request(app)
      .get('/_mcp')
      .set('Accept', 'text/event-stream')
      .set('Mcp-Session-Id', 'non-existent');
    expect(unknownGet.status).toBe(404);

    const delRes = await request(app).delete('/_mcp').set('Mcp-Session-Id', sessionId);
    expect(delRes.status).toBe(204);

    const afterDel = await request(app)
      .post('/_mcp')
      .set('Mcp-Session-Id', sessionId)
      .send({ jsonrpc: '2.0', id: 5, method: 'ping' });
    expect(afterDel.status).toBe(404);

    // Exercise setLogLevel valid & invalid + audio(string)
    server.setLogLevel('debug');
    expect(() => server.setLogLevel('nope')).toThrow();
    expect(audio('YWJj', 'audio/mpeg')).toEqual({ type: 'audio', data: 'YWJj', mimeType: 'audio/mpeg' });
    expect(resourceLink('mcp://x', 'X', { title: 'Title X', description: 'Desc' }).title).toBe('Title X');
  });

  it('pushes server notifications over GET /_mcp SSE stream and enforces Bearer auth', async () => {
    const app = express();
    app.use(express.json());
    const server = new McpServer();
    const authMiddleware = createMcpAuthMiddleware({ token: 'super-secret-mcp-token' });

    transport = mountStreamableHttpTransport({ app, server, path: '/_mcp', authMiddleware });

    // Unauthenticated rejected
    const unauth = await request(app).post('/_mcp').send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(unauth.status).toBe(401);

    // Start real HTTP server to test live SSE push on GET /_mcp
    httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;

    const received = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: '/_mcp',
          headers: {
            Accept: 'text/event-stream',
            Authorization: 'Bearer super-secret-mcp-token',
          },
        },
        (res) => {
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            if (buf.includes('notifications/message')) {
              req.destroy();
              resolve(buf);
            }
          });
          // Trigger log push once SSE connection is established
          setTimeout(() => {
            server.log('warning', 'high memory', 'monitor');
          }, 30);
        }
      );
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });

    expect(received).toContain('event: message');
    expect(received).toContain('notifications/message');
    expect(received).toContain('high memory');
  });

  it('supports MCP 2026-07-28 stateless server/discover, Mcp-Method header, and direct tool calls without initialize', async () => {
    const app = express();
    app.use(express.json());
    const server = new McpServer({ name: 'stateless-2026', title: 'Stateless MCP', discoveryTtlMs: 60000 });
    server.registerTool({
      name: 'sum',
      title: 'Sum',
      description: 'Add two numbers',
      handler: async ({ a, b }) => ({ structuredContent: { total: a + b } }),
    });

    transport = mountStreamableHttpTransport({ app, server, path: '/_mcp' });

    // 1. Stateless server/discover without prior initialize or Mcp-Session-Id
    const discRes = await request(app)
      .post('/_mcp')
      .set('MCP-Protocol-Version', '2026-07-28')
      .set('Mcp-Method', 'server/discover')
      .send({ jsonrpc: '2.0', id: 1, params: {} });

    expect(discRes.status).toBe(200);
    expect(discRes.body.result.protocolVersion).toBe('2026-07-28');
    expect(discRes.body.result.ttlMs).toBe(60000);
    expect(discRes.body.result.serverInfo.title).toBe('Stateless MCP');
    expect(discRes.body.result.supportedProtocolVersions).toContain('2026-07-28');
    expect(discRes.body.result.supportedProtocolVersions).toContain('2025-11-25');
    expect(discRes.body.result.supportedProtocolVersions).toContain('2025-06-18');

    // 2. Direct stateless tools/call without initialize or session header
    const callRes = await request(app)
      .post('/_mcp')
      .set('MCP-Protocol-Version', '2026-07-28')
      .set('Mcp-Method', 'tools/call')
      .send({ jsonrpc: '2.0', id: 2, params: { name: 'sum', arguments: { a: 7, b: 5 } } });

    expect(callRes.status).toBe(200);
    expect(callRes.body.result.structuredContent).toEqual({ total: 12 });
  });

  it('mounts both Streamable HTTP and legacy SSE via mcpPlugin', async () => {
    const app = express();
    app.use(express.json());
    const plugin = mcpPlugin({ path: '/_mcp', discovery: false, system: false });
    const ctx = { app, db: null, routes: [], options: {} };
    plugin.register(ctx);
    plugin.onRoutesReady(ctx);

    const res = await request(app)
      .post('/_mcp')
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    expect(res.status).toBe(200);
    expect(res.headers['mcp-session-id']).toBeTruthy();
    expect(res.body.result.protocolVersion).toBe('2025-11-25');

    plugin.dispose();
  });

  it('handles trailing slash path, batch initialize, invalid body 400, internal error 500, and session SSE teardown on DELETE', async () => {
    const app = express();
    app.use(express.json());
    const server = new McpServer();
    transport = mountStreamableHttpTransport({ app, server, path: '/_mcp///' });

    // Batch initialize creates session
    const batchInit = await request(app)
      .post('/_mcp')
      .send([
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
      ]);
    expect(batchInit.status).toBe(200);
    expect(Array.isArray(batchInit.body)).toBe(true);
    const sid = batchInit.headers['mcp-session-id'];
    expect(sid).toBeTruthy();

    // Missing/invalid body -> 400
    const badBody = await request(app).post('/_mcp').set('Content-Type', 'text/plain').send('not-json');
    expect(badBody.status).toBe(400);

    // Open SSE stream tied to session, then DELETE session to close it
    httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;

    const streamClosed = new Promise((resolve) => {
      http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: '/_mcp',
          headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sid },
        },
        (res) => {
          res.on('end', () => resolve(true));
          res.resume();
          // Terminate session via DELETE while SSE client is connected
          request(app).delete('/_mcp').set('Mcp-Session-Id', sid).then(() => {});
        }
      );
    });
    expect(await streamClosed).toBe(true);

    // Internal error from handleMessage -> 500
    const origHandle = server.handleMessage.bind(server);
    server.handleMessage = async () => { throw new Error('unexpected boom'); };
    const err500 = await request(app).post('/_mcp').send({ jsonrpc: '2.0', id: 9, method: 'ping' });
    expect(err500.status).toBe(500);
    server.handleMessage = origHandle;
  });
});
