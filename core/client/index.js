'use strict';

const IS_NON_PROD = typeof process !== 'undefined' && process.env && process.env.NODE_ENV !== 'production';

/**
 * Webspresso Client Behavior Layer (`core/client`)
 *
 * Datastar-powered, SSR-integrated, strongly-typed client behavior runtime.
 * Supports two clean data flows:
 *   1. Server-managed view: SSR HTML + fragment refresh (`fragments` + `invalidate`)
 *   2. Client-managed data: Explicit typed API calls (`api.get`, `api.post`, ...) into controller-local state
 */

const {
  PluginType,
  Requirement,
  DATASTAR_SIGNAL_EVENT,
  DATASTAR_SSE_EVENT,
  createDatastarAdapter,
  createSignalsEngine,
  evaluateStateExpression,
  getByPath,
  setByPath,
  morphDomTrees,
  parseHtmlFragment,
} = require('./adapter/datastar');

const {
  ClientRequestError,
  createApiClient,
  discoverCsrfToken,
  buildRequestUrl,
  extractValidationErrors,
  unwrapApiResultAndInvalidate,
} = require('./api');

const {
  defineController,
  deriveControllerNameFromPath,
  createControllerRuntime,
  queryScopedTargets,
  isTargetInControllerScope,
  watch,
  getActiveControllerContext,
} = require('./controller');

const {
  parseFormElement,
  isControlDisabled,
  coerceScalarControlValue,
  createFormHandle,
} = require('./forms');

const {
  DEFAULT_FRAGMENT_ENDPOINT,
  createFragmentCoordinator,
  parseDependsOnAttr,
  parseFragmentInputAttr,
  deduplicateParentChildFragments,
} = require('./fragments');

const {
  MemoryStorage,
  StorageAdapter,
  getNativeStorageBackend,
  createClientStorage,
  defaultStorage,
} = require('./storage');

const {
  defineClientService,
  createClientServiceRegistry,
  createServiceError,
} = require('./services');

const {
  createClientHostManager,
} = require('./host');

const {
  createClientContextStore,
} = require('./context');

const {
  createCrossTabSync,
} = require('./sync');

const {
  CLIENT_I18N_ELEMENT_ID,
  isValidBcp47Locale,
  readDomI18n,
  createClientI18n,
} = require('./i18n');

const { isArray, isNumber, isFn, NOOP_DEBUGGER, NOOP_LOGGER, randomId, uid } = require('./utils');

const NOOP_DEVTOOL_HANDLE = Object.freeze({
  open() {},
  close() {},
  toggle() {},
  refresh() {},
  destroy() {},
});

let _debugMod = null;
function getDebugModule() {
  if (process.env.NODE_ENV !== 'production') {
    if (!_debugMod) {
      _debugMod = require('./debug');
    }
    return _debugMod;
  }
  return {
    createClientDebugger: () => NOOP_DEBUGGER,
    createClientLogger: () => NOOP_LOGGER,
    summarizePayloadSafely: () => null,
  };
}

let _devtoolMod = null;
function getDevtoolModule() {
  if (process.env.NODE_ENV !== 'production') {
    if (!_devtoolMod) {
      _devtoolMod = require('./devtool');
    }
    return _devtoolMod;
  }
  return {
    mountDevtool: () => NOOP_DEVTOOL_HANDLE,
    highlightElement: () => {},
    setupReduxDevToolsBridge: () => null,
  };
}

let _liteMod = null;
function getLiteModule() {
  if (!_liteMod) {
    const reqFn = typeof module !== 'undefined' && module.require ? module.require.bind(module) : require;
    _liteMod = reqFn('./lite');
  }
  return _liteMod;
}

let _serverFragments = null;
function getServerFragments() {
  if (!_serverFragments) {
    const reqFn = typeof module !== 'undefined' && module.require ? module.require.bind(module) : require;
    _serverFragments = reqFn('./server-fragments');
  }
  return _serverFragments;
}

/**
 * Create a complete Webspresso Client Runtime instance wiring Datastar, Controllers,
 * Typed API Client, Native Forms, Fragment Coordinator, and Debug Telemetry.
 *
 * @param {object} [options]
 * @param {Document|Element} [options.root] - Root document or container
 * @param {typeof fetch} [options.fetch] - Custom fetch implementation
 * @param {string} [options.baseUrl=''] - Optional API base URL
 * @param {string} [options.fragmentEndpoint='/__webspresso/fragments'] - Fragment refresh URL
 * @param {object} [options.datastar] - Optional `@starfederation/datastar` module
 * @param {boolean} [options.debug=false] - Enable client debug telemetry
 * @param {boolean} [options.observe=false] - Enable MutationObserver for external DOM changes
 * @param {(name: string, el: Element) => Promise<object>} [options.lazyLoader] - Lazy controller loader
 * @param {Record<string, object>} [options.controllers] - Initial controller definitions map
 */
function createClientRuntime(options = {}) {
  const rootOption = options.root || options.document;
  const debug =
    options.debugger ||
    (options.debug && typeof options.debug === 'object' && isFn(options.debug.getSnapshot)
      ? options.debug
      : options.debug
        ? getDebugModule().createClientDebugger({
            enabled: true,
            logger: options.debugLogger,
          })
        : NOOP_DEBUGGER);

  const datastar = createDatastarAdapter({
    datastar: options.datastar,
    debug,
  });

  let controllers = null;
  let fragments = null;

  const refreshActiveFragmentsForLocale = async () => {
    if (!fragments || !isFn(fragments.getInstances) || !isFn(fragments.refreshFragments)) return;
    const active = fragments.getInstances();
    if (!active || active.length === 0) return;
    await fragments.refreshFragments(
      active.map((inst) => ({ instanceId: inst.instanceId, name: inst.name }))
    );
  };

  const i18n =
    options.i18n && isFn(options.i18n.t) && isFn(options.i18n.setLocale)
      ? options.i18n
      : createClientI18n({
          root: rootOption,
          ...(options.i18n && typeof options.i18n === 'object' ? options.i18n : {}),
          signals: datastar.engine.signals,
          onRefreshFragments: refreshActiveFragmentsForLocale,
        });
  if (isFn(i18n.bindSignals)) {
    i18n.bindSignals(datastar.engine.signals);
  }

  const syncBus =
    options.syncTabs === false
      ? null
      : createCrossTabSync({
          root: rootOption,
          channelName: options.syncChannel,
          BroadcastChannel: options.BroadcastChannel,
        });

  fragments = createFragmentCoordinator({
    root: rootOption,
    fetch: options.fetch,
    endpoint: options.fragmentEndpoint || DEFAULT_FRAGMENT_ENDPOINT,
    datastar,
    debug,
    syncBus,
    syncTabs: options.syncTabs !== false,
    staleTime: options.staleTime,
    refetchOnWindowFocus: options.refetchOnWindowFocus,
    refetchOnFocus: options.refetchOnFocus,
    refetchOnReconnect: options.refetchOnReconnect,
    refetchOnMount: options.refetchOnMount,
    refetchOnVisit: options.refetchOnVisit,
    refetchInterval: options.refetchInterval,
    refetchIntervalInBackground: options.refetchIntervalInBackground,
    getCsrfToken: options.getCsrfToken || (() => discoverCsrfToken(rootOption)),
    getLocale: options.getLocale || (() => i18n.locale),
    onBeforeNodeRemove(removedEl) {
      if (controllers) {
        controllers.unmountSubtree(removedEl);
      }
    },
    onNodeAdded(addedEl) {
      if (controllers) {
        controllers.mountSubtree(addedEl);
      }
    },
    getPatchHookContext() {
      return controllers ? controllers.getActivePatchHookContext() : null;
    },
    onBeforePatch(patchedEl, inst, meta) {
      if (controllers) {
        controllers.notifyBeforePatch(patchedEl, {
          fragmentId: inst && inst.instanceId ? inst.instanceId : null,
          fragmentName: inst && inst.name ? inst.name : null,
          hookChainDepth: meta && meta.hookChainDepth ? meta.hookChainDepth : 0,
        });
      }
    },
    onAfterPatch(patchedEl, inst, meta) {
      if (controllers) {
        controllers.mountSubtree(patchedEl);
        controllers.notifyAfterPatch(patchedEl, {
          fragmentId: inst && inst.instanceId ? inst.instanceId : null,
          fragmentName: inst && inst.name ? inst.name : null,
          hookChainDepth: meta && meta.hookChainDepth ? meta.hookChainDepth : 0,
        });
      }
    },
  });

  const userApiOpts = options.api && typeof options.api === 'object' ? options.api : {};
  const apiConfig = {
    fetch: userApiOpts.fetch || options.fetch,
    baseUrl: userApiOpts.baseUrl !== undefined ? userApiOpts.baseUrl : (options.baseUrl || ''),
    timeoutMs: userApiOpts.timeoutMs !== undefined ? userApiOpts.timeoutMs : userApiOpts.timeout,
    csrf: userApiOpts.csrf !== undefined ? userApiOpts.csrf : undefined,
    headers: userApiOpts.headers,
    beforeRequest: userApiOpts.beforeRequest,
    onError: userApiOpts.onError,
    getCsrfToken: options.getCsrfToken || (() => discoverCsrfToken(rootOption)),
    getLocale: options.getLocale || (() => i18n.locale),
    onInvalidate: (tags, meta) => fragments.invalidate(tags, meta),
    onRefreshError: options.onRefreshError,
    debug,
  };

  const api = createApiClient(apiConfig);

  let runtime = null;

  const services =
    options.services && isFn(options.services.get) && isFn(options.services.register)
      ? options.services
      : createClientServiceRegistry({
          root: rootOption,
          api,
          debug,
          i18n,
          getRuntime: () => runtime,
          services: options.services,
        });

  const contextStore = createClientContextStore({
    root: rootOption,
    context: options.context,
    provide: options.provide,
    route: options.route,
  });

  controllers = createControllerRuntime({
    root: rootOption,
    datastar,
    fragments,
    debug,
    syncBus,
    onError: options.onError,
    confirm: options.confirm,
    contextStore,
    i18n,
    apiConfig,
    services,
    lazyLoader: options.lazyLoader,
  });

  // Register any initial controllers passed in options
  if (options.controllers && typeof options.controllers === 'object') {
    for (const [name, def] of Object.entries(options.controllers)) {
      controllers.register(name, def);
    }
  }

  let observer = null;
  const realtimeUnsubscribers = new Set();

  function extractRealtimeTags(payload, mapPayload) {
    if (isFn(mapPayload)) {
      const mapped = mapPayload(payload);
      return isArray(mapped) ? mapped : mapped ? [mapped] : [];
    }
    let raw = payload;
    if (raw && typeof raw === 'object' && 'data' in raw && typeof raw.data === 'string') {
      try {
        raw = JSON.parse(raw.data);
      } catch (_e) {
        raw = raw.data;
      }
    }
    if (typeof raw === 'string') return raw ? [raw] : [];
    if (isArray(raw)) return raw.filter((t) => typeof t === 'string' && t);
    if (raw && typeof raw === 'object') {
      const list = raw.tags || raw.invalidate || raw.payload?.tags || raw.payload?.invalidate;
      if (isArray(list)) return list.filter((t) => typeof t === 'string' && t);
      if (typeof list === 'string' && list) return [list];
    }
    return [];
  }

  /**
   * Bridge a realtime client (`core/realtime`, Socket.IO, EventSource, or EventEmitter)
   * to fragment invalidation. Automatically unsubscribes on `runtime.destroy()`.
   */
  function connectRealtime(client, rtOptions = {}) {
    if (!client || typeof client !== 'object') {
      throw new TypeError('connectRealtime(client) requires a realtime client or EventTarget.');
    }
    const eventName = rtOptions.event || 'invalidate';
    const mapPayload = isFn(rtOptions.mapPayload) ? rtOptions.mapPayload : null;
    const onError = isFn(rtOptions.onError) ? rtOptions.onError : null;

    const handler = (payload) => {
      try {
        const tags = extractRealtimeTags(payload, mapPayload);
        if (tags.length > 0) {
          Promise.resolve(
            fragments.invalidate(tags, { source: 'realtime', event: eventName })
          ).catch((err) => {
            if (onError) onError(err);
          });
        }
      } catch (err) {
        if (onError) onError(err);
      }
    };

    let unsub = null;
    if (isFn(client.on)) {
      const ret = client.on(eventName, handler);
      unsub = isFn(ret)
        ? ret
        : () => {
            if (isFn(client.off)) client.off(eventName, handler);
            else if (isFn(client.removeListener)) client.removeListener(eventName, handler);
          };
    } else if (isFn(client.addEventListener)) {
      client.addEventListener(eventName, handler);
      unsub = () => {
        if (isFn(client.removeEventListener)) client.removeEventListener(eventName, handler);
      };
    } else if (isFn(client.subscribe)) {
      const ret = client.subscribe(eventName, handler);
      unsub = isFn(ret) ? ret : () => {};
    } else {
      throw new TypeError('Realtime client must implement `.on()`, `.addEventListener()`, or `.subscribe()`.');
    }

    const wrappedUnsub = () => {
      if (!realtimeUnsubscribers.has(wrappedUnsub)) return;
      realtimeUnsubscribers.delete(wrappedUnsub);
      try {
        unsub();
      } catch (_e) {}
    };
    realtimeUnsubscribers.add(wrappedUnsub);
    return wrappedUnsub;
  }

  /**
   * Rescan a DOM root (e.g. after Swup or View Transitions swap) to prune detached
   * instances and mount new controllers, forms, and fragments.
   */
  async function rescan(targetRoot) {
    const root = targetRoot || rootOption || (typeof document !== 'undefined' ? document : null);
    fragments.syncDomInstances(root);
    return controllers.mountSubtree(root);
  }

  async function mount(targetRoot) {
    const root = targetRoot || rootOption || (typeof document !== 'undefined' ? document : null);
    fragments.syncDomInstances(root);
    const mounted = await controllers.mountSubtree(root);

    if (options.observe && !observer && typeof MutationObserver !== 'undefined' && root) {
      const observeTarget = root.body || root.documentElement || root;
      if (observeTarget && observeTarget.nodeType === 1) {
        observer = new MutationObserver((mutations) => {
          for (const m of mutations) {
            for (let i = 0; i < m.removedNodes.length; i++) {
              const node = m.removedNodes[i];
              if (node.nodeType === 1) {
                controllers.unmountSubtree(node);
              }
            }
            for (let i = 0; i < m.addedNodes.length; i++) {
              const node = m.addedNodes[i];
              if (node.nodeType === 1) {
                fragments.syncDomInstances(node);
                controllers.mountSubtree(node);
              }
            }
          }
        });
        observer.observe(observeTarget, { childList: true, subtree: true });
      }
    }

    return mounted;
  }

  function unmount(targetRoot) {
    const root = targetRoot || rootOption || (typeof document !== 'undefined' ? document : null);
    if (root) {
      const targetEl = root.documentElement || root;
      controllers.unmountSubtree(targetEl);
    }
  }

  function destroy() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    controllers.destroyAll();
    if (fragments && isFn(fragments.dispose)) {
      fragments.dispose();
    }
    services.dispose();
    if (syncBus) {
      syncBus.destroy();
    }
    for (const unsub of Array.from(realtimeUnsubscribers)) {
      unsub();
    }
    realtimeUnsubscribers.clear();
    if (runtime && runtime.devtool && isFn(runtime.devtool.destroy)) {
      try {
        runtime.devtool.destroy();
      } catch (_e) {}
      runtime.devtool = null;
    }
  }

  const runtimeLogger =
    IS_NON_PROD
      ? getDebugModule().createClientLogger(debug, 'runtime', { console: options.logToConsole !== false })
      : NOOP_LOGGER;

  runtime = {
    api,
    services,
    fragments,
    controllers,
    datastar,
    adapter: datastar,
    i18n,
    t: i18n.t,
    get locale() {
      return i18n.locale;
    },
    setLocale: (nextLocale, setOpts) => i18n.setLocale(nextLocale, setOpts),
    debug,
    log: runtimeLogger,
    register: (name, def, meta) => controllers.register(name, def, meta),
    registerService: (name, def) => services.register(name, def),
    provide: (keyOrMap, value) => contextStore.provide(keyOrMap, value),
    getContext: () => contextStore.context,
    getRoute: () => contextStore.route,
    mount,
    rescan,
    unmount,
    destroy,
    dispose: destroy,
    connectRealtime,
    getControllerInstance: (el, name) => controllers.getInstanceForElement(el, name),
    getController: (el, name) => controllers.getInstanceForElement(el, name),
    invalidate: (tags, meta) => fragments.invalidate(tags, meta),
    refresh: (idOrName, input, opts) => fragments.refresh(idOrName, input, opts),
    broadcast: (topic, payload) => (syncBus ? syncBus.publish('event', topic, payload) : false),
    onBroadcast: (topic, handler) => {
      if (!syncBus || !isFn(handler)) return () => {};
      return syncBus.subscribe((msg) => {
        if (!msg || msg.kind !== 'event') return;
        if (topic && topic !== '*' && msg.topic !== topic) return;
        handler(msg.payload, msg);
      });
    },
    sync: syncBus,
    mountDevtool: (opts) => getDevtoolModule().mountDevtool(runtime, opts),
    forms: {
      parse: parseFormElement,
      create: (formEl, formOpts = {}) =>
        createFormHandle(formEl, {
          api,
          datastar,
          debug,
          services,
          confirm: options.confirm,
          ...formOpts,
        }),
    },
  };

  if (options.realtime) {
    connectRealtime(options.realtime, options.realtimeOptions || {});
  }

  if (typeof window !== 'undefined') {
    window.__WEBSPRESSO_CLIENT__ = runtime;
  }

  return runtime;
}

/**
 * Boot the client runtime on DOMContentLoaded (or immediately if ready).
 */
function bootClient(options = {}) {
  const bootRoot = options.root || options.document || (typeof document !== 'undefined' ? document : null);
  if (
    options.hmr !== false &&
    bootRoot &&
    bootRoot.__wBootedClientRuntime &&
    isFn(bootRoot.__wBootedClientRuntime.destroy)
  ) {
    try {
      bootRoot.__wBootedClientRuntime.destroy();
    } catch (_e) {}
  }

  const runtime = createClientRuntime(options);
  if (bootRoot && (typeof bootRoot === 'object' || typeof bootRoot === 'function')) {
    try {
      Object.defineProperty(bootRoot, '__wBootedClientRuntime', {
        value: runtime,
        configurable: true,
        enumerable: false,
        writable: true,
      });
    } catch (_e) {
      bootRoot.__wBootedClientRuntime = runtime;
    }
  }

  const shouldMountDevtools =
    options.devtools === true ||
    (options.devtools !== false &&
      (options.debug ||
        options.dev ||
        (typeof window !== 'undefined' &&
          (window.__WEBSPRESSO_DEVTOOLS_ENABLED__ || window.__WEBSPRESSO_DEV__)) ||
        (typeof process !== 'undefined' && process.env && process.env.NODE_ENV !== 'production')));

  if (typeof document !== 'undefined') {
    const onReady = () => {
      runtime.mount();
      if (shouldMountDevtools) {
        runtime.devtool = getDevtoolModule().mountDevtool(runtime, options.devtoolsOptions || {});
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onReady, { once: true });
    } else {
      onReady();
    }
  }
  return runtime;
}

module.exports = {
  // Primary Runtime & Controller API
  defineController,
  deriveControllerNameFromPath,
  createClientRuntime,
  bootClient,
  get createLiteClientRuntime() {
    return getLiteModule().createLiteClientRuntime;
  },
  get bootLiteClient() {
    return getLiteModule().bootLiteClient;
  },
  createControllerRuntime,
  queryScopedTargets,
  isTargetInControllerScope,
  watch,
  getActiveControllerContext,

  // Typed API Client & Request Management
  ClientRequestError,
  createApiClient,
  discoverCsrfToken,
  buildRequestUrl,
  extractValidationErrors,
  unwrapApiResultAndInvalidate,

  // Native Forms & Payload Coercion
  parseFormElement,
  isControlDisabled,
  coerceScalarControlValue,
  createFormHandle,

  // Client & Server SSR Fragments + Invalidation
  DEFAULT_FRAGMENT_ENDPOINT,
  createFragmentCoordinator,
  parseDependsOnAttr,
  parseFragmentInputAttr,
  deduplicateParentChildFragments,
  get defineFragment() {
    return getServerFragments().defineFragment;
  },
  get apiResult() {
    return getServerFragments().apiResult;
  },
  get isApiResultEnvelope() {
    return getServerFragments().isApiResultEnvelope;
  },
  get sendApiResult() {
    return getServerFragments().sendApiResult;
  },
  get ensureRequestMemo() {
    return getServerFragments().ensureRequestMemo;
  },
  get validateFragmentInput() {
    return getServerFragments().validateFragmentInput;
  },
  get enforceFragmentAuth() {
    return getServerFragments().enforceFragmentAuth;
  },
  get wrapFragmentRootHtml() {
    return getServerFragments().wrapFragmentRootHtml;
  },
  get executeAndRenderFragment() {
    return getServerFragments().executeAndRenderFragment;
  },
  get attachSsrFragmentHelper() {
    return getServerFragments().attachSsrFragmentHelper;
  },
  get resolvePendingSsrFragments() {
    return getServerFragments().resolvePendingSsrFragments;
  },
  get matchPageEntryByPath() {
    return getServerFragments().matchPageEntryByPath;
  },
  get createFragmentRefreshHandler() {
    return getServerFragments().createFragmentRefreshHandler;
  },

  // Datastar Adapter
  PluginType,
  Requirement,
  DATASTAR_SIGNAL_EVENT,
  DATASTAR_SSE_EVENT,
  createDatastarAdapter,
  createSignalsEngine,
  evaluateStateExpression,
  isArray,
  isNumber,
  randomId,
  uid,
  getByPath,
  setByPath,
  morphDomTrees,
  parseHtmlFragment,

  // Debug & Telemetry & DevTools
  get createClientDebugger() {
    return getDebugModule().createClientDebugger;
  },
  get summarizePayloadSafely() {
    return getDebugModule().summarizePayloadSafely;
  },
  get mountDevtool() {
    return getDevtoolModule().mountDevtool;
  },
  get highlightElement() {
    return getDevtoolModule().highlightElement;
  },
  get setupReduxDevToolsBridge() {
    return getDevtoolModule().setupReduxDevToolsBridge;
  },

  // Client Storage & Persistence
  MemoryStorage,
  StorageAdapter,
  getNativeStorageBackend,
  createClientStorage,
  defaultStorage,

  // Client Services & Optional Lazy UI Hosts
  defineClientService,
  createClientServiceRegistry,
  createServiceError,
  createClientHostManager,

  // Client i18n
  CLIENT_I18N_ELEMENT_ID,
  isValidBcp47Locale,
  readDomI18n,
  createClientI18n,
};

