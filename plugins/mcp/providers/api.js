/**
 * Webspresso MCP API Endpoint Provider
 * Exposes `pages/api/**` endpoints as MCP Tools with automatic Zod -> JSON Schema conversion,
 * HTTP-method-derived MCP annotations, and zero-hop in-process execution.
 *
 * Opt-in per endpoint via `defineApi({ mcp: true | { name, title, description, annotations, outputSchema } })`,
 * or bulk-exposed via `mcpPlugin({ api: { all: true, include, exclude, readOnly } })`.
 *
 * @module plugins/mcp/providers/api
 */

const fs = require('fs');
const path = require('path');
const { resolveMiddlewares } = require('../../../src/routing/middleware-resolver');
const { z } = require('../../../core/validation');
const { convertZodToInputSchema, matchesPattern } = require('./services');
const { isApiResultEnvelope, apiResult } = require('../../../core/client/server-fragments');

const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Convert an HTTP method + route path into an MCP-safe tool name
 * e.g. ("GET", "/api/posts/:slug") -> "api__get__posts__slug"
 * @param {string} method
 * @param {string} routePath
 * @returns {string}
 */
function apiRouteToToolName(method, routePath) {
  const cleanMethod = String(method || 'GET').toLowerCase();
  const segments = String(routePath || '')
    .replace(/^\/api\/?/, '')
    .split('/')
    .filter(Boolean)
    .map((seg) => seg.replace(/^:/, '').replace(/[^a-zA-Z0-9_-]/g, '_'));
  const suffix = segments.length > 0 ? segments.join('__') : 'root';
  return `api__${cleanMethod}__${suffix}`;
}

/**
 * Derive default MCP tool annotations from an HTTP method
 * @param {string} method
 * @returns {{ readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean }}
 */
function annotationsForMethod(method) {
  const m = String(method || 'GET').toUpperCase();
  if (READ_ONLY_METHODS.has(m)) {
    return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  }
  if (m === 'DELETE') {
    return { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
  }
  if (m === 'PUT') {
    return { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  }
  return { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
}

/**
 * Compile route schema ({ params, query, body }) and build a unified flat MCP inputSchema
 * @param {Object|Function|null} rawSchema
 * @param {string} routePath
 * @returns {{ compiled: Object|null, inputSchema: Object, paramKeys: Set<string>, queryKeys: Set<string>, bodyKeys: Set<string> }}
 */
function buildApiInputSchema(rawSchema, routePath) {
  let compiled = rawSchema || null;
  if (typeof compiled === 'function') {
    try {
      compiled = compiled({ z });
    } catch (_) {
      compiled = null;
    }
  }

  const properties = {};
  const required = new Set();
  const paramKeys = new Set();
  const queryKeys = new Set();
  const bodyKeys = new Set();

  // Extract dynamic path param names from routePath (e.g. /api/posts/:slug)
  const routeParamNames = [];
  for (const seg of String(routePath || '').split('/')) {
    if (seg.startsWith(':')) {
      const name = seg.slice(1).replace(/\?$/, '');
      if (name) routeParamNames.push(name);
    }
  }

  const mergePart = (zodPart, targetKeySet) => {
    if (!zodPart) return;
    const jsonSchema = convertZodToInputSchema(zodPart);
    if (jsonSchema && jsonSchema.properties && typeof jsonSchema.properties === 'object') {
      for (const [k, v] of Object.entries(jsonSchema.properties)) {
        properties[k] = v;
        targetKeySet.add(k);
      }
      if (Array.isArray(jsonSchema.required)) {
        for (const r of jsonSchema.required) {
          required.add(r);
        }
      }
    }
  };

  if (compiled && typeof compiled === 'object') {
    mergePart(compiled.params, paramKeys);
    mergePart(compiled.query, queryKeys);
    mergePart(compiled.body, bodyKeys);
  }

  // Ensure path parameters from URL pattern are always present in inputSchema
  for (const pName of routeParamNames) {
    if (!properties[pName]) {
      properties[pName] = { type: 'string', description: `Route parameter "${pName}"` };
      required.add(pName);
    }
    paramKeys.add(pName);
  }

  const inputSchema = {
    type: 'object',
    properties,
    additionalProperties: Object.keys(properties).length === 0,
  };
  if (required.size > 0) {
    inputSchema.required = Array.from(required);
  }

  return { compiled, inputSchema, paramKeys, queryKeys, bodyKeys };
}

/**
 * Partition flat or nested MCP tool arguments into { params, query, body }
 */
function partitionApiArgs(args, method, { paramKeys, queryKeys, bodyKeys }) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  const params = {};
  const query = {};
  const body = {};

  // Support explicit nested { params, query, body } if caller provided them
  if (safeArgs.params && typeof safeArgs.params === 'object' && !paramKeys.has('params')) {
    Object.assign(params, safeArgs.params);
  }
  if (safeArgs.query && typeof safeArgs.query === 'object' && !queryKeys.has('query')) {
    Object.assign(query, safeArgs.query);
  }
  if (safeArgs.body && typeof safeArgs.body === 'object' && !bodyKeys.has('body')) {
    Object.assign(body, safeArgs.body);
  }

  const isRead = READ_ONLY_METHODS.has(String(method || 'GET').toUpperCase());

  for (const [key, value] of Object.entries(safeArgs)) {
    if (key === 'params' && !paramKeys.has('params') && value && typeof value === 'object') continue;
    if (key === 'query' && !queryKeys.has('query') && value && typeof value === 'object') continue;
    if (key === 'body' && !bodyKeys.has('body') && value && typeof value === 'object') continue;

    if (paramKeys.has(key)) {
      params[key] = value;
    } else if (queryKeys.has(key)) {
      query[key] = value;
    } else if (bodyKeys.has(key)) {
      body[key] = value;
    } else if (isRead) {
      query[key] = value;
    } else {
      body[key] = value;
    }
  }

  return { params, query, body };
}

/**
 * Create a lightweight in-process synthetic Express response object to capture handler output
 */
function createSyntheticResponse() {
  const headers = {};
  const state = {
    statusCode: 200,
    body: undefined,
    sent: false,
    headers,
  };

  const res = {
    locals: {},
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(code) {
      state.statusCode = code;
    },
    get headersSent() {
      return state.sent;
    },
    status(code) {
      state.statusCode = code;
      return res;
    },
    set(field, val) {
      headers[String(field).toLowerCase()] = val;
      return res;
    },
    setHeader(field, val) {
      headers[String(field).toLowerCase()] = val;
      return res;
    },
    getHeader(field) {
      return headers[String(field).toLowerCase()];
    },
    type(ct) {
      headers['content-type'] = ct;
      return res;
    },
    json(data) {
      state.body = data;
      state.sent = true;
      return res;
    },
    send(data) {
      state.body = data;
      state.sent = true;
      return res;
    },
    end(data) {
      if (data !== undefined) state.body = data;
      state.sent = true;
      return res;
    },
    redirect(statusOrUrl, maybeUrl) {
      if (typeof statusOrUrl === 'number') {
        state.statusCode = statusOrUrl;
        headers.location = maybeUrl;
      } else {
        state.statusCode = 302;
        headers.location = statusOrUrl;
      }
      state.body = { redirected: true, location: headers.location };
      state.sent = true;
      return res;
    },
    apiResult(data, meta) {
      state.body = apiResult(data, meta);
      state.sent = true;
      return res;
    },
  };

  return { res, state };
}

/**
 * Load an API route module from disk
 * @param {string} absFile
 * @returns {Object|null}
 */
function loadApiModule(absFile) {
  if (!absFile || !fs.existsSync(absFile)) return null;
  try {
    const mod = require(absFile);
    const def = mod && mod.default ? mod.default : mod;
    if (typeof def === 'function') {
      return { handler: def };
    }
    return def && typeof def === 'object' ? def : null;
  } catch (_) {
    return null;
  }
}

/**
 * Creates MCP Tools from Webspresso API routes (`pages/api/**`)
 *
 * @param {Object} options
 * @param {Array<Object>} [options.routes=[]] - Discovered route metadata list
 * @param {string} [options.pagesDir] - Base pages directory for resolving relative route files
 * @param {Object} [options.db] - Database instance
 * @param {Object} [options.serviceRegistry] - Service registry instance
 * @param {boolean} [options.all=false] - Expose all API endpoints (false = opt-in via `mcp: true`)
 * @param {Array<string>} [options.include] - Path prefix/glob patterns to include (e.g. ['/api/posts*'])
 * @param {Array<string>} [options.exclude] - Path prefix/glob patterns to exclude (e.g. ['/api/auth/*'])
 * @param {boolean} [options.readOnly=false] - Skip mutating HTTP methods (POST, PUT, PATCH, DELETE)
 * @param {string|string[]} [options.role='admin'] - Role assigned to synthetic MCP agent user
 * @returns {Array<Object>}
 */
function createApiTools(options = {}) {
  const {
    routes = [],
    pagesDir = null,
    db = null,
    serviceRegistry = null,
    all = false,
    include,
    exclude,
    readOnly = false,
    role = 'admin',
    middlewares = {},
  } = options;

  if (!Array.isArray(routes) || routes.length === 0) {
    return [];
  }

  const tools = [];
  const seenRoutes = new Set();

  for (const route of routes) {
    const routePath = route.path || route.pattern || route.route;
    const method = String(route.method || 'GET').toUpperCase();
    const isApi = route.type === 'api' || Boolean(route.isApi) || (routePath && routePath.startsWith('/api/'));

    if (!isApi || !routePath) continue;

    const dedupeKey = `${method} ${routePath}`;
    if (seenRoutes.has(dedupeKey)) continue;
    seenRoutes.add(dedupeKey);

    // Filter by readOnly
    if (readOnly && !READ_ONLY_METHODS.has(method)) continue;

    // Filter by include/exclude path patterns
    if (include && include.length > 0 && !matchesPattern(routePath, include)) continue;
    if (exclude && exclude.length > 0 && matchesPattern(routePath, exclude)) continue;

    // Resolve API module (either inline apiDef or loaded from file)
    let apiDef = route.apiDef || null;
    if (!apiDef) {
      const rawFile = route.filePath || route.file;
      if (!rawFile) continue;
      const absFile = path.isAbsolute(rawFile)
        ? rawFile
        : (pagesDir ? path.resolve(pagesDir, rawFile) : path.resolve(rawFile));
      apiDef = loadApiModule(absFile);
    }

    if (!apiDef || typeof apiDef.handler !== 'function') continue;

    // Opt-in check: explicit `mcp: false` always excludes; otherwise require `mcp` truthy unless `all: true`
    if (apiDef.mcp === false) continue;
    if (!all && !apiDef.mcp) continue;

    const mcpConfig = typeof apiDef.mcp === 'object' && apiDef.mcp !== null ? apiDef.mcp : {};
    const toolName = mcpConfig.name || apiRouteToToolName(method, routePath);
    const title = mcpConfig.title || `${method} ${routePath}`;
    const description =
      mcpConfig.description ||
      apiDef.description ||
      `Execute Webspresso API endpoint ${method} ${routePath}`;

    const baseAnnotations = annotationsForMethod(method);
    const annotations = mcpConfig.annotations
      ? { ...baseAnnotations, ...mcpConfig.annotations }
      : baseAnnotations;

    const schemaInfo = buildApiInputSchema(apiDef.schema, routePath);

    const toolDef = {
      name: toolName,
      title,
      description,
      inputSchema: schemaInfo.inputSchema,
      annotations,
      handler: async (args, callCtx = {}) => {
        const partitioned = partitionApiArgs(args, method, schemaInfo);
        const compiled = schemaInfo.compiled;

        // Validate against route Zod schemas if defined
        const validatedInput = {
          params: partitioned.params,
          query: partitioned.query,
          body: partitioned.body,
          headers: {},
        };

        if (compiled && typeof compiled === 'object') {
          if (compiled.params && typeof compiled.params.parse === 'function') {
            validatedInput.params = compiled.params.parse(partitioned.params);
          }
          if (compiled.query && typeof compiled.query.parse === 'function') {
            validatedInput.query = compiled.query.parse(partitioned.query);
          }
          if (compiled.body && typeof compiled.body.parse === 'function') {
            validatedInput.body = compiled.body.parse(partitioned.body);
          }
        }

        const effectiveDb = callCtx.db || db;
        const effectiveRegistry = callCtx.serviceRegistry || serviceRegistry;
        const callerUser = callCtx.req?.user || null;
        const mcpUser = callerUser || {
          id: 'mcp-agent',
          role: Array.isArray(role) ? role[0] : role,
          roles: Array.isArray(role) ? role : [role],
          isMcpAgent: true,
        };

        const { res, state } = createSyntheticResponse();
        const req = {
          method,
          path: routePath,
          url: routePath,
          originalUrl: routePath,
          headers: { accept: 'application/json', ...(callCtx.req?.headers || {}) },
          params: validatedInput.params,
          query: validatedInput.query,
          body: validatedInput.body,
          input: validatedInput,
          db: effectiveDb,
          user: mcpUser,
          auth: callCtx.req?.auth || {
            user: () => mcpUser,
            check: () => Boolean(mcpUser),
            id: () => mcpUser?.id,
          },
          service: (name, input, opts) => {
            if (!effectiveRegistry) {
              throw new Error(`Services not configured. Cannot call service '${name}'.`);
            }
            return effectiveRegistry.call(name, input, { req, res, db: effectiveDb, user: mcpUser }, opts);
          },
        };

        // Resolve & execute route middlewares (including named & tuple middlewares) before invoking handler
        const rawMiddlewares = Array.isArray(apiDef.middleware)
          ? apiDef.middleware
          : (apiDef.middleware ? [apiDef.middleware] : []);
        const mwRegistry = { ...(middlewares || {}), ...(callCtx.middlewares || {}) };
        for (const item of rawMiddlewares) {
          if (typeof item === 'string') {
            const mwName = item.split(':')[0].trim();
            if (!Object.prototype.hasOwnProperty.call(mwRegistry, mwName)) {
              throw new Error(`MCP API tool '${toolName}': middleware '${item}' is not registered`);
            }
          } else if (Array.isArray(item) && typeof item[0] === 'string') {
            const mwName = item[0].trim();
            if (!Object.prototype.hasOwnProperty.call(mwRegistry, mwName)) {
              throw new Error(`MCP API tool '${toolName}': middleware '${mwName}' is not registered`);
            }
          }
        }
        const routeMiddlewares = resolveMiddlewares(rawMiddlewares, mwRegistry);
        for (const mw of routeMiddlewares) {
          if (typeof mw === 'function') {
            await new Promise((resolve, reject) => {
              let settled = false;
              const next = (err) => {
                if (settled) return;
                settled = true;
                if (err) reject(err);
                else resolve();
              };
              try {
                const ret = mw(req, res, next);
                if (ret && typeof ret.then === 'function') {
                  ret.then(() => {
                    if (!settled && state.sent) {
                      settled = true;
                      resolve();
                    }
                  }, (err) => {
                    if (!settled) {
                      settled = true;
                      reject(err);
                    }
                  });
                } else if (!settled && state.sent) {
                  settled = true;
                  resolve();
                }
              } catch (err) {
                if (!settled) {
                  settled = true;
                  reject(err);
                }
              }
            });
            if (state.sent) break;
          }
        }

        const handlerCtx = {
          req,
          res,
          db: effectiveDb,
          params: req.params,
          query: req.query,
          body: req.body,
          input: req.input,
          user: req.user,
          auth: req.auth,
          service: req.service,
          apiResult,
          result: apiResult,
          log: callCtx.log || (() => false),
        };

        const returned = state.sent ? undefined : await apiDef.handler(req, res, handlerCtx);
        let payload = state.sent ? state.body : returned;

        // Unwrap apiResult envelope cleanly if returned directly
        if (isApiResultEnvelope(payload)) {
          payload = payload.data;
        }

        if (state.statusCode >= 400) {
          const errText = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
          return {
            content: [{ type: 'text', text: `HTTP ${state.statusCode}: ${errText}` }],
            isError: true,
          };
        }

        if (mcpConfig.outputSchema && payload && typeof payload === 'object') {
          return {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        }

        return payload;
      },
    };

    if (mcpConfig.outputSchema) toolDef.outputSchema = mcpConfig.outputSchema;
    if (Array.isArray(mcpConfig.icons)) toolDef.icons = mcpConfig.icons;

    tools.push(toolDef);
  }

  return tools;
}

module.exports = {
  createApiTools,
  apiRouteToToolName,
  annotationsForMethod,
  buildApiInputSchema,
};
