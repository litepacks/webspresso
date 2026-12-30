/**
 * Webspresso ORM - Model Definition
 * Define models and maintain a registry
 * @module core/orm/model
 */

const z = require('zod');
const { trimUrlPathSlashes } = require('../url-path-normalize');
const { createSchemaHelpers, extractColumnsFromSchema } = require('./schema-helpers');
const { ModelEvents, Hooks } = require('./events');
const { getJsonColumns } = require('./json-fields');
const zdb = z ? createSchemaHelpers(z) : null;

/**
 * Global model registry
 * @type {Map<string, import('./types').ModelDefinition>}
 */
const modelRegistry = new Map();

/**
 * Monotonic version incremented whenever models are registered or unregistered.
 * Used by core/orm/hidden.js to invalidate cached relation-graph hidden plans.
 * @type {number}
 */
const registryState = { version: 0 };

/**
 * Get the current model registry version
 * @returns {number}
 */
function getRegistryVersion() {
  return registryState.version;
}

/**
 * Bump registry version and clear per-model cached hidden plans
 */
function bumpRegistryVersion() {
  registryState.version += 1;
  for (const model of modelRegistry.values()) {
    if (model && model._hiddenPlan) {
      model._hiddenPlan = null;
    }
  }
}

/**
 * Validate and normalize model-level `indexes` declarations.
 * Accepts:
 *  - `'col'`
 *  - `['col1', 'col2']`
 *  - `{ columns: ['col1', 'col2'] | 'col', unique?: boolean, name?: string }`
 *
 * @param {Array} indexes - Raw indexes configuration
 * @param {string} modelName - Model name for error messages
 * @returns {Array<{ columns: string[], unique: boolean, name: string | null }>}
 */
function normalizeModelIndexes(indexes, modelName) {
  if (indexes === undefined || indexes === null) {
    return [];
  }
  if (!Array.isArray(indexes)) {
    throw new Error(`Model "${modelName}" indexes must be an array`);
  }

  return indexes.map((entry, idx) => {
    let columns;
    let unique = false;
    let name = null;

    if (typeof entry === 'string') {
      columns = [entry];
    } else if (Array.isArray(entry)) {
      columns = entry;
    } else if (entry && typeof entry === 'object') {
      columns = typeof entry.columns === 'string' ? [entry.columns] : entry.columns;
      unique = Boolean(entry.unique);
      if (entry.name !== undefined && entry.name !== null) {
        if (typeof entry.name !== 'string' || entry.name.trim().length === 0) {
          throw new Error(`Index #${idx} in model "${modelName}" must have a non-empty string name`);
        }
        name = entry.name;
      }
    } else {
      throw new Error(
        `Invalid index definition at position ${idx} in model "${modelName}". ` +
        'Expected a column name, array of column names, or { columns, unique?, name? } object.'
      );
    }

    if (
      !Array.isArray(columns) ||
      columns.length === 0 ||
      columns.some((c) => typeof c !== 'string' || c.trim().length === 0)
    ) {
      throw new Error(
        `Index #${idx} in model "${modelName}" must specify a non-empty array of column name strings`
      );
    }

    return {
      columns: [...columns],
      unique,
      name,
    };
  });
}

/**
 * Define a new model
 * @param {import('./types').ModelOptions} options - Model configuration
 * @returns {import('./types').ModelDefinition}
 */
function defineModel(options) {
  let {
    name,
    table,
    schema,
    primaryKey = 'id',
    relations = {},
    scopes = {},
    indexes: indexesOpt,
    admin = {},
    rest = {},
    hooks = {},
    hidden = [],
    queryLimits = {},
    cache: cacheOption,
    searchable,
    timestamps: timestampsOpt,
    softDelete: softDeleteOpt,
    softDeletes: softDeletesOpt,
    rls: rlsOpt,
    optimisticLock: optimisticLockOpt,
    versionColumn: versionColumnOpt,
    options: nestedOptions = {},
  } = options;

  // Support functional schema definitions: schema: ({ zdb, z }) => ({ ... })
  if (typeof schema === 'function') {
    schema = schema({ zdb, z: zdb?.z || z });
  }

  // Validate required fields
  if (!name || typeof name !== 'string') {
    throw new Error('Model name is required and must be a string');
  }
  if (!table || typeof table !== 'string') {
    throw new Error('Model table is required and must be a string');
  }
  if (!schema || typeof schema !== 'object' || (typeof schema.parse !== 'function' && Object.keys(schema).length === 0)) {
    throw new Error('Model schema is required and must be a Zod schema');
  }

  // Resolve timestamps and softDelete options (from top-level flags, nested options, or scopes)
  const timestampsConfig = timestampsOpt !== undefined
    ? timestampsOpt
    : (nestedOptions.timestamps !== undefined ? nestedOptions.timestamps : scopes.timestamps);

  const softDeleteConfig = softDeleteOpt !== undefined
    ? softDeleteOpt
    : (softDeletesOpt !== undefined
        ? softDeletesOpt
        : (nestedOptions.softDelete !== undefined
            ? nestedOptions.softDelete
            : (nestedOptions.softDeletes !== undefined
                ? nestedOptions.softDeletes
                : scopes.softDelete)));

  const optimisticLockConfig = optimisticLockOpt !== undefined
    ? optimisticLockOpt
    : nestedOptions.optimisticLock;
  const resolvedVersionCol =
    (typeof optimisticLockConfig === 'object' && optimisticLockConfig !== null && optimisticLockConfig.column) ||
    versionColumnOpt ||
    'version';
  const isOptimisticLockEnabled = Boolean(optimisticLockConfig);

  const isPlainObject = typeof schema.parse !== 'function';
  const injectedFields = {};

  if (isOptimisticLockEnabled) {
    const hasVersion = isPlainObject
      ? schema[resolvedVersionCol] !== undefined
      : (schema.shape && schema.shape[resolvedVersionCol] !== undefined);
    if (!hasVersion && zdb) {
      injectedFields[resolvedVersionCol] = zdb.integer().default(1).optional();
    }
  }

  let customCreatedCol = null;
  let customUpdatedCol = null;
  let customDeletedCol = null;

  if (timestampsConfig) {
    const isSnake = typeof timestampsConfig === 'object'
      ? Boolean(timestampsConfig.snakeCase || timestampsConfig.format === 'snake')
      : (timestampsConfig === 'snake');
    const createdCol = (typeof timestampsConfig === 'object' && timestampsConfig.createdAt)
      || (isSnake ? 'created_at' : 'createdAt');
    const updatedCol = (typeof timestampsConfig === 'object' && timestampsConfig.updatedAt)
      || (isSnake ? 'updated_at' : 'updatedAt');
    if (typeof timestampsConfig === 'object' && typeof timestampsConfig.createdAt === 'string') {
      customCreatedCol = timestampsConfig.createdAt;
    }
    if (typeof timestampsConfig === 'object' && typeof timestampsConfig.updatedAt === 'string') {
      customUpdatedCol = timestampsConfig.updatedAt;
    }

    const hasCreated = isPlainObject
      ? (schema[createdCol] !== undefined || schema.created_at !== undefined || schema.createdAt !== undefined)
      : (schema.shape && (schema.shape[createdCol] !== undefined || schema.shape.created_at !== undefined || schema.shape.createdAt !== undefined));
    const hasUpdated = isPlainObject
      ? (schema[updatedCol] !== undefined || schema.updated_at !== undefined || schema.updatedAt !== undefined)
      : (schema.shape && (schema.shape[updatedCol] !== undefined || schema.shape.updated_at !== undefined || schema.shape.updatedAt !== undefined));

    if (!hasCreated && zdb) {
      injectedFields[createdCol] = zdb.timestamp({ auto: 'create' });
    }
    if (!hasUpdated && zdb) {
      injectedFields[updatedCol] = zdb.timestamp({ auto: 'update' });
    }
  }

  if (softDeleteConfig) {
    const isSnake = typeof softDeleteConfig === 'object'
      ? Boolean(softDeleteConfig.snakeCase || softDeleteConfig.format === 'snake')
      : (softDeleteConfig === 'snake');
    const deletedCol = (typeof softDeleteConfig === 'object' && softDeleteConfig.deletedAt)
      || (isSnake ? 'deleted_at' : 'deletedAt');
    if (typeof softDeleteConfig === 'object' && typeof softDeleteConfig.deletedAt === 'string') {
      customDeletedCol = softDeleteConfig.deletedAt;
    }

    const hasDeleted = isPlainObject
      ? (schema[deletedCol] !== undefined || schema.deleted_at !== undefined || schema.deletedAt !== undefined)
      : (schema.shape && (schema.shape[deletedCol] !== undefined || schema.shape.deleted_at !== undefined || schema.shape.deletedAt !== undefined));

    if (!hasDeleted && zdb) {
      injectedFields[deletedCol] = zdb.softDelete();
    }
  }

  let normalizedSchema;
  if (isPlainObject) {
    if (!zdb) {
      throw new Error('Zod is required to compile schema object');
    }
    normalizedSchema = zdb.schema({
      ...schema,
      ...injectedFields,
    });
  } else {
    normalizedSchema = schema;
    if (Object.keys(injectedFields).length > 0 && typeof normalizedSchema.extend === 'function') {
      const finalizedInjected = {};
      for (const [key, field] of Object.entries(injectedFields)) {
        finalizedInjected[key] = (field && typeof field._finalize === 'function')
          ? field._finalize()
          : field;
      }
      normalizedSchema = normalizedSchema.extend(finalizedInjected);
    }
  }

  if (normalizedSchema && normalizedSchema.shape) {
    for (const [key, val] of Object.entries(normalizedSchema.shape)) {
      if (val && typeof val._finalize === 'function') {
        normalizedSchema.shape[key] = val._finalize();
      }
    }
  }

  // Check for duplicate registration
  if (modelRegistry.has(name)) {
    throw new Error(`Model "${name}" is already defined`);
  }

  // Validate and normalize model-level composite/single indexes
  const rawIndexes = indexesOpt !== undefined ? indexesOpt : nestedOptions.indexes;
  const normalizedIndexes = normalizeModelIndexes(rawIndexes, name);

  // Extract column metadata from schema
  const columns = extractColumnsFromSchema(normalizedSchema);

  // Validate relations
  const normalizedRelations = {};
  for (const [relationName, relation] of Object.entries(relations)) {
    if (!['belongsTo', 'hasMany', 'hasOne'].includes(relation.type)) {
      throw new Error(
        `Invalid relation type "${relation.type}" for "${relationName}" in model "${name}"`
      );
    }
    if (typeof relation.model !== 'function' && (typeof relation.model !== 'string' || !relation.model)) {
      throw new Error(
        `Relation "${relationName}" in model "${name}" must have a model function or model name string`
      );
    }
    if (!relation.foreignKey || typeof relation.foreignKey !== 'string') {
      throw new Error(
        `Relation "${relationName}" in model "${name}" must have a foreignKey string`
      );
    }

    if (relation.cascade !== undefined && relation.cascade !== null) {
      const validCascade = typeof relation.cascade === 'boolean' ||
        typeof relation.cascade === 'string' ||
        Array.isArray(relation.cascade) ||
        (typeof relation.cascade === 'object' && relation.cascade !== null);
      if (!validCascade) {
        throw new Error(
          `Invalid cascade option for relation "${relationName}" in model "${name}". Must be boolean, string, array, or object.`
        );
      }
    }

    // String references (model: 'User') are wrapped in a lazy resolver so every
    // consumer can keep calling relation.model() regardless of definition order.
    const modelRef = relation.model;
    normalizedRelations[relationName] = {
      ...relation,
      model: typeof modelRef === 'string'
        ? () => {
          const resolved = getModel(modelRef);
          if (!resolved) {
            throw new Error(
              `Relation "${relationName}" in model "${name}" references unknown model "${modelRef}"`
            );
          }
          return resolved;
        }
        : modelRef,
    };
  }

  const rlsConfig = rlsOpt !== undefined
    ? rlsOpt
    : (nestedOptions.rls !== undefined ? nestedOptions.rls : scopes.rls);
  const normalizedRls = (typeof rlsConfig === 'function' || (rlsConfig && typeof rlsConfig === 'object'))
    ? rlsConfig
    : null;

  const hasShape = normalizedSchema && normalizedSchema.shape;
  const resolvedDeletedCol = customDeletedCol || (((columns && columns.has('deletedAt')) || (hasShape && normalizedSchema.shape.deletedAt)) ? 'deletedAt' : 'deleted_at');
  const resolvedCreatedCol = customCreatedCol || (((columns && columns.has('createdAt')) || (hasShape && normalizedSchema.shape.createdAt)) ? 'createdAt' : 'created_at');
  const resolvedUpdatedCol = customUpdatedCol || (((columns && columns.has('updatedAt')) || (hasShape && normalizedSchema.shape.updatedAt)) ? 'updatedAt' : 'updated_at');

  // Precompute insert schema: only auto-managed columns (primaryKey, timestamps, softDelete, tenant, autoIncrement)
  // are allowed to be optional on insert. All required user fields remain strictly enforced.
  let insertSchema = normalizedSchema;
  if (normalizedSchema && typeof normalizedSchema.partial === 'function' && normalizedSchema.shape) {
    const autoFieldMask = {};
    const autoKeys = new Set([
      primaryKey,
      resolvedCreatedCol,
      resolvedUpdatedCol,
      resolvedDeletedCol,
    ]);
    if (scopes && scopes.tenant) {
      autoKeys.add(scopes.tenant);
    }
    if (columns) {
      for (const [colName, meta] of columns.entries()) {
        if (meta && (meta.primary || meta.autoIncrement || meta.auto || meta.hasDefault || meta.default !== undefined)) {
          autoKeys.add(colName);
        }
      }
    }
    for (const key of Object.keys(normalizedSchema.shape)) {
      if (autoKeys.has(key)) {
        autoFieldMask[key] = true;
      }
    }
    if (Object.keys(autoFieldMask).length > 0) {
      insertSchema = normalizedSchema.partial(autoFieldMask);
    }
  }

  // Create model definition
  const model = {
    name,
    table,
    schema: normalizedSchema,
    _insertSchema: insertSchema,
    _partialSchema: typeof normalizedSchema?.partial === 'function' ? normalizedSchema.partial() : normalizedSchema,
    primaryKey,
    _deletedCol: resolvedDeletedCol,
    _createdCol: resolvedCreatedCol,
    _updatedCol: resolvedUpdatedCol,
    _versionCol: resolvedVersionCol,
    optimisticLock: isOptimisticLockEnabled,
    relations: normalizedRelations,
    scopes: {
      softDelete: Boolean(softDeleteConfig),
      timestamps: Boolean(timestampsConfig),
      tenant: scopes.tenant || null,
    },
    rls: normalizedRls,
    options: {
      timestamps: timestampsConfig || false,
      softDelete: softDeleteConfig || false,
      rls: normalizedRls,
      ...nestedOptions,
    },
    columns,
    indexes: normalizedIndexes,
    admin: {
      enabled: admin.enabled === true, // Explicit boolean check
      label: admin.label || name,
      icon: admin.icon || null,
      customFields: admin.customFields || {},
      queries: admin.queries || {},
      sortable: admin.sortable,
      sortableColumns: admin.sortableColumns,
      columns: admin.columns,
      listColumns: Array.isArray(admin.listColumns) ? admin.listColumns : null,
      searchFields: Array.isArray(admin.searchFields) ? admin.searchFields : null,
      displayField: typeof admin.displayField === 'string' ? admin.displayField : null,
      readOnly: admin.readOnly === true,
      permissions: {
        create: admin.permissions?.create !== false,
        edit: admin.permissions?.edit !== false,
        delete: admin.permissions?.delete !== false,
      },
      defaultSort: typeof admin.defaultSort === 'object' && admin.defaultSort !== null ? admin.defaultSort : null,
      group: typeof admin.group === 'string' ? admin.group : (typeof admin.menuGroup === 'string' ? admin.menuGroup : null),
      menuOrder: typeof admin.menuOrder === 'number' ? admin.menuOrder : 10,
      actions: Array.isArray(admin.actions) ? admin.actions : null,
      bulkActions: Array.isArray(admin.bulkActions) ? admin.bulkActions : null,
      hooks: typeof admin.hooks === 'object' && admin.hooks !== null ? admin.hooks : null,
      relations: typeof admin.relations === 'object' && admin.relations !== null ? admin.relations : null,
      inlines: Array.isArray(admin.inlines) ? admin.inlines : null,
      listEditable: Array.isArray(admin.listEditable) ? admin.listEditable : null,
      dateHierarchy: typeof admin.dateHierarchy === 'string' ? admin.dateHierarchy : null,
      listFilter: Array.isArray(admin.listFilter) ? admin.listFilter : (Array.isArray(admin.filterable) ? admin.filterable : null),
    },
    rest: {
      enabled: rest.enabled === true,
      path:
        typeof rest.path === 'string' && rest.path.length > 0 ? trimUrlPathSlashes(rest.path) : null,
      allowInclude: Array.isArray(rest.allowInclude) ? rest.allowInclude.filter((x) => typeof x === 'string') : null,
    },
    hidden: Array.isArray(hidden) ? hidden : [],
    searchable: Array.isArray(searchable)
      ? searchable
      : (Array.isArray(admin.searchFields) ? admin.searchFields : null),
    queryLimits: typeof queryLimits === 'object' && queryLimits !== null ? queryLimits : {},
    hooks: {},
    cache: cacheOption,
  };

  // Precompute JSON column metadata
  getJsonColumns(model);

  // Register model
  modelRegistry.set(name, model);

  // Invalidate cached hidden-field graph plans (new model may resolve lazy relations)
  bumpRegistryVersion();

  // Register model-level hooks with ModelEvents
  registerModelHooks(name, hooks);

  return model;
}

/**
 * Register model-level hooks with the global ModelEvents
 * @param {string} modelName - Model name
 * @param {Object} hooks - Hooks object
 */
const modelHookUnsubs = new Map();

function registerModelHooks(modelName, hooks) {
  const validHooks = Object.values(Hooks);
  const existing = modelHookUnsubs.get(modelName) || [];
  for (const unsub of existing) {
    try { unsub(); } catch (_) {}
  }
  const unsubs = [];

  for (const [hookName, callback] of Object.entries(hooks)) {
    if (!validHooks.includes(hookName)) {
      console.warn(`Unknown hook "${hookName}" in model "${modelName}". Valid hooks: ${validHooks.join(', ')}`);
      continue;
    }
    
    if (typeof callback !== 'function') {
      console.warn(`Hook "${hookName}" in model "${modelName}" must be a function`);
      continue;
    }

    const unsub = ModelEvents.on(`${modelName}.${hookName}`, callback);
    if (typeof unsub === 'function') {
      unsubs.push(unsub);
    }
  }
  modelHookUnsubs.set(modelName, unsubs);
}

/**
 * Extract model name string from string, String object, or model definition/context
 * @param {string|Object} nameOrModel - Model name or object
 * @returns {string}
 */
function resolveModelName(nameOrModel) {
  if (typeof nameOrModel === 'string') {
    return nameOrModel;
  }
  if (nameOrModel && typeof nameOrModel === 'object') {
    if (typeof nameOrModel.name === 'string') return nameOrModel.name;
    if (typeof nameOrModel.modelName === 'string') return nameOrModel.modelName;
    if (typeof nameOrModel.model === 'string') return nameOrModel.model;
    if (typeof nameOrModel.valueOf === 'function') {
      const val = nameOrModel.valueOf();
      if (typeof val === 'string') return val;
    }
    return String(nameOrModel);
  }
  return nameOrModel != null ? String(nameOrModel) : '';
}

/**
 * Get a model by name
 * @param {string|Object} name - Model name
 * @returns {import('./types').ModelDefinition|undefined}
 */
function getModel(name) {
  const modelName = resolveModelName(name);
  return modelRegistry.get(modelName);
}

/**
 * Get all registered models
 * @returns {Map<string, import('./types').ModelDefinition>}
 */
function getAllModels() {
  return new Map(modelRegistry);
}

/**
 * Check if a model exists
 * @param {string|Object} name - Model name
 * @returns {boolean}
 */
function hasModel(name) {
  const modelName = resolveModelName(name);
  return modelRegistry.has(modelName);
}

/**
 * Clear the model registry (useful for testing)
 */
function clearRegistry() {
  bumpRegistryVersion();
  for (const unsubs of modelHookUnsubs.values()) {
    for (const unsub of unsubs) {
      try { unsub(); } catch (_) {}
    }
  }
  modelHookUnsubs.clear();
  modelRegistry.clear();
}

/**
 * Unregister a model by name
 * @param {string|Object} name - Model name
 * @returns {boolean} Whether the model was removed
 */
function unregisterModel(name) {
  const modelName = resolveModelName(name);
  const unsubs = modelHookUnsubs.get(modelName);
  if (unsubs) {
    for (const unsub of unsubs) {
      try { unsub(); } catch (_) {}
    }
    modelHookUnsubs.delete(modelName);
  }
  const removed = modelRegistry.delete(modelName);
  if (removed) {
    bumpRegistryVersion();
  }
  return removed;
}

/**
 * Resolve a relation's model (handles lazy loading)
 * @param {import('./types').RelationDefinition} relation - Relation definition
 * @returns {import('./types').ModelDefinition}
 */
function resolveRelationModel(relation) {
  let model = typeof relation.model === 'function' ? relation.model() : relation.model;
  if (typeof model === 'string' || (model && typeof model === 'object' && !model.table)) {
    model = getModel(model);
  }
  if (!model || !model.name) {
    throw new Error('Invalid relation model reference');
  }
  return model;
}

/**
 * Get the foreign key column info for a relation
 * @param {import('./types').ModelDefinition} model - Parent model
 * @param {string} relationName - Relation name
 * @returns {{ localKey: string, foreignKey: string, relatedModel: import('./types').ModelDefinition }}
 */
function getRelationKeys(model, relationName) {
  const relation = model.relations[relationName];
  if (!relation) {
    throw new Error(`Relation "${relationName}" not found on model "${model.name}"`);
  }

  const relatedModel = resolveRelationModel(relation);
  const localKey = relation.localKey || model.primaryKey;

  return {
    localKey,
    foreignKey: relation.foreignKey,
    relatedModel,
  };
}

/**
 * Check if a relation has cascade enabled for a given operation ('delete' or 'restore')
 * @param {import('./types').RelationDefinition} relation - Relation definition
 * @param {'delete'|'restore'} operation - Operation to check
 * @returns {boolean}
 */
function isCascadeEnabled(relation, operation) {
  if (!relation || relation.cascade === undefined || relation.cascade === null) {
    return false;
  }
  const { cascade } = relation;
  if (cascade === true) {
    return true;
  }
  if (cascade === false) {
    return false;
  }
  const op = String(operation).toLowerCase();
  if (typeof cascade === 'string') {
    const c = cascade.toLowerCase();
    return c === op || c === 'all';
  }
  if (Array.isArray(cascade)) {
    return cascade.some(item => {
      if (typeof item !== 'string') return false;
      const c = item.toLowerCase();
      return c === op || c === 'all';
    });
  }
  if (typeof cascade === 'object' && cascade !== null) {
    return Boolean(cascade[op]);
  }
  return false;
}

module.exports = {
  defineModel,
  getModel,
  getAllModels,
  hasModel,
  clearRegistry,
  unregisterModel,
  resolveModelName,
  resolveRelationModel,
  getRelationKeys,
  isCascadeEnabled,
  getRegistryVersion,
  registryState,
  // Export registry for testing
  _registry: modelRegistry,
};

