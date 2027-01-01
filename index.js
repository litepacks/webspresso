/**
 * Webspresso - Minimal file-based SSR framework for Node.js
 */

// Lazy-loaded createApp to avoid eagerly loading Express on pure core/utility imports
let _createApp = null;
function createApp(options = {}) {
  if (!_createApp) {
    _createApp = require('./src/server').createApp;
  }
  return _createApp(options);
}

// Lazy-loaded ORM accessor
let _orm = null;
function getOrm() {
  if (!_orm) {
    _orm = require('./core/orm');
  }
  return _orm;
}

// Lazy-loaded built-in plugins (plugins/index.js itself only defines lazy getters)
const plugins = require('./plugins');

function defineLazySubmodule(target, namespaceKey, loader, keys, aliases) {
  let cached = null;
  const load = () => (cached || (cached = loader()));
  if (namespaceKey) {
    Object.defineProperty(target, namespaceKey, {
      enumerable: true,
      configurable: true,
      get: load,
    });
  }
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get: () => load()[key],
    });
  }
  if (aliases) {
    for (const [aliasKey, targetKey] of Object.entries(aliases)) {
      Object.defineProperty(target, aliasKey, {
        enumerable: true,
        configurable: true,
        get: () => load()[targetKey],
      });
    }
  }
}

function lazyMod(loader) {
  let cached = null;
  return () => (cached || (cached = loader()));
}

const getApp = lazyMod(() => require('./core/app'));
const getClientRuntimeResolve = lazyMod(() => require('./src/client-runtime/resolve'));
const getClientRuntimeConstants = lazyMod(() => require('./src/client-runtime/constants'));
const getContextMod = lazyMod(() => require('./core/context'));
const getServicesMod = lazyMod(() => require('./core/services'));
const getShutdownMod = lazyMod(() => require('./core/shutdown'));
const getErrorsMod = lazyMod(() => require('./core/errors'));
const getFileRouterMod = lazyMod(() => require('./src/file-router'));
const getHelpersMod = lazyMod(() => require('./src/helpers'));
const getPluginsCoreMod = lazyMod(() => require('./core/plugins'));
const getDefinePageMod = lazyMod(() => require('./src/pages/define-page'));
const getDefineApiMod = lazyMod(() => require('./src/api/define-api'));
const getDefineModuleMod = lazyMod(() => require('./src/modules/define-module'));
const getScanRoutesMod = lazyMod(() => require('./src/discovery/scan-routes'));
const getRouteManifestMod = lazyMod(() => require('./src/discovery/route-manifest'));
const getFileRouteParserMod = lazyMod(() => require('./src/discovery/file-route-parser'));
const getRouteTableMod = lazyMod(() => require('./src/routing/route-table'));
const getMountDiscoveredMod = lazyMod(() => require('./src/routing/mount-discovered-routes'));
const getCascadingMod = lazyMod(() => require('./src/routing/cascading'));
const getMiddlewareResolverMod = lazyMod(() => require('./src/routing/middleware-resolver'));
const getValidationI18nMod = lazyMod(() => require('./src/api/validation-i18n'));
const getHttpMod = lazyMod(() => require('./core/http'));
const getFormsMod = lazyMod(() => require('./core/forms'));
const getBouncerMod = lazyMod(() => require('./core/auth/bouncer'));
const getPolicyMod = lazyMod(() => require('./core/auth/policy'));
const getEventsMod = lazyMod(() => require('./core/events'));
const getFetchMod = lazyMod(() => require('./core/utils/fetch'));
const getCryptoMod = lazyMod(() => require('./core/utils/crypto'));
const getHtmlMod = lazyMod(() => require('./core/utils/html'));
const getFsMod = lazyMod(() => require('./core/utils/fs'));
const getUrlMod = lazyMod(() => require('./core/utils/url'));
const getRegexMod = lazyMod(() => require('./core/utils/regex'));
const getTimeMod = lazyMod(() => require('./core/utils/time'));
const getJsonMod = lazyMod(() => require('./core/utils/json'));
const getStringMod = lazyMod(() => require('./core/utils/string'));
const getObjectMod = lazyMod(() => require('./core/utils/object'));
const getTimeoutMod = lazyMod(() => require('./core/utils/timeout'));

module.exports = {
  // Main API
  createApp,
  get createCoreApp() { return getApp().createCoreApp; },
  get CoreApp() { return getApp().CoreApp; },
  get resolveClientRuntime() { return getClientRuntimeResolve().resolveClientRuntime; },
  get CLIENT_RUNTIME_BASE() { return getClientRuntimeConstants().CLIENT_RUNTIME_BASE; },

  // Ambient Request & Execution Context (AsyncLocalStorage)
  get context() { return getContextMod(); },
  get appContext() { return getContextMod().appContext; },
  get requestContext() { return getContextMod().requestContext; },
  get attachDbMiddleware() { return getContextMod().attachDbMiddleware; },
  get getAppContext() { return getContextMod().getAppContext; },
  get getDb() { return getContextMod().getDb; },
  get hasDb() { return getContextMod().hasDb; },
  get getShutdownManager() { return getContextMod().getShutdownManager; },
  get hasShutdownManager() { return getContextMod().hasShutdownManager; },
  get getServiceRegistry() { return getContextMod().getServiceRegistry; },
  get hasServiceRegistry() { return getContextMod().hasServiceRegistry; },
  get getCache() { return getContextMod().getCache; },
  get hasCache() { return getContextMod().hasCache; },
  get resetAppContext() { return getContextMod().resetAppContext; },
  get setAppContext() { return getContextMod().setAppContext; },
  get requestContextStorage() { return getContextMod().requestContextStorage; },
  get runWithContext() { return getContextMod().runWithContext; },
  get withContext() { return getContextMod().withContext; },
  get getContext() { return getContextMod().getContext; },
  get useContext() { return getContextMod().useContext; },
  get useDb() { return getContextMod().useDb; },
  get useAuth() { return getContextMod().useAuth; },
  get useUser() { return getContextMod().useUser; },
  get useLogger() { return getContextMod().useLogger; },
  get useReq() { return getContextMod().useReq; },
  get useRes() { return getContextMod().useRes; },
  get useParams() { return getContextMod().useParams; },
  get useQuery() { return getContextMod().useQuery; },
  get useService() { return getContextMod().useService; },
  get useQueue() { return getContextMod().useQueue; },
  get useCache() { return getContextMod().useCache; },
  get useBreaker() { return getContextMod().useBreaker; },
  get useTransaction() { return getContextMod().useTransaction; },

  // Services Layer
  get services() { return getServicesMod(); },
  get createServiceRegistry() { return getServicesMod().createServiceRegistry; },
  get defineService() { return getServicesMod().defineService; },
  get service() { return getServicesMod().defineService; },
  get ServiceRegistry() { return getServicesMod().ServiceRegistry; },
  get memoize() { return getServicesMod().memoize; },
  get parseTtlMs() { return getServicesMod().parseTtlMs; },
  get stableCacheKey() { return getServicesMod().stableCacheKey; },
  get sanitizeInput() { return getServicesMod().sanitizeInput; },
  get maskSensitiveData() { return getServicesMod().maskSensitiveData; },
  get discoverServices() { return getServicesMod().discoverServices; },
  get filePathToServiceName() { return getServicesMod().filePathToServiceName; },
  get toCamelCase() { return getServicesMod().toCamelCase; },
  get validateServiceInput() { return getServicesMod().validateServiceInput; },
  get executeService() { return getServicesMod().executeService; },

  // Shutdown & Lifecycle
  get ShutdownManager() { return getShutdownMod().ShutdownManager; },
  get NodeHttpAdapter() { return getShutdownMod().NodeHttpAdapter; },

  // Exceptions & Error Handling
  get errors() { return getErrorsMod(); },
  get WebspressoError() { return getErrorsMod().WebspressoError; },
  get HttpError() { return getErrorsMod().HttpError; },
  get BadRequestError() { return getErrorsMod().BadRequestError; },
  get UnauthorizedError() { return getErrorsMod().UnauthorizedError; },
  get ForbiddenError() { return getErrorsMod().ForbiddenError; },
  get NotFoundError() { return getErrorsMod().NotFoundError; },
  get MethodNotAllowedError() { return getErrorsMod().MethodNotAllowedError; },
  get ConflictError() { return getErrorsMod().ConflictError; },
  get PayloadTooLargeError() { return getErrorsMod().PayloadTooLargeError; },
  get UnsupportedMediaTypeError() { return getErrorsMod().UnsupportedMediaTypeError; },
  get UnprocessableEntityError() { return getErrorsMod().UnprocessableEntityError; },
  get RequestTimeoutError() { return getErrorsMod().RequestTimeoutError; },
  get TooManyRequestsError() { return getErrorsMod().TooManyRequestsError; },
  get ServiceUnavailableError() { return getErrorsMod().ServiceUnavailableError; },
  get GatewayTimeoutError() { return getErrorsMod().GatewayTimeoutError; },
  get CircuitBreakerOpenError() { return getErrorsMod().CircuitBreakerOpenError; },
  get CircuitBreakerTimeoutError() { return getErrorsMod().CircuitBreakerTimeoutError; },
  get ValidationError() { return getErrorsMod().ValidationError; },
  get ConfigurationError() { return getErrorsMod().ConfigurationError; },
  get PluginError() { return getErrorsMod().PluginError; },
  get SecurityError() { return getErrorsMod().SecurityError; },
  get RequestError() { return getErrorsMod().RequestError; },
  get RequestAbortedError() { return getErrorsMod().RequestAbortedError; },
  get RouterError() { return getErrorsMod().RouterError; },
  get RouteNotFoundError() { return getErrorsMod().RouteNotFoundError; },
  get RouteGenerationError() { return getErrorsMod().RouteGenerationError; },
  get normalizeError() { return getErrorsMod().normalizeError; },
  get toErrorResponseObject() { return getErrorsMod().toErrorResponseObject; },
  get renderDevErrorHtml() { return getErrorsMod().renderDevErrorHtml; },
  get createCustomTemplateAdapter() { return require('./core/ssr/template-engine').createCustomTemplateAdapter; },
  get createNunjucksAdapter() { return require('./core/ssr/template-engine').createNunjucksAdapter; },

  // Router utilities (for advanced use)
  get mountPages() { return getFileRouterMod().mountPages; },
  get filePathToRoute() { return getFileRouterMod().filePathToRoute; },
  get extractMethodFromFilename() { return getFileRouterMod().extractMethodFromFilename; },
  get isRouteGroupSegment() { return getFileRouterMod().isRouteGroupSegment; },
  get stripRouteGroups() { return getFileRouterMod().stripRouteGroups; },
  get scanDirectory() { return getFileRouterMod().scanDirectory; },
  get loadI18n() { return getFileRouterMod().loadI18n; },
  get createTranslator() { return getFileRouterMod().createTranslator; },
  get detectLocale() { return getFileRouterMod().detectLocale; },
  get parseNjkFrontmatter() { return getFileRouterMod().parseNjkFrontmatter; },
  get frontmatterToPatches() { return getFileRouterMod().frontmatterToPatches; },
  get loadNjkRouteTemplate() { return getFileRouterMod().loadNjkRouteTemplate; },
  get clearNjkFrontmatterCaches() { return getFileRouterMod().clearNjkFrontmatterCaches; },

  // Template helpers & Asset management
  get createHelpers() { return getHelpersMod().createHelpers; },
  get utils() { return getHelpersMod().utils; },
  get AssetManager() { return getHelpersMod().AssetManager; },
  get configureAssets() { return getHelpersMod().configureAssets; },
  get getAssetManager() { return getHelpersMod().getAssetManager; },

  // Plugin system
  get PluginManager() { return getPluginsCoreMod().PluginManager; },
  get createPluginManager() { return getPluginsCoreMod().createPluginManager; },
  get getPluginManager() { return getPluginsCoreMod().getPluginManager; },
  get resetPluginManager() { return getPluginsCoreMod().resetPluginManager; },

  // Discovery, Pages, API, Modules & Routing primitives
  get definePage() { return getDefinePageMod().definePage; },
  get page() { return getDefinePageMod().definePage; },
  get defineApi() { return getDefineApiMod().defineApi; },
  get api() { return getDefineApiMod().defineApi; },
  get defineModule() { return getDefineModuleMod().defineModule; },
  get module() { return getDefineModuleMod().defineModule; },
  get scanRoutes() { return getScanRoutesMod().scanRoutes; },
  get discoverAppRoutes() { return getScanRoutesMod().discoverAppRoutes; },
  get generateRouteManifest() { return getRouteManifestMod().generateRouteManifest; },
  get loadRouteManifest() { return getRouteManifestMod().loadRouteManifest; },
  get parseFileRoute() { return getFileRouteParserMod().parseFileRoute; },
  get compileRouteTable() { return getRouteTableMod().compileRouteTable; },
  get RouteTable() { return getRouteTableMod().RouteTable; },
  get mountDiscoveredRoutes() { return getMountDiscoveredMod().mountDiscoveredRoutes; },

  // SSR Cascading Layouts & Middleware
  get cascading() { return getCascadingMod(); },
  get getDirectoryChain() { return getCascadingMod().getDirectoryChain; },
  get templateHasExtends() { return getCascadingMod().templateHasExtends; },
  get findCascadingMiddlewareFiles() { return getCascadingMod().findCascadingMiddlewareFiles; },
  get loadCascadingMiddlewares() { return getCascadingMod().loadCascadingMiddlewares; },
  get runMiddleware() { return getCascadingMod().runMiddleware; },
  get runMiddlewareChain() { return getCascadingMod().runMiddlewareChain; },
  get findCascadingLayouts() { return getCascadingMod().findCascadingLayouts; },
  get executeCascadingLayoutLoads() { return getCascadingMod().executeCascadingLayoutLoads; },
  get applyCascadingLayouts() { return getCascadingMod().applyCascadingLayouts; },
  get findNearestErrorBoundary() { return getCascadingMod().findNearestErrorBoundary; },
  get findNearestLoadingTemplate() { return getCascadingMod().findNearestLoadingTemplate; },
  get clearCascadingCaches() { return getCascadingMod().clearCascadingCaches; },

  get resolveMiddlewares() { return getMiddlewareResolverMod().resolveMiddlewares; },
  get translateValidationIssues() { return getValidationI18nMod().translateValidationIssues; },
  get getTranslatorForRequest() { return getValidationI18nMod().getTranslatorForRequest; },

  // HTTP Adapter & Pipeline Layer
  get HttpAdapter() { return getHttpMod().HttpAdapter; },
  get ExpressHttpAdapter() { return getHttpMod().ExpressHttpAdapter; },
  get createExpressHttpAdapter() { return getHttpMod().createExpressHttpAdapter; },
  get HonoHttpAdapter() { return getHttpMod().HonoHttpAdapter; },
  get createHonoHttpAdapter() { return getHttpMod().createHonoHttpAdapter; },
  get runMiddlewares() { return getHttpMod().runMiddlewares; },
  get createPipelineRunner() { return getHttpMod().createPipelineRunner; },
  get enrichRouteError() { return getHttpMod().enrichRouteError; },
  get executeApiPipeline() { return getHttpMod().executeApiPipeline; },
  get executePagePipeline() { return getHttpMod().executePagePipeline; },

  // Forms & Flash subsystem (AdonisJS & Django-inspired)
  get createFlashMiddleware() { return getFormsMod().createFlashMiddleware; },
  get normalizeErrors() { return getFormsMod().normalizeErrors; },
  get renderField() { return getFormsMod().renderField; },
  get renderFormFor() { return getFormsMod().renderFormFor; },

  // Authorization & Policies (AdonisJS Bouncer & Django Permissions-inspired)
  get Bouncer() { return getBouncerMod().Bouncer; },
  get createBouncer() { return getBouncerMod().createBouncer; },
  get createBouncerMiddleware() { return getBouncerMod().createBouncerMiddleware; },
  get definePolicy() { return getPolicyMod().definePolicy; },
  get defineGate() { return getPolicyMod().defineGate; },
  get can() { return getPolicyMod().can; },
  get cannot() { return getPolicyMod().cannot; },
  get authorize() { return getPolicyMod().authorize; },

  // Decoupled Events & Signals (AdonisJS Events & Django Signals-inspired)
  get EventDispatcher() { return getEventsMod().EventDispatcher; },
  get createEventDispatcher() { return getEventsMod().createEventDispatcher; },
  get events() { return getEventsMod().events; },
  get Signal() { return getEventsMod().Signal; },
  get defineSignal() { return getEventsMod().defineSignal; },
  get defineListener() { return getEventsMod().defineListener; },
  get loadListeners() { return getEventsMod().loadListeners; },

  // Shared Fetch, Crypto, HTML, FS, URL, Regex, Time, JSON, String & Object Utilities
  get fetchWithTimeout() { return getFetchMod().fetchWithTimeout; },
  get safeCompare() { return getCryptoMod().safeCompare; },
  get sha256() { return getCryptoMod().sha256; },
  get hmacSha256() { return getCryptoMod().hmacSha256; },
  get randomToken() { return getCryptoMod().randomToken; },
  get randomId() { return getCryptoMod().randomId; },
  get base64UrlEncode() { return getCryptoMod().base64UrlEncode; },
  get base64UrlDecode() { return getCryptoMod().base64UrlDecode; },
  get escapeHtml() { return getHtmlMod().escapeHtml; },
  get unescapeHtml() { return getHtmlMod().unescapeHtml; },
  get walkDirectory() { return getFsMod().walkDirectory; },
  get walkDirectoryDetailed() { return getFsMod().walkDirectoryDetailed; },
  get stripTrailingSlash() { return getUrlMod().stripTrailingSlash; },
  get ensureLeadingSlash() { return getUrlMod().ensureLeadingSlash; },
  get ensureTrailingSlash() { return getUrlMod().ensureTrailingSlash; },
  get stripLeadingSlash() { return getUrlMod().stripLeadingSlash; },
  get joinUrl() { return getUrlMod().joinUrl; },
  get escapeRegExp() { return getRegexMod().escapeRegExp; },
  get escapeRegex() { return getRegexMod().escapeRegExp; },
  get globToRegExp() { return getRegexMod().globToRegExp; },
  get parseDurationSec() { return getTimeMod().parseDurationSec; },
  get parseDuration() { return getTimeMod().parseDurationSec; },
  get parseDurationMs() { return getTimeMod().parseDurationMs; },
  get sleep() { return getTimeMod().sleep; },
  get safeJsonParse() { return getJsonMod().safeJsonParse; },
  get safeJsonStringify() { return getJsonMod().safeJsonStringify; },
  get isValidJson() { return getJsonMod().isValidJson; },
  get toSnakeCase() { return getStringMod().toSnakeCase; },
  get snakeToCamel() { return getStringMod().snakeToCamel; },
  get camelToSnake() { return getStringMod().camelToSnake; },
  get toKebabCase() { return getStringMod().toKebabCase; },
  get toPascalCase() { return getStringMod().toPascalCase; },
  get ensureArray() { return getObjectMod().ensureArray; },
  get pick() { return getObjectMod().pick; },
  get omit() { return getObjectMod().omit; },
  get deepClone() { return getObjectMod().deepClone; },

  // Timeout Utilities & Middleware
  get DEFAULT_TIMEOUTS() { return getTimeoutMod().DEFAULT_TIMEOUTS; },
  get normalizeTimeouts() { return getTimeoutMod().normalizeTimeouts; },
  get withTimeout() { return getTimeoutMod().withTimeout; },
  get createTimeoutMiddleware() { return getTimeoutMod().createTimeoutMiddleware; },
  get TimeoutError() { return getTimeoutMod().TimeoutError; },
};

defineLazySubmodule(module.exports, 'compression', () => require('./core/compression'), [
  'supportsBrotli',
  'getDefaultSupportedEncodings',
  'parseAcceptEncoding',
  'selectEncoding',
  'isCompressible',
  'createCompressionStream',
  'createCompressionMiddleware',
  'appendVary',
]);

defineLazySubmodule(module.exports, 'earlyHints', () => require('./core/early-hints'), [
  'EXTENSION_AS_MAP',
  'sendEarlyHints',
  'createEarlyHintsMiddleware',
  'formatLink',
  'formatLinkHeader',
  'inferAsType',
]);

defineLazySubmodule(module.exports, 'limits', () => require('./core/limits'), [
  'DEFAULT_LIMITS',
  'normalizeLimits',
  'setupLimitsMiddleware',
  'createLimitsMiddleware',
  'parseByteSize',
  'matchesPath',
  'shouldSkipBodyParser',
  'shouldCaptureRawBody',
]);

defineLazySubmodule(module.exports, 'health', () => require('./core/health'), [
  'DEFAULT_HEALTH_CONFIG',
  'normalizeHealthConfig',
  'setupHealthMiddleware',
  'createHealthManager',
  'probeDatabase',
  'probeQueue',
  'probeCustomChecks',
  'formatMb',
  'createEventLoopMonitor',
  'getSystemMetrics',
]);

defineLazySubmodule(module.exports, null, () => require('./core/orm/cache'), [
  'normalizeCacheConfig',
]);

defineLazySubmodule(module.exports, 'cache', () => require('./core/cache'), [
  'LruCache',
  'createLruCache',
  'TaggedLruCache',
  'createTaggedLruCache',
  'approximateByteSize',
  'buildCdnCacheHeaders',
  'setCdnCache',
  'createCdnPurgeClient',
  'bindOrmCdnPurge',
]);

defineLazySubmodule(module.exports, 'resilience', () => require('./core/resilience'), [
  'CircuitBreaker',
  'createCircuitBreaker',
  'STATE_CLOSED',
  'STATE_OPEN',
  'STATE_HALF_OPEN',
  'retry',
  'withRetry',
  'isTransientError',
  'calculateBackoffDelay',
  'CircuitBreakerRegistry',
  'circuitBreakerRegistry',
  'getBreaker',
  'CircuitBreakerOpenError',
  'CircuitBreakerTimeoutError',
]);

defineLazySubmodule(module.exports, 'secrets', () => require('./core/secrets'), [
  'SecretManager',
  'createSecretManager',
  'loadSecrets',
  'resolveSecret',
  'SecretNotFoundError',
]);

defineLazySubmodule(module.exports, 'metrics', () => require('./core/metrics'), [
  'MetricsRegistry',
  'createMetricsRegistry',
]);

defineLazySubmodule(module.exports, null, () => require('./src/template/precompile'), [
  'precompileTemplates',
  'loadPrecompiledTemplates',
]);

defineLazySubmodule(module.exports, null, () => require('./core/auth'), [
  'authenticateRequest',
]);

// Define lazy getters for plugins, ORM, and heavy core subsystems
Object.defineProperties(module.exports, {
  ...Object.getOwnPropertyDescriptors(plugins),

  // Built-in Services Creators (lazy loaded)
  createAuthServices: { get: () => require('./core/services').createAuthServices, enumerable: true, configurable: true },
  createMailServices: { get: () => require('./core/services').createMailServices, enumerable: true, configurable: true },
  createMediaServices: { get: () => require('./core/services').createMediaServices, enumerable: true, configurable: true },
  createFileManagerServices: { get: () => require('./core/services').createFileManagerServices, enumerable: true, configurable: true },
  createSystemServices: { get: () => require('./core/services').createSystemServices, enumerable: true, configurable: true },
  createExchangeServices: { get: () => require('./core/services').createExchangeServices, enumerable: true, configurable: true },
  createWebhookServices: { get: () => require('./core/services').createWebhookServices, enumerable: true, configurable: true },
  createQueueServices: { get: () => require('./core/services').createQueueServices, enumerable: true, configurable: true },
  createSecurityServices: { get: () => require('./core/services').createSecurityServices, enumerable: true, configurable: true },

  // ORM & Database Layer (lazy loaded)
  orm: { get: () => getOrm(), enumerable: true, configurable: true },
  createDatabase: { get: () => getOrm().createDatabase, enumerable: true, configurable: true },
  defineModel: { get: () => getOrm().defineModel, enumerable: true, configurable: true },
  zdb: { get: () => getOrm().zdb, enumerable: true, configurable: true },
  z: { get: () => getOrm().z, enumerable: true, configurable: true },
  zod: { get: () => getOrm().zod, enumerable: true, configurable: true },
  BaseRepository: { get: () => require('./core/kernel/base-repository').BaseRepository, enumerable: true, configurable: true },
  createRepository: { get: () => require('./core/orm/repository').createRepository, enumerable: true, configurable: true },
  getModel: { get: () => getOrm().getModel, enumerable: true, configurable: true },
  getAllModels: { get: () => getOrm().getAllModels, enumerable: true, configurable: true },
  hasModel: { get: () => getOrm().hasModel, enumerable: true, configurable: true },
  clearRegistry: { get: () => getOrm().clearRegistry, enumerable: true, configurable: true },
  isCascadeEnabled: { get: () => getOrm().isCascadeEnabled, enumerable: true, configurable: true },
  extractColumnsFromSchema: { get: () => getOrm().extractColumnsFromSchema, enumerable: true, configurable: true },
  getColumnMeta: { get: () => getOrm().getColumnMeta, enumerable: true, configurable: true },
  generateNanoid: { get: () => getOrm().generateNanoid, enumerable: true, configurable: true },
  zodNanoid: { get: () => getOrm().zodNanoid, enumerable: true, configurable: true },
  extendZ: { get: () => getOrm().extendZ, enumerable: true, configurable: true },
  omitHiddenColumns: { get: () => getOrm().omitHiddenColumns, enumerable: true, configurable: true },
  sanitizeForOutput: { get: () => getOrm().sanitizeForOutput, enumerable: true, configurable: true },
  ModelEvents: { get: () => getOrm().ModelEvents, enumerable: true, configurable: true },
  Hooks: { get: () => getOrm().Hooks, enumerable: true, configurable: true },
  HookCancellationError: { get: () => getOrm().HookCancellationError, enumerable: true, configurable: true },
  createEventContext: { get: () => getOrm().createEventContext, enumerable: true, configurable: true },
  createTransactionContext: { get: () => getOrm().createTransactionContext, enumerable: true, configurable: true },
  runTransaction: { get: () => getOrm().runTransaction, enumerable: true, configurable: true },
  onTransactionRollback: { get: () => getOrm().onTransactionRollback, enumerable: true, configurable: true },
  createSchemaHelpers: { get: () => getOrm().createSchemaHelpers, enumerable: true, configurable: true },
  loadRelations: { get: () => getOrm().loadRelations, enumerable: true, configurable: true },
  loadRelation: { get: () => getOrm().loadRelation, enumerable: true, configurable: true },
  parseRelationTree: { get: () => getOrm().parseRelationTree, enumerable: true, configurable: true },
  QueryComplexityError: { get: () => getOrm().QueryComplexityError, enumerable: true, configurable: true },
  OrmError: { get: () => getOrm().OrmError, enumerable: true, configurable: true },
  UniqueConstraintError: { get: () => getOrm().UniqueConstraintError, enumerable: true, configurable: true },
  ForeignKeyError: { get: () => getOrm().ForeignKeyError, enumerable: true, configurable: true },
  NotNullError: { get: () => getOrm().NotNullError, enumerable: true, configurable: true },
  OptimisticLockError: { get: () => getOrm().OptimisticLockError, enumerable: true, configurable: true },
  normalizeDbError: { get: () => getOrm().normalizeDbError, enumerable: true, configurable: true },
  validateQueryComplexity: { get: () => getOrm().validateQueryComplexity, enumerable: true, configurable: true },
  resolveQueryLimits: { get: () => getOrm().resolveQueryLimits, enumerable: true, configurable: true },
  DEFAULT_QUERY_LIMITS: { get: () => getOrm().DEFAULT_QUERY_LIMITS, enumerable: true, configurable: true },
  buildSearchClause: { get: () => getOrm().buildSearchClause, enumerable: true, configurable: true },
  tokenizeSearchTerm: { get: () => getOrm().tokenizeSearchTerm, enumerable: true, configurable: true },
  detectDialect: { get: () => getOrm().detectDialect, enumerable: true, configurable: true },
  defineFactory: { get: () => getOrm().defineFactory, enumerable: true, configurable: true },
  FactoryBuilder: { get: () => getOrm().FactoryBuilder, enumerable: true, configurable: true },
  diffSchema: { get: () => getOrm().diffSchema, enumerable: true, configurable: true },
  makeMigrations: { get: () => getOrm().makeMigrations, enumerable: true, configurable: true },
  calculateSafeChunkSize: { get: () => getOrm().calculateSafeChunkSize, enumerable: true, configurable: true },
  chunkArray: { get: () => getOrm().chunkArray, enumerable: true, configurable: true },
  createD1Knex: { get: () => getOrm().createD1Knex, enumerable: true, configurable: true },
  Client_D1: { get: () => getOrm().Client_D1, enumerable: true, configurable: true },
  executeD1Batch: { get: () => getOrm().executeD1Batch, enumerable: true, configurable: true },
  normalizeD1Bindings: { get: () => getOrm().normalizeD1Bindings, enumerable: true, configurable: true },
  runCloudMigration: { get: () => getOrm().runCloudMigration, enumerable: true, configurable: true },
  waitForDatabaseConnection: { get: () => getOrm().waitForDatabaseConnection, enumerable: true, configurable: true },
  freeStaleMigrationLock: { get: () => getOrm().freeStaleMigrationLock, enumerable: true, configurable: true },
  getMigrationStatus: { get: () => getOrm().getMigrationStatus, enumerable: true, configurable: true },
  studio: { get: () => require('./core/studio'), enumerable: true, configurable: true },
  startStudio: { get: () => require('./core/studio').startStudio, enumerable: true, configurable: true },
  getTelemetrySnapshot: { get: () => require('./core/studio').getTelemetrySnapshot, enumerable: true, configurable: true },

  // Cascading Middleware & Layouts
  cascading: { get: () => require('./src/routing/cascading'), enumerable: true, configurable: true },

  // SSR Streaming
  ssr: { get: () => require('./core/ssr'), enumerable: true, configurable: true },
  renderStream: { get: () => require('./core/ssr').renderStream, enumerable: true, configurable: true },
  createHtmlStream: { get: () => require('./core/ssr').createHtmlStream, enumerable: true, configurable: true },

  // Static Site Export & Prerendering
  exportStaticSite: { get: () => require('./core/export').exportStaticSite, enumerable: true, configurable: true },
  discoverExportRoutes: { get: () => require('./core/export').discoverExportRoutes, enumerable: true, configurable: true },
  urlToFilePath: { get: () => require('./core/export').urlToFilePath, enumerable: true, configurable: true },
  generateSitemapXml: { get: () => require('./core/export').generateSitemapXml, enumerable: true, configurable: true },
  copyDirRecursive: { get: () => require('./core/export').copyDirRecursive, enumerable: true, configurable: true },

  // Server-Sent Events (SSE) Streaming
  sse: { get: () => require('./core/sse'), enumerable: true, configurable: true },
  createSseStream: { get: () => require('./core/sse').createSseStream, enumerable: true, configurable: true },
  ServerSentEventsStream: { get: () => require('./core/sse').ServerSentEventsStream, enumerable: true, configurable: true },

  // AI & LLM Text / NDJSON Streaming
  stream: { get: () => require('./core/stream'), enumerable: true, configurable: true },
  streamText: { get: () => require('./core/stream').streamText, enumerable: true, configurable: true },
  streamJson: { get: () => require('./core/stream').streamJson, enumerable: true, configurable: true },
  TextStreamController: { get: () => require('./core/stream').TextStreamController, enumerable: true, configurable: true },

  /** Event bus / plugin shell / view resolver / flows (`kernel.createApp` is distinct from SSR `createApp`) */
  kernel: { get: () => require('./core/kernel'), enumerable: true, configurable: true },

  // Authentication & OAuth
  auth: { get: () => require('./core/auth'), enumerable: true, configurable: true },
  createAuth: { get: () => require('./core/auth').createAuth, enumerable: true, configurable: true },
  quickAuth: { get: () => require('./core/auth').quickAuth, enumerable: true, configurable: true },

  // 2FA / TOTP (RFC 6238, RFC 4226, RFC 4648)
  totp: { get: () => require('./core/auth/totp'), enumerable: true, configurable: true },
  base32Encode: { get: () => require('./core/auth/totp').base32Encode, enumerable: true, configurable: true },
  base32Decode: { get: () => require('./core/auth/totp').base32Decode, enumerable: true, configurable: true },
  generateTotpSecret: { get: () => require('./core/auth/totp').generateTotpSecret, enumerable: true, configurable: true },
  generateHotp: { get: () => require('./core/auth/totp').generateHotp, enumerable: true, configurable: true },
  verifyHotp: { get: () => require('./core/auth/totp').verifyHotp, enumerable: true, configurable: true },
  generateTotp: { get: () => require('./core/auth/totp').generateTotp, enumerable: true, configurable: true },
  verifyTotp: { get: () => require('./core/auth/totp').verifyTotp, enumerable: true, configurable: true },
  generateTotpUri: { get: () => require('./core/auth/totp').generateTotpUri, enumerable: true, configurable: true },
  generateTotpQrSvg: { get: () => require('./core/auth/totp').generateTotpQrSvg, enumerable: true, configurable: true },
  generateTotpQrDataUri: { get: () => require('./core/auth/totp').generateTotpQrDataUri, enumerable: true, configurable: true },
  generateRecoveryCodes: { get: () => require('./core/auth/totp').generateRecoveryCodes, enumerable: true, configurable: true },
  hashRecoveryCode: { get: () => require('./core/auth/totp').hashRecoveryCode, enumerable: true, configurable: true },
  verifyRecoveryCode: { get: () => require('./core/auth/totp').verifyRecoveryCode, enumerable: true, configurable: true },
  createTotpSetup: { get: () => require('./core/auth/totp').createTotpSetup, enumerable: true, configurable: true },
  createQrMatrix: { get: () => require('./core/auth/totp').createQrMatrix, enumerable: true, configurable: true },
  generateQrSvg: { get: () => require('./core/auth/qrcode').generateQrSvg, enumerable: true, configurable: true },
  generateQrDataUri: { get: () => require('./core/auth/qrcode').generateQrDataUri, enumerable: true, configurable: true },
  createAuthMiddleware: { get: () => require('./core/auth').createAuthMiddleware, enumerable: true, configurable: true },
  setupAuthMiddleware: { get: () => require('./core/auth').setupAuthMiddleware, enumerable: true, configurable: true },
  getClientIp: { get: () => require('./core/utils/ip').getClientIp, enumerable: true, configurable: true },
  parseUserAgent: { get: () => require('./core/auth').parseUserAgent, enumerable: true, configurable: true },
  sessions: { get: () => require('./core/auth').sessions, enumerable: true, configurable: true },
  SessionManager: { get: () => require('./core/auth').SessionManager, enumerable: true, configurable: true },
  createKnexSessionTracker: { get: () => require('./core/auth').createKnexSessionTracker, enumerable: true, configurable: true },
  createMemorySessionTracker: { get: () => require('./core/auth').createMemorySessionTracker, enumerable: true, configurable: true },
  createKvSessionTracker: { get: () => require('./core/auth').createKvSessionTracker, enumerable: true, configurable: true },
  createRedisSessionStore: { get: () => require('./core/auth').createRedisSessionStore, enumerable: true, configurable: true },
  createRedisSessionTracker: { get: () => require('./core/auth').createRedisSessionTracker, enumerable: true, configurable: true },
  RedisSessionStore: { get: () => require('./core/auth').RedisSessionStore, enumerable: true, configurable: true },
  createMiniRedisClient: { get: () => require('./core/auth').createMiniRedisClient, enumerable: true, configurable: true },
  normalizeServerlessPoolConfig: { get: () => require('./core/orm').normalizeServerlessPoolConfig, enumerable: true, configurable: true },
  isServerlessEnvironment: { get: () => require('./core/orm').isServerlessEnvironment, enumerable: true, configurable: true },

  // Validation
  validation: { get: () => require('./core/validation'), enumerable: true, configurable: true },

  // Background jobs & queue
  queue: { get: () => require('./core/queue'), enumerable: true, configurable: true },
  createQueueManager: { get: () => require('./core/queue').createQueueManager, enumerable: true, configurable: true },
  QueueManager: { get: () => require('./core/queue').QueueManager, enumerable: true, configurable: true },
  TaskScheduler: { get: () => require('./core/queue').TaskScheduler, enumerable: true, configurable: true },
  CronExpression: { get: () => require('./core/queue').CronExpression, enumerable: true, configurable: true },
  parseCron: { get: () => require('./core/queue').parseCron, enumerable: true, configurable: true },
  isValidCron: { get: () => require('./core/queue').isValidCron, enumerable: true, configurable: true },
  SqsQueueAdapter: { get: () => require('./core/queue').SqsQueueAdapter, enumerable: true, configurable: true },
  PubSubQueueAdapter: { get: () => require('./core/queue').PubSubQueueAdapter, enumerable: true, configurable: true },

  // Schema-driven CMS core (framework-agnostic)
  content: { get: () => require('./core/content'), enumerable: true, configurable: true },

  // Dev live reload & bundler
  createDevReloadHub: { get: () => require('./src/dev-reload').createDevReloadHub, enumerable: true, configurable: true },
  createDevBundler: { get: () => require('./src/bundle').createDevBundler, enumerable: true, configurable: true },
  buildBundle: { get: () => require('./src/bundle').buildBundle, enumerable: true, configurable: true },
  generateManifest: { get: () => require('./src/bundle').generateManifest, enumerable: true, configurable: true },
  createManifestPlugin: { get: () => require('./src/bundle').createManifestPlugin, enumerable: true, configurable: true },
  findDefaultEntryPoints: { get: () => require('./src/bundle').findDefaultEntryPoints, enumerable: true, configurable: true },
  findPageEntryPoints: { get: () => require('./src/bundle').findPageEntryPoints, enumerable: true, configurable: true },

  // Dev & DX Tooling
  dev: { get: () => require('./src/dev'), enumerable: true, configurable: true },
  formatDevBanner: { get: () => require('./src/dev').formatDevBanner, enumerable: true, configurable: true },
  printDevBanner: { get: () => require('./src/dev').printDevBanner, enumerable: true, configurable: true },
  formatRouteTable: { get: () => require('./src/dev').formatRouteTable, enumerable: true, configurable: true },
  createDevProfilerMiddleware: { get: () => require('./src/dev').createDevProfilerMiddleware, enumerable: true, configurable: true },
  generateTypes: { get: () => require('./src/dev/typegen').generateTypes, enumerable: true, configurable: true },
  typegen: { get: () => require('./src/dev/typegen'), enumerable: true, configurable: true },
  generateClient: { get: () => require('./src/dev/client-gen').generateClient, enumerable: true, configurable: true },
  createWebspressoClient: { get: () => require('./src/dev/client-gen').createWebspressoClient, enumerable: true, configurable: true },
  WebspressoClientError: { get: () => require('./src/dev/client-gen').WebspressoClientError, enumerable: true, configurable: true },

  // Webhooks plugin
  webhooks: { get: () => require('./plugins/webhooks'), enumerable: true, configurable: true },
  webhooksPlugin: { get: () => require('./plugins/webhooks').webhooksPlugin, enumerable: true, configurable: true },

  // Mail & Mailable (AdonisJS & Django-inspired)
  mail: { get: () => require('./core/mail'), enumerable: true, configurable: true },
  Mailable: { get: () => require('./core/mail').Mailable, enumerable: true, configurable: true },
  createMailer: { get: () => require('./core/mail').createMailer, enumerable: true, configurable: true },
  Mailer: { get: () => require('./core/mail').Mailer, enumerable: true, configurable: true },
  MemoryTransport: { get: () => require('./core/mail').MemoryTransport, enumerable: true, configurable: true },
  ConsoleTransport: { get: () => require('./core/mail').ConsoleTransport, enumerable: true, configurable: true },
  FileTransport: { get: () => require('./core/mail').FileTransport, enumerable: true, configurable: true },

  // Commands & CLI (Django manage.py & Adonis Ace-inspired)
  commands: { get: () => require('./core/commands'), enumerable: true, configurable: true },
  defineCommand: { get: () => require('./core/commands').defineCommand, enumerable: true, configurable: true },
  createCommandRegistry: { get: () => require('./core/commands').createCommandRegistry, enumerable: true, configurable: true },
  executeCommand: { get: () => require('./core/commands').executeCommand, enumerable: true, configurable: true },

  // Row Level Security (RLS) plugin
  rlsPlugin: { get: () => require('./plugins/rls').rlsPlugin, enumerable: true, configurable: true },
  createRlsMiddleware: { get: () => require('./plugins/rls').createRlsMiddleware, enumerable: true, configurable: true },

  // Upload plugin & S3 / R2 / GCS Providers
  uploadPlugin: { get: () => require('./plugins/upload').uploadPlugin, enumerable: true, configurable: true },
  createLocalFileProvider: { get: () => require('./plugins/upload').createLocalFileProvider, enumerable: true, configurable: true },
  createR2FileProvider: { get: () => require('./plugins/upload').createR2FileProvider, enumerable: true, configurable: true },
  createS3FileProvider: { get: () => require('./plugins/upload').createS3FileProvider, enumerable: true, configurable: true },
  createGcsFileProvider: { get: () => require('./plugins/upload').createGcsFileProvider, enumerable: true, configurable: true },

  // API Docs & Swagger / Scalar Plugin
  swaggerPlugin: { get: () => require('./plugins/swagger').swaggerPlugin, enumerable: true, configurable: true },
  openapiPlugin: { get: () => require('./plugins/swagger').openapiPlugin, enumerable: true, configurable: true },
  apiDocsPlugin: { get: () => require('./plugins/swagger').apiDocsPlugin, enumerable: true, configurable: true },
  buildSwaggerUiHtml: { get: () => require('./plugins/swagger').buildSwaggerUiHtml, enumerable: true, configurable: true },
  buildScalarUiHtml: { get: () => require('./plugins/swagger').buildScalarUiHtml, enumerable: true, configurable: true },

  // Structured Cloud Logging
  logger: { get: () => require('./core/logger'), enumerable: true, configurable: true },
  createLogger: { get: () => require('./core/logger').createLogger, enumerable: true, configurable: true },
  createLogMiddleware: { get: () => require('./core/logger').createLogMiddleware, enumerable: true, configurable: true },
  CloudLogger: { get: () => require('./core/logger').CloudLogger, enumerable: true, configurable: true },
  extractTraceContext: { get: () => require('./core/logger').extractTraceContext, enumerable: true, configurable: true },

  // Rate Limiting (Core & Plugin)
  rateLimit: { get: () => require('./core/rate-limit').rateLimit, enumerable: true, configurable: true },
  createRateLimiter: { get: () => require('./core/rate-limit').createRateLimiter, enumerable: true, configurable: true },
  RateLimiter: { get: () => require('./core/rate-limit').RateLimiter, enumerable: true, configurable: true },
  MemoryRateLimitStore: { get: () => require('./core/rate-limit').MemoryRateLimitStore, enumerable: true, configurable: true },
  RedisRateLimitStore: { get: () => require('./core/rate-limit').RedisRateLimitStore, enumerable: true, configurable: true },
  rateLimitPlugin: { get: () => require('./plugins/rate-limit').rateLimitPlugin, enumerable: true, configurable: true },

  // Security Shield Plugin (Core & Plugin)
  securityPlugin: { get: () => require('./plugins/security').securityPlugin, enumerable: true, configurable: true },
  createSecurityHeadersMiddleware: { get: () => require('./plugins/security').createSecurityHeadersMiddleware, enumerable: true, configurable: true },
  createFirewallMiddleware: { get: () => require('./plugins/security').createFirewallMiddleware, enumerable: true, configurable: true },
  FirewallManager: { get: () => require('./plugins/security').FirewallManager, enumerable: true, configurable: true },
  IncidentRecorder: { get: () => require('./plugins/security').IncidentRecorder, enumerable: true, configurable: true },
  auditSecurityPosture: { get: () => require('./plugins/security').auditSecurityPosture, enumerable: true, configurable: true },

  // Feature Flags & Canary Traffic Splitter (Core)
  flags: { get: () => require('./core/flags'), enumerable: true, configurable: true },
  FeatureFlagManager: { get: () => require('./core/flags').FeatureFlagManager, enumerable: true, configurable: true },
  createFeatureFlagManager: { get: () => require('./core/flags').createFeatureFlagManager, enumerable: true, configurable: true },
  MemoryFlagStore: { get: () => require('./core/flags').MemoryFlagStore, enumerable: true, configurable: true },
  evaluateFlag: { get: () => require('./core/flags').evaluateFlag, enumerable: true, configurable: true },
  getBucket: { get: () => require('./core/flags').getBucket, enumerable: true, configurable: true },

  // Interactive REPL Console (Core)
  repl: { get: () => require('./core/console'), enumerable: true, configurable: true },
  startConsole: { get: () => require('./core/console').startConsole, enumerable: true, configurable: true },
  buildConsoleContext: { get: () => require('./core/console').buildConsoleContext, enumerable: true, configurable: true },
  evaluateInConsole: { get: () => require('./core/console').evaluateInConsole, enumerable: true, configurable: true },
});

// Exports declared in index.d.ts that were previously only reachable through submodules
Object.defineProperties(module.exports, {
  // Services helpers declared in index.d.ts
  createServiceRegistryAsync: { get: () => require('./core/services').createServiceRegistryAsync, enumerable: true, configurable: true },
  composeMiddleware: { get: () => require('./core/services').composeMiddleware, enumerable: true, configurable: true },
  loadModuleSync: { get: () => require('./core/services').loadModuleSync, enumerable: true, configurable: true },
  loadModuleAsync: { get: () => require('./core/services').loadModuleAsync, enumerable: true, configurable: true },
  extractModuleExport: { get: () => require('./core/services').extractModuleExport, enumerable: true, configurable: true },
  createServiceValidationError: { get: () => require('./core/services').createServiceValidationError, enumerable: true, configurable: true },
  normalizeValidationIssues: { get: () => require('./core/services').normalizeValidationIssues, enumerable: true, configurable: true },
  // App context accessors
  getMailer: { get: () => require('./core/context/app-context').getMailer, enumerable: true, configurable: true },
  hasMailer: { get: () => require('./core/context/app-context').hasMailer, enumerable: true, configurable: true },
  getQueue: { get: () => require('./core/context/app-context').getQueue, enumerable: true, configurable: true },
  hasQueue: { get: () => require('./core/context/app-context').hasQueue, enumerable: true, configurable: true },
  // Utilities
  randomTimestampedId: { get: () => require('./core/utils').randomTimestampedId, enumerable: true, configurable: true },
  // Studio
  createStudioApp: { get: () => require('./core/studio').createStudioApp, enumerable: true, configurable: true },
  // Ambient transactions & ORM cache
  runWithAmbientTransaction: { get: () => require('./core/orm').runWithAmbientTransaction, enumerable: true, configurable: true },
  getAmbientTransaction: { get: () => require('./core/orm').getAmbientTransaction, enumerable: true, configurable: true },
  hasAmbientTransaction: { get: () => require('./core/orm').hasAmbientTransaction, enumerable: true, configurable: true },
  onTransactionCommit: { get: () => require('./core/orm/transaction').onTransactionCommit, enumerable: true, configurable: true },
  createMemoryCacheProvider: { get: () => require('./core/orm').createMemoryCacheProvider, enumerable: true, configurable: true },
  // Feature flag hashing
  fnv1a: { get: () => require('./core/flags/hasher').fnv1a, enumerable: true, configurable: true },
  // Upload maintenance
  scanOrphanedUploads: { get: () => require('./plugins/upload').scanOrphanedUploads, enumerable: true, configurable: true },
  pruneOrphanedUploads: { get: () => require('./plugins/upload').pruneOrphanedUploads, enumerable: true, configurable: true },
  // Queue jobs, adapters and cron
  Job: { get: () => require('./core/queue').Job, enumerable: true, configurable: true },
  MemoryQueueAdapter: { get: () => require('./core/queue').MemoryQueueAdapter, enumerable: true, configurable: true },
  DatabaseQueueAdapter: { get: () => require('./core/queue').DatabaseQueueAdapter, enumerable: true, configurable: true },
  RedisQueueAdapter: { get: () => require('./core/queue').RedisQueueAdapter, enumerable: true, configurable: true },
  WaitUntilQueueAdapter: { get: () => require('./core/queue').WaitUntilQueueAdapter, enumerable: true, configurable: true },
  CloudflareQueueAdapter: { get: () => require('./core/queue').CloudflareQueueAdapter, enumerable: true, configurable: true },
  resolveCronAlias: { get: () => require('./core/queue').resolveCronAlias, enumerable: true, configurable: true },
  // Cron aliases
  CRON_ALIASES: { get: () => require('./core/queue/cron').CRON_ALIASES, enumerable: true, configurable: true },
  // OAuth, magic link and session helpers
  generatePKCE: { get: () => require('./core/auth').generatePKCE, enumerable: true, configurable: true },
  createSignedState: { get: () => require('./core/auth').createSignedState, enumerable: true, configurable: true },
  verifySignedState: { get: () => require('./core/auth').verifySignedState, enumerable: true, configurable: true },
  buildMagicLinkUrl: { get: () => require('./core/auth').buildMagicLinkUrl, enumerable: true, configurable: true },
  formatMagicLinkHtml: { get: () => require('./core/auth').formatMagicLinkHtml, enumerable: true, configurable: true },
  createMagicLinkVerifyMiddleware: { get: () => require('./core/auth').createMagicLinkVerifyMiddleware, enumerable: true, configurable: true },
  createMagicLinkRequestHandler: { get: () => require('./core/auth').createMagicLinkRequestHandler, enumerable: true, configurable: true },
  createUserSessionsTable: { get: () => require('./core/auth').createUserSessionsTable, enumerable: true, configurable: true },
  dropUserSessionsTable: { get: () => require('./core/auth').dropUserSessionsTable, enumerable: true, configurable: true },
  createListSessionsHandler: { get: () => require('./core/auth').createListSessionsHandler, enumerable: true, configurable: true },
  createRevokeSessionHandler: { get: () => require('./core/auth').createRevokeSessionHandler, enumerable: true, configurable: true },
  magicLink: { get: () => require('./core/auth').magicLink, enumerable: true, configurable: true },
  // Metrics
  setupMetricsMiddleware: { get: () => require('./core/metrics').setupMetricsMiddleware, enumerable: true, configurable: true },
  Counter: { get: () => require('./core/metrics').Counter, enumerable: true, configurable: true },
  Gauge: { get: () => require('./core/metrics').Gauge, enumerable: true, configurable: true },
  Histogram: { get: () => require('./core/metrics').Histogram, enumerable: true, configurable: true },
  sseStream: { get: () => require('./core/sse/stream'), enumerable: true, configurable: true },
  // Datastar Client Behavior Layer & SSR Fragments (core/client)
  client: { get: () => require('./core/client'), enumerable: true, configurable: true },
  defineController: { get: () => require('./core/client').defineController, enumerable: true, configurable: true },
  defineClientService: { get: () => require('./core/client').defineClientService, enumerable: true, configurable: true },
  createClientServiceRegistry: { get: () => require('./core/client').createClientServiceRegistry, enumerable: true, configurable: true },
  createClientHostManager: { get: () => require('./core/client').createClientHostManager, enumerable: true, configurable: true },
  deriveControllerNameFromPath: { get: () => require('./core/client').deriveControllerNameFromPath, enumerable: true, configurable: true },
  createClientRuntime: { get: () => require('./core/client').createClientRuntime, enumerable: true, configurable: true },
  bootClient: { get: () => require('./core/client').bootClient, enumerable: true, configurable: true },
  createLiteClientRuntime: { get: () => require('./core/client').createLiteClientRuntime, enumerable: true, configurable: true },
  bootLiteClient: { get: () => require('./core/client').bootLiteClient, enumerable: true, configurable: true },
  createControllerRuntime: { get: () => require('./core/client').createControllerRuntime, enumerable: true, configurable: true },
  ClientRequestError: { get: () => require('./core/client').ClientRequestError, enumerable: true, configurable: true },
  createApiClient: { get: () => require('./core/client').createApiClient, enumerable: true, configurable: true },
  createFormHandle: { get: () => require('./core/client').createFormHandle, enumerable: true, configurable: true },
  parseFormElement: { get: () => require('./core/client').parseFormElement, enumerable: true, configurable: true },
  createFragmentCoordinator: { get: () => require('./core/client').createFragmentCoordinator, enumerable: true, configurable: true },
  defineFragment: { get: () => require('./core/client/server-fragments').defineFragment, enumerable: true, configurable: true },
  apiResult: { get: () => require('./core/client/server-fragments').apiResult, enumerable: true, configurable: true },
  isApiResultEnvelope: { get: () => require('./core/client/server-fragments').isApiResultEnvelope, enumerable: true, configurable: true },
  sendApiResult: { get: () => require('./core/client/server-fragments').sendApiResult, enumerable: true, configurable: true },
  createDatastarAdapter: { get: () => require('./core/client').createDatastarAdapter, enumerable: true, configurable: true },
  createClientDebugger: { get: () => require('./core/client').createClientDebugger, enumerable: true, configurable: true },
  defaultStorage: { get: () => require('./core/client').defaultStorage, enumerable: true, configurable: true },
  createClientStorage: { get: () => require('./core/client').createClientStorage, enumerable: true, configurable: true },
  watch: { get: () => require('./core/client').watch, enumerable: true, configurable: true },
  mountDevtool: { get: () => require('./core/client').mountDevtool, enumerable: true, configurable: true },
  CLIENT_I18N_ELEMENT_ID: { get: () => require('./core/client').CLIENT_I18N_ELEMENT_ID, enumerable: true, configurable: true },
  isValidBcp47Locale: { get: () => require('./core/client').isValidBcp47Locale, enumerable: true, configurable: true },
  readDomI18n: { get: () => require('./core/client').readDomI18n, enumerable: true, configurable: true },
  createClientI18n: { get: () => require('./core/client').createClientI18n, enumerable: true, configurable: true },
});
