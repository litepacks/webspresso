/**
 * Webspresso ORM - Schema Diff & Auto-Migration Generator (Django-inspired makemigrations)
 * Compares ORM models with live database schema and generates migrations
 * @module core/orm/migrations/diff
 */

const fs = require('fs');
const path = require('path');
const { getAllModels } = require('../model');
const {
  scaffoldMigration,
  scaffoldAlterMigration,
  generateMigrationName,
} = require('./scaffold');
const {
  migrationTimestamp,
  sortModelsByDependencies,
  loadModelsFromDirectory,
} = require('../../../bin/utils/model-migrations');

const VALID_MIGRATION_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * Validate a migration name against strict filename-safe characters
 * @param {string} migrationName
 */
function assertValidMigrationName(migrationName) {
  if (typeof migrationName !== 'string' || !VALID_MIGRATION_NAME_RE.test(migrationName)) {
    throw new Error(
      `Invalid migration name "${migrationName}": must match ${VALID_MIGRATION_NAME_RE}`
    );
  }
}

/**
 * Resolve Knex dialect name in lowercase
 * @param {import('knex').Knex} knex
 * @returns {string}
 */
function getDialect(knex) {
  const raw = knex?.client?.config?.client || knex?.client?.dialect || '';
  return typeof raw === 'string' ? raw.toLowerCase() : '';
}

function isSqliteDialect(dialect) {
  return dialect.includes('sqlite');
}

/**
 * Map raw DB column type string from knex.columnInfo() to a canonical family
 * @param {string} rawType
 * @returns {string|null}
 */
function normalizeDbColumnType(rawType) {
  if (typeof rawType !== 'string' || !rawType.trim()) return null;
  const base = rawType.trim().toLowerCase().replace(/\(.*\)$/, '').trim();

  if (['varchar', 'character varying', 'nvarchar', 'char', 'character', 'string'].includes(base)) {
    return 'string';
  }
  if (['text', 'clob', 'longtext', 'mediumtext', 'tinytext'].includes(base)) {
    return 'text';
  }
  if (['int', 'int2', 'int4', 'integer', 'smallint', 'mediumint'].includes(base)) {
    return 'integer';
  }
  if (['bigint', 'int8'].includes(base)) {
    return 'bigint';
  }
  if (['float', 'float4', 'float8', 'real', 'double', 'double precision'].includes(base)) {
    return 'float';
  }
  if (['decimal', 'numeric'].includes(base)) {
    return 'decimal';
  }
  if (['boolean', 'bool', 'tinyint'].includes(base)) {
    return 'boolean';
  }
  if (base === 'date') {
    return 'date';
  }
  if (['datetime', 'timestamp', 'timestamp with time zone', 'timestamp without time zone', 'timestamptz'].includes(base)) {
    return 'datetime';
  }
  if (['json', 'jsonb'].includes(base)) {
    return 'json';
  }
  if (base === 'uuid') {
    return 'uuid';
  }
  return base;
}

/**
 * Map ORM ColumnMeta.type to canonical family
 * @param {string} modelType
 * @returns {string|null}
 */
function normalizeModelColumnType(modelType) {
  if (typeof modelType !== 'string' || !modelType.trim()) return null;
  switch (modelType) {
    case 'string':
    case 'file':
    case 'nanoid':
      return 'string';
    case 'text':
      return 'text';
    case 'integer':
      return 'integer';
    case 'bigint':
      return 'bigint';
    case 'float':
      return 'float';
    case 'decimal':
      return 'decimal';
    case 'boolean':
      return 'boolean';
    case 'date':
      return 'date';
    case 'datetime':
    case 'timestamp':
      return 'datetime';
    case 'json':
    case 'array':
    case 'files':
      return 'json';
    case 'enum':
      return 'enum';
    case 'uuid':
      return 'uuid';
    default:
      return modelType;
  }
}

/**
 * Determine whether a DB column type is compatible with a model column type
 * @param {string} dbFamily
 * @param {string} modelFamily
 * @param {string} dialect
 * @returns {boolean}
 */
function areTypesCompatible(dbFamily, modelFamily, dialect) {
  if (!dbFamily || !modelFamily) return true;
  if (dbFamily === modelFamily) return true;

  // Enum is commonly stored as text/varchar in SQLite & PostgreSQL
  if (modelFamily === 'enum' && (dbFamily === 'string' || dbFamily === 'text')) {
    return true;
  }

  if (isSqliteDialect(dialect)) {
    // SQLite stores bigint as integer, uuid as char/varchar, json as text/json
    if (modelFamily === 'bigint' && dbFamily === 'integer') return true;
    if (modelFamily === 'uuid' && dbFamily === 'string') return true;
    if (modelFamily === 'json' && dbFamily === 'text') return true;
    if (modelFamily === 'decimal' && (dbFamily === 'float' || dbFamily === 'integer')) return true;
  }

  return false;
}

/**
 * Detect column-level alterations (nullable, type, maxLength) for an existing column
 * @param {string} colName
 * @param {import('../types').ColumnMeta} colMeta
 * @param {Object} dbCol
 * @param {string} dialect
 * @returns {Array<{ column: string, reason: string, from: any, to: any }>}
 */
function detectColumnAlterations(colName, colMeta, dbCol, dialect) {
  const diffs = [];
  if (!colMeta || !dbCol) return diffs;

  // 1. Nullable drift (skip primary keys, which are always NOT NULL)
  if (!colMeta.primary && typeof dbCol.nullable === 'boolean') {
    const modelNullable = Boolean(colMeta.nullable);
    if (modelNullable !== dbCol.nullable) {
      diffs.push({
        column: colName,
        reason: 'nullable',
        from: dbCol.nullable,
        to: modelNullable,
      });
    }
  }

  // 2. Type drift
  const dbFamily = normalizeDbColumnType(dbCol.type);
  const modelFamily = normalizeModelColumnType(colMeta.type);
  if (dbFamily && modelFamily && !areTypesCompatible(dbFamily, modelFamily, dialect)) {
    diffs.push({
      column: colName,
      reason: 'type',
      from: dbCol.type,
      to: colMeta.type,
    });
  }

  // 3. maxLength drift for string columns
  if (dbFamily === 'string' && modelFamily === 'string') {
    const dbMax = dbCol.maxLength !== null && dbCol.maxLength !== undefined ? Number(dbCol.maxLength) : NaN;
    const defaultMax = colMeta.type === 'file' ? 2048 : (colMeta.type === 'nanoid' ? 21 : 255);
    const modelMax = Number(colMeta.maxLength || defaultMax);
    if (Number.isFinite(dbMax) && dbMax > 0 && Number.isFinite(modelMax) && dbMax !== modelMax) {
      diffs.push({
        column: colName,
        reason: 'maxLength',
        from: dbMax,
        to: modelMax,
      });
    }
  }

  return diffs;
}

/**
 * Best-effort introspection of existing table indexes for SQLite & PostgreSQL.
 * Returns null when introspection is unavailable (e.g. mock Knex or unsupported dialect).
 * @param {import('knex').Knex} knex
 * @param {string} tableName
 * @returns {Promise<Array<{ name: string, columns: string[], unique: boolean }>|null>}
 */
async function introspectTableIndexes(knex, tableName) {
  if (!knex || typeof knex.raw !== 'function') return null;
  const dialect = getDialect(knex);
  if (!dialect) return null;

  try {
    if (isSqliteDialect(dialect)) {
      const safeTable = tableName.replace(/'/g, "''");
      const listRes = await knex.raw(`PRAGMA index_list('${safeTable}')`);
      const indexRows = Array.isArray(listRes) ? listRes : (listRes?.rows || []);
      const results = [];
      for (const idx of indexRows) {
        if (!idx || !idx.name) continue;
        const safeIdx = String(idx.name).replace(/'/g, "''");
        const infoRes = await knex.raw(`PRAGMA index_info('${safeIdx}')`);
        const infoRows = Array.isArray(infoRes) ? infoRes : (infoRes?.rows || []);
        const cols = infoRows
          .slice()
          .sort((a, b) => (a.seqno ?? 0) - (b.seqno ?? 0))
          .map((r) => r.name)
          .filter(Boolean);
        results.push({
          name: idx.name,
          columns: cols,
          unique: Boolean(idx.unique),
        });
      }
      return results;
    }

    if (dialect === 'pg' || dialect === 'postgres' || dialect === 'postgresql') {
      const res = await knex.raw(
        'SELECT indexname, indexdef FROM pg_indexes WHERE tablename = ?',
        [tableName]
      );
      const rows = res?.rows || (Array.isArray(res) ? res : []);
      return rows.map((row) => {
        const def = String(row.indexdef || '');
        const match = def.match(/\(([^)]+)\)\s*$/);
        const cols = match
          ? match[1].split(',').map((c) => c.trim().replace(/^"|"$/g, ''))
          : [];
        return {
          name: row.indexname,
          columns: cols,
          unique: /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(def),
        };
      });
    }
  } catch (_) {
    return null;
  }

  return null;
}

/**
 * Check if a normalized model index already exists in introspected DB indexes
 * @param {{ columns: string[], unique?: boolean, name?: string|null }} modelIdx
 * @param {Array<{ name: string, columns: string[], unique: boolean }>} existingIndexes
 * @returns {boolean}
 */
function hasMatchingIndex(modelIdx, existingIndexes) {
  const targetColsKey = modelIdx.columns.join('\u0000');
  const targetUnique = Boolean(modelIdx.unique);
  return existingIndexes.some((dbIdx) => {
    if (modelIdx.name && dbIdx.name === modelIdx.name) return true;
    return dbIdx.columns.join('\u0000') === targetColsKey && Boolean(dbIdx.unique) === targetUnique;
  });
}

/**
 * Compare models with existing database schema to find diffs
 * @param {Object} options
 * @param {import('knex').Knex} options.knex - Active Knex instance
 * @param {import('../types').ModelDefinition[]} [options.models] - List of models to diff
 * @param {boolean} [options.includeDrops=false] - Whether to generate dropColumn for removed fields
 * @param {boolean} [options.detectAlterations=false] - Opt-in detection of column nullable/type/maxLength drift
 * @returns {Promise<{ hasChanges: boolean, changes: Array<Object> }>}
 */
async function diffSchema(options = {}) {
  const {
    knex,
    models = [...getAllModels().values()],
    includeDrops = false,
    detectAlterations = false,
  } = options;

  if (!knex) {
    throw new Error('diffSchema requires an active knex instance');
  }

  const dialect = getDialect(knex);
  const sortedModels = sortModelsByDependencies(models);
  const changes = [];

  for (const model of sortedModels) {
    const tableExists = await knex.schema.hasTable(model.table);

    if (!tableExists) {
      // Table doesn't exist at all -> generate createTable
      const migrationName = generateMigrationName(model, 'create');
      const content = scaffoldMigration(model);
      changes.push({
        model: model.name,
        table: model.table,
        type: 'create_table',
        addedColumns: Array.from(model.columns.keys()),
        removedColumns: [],
        alteredColumns: [],
        addedIndexes: Array.isArray(model.indexes) ? [...model.indexes] : [],
        migrationName,
        content,
      });
      continue;
    }

    // Table exists -> inspect columns
    const columnInfo = await knex(model.table).columnInfo();
    const existingColNames = new Set(Object.keys(columnInfo));

    const addedColumns = new Map();
    const alteredColumns = new Map();
    const alterations = [];

    for (const [colName, colMeta] of model.columns.entries()) {
      if (!existingColNames.has(colName)) {
        addedColumns.set(colName, colMeta);
      } else if (detectAlterations) {
        const colDiffs = detectColumnAlterations(colName, colMeta, columnInfo[colName], dialect);
        if (colDiffs.length > 0) {
          alteredColumns.set(colName, colMeta);
          alterations.push(...colDiffs);
        }
      }
    }

    const removedColumnNames = [];
    if (includeDrops) {
      for (const existingCol of existingColNames) {
        // Skip knex internal migrations or common internal columns if needed
        if (!model.columns.has(existingCol)) {
          removedColumnNames.push(existingCol);
        }
      }
    }

    // Inspect model-level indexes when defined
    const addedIndexes = [];
    if (Array.isArray(model.indexes) && model.indexes.length > 0) {
      const existingIndexes = await introspectTableIndexes(knex, model.table);
      if (existingIndexes !== null) {
        for (const idx of model.indexes) {
          if (!hasMatchingIndex(idx, existingIndexes)) {
            addedIndexes.push(idx);
          }
        }
      }
    }

    if (
      addedColumns.size > 0 ||
      removedColumnNames.length > 0 ||
      alteredColumns.size > 0 ||
      addedIndexes.length > 0
    ) {
      const addedKeys = Array.from(addedColumns.keys());
      const alteredKeys = Array.from(alteredColumns.keys());
      let migrationName;
      if (
        addedKeys.length > 0 &&
        removedColumnNames.length === 0 &&
        alteredKeys.length === 0 &&
        addedIndexes.length === 0
      ) {
        const prefix = addedKeys.slice(0, 3).join('_');
        migrationName = `add_${prefix}${addedKeys.length > 3 ? '_etc' : ''}_to_${model.table}_table`;
      } else if (
        addedKeys.length === 0 &&
        removedColumnNames.length > 0 &&
        alteredKeys.length === 0 &&
        addedIndexes.length === 0
      ) {
        const prefix = removedColumnNames.slice(0, 3).join('_');
        migrationName = `drop_${prefix}${removedColumnNames.length > 3 ? '_etc' : ''}_from_${model.table}_table`;
      } else {
        migrationName = `alter_${model.table}_table`;
      }
      const content = scaffoldAlterMigration(model.table, addedColumns, removedColumnNames, {
        alteredColumns,
        addedIndexes,
      });

      changes.push({
        model: model.name,
        table: model.table,
        type: 'alter_table',
        addedColumns: addedKeys,
        removedColumns: removedColumnNames,
        alteredColumns: alteredKeys,
        ...(detectAlterations ? { alterations } : {}),
        addedIndexes,
        migrationName,
        content,
      });
    }
  }

  return {
    hasChanges: changes.length > 0,
    changes,
  };
}

/**
 * High-level makemigrations execution: diffs schema and writes migration files
 * @param {Object} options
 * @param {import('knex').Knex} options.knex - Knex instance
 * @param {string} [options.modelsDir='./models'] - Models directory
 * @param {string} [options.migrationDir='./migrations'] - Target migrations directory
 * @param {boolean} [options.dryRun=false] - Preview without writing files
 * @param {boolean} [options.includeDrops=false] - Include dropColumn operations
 * @param {boolean} [options.detectAlterations=false] - Opt-in detection of column nullable/type/maxLength drift
 * @param {string} [options.name] - Custom migration name override (must match /^[a-zA-Z0-9_-]+$/)
 * @returns {Promise<{ hasChanges: boolean, created: Array<Object>, skipped: Array<Object> }>}
 */
async function makeMigrations(options = {}) {
  const {
    knex,
    modelsDir = './models',
    migrationDir = './migrations',
    dryRun = false,
    includeDrops = false,
    detectAlterations = false,
    name = null,
  } = options;

  if (name !== null && name !== undefined) {
    assertValidMigrationName(name);
  }

  let models;
  if (fs.existsSync(path.resolve(process.cwd(), modelsDir))) {
    models = loadModelsFromDirectory(modelsDir);
  } else {
    models = [...getAllModels().values()];
  }

  const { hasChanges, changes } = await diffSchema({
    knex,
    models,
    includeDrops,
    detectAlterations,
  });

  const created = [];
  const skipped = [];

  if (!hasChanges) {
    return { hasChanges: false, created, skipped };
  }

  const absoluteMigrationDir = path.resolve(process.cwd(), migrationDir);
  if (!dryRun && !fs.existsSync(absoluteMigrationDir)) {
    fs.mkdirSync(absoluteMigrationDir, { recursive: true });
  }

  changes.forEach((change, index) => {
    const customName = name && changes.length === 1 ? name : change.migrationName;
    assertValidMigrationName(customName);

    const stamp = migrationTimestamp(new Date(Date.now() + index * 1000));
    const filename = `${stamp}_${customName}.js`;
    const filepath = path.join(absoluteMigrationDir, filename);

    if (!dryRun) {
      fs.writeFileSync(filepath, change.content, 'utf8');
    }

    created.push({
      model: change.model,
      table: change.table,
      type: change.type,
      addedColumns: change.addedColumns,
      removedColumns: change.removedColumns,
      alteredColumns: change.alteredColumns,
      addedIndexes: change.addedIndexes,
      file: filename,
      path: filepath,
      content: change.content,
    });
  });

  return {
    hasChanges: true,
    created,
    skipped,
  };
}

module.exports = {
  diffSchema,
  makeMigrations,
  VALID_MIGRATION_NAME_RE,
  assertValidMigrationName,
};
