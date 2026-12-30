/**
 * Webspresso ORM - Query Builder
 * Fluent query builder wrapping Knex
 * @module core/orm/query-builder
 */

const {
  applyScopes,
  createScopeContext,
  applyUpdateModifiers,
  getSoftDeleteData,
  checkUpdateRls,
} = require('./scopes');
const { loadRelations } = require('./eager-loader');
const { resolveRelationModel, getRelationKeys } = require('./model');
const { ensureArray } = require('./utils');
const { ModelEvents, createEventContext, Hooks, HookCancellationError } = require('./events');
const {
  getJsonColumns,
  serializeJsonFields,
  deserializeJsonFields,
} = require('./json-fields');
const { getAmbientTransaction, ambientTxState } = require('./transaction');
const { validateQueryComplexity } = require('./complexity');
const { buildSearchClause } = require('./search');
const { isPublicColumn } = require('./query-filters');

/**
 * Strip surrounding SQL identifier quotes (`"`, `` ` ``, `[...]`) from a token
 * @param {string} token
 * @returns {string}
 */
function stripIdentifierQuotes(token) {
  const s = String(token || '').trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith('`') && s.endsWith('`')) ||
    (s.startsWith('[') && s.endsWith(']'))
  ) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Parse a column specification string into its base column name and optional alias.
 * Supports plain names, table-qualified names, quoted identifiers, `AS` aliases,
 * and implicit space aliases. Returns null for wildcards or complex SQL expressions.
 *
 * @param {string} spec
 * @returns {{ column: string, alias: string|null }|null}
 */
function parseColumnSpec(spec) {
  if (typeof spec !== 'string') return null;
  const trimmed = spec.trim();
  if (!trimmed || trimmed === '*' || trimmed.endsWith('.*')) return null;

  const match = trimmed.match(
    /^(?:(?:["`\[][\w$]+["`\]]|[\w$]+)\s*\.\s*)?(?:["`\[]([\w$]+)["`\]]|([\w$]+))(?:\s+(?:as\s+)?(?:["`\[]([\w$]+)["`\]]|([\w$]+)))?$/i
  );
  if (!match) return null;

  const column = match[1] || match[2];
  const alias = match[3] || match[4] || null;
  return { column, alias };
}

/**
 * Reject aliased selections of hidden or non-public columns (which would rename a
 * column past `toJSON()` hidden-column omission).
 *
 * @param {import('./types').ModelDefinition} model
 * @param {*} spec
 */
function assertSafeSelectSpec(model, spec) {
  if (typeof spec === 'string') {
    const parsed = parseColumnSpec(spec);
    if (parsed && parsed.alias && !isPublicColumn(model, parsed.column)) {
      throw new Error(
        `Cannot select hidden or non-public column "${parsed.column}" as "${parsed.alias}" on model "${model?.name || 'Unknown'}"`
      );
    }
    return;
  }

  if (
    spec &&
    typeof spec === 'object' &&
    typeof spec.toSQL !== 'function' &&
    typeof spec.toKnex !== 'function' &&
    !Array.isArray(spec)
  ) {
    for (const [alias, expr] of Object.entries(spec)) {
      if (typeof expr === 'string') {
        const parsed = parseColumnSpec(expr);
        const col = parsed ? parsed.column : stripIdentifierQuotes(expr.split('.').pop());
        if (!isPublicColumn(model, col)) {
          throw new Error(
            `Cannot select hidden or non-public column "${col}" as "${alias}" on model "${model?.name || 'Unknown'}"`
          );
        }
      }
    }
  }
}

/**
 * Create a new query builder
 * @param {import('./types').ModelDefinition} model - Model definition
 * @param {import('knex').Knex|import('knex').Knex.Transaction} knex - Knex instance or transaction
 * @param {import('./types').ScopeContext} [initialContext] - Initial scope context
 * @returns {QueryBuilder}
 */
const { applyHiddenSerialization } = require('./hidden');

function createQueryBuilder(model, knex, initialContext, cacheLayer = null) {
  return new QueryBuilder(model, knex, initialContext, cacheLayer);
}

/**
 * QueryBuilder class
 * Provides a fluent interface for building SQL queries
 */
class QueryBuilder {
  /**
   * @param {import('./types').ModelDefinition} model
   * @param {import('knex').Knex|import('knex').Knex.Transaction} knex
   * @param {import('./types').ScopeContext} [initialContext]
   * @param {import('./cache/layer').OrmCacheLayer|null} [cacheLayer]
   */
  constructor(model, knex, initialContext, cacheLayer = null, _skipStateInit = false) {
    this.model = model;
    this.knex = knex;
    this.scopeContext = initialContext ? { ...initialContext } : createScopeContext();
    this.cacheLayer = cacheLayer;
    this.jsonColumns = _skipStateInit ? null : getJsonColumns(model);

    if (!_skipStateInit) {
      /** @type {import('./types').QueryState} */
      this.state = {
        wheres: [],
        orderBys: [],
        groupBys: [],
        havings: [],
        distinct: false,
        distinctColumns: [],
        selects: [],
        withs: [],
        withCounts: [],
        whereHas: [],
        limitValue: undefined,
        offsetValue: undefined,
        scopeContext: this.scopeContext,
      };
    }
  }

  /**
   * Select specific columns
   * @param {...string} columns - Columns to select
   * @returns {this}
   */
  select(...columns) {
    const flat = columns.flat();
    for (let i = 0; i < flat.length; i++) {
      assertSafeSelectSpec(this.model, flat[i]);
    }
    this.state.selects.push(...flat);
    return this;
  }

  /**
   * Set DISTINCT on the query
   * @param {...string} [columns] - Optional specific columns for distinct
   * @returns {this}
   */
  distinct(...columns) {
    this.state.distinct = true;
    const flat = columns.flat().filter(Boolean);
    if (flat.length > 0) {
      this.state.distinctColumns.push(...flat);
    }
    return this;
  }

  /**
   * Add a WHERE clause
   * @param {string|Object} columnOrConditions - Column name or conditions object
   * @param {string|*} [operatorOrValue] - Operator or value
   * @param {*} [value] - Value (if operator provided)
   * @returns {this}
   */
  where(columnOrConditions, operatorOrValue, value) {
    // Object form: where({ column: value, ... })
    if (typeof columnOrConditions === 'object' && columnOrConditions !== null) {
      for (const col of Object.keys(columnOrConditions)) {
        const val = columnOrConditions[col];
        this.state.wheres.push({
          column: col,
          operator: val === null ? 'is null' : '=',
          value: val,
          boolean: 'and',
        });
      }
      return this;
    }

    // Three-argument form: where('column', '>', value)
    if (value !== undefined) {
      let op = operatorOrValue;
      if (value === null) {
        if (op === '=' || op === 'is' || op === 'IS') op = 'is null';
        else if (op === '!=' || op === '<>' || op === 'is not' || op === 'IS NOT') op = 'is not null';
      }
      this.state.wheres.push({
        column: columnOrConditions,
        operator: op,
        value,
        boolean: 'and',
      });
      return this;
    }

    // Two-argument form: where('column', value)
    this.state.wheres.push({
      column: columnOrConditions,
      operator: operatorOrValue === null ? 'is null' : '=',
      value: operatorOrValue,
      boolean: 'and',
    });
    return this;
  }

  /**
   * Add an OR WHERE clause
   * @param {string|Object} columnOrConditions
   * @param {string|*} [operatorOrValue]
   * @param {*} [value]
   * @returns {this}
   */
  orWhere(columnOrConditions, operatorOrValue, value) {
    const startIndex = this.state.wheres.length;
    this.where(columnOrConditions, operatorOrValue, value);

    // Mark the new clauses as OR
    for (let i = startIndex; i < this.state.wheres.length; i++) {
      this.state.wheres[i].boolean = 'or';
    }
    return this;
  }

  /**
   * Add a raw WHERE clause
   * @param {string} sql - Raw SQL expression
   * @param {Array} [bindings=[]] - Parameter bindings
   * @returns {this}
   */
  whereRaw(sql, bindings = []) {
    this.state.wheres.push({
      raw: true,
      sql,
      bindings,
      boolean: 'and',
    });
    return this;
  }

  /**
   * Add a raw OR WHERE clause
   * @param {string} sql - Raw SQL expression
   * @param {Array} [bindings=[]] - Parameter bindings
   * @returns {this}
   */
  orWhereRaw(sql, bindings = []) {
    this.state.wheres.push({
      raw: true,
      sql,
      bindings,
      boolean: 'or',
    });
    return this;
  }

  /**
   * Add a WHERE IN clause
   * @param {string} column - Column name
   * @param {Array} values - Values array
   * @returns {this}
   */
  whereIn(column, values) {
    this.state.wheres.push({
      column,
      operator: 'in',
      value: values,
      boolean: 'and',
    });
    return this;
  }

  /**
   * Add a WHERE NOT clause (col != val or multiple columns)
   * @param {string|Object} column - Column name or object of { col: val }
   * @param {*} [value] - Value to compare against
   * @returns {this}
   */
  whereNot(column, value) {
    if (typeof column === 'object' && column !== null) {
      for (const [col, val] of Object.entries(column)) {
        this.where(col, '!=', val);
      }
      return this;
    }
    return this.where(column, '!=', value);
  }

  /**
   * Add a WHERE NOT IN clause
   * @param {string} column - Column name
   * @param {Array} values - Values array
   * @returns {this}
   */
  whereNotIn(column, values) {
    this.state.wheres.push({
      column,
      operator: 'not in',
      value: values,
      boolean: 'and',
    });
    return this;
  }

  /**
   * Add a WHERE NULL clause
   * @param {string} column - Column name
   * @returns {this}
   */
  whereNull(column) {
    this.state.wheres.push({
      column,
      operator: 'is null',
      value: null,
      boolean: 'and',
    });
    return this;
  }

  /**
   * Add a WHERE NOT NULL clause
   * @param {string} column - Column name
   * @returns {this}
   */
  whereNotNull(column) {
    this.state.wheres.push({
      column,
      operator: 'is not null',
      value: null,
      boolean: 'and',
    });
    return this;
  }

  /**
   * Add an OR WHERE NULL clause
   * @param {string} column - Column name
   * @returns {this}
   */
  orWhereNull(column) {
    this.state.wheres.push({
      column,
      operator: 'is null',
      value: null,
      boolean: 'or',
    });
    return this;
  }

  /**
   * Add an OR WHERE NOT NULL clause
   * @param {string} column - Column name
   * @returns {this}
   */
  orWhereNotNull(column) {
    this.state.wheres.push({
      column,
      operator: 'is not null',
      value: null,
      boolean: 'or',
    });
    return this;
  }

  /**
   * Add an OR WHERE IN clause
   * @param {string} column - Column name
   * @param {Array} values - Values array
   * @returns {this}
   */
  orWhereIn(column, values) {
    this.state.wheres.push({
      column,
      operator: 'in',
      value: values,
      boolean: 'or',
    });
    return this;
  }

  /**
   * Add an OR WHERE NOT IN clause
   * @param {string} column - Column name
   * @param {Array} values - Values array
   * @returns {this}
   */
  orWhereNotIn(column, values) {
    this.state.wheres.push({
      column,
      operator: 'not in',
      value: values,
      boolean: 'or',
    });
    return this;
  }

  /**
   * Add an OR WHERE NOT clause
   * @param {string|Object} column - Column name or object of { col: val }
   * @param {*} [value] - Value to compare against
   * @returns {this}
   */
  orWhereNot(column, value) {
    const startIndex = this.state.wheres.length;
    this.whereNot(column, value);
    for (let i = startIndex; i < this.state.wheres.length; i++) {
      this.state.wheres[i].boolean = 'or';
    }
    return this;
  }

  /**
   * Add a WHERE BETWEEN clause
   * @param {string} column - Column name
   * @param {[any, any]|Array} range - [min, max] values
   * @returns {this}
   */
  whereBetween(column, range) {
    this.state.wheres.push({
      column,
      operator: 'between',
      value: range,
      boolean: 'and',
    });
    return this;
  }

  /**
   * Add an OR WHERE BETWEEN clause
   * @param {string} column - Column name
   * @param {[any, any]|Array} range - [min, max] values
   * @returns {this}
   */
  orWhereBetween(column, range) {
    this.state.wheres.push({
      column,
      operator: 'between',
      value: range,
      boolean: 'or',
    });
    return this;
  }

  /**
   * Add a WHERE NOT BETWEEN clause
   * @param {string} column - Column name
   * @param {[any, any]|Array} range - [min, max] values
   * @returns {this}
   */
  whereNotBetween(column, range) {
    this.state.wheres.push({
      column,
      operator: 'not between',
      value: range,
      boolean: 'and',
    });
    return this;
  }

  /**
   * Add an OR WHERE NOT BETWEEN clause
   * @param {string} column - Column name
   * @param {[any, any]|Array} range - [min, max] values
   * @returns {this}
   */
  orWhereNotBetween(column, range) {
    this.state.wheres.push({
      column,
      operator: 'not between',
      value: range,
      boolean: 'or',
    });
    return this;
  }

  /**
   * Add ORDER BY clause
   * @param {string} column - Column name
   * @param {'asc'|'desc'} [direction='asc'] - Sort direction
   * @returns {this}
   */
  orderBy(column, direction = 'asc') {
    this.state.orderBys.push({ column, direction });
    return this;
  }

  /**
   * Add a raw ORDER BY clause
   * @param {string} sql - Raw SQL expression
   * @param {Array} [bindings=[]] - Parameter bindings
   * @returns {this}
   */
  orderByRaw(sql, bindings = []) {
    this.state.orderBys.push({ raw: true, sql, bindings });
    return this;
  }

  /**
   * Add a GROUP BY clause
   * @param {...string} columns - Column names to group by
   * @returns {this}
   */
  groupBy(...columns) {
    const flat = columns.flat().filter(Boolean);
    if (flat.length > 0) {
      this.state.groupBys.push({ columns: flat });
    }
    return this;
  }

  /**
   * Add a raw GROUP BY clause
   * @param {string} sql - Raw SQL expression
   * @param {Array} [bindings=[]] - Parameter bindings
   * @returns {this}
   */
  groupByRaw(sql, bindings = []) {
    this.state.groupBys.push({ raw: true, sql, bindings });
    return this;
  }

  /**
   * Add a HAVING clause
   * @param {string} column - Column name or aggregate expression
   * @param {string|*} [operatorOrValue] - Operator or value
   * @param {*} [value] - Value (if operator provided)
   * @returns {this}
   */
  having(column, operatorOrValue, value) {
    if (value !== undefined) {
      this.state.havings.push({
        column,
        operator: operatorOrValue,
        value,
        boolean: 'and',
      });
      return this;
    }
    this.state.havings.push({
      column,
      operator: '=',
      value: operatorOrValue,
      boolean: 'and',
    });
    return this;
  }

  /**
   * Add an OR HAVING clause
   * @param {string} column
   * @param {string|*} [operatorOrValue]
   * @param {*} [value]
   * @returns {this}
   */
  orHaving(column, operatorOrValue, value) {
    const startIndex = this.state.havings.length;
    this.having(column, operatorOrValue, value);
    for (let i = startIndex; i < this.state.havings.length; i++) {
      this.state.havings[i].boolean = 'or';
    }
    return this;
  }

  /**
   * Add a raw HAVING clause
   * @param {string} sql - Raw SQL expression
   * @param {Array} [bindings=[]] - Parameter bindings
   * @returns {this}
   */
  havingRaw(sql, bindings = []) {
    this.state.havings.push({
      raw: true,
      sql,
      bindings,
      boolean: 'and',
    });
    return this;
  }

  /**
   * Add an OR raw HAVING clause
   * @param {string} sql - Raw SQL expression
   * @param {Array} [bindings=[]] - Parameter bindings
   * @returns {this}
   */
  orHavingRaw(sql, bindings = []) {
    this.state.havings.push({
      raw: true,
      sql,
      bindings,
      boolean: 'or',
    });
    return this;
  }

  /**
   * Full-Text / Keyword Search across columns
   * Supports SQLite, PostgreSQL, and MySQL with dialect-aware FTS and tokenized LIKE fallback
   * @param {string} term - Search query string
   * @param {string|string[]} [columns] - Columns to search (defaults to model.searchable)
   * @param {Object} [options] - Search options
   * @param {'auto'|'fts'|'like'} [options.mode='auto'] - Search mode
   * @param {string} [options.language='english'] - PostgreSQL text search language
   * @param {boolean} [options.matchAllWords=true] - Require all words to match (AND)
   * @param {boolean} [options.exact=false] - Match exact phrase
   * @param {boolean} [options.rank=false] - Order by relevance rank (Postgres)
   * @param {string} [options.ftsTable] - Separate SQLite FTS virtual table name
   * @returns {this}
   */
  search(term, columns, options = {}) {
    const activeKnex = this.getActiveKnex();
    const clause = buildSearchClause({
      knex: activeKnex,
      model: this.model,
      term,
      columns,
      options,
    });

    if (!clause) {
      return this;
    }

    this.state.wheres.push({
      raw: true,
      sql: clause.sql,
      bindings: clause.bindings,
      boolean: clause.boolean || 'and',
    });

    if (clause.rankClause) {
      this.orderByRaw(clause.rankClause.sql, clause.rankClause.bindings);
    }

    return this;
  }

  /**
   * Add an OR Full-Text / Keyword Search clause
   * @param {string} term - Search query string
   * @param {string|string[]} [columns] - Columns to search
   * @param {Object} [options] - Search options
   * @returns {this}
   */
  orSearch(term, columns, options = {}) {
    return this.search(term, columns, { ...options, boolean: 'or' });
  }

  /**
   * Set LIMIT
   * @param {number} limit - Limit value
   * @returns {this}
   */
  limit(limit) {
    const validated = validateQueryComplexity(this.model, { limit });
    this.state.limitValue = validated.limit;
    return this;
  }

  /**
   * Set OFFSET
   * @param {number} offset - Offset value
   * @returns {this}
   */
  offset(offset) {
    this.state.offsetValue = offset;
    return this;
  }

  /**
   * Add relations to eager load
   * @param {...string} relations - Relation names
   * @returns {this}
   */
  with(...relations) {
    const flat = relations.flat();
    const validated = validateQueryComplexity(this.model, { includes: [...this.state.withs, ...flat] });
    this.state.withs = validated.includes;
    return this;
  }

  /**
   * Add relations to eager load (alias for with)
   * @param {...string} relations - Relation names or nested paths (e.g. 'author.profile')
   * @returns {this}
   */
  include(...relations) {
    return this.with(...relations);
  }

  /**
   * Add correlated COUNT(*) subquery for one or more relations
   * Supports `'posts'` (alias `posts_count`) or `'posts as postCount'`
   * @param {...(string|string[])} relations
   * @returns {this}
   */
  withCount(...relations) {
    const flat = relations.flat().filter((r) => typeof r === 'string' && r.trim());
    for (const rawSpec of flat) {
      const trimmedSpec = rawSpec.trim();
      const asMatch = trimmedSpec.match(/^(\S+)\s+as\s+([a-zA-Z0-9_]+)$/i);
      const relation = asMatch ? asMatch[1] : trimmedSpec;
      const alias = asMatch ? asMatch[2] : `${relation}_count`;
      this.state.withCounts.push({ relation, alias });
    }
    return this;
  }

  /**
   * Filter parent records where at least one related record exists matching optional callback
   * @param {string} relation - Relation name
   * @param {(qb: QueryBuilder) => void} [callback] - Optional constraint builder on related model
   * @returns {this}
   */
  whereHas(relation, callback = null) {
    if (!relation || typeof relation !== 'string') {
      throw new Error('whereHas(relation, callback) requires a relation name string');
    }
    this.state.whereHas.push({ relation: relation.trim(), callback: typeof callback === 'function' ? callback : null });
    return this;
  }

  /**
   * Include soft-deleted records
   * @returns {this}
   */
  withTrashed() {
    this.scopeContext.withTrashed = true;
    return this;
  }

  /**
   * Only include soft-deleted records
   * @returns {this}
   */
  onlyTrashed() {
    this.scopeContext.onlyTrashed = true;
    return this;
  }

  /**
   * Set tenant context
   * @param {*} tenantId - Tenant ID
   * @returns {this}
   */
  forTenant(tenantId) {
    this.scopeContext.tenantId = tenantId;
    return this;
  }

  /**
   * Set authenticated user context for RLS
   * @param {Object|null} user - User object
   * @returns {this}
   */
  forUser(user) {
    this.scopeContext.user = user;
    return this;
  }

  /**
   * Bypass Row Level Security on this query
   * @returns {this}
   */
  withoutRls() {
    this.scopeContext.rlsDisabled = true;
    return this;
  }

  /**
   * Explicitly disable multi-tenant scope on this query
   * @returns {this}
   */
  withoutTenant() {
    this.scopeContext.tenantDisabled = true;
    return this;
  }

  /**
   * Apply custom scope context
   * @param {Object} customContext
   * @returns {this}
   */
  withContext(customContext) {
    Object.assign(this.scopeContext, customContext);
    return this;
  }

  /**
   * Explicitly set action mode for RLS
   * @param {'read'|'update'|'delete'|'create'} action
   * @returns {this}
   */
  asAction(action) {
    this.action = action;
    return this;
  }

  /**
   * Resolve active Knex instance (explicit or ambient transaction)
   * @returns {import('knex').Knex|import('knex').Knex.Transaction}
   */
  getActiveKnex() {
    if (ambientTxState.count === 0) return this.knex;
    if (this.knex && (this.knex.isTransaction || typeof this.knex.commit === 'function')) {
      if (typeof this.knex.isCompleted === 'function' && this.knex.isCompleted()) {
        const ambientTrx = getAmbientTransaction(this.knex);
        if (ambientTrx) return ambientTrx;
        return this.knex;
      }
      return this.knex;
    }
    const ambientTrx = getAmbientTransaction(this.knex);
    if (ambientTrx) {
      return ambientTrx;
    }
    return this.knex;
  }

  /**
   * Transaction handle for lifecycle hooks (matches repository pattern)
   * @returns {import('knex').Knex.Transaction|null}
   */
  _hookTrx() {
    const active = this.getActiveKnex();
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
   * Build the Knex query
   * @param {Object} [options]
   * @param {boolean} [options.includeLimitOffset=true] - When false, omit LIMIT/OFFSET (for aggregates / pagination)
   * @returns {import('knex').Knex.QueryBuilder}
   */
  toKnex(options = {}) {
    const {
      includeLimitOffset = true,
      includeOrderBy = true,
      includeSelect = true,
      action = this.action || 'read',
      mutationData = null,
    } = options;
    const activeKnex = this.getActiveKnex();
    let qb = activeKnex(this.model.table);

    // Apply global scopes (soft delete, multi-tenant, RLS)
    qb = applyScopes(qb, this.scopeContext, this.model, action, mutationData);

    // Apply selects
    if (includeSelect && this.state.selects.length > 0) {
      qb = qb.select(this.state.selects);
    } else if (includeSelect && this.state.withCounts && this.state.withCounts.length > 0) {
      qb = qb.select(`${this.model.table}.*`);
    }

    // Apply withCount scalar subqueries
    if (includeSelect && this.state.withCounts && this.state.withCounts.length > 0) {
      for (const wc of this.state.withCounts) {
        const relDef = this.model.relations && this.model.relations[wc.relation];
        if (!relDef) {
          throw new Error(`Relation "${wc.relation}" is not defined on model "${this.model.name}"`);
        }
        const { localKey, foreignKey, relatedModel } = getRelationKeys(this.model, wc.relation);
        const ownerKey = relDef.ownerKey || relatedModel.primaryKey || 'id';
        const parentJoinCol = relDef.type === 'belongsTo' ? foreignKey : localKey;
        const childJoinCol = relDef.type === 'belongsTo' ? ownerKey : foreignKey;

        let sub = activeKnex(relatedModel.table)
          .count('*')
          .whereRaw('?? = ??', [
            `${relatedModel.table}.${childJoinCol}`,
            `${this.model.table}.${parentJoinCol}`,
          ]);
        sub = applyScopes(sub, this.scopeContext, relatedModel, 'read');
        qb = qb.select(sub.as(wc.alias));
      }
    }

    // Apply whereHas EXISTS subqueries
    if (this.state.whereHas && this.state.whereHas.length > 0) {
      for (const wh of this.state.whereHas) {
        const relDef = this.model.relations && this.model.relations[wh.relation];
        if (!relDef) {
          throw new Error(`Relation "${wh.relation}" is not defined on model "${this.model.name}"`);
        }
        const { localKey, foreignKey, relatedModel } = getRelationKeys(this.model, wh.relation);
        const ownerKey = relDef.ownerKey || relatedModel.primaryKey || 'id';
        const parentJoinCol = relDef.type === 'belongsTo' ? foreignKey : localKey;
        const childJoinCol = relDef.type === 'belongsTo' ? ownerKey : foreignKey;

        const relQb = createQueryBuilder(relatedModel, activeKnex, { ...this.scopeContext }, null);
        if (wh.callback) {
          wh.callback(relQb);
        }
        const subKnex = relQb
          .toKnex({ includeLimitOffset: false, includeOrderBy: false, includeSelect: false })
          .select(relatedModel.primaryKey || 'id')
          .whereRaw('?? = ??', [
            `${relatedModel.table}.${childJoinCol}`,
            `${this.model.table}.${parentJoinCol}`,
          ])
          .limit(1);

        qb = qb.whereExists(subKnex);
      }
    }

    // Apply distinct
    if (this.state.distinct) {
      if (this.state.distinctColumns && this.state.distinctColumns.length > 0) {
        qb = qb.distinct(...this.state.distinctColumns);
      } else {
        qb = qb.distinct();
      }
    }

    // Apply wheres: pure-AND queries chain directly onto qb without allocating a nested Knex child builder.
    // Whenever any OR or raw predicate exists, group inside parentheses so OR cannot bypass global scopes.
    if (this.state.wheres.length > 0) {
      const wheres = this.state.wheres;
      let needsGrouping = false;
      for (let i = 0; i < wheres.length; i++) {
        if (wheres[i].raw || (i > 0 && wheres[i].boolean === 'or')) {
          needsGrouping = true;
          break;
        }
      }

      if (!needsGrouping) {
        for (let i = 0; i < wheres.length; i++) {
          const where = wheres[i];
          switch (where.operator) {
            case 'in':
              qb = qb.whereIn(where.column, where.value);
              break;
            case 'not in':
              qb = qb.whereNotIn(where.column, where.value);
              break;
            case 'between':
              qb = qb.whereBetween(where.column, where.value);
              break;
            case 'not between':
              qb = qb.whereNotBetween(where.column, where.value);
              break;
            case 'is null':
              qb = qb.whereNull(where.column);
              break;
            case 'is not null':
              qb = qb.whereNotNull(where.column);
              break;
            default:
              qb = qb.where(where.column, where.operator, where.value);
          }
        }
      } else {
        qb = qb.where(function applyGroupedWheres() {
          let grouped = this;
          for (let i = 0; i < wheres.length; i++) {
            const where = wheres[i];
            const isOr = i > 0 && where.boolean === 'or';

            // Handle raw where clauses
            if (where.raw) {
              grouped = isOr
                ? grouped.orWhereRaw(where.sql, where.bindings)
                : grouped.whereRaw(where.sql, where.bindings);
              continue;
            }

            const method = isOr ? 'orWhere' : 'where';

            switch (where.operator) {
              case 'in':
                grouped = isOr
                  ? grouped.orWhereIn(where.column, where.value)
                  : grouped.whereIn(where.column, where.value);
                break;
              case 'not in':
                grouped = isOr
                  ? grouped.orWhereNotIn(where.column, where.value)
                  : grouped.whereNotIn(where.column, where.value);
                break;
              case 'between':
                grouped = isOr
                  ? grouped.orWhereBetween(where.column, where.value)
                  : grouped.whereBetween(where.column, where.value);
                break;
              case 'not between':
                grouped = isOr
                  ? grouped.orWhereNotBetween(where.column, where.value)
                  : grouped.whereNotBetween(where.column, where.value);
                break;
              case 'is null':
                grouped = isOr
                  ? grouped.orWhereNull(where.column)
                  : grouped.whereNull(where.column);
                break;
              case 'is not null':
                grouped = isOr
                  ? grouped.orWhereNotNull(where.column)
                  : grouped.whereNotNull(where.column);
                break;
              default:
                grouped = grouped[method](where.column, where.operator, where.value);
            }
          }
        });
      }
    }

    // Apply group by
    if (this.state.groupBys && this.state.groupBys.length > 0) {
      for (const groupBy of this.state.groupBys) {
        if (groupBy.raw) {
          qb = qb.groupByRaw(groupBy.sql, groupBy.bindings);
        } else {
          qb = qb.groupBy(...groupBy.columns);
        }
      }
    }

    // Apply havings
    if (this.state.havings && this.state.havings.length > 0) {
      for (const having of this.state.havings) {
        if (having.raw) {
          qb = having.boolean === 'or'
            ? qb.orHavingRaw(having.sql, having.bindings)
            : qb.havingRaw(having.sql, having.bindings);
        } else {
          const method = having.boolean === 'or' ? 'orHaving' : 'having';
          qb = qb[method](having.column, having.operator, having.value);
        }
      }
    }

    // Apply order by
    if (includeOrderBy) {
      for (const orderBy of this.state.orderBys) {
        if (orderBy.raw) {
          qb = qb.orderByRaw(orderBy.sql, orderBy.bindings);
        } else {
          qb = qb.orderBy(orderBy.column, orderBy.direction);
        }
      }
    }

    if (includeLimitOffset) {
      // Apply limit
      if (this.state.limitValue !== undefined) {
        qb = qb.limit(this.state.limitValue);
      }

      // Apply offset
      if (this.state.offsetValue !== undefined) {
        qb = qb.offset(this.state.offsetValue);
      }
    }

    return qb;
  }

  /**
   * Compile the query to a SQL string and parameter bindings
   * @param {Object} [options]
   * @returns {{ sql: string, bindings: Array<any>, method: string }}
   */
  toSQL(options = {}) {
    return this.toKnex(options).toSQL();
  }

  /**
   * Execute query and return first result
   * @returns {Promise<Object|null>}
   */
  async first() {
    const shouldEmit = ModelEvents.listeners.size > 0 && (
      ModelEvents.hasListeners(this.model.name, Hooks.BEFORE_FIND) ||
      ModelEvents.hasListeners(this.model.name, Hooks.AFTER_FIND)
    );
    const ctx = shouldEmit ? createEventContext(this.model.name, 'find', this._hookTrx()) : null;
    const self = this;

    async function loadFromDb() {
      if (shouldEmit) {
        await ModelEvents.emitAsync(self.model.name, Hooks.BEFORE_FIND, {}, ctx);
        if (ctx.isCancelled) {
          throw new HookCancellationError(ctx.cancelReason, self.model.name, Hooks.BEFORE_FIND);
        }
      }

      const qb = self.toKnex().first();
      const result = await qb;
      if (!result) return null;

      if (self.jsonColumns.size > 0) {
        deserializeJsonFields(result, self.jsonColumns);
      }

      const withs = self.getWiths();
      if (withs.length > 0) {
        await loadRelations([result], ensureArray(withs), self.model, self.getActiveKnex(), self.scopeContext);
      }

      if (shouldEmit) {
        ModelEvents.emit(self.model.name, Hooks.AFTER_FIND, result, ctx);
      }
      return result;
    }

    if (
      self.cacheLayer &&
      self.cacheLayer.strategyFor(self.model)
    ) {
      const strat = self.cacheLayer.strategyFor(self.model);
      const classification = self.cacheLayer.classifyQueryBuilder(self.model, self.state, 'first');
      if (!classification.cacheable) {
        self.cacheLayer.metrics.bypassed += 1;
        return loadFromDb();
      }
      const kind = classification.kind === 'pk' ? 'pk' : 'collection';
      const fingerprint = self.cacheLayer.queryBuilderFingerprint(
        self.model,
        self.scopeContext,
        self.state,
        'first'
      );
      const withs = self.getWiths();
      const tags = self.cacheLayer.buildReadTags(
        self.model,
        strat,
        kind,
        classification.kind === 'pk' ? classification.pkValue : null,
        withs
      );
      return self.cacheLayer.wrapRead(
        self.model,
        self.getActiveKnex(),
        self.scopeContext,
        fingerprint,
        tags,
        loadFromDb,
        (r) => r != null,
        withs
      );
    }

    return loadFromDb();
  }

  /**
   * Execute query and return all results
   * @returns {Promise<Object[]>}
   */
  async list() {
    const shouldEmit = ModelEvents.listeners.size > 0 && (
      ModelEvents.hasListeners(this.model.name, Hooks.BEFORE_FIND) ||
      ModelEvents.hasListeners(this.model.name, Hooks.AFTER_FIND)
    );
    const ctx = shouldEmit ? createEventContext(this.model.name, 'find', this._hookTrx()) : null;
    const self = this;

    async function loadFromDb() {
      if (shouldEmit) {
        await ModelEvents.emitAsync(self.model.name, Hooks.BEFORE_FIND, {}, ctx);
        if (ctx.isCancelled) {
          throw new HookCancellationError(ctx.cancelReason, self.model.name, Hooks.BEFORE_FIND);
        }
      }

      const results = await self.toKnex();

      if (self.jsonColumns.size > 0) {
        for (const record of results) {
          deserializeJsonFields(record, self.jsonColumns);
        }
      }

      const withs = self.getWiths();
      if (withs.length > 0 && results.length > 0) {
        await loadRelations(results, ensureArray(withs), self.model, self.getActiveKnex(), self.scopeContext);
      }

      if (shouldEmit) {
        for (const record of results) {
          ModelEvents.emit(self.model.name, Hooks.AFTER_FIND, record, ctx);
        }
      }
      return results;
    }

    if (self.cacheLayer && self.cacheLayer.strategyFor(self.model)) {
      const strat = self.cacheLayer.strategyFor(self.model);
      const classification = self.cacheLayer.classifyQueryBuilder(self.model, self.state, 'list');
      if (!classification.cacheable) {
        self.cacheLayer.metrics.bypassed += 1;
        return loadFromDb();
      }
      const fingerprint = self.cacheLayer.queryBuilderFingerprint(
        self.model,
        self.scopeContext,
        self.state,
        'list'
      );
      const withs = self.getWiths();
      const tags = self.cacheLayer.buildReadTags(self.model, strat, 'collection', null, withs);
      return self.cacheLayer.wrapRead(
        self.model,
        self.getActiveKnex(),
        self.scopeContext,
        fingerprint,
        tags,
        loadFromDb,
        () => true,
        withs
      );
    }

    return loadFromDb();
  }

  /**
   * Alias for list()
   * @returns {Promise<Object[]>}
   */
  async get() {
    return this.list();
  }

  /**
   * Alias for list()
   * @returns {Promise<Object[]>}
   */
  async find() {
    return this.list();
  }

  /**
   * Execute query and return count
   * @returns {Promise<number>}
   */
  async count() {
    const self = this;

    async function loadFromDb() {
      const baseKnex = self
        .toKnex({ includeLimitOffset: false, includeOrderBy: false, includeSelect: false });

      if (self.state.groupBys && self.state.groupBys.length > 0) {
        const result = await self.getActiveKnex().from(baseKnex.as('grouped_subquery')).count('* as count').first();
        return parseInt(result?.count || 0, 10);
      }

      const result = await baseKnex
        .count('* as count')
        .first();
      return parseInt(result?.count || 0, 10);
    }

    if (self.cacheLayer && self.cacheLayer.strategyFor(self.model)) {
      const strat = self.cacheLayer.strategyFor(self.model);
      const classification = self.cacheLayer.classifyQueryBuilder(self.model, self.state, 'count');
      if (!classification.cacheable) {
        self.cacheLayer.metrics.bypassed += 1;
        return loadFromDb();
      }
      const fingerprint = self.cacheLayer.queryBuilderFingerprint(
        self.model,
        self.scopeContext,
        self.state,
        'count'
      );
      const withs = self.getWiths();
      const tags = self.cacheLayer.buildReadTags(self.model, strat, 'collection', null, withs);
      return self.cacheLayer.wrapRead(
        self.model,
        self.getActiveKnex(),
        self.scopeContext,
        fingerprint,
        tags,
        loadFromDb,
        () => true,
        withs
      );
    }

    return loadFromDb();
  }

  /**
   * Check if any records exist (uses SELECT 1 ... LIMIT 1 instead of COUNT(*))
   * @returns {Promise<boolean>}
   */
  async exists() {
    const self = this;

    async function loadFromDb() {
      const pk = self.model.primaryKey || 'id';
      const row = await self
        .toKnex({ includeLimitOffset: false, includeOrderBy: false, includeSelect: false })
        .select(pk)
        .limit(1)
        .first();
      return Boolean(row);
    }

    if (self.cacheLayer && self.cacheLayer.strategyFor(self.model)) {
      const strat = self.cacheLayer.strategyFor(self.model);
      const classification = self.cacheLayer.classifyQueryBuilder(self.model, self.state, 'count');
      if (!classification.cacheable) {
        self.cacheLayer.metrics.bypassed += 1;
        return loadFromDb();
      }
      const fingerprint = self.cacheLayer.queryBuilderFingerprint(
        self.model,
        self.scopeContext,
        self.state,
        'exists'
      );
      const withs = self.getWiths();
      const tags = self.cacheLayer.buildReadTags(self.model, strat, 'collection', null, withs);
      return self.cacheLayer.wrapRead(
        self.model,
        self.getActiveKnex(),
        self.scopeContext,
        fingerprint,
        tags,
        loadFromDb,
        () => true,
        withs
      );
    }

    return loadFromDb();
  }

  /**
   * Execute query with pagination
   * @param {number} [page=1] - Page number (1-indexed)
   * @param {number} [perPage=15] - Items per page
   * @returns {Promise<import('./types').PaginatedResult>}
   */
  async paginate(page = 1, perPage = 15) {
    // Object form: paginate({ page, perPage }) or paginate({ page, limit })
    if (page && typeof page === 'object') {
      const opts = page;
      page = opts.page ?? 1;
      perPage = opts.perPage ?? opts.limit ?? 15;
    }
    const validated = validateQueryComplexity(this.model, { perPage });
    perPage = validated.perPage;
    page = Math.max(1, parseInt(page, 10) || 1);

    const shouldEmit = ModelEvents.listeners.size > 0 && (
      ModelEvents.hasListeners(this.model.name, Hooks.BEFORE_FIND) ||
      ModelEvents.hasListeners(this.model.name, Hooks.AFTER_FIND)
    );
    const ctx = shouldEmit ? createEventContext(this.model.name, 'find', this._hookTrx()) : null;
    const self = this;

    async function loadFromDb() {
      if (shouldEmit) {
        await ModelEvents.emitAsync(self.model.name, Hooks.BEFORE_FIND, {}, ctx);
        if (ctx.isCancelled) {
          throw new HookCancellationError(ctx.cancelReason, self.model.name, Hooks.BEFORE_FIND);
        }
      }

      const offset = (page - 1) * perPage;

      // Execute count query (without ORDER BY, LIMIT, OFFSET, or SELECT projections)
      // and data query (with pagination) in parallel to halve database latency
      const baseCountKnex = self
        .toKnex({ includeLimitOffset: false, includeOrderBy: false, includeSelect: false });

      const countPromise = (self.state.groupBys && self.state.groupBys.length > 0)
        ? self.getActiveKnex().from(baseCountKnex.as('grouped_subquery')).count('* as count').first()
        : baseCountKnex.count('* as count').first();

      const dataPromise = self
        .toKnex({ includeLimitOffset: false })
        .limit(perPage)
        .offset(offset);

      const [countResult, rawData] = await Promise.all([countPromise, dataPromise]);
      const total = parseInt(countResult?.count || 0, 10);
      const data = total === 0 ? [] : rawData;

      if (data.length > 0 && self.jsonColumns.size > 0) {
        for (const record of data) {
          deserializeJsonFields(record, self.jsonColumns);
        }
      }

      const withs = self.getWiths();
      if (withs.length > 0 && data.length > 0) {
        await loadRelations(data, ensureArray(withs), self.model, self.getActiveKnex(), self.scopeContext);
      }

      if (shouldEmit && data.length > 0) {
        for (const record of data) {
          ModelEvents.emit(self.model.name, Hooks.AFTER_FIND, record, ctx);
        }
      }

      return {
        data,
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
      };
    }

    if (self.cacheLayer && self.cacheLayer.strategyFor(self.model)) {
      const strat = self.cacheLayer.strategyFor(self.model);
      const classification = self.cacheLayer.classifyQueryBuilder(self.model, self.state, 'paginate');
      if (!classification.cacheable) {
        self.cacheLayer.metrics.bypassed += 1;
        return loadFromDb();
      }
      const fingerprint = self.cacheLayer.queryBuilderFingerprint(
        self.model,
        self.scopeContext,
        self.state,
        'paginate',
        { page, perPage }
      );
      const withs = self.getWiths();
      const tags = self.cacheLayer.buildReadTags(self.model, strat, 'collection', null, withs);
      return self.cacheLayer.wrapRead(
        self.model,
        self.getActiveKnex(),
        self.scopeContext,
        fingerprint,
        tags,
        loadFromDb,
        () => true,
        withs
      );
    }

    return loadFromDb();
  }

  /**
   * Delete matching records (respects softDelete unless withTrashed() is set)
   * @returns {Promise<number>} Number of deleted records
   */
  async delete() {
    let n;
    if (
      this.model.scopes &&
      this.model.scopes.softDelete &&
      !this.scopeContext.withTrashed &&
      !this.scopeContext.onlyTrashed
    ) {
      const softDeleteData = getSoftDeleteData(new Date(), this.model);
      n = await this.toKnex({ action: 'delete' }).update(softDeleteData);
    } else {
      n = await this.toKnex({ action: 'delete' }).delete();
    }
    if (this.cacheLayer && n > 0) {
      this.cacheLayer.invalidateModelAll(this.model);
    }
    return n;
  }

  /**
   * Permanently delete matching records (bypasses softDelete)
   * @returns {Promise<number>} Number of permanently deleted records
   */
  async forceDelete() {
    const prevWithTrashed = this.scopeContext.withTrashed;
    this.scopeContext = { ...this.scopeContext, withTrashed: true };
    let n;
    try {
      n = await this.toKnex({ action: 'delete' }).delete();
    } finally {
      this.scopeContext = { ...this.scopeContext, withTrashed: prevWithTrashed };
    }
    if (this.cacheLayer && n > 0) {
      this.cacheLayer.invalidateModelAll(this.model);
    }
    return n;
  }

  /**
   * Execute keyset / cursor-based pagination (avoids OFFSET and COUNT(*) overhead)
   * @param {Object} [options={}]
   * @param {string|number|null} [options.after] - Cursor value to fetch records after
   * @param {string|number|null} [options.before] - Cursor value to fetch records before
   * @param {number} [options.limit=15] - Page size
   * @param {string} [options.cursorColumn] - Column used as cursor (defaults to model.primaryKey)
   * @param {'asc'|'desc'} [options.direction='asc'] - Sort direction
   * @returns {Promise<{ data: Object[], nextCursor: any, prevCursor: any, hasMore: boolean, limit: number }>}
   */
  async cursorPaginate(options = {}) {
    const cursorColumn = options.cursorColumn || this.model.primaryKey || 'id';
    if (!isPublicColumn(this.model, cursorColumn)) {
      throw new Error(
        `Invalid cursorColumn "${cursorColumn}" for model "${this.model?.name || 'Unknown'}": column must be a public model column`
      );
    }
    const direction = String(options.direction || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc';
    const validated = validateQueryComplexity(this.model, { perPage: options.limit ?? 15 });
    const pageLimit = validated.perPage;
    const isBackward = options.before !== undefined && options.before !== null;
    const cursorVal = isBackward ? options.before : options.after;

    const cursorQb = this.clone();
    cursorQb.state.limitValue = undefined;
    cursorQb.state.offsetValue = undefined;
    cursorQb.state.orderBys = [];

    if (cursorVal !== undefined && cursorVal !== null) {
      const op = isBackward
        ? (direction === 'asc' ? '<' : '>')
        : (direction === 'asc' ? '>' : '<');
      cursorQb.where(cursorColumn, op, cursorVal);
    }

    const effectiveDir = isBackward
      ? (direction === 'asc' ? 'desc' : 'asc')
      : direction;
    cursorQb.orderBy(cursorColumn, effectiveDir);
    // Bypass .limit() re-clamping so lookahead (+1) works even when pageLimit === maxLimit
    cursorQb.state.limitValue = pageLimit + 1;

    const rows = await cursorQb.list();
    const hasMore = rows.length > pageLimit;
    if (hasMore) {
      rows.pop();
    }
    if (isBackward) {
      rows.reverse();
    }

    const firstRow = rows[0] || null;
    const lastRow = rows[rows.length - 1] || null;
    const nextCursor = (!isBackward ? hasMore : Boolean(cursorVal)) && lastRow ? lastRow[cursorColumn] : null;
    const prevCursor = (isBackward ? hasMore : Boolean(cursorVal)) && firstRow ? firstRow[cursorColumn] : null;

    return {
      data: rows,
      nextCursor,
      prevCursor,
      hasMore,
      limit: pageLimit,
    };
  }

  /**
   * Process matching records in memory-bounded chunks
   * @param {number} size - Chunk size
   * @param {(rows: Object[], chunkIndex: number) => Promise<boolean|void>|boolean|void} callback
   * @returns {Promise<void>}
   */
  async chunk(size, callback) {
    if (typeof callback !== 'function') {
      throw new Error('chunk(size, callback) requires a callback function');
    }
    const chunkSize = Math.max(1, parseInt(size, 10) || 100);
    let pageIndex = 0;
    while (true) {
      const batchQb = this.clone();
      batchQb.limit(chunkSize).offset(pageIndex * chunkSize);
      const rows = await batchQb.list();
      if (!rows || rows.length === 0) break;
      const shouldContinue = await callback(rows, pageIndex);
      if (shouldContinue === false || rows.length < chunkSize) break;
      pageIndex += 1;
    }
  }

  /**
   * Pluck a single column's values into an array
   * @param {string} column
   * @returns {Promise<Array<any>>}
   */
  async pluck(column) {
    const parsed = parseColumnSpec(column);
    const baseColumn = parsed ? parsed.column : null;
    if (!baseColumn || !isPublicColumn(this.model, baseColumn)) {
      if (baseColumn && Array.isArray(this.model?.hidden) && this.model.hidden.includes(baseColumn)) {
        const rows = await this.clone().select(this.model.primaryKey || 'id').list();
        return rows.map(() => undefined);
      }
      return [];
    }
    const colQb = this.clone();
    colQb.state.selects = [column];
    const rows = await colQb.list();
    const outKey = parsed.alias || baseColumn;
    return rows.map((r) => (r ? r[outKey] : undefined));
  }

  /**
   * Retrieve a single scalar column value from the first matching record
   * @param {string} column
   * @returns {Promise<any>}
   */
  async value(column) {
    const parsed = parseColumnSpec(column);
    const baseColumn = parsed ? parsed.column : null;
    if (!baseColumn || !isPublicColumn(this.model, baseColumn)) {
      return null;
    }
    const colQb = this.clone();
    colQb.state.selects = [column];
    const row = await colQb.first();
    const outKey = parsed.alias || baseColumn;
    return row && row[outKey] !== undefined ? row[outKey] : null;
  }

  /**
   * Atomically increment a numeric column for matching records
   * @param {string} column
   * @param {number} [amount=1]
   * @returns {Promise<number>} Number of updated records
   */
  async increment(column, amount = 1) {
    const delta = Number(amount);
    if (!Number.isFinite(delta)) {
      throw new Error('increment(column, amount) requires a finite numeric amount');
    }
    const isOwnershipCol =
      (this.model.scopes && this.model.scopes.tenant === column) ||
      (this.model.rls && typeof this.model.rls === 'object' && (
        this.model.rls.userColumn === column ||
        this.model.rls.tenantColumn === column
      ));
    checkUpdateRls(
      { [column]: isOwnershipCol ? Symbol('increment') : delta },
      this.scopeContext,
      this.model
    );
    let query = this.toKnex({ action: 'update' }).increment(column, delta);
    const modified = applyUpdateModifiers({}, this.model);
    if (Object.keys(modified).length > 0) {
      query = query.update(modified);
    }
    const n = await query;
    if (this.cacheLayer && n > 0) {
      this.cacheLayer.invalidateModelAll(this.model);
    }
    return n;
  }

  /**
   * Atomically decrement a numeric column for matching records
   * @param {string} column
   * @param {number} [amount=1]
   * @returns {Promise<number>} Number of updated records
   */
  async decrement(column, amount = 1) {
    const delta = Number(amount);
    if (!Number.isFinite(delta)) {
      throw new Error('decrement(column, amount) requires a finite numeric amount');
    }
    const isOwnershipCol =
      (this.model.scopes && this.model.scopes.tenant === column) ||
      (this.model.rls && typeof this.model.rls === 'object' && (
        this.model.rls.userColumn === column ||
        this.model.rls.tenantColumn === column
      ));
    checkUpdateRls(
      { [column]: isOwnershipCol ? Symbol('decrement') : -delta },
      this.scopeContext,
      this.model
    );
    let query = this.toKnex({ action: 'update' }).decrement(column, delta);
    const modified = applyUpdateModifiers({}, this.model);
    if (Object.keys(modified).length > 0) {
      query = query.update(modified);
    }
    const n = await query;
    if (this.cacheLayer && n > 0) {
      this.cacheLayer.invalidateModelAll(this.model);
    }
    return n;
  }

  /**
   * Update matching records
   * @param {Object} data - Data to update
   * @returns {Promise<number>} Number of updated records
   */
  async update(data) {
    checkUpdateRls(data, this.scopeContext, this.model);
    const modified = applyUpdateModifiers(data, this.model);
    const serialized = serializeJsonFields(modified, this.jsonColumns);
    const n = await this.toKnex({ action: 'update', mutationData: modified }).update(serialized);
    if (this.cacheLayer && n > 0) {
      this.cacheLayer.invalidateModelAll(this.model);
    }
    return n;
  }

  /**
   * Get the relations to eager load
   * @returns {string[]}
   */
  getWiths() {
    return [...this.state.withs];
  }

  /**
   * Get the current scope context
   * @returns {import('./types').ScopeContext}
   */
  getScopeContext() {
    return { ...this.scopeContext };
  }

  /**
   * Clone the query builder
   * @returns {QueryBuilder}
   */
  clone() {
    const cloned = new QueryBuilder(this.model, this.knex, this.scopeContext, this.cacheLayer, true);
    cloned.jsonColumns = this.jsonColumns;
    cloned.action = this.action;
    cloned.state = {
      wheres: this.state.wheres.map(w => ({ ...w })),
      orderBys: this.state.orderBys.map(o => ({ ...o })),
      groupBys: this.state.groupBys.map(g => ({
        ...g,
        columns: g.columns ? [...g.columns] : undefined,
        bindings: g.bindings ? [...g.bindings] : undefined,
      })),
      havings: this.state.havings.map(h => ({
        ...h,
        bindings: h.bindings ? [...h.bindings] : undefined,
      })),
      distinct: this.state.distinct,
      distinctColumns: [...(this.state.distinctColumns || [])],
      selects: [...this.state.selects],
      withs: [...this.state.withs],
      withCounts: this.state.withCounts.map((wc) => ({ ...wc })),
      whereHas: this.state.whereHas.map((wh) => ({ ...wh })),
      limitValue: this.state.limitValue,
      offsetValue: this.state.offsetValue,
      scopeContext: cloned.scopeContext,
    };
    return cloned;
  }
}

// Results returned to callers serialize without the model's hidden columns (see ./hidden)
for (const method of ['first', 'list', 'paginate', 'cursorPaginate']) {
  const original = QueryBuilder.prototype[method];
  QueryBuilder.prototype[method] = async function hiddenAwareResult(...args) {
    return applyHiddenSerialization(this.model, await original.apply(this, args));
  };
}

module.exports = {
  createQueryBuilder,
  QueryBuilder,
};
