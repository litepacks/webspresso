/**
 * Webspresso - Minimal file-based SSR framework for Node.js
 */

const { createCoreApp, CoreApp } = require('./core/app');
const { resolveClientRuntime } = require('./src/client-runtime/resolve');
const { CLIENT_RUNTIME_BASE } = require('./src/client-runtime/constants');

// Lazy-loaded createApp to avoid eagerly loading Express on pure core/utility imports
let _createApp = null;
function createApp(options = {}) {
  if (!_createApp) {
    _createApp = require('./src/server').createApp;
  }
  return _createApp(options);
}
const {
  attachDbMiddleware,
  getAppContext,
  getDb,
  hasDb,
  getShutdownManager,
  hasShutdownManager,
  getServiceRegistry,
  hasServiceRegistry,
  getCache,
  hasCache,
  resetAppContext,
  setAppContext,
  requestContextStorage,
  runWithContext,
  withContext,
  getContext,
  useContext,
  useDb,
  useAuth,
  useUser,
  useLogger,
  useReq,
  useRes,
  useParams,
  useQuery,
  useService,
  useQueue,
  useCache,
  useBreaker,
  useTransaction,
} = require('./core/context');
const {
  createServiceRegistry,
  defineService,
  ServiceRegistry,
} = require('./core/services');
const { ShutdownManager, NodeHttpAdapter } = require('./core/shutdown');
const compression = require('./core/compression');
const earlyHints = require('./core/early-hints');
const limits = require('./core/limits');
const health = require('./core/health');
const cache = require('./core/cache');
const resilience = require('./core/resilience');
const errors = require('./core/errors');
const secrets = require('./core/secrets');
const metrics = require('./core/metrics');
const { 
  mountPages, 
  filePathToRoute, 
  extractMethodFromFilename,
  isRouteGroupSegment,
  stripRouteGroups,
  scanDirectory,
  loadI18n,
  createTranslator,
  detectLocale,
  parseNjkFrontmatter,
  frontmatterToPatches,
  loadNjkRouteTemplate,
  clearNjkFrontmatterCaches,
} = require('./src/file-router');
const { 
  createHelpers, 
  utils, 
  AssetManager, 
  configureAssets, 
  getAssetManager 
} = require('./src/helpers');
const cascading = require('./src/routing/cascading');
const {
  PluginManager,
  createPluginManager,
  getPluginManager,
  resetPluginManager
} = require('./core/plugins');

// Discovery, Pages, API, Modules & Routing primitives
const { definePage } = require('./src/pages/define-page');
const { defineApi } = require('./src/api/define-api');
const { defineModule } = require('./src/modules/define-module');
const { scanRoutes, discoverAppRoutes } = require('./src/discovery/scan-routes');
const { generateRouteManifest, loadRouteManifest } = require('./src/discovery/route-manifest');
const { precompileTemplates, loadPrecompiledTemplates } = require('./src/template/precompile');
const { parseFileRoute } = require('./src/discovery/file-route-parser');
const { compileRouteTable, RouteTable } = require('./src/routing/route-table');
const { mountDiscoveredRoutes } = require('./src/routing/mount-discovered-routes');

// Lazy-loaded ORM accessor
let _orm = null;
function getOrm() {
  if (!_orm) {
    _orm = require('./core/orm');
  }
  return _orm;
}

// Lazy-loaded built-in plugins
const plugins = require('./plugins');

module.exports = {
  // Main API
  createApp,
  createCoreApp,
  CoreApp,
  resolveClientRuntime,
  CLIENT_RUNTIME_BASE,

  attachDbMiddleware,
  getAppContext,
  getDb,
  hasDb,
  getShutdownManager,
  hasShutdownManager,
  getServiceRegistry,
  hasServiceRegistry,
  getCache,
  hasCache,
  resetAppContext,
  setAppContext,

  // Ambient Request & Execution Context (AsyncLocalStorage)
  context: require('./core/context'),
  appContext: require('./core/context').appContext,
  requestContext: require('./core/context').requestContext,
  requestContextStorage,
  runWithContext,
  withContext,
  getContext,
  useContext,
  useDb,
  useAuth,
  useUser,
  useLogger,
  useReq,
  useRes,
  useParams,
  useQuery,
  useService,
  useQueue,
  useCache,
  useBreaker,
  useTransaction,

  // Services Layer
  services: require('./core/services'),
  createServiceRegistry,
  defineService,
  service: defineService,
  ServiceRegistry,
  memoize: require('./core/services').memoize,
  parseTtlMs: require('./core/services').parseTtlMs,
  stableCacheKey: require('./core/services').stableCacheKey,
  sanitizeInput: require('./core/services').sanitizeInput,
  maskSensitiveData: require('./core/services').maskSensitiveData,
  discoverServices: require('./core/services').discoverServices,
  filePathToServiceName: require('./core/services').filePathToServiceName,
  toCamelCase: require('./core/services').toCamelCase,
  validateServiceInput: require('./core/services').validateServiceInput,
  executeService: require('./core/services').executeService,

  // Shutdown & Lifecycle
  ShutdownManager,
  NodeHttpAdapter,

  // HTTP Response Compression
  compression,
  supportsBrotli: compression.supportsBrotli,
  getDefaultSupportedEncodings: compression.getDefaultSupportedEncodings,
  parseAcceptEncoding: compression.parseAcceptEncoding,
  selectEncoding: compression.selectEncoding,
  isCompressible: compression.isCompressible,
  createCompressionStream: compression.createCompressionStream,
  createCompressionMiddleware: compression.createCompressionMiddleware,
  appendVary: compression.appendVary,

  // HTTP 103 Early Hints
  earlyHints,
  EXTENSION_AS_MAP: earlyHints.EXTENSION_AS_MAP,
  sendEarlyHints: earlyHints.sendEarlyHints,
  createEarlyHintsMiddleware: earlyHints.createEarlyHintsMiddleware,
  formatLink: earlyHints.formatLink,
  formatLinkHeader: earlyHints.formatLinkHeader,
  inferAsType: earlyHints.inferAsType,

  // Payload Limits & DoS Protection
  limits,
  DEFAULT_LIMITS: limits.DEFAULT_LIMITS,
  normalizeLimits: limits.normalizeLimits,
  setupLimitsMiddleware: limits.setupLimitsMiddleware,
  createLimitsMiddleware: limits.createLimitsMiddleware,
  parseByteSize: limits.parseByteSize,
  matchesPath: limits.matchesPath,
  shouldSkipBodyParser: limits.shouldSkipBodyParser,
  shouldCaptureRawBody: limits.shouldCaptureRawBody,

  // Health & Readiness Probes
  health,
  DEFAULT_HEALTH_CONFIG: health.DEFAULT_HEALTH_CONFIG,
  normalizeHealthConfig: health.normalizeHealthConfig,
  setupHealthMiddleware: health.setupHealthMiddleware,
  createHealthManager: health.createHealthManager,
  probeDatabase: health.probeDatabase,
  probeQueue: health.probeQueue,

  // High-Performance In-Memory & Tagged LRU Cache Engine & Edge CDN
  cache,
  LruCache: cache.LruCache,
  createLruCache: cache.createLruCache,
  TaggedLruCache: cache.TaggedLruCache,
  createTaggedLruCache: cache.createTaggedLruCache,
  approximateByteSize: cache.approximateByteSize,
  buildCdnCacheHeaders: cache.buildCdnCacheHeaders,
  setCdnCache: cache.setCdnCache,
  createCdnPurgeClient: cache.createCdnPurgeClient,
  bindOrmCdnPurge: cache.bindOrmCdnPurge,

  // Enterprise Resilience & Fault Tolerance (Circuit Breaker & Retry Engine)
  resilience,
  CircuitBreaker: resilience.CircuitBreaker,
  createCircuitBreaker: resilience.createCircuitBreaker,
  STATE_CLOSED: resilience.STATE_CLOSED,
  STATE_OPEN: resilience.STATE_OPEN,
  STATE_HALF_OPEN: resilience.STATE_HALF_OPEN,
  retry: resilience.retry,
  withRetry: resilience.withRetry,
  isTransientError: resilience.isTransientError,
  calculateBackoffDelay: resilience.calculateBackoffDelay,
  CircuitBreakerRegistry: resilience.CircuitBreakerRegistry,
  circuitBreakerRegistry: resilience.circuitBreakerRegistry,
  getBreaker: resilience.getBreaker,
  CircuitBreakerOpenError: resilience.CircuitBreakerOpenError,
  CircuitBreakerTimeoutError: resilience.CircuitBreakerTimeoutError,

  // Exceptions & Error Handling
  errors,
  WebspressoError: errors.WebspressoError,
  HttpError: errors.HttpError,
  BadRequestError: errors.BadRequestError,
  UnauthorizedError: errors.UnauthorizedError,
  ForbiddenError: errors.ForbiddenError,
  NotFoundError: errors.NotFoundError,
  MethodNotAllowedError: errors.MethodNotAllowedError,
  ConflictError: errors.ConflictError,
  PayloadTooLargeError: errors.PayloadTooLargeError,
  UnsupportedMediaTypeError: errors.UnsupportedMediaTypeError,
  UnprocessableEntityError: errors.UnprocessableEntityError,
  RequestTimeoutError: errors.RequestTimeoutError,
  TooManyRequestsError: errors.TooManyRequestsError,
  ServiceUnavailableError: errors.ServiceUnavailableError,
  GatewayTimeoutError: errors.GatewayTimeoutError,
  CircuitBreakerOpenError: errors.CircuitBreakerOpenError,
  CircuitBreakerTimeoutError: errors.CircuitBreakerTimeoutError,
  ValidationError: errors.ValidationError,
  ConfigurationError: errors.ConfigurationError,
  PluginError: errors.PluginError,
  SecurityError: errors.SecurityError,
  RequestError: errors.RequestError,
  RequestAbortedError: errors.RequestAbortedError,
  RouterError: errors.RouterError,
  RouteNotFoundError: errors.RouteNotFoundError,
  RouteGenerationError: errors.RouteGenerationError,
  normalizeError: errors.normalizeError,
  toErrorResponseObject: errors.toErrorResponseObject,
  
  // Router utilities (for advanced use)
  mountPages,
  filePathToRoute,
  extractMethodFromFilename,
  isRouteGroupSegment,
  stripRouteGroups,
  scanDirectory,
  loadI18n,
  createTranslator,
  detectLocale,
  parseNjkFrontmatter,
  frontmatterToPatches,
  loadNjkRouteTemplate,
  clearNjkFrontmatterCaches,
  
  // Template helpers
  createHelpers,
  utils,

  // Asset management
  AssetManager,
  configureAssets,
  getAssetManager,
  
  // Plugin system
  PluginManager,
  createPluginManager,
  getPluginManager,
  resetPluginManager,

  // Discovery, Pages, API, Modules & Routing primitives
  definePage,
  page: definePage,
  defineApi,
  api: defineApi,
  defineModule,
  module: defineModule,
  scanRoutes,
  discoverAppRoutes,
  generateRouteManifest,
  loadRouteManifest,
  precompileTemplates,
  loadPrecompiledTemplates,
  parseFileRoute,
  compileRouteTable,
  RouteTable,
  mountDiscoveredRoutes,

  // SSR Cascading Layouts & Middleware
  cascading,
  getDirectoryChain: cascading.getDirectoryChain,
  templateHasExtends: cascading.templateHasExtends,
  findCascadingMiddlewareFiles: cascading.findCascadingMiddlewareFiles,
  loadCascadingMiddlewares: cascading.loadCascadingMiddlewares,
  runMiddleware: cascading.runMiddleware,
  runMiddlewareChain: cascading.runMiddlewareChain,
  findCascadingLayouts: cascading.findCascadingLayouts,
  executeCascadingLayoutLoads: cascading.executeCascadingLayoutLoads,
  applyCascadingLayouts: cascading.applyCascadingLayouts,
  findNearestErrorBoundary: cascading.findNearestErrorBoundary,
  findNearestLoadingTemplate: cascading.findNearestLoadingTemplate,
  clearCascadingCaches: cascading.clearCascadingCaches,

  resolveMiddlewares: require('./src/routing/middleware-resolver').resolveMiddlewares,
  translateValidationIssues: require('./src/api/validation-i18n').translateValidationIssues,
  getTranslatorForRequest: require('./src/api/validation-i18n').getTranslatorForRequest,

  // HTTP Adapter & Pipeline Layer
  HttpAdapter: require('./core/http').HttpAdapter,
  ExpressHttpAdapter: require('./core/http').ExpressHttpAdapter,
  createExpressHttpAdapter: require('./core/http').createExpressHttpAdapter,
  HonoHttpAdapter: require('./core/http').HonoHttpAdapter,
  createHonoHttpAdapter: require('./core/http').createHonoHttpAdapter,
  runMiddlewares: require('./core/http').runMiddlewares,
  createPipelineRunner: require('./core/http').createPipelineRunner,
  enrichRouteError: require('./core/http').enrichRouteError,
  executeApiPipeline: require('./core/http').executeApiPipeline,
  executePagePipeline: require('./core/http').executePagePipeline,

  // Authentication & Verification
  authenticateRequest: require('./core/auth').authenticateRequest,

  // Forms & Flash subsystem (AdonisJS & Django-inspired)
  createFlashMiddleware: require('./core/forms').createFlashMiddleware,
  normalizeErrors: require('./core/forms').normalizeErrors,
  renderField: require('./core/forms').renderField,
  renderFormFor: require('./core/forms').renderFormFor,

  // Authorization & Policies (AdonisJS Bouncer & Django Permissions-inspired)
  Bouncer: require('./core/auth/bouncer').Bouncer,
  createBouncer: require('./core/auth/bouncer').createBouncer,
  createBouncerMiddleware: require('./core/auth/bouncer').createBouncerMiddleware,
  definePolicy: require('./core/auth/policy').definePolicy,
  defineGate: require('./core/auth/policy').defineGate,
  can: require('./core/auth/policy').can,
  cannot: require('./core/auth/policy').cannot,
  authorize: require('./core/auth/policy').authorize,

  // Decoupled Events & Signals (AdonisJS Events & Django Signals-inspired)
  EventDispatcher: require('./core/events').EventDispatcher,
  createEventDispatcher: require('./core/events').createEventDispatcher,
  events: require('./core/events').events,
  Signal: require('./core/events').Signal,
  defineSignal: require('./core/events').defineSignal,
  defineListener: require('./core/events').defineListener,
  loadListeners: require('./core/events').loadListeners,

  // Shared Fetch, Crypto & HTML Utilities
  fetchWithTimeout: require('./core/utils/fetch').fetchWithTimeout,
  safeCompare: require('./core/utils/crypto').safeCompare,
  sha256: require('./core/utils/crypto').sha256,
  hmacSha256: require('./core/utils/crypto').hmacSha256,
  randomToken: require('./core/utils/crypto').randomToken,
  randomId: require('./core/utils/crypto').randomId,
  base64UrlEncode: require('./core/utils/crypto').base64UrlEncode,
  base64UrlDecode: require('./core/utils/crypto').base64UrlDecode,
  escapeHtml: require('./core/utils/html').escapeHtml,
  unescapeHtml: require('./core/utils/html').unescapeHtml,
  walkDirectory: require('./core/utils/fs').walkDirectory,
  walkDirectoryDetailed: require('./core/utils/fs').walkDirectoryDetailed,
  stripTrailingSlash: require('./core/utils/url').stripTrailingSlash,
  ensureLeadingSlash: require('./core/utils/url').ensureLeadingSlash,
  ensureTrailingSlash: require('./core/utils/url').ensureTrailingSlash,
  stripLeadingSlash: require('./core/utils/url').stripLeadingSlash,
  joinUrl: require('./core/utils/url').joinUrl,
  escapeRegExp: require('./core/utils/regex').escapeRegExp,
  escapeRegex: require('./core/utils/regex').escapeRegExp,
  globToRegExp: require('./core/utils/regex').globToRegExp,
  parseDurationSec: require('./core/utils/time').parseDurationSec,
  parseDuration: require('./core/utils/time').parseDurationSec,
  parseDurationMs: require('./core/utils/time').parseDurationMs,
  sleep: require('./core/utils/time').sleep,
  safeJsonParse: require('./core/utils/json').safeJsonParse,
  safeJsonStringify: require('./core/utils/json').safeJsonStringify,
  isValidJson: require('./core/utils/json').isValidJson,
  toSnakeCase: require('./core/utils/string').toSnakeCase,
  snakeToCamel: require('./core/utils/string').snakeToCamel,
  camelToSnake: require('./core/utils/string').camelToSnake,
  toKebabCase: require('./core/utils/string').toKebabCase,
  toPascalCase: require('./core/utils/string').toPascalCase,
  ensureArray: require('./core/utils/object').ensureArray,
  pick: require('./core/utils/object').pick,
  omit: require('./core/utils/object').omit,
  deepClone: require('./core/utils/object').deepClone,

  // Timeout Utilities & Middleware
  DEFAULT_TIMEOUTS: require('./core/utils/timeout').DEFAULT_TIMEOUTS,
  normalizeTimeouts: require('./core/utils/timeout').normalizeTimeouts,
  withTimeout: require('./core/utils/timeout').withTimeout,
  createTimeoutMiddleware: require('./core/utils/timeout').createTimeoutMiddleware,
  TimeoutError: require('./core/utils/timeout').TimeoutError,

  // Native Cloud & Kubernetes Health & Readiness Probes
  health,
  normalizeHealthConfig: health.normalizeHealthConfig,
  setupHealthMiddleware: health.setupHealthMiddleware,
  createHealthManager: health.createHealthManager,
  probeDatabase: health.probeDatabase,
  probeQueue: health.probeQueue,
  probeCustomChecks: health.probeCustomChecks,
  formatMb: health.formatMb,
  createEventLoopMonitor: health.createEventLoopMonitor,
  getSystemMetrics: health.getSystemMetrics,

  // Payload Limits & DoS Protection
  limits,
  normalizeLimits: limits.normalizeLimits,
  setupLimitsMiddleware: limits.setupLimitsMiddleware,
  createLimitsMiddleware: limits.createLimitsMiddleware,
  parseByteSize: limits.parseByteSize,
  PayloadTooLargeError: errors.PayloadTooLargeError,
  BadRequestError: errors.BadRequestError,

  // High-Performance In-Memory LRU & Tagged Cache
  cache,
  normalizeCacheConfig: require('./core/orm/cache').normalizeCacheConfig,
  LruCache: cache.LruCache,
  TaggedLruCache: cache.TaggedLruCache,
  createTaggedLruCache: cache.createTaggedLruCache,

  // Enterprise Resilience & Circuit Breaker Engine
  resilience,
  CircuitBreaker: resilience.CircuitBreaker,
  CircuitBreakerRegistry: resilience.CircuitBreakerRegistry,
  circuitBreakerRegistry: resilience.circuitBreakerRegistry,
  getBreaker: resilience.getBreaker,
  retry: resilience.retry,
  withRetry: resilience.withRetry,
  CircuitBreakerOpenError: resilience.CircuitBreakerOpenError,
  CircuitBreakerTimeoutError: resilience.CircuitBreakerTimeoutError,

  // Cloud Secrets Management
  secrets,
  SecretManager: secrets.SecretManager,
  createSecretManager: secrets.createSecretManager,
  loadSecrets: secrets.loadSecrets,
  resolveSecret: secrets.resolveSecret,
  SecretNotFoundError: secrets.SecretNotFoundError,

  // Cloud Metrics & Distributed Tracing
  metrics,
  MetricsRegistry: metrics.MetricsRegistry,
  createMetricsRegistry: metrics.createMetricsRegistry,
};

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
  defineFragment: { get: () => require('./core/client').defineFragment, enumerable: true, configurable: true },
  apiResult: { get: () => require('./core/client').apiResult, enumerable: true, configurable: true },
  isApiResultEnvelope: { get: () => require('./core/client').isApiResultEnvelope, enumerable: true, configurable: true },
  sendApiResult: { get: () => require('./core/client').sendApiResult, enumerable: true, configurable: true },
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
