/**
 * MCP API Endpoint Provider (`defineApi({ mcp: true })`) Unit & Integration Tests
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createApp, defineApi, apiResult, NotFoundError, z } from '../../../index.js';
import { mcpPlugin } from '../../../plugins/mcp/index.js';
import { McpServer } from '../../../plugins/mcp/server.js';
import {
  createApiTools,
  apiRouteToToolName,
  annotationsForMethod,
} from '../../../plugins/mcp/providers/api.js';

describe('MCP API Endpoint Provider', () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  it('derives clean tool names and HTTP-method annotations', () => {
    expect(apiRouteToToolName('GET', '/api/posts/:slug')).toBe('api__get__posts__slug');
    expect(apiRouteToToolName('POST', '/api/v1/orders')).toBe('api__post__v1__orders');
    expect(apiRouteToToolName('DELETE', '/api/users/:id')).toBe('api__delete__users__id');

    expect(annotationsForMethod('GET')).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(annotationsForMethod('DELETE')).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(annotationsForMethod('PUT')).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(annotationsForMethod('POST')).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  });

  it('exposes only opted-in endpoints by default and respects custom metadata, schema, and outputSchema', async () => {
    const routes = [
      {
        type: 'api',
        method: 'GET',
        path: '/api/posts/:slug',
        apiDef: defineApi({
          mcp: {
            name: 'get_post_by_slug',
            title: 'Get Post by Slug',
            description: 'Fetch a single blog post by slug',
            outputSchema: {
              type: 'object',
              properties: { slug: { type: 'string' }, includeDrafts: { type: 'boolean' } },
            },
          },
          schema: ({ z: zod }) => ({
            params: zod.object({ slug: zod.string().min(1) }),
            query: zod.object({ includeDrafts: zod.boolean().optional() }),
          }),
          handler: async (req, res) => {
            return res.json({
              slug: req.input.params.slug,
              includeDrafts: Boolean(req.input.query.includeDrafts),
            });
          },
        }),
      },
      {
        type: 'api',
        method: 'POST',
        path: '/api/internal/secret',
        apiDef: defineApi({
          // no mcp flag -> NOT exposed by default
          handler: async (req, res) => res.json({ secret: true }),
        }),
      },
    ];

    const tools = createApiTools({ routes });
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('get_post_by_slug');
    expect(tools[0].title).toBe('Get Post by Slug');
    expect(tools[0].annotations.readOnlyHint).toBe(true);
    expect(tools[0].inputSchema.properties.slug).toBeDefined();
    expect(tools[0].inputSchema.properties.includeDrafts).toBeDefined();
    expect(tools[0].inputSchema.required).toContain('slug');

    const server = new McpServer();
    server.registerTools(tools);

    // Call with flat LLM arguments
    const callRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_post_by_slug',
        arguments: { slug: 'hello-world', includeDrafts: true },
      },
    });
    expect(callRes.result.isError).toBe(false);
    expect(callRes.result.structuredContent).toEqual({ slug: 'hello-world', includeDrafts: true });

    // Call with nested { params, query } arguments also works
    const nestedRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'get_post_by_slug',
        arguments: { params: { slug: 'nested-slug' }, query: { includeDrafts: false } },
      },
    });
    expect(nestedRes.result.structuredContent).toEqual({ slug: 'nested-slug', includeDrafts: false });
  });

  it('supports bulk all: true with include, exclude, readOnly, and explicit mcp: false opt-out', () => {
    const routes = [
      { type: 'api', method: 'GET', path: '/api/posts', apiDef: defineApi({ handler: async () => [] }) },
      { type: 'api', method: 'POST', path: '/api/posts', apiDef: defineApi({ handler: async () => ({ id: 1 }) }) },
      { type: 'api', method: 'GET', path: '/api/posts/hidden', apiDef: defineApi({ mcp: false, handler: async () => ({}) }) },
      { type: 'api', method: 'POST', path: '/api/auth/login', apiDef: defineApi({ handler: async () => ({}) }) },
    ];

    const allFiltered = createApiTools({
      routes,
      all: true,
      include: ['/api/posts*'],
      exclude: ['/api/auth/*'],
    });
    expect(allFiltered.map((t) => t.name)).toEqual(['api__get__posts', 'api__post__posts']);

    const readOnlyTools = createApiTools({
      routes,
      all: true,
      readOnly: true,
    });
    expect(readOnlyTools.map((t) => t.name)).toEqual(['api__get__posts']);
  });

  it('handles HTTP 4xx responses, thrown semantic errors, and apiResult envelopes cleanly', async () => {
    const routes = [
      {
        type: 'api',
        method: 'GET',
        path: '/api/items/:id',
        apiDef: defineApi({
          mcp: true,
          schema: { params: z.object({ id: z.string() }) },
          handler: async (req, res) => {
            if (req.input.params.id === 'missing') throw new NotFoundError('Item not found');
            if (req.input.params.id === 'denied') return res.status(403).json({ error: 'Forbidden' });
            return apiResult({ id: req.input.params.id, ok: true }, { invalidate: ['items'] });
          },
        }),
      },
    ];

    const server = new McpServer();
    server.registerTools(createApiTools({ routes }));

    // Success with apiResult envelope unwrapped
    const okRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'api__get__items__id', arguments: { id: '42' } },
    });
    expect(okRes.result.isError).toBe(false);
    expect(JSON.parse(okRes.result.content[0].text)).toEqual({ id: '42', ok: true });

    // Thrown NotFoundError -> isError: true
    const errRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'api__get__items__id', arguments: { id: 'missing' } },
    });
    expect(errRes.result.isError).toBe(true);
    expect(errRes.result.content[0].text).toContain('Item not found');

    // HTTP 403 response -> isError: true
    const deniedRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'api__get__items__id', arguments: { id: 'denied' } },
    });
    expect(deniedRes.result.isError).toBe(true);
    expect(deniedRes.result.content[0].text).toContain('HTTP 403');
  });

  it('covers synthetic response helpers (set, setHeader, getHeader, type, send, end, redirect, apiResult) and edge inputs', async () => {
    const routes = [
      {
        type: 'api',
        method: 'PUT',
        path: '/api/synth/:id',
        apiDef: defineApi({
          mcp: true,
          handler: async (req, res) => {
            res.set('X-A', '1').setHeader('X-B', '2').type('application/json');
            const got = res.getHeader('x-a') + res.getHeader('x-b');
            if (req.body.mode === 'redirect') return res.redirect(302, '/other');
            if (req.body.mode === 'redirectDefault') return res.redirect('/home');
            if (req.body.mode === 'send') return res.send(`sent:${got}`);
            if (req.body.mode === 'end') return res.end('ended');
            if (req.body.mode === 'apiResult') return res.apiResult({ got, id: req.params.id }, { invalidate: ['x'] });
            return { direct: true };
          },
        }),
      },
    ];

    const tools = createApiTools({ routes });
    const handler = tools[0].handler;
    expect(await handler({ id: '1', mode: 'redirect' })).toEqual({ redirected: true, location: '/other' });
    expect(await handler({ id: '1', mode: 'redirectDefault' })).toEqual({ redirected: true, location: '/home' });
    expect(await handler({ id: '1', mode: 'send' })).toBe('sent:12');
    expect(await handler({ id: '1', mode: 'end' })).toBe('ended');
    expect(await handler({ id: '1', mode: 'apiResult' })).toEqual({ got: '12', id: '1' });
    expect(await handler({ id: '1', mode: 'direct' })).toEqual({ direct: true });
    expect(createApiTools({ routes: [] })).toEqual([]);
  });

  it('covers body schema, nested body, auth/service helpers, array roles, icons, dedupe, and error paths', async () => {
    const mockRegistry = {
      call: async (name, input) => ({ service: name, input }),
    };

    const routes = [
      // Non-API route -> skipped
      { type: 'page', method: 'GET', path: '/about', apiDef: defineApi({ mcp: true, handler: async () => 'hi' }) },
      // Missing file -> skipped
      { type: 'api', method: 'GET', path: '/api/missing-file', file: '/nonexistent/path/x.js' },
      // Throwing schema function -> falls back gracefully
      {
        type: 'api',
        method: 'POST',
        path: '/api/orders',
        apiDef: defineApi({
          mcp: {
            annotations: { openWorldHint: true },
            icons: [{ src: 'https://example.com/o.png' }],
          },
          schema: ({ z: zod }) => ({
            body: zod.object({ sku: zod.string().min(1), qty: zod.number().int().positive() }),
          }),
          handler: async (req, res) => {
            const authInfo = { id: req.auth.id(), ok: req.auth.check(), user: req.auth.user() };
            if (req.input.body.sku === 'fail') {
              res.statusCode = 500;
              return res.send('order boom');
            }
            const svcRes = await req.service('orders.create', req.input.body);
            return res.status(201).json({ authInfo, svcRes, sentBefore: res.headersSent });
          },
        }),
      },
      // Duplicate route -> deduplicated
      {
        type: 'api',
        method: 'POST',
        path: '/api/orders',
        apiDef: defineApi({ mcp: true, handler: async () => ({ dup: true }) }),
      },
      // Route with no serviceRegistry & throwing schema fn
      {
        type: 'api',
        method: 'GET',
        path: '/api/no-svc',
        apiDef: defineApi({
          mcp: true,
          schema: () => { throw new Error('bad schema'); },
          handler: async (req) => req.service('missing.svc', {}),
        }),
      },
    ];

    const tools = createApiTools({ routes, serviceRegistry: mockRegistry, role: ['admin', 'ops'] });
    expect(tools).toHaveLength(2);
    expect(tools[0].annotations.openWorldHint).toBe(true);
    expect(tools[0].icons).toHaveLength(1);

    const ok = await tools[0].handler({ body: { sku: 'A1', qty: 2 } });
    expect(ok.svcRes).toEqual({ service: 'orders.create', input: { sku: 'A1', qty: 2 } });
    expect(ok.authInfo.ok).toBe(true);
    expect(ok.authInfo.id).toBe('mcp-agent');

    const errRes = await tools[0].handler({ sku: 'fail', qty: 1 });
    expect(errRes.isError).toBe(true);
    expect(errRes.content[0].text).toContain('HTTP 500: order boom');

    const noSvcTools = createApiTools({ routes: [routes[4]] });
    await expect(noSvcTools[0].handler({ extra: 'q' })).rejects.toThrow(/Services not configured/);
  });

  it('end-to-end: exposes a real file-based pages/api endpoint via createApp + mcpPlugin over Streamable HTTP', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'webspresso-mcp-api-'));
    tempDirs.push(tmpRoot);
    const pagesDir = path.join(tmpRoot, 'pages');
    const apiDir = path.join(pagesDir, 'api', 'greetings');
    fs.mkdirSync(apiDir, { recursive: true });

    const rootIndexPath = path.resolve(__dirname, '../../../index.js');
    fs.writeFileSync(
      path.join(apiDir, '[name].get.js'),
      `'use strict';
      const { defineApi } = require(${JSON.stringify(rootIndexPath)});
      module.exports = defineApi({
        mcp: { name: 'greet_user', title: 'Greet User', description: 'Return a friendly greeting' },
        schema: ({ z }) => ({
          params: z.object({ name: z.string().min(1) }),
          query: z.object({ excited: z.boolean().optional() }),
        }),
        handler: async (req, res) => {
          const suffix = req.input.query.excited ? '!!!' : '.';
          return res.json({ greeting: 'Hello, ' + req.input.params.name + suffix });
        },
      });`
    );

    // Non-MCP endpoint should NOT appear in tools/list
    fs.writeFileSync(
      path.join(apiDir, 'private.post.js'),
      `'use strict';
      const { defineApi } = require(${JSON.stringify(rootIndexPath)});
      module.exports = defineApi({
        handler: async (req, res) => res.json({ private: true }),
      });`
    );

    const { app } = createApp({
      rootDir: tmpRoot,
      pagesDir,
      viewsDir: false,
      logging: false,
      plugins: [mcpPlugin({ path: '/_mcp', discovery: false, system: false, services: false, orm: false })],
    });

    // 1. Standard HTTP route still works
    const httpRes = await request(app).get('/api/greetings/Ahmet');
    expect(httpRes.status).toBe(200);
    expect(httpRes.body).toEqual({ greeting: 'Hello, Ahmet.' });

    // 2. MCP Streamable HTTP tools/list exposes ONLY greet_user
    const listRes = await request(app)
      .post('/_mcp')
      .set('MCP-Protocol-Version', '2026-07-28')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

    expect(listRes.status).toBe(200);
    const toolNames = listRes.body.result.tools.map((t) => t.name);
    expect(toolNames).toContain('greet_user');
    expect(toolNames).not.toContain('api__post__greetings__private');

    // 3. MCP Streamable HTTP tools/call invokes the endpoint in-process
    const callRes = await request(app)
      .post('/_mcp')
      .set('MCP-Protocol-Version', '2026-07-28')
      .send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'greet_user', arguments: { name: 'Webspresso', excited: true } },
      });

    expect(callRes.status).toBe(200);
    expect(callRes.body.result.isError).toBe(false);
    expect(JSON.parse(callRes.body.result.content[0].text)).toEqual({
      greeting: 'Hello, Webspresso!!!',
    });
  });
});
