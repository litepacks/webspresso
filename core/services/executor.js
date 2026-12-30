/**
 * Webspresso Services Executor
 * Executes services with shared context, auth/role guards, timeout handling, transaction boundaries, sensitive data masking, and branch-safe call stacks
 * @module src/services/executor
 */

const {
  NotFoundError,
  WebspressoError,
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
} = require('../errors');
const { scheduleCoarseTimeout, cancelCoarseTimeout } = require('../utils/timeout');
const { validateServiceInput, sanitizeInput } = require('./validator');
const { parseTtlMs } = require('./memoize');
const {
  ambientTransactionStorage,
  runWithAmbientTransaction,
  hasAmbientTransaction,
  onTransactionCommit,
  onTransactionRollback,
} = require('../orm/transaction');
const { ensureArray } = require('../utils/object');
const {
  CircuitBreaker,
  circuitBreakerRegistry,
  retry,
} = require('../resilience');
const { runWithContext, requestContextStorage } = require('../context/request');

const SERVICE_CALL_STACK_SYMBOL = Symbol.for('webspresso.service.call_stack');
const MEMO_CACHE_MISS = Symbol.for('webspresso.memoCacheMiss');
const EXECUTION_REGISTRY_KEY = Symbol('wsExecRegistry');
const ATTEMPT_CONTROLLER_KEY = Symbol('wsAttemptController');

const EXECUTION_SERVICE_DESCRIPTOR = {
  configurable: true,
  enumerable: true,
  get() {
    const self = this;
    const registry = self[EXECUTION_REGISTRY_KEY];
    const serviceCaller = (subName, subInput, subOpts) =>
      executeService(registry, subName, subInput, (subOpts && subOpts.ctx) || self, subOpts);
    serviceCaller._registry = registry;
    serviceCaller.call = serviceCaller;
    serviceCaller.execute = serviceCaller;
    serviceCaller.invalidate = (subName, subInput, subCtx) =>
      registry.invalidate(subName, subInput, subCtx || self);
    serviceCaller.clearCache = (subName) => registry.clearCache(subName);
    serviceCaller.invalidateByTag = (tag, serviceName) => registry.invalidateByTag(tag, serviceName);
    serviceCaller.invalidateByTags = (tags, serviceName) => registry.invalidateByTags(tags, serviceName);
    serviceCaller.invalidateTag = serviceCaller.invalidateByTag;
    serviceCaller.invalidateTags = serviceCaller.invalidateByTags;
    Object.defineProperty(self, 'service', {
      value: serviceCaller,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    return serviceCaller;
  },
  set(val) {
    Object.defineProperty(this, 'service', {
      value: val,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  },
};

const ATTEMPT_SIGNAL_DESCRIPTOR = {
  configurable: true,
  enumerable: true,
  get() {
    let ctrl = this[ATTEMPT_CONTROLLER_KEY];
    if (!ctrl) {
      ctrl = new AbortController();
      this[ATTEMPT_CONTROLLER_KEY] = ctrl;
    }
    return ctrl.signal;
  },
};

const DEFAULT_REDACT_KEYS = new Set([
  'password',
  'pass',
  'token',
  'secret',
  'apikey',
  'api_key',
  'authorization',
  'creditcard',
  'credit_card',
  'cardnumber',
  'card_number',
  'cvv',
  'ssn',
]);

/**
 * Internal recursive masking helper avoiding repeated Set allocations
 * @private
 */
function _maskRecursive(val, redactKeys, depth) {
  if (val === null || typeof val !== 'object') {
    return val;
  }

  if (val instanceof Date || Buffer.isBuffer(val)) {
    return val;
  }

  if (depth > 16) {
    return val;
  }

  if (Array.isArray(val)) {
    const len = val.length;
    const result = new Array(len);
    for (let i = 0; i < len; i++) {
      result[i] = _maskRecursive(val[i], redactKeys, depth + 1);
    }
    return result;
  }

  const masked = {};
  const keys = Object.keys(val);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = val[k];
    if (redactKeys.has(k.toLowerCase())) {
      masked[k] = '[REDACTED]';
    } else if (v !== null && typeof v === 'object') {
      masked[k] = _maskRecursive(v, redactKeys, depth + 1);
    } else {
      masked[k] = v;
    }
  }
  return masked;
}

/**
 * Mask sensitive fields in payloads for safe logging
 * @param {*} data
 * @param {string[]} [customRedactKeys=[]]
 * @returns {*} Masked payload
 */
function maskSensitiveData(data, customRedactKeys = []) {
  if (data === null || typeof data !== 'object') {
    return data;
  }

  const hasCustom = Array.isArray(customRedactKeys) && customRedactKeys.length > 0;
  const redactKeys = hasCustom
    ? new Set([...DEFAULT_REDACT_KEYS, ...customRedactKeys.map(k => String(k).toLowerCase())])
    : DEFAULT_REDACT_KEYS;

  return _maskRecursive(data, redactKeys, 0);
}

/**
 * Check service authorization and role permissions
 * @param {Object} serviceDef - Service definition
 * @param {Object} ctx - Context object
 * @param {Object} options - Execution options
 */
async function checkServiceAuth(serviceDef, ctx, options = {}) {
  if (options.skipAuth === true || !serviceDef.auth) {
    return;
  }

  const authRequirement = serviceDef.auth;
  const authUser = ctx.auth
    ? (typeof ctx.auth.user === 'function' ? ctx.auth.user() : ctx.auth.user)
    : null;
  const user = ctx.user || authUser || (ctx.req && (ctx.req.user || ctx.req.session?.user)) || null;

  // 1. Boolean check (must be authenticated)
  if (authRequirement === true) {
    if (!user) {
      throw new UnauthorizedError(`Authentication required to execute service '${serviceDef.name}'`);
    }
    return;
  }

  // 2. Single role string check (e.g. 'admin')
  if (typeof authRequirement === 'string') {
    if (!user) {
      throw new UnauthorizedError(`Authentication required to execute service '${serviceDef.name}'`);
    }
    const roles = ensureArray(user.roles || user.role);
    if (!roles.includes(authRequirement)) {
      throw new ForbiddenError(
        `Insufficient permissions to execute service '${serviceDef.name}' (required role: '${authRequirement}')`
      );
    }
    return;
  }

  // 3. Array of allowed roles check (e.g. ['admin', 'manager'])
  if (Array.isArray(authRequirement)) {
    if (!user) {
      throw new UnauthorizedError(`Authentication required to execute service '${serviceDef.name}'`);
    }
    const roles = ensureArray(user.roles || user.role);
    const hasAny = authRequirement.some(r => roles.includes(r));
    if (!hasAny) {
      throw new ForbiddenError(
        `Insufficient permissions to execute service '${serviceDef.name}' (required one of: '${authRequirement.join(', ')}')`
      );
    }
    return;
  }

  // 4. Custom predicate function check: (user, ctx) => boolean
  if (typeof authRequirement === 'function') {
    let isAuthorized = false;
    try {
      isAuthorized = await authRequirement(user, ctx);
    } catch (authFnErr) {
      throw new ForbiddenError(
        `Authorization check failed for service '${serviceDef.name}': ${authFnErr.message}`,
        { cause: authFnErr }
      );
    }
    if (!isAuthorized) {
      throw new ForbiddenError(
        `Access denied to execute service '${serviceDef.name}' by authorization policy`
      );
    }
    return;
  }

  // 5. Fail closed on any unsupported truthy auth configuration
  throw new ForbiddenError(
    `Unsupported auth configuration for service '${serviceDef.name}'`
  );
}

function getDefaultBreaker(bName, bOpts) {
  return circuitBreakerRegistry.getBreaker(bName, bOpts);
}

/**
 * Execute a service with schema validation, auth checks, and error boundary
 * @param {ServiceRegistry} registry - Service registry instance
 * @param {string} name - Service name
 * @param {unknown} [input] - Raw input payload
 * @param {Object} [ctx={}] - Context object
 * @param {Object} [options={}] - Execution options
 * @returns {Promise<unknown>} Service execution result
 */
async function executeService(registry, name, input = {}, ctx = {}, options = {}) {
  if (!name || typeof name !== 'string') {
    throw new WebspressoError('Service name must be a non-empty string');
  }

  let serviceDef = (registry.services && registry.services.get(name)) || registry.get(name);
  if (!serviceDef && typeof registry.getAsync === 'function') {
    serviceDef = await registry.getAsync(name);
  }

  if (!serviceDef) {
    const notFoundErr = new NotFoundError(`Service not found: ${name}`);
    notFoundErr.code = 'SERVICE_NOT_FOUND';
    notFoundErr.service = name;
    throw notFoundErr;
  }

  const inputCtx = ctx && typeof ctx === 'object' ? ctx : {};

  // Check authorization requirements (skip async hop when no auth guard is configured)
  if (serviceDef.auth || options.auth) {
    await checkServiceAuth(serviceDef, inputCtx, options);
  }

  // Zero-overhead local memoized cache fast-path:
  // When a service is memoized locally with no schema/hooks/middleware/transaction/event listeners,
  // a cache hit returns immediately without ALS re-entry, Object.create chains, or coarse timers.
  if (
    serviceDef.memoize &&
    typeof serviceDef.memoize.peekSync === 'function' &&
    !serviceDef.schema &&
    options.transaction !== true &&
    serviceDef.transaction !== true &&
    (!registry.middlewares || registry.middlewares.length === 0) &&
    (!serviceDef.middleware || serviceDef.middleware.length === 0) &&
    (!registry.beforeHooks || registry.beforeHooks.length === 0) &&
    (!serviceDef.before || serviceDef.before.length === 0) &&
    (!registry.afterHooks || registry.afterHooks.length === 0) &&
    (!serviceDef.after || serviceDef.after.length === 0)
  ) {
    const fastDispatcher = registry.events || inputCtx.events || null;
    let fastHasEvents = false;
    if (fastDispatcher) {
      if (typeof fastDispatcher._listenerVersion === 'number' && typeof fastDispatcher.hasListeners === 'function') {
        if (fastDispatcher._serviceHooksVer !== fastDispatcher._listenerVersion) {
          fastDispatcher._serviceHooksVer = fastDispatcher._listenerVersion;
          fastDispatcher._hasServiceHooks =
            fastDispatcher.hasListeners('service:before') || fastDispatcher.hasListeners('service:after');
        }
        fastHasEvents = fastDispatcher._hasServiceHooks;
      } else {
        fastHasEvents = typeof fastDispatcher.hasListeners === 'function'
          ? (fastDispatcher.hasListeners('service:before') || fastDispatcher.hasListeners('service:after'))
          : typeof fastDispatcher.emit === 'function';
      }
    }
    if (!fastHasEvents) {
      const sanitizedFast = sanitizeInput(input);
      const hit = serviceDef.memoize.peekSync(sanitizedFast, inputCtx);
      if (hit !== MEMO_CACHE_MISS) {
        return hit;
      }
    }
  }

  // Check call stack depth for circular service invocations
  const activeStack = Array.isArray(inputCtx[SERVICE_CALL_STACK_SYMBOL])
    ? inputCtx[SERVICE_CALL_STACK_SYMBOL]
    : [];

  if (activeStack.includes(name)) {
    const cycle = [...activeStack, name].join(' -> ');
    const circularErr = new WebspressoError(`Circular service call detected:\n${cycle}`);
    circularErr.code = 'CIRCULAR_SERVICE_CALL';
    circularErr.service = name;
    circularErr.callStack = [...activeStack, name];
    throw circularErr;
  }

  // Configure execution context, preserving active outer ALS context fields underneath explicit ctx
  const outerCtx = requestContextStorage.getStore() || null;
  let baseCtx = inputCtx;
  if (outerCtx && outerCtx !== inputCtx && !Object.prototype.isPrototypeOf.call(outerCtx, inputCtx)) {
    baseCtx = Object.create(outerCtx);
    for (const key in inputCtx) {
      baseCtx[key] = inputCtx[key];
    }
    if (Array.isArray(inputCtx[SERVICE_CALL_STACK_SYMBOL])) {
      baseCtx[SERVICE_CALL_STACK_SYMBOL] = inputCtx[SERVICE_CALL_STACK_SYMBOL];
    }
    if (
      inputCtx.db !== undefined &&
      outerCtx.db !== undefined &&
      inputCtx.db !== outerCtx.db &&
      inputCtx.trx === undefined
    ) {
      baseCtx.trx = undefined;
    }
  }

  const executionContext = Object.create(baseCtx);
  executionContext[SERVICE_CALL_STACK_SYMBOL] = activeStack.length === 0 ? [name] : [...activeStack, name];
  executionContext[EXECUTION_REGISTRY_KEY] = registry;
  Object.defineProperty(executionContext, 'service', EXECUTION_SERVICE_DESCRIPTOR);
  executionContext.breaker = getDefaultBreaker;
  executionContext.retry = retry;

  let validatedInput = input;
  const startTime = Date.now();
  const logger = executionContext.logger || registry.logger || null;

  const timeoutConfig = options.timeout ?? serviceDef.timeout ?? executionContext?.timeouts?.service ?? registry?.timeouts?.service ?? registry?.timeout;
  const timeoutMs = typeof timeoutConfig === 'number'
    ? (timeoutConfig > 0 ? timeoutConfig : null)
    : ((timeoutConfig !== undefined && timeoutConfig !== null && timeoutConfig !== false)
      ? parseTtlMs(timeoutConfig)
      : null);

  // Resolve circuit breaker configuration
  let breaker = null;
  const cbConfig = options.skipCircuitBreaker === true
    ? null
    : (options.circuitBreaker !== undefined ? options.circuitBreaker : serviceDef.circuitBreaker);

  if (cbConfig) {
    if (cbConfig instanceof CircuitBreaker) {
      breaker = cbConfig;
    } else if (typeof cbConfig === 'string') {
      breaker = circuitBreakerRegistry.getBreaker(cbConfig);
    } else if (typeof cbConfig === 'object' && cbConfig !== null) {
      const breakerName = cbConfig.name || name;
      breaker = circuitBreakerRegistry.getBreaker(breakerName, cbConfig);
    } else if (cbConfig === true) {
      breaker = circuitBreakerRegistry.getBreaker(name);
    }
  }

  // Resolve retry configuration
  const retryConfig = options.skipRetry === true
    ? null
    : (options.retry !== undefined ? options.retry : serviceDef.retry);

  // Compose middlewares and hooks (avoid array spread allocations when empty)
  const globalMiddlewares = registry.middlewares;
  const serviceMiddlewares = serviceDef.middleware;
  const allMiddlewares = (globalMiddlewares && globalMiddlewares.length)
    ? ((serviceMiddlewares && serviceMiddlewares.length) ? [...globalMiddlewares, ...serviceMiddlewares] : globalMiddlewares)
    : (serviceMiddlewares || []);

  const regBefore = registry.beforeHooks;
  const svcBefore = serviceDef.before;
  const beforeHooks = (regBefore && regBefore.length)
    ? ((svcBefore && svcBefore.length) ? [...regBefore, ...svcBefore] : regBefore)
    : (svcBefore || []);

  const svcAfter = serviceDef.after;
  const regAfter = registry.afterHooks;
  const afterHooks = (svcAfter && svcAfter.length)
    ? ((regAfter && regAfter.length) ? [...svcAfter, ...regAfter] : svcAfter)
    : (regAfter || []);

  const svcOnError = serviceDef.onError;
  const regOnError = registry.onErrorHooks;
  const onErrorHooks = (svcOnError && svcOnError.length)
    ? ((regOnError && regOnError.length) ? [...svcOnError, ...regOnError] : svcOnError)
    : (regOnError || []);
  const eventDispatcher = registry.events || executionContext.events || ctx.events || null;

  const runWithRetry = async (fn) => {
    if (!retryConfig) {
      return await fn();
    }
    const retryOpts = typeof retryConfig === 'number'
      ? { retries: retryConfig }
      : (typeof retryConfig === 'object' && retryConfig !== null ? retryConfig : { retries: 3 });

    return await retry((attempt) => fn(attempt), retryOpts);
  };

  const runWithBreaker = async (fn, currentInputPayload) => {
    if (!breaker) {
      return await fn(currentInputPayload, executionContext);
    }
    return await breaker.execute(fn, currentInputPayload, executionContext);
  };

  const runCoreOperation = async (effectiveInput) => {
    let currentInput = effectiveInput;

    // 1. Run before hooks (can transform/enrich input)
    for (const hook of beforeHooks) {
      const hookRes = hook.length >= 2
        ? await hook(currentInput, executionContext)
        : await hook({
            name,
            input: currentInput,
            ctx: executionContext,
            serviceDef,
            options,
          });
      if (hookRes !== undefined) {
        currentInput = hookRes;
      }
    }

    // 2. Emit service:before event if dispatcher is present and listening
    if (eventDispatcher && (typeof eventDispatcher.hasListeners === 'function' ? eventDispatcher.hasListeners('service:before') : typeof eventDispatcher.emit === 'function')) {
      try {
        eventDispatcher.emit('service:before', {
          name,
          input: currentInput,
          ctx: executionContext,
        });
      } catch (_) {}
    }

    // Helper to execute handler with optional database transaction
    const executeHandler = async (activeCtx, timeoutSignal = null) => {
      const shouldUseTx = (options.transaction === true || serviceDef.transaction === true);
      const db = activeCtx.db;

      // Check if knex or transaction-capable database is present
      const knexInstance = db && (db.knex || (typeof db.transaction === 'function' ? db : null));
      const alreadyInTx = Boolean(activeCtx.trx || (knexInstance && hasAmbientTransaction(knexInstance)));

      if (shouldUseTx && knexInstance && !alreadyInTx) {
        let committedCallbacks = [];
        let rolledBackCallbacks = [];
        let originalError = null;
        let txResult;
        try {
          txResult = await knexInstance.transaction(async (trxOrCtx) => {
            const actualTrx = (trxOrCtx && trxOrCtx.trx) ? trxOrCtx.trx : trxOrCtx;
            try {
              return await runWithAmbientTransaction(actualTrx, async () => {
                const store = ambientTransactionStorage.getStore();
                if (store && Array.isArray(store.afterCommitCallbacks)) {
                  committedCallbacks = store.afterCommitCallbacks;
                }
                if (store && Array.isArray(store.afterRollbackCallbacks)) {
                  rolledBackCallbacks = store.afterRollbackCallbacks;
                }
                const txCtx = Object.create(activeCtx);
                txCtx.trx = actualTrx;
                txCtx.afterCommit = (fn) => {
                  onTransactionCommit(fn, knexInstance);
                  return txCtx;
                };
                txCtx.afterRollback = (fn) => {
                  onTransactionRollback(fn, knexInstance);
                  return txCtx;
                };
                if (activeCtx.db && typeof activeCtx.db.getRepository === 'function') {
                  const { createRepository } = require('../orm/repository');
                  const { createQueryBuilder } = require('../orm/query-builder');
                  txCtx.db = Object.assign(Object.create(activeCtx.db), {
                    knex: actualTrx,
                    trx: actualTrx,
                    transaction: (cb, sContext) => {
                      if (typeof activeCtx.db.transaction === 'function') {
                        return activeCtx.db.transaction(cb, sContext);
                      }
                      return actualTrx.transaction(cb);
                    },
                    getRepository: (modelName, scopeCtx) => {
                      const origRepo = activeCtx.db.getRepository(modelName, scopeCtx);
                      if (!origRepo || !origRepo.model) {
                        return origRepo || null;
                      }
                      return createRepository(
                        origRepo.model,
                        actualTrx,
                        scopeCtx,
                        origRepo.cacheLayer || activeCtx.db.ormCacheLayer || null
                      );
                    },
                    query: (modelName, scopeCtx) => {
                      if (typeof activeCtx.db.query === 'function') {
                        const origRepo = activeCtx.db.getRepository(modelName, scopeCtx);
                        if (origRepo && origRepo.model) {
                          return createQueryBuilder(
                            origRepo.model,
                            actualTrx,
                            scopeCtx,
                            origRepo.cacheLayer || activeCtx.db.ormCacheLayer || null
                          );
                        }
                        return activeCtx.db.query(modelName, scopeCtx);
                      }
                      return null;
                    },
                    afterCommit: (fn) => {
                      onTransactionCommit(fn, knexInstance);
                      return txCtx.db;
                    },
                    afterRollback: (fn) => {
                      onTransactionRollback(fn, knexInstance);
                      return txCtx.db;
                    },
                  });
                } else {
                  txCtx.db = actualTrx;
                }
                txCtx.service = (subName, subInput, subOpts) =>
                  executeService(registry, subName, subInput, (subOpts && subOpts.ctx) || txCtx, subOpts);
                txCtx.service._registry = registry;
                txCtx.service.call = txCtx.service;
                txCtx.service.execute = txCtx.service;
                txCtx.service.invalidate = (subName, subInput, subCtx) =>
                  registry.invalidate(subName, subInput, subCtx || txCtx);
                txCtx.service.clearCache = (subName) =>
                  registry.clearCache(subName);
                txCtx.service.invalidateByTag = (tag, serviceName) =>
                  registry.invalidateByTag(tag, serviceName);
                txCtx.service.invalidateByTags = (tags, serviceName) =>
                  registry.invalidateByTags(tags, serviceName);
                txCtx.service.invalidateTag = txCtx.service.invalidateByTag;
                txCtx.service.invalidateTags = txCtx.service.invalidateByTags;
                txCtx.breaker = (bName, bOpts) =>
                  circuitBreakerRegistry.getBreaker(bName, bOpts);
                txCtx.retry = retry;
                const handlerRun = runWithContext(txCtx, serviceDef.handler, currentInput, txCtx);
                if (!timeoutSignal) {
                  return await handlerRun;
                }
                // Reject inside the transaction callback on timeout so knex rolls back instead of
                // committing work the caller already saw fail (and may retry).
                handlerRun.catch(() => {});
                return await Promise.race([
                  handlerRun,
                  new Promise((_, reject) => {
                    if (timeoutSignal.aborted) {
                      reject(timeoutSignal.reason);
                      return;
                    }
                    timeoutSignal.addEventListener('abort', () => reject(timeoutSignal.reason), { once: true });
                  }),
                ]);
              }, { isolated: true, knex: knexInstance });
            } catch (err) {
              originalError = err;
              throw err;
            }
          });
        } catch (err) {
          const finalErr = (originalError && err !== originalError) ? originalError : err;
          if (originalError && err !== originalError && !originalError.cause) {
            originalError.cause = err;
          }
          for (const cb of rolledBackCallbacks) {
            try {
              await cb(finalErr);
            } catch (_) {
              // Never mask the original transaction rollback error
            }
          }
          throw finalErr;
        }

        for (const cb of committedCallbacks) {
          await cb();
        }
        return txResult;
      }

      return await runWithContext(activeCtx, serviceDef.handler, currentInput, activeCtx);
    };

    const invokeOperation = () => {
      if (timeoutMs && timeoutMs > 0) {
        let timerId;
        const attemptContext = Object.create(executionContext);
        const controller = (!executionContext.signal && typeof AbortController !== 'undefined')
          ? new AbortController()
          : null;
        if (controller && !executionContext.signal) {
          attemptContext.signal = controller.signal;
        }
        // Internal signal, independent of any caller-provided ctx.signal, used to roll back transactions
        const timeoutController = typeof AbortController !== 'undefined' ? new AbortController() : null;

        const timeoutPromise = new Promise((_, reject) => {
          timerId = setTimeout(() => {
            const timeoutErr = new WebspressoError(`Service '${name}' timed out after ${timeoutMs}ms`);
            timeoutErr.code = 'SERVICE_TIMEOUT';
            timeoutErr.statusCode = 504;
            timeoutErr.service = name;
            if (controller) {
              try { controller.abort(timeoutErr); } catch (_) {}
            }
            if (timeoutController) {
              try { timeoutController.abort(timeoutErr); } catch (_) {}
            }
            reject(timeoutErr);
          }, timeoutMs);
          if (timerId && typeof timerId.unref === 'function') {
            timerId.unref();
          }
        });

        const handlerPromise = executeHandler(attemptContext, timeoutController && timeoutController.signal);
        if (handlerPromise && typeof handlerPromise.catch === 'function') {
          handlerPromise.catch(() => {});
        }

        return Promise.race([
          handlerPromise,
          timeoutPromise,
        ]).finally(() => {
          if (timerId) {
            clearTimeout(timerId);
            timerId = null;
          }
        });
      }

      return executeHandler(executionContext);
    };

    let currentResult = await runWithBreaker(() => runWithRetry(invokeOperation), currentInput);

    // 3. Run after hooks (can transform/enrich result)
    for (const hook of afterHooks) {
      const hookRes = hook.length >= 2
        ? await hook(currentResult, currentInput, executionContext)
        : await hook({
            name,
            result: currentResult,
            input: currentInput,
            ctx: executionContext,
            serviceDef,
            duration: Date.now() - startTime,
            options,
          });
      if (hookRes !== undefined) {
        currentResult = hookRes;
      }
    }

    // 4. Emit service:after event if dispatcher is present and listening
    if (eventDispatcher && (typeof eventDispatcher.hasListeners === 'function' ? eventDispatcher.hasListeners('service:after') : typeof eventDispatcher.emit === 'function')) {
      try {
        eventDispatcher.emit('service:after', {
          name,
          result: currentResult,
          input: currentInput,
          ctx: executionContext,
          duration: Date.now() - startTime,
        });
      } catch (_) {}
    }

    return currentResult;
  };

  try {
    const maybeValidated = !serviceDef.schema
      ? sanitizeInput(input)
      : validateServiceInput(serviceDef.schema, input, name, serviceDef.validationOptions || options?.validation);
    validatedInput = (maybeValidated && typeof maybeValidated.then === 'function')
      ? await maybeValidated
      : maybeValidated;
    if (validatedInput && typeof validatedInput === 'object' && !('input' in validatedInput)) {
      try {
        Object.defineProperty(validatedInput, 'input', {
          value: validatedInput,
          enumerable: false,
          configurable: true,
        });
      } catch (_) {}
    }

    let finalResult;

    const shouldUseTxFast = (options.transaction === true || serviceDef.transaction === true);
    let hasEventListeners = false;
    if (eventDispatcher) {
      if (typeof eventDispatcher._listenerVersion === 'number' && typeof eventDispatcher.hasListeners === 'function') {
        if (eventDispatcher._serviceHooksVer !== eventDispatcher._listenerVersion) {
          eventDispatcher._serviceHooksVer = eventDispatcher._listenerVersion;
          eventDispatcher._hasServiceHooks =
            eventDispatcher.hasListeners('service:before') || eventDispatcher.hasListeners('service:after');
        }
        hasEventListeners = eventDispatcher._hasServiceHooks;
      } else {
        hasEventListeners = typeof eventDispatcher.hasListeners === 'function'
          ? (eventDispatcher.hasListeners('service:before') || eventDispatcher.hasListeners('service:after'))
          : typeof eventDispatcher.emit === 'function';
      }
    }

    if (
      allMiddlewares.length === 0 &&
      beforeHooks.length === 0 &&
      afterHooks.length === 0 &&
      !retryConfig &&
      !breaker &&
      !shouldUseTxFast &&
      !hasEventListeners
    ) {
      // Flat fast-path: skips 5 nested async closures & eager AbortControllers on common services
      if (!(timeoutMs && timeoutMs > 0)) {
        finalResult = await runWithContext(executionContext, serviceDef.handler, validatedInput, executionContext);
      } else {
        let timerId;
        const attemptContext = executionContext.signal ? executionContext : Object.create(executionContext);
        if (!executionContext.signal && typeof AbortController !== 'undefined') {
          Object.defineProperty(attemptContext, 'signal', ATTEMPT_SIGNAL_DESCRIPTOR);
        }
        const handlerPromise = runWithContext(attemptContext, serviceDef.handler, validatedInput, attemptContext);
        if (handlerPromise && typeof handlerPromise.then === 'function') {
          finalResult = await new Promise((resolve, reject) => {
            timerId = scheduleCoarseTimeout(timeoutMs, () => {
              timerId = null;
              const timeoutErr = new WebspressoError(`Service '${name}' timed out after ${timeoutMs}ms`);
              timeoutErr.code = 'SERVICE_TIMEOUT';
              timeoutErr.statusCode = 504;
              timeoutErr.service = name;
              const lazyController = attemptContext[ATTEMPT_CONTROLLER_KEY];
              if (lazyController) {
                try { lazyController.abort(timeoutErr); } catch (_) {}
              }
              reject(timeoutErr);
            });
            handlerPromise.then(
              (res) => {
                if (timerId) { cancelCoarseTimeout(timerId); timerId = null; }
                resolve(res);
              },
              (err) => {
                if (timerId) { cancelCoarseTimeout(timerId); timerId = null; }
                reject(err);
              }
            );
          });
        } else {
          finalResult = handlerPromise;
        }
      }
    } else if (allMiddlewares.length === 0) {
      finalResult = await runCoreOperation(validatedInput);
    } else {
      const hookContext = {
        name,
        input: validatedInput,
        ctx: executionContext,
        serviceDef,
        options,
        registry,
      };

      finalResult = await composeMiddleware(allMiddlewares)(hookContext, async () => {
        return await runCoreOperation(hookContext.input);
      });
    }

    const duration = Date.now() - startTime;
    if (logger && typeof logger.debug === 'function') {
      logger.debug(`[service] ${name} executed successfully (${duration}ms)`);
    }

    return finalResult;
  } catch (err) {
    const duration = Date.now() - startTime;

    // Run onError hooks
    for (const hook of onErrorHooks) {
      try {
        const recovery = hook.length >= 2
          ? await hook(err, validatedInput, executionContext)
          : await hook({
              name,
              error: err,
              input: validatedInput,
              ctx: executionContext,
              serviceDef,
              duration,
              options,
            });
        if (recovery && typeof recovery === 'object' && recovery.recover === true) {
          return recovery.result;
        }
      } catch (hookErr) {
        err = hookErr;
      }
    }

    // Emit service:error event
    if (eventDispatcher && typeof eventDispatcher.emit === 'function') {
      try {
        eventDispatcher.emit('service:error', {
          name,
          error: err,
          input: validatedInput,
          ctx: executionContext,
          duration,
        });
      } catch (_) {}
    }

    if (logger && typeof logger.error === 'function' && !(err instanceof ValidationError)) {
      logger.error(`[service] ${name} execution failed (${duration}ms): ${err.message}`);
    }

    if (err instanceof ValidationError) {
      if (!err.code) err.code = 'VALIDATION_ERROR';
      if (err.statusCode === undefined) err.statusCode = err.status || 422;
      if (err.status === undefined) err.status = 422;
    }

    // Attach service name to error if not present
    if (!err.service) {
      err.service = name;
    }

    throw err;
  }
}

/**
 * Compose an array of middleware functions into a single executable function
 * following the standard async onion model.
 * Supports both (context, next) and (input, ctx, next) signatures.
 * @param {Function[]} middlewares
 * @returns {Function}
 */
function composeMiddleware(middlewares) {
  if (!Array.isArray(middlewares)) {
    throw new TypeError('Middlewares must be an array');
  }

  return function (context, next) {
    let index = -1;
    function dispatch(i) {
      if (i <= index) {
        return Promise.reject(new Error('next() called multiple times in service middleware'));
      }
      index = i;
      const fn = i === middlewares.length ? next : middlewares[i];
      if (!fn) return Promise.resolve();
      try {
        if (fn.length >= 3) {
          return Promise.resolve(fn(context.input, context.ctx, () => dispatch(i + 1)));
        }
        return Promise.resolve(fn(context, () => dispatch(i + 1)));
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return dispatch(0);
  };
}

module.exports = {
  SERVICE_CALL_STACK_SYMBOL,
  maskSensitiveData,
  checkServiceAuth,
  executeService,
  composeMiddleware,
};
