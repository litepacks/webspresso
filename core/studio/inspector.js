'use strict';

/**
 * Webspresso DB Studio Schema & Query Inspector
 * Provides dialect-agnostic metadata extraction and CRUD operations for SQLite, Postgres, MySQL
 * @module core/studio/inspector
 */

/**
 * Detect database dialect from knex client
 * @param {import('knex').Knex} knex
 * @returns {'sqlite'|'postgres'|'mysql'|'other'}
 */
function getDialect(knex) {
  const client = knex.client?.dialect || knex.client?.config?.client || '';
  const str = String(client).toLowerCase();
  if (str.includes('sqlite') || str.includes('d1')) return 'sqlite';
  if (str.includes('pg') || str.includes('postgres')) return 'postgres';
  if (str.includes('mysql') || str.includes('mariadb')) return 'mysql';
  return 'sqlite';
}

/**
 * Quote a SQL identifier safely for SQLite/Postgres double-quote identifiers.
 * @param {string} name
 * @returns {string}
 */
function quoteDoubleIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * Lists all user tables and row counts in the database without N+1 COUNT(*) queries
 * @param {import('knex').Knex} knex
 * @returns {Promise<Array<{ name: string, count: number }>>}
 */
async function listTables(knex) {
  const dialect = getDialect(knex);

  if (dialect === 'postgres') {
    const rows = await knex.raw(
      `SELECT t.table_name AS name, COALESCE(s.n_live_tup, 0) AS count
       FROM information_schema.tables t
       LEFT JOIN pg_stat_user_tables s
         ON s.schemaname = t.table_schema AND s.relname = t.table_name
       WHERE t.table_schema = 'public'
         AND t.table_type = 'BASE TABLE'
         AND t.table_name NOT LIKE 'knex_%'
       ORDER BY t.table_name ASC`
    );
    const list = rows.rows || [];
    return list.map((r) => ({ name: r.name || r.table_name, count: Number(r.count || 0) }));
  }

  if (dialect === 'mysql') {
    try {
      const rows = await knex.raw(
        `SELECT TABLE_NAME AS name, COALESCE(TABLE_ROWS, 0) AS count
         FROM information_schema.tables
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_TYPE = 'BASE TABLE'
           AND TABLE_NAME NOT LIKE 'knex_%'
         ORDER BY TABLE_NAME ASC`
      );
      const list = Array.isArray(rows[0]) ? rows[0] : (rows.rows || rows);
      return list.map((r) => ({ name: r.name || r.TABLE_NAME, count: Number(r.count || r.TABLE_ROWS || 0) }));
    } catch (_) {
      // Fallback if information_schema is restricted
    }
  }

  let tableNames = [];
  if (dialect === 'sqlite') {
    const rows = await knex.raw(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_knex%' AND name NOT LIKE 'knex_%' ORDER BY name ASC"
    );
    const list = Array.isArray(rows) ? rows : (rows.rows || rows.results || []);
    tableNames = list.map((r) => r.name || r.NAME);
  } else {
    const rows = await knex.raw('SHOW TABLES');
    const list = Array.isArray(rows[0]) ? rows[0] : (rows.rows || rows);
    tableNames = list.map((r) => Object.values(r)[0]);
  }

  if (tableNames.length === 0) {
    return [];
  }

  // Batch COUNT(*) queries via UNION ALL (chunks of 50 to stay well within SQLite's compound-SELECT limit)
  const countsMap = new Map();
  const BATCH_SIZE = 50;
  for (let i = 0; i < tableNames.length; i += BATCH_SIZE) {
    const batch = tableNames.slice(i, i + BATCH_SIZE);
    try {
      const parts = [];
      const bindings = [];
      for (const name of batch) {
        parts.push(`SELECT ? AS name, COUNT(*) AS c FROM ${quoteDoubleIdent(name)}`);
        bindings.push(name);
      }
      const unionRaw = await knex.raw(parts.join(' UNION ALL '), bindings);
      const unionRows = Array.isArray(unionRaw) ? unionRaw : (unionRaw.rows || unionRaw.results || []);
      for (const r of unionRows) {
        countsMap.set(r.name, Number(r.c || r.count || 0));
      }
    } catch (_) {
      // Fallback per-table only if a batch query fails (e.g. broken view or virtual table)
      for (const name of batch) {
        try {
          const cRes = await knex(name).count({ c: '*' });
          countsMap.set(name, Number(cRes[0]?.c || cRes[0]?.count || 0));
        } catch {
          countsMap.set(name, 0);
        }
      }
    }
  }

  return tableNames.map((name) => ({ name, count: countsMap.get(name) ?? 0 }));
}

/**
 * Gets column metadata for a given table
 * @param {import('knex').Knex} knex
 * @param {string} tableName
 * @returns {Promise<Array<{ name: string, type: string, nullable: boolean, defaultValue: any, isPrimaryKey: boolean }>>}
 */
async function getTableSchema(knex, tableName) {
  if (typeof tableName !== 'string' || !/^[a-zA-Z0-9_]+$/.test(tableName)) {
    throw new Error('Invalid table name');
  }

  const dialect = getDialect(knex);

  if (dialect === 'sqlite') {
    const rawInfo = await knex.raw(`PRAGMA table_info("${tableName}")`);
    const cols = Array.isArray(rawInfo) ? rawInfo : (rawInfo.rows || rawInfo.results || []);
    return cols.map((c) => ({
      name: c.name,
      type: (c.type || 'TEXT').toLowerCase(),
      nullable: c.notnull === 0,
      defaultValue: c.dflt_value,
      isPrimaryKey: Boolean(c.pk > 0),
    }));
  }

  if (dialect === 'postgres') {
    const res = await knex.raw(
      `SELECT column_name, data_type, is_nullable, column_default 
       FROM information_schema.columns 
       WHERE table_schema = 'public' AND table_name = ?
       ORDER BY ordinal_position ASC`,
      [tableName]
    );
    const pkRes = await knex.raw(
      `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
         AND tc.table_schema = kcu.table_schema
       WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_name = ?`,
      [tableName]
    );
    const pkCols = new Set((pkRes.rows || []).map((r) => r.column_name));
    return (res.rows || []).map((c) => ({
      name: c.column_name,
      type: c.data_type.toLowerCase(),
      nullable: c.is_nullable === 'YES',
      defaultValue: c.column_default,
      isPrimaryKey: pkCols.has(c.column_name),
    }));
  }

  // Fallback knex columnInfo
  const info = await knex(tableName).columnInfo();
  return Object.entries(info).map(([name, meta]) => ({
    name,
    type: meta.type || 'string',
    nullable: meta.nullable,
    defaultValue: meta.defaultValue,
    isPrimaryKey: name === 'id',
  }));
}

/**
 * Fetches paginated rows with filtering and sorting
 * @param {import('knex').Knex} knex
 * @param {string} tableName
 * @param {Object} [options]
 * @returns {Promise<{ rows: Array<any>, total: number, page: number, limit: number, totalPages: number }>}
 */
const FORBIDDEN_COLUMN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeIdentifier(value, label) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_]+$/.test(value) || FORBIDDEN_COLUMN_NAMES.has(value)) {
    throw new Error(`Invalid ${label}: "${String(value)}"`);
  }
  return value;
}

/**
 * Fetch the set of valid column names for a table from its schema.
 * @param {import('knex').Knex} knex
 * @param {string} tableName
 * @returns {Promise<Set<string>>}
 */
async function getValidColumnSet(knex, tableName) {
  const schema = await getTableSchema(knex, tableName);
  return new Set(schema.map((c) => c.name));
}

/**
 * Resolve the primary key column for a table dynamically from its schema, falling back to 'id'.
 * @param {import('knex').Knex} knex
 * @param {string} tableName
 * @param {Array<Object>} [schema]
 * @returns {Promise<string>}
 */
async function getPrimaryKeyColumn(knex, tableName, schema) {
  const cols = Array.isArray(schema) ? schema : await getTableSchema(knex, tableName);
  const pkCol = cols.find((c) => c.isPrimaryKey);
  if (pkCol && pkCol.name) return pkCol.name;
  const hasId = cols.some((c) => c.name === 'id');
  return hasId ? 'id' : (cols[0]?.name || 'id');
}

/**
 * Validate and sanitize row payload keys against the table's schema and safe identifier allowlist.
 * Prevents prototype pollution and SQL identifier injection via object keys.
 * @param {import('knex').Knex} knex
 * @param {string} tableName
 * @param {unknown} data
 * @returns {Promise<Record<string, any>>}
 */
async function validateRowData(knex, tableName, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Row data must be a plain object');
  }

  const validCols = await getValidColumnSet(knex, tableName);
  const sanitized = {};

  for (const key of Object.keys(data)) {
    assertSafeIdentifier(key, 'column name');
    if (validCols.size > 0 && !validCols.has(key)) {
      throw new Error(`Unknown column "${key}" for table "${tableName}"`);
    }
    sanitized[key] = data[key];
  }

  if (Object.keys(sanitized).length === 0) {
    throw new Error('Row data must contain at least one valid column');
  }

  return sanitized;
}

async function getTableRows(knex, tableName, options = {}) {
  assertSafeIdentifier(tableName, 'table name');
  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.max(1, Math.min(100, parseInt(options.limit, 10) || 25));
  const offset = (page - 1) * limit;
  const sort = options.sort ? assertSafeIdentifier(options.sort, 'sort column') : null;
  const order = options.order === 'desc' ? 'desc' : 'asc';
  const search = options.search ? String(options.search).trim() : '';

  if (sort) {
    const validCols = await getValidColumnSet(knex, tableName);
    if (validCols.size > 0 && !validCols.has(sort)) {
      throw new Error(`Unknown sort column "${sort}" for table "${tableName}"`);
    }
  }

  let query = knex(tableName);

  if (search) {
    const cols = await getTableSchema(knex, tableName);
    const textCols = cols.filter((c) =>
      ['text', 'varchar', 'char', 'string'].some((t) => c.type.includes(t))
    );
    if (textCols.length > 0) {
      query = query.where((builder) => {
        textCols.forEach((col, idx) => {
          if (idx === 0) {
            builder.where(col.name, 'like', `%${search}%`);
          } else {
            builder.orWhere(col.name, 'like', `%${search}%`);
          }
        });
      });
    }
  }

  const countQuery = query.clone();
  const cRes = await countQuery.count({ c: '*' });
  const total = Number(cRes[0]?.c || cRes[0]?.count || 0);

  if (sort) {
    query = query.orderBy(sort, order);
  }

  const rows = await query.limit(limit).offset(offset);
  const totalPages = Math.ceil(total / limit) || 1;
  const pkField = await getPrimaryKeyColumn(knex, tableName);

  return {
    rows,
    total,
    page,
    limit,
    totalPages,
    pkField,
  };
}

/**
 * Insert a new record
 * @param {import('knex').Knex} knex
 * @param {string} tableName
 * @param {Object} data
 * @returns {Promise<any>}
 */
async function insertRow(knex, tableName, data) {
  assertSafeIdentifier(tableName, 'table name');
  const sanitized = await validateRowData(knex, tableName, data);
  const res = await knex(tableName).insert(sanitized);
  return { success: true, result: res };
}

/**
 * Update an existing record
 * @param {import('knex').Knex} knex
 * @param {string} tableName
 * @param {string|number} id
 * @param {Object} data
 * @param {string} [pkField] - Primary key column (resolved dynamically from schema if omitted)
 * @returns {Promise<any>}
 */
async function updateRow(knex, tableName, id, data, pkField) {
  assertSafeIdentifier(tableName, 'table name');
  const resolvedPk = pkField ? assertSafeIdentifier(pkField, 'primary key column') : await getPrimaryKeyColumn(knex, tableName);
  const validCols = await getValidColumnSet(knex, tableName);
  if (validCols.size > 0 && !validCols.has(resolvedPk)) {
    throw new Error(`Unknown primary key column "${resolvedPk}" for table "${tableName}"`);
  }
  const sanitized = await validateRowData(knex, tableName, data);
  const count = await knex(tableName).where(resolvedPk, id).update(sanitized);
  return { success: true, updated: count };
}

/**
 * Delete a record
 * @param {import('knex').Knex} knex
 * @param {string} tableName
 * @param {string|number} id
 * @param {string} [pkField] - Primary key column (resolved dynamically from schema if omitted)
 * @returns {Promise<any>}
 */
async function deleteRow(knex, tableName, id, pkField) {
  assertSafeIdentifier(tableName, 'table name');
  const resolvedPk = pkField ? assertSafeIdentifier(pkField, 'primary key column') : await getPrimaryKeyColumn(knex, tableName);
  const validCols = await getValidColumnSet(knex, tableName);
  if (validCols.size > 0 && !validCols.has(resolvedPk)) {
    throw new Error(`Unknown primary key column "${resolvedPk}" for table "${tableName}"`);
  }
  const count = await knex(tableName).where(resolvedPk, id).delete();
  return { success: true, deleted: count };
}

/**
 * Execute raw SQL query with execution timing
 * @param {import('knex').Knex} knex
 * @param {string} sql
 * @param {Array<any>} [bindings=[]]
 * @returns {Promise<{ rows: Array<any>, durationMs: number, changes?: number }>}
 */
async function executeRawQuery(knex, sql, bindings = []) {
  if (typeof sql !== 'string') {
    throw new TypeError('SQL query must be a string');
  }
  const cleanBindings = Array.isArray(bindings) ? bindings : [];
  const start = Date.now();
  const rawRes = await knex.raw(sql, cleanBindings);
  const durationMs = Date.now() - start;

  let rows = [];
  if (Array.isArray(rawRes)) {
    rows = rawRes;
  } else if (rawRes && Array.isArray(rawRes.rows)) {
    rows = rawRes.rows;
  } else if (rawRes && Array.isArray(rawRes.results)) {
    rows = rawRes.results;
  } else if (rawRes && typeof rawRes === 'object') {
    rows = [rawRes];
  }

  return {
    rows,
    durationMs,
    changes: rawRes?.meta?.changes || rawRes?.rowCount,
  };
}

module.exports = {
  getDialect,
  listTables,
  getTableSchema,
  getPrimaryKeyColumn,
  getTableRows,
  insertRow,
  updateRow,
  deleteRow,
  executeRawQuery,
};
