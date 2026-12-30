/**
 * Hidden column serialization for ORM results
 * Records keep every column for code (e.g. `user.password` for login checks), but gain a
 * non-enumerable toJSON() that omits the model's `hidden` columns, so `res.json(record)`,
 * `JSON.stringify` and session serialization never expose them.
 * @module core/orm/hidden
 */

const { resolveRelationModel, registryState } = require('./model');

/**
 * Per-model serialization plan, built once per registry version: the shared toJSON
 * descriptor (null when the model hides nothing), hiddenSet, relation names,
 * cached map of resolved relation models, and safe `hasHiddenInGraph` flag.
 * @type {WeakMap<object, object>}
 */
const plans = new WeakMap();

let manualPlanVersion = 0;

/**
 * Explicitly invalidate all cached hidden-field plans
 */
function invalidateHiddenPlans() {
  manualPlanVersion += 1;
}

function getPlan(model) {
  const regVersion = registryState.version;
  let plan = model._hiddenPlan;
  if (plan && plan.registryVersion === regVersion && plan.manualVersion === manualPlanVersion) {
    return plan;
  }
  plan = plans.get(model);
  if (plan && plan.registryVersion === regVersion && plan.manualVersion === manualPlanVersion) {
    return plan;
  }

  const hidden = Array.isArray(model.hidden) ? model.hidden : [];
  let descriptor = null;
  let hiddenSet = null;
  if (hidden.length === 1) {
    const singleHidden = hidden[0];
    hiddenSet = new Set(hidden);
    descriptor = {
      value: function toJSON() {
        const out = {};
        if (Object.getPrototypeOf(this) === Object.prototype) {
          for (const key in this) {
            if (key !== singleHidden) {
              out[key] = this[key];
            }
          }
        } else {
          for (const key in this) {
            if (key !== singleHidden && Object.prototype.hasOwnProperty.call(this, key)) {
              out[key] = this[key];
            }
          }
        }
        return out;
      },
      enumerable: false,
      configurable: true,
      writable: true,
    };
  } else if (hidden.length > 1) {
    hiddenSet = new Set(hidden);
    descriptor = {
      value: function toJSON() {
        const out = {};
        if (Object.getPrototypeOf(this) === Object.prototype) {
          for (const key in this) {
            if (!hiddenSet.has(key)) {
              out[key] = this[key];
            }
          }
        } else {
          for (const key in this) {
            if (!hiddenSet.has(key) && Object.prototype.hasOwnProperty.call(this, key)) {
              out[key] = this[key];
            }
          }
        }
        return out;
      },
      enumerable: false,
      configurable: true,
      writable: true,
    };
  }
  const relations = Object.keys(model.relations || {});
  const isNoop = !descriptor && relations.length === 0;
  plan = {
    descriptor,
    hiddenSet,
    relations,
    isNoop,
    hasHiddenInGraph: isNoop ? false : (descriptor ? true : null),
    hiddenRelations: isNoop ? [] : null,
    relationMap: new Map(),
    registryVersion: regVersion,
    manualVersion: manualPlanVersion,
  };
  try {
    model._hiddenPlan = plan;
  } catch {}
  plans.set(model, plan);
  return plan;
}

function resolveRelated(plan, model, name) {
  let relatedModel = plan.relationMap.get(name);
  if (relatedModel !== undefined) return relatedModel;

  try {
    relatedModel = resolveRelationModel(model.relations[name]);
  } catch {
    relatedModel = null;
  }
  if (relatedModel) {
    plan.relationMap.set(name, relatedModel);
  }
  return relatedModel;
}

/**
 * Determine whether `model` or any model reachable through its relations declares
 * hidden columns.
 *
 * Fail-closed caching invariant:
 * - Caches `true` if any reachable model has hidden columns.
 * - Caches `false` ONLY when every reachable relation target resolves cleanly and
 *   none has hidden columns.
 * - NEVER caches `false` while any lazy relation target is unresolved; returns `true`
 *   conservatively so callers do not take the skip fast-path.
 *
 * @param {import('./types').ModelDefinition} model
 * @returns {boolean}
 */
function hasHiddenInGraph(model) {
  if (!model || typeof model !== 'object') return false;

  const plan = getPlan(model);
  if (typeof plan.hasHiddenInGraph === 'boolean') {
    return plan.hasHiddenInGraph;
  }

  const visited = new Set();
  let foundHidden = false;
  let hasUnresolved = false;

  function walk(currentModel) {
    if (foundHidden || !currentModel || visited.has(currentModel)) return;
    visited.add(currentModel);

    const currentPlan = getPlan(currentModel);
    if (currentPlan.descriptor) {
      foundHidden = true;
      return;
    }

    if (currentPlan.hasHiddenInGraph === true) {
      foundHidden = true;
      return;
    }
    if (currentPlan.hasHiddenInGraph === false) {
      return;
    }

    for (let i = 0; i < currentPlan.relations.length; i++) {
      const relName = currentPlan.relations[i];
      const relatedModel = resolveRelated(currentPlan, currentModel, relName);
      if (!relatedModel) {
        hasUnresolved = true;
        continue;
      }
      walk(relatedModel);
      if (foundHidden) return;
    }
  }

  walk(model);

  if (foundHidden) {
    plan.hasHiddenInGraph = true;
    return true;
  }

  if (hasUnresolved) {
    // NEVER cache false while any lazy relation target is unresolved
    plan.hasHiddenInGraph = null;
    return true;
  }

  plan.hasHiddenInGraph = false;
  return false;
}

function getHiddenRelations(plan, model) {
  if (plan.hiddenRelations !== null) {
    return plan.hiddenRelations;
  }
  const rels = plan.relations;
  if (rels.length === 0) {
    plan.hiddenRelations = [];
    return plan.hiddenRelations;
  }
  const list = [];
  let allResolved = true;
  for (let i = 0; i < rels.length; i++) {
    const name = rels[i];
    const relatedModel = resolveRelated(plan, model, name);
    if (!relatedModel) {
      allResolved = false;
      continue;
    }
    if (hasHiddenInGraph(relatedModel)) {
      list.push({ name, model: relatedModel, plan: getPlan(relatedModel) });
    }
  }
  if (allResolved) {
    plan.hiddenRelations = list;
  }
  return list;
}

const HIDDEN_APPLIED_PLAN = Symbol('webspresso.hiddenAppliedPlan');

function applySingleRecord(plan, model, value, seen) {
  if (value[HIDDEN_APPLIED_PLAN] === plan) return;
  if (seen.has(value)) return;
  seen.add(value);

  const hiddenRels = plan.hiddenRelations !== null ? plan.hiddenRelations : getHiddenRelations(plan, model);
  for (let i = 0; i < hiddenRels.length; i++) {
    const rel = hiddenRels[i];
    const related = value[rel.name];
    if (!related || typeof related !== 'object') continue;
    applyWithPlan(rel.plan, rel.model, related, seen);
  }

  if (plan.descriptor && !Object.prototype.hasOwnProperty.call(value, 'toJSON')) {
    Object.defineProperty(value, 'toJSON', plan.descriptor);
  }
  try {
    value[HIDDEN_APPLIED_PLAN] = plan;
  } catch {}
}

function applyWithPlan(plan, model, value, seen) {
  if (value instanceof Date || Buffer.isBuffer(value)) {
    return value;
  }
  if (value[HIDDEN_APPLIED_PLAN] === plan) {
    return value;
  }

  if (Array.isArray(value)) {
    const len = value.length;
    if (len === 0) return value;

    const hiddenRels = plan.hiddenRelations !== null ? plan.hiddenRelations : getHiddenRelations(plan, model);
    if (hiddenRels.length === 0) {
      if (plan.descriptor) {
        for (let i = 0; i < len; i++) {
          const item = value[i];
          if (item && typeof item === 'object' && !Object.prototype.hasOwnProperty.call(item, 'toJSON')) {
            Object.defineProperty(item, 'toJSON', plan.descriptor);
          }
        }
      }
      try { value[HIDDEN_APPLIED_PLAN] = plan; } catch {}
      return value;
    }

    // Ultra-fast flat path: check only relations actually present on rows without recursion when loaded sub-objects have no loaded nested hidden relations
    const rLen = hiddenRels.length;
    if (!plan.descriptor && rLen > 0) {
      let allPresentAreLeaves = true;
      for (let i = 0; i < len && allPresentAreLeaves; i++) {
        const item = value[i];
        if (!item || typeof item !== 'object') continue;
        for (let r = 0; r < rLen; r++) {
          const rel = hiddenRels[r];
          const related = item[rel.name];
          if (!related || typeof related !== 'object') continue;
          const relPlan = rel.plan;
          const relSubRels = relPlan.hiddenRelations !== null ? relPlan.hiddenRelations : getHiddenRelations(relPlan, rel.model);
          if (Array.isArray(related)) {
            if (relSubRels.length > 0) {
              allPresentAreLeaves = false;
              break;
            }
            if (relPlan.descriptor) {
              for (let j = 0; j < related.length; j++) {
                const child = related[j];
                if (child && typeof child === 'object' && !Object.prototype.hasOwnProperty.call(child, 'toJSON')) {
                  Object.defineProperty(child, 'toJSON', relPlan.descriptor);
                }
              }
            }
          } else {
            let hasLoadedSub = false;
            for (let s = 0; s < relSubRels.length; s++) {
              const subVal = related[relSubRels[s].name];
              if (subVal && typeof subVal === 'object') {
                hasLoadedSub = true;
                break;
              }
            }
            if (hasLoadedSub) {
              allPresentAreLeaves = false;
              break;
            }
            if (relPlan.descriptor && !Object.prototype.hasOwnProperty.call(related, 'toJSON')) {
              Object.defineProperty(related, 'toJSON', relPlan.descriptor);
            }
          }
        }
      }
      if (allPresentAreLeaves) {
        try { value[HIDDEN_APPLIED_PLAN] = plan; } catch {}
        return value;
      }
    }

    // Cycle-safe WeakSet-free general array traversal using HIDDEN_APPLIED_PLAN marker
    for (let i = 0; i < len; i++) {
      const item = value[i];
      if (!item || typeof item !== 'object' || item[HIDDEN_APPLIED_PLAN] === plan) continue;
      if (plan.descriptor && !Object.prototype.hasOwnProperty.call(item, 'toJSON')) {
        Object.defineProperty(item, 'toJSON', plan.descriptor);
      }
      try { item[HIDDEN_APPLIED_PLAN] = plan; } catch {}
      for (let r = 0; r < rLen; r++) {
        const rel = hiddenRels[r];
        const related = item[rel.name];
        if (!related || typeof related !== 'object') continue;
        const relPlan = rel.plan;
        const relSubRels = relPlan.hiddenRelations !== null ? relPlan.hiddenRelations : getHiddenRelations(relPlan, rel.model);
        if (!Array.isArray(related)) {
          let hasLoadedSub = false;
          for (let s = 0; s < relSubRels.length; s++) {
            const subVal = related[relSubRels[s].name];
            if (subVal && typeof subVal === 'object') {
              hasLoadedSub = true;
              break;
            }
          }
          if (!hasLoadedSub) {
            if (relPlan.descriptor && !Object.prototype.hasOwnProperty.call(related, 'toJSON')) {
              Object.defineProperty(related, 'toJSON', relPlan.descriptor);
            }
            continue;
          }
        }
        applyWithPlan(relPlan, rel.model, related, seen);
      }
    }
    try { value[HIDDEN_APPLIED_PLAN] = plan; } catch {}
    return value;
  }

  // Paginated result: { data: [...], total, page, ... }
  if (Array.isArray(value.data) && 'total' in value) {
    applyWithPlan(plan, model, value.data, seen);
    return value;
  }

  const hiddenRels = plan.hiddenRelations !== null ? plan.hiddenRelations : getHiddenRelations(plan, model);
  if (hiddenRels.length === 0) {
    if (plan.descriptor && !Object.prototype.hasOwnProperty.call(value, 'toJSON')) {
      Object.defineProperty(value, 'toJSON', plan.descriptor);
    }
    try { value[HIDDEN_APPLIED_PLAN] = plan; } catch {}
    return value;
  }

  // Single-record fast-path: handle present relations directly without WeakSet when non-cyclic tree
  if (!seen) {
    if (plan.descriptor && !Object.prototype.hasOwnProperty.call(value, 'toJSON')) {
      Object.defineProperty(value, 'toJSON', plan.descriptor);
    }
    try { value[HIDDEN_APPLIED_PLAN] = plan; } catch {}
    for (let i = 0; i < hiddenRels.length; i++) {
      const rel = hiddenRels[i];
      const related = value[rel.name];
      if (!related || typeof related !== 'object') continue;
      const relPlan = rel.plan;
      const relSubRels = relPlan.hiddenRelations !== null ? relPlan.hiddenRelations : getHiddenRelations(relPlan, rel.model);
      if (!Array.isArray(related)) {
        let hasLoadedSub = false;
        for (let s = 0; s < relSubRels.length; s++) {
          const subVal = related[relSubRels[s].name];
          if (subVal && typeof subVal === 'object') {
            hasLoadedSub = true;
            break;
          }
        }
        if (!hasLoadedSub) {
          if (relPlan.descriptor && !Object.prototype.hasOwnProperty.call(related, 'toJSON')) {
            Object.defineProperty(related, 'toJSON', relPlan.descriptor);
          }
          continue;
        }
      }
      applyWithPlan(relPlan, rel.model, related, undefined);
    }
    return value;
  }

  applySingleRecord(plan, model, value, seen);
  return value;
}

/**
 * Attach hidden-column serialization to a record, an array of records, or a paginated
 * result (`{ data: [...] }`), recursing into loaded relations with their own models.
 * Mutates and returns the given value.
 * @param {import('./types').ModelDefinition} model
 * @param {*} value
 * @param {WeakSet<object>} [seen] - Guards against cycles in loaded relation graphs
 * @returns {*}
 */
function applyHiddenSerialization(model, value, seen) {
  if (!model || !value || typeof value !== 'object' || value instanceof Date || Buffer.isBuffer(value)) {
    return value;
  }

  let plan = model._hiddenPlan;
  if (!plan || plan.registryVersion !== registryState.version || plan.manualVersion !== manualPlanVersion) {
    plan = getPlan(model);
  }
  if (plan.isNoop || plan.hasHiddenInGraph === false) return value;
  if (plan.hasHiddenInGraph === null && !hasHiddenInGraph(model)) return value;

  return applyWithPlan(plan, model, value, seen);
}

/**
 * Remove hidden columns from a single record, recursing into loaded relations
 * according to each related model's hidden configuration.
 * Guards against cyclic object graphs using a WeakMap.
 * @param {Object} record - Record from database
 * @param {import('./types').ModelDefinition} model - Model definition
 * @param {WeakMap<object, object>} [seen] - Cycle guard map
 * @returns {Object} Sanitized copy of the record (or original when no hidden columns exist in graph)
 */
function omitHiddenColumns(record, model, seen) {
  if (!record || typeof record !== 'object' || record instanceof Date || Buffer.isBuffer(record)) {
    return record;
  }
  if (!model || !hasHiddenInGraph(model)) {
    return record;
  }

  const visited = seen || new WeakMap();
  if (visited.has(record)) {
    return visited.get(record);
  }

  const plan = getPlan(model);
  const hiddenSet = plan.hiddenSet;
  const out = {};
  visited.set(record, out);

  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (hiddenSet && hiddenSet.has(key)) continue;

    const val = record[key];
    if (
      val &&
      typeof val === 'object' &&
      !(val instanceof Date) &&
      !Buffer.isBuffer(val) &&
      model.relations &&
      model.relations[key]
    ) {
      const relatedModel = resolveRelated(plan, model, key);
      if (relatedModel && hasHiddenInGraph(relatedModel)) {
        if (Array.isArray(val)) {
          out[key] = val.map((item) => omitHiddenColumns(item, relatedModel, visited));
        } else {
          out[key] = omitHiddenColumns(val, relatedModel, visited);
        }
        continue;
      }
    }

    out[key] = val;
  }

  return out;
}

/**
 * Remove hidden columns from records (single record, array, or paginated result)
 * for safe API/template output, recursing into nested relations.
 * @param {Object|Object[]} records - Record(s) from database
 * @param {import('./types').ModelDefinition} model - Model definition
 * @param {WeakMap<object, object>} [seen] - Cycle guard map
 * @returns {Object|Object[]} Sanitized record(s)
 */
function sanitizeForOutput(records, model, seen) {
  if (!records || typeof records !== 'object' || records instanceof Date || Buffer.isBuffer(records)) {
    return records;
  }
  if (!model || !hasHiddenInGraph(model)) {
    return records;
  }

  const visited = seen || new WeakMap();

  if (Array.isArray(records)) {
    return records.map((r) => omitHiddenColumns(r, model, visited));
  }

  if (Array.isArray(records.data) && 'total' in records) {
    return {
      ...records,
      data: records.data.map((r) => omitHiddenColumns(r, model, visited)),
    };
  }

  return omitHiddenColumns(records, model, visited);
}

module.exports = {
  applyHiddenSerialization,
  omitHiddenColumns,
  sanitizeForOutput,
  hasHiddenInGraph,
  invalidateHiddenPlans,
};
