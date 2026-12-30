/**
 * ORM cache orchestration: metrics, strategy, read wrapper, invalidation helpers
 * @module core/orm/cache/layer
 */

const { hashKey, serializeWheres, isSimpleScopeContext } = require('./fingerprint');
const { resolveRelationModel, registryState } = require('../model');
const { parseRelationTree, getRelationTreeCacheKey } = require('../eager-loader');
const { hasAmbientTransaction, onTransactionCommit } = require('../transaction');

const NOT_CACHEABLE_CLASS = Object.freeze({ cacheable: false, kind: 'collection' });
const CACHEABLE_COLLECTION_CLASS = Object.freeze({ cacheable: true, kind: 'collection' });

function formatScalarTag(v) {
  if (v === null) return 'n';
  const t = typeof v;
  if (t === 'string') return `s${v.length}:${v}`;
  if (t === 'number') return Number.isFinite(v) ? `d:${v}` : null;
  if (t === 'boolean') return v ? 'b:1' : 'b:0';
  return null;
}

/**
 * Check if an include specification contains any callback/function or unsupported nested constraint object
 * @param {*} entry
 * @returns {boolean}
 */
function hasUnsupportedIncludeConstraint(entry) {
  if (entry === null || entry === undefined) return false;
  if (typeof entry === 'function') return true;
  if (typeof entry === 'string') return false;
  if (Array.isArray(entry)) {
    for (let i = 0; i < entry.length; i++) {
      if (hasUnsupportedIncludeConstraint(entry[i])) return true;
    }
    return false;
  }
  if (entry instanceof Map) {
    for (const val of entry.values()) {
      if (hasUnsupportedIncludeConstraint(val)) return true;
    }
    return false;
  }
  if (typeof entry === 'object') {
    for (const val of Object.values(entry)) {
      if (typeof val === 'function') return true;
      if (val === true || val === null || val === undefined || typeof val === 'string') continue;
      if (Array.isArray(val)) {
        if (hasUnsupportedIncludeConstraint(val)) return true;
        continue;
      }
      // Nested plain object / constraint object (e.g. { posts: { limit: 5 } }) -> fail closed
      return true;
    }
    return false;
  }
  return true;
}

/**
 * @param {*} knex
 */
function isTransactionKnex(knex) {
  return !!(knex && (knex.isTransaction || typeof knex.commit === 'function'));
}

/**
 * @param {import('../model').ModelDefinition} model
 * @returns {'auto'|'smart'|null}
 */
function modelCacheStrategy(model, defaultStrategy) {
  const c = model.cache;
  if (c === false || c === undefined || c === null) return null;
  if (c === true) return defaultStrategy;
  if (c === 'auto' || c === 'smart') return c;
  if (typeof c === 'object' && c.strategy) {
    return c.strategy === 'smart' ? 'smart' : 'auto';
  }
  return defaultStrategy;
}

/**
 * Fast V8 plain-JS recursive cloner for ORM cached rows/arrays/primitives.
 * Avoids V8/C++ `structuredClone` serialization overhead on plain DB objects
 * while falling back to `structuredClone` for exotic types or deep/cyclic graphs.
 * @param {*} value
 * @param {number} [depth=0]
 */
function cloneForCache(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 32) {
    return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
  }
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array(len);
    for (let i = 0; i < len; i++) {
      const item = value[i];
      if (item === null || typeof item !== 'object') {
        out[i] = item;
      } else if (item.constructor === Object) {
        // Inline plain-object record clone to avoid recursive call per row in result arrays
        const row = {};
        for (const k in item) {
          if (!Object.prototype.hasOwnProperty.call(item, k)) continue;
          const v = item[k];
          if (v === null || typeof v !== 'object') {
            row[k] = v;
          } else if (v.constructor === Object) {
            // Inline 1-level nested plain relation object (e.g. author/category)
            const sub = {};
            for (const sk in v) {
              if (!Object.prototype.hasOwnProperty.call(v, sk)) continue;
              const sv = v[sk];
              sub[sk] = sv !== null && typeof sv === 'object' ? cloneForCache(sv, depth + 3) : sv;
            }
            row[k] = sub;
          } else if (v instanceof Date) {
            row[k] = new Date(v.getTime());
          } else {
            row[k] = cloneForCache(v, depth + 2);
          }
        }
        out[i] = row;
      } else {
        out[i] = cloneForCache(item, depth + 1);
      }
    }
    return out;
  }
  if (value.constructor === Object) {
    const out = {};
    for (const k in value) {
      if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
      const v = value[k];
      if (v === null || typeof v !== 'object') {
        out[k] = v;
      } else if (v.constructor === Object) {
        const sub = {};
        for (const sk in v) {
          if (!Object.prototype.hasOwnProperty.call(v, sk)) continue;
          const sv = v[sk];
          sub[sk] = sv !== null && typeof sv === 'object' ? cloneForCache(sv, depth + 2) : sv;
        }
        out[k] = sub;
      } else if (v instanceof Date) {
        out[k] = new Date(v.getTime());
      } else {
        out[k] = cloneForCache(v, depth + 1);
      }
    }
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === null) {
    const out = Object.create(null);
    for (const k in value) {
      const v = value[k];
      out[k] = v !== null && typeof v === 'object' ? cloneForCache(v, depth + 1) : v;
    }
    return out;
  }
  if (value instanceof Date) return new Date(value.getTime());
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

class OrmCacheLayer {
  /**
   * @param {import('./types').CacheProvider} provider
   * @param {object} [options]
   * @param {'auto'|'smart'} [options.defaultStrategy='auto']
   */
  constructor(provider, options = {}) {
    this.provider = provider;
    this.providerKind = options.providerKind || 'memory';
    this.defaultStrategy = options.defaultStrategy || 'auto';
    /** @type {Map<string, { promise: Promise<*>, tags: string[], invalidated: boolean }>} */
    this.inFlight = new Map();
    /** @type {Map<string, { models: Array<import('../model').ModelDefinition>, unresolved: boolean }>} */
    this._includeInspectCache = new Map();
    this._includeInspectVersion = -1;
    this.metrics = {
      hits: 0,
      misses: 0,
      sets: 0,
      invalidations: 0,
      bypassed: 0,
      coalesced: 0,
    };
  }

  /**
   * @param {import('../model').ModelDefinition} model
   */
  strategyFor(model) {
    if (!model) return null;
    let strategy = model._cacheStrategy;
    if (strategy === undefined) {
      strategy = modelCacheStrategy(model, this.defaultStrategy);
      model._cacheStrategy = strategy;
    }
    return strategy;
  }

  /**
   * Inspect eager-loaded relation specifications and resolve all target ModelDefinitions.
   * Fail-closed: marks `unresolved: true` on callback/constraint includes, unknown relations,
   * or models that cannot be resolved via `resolveRelationModel`.
   *
   * @param {import('../model').ModelDefinition} model
   * @param {Array<string|Object>|string|Object} [includes]
   * @returns {{ models: Array<import('../model').ModelDefinition>, unresolved: boolean }}
   */
  _inspectIncludes(model, includes) {
    if (!includes) return { models: [], unresolved: false };
    if (Array.isArray(includes) && includes.length === 0) return { models: [], unresolved: false };
    if (!model) return { models: [], unresolved: true };

    let relCacheKey = null;
    if (typeof includes === 'string') {
      relCacheKey = includes;
    } else if (Array.isArray(includes)) {
      const len = includes.length;
      if (len === 1 && typeof includes[0] === 'string') {
        relCacheKey = includes[0];
      } else if (len === 2 && typeof includes[0] === 'string' && typeof includes[1] === 'string') {
        relCacheKey = `${includes[0]}\0${includes[1]}`;
      } else if (len === 3 && typeof includes[0] === 'string' && typeof includes[1] === 'string' && typeof includes[2] === 'string') {
        relCacheKey = `${includes[0]}\0${includes[1]}\0${includes[2]}`;
      } else {
        relCacheKey = getRelationTreeCacheKey(includes);
      }
    } else {
      relCacheKey = getRelationTreeCacheKey(includes);
    }

    let inspectKey = null;
    if (relCacheKey && model.name) {
      const regVersion = registryState.version;
      if (this._includeInspectVersion !== regVersion) {
        this._includeInspectCache.clear();
        this._includeInspectVersion = regVersion;
      }
      inspectKey = `${model.name}\0${relCacheKey}`;
      const cached = this._includeInspectCache.get(inspectKey);
      if (cached !== undefined) {
        return cached;
      }
    }

    if (hasUnsupportedIncludeConstraint(includes)) {
      return { models: [], unresolved: true };
    }

    const list = Array.isArray(includes) ? includes : [includes];
    const normalized = [];
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (entry === null || entry === undefined) continue;
      if (
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        !(entry instanceof Map) &&
        (typeof entry.name === 'string' || typeof entry.relation === 'string') &&
        Object.keys(entry).every((k) => k === 'name' || k === 'relation')
      ) {
        normalized.push(entry.name || entry.relation);
      } else {
        normalized.push(entry);
      }
    }

    if (normalized.length === 0) {
      return { models: [], unresolved: false };
    }

    const tree = parseRelationTree(normalized);
    if (tree.size === 0) {
      return { models: [], unresolved: true };
    }

    const seen = new Set();
    const out = [];
    let unresolved = false;

    const walk = (curModel, relTree) => {
      for (const [rawSeg, nested] of relTree.entries()) {
        const seg = String(rawSeg).split(':')[0].trim();
        const rel = curModel?.relations?.[seg];
        if (!rel) {
          unresolved = true;
          continue;
        }
        let target = null;
        try {
          target = resolveRelationModel(rel);
        } catch {
          target = null;
        }
        if (!target || typeof target !== 'object' || !target.name) {
          unresolved = true;
          continue;
        }
        if (!seen.has(target.name)) {
          seen.add(target.name);
          out.push(target);
        }
        if (nested && nested.length > 0) {
          const subTree = parseRelationTree(nested);
          if (subTree.size === 0) {
            unresolved = true;
          } else {
            walk(target, subTree);
          }
        }
      }
    };

    walk(model, tree);
    let hasRls = false;
    for (let i = 0; i < out.length; i++) {
      if (out[i] && out[i].rls) {
        hasRls = true;
        break;
      }
    }
    const result = { models: out, unresolved, hasRls };
    if (inspectKey) {
      if (this._includeInspectCache.size >= 512) {
        const firstKey = this._includeInspectCache.keys().next().value;
        if (firstKey !== undefined) this._includeInspectCache.delete(firstKey);
      }
      this._includeInspectCache.set(inspectKey, result);
    }
    return result;
  }

  /**
   * Resolve eager-loaded related ModelDefinitions from relation paths (e.g. ['author', 'author.company'])
   * @param {import('../model').ModelDefinition} model
   * @param {Array<string|Object>|string|Object} [includes]
   * @returns {Array<import('../model').ModelDefinition>}
   */
  _resolveIncludedModels(model, includes) {
    return this._inspectIncludes(model, includes).models;
  }

  /**
   * @param {import('../model').ModelDefinition} model
   * @param {*} knex
   * @param {Array<string|Object>|string|Object} [includes]
   */
  shouldBypassRead(model, knex, includes) {
    if (!this.provider || !model) return true;
    const strategy = model._cacheStrategy !== undefined ? model._cacheStrategy : this.strategyFor(model);
    if (!strategy) return true;
    if (model.rls) return true;
    if (isTransactionKnex(knex)) return true;
    if (includes && (!Array.isArray(includes) || includes.length > 0)) {
      const inspected = this._inspectIncludes(model, includes);
      if (inspected.unresolved || inspected.hasRls) {
        return true;
      }
    }
    return false;
  }

  resetMetrics() {
    this.metrics.hits = 0;
    this.metrics.misses = 0;
    this.metrics.sets = 0;
    this.metrics.invalidations = 0;
    this.metrics.bypassed = 0;
    this.metrics.coalesced = 0;
  }

  getMetrics() {
    const { entries, tags } = this.provider.getSizeStats();
    const { hits, misses, sets, invalidations, bypassed, coalesced } = this.metrics;
    const lookups = hits + misses;
    const hitRate = lookups > 0 ? hits / lookups : null;
    return {
      hits,
      misses,
      sets,
      invalidations,
      bypassed,
      coalesced,
      hitRate,
      approxKeys: entries,
      approxTags: tags,
      enabled: true,
      providerKind: this.providerKind,
    };
  }

  invalidateTags(tags) {
    const uniq = [...new Set(tags.filter(Boolean))];
    if (uniq.length === 0) return;
    if (this.inFlight.size > 0) {
      const tagSet = new Set(uniq);
      for (const entry of this.inFlight.values()) {
        if (!entry.invalidated && entry.tags.some((t) => tagSet.has(t))) {
          entry.invalidated = true;
        }
      }
    }
    this.provider.invalidateTags(uniq);
    this.metrics.invalidations += 1;
  }

  purge() {
    if (this.inFlight.size > 0) {
      for (const entry of this.inFlight.values()) {
        entry.invalidated = true;
      }
    }
    this.provider.clear();
  }

  /**
   * @param {import('../model').ModelDefinition} model
   * @param {*} knex
   * @param {import('../types').ScopeContext} scopeContext
   * @param {string} fingerprintKey
   * @param {string[]} tags
   * @param {() => Promise<*>} executor
   * @param {(*)=>boolean} [shouldCache]
   * @param {Array<string|Object>|string|Object|null} [includes]
   */
  async wrapRead(model, knex, scopeContext, fingerprintKey, tags, executor, shouldCache = () => true, includes = null) {
    if (this.shouldBypassRead(model, knex, includes)) {
      this.metrics.bypassed += 1;
      return executor();
    }

    const cached = this.provider.get(fingerprintKey);
    if (cached !== undefined) {
      this.metrics.hits += 1;
      return cloneForCache(cached);
    }

    const existing = this.inFlight.get(fingerprintKey);
    if (existing) {
      existing.waiters += 1;
      this.metrics.coalesced += 1;
      const sharedResult = await existing.promise;
      return cloneForCache(sharedResult);
    }

    this.metrics.misses += 1;
    const entry = {
      tags: Array.isArray(tags) ? tags : [],
      invalidated: false,
      waiters: 0,
      promise: null,
    };

    entry.promise = (async () => {
      try {
        const result = await executor();
        if (!entry.invalidated && shouldCache(result)) {
          this.provider.set(fingerprintKey, cloneForCache(result), { tags });
          this.metrics.sets += 1;
        }
        return result;
      } finally {
        if (this.inFlight.get(fingerprintKey) === entry) {
          this.inFlight.delete(fingerprintKey);
        }
      }
    })();

    this.inFlight.set(fingerprintKey, entry);
    const result = await entry.promise;
    // Cached copy was already cloned on provider.set(); skip second clone when there are no coalesced waiters
    return entry.waiters > 0 ? cloneForCache(result) : result;
  }

  /**
   * Deferred invalidation after Knex transaction commit
   * Routes through ambient onTransactionCommit when inside a transaction.
   * @param {*} ctxTrx - createEventContext trx or Knex handle
   * @param {string[]} tags
   */
  scheduleInvalidate(ctxTrx, tags) {
    const uniq = [...new Set(tags.filter(Boolean))];
    if (uniq.length === 0) return;

    if (hasAmbientTransaction(ctxTrx || null)) {
      onTransactionCommit(() => {
        this.invalidateTags(uniq);
      }, ctxTrx || null);
      return;
    }

    if (!ctxTrx) {
      this.invalidateTags(uniq);
      return;
    }

    const p = ctxTrx.executionPromise;
    if (p && typeof p.then === 'function') {
      p.then(() => {
        this.invalidateTags(uniq);
      }).catch(() => {});
    } else {
      this.invalidateTags(uniq);
    }
  }

  /**
   * Build tags for a read operation
   * @param {import('../model').ModelDefinition} model
   * @param {'auto'|'smart'} strategy
   * @param {'pk'|'collection'} kind
   * @param {string|number|null} [pkValue]
   */
  buildReadTags(model, strategy, kind, pkValue, includes = null) {
    const base = [`model:${model.name}`, `table:${model.table}`];
    if (includes && includes.length > 0) {
      const related = this._inspectIncludes(model, includes).models;
      for (let i = 0; i < related.length; i++) {
        const relModel = related[i];
        base.push(`model:${relModel.name}`, `table:${relModel.table}`);
      }
    }
    if (strategy === 'auto') return base;
    if (kind === 'pk' && pkValue != null) {
      base.push(`pk:${model.name}:${pkValue}`);
      return base;
    }
    base.push(`q:${model.name}`);
    return base;
  }

  /**
   * Classify query builder state for smart caching
   * @param {import('../model').ModelDefinition} model
   * @param {import('../types').QueryState} state
   * @param {'first'|'list'|'count'|'paginate'} op
   */
  classifyQueryBuilder(model, state, op) {
    if ((state.withCounts && state.withCounts.length > 0) || (state.whereHas && state.whereHas.length > 0)) {
      return NOT_CACHEABLE_CLASS;
    }
    const wheres = state.wheres;
    for (let i = 0; i < wheres.length; i++) {
      if (wheres[i].raw) return NOT_CACHEABLE_CLASS;
    }
    const groupBys = state.groupBys;
    if (groupBys && groupBys.length > 0) {
      for (let i = 0; i < groupBys.length; i++) {
        if (groupBys[i].raw) return NOT_CACHEABLE_CLASS;
      }
    }
    const havings = state.havings;
    if (havings && havings.length > 0) {
      for (let i = 0; i < havings.length; i++) {
        if (havings[i].raw) return NOT_CACHEABLE_CLASS;
      }
    }
    const orderBys = state.orderBys;
    if (orderBys && orderBys.length > 0) {
      for (let i = 0; i < orderBys.length; i++) {
        if (orderBys[i].raw) return NOT_CACHEABLE_CLASS;
      }
    }

    if (state.withs.length > 0) return CACHEABLE_COLLECTION_CLASS;

    if (op === 'count' || op === 'paginate' || op === 'list') {
      return CACHEABLE_COLLECTION_CLASS;
    }

    // first()
    if (state.distinct || (groupBys && groupBys.length > 0)) {
      return CACHEABLE_COLLECTION_CLASS;
    }

    if (wheres.length !== 1) return CACHEABLE_COLLECTION_CLASS;

    const w = wheres[0];
    if (w.raw || w.boolean === 'or') return CACHEABLE_COLLECTION_CLASS;
    if (w.column !== model.primaryKey || w.operator !== '=') {
      return CACHEABLE_COLLECTION_CLASS;
    }

    return { cacheable: true, kind: 'pk', pkValue: w.value };
  }

  /**
   * @param {import('../model').ModelDefinition} model
   * @param {import('../types').ScopeContext} scopeContext
   * @param {import('../types').QueryState} state
   * @param {'first'|'list'|'count'|'paginate'} op
   * @param {object} [extra] e.g. { page, perPage } for paginate
   */
  queryBuilderFingerprint(model, scopeContext, state, op, extra = {}) {
    // Zero-JSON fast-path for simple scalar queries (<= 4 wheres, simple orderBys & string withs, no group/having/distinct/raw)
    if (
      isSimpleScopeContext(scopeContext) &&
      !state.distinct &&
      (!state.selects || state.selects.length === 0) &&
      (!state.distinctColumns || state.distinctColumns.length === 0) &&
      (!state.groupBys || state.groupBys.length === 0) &&
      (!state.havings || state.havings.length === 0) &&
      state.wheres.length <= 4
    ) {
      let extraPart = '';
      let extraSimple = true;
      if (extra) {
        const ek = Object.keys(extra);
        if (ek.length === 2 && extra.page !== undefined && extra.perPage !== undefined) {
          extraPart = `|p:${extra.page},${extra.perPage}`;
        } else if (ek.length > 0) {
          extraSimple = false;
        }
      }

      // Check orderBys (non-raw { column, direction })
      let orderPart = '';
      if (extraSimple && state.orderBys && state.orderBys.length > 0) {
        for (let i = 0; i < state.orderBys.length; i++) {
          const o = state.orderBys[i];
          if (!o || o.raw || typeof o.column !== 'string') {
            extraSimple = false;
            break;
          }
          orderPart += `|ob:${o.column.length}:${o.column}:${o.direction || 'asc'}`;
        }
      }

      // Check string-only withs (sorted for canonical cache key equivalence)
      let withPart = '';
      if (extraSimple && state.withs && state.withs.length > 0) {
        const wLen = state.withs.length;
        let allStr = true;
        for (let i = 0; i < wLen; i++) {
          if (typeof state.withs[i] !== 'string') {
            allStr = false;
            break;
          }
        }
        if (!allStr) {
          extraSimple = false;
        } else if (wLen === 1) {
          const s = state.withs[0];
          withPart = `|w:${s.length}:${s}`;
        } else {
          const sortedWiths = state.withs.slice().sort();
          for (let i = 0; i < wLen; i++) {
            const s = sortedWiths[i];
            withPart += `|w:${s.length}:${s}`;
          }
        }
      }

      if (extraSimple) {
        let key = `${this._simpleScopeKeyPrefix(`qb:${op}`, model, scopeContext)}|l:${state.limitValue ?? ''}|o:${state.offsetValue ?? ''}${extraPart}${orderPart}${withPart}`;
        let allScalar = true;
        for (let i = 0; i < state.wheres.length; i++) {
          const w = state.wheres[i];
          if (w.raw || typeof w.column !== 'string' || typeof w.operator !== 'string') {
            allScalar = false;
            break;
          }
          const vt = formatScalarTag(w.value);
          if (vt === null) {
            allScalar = false;
            break;
          }
          key += `|${w.boolean || 'and'}:${w.column.length}:${w.column}:${w.operator}:${vt}`;
        }
        if (allScalar) {
          return key;
        }
      }
    }

    return hashKey(model, scopeContext, {
      op,
      selects: [...state.selects].sort(),
      distinct: !!state.distinct,
      distinctColumns: [...(state.distinctColumns || [])].sort(),
      wheres: serializeWheres(state.wheres),
      groupBys: state.groupBys || [],
      havings: state.havings || [],
      orderBys: state.orderBys,
      limit: state.limitValue,
      offset: state.offsetValue,
      withs: [...state.withs].sort(),
      extra,
    });
  }

  _simpleScopeKeyPrefix(opTag, model, scopeContext) {
    const ctx = scopeContext || {};
    const tPart = ctx.tenantId === undefined
      ? 'u'
      : (ctx.tenantId === null ? 'n' : `v:${String(ctx.tenantId)}`);
    const flags =
      (ctx.withTrashed ? 1 : 0) |
      (ctx.onlyTrashed ? 2 : 0) |
      (ctx.rlsDisabled ? 4 : 0) |
      (ctx.tenantDisabled ? 8 : 0);
    return `${opTag}|${model.name}|${model.table}|${model.primaryKey}|${tPart}|${flags}`;
  }

  /**
   * @param {import('../model').ModelDefinition} model
   * @param {import('../types').ScopeContext} scopeContext
   * @param {string|number} id
   * @param {string[]} [select]
   * @param {string[]} [withs]
   */
  findByIdFingerprint(model, scopeContext, id, select = [], withs = []) {
    if (
      (!select || select.length === 0) &&
      (!withs || withs.length === 0) &&
      isSimpleScopeContext(scopeContext)
    ) {
      return `${this._simpleScopeKeyPrefix('pk', model, scopeContext)}|${String(id)}`;
    }
    return hashKey(model, scopeContext, {
      op: 'findById',
      id: String(id),
      select: [...select].sort(),
      withs: [...withs].sort(),
    });
  }

  /**
   * @param {import('../model').ModelDefinition} model
   * @param {import('../types').ScopeContext} scopeContext
   * @param {Record<string, *>} conditions
   * @param {string[]} [select]
   * @param {string[]} [withs]
   */
  findOneFingerprint(model, scopeContext, conditions, select = [], withs = []) {
    if (
      (!select || select.length === 0) &&
      (!withs || withs.length === 0) &&
      conditions &&
      typeof conditions === 'object' &&
      isSimpleScopeContext(scopeContext)
    ) {
      const keys = Object.keys(conditions);
      if (keys.length >= 1 && keys.length <= 4) {
        if (keys.length === 2 && keys[0] > keys[1]) {
          const tmp = keys[0]; keys[0] = keys[1]; keys[1] = tmp;
        } else if (keys.length > 2) {
          keys.sort();
        }
        let key = this._simpleScopeKeyPrefix('fo', model, scopeContext);
        let allScalar = true;
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const vt = formatScalarTag(conditions[k]);
          if (vt === null) {
            allScalar = false;
            break;
          }
          key += `|${k.length}:${k}=${vt}`;
        }
        if (allScalar) {
          return key;
        }
      }
    }
    return hashKey(model, scopeContext, {
      op: 'findOne',
      conditions: Object.keys(conditions)
        .sort()
        .reduce((acc, k) => {
          acc[k] = conditions[k];
          return acc;
        }, {}),
      select: [...select].sort(),
      withs: [...withs].sort(),
    });
  }

  /**
   * @param {import('../model').ModelDefinition} model
   * @param {import('../types').ScopeContext} scopeContext
   * @param {string[]} [select]
   */
  findAllFingerprint(model, scopeContext, select = [], withs = []) {
    if (
      (!select || select.length === 0) &&
      (!withs || withs.length === 0) &&
      isSimpleScopeContext(scopeContext)
    ) {
      return this._simpleScopeKeyPrefix('fa', model, scopeContext);
    }
    return hashKey(model, scopeContext, {
      op: 'findAll',
      select: [...select].sort(),
      withs: [...withs].sort(),
    });
  }

  /**
   * Conservative invalidation for a model (auto-equivalent)
   * @param {import('../model').ModelDefinition} model
   */
  invalidateModelAll(model) {
    this.invalidateTags([`model:${model.name}`, `table:${model.table}`]);
  }

  /**
   * Smart / auto write tags
   * @param {import('../model').ModelDefinition} model
   * @param {'auto'|'smart'} strategy
   * @param {'create'|'update'|'delete'|'restore'} op
   * @param {*} [record] for pk
   */
  tagsForMutation(model, strategy, op, record) {
    const name = model.name;
    const table = model.table;
    if (strategy === 'auto') {
      return [`model:${name}`, `table:${table}`];
    }
    // smart: avoid invalidating `model:` / `table:` on every row write (would flush all PK rows)
    if (op === 'create') {
      return [`q:${name}`];
    }
    const id = record && record[model.primaryKey];
    if (id == null) return [`model:${name}`, `table:${table}`];
    return [`pk:${name}:${id}`, `q:${name}`];
  }
}

module.exports = {
  OrmCacheLayer,
  modelCacheStrategy,
  isTransactionKnex,
};
