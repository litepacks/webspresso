/**
 * Webspresso ORM - Repository Helpers
 * Schema caching, dialect RETURNING adapters, payload modifiers, and hook/cascade metadata.
 * Extracted from core/orm/repository.js for modular maintainability.
 *
 * @module core/orm/repository-helpers
 */

const { isCascadeEnabled } = require('./model');
const { generateNanoid } = require('./utils/nanoid');
const { ModelEvents } = require('./events');
const { normalizeDbError } = require('./errors');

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

module.exports = {
  getInsertSchema,
  getPartialSchema,
  isConstraintDbError,
  getReturningClientKey,
  getCachedReturningMode,
  setCachedReturningMode,
  executeInsertWithReturning,
  executeUpdateWithReturning,
  applyInsertModifiersInPlace,
  serializeJsonFieldsInPlace,
  hasNonCacheListeners,
  hasCascadeRelations,
  getMinimalCascadeSelectCols,
};
