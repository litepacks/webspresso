/**
 * Webspresso ORM
 * Minimal, Eloquent-inspired ORM with Knex and Zod
 * @module core/orm
 */

const path = require('path');
const fs = require('fs');
const { createSchemaHelpers, extractColumnsFromSchema, getColumnMeta } = require('./schema-helpers');
const { defineModel, getModel, getAllModels, hasModel, clearRegistry, resolveModelName, isCascadeEnabled } = require('./model');
const { createRepository } = require('./repository');
const { createQueryBuilder, QueryBuilder } = require('./query-builder');
const { createMigrationManager } = require('./migrations');
const { createSeeder } = require('./seeder');
const { createScopeContext } = require('./scopes');
const { ModelEvents, Hooks, HookCancellationError, createEventContext } = require('./events');
const { omitHiddenColumns, sanitizeForOutput } = require('./utils');
const { generateNanoid, zodNanoid, extendZ } = require('./utils/nanoid');
const { createOrmCacheFromConfig, unregisterOrmCacheListeners } = require('./cache');
const {
  ambientTransactionStorage,
  runWithAmbientTransaction,
  onTransactionCommit,
  onTransactionRollback,
  getAmbientTransaction,
  hasAmbientTransaction,
  createTransactionContext,
  runTransaction,
} = require('./transaction');
const {
  isServerlessEnvironment,
  normalizeServerlessPoolConfig,
} = require('./pool');

/**
 * Create a database instance
 * @param {import('./types').DatabaseConfig} config - Database configuration
 * @returns {import('./types').DatabaseInstance}
 */
function createDatabase(config) {
  // Lazy load knex to avoid requiring it if ORM is not used
  let knex;
  try {
    knex = require('knex');
  } catch {
    throw new Error('Knex is required for ORM. Install it with: npm install knex');
  }

  const isD1 = config.client === 'd1' || Boolean(config.d1);
  const d1Database = config.d1 || config.connection?.d1;
  const client = config.client;

  const driverMap = {
    'better-sqlite3': 'better-sqlite3',
    'pg': 'pg',
    'mysql2': 'mysql2',
    'mysql': 'mysql2',
  };

  // Check if database driver is available in project's node_modules (skip for D1 and pre-instantiated knex)
  if (client && !isD1 && !config.knex) {
    const driverName = driverMap[client] || client;
    const projectNodeModules = path.join(process.cwd(), 'node_modules');
    
    // Try to find and pre-load driver from project's node_modules
    try {
      const driverPath = require.resolve(driverName, { paths: [projectNodeModules] });
      require(driverPath); // Pre-load into Module._cache
    } catch (e) {
      // Driver not found in project
      const installCmd = driverName === 'better-sqlite3' 
        ? 'npm install better-sqlite3 --save'
        : driverName === 'pg'
        ? 'npm install pg --save'
        : driverName === 'mysql2'
        ? 'npm install mysql2 --save'
        : `npm install ${driverName} --save`;
      
      throw new Error(
        `Database driver "${driverName}" is not installed in your project.\n` +
        `Please install it with: ${installCmd}\n` +
        `Current working directory: ${process.cwd()}`
      );
    }
  }

  // Create Knex instance (default useNullAsDefault: true for SQLite to prevent unneeded warnings)
  const isSqlite = client === 'better-sqlite3' || client === 'sqlite3';
  let knexConfig = {
    ...(isSqlite && config.useNullAsDefault === undefined ? { useNullAsDefault: true } : {}),
    ...config,
  };
  knexConfig = normalizeServerlessPoolConfig(knexConfig);

  if (isSqlite) {
    const userAfterCreate = knexConfig.pool?.afterCreate;
    knexConfig.pool = {
      ...(knexConfig.pool || {}),
      afterCreate: (conn, cb) => {
        try {
          if (typeof conn.pragma === 'function') {
            const isMemory =
              knexConfig.connection === ':memory:' ||
              knexConfig.connection?.filename === ':memory:' ||
              knexConfig.connection?.database === ':memory:';

            if (!isMemory) {
              try { conn.pragma('journal_mode = WAL'); } catch (e) {}
            }
            try { conn.pragma('synchronous = NORMAL'); } catch (e) {}
            try { conn.pragma('busy_timeout = 5000'); } catch (e) {}
            try { conn.pragma('foreign_keys = ON'); } catch (e) {}
          }
          // Bounded LRU prepared-statement cache for better-sqlite3 (Knex calls conn.prepare()
          // on every query without caching). Cleared automatically on any non-DML / DDL statement.
          if (typeof conn.prepare === 'function' && !conn._wsStmtCacheInstalled) {
            const origPrepare = conn.prepare.bind(conn);
            const stmtCache = new Map();
            const MAX_STMT_CACHE = 256;
            conn._wsStmtCacheInstalled = true;
            conn.prepare = function cachedPrepare(sql) {
              if (typeof sql !== 'string' || sql.length > 2048) {
                return origPrepare(sql);
              }
              const cached = stmtCache.get(sql);
              if (cached !== undefined) {
                stmtCache.delete(sql);
                stmtCache.set(sql, cached);
                return cached;
              }
              const head = sql.trimStart().slice(0, 6).toUpperCase();
              const isDml = head === 'SELECT' || head === 'INSERT' || head === 'UPDATE' || head === 'DELETE';
              if (!isDml) {
                // Only clear cached statements on DDL/schema mutations, never on BEGIN/COMMIT/SAVEPOINT/ROLLBACK
                if (
                  stmtCache.size > 0 &&
                  (head === 'CREATE' || head === 'ALTER ' || head === 'DROP T' || head === 'DROP I' ||
                    head === 'DROP V' || head === 'ATTACH' || head === 'DETACH' || head === 'VACUUM')
                ) {
                  stmtCache.clear();
                }
                return origPrepare(sql);
              }
              const stmt = origPrepare(sql);
              if (stmtCache.size >= MAX_STMT_CACHE) {
                stmtCache.delete(stmtCache.keys().next().value);
              }
              stmtCache.set(sql, stmt);
              return stmt;
            };
          }
        } catch (e) {}

        if (typeof userAfterCreate === 'function') {
          userAfterCreate(conn, cb);
        } else {
          cb(null, conn);
        }
      },
    };
  }

  let knexInstance;
  if (config.knex) {
    knexInstance = config.knex;
  } else if (isD1) {
    const { createD1Knex } = require('./d1');
    if (!d1Database) {
      throw new Error('Cloudflare D1 requires a D1 Database instance in `config.d1` or `config.connection.d1`.');
    }
    knexInstance = createD1Knex(d1Database, config);
  } else {
    try {
      knexInstance = knex(knexConfig);
    } catch (e) {
    // Provide helpful error message
    if (e.message && (e.message.includes('Cannot find module') || e.message.includes('npm install'))) {
      const driverName = driverMap[config.client] || config.client;
      const installCmd = driverName === 'better-sqlite3' 
        ? 'npm install better-sqlite3 --save'
        : driverName === 'pg'
        ? 'npm install pg --save'
        : driverName === 'mysql2'
        ? 'npm install mysql2 --save'
        : `npm install ${driverName} --save`;
      
      throw new Error(
        `Failed to initialize database: ${e.message}\n` +
        `Make sure "${driverName}" is installed: ${installCmd}`
      );
    }
    throw e;
  }
}

  // Optional slow query observability hook (bounded to prevent memory leaks from abandoned queries)
  const slowThresholdMs =
    typeof config.slowQueryThresholdMs === 'number' && config.slowQueryThresholdMs > 0
      ? config.slowQueryThresholdMs
      : 0;
  const onSlowQuery = typeof config.onSlowQuery === 'function' ? config.onSlowQuery : null;
  let queryStartTimes = null;
  if ((slowThresholdMs > 0 || onSlowQuery) && knexInstance && typeof knexInstance.on === 'function') {
    const maxTrackedQueries =
      typeof config.maxTrackedQueries === 'number' && config.maxTrackedQueries > 0
        ? config.maxTrackedQueries
        : 2048;
    const queryStartTtlMs =
      typeof config.queryStartTtlMs === 'number' && config.queryStartTtlMs > 0
        ? config.queryStartTtlMs
        : 300000;
    queryStartTimes = new Map();
    knexInstance.on('query', (q) => {
      if (q && q.__knexQueryUid) {
        const now = Date.now();
        if (queryStartTimes.size >= maxTrackedQueries) {
          const cutoff = now - queryStartTtlMs;
          for (const [uid, ts] of queryStartTimes) {
            if (ts < cutoff || queryStartTimes.size >= maxTrackedQueries) {
              queryStartTimes.delete(uid);
            } else {
              break;
            }
          }
        }
        queryStartTimes.set(q.__knexQueryUid, now);
      }
    });
    const recordEnd = (q) => {
      if (!q || !q.__knexQueryUid) return;
      const started = queryStartTimes.get(q.__knexQueryUid);
      queryStartTimes.delete(q.__knexQueryUid);
      if (started === undefined) return;
      const durationMs = Date.now() - started;
      if (slowThresholdMs === 0 || durationMs >= slowThresholdMs) {
        const info = { sql: q.sql, durationMs, method: q.method || null };
        if (onSlowQuery) {
          try { onSlowQuery(info); } catch (_) {}
        } else {
          console.warn(`[webspresso:orm] Slow query (${durationMs}ms): ${q.sql}`);
        }
      }
    };
    knexInstance.on('query-response', (_res, q) => recordEnd(q));
    knexInstance.on('query-error', (_err, q) => recordEnd(q));
  }

  // Create migration manager
  const migrationConfig = config.migrations || {};
  const migrate = createMigrationManager(knexInstance, migrationConfig);

  const { layer: ormCacheLayer, publicApi: ormCachePublicApi } = createOrmCacheFromConfig(
    config.cache
  );

  // Auto-load models from models directory
  const modelsDir = config.models || './models';
  const absoluteModelsDir = path.resolve(process.cwd(), modelsDir);
  
  if (fs.existsSync(absoluteModelsDir)) {
    const modelFiles = fs.readdirSync(absoluteModelsDir)
      .filter(file => file.endsWith('.js') && !file.startsWith('_'));
    
    for (const file of modelFiles) {
      try {
        const modelPath = path.join(absoluteModelsDir, file);
        require(modelPath);
      } catch (error) {
        console.error(`Error loading model from ${file}:`, error.message);
        // Continue loading other models even if one fails
      }
    }
  }

  // Model registry (use global registry, but keep local for backward compatibility)
  const models = new Map();
  
  // Sync global registry to local registry
  const globalModels = getAllModels();
  for (const [name, model] of globalModels) {
    models.set(name, model);
  }

  /**
   * Get a model by name
   * @param {string|Object|import('./types').ModelDefinition} nameOrModel - Model name or model definition
   * @returns {import('./types').ModelDefinition}
   */
  function getModelInstance(nameOrModel) {
    const name = resolveModelName(nameOrModel);

    // First check local registry
    let model = models.get(name);
    
    // If not found, check global registry (for models loaded after database creation)
    if (!model) {
      model = getModel(name);
      if (model) {
        models.set(name, model); // Cache in local registry
      }
    }
    
    if (!model) {
      throw new Error(`Model "${name}" is not defined. Make sure you've called defineModel() first or the model file exists in ${modelsDir}.`);
    }
    return model;
  }

  /**
   * Check if a model exists
   * @param {string|Object} name - Model name
   * @returns {boolean}
   */
  function hasModelInstance(name) {
    const modelName = resolveModelName(name);
    return models.has(modelName) || hasModel(modelName);
  }

  /**
   * Get all registered models
   * @returns {Array<import('./types').ModelDefinition>}
   */
  function getAllModelInstances() {
    const globalModels = getAllModels();
    for (const [name, model] of globalModels) {
      if (!models.has(name)) {
        models.set(name, model);
      }
    }
    return Array.from(models.values());
  }

  const repoCache = new Map();

  /**
   * Register a model
   * @param {import('./types').ModelDefinition} model - Model definition
   */
  function registerModel(model) {
    models.set(model.name, model);
    repoCache.delete(model.name);
    // Also ensure it's in global registry (defineModel already does this, but just in case)
  }

  /**
   * Get repository for a model
   * @param {string} modelName - Model name
   * @param {import('./types').ScopeContext} [scopeContext] - Scope context
   * @returns {import('./types').Repository}
   */
  function getRepository(modelName, scopeContext) {
    const resolvedName = resolveModelName(modelName);
    if (!scopeContext && repoCache.has(resolvedName)) {
      return repoCache.get(resolvedName);
    }
    const model = getModelInstance(resolvedName);
    // Always create fresh scope context if not provided to avoid shared state
    const ctx = scopeContext || createScopeContext();
    const repo = createRepository(model, knexInstance, ctx, ormCacheLayer);
    if (!scopeContext) {
      repoCache.set(resolvedName, repo);
    }
    return repo;
  }

  /**
   * Get query builder for a model
   * @param {string} modelName - Model name
   * @param {import('./types').ScopeContext} [scopeContext] - Scope context
   * @returns {import('./query-builder').QueryBuilder}
   */
  function query(modelName, scopeContext) {
    const model = getModelInstance(modelName);
    const ctx = scopeContext ? { ...scopeContext } : createScopeContext();
    return createQueryBuilder(model, knexInstance, ctx, ormCacheLayer);
  }

  /**
   * Create seeder instance
   * @returns {import('./types').Seeder}
   */
  function createSeederInstance() {
    return createSeeder(knexInstance, models);
  }

  /**
   * Create repository from model object (alternative to getRepository)
   * @param {import('./types').ModelDefinition} model - Model definition
   * @param {import('./types').ScopeContext} [scopeContext] - Scope context
   * @returns {import('./types').Repository}
   */
  function createRepositoryFromModel(model, scopeContext) {
    const ctx = scopeContext || createScopeContext();
    return createRepository(model, knexInstance, ctx, ormCacheLayer);
  }

  /**
   * Run operations in an ambient transaction
   * @param {Function} callback - Callback receiving transaction context
   * @param {import('./types').ScopeContext} [scopeContext] - Optional scope context
   * @returns {Promise<*>} Result of callback
   */
  async function transaction(callback, scopeContext) {
    return runTransaction(knexInstance, callback, scopeContext, ormCacheLayer, getModelInstance, getRepository);
  }

  /**
   * Execute multiple queries atomically in a batch.
   * On Cloudflare D1: leverages native edge RPC batching (env.DB.batch).
   * On Node.js (SQLite / Postgres / MySQL): executes queries inside an atomic transaction.
   * @param {Array<any>|Function} queriesOrCallback - Array of queries or builder callback
   * @returns {Promise<Array<any>>} Array of query results
   */
  async function batch(queriesOrCallback) {
    if (isD1 && d1Database) {
      const { executeD1Batch } = require('./d1');
      return executeD1Batch(d1Database, queriesOrCallback);
    }

    let queryList = [];
    if (typeof queriesOrCallback === 'function') {
      const collector = [];
      const batchProxy = {
        add(q) {
          collector.push(q);
          return batchProxy;
        },
        raw(sql, bindings = []) {
          collector.push({ sql, bindings });
          return batchProxy;
        },
      };
      const res = await queriesOrCallback(batchProxy);
      queryList = Array.isArray(res) ? res : collector;
    } else if (Array.isArray(queriesOrCallback)) {
      queryList = queriesOrCallback;
    } else if (queriesOrCallback) {
      queryList = [queriesOrCallback];
    }

    if (queryList.length === 0) {
      return [];
    }

    return transaction(async (trxContext) => {
      const results = [];
      for (const item of queryList) {
        if (item && typeof item.toKnex === 'function') {
          results.push(await item.toKnex().transacting(trxContext.trx));
        } else if (item && typeof item.transacting === 'function') {
          results.push(await item.transacting(trxContext.trx));
        } else if (typeof item === 'string') {
          results.push(await trxContext.trx.raw(item));
        } else if (item && item.sql) {
          results.push(await trxContext.trx.raw(item.sql, item.bindings || item.params || []));
        } else {
          results.push(await item);
        }
      }
      return results;
    });
  }

  return {
    knex: knexInstance,
    migrate,
    batch,
    getModel: getModelInstance,
    hasModel: hasModelInstance,
    getAllModels: getAllModelInstances,
    registerModel,
    getRepository,
    createRepository: createRepositoryFromModel,
    query,
    forUser(user) {
      return {
        getRepository(modelName, customContext = {}) {
          return getRepository(modelName, { ...customContext, user });
        },
        createRepository(model, customContext = {}) {
          return createRepositoryFromModel(model, { ...customContext, user });
        },
        query(modelName, customContext = {}) {
          return query(modelName, { ...customContext, user });
        },
      };
    },
    withoutRls() {
      return {
        getRepository(modelName, customContext = {}) {
          return getRepository(modelName, { ...customContext, rlsDisabled: true });
        },
        createRepository(model, customContext = {}) {
          return createRepositoryFromModel(model, { ...customContext, rlsDisabled: true });
        },
        query(modelName, customContext = {}) {
          return query(modelName, { ...customContext, rlsDisabled: true });
        },
      };
    },
    forTenant(tenantId) {
      return {
        getRepository(modelName, customContext = {}) {
          return getRepository(modelName, { ...customContext, tenantId });
        },
        createRepository(model, customContext = {}) {
          return createRepositoryFromModel(model, { ...customContext, tenantId });
        },
        query(modelName, customContext = {}) {
          return query(modelName, { ...customContext, tenantId });
        },
      };
    },
    withoutTenant() {
      return {
        getRepository(modelName, customContext = {}) {
          return getRepository(modelName, { ...customContext, tenantDisabled: true });
        },
        createRepository(model, customContext = {}) {
          return createRepositoryFromModel(model, { ...customContext, tenantDisabled: true });
        },
        query(modelName, customContext = {}) {
          return query(modelName, { ...customContext, tenantDisabled: true });
        },
      };
    },
    transaction,
    runInTransaction: transaction,
    getAmbientTransaction: () => getAmbientTransaction(knexInstance),
    hasActiveTransaction: () => hasAmbientTransaction(knexInstance),
    createSeeder: createSeederInstance,
    cache: ormCachePublicApi,
    destroy: () => {
      if (queryStartTimes) queryStartTimes.clear();
      if (ormCacheLayer) unregisterOrmCacheListeners(ormCacheLayer);
      return knexInstance.destroy();
    },
  };
}

// Export zdb instance directly
const z = require('zod');
const zdb = z ? createSchemaHelpers(z) : null;

module.exports = {
  // Main factory
  createDatabase,
  // Query builder
  createQueryBuilder,
  QueryBuilder,
  // ORM cache (provider + layer utilities)
  createMemoryCacheProvider: require('./cache/memory-provider').createMemoryCacheProvider,
  OrmCacheLayer: require('./cache/layer').OrmCacheLayer,
  createOrmCacheFromConfig: require('./cache').createOrmCacheFromConfig,
  // Ambient transaction management
  ambientTransactionStorage,
  runWithAmbientTransaction,
  onTransactionCommit,
  onTransactionRollback,
  getAmbientTransaction,
  hasAmbientTransaction,
  createTransactionContext,
  runTransaction,
  // Schema helpers
  zdb,
  z,
  zod: z,
  createSchemaHelpers,
  // Model utilities
  defineModel,
  getModel,
  getAllModels,
  hasModel,
  clearRegistry,
  isCascadeEnabled,
  // Column utilities
  extractColumnsFromSchema,
  getColumnMeta,
  generateNanoid,
  zodNanoid,
  extendZ,
  // Output sanitization (exclude hidden columns from API/templates)
  omitHiddenColumns,
  sanitizeForOutput,
  // Events/Signals
  ModelEvents,
  Hooks,
  HookCancellationError,
  createEventContext,
  // Eager loading & nested relations
  loadRelations: require('./eager-loader').loadRelations,
  loadRelation: require('./eager-loader').loadRelation,
  parseRelationTree: require('./eager-loader').parseRelationTree,
  clearRelationTreeCache: require('./eager-loader').clearRelationTreeCache,
  // Semantic Database Errors
  OrmError: require('./errors').OrmError,
  UniqueConstraintError: require('./errors').UniqueConstraintError,
  ForeignKeyError: require('./errors').ForeignKeyError,
  NotNullError: require('./errors').NotNullError,
  OptimisticLockError: require('./errors').OptimisticLockError,
  normalizeDbError: require('./errors').normalizeDbError,
  // Query Complexity & DoS Protection
  QueryComplexityError: require('./complexity').QueryComplexityError,
  validateQueryComplexity: require('./complexity').validateQueryComplexity,
  resolveQueryLimits: require('./complexity').resolveQueryLimits,
  DEFAULT_QUERY_LIMITS: require('./complexity').DEFAULT_QUERY_LIMITS,
  // Universal Full-Text Search
  buildSearchClause: require('./search').buildSearchClause,
  tokenizeSearchTerm: require('./search').tokenizeSearchTerm,
  detectDialect: require('./search').detectDialect,
  // Model Factory & Seeding (AdonisJS Lucid-inspired)
  defineFactory: require('./factory').defineFactory,
  FactoryBuilder: require('./factory').FactoryBuilder,
  // Schema Diff & Makemigrations (Django-inspired)
  diffSchema: require('./migrations/diff').diffSchema,
  makeMigrations: require('./migrations/diff').makeMigrations,
  // Universal Query Filters (REST Resources & Admin Panel)
  buildFilteredQuery: require('./query-filters').buildFilteredQuery,
  applyColumnFilters: require('./query-filters').applyColumnFilters,
  applyFilterCondition: require('./query-filters').applyFilterCondition,
  queryFilters: require('./query-filters'),
  // Batch & Bulk Operation Utilities
  calculateSafeChunkSize: require('./batch').calculateSafeChunkSize,
  chunkArray: require('./batch').chunkArray,
  // Row Level Security (RLS) & Scopes
  applyRlsScope: require('./scopes').applyRlsScope,
  applyScopes: require('./scopes').applyScopes,
  applyInsertRls: require('./scopes').applyInsertRls,
  checkUpdateRls: require('./scopes').checkUpdateRls,
  isRlsBypassed: require('./scopes').isRlsBypassed,
  getUserId: require('./scopes').getUserId,
  getTenantId: require('./scopes').getTenantId,
  createScopeContext: require('./scopes').createScopeContext,
  getSoftDeleteColumn: require('./scopes').getSoftDeleteColumn,
  getCreatedAtColumn: require('./scopes').getCreatedAtColumn,
  getUpdatedAtColumn: require('./scopes').getUpdatedAtColumn,
  applyInsertTimestamps: require('./scopes').applyInsertTimestamps,
  applyUpdateTimestamps: require('./scopes').applyUpdateTimestamps,
  // Cloudflare D1 Native Edge Dialect (lazy getters to avoid eager dialect loading)
  get createD1Knex() { return require('./d1').createD1Knex; },
  get Client_D1() { return require('./d1').Client_D1; },
  get executeD1Batch() { return require('./d1').executeD1Batch; },
  get normalizeD1Bindings() { return require('./d1').normalizeD1Bindings; },
  // Serverless Connection Pool Management
  isServerlessEnvironment,
  normalizeServerlessPoolConfig,
  pool: {
    isServerlessEnvironment,
    normalizeServerlessPoolConfig,
  },
  // Cloud Database Migrations (lazy getters)
  get waitForDatabaseConnection() { return require('./migrate-cloud').waitForDatabaseConnection; },
  get freeStaleMigrationLock() { return require('./migrate-cloud').freeStaleMigrationLock; },
  get getMigrationStatus() { return require('./migrate-cloud').getMigrationStatus; },
  get runCloudMigration() { return require('./migrate-cloud').runCloudMigration; },
};
