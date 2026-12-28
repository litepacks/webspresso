/**
 * Admin Panel Plugin
 * Lightweight CRUD admin panel for Webspresso models
 * @module plugins/admin-panel
 */

const path = require('path');
const fs = require('fs');
const { createAdminUserModel } = require('./admin-user-model');
const { generateAdminUsersMigration } = require('./migration-template');
const { createApiHandlers } = require('./api');
const { requireAuth, optionalAuth } = require('./auth');
const { AdminRegistry, defaultRegistry } = require('./core/registry');
const { createExtensionApiHandlers } = require('./core/api-extensions');
const { registerUserManagement, createUserManagementApiHandlers } = require('./modules/user-management');
const { registerDashboardWidgets, generateDashboardComponent } = require('./modules/dashboard');
const { registerDefaultBulkActions, generateBulkActionsComponent } = require('./modules/bulk-actions');
const { registerDefaultPages, createCustomPageApiHandlers, generateCustomPageComponent } = require('./modules/custom-pages');
const { registerModelMenuItems, registerSystemMenuItems, generateMenuComponent } = require('./modules/menu');
const { generateProfileComponent } = require('./modules/profile');
const { registerAdminUsersManagement, createAdminUsersApiHandlers, generateAdminUsersComponent } = require('./modules/admin-users');
const { registerModule, registerPageDir } = require('./core/admin-module');


/**
 * Admin Panel Plugin Factory
 * @param {Object} options - Plugin options
 * @param {string} [options.path='/_admin'] - Admin panel path
 * @param {boolean} [options.enabled=true] - Enable/disable plugin
 * @param {string} [options.sessionSecret] - Session secret (default: random)
 * @param {Object} [options.db] - Database instance (required)
 * @param {Object} [options.auth] - Auth manager instance (optional, for user management)
 * @param {Object} [options.userManagement] - User management config
 * @param {boolean} [options.userManagement.enabled=false] - Enable user management
 * @param {string} [options.userManagement.model='User'] - User model name
 * @param {Object} [options.userManagement.fields] - Field mappings
 * @param {Function} [options.configure] - Configuration callback (registry) => void
 * @param {string} [options.uploadUrl] - POST URL for file uploads (overrides app.get('webspresso.uploadPath') from uploadPlugin)
 * @param {boolean} [options.richTextSanitize=true] - Sanitize HTML for admin rich-text fields on create/update (set false only if you accept XSS risk)
 * @returns {Object} Plugin definition
 */
function adminPanelPlugin(options = {}) {
  const {
    path: adminPath = '/_admin',
    enabled = true,
    title,
    titleTemplate,
    sessionSecret,
    db,
    auth,
    userManagement: userMgmtConfig,
    adminUsers: adminUsersOption = true,
    configure,
    uploadUrl: uploadUrlOption,
    richTextSanitize = true,
    dataExchange: dataExchangeOption = true,
    loginRateLimit,
    lazy: lazyOption,
  } = options;

  if (lazyOption) {
    const { lazyPlugin } = require('../lazy');
    const lazyOpts = typeof lazyOption === 'object' ? lazyOption : {};
    return lazyPlugin(() => adminPanelPlugin({ ...options, lazy: false }), {
      name: 'admin-panel',
      prefix: adminPath,
      services: ['exchange.export', 'exchange.import'],
      ...lazyOpts,
    });
  }

  const adminUsersConfig = typeof adminUsersOption === 'object' ? adminUsersOption : { enabled: adminUsersOption !== false };

  // Validate required options
  if (!db) {
    throw new Error('Admin panel plugin requires a database instance. Pass `db` in options.');
  }

  // Create fresh registry for this plugin instance
  const registry = new AdminRegistry();
  let activeCtx = null;
  if (title) {
    registry.setTitle(title);
  }
  if (titleTemplate) {
    registry.setTitleTemplate(titleTemplate);
  }

  // Dependencies are now in main package
  const session = require('express-session');
  const { hash: hashPasswordUtil, verify: verifyPasswordUtil } = require('../../core/auth/hash');
  const { assertStrongSecret } = require('../../core/auth/manager');

  let cachedAdminHtml = null;
  let cachedAdminHtmlKey = null;

  const serveAdminPanel = (req, res) => {
    res.type('text/html');
    // Scope relaxed SPA CSP strictly to admin panel HTML responses rather than weakening public pages
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' data: blob:"
    );
    if (process.env.NODE_ENV === 'production') {
      const cacheKey = `${adminPath}|${registry.settings?.title || ''}|${registry.settings?.primaryColor || ''}|${registry.fieldRenderers.size}`;
      if (cachedAdminHtml === null || cachedAdminHtmlKey !== cacheKey) {
        cachedAdminHtml = generateAdminPanelHtml(adminPath, registry);
        cachedAdminHtmlKey = cacheKey;
      }
      return res.send(cachedAdminHtml);
    }
    res.send(generateAdminPanelHtml(adminPath, registry));
  };

  return {
    name: 'admin-panel',
    version: '2.0.0',
    description: 'Modular admin panel for Webspresso with extensions support',
    
    // Minimal global CSP additions (Offline Zero-CDN; relaxed script/style directives are scoped to /_admin responses)
    csp: {
      styleSrc: ["'self'"],
      scriptSrc: ["'self'"],
      connectSrc: ["'self'"],
      frameSrc: ["'self'", 'data:', 'blob:', 'https:'],
    },
    enabled,
    registry, // Expose registry for external configuration

    api: {
      getRegistry() { return registry; },
      getAdminPath() { return adminPath; },
      serveAdminPanel,
      requireAuth,
      optionalAuth,
      registerModule(config) {
        // When bound to plugin, "this" is the plugin; _ctx lives on this.api or activeCtx closure
        const ctx = activeCtx || this.api?._ctx || this._ctx;
        if (!ctx) {
          throw new Error('registerModule can only be called during or after onRoutesReady');
        }
        return registerModule(config, {
          registry,
          adminPath,
          ctx,
          requireAuth,
          optionalAuth,
          serveAdminPanel,
        });
      },
      registerPageDir(dirPath) {
        const ctx = activeCtx || this.api?._ctx || this._ctx;
        if (!ctx) {
          throw new Error('registerPageDir can only be called during or after onRoutesReady');
        }
        return registerPageDir(dirPath, {
          registry,
          adminPath,
          ctx,
          requireAuth,
          optionalAuth,
          serveAdminPanel,
        });
      },
      registerScript(script) {
        return registry.registerScript(script);
      },
      registerStyle(style) {
        return registry.registerStyle(style);
      },
      registerHook(hookName, callback) {
        return registry.registerHook(hookName, callback);
      },
      runHooks(hookName, context) {
        return registry.runHooks(hookName, context);
      },
      registerAction(id, config) {
        return registry.registerAction(id, config);
      },
      registerBulkAction(id, config) {
        return registry.registerBulkAction(id, config);
      },
      setTitle(title) {
        registry.setTitle(title);
        return this;
      },
      getTitle() {
        return registry.getTitle();
      },
      setTitleTemplate(template) {
        registry.setTitleTemplate(template);
        return this;
      },
      getTitleTemplate() {
        return registry.getTitleTemplate();
      },
      resetLoginAttempts(ip) {
        if (this._apiHandlers && typeof this._apiHandlers.resetLoginAttempts === 'function') {
          return this._apiHandlers.resetLoginAttempts(ip);
        }
      },

      _ctx: null,
      _apiHandlers: null,
    },

    /**
     * Register hook - called when plugin is registered
     */
    register(ctx) {
      activeCtx = ctx;
      if (this?.api) this.api._ctx = ctx;
      this._ctx = ctx;

      // Ensure enabled is set
      this.enabled = enabled;

      // Run user configuration callback if provided
      if (typeof configure === 'function') {
        configure(registry);
      }

      // Session must be registered before file routes so SSR pages can read adminUser.
      if (enabled && typeof ctx.app?.use === 'function' && !ctx.app._webspressoSessionInitialized) {
        const isProd = process.env.NODE_ENV === 'production';
        const secret = sessionSecret || process.env.SESSION_SECRET || (isProd ? null : 'webspresso-admin-secret-change-in-production');
        // Admin session cookies are signed with this secret; refuse the well-known dev default in production.
        if (isProd) assertStrongSecret('SESSION_SECRET / adminPanelPlugin({ sessionSecret })', secret, true);
        const secureMode =
          process.env.NODE_ENV === 'production' ||
          process.env.COOKIE_SECURE === 'true' ||
          /^https:/i.test(String(process.env.BASE_URL || '').trim())
            ? true
            : 'auto';
        if (process.env.NODE_ENV === 'production') {
          const warnMsg = '[webspresso:admin] Warning: Admin panel is using default MemoryStore in production. Please configure a persistent session store to prevent memory leaks.';
          if (typeof process !== 'undefined' && typeof process.emitWarning === 'function') {
            process.emitWarning(warnMsg, 'SecurityWarning');
          } else {
            console.warn(warnMsg);
          }
        }

        ctx.app.use(session({
          secret,
          resave: false,
          saveUninitialized: false,
          cookie: {
            secure: secureMode,
            httpOnly: true,
            sameSite: 'lax',
            maxAge: 24 * 60 * 60 * 1000, // 24 hours
          },
        }));
        ctx.app._webspressoSessionInitialized = true;
      }

      // Auto-register built-in exchange services if enabled and serviceRegistry exists
      if (enabled && dataExchangeOption !== false && ctx.app && ctx.app.serviceRegistry) {
        const { createExchangeServices } = require('../../src/services/builtins/exchange');
        const exchangeServices = createExchangeServices({ db });
        for (const [name, def] of Object.entries(exchangeServices)) {
          if (!ctx.app.serviceRegistry.has(name)) {
            ctx.app.serviceRegistry.register(name, def);
          }
        }
      }
    },

    /**
     * Routes ready hook - called after routes are mounted
     */
    onRoutesReady(ctx) {
      if (!enabled) {
        return;
      }

      activeCtx = ctx;
      if (this?.api) this.api._ctx = ctx;
      this._ctx = ctx;
      const { app } = ctx;

      const uploadUrlResolved =
        uploadUrlOption || (app && typeof app.get === 'function' ? app.get('webspresso.uploadPath') : null);
      if (uploadUrlResolved) {
        registry.configure({ uploadUrl: uploadUrlResolved });
      }

      // Check if admin_users table exists (migration run)
      if (db?.knex?.schema?.hasTable) {
        db.knex.schema.hasTable('admin_users').then((hasAdminTable) => {
          if (!hasAdminTable) {
            console.warn(
              '\n⚠️  [admin-panel] admin_users table not found. Run: webspresso admin:setup\n' +
              '   Or create the table manually via migration. See: AdminUser model / getMigrationTemplate()\n'
            );
          }
        }).catch((err) => {
          console.warn('[admin-panel] Could not check admin_users table:', err.message);
        });
      }

      // Create and register AdminUser model
      const { hasModel: hasGlobalModel, getModel: getGlobalModel } = require('../../core/orm/model');
      let AdminUser;

      if (hasGlobalModel('AdminUser')) {
        AdminUser = getGlobalModel('AdminUser');
        if (!db.hasModel('AdminUser')) {
          db.registerModel(AdminUser);
        }
      } else {
        AdminUser = createAdminUserModel();
        db.registerModel(AdminUser);
      }

      // Session middleware is initialized in register() (before file routes).
      // Register default modules
      registerSystemMenuItems({ registry });
      registerModelMenuItems({ registry, db });
      registerDashboardWidgets({ registry, db });
      registerDefaultBulkActions({ registry, db });
      registerDefaultPages({ registry, db });

      // Register user management if enabled
      if (userMgmtConfig?.enabled) {
        registerUserManagement({
          registry,
          db,
          auth,
          config: userMgmtConfig,
          hashPassword: (password, rounds) => hashPasswordUtil(password, process.env.NODE_ENV === 'test' ? 4 : (rounds || 10)),
        });
      }

      // Register admin user management if enabled
      if (adminUsersConfig.enabled !== false) {
        registerAdminUsersManagement({
          registry,
          config: adminUsersConfig,
        });
      }

      // Auto-register model-level declared actions and bulkActions
      const { getAllModels: getFrameworkModels } = require('../../core/orm/model');
      const modelMap = new Map();
      if (getFrameworkModels) {
        for (const [name, model] of getFrameworkModels()) {
          modelMap.set(name, model);
        }
      }
      if (db.getAllModels) {
        const dbModels = db.getAllModels();
        const list = Array.isArray(dbModels) ? dbModels : Array.from(dbModels.values());
        for (const model of list) {
          modelMap.set(model.name, model);
        }
      }
      const appModelList = Array.from(modelMap.values());
      for (const model of appModelList) {
        if (model.admin?.actions && Array.isArray(model.admin.actions)) {
          for (const act of model.admin.actions) {
            if (act.id && act.label && act.handler && !registry.actions.has(act.id)) {
              registry.registerAction(act.id, {
                models: [model.name],
                ...act,
              });
            }
          }
        }
        if (model.admin?.bulkActions && Array.isArray(model.admin.bulkActions)) {
          for (const bAct of model.admin.bulkActions) {
            if (bAct.id && bAct.label && bAct.handler && !registry.bulkActions.has(bAct.id)) {
              registry.registerBulkAction(bAct.id, {
                models: [model.name],
                ...bAct,
              });
            }
          }
        }
        if (model.admin?.hooks && typeof model.admin.hooks === 'object') {
          for (const [hookName, fn] of Object.entries(model.admin.hooks)) {
            if (typeof fn === 'function') {
              registry.registerHook(hookName, async (ctx) => {
                if (!ctx.model || ctx.model === model.name) {
                  await fn(ctx);
                }
              });
            }
          }
        }
      }

      // Create API handlers
      const apiHandlers = createApiHandlers({
        path: adminPath,
        db,
        registry,
        AdminUser,
        hashPassword: (password, rounds) => hashPasswordUtil(password, process.env.NODE_ENV === 'test' ? 4 : (rounds || 10)),
        comparePassword: (password, hash) => verifyPasswordUtil(password, hash),
        richTextSanitize,
        loginRateLimit,
      });
      this.api._apiHandlers = apiHandlers;

      const extensionHandlers = createExtensionApiHandlers({
        registry,
        db,
        auth,
      });

      const pageHandlers = createCustomPageApiHandlers({ registry, db });

      // Admin users management API handlers
      let adminUsersHandlers = null;
      if (adminUsersConfig.enabled !== false) {
        adminUsersHandlers = createAdminUsersApiHandlers({
          db,
          AdminUser,
          hashPassword: (password, rounds) => hashPasswordUtil(password, process.env.NODE_ENV === 'test' ? 4 : (rounds || 10)),
        });
      }

      // User management API handlers
      let userHandlers = null;
      if (userMgmtConfig?.enabled) {
        userHandlers = createUserManagementApiHandlers({
          db,
          config: userMgmtConfig,
          auth,
        });
      }

      // ==========================================
      // API Routes
      // ==========================================

      // Auth API routes (no auth required)
      ctx.addRoute('get', `${adminPath}/api/auth/check`, apiHandlers.checkHandler);
      ctx.addRoute('post', `${adminPath}/api/auth/setup`, apiHandlers.setupHandler);
      ctx.addRoute('post', `${adminPath}/api/auth/login`, apiHandlers.loginHandler);
      ctx.addRoute('post', `${adminPath}/api/auth/logout`, requireAuth, apiHandlers.logoutHandler);
      ctx.addRoute('get', `${adminPath}/api/auth/me`, requireAuth, apiHandlers.meHandler);
      ctx.addRoute('put', `${adminPath}/api/auth/profile`, requireAuth, apiHandlers.updateProfileHandler);

      // Extensions API routes
      ctx.addRoute('get', `${adminPath}/api/extensions/config`, requireAuth, extensionHandlers.configHandler);
      ctx.addRoute('get', `${adminPath}/api/extensions/widgets/:widgetId/data`, requireAuth, extensionHandlers.widgetDataHandler);
      ctx.addRoute('get', `${adminPath}/api/extensions/dashboard/stats`, requireAuth, extensionHandlers.dashboardStatsHandler);
      ctx.addRoute('post', `${adminPath}/api/extensions/actions/:actionId/:model/:id`, requireAuth, extensionHandlers.actionHandler);
      ctx.addRoute('post', `${adminPath}/api/actions/:actionId/:model/:id`, requireAuth, extensionHandlers.actionHandler);
      ctx.addRoute('post', `${adminPath}/api/extensions/bulk-actions/:actionId/:model`, requireAuth, extensionHandlers.bulkActionHandler);
      ctx.addRoute('post', `${adminPath}/api/bulk-actions/:actionId/:model`, requireAuth, extensionHandlers.bulkActionHandler);
      ctx.addRoute('get', `${adminPath}/api/extensions/bulk-fields/:model`, requireAuth, extensionHandlers.bulkFieldsHandler);
      ctx.addRoute('post', `${adminPath}/api/extensions/bulk-update/:model`, requireAuth, extensionHandlers.bulkUpdateFieldHandler);
      ctx.addRoute('get', `${adminPath}/api/extensions/export/:model`, requireAuth, extensionHandlers.exportHandler);
      ctx.addRoute('get', `${adminPath}/api/extensions/export`, requireAuth, extensionHandlers.exportHandler);
      ctx.addRoute('post', `${adminPath}/api/extensions/export/:model`, requireAuth, extensionHandlers.exportHandler);
      ctx.addRoute('post', `${adminPath}/api/extensions/export`, requireAuth, extensionHandlers.exportHandler);
      ctx.addRoute('get', `${adminPath}/api/extensions/activity`, requireAuth, extensionHandlers.activityLogHandler);
      
      // RBAC guard: admin or superadmin required (fail-closed)
      const requireAdminRole = (req, res, next) => {
        const role = req.session?.adminUser?.role;
        if (typeof role !== 'string' || (role !== 'admin' && role !== 'superadmin')) {
          return res.status(403).json({ error: 'Forbidden: admin role required' });
        }
        return next();
      };

      // Settings API routes
      ctx.addRoute('get', `${adminPath}/api/extensions/settings`, requireAuth, extensionHandlers.settingsGetHandler);
      ctx.addRoute('post', `${adminPath}/api/extensions/settings`, requireAuth, requireAdminRole, extensionHandlers.settingsUpdateHandler);
      ctx.addRoute('get', `${adminPath}/api/extensions/system-info`, requireAuth, extensionHandlers.systemInfoHandler);
      ctx.addRoute('get', `${adminPath}/api/system-info`, requireAuth, extensionHandlers.systemInfoHandler);

      // Custom pages API routes
      ctx.addRoute('get', `${adminPath}/api/extensions/pages/:pageId/data`, requireAuth, pageHandlers.getPageData);
      ctx.addRoute('all', `${adminPath}/api/extensions/pages/:pageId/actions/:actionId`, requireAuth, pageHandlers.executePageAction);

      // Admin users management API routes (RBAC: admin or superadmin required)
      if (adminUsersHandlers) {
        ctx.addRoute('get', `${adminPath}/api/admins`, requireAuth, requireAdminRole, adminUsersHandlers.listAdmins);
        ctx.addRoute('get', `${adminPath}/api/admins/:id`, requireAuth, requireAdminRole, adminUsersHandlers.getAdmin);
        ctx.addRoute('post', `${adminPath}/api/admins`, requireAuth, requireAdminRole, adminUsersHandlers.createAdmin);
        ctx.addRoute('put', `${adminPath}/api/admins/:id`, requireAuth, requireAdminRole, adminUsersHandlers.updateAdmin);
        ctx.addRoute('delete', `${adminPath}/api/admins/:id`, requireAuth, requireAdminRole, adminUsersHandlers.deleteAdmin);
      }

      // User management API routes (static /sessions routes registered before /:id)
      if (userHandlers) {
        ctx.addRoute('get', `${adminPath}/api/users`, requireAuth, userHandlers.listUsers);
        ctx.addRoute('get', `${adminPath}/api/users/sessions`, requireAuth, userHandlers.getSessions);
        ctx.addRoute('delete', `${adminPath}/api/users/sessions/:token`, requireAuth, userHandlers.revokeSession);
        ctx.addRoute('delete', `${adminPath}/api/users/:userId/sessions`, requireAuth, userHandlers.revokeUserSessions);
        ctx.addRoute('get', `${adminPath}/api/users/:id`, requireAuth, userHandlers.getUser);
        ctx.addRoute('post', `${adminPath}/api/users`, requireAuth, userHandlers.createUser);
        ctx.addRoute('put', `${adminPath}/api/users/:id`, requireAuth, userHandlers.updateUser);
        ctx.addRoute('delete', `${adminPath}/api/users/:id`, requireAuth, userHandlers.deleteUser);
      }

      // Debug/Test routes (no auth, TEST ENV ONLY)
      ctx.addRoute('post', `${adminPath}/api/debug/reset`, apiHandlers.resetHandler);

      // Model API routes (auth required)
      ctx.addRoute('get', `${adminPath}/api/models`, requireAuth, apiHandlers.modelsHandler);
      ctx.addRoute('get', `${adminPath}/api/models/:model`, requireAuth, apiHandlers.modelHandler);

      // Record API routes (auth required)
      ctx.addRoute('get', `${adminPath}/api/models/:model/records`, requireAuth, apiHandlers.recordsListHandler);
      ctx.addRoute('get', `${adminPath}/api/models/:model/records/:id`, requireAuth, apiHandlers.recordHandler);
      ctx.addRoute('post', `${adminPath}/api/models/:model/records`, requireAuth, apiHandlers.createRecordHandler);
      ctx.addRoute('put', `${adminPath}/api/models/:model/records/:id`, requireAuth, apiHandlers.updateRecordHandler);
      ctx.addRoute('delete', `${adminPath}/api/models/:model/records/:id`, requireAuth, apiHandlers.deleteRecordHandler);
      ctx.addRoute('post', `${adminPath}/api/models/:model/records/:id/restore`, requireAuth, apiHandlers.restoreRecordHandler);

      // Relation API routes (auth required)
      ctx.addRoute('get', `${adminPath}/api/models/:model/relations/:relation`, requireAuth, apiHandlers.relationHandler);

      // Query API routes (auth required)
      ctx.addRoute('get', `${adminPath}/api/models/:model/queries/:query`, requireAuth, apiHandlers.queryHandler);

      // Inlines (Django Inlines-inspired)
      ctx.addRoute('get', `${adminPath}/api/models/:model/records/:id/inlines/:inlineModel`, requireAuth, apiHandlers.inlineListHandler);
      ctx.addRoute('post', `${adminPath}/api/models/:model/records/:id/inlines/:inlineModel`, requireAuth, apiHandlers.inlineCreateHandler);
      ctx.addRoute('put', `${adminPath}/api/models/:model/records/:id/inlines/:inlineModel/:inlineId`, requireAuth, apiHandlers.inlineUpdateHandler);
      ctx.addRoute('delete', `${adminPath}/api/models/:model/records/:id/inlines/:inlineModel/:inlineId`, requireAuth, apiHandlers.inlineDeleteHandler);

      // List Editable (Django list_editable-inspired)
      ctx.addRoute('patch', `${adminPath}/api/models/:model/records/:id/quick-edit`, requireAuth, apiHandlers.quickEditHandler);
      ctx.addRoute('patch', `${adminPath}/api/models/:model/records/batch-edit`, requireAuth, apiHandlers.batchEditHandler);

      // Date Hierarchy & Filter Facets (Django date_hierarchy & list_filter-inspired)
      ctx.addRoute('get', `${adminPath}/api/models/:model/date-hierarchy`, requireAuth, apiHandlers.dateHierarchyHandler);
      ctx.addRoute('get', `${adminPath}/api/models/:model/filter-facets`, requireAuth, apiHandlers.filterFacetsHandler);

      // Model Actions (Django Actions-inspired)
      ctx.addRoute('post', `${adminPath}/api/models/:model/actions/:actionId`, requireAuth, apiHandlers.modelActionHandler);

      // Data exchange (Excel export & CSV/XLSX import) routes
      const dataExchangeConfig = typeof dataExchangeOption === 'object' ? dataExchangeOption : { enabled: dataExchangeOption !== false };
      if (dataExchangeConfig.enabled !== false && !ctx.app?._dataExchangeRoutesRegistered) {
        const { createExportHandler } = require('../data-exchange/export');
        const { createImportHandler } = require('../data-exchange/import');
        const { createTemplateHandler } = require('../data-exchange/template');
        const { createPreviewHandler } = require('../data-exchange/preview');
        const exportHandler = createExportHandler({ db, maxRows: dataExchangeConfig.maxRows || 10000 });
        const importHandler = createImportHandler({
          db,
          maxRows: dataExchangeConfig.maxRows || 10000,
          maxFileBytes: dataExchangeConfig.maxFileBytes || 10 * 1024 * 1024,
        });
        const templateHandler = createTemplateHandler({ db });
        const previewHandler = createPreviewHandler({ db, maxFileBytes: dataExchangeConfig.maxFileBytes || 10 * 1024 * 1024 });

        const base = `${adminPath}/api/data-exchange`;
        ctx.addRoute('get', `${base}/template/:model`, requireAuth, templateHandler);
        ctx.addRoute('post', `${base}/preview/:model`, requireAuth, previewHandler);
        ctx.addRoute('get', `${base}/export/:model`, requireAuth, exportHandler);
        ctx.addRoute('post', `${base}/export/:model`, requireAuth, exportHandler);
        ctx.addRoute('post', `${base}/import/:model`, requireAuth, importHandler);

        if (!registry.bulkActions.has('export-xlsx')) {
          registry.registerBulkAction('export-xlsx', {
            label: 'Export as Excel',
            icon: 'download',
            color: 'blue',
            models: '*',
            confirm: false,
            handler: async (records, modelName, { db: d }) => {
              const { getModel } = require('../../core/orm/model');
              const model = d.getModel ? d.getModel(modelName) : getModel(modelName);
              const pk = model?.primaryKey || 'id';
              const ids = records.map((r) => r[pk]).join(',');
              return {
                download: true,
                url: `${adminPath}/api/data-exchange/export/${modelName}?ids=${encodeURIComponent(ids)}`,
                filename: `${modelName}_export.xlsx`,
              };
            },
          });
        }

        if (ctx.app) {
          ctx.app._dataExchangeRoutesRegistered = true;
        }
      }

      // ==========================================
      // Static Vendor Assets (Offline Zero-CDN)
      // ==========================================
      const vendorDir = path.join(__dirname, 'vendor');
      const allowedVendorFiles = new Set(
        fs.existsSync(vendorDir) ? fs.readdirSync(vendorDir) : []
      );
      const vendorAssetCache = new Map();
      ctx.addRoute('get', `${adminPath}/vendor/:file`, (req, res) => {
        const fileName = path.basename(req.params.file);
        if (!allowedVendorFiles.has(fileName)) {
          return res.status(404).send('Vendor asset not found');
        }
        let cached = vendorAssetCache.get(fileName);
        if (cached === undefined) {
          const filePath = path.join(vendorDir, fileName);
          if (!fs.existsSync(filePath)) {
            return res.status(404).send('Vendor asset not found');
          }
          let contentType = 'application/octet-stream';
          if (fileName.endsWith('.js')) {
            contentType = 'application/javascript';
          } else if (fileName.endsWith('.css')) {
            contentType = 'text/css';
          }
          cached = {
            buffer: fs.readFileSync(filePath),
            contentType,
          };
          vendorAssetCache.set(fileName, cached);
        }

        if (!cached) {
          return res.status(404).send('Vendor asset not found');
        }

        res.type(cached.contentType);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(cached.buffer);
      });

      // ==========================================
      // HTML Endpoints
      // ==========================================

      // Root admin path
      ctx.addRoute('get', adminPath, optionalAuth, serveAdminPanel);

      // SPA routes
      ctx.addRoute('get', adminPath + '/login', optionalAuth, serveAdminPanel);
      ctx.addRoute('get', adminPath + '/setup', optionalAuth, serveAdminPanel);
      ctx.addRoute('get', adminPath + '/settings', optionalAuth, serveAdminPanel);
      ctx.addRoute('get', adminPath + '/users', optionalAuth, serveAdminPanel);
      ctx.addRoute('get', adminPath + '/users/new', optionalAuth, serveAdminPanel);
      ctx.addRoute('get', adminPath + '/users/sessions', optionalAuth, serveAdminPanel);
      ctx.addRoute('get', adminPath + '/users/:id/edit', optionalAuth, serveAdminPanel);
      ctx.addRoute('get', adminPath + '/models/:model/edit/:id', optionalAuth, serveAdminPanel);
      ctx.addRoute('get', adminPath + '/models/:model/new', optionalAuth, serveAdminPanel);
      ctx.addRoute('get', adminPath + '/models/:model', optionalAuth, serveAdminPanel);

      // Custom pages
      for (const page of registry.getPages()) {
        ctx.addRoute('get', adminPath + page.path, optionalAuth, serveAdminPanel);
      }

      // Log admin panel URL
      console.log(`\n🔐 Admin Panel v2.0 available at: http://localhost:${process.env.PORT || 7331}${adminPath}\n`);
    },

    /**
     * Get migration template for admin_users table
     */
    getMigrationTemplate() {
      return generateAdminUsersMigration();
    },
  };
}

/**
 * Helper to serialize arbitrary JS structures, including functions
 */
function serializeJs(obj) {
  if (typeof obj === 'function') {
    return obj.toString();
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(serializeJs).join(', ') + ']';
  }
  if (obj && typeof obj === 'object') {
    const entries = Object.entries(obj).map(([key, val]) => {
      return `${JSON.stringify(key)}: ${serializeJs(val)}`;
    });
    return '{' + entries.join(',\n') + '}';
  }
  return JSON.stringify(obj);
}

/**
 * Generate admin panel HTML
 * @param {string} adminPath - Admin panel path
 * @param {AdminRegistry} registry - Admin registry instance
 * @returns {string} HTML content
 */
function generateAdminPanelHtml(adminPath, registry) {
  const appScript = require('./app');
  const menuComponent = generateMenuComponent();
  const dashboardComponent = generateDashboardComponent();
  const bulkActionsComponent = generateBulkActionsComponent();
  const customPageComponent = generateCustomPageComponent();
  const profileComponent = generateProfileComponent();
  const adminUsersComponent = generateAdminUsersComponent();

  const settings = registry.settings;
  const escapeHtml = (val) => String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const safeTitle = escapeHtml(settings.title || 'Admin Panel');
  const rawColor = String(settings.primaryColor || '#3B82F6').trim();
  const safePrimaryColor = /^(#[0-9a-fA-F]{3,8}|(?:rgb|hsl)a?\([0-9.,%\s]+\)|[a-zA-Z]{1,32})$/.test(rawColor)
    ? rawColor
    : '#3B82F6';
  const fieldRenderersCode = Array.from(registry.fieldRenderers.entries()).map(([type, r]) => {
    const safeTypeJson = JSON.stringify(String(type));
    return `try {
      window.__customFieldRenderers[${safeTypeJson}] = {
        display: ${r.display ? serializeJs(r.display) : 'null'},
        edit: ${r.edit ? serializeJs(r.edit) : 'null'}
      };
    } catch (err) {
      console.error('[Admin Panel] Failed to register custom field renderer ' + ${safeTypeJson} + ':', err);
    }`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
  <script>
  (function () {
    var K = 'webspresso-admin-theme';
    function sync() {
      try {
        var v = localStorage.getItem(K);
        var dark = (v === 'dark') || ((v !== 'light') && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
        document.documentElement.classList.toggle('dark', dark);
      } catch (e) {}
    }
    sync();
    window.__syncAdminTheme = sync;
    try {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
        var v = localStorage.getItem(K);
        if (v === 'light' || v === 'dark') return;
        sync();
      });
    } catch (e) {}
  })();
  </script>
  <script>window.__ADMIN_PATH__ = ${JSON.stringify(adminPath)};</script>
  <script src="${adminPath}/vendor/mithril.min.js"></script>
  <script src="${adminPath}/vendor/tailwind.min.js"></script>
  <script>tailwind.config = { darkMode: 'class' };</script>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; }
    html.dark { color-scheme: dark; }
    :root {
      --primary-color: ${safePrimaryColor};

      /* Local stacking scale (inside .admin-scroll-isolate) */
      --z-base: 0;
      --z-sticky-cell: 10;
      --z-sticky-header: 20;
      --z-sticky-corner: 30;

      /* Global shell & overlay stacking scale */
      --z-sticky-bar: 100;
      --z-topbar: 200;
      --z-sidebar-backdrop: 290;
      --z-sidebar: 300;
      --z-bulk-bar: 350;
      --z-dropdown: 400;
      --z-drawer-backdrop: 490;
      --z-drawer: 500;
      --z-modal-backdrop: 600;
      --z-modal: 610;
      --z-picker-modal: 650;
      --z-confirm-modal: 700;
      --z-toast: 800;
      --z-tooltip: 900;
    }
    .admin-scroll-isolate { position: relative; isolation: isolate; }
    .admin-sticky-thead { position: sticky; top: 0; z-index: var(--z-sticky-header); }
    .z-admin-sticky-bar { z-index: var(--z-sticky-bar); }
    .z-admin-topbar { z-index: var(--z-topbar); }
    .z-admin-sidebar-backdrop { z-index: var(--z-sidebar-backdrop); }
    .z-admin-sidebar { z-index: var(--z-sidebar); }
    .z-admin-bulk-bar { z-index: var(--z-bulk-bar); }
    .z-admin-dropdown { z-index: var(--z-dropdown); }
    .z-admin-drawer-backdrop { z-index: var(--z-drawer-backdrop); }
    .z-admin-drawer { z-index: var(--z-drawer); }
    .z-admin-modal-backdrop { z-index: var(--z-modal-backdrop); }
    .z-admin-modal { z-index: var(--z-modal); }
    .z-admin-picker-modal { z-index: var(--z-picker-modal); }
    .z-admin-confirm-modal { z-index: var(--z-confirm-modal); }
    .z-admin-toast { z-index: var(--z-toast); }
    .z-admin-tooltip { z-index: var(--z-tooltip); }
    .bg-primary { background-color: var(--primary-color); }
    .text-primary { color: var(--primary-color); }
    .border-primary { border-color: var(--primary-color); }
    .dark .ql-toolbar.ql-snow { border-color: #475569; background: #1e293b; }
    .dark .ql-container.ql-snow { border-color: #475569; background: #0f172a; }
    .dark .ql-editor { color: #f1f5f9; min-height: 8rem; }
    .dark .ql-snow .ql-stroke { stroke: #94a3b8; }
    .dark .ql-snow .ql-fill { fill: #94a3b8; }
    .dark .ql-picker { color: #cbd5e1; }
    @media (min-width: 768px) {
      .admin-table-sticky-check {
        position: sticky;
        left: 0;
        width: 48px;
        min-width: 48px;
        z-index: var(--z-sticky-cell);
        box-shadow: 4px 0 8px -4px rgba(0, 0, 0, 0.08);
      }
      th.admin-table-sticky-check {
        z-index: var(--z-sticky-corner);
      }
      .admin-table-sticky-first {
        position: sticky;
        left: 48px;
        z-index: var(--z-sticky-cell);
        box-shadow: 4px 0 8px -4px rgba(0, 0, 0, 0.08);
      }
      th.admin-table-sticky-first {
        z-index: var(--z-sticky-corner);
      }
      .admin-table-sticky-actions {
        position: sticky;
        right: 0;
        z-index: var(--z-sticky-cell);
        box-shadow: -4px 0 8px -4px rgba(0, 0, 0, 0.08);
      }
      th.admin-table-sticky-actions {
        z-index: var(--z-sticky-corner);
      }
    }
  </style>
  ${registry.getStylesHtml()}
  ${registry.getScriptsHtml('head')}
</head>
<body class="min-h-screen bg-gray-50 dark:bg-slate-950 text-gray-900 dark:text-slate-100 antialiased">
  <div id="app"></div>
  <script>
    window.__ADMIN_PATH__ = ${JSON.stringify(adminPath)};
    window.__ADMIN_CONFIG__ = ${JSON.stringify(registry.toClientConfig()).replace(/</g, '\\u003c')};
  </script>
  <script>
    // Helper functions
    function formatDate(dateStr) {
      if (!dateStr) return '';
      const date = new Date(dateStr);
      return date.toLocaleDateString() + ' ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }

    // Spinner Component
    const Spinner = {
      view: () => m('div.animate-spin.rounded-full.h-6.w-6.border-2.border-blue-500.dark:border-blue-400.border-t-transparent'),
    };

    ${menuComponent}
    ${dashboardComponent}
    ${bulkActionsComponent}
    ${customPageComponent}
    ${profileComponent}
    ${adminUsersComponent}

    // Custom page components container
    window.__customPages = window.__customPages || {};
    ${registry.getClientComponents()}

    // Custom field renderers container
    window.__customFieldRenderers = window.__customFieldRenderers || {};
    ${fieldRenderersCode}
  </script>
  <script>${appScript}</script>
  ${registry.getScriptsHtml('body')}
</body>
</html>`;
}

// Export registry and utilities for external use
module.exports = adminPanelPlugin;
module.exports.adminPanelPlugin = adminPanelPlugin;
module.exports.AdminRegistry = AdminRegistry;
module.exports.defaultRegistry = defaultRegistry;