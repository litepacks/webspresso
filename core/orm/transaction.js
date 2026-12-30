/**
 * Webspresso ORM - Transaction
 * Transaction wrapper with scoped repositories and AsyncLocalStorage ambient transaction support
 * @module core/orm/transaction
 */

const { AsyncLocalStorage } = require('async_hooks');
const { createScopeContext } = require('./scopes');

// AsyncLocalStorage instance holding active ambient transactions keyed by root Knex instance
const ambientTransactionStorage = new AsyncLocalStorage();
const ambientTxState = { count: 0 };

// Map each Knex transaction back to its root Knex instance for multi-DB isolation
const trxToRootKnex = new WeakMap();

// Fallback key for legacy/manual runWithAmbientTransaction(mockTrx, cb) calls without a root Knex
const DEFAULT_STORE_KEY = Symbol('webspresso.orm.defaultKnex');

/**
 * Resolve the root Knex instance for a Knex or Transaction handle
 * @param {*} knexOrTrx
 * @returns {*}
 */
function resolveRootKnex(knexOrTrx) {
  if (!knexOrTrx) return null;
  const raw = knexOrTrx.trx ? knexOrTrx.trx : knexOrTrx;
  if (!raw || (typeof raw !== 'object' && typeof raw !== 'function')) {
    return null;
  }
  return trxToRootKnex.get(raw) || raw;
}

/**
 * Check whether a Knex transaction has already completed
 * @param {*} trx
 * @returns {boolean}
 */
function isTrxCompleted(trx) {
  const raw = (trx && trx.trx) ? trx.trx : trx;
  if (!raw) return true;
  return typeof raw.isCompleted === 'function' && raw.isCompleted();
}

/**
 * Lookup active transaction state from ALS store for a given root Knex (or latest if omitted)
 * @param {Object|undefined} store
 * @param {*} [knex=null]
 * @returns {{ trx: *, rootKnex: *, afterCommitCallbacks: Function[], afterRollbackCallbacks: Function[] }|null}
 */
function getStateForKnex(store, knex = null) {
  if (!store || !store.byKnex) return null;

  if (knex) {
    const rootKey = resolveRootKnex(knex);
    if (rootKey) {
      const direct = store.byKnex.get(rootKey);
      if (direct && !isTrxCompleted(direct.trx)) {
        return direct;
      }
    }
    // Backward compatibility for unbound manual runWithAmbientTransaction(mockTrx, cb)
    const fallback = store.byKnex.get(DEFAULT_STORE_KEY);
    if (fallback && !isTrxCompleted(fallback.trx)) {
      return fallback;
    }
    return null;
  }

  if (store.latestKey !== undefined) {
    const latest = store.byKnex.get(store.latestKey);
    if (latest && !isTrxCompleted(latest.trx)) {
      return latest;
    }
  }

  let active = null;
  for (const state of store.byKnex.values()) {
    if (state && !isTrxCompleted(state.trx)) {
      active = state;
    }
  }
  return active;
}

/**
 * Execute a callback within an ambient transaction context
 * @param {import('knex').Knex.Transaction|{ trx: import('knex').Knex.Transaction }} trx - Knex transaction or transaction context
 * @param {Function} callback - Function to execute
 * @param {Object} [options={}]
 * @param {boolean} [options.isolated=false] - Use isolated callback queues (for nested savepoints)
 * @param {import('knex').Knex} [options.knex] - Root Knex instance for multi-DB ALS isolation
 * @returns {Promise<*>} Result of callback
 */
function runWithAmbientTransaction(trx, callback, options = {}) {
  const actualTrx = (trx && trx.trx) ? trx.trx : trx;
  const rootKnex = options.knex
    ? resolveRootKnex(options.knex)
    : (actualTrx && (typeof actualTrx === 'object' || typeof actualTrx === 'function')
      ? (trxToRootKnex.get(actualTrx) || null)
      : null);

  if (rootKnex && actualTrx && (typeof actualTrx === 'object' || typeof actualTrx === 'function')) {
    trxToRootKnex.set(actualTrx, rootKnex);
  }

  const storeKey = rootKnex || DEFAULT_STORE_KEY;
  const parentStore = ambientTransactionStorage.getStore();
  const parentState = parentStore && parentStore.byKnex ? parentStore.byKnex.get(storeKey) : null;

  // Use fresh local arrays when isolated=true (nested savepoints) so rolled-back savepoints never leak callbacks to parent
  const afterCommitCallbacks =
    !options.isolated && parentState && Array.isArray(parentState.afterCommitCallbacks)
      ? parentState.afterCommitCallbacks
      : [];
  const afterRollbackCallbacks =
    !options.isolated && parentState && Array.isArray(parentState.afterRollbackCallbacks)
      ? parentState.afterRollbackCallbacks
      : [];

  const byKnex = new Map(parentStore && parentStore.byKnex ? parentStore.byKnex : undefined);
  const state = {
    trx: actualTrx,
    rootKnex,
    afterCommitCallbacks,
    afterRollbackCallbacks,
  };
  byKnex.set(storeKey, state);

  ambientTxState.count += 1;
  let result;
  try {
    result = ambientTransactionStorage.run(
      {
        byKnex,
        latestKey: storeKey,
        trx: actualTrx,
        afterCommitCallbacks,
        afterRollbackCallbacks,
      },
      callback
    );
  } catch (err) {
    ambientTxState.count -= 1;
    throw err;
  }

  if (result && typeof result.then === 'function') {
    return result.finally(() => {
      ambientTxState.count -= 1;
    });
  }
  ambientTxState.count -= 1;
  return result;
}

/**
 * Register a callback to execute only after the active ambient transaction commits.
 * If no ambient transaction is active, executes the callback immediately.
 *
 * @param {Function} callback
 * @param {import('knex').Knex} [knex=null] - Optional root Knex instance for multi-DB scoping
 */
function onTransactionCommit(callback, knex = null) {
  if (typeof callback !== 'function') return;
  if (ambientTxState.count === 0) {
    callback();
    return;
  }
  const store = ambientTransactionStorage.getStore();
  const state = getStateForKnex(store, knex);
  if (state && Array.isArray(state.afterCommitCallbacks)) {
    state.afterCommitCallbacks.push(callback);
    return;
  }
  callback();
}

/**
 * Register a callback to execute only if the active ambient transaction rolls back.
 * If no ambient transaction is active, this is a no-op.
 *
 * @param {Function} callback
 * @param {import('knex').Knex} [knex=null] - Optional root Knex instance for multi-DB scoping
 */
function onTransactionRollback(callback, knex = null) {
  if (typeof callback !== 'function') return;
  if (ambientTxState.count === 0) return;
  const store = ambientTransactionStorage.getStore();
  const state = getStateForKnex(store, knex);
  if (state && Array.isArray(state.afterRollbackCallbacks)) {
    state.afterRollbackCallbacks.push(callback);
  }
}

/**
 * Get the currently active ambient Knex transaction, or null if none
 * @param {import('knex').Knex} [knex=null] - Optional root Knex instance for multi-DB scoping
 * @returns {import('knex').Knex.Transaction|null}
 */
function getAmbientTransaction(knex = null) {
  if (ambientTxState.count === 0) return null;
  const store = ambientTransactionStorage.getStore();
  const state = getStateForKnex(store, knex);
  if (!state || !state.trx) return null;
  return (state.trx && state.trx.trx) ? state.trx.trx : state.trx;
}

/**
 * Check if there is an active ambient Knex transaction in current execution context
 * @param {import('knex').Knex} [knex=null] - Optional root Knex instance for multi-DB scoping
 * @returns {boolean}
 */
function hasAmbientTransaction(knex = null) {
  return Boolean(getAmbientTransaction(knex));
}

/**
 * Create an immutable transaction context
 * @param {import('knex').Knex.Transaction} trx - Knex transaction
 * @param {import('./types').ScopeContext} [scopeContext] - Scope context
 * @param {import('./cache/layer').OrmCacheLayer|null} [ormCacheLayer] - Optional ORM cache layer
 * @param {Function|null} [modelResolver] - Optional model resolver function
 * @param {Object|null} [lifecycleHooks] - Internal commit/rollback hook queues for this transaction
 * @returns {import('./types').TransactionContext}
 */
function createTransactionContext(
  trx,
  scopeContext,
  ormCacheLayer = null,
  modelResolver = null,
  lifecycleHooks = null,
  repoProvider = null
) {
  const { createRepository } = require('./repository');
  const { createQueryBuilder } = require('./query-builder');
  const { getModel } = require('./model');
  const context = scopeContext ? { ...scopeContext } : createScopeContext();
  const rootKnex = resolveRootKnex(trx);

  const resolveModel = (nameOrModel) => {
    if (typeof modelResolver === 'function') {
      return modelResolver(nameOrModel);
    }
    if (nameOrModel && typeof nameOrModel === 'object' && nameOrModel.name) {
      return nameOrModel;
    }
    const model = getModel(nameOrModel);
    if (!model) {
      throw new Error(`Model "${nameOrModel}" not found in model registry`);
    }
    return model;
  };

  let trxRepoCache = null;

  const trxContext = {
    trx,
    knex: trx,

    /**
     * Get or create a repository bound to this transaction by model name
     * @param {string} modelName - Model name
     * @param {import('./types').ScopeContext} [sContext] - Optional scope context
     * @returns {import('./types').Repository}
     */
    getRepository(modelName, sContext) {
      // Fast-path: reuse db's cached repository when running inside the active ambient
      // transaction with default scope (getActiveKnex() resolves `trx` automatically).
      if (
        typeof modelName === 'string' &&
        !sContext &&
        !scopeContext &&
        typeof repoProvider === 'function' &&
        getAmbientTransaction(rootKnex) === trx
      ) {
        return repoProvider(modelName);
      }
      if (!sContext && trxRepoCache && trxRepoCache.has(modelName)) {
        return trxRepoCache.get(modelName);
      }
      const model = resolveModel(modelName);
      const ctx = sContext || context;
      const repo = createRepository(model, trx, ctx, ormCacheLayer);
      if (!sContext) {
        if (!trxRepoCache) trxRepoCache = new Map();
        trxRepoCache.set(modelName, repo);
      }
      return repo;
    },

    /**
     * Create a repository bound to this transaction
     * @param {import('./types').ModelDefinition} model - Model definition
     * @param {import('./types').ScopeContext} [sContext]
     * @returns {import('./types').Repository}
     */
    createRepository(model, sContext) {
      const ctx = sContext || context;
      return createRepository(model, trx, ctx, ormCacheLayer);
    },

    /**
     * Create a query builder bound to this transaction
     * @param {string|import('./types').ModelDefinition} modelOrName
     * @param {import('./types').ScopeContext} [sContext]
     * @returns {import('./query-builder').QueryBuilder}
     */
    query(modelOrName, sContext) {
      const model = resolveModel(modelOrName);
      const ctx = sContext ? { ...sContext } : context;
      return createQueryBuilder(model, trx, ctx, ormCacheLayer);
    },

    /**
     * Nest another transaction (creates a savepoint within this transaction)
     * @param {Function} cb
     * @param {import('./types').ScopeContext} [sContext]
     * @returns {Promise<*>}
     */
    transaction(cb, sContext) {
      return runTransaction(trx, cb, sContext || context, ormCacheLayer, modelResolver);
    },

    /**
     * Return a new TransactionContext scoped to a tenant (immutable)
     * @param {*} tenantId - Tenant ID
     * @returns {import('./types').TransactionContext}
     */
    forTenant(tenantId) {
      return createTransactionContext(
        trx,
        { ...context, tenantId },
        ormCacheLayer,
        modelResolver,
        lifecycleHooks
      );
    },

    /**
     * Return a new TransactionContext scoped to a user (immutable)
     * @param {*} user
     * @returns {import('./types').TransactionContext}
     */
    forUser(user) {
      return createTransactionContext(
        trx,
        { ...context, user },
        ormCacheLayer,
        modelResolver,
        lifecycleHooks
      );
    },

    /**
     * Return a new TransactionContext with RLS disabled (immutable)
     * @returns {import('./types').TransactionContext}
     */
    withoutRls() {
      return createTransactionContext(
        trx,
        { ...context, rlsDisabled: true },
        ormCacheLayer,
        modelResolver,
        lifecycleHooks
      );
    },

    /**
     * Return a new TransactionContext with multi-tenant scope disabled (immutable)
     * @returns {import('./types').TransactionContext}
     */
    withoutTenant() {
      return createTransactionContext(
        trx,
        { ...context, tenantDisabled: true },
        ormCacheLayer,
        modelResolver,
        lifecycleHooks
      );
    },

    /**
     * Register a callback to run after this transaction commits
     * @param {Function} fn
     * @returns {import('./types').TransactionContext}
     */
    afterCommit(fn) {
      if (typeof fn !== 'function') return trxContext;
      if (lifecycleHooks && Array.isArray(lifecycleHooks.afterCommitCallbacks) && !isTrxCompleted(trx)) {
        lifecycleHooks.afterCommitCallbacks.push(fn);
      } else {
        onTransactionCommit(fn, rootKnex);
      }
      return trxContext;
    },

    /**
     * Register a callback to run if this transaction rolls back
     * @param {Function} fn
     * @returns {import('./types').TransactionContext}
     */
    afterRollback(fn) {
      if (typeof fn !== 'function') return trxContext;
      if (lifecycleHooks && Array.isArray(lifecycleHooks.afterRollbackCallbacks) && !isTrxCompleted(trx)) {
        lifecycleHooks.afterRollbackCallbacks.push(fn);
      } else {
        onTransactionRollback(fn, rootKnex);
      }
      return trxContext;
    },

    /**
     * Get the scope context
     * @returns {import('./types').ScopeContext}
     */
    getScopeContext() {
      return { ...context };
    },
  };

  return trxContext;
}

/**
 * Run a callback within a transaction and bind ambient transaction storage
 * @param {import('knex').Knex} knex - Knex instance
 * @param {function(import('./types').TransactionContext): Promise<*>} callback - Transaction callback
 * @param {import('./types').ScopeContext} [scopeContext] - Scope context
 * @param {import('./cache/layer').OrmCacheLayer|null} [ormCacheLayer] - Optional ORM cache layer
 * @param {Function|null} [modelResolver] - Optional model resolver function
 * @returns {Promise<*>} Result of callback
 */
async function runTransaction(knex, callback, scopeContext, ormCacheLayer = null, modelResolver = null, repoProvider = null) {
  const rootKnex = resolveRootKnex(knex);
  const ambientTrx = getAmbientTransaction(rootKnex);
  const runner = (ambientTrx && typeof ambientTrx.transaction === 'function') ? ambientTrx : knex;
  if (!runner || typeof runner.transaction !== 'function') {
    const ctx = createTransactionContext(runner, scopeContext, ormCacheLayer, modelResolver, null, repoProvider);
    return callback(ctx);
  }

  const isOutermost = !ambientTrx;
  const storeKey = rootKnex || DEFAULT_STORE_KEY;
  const parentStore = ambientTransactionStorage.getStore();
  const parentState = parentStore && parentStore.byKnex ? parentStore.byKnex.get(storeKey) : null;
  let capturedAfterCommit = [];
  let capturedAfterRollback = [];
  let originalError = null;
  try {
    const result = await runner.transaction(async (trx) => {
      if (rootKnex && trx && (typeof trx === 'object' || typeof trx === 'function')) {
        trxToRootKnex.set(trx, rootKnex);
      }
      try {
        return await runWithAmbientTransaction(trx, async () => {
          const store = ambientTransactionStorage.getStore();
          const state = store && store.byKnex ? store.byKnex.get(storeKey) : null;
          if (state) {
            capturedAfterCommit = state.afterCommitCallbacks;
            capturedAfterRollback = state.afterRollbackCallbacks;
          }
          const ctx = createTransactionContext(trx, scopeContext, ormCacheLayer, modelResolver, state, repoProvider);
          return await callback(ctx);
        }, { isolated: true, knex: rootKnex });
      } catch (err) {
        originalError = err;
        throw err;
      }
    });

    if (isOutermost) {
      for (const cb of capturedAfterCommit) {
        await cb();
      }
    } else if (parentState) {
      // Merge nested savepoint callbacks into parent only AFTER the savepoint succeeded
      if (capturedAfterCommit.length > 0 && Array.isArray(parentState.afterCommitCallbacks)) {
        parentState.afterCommitCallbacks.push(...capturedAfterCommit);
      }
      if (capturedAfterRollback.length > 0 && Array.isArray(parentState.afterRollbackCallbacks)) {
        parentState.afterRollbackCallbacks.push(...capturedAfterRollback);
      }
    }

    return result;
  } catch (err) {
    const finalErr = (originalError && err !== originalError) ? originalError : err;
    if (originalError && err !== originalError && !originalError.cause) {
      originalError.cause = err;
    }
    for (const cb of capturedAfterRollback) {
      try {
        await cb(finalErr);
      } catch (_) {
        // Never mask the original transaction rollback error
      }
    }
    throw finalErr;
  }
}

module.exports = {
  ambientTransactionStorage,
  runWithAmbientTransaction,
  onTransactionCommit,
  onTransactionRollback,
  getAmbientTransaction,
  hasAmbientTransaction,
  ambientTxState,
  createTransactionContext,
  runTransaction,
};
