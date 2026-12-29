/**
 * ShutdownManager
 * Framework-independent lifecycle coordinator for graceful shutdown, forced connection termination,
 * application shutdown hooks, and plugin cleanup disposers.
 * @module core/shutdown/shutdown-manager
 */

const { parseDurationMs } = require('../utils/time');

/**
 * Safely races a target promise against a timeout.
 * - Guarantees the timeout timer is always cleared in finally.
 * - Attaches a rejection sink (.catch(() => {})) to the target promise to prevent
 *   unhandled rejections if it rejects after timeout expiration.
 *
 * @param {Promise<any>|any} promise
 * @param {number} timeoutMs
 * @param {Function} [onTimeout]
 * @returns {Promise<any>}
 */
async function raceWithTimeout(promise, timeoutMs, onTimeout) {
  let timer = null;
  const target = Promise.resolve(promise);
  if (typeof target.catch === 'function') {
    target.catch(() => {});
  }

  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (typeof onTimeout === 'function') {
        try { onTimeout(); } catch (_) {}
      }
      resolve();
    }, timeoutMs);
    if (typeof timer?.unref === 'function') timer.unref();
  });

  try {
    return await Promise.race([target, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class ShutdownManager {
  /**
   * @param {Object} [options]
   * @param {boolean} [options.enabled=true] - Enable shutdown management
   * @param {'graceful'|'force'} [options.mode='graceful'] - Shutdown mode ('graceful' or 'force')
   * @param {number} [options.timeout=10000] - Graceful timeout in milliseconds before forcing close
   * @param {string[]} [options.signals=['SIGINT', 'SIGTERM']] - Process signals to listen for
   * @param {Object|null} [options.logger=console] - Logger instance (or null to disable logs)
   * @param {boolean} [options.exitOnSignal=true] - Whether to call process.exit when triggered by a process signal
   */
  constructor(options = {}) {
    this.options = {
      enabled: options.enabled !== false,
      mode: options.mode === 'force' ? 'force' : 'graceful',
      timeout: options.timeout !== undefined ? parseDurationMs(options.timeout, 10_000) : 10_000,
      signals: Array.isArray(options.signals) ? options.signals : ['SIGINT', 'SIGTERM'],
      logger: options.logger === null ? null : (options.logger || console),
      exitOnSignal: options.exitOnSignal !== false,
      parallel: Boolean(options.parallel),
      parallelDisposers: options.parallelDisposers !== undefined ? Boolean(options.parallelDisposers) : Boolean(options.parallel),
      parallelHooks: options.parallelHooks !== undefined ? Boolean(options.parallelHooks) : Boolean(options.parallel),
    };

    this.isShuttingDown = false;
    this.isClosed = false;

    /** @type {Array<Function>} */
    this._hooks = [];

    /** @type {Array<{ name: string, fn: Function, phase: 'pre-drain'|'post-drain' }>} */
    this._disposers = [];

    /** @type {Array<{ close: () => Promise<void>, forceClose?: () => void, closeIdleConnections?: () => void }>} */
    this._adapters = [];

    /** @type {Promise<void>|null} */
    this._shutdownPromise = null;

    /** @type {Map<string, Function>} */
    this._signalListeners = new Map();
  }

  get parallel() {
    return this.options.parallel;
  }

  set parallel(value) {
    const enabled = Boolean(value);
    this.options.parallel = enabled;
    this.options.parallelDisposers = enabled;
    this.options.parallelHooks = enabled;
  }

  get mode() {
    return this.options.mode;
  }

  set mode(value) {
    this.options.mode = value === 'force' ? 'force' : 'graceful';
  }

  get timeout() {
    return this.options.timeout;
  }

  set timeout(value) {
    if (value !== undefined && value !== null) {
      this.options.timeout = parseDurationMs(value, this.options.timeout);
    }
  }

  /**
   * Safe logger helper
   * @param {'info'|'warn'|'error'|'debug'} level
   * @param {string} message
   * @param {unknown} [extra]
   */
  _log(level, message, extra) {
    const logger = this.options.logger;
    if (!logger) return;

    const formatted = `[webspresso] ${message}`;
    if (typeof logger[level] === 'function') {
      if (extra !== undefined) {
        logger[level](formatted, extra);
      } else {
        logger[level](formatted);
      }
    } else if (typeof logger.log === 'function') {
      if (extra !== undefined) {
        logger.log(formatted, extra);
      } else {
        logger.log(formatted);
      }
    }
  }

  /**
   * Register an application shutdown hook
   * @param {Function} fn - Sync or async callback
   * @returns {this}
   */
  onShutdown(fn) {
    if (typeof fn === 'function') {
      this._hooks.push(fn);
    }
    return this;
  }

  /**
   * Register a shutdown hook (alias for onShutdown)
   * @param {Function} fn
   * @returns {this}
   */
  register(fn) {
    return this.onShutdown(fn);
  }

  /**
   * Register a plugin disposer / cleanup function.
   *
   * Supported call signatures:
   * - `registerDisposer(name, fn, { phase?: 'pre-drain' | 'post-drain' })`
   * - `registerDisposer(fn, { name?: string, phase?: 'pre-drain' | 'post-drain' })`
   *
   * @param {string|Function} nameOrFn - Plugin name or disposer function
   * @param {Function|{ name?: string, phase?: 'pre-drain'|'post-drain' }} [maybeFnOrOptions]
   * @param {{ phase?: 'pre-drain'|'post-drain' }} [maybeOptions]
   * @returns {() => boolean} Unregister handle function
   */
  registerDisposer(nameOrFn, maybeFnOrOptions, maybeOptions) {
    let name = 'plugin';
    let fn = null;
    let options = {};

    if (typeof nameOrFn === 'string' && typeof maybeFnOrOptions === 'function') {
      name = nameOrFn;
      fn = maybeFnOrOptions;
      if (maybeOptions && typeof maybeOptions === 'object') {
        options = maybeOptions;
      }
    } else if (typeof nameOrFn === 'function') {
      fn = nameOrFn;
      if (maybeFnOrOptions && typeof maybeFnOrOptions === 'object') {
        options = maybeFnOrOptions;
        if (typeof options.name === 'string' && options.name) {
          name = options.name;
        }
      }
    }

    if (typeof fn !== 'function') {
      return () => false;
    }

    const phase = options.phase === 'pre-drain' ? 'pre-drain' : 'post-drain';
    const entry = { name, fn, phase };
    this._disposers.push(entry);

    return () => this.unregisterDisposer(entry);
  }

  /**
   * Unregister a previously registered disposer by name, disposer function, or internal token.
   * @param {string|Function|Object} nameOrFnOrToken
   * @returns {boolean} True if at least one disposer was removed
   */
  unregisterDisposer(nameOrFnOrToken) {
    if (!nameOrFnOrToken || this._disposers.length === 0) {
      return false;
    }

    const before = this._disposers.length;
    if (typeof nameOrFnOrToken === 'string') {
      this._disposers = this._disposers.filter((d) => d.name !== nameOrFnOrToken);
    } else if (typeof nameOrFnOrToken === 'function') {
      this._disposers = this._disposers.filter((d) => d.fn !== nameOrFnOrToken);
    } else if (typeof nameOrFnOrToken === 'object') {
      this._disposers = this._disposers.filter((d) => d !== nameOrFnOrToken);
    }

    return this._disposers.length < before;
  }

  /**
   * Register a server adapter (e.g. NodeHttpAdapter)
   * @param {{ close: () => Promise<void>, forceClose?: () => void, closeIdleConnections?: () => void }} adapter
   * @returns {this}
   */
  registerAdapter(adapter) {
    if (adapter && typeof adapter.close === 'function') {
      this._adapters.push(adapter);
    }
    return this;
  }

  /**
   * Attach signal listeners (SIGINT, SIGTERM) to the Node.js process
   * @returns {this}
   */
  enableShutdownHooks() {
    if (!this.options.enabled || typeof process === 'undefined' || typeof process.on !== 'function') {
      return this;
    }

    for (const signal of this.options.signals) {
      if (!this._signalListeners.has(signal)) {
        const listener = async () => {
          this._log('info', `${signal} received`);
          try {
            await this.close(signal);
            if (this.options.exitOnSignal) {
              process.exit(0);
            }
          } catch (err) {
            this._log('error', `Shutdown failed following ${signal}:`, err);
            if (this.options.exitOnSignal) {
              process.exit(1);
            }
          }
        };

        this._signalListeners.set(signal, listener);
        process.on(signal, listener);
      }
    }

    return this;
  }

  /**
   * Detach signal listeners from process
   * @returns {this}
   */
  disableShutdownHooks() {
    if (typeof process === 'undefined' || typeof process.removeListener !== 'function') {
      return this;
    }

    for (const [signal, listener] of this._signalListeners.entries()) {
      process.removeListener(signal, listener);
    }
    this._signalListeners.clear();
    return this;
  }

  /**
   * Execute a list of disposers in reverse registration order, respecting serial/parallel mode and deadline.
   * Executes synchronously when all disposers are synchronous (no unnecessary microtask yield).
   * @private
   */
  _runDisposers(disposers, { isForce, deadline, getRemainingTime, phaseLabel }) {
    if (!disposers || disposers.length === 0) return;

    this._log('info', `Disposing ${disposers.length} ${phaseLabel} plugins`);
    const reverseDisposers = disposers.slice().reverse();

    if (this.options.parallel || this.options.parallelDisposers) {
      const remainingMs = getRemainingTime();
      const disposerTimeout = remainingMs > 0 ? remainingMs : (isForce ? 50 : 1000);

      return Promise.allSettled(
        reverseDisposers.map(async ({ name, fn }) => {
          try {
            const res = fn();
            if (res && typeof res.then === 'function') {
              await raceWithTimeout(res, disposerTimeout, () => {
                this._log('warn', `Plugin disposer "${name}" timed out after ${disposerTimeout}ms`);
              });
            }
          } catch (err) {
            this._log('error', `Error in plugin disposer "${name}":`, err);
          }
        })
      ).then(() => {});
    }

    const runFrom = (startIndex, pendingPromise, pendingTimeout, pendingName) => {
      return (async () => {
        if (pendingPromise) {
          try {
            await raceWithTimeout(pendingPromise, pendingTimeout, () => {
              this._log('warn', `Plugin disposer "${pendingName}" timed out after ${pendingTimeout}ms`);
            });
          } catch (err) {
            this._log('error', `Error in plugin disposer "${pendingName}":`, err);
          }
        }
        for (let j = startIndex; j < reverseDisposers.length; j++) {
          const { name, fn } = reverseDisposers[j];
          const remainingDisposers = reverseDisposers.length - j;
          const remainingMs = getRemainingTime();
          const timeoutMs = (isForce || (deadline > 0 && remainingMs <= 0))
            ? 50
            : Math.min(remainingMs, Math.max(100, Math.floor(remainingMs / Math.max(1, remainingDisposers))));
          try {
            const res = fn();
            if (res && typeof res.then === 'function') {
              await raceWithTimeout(res, timeoutMs, () => {
                this._log('warn', `Plugin disposer "${name}" timed out after ${timeoutMs}ms`);
              });
            }
          } catch (err) {
            this._log('error', `Error in plugin disposer "${name}":`, err);
          }
        }
      })();
    };

    for (let i = 0; i < reverseDisposers.length; i++) {
      const { name, fn } = reverseDisposers[i];
      const remainingDisposers = reverseDisposers.length - i;
      const remainingMs = getRemainingTime();
      const timeoutMs = (isForce || (deadline > 0 && remainingMs <= 0))
        ? 50
        : Math.min(remainingMs, Math.max(100, Math.floor(remainingMs / Math.max(1, remainingDisposers))));

      try {
        const res = fn();
        if (res && typeof res.then === 'function') {
          return runFrom(i + 1, res, timeoutMs, name);
        }
      } catch (err) {
        this._log('error', `Error in plugin disposer "${name}":`, err);
      }
    }
  }

  /**
   * Execute the 3-phase shutdown lifecycle pipeline:
   * - Phase 1: Stop accepting new connections (server.close() + closeIdleConnections()) and run 'pre-drain' disposers
   * - Phase 2: Drain active requests (respecting timeout / force mode)
   * - Phase 3: Run 'post-drain' disposers in reverse registration order, then application shutdown hooks
   *
   * Idempotent: safe to call multiple times concurrently or sequentially.
   * Note: manual calls to `close()` never call `process.exit()`.
   * @param {string} [reason='manual']
   * @returns {Promise<void>}
   */
  async close(reason = 'manual') {
    if (this.isClosed) {
      return;
    }

    if (this._shutdownPromise) {
      return this._shutdownPromise;
    }

    this._shutdownPromise = (async () => {
      this.isShuttingDown = true;
      const isForce = this.options.mode === 'force';
      const modeLabel = isForce ? 'force' : 'graceful';

      this._log('info', `Starting ${modeLabel} shutdown (reason: ${reason})`);

      const totalTimeout = isForce ? 0 : Math.max(0, this.options.timeout);
      const startTime = Date.now();
      const deadline = totalTimeout > 0 ? startTime + totalTimeout : 0;

      const getRemainingTime = () => {
        if (deadline === 0) return 0;
        return Math.max(0, deadline - Date.now());
      };

      const preDrainDisposers = this._disposers.filter((d) => d.phase === 'pre-drain');
      const postDrainDisposers = this._disposers.filter((d) => d.phase !== 'pre-drain');

      // =========================================================================
      // Phase 1: Stop accepting new connections & run 'pre-drain' disposers
      // =========================================================================
      /** @type {Promise<void>|null} */
      let allClosePromise = null;

      if (this._adapters.length > 0) {
        this._log('info', 'Closing HTTP server');

        if (isForce) {
          for (const adapter of this._adapters) {
            try {
              if (typeof adapter.forceClose === 'function') {
                adapter.forceClose();
              }
            } catch (err) {
              this._log('error', 'Error force closing adapter:', err);
            }
          }
          const closePromises = this._adapters.map(async (adapter) => {
            try {
              if (typeof adapter.close === 'function') {
                const closeRes = adapter.close();
                if (closeRes && typeof closeRes.then === 'function') {
                  await raceWithTimeout(closeRes, 25);
                }
              }
            } catch (err) {
              this._log('error', 'Error closing adapter:', err);
            }
          });
          allClosePromise = Promise.all(closePromises).then(() => {});
          allClosePromise.catch(() => {});
        } else {
          // Stop accepting new connections immediately and close idle keep-alive sockets
          for (const adapter of this._adapters) {
            try {
              if (typeof adapter.closeIdleConnections === 'function') {
                adapter.closeIdleConnections();
              }
            } catch (_) {}
          }

          const closePromises = this._adapters.map(async (adapter) => {
            try {
              if (typeof adapter.close === 'function') {
                await adapter.close();
              }
            } catch (err) {
              this._log('error', 'Error closing server adapter:', err);
            }
          });
          allClosePromise = Promise.all(closePromises).then(() => {});
          allClosePromise.catch(() => {});
        }
      }

      // Run 'pre-drain' disposers (e.g. close SSE/WS streams, stop queue polling) before awaiting drain
      if (preDrainDisposers.length > 0) {
        const preRes = this._runDisposers(preDrainDisposers, {
          isForce,
          deadline,
          getRemainingTime,
          phaseLabel: 'pre-drain',
        });
        if (preRes && typeof preRes.then === 'function') {
          await preRes;
        }
      }

      // Re-sweep idle keep-alive connections that may have become idle after 'pre-drain' disposers ended streams
      if (!isForce && preDrainDisposers.length > 0 && this._adapters.length > 0) {
        for (const adapter of this._adapters) {
          try {
            if (typeof adapter.closeIdleConnections === 'function') {
              adapter.closeIdleConnections();
            }
          } catch (_) {}
        }
      }

      // =========================================================================
      // Phase 2: Drain active requests (respecting timeout / force mode)
      // =========================================================================
      if (allClosePromise) {
        if (isForce) {
          await allClosePromise;
        } else if (deadline > 0) {
          const adapterTimeout = getRemainingTime();
          if (adapterTimeout <= 0) {
            this._log('warn', 'Graceful shutdown deadline expired before drain; force closing active connections');
            for (const adapter of this._adapters) {
              try {
                if (typeof adapter.forceClose === 'function') {
                  adapter.forceClose();
                }
              } catch (err) {
                this._log('error', 'Error force closing connections:', err);
              }
            }
          } else {
            let timer = null;
            const timeoutPromise = new Promise((resolve) => {
              timer = setTimeout(() => {
                this._log('warn', `Graceful shutdown timed out with ${adapterTimeout}ms remaining budget`);
                this._log('info', 'Force closing active connections');
                for (const adapter of this._adapters) {
                  try {
                    if (typeof adapter.forceClose === 'function') {
                      adapter.forceClose();
                    }
                  } catch (err) {
                    this._log('error', 'Error force closing connections after timeout:', err);
                  }
                }
                resolve();
              }, adapterTimeout);

              if (typeof timer.unref === 'function') {
                timer.unref();
              }
            });

            try {
              await Promise.race([allClosePromise, timeoutPromise]);
            } finally {
              if (timer) {
                clearTimeout(timer);
                timer = null;
              }
            }
          }
        } else {
          await allClosePromise;
        }
      }

      // =========================================================================
      // Phase 3: Run 'post-drain' disposers (reverse order) & shutdown hooks
      // =========================================================================
      if (postDrainDisposers.length > 0) {
        const postRes = this._runDisposers(postDrainDisposers, {
          isForce,
          deadline,
          getRemainingTime,
          phaseLabel: 'post-drain',
        });
        if (postRes && typeof postRes.then === 'function') {
          await postRes;
        }
      }

      // Run application shutdown hooks (app.onShutdown)
      if (this._hooks.length > 0) {
        this._log('info', `Running ${this._hooks.length} shutdown hooks`);

        if (this.options.parallel || this.options.parallelHooks) {
          const remainingMs = getRemainingTime();
          const hookTimeout = remainingMs > 0 ? remainingMs : (isForce ? 50 : 1000);

          await Promise.allSettled(
            this._hooks.map(async (hook) => {
              try {
                const res = hook();
                if (res && typeof res.then === 'function') {
                  await raceWithTimeout(res, hookTimeout, () => {
                    this._log('warn', `Shutdown hook timed out after ${hookTimeout}ms`);
                  });
                }
              } catch (err) {
                this._log('error', 'Error in shutdown hook:', err);
              }
            })
          );
        } else {
          for (let i = 0; i < this._hooks.length; i++) {
            const hook = this._hooks[i];
            const remainingHooks = this._hooks.length - i;
            const remainingMs = getRemainingTime();

            if (isForce || (deadline > 0 && remainingMs <= 0)) {
              try {
                const res = hook();
                if (res && typeof res.then === 'function') {
                  await raceWithTimeout(res, 50);
                }
              } catch (err) {
                this._log('error', 'Error in shutdown hook:', err);
              }
              continue;
            }

            const perHookTimeout = Math.min(
              remainingMs,
              Math.max(100, Math.floor(remainingMs / Math.max(1, remainingHooks)))
            );

            try {
              const res = hook();
              if (res && typeof res.then === 'function') {
                await raceWithTimeout(res, perHookTimeout, () => {
                  this._log('warn', `Shutdown hook timed out after ${perHookTimeout}ms`);
                });
              }
            } catch (err) {
              this._log('error', 'Error in shutdown hook:', err);
            }
          }
        }
      }

      // Detach signal hooks from process
      this.disableShutdownHooks();

      this.isClosed = true;
      this._log('info', 'Shutdown completed');
    })();

    return this._shutdownPromise;
  }
}

module.exports = {
  ShutdownManager,
};
