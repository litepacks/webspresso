/**
 * Application context set by createApp() — supports both process-wide singleton
 * and per-app isolated context containers (`createAppContext` / `runWithAppContext`).
 * @module core/context/app-context
 */

'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const { circuitBreakerRegistry, retry } = require('../resilience');

const appContextStorage = new AsyncLocalStorage();

function createInitialState(initial = {}) {
  return {
    db: null,
    queue: null,
    shutdownManager: null,
    serviceRegistry: null,
    events: null,
    mailer: null,
    cache: null,
    breakers: circuitBreakerRegistry,
    ...initial,
  };
}

/**
 * Create an isolated per-app context container.
 * Multiple apps in the same Node.js process can each hold their own container
 * without overwriting each other's db, queue, serviceRegistry, events, mailer, cache, or breakers.
 *
 * @param {Object} [initial={}]
 */
function createAppContext(initial = {}) {
  let state = createInitialState(initial);

  const container = {
    set(partial) {
      state = { ...state, ...partial };
      return state;
    },
    setAppContext(partial) {
      return container.set(partial);
    },
    get() {
      return state;
    },
    getAppContext() {
      return state;
    },
    getDb() {
      if (!state.db) {
        throw new Error(
          'No database registered. Create a DB with createDatabase(), then pass it to createApp({ db }). ' +
            'Or use hasDb() before calling getDb().'
        );
      }
      return state.db;
    },
    hasDb() {
      return state.db != null;
    },
    getQueue() {
      return state.queue;
    },
    hasQueue() {
      return state.queue != null;
    },
    getShutdownManager() {
      return state.shutdownManager;
    },
    hasShutdownManager() {
      return state.shutdownManager != null;
    },
    getServiceRegistry() {
      return state.serviceRegistry;
    },
    hasServiceRegistry() {
      return state.serviceRegistry != null;
    },
    getEvents() {
      return state.events;
    },
    hasEvents() {
      return state.events != null;
    },
    getMailer() {
      return state.mailer;
    },
    hasMailer() {
      return state.mailer != null;
    },
    getCache() {
      return state.cache;
    },
    hasCache() {
      return state.cache != null;
    },
    getBreakers() {
      return state.breakers || circuitBreakerRegistry;
    },
    reset() {
      state = createInitialState();
    },
    resetAppContext() {
      container.reset();
    },
    /**
     * Run `fn` with this isolated app context bound as the ambient app context
     * so process-wide helpers (`getAppContext()`, `getDb()`, etc.) resolve to this app.
     * @template T
     * @param {() => T} fn
     * @returns {T}
     */
    run(fn) {
      return appContextStorage.run(container, fn);
    },
    /**
     * Express middleware bound to this isolated app context container.
     * @type {import('express').RequestHandler}
     */
    attachDbMiddleware(req, res, next) {
      const ctx = state;
      if (ctx.db != null) {
        req.db = ctx.db;
      }
      if (ctx.queue != null) {
        req.queue = ctx.queue;
      }
      if (ctx.events != null) {
        req.events = ctx.events;
      }
      if (ctx.mailer != null) {
        req.mailer = ctx.mailer;
      }
      if (ctx.cache != null) {
        req.cache = ctx.cache;
      }
      req.breakers = ctx.breakers || circuitBreakerRegistry;
      req.breaker = (name, opts) => (ctx.breakers || circuitBreakerRegistry).getBreaker(name, opts);
      req.retry = retry;
      if (ctx.serviceRegistry != null) {
        req.service = (name, input, opts) =>
          ctx.serviceRegistry.call(name, input, req.context || {
            req,
            res,
            db: ctx.db,
            queue: ctx.queue,
            events: ctx.events,
            mailer: ctx.mailer,
            cache: ctx.cache,
            breakers: req.breakers,
            breaker: req.breaker,
            retry,
          }, opts);
      }
      return appContextStorage.run(container, () => next());
    },
  };

  return container;
}

const defaultAppContext = createAppContext();

function getActiveContainer() {
  return appContextStorage.getStore() || defaultAppContext;
}

/**
 * Run a callback with a specific isolated app context container active in AsyncLocalStorage.
 * @template T
 * @param {ReturnType<typeof createAppContext>} appCtx
 * @param {() => T} fn
 * @returns {T}
 */
function runWithAppContext(appCtx, fn) {
  if (!appCtx || typeof appCtx.getAppContext !== 'function') {
    throw new Error('[runWithAppContext] Expected an app context created by createAppContext()');
  }
  return appContextStorage.run(appCtx, fn);
}

/**
 * Merge into the active app context (defaults to process-wide context).
 */
function setAppContext(partial) {
  return getActiveContainer().setAppContext(partial);
}

function getAppContext() {
  return getActiveContainer().getAppContext();
}

function getDb() {
  return getActiveContainer().getDb();
}

function hasDb() {
  return getActiveContainer().hasDb();
}

function getShutdownManager() {
  return getActiveContainer().getShutdownManager();
}

function hasShutdownManager() {
  return getActiveContainer().hasShutdownManager();
}

function getServiceRegistry() {
  return getActiveContainer().getServiceRegistry();
}

function hasServiceRegistry() {
  return getActiveContainer().hasServiceRegistry();
}

function getEvents() {
  return getActiveContainer().getEvents();
}

function hasEvents() {
  return getActiveContainer().hasEvents();
}

function resetAppContext() {
  return getActiveContainer().resetAppContext();
}

function getQueue() {
  return getActiveContainer().getQueue();
}

function hasQueue() {
  return getActiveContainer().hasQueue();
}

function getMailer() {
  return getActiveContainer().getMailer();
}

function hasMailer() {
  return getActiveContainer().hasMailer();
}

function getCache() {
  return getActiveContainer().getCache();
}

function hasCache() {
  return getActiveContainer().hasCache();
}

/**
 * Express middleware: sets `req.db`, `req.queue`, `req.service`, `req.events`, `req.mailer`, and `req.cache` from active app context.
 * @type {import('express').RequestHandler}
 */
function attachDbMiddleware(req, res, next) {
  return getActiveContainer().attachDbMiddleware(req, res, next);
}

module.exports = {
  createAppContext,
  runWithAppContext,
  appContextStorage,
  setAppContext,
  getAppContext,
  getDb,
  hasDb,
  getQueue,
  hasQueue,
  getShutdownManager,
  hasShutdownManager,
  getServiceRegistry,
  hasServiceRegistry,
  getEvents,
  hasEvents,
  getMailer,
  hasMailer,
  getCache,
  hasCache,
  resetAppContext,
  attachDbMiddleware,
};
