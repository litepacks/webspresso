/**
 * Webspresso ESM entrypoint
 *
 * Preserves lazy-loading semantics of index.js by forwarding factory and helper
 * functions lazily, while exposing core namespaces and error classes directly
 * for native `import { ... } from 'webspresso'` usage in Node.js ESM.
 */
import cjs from './index.js';

export default cjs;

// Core namespaces & error classes (lightweight direct bindings)
export const {
  zdb,
  z,
  zod,
  errors,
  RouteTable,
  WebspressoError,
  HttpError,
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  MethodNotAllowedError,
  ConflictError,
  PayloadTooLargeError,
  UnsupportedMediaTypeError,
  UnprocessableEntityError,
  TooManyRequestsError,
  ValidationError,
  SecurityError,
  RequestTimeoutError,
  RequestAbortedError,
  ServiceUnavailableError,
  GatewayTimeoutError,
  ConfigurationError,
  PluginError,
  RequestError,
  RouterError,
  RouteNotFoundError,
  RouteGenerationError,
  OrmError,
  UniqueConstraintError,
  ForeignKeyError,
  NotNullError,
  OptimisticLockError,
  normalizeError,
  toErrorResponseObject,
  renderDevErrorHtml,
} = cjs;

// Core application, routing, ORM, service, and client-behavior helpers (lazy forwarding)
export const createApp = (...args) => cjs.createApp(...args);
export const createCoreApp = (...args) => cjs.createCoreApp(...args);
export const createDatabase = (...args) => cjs.createDatabase(...args);
export const defineModel = (...args) => cjs.defineModel(...args);
export const defineService = (...args) => cjs.defineService(...args);
export const definePage = (...args) => cjs.definePage(...args);
export const defineApi = (...args) => cjs.defineApi(...args);
export const defineModule = (...args) => cjs.defineModule(...args);
export const defineFragment = (...args) => cjs.defineFragment(...args);
export const apiResult = (...args) => cjs.apiResult(...args);
export const sendApiResult = (...args) => cjs.sendApiResult(...args);
export const createServiceRegistry = (...args) => cjs.createServiceRegistry(...args);
export const createServiceRegistryAsync = (...args) => cjs.createServiceRegistryAsync(...args);
export const createAuth = (...args) => cjs.createAuth(...args);
export const scanRoutes = (...args) => cjs.scanRoutes(...args);
export const compileRouteTable = (...args) => cjs.compileRouteTable(...args);
export const lazyPlugin = (...args) => cjs.lazyPlugin(...args);

// Ambient context hooks (lazy forwarding)
export const useContext = (...args) => cjs.useContext(...args);
export const useDb = (...args) => cjs.useDb(...args);
export const useAuth = (...args) => cjs.useAuth(...args);
export const useUser = (...args) => cjs.useUser(...args);
export const useService = (...args) => cjs.useService(...args);
export const useLogger = (...args) => cjs.useLogger(...args);
export const useReq = (...args) => cjs.useReq(...args);
export const useRes = (...args) => cjs.useRes(...args);
export const useParams = (...args) => cjs.useParams(...args);
export const useQuery = (...args) => cjs.useQuery(...args);
export const useQueue = (...args) => cjs.useQueue(...args);
export const useCache = (...args) => cjs.useCache(...args);
export const useBreaker = (...args) => cjs.useBreaker(...args);
export const useTransaction = (...args) => cjs.useTransaction(...args);
export const withContext = (...args) => cjs.withContext(...args);
export const runWithContext = (...args) => cjs.runWithContext(...args);

// Resilience, caching, logging, queues, realtime, streaming (lazy forwarding)
export const retry = (...args) => cjs.retry(...args);
export const withRetry = (...args) => cjs.withRetry(...args);
export const withTimeout = (...args) => cjs.withTimeout(...args);
export const createCircuitBreaker = (...args) => cjs.createCircuitBreaker(...args);
export const createLogger = (...args) => cjs.createLogger(...args);
export const createQueueManager = (...args) => cjs.createQueueManager(...args);
export const createLruCache = (...args) => cjs.createLruCache(...args);
export const createTaggedLruCache = (...args) => cjs.createTaggedLruCache(...args);
export const createRateLimiter = (...args) => cjs.createRateLimiter(...args);
export const createFeatureFlagManager = (...args) => cjs.createFeatureFlagManager(...args);
export const createSecretManager = (...args) => cjs.createSecretManager(...args);
export const createMetricsRegistry = (...args) => cjs.createMetricsRegistry(...args);
export const createRealtime = (...args) => cjs.createRealtime(...args);
export const createEventDispatcher = (...args) => cjs.createEventDispatcher(...args);
export const renderStream = (...args) => cjs.renderStream(...args);
export const createCustomTemplateAdapter = (...args) => cjs.createCustomTemplateAdapter(...args);
export const createNunjucksAdapter = (...args) => cjs.createNunjucksAdapter(...args);
export const streamText = (...args) => cjs.streamText(...args);
export const streamJson = (...args) => cjs.streamJson(...args);

// Official plugins (lazy forwarding — never triggers optional peer dependencies on import)
export const adminPanelPlugin = (...args) => cjs.adminPanelPlugin(...args);
export const mcpPlugin = (...args) => cjs.mcpPlugin(...args);
export const polarPlugin = (...args) => cjs.polarPlugin(...args);
export const fileManagerPlugin = (...args) => cjs.fileManagerPlugin(...args);
export const realtimePlugin = (...args) => cjs.realtimePlugin(...args);
export const webhooksPlugin = (...args) => cjs.webhooksPlugin(...args);
export const securityPlugin = (...args) => cjs.securityPlugin(...args);
export const corsPlugin = (...args) => cjs.corsPlugin(...args);
export const csrfPlugin = (...args) => cjs.csrfPlugin(...args);
export const rateLimitPlugin = (...args) => cjs.rateLimitPlugin(...args);
export const basicAuthPlugin = (...args) => cjs.basicAuthPlugin(...args);
export const apiKeyPlugin = (...args) => cjs.apiKeyPlugin(...args);
export const auditLogPlugin = (...args) => cjs.auditLogPlugin(...args);
export const contentPlugin = (...args) => cjs.contentPlugin(...args);
export const uploadPlugin = (...args) => cjs.uploadPlugin(...args);
export const redirectPlugin = (...args) => cjs.redirectPlugin(...args);
export const siteAnalyticsPlugin = (...args) => cjs.siteAnalyticsPlugin(...args);
export const analyticsPlugin = (...args) => cjs.analyticsPlugin(...args);
export const emailPlugin = (...args) => cjs.emailPlugin(...args);
export const ormCacheAdminPlugin = (...args) => cjs.ormCacheAdminPlugin(...args);
export const restResourcePlugin = (...args) => cjs.restResourcePlugin(...args);
export const restResourcesPlugin = (...args) => cjs.restResourcesPlugin(...args);
export const xlsxPlugin = (...args) => cjs.xlsxPlugin(...args);
export const csvPlugin = (...args) => cjs.csvPlugin(...args);
export const swaggerPlugin = (...args) => cjs.swaggerPlugin(...args);
export const openapiPlugin = (...args) => cjs.openapiPlugin(...args);
export const apiDocsPlugin = (...args) => cjs.apiDocsPlugin(...args);
export const sitemapPlugin = (...args) => cjs.sitemapPlugin(...args);
export const queuePlugin = (...args) => cjs.queuePlugin(...args);
export const oauthPlugin = (...args) => cjs.oauthPlugin(...args);
export const rlsPlugin = (...args) => cjs.rlsPlugin(...args);
export const dataExchangePlugin = (...args) => cjs.dataExchangePlugin(...args);
export const schemaExplorerPlugin = (...args) => cjs.schemaExplorerPlugin(...args);
export const seoCheckerPlugin = (...args) => cjs.seoCheckerPlugin(...args);
export const recaptchaPlugin = (...args) => cjs.recaptchaPlugin(...args);
export const healthCheckPlugin = (...args) => cjs.healthCheckPlugin(...args);
