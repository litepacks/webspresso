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
  applyRlsScope,
  applyInsertRls,
  checkUpdateRls,
} = require('./scopes');
const { ensureArray } = require('./utils');
const { ModelEvents, createEventContext, Hooks, HookCancellationError } = require('./events');
const { getJsonColumns, serializeJsonFields, deserializeJsonFields } = require('./json-fields');
const { normalizeDbError, OptimisticLockError, UniqueConstraintError } = require('./errors');
const { getAmbientTransaction, hasAmbientTransaction, runTransaction } = require('./transaction');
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
    if (knex && (knex.isTransaction || typeof knex.commit === 'function')) {
      if (typeof knex.isCompleted === 'function' && knex.isCompleted()) {
        const ambientTrx = getAmbientTransaction();
        if (ambientTrx) return ambientTrx;
        return knex;
      }
      return knex;
    }
    const ambientTrx = getAmbientTransaction();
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
    const shouldEmit = emitEvents && (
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
    const shouldEmit = (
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
    const shouldEmit = (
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
    const ctx = createEventContext(model.name, 'create', getHookTrx());
    let workingData = { ...data };

    // Emit beforeValidation
    await ModelEvents.emitAsync(model.name, Hooks.BEFORE_VALIDATION, workingData, ctx);
    if (ctx.isCancelled) {
      throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_VALIDATION);
    }

    // Validate with Zod schema (only auto-managed fields like timestamps/id are optional)
    const validated = getInsertSchema(model).parse(workingData);

    // Emit afterValidation
    ModelEvents.emit(model.name, Hooks.AFTER_VALIDATION, validated, ctx);

    // Emit beforeSave (common for create and update)
    await ModelEvents.emitAsync(model.name, Hooks.BEFORE_SAVE, validated, ctx);
    if (ctx.isCancelled) {
      throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_SAVE);
    }

    // Emit beforeCreate
    await ModelEvents.emitAsync(model.name, Hooks.BEFORE_CREATE, validated, ctx);
    if (ctx.isCancelled) {
      throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_CREATE);
    }

    // Apply insert modifiers (timestamps, tenant)
    let insertData = applyInsertModifiers(validated, scopeContext, model);
    insertData = await applyInsertRls(insertData, scopeContext, model);

    if (model.optimisticLock) {
      const versionCol = model._versionCol || 'version';
      if (insertData[versionCol] === undefined || insertData[versionCol] === null) {
        insertData[versionCol] = 1;
      }
    }

    // Serialize JSON fields
    if (hasJson) {
      insertData = serializeJsonFields(insertData, jsonColumns);
    }

    // Insert and return the record
    let record = null;
    let insertedResult = null;

    try {
      insertedResult = await getActiveKnex()(model.table).insert(insertData).returning('*');
    } catch (insertErr) {
      if (isConstraintDbError(insertErr)) {
        throw normalizeDbError(insertErr, model.name);
      }
      try {
        insertedResult = await getActiveKnex()(model.table).insert(insertData).returning(model.primaryKey);
      } catch (fallbackErr) {
        if (isConstraintDbError(fallbackErr)) {
          throw normalizeDbError(fallbackErr, model.name);
        }
        try {
          insertedResult = await getActiveKnex()(model.table).insert(insertData);
        } catch (finalErr) {
          throw normalizeDbError(finalErr, model.name);
        }
      }
    }

    const firstRow = Array.isArray(insertedResult) ? insertedResult[0] : insertedResult;
    const hasFullRow = firstRow &&
      typeof firstRow === 'object' &&
      (model.columns ? Object.keys(firstRow).length >= Math.min(model.columns.size, 2) : Object.keys(firstRow).length > 1);

    if (hasFullRow) {
      record = { ...firstRow };
      if (hasJson) {
        deserializeJsonFields(record, jsonColumns);
      }
    } else {
      const insertedId = (firstRow && typeof firstRow === 'object') ? firstRow[model.primaryKey] : firstRow;
      record = await findById(insertedId, {}, false);
    }

    // Emit afterCreate
    ModelEvents.emit(model.name, Hooks.AFTER_CREATE, record, ctx);

    // Emit afterSave
    ModelEvents.emit(model.name, Hooks.AFTER_SAVE, record, ctx);

    // Invalidate cache
    if (cacheLayer) {
      cacheLayer.invalidateModelAll(model);
    }

    return record;
  }

  /**
   * Create multiple records in chunked batches with SQL variable limit protection
   * and atomic transaction rollback guarantees.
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

      // 1. Prepare, validate and serialize all rows
      const preparedRows = [];
      const eventContexts = [];

      for (let i = 0; i < dataArray.length; i++) {
        const item = dataArray[i];
        let workingData = { ...item };
        const ctx = hooks ? createEventContext(model.name, 'create', hookTrx) : null;
        if (ctx) eventContexts.push(ctx);

        if (hooks) {
          await ModelEvents.emitAsync(model.name, Hooks.BEFORE_VALIDATION, workingData, ctx);
          if (ctx.isCancelled) {
            throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_VALIDATION);
          }
        }

        let validatedData = workingData;
        if (validate) {
          validatedData = getInsertSchema(model).parse(workingData);
        }

        if (hooks) {
          ModelEvents.emit(model.name, Hooks.AFTER_VALIDATION, validatedData, ctx);
          await ModelEvents.emitAsync(model.name, Hooks.BEFORE_SAVE, validatedData, ctx);
          if (ctx.isCancelled) {
            throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_SAVE);
          }
          await ModelEvents.emitAsync(model.name, Hooks.BEFORE_CREATE, validatedData, ctx);
          if (ctx.isCancelled) {
            throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_CREATE);
          }
        }

        let insertData = applyInsertModifiers(validatedData, scopeContext, model);
        insertData = await applyInsertRls(insertData, scopeContext, model);
        if (hasJson) {
          insertData = serializeJsonFields(insertData, jsonColumns);
        }

        preparedRows.push(insertData);
      }

      // 2. Determine safe chunk size based on column count and dialect
      const sampleCols = Object.keys(preparedRows[0] || {}).length;
      const safeChunk = calculateSafeChunkSize(activeKnex, sampleCols, userChunkSize);
      const chunks = chunkArray(preparedRows, safeChunk);

      const allCreated = [];

      // 3. Insert chunk by chunk
      for (const chunk of chunks) {
        let insertedResult = [];
        try {
          insertedResult = await activeKnex(model.table).insert(chunk).returning('*');
        } catch (insertErr) {
          if (isConstraintDbError(insertErr)) throw normalizeDbError(insertErr, model.name);
          try {
            const ids = await activeKnex(model.table).insert(chunk).returning(model.primaryKey);
            insertedResult = ids.map((id) => (typeof id === 'object' && id !== null ? id : { [model.primaryKey]: id }));
          } catch (fallbackErr) {
            if (isConstraintDbError(fallbackErr)) throw normalizeDbError(fallbackErr, model.name);
            try {
              insertedResult = await activeKnex(model.table).insert(chunk);
            } catch (finalErr) {
              throw normalizeDbError(finalErr, model.name);
            }
          }
        }

        if (returning && Array.isArray(insertedResult)) {
          for (let r of insertedResult) {
            if (hasJson && r && typeof r === 'object') {
              r = deserializeJsonFields(r, jsonColumns);
            }
            allCreated.push(r);
          }
        }
      }

      // 4. Invalidate cache
      if (cacheLayer) {
        cacheLayer.invalidateModelAll(model);
      }

      // 5. Emit afterCreate and afterSave hooks
      if (hooks) {
        for (let i = 0; i < allCreated.length; i++) {
          const rec = allCreated[i];
          const ctx = eventContexts[i];
          if (ctx) {
            ModelEvents.emit(model.name, Hooks.AFTER_CREATE, rec, ctx);
            ModelEvents.emit(model.name, Hooks.AFTER_SAVE, rec, ctx);
          }
        }
      }

      return allCreated.length > 0 ? allCreated : preparedRows;
    };

    if (transaction && !hasAmbientTransaction()) {
      return runTransaction(knex, (trxCtx) => executeBatch(trxCtx.trx), scopeContext);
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

      const preparedRows = [];
      const eventContexts = [];

      for (let i = 0; i < dataArray.length; i++) {
        const item = dataArray[i];
        let workingData = { ...item };
        const ctx = hooks ? createEventContext(model.name, 'upsert', hookTrx) : null;
        if (ctx) eventContexts.push(ctx);

        if (hooks) {
          await ModelEvents.emitAsync(model.name, Hooks.BEFORE_VALIDATION, workingData, ctx);
          if (ctx.isCancelled) {
            throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_VALIDATION);
          }
        }

        let validatedData = workingData;
        if (validate) {
          validatedData = getInsertSchema(model).parse(workingData);
        }

        if (hooks) {
          ModelEvents.emit(model.name, Hooks.AFTER_VALIDATION, validatedData, ctx);
          await ModelEvents.emitAsync(model.name, Hooks.BEFORE_SAVE, validatedData, ctx);
          if (ctx.isCancelled) {
            throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_SAVE);
          }
        }

        let insertData = applyInsertModifiers(validatedData, scopeContext, model);
        insertData = applyUpdateModifiers(insertData, model);
        insertData = await applyInsertRls(insertData, scopeContext, model);
        await checkUpdateRls(insertData, scopeContext, model);

        if (hasJson) {
          insertData = serializeJsonFields(insertData, jsonColumns);
        }

        preparedRows.push(insertData);
      }

      const immutableOwnershipCols = new Set();
      if (!scopeContext?.rlsDisabled && model.rls && typeof model.rls === 'object') {
        if (model.rls.userColumn) immutableOwnershipCols.add(model.rls.userColumn);
        if (model.rls.tenantColumn) immutableOwnershipCols.add(model.rls.tenantColumn);
      }
      if (model.scopes?.tenant && scopeContext?.tenantId !== undefined) {
        immutableOwnershipCols.add(model.scopes.tenant);
      }

      let mergeCols = customUpdateCols;
      if (!mergeCols) {
        const sampleKeys = Object.keys(preparedRows[0] || {});
        mergeCols = sampleKeys.filter(
          (k) => !targetCols.includes(k) && k !== 'created_at' && k !== 'createdAt' && !immutableOwnershipCols.has(k)
        );
      } else if (Array.isArray(mergeCols) && immutableOwnershipCols.size > 0) {
        mergeCols = mergeCols.filter((k) => !immutableOwnershipCols.has(k));
      }

      const sampleCols = Object.keys(preparedRows[0] || {}).length;
      const safeChunk = calculateSafeChunkSize(activeKnex, sampleCols, userChunkSize);
      const chunks = chunkArray(preparedRows, safeChunk);

      const allResults = [];

      // Prevent cross-user / cross-tenant conflict overwrite & data leak via .returning('*')
      if (immutableOwnershipCols.size > 0 && targetCols.length > 0) {
        const ownershipCols = Array.from(immutableOwnershipCols);
        for (const chunk of chunks) {
          const existingQuery = activeKnex(model.table).select([...targetCols, ...ownershipCols]);
          existingQuery.where(function () {
            for (const row of chunk) {
              const hasAllTargets = targetCols.every((c) => row[c] !== undefined && row[c] !== null);
              if (!hasAllTargets) continue;
              this.orWhere(function () {
                for (const c of targetCols) {
                  this.where(c, row[c]);
                }
              });
            }
          });
          const existingRows = await existingQuery;
          if (existingRows.length > 0) {
            const incomingByKey = new Map();
            for (const row of chunk) {
              const k = targetCols.map((c) => String(row[c])).join('\u0000');
              incomingByKey.set(k, row);
            }
            for (const existingRow of existingRows) {
              const k = targetCols.map((c) => String(existingRow[c])).join('\u0000');
              const incomingRow = incomingByKey.get(k);
              if (!incomingRow) continue;
              for (const col of ownershipCols) {
                if (
                  existingRow[col] !== undefined &&
                  existingRow[col] !== null &&
                  String(existingRow[col]) !== String(incomingRow[col])
                ) {
                  const { ForbiddenError } = require('../errors');
                  throw new ForbiddenError(
                    `Cannot upsert conflicting ${model.name} owned by another user or tenant`
                  );
                }
              }
            }
          }
        }
      }

      for (const chunk of chunks) {
        let query = activeKnex(model.table).insert(chunk).onConflict(target);

        if (Array.isArray(mergeCols) || typeof mergeCols === 'object') {
          query = query.merge(mergeCols);
        } else {
          query = query.merge();
        }

        let res = [];
        try {
          res = await query.returning('*');
        } catch (upsertErr) {
          if (isConstraintDbError(upsertErr)) throw normalizeDbError(upsertErr, model.name);
          try {
            res = await query;
          } catch (finalErr) {
            throw normalizeDbError(finalErr, model.name);
          }
        }

        if (returning && Array.isArray(res)) {
          for (let r of res) {
            if (hasJson && r && typeof r === 'object') {
              r = deserializeJsonFields(r, jsonColumns);
            }
            allResults.push(r);
          }
        }
      }

      if (cacheLayer) {
        cacheLayer.invalidateModelAll(model);
      }

      return allResults.length > 0 ? allResults : preparedRows;
    };

    if (transaction && !hasAmbientTransaction()) {
      return runTransaction(knex, (trxCtx) => executeUpsertBatch(trxCtx.trx), scopeContext);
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
    const ctx = createEventContext(model.name, 'update', getHookTrx());
    // Don't include primary key in working data for validation
    // to avoid type mismatch issues (URL params come as strings)
    let workingData = { ...data };
    delete workingData[model.primaryKey]; // Remove if passed in data

    // Emit beforeValidation
    await ModelEvents.emitAsync(model.name, Hooks.BEFORE_VALIDATION, workingData, ctx);
    if (ctx.isCancelled) {
      throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_VALIDATION);
    }

    // Check RLS update invariants
    checkUpdateRls(workingData, scopeContext, model);

    // Validate with Zod schema (partial for update)
    const validated = getPartialSchema(model).parse(workingData);

    // Emit afterValidation
    ModelEvents.emit(model.name, Hooks.AFTER_VALIDATION, validated, ctx);

    // Emit beforeSave
    await ModelEvents.emitAsync(model.name, Hooks.BEFORE_SAVE, validated, ctx);
    if (ctx.isCancelled) {
      throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_SAVE);
    }

    // Emit beforeUpdate
    await ModelEvents.emitAsync(model.name, Hooks.BEFORE_UPDATE, validated, ctx);
    if (ctx.isCancelled) {
      throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_UPDATE);
    }

    // Apply update modifiers (timestamps)
    let updateData = applyUpdateModifiers(validated, model);

    // Remove primary key from update data
    delete updateData[model.primaryKey];

    // Optimistic locking check
    const versionCol = model._versionCol || 'version';
    const hasExplicitVersion =
      model.optimisticLock &&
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

    // Serialize JSON fields
    if (hasJson) {
      updateData = serializeJsonFields(updateData, jsonColumns);
    }

    // Update the record
    let record = null;
    let updateResult = null;

    const buildUpdateQuery = () => {
      let q = baseQuery('update', updateData).where(model.primaryKey, id);
      if (hasExplicitVersion) {
        q = q.where(versionCol, expectedVersion);
      }
      return q.update(updateData);
    };

    try {
      updateResult = await buildUpdateQuery().returning('*');
    } catch (updErr) {
      if (isConstraintDbError(updErr)) {
        throw normalizeDbError(updErr, model.name);
      }
      try {
        updateResult = await buildUpdateQuery();
      } catch (finalErr) {
        throw normalizeDbError(finalErr, model.name);
      }
    }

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
      const hasFullRow = firstRow &&
        typeof firstRow === 'object' &&
        (model.columns ? Object.keys(firstRow).length >= Math.min(model.columns.size, 2) : Object.keys(firstRow).length > 1);

      if (hasFullRow) {
        record = { ...firstRow };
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
    if (cacheLayer && updated > 0) {
      cacheLayer.invalidateModelAll(model);
    }
    return updated;
  }

  /**
   * Cascade soft-delete child records for cascading relations
   * @param {import('./types').ModelDefinition} currentModel
   * @param {Object} record
   * @param {Date} deletedAt
   * @param {Object} [options={}]
   * @param {Set<string>} [visited=new Set()]
   */
  async function cascadeSoftDelete(currentModel, record, deletedAt, options = {}, visited = new Set()) {
    const pkVal = record[currentModel.primaryKey];
    if (pkVal === undefined || pkVal === null) return;
    const visitKey = `${currentModel.name}:${pkVal}`;
    if (visited.has(visitKey)) return;
    visited.add(visitKey);

    const activeKnex = getActiveKnex();

    for (const [relationName, relation] of Object.entries(currentModel.relations || {})) {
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
      const parentVal = record[localKey];
      if (parentVal === undefined || parentVal === null) continue;

      const deletedCol = getSoftDeleteColumn(relatedModel);
      let childQuery = activeKnex(relatedModel.table)
        .where(foreignKey, parentVal)
        .whereNull(deletedCol);

      if (scopeContext && scopeContext.tenantId !== undefined && relatedModel.scopes.tenant) {
        childQuery = childQuery.where(relatedModel.scopes.tenant, scopeContext.tenantId);
      }
      childQuery = applyRlsScope(childQuery, scopeContext, relatedModel, 'delete');

      const children = await childQuery.select('*');
      if (!children || children.length === 0) continue;

      const childIds = children.map(c => c[relatedModel.primaryKey]);
      const idChunks = chunkArray(childIds, calculateSafeChunkSize(activeKnex, 1));
      const softDelPayload = getSoftDeleteData(deletedAt, relatedModel);
      for (const idChunk of idChunks) {
        await activeKnex(relatedModel.table)
          .whereIn(relatedModel.primaryKey, idChunk)
          .update(softDelPayload);
      }

      if (cacheLayer) {
        cacheLayer.invalidateModelAll(relatedModel);
      }

      const hasDeeper = Object.values(relatedModel.relations || {}).some(
        r => ['hasMany', 'hasOne'].includes(r.type) && isCascadeEnabled(r, 'delete')
      );
      if (hasDeeper) {
        for (const child of children) {
          await cascadeSoftDelete(relatedModel, child, deletedAt, options, visited);
        }
      }

      if (ModelEvents.hasListeners(relatedModel.name, Hooks.AFTER_DELETE)) {
        for (const child of children) {
          const childCtx = createEventContext(relatedModel.name, 'delete', getHookTrx());
          ModelEvents.emit(relatedModel.name, Hooks.AFTER_DELETE, child, childCtx);
        }
      }
    }
  }

  /**
   * Cascade hard-delete child records for cascading relations
   * @param {import('./types').ModelDefinition} currentModel
   * @param {Object} record
   * @param {Object} [options={}]
   * @param {Set<string>} [visited=new Set()]
   */
  async function cascadeHardDelete(currentModel, record, options = {}, visited = new Set()) {
    const pkVal = record[currentModel.primaryKey];
    if (pkVal === undefined || pkVal === null) return;
    const visitKey = `${currentModel.name}:${pkVal}`;
    if (visited.has(visitKey)) return;
    visited.add(visitKey);

    const activeKnex = getActiveKnex();

    for (const [relationName, relation] of Object.entries(currentModel.relations || {})) {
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
      const parentVal = record[localKey];
      if (parentVal === undefined || parentVal === null) continue;

      let childQuery = activeKnex(relatedModel.table)
        .where(foreignKey, parentVal);

      if (scopeContext && scopeContext.tenantId !== undefined && relatedModel.scopes.tenant) {
        childQuery = childQuery.where(relatedModel.scopes.tenant, scopeContext.tenantId);
      }
      childQuery = applyRlsScope(childQuery, scopeContext, relatedModel, 'delete');

      const children = await childQuery.select('*');
      if (!children || children.length === 0) continue;

      // Delete deeper relations first to avoid FK constraint violations
      const hasDeeper = Object.values(relatedModel.relations || {}).some(
        r => ['hasMany', 'hasOne'].includes(r.type) && isCascadeEnabled(r, 'delete')
      );
      if (hasDeeper) {
        for (const child of children) {
          await cascadeHardDelete(relatedModel, child, options, visited);
        }
      }

      const childIds = children.map(c => c[relatedModel.primaryKey]);
      const idChunks = chunkArray(childIds, calculateSafeChunkSize(activeKnex, 1));
      for (const idChunk of idChunks) {
        await activeKnex(relatedModel.table)
          .whereIn(relatedModel.primaryKey, idChunk)
          .delete();
      }

      if (cacheLayer) {
        cacheLayer.invalidateModelAll(relatedModel);
      }

      if (ModelEvents.hasListeners(relatedModel.name, Hooks.AFTER_DELETE)) {
        for (const child of children) {
          const childCtx = createEventContext(relatedModel.name, 'delete', getHookTrx());
          ModelEvents.emit(relatedModel.name, Hooks.AFTER_DELETE, child, childCtx);
        }
      }
    }
  }

  /**
   * Cascade restore child records for cascading relations
   * @param {import('./types').ModelDefinition} currentModel
   * @param {Object} trashedRecord
   * @param {Date|string|number} parentDeletedAt
   * @param {Object} [options={}]
   * @param {Set<string>} [visited=new Set()]
   */
  async function cascadeRestore(currentModel, trashedRecord, parentDeletedAt, options = {}, visited = new Set()) {
    const pkVal = trashedRecord[currentModel.primaryKey];
    if (pkVal === undefined || pkVal === null) return;
    const visitKey = `${currentModel.name}:${pkVal}`;
    if (visited.has(visitKey)) return;
    visited.add(visitKey);

    const activeKnex = getActiveKnex();

    for (const [relationName, relation] of Object.entries(currentModel.relations || {})) {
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
      const parentVal = trashedRecord[localKey];
      if (parentVal === undefined || parentVal === null) continue;

      const deletedCol = getSoftDeleteColumn(relatedModel);
      let childQuery = activeKnex(relatedModel.table)
        .where(foreignKey, parentVal)
        .whereNotNull(deletedCol);

      if (scopeContext && scopeContext.tenantId !== undefined && relatedModel.scopes.tenant) {
        childQuery = childQuery.where(relatedModel.scopes.tenant, scopeContext.tenantId);
      }
      childQuery = applyRlsScope(childQuery, scopeContext, relatedModel, 'update');

      // Selective restore by matching deletion timestamp
      if (!options.allChildren && parentDeletedAt != null) {
        childQuery = childQuery.where(deletedCol, parentDeletedAt);
      }

      const children = await childQuery.select('*');
      if (!children || children.length === 0) continue;

      const hasDeeper = Object.values(relatedModel.relations || {}).some(
        r => ['hasMany', 'hasOne'].includes(r.type) && isCascadeEnabled(r, 'restore')
      );
      if (hasDeeper) {
        for (const child of children) {
          const childDeletedAt = child[deletedCol] || child.deleted_at || parentDeletedAt;
          await cascadeRestore(relatedModel, child, childDeletedAt, options, visited);
        }
      }

      const childIds = children.map(c => c[relatedModel.primaryKey]);
      const idChunks = chunkArray(childIds, calculateSafeChunkSize(activeKnex, 1));
      const restorePayload = getRestoreData(relatedModel);
      for (const idChunk of idChunks) {
        await activeKnex(relatedModel.table)
          .whereIn(relatedModel.primaryKey, idChunk)
          .update(restorePayload);
      }

      if (cacheLayer) {
        cacheLayer.invalidateModelAll(relatedModel);
      }

      if (ModelEvents.hasListeners(relatedModel.name, Hooks.AFTER_RESTORE)) {
        for (const child of children) {
          const childCtx = createEventContext(relatedModel.name, 'restore', getHookTrx());
          ModelEvents.emit(relatedModel.name, Hooks.AFTER_RESTORE, { ...child, [deletedCol]: null, deleted_at: null }, childCtx);
        }
      }
    }
  }

  /**
   * Delete a record by primary key (soft delete if enabled, with relation cascading)
   * @param {number|string} id - Primary key value
   * @param {Object} [options={}] - Delete options ({ cascade?: boolean, deletedAt?: Date })
   * @returns {Promise<boolean>}
   */
  async function del(id, options = {}) {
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
    await ModelEvents.emitAsync(model.name, Hooks.BEFORE_DELETE, record, ctx);
    if (ctx.isCancelled) {
      throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_DELETE);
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
        if (cacheLayer) {
          cacheLayer.invalidateModelAll(model);
        }

        if (!options || options.cascade !== false) {
          await cascadeSoftDelete(model, record, deletedAt, options);
        }

        // Emit afterDelete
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
        if (cacheLayer) {
          cacheLayer.invalidateModelAll(model);
        }

        // Emit afterDelete
        ModelEvents.emit(model.name, Hooks.AFTER_DELETE, record, ctx);
      }
    }

    return success;
  }

  /**
   * Force delete a record (bypass soft delete, cascading to related models)
   * @param {number|string} id - Primary key value
   * @param {Object} [options={}] - Force delete options ({ cascade?: boolean })
   * @returns {Promise<boolean>}
   */
  async function forceDelete(id, options = {}) {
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
      cacheLayer.invalidateModelAll(model);
    }
    return deleted > 0;
  }

  /**
   * Restore a soft-deleted record (with selective cascading restore)
   * @param {number|string} id - Primary key value
   * @param {Object} [options={}] - Restore options ({ cascade?: boolean, allChildren?: boolean })
   * @returns {Promise<Object|null>}
   */
  async function restore(id, options = {}) {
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
    await ModelEvents.emitAsync(model.name, Hooks.BEFORE_RESTORE, trashedRecord, ctx);
    if (ctx.isCancelled) {
      throw new HookCancellationError(ctx.cancelReason, model.name, Hooks.BEFORE_RESTORE);
    }

    // Update trashed record while enforcing tenant & RLS update policies
    let updateQb = getActiveKnex()(model.table).where(model.primaryKey, id);
    updateQb = applyScopes(updateQb, restoreScope, model, 'update');
    const updated = await updateQb.update(getRestoreData(model));

    if (updated === 0) {
      return null;
    }

    if (cacheLayer) {
      cacheLayer.invalidateModelAll(model);
    }

    if (!options || options.cascade !== false) {
      const parentDeletedAt = trashedRecord[deletedCol] || trashedRecord.deleted_at;
      await cascadeRestore(model, trashedRecord, parentDeletedAt, options);
    }

    const record = await findById(id, {}, false);

    // Emit afterRestore
    ModelEvents.emit(model.name, Hooks.AFTER_RESTORE, record, ctx);

    return record;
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

  // Records returned to callers serialize without the model's hidden columns (see ./hidden)
  const withHidden = (fn) => async (...args) => applyHiddenSerialization(model, await fn(...args));

  return {
    findById: withHidden(findById),
    findOne: withHidden(findOne),
    findAll: withHidden(findAll),
    find: withHidden(find),
    create: withHidden(create),
    createMany: withHidden(createMany),
    createBatch: withHidden(createBatch),
    upsert: withHidden(upsert),
    upsertBatch: withHidden(upsertBatch),
    update: withHidden(update),
    updateWhere,
    increment: withHidden(increment),
    decrement: withHidden(decrement),
    findOrCreate: withHidden(findOrCreate),
    updateOrCreate: withHidden(updateOrCreate),
    delete: del,
    forceDelete,
    restore: withHidden(restore),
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
    withContext: (customContext) => createRepository(model, knex, { ...scopeContext, ...customContext }, cacheLayer),
    getScopeContext: () => ({ ...scopeContext }),
    // Expose model for introspection
    model,
  };
}

module.exports = {
  createRepository,
};

