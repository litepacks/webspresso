/**
 * Webspresso Plugin Manager
 * Handles plugin registration, lifecycle, dependencies, and inter-plugin communication
 */

/**
 * Simple semver comparison utilities
 * (Lightweight alternative to full semver package)
 */
const { globToRegExp } = require('../utils/regex');

let scriptInjectorGetter = null;
function getCachedScriptInjector() {
  if (!scriptInjectorGetter) {
    try {
      scriptInjectorGetter = require('../../src/helpers').getScriptInjector;
    } catch (_) {
      scriptInjectorGetter = () => null;
    }
  }
  return scriptInjectorGetter ? scriptInjectorGetter() : null;
}

const semverCache = new Map();

const semver = {
  /**
   * Parse version string to components
   */
  parse(version) {
    if (typeof version !== 'string' || !version) return null;
    const trimmed = version.trim();
    const cached = semverCache.get(trimmed);
    if (cached !== undefined) return cached;
    const match = trimmed.match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/);
    if (!match) {
      if (semverCache.size < 200) semverCache.set(trimmed, null);
      return null;
    }
    const parsed = {
      major: parseInt(match[1], 10),
      minor: parseInt(match[2], 10),
      patch: parseInt(match[3], 10),
      prerelease: match[4] || null
    };
    if (semverCache.size < 200) semverCache.set(trimmed, parsed);
    return parsed;
  },

  /**
   * Compare two versions
   * Returns: -1 if a < b, 0 if a == b, 1 if a > b
   */
  compare(a, b) {
    const va = this.parse(a);
    const vb = this.parse(b);
    if (!va || !vb) return 0;

    if (va.major !== vb.major) return va.major > vb.major ? 1 : -1;
    if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1;
    if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1;
    return 0;
  },

  /**
   * Check if version satisfies a range
   * Supports: ^1.0.0, ~1.0.0, >=1.0.0, >1.0.0, <=1.0.0, <1.0.0, 1.0.0, *
   * Fails safely (returns false) on malformed/invalid ranges instead of crashing or false-positive.
   */
  satisfies(version, range) {
    if (range === undefined || range === null || range === '' || range === '*') return true;
    if (typeof range !== 'string') return false;

    const trimmedRange = range.trim();
    if (!trimmedRange || trimmedRange === '*') return true;

    const v = this.parse(version);
    if (!v) return false;

    // Handle caret (^) - compatible with major version
    if (trimmedRange.startsWith('^')) {
      const target = trimmedRange.slice(1).trim();
      const r = this.parse(target);
      if (!r) return false;
      if (v.major !== r.major) return false;
      if (v.major === 0) {
        // For 0.x.x, minor must match
        if (v.minor !== r.minor) return false;
        return v.patch >= r.patch;
      }
      return this.compare(version, target) >= 0;
    }

    // Handle tilde (~) - compatible with minor version
    if (trimmedRange.startsWith('~')) {
      const target = trimmedRange.slice(1).trim();
      const r = this.parse(target);
      if (!r) return false;
      return v.major === r.major && v.minor === r.minor && v.patch >= r.patch;
    }

    // Handle >=
    if (trimmedRange.startsWith('>=')) {
      const target = trimmedRange.slice(2).trim();
      if (!this.parse(target)) return false;
      return this.compare(version, target) >= 0;
    }

    // Handle >
    if (trimmedRange.startsWith('>')) {
      const target = trimmedRange.slice(1).trim();
      if (!this.parse(target)) return false;
      return this.compare(version, target) > 0;
    }

    // Handle <=
    if (trimmedRange.startsWith('<=')) {
      const target = trimmedRange.slice(2).trim();
      if (!this.parse(target)) return false;
      return this.compare(version, target) <= 0;
    }

    // Handle <
    if (trimmedRange.startsWith('<')) {
      const target = trimmedRange.slice(1).trim();
      if (!this.parse(target)) return false;
      return this.compare(version, target) < 0;
    }

    // Exact match
    if (!this.parse(trimmedRange)) return false;
    return this.compare(version, trimmedRange) === 0;
  }
};

const patternRegexCache = new Map();

/**
 * Simple glob/minimatch pattern matching
 */
function matchPattern(path, pattern) {
  if (pattern === '*' || pattern === '**') return true;
  
  let regex = patternRegexCache.get(pattern);
  if (!regex) {
    regex = globToRegExp(pattern, { separator: '/' });
    if (patternRegexCache.size < 500) {
      patternRegexCache.set(pattern, regex);
    }
  }
  return regex.test(path);
}

/**
 * Plugin Manager Class
 */
class PluginManager {
  constructor() {
    this.plugins = new Map();           // name -> plugin instance
    this.pluginAPIs = new Map();        // name -> exposed API
    this.registeredHelpers = new Map(); // name -> helper function
    this.registeredFilters = new Map(); // name -> filter function
    this.requestHelpers = [];           // Array<Function (req) => Record<string, any>>
    this.routes = [];                   // Collected route metadata
    this.customRoutes = [];             // Routes added by plugins
    this.cspDirectives = new Map();     // directive -> Set of sources (from plugins)
    this.clientControllers = new Map(); // name -> { name, filePath, pluginName }
    this.clientServices = new Map();    // name -> { name, filePath, pluginName }
    this.registeredFragments = new Map(); // name -> { name, def, pluginName }
    this.disposers = [];                // Array<{ name: string, fn: Function, options?: Object, unregisterFromShutdown?: Function|null, _deferred?: boolean }>
    this._deferredShutdownPlugins = new Set(); // Plugin names currently in setup/register whose shutdown registration is deferred
    this._cachedHelpers = null;         // Cached helpers object
    this.pendingAsyncOperations = [];   // Track background promises
    this.app = null;
    this.nunjucksEnv = null;
    this.shutdownManager = null;
  }

  /**
   * Bind API methods to instance and extract prototype properties (classes)
   * @private
   */
  _extractAndBindAPI(api, pluginName) {
    if (!api || typeof api !== 'object') return api;
    const bound = {};
    const proto = Object.getPrototypeOf(api);
    const keys = new Set([
      ...Object.keys(api),
      ...Object.getOwnPropertyNames(api),
      ...(proto && proto !== Object.prototype ? Object.getOwnPropertyNames(proto) : [])
    ]);

    for (const key of keys) {
      if (key === 'constructor') continue;
      const desc = Object.getOwnPropertyDescriptor(api, key) || (proto ? Object.getOwnPropertyDescriptor(proto, key) : null);
      if (desc && (desc.get || desc.set)) {
        Object.defineProperty(bound, key, {
          get: desc.get ? desc.get.bind(api) : undefined,
          set: desc.set ? desc.set.bind(api) : undefined,
          enumerable: true,
          configurable: true,
        });
      } else {
        const val = api[key];
        bound[key] = typeof val === 'function' ? val.bind(api) : val;
      }
    }
    return bound;
  }

  /**
   * Attach a disposer entry to ShutdownManager (if configured) and retain its unregister handle.
   * @private
   */
  _attachDisposerToShutdown(entry) {
    if (!entry || entry.unregisterFromShutdown) return;
    entry._deferred = false;
    if (this.shutdownManager && typeof this.shutdownManager.registerDisposer === 'function') {
      const handle = entry.options !== undefined
        ? this.shutdownManager.registerDisposer(entry.name, entry.fn, entry.options)
        : this.shutdownManager.registerDisposer(entry.name, entry.fn);
      if (typeof handle === 'function') {
        entry.unregisterFromShutdown = handle;
      }
    }
  }

  /**
   * Detach a disposer entry from ShutdownManager using its unregister handle or unregisterDisposer().
   * @private
   */
  _detachDisposerFromShutdown(entry) {
    if (!entry) return;
    if (typeof entry.unregisterFromShutdown === 'function') {
      try {
        entry.unregisterFromShutdown();
      } catch (_) {}
      entry.unregisterFromShutdown = null;
    } else if (!entry._deferred && this.shutdownManager && typeof this.shutdownManager.unregisterDisposer === 'function') {
      try {
        this.shutdownManager.unregisterDisposer(entry.fn);
      } catch (_) {}
    }
  }

  /**
   * Flush all deferred disposers for a successfully registered plugin into ShutdownManager.
   * @private
   */
  _flushDeferredDisposers(pluginName) {
    this._deferredShutdownPlugins.delete(pluginName);
    for (const entry of this.disposers) {
      if (entry.name === pluginName && entry._deferred) {
        this._attachDisposerToShutdown(entry);
      }
    }
  }

  /**
   * Register a plugin disposer
   * @param {string} name
   * @param {Function} fn
   * @param {Object} [options]
   */
  registerDisposer(name, fn, options) {
    if (typeof fn === 'function') {
      const pluginName = name || 'plugin';
      const entry = {
        name: pluginName,
        fn,
        options,
        unregisterFromShutdown: null,
        _deferred: this._deferredShutdownPlugins.has(pluginName),
      };
      this.disposers.push(entry);
      if (!entry._deferred) {
        this._attachDisposerToShutdown(entry);
      }
    }
  }

  /**
   * Create a rollback tracker to capture partial registrations during plugin setup/register.
   * @private
   */
  _createRollbackTracker(context) {
    const middlewaresRef =
      context && context.middlewares && typeof context.middlewares === 'object'
        ? context.middlewares
        : null;
    return {
      helpers: new Map(),
      filters: new Map(),
      requestHelpers: [],
      customRoutes: [],
      clientControllers: new Map(),
      clientServices: new Map(),
      fragments: new Map(),
      cspAdded: [],
      middlewaresRef,
      middlewaresSnapshot: middlewaresRef ? new Map(Object.entries(middlewaresRef)) : null,
    };
  }

  /**
   * Revert all partial registrations recorded in a rollback tracker.
   * @private
   */
  _revertTracker(tracker) {
    if (!tracker) return;

    if (tracker.helpers.size > 0) {
      for (const [key, { hadPrev, prevValue }] of tracker.helpers) {
        if (hadPrev) {
          this.registeredHelpers.set(key, prevValue);
        } else {
          this.registeredHelpers.delete(key);
        }
      }
      this._cachedHelpers = null;
    }

    if (tracker.filters.size > 0) {
      for (const [key, { hadPrev, prevValue }] of tracker.filters) {
        if (hadPrev) {
          this.registeredFilters.set(key, prevValue);
          if (this.nunjucksEnv && typeof this.nunjucksEnv.addFilter === 'function') {
            this.nunjucksEnv.addFilter(key, prevValue);
          }
        } else {
          this.registeredFilters.delete(key);
        }
      }
    }

    if (tracker.requestHelpers.length > 0) {
      const addedSet = new Set(tracker.requestHelpers);
      this.requestHelpers = this.requestHelpers.filter((fn) => !addedSet.has(fn));
    }

    if (tracker.customRoutes.length > 0) {
      const addedRoutes = new Set(tracker.customRoutes);
      this.customRoutes = this.customRoutes.filter((r) => !addedRoutes.has(r));
    }

    for (const [key, { hadPrev, prevValue }] of tracker.clientControllers) {
      if (hadPrev) {
        this.clientControllers.set(key, prevValue);
      } else {
        this.clientControllers.delete(key);
      }
    }

    for (const [key, { hadPrev, prevValue }] of tracker.clientServices) {
      if (hadPrev) {
        this.clientServices.set(key, prevValue);
      } else {
        this.clientServices.delete(key);
      }
    }

    for (const [key, { hadPrev, prevValue }] of tracker.fragments) {
      if (hadPrev) {
        this.registeredFragments.set(key, prevValue);
      } else {
        this.registeredFragments.delete(key);
      }
    }

    if (tracker.cspAdded.length > 0) {
      for (const [directive, source] of tracker.cspAdded) {
        const set = this.cspDirectives.get(directive);
        if (set) {
          set.delete(source);
          if (set.size === 0) {
            this.cspDirectives.delete(directive);
          }
        }
      }
    }

    if (tracker.middlewaresRef && tracker.middlewaresSnapshot) {
      for (const key of Object.keys(tracker.middlewaresRef)) {
        if (!tracker.middlewaresSnapshot.has(key)) {
          delete tracker.middlewaresRef[key];
        } else if (tracker.middlewaresRef[key] !== tracker.middlewaresSnapshot.get(key)) {
          tracker.middlewaresRef[key] = tracker.middlewaresSnapshot.get(key);
        }
      }
    }
  }

  /**
   * Register plugins with the manager (async version)
   * @param {Array} plugins - Array of plugin definitions or factory functions
   * @param {Object} context - Context object `{ app, nunjucksEnv, options, middlewares?, shutdownManager? }`
   */
  async register(plugins, context) {
    if (!plugins || !Array.isArray(plugins)) return;

    this.app = context.app;
    this.nunjucksEnv = context.nunjucksEnv;
    this.shutdownManager = context.shutdownManager || null;

    // Normalize plugins (handle factory functions)
    const normalizedPlugins = plugins.map(p => {
      if (typeof p === 'function') {
        // Already a factory that was called
        return p;
      }
      return p;
    });

    // Validate and sort by dependencies
    const sorted = this._resolveDependencyOrder(normalizedPlugins);

    // Register each plugin in order
    for (const plugin of sorted) {
      await this._registerPlugin(plugin, context);
    }
  }

  /**
   * Register plugins with the manager (sync version)
   * @param {Array} plugins - Array of plugin definitions or factory functions
   * @param {Object} context - Context object `{ app, nunjucksEnv, options, middlewares?, shutdownManager? }`
   */
  registerSync(plugins, context) {
    if (!plugins || !Array.isArray(plugins)) return;

    this.app = context.app;
    this.nunjucksEnv = context.nunjucksEnv;
    this.shutdownManager = context.shutdownManager || null;

    // Normalize plugins (handle factory functions)
    const normalizedPlugins = plugins.map(p => {
      if (typeof p === 'function') {
        return p;
      }
      return p;
    });

    // Validate and sort by dependencies
    const sorted = this._resolveDependencyOrder(normalizedPlugins);

    // Register each plugin in order (sync)
    for (const plugin of sorted) {
      this._registerPluginSync(plugin, context);
    }
  }

  /**
   * Resolve dependency order using topological sort
   */
  _resolveDependencyOrder(plugins) {
    if (!plugins || plugins.length === 0) return [];

    const graph = new Map();
    const pluginMap = new Map();

    // Build graph
    for (const plugin of plugins) {
      if (!plugin || !plugin.name) {
        console.warn('[plugin-manager] Skipping plugin without name:', plugin);
        continue;
      }
      if (pluginMap.has(plugin.name)) {
        console.warn(`[plugin-manager] Duplicate plugin name "${plugin.name}" - skipping`);
        continue;
      }
      pluginMap.set(plugin.name, plugin);
      const depNames = Array.isArray(plugin.dependencies)
        ? plugin.dependencies
        : Object.keys(plugin.dependencies || {});
      graph.set(plugin.name, new Set(depNames));
    }

    // Topological sort (Kahn's algorithm)
    const sorted = [];
    const sortedNames = new Set();
    const noIncoming = [];

    // Find nodes with no dependencies
    for (const [name, deps] of graph) {
      // Filter to only include dependencies that are in our plugin list
      const relevantDeps = new Set([...deps].filter(d => pluginMap.has(d)));
      graph.set(name, relevantDeps);
      if (relevantDeps.size === 0) {
        noIncoming.push(name);
      }
    }

    while (noIncoming.length > 0) {
      const name = noIncoming.shift();
      sorted.push(pluginMap.get(name));
      sortedNames.add(name);

      // Remove this node from all dependencies
      for (const [n, deps] of graph) {
        if (deps.has(name)) {
          deps.delete(name);
          if (deps.size === 0 && !sortedNames.has(n)) {
            noIncoming.push(n);
          }
        }
      }
    }

    // Check for cycles - warn and exclude circular plugins
    if (sorted.length !== pluginMap.size) {
      const remaining = Array.from(pluginMap.keys()).filter(name => !sortedNames.has(name));
      console.warn(
        `[plugin-manager] Circular dependency detected. Skipping plugins: ${remaining.join(', ')}`
      );
    }

    return sorted;
  }

  /**
   * Register a single plugin (async)
   */
  async _registerPlugin(plugin, context) {
    // Validate dependencies
    this._validateDependencies(plugin);

    const tracker = this._createRollbackTracker(context);
    this._deferredShutdownPlugins.add(plugin.name);

    // Create plugin context
    const ctx = this._createPluginContext(plugin, context, tracker);

    // Store plugin
    this.plugins.set(plugin.name, plugin);

    // Store API if provided
    if (plugin.api) {
      this.pluginAPIs.set(plugin.name, this._extractAndBindAPI(plugin.api, plugin.name));
    }

    // Collect CSP requirements from plugin
    if (plugin.csp) {
      this._collectCspDirectives(plugin.csp, tracker);
    }

    let hasDisposer = false;

    // Call setup hook if provided
    if (typeof plugin.setup === 'function') {
      try {
        const result = await plugin.setup(ctx.app || ctx);
        if (typeof result === 'function') {
          this.registerDisposer(plugin.name, result);
          hasDisposer = true;
        }
      } catch (err) {
        console.warn(`[plugin-manager] Plugin "${plugin.name}" setup() failed:`, err.message);
        await this._rollbackPlugin(plugin.name, plugin, ctx, tracker);
        return;
      }
    }

    // Call register hook
    if (typeof plugin.register === 'function') {
      try {
        const result = await plugin.register(ctx);
        if (typeof result === 'function') {
          this.registerDisposer(plugin.name, result);
          hasDisposer = true;
        }
      } catch (err) {
        console.warn(`[plugin-manager] Plugin "${plugin.name}" register() failed:`, err.message);
        await this._rollbackPlugin(plugin.name, plugin, ctx, tracker);
        return;
      }
    }

    // Support explicit shutdown or dispose methods if not already registered
    if (!hasDisposer) {
      if (typeof plugin.shutdown === 'function') {
        this.registerDisposer(plugin.name, () => plugin.shutdown(ctx.app || ctx));
      } else if (typeof plugin.dispose === 'function') {
        const disposeWrapper = () => plugin.dispose(ctx);
        disposeWrapper._isPluginDispose = true;
        this.registerDisposer(plugin.name, disposeWrapper);
      }
    }

    // Setup and register succeeded: now register deferred disposers with ShutdownManager
    this._flushDeferredDisposers(plugin.name);

    // Apply registered helpers to nunjucks
    this._applyHelpersAndFilters();
  }

  /**
   * Roll back any partially acquired state or disposers for a failed plugin
   * @private
   */
  async _rollbackPlugin(name, plugin, ctx, tracker = null) {
    this._deferredShutdownPlugins.delete(name);
    this.plugins.delete(name);
    this.pluginAPIs.delete(name);
    this._revertTracker(tracker);

    const remainingDisposers = [];
    const rollbackDisposers = [];
    for (const d of this.disposers) {
      if (d.name === name) {
        rollbackDisposers.push(d);
      } else {
        remainingDisposers.push(d);
      }
    }
    this.disposers = remainingDisposers;

    // Detach all rolled-back disposers from ShutdownManager and run them in reverse order
    let ranPluginDispose = false;
    for (let i = rollbackDisposers.length - 1; i >= 0; i--) {
      this._detachDisposerFromShutdown(rollbackDisposers[i]);
      try {
        if (rollbackDisposers[i].fn && rollbackDisposers[i].fn._isPluginDispose) {
          ranPluginDispose = true;
        }
        const res = rollbackDisposers[i].fn();
        if (res && typeof res.then === 'function') {
          await res;
        }
      } catch (cleanupErr) {
        console.warn(`[plugin-manager] Rollback disposer for "${name}" failed:`, cleanupErr?.message);
      }
    }

    if (!ranPluginDispose && plugin && typeof plugin.dispose === 'function') {
      try {
        const res = plugin.dispose(ctx);
        if (res && typeof res.then === 'function') {
          await res;
        }
      } catch (cleanupErr) {
        console.warn(`[plugin-manager] Rollback dispose() for "${name}" failed:`, cleanupErr?.message);
      }
    }
  }

  /**
   * Roll back partially acquired state or disposers for a failed plugin (sync)
   * @private
   */
  _rollbackPluginSync(name, plugin, ctx, tracker = null) {
    this._deferredShutdownPlugins.delete(name);
    this.plugins.delete(name);
    this.pluginAPIs.delete(name);
    this._revertTracker(tracker);

    const remainingDisposers = [];
    const rollbackDisposers = [];
    for (const d of this.disposers) {
      if (d.name === name) {
        rollbackDisposers.push(d);
      } else {
        remainingDisposers.push(d);
      }
    }
    this.disposers = remainingDisposers;

    let ranPluginDispose = false;
    for (let i = rollbackDisposers.length - 1; i >= 0; i--) {
      this._detachDisposerFromShutdown(rollbackDisposers[i]);
      try {
        if (rollbackDisposers[i].fn && rollbackDisposers[i].fn._isPluginDispose) {
          ranPluginDispose = true;
        }
        const res = rollbackDisposers[i].fn();
        if (res && typeof res.then === 'function') {
          res.catch((cleanupErr) => {
            console.warn(`[plugin-manager] Async rollback disposer for "${name}" failed:`, cleanupErr?.message);
          });
        }
      } catch (cleanupErr) {
        console.warn(`[plugin-manager] Rollback disposer for "${name}" failed:`, cleanupErr?.message);
      }
    }

    if (!ranPluginDispose && plugin && typeof plugin.dispose === 'function') {
      try {
        const res = plugin.dispose(ctx);
        if (res && typeof res.then === 'function') {
          res.catch((cleanupErr) => {
            console.warn(`[plugin-manager] Async rollback dispose() for "${name}" failed:`, cleanupErr?.message);
          });
        }
      } catch (cleanupErr) {
        console.warn(`[plugin-manager] Rollback dispose() for "${name}" failed:`, cleanupErr?.message);
      }
    }
  }

  /**
   * Register a single plugin (sync)
   */
  _registerPluginSync(plugin, context) {
    // Validate dependencies
    this._validateDependencies(plugin);

    const tracker = this._createRollbackTracker(context);
    this._deferredShutdownPlugins.add(plugin.name);

    // Create plugin context
    const ctx = this._createPluginContext(plugin, context, tracker);

    // Store plugin
    this.plugins.set(plugin.name, plugin);

    // Store API if provided
    if (plugin.api) {
      this.pluginAPIs.set(plugin.name, this._extractAndBindAPI(plugin.api, plugin.name));
    }

    // Collect CSP requirements from plugin
    if (plugin.csp) {
      this._collectCspDirectives(plugin.csp, tracker);
    }

    let hasDisposer = false;
    const pendingAsync = [];
    let asyncFailed = false;

    // Call setup hook if provided
    if (typeof plugin.setup === 'function') {
      try {
        const result = plugin.setup(ctx.app || ctx);
        if (typeof result === 'function') {
          this.registerDisposer(plugin.name, result);
          hasDisposer = true;
        } else if (result && typeof result.then === 'function') {
          const tracked = result.then(
            (resolved) => {
              if (!asyncFailed && typeof resolved === 'function') {
                this.registerDisposer(plugin.name, resolved);
                hasDisposer = true;
              }
            },
            (err) => {
              asyncFailed = true;
              console.warn(`[plugin-manager] Plugin "${plugin.name}" async setup() failed:`, err?.message || err);
              return this._rollbackPlugin(plugin.name, plugin, ctx, tracker);
            }
          );
          pendingAsync.push(tracked);
          this.pendingAsyncOperations.push(tracked);
        }
      } catch (err) {
        console.warn(`[plugin-manager] Plugin "${plugin.name}" setup() failed:`, err.message);
        this._rollbackPluginSync(plugin.name, plugin, ctx, tracker);
        return;
      }
    }

    // Call register hook (sync - if plugin has async register, it won't block, but promises are safely caught)
    if (typeof plugin.register === 'function') {
      try {
        const result = plugin.register(ctx);
        if (typeof result === 'function') {
          this.registerDisposer(plugin.name, result);
          hasDisposer = true;
        } else if (result && typeof result.then === 'function') {
          const tracked = result.then(
            (resolved) => {
              if (!asyncFailed && typeof resolved === 'function') {
                this.registerDisposer(plugin.name, resolved);
                hasDisposer = true;
              }
            },
            (err) => {
              asyncFailed = true;
              console.warn(`[plugin-manager] Plugin "${plugin.name}" async register() failed:`, err?.message || err);
              return this._rollbackPlugin(plugin.name, plugin, ctx, tracker);
            }
          );
          pendingAsync.push(tracked);
          this.pendingAsyncOperations.push(tracked);
        }
      } catch (err) {
        console.warn(`[plugin-manager] Plugin "${plugin.name}" register() failed:`, err.message);
        this._rollbackPluginSync(plugin.name, plugin, ctx, tracker);
        return;
      }
    }

    // Support explicit shutdown or dispose methods only if neither setup() nor register() returned a disposer
    const registerFallbackDisposer = () => {
      if (!hasDisposer) {
        if (typeof plugin.shutdown === 'function') {
          this.registerDisposer(plugin.name, () => plugin.shutdown(ctx.app || ctx));
        } else if (typeof plugin.dispose === 'function') {
          const disposeWrapper = () => plugin.dispose(ctx);
          disposeWrapper._isPluginDispose = true;
          this.registerDisposer(plugin.name, disposeWrapper);
        }
      }
    };

    if (pendingAsync.length > 0) {
      const finalize = Promise.all(pendingAsync).then(() => {
        if (!asyncFailed && this.plugins.has(plugin.name)) {
          registerFallbackDisposer();
          this._flushDeferredDisposers(plugin.name);
        } else {
          this._deferredShutdownPlugins.delete(plugin.name);
        }
      });
      this.pendingAsyncOperations.push(finalize);
    } else {
      registerFallbackDisposer();
      this._flushDeferredDisposers(plugin.name);
    }

    // Apply registered helpers to nunjucks
    this._applyHelpersAndFilters();
  }

  /**
   * Validate plugin dependencies - logs warning instead of throwing
   */
  _validateDependencies(plugin) {
    if (!plugin.dependencies) return;

    const depEntries = Array.isArray(plugin.dependencies)
      ? plugin.dependencies.map(d => [d, '*'])
      : Object.entries(plugin.dependencies);

    for (const [depName, versionRange] of depEntries) {
      const dep = this.plugins.get(depName);

      if (!dep) {
        console.warn(
          `[plugin-manager] Plugin "${plugin.name}" requires "${depName}" but it's not loaded. ` +
          'Plugin may not work correctly.'
        );
        continue;
      }

      if (dep.version && versionRange !== '*' && !semver.satisfies(dep.version, versionRange)) {
        console.warn(
          `[plugin-manager] Plugin "${plugin.name}" requires "${depName}@${versionRange}" ` +
          `but found v${dep.version}. Plugin may not work correctly.`
        );
      }
    }
  }

  /**
   * Create context object for plugin
   */
  _createPluginContext(plugin, context, tracker = null) {
    const self = this;
    const pluginName = plugin?.name || 'unknown';

    return {
      app: context.app || self.app,
      core: context.core || null,
      http: context.http || null,
      shutdown: context.shutdown || context.shutdownManager || self.shutdownManager || null,
      shutdownManager: context.shutdownManager || context.shutdown || self.shutdownManager || null,
      services: context.services || context.serviceRegistry || null,
      serviceRegistry: context.serviceRegistry || context.services || null,
      events: context.events || null,
      cache: context.cache || null,
      options: plugin?._options || {},
      nunjucksEnv: context.nunjucksEnv || self.nunjucksEnv,
      db: context.options?.db ?? context.db ?? null,
      pagesDir: context.pagesDir || null,
      /** @type {Record<string, unknown>} Named middleware registry (same reference as createApp → mountPages) */
      middlewares: context.middlewares ?? {},

      /**
       * Get another plugin's API
       */
      usePlugin(name) {
        return self.getPluginAPI(name) || null;
      },

      /**
       * Add a template helper (available as fsy.helperName())
       */
      addHelper(name, fn) {
        if (tracker && !tracker.helpers.has(name)) {
          tracker.helpers.set(name, {
            hadPrev: self.registeredHelpers.has(name),
            prevValue: self.registeredHelpers.get(name),
          });
        }
        self.addHelper(name, fn, pluginName);
      },

      /**
       * Add a Nunjucks filter
       */
      addFilter(name, fn) {
        if (tracker && !tracker.filters.has(name)) {
          tracker.filters.set(name, {
            hadPrev: self.registeredFilters.has(name),
            prevValue: self.registeredFilters.get(name),
          });
        }
        self.addFilter(name, fn, pluginName);
      },

      /**
       * Add a request-scoped helper provider (called on each SSR request)
       */
      addRequestHelper(fn) {
        if (tracker && typeof fn === 'function') {
          tracker.requestHelpers.push(fn);
        }
        self.addRequestHelper(fn);
      },

      /**
       * Add a custom route
       */
      addRoute(method, path, ...handlers) {
        const httpMethod = method.toLowerCase();
        if (process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test') {
          console.log(`  ${method.toUpperCase().padEnd(6)} ${path}`);
        }
        if (self.app && typeof self.app[httpMethod] === 'function') {
          self.app[httpMethod](path, ...handlers);
        } else {
          const routeEntry = { method: httpMethod, path, handlers };
          self.customRoutes.push(routeEntry);
          if (tracker) {
            tracker.customRoutes.push(routeEntry);
          }
        }
      },

      /**
       * Get all registered routes (available after onRoutesReady)
       */
      get routes() {
        return self.routes;
      },

      // ============================================
      // Script Injection API
      // ============================================

      /**
       * Register a cleanup / disposer hook for this plugin
       * @param {Function} fn
       * @param {Object} [options]
       */
      onDispose(fn, options) {
        self.registerDisposer(plugin.name, fn, options);
      },

      /**
       * Alias for onDispose
       * @param {Function} fn
       * @param {Object} [options]
       */
      addDisposer(fn, options) {
        self.registerDisposer(plugin.name, fn, options);
      },

      /**
       * Alias for onDispose
       * @param {Function} fn
       * @param {Object} [options]
       */
      onShutdown(fn, options) {
        self.registerDisposer(plugin.name, fn, options);
      },

      /**
       * Inject content into head section
       * @param {string} content - HTML/script content
       * @param {Object} options - { priority: number, id: string }
       */
      injectHead(content, options = {}) {
        getCachedScriptInjector().addHead(content, options);
      },

      /**
       * Inject content into body end section
       * @param {string} content - HTML/script content
       * @param {Object} options - { priority: number, id: string }
       */
      injectBody(content, options = {}) {
        getCachedScriptInjector().addBody(content, options);
      },

      /**
       * Inject CSS styles
       * @param {string} css - CSS content
       * @param {Object} options - { id: string }
       */
      injectStyle(css, options = {}) {
        getCachedScriptInjector().addStyle(css, options);
      },

      /**
       * Register a link for the dev toolbar
       * @param {Object} link - { name, path, icon, description }
       */
      registerDevLink(link) {
        getCachedScriptInjector().registerPlugin(link);
      },

      /**
       * Get the script injector instance for advanced usage
       */
      getScriptInjector() {
        return getCachedScriptInjector();
      },

      /**
       * Register a client controller entry file (`.client.js` / `.client.ts`) for bundler discovery
       * @param {string} name - Controller name used in `data-w-controller="<name>"`
       * @param {string} filePath - Absolute or project-relative path to the client controller module
       */
      registerClientController(name, filePath) {
        const cleanName = typeof name === 'string' ? name.trim() : '';
        if (tracker && cleanName && !tracker.clientControllers.has(cleanName)) {
          tracker.clientControllers.set(cleanName, {
            hadPrev: self.clientControllers.has(cleanName),
            prevValue: self.clientControllers.get(cleanName),
          });
        }
        self.registerClientController(name, filePath, pluginName);
      },

      /**
       * Register a client service module (`defineClientService(...)`) for bundler discovery
       * @param {string} name - Service name used in `ctx.services.get('<name>')`
       * @param {string} filePath - Absolute or project-relative path to the client service module
       */
      registerClientService(name, filePath) {
        const cleanName = typeof name === 'string' ? name.trim() : '';
        if (tracker && cleanName && !tracker.clientServices.has(cleanName)) {
          tracker.clientServices.set(cleanName, {
            hadPrev: self.clientServices.has(cleanName),
            prevValue: self.clientServices.get(cleanName),
          });
        }
        self.registerClientService(name, filePath, pluginName);
      },

      /**
       * Register a reusable SSR fragment (`defineFragment(...)`) usable across pages
       * @param {string} name - Fragment name used in `fsy.fragment('<name>', ...)`
       * @param {Object} fragmentDef - Fragment definition created via `defineFragment(...)`
       */
      registerFragment(name, fragmentDef) {
        const cleanName = typeof name === 'string' ? name.trim() : '';
        if (tracker && cleanName && !tracker.fragments.has(cleanName)) {
          tracker.fragments.set(cleanName, {
            hadPrev: self.registeredFragments.has(cleanName),
            prevValue: self.registeredFragments.get(cleanName),
          });
        }
        self.registerFragment(name, fragmentDef, pluginName);
      }
    };
  }

  /**
   * Apply registered helpers and filters to Nunjucks
   */
  _applyHelpersAndFilters() {
    if (!this.nunjucksEnv) return;

    // Add filters
    for (const [name, fn] of this.registeredFilters) {
      this.nunjucksEnv.addFilter(name, fn);
    }
  }

  /**
   * Collect CSP directives from a plugin
   * @param {Object} csp - CSP directives object { styleSrc: [...], scriptSrc: [...], ... }
   * @param {Object|null} [tracker] - Optional rollback tracker
   */
  _collectCspDirectives(csp, tracker = null) {
    for (const [directive, sources] of Object.entries(csp)) {
      if (!this.cspDirectives.has(directive)) {
        this.cspDirectives.set(directive, new Set());
      }
      const directiveSet = this.cspDirectives.get(directive);
      const sourceArray = Array.isArray(sources) ? sources : [sources];
      for (const source of sourceArray) {
        if (tracker && !directiveSet.has(source)) {
          tracker.cspAdded.push([directive, source]);
        }
        directiveSet.add(source);
      }
    }
  }

  /**
   * Get merged CSP directives from all plugins
   * @returns {Object} CSP directives object to merge with helmet config
   */
  getCspDirectives() {
    const directives = {};
    for (const [directive, sources] of this.cspDirectives) {
      directives[directive] = Array.from(sources);
    }
    return directives;
  }

  /**
   * Get all registered helpers (to be merged with fsy)
   */
  /**
   * Register a template helper (available as fsy.helperName())
   * @param {string} name
   * @param {Function} fn
   * @param {string} [pluginName]
   */
  addHelper(name, fn, pluginName = 'unknown') {
    if (this.registeredHelpers.has(name)) {
      console.warn(`[plugin-manager] Helper "${name}" is already registered (registered by "${pluginName}" overwrites existing helper).`);
    }
    this.registeredHelpers.set(name, fn);
    this._cachedHelpers = null;
  }

  /**
   * Register a Nunjucks filter
   * @param {string} name
   * @param {Function} fn
   * @param {string} [pluginName]
   */
  addFilter(name, fn, pluginName = 'unknown') {
    if (this.registeredFilters.has(name)) {
      console.warn(`[plugin-manager] Filter "${name}" is already registered (registered by "${pluginName}" overwrites existing filter).`);
    }
    this.registeredFilters.set(name, fn);
    if (this.nunjucksEnv && typeof this.nunjucksEnv.addFilter === 'function') {
      this.nunjucksEnv.addFilter(name, fn);
    }
  }

  /**
   * Register a client controller module from a plugin.
   * @param {string} name
   * @param {string} filePath
   * @param {string} [pluginName='unknown']
   */
  registerClientController(name, filePath, pluginName = 'unknown') {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';
    if (!cleanName || !cleanPath) {
      throw new TypeError(`[plugin-manager] registerClientController(name, filePath) requires non-empty strings (plugin "${pluginName}").`);
    }
    const existing = this.clientControllers.get(cleanName);
    if (existing && existing.filePath !== cleanPath) {
      const err = new Error(
        `Client controller name collision: "${cleanName}" is registered by both plugin "${existing.pluginName}" (${existing.filePath}) and "${pluginName}" (${cleanPath}).`
      );
      err.code = 'PLUGIN_CLIENT_CONTROLLER_COLLISION';
      throw err;
    }
    this.clientControllers.set(cleanName, {
      name: cleanName,
      filePath: cleanPath,
      pluginName,
    });
  }

  /**
   * Register a client service module from a plugin.
   * @param {string} name
   * @param {string} filePath
   * @param {string} [pluginName='unknown']
   */
  registerClientService(name, filePath, pluginName = 'unknown') {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';
    if (!cleanName || !cleanPath) {
      throw new TypeError(`[plugin-manager] registerClientService(name, filePath) requires non-empty strings (plugin "${pluginName}").`);
    }
    const existing = this.clientServices.get(cleanName);
    if (existing && existing.filePath !== cleanPath) {
      const err = new Error(
        `Client service name collision: "${cleanName}" is registered by both plugin "${existing.pluginName}" (${existing.filePath}) and "${pluginName}" (${cleanPath}).`
      );
      err.code = 'PLUGIN_CLIENT_SERVICE_COLLISION';
      throw err;
    }
    this.clientServices.set(cleanName, {
      name: cleanName,
      filePath: cleanPath,
      pluginName,
    });
  }

  /**
   * Register a reusable SSR fragment definition from a plugin.
   * @param {string} name
   * @param {Object} fragmentDef
   * @param {string} [pluginName='unknown']
   */
  registerFragment(name, fragmentDef, pluginName = 'unknown') {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName || !fragmentDef || typeof fragmentDef !== 'object') {
      throw new TypeError(`[plugin-manager] registerFragment(name, fragmentDef) requires a valid fragment name and definition (plugin "${pluginName}").`);
    }
    if (this.registeredFragments.has(cleanName)) {
      console.warn(`[plugin-manager] Fragment "${cleanName}" is already registered (registered by "${pluginName}" overwrites existing fragment).`);
    }
    this.registeredFragments.set(cleanName, {
      name: cleanName,
      def: fragmentDef,
      pluginName,
    });
  }

  /**
   * Get all client controllers registered by plugins.
   * @returns {Array<{ name: string, filePath: string, pluginName: string }>}
   */
  getClientControllers() {
    return Array.from(this.clientControllers.values());
  }

  /**
   * Get all client services registered by plugins.
   * @returns {Array<{ name: string, filePath: string, pluginName: string }>}
   */
  getClientServices() {
    return Array.from(this.clientServices.values());
  }

  /**
   * Look up a plugin-registered fragment definition by name.
   * @param {string} name
   * @returns {Object|null}
   */
  getFragment(name) {
    const entry = this.registeredFragments.get(name);
    return entry ? entry.def : null;
  }

  /**
   * Get all plugin-registered fragments as a plain map `{ [name]: fragmentDef }`.
   * @returns {Record<string, Object>}
   */
  getFragments() {
    const out = {};
    for (const [name, entry] of this.registeredFragments) {
      out[name] = entry.def;
    }
    return out;
  }

  /**
   * Get combined client manifest of controllers, services, and fragment names registered by plugins.
   */
  getClientManifest() {
    return {
      controllers: this.getClientControllers(),
      services: this.getClientServices(),
      fragments: Array.from(this.registeredFragments.keys()),
    };
  }

  /**
   * Register a request-scoped helper provider (called on each SSR request)
   * @param {Function} fn - (req) => Record<string, any>
   */
  addRequestHelper(fn) {
    if (typeof fn === 'function') {
      this.requestHelpers.push(fn);
    }
  }

  /**
   * Get all request-scoped helpers for a request
   * @param {Object} req
   * @returns {Object|null}
   */
  getRequestHelpers(req) {
    if (!this.requestHelpers || this.requestHelpers.length === 0) return null;
    const result = {};
    for (const fn of this.requestHelpers) {
      try {
        const helpers = fn(req);
        if (helpers && typeof helpers === 'object') {
          Object.assign(result, helpers);
        }
      } catch (err) {
        console.warn('[plugin-manager] Error executing request helper:', err.message);
      }
    }
    return result;
  }

  /**
   * Get all registered helpers (to be merged with fsy)
   */
  getHelpers() {
    if (!this._cachedHelpers) {
      const helpers = {};
      for (const [name, fn] of this.registeredHelpers) {
        helpers[name] = fn;
      }
      this._cachedHelpers = helpers;
    }
    return this._cachedHelpers;
  }

  /**
   * Set route metadata (called by file-router after mounting)
   */
  setRoutes(routes) {
    this.routes = routes;
  }

  /**
   * Mount custom routes added by plugins
   * @param {Object} [app] - Optional target app (defaults to this.app)
   */
  mountCustomRoutes(app = null) {
    const targetApp = app || this.app;
    if (!targetApp || this.customRoutes.length === 0) return;
    const unmounted = this.customRoutes.splice(0, this.customRoutes.length);
    for (const { method, path, handlers } of unmounted) {
      if (typeof targetApp[method] === 'function') {
        targetApp[method](path, ...handlers);
      }
    }
  }

  /**
   * Call onRoutesReady hook on all plugins (async)
   */
  async onRoutesReady(context) {
    if (context) {
      if (context.app) this.app = context.app;
      if (context.nunjucksEnv) this.nunjucksEnv = context.nunjucksEnv;
      if (context.shutdownManager) this.shutdownManager = context.shutdownManager;
    }

    for (const [name, plugin] of this.plugins) {
      if (typeof plugin.onRoutesReady === 'function') {
        const ctx = this._createPluginContext(plugin, context);
        try {
          await plugin.onRoutesReady(ctx);
        } catch (err) {
          console.warn(`[plugin-manager] Plugin "${name}" onRoutesReady() failed:`, err.message);
        }
      }
    }

    // Mount any routes added during onRoutesReady
    this.mountCustomRoutes();
  }

  /**
   * Call onRoutesReady hook on all plugins synchronously (tracking async promises)
   */
  onRoutesReadySync(context) {
    if (context) {
      if (context.app) this.app = context.app;
      if (context.nunjucksEnv) this.nunjucksEnv = context.nunjucksEnv;
      if (context.shutdownManager) this.shutdownManager = context.shutdownManager;
    }

    for (const [name, plugin] of this.plugins) {
      if (typeof plugin.onRoutesReady === 'function') {
        const ctx = this._createPluginContext(plugin, context);
        try {
          const res = plugin.onRoutesReady(ctx);
          if (res && typeof res.then === 'function') {
            this.pendingAsyncOperations.push(res);
            res.catch(err => {
              console.warn(`[plugin-manager] Plugin "${name}" async onRoutesReady() failed:`, err?.message || err);
            });
          }
        } catch (err) {
          console.warn(`[plugin-manager] Plugin "${name}" onRoutesReady() failed:`, err.message);
        }
      }
    }

    // Mount any routes added during onRoutesReady
    this.mountCustomRoutes();
  }

  /**
   * Call onReady hook on all plugins
   */
  async onReady(context) {
    for (const [name, plugin] of this.plugins) {
      if (typeof plugin.onReady === 'function') {
        const ctx = this._createPluginContext(plugin, context);
        try {
          await plugin.onReady(ctx);
        } catch (err) {
          console.warn(`[plugin-manager] Plugin "${name}" onReady() failed:`, err.message);
        }
      }
    }
  }

  /**
   * Call onReady hook on all plugins synchronously (tracking async promises)
   */
  onReadySync(context) {
    for (const [name, plugin] of this.plugins) {
      if (typeof plugin.onReady === 'function') {
        const ctx = this._createPluginContext(plugin, context);
        try {
          const res = plugin.onReady(ctx);
          if (res && typeof res.then === 'function') {
            this.pendingAsyncOperations.push(res);
            res.catch(err => {
              console.warn(`[plugin-manager] Plugin "${name}" async onReady() failed:`, err?.message || err);
            });
          }
        } catch (err) {
          console.warn(`[plugin-manager] Plugin "${name}" onReady() failed:`, err.message);
        }
      }
    }
  }

  /**
   * Wait for all pending asynchronous plugin operations to settle
   * @returns {Promise<void>}
   */
  async whenReady() {
    if (this.pendingAsyncOperations.length > 0) {
      const ops = this.pendingAsyncOperations.slice();
      await Promise.allSettled(ops);
    }
  }

  /**
   * Get a plugin by name
   */
  getPlugin(name) {
    return this.plugins.get(name);
  }

  /**
   * Get a plugin's API by name
   */
  getPluginAPI(name) {
    const plugin = this.plugins.get(name);
    if (plugin && plugin.isLazy && typeof plugin.hydrate === 'function' && !plugin.isHydrated) {
      const real = plugin.hydrate();
      if (real && real.api) {
        this.pluginAPIs.set(name, this._extractAndBindAPI(real.api, name));
      }
      return this.pluginAPIs.get(name) || (real && real.api) || plugin.api;
    }
    return this.pluginAPIs.get(name);
  }

  /**
   * Check if a plugin is registered
   */
  hasPlugin(name) {
    return this.plugins.has(name);
  }

  /**
   * Get all registered disposers
   * @returns {Array<{ name: string, fn: Function }>}
   */
  getDisposers() {
    return this.disposers.slice();
  }

  /**
   * Execute all registered plugin disposers in reverse registration order with timeout protection
   * @param {number} [timeoutMs=5000]
   * @returns {Promise<void>}
   */
  async dispose(timeoutMs = 5000) {
    const reverseDisposers = this.disposers.slice().reverse();
    for (const entry of reverseDisposers) {
      const { name, fn } = entry;
      this._detachDisposerFromShutdown(entry);
      try {
        let timer = null;
        const disposerPromise = Promise.resolve().then(() => fn());
        if (typeof disposerPromise.catch === 'function') {
          disposerPromise.catch(() => {});
        }
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Disposer for "${name}" timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          if (typeof timer?.unref === 'function') timer.unref();
        });

        await Promise.race([disposerPromise, timeoutPromise]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      } catch (err) {
        console.warn(`[plugin-manager] Plugin "${name}" disposer failed:`, err.message);
      }
    }
    this.disposers = [];
    this.requestHelpers = [];
    this._cachedHelpers = null;
  }

  /**
   * Get all registered plugin names
   */
  getPluginNames() {
    return Array.from(this.plugins.keys());
  }
}

// Singleton instance for global access
let globalPluginManager = null;

/**
 * Get or create the global plugin manager
 */
function getPluginManager() {
  if (!globalPluginManager) {
    globalPluginManager = new PluginManager();
  }
  return globalPluginManager;
}

/**
 * Create a new plugin manager (for testing)
 */
function createPluginManager() {
  return new PluginManager();
}

/**
 * Reset the global plugin manager (for testing)
 */
function resetPluginManager() {
  globalPluginManager = null;
}

module.exports = {
  PluginManager,
  getPluginManager,
  createPluginManager,
  resetPluginManager,
  semver,
  matchPattern
};



