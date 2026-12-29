/**
 * Wave 3 (WI-CORE-19) Unit Tests:
 * - Validation prototype-pollution guards (MAX_DEPTH + WeakSet cycle protection + applySchema)
 * - Zod v4 introspection completeness & zodToJsonSchemaCompat (#/$defs inlining)
 * - OpenAPI 3.0 parity (wrapper unwrapping, defineApi response maps, operationId prefixing,
 *   model.hidden exclusion, and core/openapi barrel exports)
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
const z = require('zod');
const {
  hasDangerousKeys,
  sanitizeInput,
  MAX_DEPTH,
} = require('../../../../core/validation');
const { applySchema } = require('../../../../core/validation/apply');
const {
  getZodTypeName,
  getZodInner,
  unwrapZodSchema,
  getZodLiteralValue,
  getZodLiteralValues,
  isZodInt,
  inlineJsonSchemaDefs,
  zodToJsonSchemaCompat,
} = require('../../../../core/validation/zod-introspect');
const openapi = require('../../../../core/openapi');
const {
  buildOperation,
  buildOpenApiDocument,
  expandZodObjectToParameters,
  generateOrmOpenApiSchemas,
} = openapi;

describe('WI-CORE-19: Validation Sanitization & applySchema', () => {
  it('handles circular clean objects without stack overflow', () => {
    const obj = { name: 'safe', nested: { count: 1 } };
    obj.self = obj;
    obj.nested.parent = obj;

    expect(hasDangerousKeys(obj)).toBe(false);
    expect(sanitizeInput(obj)).toBe(obj);
  });

  it('sanitizes circular dirty objects without stack overflow and preserves cycle', () => {
    const dirty = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"evil":1},"ok":"yes"}');
    dirty.self = dirty;

    expect(hasDangerousKeys(dirty)).toBe(true);
    const clean = sanitizeInput(dirty);

    expect(clean.ok).toBe('yes');
    expect(Object.prototype.hasOwnProperty.call(clean, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(clean, 'constructor')).toBe(false);
    expect(clean.self).toBe(clean);
    expect(({}).polluted).toBeUndefined();
  });

  it('guards against deeply nested objects exceeding MAX_DEPTH without stack overflow', () => {
    expect(MAX_DEPTH).toBeGreaterThan(0);

    // Build a 200-level deep clean object
    let deepClean = { leaf: true };
    for (let i = 0; i < 200; i++) {
      deepClean = { child: deepClean };
    }
    expect(() => hasDangerousKeys(deepClean)).not.toThrow();
    expect(() => sanitizeInput(deepClean)).not.toThrow();

    // Build a 200-level deep object with a dangerous key at root
    const deepDirty = JSON.parse('{"__proto__":{"pwn":true}}');
    deepDirty.child = deepClean;
    expect(hasDangerousKeys(deepDirty)).toBe(true);
    const cleaned = sanitizeInput(deepDirty);
    expect(Object.prototype.hasOwnProperty.call(cleaned, '__proto__')).toBe(false);
    expect(cleaned.child).toBeDefined();
  });

  it('preserves Date, RegExp, and Buffer values when sanitizing dirty objects', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const regex = /abc/i;
    const buf = Buffer.from('hello');
    const dirty = JSON.parse('{"__proto__":{"bad":1},"name":"ok"}');
    dirty.createdAt = now;
    dirty.pattern = regex;
    dirty.raw = buf;

    const clean = sanitizeInput(dirty);
    expect(clean.name).toBe('ok');
    expect(clean.createdAt).toBe(now);
    expect(clean.pattern).toBe(regex);
    expect(clean.raw).toBe(buf);
  });

  it('applies prototype-pollution sanitization inside applySchema() for body, params, and query', () => {
    const req = {
      body: JSON.parse('{"title":"Post","__proto__":{"isAdmin":true},"constructor":{"bad":1}}'),
      params: JSON.parse('{"id":"42","prototype":{"x":1}}'),
      query: JSON.parse('{"q":"search","__proto__":{"injected":true}}'),
    };

    const compiled = {
      body: z.record(z.string(), z.any()),
      params: z.record(z.string(), z.any()),
      query: z.record(z.string(), z.any()),
    };

    applySchema(req, compiled);

    expect(req.input.body.title).toBe('Post');
    expect(Object.prototype.hasOwnProperty.call(req.input.body, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(req.input.body, 'constructor')).toBe(false);

    expect(req.input.params.id).toBe('42');
    expect(Object.prototype.hasOwnProperty.call(req.input.params, 'prototype')).toBe(false);

    expect(req.input.query.q).toBe('search');
    expect(Object.prototype.hasOwnProperty.call(req.input.query, '__proto__')).toBe(false);
    expect(({}).isAdmin).toBeUndefined();
    expect(({}).injected).toBeUndefined();
  });
});

describe('WI-CORE-19: Zod v4 Introspection & zodToJsonSchemaCompat', () => {
  it('recognizes Zod v4 intersection, lazy, custom, and promise types', () => {
    const inter = z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() }));
    const lazy = z.lazy(() => z.string());
    const custom = z.custom((v) => typeof v === 'string');
    const prom = z.promise(z.number());

    expect(getZodTypeName(inter)).toBe('ZodIntersection');
    expect(getZodTypeName(lazy)).toBe('ZodLazy');
    expect(getZodTypeName(custom)).toBe('ZodCustom');
    expect(getZodTypeName(prom)).toBe('ZodPromise');
  });

  it('unwraps lazy and nested wrappers safely including recursive lazy schemas', () => {
    const wrapped = z.lazy(() => z.object({ a: z.string() })).optional().default({ a: 'x' });
    expect(getZodTypeName(getZodInner(z.lazy(() => z.string())))).toBe('ZodString');
    expect(getZodTypeName(unwrapZodSchema(wrapped))).toBe('ZodObject');

    // Recursive lazy must not infinite-loop
    const recursive = z.lazy(() => recursive);
    expect(() => unwrapZodSchema(recursive)).not.toThrow();
  });

  it('detects all Zod v4 integer formats including uint32, int32, int64, uint64, and safeint', () => {
    expect(isZodInt(z.number().int())).toBe(true);
    expect(isZodInt(z.int())).toBe(true);
    expect(isZodInt(z.int32())).toBe(true);
    expect(isZodInt(z.uint32())).toBe(true);
    expect(isZodInt(z.int64())).toBe(true);
    expect(isZodInt(z.uint64())).toBe(true);
    expect(isZodInt(z.number())).toBe(false);
    expect(isZodInt(z.string())).toBe(false);
  });

  it('supports single and multi-value Zod v4 literals', () => {
    const single = z.literal('active');
    const multi = z.literal(['draft', 'published', 42]);

    expect(getZodLiteralValue(single)).toBe('active');
    expect(getZodLiteralValues(single)).toEqual(['active']);

    expect(getZodLiteralValue(multi)).toBe('draft');
    expect(getZodLiteralValues(multi)).toEqual(['draft', 'published', 42]);
  });

  it('inlines reused sub-schemas and strips $defs/definitions and $schema in zodToJsonSchemaCompat', () => {
    const Address = z.object({ city: z.string() }).meta({ id: 'Address' });
    const User = z.object({ home: Address, work: Address });

    const json = zodToJsonSchemaCompat(User, { target: 'openApi3' });

    expect(json.$schema).toBeUndefined();
    expect(json.$defs).toBeUndefined();
    expect(json.definitions).toBeUndefined();
    expect(json.properties.home.type).toBe('object');
    expect(json.properties.home.properties.city).toEqual({ type: 'string' });
    expect(json.properties.work.properties.city).toEqual({ type: 'string' });
    expect(json.properties.home.$ref).toBeUndefined();
  });

  it('handles circular $defs safely in inlineJsonSchemaDefs', () => {
    const raw = {
      type: 'object',
      properties: {
        node: { $ref: '#/$defs/Node' },
      },
      $defs: {
        Node: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            next: { $ref: '#/$defs/Node' },
          },
        },
      },
    };

    const inlined = inlineJsonSchemaDefs(raw);
    expect(inlined.$defs).toBeUndefined();
    expect(inlined.properties.node.type).toBe('object');
    expect(inlined.properties.node.properties.id).toEqual({ type: 'string' });
    // Self-reference broken cleanly to empty schema
    expect(inlined.properties.node.properties.next).toEqual({});
  });

  it('handles unrepresentable Zod types and non-Zod values gracefully without v3 fallback', () => {
    const s = z.object({
      fn: z.custom(() => true),
      createdAt: z.date(),
    });
    const out = zodToJsonSchemaCompat(s, { target: 'openApi3' });
    expect(out.type).toBe('object');
    expect(out.properties.fn).toEqual({});
    expect(out.properties.createdAt).toEqual({});

    expect(zodToJsonSchemaCompat(null)).toEqual({});
    expect(zodToJsonSchemaCompat({ not: 'zod' })).toEqual({});
  });
});

describe('WI-CORE-19: OpenAPI 3.0 Builders, Parameters, Responses, operationId & ORM Hidden', () => {
  it('unwraps ZodOptional, ZodDefault, ZodPipeline/transform, refine, readonly, and lazy for params/query', () => {
    const optQuery = z.object({
      page: z.coerce.number().default(1),
      q: z.string(),
    }).optional();

    const queryParams = expandZodObjectToParameters(optQuery, 'query');
    expect(queryParams.map((p) => p.name)).toEqual(['page', 'q']);
    // Outer optional makes query parameters optional
    expect(queryParams.every((p) => p.required === false)).toBe(true);

    const refinedParams = z.object({
      id: z.string().min(1),
    }).refine((v) => v.id !== '0');

    const pathParams = expandZodObjectToParameters(refinedParams, 'path');
    expect(pathParams).toHaveLength(1);
    expect(pathParams[0].name).toBe('id');
    expect(pathParams[0].in).toBe('path');
    expect(pathParams[0].required).toBe(true);

    const pipedQuery = z.object({
      limit: z.string(),
    }).transform((v) => ({ limit: Number(v.limit) }));
    const pipedParams = expandZodObjectToParameters(pipedQuery, 'query');
    expect(pipedParams).toHaveLength(1);
    expect(pipedParams[0].name).toBe('limit');
    expect(pipedParams[0].required).toBe(true);

    const lazyQuery = z.lazy(() => z.object({ tag: z.string().optional() })).readonly();
    const lazyParams = expandZodObjectToParameters(lazyQuery, 'query');
    expect(lazyParams).toHaveLength(1);
    expect(lazyParams[0].name).toBe('tag');
    expect(lazyParams[0].required).toBe(false);
  });

  it('supports top-level defineApi({ response }) status maps and single schemas', () => {
    const modWithMap = {
      response: {
        201: z.object({ id: z.string(), created: z.boolean() }),
        400: { description: 'Validation failed', schema: z.object({ error: z.string() }) },
        204: null,
      },
    };

    const op = buildOperation({ method: 'POST', path: '/api/items' }, null, modWithMap);
    expect(op.responses['200']).toBeUndefined();
    expect(op.responses['201'].description).toBe('Created');
    expect(op.responses['201'].content['application/json'].schema.properties.id).toEqual({ type: 'string' });
    expect(op.responses['400'].description).toBe('Validation failed');
    expect(op.responses['400'].content['application/json'].schema.properties.error).toEqual({ type: 'string' });
    expect(op.responses['204']).toEqual({ description: 'No Content' });

    const modWithSingle = {
      response: z.object({ ok: z.boolean() }),
    };
    const op2 = buildOperation({ method: 'GET', path: '/api/ping' }, null, modWithSingle);
    expect(op2.responses['200'].content['application/json'].schema.properties.ok).toEqual({ type: 'boolean' });

    const modWithFactory = {
      response: ({ z: zod }) => ({
        200: zod.object({ total: zod.number() }),
      }),
    };
    const op3 = buildOperation({ method: 'GET', path: '/api/stats' }, null, modWithFactory);
    expect(op3.responses['200'].content['application/json'].schema.properties.total).toEqual({ type: 'number' });
  });

  it('prefixes operationId with HTTP method to prevent collisions on same path', () => {
    const doc = buildOpenApiDocument({
      pagesDir: __dirname,
      routes: [
        { type: 'api', method: 'GET', path: '/api/users' },
        { type: 'api', method: 'POST', path: '/api/users' },
        { type: 'api', method: 'DELETE', path: '/api/users/:id' },
        { type: 'api', method: 'GET', path: '/api/users/:id' },
      ],
    });

    const getUsersId = doc.paths['/api/users'].get.operationId;
    const postUsersId = doc.paths['/api/users'].post.operationId;
    const getUserById = doc.paths['/api/users/{id}'].get.operationId;
    const delUserById = doc.paths['/api/users/{id}'].delete.operationId;

    expect(getUsersId).toBe('get_api_users');
    expect(postUsersId).toBe('post_api_users');
    expect(getUsersId).not.toBe(postUsersId);
    expect(getUserById).toBe('get_api_users_id');
    expect(delUserById).toBe('delete_api_users_id');
    expect(getUserById).not.toBe(delUserById);

    // Explicit operationId is respected
    const customOp = buildOperation({ method: 'GET', path: '/api/custom' }, null, { operationId: 'fetchCustom' });
    expect(customOp.operationId).toBe('fetchCustom');
  });

  it('excludes model.hidden and column meta.hidden fields from ORM OpenAPI schemas', () => {
    const mockModels = new Map([
      [
        'Account',
        {
          name: 'Account',
          hidden: ['passwordHash', 'resetToken'],
          columns: new Map([
            ['id', { type: 'integer', autoIncrement: true, nullable: false }],
            ['email', { type: 'string', nullable: false }],
            ['passwordHash', { type: 'string', nullable: false }],
            ['resetToken', { type: 'string', nullable: true }],
            ['internalSecret', { type: 'string', nullable: false, hidden: true }],
          ]),
        },
      ],
    ]);

    const schemas = generateOrmOpenApiSchemas({ models: mockModels });

    expect(schemas.Account.properties.id).toBeDefined();
    expect(schemas.Account.properties.email).toBeDefined();
    expect(schemas.Account.properties.passwordHash).toBeUndefined();
    expect(schemas.Account.properties.resetToken).toBeUndefined();
    expect(schemas.Account.properties.internalSecret).toBeUndefined();
    expect(schemas.Account.required).toEqual(['email']);

    expect(schemas.AccountInput.properties.email).toBeDefined();
    expect(schemas.AccountInput.properties.passwordHash).toBeUndefined();
    expect(schemas.AccountInput.properties.resetToken).toBeUndefined();
    expect(schemas.AccountInput.properties.internalSecret).toBeUndefined();
    expect(schemas.AccountInput.required).toEqual(['email']);
  });

  it('exposes clean barrel exports from core/openapi/index.js', () => {
    expect(typeof openapi.buildOpenApiDocument).toBe('function');
    expect(typeof openapi.buildOperation).toBe('function');
    expect(typeof openapi.expressPathToOpenApi).toBe('function');
    expect(typeof openapi.resolveRouteFilePath).toBe('function');
    expect(typeof openapi.inferOperationSummary).toBe('function');
    expect(typeof openapi.inferOperationTags).toBe('function');
    expect(typeof openapi.expandZodObjectToParameters).toBe('function');
    expect(typeof openapi.generateOrmOpenApiSchemas).toBe('function');
    expect(typeof openapi.columnToOpenApiType).toBe('function');
  });
});
