/**
 * Webspresso Model Context Protocol (MCP) Plugin
 * Connects Webspresso applications to AI agents, IDEs, and LLM tools.
 * @module plugins/mcp
 */

const { McpServer, audio, resourceLink } = require('./server');
const { createServiceTools } = require('./providers/services');
const { createOrmTools, createOrmResources } = require('./providers/orm');
const { createSystemResources } = require('./providers/system');
const { createApiTools } = require('./providers/api');
const { createBuiltinPrompts } = require('./prompts');
const { createMcpAuthMiddleware } = require('./auth');
const { mountSseTransport } = require('./transports/sse');
const { mountStreamableHttpTransport } = require('./transports/streamable-http');
const { startStdioTransport, redirectConsoleToStderr, restoreConsole } = require('./transports/stdio');
const { discoverMcpDirectory } = require('./discovery');

const { getServiceRegistry, hasServiceRegistry } = require('../../src/app-context');

/**
 * MCP Plugin Factory
 * @param {Object} [options={}]
 * @param {string} [options.path='/_mcp'] - Route path for HTTP & SSE endpoints
 * @param {boolean} [options.enabled=true] - Whether the plugin is active
 * @param {Object} [options.auth] - Authentication options { token, localhostOnly, verify }
 * @param {Object|boolean} [options.services] - Services auto-bridge config
 * @param {Object|boolean} [options.orm] - ORM auto-bridge config
 * @param {Object|boolean} [options.system] - System resources config
 * @param {Array<Object>} [options.tools] - Additional custom tools
 * @param {Array<Object>} [options.resources] - Additional custom resources
 * @param {Array<Object>} [options.prompts] - Additional custom prompts
 * @param {boolean} [options.discovery=true] - Auto-discover mcp/ folder
 * @param {string} [options.name='webspresso-mcp'] - Server name
 * @param {string} [options.version='1.0.0'] - Server version
 * @param {string} [options.instructions] - Instructions for the LLM
 * @returns {Object} Webspresso plugin definition
 */
function mcpPlugin(options = {}) {
  const {
    path = '/_mcp',
    enabled = true,
    auth = {},
    services: servicesOption = true,
    orm: ormOption = true,
    api: apiOption = true,
    system: systemOption = true,
    tools: extraTools = [],
    resources: extraResources = [],
    prompts: extraPrompts = [],
    discovery = true,
    name = 'webspresso-mcp',
    version = '1.0.0',
    instructions,
  } = options;

  let serverInstance = null;
  let sseTransport = null;
  let streamableTransport = null;

  const closeAllTransports = () => {
    if (sseTransport && typeof sseTransport.close === 'function') {
      sseTransport.close();
    }
    if (streamableTransport && typeof streamableTransport.close === 'function') {
      streamableTransport.close();
    }
  };

  return {
    name: 'mcp',
    version: '1.0.0',
    dependencies: [],

    api: {
      getServer: () => serverInstance,
      registerTool: (tool) => serverInstance && serverInstance.registerTool(tool),
      registerResource: (res) => serverInstance && serverInstance.registerResource(res),
      registerPrompt: (prompt) => serverInstance && serverInstance.registerPrompt(prompt),
      closeTransport: closeAllTransports,
    },

    dispose() {
      closeAllTransports();
    },

    shutdown() {
      closeAllTransports();
    },

    register(ctx) {
      if (!enabled) return;

      serverInstance = new McpServer({
        name,
        version,
        instructions,
        context: {
          app: ctx.app,
        },
      });

      // Register initial custom tools, resources, prompts
      if (Array.isArray(extraTools)) {
        serverInstance.registerTools(extraTools);
      }
      if (Array.isArray(extraResources)) {
        for (const res of extraResources) {
          if (res.uriTemplate) {
            serverInstance.registerResourceTemplate(res);
          } else {
            serverInstance.registerResource(res);
          }
        }
      }
      if (Array.isArray(extraPrompts)) {
        for (const prompt of extraPrompts) {
          serverInstance.registerPrompt(prompt);
        }
      }

      // Register built-in prompts
      const builtinPrompts = createBuiltinPrompts();
      for (const p of builtinPrompts) {
        serverInstance.registerPrompt(p);
      }

      // Expose to ctx
      ctx.mcp = {
        server: serverInstance,
        registerTool: (t) => serverInstance.registerTool(t),
        registerResource: (r) => serverInstance.registerResource(r),
        registerPrompt: (p) => serverInstance.registerPrompt(p),
      };
    },

    onRoutesReady(ctx) {
      if (!enabled || !serverInstance) return;

      const { app, db, routes } = ctx;
      serverInstance.context.db = db;

      // 1. Resolve ServiceRegistry
      let registry = null;
      if (ctx.options?.serviceRegistry) {
        registry = ctx.options.serviceRegistry;
      } else if (hasServiceRegistry()) {
        registry = getServiceRegistry();
      }
      serverInstance.context.serviceRegistry = registry;

      // 2. Auto-bridge Services to MCP Tools
      if (servicesOption && registry) {
        const sOpts = typeof servicesOption === 'object' ? servicesOption : {};
        const serviceTools = createServiceTools({
          registry,
          include: sOpts.include,
          exclude: sOpts.exclude,
          readOnly: Boolean(sOpts.readOnly),
          role: sOpts.role || 'admin',
        });
        serverInstance.registerTools(serviceTools);
      }

      // 3. Auto-bridge ORM Models to MCP Tools and Resources
      if (ormOption && db) {
        const oOpts = typeof ormOption === 'object' ? ormOption : {};
        const ormTools = createOrmTools({
          db,
          readOnly: Boolean(oOpts.readOnly),
          models: oOpts.models,
        });
        serverInstance.registerTools(ormTools);

        const { resources, templates } = createOrmResources({ db, models: oOpts.models });
        for (const r of resources) {
          serverInstance.registerResource(r);
        }
        for (const t of templates) {
          serverInstance.registerResourceTemplate(t);
        }
      }

      // 3.5. Auto-bridge API Endpoints (`pages/api/**`) opted-in via `defineApi({ mcp: true })` (or `api: { all: true }`)
      if (apiOption && Array.isArray(routes) && routes.length > 0) {
        const aOpts = typeof apiOption === 'object' ? apiOption : {};
        const apiTools = createApiTools({
          routes,
          pagesDir: ctx.pagesDir || ctx.options?.pagesDir || null,
          db,
          serviceRegistry: registry,
          middlewares: ctx.middlewares || {},
          all: Boolean(aOpts.all),
          include: aOpts.include,
          exclude: aOpts.exclude,
          readOnly: Boolean(aOpts.readOnly),
          role: aOpts.role || 'admin',
        });
        serverInstance.registerTools(apiTools);
      }

      // 4. Auto-bridge System Resources
      if (systemOption) {
        const sysResources = createSystemResources({
          appContext: ctx,
          serviceRegistry: registry,
          routes,
          db,
        });
        for (const r of sysResources) {
          serverInstance.registerResource(r);
        }
      }

      // 5. Auto-discover custom items from mcp/ directory
      if (discovery) {
        discoverMcpDirectory(serverInstance, process.cwd());
      }

      // 6. Mount Streamable HTTP (2025-11-25) & Legacy SSE Transports on Express
      // Fail closed against remote unauthenticated access by defaulting to localhostOnly: true
      // unless auth.token, auth.verify, or explicit auth.allowUnauthenticated: true is configured.
      const effectiveAuth =
        auth.token || auth.localhostOnly !== undefined || auth.verify || auth.allowUnauthenticated
          ? auth
          : { ...auth, localhostOnly: true };
      const authMiddleware =
        effectiveAuth.allowUnauthenticated === true
          ? null
          : (effectiveAuth.token || effectiveAuth.localhostOnly || effectiveAuth.verify
            ? createMcpAuthMiddleware(effectiveAuth)
            : null);

      streamableTransport = mountStreamableHttpTransport({
        app,
        server: serverInstance,
        path,
        authMiddleware,
        oauthResourceMetadata: auth.oauthResourceMetadata || null,
      });

      sseTransport = mountSseTransport({
        app,
        server: serverInstance,
        path,
        authMiddleware,
      });

      if (typeof ctx.onDispose === 'function') {
        ctx.onDispose(() => {
          closeAllTransports();
        });
      }
    },
  };
}

module.exports = {
  mcpPlugin,
  McpServer,
  createMcpServer: (opts) => new McpServer(opts),
  startStdioTransport,
  mountSseTransport,
  mountStreamableHttpTransport,
  audio,
  resourceLink,
  createMcpAuthMiddleware,
  createServiceTools,
  createOrmTools,
  createOrmResources,
  createSystemResources,
  createApiTools,
  createBuiltinPrompts,
  discoverMcpDirectory,
  redirectConsoleToStderr,
  restoreConsole,
};
