'use strict';

/**
 * Build OpenAPI 3 document from file-router API route metadata + Zod schemas
 * @module core/openapi/build-from-api-routes
 */

const fs = require('fs');
const path = require('path');
const {
  zodToJsonSchemaCompat,
  getZodTypeName,
  getZodInner,
  getZodObjectShape,
  isZodSchema,
} = require('../validation/zod-introspect');
const { compileSchema } = require('../compileSchema');
const { generateOrmOpenApiSchemas } = require('./orm-components');

const OPENAPI_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

const UNWRAPPABLE_PARAM_TYPES = new Set([
  'ZodOptional',
  'ZodDefault',
  'ZodNullable',
  'ZodEffects',
  'ZodPipeline',
  'ZodReadonly',
  'ZodCatch',
  'ZodNonOptional',
  'ZodLazy',
]);

const STATUS_DESCRIPTIONS = Object.freeze({
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
});

let _z = null;
function getZ() {
  if (!_z) {
    _z = require('../validation').z;
  }
  return _z;
}

/**
 * Express route pattern → OpenAPI path (e.g. /users/:id → /users/{id})
 * @param {string} expressPath
 * @returns {string}
 */
function expressPathToOpenApi(expressPath) {
  if (!expressPath) return '';
  return String(expressPath)
    .replace(/:([A-Za-z0-9_]+)/g, '{$1}')
    .replace(/\[([A-Za-z0-9_]+)\]/g, '{$1}')
    .replace(/\*/g, '{wildcard}');
}

/**
 * Resolves the physical file path of an API route descriptor
 * @param {Object} route
 * @param {string} [pagesDir]
 * @returns {string|null}
 */
function resolveRouteFilePath(route, pagesDir) {
  const rawFile = route.file || route.source;
  if (!rawFile) return null;

  if (path.isAbsolute(rawFile) && fs.existsSync(rawFile)) {
    return rawFile;
  }

  const fromCwd = path.resolve(process.cwd(), rawFile);
  if (fs.existsSync(fromCwd)) {
    return fromCwd;
  }

  if (pagesDir) {
    const fromPages = path.join(path.resolve(pagesDir), rawFile);
    if (fs.existsSync(fromPages)) {
      return fromPages;
    }
  }

  return null;
}

/**
 * Infers an expressive operation summary from HTTP method and path
 * @param {string} method
 * @param {string} routePath
 * @returns {string}
 */
function inferOperationSummary(method, routePath) {
  const clean = String(routePath || '').replace(/^\/api\/?/, '').replace(/\/$/, '');
  const segments = clean.split('/').filter(Boolean);
  const lastSeg = segments[segments.length - 1] || 'root';
  const isParam = lastSeg.startsWith(':') || (lastSeg.startsWith('{') && lastSeg.endsWith('}')) || (lastSeg.startsWith('[') && lastSeg.endsWith(']'));
  const resource = isParam && segments.length > 1 ? segments[segments.length - 2] : lastSeg;
  const m = String(method || 'GET').toUpperCase();

  if (m === 'GET') {
    return isParam ? `Get ${resource} by ID` : `List ${resource}`;
  }
  if (m === 'POST') return `Create ${resource}`;
  if (m === 'PUT' || m === 'PATCH') return `Update ${resource}`;
  if (m === 'DELETE') return `Delete ${resource}`;
  return `${m} /api/${clean}`;
}

/**
 * Infers tag category from route path segments
 * @param {string} routePath
 * @param {string[]} [explicitTags]
 * @returns {string[]}
 */
function inferOperationTags(routePath, explicitTags) {
  if (Array.isArray(explicitTags) && explicitTags.length > 0) return explicitTags;
  const clean = String(routePath || '').replace(/^\/api\/?/, '').replace(/\/$/, '');
  const firstSeg = clean.split('/').filter(Boolean)[0];
  if (firstSeg && !firstSeg.startsWith(':') && !firstSeg.startsWith('{') && !firstSeg.startsWith('[')) {
    return [firstSeg];
  }
  return ['api'];
}

/**
 * Unwraps Zod wrappers (optional, default, nullable, pipe/effects, readonly, catch, lazy)
 * to reach an inner ZodObject schema, tracking whether any outer wrapper makes it optional.
 * @param {import('zod').ZodTypeAny} schema
 * @returns {{ objectSchema: object|null, outerOptional: boolean }}
 */
function unwrapToZodObject(schema) {
  let current = schema;
  let outerOptional = false;
  const seen = new WeakSet();

  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const typeName = getZodTypeName(current);
    if (typeName === 'ZodObject') {
      return { objectSchema: current, outerOptional };
    }
    if (!UNWRAPPABLE_PARAM_TYPES.has(typeName)) {
      return { objectSchema: null, outerOptional };
    }
    if (
      typeName === 'ZodOptional' ||
      typeName === 'ZodDefault' ||
      typeName === 'ZodNullable' ||
      typeName === 'ZodCatch'
    ) {
      outerOptional = true;
    }
    const inner = getZodInner(current);
    if (!inner) {
      return { objectSchema: null, outerOptional };
    }
    current = inner;
  }

  return { objectSchema: null, outerOptional };
}

/**
 * @param {import('zod').ZodTypeAny} zodObj
 * @param {'path' | 'query'} where
 * @returns {object[]}
 */
function expandZodObjectToParameters(zodObj, where) {
  const { objectSchema, outerOptional } = unwrapToZodObject(zodObj);
  if (!objectSchema) return [];
  const shape = getZodObjectShape(objectSchema);
  return Object.entries(shape).map(([name, zType]) => {
    const fieldOptional = typeof zType?.isOptional === 'function' ? zType.isOptional() : false;
    return {
      name,
      in: where,
      required: where === 'path' ? true : (!outerOptional && !fieldOptional),
      schema: zodToJsonSchemaCompat(zType, { target: 'openApi3', $refStrategy: 'none' }),
    };
  });
}

/**
 * Converts a single Zod schema or status-code response map into OpenAPI 3 responses.
 * @param {*} responseSpec
 * @returns {Record<string, object>|null}
 */
function normalizeResponseSpec(responseSpec) {
  if (!responseSpec) return null;

  let resolved = responseSpec;
  if (typeof resolved === 'function') {
    try {
      resolved = resolved({ z: getZ() });
    } catch {
      return null;
    }
  }
  if (!resolved || typeof resolved !== 'object') return null;

  // Single Zod schema → 200 OK
  if (isZodSchema(resolved)) {
    return {
      200: {
        description: 'OK',
        content: {
          'application/json': {
            schema: zodToJsonSchemaCompat(resolved, { target: 'openApi3', $refStrategy: 'none' }),
          },
        },
      },
    };
  }

  // Status-code map: { 200: schema, 201: schema, 204: null, 404: { description, schema } }
  const entries = Object.entries(resolved).filter(([k]) => /^(?:[1-5]\d\d|default)$/.test(String(k)));
  if (entries.length === 0) return null;

  const responses = {};
  for (const [statusKey, entry] of entries) {
    const code = String(statusKey);
    const defaultDesc = STATUS_DESCRIPTIONS[code] || 'Response';

    if (isZodSchema(entry)) {
      responses[code] = {
        description: defaultDesc,
        content: {
          'application/json': {
            schema: zodToJsonSchemaCompat(entry, { target: 'openApi3', $refStrategy: 'none' }),
          },
        },
      };
    } else if (entry && typeof entry === 'object') {
      if (entry.content && typeof entry.content === 'object') {
        responses[code] = {
          description: entry.description || defaultDesc,
          content: entry.content,
        };
      } else if (isZodSchema(entry.schema)) {
        responses[code] = {
          description: entry.description || defaultDesc,
          content: {
            [entry.contentType || 'application/json']: {
              schema: zodToJsonSchemaCompat(entry.schema, { target: 'openApi3', $refStrategy: 'none' }),
            },
          },
        };
      } else {
        responses[code] = {
          description: entry.description || defaultDesc,
        };
      }
    } else {
      responses[code] = {
        description: defaultDesc,
      };
    }
  }

  return responses;
}

/**
 * @param {object} route - { type, method, pattern, path, file }
 * @param {object|null} compiled - compileSchema result
 * @param {object|null} [mod] - Raw route module
 * @returns {object} OpenAPI Operation Object
 */
function buildOperation(route, compiled, mod = null) {
  const filePath = route.file || route.source || '';
  const method = (route.method || 'GET').toLowerCase();
  const routePath = route.path || route.pattern || filePath;

  let summary = (mod && (mod.summary || mod.openapi?.summary)) || route.summary;
  if (!summary) {
    if (filePath) {
      summary = `${method.toUpperCase()} ${filePath}`;
    } else {
      summary = inferOperationSummary(method, routePath);
    }
  }

  const tags = inferOperationTags(routePath, (mod && (mod.tags || mod.openapi?.tags)) || route.tags);

  const rawOpId = String(filePath || routePath)
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  const explicitOpId = (mod && (mod.operationId || mod.openapi?.operationId)) || route.operationId;
  const operationId = explicitOpId || (rawOpId ? `${method}_${rawOpId}` : method);

  const compiledResponses = normalizeResponseSpec(compiled?.response);
  const modResponses = normalizeResponseSpec(mod?.response);
  let responses;
  if (compiledResponses || modResponses) {
    responses = {
      ...(compiledResponses || {}),
      ...(modResponses || {}),
    };
  } else {
    responses = {
      200: {
        description: 'OK',
      },
    };
  }

  const op = {
    tags,
    summary,
    operationId,
    responses,
  };

  if (mod && mod.description) {
    op.description = mod.description;
  }

  // Auth / Security detection
  const middlewares = Array.isArray(route.middleware)
    ? route.middleware
    : (Array.isArray(mod?.middleware) ? mod.middleware : []);
  const security = [];
  if (middlewares.includes('jwt') || middlewares.includes('bearer')) {
    security.push({ bearerAuth: [] });
  }
  if (middlewares.includes('auth') || middlewares.includes('session')) {
    security.push({ sessionAuth: [] });
  }
  if (security.length > 0) {
    op.security = security;
  }

  const parameters = [
    ...expandZodObjectToParameters(compiled?.params, 'path'),
    ...expandZodObjectToParameters(compiled?.query, 'query'),
  ];

  if (parameters.length) {
    op.parameters = parameters;
  }

  if (compiled?.body) {
    op.requestBody = {
      content: {
        'application/json': {
          schema: zodToJsonSchemaCompat(compiled.body, { target: 'openApi3', $refStrategy: 'none' }),
        },
      },
    };
  }

  return op;
}

/**
 * Builds an OpenAPI 3.0 document from application routes and ORM components
 * @param {object} opts
 * @param {object[]} opts.routes - Route metadata array
 * @param {string} opts.pagesDir - Pages directory path
 * @param {boolean} [opts.includeOrmSchemas=false]
 * @param {string[]} [opts.ormExclude=[]]
 * @param {object} [opts.info]
 * @param {object[]} [opts.servers]
 * @returns {object} OpenAPI 3.0.x document
 */
function buildOpenApiDocument(opts = {}) {
  const {
    routes = [],
    pagesDir,
    includeOrmSchemas = false,
    ormExclude = [],
    info = {},
    servers = [{ url: '/' }],
    logger = console,
  } = opts;

  if (!pagesDir) {
    throw new Error('buildOpenApiDocument: pagesDir is required');
  }

  const paths = Object.create(null);
  const apiRoutes = routes.filter((r) => r.type === 'api' || (r.path && r.path.startsWith('/api')));

  for (const route of apiRoutes) {
    const fullPath = resolveRouteFilePath(route, pagesDir);

    if (route.file && !fullPath) {
      continue;
    }

    let mod = null;
    let compiled = null;

    if (fullPath) {
      try {
        mod = require(fullPath);
      } catch (err) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`[webspresso openapi] Failed to load API route "${fullPath}": ${err.message}`);
        }
        mod = null;
      }

      if (mod) {
        try {
          compiled = compileSchema(fullPath, mod);
        } catch (err) {
          if (logger && typeof logger.warn === 'function') {
            logger.warn(`[webspresso openapi] Failed to compile schema for "${fullPath}": ${err.message}`);
          }
          compiled = null;
        }
      }
    }

    const routePattern = route.path || route.pattern || '';
    if (!routePattern) continue;

    const openApiPath = expressPathToOpenApi(routePattern);
    const method = (route.method || 'GET').toLowerCase();

    if (!OPENAPI_METHODS.has(method)) {
      continue;
    }

    if (!paths[openApiPath]) {
      paths[openApiPath] = Object.create(null);
    }

    paths[openApiPath][method] = buildOperation(route, compiled, mod);
  }

  const doc = {
    openapi: '3.0.3',
    info: {
      title: info.title || 'API',
      version: info.version || '1.0.0',
      ...(info.description ? { description: info.description } : {}),
    },
    servers,
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Stateless JWT Bearer token authentication',
        },
        sessionAuth: {
          type: 'apiKey',
          in: 'cookie',
          name: 'connect.sid',
          description: 'Session cookie authentication',
        },
      },
      schemas: includeOrmSchemas ? generateOrmOpenApiSchemas({ exclude: ormExclude }) : {},
    },
  };

  return doc;
}

module.exports = {
  expressPathToOpenApi,
  resolveRouteFilePath,
  inferOperationSummary,
  inferOperationTags,
  expandZodObjectToParameters,
  buildOperation,
  buildOpenApiDocument,
};
