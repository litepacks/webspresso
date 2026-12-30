/**
 * Webspresso ORM - Repository
 * Repository factory for CRUD operations
 * @module core/orm/repository
 */

const { createQueryBuilder } = require('./query-builder');
const { loadRelations } = require('./eager-loader');
const { resolveRelationModel, isCascadeEnabled } = require('./model');
const { applyHiddenSerialization } = require('./hidden');
const {
  applyInsertModifiers,
  applyUpdateModifiers,
  getSoftDeleteData,
  getRestoreData,
  getSoftDeleteColumn,
  createScopeContext,
  applyScopes,
  applyTenantScope,
  applyRlsScope,
  applyInsertRls,
  checkUpdateRls,
  isRlsBypassed,
} = require('./scopes');
const { ensureArray } = require('./utils');
const { generateNanoid } = require('./utils/nanoid');
const { ModelEvents, createEventContext, Hooks, HookCancellationError } = require('./events');
const { getJsonColumns, serializeJsonFields, deserializeJsonFields } = require('./json-fields');
const { normalizeDbError, OptimisticLockError, UniqueConstraintError } = require('./errors');
const { getAmbientTransaction, hasAmbientTransaction, runTransaction, ambientTxState } = require('./transaction');
const { calculateSafeChunkSize, chunkArray } = require('./batch');

/**
 * Get or cache insert schema for model (only auto-managed fields are optional)
 * @param {import('./types').ModelDefinition} model
 * @returns {import('zod').ZodTypeAny}
 */
function getInsertSchema(model) {
  if (model && model._insertSchema) {
    return model._insertSchema;
  }
  if (!model || !model.schema) {
    return null;
  }
  const schema = model.schema;
  if (typeof schema.partial === 'function' && schema.shape) {
    const autoFieldMask = {};
    const autoKeys = new Set([
      model.primaryKey,
      model._createdCol,
      model._updatedCol,
      model._deletedCol,
    ]);
    if (model.scopes?.tenant) {
      autoKeys.add(model.scopes.tenant);
    }
    if (model.columns) {
      for (const [colName, meta] of model.columns.entries()) {
        if (meta && (meta.primary || meta.autoIncrement || meta.auto || meta.hasDefault || meta.default !== undefined)) {
          autoKeys.add(colName);
        }
      }
    }
    for (const key of Object.keys(schema.shape)) {
      if (autoKeys.has(key)) {
        autoFieldMask[key] = true;
      }
    }
    const insertSchema = Object.keys(autoFieldMask).length > 0
      ? schema.partial(autoFieldMask)
      : schema;
    if (model) {
      model._insertSchema = insertSchema;
    }
    return insertSchema;
  }
  return schema;
}

/**
 * Get or cache partial schema for model
 * @param {import('./types').ModelDefinition} model
 * @returns {import('zod').ZodTypeAny}
 */
function getPartialSchema(model) {
  if (model && model._partialSchema) {
    return model._partialSchema;
  }
  const partial = (model && model.schema && typeof model.schema.partial === 'function')
    ? model.schema.partial()
    : model?.schema;
  if (model) {
    model._partialSchema = partial;
  }
  return partial;
}

const CONSTRAINT_ERROR_CODES = new Set([
  '23505', // Postgres unique_violation
  '23503', // Postgres foreign_key_violation
  '23502', // Postgres not_null_violation
  '23514', // Postgres check_violation
  'SQLITE_CONSTRAINT',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_PRIMARYKEY',
  'SQLITE_CONSTRAINT_FOREIGNKEY',
  'SQLITE_CONSTRAINT_NOTNULL',
  'SQLITE_CONSTRAINT_CHECK',
  'ER_DUP_ENTRY',
  'ER_NO_REFERENCED_ROW',
  'ER_NO_REFERENCED_ROW_2',
  'ER_ROW_IS_REFERENCED',
  'ER_ROW_IS_REFERENCED_2',
  'ER_BAD_NULL_ERROR',
]);

function isConstraintDbError(err) {
  if (!err) return false;
  if (err.code && CONSTRAINT_ERROR_CODES.has(String(err.code))) return true;
  if (err.errno && (err.errno === 19 || err.errno === 1062 || err.errno === 1451 || err.errno === 1452 || err.errno === 1048)) {
    return true;
  }
  const msg = String(err.message || '');
  return /UNIQUE constraint|FOREIGN KEY constraint|NOT NULL constraint|CHECK constraint|duplicate key value|Duplicate entry/i.test(msg);
}

// Cache dialect RETURNING support per Knex client: 'full' | 'pk' | 'none'
const clientReturningSupport = new WeakMap();

function getReturningClientKey(activeKnex) {
  if (!activeKnex || (typeof activeKnex !== 'object' && typeof activeKnex !== 'function')) {
    return null;
  }
  const client = activeKnex.client;
  if (client && (typeof client === 'object' || typeof client === 'function')) {
    return client;
  }
  return activeKnex;
}

function getCachedReturningMode(activeKnex) {
  const key = getReturningClientKey(activeKnex);
  if (!key) return null;
  const cached = clientReturningSupport.get(key);
  if (cached) return cached;
  const dialect = String(activeKnex.client?.config?.client || activeKnex.client?.dialect || '').toLowerCase();
  if (dialect === 'mysql' || dialect === 'mysql2') {
    clientReturningSupport.set(key, 'none');
    return 'none';
  }
  return null;
}

function setCachedReturningMode(activeKnex, mode) {
  const key = getReturningClientKey(activeKnex);
  if (key) {
    clientReturningSupport.set(key, mode);
  }
}

/**
 * Execute an INSERT query using cached dialect RETURNING support
 */
async function executeInsertWithReturning(activeKnex, table, payload, pk, modelName) {
  const mode = getCachedReturningMode(activeKnex);

  if (mode === 'none') {
    try {
      return await activeKnex(table).insert(payload);
    } catch (err) {
      throw normalizeDbError(err, modelName);
    }
  }

  if (mode === 'pk') {
    try {
      return await activeKnex(table).insert(payload).returning(pk);
    } catch (err) {
      if (isConstraintDbError(err)) throw normalizeDbError(err, modelName);
      try {
        const res = await activeKnex(table).insert(payload);
        setCachedReturningMode(activeKnex, 'none');
        return res;
      } catch (finalErr) {
        throw normalizeDbError(finalErr, modelName);
      }
    }
  }

  // mode === 'full' or unknown
  try {
    const res = await activeKnex(table).insert(payload).returning('*');
    if (!mode) setCachedReturningMode(activeKnex, 'full');
    return res;
  } catch (insertErr) {
    if (isConstraintDbError(insertErr)) {
      throw normalizeDbError(insertErr, modelName);
    }
    try {
      const res = await activeKnex(table).insert(payload).returning(pk);
      setCachedReturningMode(activeKnex, 'pk');
      return res;
    } catch (fallbackErr) {
      if (isConstraintDbError(fallbackErr)) {
        throw normalizeDbError(fallbackErr, modelName);
      }
      try {
        const res = await activeKnex(table).insert(payload);
        setCachedReturningMode(activeKnex, 'none');
        return res;
      } catch (finalErr) {
        throw normalizeDbError(finalErr, modelName);
      }
    }
  }
}

/**
 * Execute an UPDATE query using cached dialect RETURNING support
 */
async function executeUpdateWithReturning(activeKnex, buildUpdateQuery, modelName) {
  const mode = getCachedReturningMode(activeKnex);

  if (mode === 'none' || mode === 'pk') {
    try {
      return await buildUpdateQuery();
    } catch (err) {
      throw normalizeDbError(err, modelName);
    }
  }

  try {
    const res = await buildUpdateQuery().returning('*');
    if (!mode) setCachedReturningMode(activeKnex, 'full');
    return res;
  } catch (updErr) {
    if (isConstraintDbError(updErr)) {
      throw normalizeDbError(updErr, modelName);
    }
    try {
      const res = await buildUpdateQuery();
      setCachedReturningMode(activeKnex, 'none');
      return res;
    } catch (finalErr) {
      throw normalizeDbError(finalErr, modelName);
    }
  }
}

/**
 * Apply insert modifiers (timestamps, tenant, nanoid PK) in-place on a freshly owned object
 */
function applyInsertModifiersInPlace(data, scopeContext, model) {
  if (model.scopes.timestamps) {
    const now = new Date();
    const createdCol = model._createdCol || ((model.columns && model.columns.has('createdAt')) ? 'createdAt' : 'created_at');
    const updatedCol = model._updatedCol || ((model.columns && model.columns.has('updatedAt')) ? 'updatedAt' : 'updated_at');
    if (data[createdCol] === undefined) {
      data[createdCol] = data.createdAt || data.created_at || now;
    }
    if (data[updatedCol] === undefined) {
      data[updatedCol] = data.updatedAt || data.updated_at || now;
    }
  }

  const tenantColumn = model.scopes.tenant;
  if (tenantColumn && scopeContext.tenantId !== undefined) {
    data[tenantColumn] = scopeContext.tenantId;
  }

  const pk = model.primaryKey;
  const pkMeta = model.columns && model.columns.get(pk);
  if (pkMeta && pkMeta.type === 'nanoid') {
    const val = data[pk];
    if (val === undefined || val === null || val === '') {
      data[pk] = generateNanoid(pkMeta.maxLength || 21);
    }
  }

  return data;
}

/**
 * Serialize JSON columns in-place on a freshly owned object
 */
function serializeJsonFieldsInPlace(data, jsonColumns) {
  const cols = jsonColumns._array || Array.from(jsonColumns);
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i];
    if (col in data) {
      const val = data[col];
      if (val !== null && val !== undefined && typeof val !== 'string') {
        data[col] = JSON.stringify(val);
      }
    }
  }
  return data;
}

/**
 * Check whether any non-cache user listener is registered for (modelName, hook)
 */
function hasNonCacheListeners(modelName, hook) {
  const listeners = ModelEvents.getMatchingListeners(modelName, hook);
  for (let i = 0; i < listeners.length; i++) {
    if (!listeners[i]._isOrmCacheListener) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether a model defines at least one cascading hasMany/hasOne relation for the given mode
 */
function hasCascadeRelations(targetModel, mode) {
  const rels = targetModel && targetModel.relations;
  if (!rels) return false;
  for (const rel of Object.values(rels)) {
    if (rel && (rel.type === 'hasMany' || rel.type === 'hasOne') && isCascadeEnabled(rel, mode)) {
      return true;
    }
  }
  return false;
}

/**
 * Collect the minimal set of columns required for BFS cascade traversal when no user AFTER_* hooks exist
 */
function getMinimalCascadeSelectCols(targetModel, mode, extraCol = null) {
  const cols = new Set([targetModel.primaryKey]);
  if (extraCol) cols.add(extraCol);
  const rels = targetModel.relations;
  if (rels) {
    for (const rel of Object.values(rels)) {
      if (rel && (rel.type === 'hasMany' || rel.type === 'hasOne') && isCascadeEnabled(rel, mode)) {
        cols.add(rel.localKey || targetModel.primaryKey);
      }
    }
  }
  return Array.from(cols);
}

/**
 * Create a repository for a model
 * @param {import('./types').ModelDefinition} model - Model definition
 * @param {import('knex').Knex|import('knex').Knex.Transaction} knex - Knex instance
 * @param {import('./types').ScopeContext} [initialContext] - Initial scope context
 * @param {import('./cache/layer').OrmCacheLayer|null} [cacheLayer] - Optional ORM cache layer
 * @returns {import('./types').Repository}
 */
function createRepository(model, knex, initialContext, cacheLayer = null) {
  const scopeContext = initialContext ? { ...initialContext } : createScopeContext();
  const jsonColumns = getJsonColumns(model);
  const hasJson = jsonColumns.size > 0;

  /**
   * Resolve active Knex instance (explicit or ambient transaction)
   * @returns {import('knex').Knex|import('knex').Knex.Transaction}
   */
  function getActiveKnex() {
    if (ambientTxState.count === 0) return knex;
    if (knex && (knex.isTransaction || typeof knex.commit === 'function')) {
      if (typeof knex.isCompleted === 'function' && knex.isCompleted()) {
        const ambientTrx = getAmbientTransaction(knex);
        if (ambientTrx) return ambientTrx;
        return knex;
      }
      return knex;
    }
    const ambientTrx = getAmbientTransaction(knex);
    if (ambientTrx) {
      return ambientTrx;
    }
    return knex;
  }

  /**
   * Get transaction handle for lifecycle hooks
   * @returns {import('knex').Knex.Transaction|null}
   */
  function getHookTrx() {
    const active = getActiveKnex();
    if (!active) return null;
    if (active.isTransaction || typeof active.commit === 'function') {
      if (typeof active.isCompleted === 'function' && active.isCompleted()) {
        return null;
      }
      return active;
    }
    return null;
  }

  /**
   * Get base query builder
   * @param {string} [action='read'] - Query action ('read' | 'update' | 'delete' | 'create')
   * @param {Object} [mutationData=null] - Optional mutation data
   * @returns {import('knex').Knex.QueryBuilder}
   */
  function baseQuery(action = 'read', mutationData = null) {
    const activeKnex = getActiveKnex();
    let qb = activeKnex(model.table);
    return applyScopes(qb, scopeContext, model, action, mutationData);
  }

  /**
   * Find a record by primary key
   * @param {number|string} id - Primary key value
   * @param {import('./types').FindOptions} [options={}] - Find options
   * @param {boolean} [emitEvents=true] - Whether to emit find events
   * @returns {Promise<Object|null>}
   */
  async function findById(id, options = {}, emitEvents = true) {
    const { with: withs = options.include || [], select } = options;
    const shouldEmit = emitEvents && ModelEvents.hasFindListeners && (
      ModelEvents.hasListeners(model.name, Hooks.BEFORE_FIND) ||
      ModelEvents.hasListeners(model.name, Hooks.AFTER_FIND)
    );
    const ctx = shouldEmit ? createEventContext(model.name, 'find') : null;

    async function loadFromDb() {
      if (shouldEmit) {
        await ModelEvents.emitAsync(model.name, Hooks.BEFORE_FIND, { [model.primaryKey]: id }, ctx);
        if (ctx.isCancelled) {
          throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_FIND);
        }
      }

      let qb = baseQuery().where(model.primaryKey, id);

      if (select && select.length > 0) {
        qb = qb.select(select);
      }

      const record = await qb.first();

      if (!record) {
        return null;
      }

      if (hasJson) {
        deserializeJsonFields(record, jsonColumns);
      }

      if (withs.length > 0) {
        await loadRelations([record], ensureArray(withs), model, getActiveKnex(), scopeContext);
      }

      if (shouldEmit) {
        ModelEvents.emit(model.name, Hooks.AFTER_FIND, record, ctx);
      }

      return record;
    }

    if (cacheLayer && emitEvents && cacheLayer.strategyFor(model)) {
      const strat = cacheLayer.strategyFor(model);
      const kind = withs.length > 0 ? 'collection' : 'pk';
      const fingerprint = cacheLayer.findByIdFingerprint(
        model,
        scopeContext,
        id,
        select || [],
        withs
      );
      const tags = cacheLayer.buildReadTags(
        model,
        strat,
        kind,
        kind === 'pk' ? id : null,
        withs
      );
      return cacheLayer.wrapRead(model, getActiveKnex(), scopeContext, fingerprint, tags, loadFromDb, (r) => r != null, withs);
    }

    return loadFromDb();
  }

  /**
   * Find a single record matching conditions
   * @param {Object} conditions - Where conditions
   * @param {import('./types').FindOptions} [options={}] - Find options
   * @returns {Promise<Object|null>}
   */
  async function findOne(conditions, options = {}) {
    const { with: withs = options.include || [], select } = options;
    const shouldEmit = ModelEvents.hasFindListeners && (
      ModelEvents.hasListeners(model.name, Hooks.BEFORE_FIND) ||
      ModelEvents.hasListeners(model.name, Hooks.AFTER_FIND)
    );
    const ctx = shouldEmit ? createEventContext(model.name, 'find') : null;

    const condKeys = Object.keys(conditions);
    const isPkOnly =
      withs.length === 0 &&
      condKeys.length === 1 &&
      condKeys[0] === model.primaryKey;

    async function loadFromDb() {
      if (shouldEmit) {
        await ModelEvents.emitAsync(model.name, Hooks.BEFORE_FIND, conditions, ctx);
        if (ctx.isCancelled) {
          throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_FIND);
        }
      }

      let qb = baseQuery();

      for (const [key, value] of Object.entries(conditions)) {
        qb = qb.where(key, value);
      }

      if (select && select.length > 0) {
        qb = qb.select(select);
      }

      const record = await qb.first();

      if (!record) {
        return null;
      }

      if (hasJson) {
        deserializeJsonFields(record, jsonColumns);
      }

      if (withs.length > 0) {
        await loadRelations([record], ensureArray(withs), model, getActiveKnex(), scopeContext);
      }

      if (shouldEmit) {
        ModelEvents.emit(model.name, Hooks.AFTER_FIND, record, ctx);
      }

      return record;
    }

    if (cacheLayer && cacheLayer.strategyFor(model)) {
      const strat = cacheLayer.strategyFor(model);
      if (isPkOnly) {
        const pkVal = conditions[model.primaryKey];
        const fingerprint = cacheLayer.findByIdFingerprint(
          model,
          scopeContext,
          pkVal,
          select || [],
          withs
        );
        const tags = cacheLayer.buildReadTags(model, strat, 'pk', pkVal, withs);
        return cacheLayer.wrapRead(model, getActiveKnex(), scopeContext, fingerprint, tags, loadFromDb, (r) => r != null, withs);
      }
      const fingerprint = cacheLayer.findOneFingerprint(
        model,
        scopeContext,
        conditions,
        select || [],
        withs
      );
      const tags = cacheLayer.buildReadTags(model, strat, 'collection', null, withs);
      return cacheLayer.wrapRead(model, getActiveKnex(), scopeContext, fingerprint, tags, loadFromDb, (r) => r != null, withs);
    }

    return loadFromDb();
  }

  /**
   * Find all records matching scope
   * @param {import('./types').FindOptions} [options={}] - Find options
   * @returns {Promise<Object[]>}
   */
  async function findAll(options = {}) {
    const { with: withs = options.include || [], select } = options;
    const shouldEmit = ModelEvents.hasFindListeners && (
      ModelEvents.hasListeners(model.name, Hooks.BEFORE_FIND) ||
      ModelEvents.hasListeners(model.name, Hooks.AFTER_FIND)
    );
    const ctx = shouldEmit ? createEventContext(model.name, 'find') : null;

    async function loadFromDb() {
      if (shouldEmit) {
        await ModelEvents.emitAsync(model.name, Hooks.BEFORE_FIND, {}, ctx);
        if (ctx.isCancelled) {
          throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_FIND);
        }
      }

      let qb = baseQuery();

      if (select && select.length > 0) {
        qb = qb.select(select);
      }

      const records = await qb;

      if (hasJson) {
        const len = records.length;
        for (let i = 0; i < len; i++) {
          deserializeJsonFields(records[i], jsonColumns);
        }
      }

      if (withs.length > 0 && records.length > 0) {
        await loadRelations(records, ensureArray(withs), model, getActiveKnex(), scopeContext);
      }

      if (shouldEmit) {
        const len = records.length;
        for (let i = 0; i < len; i++) {
          ModelEvents.emit(model.name, Hooks.AFTER_FIND, records[i], ctx);
        }
      }

      return records;
    }

    if (cacheLayer && cacheLayer.strategyFor(model)) {
      const strat = cacheLayer.strategyFor(model);
      const fingerprint = cacheLayer.findAllFingerprint(model, scopeContext, select || [], withs);
      const tags = cacheLayer.buildReadTags(model, strat, 'collection', null, withs);
      return cacheLayer.wrapRead(model, getActiveKnex(), scopeContext, fingerprint, tags, loadFromDb, () => true, withs);
    }

    return loadFromDb();
  }

  /**
   * Create a new record
   * @param {Object} data - Record data
   * @returns {Promise<Object>}
   */
  async function create(data) {
    const hasAnyListener = ModelEvents.listeners.size > 0;
    const hasBeforeVal = hasAnyListener && ModelEvents.hasListeners(model.name, Hooks.BEFORE_VALIDATION);
    const hasAfterVal = hasAnyListener && ModelEvents.hasListeners(model.name, Hooks.AFTER_VALIDATION);
    const hasBeforeSave = hasAnyListener && ModelEvents.hasListeners(model.name, Hooks.BEFORE_SAVE);
    const hasBeforeCreate = hasAnyListener && ModelEvents.hasListeners(model.name, Hooks.BEFORE_CREATE);
    const hasAfterCreate = hasAnyListener && ModelEvents.hasListeners(model.name, Hooks.AFTER_CREATE);
    const hasAfterSave = hasAnyListener && ModelEvents.hasListeners(model.name, Hooks.AFTER_SAVE);
    const anyHook = hasBeforeVal || hasAfterVal || hasBeforeSave || hasBeforeCreate || hasAfterCreate || hasAfterSave;

    const ctx = anyHook ? createEventContext(model.name, 'create', getHookTrx()) : null;

    let inputForValidation = data;
    if (hasBeforeVal) {
      // Single clone only when BEFORE_VALIDATION listeners can mutate working data
      inputForValidation = { ...data };
      await ModelEvents.emitAsync(model.name, Hooks.BEFORE_VALIDATION, inputForValidation, ctx);
      if (ctx.isCancelled) {
        throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_VALIDATION);
      }
    }

    // Validate with Zod schema (returns a fresh owned object)
    const validated = getInsertSchema(model).parse(inputForValidation);

    // Emit afterValidation
    if (hasAfterVal) {
      ModelEvents.emit(model.name, Hooks.AFTER_VALIDATION, validated, ctx);
    }

    // Emit beforeSave (common for create and update)
    if (hasBeforeSave) {
      await ModelEvents.emitAsync(model.name, Hooks.BEFORE_SAVE, validated, ctx);
      if (ctx.isCancelled) {
        throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_SAVE);
      }
    }

    // Emit beforeCreate
    if (hasBeforeCreate) {
      await ModelEvents.emitAsync(model.name, Hooks.BEFORE_CREATE, validated, ctx);
      if (ctx.isCancelled) {
        throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_CREATE);
      }
    }

    // Apply insert modifiers (timestamps, tenant, nanoid) in-place on the owned validated object
    let insertData = applyInsertModifiersInPlace(validated, scopeContext, model);
    if (model.rls) {
      insertData = await applyInsertRls(insertData, scopeContext, model);
    }

    if (model.optimisticLock) {
      const versionCol = model._versionCol || 'version';
      if (insertData[versionCol] === undefined || insertData[versionCol] === null) {
        insertData[versionCol] = 1;
      }
    }

    // Serialize JSON fields in-place
    if (hasJson) {
      serializeJsonFieldsInPlace(insertData, jsonColumns);
    }

    // Insert and return the record using cached dialect RETURNING support
    const activeKnex = getActiveKnex();
    const insertedResult = await executeInsertWithReturning(
      activeKnex,
      model.table,
      insertData,
      model.primaryKey,
      model.name
    );

    let record = null;
    const firstRow = Array.isArray(insertedResult) ? insertedResult[0] : insertedResult;
    const hasFullRow = firstRow &&
      typeof firstRow === 'object' &&
      (model.columns ? Object.keys(firstRow).length >= Math.min(model.columns.size, 2) : Object.keys(firstRow).length > 1);

    if (hasFullRow) {
      record = firstRow;
      if (hasJson) {
        deserializeJsonFields(record, jsonColumns);
      }
    } else {
      const insertedId = (firstRow && typeof firstRow === 'object') ? firstRow[model.primaryKey] : firstRow;
      record = await findById(insertedId, {}, false);
    }

    // Emit afterCreate (cache invalidation listener handles smart/auto & commit-deferred invalidation)
    if (hasAfterCreate) {
      ModelEvents.emit(model.name, Hooks.AFTER_CREATE, record, ctx);
    }

    // Emit afterSave
    if (hasAfterSave) {
      ModelEvents.emit(model.name, Hooks.AFTER_SAVE, record, ctx);
    }

    return record;
  }

  /**
   * Create multiple records in chunked batches with SQL variable limit protection
   * and atomic transaction rollback guarantees.
   * Stream-processes chunk by chunk to keep peak memory bounded.
   *
   * @param {Object[]} dataArray - Array of records to create
   * @param {Object} [options] - Batch options
   * @param {number} [options.chunkSize] - Custom chunk size (auto-calculated safely if omitted)
   * @param {boolean} [options.transaction=true] - Wrap in transaction
   * @param {boolean} [options.validate=true] - Validate schema for each item
   * @param {boolean} [options.hooks=true] - Execute model lifecycle hooks
   * @param {boolean} [options.returning=true] - Return created records
   * @returns {Promise<Object[]>}
   */
  async function createBatch(dataArray, options = {}) {
    if (!Array.isArray(dataArray) || dataArray.length === 0) {
      return [];
    }

    const {
      chunkSize: userChunkSize,
      transaction = true,
      validate = true,
      hooks = true,
      returning = true,
    } = options;

    const executeBatch = async (trxInstance) => {
      const activeKnex = trxInstance || getActiveKnex();
      const hookTrx = (activeKnex && (activeKnex.isTransaction || typeof activeKnex.commit === 'function')) ? activeKnex : null;

      const hasBeforeVal = hooks && ModelEvents.hasListeners(model.name, Hooks.BEFORE_VALIDATION);
      const hasAfterVal = hooks && ModelEvents.hasListeners(model.name, Hooks.AFTER_VALIDATION);
      const hasBeforeSave = hooks && ModelEvents.hasListeners(model.name, Hooks.BEFORE_SAVE);
      const hasBeforeCreate = hooks && ModelEvents.hasListeners(model.name, Hooks.BEFORE_CREATE);
      const hasAfterCreate = hooks && hasNonCacheListeners(model.name, Hooks.AFTER_CREATE);
      const hasAfterSave = hooks && ModelEvents.hasListeners(model.name, Hooks.AFTER_SAVE);
      const anyHook = hasBeforeVal || hasAfterVal || hasBeforeSave || hasBeforeCreate || hasAfterCreate || hasAfterSave;

      const insertSchema = validate ? getInsertSchema(model) : null;
      const estimatedCols = Math.max(
        Object.keys(dataArray[0] || {}).length + 3,
        model.columns ? model.columns.size : 1
      );
      const safeChunk = calculateSafeChunkSize(activeKnex, estimatedCols, userChunkSize);

      const allCreated = returning ? [] : null;
      const fallbackRows = returning ? [] : null;
      let emittedAfterCreateCount = 0;

      // Stream-process chunk by chunk
      for (let offset = 0; offset < dataArray.length; offset += safeChunk) {
        const end = Math.min(offset + safeChunk, dataArray.length);
        const chunkLen = end - offset;
        const chunkPrepared = new Array(chunkLen);
        const chunkContexts = anyHook ? new Array(chunkLen) : null;

        for (let j = 0; j < chunkLen; j++) {
          const item = dataArray[offset + j];
          const ctx = anyHook ? createEventContext(model.name, 'create', hookTrx) : null;
          if (chunkContexts) chunkContexts[j] = ctx;

          let workingData = hasBeforeVal || !validate ? { ...item } : item;

          if (hasBeforeVal) {
            await ModelEvents.emitAsync(model.name, Hooks.BEFORE_VALIDATION, workingData, ctx);
            if (ctx.isCancelled) {
              throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_VALIDATION);
            }
          }

          const validatedData = validate ? insertSchema.parse(workingData) : workingData;

          if (hasAfterVal) {
            ModelEvents.emit(model.name, Hooks.AFTER_VALIDATION, validatedData, ctx);
          }
          if (hasBeforeSave) {
            await ModelEvents.emitAsync(model.name, Hooks.BEFORE_SAVE, validatedData, ctx);
            if (ctx.isCancelled) {
              throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_SAVE);
            }
          }
          if (hasBeforeCreate) {
            await ModelEvents.emitAsync(model.name, Hooks.BEFORE_CREATE, validatedData, ctx);
            if (ctx.isCancelled) {
              throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_CREATE);
            }
          }

          let insertData = applyInsertModifiersInPlace(validatedData, scopeContext, model);
          if (model.rls) {
            insertData = await applyInsertRls(insertData, scopeContext, model);
          }
          if (hasJson) {
            serializeJsonFieldsInPlace(insertData, jsonColumns);
          }

          chunkPrepared[j] = insertData;
        }

        const insertedResult = await executeInsertWithReturning(
          activeKnex,
          model.table,
          chunkPrepared,
          model.primaryKey,
          model.name
        );

        let chunkCreated = [];
        if (Array.isArray(insertedResult) && insertedResult.length > 0) {
          for (let k = 0; k < insertedResult.length; k++) {
            let r = insertedResult[k];
            if (r !== null && typeof r !== 'object') {
              r = { [model.primaryKey]: r };
            }
            if (hasJson && r && typeof r === 'object') {
              deserializeJsonFields(r, jsonColumns);
            }
            chunkCreated.push(r);
            if (returning) {
              allCreated.push(r);
            }
          }
        } else if (returning) {
          for (let j = 0; j < chunkPrepared.length; j++) {
            fallbackRows.push(chunkPrepared[j]);
          }
        }

        if (hasAfterCreate || hasAfterSave) {
          for (let k = 0; k < chunkCreated.length; k++) {
            const rec = chunkCreated[k];
            const ctx = chunkContexts[k];
            if (ctx) {
              if (hasAfterCreate) {
                ModelEvents.emit(model.name, Hooks.AFTER_CREATE, rec, ctx);
                emittedAfterCreateCount += 1;
              }
              if (hasAfterSave) {
                ModelEvents.emit(model.name, Hooks.AFTER_SAVE, rec, ctx);
              }
            }
          }
        }
      }

      // If AFTER_CREATE did not fire (e.g. hooks: false or driver without RETURNING), schedule commit-deferred invalidation
      if (cacheLayer && emittedAfterCreateCount === 0) {
        const strat = cacheLayer.strategyFor(model);
        if (strat) {
          const tags = cacheLayer.tagsForMutation(model, strat, 'create', null);
          cacheLayer.scheduleInvalidate(hookTrx, tags);
        }
      }

      if (!returning) return [];
      return allCreated.length > 0 ? allCreated : fallbackRows;
    };

    if (transaction && !hasAmbientTransaction(knex)) {
      return runTransaction(knex, (trxCtx) => executeBatch(trxCtx.trx), scopeContext, cacheLayer);
    }

    return executeBatch(getActiveKnex());
  }

  /**
   * Create multiple records
   * @param {Object[]} dataArray - Array of record data
   * @param {Object} [options] - Optional batch options
   * @returns {Promise<Object[]>}
   */
  async function createMany(dataArray, options = {}) {
    return createBatch(dataArray, options);
  }

  /**
   * Upsert a record (insert or update on conflict)
   * @param {Object} data - Record data
   * @param {string|string[]} [conflictTarget] - Conflict column(s), defaults to primaryKey
   * @param {string[]|Object} [updateColumns] - Columns to update on conflict
   * @param {Object} [options] - Options
   * @returns {Promise<Object>}
   */
  async function upsert(data, conflictTarget, updateColumns, options = {}) {
    const results = await upsertBatch([data], conflictTarget, {
      ...options,
      updateColumns,
    });
    return results[0] || null;
  }

  /**
   * Batch upsert records with auto-chunking and transaction guarantees
   * @param {Object[]} dataArray - Array of records
   * @param {string|string[]} [conflictTarget] - Column(s) to detect conflict
   * @param {Object} [options] - Upsert options
   * @returns {Promise<Object[]>}
   */
  async function upsertBatch(dataArray, conflictTarget, options = {}) {
    if (!Array.isArray(dataArray) || dataArray.length === 0) {
      return [];
    }

    const {
      updateColumns: customUpdateCols,
      chunkSize: userChunkSize,
      transaction = true,
      validate = true,
      hooks = true,
      returning = true,
    } = options;

    const target = conflictTarget || model.primaryKey;
    const targetCols = Array.isArray(target) ? target : [target];

    const executeUpsertBatch = async (trxInstance) => {
      const activeKnex = trxInstance || getActiveKnex();
      const hookTrx = (activeKnex && (activeKnex.isTransaction || typeof activeKnex.commit === 'function')) ? activeKnex : null;

      const hasBeforeVal = hooks && ModelEvents.hasListeners(model.name, Hooks.BEFORE_VALIDATION);
      const hasAfterVal = hooks && ModelEvents.hasListeners(model.name, Hooks.AFTER_VALIDATION);
      const hasBeforeSave = hooks && ModelEvents.hasListeners(model.name, Hooks.BEFORE_SAVE);
      const anyHook = hasBeforeVal || hasAfterVal || hasBeforeSave;

      const immutableOwnershipCols = new Set();
      const rlsActiveForUpdate = Boolean(model.rls) && !isRlsBypassed(model, scopeContext, 'update');
      const tenantScopeActive = Boolean(model.scopes?.tenant) && !scopeContext?.tenantDisabled;
      const softDeleteActive = Boolean(model.scopes?.softDelete) && !scopeContext?.withTrashed;

      if (rlsActiveForUpdate && typeof model.rls === 'object') {
        if (model.rls.userColumn) immutableOwnershipCols.add(model.rls.userColumn);
        if (model.rls.tenantColumn) immutableOwnershipCols.add(model.rls.tenantColumn);
      }
      if (tenantScopeActive) {
        immutableOwnershipCols.add(model.scopes.tenant);
      }

      const needsConflictCheck =
        targetCols.length > 0 && (rlsActiveForUpdate || tenantScopeActive || softDeleteActive);

      const applyTargetFilter = (qb, rows) => {
        if (targetCols.length === 1) {
          const col = targetCols[0];
          return qb.whereIn(col, rows.map((r) => r[col]));
        }
        return qb.where(function () {
          for (const row of rows) {
            this.orWhere(function () {
              for (const c of targetCols) {
                this.where(c, row[c]);
              }
            });
          }
        });
      };

      const insertSchema = validate ? getInsertSchema(model) : null;
      const estimatedCols = Math.max(
        Object.keys(dataArray[0] || {}).length + 3,
        model.columns ? model.columns.size : 1
      );
      const safeChunk = calculateSafeChunkSize(activeKnex, estimatedCols, userChunkSize);

      let mergeCols = customUpdateCols;
      if (Array.isArray(mergeCols) && immutableOwnershipCols.size > 0) {
        mergeCols = mergeCols.filter((k) => !immutableOwnershipCols.has(k));
      } else if (mergeCols && typeof mergeCols === 'object' && immutableOwnershipCols.size > 0) {
        const sanitizedMerge = {};
        for (const [k, v] of Object.entries(mergeCols)) {
          if (!immutableOwnershipCols.has(k)) {
            sanitizedMerge[k] = v;
          }
        }
        mergeCols = sanitizedMerge;
      }

      const allResults = returning ? [] : null;
      const fallbackRows = returning ? [] : null;
      const updatedCol = model.scopes.timestamps
        ? (model._updatedCol || ((model.columns && model.columns.has('updatedAt')) ? 'updatedAt' : 'updated_at'))
        : null;

      // Stream-process chunk by chunk
      for (let offset = 0; offset < dataArray.length; offset += safeChunk) {
        const end = Math.min(offset + safeChunk, dataArray.length);
        const chunkLen = end - offset;
        const chunkPrepared = new Array(chunkLen);

        for (let j = 0; j < chunkLen; j++) {
          const item = dataArray[offset + j];
          const ctx = anyHook ? createEventContext(model.name, 'upsert', hookTrx) : null;
          let workingData = hasBeforeVal || !validate ? { ...item } : item;

          if (hasBeforeVal) {
            await ModelEvents.emitAsync(model.name, Hooks.BEFORE_VALIDATION, workingData, ctx);
            if (ctx.isCancelled) {
              throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_VALIDATION);
            }
          }

          const validatedData = validate ? insertSchema.parse(workingData) : workingData;

          if (hasAfterVal) {
            ModelEvents.emit(model.name, Hooks.AFTER_VALIDATION, validatedData, ctx);
          }
          if (hasBeforeSave) {
            await ModelEvents.emitAsync(model.name, Hooks.BEFORE_SAVE, validatedData, ctx);
            if (ctx.isCancelled) {
              throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_SAVE);
            }
          }

          let insertData = applyInsertModifiersInPlace(validatedData, scopeContext, model);
          if (updatedCol) {
            insertData[updatedCol] = new Date();
          }
          if (model.rls) {
            insertData = await applyInsertRls(insertData, scopeContext, model);
          }
          await checkUpdateRls(insertData, scopeContext, model);

          if (hasJson) {
            serializeJsonFieldsInPlace(insertData, jsonColumns);
          }

          chunkPrepared[j] = insertData;
        }

        if (!mergeCols) {
          const sampleKeys = Object.keys(chunkPrepared[0] || {});
          mergeCols = sampleKeys.filter(
            (k) => !targetCols.includes(k) && k !== 'created_at' && k !== 'createdAt' && !immutableOwnershipCols.has(k)
          );
        }

        // Prevent cross-user / cross-tenant / RLS-forbidden / soft-deleted conflict overwrite & data leak via .returning('*')
        if (needsConflictCheck) {
          const rowsWithTargets = chunkPrepared.filter((row) =>
            targetCols.every((c) => row[c] !== undefined && row[c] !== null)
          );
          if (rowsWithTargets.length > 0) {
            const existingRows = await applyTargetFilter(
              activeKnex(model.table).select(targetCols),
              rowsWithTargets
            );
            if (existingRows.length > 0) {
              const allowedRows = await applyTargetFilter(
                applyScopes(activeKnex(model.table), scopeContext, model, 'update').select(targetCols),
                rowsWithTargets
              );
              const allowedKeys = new Set(
                allowedRows.map((row) => targetCols.map((c) => String(row[c])).join('\u0000'))
              );

              for (const existingRow of existingRows) {
                const k = targetCols.map((c) => String(existingRow[c])).join('\u0000');
                if (!allowedKeys.has(k)) {
                  const { ForbiddenError } = require('../errors');
                  throw new ForbiddenError(
                    `Cannot upsert conflicting ${model.name} owned by another user or tenant or blocked by policy`
                  );
                }
              }
            }
          }
        }

        let query = activeKnex(model.table).insert(chunkPrepared).onConflict(target);
        if (Array.isArray(mergeCols) || typeof mergeCols === 'object') {
          query = query.merge(mergeCols);
        } else {
          query = query.merge();
        }

        let res = [];
        const returningMode = getCachedReturningMode(activeKnex);
        if (returningMode === 'none') {
          try {
            res = await query;
          } catch (finalErr) {
            throw normalizeDbError(finalErr, model.name);
          }
        } else {
          try {
            res = await query.returning('*');
            if (!returningMode) setCachedReturningMode(activeKnex, 'full');
          } catch (upsertErr) {
            if (isConstraintDbError(upsertErr)) throw normalizeDbError(upsertErr, model.name);
            try {
              res = await query;
              setCachedReturningMode(activeKnex, 'none');
            } catch (finalErr) {
              throw normalizeDbError(finalErr, model.name);
            }
          }
        }

        if (returning) {
          if (Array.isArray(res) && res.length > 0) {
            for (let k = 0; k < res.length; k++) {
              const r = res[k];
              if (hasJson && r && typeof r === 'object') {
                deserializeJsonFields(r, jsonColumns);
              }
              allResults.push(r);
            }
          } else {
            for (let j = 0; j < chunkPrepared.length; j++) {
              fallbackRows.push(chunkPrepared[j]);
            }
          }
        }
      }

      if (cacheLayer && cacheLayer.strategyFor(model)) {
        cacheLayer.scheduleInvalidate(hookTrx, [`model:${model.name}`, `table:${model.table}`]);
      }

      if (!returning) return [];
      return allResults.length > 0 ? allResults : fallbackRows;
    };

    if (transaction && !hasAmbientTransaction(knex)) {
      return runTransaction(knex, (trxCtx) => executeUpsertBatch(trxCtx.trx), scopeContext, cacheLayer);
    }

    return executeUpsertBatch(getActiveKnex());
  }

  /**
   * Update a record by primary key
   * @param {number|string} id - Primary key value
   * @param {Object} data - Data to update
   * @returns {Promise<Object|null>}
   */
  async function update(id, data) {
    const hasBeforeVal = ModelEvents.hasListeners(model.name, Hooks.BEFORE_VALIDATION);
    const hasAfterVal = ModelEvents.hasListeners(model.name, Hooks.AFTER_VALIDATION);
    const hasBeforeSave = ModelEvents.hasListeners(model.name, Hooks.BEFORE_SAVE);
    const hasBeforeUpdate = ModelEvents.hasListeners(model.name, Hooks.BEFORE_UPDATE);
    const hasAfterUpdate = ModelEvents.hasListeners(model.name, Hooks.AFTER_UPDATE);
    const hasAfterSave = ModelEvents.hasListeners(model.name, Hooks.AFTER_SAVE);
    const anyHook = hasBeforeVal || hasAfterVal || hasBeforeSave || hasBeforeUpdate || hasAfterUpdate || hasAfterSave;
    const ctx = anyHook ? createEventContext(model.name, 'update', getHookTrx()) : null;

    // Omit primaryKey without `delete` (avoids V8 dictionary-mode transition)
    const pk = model.primaryKey;
    let workingData;
    if (data && typeof data === 'object' && (hasBeforeVal || pk in data)) {
      workingData = {};
      for (const k in data) {
        if (k !== pk && Object.prototype.hasOwnProperty.call(data, k)) {
          workingData[k] = data[k];
        }
      }
    } else {
      workingData = data;
    }

    if (hasBeforeVal) {
      await ModelEvents.emitAsync(model.name, Hooks.BEFORE_VALIDATION, workingData, ctx);
      if (ctx.isCancelled) {
        throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_VALIDATION);
      }
    }

    // Check RLS update invariants
    checkUpdateRls(workingData, scopeContext, model);

    // Validate with Zod schema (partial for update) — returns a fresh Zod-owned object
    const validated = getPartialSchema(model).parse(workingData);

    if (hasAfterVal) {
      ModelEvents.emit(model.name, Hooks.AFTER_VALIDATION, validated, ctx);
    }

    if (hasBeforeSave) {
      await ModelEvents.emitAsync(model.name, Hooks.BEFORE_SAVE, validated, ctx);
      if (ctx.isCancelled) {
        throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_SAVE);
      }
    }

    if (hasBeforeUpdate) {
      await ModelEvents.emitAsync(model.name, Hooks.BEFORE_UPDATE, validated, ctx);
      if (ctx.isCancelled) {
        throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_UPDATE);
      }
    }

    // Apply update modifiers (timestamps) — avoid extra clone & dictionary-mode `delete`
    const updateData = pk in validated
      ? (() => {
          const clean = {};
          for (const k in validated) {
            if (k !== pk && Object.prototype.hasOwnProperty.call(validated, k)) {
              clean[k] = validated[k];
            }
          }
          return applyUpdateModifiers(clean, model);
        })()
      : applyUpdateModifiers(validated, model);

    // Optimistic locking check
    const versionCol = model._versionCol || 'version';
    const hasExplicitVersion =
      model.optimisticLock &&
      workingData &&
      workingData[versionCol] !== undefined &&
      workingData[versionCol] !== null;
    const expectedVersion = hasExplicitVersion ? Number(workingData[versionCol]) : null;
    if (model.optimisticLock) {
      if (hasExplicitVersion) {
        updateData[versionCol] = expectedVersion + 1;
      } else {
        updateData[versionCol] = getActiveKnex().raw('?? + 1', [versionCol]);
      }
    }

    // Serialize JSON fields in-place on the fresh updateData object
    if (hasJson) {
      serializeJsonFieldsInPlace(updateData, jsonColumns);
    }

    // Update the record using cached dialect RETURNING support
    let record = null;
    const activeKnex = getActiveKnex();

    const buildUpdateQuery = () => {
      let q = baseQuery('update', updateData).where(pk, id);
      if (hasExplicitVersion) {
        q = q.where(versionCol, expectedVersion);
      }
      return q.update(updateData);
    };

    const updateResult = await executeUpdateWithReturning(activeKnex, buildUpdateQuery, model.name);

    if (Array.isArray(updateResult)) {
      if (updateResult.length === 0) {
        if (hasExplicitVersion) {
          const existing = await findById(id, {}, false);
          if (existing) {
            throw new OptimisticLockError(
              `${model.name}#${id} version conflict (expected ${expectedVersion}, found ${existing[versionCol]})`,
              { model: model.name, recordId: id, expectedVersion }
            );
          }
        }
        return null;
      }
      const firstRow = updateResult[0];
      let hasFullRow = false;
      if (firstRow && typeof firstRow === 'object') {
        const minKeys = model.columns ? Math.min(model.columns.size, 2) : 2;
        let seenKeys = 0;
        for (const k in firstRow) {
          if (Object.prototype.hasOwnProperty.call(firstRow, k)) {
            seenKeys++;
            if (seenKeys >= minKeys) {
              hasFullRow = true;
              break;
            }
          }
        }
      }

      if (hasFullRow) {
        record = firstRow;
        if (hasJson) {
          deserializeJsonFields(record, jsonColumns);
        }
      } else {
        record = await findById(id, {}, false);
      }
    } else {
      if (updateResult === 0) {
        if (hasExplicitVersion) {
          const existing = await findById(id, {}, false);
          if (existing) {
            throw new OptimisticLockError(
              `${model.name}#${id} version conflict (expected ${expectedVersion}, found ${existing[versionCol]})`,
              { model: model.name, recordId: id, expectedVersion }
            );
          }
        }
        return null;
      }
      record = await findById(id, {}, false);
    }

    // Emit afterUpdate
    ModelEvents.emit(model.name, Hooks.AFTER_UPDATE, record, ctx);

    // Emit afterSave
    ModelEvents.emit(model.name, Hooks.AFTER_SAVE, record, ctx);

    return record;
  }

  /**
   * Update records matching conditions
   * @param {Object} conditions - Where conditions
   * @param {Object} data - Data to update
   * @returns {Promise<number>} Number of updated records
   */
  async function updateWhere(conditions, data) {
    checkUpdateRls(data, scopeContext, model);
    // Validate with Zod schema (partial for update)
    const validated = getPartialSchema(model).parse(data);

    // Apply update modifiers (timestamps)
    let updateData = applyUpdateModifiers(validated, model);

    // Serialize JSON fields
    updateData = serializeJsonFields(updateData, jsonColumns);

    let qb = baseQuery('update', updateData);
    
    for (const [key, value] of Object.entries(conditions)) {
      qb = qb.where(key, value);
    }

    const updated = await qb.update(updateData);
    if (cacheLayer && updated > 0 && cacheLayer.strategyFor(model)) {
      cacheLayer.scheduleInvalidate(getHookTrx(), [`model:${model.name}`, `table:${model.table}`]);
    }
    return updated;
  }

  /**
   * Cascade soft-delete child records using level-by-level BFS whereIn batching.
   * Selects only PK/keys when no user AFTER_DELETE listeners exist, and re-applies
   * tenant/RLS scopes on every BFS read and write.
   *
   * @param {import('./types').ModelDefinition} rootModel
   * @param {Object} rootRecord
   * @param {Date} deletedAt
   * @param {Object} [options={}]
   */
  async function cascadeSoftDelete(rootModel, rootRecord, deletedAt, options = {}) {
    const rootPk = rootRecord[rootModel.primaryKey];
    if (rootPk === undefined || rootPk === null) return;

    const visited = new Set([`${rootModel.name}:${rootPk}`]);
    const queue = [{ model: rootModel, records: [rootRecord] }];
    const activeKnex = getActiveKnex();
    const hookTrx = getHookTrx();
    const invalidatedModels = new Set();

    while (queue.length > 0) {
      const { model: currentModel, records: parentRecords } = queue.shift();

      for (const relation of Object.values(currentModel.relations || {})) {
        if (!['hasMany', 'hasOne'].includes(relation.type)) continue;
        if (!isCascadeEnabled(relation, 'delete')) continue;

        let relatedModel;
        try {
          relatedModel = resolveRelationModel(relation);
        } catch {
          continue;
        }
        if (!relatedModel || !relatedModel.scopes.softDelete) continue;

        const localKey = relation.localKey || currentModel.primaryKey;
        const foreignKey = relation.foreignKey;
        const parentValsSet = new Set();
        for (let i = 0; i < parentRecords.length; i++) {
          const v = parentRecords[i][localKey];
          if (v !== undefined && v !== null) parentValsSet.add(v);
        }
        if (parentValsSet.size === 0) continue;

        const parentVals = Array.from(parentValsSet);
        const deletedCol = getSoftDeleteColumn(relatedModel);
        const needsFullRows = hasNonCacheListeners(relatedModel.name, Hooks.AFTER_DELETE);
        const selectCols = needsFullRows
          ? ['*']
          : getMinimalCascadeSelectCols(relatedModel, 'delete');

        const parentChunks = chunkArray(parentVals, calculateSafeChunkSize(activeKnex, 1));
        const unvisitedChildren = [];
        for (const parentChunk of parentChunks) {
          let childQuery = activeKnex(relatedModel.table)
            .whereIn(foreignKey, parentChunk)
            .whereNull(deletedCol);
          childQuery = applyTenantScope(childQuery, scopeContext, relatedModel);
          childQuery = applyRlsScope(childQuery, scopeContext, relatedModel, 'delete');

          const rows = await childQuery.select(selectCols);
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const childPk = row[relatedModel.primaryKey];
            if (childPk === undefined || childPk === null) continue;
            const visitKey = `${relatedModel.name}:${childPk}`;
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);
            unvisitedChildren.push(row);
          }
        }

        if (unvisitedChildren.length === 0) continue;

        const childIds = unvisitedChildren.map((c) => c[relatedModel.primaryKey]);
        const idChunks = chunkArray(childIds, calculateSafeChunkSize(activeKnex, 1));
        const softDelPayload = getSoftDeleteData(deletedAt, relatedModel);
        for (const idChunk of idChunks) {
          let updateQb = activeKnex(relatedModel.table)
            .whereIn(relatedModel.primaryKey, idChunk)
            .whereNull(deletedCol);
          updateQb = applyTenantScope(updateQb, scopeContext, relatedModel);
          updateQb = applyRlsScope(updateQb, scopeContext, relatedModel, 'delete');
          await updateQb.update(softDelPayload);
        }

        if (needsFullRows) {
          for (let i = 0; i < unvisitedChildren.length; i++) {
            const childCtx = createEventContext(relatedModel.name, 'delete', hookTrx);
            ModelEvents.emit(relatedModel.name, Hooks.AFTER_DELETE, unvisitedChildren[i], childCtx);
          }
        } else if (cacheLayer && !invalidatedModels.has(relatedModel.name) && cacheLayer.strategyFor(relatedModel)) {
          invalidatedModels.add(relatedModel.name);
          cacheLayer.scheduleInvalidate(hookTrx, [`model:${relatedModel.name}`, `table:${relatedModel.table}`]);
        }

        if (hasCascadeRelations(relatedModel, 'delete')) {
          queue.push({ model: relatedModel, records: unvisitedChildren });
        }
      }
    }
  }

  /**
   * Cascade hard-delete child records using BFS discovery (top-down whereIn batching)
   * followed by bottom-up deletion (leaves first) to satisfy FK constraints.
   * Selects only PK/keys when no user AFTER_DELETE listeners exist, and re-applies
   * tenant/RLS scopes on every BFS read and write.
   *
   * @param {import('./types').ModelDefinition} rootModel
   * @param {Object} rootRecord
   * @param {Object} [options={}]
   */
  async function cascadeHardDelete(rootModel, rootRecord, options = {}) {
    const rootPk = rootRecord[rootModel.primaryKey];
    if (rootPk === undefined || rootPk === null) return;

    const visited = new Set([`${rootModel.name}:${rootPk}`]);
    const queue = [{ model: rootModel, records: [rootRecord] }];
    const levelsToDelete = [];
    const activeKnex = getActiveKnex();
    const hookTrx = getHookTrx();

    // Phase 1: BFS top-down discovery
    while (queue.length > 0) {
      const { model: currentModel, records: parentRecords } = queue.shift();

      for (const relation of Object.values(currentModel.relations || {})) {
        if (!['hasMany', 'hasOne'].includes(relation.type)) continue;
        if (!isCascadeEnabled(relation, 'delete')) continue;

        let relatedModel;
        try {
          relatedModel = resolveRelationModel(relation);
        } catch {
          continue;
        }
        if (!relatedModel) continue;

        const localKey = relation.localKey || currentModel.primaryKey;
        const foreignKey = relation.foreignKey;
        const parentValsSet = new Set();
        for (let i = 0; i < parentRecords.length; i++) {
          const v = parentRecords[i][localKey];
          if (v !== undefined && v !== null) parentValsSet.add(v);
        }
        if (parentValsSet.size === 0) continue;

        const parentVals = Array.from(parentValsSet);
        const needsFullRows = hasNonCacheListeners(relatedModel.name, Hooks.AFTER_DELETE);
        const selectCols = needsFullRows
          ? ['*']
          : getMinimalCascadeSelectCols(relatedModel, 'delete');

        const parentChunks = chunkArray(parentVals, calculateSafeChunkSize(activeKnex, 1));
        const unvisitedChildren = [];
        for (const parentChunk of parentChunks) {
          let childQuery = activeKnex(relatedModel.table)
            .whereIn(foreignKey, parentChunk);
          childQuery = applyTenantScope(childQuery, scopeContext, relatedModel);
          childQuery = applyRlsScope(childQuery, scopeContext, relatedModel, 'delete');

          const rows = await childQuery.select(selectCols);
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const childPk = row[relatedModel.primaryKey];
            if (childPk === undefined || childPk === null) continue;
            const visitKey = `${relatedModel.name}:${childPk}`;
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);
            unvisitedChildren.push(row);
          }
        }

        if (unvisitedChildren.length === 0) continue;

        levelsToDelete.push({
          model: relatedModel,
          records: unvisitedChildren,
          needsFullRows,
        });

        if (hasCascadeRelations(relatedModel, 'delete')) {
          queue.push({ model: relatedModel, records: unvisitedChildren });
        }
      }
    }

    // Phase 2: Delete bottom-up (leaves first) to satisfy foreign key constraints
    const invalidatedModels = new Set();
    for (let i = levelsToDelete.length - 1; i >= 0; i--) {
      const { model: targetModel, records, needsFullRows } = levelsToDelete[i];
      const childIds = records.map((c) => c[targetModel.primaryKey]);
      const idChunks = chunkArray(childIds, calculateSafeChunkSize(activeKnex, 1));
      for (const idChunk of idChunks) {
        let delQb = activeKnex(targetModel.table)
          .whereIn(targetModel.primaryKey, idChunk);
        delQb = applyTenantScope(delQb, scopeContext, targetModel);
        delQb = applyRlsScope(delQb, scopeContext, targetModel, 'delete');
        await delQb.delete();
      }

      if (needsFullRows) {
        for (let j = 0; j < records.length; j++) {
          const childCtx = createEventContext(targetModel.name, 'delete', hookTrx);
          ModelEvents.emit(targetModel.name, Hooks.AFTER_DELETE, records[j], childCtx);
        }
      } else if (cacheLayer && !invalidatedModels.has(targetModel.name) && cacheLayer.strategyFor(targetModel)) {
        invalidatedModels.add(targetModel.name);
        cacheLayer.scheduleInvalidate(hookTrx, [`model:${targetModel.name}`, `table:${targetModel.table}`]);
      }
    }
  }

  /**
   * Cascade restore child records using level-by-level BFS whereIn batching.
   * Selects only PK/keys (and deletedCol) when no user AFTER_RESTORE listeners exist,
   * and re-applies tenant/RLS scopes on every BFS read and write.
   *
   * @param {import('./types').ModelDefinition} rootModel
   * @param {Object} trashedRecord
   * @param {Date|string|number} parentDeletedAt
   * @param {Object} [options={}]
   */
  async function cascadeRestore(rootModel, trashedRecord, parentDeletedAt, options = {}) {
    const rootPk = trashedRecord[rootModel.primaryKey];
    if (rootPk === undefined || rootPk === null) return;

    const visited = new Set([`${rootModel.name}:${rootPk}`]);
    const queue = [{ model: rootModel, records: [trashedRecord], deletedAt: parentDeletedAt }];
    const activeKnex = getActiveKnex();
    const hookTrx = getHookTrx();
    const invalidatedModels = new Set();

    while (queue.length > 0) {
      const { model: currentModel, records: parentRecords, deletedAt: levelDeletedAt } = queue.shift();

      for (const relation of Object.values(currentModel.relations || {})) {
        if (!['hasMany', 'hasOne'].includes(relation.type)) continue;
        if (!isCascadeEnabled(relation, 'restore')) continue;

        let relatedModel;
        try {
          relatedModel = resolveRelationModel(relation);
        } catch {
          continue;
        }
        if (!relatedModel || !relatedModel.scopes.softDelete) continue;

        const localKey = relation.localKey || currentModel.primaryKey;
        const foreignKey = relation.foreignKey;
        const parentValsSet = new Set();
        for (let i = 0; i < parentRecords.length; i++) {
          const v = parentRecords[i][localKey];
          if (v !== undefined && v !== null) parentValsSet.add(v);
        }
        if (parentValsSet.size === 0) continue;

        const parentVals = Array.from(parentValsSet);
        const deletedCol = getSoftDeleteColumn(relatedModel);
        const needsFullRows = hasNonCacheListeners(relatedModel.name, Hooks.AFTER_RESTORE);
        const selectCols = needsFullRows
          ? ['*']
          : getMinimalCascadeSelectCols(relatedModel, 'restore', deletedCol);

        const parentChunks = chunkArray(parentVals, calculateSafeChunkSize(activeKnex, 1));
        const unvisitedChildren = [];
        for (const parentChunk of parentChunks) {
          let childQuery = activeKnex(relatedModel.table)
            .whereIn(foreignKey, parentChunk)
            .whereNotNull(deletedCol);
          childQuery = applyTenantScope(childQuery, scopeContext, relatedModel);
          childQuery = applyRlsScope(childQuery, scopeContext, relatedModel, 'update');

          // Selective restore by matching deletion timestamp
          if (!options.allChildren && levelDeletedAt != null) {
            childQuery = childQuery.where(deletedCol, levelDeletedAt);
          }

          const rows = await childQuery.select(selectCols);
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const childPk = row[relatedModel.primaryKey];
            if (childPk === undefined || childPk === null) continue;
            const visitKey = `${relatedModel.name}:${childPk}`;
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);
            unvisitedChildren.push(row);
          }
        }

        if (unvisitedChildren.length === 0) continue;

        const childIds = unvisitedChildren.map((c) => c[relatedModel.primaryKey]);
        const idChunks = chunkArray(childIds, calculateSafeChunkSize(activeKnex, 1));
        const restorePayload = getRestoreData(relatedModel);
        for (const idChunk of idChunks) {
          let updateQb = activeKnex(relatedModel.table)
            .whereIn(relatedModel.primaryKey, idChunk)
            .whereNotNull(deletedCol);
          updateQb = applyTenantScope(updateQb, scopeContext, relatedModel);
          updateQb = applyRlsScope(updateQb, scopeContext, relatedModel, 'update');
          await updateQb.update(restorePayload);
        }

        if (needsFullRows) {
          for (let i = 0; i < unvisitedChildren.length; i++) {
            const child = unvisitedChildren[i];
            const childCtx = createEventContext(relatedModel.name, 'restore', hookTrx);
            ModelEvents.emit(relatedModel.name, Hooks.AFTER_RESTORE, { ...child, [deletedCol]: null, deleted_at: null }, childCtx);
          }
        } else if (cacheLayer && !invalidatedModels.has(relatedModel.name) && cacheLayer.strategyFor(relatedModel)) {
          invalidatedModels.add(relatedModel.name);
          cacheLayer.scheduleInvalidate(hookTrx, [`model:${relatedModel.name}`, `table:${relatedModel.table}`]);
        }

        if (hasCascadeRelations(relatedModel, 'restore')) {
          const nextDeletedAt = levelDeletedAt != null
            ? levelDeletedAt
            : (unvisitedChildren[0]?.[deletedCol] || null);
          queue.push({ model: relatedModel, records: unvisitedChildren, deletedAt: nextDeletedAt });
        }
      }
    }
  }

  /**
   * Internal delete implementation (runs inside active transaction if cascading)
   */
  async function delImpl(id, options = {}) {
    const ctx = createEventContext(model.name, 'delete', getHookTrx());

    // Get the record using 'delete' action scope so RLS delete policy is enforced BEFORE hooks & cascading
    const record = await baseQuery('delete').where(model.primaryKey, id).first();
    if (!record) {
      return false;
    }
    if (hasJson) {
      deserializeJsonFields(record, jsonColumns);
    }

    // Emit beforeDelete
    if (ModelEvents.hasListeners(model.name, Hooks.BEFORE_DELETE)) {
      await ModelEvents.emitAsync(model.name, Hooks.BEFORE_DELETE, record, ctx);
      if (ctx.isCancelled) {
        throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_DELETE);
      }
    }

    let success = false;
    const deletedAt = (options && options.deletedAt instanceof Date) ? options.deletedAt : new Date();

    // Soft delete if enabled
    if (model.scopes.softDelete) {
      const updated = await baseQuery('delete')
        .where(model.primaryKey, id)
        .update(getSoftDeleteData(deletedAt, model));
      success = updated > 0;

      if (success) {
        if (!options || options.cascade !== false) {
          await cascadeSoftDelete(model, record, deletedAt, options);
        }

        // Emit afterDelete (cache listener handles smart/auto + commit-deferred invalidation)
        ModelEvents.emit(model.name, Hooks.AFTER_DELETE, record, ctx);
      }
    } else {
      // Hard delete
      // Cascade hard-delete child records first to satisfy FK constraints
      if (!options || options.cascade !== false) {
        await cascadeHardDelete(model, record, options);
      }

      const deleted = await baseQuery('delete')
        .where(model.primaryKey, id)
        .delete();
      success = deleted > 0;

      if (success) {
        // Emit afterDelete (cache listener handles smart/auto + commit-deferred invalidation)
        ModelEvents.emit(model.name, Hooks.AFTER_DELETE, record, ctx);
      }
    }

    return success;
  }

  /**
   * Delete a record by primary key (soft delete if enabled, with transactional BFS relation cascading)
   * @param {number|string} id - Primary key value
   * @param {Object} [options={}] - Delete options ({ cascade?: boolean, deletedAt?: Date })
   * @returns {Promise<boolean>}
   */
  async function del(id, options = {}) {
    const shouldCascade = (!options || options.cascade !== false) && hasCascadeRelations(model, 'delete');
    if (shouldCascade && !hasAmbientTransaction(knex)) {
      return runTransaction(knex, () => delImpl(id, options), scopeContext, cacheLayer);
    }
    return delImpl(id, options);
  }

  /**
   * Internal forceDelete implementation (runs inside active transaction if cascading)
   */
  async function forceDeleteImpl(id, options = {}) {
    const deleteScope = { ...scopeContext, withTrashed: true };
    let lookupQb = getActiveKnex()(model.table).where(model.primaryKey, id);
    lookupQb = applyScopes(lookupQb, deleteScope, model, 'delete');
    const record = await lookupQb.first();

    if (!record) {
      return false;
    }

    if (!options || options.cascade !== false) {
      await cascadeHardDelete(model, record, options);
    }

    // Bypass soft delete scope, while preserving tenant & RLS delete policies
    let qb = getActiveKnex()(model.table).where(model.primaryKey, id);
    qb = applyScopes(qb, deleteScope, model, 'delete');
    const deleted = await qb.delete();

    if (cacheLayer && deleted > 0) {
      const strat = cacheLayer.strategyFor(model);
      if (strat) {
        const tags = cacheLayer.tagsForMutation(model, strat, 'delete', record);
        cacheLayer.scheduleInvalidate(getHookTrx(), tags);
      }
    }
    return deleted > 0;
  }

  /**
   * Force delete a record (bypass soft delete, with transactional BFS cascading to related models)
   * @param {number|string} id - Primary key value
   * @param {Object} [options={}] - Force delete options ({ cascade?: boolean })
   * @returns {Promise<boolean>}
   */
  async function forceDelete(id, options = {}) {
    const shouldCascade = (!options || options.cascade !== false) && hasCascadeRelations(model, 'delete');
    if (shouldCascade && !hasAmbientTransaction(knex)) {
      return runTransaction(knex, () => forceDeleteImpl(id, options), scopeContext, cacheLayer);
    }
    return forceDeleteImpl(id, options);
  }

  /**
   * Internal restore implementation (runs inside active transaction if cascading)
   */
  async function restoreImpl(id, options = {}) {
    if (!model.scopes.softDelete) {
      throw new Error(`Model "${model.name}" does not have soft delete enabled`);
    }

    const ctx = createEventContext(model.name, 'restore', getHookTrx());

    const deletedCol = getSoftDeleteColumn(model);
    const restoreScope = { ...scopeContext, onlyTrashed: true };

    // Get the trashed record for hooks (enforcing tenant & RLS update policies)
    let trashedQb = getActiveKnex()(model.table).where(model.primaryKey, id);
    trashedQb = applyScopes(trashedQb, restoreScope, model, 'update');
    const trashedRecord = await trashedQb.first();

    if (!trashedRecord) {
      return null;
    }

    // Emit beforeRestore
    if (ModelEvents.hasListeners(model.name, Hooks.BEFORE_RESTORE)) {
      await ModelEvents.emitAsync(model.name, Hooks.BEFORE_RESTORE, trashedRecord, ctx);
      if (ctx.isCancelled) {
        throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_RESTORE);
      }
    }

    // Update trashed record while enforcing tenant & RLS update policies
    let updateQb = getActiveKnex()(model.table).where(model.primaryKey, id);
    updateQb = applyScopes(updateQb, restoreScope, model, 'update');
    const updated = await updateQb.update(getRestoreData(model));

    if (updated === 0) {
      return null;
    }

    if (!options || options.cascade !== false) {
      const parentDeletedAt = trashedRecord[deletedCol] || trashedRecord.deleted_at;
      await cascadeRestore(model, trashedRecord, parentDeletedAt, options);
    }

    const record = await findById(id, {}, false);

    // Emit afterRestore (cache listener handles smart/auto + commit-deferred invalidation)
    ModelEvents.emit(model.name, Hooks.AFTER_RESTORE, record, ctx);

    return record;
  }

  /**
   * Restore a soft-deleted record (with transactional selective BFS cascading restore)
   * @param {number|string} id - Primary key value
   * @param {Object} [options={}] - Restore options ({ cascade?: boolean, allChildren?: boolean })
   * @returns {Promise<Object|null>}
   */
  async function restore(id, options = {}) {
    if (!model.scopes.softDelete) {
      throw new Error(`Model "${model.name}" does not have soft delete enabled`);
    }
    const shouldCascade = (!options || options.cascade !== false) && hasCascadeRelations(model, 'restore');
    if (shouldCascade && !hasAmbientTransaction(knex)) {
      return runTransaction(knex, () => restoreImpl(id, options), scopeContext, cacheLayer);
    }
    return restoreImpl(id, options);
  }

  /**
   * Get a query builder for this model
   * @returns {import('./query-builder').QueryBuilder}
   */
  function query() {
    return createQueryBuilder(model, getActiveKnex(), { ...scopeContext }, cacheLayer);
  }

  /**
   * Execute a raw query
   * @param {string} sql - SQL query
   * @param {Array} [bindings=[]] - Query bindings
   * @returns {Promise<Object[]>}
   */
  async function raw(sql, bindings = []) {
    const result = await getActiveKnex().raw(sql, bindings);
    // Normalize result across database drivers
    return result.rows || result;
  }

  /**
   * Count records
   * @param {Object} [conditions={}] - Where conditions
   * @returns {Promise<number>}
   */
  async function count(conditions = {}) {
    let qb = baseQuery();

    for (const [key, value] of Object.entries(conditions)) {
      qb = qb.where(key, value);
    }

    const result = await qb.count('* as count').first();
    return parseInt(result?.count || 0, 10);
  }

  /**
   * Check if a record exists
   * @param {Object} conditions - Where conditions
   * @returns {Promise<boolean>}
   */
  async function exists(conditions = {}) {
    let qb = query();
    if (conditions && typeof conditions === 'object') {
      qb = qb.where(conditions);
    }
    return qb.exists();
  }

  /**
   * Get query builder with relations to eager load
   * Helper for common pattern: query().with(...).list()
   * @param {string[]} relations - Relations to load
   * @returns {import('./query-builder').QueryBuilder}
   */
  function withRelations(...relations) {
    return query().with(...relations);
  }

  /**
   * Find records matching conditions (with optional relations to eager load)
   * @param {Object} [conditions={}] - WHERE conditions
   * @param {import('./types').FindOptions} [options={}] - Find options
   * @returns {Promise<Object[]>}
   */
  async function find(conditions = {}, options = {}) {
    if (!conditions || Object.keys(conditions).length === 0) {
      return findAll(options);
    }
    const withs = options.include || options.with || [];
    let qb = query().where(conditions);
    if (withs.length > 0) {
      qb = qb.with(withs);
    }
    if (options.select && options.select.length > 0) {
      qb = qb.select(options.select);
    }
    if (options.limit !== undefined) {
      qb = qb.limit(options.limit);
    }
    if (options.offset !== undefined) {
      qb = qb.offset(options.offset);
    }
    return qb.list();
  }

  /**
   * Search records using Full-Text / Keyword Search
   * @param {string} term - Search query
   * @param {string|string[]} [columns] - Columns to search
   * @param {Object} [options] - Search options
   * @returns {import('./query-builder').QueryBuilder}
   */
  function search(term, columns, options) {
    return query().search(term, columns, options);
  }

  async function increment(id, column, amount = 1) {
    const n = await query().where(model.primaryKey, id).increment(column, amount);
    if (n === 0) return null;
    return findById(id, {}, false);
  }

  async function decrement(id, column, amount = 1) {
    const n = await query().where(model.primaryKey, id).decrement(column, amount);
    if (n === 0) return null;
    return findById(id, {}, false);
  }

  async function findOrCreate(conditions, defaults = {}) {
    const existing = await findOne(conditions);
    if (existing) return existing;
    try {
      return await create({ ...conditions, ...defaults });
    } catch (err) {
      if (err instanceof UniqueConstraintError) {
        const raced = await findOne(conditions);
        if (raced) return raced;
      }
      throw err;
    }
  }

  async function updateOrCreate(conditions, values = {}) {
    const existing = await findOne(conditions);
    if (existing) {
      const updated = await update(existing[model.primaryKey], values);
      return updated || existing;
    }
    try {
      return await create({ ...conditions, ...values });
    } catch (err) {
      if (err instanceof UniqueConstraintError) {
        const raced = await findOne(conditions);
        if (raced) {
          return (await update(raced[model.primaryKey], values)) || raced;
        }
      }
      throw err;
    }
  }

  // Records returned to callers serialize without the model's hidden columns (see ./hidden).
  // Fast-path: when model declares neither hidden columns nor relations, skip wrapping all 16
  // methods altogether (zero closure allocations & zero wrapper frame overhead).
  const hasHiddenOrRelations =
    (Array.isArray(model.hidden) && model.hidden.length > 0) ||
    (model.relations != null && Object.keys(model.relations).length > 0);

  const withHidden = hasHiddenOrRelations
    ? (fn) => function hiddenAwareWrapper() {
        if (model._hiddenPlan && model._hiddenPlan.hasHiddenInGraph === false) {
          return fn.apply(this, arguments);
        }
        return fn.apply(this, arguments).then((res) => applyHiddenSerialization(model, res));
      }
    : null;

  const wrap = withHidden || ((fn) => fn);

  return {
    findById: wrap(findById),
    findOne: wrap(findOne),
    findAll: wrap(findAll),
    find: wrap(find),
    create: wrap(create),
    createMany: wrap(createMany),
    createBatch: wrap(createBatch),
    upsert: wrap(upsert),
    upsertBatch: wrap(upsertBatch),
    update: wrap(update),
    updateWhere,
    increment: wrap(increment),
    decrement: wrap(decrement),
    findOrCreate: wrap(findOrCreate),
    updateOrCreate: wrap(updateOrCreate),
    delete: del,
    forceDelete,
    restore: wrap(restore),
    query,
    search,
    raw,
    count,
    exists,
    with: withRelations,
    include: withRelations,
    forUser: (user) => createRepository(model, knex, { ...scopeContext, user }, cacheLayer),
    withoutRls: () => createRepository(model, knex, { ...scopeContext, rlsDisabled: true }, cacheLayer),
    forTenant: (tenantId) => createRepository(model, knex, { ...scopeContext, tenantId }, cacheLayer),
    withoutTenant: () => createRepository(model, knex, { ...scopeContext, tenantDisabled: true }, cacheLayer),
    withContext: (customContext) => createRepository(model, knex, { ...scopeContext, ...customContext }, cacheLayer),
    getScopeContext: () => ({ ...scopeContext }),
    // Expose model for introspection
    model,
  };
}

module.exports = {
  createRepository,
};

