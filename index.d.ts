/**
 * Type definitions for webspresso (CommonJS package).
 */

import type { Application, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Knex } from 'knex';
import type { ZodObject, ZodTypeAny } from 'zod';
import type { EventEmitter } from 'events';

/** Registered as createApp middlewares[name]: plain handler or (options) => handler (for middleware: ['name', options]). */
export type WebspressoRegisteredMiddleware =
  | RequestHandler
  | ((options: unknown) => RequestHandler);

// --- Express / app ---

export interface ErrorPageContext {
  fsy: Record<string, unknown>;
  locale: string;
  isDev: boolean;
  url: string;
  method: string;
  [key: string]: unknown;
}

export interface TemplateEngineAdapter {
  name: string;
  extensions: string[];
  raw?: unknown;
  render(templateName: string, context?: Record<string, unknown>, cb?: (err: Error | null, res?: string) => void): string | void;
  renderString(source: string, context?: Record<string, unknown>, opts?: Record<string, unknown>, cb?: (err: Error | null, res?: string) => void): string | void;
  addFilter(name: string, fn: (...args: any[]) => any): this | void;
  addGlobal(name: string, value: unknown): this | void;
  getFilter?(name: string): ((...args: any[]) => any) | undefined;
  getTemplate?(name: string, eagerCompile?: boolean, parentName?: string | null, ignoreMissing?: boolean, cb?: Function): unknown;
}

export type TemplateEngineFactory = (context: {
  templateDirs: string[];
  isDev: boolean;
  precompiledLoader: unknown;
}) => TemplateEngineAdapter;

export function createCustomTemplateAdapter(spec: Partial<TemplateEngineAdapter> & {
  render: TemplateEngineAdapter['render'];
}): TemplateEngineAdapter;

export function createNunjucksAdapter(templateDirs: string[], options?: Record<string, unknown>): TemplateEngineAdapter;

export interface CreateAppOptions {
  core?: CoreApp;
  pagesDir: string;
  viewsDir?: string;
  publicDir?: string;
  templateEngine?: TemplateEngineAdapter | TemplateEngineFactory;
  logging?: boolean;
  logger?: boolean | CloudLogger | LoggerOptions;
  helmet?: boolean | Record<string, unknown>;
  /**
   * Top-level Content Security Policy override (deep-merged into helmet.contentSecurityPolicy).
   * Pass `false` to disable CSP.
   */
  contentSecurityPolicy?: boolean | { reportOnly?: boolean; directives?: Record<string, unknown> };
  middlewares?: Record<string, WebspressoRegisteredMiddleware>;
  plugins?: WebspressoPlugin[];
  assets?: {
    version?: string;
    manifestPath?: string;
    prefix?: string;
    publicDir?: string;
  };
  /**
   * If truthy, route load() return values for stylesheets and scripts are promoted to pageHead
   */
  pageAssets?:
    | boolean
    | {
        enabled?: boolean;
        stylesheets?: boolean;
        scripts?: boolean;
        auto?: boolean;
      };
  /** Trust proxy configuration (default: 1) */
  trustProxy?: boolean | number | string;
  /** Hardened query parser configuration: 'simple' | false | Function | { depth?: number; parameterLimit?: number; arrayLimit?: number; allowDots?: boolean } */
  queryParser?: 'simple' | 'extended' | boolean | ((str: string) => unknown) | {
    depth?: number;
    parameterLimit?: number;
    arrayLimit?: number;
    allowDots?: boolean;
  };
  /** Cookie / session signing secret(s) for cookie-parser, signed cookies, and flash messages */
  secret?: string | string[];
  cookieSecret?: string | string[];
  session?: {
    secret?: string | string[];
    [key: string]: unknown;
  };
  cookies?: {
    secret?: string | string[];
    [key: string]: unknown;
  };
  /** Cookie/session-backed flash messages and old input options */
  flash?: {
    cookieName?: string;
    signed?: boolean;
    secret?: string | string[];
  };
  /**
   * Custom 404 / 500 / 503 handlers. File-based route errors are forwarded with `next(err)` and hit `serverError` / `timeout`.
   * When `serverError` / `timeout` is a template path, it is not used for paths under `/api` (default JSON instead).
   */
  errorPages?: {
    notFound?: string | ((req: Request, res: Response, ctx: ErrorPageContext) => unknown);
    serverError?:
      | string
      | ((err: unknown, req: Request, res: Response, ctx: ErrorPageContext) => unknown);
    timeout?: string | ((req: Request, res: Response, ctx: ErrorPageContext) => unknown);
  };
  timeout?: string | false;
  /** Global timeouts configuration across server, services, background jobs, outgoing fetch, webhooks, and shutdown */
  timeouts?: {
    request?: number | string | false;
    service?: number | string | false;
    queue?: number | string | false;
    fetch?: number | string | false;
    webhook?: number | string | false;
    shutdown?: number | string | false;
    loader?: number | string | false;
  };
  auth?: unknown;
  db?: DatabaseInstance | null;
  /** Background Job Queue: QueueManager instance, options object, or false to disable */
  queue?: QueueManager | Record<string, unknown> | boolean;
  /** Directory path to auto-discover job handlers (defaults to 'jobs' or 'src/jobs') */
  jobsDir?: string;
  /** Whether to start background queue worker automatically (default: true, false in test env) */
  queueAutoStart?: boolean;
  /** HTTP response compression options */
  compression?: boolean | CompressionOptions;
  /** HTTP 103 Early Hints options (preloads CSS/JS before SSR finish) */
  earlyHints?: boolean | (string | EarlyHintLink)[] | EarlyHintsOptions;
  /** Payload size limits and DoS protection for JSON, URL-encoded, raw, and text bodies */
  limits?: string | number | PayloadLimitsConfig;
  /** Cloud & Kubernetes Health check probes (/healthz & /readyz) */
  healthCheck?: boolean | string | HealthCheckConfig;
  /** Cloud Metrics & Distributed Tracing (/metrics) */
  metrics?: boolean | MetricsConfig;
  /** High-Performance In-Memory LRU & Tagged Cache options */
  cache?: boolean | LruCacheConfig;
  /** Shutdown and lifecycle configuration */
  shutdown?: ShutdownOptions;
  /**
   * Ahead-Of-Time (AOT) route manifest: boolean to enable/disable loading, or explicit path to manifest JSON file
   */
  routesManifest?: boolean | string;
  /**
   * Precompiled Nunjucks templates: boolean to enable/disable loading, or explicit path to compiled bundle file
   */
  precompiledTemplates?: boolean | string;
  /** Development tooling and DX options */
  dev?: {
    banner?: boolean;
    routeTable?: boolean;
    profiler?: boolean;
    nPlusOne?: boolean;
    nPlusOneThreshold?: number;
    slowQueryMs?: number;
    verbose?: boolean;
    colors?: boolean;
  };
  server?: {
    port?: number;
    shutdown?: ShutdownOptions;
    compression?: boolean | CompressionOptions;
    earlyHints?: boolean | (string | EarlyHintLink)[] | EarlyHintsOptions;
    limits?: string | number | PayloadLimitsConfig;
    healthCheck?: boolean | string | HealthCheckConfig;
    metrics?: boolean | MetricsConfig;
    cache?: boolean | LruCacheConfig;
    trustProxy?: boolean | number | string;
    queryParser?: 'simple' | 'extended' | boolean | ((str: string) => unknown) | {
      depth?: number;
      parameterLimit?: number;
      arrayLimit?: number;
      allowDots?: boolean;
    };
    [key: string]: unknown;
  };
  /** Opt-in client assets under `/__webspresso/client-runtime/*`. */
  clientRuntime?: {
    /**
     * @deprecated Internal Alpine.js runtime has been removed. Load Alpine.js via CDN or script tag in your layout template.
     */
    alpine?: boolean | Record<string, unknown>;
    swup?: boolean | Record<string, unknown>;
  };
  /** Path to services directory (auto-discovered) */
  servicesDir?: string;
  services?: {
    dir?: string;
  };
  /** Development SSE live/hot reload configuration */
  devReload?: boolean | DevReloadOptions;
  /** Client-side JS incremental bundler (esbuild context() API) */
  bundle?: boolean | DevBundlerOptions;
  setupRoutes?: (app: Application, ctx: SetupRoutesContext) => void;
  [key: string]: unknown;
}

export interface DevReloadOptions {
  enabled?: boolean;
  watch?: string[];
  watchCss?: boolean;
  watchTemplates?: boolean;
  watchPublicAll?: boolean;
  templateExtensions?: string[];
  pageExtensions?: string[];
  autoInject?: boolean;
  debounce?: number;
}

export interface DevReloadHub {
  broadcast(type: 'css' | 'full' | 'error' | 'clear-error' | string, payload?: Record<string, unknown>): void;
  close(): void;
  getClientsCount(): number;
  getWatchersCount(): number;
  getWatchedPaths(): string[];
  attachNunjucks(env: unknown): void;
  setOnTemplateChange(fn: (file?: string) => void): void;
  invalidateTemplateCache(file?: string): void;
  triggerTemplateReload(filename?: string, reason?: string): void;
  triggerCssReload(filename?: string): void;
  handleSse(req: any, res: any): void;
  handleScript(req: any, res: any): void;
  autoInjectMiddleware(req: any, res: any, next: () => void): void;
}

export interface DevBundlerOptions {
  enabled?: boolean;
  entryPoints?: string[] | Record<string, string>;
  outdir?: string;
  bundle?: boolean;
  sourcemap?: boolean;
  minify?: boolean;
  target?: string | string[];
  format?: string;
  metafile?: boolean;
  plugins?: any[];
  esbuild?: any;
  watch?: boolean;
  esbuildOptions?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface DevBundler {
  isAvailable(): boolean;
  isWatching(): boolean;
  isDisposed(): boolean;
  getEntryPoints(): string[] | Record<string, string>;
  getOutdir(): string;
  startWatch(): Promise<any>;
  rebuild(): Promise<any>;
  dispose(): Promise<void>;
  getContext(): any;
}

export interface BuildBundleResult {
  result: unknown;
  manifest: Record<string, unknown>;
  manifestPath: string;
}

export function createDevBundler(options?: DevBundlerOptions, devReloadHub?: unknown): DevBundler;
export function buildBundle(options?: DevBundlerOptions): Promise<BuildBundleResult>;
export function generateManifest(metafile: unknown, options?: unknown): Record<string, unknown>;
export function createManifestPlugin(options?: unknown): unknown;
export function findDefaultEntryPoints(cwd?: string): string[] | Record<string, string>;
export function findPageEntryPoints(cwd?: string): Record<string, string>;

export interface ServiceContext {
  req?: Request;
  res?: Response;
  db?: DatabaseInstance | null;
  fsy?: Record<string, unknown>;
  locale?: string;
  t?: unknown;
  service?: {
    <T = unknown>(name: string, input?: unknown, options?: unknown): Promise<T>;
    call?: <T = unknown>(name: string, input?: unknown, options?: unknown) => Promise<T>;
    execute?: <T = unknown>(name: string, input?: unknown, options?: unknown) => Promise<T>;
    invalidate?: (name: string, input?: unknown, ctx?: unknown) => boolean;
    clearCache?: (name?: string) => boolean;
    invalidateByTag?: (tag: string, serviceName?: string) => number | Promise<number>;
    invalidateByTags?: (tags: string | string[], serviceName?: string) => number | Promise<number>;
    invalidateTag?: (tag: string, serviceName?: string) => number | Promise<number>;
    invalidateTags?: (tags: string | string[], serviceName?: string) => number | Promise<number>;
  };
  breaker?: (name: string, options?: CircuitBreakerOptions) => CircuitBreaker;
  retry?: typeof retry;
  [key: string]: unknown;
}

export type ServiceHandler<TInput = unknown, TOutput = unknown> = (
  input: TInput,
  ctx: ServiceContext
) => Promise<TOutput> | TOutput;

export interface ServiceMiddlewareContext<TInput = unknown> {
  name: string;
  input: TInput;
  ctx: ServiceContext;
  serviceDef: ServiceDefinition<TInput, any>;
  options: unknown;
  registry: ServiceRegistry;
}

export interface ServiceBeforeContext<TInput = unknown> {
  name: string;
  input: TInput;
  ctx: ServiceContext;
  serviceDef: ServiceDefinition<TInput, any>;
  options: unknown;
}

export interface ServiceAfterContext<TInput = unknown, TOutput = unknown> {
  name: string;
  result: TOutput;
  input: TInput;
  ctx: ServiceContext;
  serviceDef: ServiceDefinition<TInput, TOutput>;
  duration: number;
  options: unknown;
}

export interface ServiceErrorContext<TInput = unknown> {
  name: string;
  error: Error;
  input: TInput;
  ctx: ServiceContext;
  serviceDef: ServiceDefinition<TInput, any>;
  duration: number;
  options: unknown;
}

export interface ServiceDefinition<TInput = unknown, TOutput = unknown> {
  schema?: import('zod').ZodType<any> | Record<string, unknown> | ((input: unknown) => unknown) | null;
  handler: ServiceHandler<TInput, TOutput>;
  metadata?: Record<string, unknown>;
  auth?: boolean | string | string[] | ((user: unknown, ctx: ServiceContext) => boolean | Promise<boolean>);
  cache?:
    | boolean
    | string
    | number
    | {
        ttl?: string | number;
        key?: string | ((input: unknown, ctx: ServiceContext) => string);
      };
  timeout?: number | string;
  transaction?: boolean;
  circuitBreaker?: boolean | string | CircuitBreakerOptions | CircuitBreaker;
  retry?: boolean | number | RetryOptions;
  before?: ((input: TInput, ctx: ServiceContext) => unknown) | Array<(input: TInput, ctx: ServiceContext) => unknown>;
  after?: ((result: TOutput, input: TInput, ctx: ServiceContext) => unknown) | Array<(result: TOutput, input: TInput, ctx: ServiceContext) => unknown>;
  onError?: ((error: Error, input: TInput, ctx: ServiceContext) => unknown) | Array<(error: Error, input: TInput, ctx: ServiceContext) => unknown>;
  middleware?: ((context: ServiceMiddlewareContext<TInput>, next: () => Promise<unknown>) => Promise<unknown>) | Array<(context: ServiceMiddlewareContext<TInput>, next: () => Promise<unknown>) => Promise<unknown>>;
  [key: string]: unknown;
}

export class ServiceRegistry {
  constructor(options?: {
    servicesDir?: string;
    isDev?: boolean;
    logger?: unknown;
    timeouts?: unknown;
    timeout?: number | string;
    lazy?: boolean;
    middlewares?: Array<(context: ServiceMiddlewareContext, next: () => Promise<unknown>) => Promise<unknown>>;
    middleware?: (context: ServiceMiddlewareContext, next: () => Promise<unknown>) => Promise<unknown>;
    before?: Array<(context: ServiceBeforeContext) => unknown> | ((context: ServiceBeforeContext) => unknown);
    after?: Array<(context: ServiceAfterContext) => unknown> | ((context: ServiceAfterContext) => unknown);
    onError?: Array<(context: ServiceErrorContext) => unknown> | ((context: ServiceErrorContext) => unknown);
    events?: unknown;
    cacheProvider?: unknown;
    cache?: unknown;
  });
  readonly services: Map<string, ServiceDefinition>;
  readonly lazyServices: Map<string, unknown>;
  readonly aliases: Map<string, string>;
  readonly middlewares: Array<(context: ServiceMiddlewareContext, next: () => Promise<unknown>) => Promise<unknown>>;
  readonly beforeHooks: Array<(context: ServiceBeforeContext) => unknown>;
  readonly afterHooks: Array<(context: ServiceAfterContext) => unknown>;
  readonly onErrorHooks: Array<(context: ServiceErrorContext) => unknown>;
  load(): this;
  loadAsync(): Promise<this>;
  register(name: string, definition: ServiceDefinition | ServiceHandler, options?: { overwrite?: boolean; aliases?: string[] }): this;
  registerLazy(
    name: string,
    loader: (() => Promise<unknown> | unknown) | string,
    options?: { overwrite?: boolean; aliases?: string[]; filePath?: string }
  ): this;
  use(middleware: (context: ServiceMiddlewareContext, next: () => Promise<unknown>) => Promise<unknown>): this;
  before(hook: (context: ServiceBeforeContext) => unknown): this;
  after(hook: (context: ServiceAfterContext) => unknown): this;
  onError(hook: (context: ServiceErrorContext) => unknown): this;
  setEventDispatcher(events: unknown): this;
  get(name: string): ServiceDefinition | undefined;
  getAsync(name: string): Promise<ServiceDefinition | undefined>;
  has(name: string): boolean;
  list(): string[];
  unregister(name: string): boolean;
  invalidate(name: string, input?: unknown, ctx?: unknown): boolean;
  clearCache(name?: string): boolean;
  clearAllCaches(): boolean;
  invalidateByTag(tag: string, serviceName?: string): number | Promise<number>;
  invalidateByTags(tags: string | string[], serviceName?: string): number | Promise<number>;
  invalidateTag?(tag: string, serviceName?: string): number | Promise<number>;
  invalidateTags?(tags: string | string[], serviceName?: string): number | Promise<number>;
  call<T = unknown>(name: string, input?: unknown, ctx?: unknown, options?: unknown): Promise<T>;
  execute<T = unknown>(name: string, input?: unknown, ctx?: unknown, options?: unknown): Promise<T>;
  reload(): this;
  reloadAsync(): Promise<this>;
}

export function createServiceRegistry(options?: {
  servicesDir?: string;
  isDev?: boolean;
  logger?: unknown;
  autoLoad?: boolean;
  lazy?: boolean;
  timeouts?: unknown;
  timeout?: number | string;
  middlewares?: Array<(context: ServiceMiddlewareContext, next: () => Promise<unknown>) => Promise<unknown>>;
  middleware?: (context: ServiceMiddlewareContext, next: () => Promise<unknown>) => Promise<unknown>;
  before?: Array<(context: ServiceBeforeContext) => unknown> | ((context: ServiceBeforeContext) => unknown);
  after?: Array<(context: ServiceAfterContext) => unknown> | ((context: ServiceAfterContext) => unknown);
  onError?: Array<(context: ServiceErrorContext) => unknown> | ((context: ServiceErrorContext) => unknown);
  events?: unknown;
  cacheProvider?: unknown;
  cache?: unknown;
}): ServiceRegistry;

export function createServiceRegistryAsync(options?: {
  servicesDir?: string;
  isDev?: boolean;
  logger?: unknown;
  autoLoad?: boolean;
  lazy?: boolean;
  timeouts?: unknown;
  timeout?: number | string;
  middlewares?: Array<(context: ServiceMiddlewareContext, next: () => Promise<unknown>) => Promise<unknown>>;
  middleware?: (context: ServiceMiddlewareContext, next: () => Promise<unknown>) => Promise<unknown>;
  before?: Array<(context: ServiceBeforeContext) => unknown> | ((context: ServiceBeforeContext) => unknown);
  after?: Array<(context: ServiceAfterContext) => unknown> | ((context: ServiceAfterContext) => unknown);
  onError?: Array<(context: ServiceErrorContext) => unknown> | ((context: ServiceErrorContext) => unknown);
  events?: unknown;
  cacheProvider?: unknown;
  cache?: unknown;
}): Promise<ServiceRegistry>;

export function composeMiddleware(middlewares: Function[]): (context: unknown, next?: Function) => Promise<unknown>;
export function loadModuleSync(filePath: string, options?: { isDev?: boolean }): unknown;
export function loadModuleAsync(filePath: string, options?: { isDev?: boolean }): Promise<unknown>;
export function extractModuleExport(mod: unknown): unknown;

export type InferServiceInput<T> = T extends ServiceDefinition<infer TInput, any>
  ? TInput
  : T extends { schema: import('zod').ZodType<infer TInput> }
    ? TInput
    : T extends (input: infer TInput, ...args: any[]) => any
      ? TInput
      : unknown;

export type InferServiceOutput<T> = T extends ServiceDefinition<any, infer TOutput>
  ? TOutput
  : T extends (...args: any[]) => Promise<infer TOutput>
    ? TOutput
    : T extends (...args: any[]) => infer TOutput
      ? TOutput
      : unknown;

export function defineService<TInput = unknown, TOutput = unknown>(
  definition: ServiceDefinition<TInput, TOutput> | ServiceHandler<TInput, TOutput>
): ServiceDefinition<TInput, TOutput>;

export declare const service: typeof defineService;

export interface MemoizeOptions {
  ttl?: string | number | boolean;
  maxSize?: number;
  clone?: boolean;
  key?: (input: unknown, ctx?: unknown) => string;
  tags?: string | string[] | ((input: unknown, ctx?: unknown) => string | string[]);
  provider?: unknown;
}

export interface MemoizedFunction<TArgs extends unknown[], TReturn> {
  (...args: TArgs): Promise<TReturn>;
  invalidate(...args: TArgs): boolean | Promise<boolean>;
  delete(...args: TArgs): boolean | Promise<boolean>;
  invalidateByTag(tag: string): number | Promise<number>;
  invalidateByTags(tags: string | string[]): number | Promise<number>;
  invalidateTag?(tag: string): number | Promise<number>;
  invalidateTags?(tags: string | string[]): number | Promise<number>;
  clear(): void | Promise<void>;
  has(...args: TArgs): boolean | Promise<boolean>;
  readonly size: number;
}

export function memoize<TArgs extends unknown[], TReturn>(
  fn: (...args: TArgs) => Promise<TReturn> | TReturn,
  options?: MemoizeOptions
): MemoizedFunction<TArgs, TReturn>;

export function parseTtlMs(ttl: string | number | boolean): number;

export function stableCacheKey(input: unknown): string;

export function sanitizeInput<T = unknown>(input: T): T;

export function maskSensitiveData<T = unknown>(data: T, customRedactKeys?: string[]): T;

export function discoverServices(
  servicesDir: string
): Array<{ name: string; aliases: string[]; filePath: string; relativePath: string }>;

export function filePathToServiceName(relativePath: string): { name: string; aliases: string[] };

export function toCamelCase(str: string): string;

export function createAuthServices(options?: {
  userModel?: string;
  fields?: Record<string, string>;
}): Record<string, ServiceDefinition>;

export function createMailServices(options?: {
  emailService: unknown;
  registry?: unknown;
  db?: unknown;
  tableName?: string;
}): Record<string, ServiceDefinition>;

export function createMediaServices(options?: {
  provider?: unknown;
  destDir?: string;
  publicBasePath?: string;
}): Record<string, ServiceDefinition>;

export function createFileManagerServices(options?: {
  baseDir?: string;
  publicBasePath?: string;
}): Record<string, ServiceDefinition>;

export function createSystemServices(options?: {
  db?: unknown;
  serviceRegistry?: unknown;
  pluginManager?: unknown;
}): Record<string, ServiceDefinition>;

export function createExchangeServices(options?: {
  db?: unknown;
}): Record<string, ServiceDefinition>;

export function createWebhookServices(options?: {
  dispatcher: unknown;
}): Record<string, ServiceDefinition>;

export function createQueueServices(options?: {
  queueManager?: unknown;
  queue?: unknown;
}): Record<string, ServiceDefinition>;

export function createSecurityServices(options?: {
  firewall: unknown;
  incidentRecorder?: unknown;
  pluginOptions?: unknown;
  app?: unknown;
}): Record<string, ServiceDefinition>;

export function validateServiceInput(
  schema: unknown,
  input: unknown,
  serviceName: string,
  options?: { rejectDangerousKeys?: boolean }
): unknown;

export function createServiceValidationError(
  message: string,
  options?: {
    serviceName: string;
    fields?: Record<string, string>;
    fieldErrors?: Record<string, string[]>;
    details?: unknown[];
    cause?: unknown;
    status?: number;
  }
): ValidationError;

export function normalizeValidationIssues(
  issues: unknown[]
): Array<{ path: string; message: string; code?: string }>;

export function executeService(
  registry: ServiceRegistry,
  name: string,
  input?: unknown,
  ctx?: unknown,
  options?: unknown
): Promise<unknown>;

export interface CompressionOptions {
  enabled?: boolean;
  threshold?: number;
  level?: number;
  encodings?: string[];
  filter?: (req: Request, res: Response) => boolean;
  brotli?: Record<string, unknown>;
  gzip?: Record<string, unknown>;
  deflate?: Record<string, unknown>;
}

export interface ShutdownOptions {
  enabled?: boolean;
  mode?: 'graceful' | 'force';
  timeout?: number;
  signals?: string[];
  logger?: unknown;
  exitOnSignal?: boolean;
  parallel?: boolean;
  parallelDisposers?: boolean;
  parallelHooks?: boolean;
}

export interface EarlyHintLink {
  url?: string;
  href?: string;
  rel?: 'preload' | 'preconnect' | 'prefetch' | 'modulepreload' | 'dns-prefetch' | string;
  as?: 'style' | 'script' | 'font' | 'image' | 'fetch' | 'video' | 'audio' | string;
  crossOrigin?: boolean | '' | 'anonymous' | 'use-credentials';
  crossorigin?: boolean | '' | 'anonymous' | 'use-credentials';
  type?: string;
  media?: string;
  fetchPriority?: 'high' | 'low' | 'auto';
  fetchpriority?: 'high' | 'low' | 'auto';
  noPush?: boolean;
  nopush?: boolean;
}

export interface EarlyHintsOptions {
  enabled?: boolean;
  auto?: boolean;
  links?: (string | EarlyHintLink)[] | ((req: Request) => (string | EarlyHintLink)[]);
}

export interface ServerAdapter {
  close(): Promise<void>;
  forceClose?(): void;
  closeIdleConnections?(): void;
}

export class NodeHttpAdapter implements ServerAdapter {
  constructor(server: unknown);
  close(): Promise<void>;
  forceClose(): void;
  closeIdleConnections(): void;
  destroy(): void;
  readonly isListening: boolean;
}

export class ShutdownManager {
  constructor(options?: ShutdownOptions);
  readonly isShuttingDown: boolean;
  readonly isClosed: boolean;
  mode: 'graceful' | 'force';
  timeout: number;
  parallel: boolean;
  onShutdown(fn: () => Promise<void> | void): this;
  registerDisposer(nameOrFn: string | (() => Promise<void> | void), maybeFn?: () => Promise<void> | void): this;
  registerAdapter(adapter: ServerAdapter): this;
  enableShutdownHooks(): this;
  disableShutdownHooks(): this;
  close(reason?: string): Promise<void>;
}

export interface SetupRoutesContext {
  nunjucksEnv: unknown;
  authMiddleware?: RequestHandler;
  pluginManager: PluginManager;
  options: CreateAppOptions;
  clientRuntime: {
    /** @deprecated Internal Alpine.js runtime has been removed. */
    alpine?: boolean;
    swup: boolean;
  };
  http?: HttpAdapter;
}

export interface WebspressoApplication extends Application {
  core?: CoreApp;
  http?: HttpAdapter;
  server?: unknown;
  readonly isShuttingDown: boolean;
  shutdownManager: ShutdownManager;
  serviceRegistry: ServiceRegistry;
  breakers?: CircuitBreakerRegistry;
  metrics?: MetricsRegistry;
  getBreaker?(name: string, options?: CircuitBreakerOptions): CircuitBreaker;
  service<T = unknown>(name: string, input?: unknown, options?: unknown): Promise<T>;
  onShutdown(fn: () => Promise<void> | void): this;
  close(reason?: string): Promise<void>;
  enableShutdownHooks(): this;
  disableShutdownHooks(): this;
  setErrorHandler(handler: (error: unknown, req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown): this;
  broadcastDevReload?(type: 'css' | 'full' | string, payload?: Record<string, unknown>): void;
  devReloadHub?: DevReloadHub;
  devBundler?: DevBundler;
  printDevBanner?(opts?: Record<string, unknown>): void;
  formatDevBanner?(opts?: Record<string, unknown>): { bannerText: string; plainText: string; summary: Record<string, unknown> };
}

export interface CreateAppResult {
  app: WebspressoApplication;
  nunjucksEnv: unknown;
  pluginManager: PluginManager;
  authMiddleware?: RequestHandler;
  shutdownManager: ShutdownManager;
}

export interface CoreAppOptions {
  servicesDir?: string | null;
  moduleServices?: Record<string, unknown>;
  plugins?: WebspressoPlugin[];
  http?: HttpAdapter | null;
  db?: unknown;
  queue?: unknown;
  timeouts?: unknown;
  cache?: unknown;
  server?: unknown;
  [key: string]: unknown;
}

export class CoreApp {
  options: CoreAppOptions;
  http?: HttpAdapter | null;
  services: ServiceRegistry;
  serviceRegistry: ServiceRegistry;
  shutdown: ShutdownManager;
  shutdownManager: ShutdownManager;
  breakers: CircuitBreakerRegistry;
  events: EventDispatcher;
  cache: TaggedLruCache | null;
  metrics?: MetricsRegistry | null;
  db: unknown;
  queue: unknown;
  timeouts: unknown;
  plugins: PluginManager;
  pluginManager: PluginManager;
  context: Record<string, unknown>;

  constructor(options?: CoreAppOptions);
  createContext(extra?: Record<string, unknown>): Record<string, unknown>;
  service<T = unknown>(name: string, input?: unknown, contextOrOptions?: unknown, maybeOptions?: unknown): Promise<T>;
  close(reason?: string): Promise<void>;
}

export function createCoreApp(options?: CoreAppOptions): CoreApp;

export function createApp(options?: CreateAppOptions): CreateAppResult;

export function formatDevBanner(context?: Record<string, unknown>, options?: Record<string, unknown>): { bannerText: string; plainText: string; summary: Record<string, unknown> };
export function printDevBanner(context?: Record<string, unknown>, options?: Record<string, unknown>): void;
export function formatRouteTable(routeTable: unknown, options?: Record<string, unknown>): string;
export function createDevProfilerMiddleware(options?: Record<string, unknown>): RequestHandler;

// --- HTTP Layer & Adapters ---

export class HttpAdapter {
  app: unknown;
  options: Record<string, unknown>;
  constructor(app?: unknown, options?: Record<string, unknown>);
  use(...args: unknown[]): unknown;
  route(method: string, path: string, ...handlers: unknown[]): unknown;
  get(path: string, ...handlers: unknown[]): unknown;
  post(path: string, ...handlers: unknown[]): unknown;
  put(path: string, ...handlers: unknown[]): unknown;
  delete(path: string, ...handlers: unknown[]): unknown;
  patch(path: string, ...handlers: unknown[]): unknown;
  all(path: string, ...handlers: unknown[]): unknown;
  listen(port: number | string, callback?: () => void): unknown;
  getApp(): unknown;
}

export class ExpressHttpAdapter extends HttpAdapter {
  constructor(app: Application, options?: Record<string, unknown>);
}

export function createExpressHttpAdapter(app: Application, options?: Record<string, unknown>): ExpressHttpAdapter;

export class HonoHttpAdapter extends HttpAdapter {
  constructor(app?: unknown, options?: Record<string, unknown>);
  registerApi(method: string, path: string, apiDef: unknown, context?: Record<string, unknown>): this;
  registerPage(path: string, pageDef: unknown, context?: Record<string, unknown>): this;
  request(input: string | unknown, init?: unknown): Promise<Response>;
  fetch(request: unknown, env?: unknown, ctx?: unknown): Response | Promise<Response>;
}

export function createHonoHttpAdapter(app?: unknown, options?: Record<string, unknown>): HonoHttpAdapter;

export function runMiddlewares(middlewares: unknown[], req: unknown, res: unknown): Promise<void>;
export function createPipelineRunner(middlewares?: unknown[]): (req: unknown, res: unknown) => Promise<void>;
export function enrichRouteError(err: unknown, descriptor: RouteDescriptor | Record<string, unknown>, req: unknown): unknown;
export function executeApiPipeline(params: {
  descriptor: RouteDescriptor | Record<string, unknown>;
  context?: Record<string, unknown>;
  apiDef?: unknown;
  handlerFn: Function;
  compiledSchema?: unknown;
  middlewares?: unknown[];
  req: unknown;
  res: unknown;
}): Promise<unknown>;
export function executePagePipeline(params: {
  descriptor: RouteDescriptor | Record<string, unknown>;
  context?: Record<string, unknown>;
  pageDef: unknown;
  middlewares?: unknown[];
  req: unknown;
  res: unknown;
  nunjucks?: unknown;
  njkCandidate?: string;
  hasNjkTemplate?: boolean;
}): Promise<unknown>;

// --- Auth & Verification ---

export function authenticateRequest(
  req: Request | Record<string, unknown>,
  res?: Response | Record<string, unknown>,
  authManager?: unknown
): Promise<unknown>;


// --- Exceptions & Errors ---

export interface ErrorOptions {
  code?: string;
  details?: unknown;
  cause?: unknown;
  status?: number;
  headers?: Record<string, string>;
  expose?: boolean;
  [key: string]: unknown;
}

export class WebspressoError extends Error {
  name: string;
  code?: string;
  details?: unknown;
  cause?: unknown;
  status?: number;
  constructor(message: string, options?: ErrorOptions);
}

export class HttpError extends WebspressoError {
  status: number;
  headers: Record<string, string>;
  expose: boolean;
  constructor(status?: number, message?: string, options?: ErrorOptions);
}

export class BadRequestError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class UnauthorizedError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class ForbiddenError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class NotFoundError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class MethodNotAllowedError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class ConflictError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class PayloadTooLargeError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class UnsupportedMediaTypeError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class UnprocessableEntityError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class RequestTimeoutError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class TooManyRequestsError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class ServiceUnavailableError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class GatewayTimeoutError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class CircuitBreakerOpenError extends ServiceUnavailableError {
  breakerName: string;
  resetTimeoutMs: number;
  constructor(breakerName?: string, resetTimeoutMs?: number, options?: ErrorOptions);
}
export class CircuitBreakerTimeoutError extends GatewayTimeoutError {
  breakerName: string;
  timeoutMs: number;
  constructor(breakerName?: string, timeoutMs?: number, options?: ErrorOptions);
}

export class ValidationError extends HttpError {
  fields: Record<string, string[] | string>;
  fieldErrors?: Record<string, string[]>;
  service?: string;
  issues?: unknown[];
  details?: unknown[];
  normalizedIssues?: Array<{ path: string; message: string; code?: string }>;
  constructor(message?: string, options?: ErrorOptions & {
    fields?: Record<string, string[] | string>;
    fieldErrors?: Record<string, string[]>;
    service?: string;
    statusCode?: number;
    issues?: unknown[];
    details?: unknown[];
  });
}

export class ConfigurationError extends WebspressoError { constructor(message: string, options?: ErrorOptions); }
export class PluginError extends WebspressoError { plugin?: string | null; constructor(message: string, options?: ErrorOptions & { plugin?: string }); }
export class SecurityError extends HttpError { constructor(message?: string, options?: ErrorOptions); }
export class RequestError extends HttpError { constructor(status?: number, message?: string, options?: ErrorOptions); }
export class RequestAbortedError extends RequestError { constructor(message?: string, options?: ErrorOptions); }
export class RouterError extends WebspressoError { constructor(message: string, options?: ErrorOptions); }
export class RouteNotFoundError extends NotFoundError { path?: string; constructor(pathOrMessage?: string, options?: ErrorOptions); }
export class RouteGenerationError extends RouterError { constructor(message: string, options?: ErrorOptions); }

export function normalizeError(err: unknown, isDev?: boolean): HttpError | WebspressoError;
export function toErrorResponseObject(error: unknown, isDev?: boolean): Record<string, unknown>;
export function renderDevErrorHtml(err: Error | WebspressoError | Record<string, unknown>, req?: Request | null, options?: { cwd?: string }): string;

export function createCompressionMiddleware(options?: CompressionOptions): RequestHandler;

export namespace compression {
  export function supportsBrotli(): boolean;
  export function getDefaultSupportedEncodings(includeBrotli?: boolean): string[];
  export function parseAcceptEncoding(header?: string | null): Array<{ encoding: string; q: number; index: number }>;
  export function selectEncoding(acceptEncoding?: string | null, supportedEncodings?: string[]): string | null;
  export function isCompressible(contentType?: string | null): boolean;
  export function createCompressionStream(encoding: string, options?: CompressionOptions): unknown;
  export function createCompressionMiddleware(options?: CompressionOptions): RequestHandler;
  export function appendVary(res: unknown, field: string): void;
}

export const supportsBrotli: typeof compression.supportsBrotli;
export const getDefaultSupportedEncodings: typeof compression.getDefaultSupportedEncodings;
export const parseAcceptEncoding: typeof compression.parseAcceptEncoding;
export const selectEncoding: typeof compression.selectEncoding;
export const isCompressible: typeof compression.isCompressible;
export const createCompressionStream: typeof compression.createCompressionStream;
export const appendVary: typeof compression.appendVary;

export function createEarlyHintsMiddleware(options?: boolean | EarlyHintsOptions): RequestHandler;
export function sendEarlyHints(
  res: unknown,
  hints: string | EarlyHintLink | (string | EarlyHintLink)[] | Record<string, unknown>,
  callback?: (err?: Error | null) => void
): boolean;
export function formatLink(item: string | EarlyHintLink): string | null;
export function formatLinkHeader(links: string | EarlyHintLink | (string | EarlyHintLink)[]): string[];
export function inferAsType(url: string): string | null;

export namespace earlyHints {
  export const EXTENSION_AS_MAP: Record<string, string>;
  export function inferAsType(url: string): string | null;
  export function formatLink(item: string | EarlyHintLink): string | null;
  export function formatLinkHeader(links: string | EarlyHintLink | (string | EarlyHintLink)[]): string[];
  export function sendEarlyHints(
    res: unknown,
    hints: string | EarlyHintLink | (string | EarlyHintLink)[] | Record<string, unknown>,
    callback?: (err?: Error | null) => void
  ): boolean;
  export function createEarlyHintsMiddleware(options?: boolean | EarlyHintsOptions): RequestHandler;
}

export const EXTENSION_AS_MAP: typeof earlyHints.EXTENSION_AS_MAP;

export interface PayloadLimitParserConfig {
  enabled?: boolean;
  limit?: string | number;
  strict?: boolean;
  extended?: boolean;
  parameterLimit?: number;
  type?: string | ((req: Request) => boolean);
  verify?: (req: Request, res: Response, buf: Buffer, encoding: string) => void;
  [key: string]: unknown;
}

export interface PayloadLimitsConfig {
  /** Size limit for application/json (default: '1mb') or false to disable */
  json?: string | number | boolean | PayloadLimitParserConfig;
  /** Size limit for application/x-www-form-urlencoded (default: '1mb') or false to disable */
  urlencoded?: string | number | boolean | PayloadLimitParserConfig;
  /** Size limit for application/octet-stream (default: false / disabled) */
  raw?: string | number | boolean | PayloadLimitParserConfig;
  /** Size limit for text/plain (default: false / disabled) */
  text?: string | number | boolean | PayloadLimitParserConfig;
  /** Maximum number of URL-encoded parameters (default: 1000) */
  parameterLimit?: number;
  /** Capture raw request body Buffer to req.rawBody (e.g. for webhook signatures) */
  captureRawBody?: boolean | (string | RegExp)[] | ((req: Request) => boolean);
  /** Path prefixes or patterns excluded from global body parsing */
  exclude?: (string | RegExp)[];
  /** Per-route payload limits or false to disable body parsing */
  routes?: Record<string, string | number | boolean | PayloadLimitsConfig>;
}

export function normalizeLimits(options?: unknown): unknown;
export function setupLimitsMiddleware(app: Application, options?: unknown): unknown;
export function createLimitsMiddleware(routeOptions?: unknown): RequestHandler;
export function parseByteSize(value: string | number): number | string;

export namespace limits {
  export const DEFAULT_LIMITS: Record<string, unknown>;
  export function parseByteSize(value: string | number): number | string;
  export function normalizeLimits(options?: unknown): unknown;
  export function matchesPath(pattern: string | RegExp | Function, pathname: string): boolean;
  export function shouldSkipBodyParser(req: Request, excludeList?: unknown[]): boolean;
  export function shouldCaptureRawBody(req: Request, captureSetting?: unknown): boolean;
  export function createLimitsMiddleware(routeOptions?: unknown): RequestHandler;
  export function setupLimitsMiddleware(app: Application, options?: unknown): unknown;
}

export const DEFAULT_LIMITS: typeof limits.DEFAULT_LIMITS;
export const matchesPath: typeof limits.matchesPath;
export const shouldSkipBodyParser: typeof limits.shouldSkipBodyParser;
export const shouldCaptureRawBody: typeof limits.shouldCaptureRawBody;

export interface HealthCheckConfig {
  /** Enable or disable health check endpoints (default: true if healthCheck option is provided) */
  enabled?: boolean;
  /** Liveness endpoint path (default: '/healthz', or false to disable) */
  path?: string | false;
  /** Readiness endpoint path (default: '/readyz', or false to disable) */
  readyPath?: string | false;
  /** Combined status endpoint path (default: '/health', or false to disable) */
  combinedPath?: string | false;
  /** Probe database connectivity in readiness (default: true) */
  db?: boolean;
  /** Probe worker queue readiness (default: true) */
  queue?: boolean;
  /** Monitor event loop delay/lag (default: true) */
  eventLoopLag?: boolean;
  /** Event loop delay threshold in ms before marking degraded (default: 300) */
  eventLoopThresholdMs?: number;
  /** Timeout in ms for DB and custom checks (default: 3000) */
  timeoutMs?: number;
  /** Map of custom async health checks */
  checks?: Record<string, (context: unknown) => Promise<unknown> | unknown>;
  /** Custom headers to attach to health probe responses */
  headers?: Record<string, string>;
  /** Include pid/nodeVersion/platform and raw dependency error messages (default: true outside production) */
  exposeDetails?: boolean;
}

export function normalizeHealthConfig(options?: unknown): unknown;
export function setupHealthMiddleware(app: Application, options?: unknown, context?: unknown): unknown;
export function createHealthManager(config: unknown, context?: unknown): unknown;

export namespace health {
  export const DEFAULT_HEALTH_CONFIG: Record<string, unknown>;
  export function normalizeHealthConfig(options?: unknown): unknown;
  export function formatMb(bytes: number): string;
  export function createEventLoopMonitor(): unknown;
  export function getSystemMetrics(monitor?: unknown): unknown;
  export function probeDatabase(db: unknown, timeoutMs?: number): Promise<{ status: string; latencyMs?: number; error?: string }>;
  export function probeQueue(queue: unknown): Promise<{ status: string; stats?: unknown; error?: string }>;
  export function probeCustomChecks(checks?: Record<string, Function>, context?: unknown, timeoutMs?: number): Promise<{ isHealthy: boolean; results: Record<string, unknown> }>;
  export function createHealthManager(config: unknown, context?: unknown): unknown;
  export function setupHealthMiddleware(app: Application, options?: unknown, context?: unknown): unknown;
}

export const DEFAULT_HEALTH_CONFIG: typeof health.DEFAULT_HEALTH_CONFIG;

// --- In-Memory & Tagged LRU Cache Engine ---

export interface LruCacheConfig {
  /** Maximum number of entries before LRU eviction (default: 1000, 0 = unlimited) */
  maxEntries?: number;
  /** Maximum byte budget (default: 0 = unlimited) */
  maxBytes?: number;
  /** Maximum megabytes budget (converts to bytes) */
  maxMemoryMb?: number;
  /** Default TTL in milliseconds or duration string ('5m', '1h', default: 0 = no expiry) */
  defaultTtl?: string | number;
  /** Whether to deep-clone cached values on read/write to prevent accidental mutation (default: false) */
  clone?: boolean;
  /** Custom byte sizer function (default: approximateByteSize) */
  sizeCalculation?: (value: unknown, key: string) => number;
  /** Whether to compute and track approximate byte sizes when maxBytes/maxMemoryMb is not set (default: false when byte limit is 0) */
  trackBytes?: boolean;
  /** Callback fired when an entry is evicted, expired, or deleted */
  onEvict?: (key: string, value: unknown, reason: 'evict' | 'expire' | 'delete' | 'clear') => void;
}

export class LruCache<V = unknown> {
  constructor(options?: LruCacheConfig);
  readonly size: number;
  readonly currentBytes: number;
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly trackBytes: boolean;
  readonly hits: number;
  readonly misses: number;
  readonly hitRate: number;
  readonly evictions: number;
  readonly expirations: number;
  get(key: string): V | undefined;
  peek(key: string): V | undefined;
  has(key: string): boolean;
  set(key: string, value: V, options?: { ttl?: string | number; ttlMs?: number; size?: number }): this;
  delete(key: string): boolean;
  del(key: string): boolean;
  clear(): this;
  pruneExpired(): number;
  getOrSet(key: string, asyncFactory: (key: string) => Promise<V>, options?: { ttl?: string | number; ttlMs?: number; size?: number }): Promise<V>;
  getStats(): Record<string, number>;
  resetStats(): void;
  keys(): IterableIterator<string>;
  values(): IterableIterator<V>;
  entries(): IterableIterator<[string, V]>;
  [Symbol.iterator](): IterableIterator<[string, V]>;
  forEach(callback: (value: V, key: string, cache: this) => void, thisArg?: unknown): void;
}

export class TaggedLruCache<V = unknown> {
  constructor(options?: LruCacheConfig);
  readonly size: number;
  readonly currentBytes: number;
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly trackBytes: boolean;
  readonly hits: number;
  readonly misses: number;
  readonly hitRate: number;
  readonly evictions: number;
  readonly expirations: number;
  get(key: string): V | undefined;
  peek(key: string): V | undefined;
  has(key: string): boolean;
  set(key: string, value: V, options?: { tags?: string | string[]; ttl?: string | number; ttlMs?: number; size?: number }): this;
  delete(key: string): boolean;
  del(key: string): boolean;
  invalidateTag(tag: string): number;
  invalidateTags(tags: string | string[]): number;
  hasTag(tag: string): boolean;
  getKeysForTag(tag: string): string[];
  clear(): this;
  pruneExpired(): number;
  getOrSet(key: string, asyncFactory: (key: string) => Promise<V>, options?: { tags?: string | string[]; ttl?: string | number; ttlMs?: number; size?: number }): Promise<V>;
  getSizeStats(): Record<string, number>;
  getStats(): Record<string, number>;
  resetStats(): void;
  keys(): IterableIterator<string>;
  values(): IterableIterator<V>;
  entries(): IterableIterator<[string, V]>;
  [Symbol.iterator](): IterableIterator<[string, V]>;
  forEach(callback: (value: V, key: string, cache: this) => void, thisArg?: unknown): void;
}

export function createLruCache<V = unknown>(options?: LruCacheConfig): LruCache<V>;
export function createTaggedLruCache<V = unknown>(options?: LruCacheConfig): TaggedLruCache<V>;
export function approximateByteSize(value: unknown): number;

export interface CdnCacheOptions {
  maxAge?: number | string;
  sMaxAge?: number | string;
  staleWhileRevalidate?: number | string;
  staleIfError?: number | string;
  tags?: string[] | string;
  public?: boolean;
  private?: boolean;
  mustRevalidate?: boolean;
  immutable?: boolean;
}

export function buildCdnCacheHeaders(options?: CdnCacheOptions): Record<string, string>;
export function setCdnCache(res: unknown, options?: CdnCacheOptions): void;

export interface CdnPurgeOptions {
  provider?: 'cloudflare' | 'fastly' | 'custom' | 'mock';
  apiToken?: string;
  zoneId?: string;
  serviceId?: string;
  purge?: (params: { tags: string[] }) => Promise<Record<string, unknown>>;
}

export interface CdnPurgeClient {
  purgeTags(tags: string[] | string): Promise<{ success: boolean; count?: number; error?: string }>;
  purgeAll(): Promise<{ success: boolean; error?: string }>;
  purgedHistory: Array<{ type: string; tags?: string[]; timestamp: Date }>;
}

export function createCdnPurgeClient(options?: CdnPurgeOptions): CdnPurgeClient;
export function bindOrmCdnPurge(db: unknown, config: { modelTags: Record<string, (record: any) => string[]>; client: CdnPurgeClient }): void;

export namespace cache {
  export {
    LruCache,
    TaggedLruCache,
    createLruCache,
    createTaggedLruCache,
    approximateByteSize,
    buildCdnCacheHeaders,
    setCdnCache,
    createCdnPurgeClient,
    bindOrmCdnPurge,
  };
}

// --- Cloud Secrets Management (Google Cloud Secret Manager & AWS Secrets Manager) ---

export interface SecretManagerOptions {
  provider?: 'auto' | 'gcp' | 'cloudrun' | 'aws' | 'env' | 'memory' | any;
  cache?: boolean;
  cacheTtl?: string | number;
  projectId?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  token?: string;
  credentials?: Record<string, unknown>;
  client?: any;
  mockSecrets?: Record<string, unknown>;
  secrets?: Record<string, unknown>;
  httpTransport?: (url: string, options?: any) => Promise<any>;
}

export interface SecretGetOptions {
  fallback?: any;
  required?: boolean;
  parseJson?: boolean;
  bypassCache?: boolean;
}

export interface SecretLoadOptions {
  inject?: boolean;
  override?: boolean;
}

export declare class SecretManager {
  constructor(options?: SecretManagerOptions);
  get<T = any>(secretName: string, options?: SecretGetOptions): Promise<T>;
  invalidate(secretName: string): void;
  clearCache(): void;
  load(secretsMapOrArray: Record<string, string> | string[], options?: SecretLoadOptions): Promise<Record<string, string>>;
  loadBundle(bundleName: string, options?: SecretLoadOptions): Promise<Record<string, any>>;
}

export declare class SecretNotFoundError extends Error {
  secretName: string;
}

export function createSecretManager(options?: SecretManagerOptions): SecretManager;
export function resolveSecret<T = any>(secretName: string, options?: SecretManagerOptions & SecretGetOptions): Promise<T>;
export function loadSecrets(options?: SecretManagerOptions & {
  secrets?: Record<string, string> | string[];
  bundle?: string;
  inject?: boolean;
  override?: boolean;
}): Promise<Record<string, any>>;

export namespace secrets {
  export {
    SecretManager,
    SecretNotFoundError,
    createSecretManager,
    resolveSecret,
    loadSecrets,
  };
}

// --- Enterprise Resilience & Fault Tolerance (Circuit Breaker & Retry Engine) ---

export interface CircuitBreakerOptions {
  name?: string;
  failureThreshold?: number;
  failureRateThreshold?: number;
  minimumRequests?: number;
  rollingWindow?: number | string;
  rollingWindowMs?: number | string;
  successThreshold?: number;
  /** Concurrent trial calls allowed in HALF_OPEN (default: successThreshold) */
  halfOpenMaxCalls?: number;
  resetTimeout?: number | string;
  resetTimeoutMs?: number | string;
  timeout?: number | string;
  timeoutMs?: number | string;
  fallback?: (err: Error, ...args: any[]) => any;
  isFailure?: (err: Error) => boolean;
  onStateChange?: (from: string, to: string, breaker: CircuitBreaker) => void;
}

export interface CircuitBreakerStats {
  name: string;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  totalCalls: number;
  successfulCalls: number;
  failedCalls: number;
  rejectedCalls: number;
  timedOutCalls: number;
  fallbackCalls: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  failureRate: number;
  lastFailureTime: number | null;
  lastSuccessTime: number | null;
  lastStateChange: number;
}

export class CircuitBreaker extends EventEmitter {
  readonly name: string;
  readonly failureThreshold: number;
  readonly failureRateThreshold: number | null;
  readonly minimumRequests: number;
  readonly rollingWindowMs: number;
  readonly successThreshold: number;
  readonly resetTimeoutMs: number;
  readonly timeoutMs: number;
  readonly fallback: ((err: Error, ...args: any[]) => any) | null;
  readonly isFailure: (err: Error) => boolean;

  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastStateChange: number;
  lastFailureTime: number | null;
  lastSuccessTime: number | null;

  static readonly STATE_CLOSED: 'CLOSED';
  static readonly STATE_OPEN: 'OPEN';
  static readonly STATE_HALF_OPEN: 'HALF_OPEN';

  readonly isClosed: boolean;
  readonly isOpen: boolean;
  readonly isHalfOpen: boolean;

  constructor(options?: CircuitBreakerOptions);

  execute<T = any>(fn: (...args: any[]) => Promise<T> | T, ...args: any[]): Promise<T>;
  wrap<T = any>(fn: (...args: any[]) => Promise<T> | T): (...args: any[]) => Promise<T>;
  open(): this;
  close(): this;
  halfOpen(): this;
  reset(): this;
  getFailureRate(): number;
  getStats(): CircuitBreakerStats;
}

export function createCircuitBreaker(options?: CircuitBreakerOptions): CircuitBreaker;

export interface RetryOptions {
  retries?: number;
  delay?: number | string;
  minTimeout?: number | string;
  maxTimeout?: number | string;
  factor?: number;
  jitter?: boolean;
  shouldRetry?: (error: Error, attempt: number) => boolean;
  onRetry?: (info: { attempt: number; error: Error; delayMs: number }) => void;
  signal?: AbortSignal;
}

export function retry<T = any>(asyncFn: (attempt: number) => Promise<T>, options?: RetryOptions): Promise<T>;
export function withRetry<T = any>(asyncFn: (...args: any[]) => Promise<T>, options?: RetryOptions): (...args: any[]) => Promise<T>;
export function isTransientError(error: unknown): boolean;
export function calculateBackoffDelay(attempt: number, minTimeoutMs: number, maxTimeoutMs: number, factor: number, jitter: boolean): number;

export class CircuitBreakerRegistry {
  readonly breakers: Map<string, CircuitBreaker>;
  getBreaker(name: string, options?: CircuitBreakerOptions): CircuitBreaker;
  hasBreaker(name: string): boolean;
  getAllBreakers(): CircuitBreaker[];
  getStats(): Record<string, CircuitBreakerStats>;
  resetAll(): void;
  clear(): void;
}

export declare const circuitBreakerRegistry: CircuitBreakerRegistry;
export function getBreaker(name: string, options?: CircuitBreakerOptions): CircuitBreaker;

export namespace resilience {
  export {
    CircuitBreaker,
    createCircuitBreaker,
    retry,
    withRetry,
    isTransientError,
    calculateBackoffDelay,
    CircuitBreakerRegistry,
    circuitBreakerRegistry,
    getBreaker,
    CircuitBreakerOpenError,
    CircuitBreakerTimeoutError,
  };
}

export function resolveClientRuntime(options?: {
  clientRuntime?: {
    /** @deprecated Internal Alpine.js runtime has been removed. */
    alpine?: boolean | Record<string, unknown>;
    swup?: boolean | Record<string, unknown>;
  };
}): {
  /** @deprecated Internal Alpine.js runtime has been removed. */
  alpine: boolean;
  swup: boolean;
};

export declare const CLIENT_RUNTIME_BASE: string;

// --- App context ---

export function attachDbMiddleware(req: Request, res: Response, next: NextFunction): void;

export function getAppContext(): {
  db: DatabaseInstance | null;
  shutdownManager: ShutdownManager | null;
  serviceRegistry: ServiceRegistry | null;
  events?: any;
  mailer?: Mailer | null;
  cache?: TaggedLruCache | null;
};

export function getCache(): TaggedLruCache | null;
export function hasCache(): boolean;

export function getDb(): DatabaseInstance;

export function hasDb(): boolean;

export function getShutdownManager(): ShutdownManager | null;

export function hasShutdownManager(): boolean;

export function getServiceRegistry(): ServiceRegistry | null;

export function hasServiceRegistry(): boolean;

export function getMailer(): Mailer | null;

export function hasMailer(): boolean;

export function getQueue(): QueueManager | null;

export function hasQueue(): boolean;

export function resetAppContext(): void;

export function setAppContext(partial: {
  db?: DatabaseInstance | null;
  queue?: QueueManager | null;
  shutdownManager?: ShutdownManager | null;
  serviceRegistry?: ServiceRegistry | null;
  events?: any;
  mailer?: Mailer | null;
  cache?: any;
}): void;

// --- File router ---

export function mountPages(
  app: Application,
  options: Record<string, unknown>
): {
  routeMetadata: unknown[];
  registerDynamicFileRoutes: () => void;
};

export interface CascadingLayoutInfo {
  layoutRelPath: string;
  fullPath: string;
  configPath: string | null;
}

export interface CascadingErrorBoundaryInfo {
  dirSegment: string;
  errorRelPath: string;
  fullPath: string;
  configPath: string | null;
}

export interface CascadingLoadingInfo {
  dirSegment: string;
  loadingRelPath: string;
  fullPath: string;
}

export namespace cascading {
  export function getDirectoryChain(relativeFilePath: string): string[];
  export function templateHasExtends(templateBody?: string | null, fullPath?: string): boolean;
  export function findCascadingMiddlewareFiles(baseDir: string, relativeFilePath: string, isDev?: boolean): string[];
  export function loadCascadingMiddlewares(
    baseDir: string,
    relativeFilePath: string,
    middlewareRegistry?: Record<string, unknown>,
    isDev?: boolean
  ): Array<(req: any, res: any, next: (err?: any) => void) => void>;
  export function runMiddleware(mw: Function, req: any, res: any): Promise<void>;
  export function runMiddlewareChain(chain: Function[], req: any, res: any): Promise<void>;
  export function findCascadingLayouts(baseDir: string, relativeFilePath: string, isDev?: boolean): CascadingLayoutInfo[];
  export function executeCascadingLayoutLoads(layouts: CascadingLayoutInfo[], req: any, ctx: any, isDev?: boolean): Promise<void>;
  export function applyCascadingLayouts(
    nunjucksEnv: any,
    layouts: CascadingLayoutInfo[],
    pageHtml: string,
    renderContext: Record<string, unknown>,
    isDev?: boolean
  ): string;
  export function findNearestErrorBoundary(
    baseDir: string,
    relativeFilePath: string,
    isDev?: boolean
  ): CascadingErrorBoundaryInfo | null;
  export function findNearestLoadingTemplate(
    baseDir: string,
    relativeFilePath: string,
    isDev?: boolean
  ): CascadingLoadingInfo | null;
  export function clearCascadingCaches(): void;
}

export const getDirectoryChain: typeof cascading.getDirectoryChain;
export const templateHasExtends: typeof cascading.templateHasExtends;
export const findCascadingMiddlewareFiles: typeof cascading.findCascadingMiddlewareFiles;
export const loadCascadingMiddlewares: typeof cascading.loadCascadingMiddlewares;
export const runMiddleware: typeof cascading.runMiddleware;
export const runMiddlewareChain: typeof cascading.runMiddlewareChain;
export const findCascadingLayouts: typeof cascading.findCascadingLayouts;
export const executeCascadingLayoutLoads: typeof cascading.executeCascadingLayoutLoads;
export const applyCascadingLayouts: typeof cascading.applyCascadingLayouts;
export const findNearestErrorBoundary: typeof cascading.findNearestErrorBoundary;
export const findNearestLoadingTemplate: typeof cascading.findNearestLoadingTemplate;
export const clearCascadingCaches: typeof cascading.clearCascadingCaches;

export function resolveMiddlewares(
  middlewareConfig: unknown[] | null | undefined,
  middlewareRegistry?: Record<string, unknown>
): Array<(req: any, res: any, next: (err?: any) => void) => void>;

export function filePathToRoute(filePath: string, pagesDir: string): string;

export function isRouteGroupSegment(segment: string): boolean;

export function stripRouteGroups(route: string): string;

export function extractMethodFromFilename(filename: string): {
  method: string;
  baseName: string;
};

export function scanDirectory(
  dir: string,
  options?: Record<string, unknown>
): unknown[];

export function loadI18n(pagesDir: string, routePath?: string): Record<string, unknown>;

export interface Translator {
  (key: string, params?: Record<string, unknown> | string, defaultVal?: string | null): string;
  locale: string;
  translations: Record<string, unknown>;
  number(num: number | string | null | undefined, options?: Intl.NumberFormatOptions): string;
  formatNumber(num: number | string | null | undefined, options?: Intl.NumberFormatOptions): string;
  currency(amount: number | string | null | undefined, currency?: string, options?: Intl.NumberFormatOptions): string;
  formatCurrency(amount: number | string | null | undefined, currency?: string, options?: Intl.NumberFormatOptions): string;
  date(date: Date | string | number | null | undefined, options?: Intl.DateTimeFormatOptions): string;
  formatDate(date: Date | string | number | null | undefined, options?: Intl.DateTimeFormatOptions): string;
  relativeTime(val: number | string | null | undefined, unit?: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string;
  formatRelativeTime(val: number | string | null | undefined, unit?: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string;
  plural(count: number | string, forms: Record<string, string>, params?: Record<string, unknown>): string;
}

export interface CreateTranslatorOptions {
  locale?: string;
  fallbackTranslations?: Record<string, unknown>;
  fallbackLocale?: string;
}

export function createTranslator(
  dictionaries?: Record<string, unknown>,
  options?: CreateTranslatorOptions | string
): Translator;

export function detectLocale(
  req: Request,
  supportedLocales: string[],
  defaultLocale: string
): string;

export interface TranslateValidationIssuesOptions {
  req?: Request;
  t?: Translator;
  locale?: string;
  pagesDir?: string;
  routeDir?: string;
  isDev?: boolean;
}

export function translateValidationIssues<T = unknown>(
  issues: T[],
  options?: TranslateValidationIssuesOptions
): T[];

export function getTranslatorForRequest(
  req?: Request,
  options?: { pagesDir?: string; routeDir?: string; isDev?: boolean }
): { t: Translator; locale: string };

export function parseNjkFrontmatter(content: string): {
  body: string;
  fm: Record<string, unknown> | null;
  hasDelimiter: boolean;
};

export function frontmatterToPatches(fm: unknown): {
  metaPatch: Record<string, unknown>;
  dataPatch: Record<string, unknown>;
};

export function loadNjkRouteTemplate(
  absPath: string,
  isDev: boolean
): {
  useStringRender: boolean;
  templateBody: string | null;
  metaPatch: Record<string, unknown>;
  dataPatch: Record<string, unknown>;
};

export function clearNjkFrontmatterCaches(): void;

// --- Forms & Flash subsystem (AdonisJS & Django-inspired) ---

export interface FlashMessages {
  old?: Record<string, any>;
  errors?: Record<string, string[]>;
  [key: string]: any;
}

export function createFlashMiddleware(options?: {
  cookieName?: string;
  signed?: boolean;
  secret?: string | string[];
}): import('express').RequestHandler;

export function normalizeErrors(errors: any): Record<string, string[]>;

export interface FieldRenderOptions {
  label?: string;
  type?: string;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
  readonly?: boolean;
  className?: string;
  wrapperClass?: string;
  errorClass?: string;
  showError?: boolean;
  rows?: number;
  selectOptions?: (string | { label: string; value: any })[];
  helpText?: string;
  value?: any;
  default?: any;
  attributes?: Record<string, string>;
}

export function renderField(name: string, options?: FieldRenderOptions, ctx?: { req?: any; res?: any }): string;

export interface FormForOptions {
  action?: string;
  method?: string;
  exclude?: string[];
  include?: string[];
  submitLabel?: string;
  csrf?: boolean;
  formClass?: string;
}

export function renderFormFor(modelOrRepo: any, options?: FormForOptions, ctx?: { req?: any; res?: any }): string;

// --- Authorization & Bouncer (AdonisJS Bouncer & Django Permissions-inspired) ---

export class Bouncer {
  constructor(user?: any, policyManager?: any);
  user: any;
  forUser(user: any): Bouncer;
  allows(actionOrPolicy: string | Function, ...args: any[]): boolean;
  denies(actionOrPolicy: string | Function, ...args: any[]): boolean;
  authorize(actionOrPolicy: string | Function, ...args: any[]): boolean;
}

export function createBouncer(user?: any, policyManager?: any): Bouncer;

export function createBouncerMiddleware(options?: { policyManager?: any }): import('express').RequestHandler;

export function definePolicy(name: string, rules: Record<string, (user: any, ...args: any[]) => boolean | Promise<boolean>>): void;

export function defineGate(name: string, callback: (user: any, ...args: any[]) => boolean | Promise<boolean>): void;

export function can(user: any, action: string, policy?: string | null, resource?: any): boolean;

export function cannot(user: any, action: string, policy?: string | null, resource?: any): boolean;

export function authorize(user: any, action: string, policy?: string | null, resource?: any): void;

// --- Decoupled Events & Signals (AdonisJS Events & Django Signals-inspired) ---

export interface EventListenerOptions {
  sender?: any;
  priority?: number;
  once?: boolean;
}

export interface WaitForOptions {
  timeout?: number;
  filter?: (data: any, meta: any) => boolean;
  signal?: AbortSignal;
  sender?: any;
}

export class EventDispatcher {
  constructor(options?: { queue?: any; maxListeners?: number; logger?: any });
  on(event: string, handler: Function, options?: EventListenerOptions): () => void;
  once(event: string, handler: Function, options?: EventListenerOptions): () => void;
  off(event: string, handler: Function): this;
  onAny(handler: (eventName: string, data: any, meta: any) => any, options?: { priority?: number; once?: boolean }): () => void;
  emit(eventOrInstance: string | object, data?: any, options?: { sender?: any }): boolean;
  emitAsync(eventOrInstance: string | object, data?: any, options?: { sender?: any }): Promise<Array<{ status: 'fulfilled' | 'rejected'; value?: any; reason?: any }>>;
  emitParallel(eventOrInstance: string | object, data?: any, options?: { sender?: any }): Promise<Array<{ status: 'fulfilled' | 'rejected'; value?: any; reason?: any }>>;
  emitSerial(eventOrInstance: string | object, data?: any, options?: { sender?: any }): Promise<any[]>;
  emitWaterfall(eventOrInstance: string | object, initialData: any, options?: { sender?: any }): Promise<any>;
  waitFor(event: string, optionsOrTimeout?: WaitForOptions | number | ((data: any, meta: any) => boolean)): Promise<{ data: any; meta: Record<string, unknown> }>;
  listenAndQueue(event: string, jobName: string, queueOptions?: Record<string, unknown>): () => void;
  bridgeOrm(modelEvents?: any): () => void;
  setQueue(queueManager: any): this;
  eventNames(): string[];
  listenerCount(event?: string): number;
  removeAllListeners(event?: string): this;
  clear(): void;
}

export function createEventDispatcher(options?: { queue?: any; maxListeners?: number; logger?: any }): EventDispatcher;

export declare const events: EventDispatcher;

export class Signal {
  constructor(name: string, dispatcher: EventDispatcher);
  name: string;
  dispatcher: EventDispatcher;
  connect(receiver: Function, options?: EventListenerOptions): () => void;
  disconnect(receiver: Function): this;
  send(data?: any, options?: { sender?: any }): boolean;
  sendAsync(data?: any, options?: { sender?: any }): Promise<Array<{ status: 'fulfilled' | 'rejected'; value?: any; reason?: any }>>;
  sendSerial(data?: any, options?: { sender?: any }): Promise<any[]>;
  waitFor(optionsOrTimeout?: WaitForOptions | number | ((data: any, meta: any) => boolean)): Promise<{ data: any; meta: Record<string, unknown> }>;
}

export function defineSignal(name: string, dispatcher?: EventDispatcher): Signal;

export function defineListener(event: string | string[], handler: Function, options?: EventListenerOptions): { event: string | string[]; handle: Function; [key: string]: any };

export function loadListeners(dirPath: string, dispatcher: EventDispatcher, options?: { logger?: any }): Array<{ file: string; event: string; handler: Function }>;

// --- Helpers / assets ---

export function createHelpers(context: Record<string, unknown>): Record<string, unknown>;

export interface FetchWithTimeoutOptions extends RequestInit {
  timeout?: number;
}

export function fetchWithTimeout(url: string | URL | Request, options?: FetchWithTimeoutOptions): Promise<Response>;
export function safeCompare(a: string | Buffer | null | undefined, b: string | Buffer | null | undefined): boolean;
export function sha256(data: string | Buffer | unknown, encoding?: import('crypto').BinaryToTextEncoding | 'buffer'): string | Buffer;
export function hmacSha256(data: string | Buffer | unknown, secret: string | Buffer, encoding?: import('crypto').BinaryToTextEncoding | 'buffer'): string | Buffer;
export function randomToken(byteLength?: number, encoding?: import('crypto').BinaryToTextEncoding | 'buffer'): string | Buffer;
export function randomId(prefix?: string, byteLength?: number, encoding?: import('crypto').BinaryToTextEncoding): string;
export function randomTimestampedId(prefix?: string, byteLength?: number, encoding?: import('crypto').BinaryToTextEncoding): string;
export function base64UrlEncode(input: string | Buffer | unknown): string;
export function base64UrlDecode(input: string): string;
export function escapeHtml(value: unknown): string;
export function unescapeHtml(value: unknown): string;
export function getClientIp<T = string>(req?: any, fallback?: T): string | T;

export interface WalkDirectoryOptions {
  extensions?: string[] | Set<string> | null;
  recursive?: boolean;
  ignoreTests?: boolean;
  ignorePrefixes?: string[];
  ignoreNames?: string[];
  filter?: (fullPath: string, dirent: import('fs').Dirent) => boolean;
  baseDir?: string;
  detailed?: boolean;
}

export interface WalkDirectoryItem {
  absolutePath: string;
  relativePath: string;
  name: string;
  ext: string;
}

export function walkDirectory(dir: string, options?: WalkDirectoryOptions & { detailed?: false }): string[];
export function walkDirectory(dir: string, options: WalkDirectoryOptions & { detailed: true }): WalkDirectoryItem[];
export function walkDirectory(dir: string, options?: WalkDirectoryOptions): string[] | WalkDirectoryItem[];
export function walkDirectoryDetailed(dir: string, options?: WalkDirectoryOptions): WalkDirectoryItem[];

export interface StripTrailingSlashOptions {
  preserveRoot?: boolean;
}

export function stripTrailingSlash(input: string | unknown, options?: StripTrailingSlashOptions): string;
export function ensureLeadingSlash(input: string | unknown): string;
export function ensureTrailingSlash(input: string | unknown): string;
export function stripLeadingSlash(input: string | unknown): string;
export function joinUrl(base: string, ...paths: string[]): string;

export interface GlobToRegExpOptions {
  separator?: '/' | '.' | null;
  exact?: boolean;
  flags?: string;
}

export function escapeRegExp(str: string | unknown): string;
export function escapeRegex(str: string | unknown): string;
export function globToRegExp(pattern: string, options?: GlobToRegExpOptions): RegExp;

export function parseDurationSec(duration: string | number | unknown, defaultSec?: number): number;
export function parseDuration(duration: string | number | unknown, defaultSec?: number): number;
export function parseDurationMs(ttl: string | number | boolean | unknown, defaultMs?: number): number;
export function sleep(ms: number): Promise<void>;

export function safeJsonParse<T = unknown>(input: string | unknown, fallback?: T, reviver?: (this: any, key: string, value: any) => any): any | T;
export function safeJsonStringify(value: unknown, space?: string | number | null, fallback?: string): string;
export function isValidJson(str: string | unknown): boolean;

export function toSnakeCase(str: string | unknown): string;
export function snakeToCamel(str: string | unknown): string;
export function camelToSnake(str: string | unknown): string;
export function toKebabCase(str: string | unknown): string;
export function toPascalCase(str: string | unknown): string;

export function ensureArray<T>(value: T | T[] | null | undefined): T[];
export function pick<T extends object, K extends keyof T>(obj: T | null | undefined, keys: K[] | K): Pick<T, K>;
export function omit<T extends object, K extends keyof T>(obj: T | null | undefined, keys: K[] | K): Omit<T, K>;
export function deepClone<T>(obj: T): T;

export declare const DEFAULT_TIMEOUTS: Readonly<{
  request: number;
  service: number;
  queue: number;
  fetch: number;
  webhook: number;
  shutdown: number;
  loader: number;
}>;

export interface NormalizedTimeouts {
  request: number | false;
  service: number | false;
  queue: number | false;
  fetch: number | false;
  webhook: number | false;
  shutdown: number | false;
  loader: number | false;
}

export function normalizeTimeouts(options?: {
  timeouts?: Partial<Record<keyof NormalizedTimeouts, number | string | false>>;
  timeout?: number | string | false;
  [key: string]: unknown;
}): Readonly<NormalizedTimeouts>;

export class TimeoutError extends WebspressoError {
  status: number;
  statusCode: number;
  timeout?: number | null;
  scope: string;
  constructor(message?: string, options?: ErrorOptions & { timeout?: number; status?: number; statusCode?: number; scope?: string });
}

export function withTimeout<T>(
  promiseOrFn: Promise<T> | ((signal?: AbortSignal) => Promise<T> | T),
  timeout: number | string | boolean,
  options?: {
    controller?: AbortController;
    signal?: AbortSignal;
    errorMessage?: string;
    errorCode?: string;
    statusCode?: number;
    scope?: string;
    unref?: boolean;
    createError?: (timeoutMs: number) => Error;
  }
): Promise<T>;

export function createTimeoutMiddleware(
  timeoutConfig: number | string | boolean,
  options?: { respond?: boolean }
): (req: Request, res: Response, next: (err?: unknown) => void) => void;

export declare const utils: Record<string, unknown>;

export class AssetManager {
  constructor(options?: Record<string, unknown>);
  resolve(assetPath: string): string;
  asset(assetPath: string): string;
  js(src: string, attributes?: Record<string, unknown>): string;
  css(href: string, attributes?: Record<string, unknown>): string;
  pageJs(name: string, attributes?: Record<string, unknown>): string;
  pageJsUrl(name: string): string;
  pageCss(name: string, attributes?: Record<string, unknown>): string;
  pageCssUrl(name: string): string;
  hasPageJs(name: string): boolean;
  hasPageCss(name: string): boolean;
  getRouteAssetCandidates(routeFile?: string, routePath?: string): string[];
  pageAssets(nameOrOptions?: string | Record<string, unknown>, attributes?: Record<string, unknown>): string;
  pageAssetsForRoute(routeFile?: string, routePath?: string, options?: Record<string, unknown>): string;
  [key: string]: unknown;
}

export function configureAssets(
  nunjucksEnv: unknown,
  options?: Record<string, unknown>
): void;

export function getAssetManager(): AssetManager | null;

// --- Plugins ---

export interface RoutesReadyContext {
  app: Application;
  nunjucksEnv: unknown;
  options: CreateAppOptions;
  /** Same object as `createApp({ middlewares })` — plugins may register named handlers before or after routes. */
  middlewares: Record<string, WebspressoRegisteredMiddleware>;
  db: DatabaseInstance | null;
  routes: unknown;
  usePlugin(name: string): unknown;
  addHelper(name: string, fn: (...args: unknown[]) => unknown): void;
  addFilter(name: string, fn: (...args: unknown[]) => unknown): void;
  addRoute(method: string, path: string, ...handlers: RequestHandler[]): void;
  [key: string]: unknown;
}

export interface PluginRegisterContext {
  app: Application;
  http?: HttpAdapter;
  nunjucksEnv: unknown;
  options: Record<string, unknown>;
  /** Same object as `createApp({ middlewares })` for registering named route middleware. */
  middlewares: Record<string, WebspressoRegisteredMiddleware>;
  db: DatabaseInstance | null;
  usePlugin(name: string): unknown;
  addHelper(name: string, fn: (...args: unknown[]) => unknown): void;
  addFilter(name: string, fn: (...args: unknown[]) => unknown): void;
  addRoute(method: string, path: string, ...handlers: RequestHandler[]): void;
  registerClientController(name: string, filePath: string): void;
  registerClientService(name: string, filePath: string): void;
  registerFragment(name: string, fragmentDef: FragmentDefinition<any, any>): void;
  routes: unknown;
  [key: string]: unknown;
}

export interface WebspressoPlugin {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  register?(ctx: PluginRegisterContext): void | Promise<void>;
  onRoutesReady?(ctx: RoutesReadyContext): void;
  onReady?(): void | Promise<void>;
  api?: Record<string, unknown>;
  csp?: Record<string, unknown>;
  [key: string]: unknown;
}

export class PluginManager {
  registerClientController(name: string, filePath: string, pluginName?: string): void;
  registerClientService(name: string, filePath: string, pluginName?: string): void;
  registerFragment(name: string, fragmentDef: FragmentDefinition<any, any>, pluginName?: string): void;
  getClientControllers(): Array<{ name: string; filePath: string; pluginName: string }>;
  getClientServices(): Array<{ name: string; filePath: string; pluginName: string }>;
  getFragment(name: string): FragmentDefinition<any, any> | null;
  getFragments(): Record<string, FragmentDefinition<any, any>>;
  getClientManifest(): {
    controllers: Array<{ name: string; filePath: string; pluginName: string }>;
    services: Array<{ name: string; filePath: string; pluginName: string }>;
    fragments: string[];
  };
  [key: string]: unknown;
}

export function createPluginManager(): PluginManager;

export function getPluginManager(): PluginManager | null;

export function resetPluginManager(): void;

// --- ORM: scopes & model ---

export interface ScopeContext {
  tenantId?: unknown;
  tenantDisabled?: boolean;
  withTrashed?: boolean;
  onlyTrashed?: boolean;
  user?: Record<string, any> | null;
  rlsDisabled?: boolean;
  [key: string]: unknown;
}

export type ModelRlsAction = 'read' | 'update' | 'delete' | 'create';

export type ModelRlsRuleCallback<T = any> = (
  user: Record<string, any> | null,
  qb: import('knex').Knex.QueryBuilder,
  action?: ModelRlsAction,
  context?: ScopeContext
) => boolean | Record<string, any> | ((q: import('knex').Knex.QueryBuilder) => any) | void;

export interface ModelRlsConfig<T = any> {
  userColumn?: string;
  tenantColumn?: string;
  bypassRoles?: string[] | ((user: Record<string, any> | null, action?: string) => boolean) | false;
  bypass?: (user: Record<string, any> | null, action: string, context?: ScopeContext) => boolean;
  read?: ModelRlsRuleCallback<T> | Record<string, any> | boolean;
  update?: ModelRlsRuleCallback<T> | Record<string, any> | boolean;
  delete?: ModelRlsRuleCallback<T> | Record<string, any> | boolean;
  create?: ((user: Record<string, any> | null, data: Partial<T>, context?: ScopeContext) => boolean | Partial<T> | Promise<boolean | Partial<T>>) | boolean;
  rule?: ModelRlsRuleCallback<T>;
  filter?: ModelRlsRuleCallback<T>;
  validateUpdate?: (user: Record<string, any> | null, data: Partial<T>, context?: ScopeContext) => boolean | void;
}

export type RelationType = 'belongsTo' | 'hasMany' | 'hasOne';

export type RelationCascadeOption =
  | boolean
  | 'delete'
  | 'restore'
  | 'all'
  | ('delete' | 'restore' | 'all')[]
  | { delete?: boolean; restore?: boolean };

export interface RelationDefinition {
  type: RelationType;
  model: string | (() => ModelDefinition<any> | string);
  foreignKey: string;
  localKey?: string;
  cascade?: RelationCascadeOption;
}

export interface AdminPermissions {
  create?: boolean;
  edit?: boolean;
  delete?: boolean;
}

export interface AdminSortConfig {
  column: string;
  direction?: 'asc' | 'desc';
}

export type AdminBadgeColor =
  | 'green'
  | 'red'
  | 'blue'
  | 'amber'
  | 'yellow'
  | 'purple'
  | 'violet'
  | 'indigo'
  | 'gray'
  | string;

export interface AdminColumnConfig {
  label?: string;
  badge?: Record<string, AdminBadgeColor>;
  hidden?: boolean;
  readonly?: boolean;
  sortable?: boolean;
  [key: string]: unknown;
}

export interface AdminActionConfig {
  id: string;
  label: string;
  icon?: string;
  color?: string;
  models?: string | string[];
  confirm?: boolean;
  confirmMessage?: string;
  showWhen?: Record<string, unknown>;
  handler?: (record: any, modelName: string, ctx: any) => Promise<unknown> | unknown;
  visible?: (record: any, modelName: string) => boolean;
}

export interface AdminBulkActionConfig {
  id: string;
  label: string;
  icon?: string;
  color?: string;
  models?: string | string[];
  confirm?: boolean;
  confirmMessage?: string;
  handler?: (records: any[], modelName: string, ctx: any) => Promise<unknown> | unknown;
}

export interface AdminHookContext<TData = any, TRecord = any> {
  model: string;
  data?: TData;
  record?: TRecord;
  id?: string | number;
  req?: any;
  user?: any;
  db?: any;
  stats?: any;
}

export interface AdminHooksConfig {
  beforeCreate?: (ctx: AdminHookContext) => Promise<void> | void;
  afterCreate?: (ctx: AdminHookContext) => Promise<void> | void;
  beforeUpdate?: (ctx: AdminHookContext) => Promise<void> | void;
  afterUpdate?: (ctx: AdminHookContext) => Promise<void> | void;
  beforeDelete?: (ctx: AdminHookContext) => Promise<void> | void;
  afterDelete?: (ctx: AdminHookContext) => Promise<void> | void;
  beforeRestore?: (ctx: AdminHookContext) => Promise<void> | void;
  afterRestore?: (ctx: AdminHookContext) => Promise<void> | void;
  onRecordView?: (ctx: AdminHookContext) => Promise<void> | void;
  onDashboardLoad?: (ctx: AdminHookContext) => Promise<void> | void;
  [key: string]: ((ctx: AdminHookContext) => Promise<void> | void) | undefined;
}

export interface AdminRelationConfig {
  displayField?: string;
  searchFields?: string[];
  limit?: number;
  [key: string]: unknown;
}

export interface AdminMetadata {
  enabled?: boolean;
  label?: string;
  icon?: string | null;
  group?: string | null;
  menuOrder?: number | null;
  listColumns?: string[];
  searchFields?: string[];
  displayField?: string;
  readOnly?: boolean;
  permissions?: AdminPermissions;
  defaultSort?: AdminSortConfig;
  columns?: Record<string, AdminColumnConfig>;
  actions?: AdminActionConfig[];
  bulkActions?: AdminBulkActionConfig[];
  hooks?: AdminHooksConfig;
  relations?: Record<string, AdminRelationConfig>;
  customFields?: Record<string, unknown>;
  queries?: Record<string, (repo: Repository) => Promise<unknown>>;
}

export interface RestMetadata {
  enabled?: boolean;
  path?: string;
  allowInclude?: string[];
  /** Columns accepted on POST/PATCH; when omitted every non-hidden column is writable */
  writable?: string[];
}

export interface ScopeOptions {
  softDelete?: boolean;
  timestamps?: boolean;
  tenant?: string | null;
}

// --- ORM: Type Inference Helpers ---

export interface ZdbReferencesOptions {
  column?: string;
  referenceColumn?: string;
  onDelete?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION' | 'SET DEFAULT' | string;
  onUpdate?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION' | 'SET DEFAULT' | string;
}

export interface ZdbUiOptions {
  label?: string;
  placeholder?: string;
  hint?: string;
  inputType?: string;
  hidden?: boolean;
  readonly?: boolean;
  width?: string;
  rows?: number;
  sortable?: boolean;
  [key: string]: unknown;
}

export interface ZdbColumnOptions<TValue = any> {
  nullable?: boolean;
  primary?: boolean;
  autoIncrement?: boolean;
  unique?: boolean | string;
  index?: boolean | string;
  default?: TValue;
  maxLength?: number;
  precision?: number;
  scale?: number;
  references?: string;
  referenceColumn?: string;
  onDelete?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION' | 'SET DEFAULT' | string;
  onUpdate?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION' | 'SET DEFAULT' | string;
  auto?: 'create' | 'update';
  ui?: ZdbUiOptions;
  [key: string]: unknown;
}

export interface ZdbField<TOut = unknown, TIn = TOut> {
  readonly _zdbOut: TOut;
  readonly _zdbIn: TIn;
  min(value: number, message?: string): ZdbField<TOut, TIn>;
  max(value: number, message?: string): ZdbField<TOut, TIn>;
  length(value: number, message?: string): ZdbField<TOut, TIn>;
  minLength(value: number): ZdbField<TOut, TIn>;
  maxLength(value: number): ZdbField<TOut, TIn>;
  email(message?: string): ZdbField<TOut, TIn>;
  url(message?: string): ZdbField<TOut, TIn>;
  uuid(message?: string): ZdbField<TOut, TIn>;
  pattern(regex: RegExp | string): ZdbField<TOut, TIn>;
  regex(regex: RegExp, message?: string): ZdbField<TOut, TIn>;
  includes(str: string): ZdbField<TOut, TIn>;
  startsWith(str: string): ZdbField<TOut, TIn>;
  endsWith(str: string): ZdbField<TOut, TIn>;
  trim(): ZdbField<TOut, TIn>;
  toLowerCase(): ZdbField<TOut, TIn>;
  toUpperCase(): ZdbField<TOut, TIn>;
  positive(message?: string): ZdbField<TOut, TIn>;
  negative(message?: string): ZdbField<TOut, TIn>;
  nonnegative(message?: string): ZdbField<TOut, TIn>;
  int(message?: string): ZdbField<TOut, TIn>;
  step(value: number): ZdbField<TOut, TIn>;
  nonempty(message?: string): ZdbField<TOut, TIn>;
  describe(description: string): ZdbField<TOut, TIn>;
  refine(check: (val: TOut) => unknown, message?: string | Record<string, unknown>): ZdbField<TOut, TIn>;
  config(options: ZdbUiOptions): ZdbField<TOut, TIn>;
  unique(enabled?: boolean | string): ZdbField<TOut, TIn>;
  index(enabled?: boolean | string): ZdbField<TOut, TIn>;
  primary(enabled?: boolean): ZdbField<TOut, TIn | undefined>;
  autoIncrement(enabled?: boolean): ZdbField<TOut, TIn | undefined>;
  references(
    table: string,
    columnOrOptions?: string | ZdbReferencesOptions,
    options?: ZdbReferencesOptions
  ): ZdbField<TOut, TIn>;
  default(value: TOut | (() => TOut)): ZdbField<Exclude<TOut, undefined>, TIn | undefined>;
  nullable(): ZdbField<TOut | null, TIn | null | undefined>;
  optional(): ZdbField<TOut | undefined, TIn | undefined>;
  nullish(): ZdbField<TOut | null | undefined, TIn | null | undefined>;
}

type ZdbOutFromOptions<TBase, TOpts> = TOpts extends { nullable: true }
  ? TBase | null
  : TBase;

type ZdbInFromOptions<TBase, TOpts> = TOpts extends { nullable: true }
  ? TBase | null | undefined
  : TOpts extends { default: any }
    ? TBase | undefined
    : TOpts extends { auto: 'create' | 'update' }
      ? TBase | undefined
      : TOpts extends { primary: true }
        ? TBase | undefined
        : TBase;

type ZdbFieldFromOptions<TBase, TOpts = Record<string, never>> = ZdbField<
  ZdbOutFromOptions<TBase, TOpts>,
  ZdbInFromOptions<TBase, TOpts>
>;

export type ZdbSchemaShape = Record<string, ZdbField<any, any> | ZodTypeAny>;

export type ZdbCompiledSchema<TShape extends ZdbSchemaShape = ZdbSchemaShape> =
  ZodObject<Record<string, ZodTypeAny>> & {
    readonly _zdbShape: TShape;
  };

export type InferZdbFieldOutput<F> = F extends ZdbField<infer TOut, any>
  ? TOut
  : F extends ZodTypeAny
    ? import('zod').z.output<F>
    : unknown;

export type InferZdbFieldInput<F> = F extends ZdbField<any, infer TIn>
  ? TIn
  : F extends ZodTypeAny
    ? import('zod').z.input<F>
    : unknown;

type ZdbOptionalKeys<T> = {
  [K in keyof T]-?: undefined extends T[K] ? K : never;
}[keyof T];

type ZdbRequiredKeys<T> = {
  [K in keyof T]-?: undefined extends T[K] ? never : K;
}[keyof T];

type ZdbSimplify<T> = { [K in keyof T]: T[K] } & {};

export type InferModelShape<TShape extends ZdbSchemaShape> = ZdbSimplify<
  {
    [K in ZdbRequiredKeys<{ [P in keyof TShape]: InferZdbFieldOutput<TShape[P]> }>]: InferZdbFieldOutput<TShape[K]>;
  } & {
    [K in ZdbOptionalKeys<{ [P in keyof TShape]: InferZdbFieldOutput<TShape[P]> }>]?: InferZdbFieldOutput<TShape[K]>;
  }
>;

export type InferModelShapeInput<TShape extends ZdbSchemaShape> = ZdbSimplify<
  {
    [K in ZdbRequiredKeys<{ [P in keyof TShape]: InferZdbFieldInput<TShape[P]> }>]: InferZdbFieldInput<TShape[K]>;
  } & {
    [K in ZdbOptionalKeys<{ [P in keyof TShape]: InferZdbFieldInput<TShape[P]> }>]?: InferZdbFieldInput<TShape[K]>;
  }
>;

export interface ModelSchemaContext {
  zdb: Zdb;
  z: typeof import('zod').z;
  zod: typeof import('zod').z;
}

export type ModelSchemaValue = ZdbCompiledSchema<any> | ZodObject<any> | ZdbSchemaShape;

export type InferModelSchemaOutput<TSchema> = TSchema extends ZdbCompiledSchema<infer TShape>
  ? InferModelShape<TShape>
  : TSchema extends ZodObject<any>
    ? import('zod').z.output<TSchema>
    : TSchema extends ZdbSchemaShape
      ? InferModelShape<TSchema>
      : Record<string, any>;

export type InferModelSchemaInput<TSchema> = TSchema extends ZdbCompiledSchema<infer TShape>
  ? InferModelShapeInput<TShape>
  : TSchema extends ZodObject<any>
    ? import('zod').z.input<TSchema>
    : TSchema extends ZdbSchemaShape
      ? InferModelShapeInput<TSchema>
      : Record<string, any>;

export type InferModel<T> = T extends ModelDefinition<infer TModel, any>
  ? TModel
  : T extends ZdbCompiledSchema<infer TShape>
    ? InferModelShape<TShape>
    : T extends ZodObject<any>
      ? import('zod').z.output<T>
      : T extends ZodTypeAny
        ? import('zod').z.output<T>
        : T extends ZdbSchemaShape
          ? InferModelShape<T>
          : Record<string, any>;

export type InferModelCreate<T> = T extends ModelDefinition<any, infer TCreate>
  ? TCreate
  : T extends ZdbCompiledSchema<infer TShape>
    ? InferModelShapeInput<TShape>
    : T extends ZodObject<any>
      ? import('zod').z.input<T>
      : T extends ZodTypeAny
        ? import('zod').z.input<T>
        : T extends ZdbSchemaShape
          ? InferModelShapeInput<T>
          : Partial<InferModel<T>>;

export type InferModelUpdate<T> = Partial<InferModel<T>>;

export interface ModelIndexDefinition {
  columns: string[];
  name?: string;
  unique?: boolean;
  type?: string;
  where?: string;
}

export type ModelIndexInput = string | string[] | ModelIndexDefinition;

export interface ModelOptions<TSchema = ZodObject<Record<string, ZodTypeAny>>> {
  name: string;
  table: string;
  schema: TSchema | Record<string, any> | ((ctx: ModelSchemaContext) => TSchema | Record<string, any>);
  primaryKey?: string;
  indexes?: ModelIndexInput[];
  timestamps?: boolean | { createdAt?: string; updatedAt?: string; snakeCase?: boolean };
  softDelete?: boolean | { deletedAt?: string; snakeCase?: boolean };
  softDeletes?: boolean | { deletedAt?: string; snakeCase?: boolean };
  options?: {
    timestamps?: boolean | { createdAt?: string; updatedAt?: string; snakeCase?: boolean };
    softDelete?: boolean | { deletedAt?: string; snakeCase?: boolean };
    softDeletes?: boolean | { deletedAt?: string; snakeCase?: boolean };
    [key: string]: unknown;
  };
  relations?: Record<string, RelationDefinition>;
  scopes?: ScopeOptions;
  admin?: AdminMetadata;
  rest?: RestMetadata;
  hooks?: Record<string, (...args: unknown[]) => unknown>;
  hidden?: string[];
  queryLimits?: {
    maxLimit?: number;
    defaultLimit?: number;
    maxIncludes?: number;
    maxFilterConditions?: number;
  };
  searchable?: string[];
  cache?: boolean | 'auto' | 'smart' | { strategy: 'auto' | 'smart' };
  rls?: ModelRlsConfig<any> | ModelRlsRuleCallback<any> | null;
  optimisticLock?: boolean | { column?: string };
  versionColumn?: string;
}

export interface ModelDefinition<TModel = Record<string, any>, TCreate = Partial<TModel>> {
  readonly _modelType?: TModel;
  readonly _createType?: TCreate;
  name: string;
  table: string;
  schema: ZodObject<Record<string, ZodTypeAny>>;
  _insertSchema?: ZodTypeAny;
  _partialSchema?: ZodTypeAny;
  primaryKey: string;
  indexes?: ModelIndexDefinition[];
  relations: Record<string, RelationDefinition>;
  scopes: {
    softDelete: boolean;
    timestamps: boolean;
    tenant: string | null;
  };
  options?: {
    timestamps?: boolean | { createdAt?: string; updatedAt?: string; snakeCase?: boolean };
    softDelete?: boolean | { deletedAt?: string; snakeCase?: boolean };
    [key: string]: unknown;
  };
  columns: Map<string, unknown>;
  admin: {
    enabled: boolean;
    label: string;
    icon: string | null;
    customFields: Record<string, unknown>;
    queries: Record<string, (repo: Repository<TModel>) => Promise<unknown>>;
  };
  rest: {
    enabled: boolean;
    path: string | null;
    allowInclude: string[] | null;
  };
  hidden: string[];
  queryLimits: {
    maxLimit?: number;
    defaultLimit?: number;
    maxIncludes?: number;
    maxFilterConditions?: number;
  };
  searchable?: string[];
  hooks: Record<string, unknown>;
  cache?: boolean | 'auto' | 'smart' | { strategy: 'auto' | 'smart' };
  rls?: ModelRlsConfig<any> | ModelRlsRuleCallback<any> | null;
  optimisticLock?: boolean | { column?: string };
  versionColumn?: string;
}

export declare class OrmError extends WebspressoError {
  model: string | null;
  constructor(message: string, details?: Record<string, unknown>);
}

export declare class UniqueConstraintError extends ConflictError {
  model: string | null;
  column: string | null;
  constraint: string | null;
  constructor(message?: string, details?: Record<string, unknown>);
}

export declare class ForeignKeyError extends BadRequestError {
  model: string | null;
  column: string | null;
  constraint: string | null;
  constructor(message?: string, details?: Record<string, unknown>);
}

export declare class NotNullError extends BadRequestError {
  model: string | null;
  column: string | null;
  constructor(message?: string, details?: Record<string, unknown>);
}

export declare class OptimisticLockError extends ConflictError {
  model: string | null;
  recordId: string | number | null;
  expectedVersion: number | null;
  constructor(message?: string, details?: Record<string, unknown>);
}

export function normalizeDbError(err: Error, modelName?: string | null): Error;

export function defineModel<TSchema extends ModelSchemaValue>(
  options: Omit<ModelOptions<TSchema>, 'schema'> & {
    schema: TSchema | ((ctx: ModelSchemaContext) => TSchema);
  }
): ModelDefinition<InferModelSchemaOutput<TSchema>, InferModelSchemaInput<TSchema>>;
export function defineModel<TSchema = ZodObject<any>>(
  options: ModelOptions<TSchema>
): ModelDefinition<InferModelSchemaOutput<TSchema>, InferModelSchemaInput<TSchema>>;

export function getModel<T = Record<string, any>>(name: string): ModelDefinition<T, any> | undefined;

export function getAllModels(): Map<string, ModelDefinition<any, any>>;

export function hasModel(name: string): boolean;

export function clearRegistry(): void;

export function isCascadeEnabled(relation: RelationDefinition, operation: 'delete' | 'restore'): boolean;

// --- ORM: schema & columns ---

/** zdb column helpers (id, string, timestamp, …) + `schema()` */
export interface Zdb {
  z: typeof import('zod').z;
  zod: typeof import('zod').z;
  schema<TShape extends ZdbSchemaShape>(shape: TShape): ZdbCompiledSchema<TShape>;
  id(options?: ZdbColumnOptions<number>): ZdbField<number, number | undefined>;
  uuid(options?: ZdbColumnOptions<string>): ZdbField<string, string | undefined>;
  nanoid(options?: number | ZdbColumnOptions<string>): ZdbField<string, string | undefined>;
  string<const TOpts extends number | ZdbColumnOptions<string> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<string, TOpts>;
  text<const TOpts extends ZdbColumnOptions<string> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<string, TOpts>;
  file<const TOpts extends number | ZdbColumnOptions<string> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<string, TOpts>;
  files<const TOpts extends ZdbColumnOptions<string[]> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<string[], TOpts>;
  integer<const TOpts extends ZdbColumnOptions<number> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<number, TOpts>;
  bigint<const TOpts extends ZdbColumnOptions<number> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<number, TOpts>;
  float<const TOpts extends ZdbColumnOptions<number> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<number, TOpts>;
  number<const TOpts extends ZdbColumnOptions<number> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<number, TOpts>;
  email<const TOpts extends number | ZdbColumnOptions<string> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<string, TOpts>;
  decimal<const TOpts extends ZdbColumnOptions<number> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<number, TOpts>;
  boolean<const TOpts extends ZdbColumnOptions<boolean> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<boolean, TOpts>;
  date<const TOpts extends ZdbColumnOptions<Date> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<Date, TOpts>;
  datetime<const TOpts extends ZdbColumnOptions<Date> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<Date, TOpts>;
  timestamp<const TOpts extends ZdbColumnOptions<Date> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<Date, TOpts>;
  json<
    T = unknown,
    const TOpts extends ZdbColumnOptions<T> = Record<string, never>
  >(options?: TOpts): ZdbField<ZdbOutFromOptions<T, TOpts>, ZdbOutFromOptions<T, TOpts> | undefined>;
  array<
    TItem extends ZodTypeAny,
    const TOpts extends ZdbColumnOptions<import('zod').z.output<TItem>[]> = Record<string, never>
  >(
    itemSchema: TItem,
    options?: TOpts
  ): ZdbField<
    ZdbOutFromOptions<import('zod').z.output<TItem>[], TOpts>,
    ZdbInFromOptions<import('zod').z.input<TItem>[], TOpts>
  >;
  array<const TOpts extends ZdbColumnOptions<unknown[]> = Record<string, never>>(
    options?: TOpts
  ): ZdbFieldFromOptions<unknown[], TOpts>;
  enum<
    const TValues extends readonly [string, ...string[]],
    const TOpts extends ZdbColumnOptions<TValues[number]> = Record<string, never>
  >(values: TValues, options?: TOpts): ZdbFieldFromOptions<TValues[number], TOpts>;
  enum<const TOpts extends ZdbColumnOptions<string> = Record<string, never>>(
    values: readonly string[],
    options?: TOpts
  ): ZdbFieldFromOptions<string, TOpts>;
  foreignKey<const TOpts extends ZdbColumnOptions<number> = Record<string, never>>(
    references: string,
    options?: TOpts
  ): ZdbFieldFromOptions<number, TOpts>;
  foreignUuid<const TOpts extends ZdbColumnOptions<string> = Record<string, never>>(
    references: string,
    options?: TOpts
  ): ZdbFieldFromOptions<string, TOpts>;
  foreignNanoid<const TOpts extends ZdbColumnOptions<string> = Record<string, never>>(
    references: string,
    options?: TOpts
  ): ZdbFieldFromOptions<string, TOpts>;
  timestamps(options: { snakeCase: true; createdAt?: never; updatedAt?: never }): {
    created_at: ZdbField<Date, Date | undefined>;
    updated_at: ZdbField<Date, Date | undefined>;
  };
  timestamps(options?: { snakeCase?: false; createdAt?: never; updatedAt?: never }): {
    createdAt: ZdbField<Date, Date | undefined>;
    updatedAt: ZdbField<Date, Date | undefined>;
  };
  timestamps(options: { snakeCase?: boolean; format?: 'snake' | 'camel'; createdAt?: string; updatedAt?: string }): Record<string, ZdbField<Date, Date | undefined>>;
  softDelete(options?: ZdbColumnOptions<Date>): ZdbField<Date | null, Date | null | undefined>;
  softDeletes(options: { snakeCase: true; deletedAt?: never }): {
    deleted_at: ZdbField<Date | null, Date | null | undefined>;
  };
  softDeletes(options?: { snakeCase?: false; deletedAt?: never }): {
    deletedAt: ZdbField<Date | null, Date | null | undefined>;
  };
  softDeletes(options: { snakeCase?: boolean; format?: 'snake' | 'camel'; deletedAt?: string }): Record<string, ZdbField<Date | null, Date | null | undefined>>;
}

export declare const zdb: Zdb;
export declare const z: typeof import('zod').z;
export declare const zod: typeof import('zod').z;

export function createSchemaHelpers(z: typeof import('zod').z): Zdb;

export function extractColumnsFromSchema(schema: ZodObject<Record<string, ZodTypeAny>>): Map<string, unknown>;

export function getColumnMeta(schema: ZodTypeAny): unknown;

// --- ORM: query / repository ---

export interface FindOptions {
  with?: string[];
  include?: string[];
  select?: string[];
  limit?: number;
  offset?: number;
}

export interface PaginatedResult<T = Record<string, any>> {
  data: T[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
}

export interface SearchOptions {
  mode?: 'auto' | 'fts' | 'like';
  language?: string;
  matchAllWords?: boolean;
  exact?: boolean;
  rank?: boolean;
  ftsTable?: string;
  boolean?: 'and' | 'or';
}

export interface CursorPaginateOptions<T = Record<string, any>> {
  after?: string | number | null;
  before?: string | number | null;
  limit?: number;
  cursorColumn?: (keyof T & string) | string;
  direction?: 'asc' | 'desc';
}

export interface CursorPaginatedResult<T = Record<string, any>> {
  data: T[];
  nextCursor: string | number | null;
  prevCursor: string | number | null;
  hasMore: boolean;
  limit: number;
}

export interface QueryBuilder<T = Record<string, any>> {
  select(...columns: (keyof T | string)[]): this;
  distinct(...columns: (keyof T | string)[]): this;
  where(column: keyof T | string, value: unknown): this;
  where(column: keyof T | string, operator: string, value: unknown): this;
  where(conditions: Partial<T> | Record<string, unknown>): this;
  orWhere(...args: unknown[]): this;
  whereNot(column: keyof T | string | Partial<T>, value?: unknown): this;
  orWhereNot(column: keyof T | string | Partial<T>, value?: unknown): this;
  whereIn(column: keyof T | string, values: unknown[]): this;
  orWhereIn(column: keyof T | string, values: unknown[]): this;
  whereNotIn(column: keyof T | string, values: unknown[]): this;
  orWhereNotIn(column: keyof T | string, values: unknown[]): this;
  whereNull(column: keyof T | string): this;
  orWhereNull(column: keyof T | string): this;
  whereNotNull(column: keyof T | string): this;
  orWhereNotNull(column: keyof T | string): this;
  whereBetween(column: keyof T | string, range: [unknown, unknown] | unknown[]): this;
  orWhereBetween(column: keyof T | string, range: [unknown, unknown] | unknown[]): this;
  whereNotBetween(column: keyof T | string, range: [unknown, unknown] | unknown[]): this;
  orWhereNotBetween(column: keyof T | string, range: [unknown, unknown] | unknown[]): this;
  whereRaw(sql: string, bindings?: unknown[]): this;
  orWhereRaw(sql: string, bindings?: unknown[]): this;
  groupBy(...columns: (keyof T | string)[]): this;
  groupByRaw(sql: string, bindings?: unknown[]): this;
  having(column: string, value: unknown): this;
  having(column: string, operator: string, value: unknown): this;
  orHaving(column: string, value: unknown): this;
  orHaving(column: string, operator: string, value: unknown): this;
  havingRaw(sql: string, bindings?: unknown[]): this;
  orHavingRaw(sql: string, bindings?: unknown[]): this;
  orderBy(column: keyof T | string, direction?: 'asc' | 'desc'): this;
  orderByRaw(sql: string, bindings?: unknown[]): this;
  search(term: string, columns?: string | string[], options?: SearchOptions): this;
  orSearch(term: string, columns?: string | string[], options?: SearchOptions): this;
  limit(n: number): this;
  offset(n: number): this;
  with(...relations: string[]): this;
  include(...relations: string[]): this;
  withCount(...relations: (string | string[])[]): this;
  whereHas(relation: string, callback?: (qb: QueryBuilder<Record<string, unknown>>) => void): this;
  withTrashed(): this;
  onlyTrashed(): this;
  forUser(user: Record<string, unknown> | null): this;
  withoutRls(): this;
  forTenant(tenantId: unknown): this;
  withoutTenant(): this;
  withContext(customContext: Partial<ScopeContext>): this;
  asAction(action: ModelRlsAction): this;
  first(): Promise<T | null>;
  list(): Promise<T[]>;
  get(): Promise<T[]>;
  find(): Promise<T[]>;
  count(): Promise<number>;
  paginate(page?: number, perPage?: number): Promise<PaginatedResult<T>>;
  paginate(options: { page?: number; perPage?: number; limit?: number }): Promise<PaginatedResult<T>>;
  cursorPaginate(options?: CursorPaginateOptions<T>): Promise<CursorPaginatedResult<T>>;
  chunk(size: number, callback: (rows: T[], chunkIndex: number) => Promise<boolean | void> | boolean | void): Promise<void>;
  pluck<K extends keyof T & string>(column: K): Promise<T[K][]>;
  pluck(column: string): Promise<unknown[]>;
  value<K extends keyof T & string>(column: K): Promise<T[K] | null>;
  value(column: string): Promise<unknown>;
  increment(column: (keyof T & string) | string, amount?: number): Promise<number>;
  decrement(column: (keyof T & string) | string, amount?: number): Promise<number>;
  exists(): Promise<boolean>;
  clone(): QueryBuilder<T>;
  getWiths(): string[];
  delete(): Promise<number>;
  forceDelete(): Promise<number>;
  update(data: Partial<T> | Record<string, unknown>): Promise<number>;
  [key: string]: unknown;
}

export interface BatchOptions {
  chunkSize?: number;
  transaction?: boolean;
  validate?: boolean;
  hooks?: boolean;
  returning?: boolean;
}

export interface UpsertOptions extends BatchOptions {
  updateColumns?: string[] | Record<string, unknown>;
}

export interface BatchUpsertOptions extends BatchOptions {
  updateColumns?: string[] | Record<string, unknown>;
}

export interface Repository<T = Record<string, any>, TCreate = Partial<T>> {
  findById(id: string | number, options?: FindOptions): Promise<T | null>;
  findOne(conditions: Partial<T> | Record<string, unknown>, options?: FindOptions): Promise<T | null>;
  findAll(options?: FindOptions): Promise<T[]>;
  find(conditions?: Partial<T> | Record<string, unknown>, options?: FindOptions): Promise<T[]>;
  create(data: TCreate | Partial<T> | Record<string, unknown>): Promise<T>;
  createMany(data: (TCreate | Partial<T> | Record<string, unknown>)[], options?: BatchOptions): Promise<T[]>;
  createBatch(data: (TCreate | Partial<T> | Record<string, unknown>)[], options?: BatchOptions): Promise<T[]>;
  upsert(
    data: TCreate | Partial<T> | Record<string, unknown>,
    conflictTarget?: string | string[],
    updateColumns?: string[] | Record<string, unknown>,
    options?: UpsertOptions
  ): Promise<T | null>;
  upsertBatch(
    data: (TCreate | Partial<T> | Record<string, unknown>)[],
    conflictTarget?: string | string[],
    options?: BatchUpsertOptions
  ): Promise<T[]>;
  update(id: string | number, data: Partial<T> | Record<string, unknown>): Promise<T | null>;
  updateWhere(conditions: Partial<T> | Record<string, unknown>, data: Partial<T> | Record<string, unknown>): Promise<number>;
  increment(id: string | number, column: (keyof T & string) | string, amount?: number): Promise<T | null>;
  decrement(id: string | number, column: (keyof T & string) | string, amount?: number): Promise<T | null>;
  findOrCreate(conditions: Partial<T> | Record<string, unknown>, defaults?: TCreate | Partial<T> | Record<string, unknown>): Promise<T>;
  updateOrCreate(conditions: Partial<T> | Record<string, unknown>, values?: TCreate | Partial<T> | Record<string, unknown>): Promise<T>;
  delete(id: string | number, options?: { cascade?: boolean; deletedAt?: Date }): Promise<boolean>;
  forceDelete(id: string | number, options?: { cascade?: boolean }): Promise<boolean>;
  restore(id: string | number, options?: { cascade?: boolean; allChildren?: boolean }): Promise<T | null>;
  query(): QueryBuilder<T>;
  raw(sql: string, bindings?: unknown[]): Promise<unknown>;
  count(conditions?: Partial<T> | Record<string, unknown>): Promise<number>;
  exists(conditions?: Partial<T> | Record<string, unknown>): Promise<boolean>;
  with(...relations: string[]): QueryBuilder<T>;
  include(...relations: string[]): QueryBuilder<T>;
  search(term: string, columns?: string | string[], options?: SearchOptions): QueryBuilder<T>;
  forUser(user: Record<string, unknown> | null): Repository<T, TCreate>;
  withoutRls(): Repository<T, TCreate>;
  forTenant(tenantId: unknown): Repository<T, TCreate>;
  withoutTenant(): Repository<T, TCreate>;
  withContext(customContext: Partial<ScopeContext>): Repository<T, TCreate>;
  getScopeContext(): ScopeContext;
  model: ModelDefinition<T, TCreate>;
}

// --- ORM: database ---

export interface MigrationConfig {
  directory?: string;
  tableName?: string;
}

export interface OrmMemoryCacheOptions {
  maxEntries?: number;
  defaultTtlMs?: number;
}

export interface OrmDatabaseCacheConfig {
  enabled?: boolean;
  defaultStrategy?: 'auto' | 'smart';
  provider?: {
    get(key: string): unknown;
    set(key: string, value: unknown, opts?: { tags?: string[]; ttlMs?: number }): void;
    invalidateTags(tags: string[]): void;
    clear(): void;
    getSizeStats(): { entries: number; tags: number };
  };
  memory?: OrmMemoryCacheOptions;
}

export interface DatabaseConfig {
  client?: string;
  connection?: string | Record<string, unknown>;
  d1?: unknown;
  models?: string;
  migrations?: MigrationConfig;
  pool?: Record<string, unknown>;
  useNullAsDefault?: boolean;
  cache?: boolean | OrmDatabaseCacheConfig;
  slowQueryThresholdMs?: number;
  onSlowQuery?: (info: { sql: string; durationMs: number; method: string | null }) => void;
  [key: string]: unknown;
}

export interface OrmCachePublicApi {
  purge(): void;
  invalidateTags(tags: string[]): void;
  invalidateModel(modelName: string): void;
  getMetrics(): Record<string, unknown>;
  resetMetrics(): void;
}

export interface MigrationStatus {
  name: string;
  completed: boolean;
  ran_at: Date | null;
  batch: number | null;
}

export interface MigrationResult {
  batch: number;
  migrations: string[];
}

export interface MakeMigrationResult {
  filename: string;
  filepath: string;
  content: string | null;
}

export interface MigrationUnlockOptions {
  force?: boolean;
  staleLockThresholdMs?: number;
}

export interface SchemaDiffChange {
  type: 'create_table' | 'drop_table' | 'add_column' | 'drop_column' | 'alter_column' | string;
  table: string;
  column?: string;
  details?: Record<string, unknown>;
}

export interface MigrationManager {
  latest(): Promise<MigrationResult>;
  rollback(options?: { all?: boolean }): Promise<MigrationResult>;
  currentVersion(): Promise<string>;
  status(): Promise<MigrationStatus[]>;
  make(name: string, options?: { content?: string }): Promise<string | MakeMigrationResult>;
  up(name: string): Promise<void>;
  down(name: string): Promise<void>;
  getConfig(): MigrationConfig & { directory: string; tableName: string };
  hasTable(): Promise<boolean>;
  unlock(options?: MigrationUnlockOptions): Promise<boolean | void>;
  diff(options?: { models?: ModelDefinition<Record<string, unknown>, Record<string, unknown>>[]; includeDrops?: boolean; detectAlterations?: boolean }): Promise<{ hasChanges: boolean; changes: SchemaDiffChange[] }>;
  makeMigrations(options?: { modelsDir?: string; dryRun?: boolean; includeDrops?: boolean; detectAlterations?: boolean; name?: string }): Promise<{ hasChanges: boolean; created: MakeMigrationResult[]; skipped: string[] }>;
}

export interface WebspressoModels {
  [key: string]: Record<string, any>;
}

export interface WebspressoServices {
  [key: string]: { input: any; output: any };
}

export interface WebspressoServiceCaller {
  <K extends keyof WebspressoServices>(
    name: K,
    input?: WebspressoServices[K]['input'],
    opts?: unknown
  ): Promise<WebspressoServices[K]['output']>;
  <TInput = unknown, TOutput = unknown>(
    name: string,
    input?: TInput,
    opts?: unknown
  ): Promise<TOutput>;
}

export interface ScopedDatabaseView {
  getRepository<K extends keyof WebspressoModels>(modelName: K, scopeContext?: ScopeContext): Repository<WebspressoModels[K]>;
  getRepository<T, TCreate = Partial<T>>(model: ModelDefinition<T, TCreate>, scopeContext?: ScopeContext): Repository<T, TCreate>;
  getRepository<T = Record<string, any>, TCreate = Partial<T>>(modelName: string, scopeContext?: ScopeContext): Repository<T, TCreate>;
  query<K extends keyof WebspressoModels>(modelName: K, scopeContext?: ScopeContext): QueryBuilder<WebspressoModels[K]>;
  query<T, TCreate = Partial<T>>(model: ModelDefinition<T, TCreate>, scopeContext?: ScopeContext): QueryBuilder<T>;
  query<T = Record<string, any>>(modelName: string, scopeContext?: ScopeContext): QueryBuilder<T>;
}

export interface TransactionContext extends ScopedDatabaseView {
  trx: Knex.Transaction;
  knex: Knex.Transaction;
  createRepository<T, TCreate = Partial<T>>(model: ModelDefinition<T, TCreate>, scopeContext?: ScopeContext): Repository<T, TCreate>;
  transaction<T>(callback: (ctx: TransactionContext) => Promise<T>, scopeContext?: ScopeContext): Promise<T>;
  afterCommit(callback: () => void | Promise<void>): void;
  afterRollback(callback: (error?: unknown) => void | Promise<void>): void;
  forTenant(tenantId: unknown): TransactionContext;
  forUser(user: Record<string, unknown> | null): TransactionContext;
  withoutRls(): TransactionContext;
  withoutTenant(): TransactionContext;
  getScopeContext(): ScopeContext;
}

export interface DatabaseInstance extends ScopedDatabaseView {
  knex: Knex;
  migrate: MigrationManager;
  getModel<T = Record<string, any>, TCreate = Partial<T>>(name: string): ModelDefinition<T, TCreate>;
  hasModel(name: string): boolean;
  getAllModels(): ModelDefinition<any, any>[];
  registerModel<T = Record<string, any>, TCreate = Partial<T>>(model: ModelDefinition<T, TCreate>): void;
  createRepository<T, TCreate = Partial<T>>(model: ModelDefinition<T, TCreate>, scopeContext?: ScopeContext): Repository<T, TCreate>;
  forUser(user: Record<string, unknown> | null): ScopedDatabaseView;
  withoutRls(): ScopedDatabaseView;
  forTenant(tenantId: unknown): ScopedDatabaseView;
  withoutTenant(): ScopedDatabaseView;
  transaction<T>(callback: (ctx: TransactionContext) => Promise<T>, scopeContext?: ScopeContext): Promise<T>;
  runInTransaction<T>(callback: (ctx: TransactionContext) => Promise<T>, scopeContext?: ScopeContext): Promise<T>;
  batch<T = unknown>(
    queriesOrCallback: Array<unknown> | ((batch: { add(q: unknown): unknown; raw(sql: string, bindings?: unknown[]): unknown }) => Promise<unknown> | unknown)
  ): Promise<T[]>;
  getAmbientTransaction(): Knex.Transaction | null;
  hasActiveTransaction(): boolean;
  createSeeder(): unknown;
  cache: OrmCachePublicApi | null;
  destroy(): Promise<void>;
}

export function createDatabase(config: DatabaseConfig): DatabaseInstance;
export function createD1Knex(d1Database: unknown, options?: Record<string, unknown>): Knex;
export declare const Client_D1: unknown;
export function executeD1Batch(
  d1Database: unknown,
  queriesOrCallback: Array<any> | ((batch: { add(q: any): any; raw(sql: string, bindings?: any[]): any }) => Promise<any> | any)
): Promise<Array<any>>;
export function normalizeD1Bindings(rawBindings?: any[]): any[];

export interface ServerlessPoolEnvironment {
  isServerless: boolean;
  platform: 'cloudrun' | 'aws-lambda' | 'ecs' | 'serverless' | 'standard';
}

export function isServerlessEnvironment(env?: Record<string, string>): ServerlessPoolEnvironment;
export function normalizeServerlessPoolConfig(
  knexConfig?: any,
  optionsOrEnv?: Record<string, any>
): any;

// --- Webspresso DB Studio Subsystem ---

export interface StudioOptions {
  knex?: Knex;
  db?: DatabaseInstance;
  app?: any;
  queue?: any;
  port?: number;
  host?: string;
  open?: boolean;
  silent?: boolean;
}

export interface StudioTelemetrySnapshot {
  timestamp: string;
  uptimeSeconds: number;
  nodeVersion: string;
  pid: number;
  memory: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    externalMb: number;
  };
  pool: {
    client: string;
    used: number;
    free: number;
    pending: number;
  };
  breakers: Array<{
    name: string;
    state: string;
    failures: number;
    successes: number;
    totalCalls: number;
    failureRate: number;
    lastFailureTime: number | null;
  }>;
  queue: {
    enabled: boolean;
    activeWorkers?: number;
    concurrency?: number;
    registeredJobs?: string[];
    isPaused?: boolean;
    isRunning?: boolean;
    waiting?: number;
    [key: string]: any;
  };
}

export interface StudioInstance {
  server: import('http').Server;
  url: string;
  close: () => Promise<void>;
}

export function startStudio(options?: StudioOptions): Promise<StudioInstance>;
export function createStudioApp(options?: StudioOptions): import('express').Express;
export function getTelemetrySnapshot(knex?: Knex, options?: StudioOptions): Promise<StudioTelemetrySnapshot>;

export function runWithAmbientTransaction<T>(trx: Knex.Transaction, callback: () => Promise<T> | T): Promise<T>;
export function getAmbientTransaction(): Knex.Transaction | null;
export function hasAmbientTransaction(): boolean;
export function onTransactionCommit(callback: () => void | Promise<void>): void;
export function onTransactionRollback(callback: (error?: unknown) => void | Promise<void>): void;
export function createTransactionContext(trx: Knex.Transaction, scopeContext?: ScopeContext): TransactionContext;
export function runTransaction<T>(knex: Knex, callback: (ctx: TransactionContext) => Promise<T>, scopeContext?: ScopeContext): Promise<T>;
export function calculateSafeChunkSize(knexInstance: unknown, columnCount?: number, requestedChunkSize?: number | null): number;
export function chunkArray<T>(array: T[], size: number): T[][];

export function createMemoryCacheProvider(options?: OrmMemoryCacheOptions): {
  get(key: string): unknown;
  set(key: string, value: unknown, opts?: { tags?: string[]; ttlMs?: number }): void;
  invalidateTags(tags: string[]): void;
  clear(): void;
  getSizeStats(): { entries: number; tags: number };
};

// --- ORM: Model Factory & Seeding (AdonisJS Lucid-inspired) ---

export interface FactoryBuilder<T = Record<string, any>> {
  count(n: number): FactoryBuilder<T>;
  state(...stateNames: string[]): FactoryBuilder<T>;
  apply(...stateNames: string[]): FactoryBuilder<T>;
  merge(overrides: Partial<T>): FactoryBuilder<T>;
  make(overrides?: Partial<T>): T | T[];
  create(options: { db?: DatabaseInstance | Repository<T>; merge?: Partial<T> } | DatabaseInstance | Repository<T>): Promise<T | T[]>;
}

export function defineFactory<T = Record<string, any>>(
  modelName: string,
  definitionFn: (ctx: { faker: any; index: number }) => Partial<T>
): FactoryBuilder<T> & {
  state(name: string, handler: ((ctx: { faker: any; index: number; current: Partial<T> }) => Partial<T>) | Partial<T>): FactoryBuilder<T>;
  registerState(name: string, handler: ((ctx: { faker: any; index: number; current: Partial<T> }) => Partial<T>) | Partial<T>): FactoryBuilder<T>;
};

// --- ORM: Schema Diff & Makemigrations (Django-inspired) ---

export function diffSchema(options: { knex: Knex; models?: ModelDefinition<any>[]; includeDrops?: boolean }): Promise<{ hasChanges: boolean; changes: Array<any> }>;
export function makeMigrations(options: { knex: Knex; modelsDir?: string; migrationDir?: string; dryRun?: boolean; includeDrops?: boolean; name?: string }): Promise<{ hasChanges: boolean; created: Array<any>; skipped: Array<any> }>;

// --- Cloud Database Migrations ---

export interface CloudMigrationOptions {
  migrationConfig?: Record<string, unknown>;
  dryRun?: boolean;
  unlockIfStale?: boolean;
  waitForDb?: boolean;
  retries?: number;
  logger?: (message: string) => void;
}

export interface CloudMigrationResult {
  success: boolean;
  batch: number;
  applied: string[];
  pendingBefore: string[];
  durationMs: number;
  dryRun: boolean;
}

export function waitForDatabaseConnection(knex: unknown, options?: { retries?: number; initialDelayMs?: number; maxDelayMs?: number; onRetry?: (info: unknown) => void }): Promise<boolean>;
export function freeStaleMigrationLock(knex: unknown, migrationConfig?: Record<string, unknown>): Promise<boolean>;
export function getMigrationStatus(knex: unknown, migrationConfig?: Record<string, unknown>): Promise<{ completed: string[]; pending: string[] }>;
export function runCloudMigration(knex: unknown, options?: CloudMigrationOptions): Promise<CloudMigrationResult>;

// --- ORM: nanoid / zod ---

export function generateNanoid(options?: { maxLength?: number } | number): string;

export declare const zodNanoid: ZodTypeAny;

export function extendZ(z: typeof import('zod').z): typeof import('zod').z;

// --- ORM: sanitize ---

export function omitHiddenColumns(record: unknown, model: ModelDefinition): unknown;

export function sanitizeForOutput(
  records: unknown,
  model: ModelDefinition
): unknown;

// --- ORM: events ---

export declare const ModelEvents: {
  on(event: string, handler: (...args: unknown[]) => void): void;
  emit(event: string, ...args: unknown[]): void;
  emitAsync?(event: string, ...args: unknown[]): Promise<void>;
  [key: string]: unknown;
};

export declare const Hooks: Record<string, string>;

export class HookCancellationError extends Error {
  reason: string;
  model: string;
  hook: string;
  constructor(reason: string, model: string, hook: string);
}

export function createEventContext(
  model: string,
  operation: string,
  trx?: unknown | null
): {
  model: string;
  operation: string;
  trx: unknown | null;
  isCancelled: boolean;
  cancelReason: string | null;
  cancel(reason?: string): void;
};

// --- ORM: Query Complexity & DoS Protection ---

export class QueryComplexityError extends BadRequestError {
  code: string;
}

export declare const DEFAULT_QUERY_LIMITS: {
  maxLimit: number;
  defaultLimit: number;
  maxIncludes: number;
  maxFilterConditions: number;
};

export function resolveQueryLimits(model?: ModelDefinition): typeof DEFAULT_QUERY_LIMITS;

export function validateQueryComplexity(
  model?: ModelDefinition,
  params?: {
    perPage?: number;
    limit?: number;
    includes?: string[];
    filterCount?: number;
    strict?: boolean;
  }
): {
  limit: number;
  perPage: number;
  includes: string[];
};

export function buildSearchClause(params: {
  knex: any;
  model: any;
  term: string;
  columns?: string | string[];
  options?: SearchOptions;
}): {
  raw: true;
  sql: string;
  bindings: any[];
  boolean: 'and' | 'or';
  rankClause: { sql: string; bindings: any[] } | null;
} | null;

export function tokenizeSearchTerm(term: string): string[];

export function detectDialect(knex: any): 'sqlite' | 'postgres' | 'mysql' | 'generic';

export interface SchemaExplorerPluginOptions {
  /** Raw JSON API endpoint path (default: '/_schema') */
  path?: string;
  /** Force enable/disable raw API (default: auto based on NODE_ENV) */
  enabled?: boolean;
  /** Model names to exclude from schema exploration */
  exclude?: string[];
  /** Include column metadata (default: true) */
  includeColumns?: boolean;
  /** Include relation metadata (default: true) */
  includeRelations?: boolean;
  /** Include scope configuration (default: true) */
  includeScopes?: boolean;
  /** Custom authorization check for raw endpoint */
  authorize?: (req: any) => boolean;
  /** Register interactive page in Admin Panel when adminPanelPlugin is present (default: true) */
  admin?: boolean;
  /** Path within admin panel (default: '/schema') */
  adminPath?: string;
  /** Admin sidebar menu label (default: 'Schema Explorer') */
  menuLabel?: string;
  /** Admin sidebar icon (default: 'database') */
  menuIcon?: string;
  /** Admin sidebar menu order (default: 85) */
  menuOrder?: number;
  /** Admin page title (default: menuLabel or 'Schema Explorer') */
  title?: string;
  /** Admin page title alias */
  adminTitle?: string;
  /** Admin API prefix (default: '/schema') */
  apiPrefix?: string;
}

export interface DashboardPluginOptions {
  /** Base URL path for the developer dashboard (default: '/_webspresso') */
  path?: string;
  /** Custom dashboard title displayed in HTML <title> and header (default: 'Webspresso Developer Dashboard') */
  title?: string;
  /** Enable or disable the plugin (default: true) */
  enabled?: boolean;
}

export function dashboardPlugin(options?: DashboardPluginOptions): WebspressoPlugin;
export function devToolbarPlugin(options?: DashboardPluginOptions): WebspressoPlugin;
export function devtoolsPlugin(options?: DashboardPluginOptions): WebspressoPlugin;

export function schemaExplorerPlugin(options?: SchemaExplorerPluginOptions): WebspressoPlugin;

export interface AdminPanelPluginOptions {
  /** Database instance (required) */
  db?: any;
  /** Base URL path for the admin panel (default: '/_admin') */
  path?: string;
  /** Enable or disable the plugin (default: true) */
  enabled?: boolean;
  /** Custom admin panel title displayed in HTML <title> and header (default: 'Admin Panel') */
  title?: string;
  /** Dynamic page title template where %s is page title and %b is base title (default: '%s | %b') */
  titleTemplate?: string;
  /** Session secret for admin auth cookie encryption */
  sessionSecret?: string;
  /** Auth manager instance for optional user management integration */
  auth?: any;
  /** User management configuration */
  userManagement?: {
    enabled?: boolean;
    model?: string;
    fields?: Record<string, string>;
  };
  /** Staff user management option (default: true) */
  adminUsers?: boolean | { enabled?: boolean };
  /** Custom registry configuration callback */
  configure?: (registry: any) => void;
  /** POST URL for file uploads */
  uploadUrl?: string;
  /** Sanitize rich-text HTML values (default: true) */
  richTextSanitize?: boolean;
  /** Auto-register data exchange export/import services (default: true) */
  dataExchange?: boolean;
  /** Admin login brute-force protection / rate limiting (default: enabled with 5 attempts per 15 mins) */
  loginRateLimit?: boolean | {
    enabled?: boolean;
    maxAttempts?: number;
    windowMs?: number;
    blockDurationMs?: number;
  };
  /** Lazy / On-Demand mount: defers plugin initialization until first request to adminPath or service execution */
  lazy?: boolean | LazyPluginOptions;
  [key: string]: unknown;
}

export interface LazyPluginOptions {
  name?: string;
  prefix?: string | string[];
  services?: string[];
  helpers?: string[];
  events?: string[];
  dependencies?: Record<string, string> | string[];
  csp?: Record<string, string[]>;
  onHydrate?: (realPlugin: WebspressoPlugin) => void;
}

export interface LazyPlugin extends WebspressoPlugin {
  isLazy: true;
  readonly isHydrated: boolean;
  hydrate(): WebspressoPlugin;
}

export function lazyPlugin(
  pluginFactory: (() => WebspressoPlugin) | WebspressoPlugin,
  lazyOptions?: LazyPluginOptions
): LazyPlugin;

export function defineLazyPlugin(
  pluginFactory: (() => WebspressoPlugin) | WebspressoPlugin,
  lazyOptions?: LazyPluginOptions
): LazyPlugin;

export function adminPanelPlugin(options?: AdminPanelPluginOptions): WebspressoPlugin;

export interface DataExchangePluginOptions {
  enabled?: boolean;
  db?: any;
  adminPath?: string;
  maxRows?: number;
  maxFileBytes?: number;
  [key: string]: unknown;
}

export function dataExchangePlugin(options?: DataExchangePluginOptions): WebspressoPlugin;

export interface SitemapDynamicSource {
  model?: string;
  query?: (db: any) => Promise<any[]>;
  urlPattern: string;
  fields?: Record<string, string>;
  lastmodField?: string;
  changefreq?: string;
  priority?: number;
  i18n?: boolean;
  filter?: (record: any) => boolean;
  transform?: (record: any) => any;
}

export interface SitemapPluginOptions {
  hostname?: string;
  exclude?: string[];
  changefreq?: string;
  priority?: number;
  i18n?: boolean;
  locales?: string[];
  robots?: boolean;
  robotsDisallow?: string[];
  dynamicSources?: SitemapDynamicSource[];
  db?: any;
  cacheMaxAge?: number;
  [key: string]: unknown;
}

export function sitemapPlugin(options?: SitemapPluginOptions): WebspressoPlugin;

export interface SeoCheckerSettings {
  [key: string]: any;
}

export interface SeoCheckerPluginOptions {
  enabled?: boolean;
  settings?: SeoCheckerSettings;
  [key: string]: unknown;
}

export function seoCheckerPlugin(options?: SeoCheckerPluginOptions): WebspressoPlugin;

export interface AnalyticsPluginOptions {
  google?: {
    measurementId?: string;
    adsId?: string;
    verificationCode?: string;
  };
  gtm?: {
    containerId?: string;
  };
  yandex?: {
    counterId?: string | number;
    verificationCode?: string;
    webvisor?: boolean;
    clickmap?: boolean;
    trackLinks?: boolean;
    accurateTrackBounce?: boolean;
  };
  bing?: {
    uetId?: string;
    verificationCode?: string;
  };
  facebook?: {
    pixelId?: string;
    domainVerification?: string;
  };
  pinterest?: {
    verificationCode?: string;
  };
  [key: string]: unknown;
}

export function analyticsPlugin(options?: AnalyticsPluginOptions): WebspressoPlugin;

export interface SiteAnalyticsRetentionConfig {
  enabled?: boolean;
  days?: number;
  errorDays?: number;
  intervalMs?: number;
  runOnStart?: boolean;
}

export interface SiteAnalyticsPurgeResult {
  viewsDeleted: number;
  errorsDeleted: number;
  viewsCutoff: string;
  errorsCutoff: string;
}

export interface SiteAnalyticsPurgeOptions {
  days?: number;
  errorDays?: number;
  olderThan?: Date;
  errorsOlderThan?: Date;
  tableName?: string;
  errorsTableName?: string;
}

export interface SiteAnalyticsPluginOptions {
  db?: any;
  tableName?: string;
  errorsTableName?: string;
  excludePaths?: (string | RegExp)[];
  excludeBots?: boolean;
  customBots?: string[];
  anonymizeIp?: boolean;
  trustProxy?: boolean;
  collectErrors?: boolean;
  dashboard?: boolean;
  retentionDays?: number;
  errorRetentionDays?: number;
  cleanupIntervalMs?: number;
  autoCleanup?: boolean;
  cleanupOnStart?: boolean;
  retention?: boolean | SiteAnalyticsRetentionConfig;
  [key: string]: unknown;
}

export function siteAnalyticsPlugin(options?: SiteAnalyticsPluginOptions): WebspressoPlugin & {
  api?: {
    purge(options?: SiteAnalyticsPurgeOptions): Promise<SiteAnalyticsPurgeResult>;
    purgeAnalyticsData(knex: any, options?: SiteAnalyticsPurgeOptions): Promise<SiteAnalyticsPurgeResult>;
    startCleanup(intervalMs?: number): void;
    stopCleanup(): void;
    getRetentionConfig(): SiteAnalyticsRetentionConfig;
  };
  dispose?(): void;
  shutdown?(): void;
};

export interface AuditLogRetentionConfig {
  enabled?: boolean;
  autoCleanup?: boolean;
  days?: number;
  intervalMs?: number;
  runOnStart?: boolean;
}

export interface AuditLogPluginOptions {
  db: any;
  title?: string;
  adminTitle?: string;
  pageTitle?: string;
  adminPath?: string;
  tableName?: string;
  includeDefaultPage?: boolean;
  apiPrefix?: string;
  registerRecordAction?: boolean;
  retentionDays?: number;
  cleanupIntervalMs?: number;
  autoCleanup?: boolean;
  cleanupOnStart?: boolean;
  cleanupStartDelayMs?: number;
  retention?: boolean | AuditLogRetentionConfig;
  [key: string]: unknown;
}

export function auditLogPlugin(options?: AuditLogPluginOptions): WebspressoPlugin & {
  api?: {
    purge(options?: { tableName?: string; days?: number; retentionDays?: number; olderThan?: Date | string | number }): Promise<number>;
    purgeAuditLogs(knex?: any, options?: { tableName?: string; days?: number; retentionDays?: number; olderThan?: Date | string | number }): Promise<number>;
    startCleanup(intervalMs?: number): void;
    stopCleanup(): void;
    getRetentionConfig(): AuditLogRetentionConfig;
    queryLogs(filters?: Record<string, unknown>): Promise<any[]>;
    queryTimeline(model: string, recordId: string | number): Promise<any[]>;
    getRecordTimeline(model: string, recordId: string | number): Promise<any[]>;
    getMigrationTemplate(tableName?: string): string;
  };
  dispose?(): void;
  shutdown?(): void;
};

export interface EmailRetentionConfig {
  enabled?: boolean;
  autoCleanup?: boolean;
  days?: number;
  intervalMs?: number;
  runOnStart?: boolean;
}

export interface EmailPluginOptions {
  db?: any;
  title?: string;
  adminTitle?: string;
  transport?: any;
  smtp?: any;
  defaults?: Record<string, unknown>;
  templatesDir?: string;
  templates?: Record<string, string>;
  tableName?: string;
  includeAdminPage?: boolean;
  adminPath?: string;
  apiPrefix?: string;
  auth?: any;
  authEmails?: any;
  emailTemplates?: any;
  manifest?: any;
  logToDb?: boolean;
  retentionDays?: number;
  cleanupIntervalMs?: number;
  autoCleanup?: boolean;
  cleanupOnStart?: boolean;
  cleanupStartDelayMs?: number;
  retention?: boolean | EmailRetentionConfig;
  [key: string]: unknown;
}

export function emailPlugin(options?: EmailPluginOptions): WebspressoPlugin & {
  api?: {
    send(options: Record<string, unknown>): Promise<any>;
    sendTemplate(name: string, options: Record<string, unknown>): Promise<any>;
    preview(nameOrOpts: any, data?: Record<string, unknown>): Promise<any>;
    registerTemplate(id: string, source: string): void;
    listTemplates(): any[];
    verifyConnection(): Promise<any>;
    queryLogs(filters?: Record<string, unknown>): Promise<any>;
    purge(options?: { tableName?: string; days?: number; retentionDays?: number; olderThan?: Date | string | number }): Promise<number>;
    purgeLogs(options?: { tableName?: string; days?: number; retentionDays?: number; olderThan?: Date | string | number }): Promise<number>;
    startCleanup(intervalMs?: number): void;
    stopCleanup(): void;
    getRetentionConfig(): EmailRetentionConfig;
    getMigrationTemplate(tableName?: string): string;
    isTransportReady(): boolean;
    loadFromManifest(chunks: any): void;
    emailPluginOptionsFromManifest(manifest: any): any;
    mailer?: Mailer;
    Mailable?: typeof Mailable;
    getOutbox?(): any[];
    clearOutbox?(): void;
    lastMessage?(): any;
  };
  dispose?(): void;
  shutdown?(): void;
};

export class Mailable {
  constructor();
  to(recipient: string | string[] | any, name?: string): this;
  from(address: string, name?: string): this;
  replyTo(address: string): this;
  cc(recipient: string | string[]): this;
  bcc(recipient: string | string[]): this;
  subject(subj: string): this;
  template(tplName: string): this;
  html(htmlContent: string): this;
  text(textContent: string): this;
  mjml(mjmlContent: string): this;
  view(templateOrData: string | Record<string, unknown>, data?: Record<string, unknown>): this;
  data(keyOrObj: string | Record<string, unknown>, value?: any): this;
  attach(attachment: any): this;
  header(key: string, value: string): this;
  prepare(): void;
  build(): void;
  toMessage(): Record<string, any>;
}

export class Mailer {
  constructor(options?: any);
  send(mailableOrOptions: Mailable | Record<string, any>): Promise<any>;
  preview(mailableOrOptions: Mailable | Record<string, any>): Promise<any>;
  getOutbox(): any[];
  clearOutbox(): void;
  lastMessage(): any;
  verify(): Promise<any>;
}

export function createMailer(options?: any): Mailer;

export class MemoryTransport {
  outbox: any[];
  constructor(options?: any);
  sendMail(mailOptions: any): Promise<any>;
  getOutbox(): any[];
  clearOutbox(): void;
  lastMessage(): any;
  findById(id: string): any;
  verify(): Promise<boolean>;
}

export class ConsoleTransport {
  constructor(options?: any);
  sendMail(mailOptions: any): Promise<any>;
  verify(): Promise<boolean>;
}

export class FileTransport {
  dir: string;
  constructor(options?: any);
  sendMail(mailOptions: any): Promise<any>;
  verify(): Promise<boolean>;
}

export interface RecaptchaPluginOptions {
  siteKey: string;
  secretKey?: string;
  version?: 'v2' | 'v3';
  minScore?: number;
  expectedAction?: string;
  defaultV3Action?: string;
  [key: string]: unknown;
}

export function recaptchaPlugin(options?: RecaptchaPluginOptions): WebspressoPlugin;

export interface SwaggerPluginOptions {
  /** Base path for docs (default: '/_swagger') */
  path?: string;
  /** UI playground engine: 'swagger' or 'scalar' (default: 'swagger') */
  ui?: 'swagger' | 'scalar';
  /** Enable plugin (defaults to true in development) */
  enabled?: boolean;
  /** Custom authorization guard */
  authorize?: (req: any) => boolean;
  /** Automatically merge ORM model schemas into components.schemas */
  includeOrmSchemas?: boolean;
  /** Exclude specific ORM models from documentation */
  ormExclude?: string[];
  /** OpenAPI info.title override */
  title?: string;
  /** OpenAPI info.version override */
  version?: string;
  /** OpenAPI info.description override */
  description?: string;
  /** Primary server URL in spec */
  serverUrl?: string;
  /** Theme for Scalar UI ('default', 'purple', 'solarized', etc.) */
  theme?: string;
  /** Dark mode default for Scalar UI */
  darkMode?: boolean;
  /** Auto-register in Admin Panel if admin-panel plugin is present (default: true) */
  admin?: boolean;
  /** Admin menu and page title (default: 'API Docs') */
  adminTitle?: string;
  /** Admin menu sort order (default: 92) */
  adminOrder?: number;
  /** Custom options passed to Scalar */
  scalarOptions?: Record<string, unknown>;
  /** Custom options passed to Swagger UI */
  swaggerOptions?: Record<string, unknown>;
}

export function swaggerPlugin(options?: SwaggerPluginOptions): WebspressoPlugin;
export function openapiPlugin(options?: SwaggerPluginOptions): WebspressoPlugin;
export function apiDocsPlugin(options?: SwaggerPluginOptions): WebspressoPlugin;

export interface HealthCheckPluginOptions {
  path?: string;
  enabled?: boolean;
  authorize?: (req: any) => boolean;
  verbose?: boolean;
  checks?: (context: { req: any; db: any; options: any }) => Promise<Record<string, string>> | Record<string, string>;
  [key: string]: unknown;
}

export function healthCheckPlugin(options?: HealthCheckPluginOptions): WebspressoPlugin;

export interface RedirectRule {
  from: string | RegExp;
  to: string;
  status?: number;
  /** Use `'*'` to match any HTTP method; default follows `defaultMethods` on the plugin. */
  methods?: string[] | '*';
}

export interface RedirectPluginOptions {
  rules?: RedirectRule[];
  /** Default when a rule omits `status`. Must be 301, 302, 303, 307, or 308. Default 302. */
  defaultStatus?: number;
  /** Append request query string to `to` when `to` has no `?`. Default true. */
  preserveQuery?: boolean;
  /** Allow `to` starting with http(s): or //. Default false. */
  allowExternal?: boolean;
  /** Normalize path before matching: strip/add trailing slash. Default false (still allows /old vs /old/ match for string rules). */
  trailingSlash?: 'strip' | 'add' | false;
  /** Methods matched when a rule has no `methods`. Default GET and HEAD. */
  defaultMethods?: string[];
}

export function redirectPlugin(options?: RedirectPluginOptions): WebspressoPlugin;

/** Options for `rateLimitPlugin`: `express-rate-limit` fields plus plugin-only keys. */
export interface RateLimitPluginOptions {
  /** Mount a global limiter on the Express app (named route middleware is always registered). */
  global?: boolean;
  /** Shallow merge applied only to the global limiter. */
  globalOverrides?: Record<string, unknown>;
  /** Extra path prefixes skipped by the global limiter (builtin skips dev routes, favicon, robots, health). */
  globalSkipPaths?: string[];
  [key: string]: unknown;
}

export function rateLimitPlugin(options?: RateLimitPluginOptions): WebspressoPlugin;

export interface RateLimitInfo {
  totalHits: number;
  remaining: number;
  resetTime: Date;
  limit: number;
}

export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<{ totalHits: number; resetTime: Date }>;
  decrement?(key: string): Promise<void>;
  resetKey?(key: string): Promise<void>;
  resetAll?(): Promise<void>;
}

export class MemoryRateLimitStore implements RateLimitStore {
  constructor(options?: { cleanupIntervalMs?: number });
  increment(key: string, windowMs: number): Promise<{ totalHits: number; resetTime: Date }>;
  decrement(key: string): Promise<void>;
  resetKey(key: string): Promise<void>;
  resetAll(): Promise<void>;
  sweep(): void;
  destroy(): void;
}

export class RedisRateLimitStore implements RateLimitStore {
  constructor(options: { client: unknown; prefix?: string; passOnStoreError?: boolean });
  increment(key: string, windowMs: number): Promise<{ totalHits: number; resetTime: Date }>;
  decrement(key: string): Promise<void>;
  resetKey(key: string): Promise<void>;
  resetAll(): Promise<void>;
}

export interface RateLimitOptions {
  limit?: number;
  max?: number;
  window?: string | number;
  windowMs?: string | number;
  store?: RateLimitStore;
  keyGenerator?: (req: any) => string;
  skip?: (req: any) => boolean;
  standardHeaders?: boolean | string;
  legacyHeaders?: boolean;
  skipFailedRequests?: boolean;
  skipSuccessfulRequests?: boolean;
  statusCode?: number;
  message?: string | Record<string, unknown>;
  handler?: (req: any, res: any, next: any, info: RateLimitInfo) => unknown;
}

export class RateLimiter {
  constructor(options?: RateLimitOptions);
  limit: number;
  windowMs: number;
  store: RateLimitStore;
  middleware(reqOrC: unknown, resOrNext: unknown, maybeNext?: unknown): Promise<unknown>;
}

export function createRateLimiter(options?: RateLimitOptions): ((req: any, res: any, next: any) => unknown) & { limiter: RateLimiter };
export function rateLimit(options?: RateLimitOptions): ((req: any, res: any, next: any) => unknown) & { limiter: RateLimiter };

// --- Feature Flags & Canary Traffic Splitter ---

export interface FeatureFlagVariant {
  name: string;
  weight?: number;
  [key: string]: unknown;
}

export interface FeatureFlagDefinition {
  enabled?: boolean;
  rollout?: number;
  users?: string[];
  roles?: string[];
  emailDomains?: string[];
  condition?: (context: FeatureFlagContext) => boolean;
  variants?: FeatureFlagVariant[];
  variant?: string;
  default?: boolean;
  [key: string]: unknown;
}

export interface FeatureFlagContext {
  user?: any;
  distinctId?: string;
  role?: string;
  roles?: string[] | Set<string>;
  email?: string;
  ip?: string;
  [key: string]: unknown;
}

export interface FeatureFlagEvaluation {
  enabled: boolean;
  variant: string | null;
  reason: string;
  bucket?: number;
}

export class MemoryFlagStore {
  constructor(initialFlags?: Record<string, any> | string);
  get(key: string): any;
  set(key: string, definition: any): void;
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
  getAll(): Record<string, any>;
  load(source: Record<string, any> | string): void;
}

export interface FeatureFlagOptions {
  flags?: Record<string, any> | string;
  store?: MemoryFlagStore | any;
  envPrefix?: string;
  identify?: (req: any) => string;
}

export class FeatureFlagManager {
  constructor(options?: FeatureFlagOptions);
  store: MemoryFlagStore | any;
  envPrefix: string;
  isEnabled(flagKey: string, context?: FeatureFlagContext): boolean;
  getVariant(flagKey: string, context?: FeatureFlagContext): string | null;
  evaluate(flagKey: string, context?: FeatureFlagContext): FeatureFlagEvaluation;
  getAllFlags(context?: FeatureFlagContext): Record<string, boolean>;
  setFlag(flagKey: string, definition: any): void;
  removeFlag(flagKey: string): boolean;
  forContext(context?: FeatureFlagContext): {
    isEnabled: (key: string) => boolean;
    getVariant: (key: string) => string | null;
    evaluate: (key: string) => FeatureFlagEvaluation;
    all: () => Record<string, boolean>;
  };
  middleware(): (reqOrC: any, resOrNext: any, maybeNext?: any) => Promise<unknown> | unknown;
  guard(flagKey: string, options?: { statusCode?: number; message?: string; fallback?: Function }): (req: any, res: any, next: any) => unknown;
}

export function createFeatureFlagManager(options?: FeatureFlagOptions): FeatureFlagManager;
export function evaluateFlag(flagKey: string, definition: any, rawContext?: any, options?: { envPrefix?: string }): FeatureFlagEvaluation;
export function getBucket(flagKey: string, distinctId: string | number): number;
export function fnv1a(str: string): number;

export interface CsrfCookieOptions {
  key?: string;
  signed?: boolean;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'lax' | 'strict' | 'none';
  maxAge?: number;
  [key: string]: unknown;
}

export interface CsrfPluginOptions {
  cookie?: boolean | CsrfCookieOptions;
  sessionKey?: string;
  methods?: string[];
  ignorePaths?: Array<string | RegExp | ((req: Request) => boolean)>;
  global?: boolean;
  errorMessage?: string;
  errorStatus?: number;
}

export function csrfPlugin(options?: CsrfPluginOptions): WebspressoPlugin;

export interface CorsPluginOptions {
  origin?: string | string[] | RegExp | ((origin: string, cb: (err: Error | null, allow?: boolean | string) => void) => void) | boolean;
  methods?: string | string[];
  allowedHeaders?: string | string[];
  exposedHeaders?: string | string[];
  credentials?: boolean;
  maxAge?: number;
  preflightContinue?: boolean;
  optionsSuccessStatus?: number;
  routes?: string | string[] | boolean;
  global?: boolean;
}

export function corsPlugin(options?: CorsPluginOptions): WebspressoPlugin;

export interface BasicAuthCredentials {
  username: string;
  password?: string;
  [key: string]: unknown;
}

export interface BasicAuthPluginOptions {
  /** Apply basic auth as a global middleware across the application. Default false. */
  global?: boolean;
  /** Static username-password dictionary. */
  users?: Record<string, string>;
  /** Custom async/sync credential verification function. */
  verify?: (
    username: string,
    password: string,
    req: Request
  ) => boolean | BasicAuthCredentials | Promise<boolean | BasicAuthCredentials>;
  /** Realm string included in WWW-Authenticate header. Default 'Restricted Area'. */
  realm?: string;
  /** Whether to send WWW-Authenticate header on 401. Default true. */
  challenge?: boolean;
  /** Route prefixes to protect when global: true. Default true (all routes). */
  routes?: string | string[] | boolean;
  /** Path prefixes to bypass basic authentication. */
  skipPaths?: string[];
  /** Custom predicate function to skip basic authentication. */
  skip?: (req: Request) => boolean;
  /** Custom 401 Unauthorized response handler, string, or object. */
  unauthorizedResponse?: ((req: Request, res: Response) => unknown) | string | Record<string, unknown>;
  /** Callback hook on successful authentication. */
  onAuthenticated?: (req: Request, user: BasicAuthCredentials) => void;
}

export function basicAuthPlugin(options?: BasicAuthPluginOptions): WebspressoPlugin;

export interface ApiKeyRecord {
  id?: number | string;
  name: string;
  key_hash: string;
  key_hint: string;
  prefix?: string;
  user_id?: number | string | null;
  scopes?: string[] | string | null;
  rate_limit?: number | null;
  metadata?: any;
  expires_at?: Date | string | null;
  last_used_at?: Date | string | null;
  revoked_at?: Date | string | null;
  created_at?: Date | string;
  updated_at?: Date | string;
  user?: any;
  [key: string]: any;
}

export interface ApiKeyPluginOptions {
  /** Database instance or Knex instance. */
  db?: any;
  /** Knex instance. */
  knex?: any;
  /** Table name for API keys. Default 'api_keys'. */
  tableName?: string;
  /** Default key prefix. Default 'wsp_live_'. */
  prefix?: string;
  /** Random byte length for key generation. Default 24. */
  byteLength?: number;
  /** Protect all matching routes globally. Default false. */
  global?: boolean;
  /** Route prefixes to protect when global: true. Default true (all routes). */
  routes?: string | string[] | boolean;
  /** Path prefixes to bypass authentication. */
  skipPaths?: string[];
  /** Custom predicate function to skip authentication. */
  skip?: (req: Request) => boolean;
  /** Static in-memory keys for testing, serverless, or microservices. */
  keys?: Array<{ key?: string; key_hash?: string; name?: string; scopes?: string[] | string; [key: string]: any }> | Record<string, any>;
  /** Automatically update last_used_at timestamp. Default true. */
  trackUsage?: boolean;
  /** Throttle interval in milliseconds for last_used_at updates. Default 60000. */
  updateLastUsedThrottleMs?: number;
  /** Allow query parameter extraction (?apiKey=...). Default false. */
  allowQueryParam?: boolean;
  /** Query parameter name. Default 'apiKey'. */
  queryParamName?: string;
  /** Custom key extraction function. */
  extractKey?: (req: Request) => string | null;
  /** Custom key lookup by SHA-256 hash. */
  findKeyByHash?: (hash: string, req?: Request) => Promise<ApiKeyRecord | null> | ApiKeyRecord | null;
  /** Custom verification hook. */
  verify?: (rawKey: string, req?: Request) => Promise<ApiKeyRecord | null> | ApiKeyRecord | null;
  /** Custom user loader for key. */
  getUser?: (record: ApiKeyRecord, req?: Request) => Promise<any> | any;
  /** Callback hook on successful authentication. */
  onAuthenticated?: (req: Request, record: ApiKeyRecord) => void | Promise<void>;
  /** Custom 401 Unauthorized response handler, string, or object. */
  unauthorizedResponse?: ((req: Request, res: Response, info?: any) => unknown) | string | Record<string, unknown>;
  /** Custom 403 Forbidden response handler, string, or object. */
  forbiddenResponse?: ((req: Request, res: Response, info?: any) => unknown) | string | Record<string, unknown>;
}

export interface ApiKeyRouteOptions {
  /** Required scope(s) for this route. Supports wildcards ('*', 'reports:*'). */
  scopes?: string | string[];
  /** Whether all required scopes must be present (true) or any scope (false). Default true. */
  requireAllScopes?: boolean;
  /** If true, allows requests without API key to pass through without error. Default false. */
  optional?: boolean;
  /** Custom 401 Unauthorized response. */
  unauthorizedResponse?: ((req: Request, res: Response, info?: any) => unknown) | string | Record<string, unknown>;
  /** Custom 403 Forbidden response. */
  forbiddenResponse?: ((req: Request, res: Response, info?: any) => unknown) | string | Record<string, unknown>;
}

export function apiKeyPlugin(options?: ApiKeyPluginOptions): WebspressoPlugin;
export function createApiKeyMiddleware(options?: ApiKeyPluginOptions & ApiKeyRouteOptions): RequestHandler;

export interface WebhookEndpoint {
  id?: number | string;
  name: string;
  url: string;
  secret?: string;
  events?: string[] | string;
  is_active?: boolean;
  description?: string | null;
  headers?: Record<string, string> | string | null;
  metadata?: Record<string, any> | string | null;
  created_at?: Date | string;
  updated_at?: Date | string;
  [key: string]: any;
}

export interface WebhookDelivery {
  id?: number | string;
  endpoint_id: number | string;
  event: string;
  payload: string;
  status_code?: number | null;
  success: boolean;
  duration_ms?: number | null;
  error?: string | null;
  response_body?: string | null;
  attempt?: number;
  max_attempts?: number;
  next_retry_at?: Date | string | null;
  created_at?: Date | string;
  updated_at?: Date | string;
  [key: string]: any;
}

export interface WebhooksPluginOptions {
  db?: any;
  knex?: any;
  endpointsTable?: string;
  deliveriesTable?: string;
  maxAttempts?: number;
  backoffBaseMs?: number;
  timeoutMs?: number;
  wrapPayload?: boolean;
  queue?: any;
  endpoints?: WebhookEndpoint[];
  apiPrefix?: string;
  includeDefaultPage?: boolean;
  pageTitle?: string;
  menuOrder?: number;
}

export interface WebhookDispatchResult {
  dispatched: number;
  deliveries: WebhookDelivery[];
  results?: Array<{ success?: boolean; statusCode?: number; error?: string; [key: string]: any }>;
}

export interface WebhookDispatcherInstance {
  dispatch(event: string, payload: any, options?: { wait?: boolean; endpointId?: number | string }): Promise<WebhookDispatchResult>;
  pingEndpoint(endpointId: number | string): Promise<any>;
  retryDelivery(deliveryId: number | string): Promise<any>;
  createEndpoint(data: Partial<WebhookEndpoint>): Promise<WebhookEndpoint>;
  getEndpoint(id: number | string): Promise<WebhookEndpoint | null>;
  updateEndpoint(id: number | string, data: Partial<WebhookEndpoint>): Promise<WebhookEndpoint | null>;
  deleteEndpoint(id: number | string): Promise<boolean>;
  listEndpoints(filters?: { active?: boolean; search?: string; limit?: number; offset?: number }): Promise<WebhookEndpoint[]>;
  listDeliveries(filters?: { endpointId?: number | string; event?: string; success?: boolean | string; page?: number; limit?: number }): Promise<{ items: WebhookDelivery[]; total: number; page: number; limit: number; pages: number }>;
  getDelivery(id: number | string): Promise<WebhookDelivery | null>;
  purgeDeliveries(options?: { days?: number }): Promise<number>;
  dispose(): void;
  on(event: string, listener: (...args: any[]) => void): this;
}

export function webhooksPlugin(options?: WebhooksPluginOptions): WebspressoPlugin & {
  dispatcher: WebhookDispatcherInstance;
};

export interface ContentPluginOptions {
  db: DatabaseInstance;
  adminPath?: string;
  publicApiPath?: string;
  inlineEdit?: boolean;
  cacheTtlMs?: number | null;
}

export function contentPlugin(options: ContentPluginOptions): WebspressoPlugin;

export declare const content: {
  createContentService: typeof import('./core/content').createContentService;
  parseContentTypeSchema: typeof import('./core/content').parseContentTypeSchema;
  validateEntryData: typeof import('./core/content').validateEntryData;
  wrapEditable: typeof import('./core/content').wrapEditable;
};

export interface RestResourcePluginOptions {
  path?: string;
  middleware?: RequestHandler[];
  models?: string[] | null;
  excludeModels?: string[];
  filter?: (model: ModelDefinition) => boolean;
}

export function restResourcePlugin(options?: RestResourcePluginOptions): WebspressoPlugin;
export const restResourcesPlugin: typeof restResourcePlugin;

export function ormCacheAdminPlugin(options: { db: DatabaseInstance }): WebspressoPlugin;

/** Multipart upload storage (e.g. local disk, R2, or S3). */
export interface UploadStorageProvider {
  put(args: {
    buffer?: Buffer;
    stream?: NodeJS.ReadableStream;
    originalName: string;
    mimeType: string;
    size: number;
    req: Request;
  }): Promise<{ publicUrl: string; key?: string }>;
  delete?(key: string): Promise<boolean | void>;
  createSignedUploadUrl?(params?: {
    originalName?: string;
    mimeType?: string;
    expiresInSeconds?: number;
    expiresInMs?: number;
    key?: string;
  }): Promise<{
    uploadUrl: string;
    publicUrl: string;
    key: string;
    method: string;
    headers?: Record<string, string>;
  }>;
}

export interface UploadPluginOptions {
  path?: string;
  provider?: UploadStorageProvider;
  local?: { destDir?: string; publicBasePath?: string };
  maxBytes?: number;
  mimeAllowlist?: string[] | null;
  extensionAllowlist?: string[] | null;
  /** Accept HTML/SVG/JS/XML uploads that are not explicitly allowlisted (default: false) */
  allowExecutable?: boolean;
  middleware?: RequestHandler | RequestHandler[];
  fieldName?: string;
  multiple?: boolean;
  maxFiles?: number;
  presigned?: boolean;
  presignedRoute?: string;
  presignedMiddleware?: RequestHandler | RequestHandler[];
}

export function uploadPlugin(options?: UploadPluginOptions): WebspressoPlugin;

export function createLocalFileProvider(options?: {
  destDir?: string;
  publicBasePath?: string;
}): UploadStorageProvider;

export function createR2FileProvider(options: {
  bucket: unknown;
  publicBaseUrl?: string;
  prefix?: string;
}): UploadStorageProvider;

export function createS3FileProvider(options: {
  s3Client: unknown;
  bucket: string;
  publicBaseUrl?: string;
  prefix?: string;
  createSignedUrl?: (params: { bucket: string; key: string; mimeType: string; expiresInSeconds: number }) => Promise<string>;
}): UploadStorageProvider;

export function createGcsFileProvider(options: {
  bucket: unknown;
  storageClient?: unknown;
  publicBaseUrl?: string;
  prefix?: string;
}): UploadStorageProvider;

export interface OrphanedUploadsResult {
  destDir: string;
  totalFiles: number;
  totalBytes: number;
  totalBytesFormatted: string;
  referencedCount: number;
  orphanedCount: number;
  orphanedBytes: number;
  orphanedBytesFormatted: string;
  orphanedFiles: Array<{
    relativePath: string;
    absolutePath: string;
    size: number;
    publicUrl: string;
    mtime: Date;
  }>;
  dryRun?: boolean;
  deletedCount?: number;
  deletedBytes?: number;
  deletedBytesFormatted?: string;
  deletedFiles?: string[];
}

export function scanOrphanedUploads(options?: {
  db?: any;
  destDir?: string;
  publicBasePath?: string;
}): Promise<OrphanedUploadsResult>;

export function pruneOrphanedUploads(options?: {
  db?: any;
  destDir?: string;
  publicBasePath?: string;
  dryRun?: boolean;
}): Promise<OrphanedUploadsResult>;

// --- Realtime Layer Types ---

export interface RealtimeSubscriptionCallbacks {
  connected?: () => void;
  disconnected?: () => void;
  rejected?: (error: Error) => void;
  received?: (data: unknown) => void;
}

export interface RealtimeSubscription {
  id: string;
  identifier: string;
  params: Record<string, unknown>;
  send(data: unknown): void;
  perform(action: string, data?: unknown): void;
  unsubscribe(): void;
}

export interface RealtimeAdapter {
  capabilities?: {
    send?: boolean;
    perform?: boolean;
    multiplexing?: boolean;
    serverEvents?: boolean;
    binary?: boolean;
    [key: string]: boolean | undefined;
  };
  connect(context: { auth: Record<string, unknown>; client: RealtimeClient }): Promise<void>;
  disconnect(): void;
  isConnected(): boolean;
  subscribe(
    identifier: string,
    params: Record<string, unknown>,
    callbacks: RealtimeSubscriptionCallbacks
  ): {
    send?(data: unknown): void;
    perform?(action: string, data?: unknown): void;
    unsubscribe(): void;
  };
  send?(identifier: string, data: unknown, sub?: RealtimeSubscription): void;
  perform?(identifier: string, action: string, data?: unknown, sub?: RealtimeSubscription): void;
  unsubscribe?(identifier: string, params: Record<string, unknown>, sub?: RealtimeSubscription): void;
  on?(event: string, handler: (...args: any[]) => void): () => void;
  destroy?(): void;
}

export type RealtimeAuthStrategy =
  | false
  | {
      strategy: 'cookie';
    }
  | {
      strategy: 'token';
      getToken: () => string | Promise<string>;
      refreshToken?: () => string | Promise<string>;
      onUnauthorized?: (error: Error) => void;
    }
  | {
      strategy: 'custom';
      resolve: () => Record<string, unknown> | Promise<Record<string, unknown>>;
    };

export interface RealtimeReconnectOptions {
  enabled?: boolean;
  maxAttempts?: number;
  baseDelay?: number;
  maxDelay?: number;
  factor?: number;
  jitter?: boolean;
}

export interface RealtimeOptions {
  adapter: RealtimeAdapter;
  auth?: RealtimeAuthStrategy;
  autoConnect?: boolean;
  reconnect?: RealtimeReconnectOptions;
  isBrowser?: boolean;
}

export interface RealtimeClient {
  capabilities: Record<string, boolean>;
  isConnected(): boolean;
  connect(overrideAuth?: Record<string, unknown> | null): Promise<void>;
  disconnect(): void;
  reconnect(): Promise<void>;
  reauthenticate(): Promise<void>;
  subscribe(
    identifier: string,
    params?: Record<string, unknown>,
    callbacks?: RealtimeSubscriptionCallbacks
  ): RealtimeSubscription;
  on(event: 'connected' | 'disconnected' | 'reconnecting' | 'reconnected' | 'unauthorized' | 'error', handler: (...args: any[]) => void): () => void;
  once(event: string, handler: (...args: any[]) => void): () => void;
  off(event: string, handler: (...args: any[]) => void): () => void;
  destroy(): void;
}

export function createRealtime(options: RealtimeOptions): RealtimeClient;
export function realtime(options: RealtimeOptions): RealtimeClient & { plugin: WebspressoPlugin };
export function realtimePlugin(options: RealtimeOptions): WebspressoPlugin;

export interface WebSocketAdapterOptions {
  url: string | ((context: { auth: Record<string, unknown> }) => string | Promise<string>);
  authTransport?: 'query' | 'header' | 'protocol' | 'message';
  queryParamName?: string;
  protocols?: string | string[];
  WebSocket?: any;
  messages?: {
    subscribe?: (args: { identifier: string; params: Record<string, unknown> }) => unknown;
    unsubscribe?: (args: { identifier: string; params: Record<string, unknown> }) => unknown;
    perform?: (args: { identifier: string; action: string; data?: unknown }) => unknown;
    send?: (args: { identifier: string; data: unknown }) => unknown;
    auth?: (args: { token: string; metadata: Record<string, unknown> }) => unknown;
  };
  capabilities?: Record<string, boolean>;
}

export function websocket(options: WebSocketAdapterOptions): RealtimeAdapter;
export function createWebSocketAdapter(options: WebSocketAdapterOptions): RealtimeAdapter;

export interface SseAdapterOptions {
  url: string | ((context: { auth: Record<string, unknown> }) => string | Promise<string>);
  queryParamName?: string;
  EventSource?: any;
  capabilities?: Record<string, boolean>;
}

export function sse(options: SseAdapterOptions): RealtimeAdapter;
export function createSseAdapter(options: SseAdapterOptions): RealtimeAdapter;

export interface SocketIoAdapterOptions {
  url?: string | ((context: { auth: Record<string, unknown> }) => string | Promise<string>);
  path?: string;
  io?: any;
  socketOptions?: Record<string, unknown>;
  capabilities?: Record<string, boolean>;
}

export function socketIo(options: SocketIoAdapterOptions): RealtimeAdapter;
export function createSocketIoAdapter(options: SocketIoAdapterOptions): RealtimeAdapter;

export interface RedisAdapterOptions {
  pubClient?: any;
  subClient?: any;
  redis?: any;
  channelPrefix?: string;
  nodeId?: string;
  serialize?: (envelope: unknown) => string;
  deserialize?: (raw: string) => unknown;
  inMemory?: boolean;
  capabilities?: Record<string, boolean>;
}

export interface RedisRealtimeAdapter extends RealtimeAdapter {
  publish(identifier: string, data: unknown): Promise<void>;
  perform(identifier: string, action: string, data?: unknown): Promise<void>;
  readonly isInMemory: boolean;
  readonly nodeId: string;
}

export function redis(options?: RedisAdapterOptions): RedisRealtimeAdapter;
export function createRedisAdapter(options?: RedisAdapterOptions): RedisRealtimeAdapter;

// --- Application kernel (use `kernel.createApp`; not the SSR `createApp`) ---

export type KernelEventSource = 'orm' | 'auth' | 'route' | 'plugin' | 'system';

export interface KernelEventMeta {
  requestId?: string;
  userId?: string;
  source: KernelEventSource;
  createdAt: Date;
}

export interface KernelEventContext {
  payload: unknown;
  meta: KernelEventMeta;
}

export interface KernelEventBus {
  dispatch(eventName: string, ctx: KernelEventContext): Promise<unknown>;
  publish(eventName: string, ctx: KernelEventContext): Promise<void>;
  on(eventName: string, handler: (ctx: KernelEventContext) => unknown): void;
  off(eventName: string, handler: (ctx: KernelEventContext) => unknown): void;
  buildContext(
    payload: unknown,
    meta: Partial<Omit<KernelEventMeta, 'createdAt'>> & Pick<KernelEventMeta, 'source'>
  ): KernelEventContext;
}

export interface KernelViewEngine {
  registerPluginViews(
    pluginName: string,
    bundle: {
      namespace: string;
      layouts?: Record<string, string>;
      pages?: Record<string, string>;
      partials?: Record<string, string>;
    }
  ): void;
  renderView(
    qualifiedName: string,
    data: Record<string, unknown>,
    options?: { layout?: string }
  ): string;
  renderPartial(qualifiedName: string, data: Record<string, unknown>): string;
}

export interface KernelPluginDescriptor {
  name: string;
  events?: (app: KernelAppShell) => void | Promise<void>;
  views?: () => {
    namespace: string;
    layouts?: Record<string, string>;
    pages?: Record<string, string>;
    partials?: Record<string, string>;
  };
}

export interface KernelFlowDefinition {
  id?: string;
  trigger: string;
  when?: (ctx: KernelEventContext) => boolean;
  actions?: Array<(ctx: KernelEventContext, app: KernelAppShell) => void | Promise<void>>;
}

export interface KernelAppShell {
  events: KernelEventBus;
  view: KernelViewEngine;
  flows: Array<{ id?: string; trigger: string }>;
  registerPlugin(plugin: KernelPluginDescriptor): void;
  registerFlow(flow: KernelFlowDefinition): () => void;
  paths: Record<string, string | undefined>;
  options?: Record<string, unknown>;
}

export interface KernelBaseRepository {
  events: KernelEventBus;
  resource: string;
  create(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  update(id: string, data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>>;
  delete(id: string): Promise<void>;
}

export interface KernelBaseRepositoryConstructor {
  new (events: KernelEventBus, options: { resource: string; source?: KernelEventSource }): KernelBaseRepository;
}

export interface WebspressoKernel {
  createApp(options?: { paths?: { appViews?: string; themeViews?: string } }): KernelAppShell;
  definePlugin(plugin: KernelPluginDescriptor): KernelPluginDescriptor;
  defineFlow(flow: KernelFlowDefinition): KernelFlowDefinition;
  BaseRepository: KernelBaseRepositoryConstructor;
  createEventBus(): KernelEventBus;
  buildContext: KernelEventBus['buildContext'];
  randomUUID(): string;
  createViewEngine(paths?: { appViews?: string; themeViews?: string; cache?: boolean }): KernelViewEngine;
  renderTemplate(template: string, data: Record<string, unknown>): string;
  parseQualified(qualified: string): { namespace: string; name: string };
}

export declare const kernel: WebspressoKernel;

// --- Background Job Queue ---

export interface JobJSON {
  id: string | number;
  name: string;
  data: unknown;
  status: 'pending' | 'running' | 'completed' | 'failed';
  attempts: number;
  maxAttempts: number;
  backoff: unknown;
  priority: number;
  timeout: number;
  progress: number;
  result: unknown;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  runAt: string;
}

export class Job {
  id: string | number;
  name: string;
  data: any;
  status: 'pending' | 'running' | 'completed' | 'failed';
  attempts: number;
  maxAttempts: number;
  backoff: number | { type?: 'exponential' | 'fixed'; delay?: number };
  priority: number;
  timeout: number;
  progressValue: number;
  result: any;
  error: any;
  createdAt: Date;
  updatedAt: Date;
  runAt: Date;
  constructor(options?: Record<string, any>);
  progress(percent: number, message?: string): void;
  getNextRetryDelay(): number;
  toJSON(): JobJSON;
}

export interface QueueAdapter {
  enqueue(job: Job): Promise<Job>;
  dequeue(jobNames?: string[]): Promise<Job | null>;
  complete(jobId: string | number, result?: unknown): Promise<Job | null>;
  fail(jobId: string | number, error?: unknown): Promise<Job | null>;
  retry(jobId: string | number, delayMs: number, error?: unknown): Promise<Job | null>;
  getJob(jobId: string | number): Promise<Job | null>;
  getStats(): Promise<{ pending: number; running: number; total: number; completed?: number; failed?: number; delayed?: number }>;
  clear(): Promise<void>;
  /** Requeue jobs abandoned in 'running' state by a crashed worker; returns the number recovered */
  recoverStale?(options?: { graceMs?: number; excludeIds?: Array<string | number> }): Promise<number>;
}

export class MemoryQueueAdapter implements QueueAdapter {
  enqueue(job: Job): Promise<Job>;
  dequeue(jobNames?: string[]): Promise<Job | null>;
  complete(jobId: string | number, result?: unknown): Promise<Job | null>;
  fail(jobId: string | number, error?: unknown): Promise<Job | null>;
  retry(jobId: string | number, delayMs: number, error?: unknown): Promise<Job | null>;
  getJob(jobId: string | number): Promise<Job | null>;
  getStats(): Promise<{ pending: number; running: number; completed: number; failed: number; total: number }>;
  clear(): Promise<void>;
  clean?(options?: {
    status?: string | string[];
    days?: number;
    retentionDays?: number;
    olderThan?: Date | string | number;
    limit?: number;
  }): Promise<number>;
}

export class DatabaseQueueAdapter implements QueueAdapter {
  constructor(options: { knex: Knex; tableName?: string });
  ensureTable(): Promise<void>;
  enqueue(job: Job): Promise<Job>;
  dequeue(jobNames?: string[]): Promise<Job | null>;
  complete(jobId: string | number, result?: unknown): Promise<Job | null>;
  fail(jobId: string | number, error?: unknown): Promise<Job | null>;
  retry(jobId: string | number, delayMs: number, error?: unknown): Promise<Job | null>;
  getJob(jobId: string | number): Promise<Job | null>;
  getStats(): Promise<{ pending: number; running: number; completed: number; failed: number; total: number }>;
  clear(): Promise<void>;
  clean(options?: {
    status?: string | string[];
    days?: number;
    retentionDays?: number;
    olderThan?: Date | string | number;
    limit?: number;
  }): Promise<number>;
}

export class RedisQueueAdapter implements QueueAdapter {
  constructor(options: { client: unknown; prefix?: string });
  enqueue(job: Job): Promise<Job>;
  dequeue(jobNames?: string[]): Promise<Job | null>;
  complete(jobId: string | number, result?: unknown): Promise<Job | null>;
  fail(jobId: string | number, error?: unknown): Promise<Job | null>;
  retry(jobId: string | number, delayMs: number, error?: unknown): Promise<Job | null>;
  getJob(jobId: string | number): Promise<Job | null>;
  getStats(): Promise<{ pending: number; running: number; completed: number; failed: number; total: number }>;
  clear(): Promise<void>;
  clean(options?: {
    status?: string | string[];
    days?: number;
    retentionDays?: number;
    olderThan?: Date | string | number;
    limit?: number;
  }): Promise<number>;
}

export class WaitUntilQueueAdapter extends MemoryQueueAdapter {
  constructor(options?: { waitUntil?: (promise: Promise<unknown>) => void; maxRetainedJobs?: number });
  setWaitUntil(fn: (promise: Promise<unknown>) => void): void;
  runInBackground(promise: Promise<unknown>): void;
}

export class CloudflareQueueAdapter {
  constructor(options: { queue: { send(message: unknown, options?: unknown): Promise<unknown> } });
  enqueue(job: Job): Promise<Job>;
  dequeue(): Promise<null>;
  complete(jobId: string | number, result?: unknown): Promise<Job | null>;
  fail(jobId: string | number, error?: unknown): Promise<Job | null>;
  retry(jobId: string | number, delayMs: number, error?: unknown): Promise<Job | null>;
  processBatch(batch: unknown, queueManager: unknown): Promise<{ processed: number; failed: number }>;
}

export interface SqsQueueAdapterOptions {
  queueUrl?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  waitTimeSeconds?: number;
  visibilityTimeout?: number;
  sqsClient?: unknown;
  httpTransport?: unknown;
}

/** AWS SQS adapter: no job lookup or clear (SQS has no per-message query) */
export class SqsQueueAdapter {
  constructor(options?: SqsQueueAdapterOptions);
  enqueue(job: Job): Promise<Job>;
  dequeue(jobNames?: string[]): Promise<Job | null>;
  complete(jobId: string | number, result?: unknown): Promise<Job | null>;
  fail(jobId: string | number, error?: unknown): Promise<Job | null>;
  retry(jobId: string | number, delayMs: number, error?: unknown): Promise<Job | null>;
  getStats(): Promise<{ pending: number; running: number; delayed: number; total: number }>;
  processBatch(records: unknown[], queueManager: unknown): Promise<{ processed: number; failed: number }>;
}

export interface PubSubQueueAdapterOptions {
  projectId?: string;
  topic: string;
  subscription?: string;
  token?: string;
  pubsubClient?: unknown;
  httpTransport?: unknown;
}

/** Push-based Google Pub/Sub adapter: enqueue/dequeue only (no job lookup, stats or clear) */
export class PubSubQueueAdapter {
  constructor(options: PubSubQueueAdapterOptions);
  enqueue(job: Job): Promise<Job>;
  dequeue(jobNames?: string[]): Promise<Job | null>;
  complete(jobId: string | number, result?: unknown): Promise<Job | null>;
  fail(jobId: string | number, error?: unknown): Promise<Job | null>;
  retry(jobId: string | number, delayMs: number, error?: unknown): Promise<Job | null>;
  processPushRequest(req: unknown, res: unknown, queueManager: unknown): Promise<boolean>;
}

export interface DispatchOptions {
  delay?: number | Date;
  attempts?: number;
  priority?: number;
  timeout?: number;
  backoff?: number | { type?: 'exponential' | 'fixed'; delay?: number };
}

export interface QueueRetentionConfig {
  enabled?: boolean;
  autoCleanup?: boolean;
  days?: number;
  statuses?: string[];
  intervalMs?: number;
  runOnStart?: boolean;
}

export interface ScheduleOptions {
  id?: string;
  overlap?: boolean;
  preventOverlap?: boolean;
  maxRuns?: number;
  utc?: boolean;
  timezone?: string;
  tz?: string;
  runImmediately?: boolean;
  delay?: number | Date;
  attempts?: number;
  priority?: number;
  timeout?: number;
  backoff?: number | { type?: 'exponential' | 'fixed'; delay?: number };
  [key: string]: unknown;
}

export interface ScheduleInfo {
  id: string;
  name: string;
  cronExpression: string;
  cron?: CronExpression;
  data: unknown;
  options: ScheduleOptions;
  runsCount: number;
  lastRunAt: Date | null;
  nextRunAt: Date | null;
  isRunning: boolean;
  activeJobId: string | number | null;
  activeJobIds?: (string | number)[];
  registeredAt: Date;
}

export class CronExpression {
  rawExpression: string;
  resolvedExpression: string;
  utc: boolean;
  timezone: string | null;
  minutes: Set<number>;
  hours: Set<number>;
  doms: Set<number>;
  months: Set<number>;
  dows: Set<number>;
  constructor(expression: string, options?: { utc?: boolean; timezone?: string; tz?: string });
  match(date?: Date | string | number): boolean;
  getNextDate(fromDate?: Date | string | number): Date | null;
  getNextDates(count?: number, fromDate?: Date | string | number): Date[];
  static isValid(expression: string, options?: { utc?: boolean; timezone?: string; tz?: string }): boolean;
  static parse(expression: string, options?: { utc?: boolean; timezone?: string; tz?: string }): CronExpression;
}

export function parseCron(expression: string, options?: { utc?: boolean; timezone?: string; tz?: string }): CronExpression;
export function isValidCron(expression: string, options?: { utc?: boolean; timezone?: string; tz?: string }): boolean;
export function resolveCronAlias(str: string): string;
export declare const CRON_ALIASES: Record<string, string>;

export class TaskScheduler {
  queue: QueueManager;
  maxIntervalMs: number;
  isRunning: boolean;
  schedules: Map<string, any>;
  constructor(queue: QueueManager, options?: { autoStart?: boolean; maxIntervalMs?: number });
  schedule(cronExpression: string | CronExpression, jobName: string, data?: unknown, options?: ScheduleOptions): ScheduleInfo;
  cron(cronExpression: string | CronExpression, jobName: string, data?: unknown, options?: ScheduleOptions): ScheduleInfo;
  unschedule(idOrJobName: string): boolean;
  getSchedules(): ScheduleInfo[];
  getSchedule(idOrJobName: string): ScheduleInfo | null;
  trigger(idOrJobName: string): Promise<Job | null>;
  start(): this;
  stop(): this;
  pause(): this;
  resume(): this;
  clear(): void;
  destroy(): void;
}

export class QueueManager extends EventEmitter {
  adapter: QueueAdapter;
  concurrency: number;
  pollInterval: number;
  isRunning: boolean;
  isPaused: boolean;
  isDraining: boolean;
  retentionConfig: QueueRetentionConfig;
  scheduler: TaskScheduler;
  constructor(options?: {
    adapter?: QueueAdapter;
    concurrency?: number;
    pollInterval?: number;
    jobsDir?: string | null;
    autoStart?: boolean;
    /** Requeue jobs a crashed worker left 'running' after their timeout plus this grace (default '1m'; false disables) */
    staleJobGrace?: number | string | false;
    staleCheckInterval?: number | string;
    retention?: boolean | QueueRetentionConfig;
    retentionDays?: number;
    retentionStatuses?: string[];
    cleanupIntervalMs?: number;
    autoCleanup?: boolean;
    cleanupOnStart?: boolean;
  });
  define(name: string, handler: (job: Job, ctx: { queue: QueueManager }) => Promise<any> | any, options?: DispatchOptions): this;
  has(name: string): boolean;
  dispatch(name: string, data?: unknown, options?: DispatchOptions): Promise<Job>;
  schedule(cronExpression: string | CronExpression, name: string, data?: unknown, options?: ScheduleOptions): ScheduleInfo;
  cron(cronExpression: string | CronExpression, name: string, data?: unknown, options?: ScheduleOptions): ScheduleInfo;
  unschedule(idOrJobName: string): boolean;
  getSchedules(): ScheduleInfo[];
  getSchedule(idOrJobName: string): ScheduleInfo | null;
  triggerSchedule(idOrJobName: string): Promise<Job | null>;
  triggerCron(idOrJobName: string): Promise<Job | null>;
  start(): this;
  pause(): this;
  resume(): this;
  drain(timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
  clean(options?: {
    status?: string | string[];
    days?: number;
    retentionDays?: number;
    olderThan?: Date | string | number;
    limit?: number;
  }): Promise<number>;
  runCleanup(): Promise<number>;
  startCleanup(customIntervalMs?: number): void;
  stopCleanup(): void;
  getRetentionConfig(): QueueRetentionConfig;
  getStats(): Promise<Record<string, unknown>>;
  getJob(jobId: string | number): Promise<Job | null>;
  loadJobsFromDirectory(dirPath: string): void;
}

export function createQueueManager(options?: {
  adapter?: QueueAdapter;
  concurrency?: number;
  pollInterval?: number;
  jobsDir?: string | null;
  autoStart?: boolean;
  staleJobGrace?: number | string | false;
  staleCheckInterval?: number | string;
  retention?: boolean | QueueRetentionConfig;
  retentionDays?: number;
  retentionStatuses?: string[];
  cleanupIntervalMs?: number;
  autoCleanup?: boolean;
  cleanupOnStart?: boolean;
}): QueueManager;

export function queuePlugin(options?: {
  adapter?: 'memory' | 'database' | 'db' | 'redis' | QueueAdapter;
  db?: { knex: Knex };
  knex?: Knex;
  redisClient?: unknown;
  tableName?: string;
  concurrency?: number;
  pollInterval?: number;
  jobsDir?: string;
  autoStart?: boolean;
  retention?: boolean | QueueRetentionConfig;
  retentionDays?: number;
  retentionStatuses?: string[];
  cleanupIntervalMs?: number;
  autoCleanup?: boolean;
  cleanupOnStart?: boolean;
}): WebspressoPlugin & {
  api?: {
    getQueueManager(): QueueManager | null;
    clean(options?: {
      status?: string | string[];
      days?: number;
      retentionDays?: number;
      olderThan?: Date | string | number;
      limit?: number;
    }): Promise<number>;
    schedule(cronExpression: string | CronExpression, name: string, data?: unknown, options?: ScheduleOptions): ScheduleInfo | undefined;
    cron(cronExpression: string | CronExpression, name: string, data?: unknown, options?: ScheduleOptions): ScheduleInfo | undefined;
    unschedule(idOrJobName: string): boolean | undefined;
    getSchedules(): ScheduleInfo[];
  };
};

// --- SSR Streaming & Chunked Transfer ---

export type DeferredSlot =
  | Promise<unknown>
  | (() => Promise<unknown> | unknown)
  | {
      promise?: Promise<unknown>;
      fetch?: () => Promise<unknown> | unknown;
      template?: string;
      loadingTemplate?: string;
      errorTemplate?: string;
      onError?: (err: Error) => void;
    };

export interface HtmlStreamOptions {
  env: import('nunjucks').Environment;
  templatePath: string;
  context?: Record<string, unknown>;
  defer?: Record<string, DeferredSlot>;
  nonce?: string;
  loadingTemplate?: string | null;
  layouts?: CascadingLayoutInfo[];
  signal?: AbortSignal;
}

export interface RenderStreamOptions {
  env?: import('nunjucks').Environment;
  defer?: Record<string, DeferredSlot>;
  status?: number;
  flushImmediately?: boolean;
  nonce?: string;
  loadingTemplate?: string | null;
  layouts?: CascadingLayoutInfo[];
  signal?: AbortSignal;
  req?: import('http').IncomingMessage | any;
}

export function createHtmlStream(options: HtmlStreamOptions): import('stream').Readable;
export function renderStream(
  res: import('express').Response,
  templatePath: string,
  context?: Record<string, unknown>,
  options?: RenderStreamOptions
): Promise<void>;

export declare const ssr: {
  createHtmlStream: typeof createHtmlStream;
  renderStream: typeof renderStream;
};

// --- Static Site Export & Prerendering ---

export interface StaticExportOptions {
  cwd?: string;
  app?: import('express').Express;
  createApp?: (config?: any) => any;
  serverConfig?: Record<string, unknown>;
  pagesDir?: string;
  publicDir?: string;
  outDir?: string;
  clean?: boolean;
  cleanUrls?: boolean;
  copyAssets?: boolean;
  sitemap?: boolean;
  baseUrl?: string;
  concurrency?: number;
  extraRoutes?: string[];
  silent?: boolean;
  db?: unknown;
}

export interface StaticExportResult {
  total: number;
  rendered: number;
  skipped: number;
  errors: Array<{ path: string; error: string }>;
  outDir: string;
  durationMs: number;
}

export function exportStaticSite(options?: StaticExportOptions): Promise<StaticExportResult>;
export function discoverExportRoutes(options?: {
  pagesDir?: string;
  db?: unknown;
  extraRoutes?: string[];
}): Promise<Array<{ path: string; sourceFile: string | null; isDynamic: boolean; params?: Record<string, any> }>>;

// --- Server-Sent Events (SSE) Streaming ---

export interface SseOptions {
  status?: number;
  headers?: Record<string, string>;
  heartbeat?: number | boolean;
  heartbeatComment?: string;
  retry?: number;
  map?: (chunk: any) => any;
}

export interface SseEventObject {
  data?: any;
  event?: string;
  id?: string | number;
  retry?: number;
}

export class ServerSentEventsStream extends EventEmitter {
  req: import('http').IncomingMessage;
  res: import('http').ServerResponse;
  options: SseOptions;
  isOpen: boolean;
  isClosed: boolean;

  constructor(req: import('http').IncomingMessage, res: import('http').ServerResponse, options?: SseOptions);
  send(payloadOrData: any | SseEventObject, event?: string, id?: string | number): Promise<boolean>;
  comment(text: string): boolean;
  heartbeat(comment?: string): boolean;
  retry(ms: number): boolean;
  pipe(source: AsyncIterable<any> | Iterable<any> | import('stream').Readable, mapFn?: (chunk: any) => any): Promise<void>;
  stream(generatorFn: (stream: ServerSentEventsStream) => any): Promise<void>;
  close(): void;
}

export function createSseStream(
  req: import('http').IncomingMessage,
  res: import('http').ServerResponse,
  sourceOrOptions?: SseOptions | AsyncIterable<any> | Iterable<any> | import('stream').Readable | ((stream: ServerSentEventsStream) => any),
  maybeOptions?: SseOptions
): ServerSentEventsStream | Promise<void>;

export declare const sseStream: {
  ServerSentEventsStream: typeof ServerSentEventsStream;
  createSseStream: typeof createSseStream;
  formatSseFrame: (data?: any, event?: string, id?: string | number, retry?: number) => string;
};

// --- AI & LLM Text / NDJSON Streaming ---

export interface TextStreamOptions {
  status?: number;
  contentType?: string;
  headers?: Record<string, string>;
  map?: (chunk: any) => any;
  signal?: AbortSignal;
}

export class TextStreamController extends EventEmitter {
  req: import('http').IncomingMessage;
  res: import('http').ServerResponse;
  options: TextStreamOptions;
  ndjson: boolean;
  isOpen: boolean;
  isClosed: boolean;

  constructor(req: import('http').IncomingMessage, res: import('http').ServerResponse, options?: TextStreamOptions & { ndjson?: boolean });
  write(chunk: any): Promise<boolean>;
  pipe(source: AsyncIterable<any> | Iterable<any> | import('stream').Readable, transform?: (chunk: any) => any): Promise<void>;
  stream(runnerFn: (stream: TextStreamController) => any): Promise<void>;
  close(): void;
  end(): void;
}

export function streamText(
  req: import('http').IncomingMessage,
  res: import('http').ServerResponse,
  sourceOrCallback?: TextStreamOptions | AsyncIterable<any> | Iterable<any> | import('stream').Readable | ((stream: TextStreamController) => any),
  maybeOptions?: TextStreamOptions
): TextStreamController | Promise<void>;

export function streamJson(
  req: import('http').IncomingMessage,
  res: import('http').ServerResponse,
  sourceOrCallback?: TextStreamOptions | AsyncIterable<any> | Iterable<any> | import('stream').Readable | ((stream: TextStreamController) => any),
  maybeOptions?: TextStreamOptions
): TextStreamController | Promise<void>;

export declare const stream: {
  TextStreamController: typeof TextStreamController;
  streamText: typeof streamText;
  streamJson: typeof streamJson;
};

// --- Model Context Protocol (MCP) Plugin ---

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpEndpointConfig {
  name?: string;
  title?: string;
  description?: string;
  annotations?: McpToolAnnotations;
  outputSchema?: Record<string, unknown>;
  icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>;
}

export interface McpPluginOptions {
  path?: string;
  enabled?: boolean;
  auth?: {
    token?: string;
    localhostOnly?: boolean;
    verify?: (req: import('express').Request) => boolean | Promise<boolean>;
    oauthResourceMetadata?: Record<string, unknown>;
  };
  services?: boolean | {
    include?: string[];
    exclude?: string[];
    readOnly?: boolean;
    role?: string | string[];
  };
  orm?: boolean | {
    readOnly?: boolean;
    models?: string[];
  };
  api?: boolean | {
    all?: boolean;
    include?: string[];
    exclude?: string[];
    readOnly?: boolean;
    role?: string | string[];
  };
  system?: boolean;
  tools?: Array<{
    name: string;
    title?: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    annotations?: McpToolAnnotations;
    icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>;
    handler: (args: any, ctx: any) => Promise<any> | any;
  }>;
  resources?: Array<{
    uri?: string;
    uriTemplate?: string;
    name?: string;
    title?: string;
    description?: string;
    mimeType?: string;
    handler: (uri: string, paramsOrCtx: any, ctx?: any) => Promise<any> | any;
  }>;
  prompts?: Array<{
    name: string;
    title?: string;
    description?: string;
    arguments?: Array<{ name: string; description?: string; required?: boolean }>;
    handler: (args: any, ctx: any) => Promise<any> | any;
  }>;
  discovery?: boolean;
  name?: string;
  title?: string;
  version?: string;
  instructions?: string;
  icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>;
}

export class McpServer {
  name: string;
  version: string;
  title: string | null;
  protocolVersion: string;
  logLevel: string;
  instructions: string;
  constructor(options?: { name?: string; title?: string; version?: string; instructions?: string; logLevel?: string; icons?: Array<Record<string, unknown>>; context?: Record<string, unknown> });
  setLogLevel(level: string): void;
  log(level: string, data: any, logger?: string): boolean;
  registerTool(toolDef: any): this;
  registerTools(toolDefs: any[]): this;
  unregisterTool(name: string): boolean;
  registerResource(resourceDef: any): this;
  registerResourceTemplate(templateDef: any): this;
  registerPrompt(promptDef: any): this;
  handleMessage(message: any, callContext?: any): Promise<any>;
}

export function mcpPlugin(options?: McpPluginOptions): WebspressoPlugin;
export function createMcpServer(options?: McpPluginOptions): McpServer;

// --- File Manager Plugin ---

export interface FileManagerPluginOptions {
  baseDir?: string;
  publicBasePath?: string;
  apiPrefix?: string;
  pageTitle?: string;
  menuLabel?: string;
  menuOrder?: number;
  maxUploadBytes?: number;
  allowedExtensions?: string[] | null;
  allowedMimeTypes?: string[] | null;
  includePage?: boolean;
}

export function fileManagerPlugin(options?: FileManagerPluginOptions): WebspressoPlugin;

// --- XLSX Plugin & Toolkit ---

export interface XlsxColumn {
  header?: string;
  key: string;
  width?: number;
  style?: Record<string, unknown>;
}

export interface XlsxHeaderStyle {
  fill?: string;
  bg?: string;
  color?: string;
  textColor?: string;
  fontName?: string;
  fontSize?: number;
  bold?: boolean;
  align?: 'left' | 'center' | 'right';
  height?: number;
}

export interface XlsxSheetConfig {
  name?: string;
  columns?: XlsxColumn[];
  rows?: Record<string, unknown>[];
  data?: Record<string, unknown>[];
  autoWidth?: boolean;
  striped?: boolean;
  headerStyle?: XlsxHeaderStyle;
  views?: Array<Record<string, unknown>>;
}

export interface XlsxGenerateOptions {
  creator?: string;
  title?: string;
  created?: Date;
  sanitizeFormulas?: boolean;
  headerStyle?: XlsxHeaderStyle;
  sheets?: XlsxSheetConfig[] | XlsxSheetConfig;
  name?: string;
  columns?: XlsxColumn[];
  rows?: Record<string, unknown>[];
  data?: Record<string, unknown>[];
}

export interface XlsxParseOptions {
  sheet?: string | number;
  headerRow?: number;
  dataStartRow?: number;
  raw?: boolean;
  transformRow?: (row: Record<string, unknown>, index: number) => Record<string, unknown>;
}

export interface XlsxModelExportOptions {
  sheetName?: string;
  name?: string;
  creator?: string;
  title?: string;
  columns?: XlsxColumn[];
  headerStyle?: XlsxHeaderStyle;
}

export interface XlsxPluginOptions {
  enabled?: boolean;
  sanitizeFormulas?: boolean;
  headerStyle?: XlsxHeaderStyle;
  db?: unknown;
}

export interface XlsxToolkit {
  MIME_TYPE: string;
  generate(options: XlsxGenerateOptions): Promise<Buffer>;
  parse(input: Buffer | import('stream').Readable, options?: XlsxParseOptions): Promise<Record<string, unknown>[] | Record<string, Record<string, unknown>[]>>;
  fromModel(repository: unknown, filterOrQuery?: unknown, options?: XlsxModelExportOptions): Promise<Buffer>;
  createStreamWriter(outputStream: import('stream').Writable, options?: Record<string, unknown>): unknown;
  sanitizeFormula(value: unknown): unknown;
  applyHeaderStyle(worksheet: unknown, style?: XlsxHeaderStyle): void;
  applyAutoWidths(worksheet: unknown, columns: XlsxColumn[], rows: Record<string, unknown>[]): void;
  hexToArgb(hex: string): string;
  createMiddleware(globalOptions?: XlsxPluginOptions): import('express').RequestHandler;
  createServices(options?: Record<string, unknown>): Record<string, unknown>;
}

export declare const xlsx: XlsxToolkit;
export function xlsxPlugin(options?: XlsxPluginOptions): WebspressoPlugin;

// --- CSV Plugin & Toolkit ---

export interface CsvColumn {
  header?: string;
  key: string;
}

export interface CsvGenerateOptions {
  rows?: Record<string, unknown>[];
  data?: Record<string, unknown>[];
  columns?: (CsvColumn | string)[];
  delimiter?: string;
  eol?: string;
  header?: boolean;
  bom?: boolean;
  sanitizeFormulas?: boolean;
  asBuffer?: boolean;
}

export interface CsvParseOptions {
  delimiter?: string;
  columns?: boolean | string[];
  skip_empty_lines?: boolean;
  trim?: boolean;
  relax_column_count?: boolean;
  transformRow?: (row: Record<string, unknown>, index: number) => Record<string, unknown>;
  [key: string]: unknown;
}

export interface CsvModelExportOptions {
  columns?: (CsvColumn | string)[];
  delimiter?: string;
  eol?: string;
  bom?: boolean;
  sanitizeFormulas?: boolean;
  asBuffer?: boolean;
}

export interface CsvPluginOptions {
  enabled?: boolean;
  delimiter?: string;
  bom?: boolean;
  sanitizeFormulas?: boolean;
  db?: unknown;
}

export interface CsvStreamWriter {
  writeHeader(columns?: (CsvColumn | string)[]): void;
  writeRow(row: Record<string, unknown>): void;
  writeRows(rows: Record<string, unknown>[]): void;
  end(): void;
  stream: import('stream').Writable;
}

export interface CsvToolkit {
  MIME_TYPE: string;
  UTF8_BOM: string;
  generate(options?: CsvGenerateOptions): Buffer | string;
  parse(input: Buffer | string | import('stream').Readable, options?: CsvParseOptions): Promise<Record<string, unknown>[]>;
  fromModel(repository: unknown, filterOrQuery?: unknown, options?: CsvModelExportOptions): Promise<Buffer>;
  createStreamWriter(outputStream: import('stream').Writable, options?: Record<string, unknown>): CsvStreamWriter;
  sanitizeFormula(value: unknown): unknown;
  escapeCsvField(value: unknown, options?: Record<string, unknown>): string;
  createMiddleware(globalOptions?: CsvPluginOptions): import('express').RequestHandler;
  createServices(options?: Record<string, unknown>): Record<string, unknown>;
}

export declare const csv: CsvToolkit;
export function csvPlugin(options?: CsvPluginOptions): WebspressoPlugin;

// --- Discovery, Pages, API & Modules ---

export interface PageContext<TParams = Record<string, string>, TQuery = Record<string, string>> {
  req: import('express').Request;
  res: import('express').Response;
  params: TParams;
  query: TQuery;
  service: WebspressoServiceCaller;
  module: string | null;
  config: Record<string, unknown>;
  logger: Console;
  redirect: (url: string, status?: number) => { __redirected: boolean };
  error: (status?: number, message?: string) => never;
  earlyHints?: (links: string | EarlyHintLink | (string | EarlyHintLink)[], callback?: (err?: Error | null) => void) => boolean;
  fsy: Record<string, unknown>;
  locale: string;
  t: (key: string, params?: Record<string, unknown>) => string;
  db: unknown;
}

export interface DefinePageOptions<TData = any, TParams = Record<string, string>, TQuery = Record<string, string>> {
  middleware?: (string | import('express').RequestHandler | [string, Record<string, unknown>])[];
  earlyHints?: boolean | (string | EarlyHintLink)[] | EarlyHintsOptions;
  load?: (ctx: PageContext<TParams, TQuery>) => Promise<TData> | TData;
  head?: (data: TData, ctx: PageContext<TParams, TQuery>) => Record<string, unknown>;
  render?: (data: TData, ctx: PageContext<TParams, TQuery>) => string | Promise<string>;
  layout?: string | boolean;
  hooks?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  /** Opt-in positive dot-segment allowlist of i18n namespaces/keys hydrated into `<script type="application/json" id="__webspresso_i18n__">`. */
  clientI18n?: ClientI18nAllowOptions;
  [key: string]: unknown;
}

export function definePage<TData = any, TParams = Record<string, string>, TQuery = Record<string, string>>(
  config: DefinePageOptions<TData, TParams, TQuery> | ((ctx: PageContext<TParams, TQuery>) => Promise<TData> | TData)
): DefinePageOptions<TData, TParams, TQuery>;

export interface ApiRequest<
  TBody = any,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  THeaders = Record<string, string>
> extends Omit<Request, 'params' | 'query' | 'body' | 'session'> {
  body: TBody;
  params: TParams;
  query: TQuery;
  input: {
    body: TBody;
    params: TParams;
    query: TQuery;
    headers?: THeaders;
  };
  ctx: ApiContext<TBody, TParams, TQuery, THeaders>;
  service: WebspressoServiceCaller;
  db?: any;
  user?: any;
  auth?: any;
  session?: any;
  queue?: any;
  cache?: any;
  flags?: any;
  hasFeature?: (key: string, customContext?: any) => boolean;
  getVariant?: (key: string, customContext?: any) => string | null;
}

export interface ApiResponse<
  TBody = any,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  THeaders = Record<string, string>
> extends Response {
  input: {
    body: TBody;
    params: TParams;
    query: TQuery;
    headers?: THeaders;
  };
  service: WebspressoServiceCaller;
  module: string | null;
  locale?: string;
  t?: Translator;
  flags?: any;
  hasFeature?: (key: string, customContext?: any) => boolean;
  getVariant?: (key: string, customContext?: any) => string | null;
}

export interface ApiContext<
  TBody = any,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  THeaders = Record<string, string>
> {
  req: ApiRequest<TBody, TParams, TQuery, THeaders>;
  res: ApiResponse<TBody, TParams, TQuery, THeaders>;
  params: TParams;
  query: TQuery;
  body: TBody;
  input: {
    body: TBody;
    params: TParams;
    query: TQuery;
    headers?: THeaders;
  };
  locale: string;
  t: Translator;
  service: WebspressoServiceCaller;
  module: string | null;
  config: Record<string, unknown>;
  logger: Console;
  db: unknown;
  flags?: any;
  hasFeature?: (key: string, customContext?: any) => boolean;
  getVariant?: (key: string, customContext?: any) => string | null;
  sse?: (sourceOrOptions?: any, maybeOptions?: any) => any;
  streamText?: (sourceOrCallback?: any, maybeOptions?: any) => any;
  streamJson?: (sourceOrCallback?: any, maybeOptions?: any) => any;
}

export type ApiSchemaObject = {
  params?: import('zod').ZodType<any> | unknown;
  query?: import('zod').ZodType<any> | unknown;
  body?: import('zod').ZodType<any> | unknown;
  headers?: import('zod').ZodType<any> | unknown;
};

export type ApiSchemaFunction = (helpers: { z: typeof import('zod').z }) => Record<string, unknown>;

export type ApiSchemaDefinition = ApiSchemaObject | ApiSchemaFunction;

type InferSchemaType<T, TFallback = any> = T extends import('zod').ZodTypeAny
  ? import('zod').z.output<T>
  : T extends { _output: infer O }
    ? O
    : T extends (...args: any[]) => any
      ? ReturnType<T>
      : TFallback;

export type InferApiBody<T, TFallback = any> = T extends { schema: infer S }
  ? InferApiBodyFromSchema<S, TFallback>
  : InferApiBodyFromSchema<T, TFallback>;

export type InferApiBodyFromSchema<S, TFallback = any> = S extends (helpers: any) => { body: infer B }
  ? InferSchemaType<B, TFallback>
  : S extends { body: infer B }
    ? InferSchemaType<B, TFallback>
    : TFallback;

export type InferApiParams<T, TFallback = Record<string, string>> = T extends { schema: infer S }
  ? InferApiParamsFromSchema<S, TFallback>
  : InferApiParamsFromSchema<T, TFallback>;

export type InferApiParamsFromSchema<S, TFallback = Record<string, string>> = S extends (helpers: any) => { params: infer P }
  ? InferSchemaType<P, TFallback>
  : S extends { params: infer P }
    ? InferSchemaType<P, TFallback>
    : TFallback;

export type InferApiQuery<T, TFallback = Record<string, string>> = T extends { schema: infer S }
  ? InferApiQueryFromSchema<S, TFallback>
  : InferApiQueryFromSchema<T, TFallback>;

export type InferApiQueryFromSchema<S, TFallback = Record<string, string>> = S extends (helpers: any) => { query: infer Q }
  ? InferSchemaType<Q, TFallback>
  : S extends { query: infer Q }
    ? InferSchemaType<Q, TFallback>
    : TFallback;

export type InferApiHeaders<T, TFallback = Record<string, string>> = T extends { schema: infer S }
  ? InferApiHeadersFromSchema<S, TFallback>
  : InferApiHeadersFromSchema<T, TFallback>;

export type InferApiHeadersFromSchema<S, TFallback = Record<string, string>> = S extends (helpers: any) => { headers: infer H }
  ? InferSchemaType<H, TFallback>
  : S extends { headers: infer H }
    ? InferSchemaType<H, TFallback>
    : TFallback;

export type InferApiOutput<T> = T extends DefineApiOptions<infer TResult, any, any, any, any, any>
  ? TResult
  : T extends { handler: (...args: any[]) => Promise<infer TResult> }
    ? TResult
    : T extends { handler: (...args: any[]) => infer TResult }
      ? TResult
      : T extends (...args: any[]) => Promise<infer TResult>
        ? TResult
        : T extends (...args: any[]) => infer TResult
          ? TResult
          : any;

export type InferApiInput<T> = {
  body: InferApiBody<T>;
  params: InferApiParams<T>;
  query: InferApiQuery<T>;
  headers?: InferApiHeaders<T>;
};

type ApiNoInfer<T> = [T][T extends any ? 0 : never];

export interface DefineApiOptions<
  TResult = any,
  TBody = any,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  THeaders = Record<string, string>,
  TSchema = unknown
> {
  description?: string;
  tags?: string[];
  middleware?: (string | import('express').RequestHandler | [string, Record<string, unknown>])[];
  flag?: string | { key: string; statusCode?: number; message?: string };
  schema?: TSchema;
  validateFields?: boolean | string[];
  validate?: (
    req: ApiRequest<TBody, TParams, TQuery, THeaders>,
    ctx: { body: TBody; fields: string[]; req: ApiRequest<TBody, TParams, TQuery, THeaders>; res: ApiResponse<TBody, TParams, TQuery, THeaders> }
  ) => Promise<Record<string, string> | null | undefined> | Record<string, string> | null | undefined;
  response?: Record<number | string, unknown>;
  mcp?: boolean | McpEndpointConfig;
  handler: (
    req: ApiRequest<TBody, TParams, TQuery, THeaders>,
    res: ApiResponse<TBody, TParams, TQuery, THeaders>,
    ctx: ApiContext<TBody, TParams, TQuery, THeaders>
  ) => Promise<TResult> | TResult;
  [key: string]: unknown;
}

export function defineApi<
  TSchema extends ApiSchemaDefinition,
  TResult = any,
  TBody = InferApiBodyFromSchema<TSchema>,
  TParams = InferApiParamsFromSchema<TSchema>,
  TQuery = InferApiQueryFromSchema<TSchema>,
  THeaders = InferApiHeadersFromSchema<TSchema>
>(
  config: {
    schema: TSchema;
    validateFields?: boolean | string[];
    validate?: (
      req: ApiRequest<ApiNoInfer<TBody>, ApiNoInfer<TParams>, ApiNoInfer<TQuery>, ApiNoInfer<THeaders>>,
      ctx: {
        body: ApiNoInfer<TBody>;
        fields: string[];
        req: ApiRequest<ApiNoInfer<TBody>, ApiNoInfer<TParams>, ApiNoInfer<TQuery>, ApiNoInfer<THeaders>>;
        res: ApiResponse<ApiNoInfer<TBody>, ApiNoInfer<TParams>, ApiNoInfer<TQuery>, ApiNoInfer<THeaders>>;
      }
    ) => Promise<Record<string, string> | null | undefined> | Record<string, string> | null | undefined;
    description?: string;
    tags?: string[];
    middleware?: (string | import('express').RequestHandler | [string, Record<string, unknown>])[];
    flag?: string | { key: string; statusCode?: number; message?: string };
    response?: Record<number | string, unknown>;
    handler: (
      req: ApiRequest<ApiNoInfer<TBody>, ApiNoInfer<TParams>, ApiNoInfer<TQuery>, ApiNoInfer<THeaders>>,
      res: ApiResponse<ApiNoInfer<TBody>, ApiNoInfer<TParams>, ApiNoInfer<TQuery>, ApiNoInfer<THeaders>>,
      ctx: ApiContext<ApiNoInfer<TBody>, ApiNoInfer<TParams>, ApiNoInfer<TQuery>, ApiNoInfer<THeaders>>
    ) => Promise<TResult> | TResult;
    [key: string]: unknown;
  }
): DefineApiOptions<TResult, TBody, TParams, TQuery, THeaders, TSchema>;

export function defineApi<
  TResult = any,
  TBody = any,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  THeaders = Record<string, string>
>(
  config: DefineApiOptions<TResult, TBody, TParams, TQuery, THeaders>
): DefineApiOptions<TResult, TBody, TParams, TQuery, THeaders>;

export function defineApi<
  TResult = any,
  TBody = any,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  THeaders = Record<string, string>
>(
  handler: (
    req: ApiRequest<TBody, TParams, TQuery, THeaders>,
    res: ApiResponse<TBody, TParams, TQuery, THeaders>,
    ctx: ApiContext<TBody, TParams, TQuery, THeaders>
  ) => Promise<TResult> | TResult
): DefineApiOptions<TResult, TBody, TParams, TQuery, THeaders>;

export declare const api: typeof defineApi;

export interface DefineModuleOptions {
  name: string;
  version?: string;
  description?: string;
  imports?: string[];
  dependencies?: string[];
  pages?: boolean | { dir?: string; prefix?: string };
  api?: boolean | { dir?: string; prefix?: string };
  services?: Record<string, unknown> | boolean | { dir?: string };
  middlewares?: Record<string, import('express').RequestHandler> | boolean | { dir?: string };
  exports?: Record<string, unknown>;
  apiExports?: Record<string, unknown>;
  onInit?: (ctx: unknown) => void | Promise<void>;
  onDestroy?: (ctx: unknown) => void | Promise<void>;
  [key: string]: unknown;
}

export function defineModule(config: DefineModuleOptions): (userOptions?: Record<string, unknown>) => WebspressoPlugin;

export interface RouteDescriptor {
  type: 'page' | 'api';
  method: string;
  path: string;
  file: string;
  source?: string;
  module?: string | null;
  description?: string;
  tags?: string[];
  moduleConfig?: unknown;
}

export class RouteTable {
  routes: ReadonlyArray<RouteDescriptor>;
  constructor(routes?: RouteDescriptor[]);
  list(): Array<{ method: string; path: string; type: string; module: string | null; source: string; description?: string; tags?: string[] }>;
  get(method: string, path: string): RouteDescriptor | undefined;
  has(method: string, path: string): boolean;
  get size(): number;
}

export function scanRoutes(options?: {
  rootDir?: string;
  pages?: boolean | { dir?: string; prefix?: string };
  api?: boolean | { dir?: string; prefix?: string };
  modules?: boolean | { dir?: string };
}): RouteDescriptor[] & { scannedPagesFiles?: string[]; scannedPagesDir?: string | null };

export function discoverAppRoutes(options?: {
  rootDir?: string;
  pages?: boolean | { dir?: string; prefix?: string };
  api?: boolean | { dir?: string; prefix?: string };
  modules?: boolean | { dir?: string };
  routes?: Array<{ method?: string; path: string }>;
  isDev?: boolean;
}): {
  descriptors: RouteDescriptor[];
  routeTable: RouteTable;
  scannedPagesFiles: string[];
  scannedPagesDir: string | null;
};

export function parseFileRoute(
  relativePath: string,
  options?: { type?: 'page' | 'api'; prefix?: string }
): { path: string; method: string; isValid: boolean; isPrivate: boolean; originalMethodPart?: string };

export function compileRouteTable(
  descriptors?: RouteDescriptor[],
  options?: { explicitRoutes?: Array<{ method?: string; path: string }>; isDev?: boolean }
): RouteTable;

export function generateRouteManifest(options?: {
  rootDir?: string;
  pages?: boolean | string | { dir?: string; prefix?: string };
  api?: boolean | string | { dir?: string; prefix?: string };
  modules?: boolean | { dir?: string };
  pagesDir?: string;
  outDir?: string;
  outFile?: string;
  silent?: boolean;
}): {
  manifest: {
    version: number;
    generatedAt: string;
    pagesDirRel: string;
    scannedPagesFiles: string[];
    routes: Array<{
      type: 'page' | 'api';
      method: string;
      path: string;
      source: string;
      module?: string | null;
      moduleConfig?: { name?: string } | null;
    }>;
  };
  manifestPath: string;
  routeCount: number;
  scannedFilesCount: number;
};

export function loadRouteManifest(options?: {
  rootDir?: string;
  manifestPath?: string;
}): {
  manifest: {
    version: number;
    generatedAt: string;
    pagesDirRel: string;
    scannedPagesFiles: string[];
    routes: Array<{
      type: 'page' | 'api';
      method: string;
      path: string;
      source: string;
      module?: string | null;
      moduleConfig?: { name?: string } | null;
    }>;
  };
  descriptors: RouteDescriptor[] & { scannedPagesFiles?: string[]; scannedPagesDir?: string | null };
} | null;

export function precompileTemplates(options?: {
  rootDir?: string;
  viewsDir?: string;
  pagesDir?: string;
  outDir?: string;
  outFile?: string;
  env?: any;
}): {
  templateCount: number;
  manifestPath: string;
  bundle: {
    version: number;
    generatedAt: string;
    templates: Record<string, string>;
    frontmatter: Record<string, any>;
  };
};

export function loadPrecompiledTemplates(options?: {
  rootDir?: string;
  bundlePath?: string;
}): {
  loader: any;
  templateCount: number;
  bundle: {
    version: number;
    generatedAt: string;
    templates: Record<string, string>;
    frontmatter: Record<string, any>;
  };
} | null;

export interface GenerateTypesOptions {
  /** Root directory of the project (default: process.cwd()) */
  rootDir?: string;
  /** Alias for rootDir */
  cwd?: string;
  /** Models directory relative to root (default: 'models') */
  modelsDir?: string;
  /** Services directory relative to root (default: 'services') */
  servicesDir?: string;
  /** Pages directory relative to root (default: 'pages') */
  pagesDir?: string;
  /** Output directory (default: '.webspresso') */
  outDir?: string;
  /** Custom output file path (default: '.webspresso/types.d.ts') */
  outFile?: string;
  /** Create companion webspresso-env.d.ts at project root (default: true) */
  createEnvFile?: boolean;
  /** Write declaration files to disk (default: true) */
  write?: boolean;
  /** Suppress console output (default: false) */
  silent?: boolean;
}

export interface GenerateTypesResult {
  code: string;
  modelsCount: number;
  servicesCount: number;
  routesCount: number;
  outFile: string;
  envFile: string | null;
}

export function generateTypes(options?: GenerateTypesOptions): GenerateTypesResult;

export interface ClientGeneratorOptions {
  rootDir?: string;
  pagesDir?: string;
  outFile?: string;
  baseUrl?: string;
  silent?: boolean;
}

export interface ClientGeneratorResult {
  outFile: string;
  routesCount: number;
}

export function generateClient(options?: ClientGeneratorOptions): ClientGeneratorResult;

// --- OAuth 2.0 & Social Login Plugin ---

export class OAuthError extends Error {
  code: string;
  details?: any;
  constructor(message: string, code?: string, details?: any);
}

export interface OAuthUserProfile {
  provider: string;
  id: string;
  email?: string | null;
  emailVerified?: boolean;
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
  avatarUrl?: string | null;
  bio?: string | null;
  location?: string | null;
  locale?: string | null;
  raw: Record<string, any>;
  [key: string]: any;
}

export interface OAuthProviderConfig {
  name?: string;
  clientId: string;
  clientSecret: string;
  redirectUri?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  scopes?: string[] | string;
  defaultScopes?: string[];
  params?: Record<string, any>;
  normalizeProfile?: (raw: any, extra?: any) => OAuthUserProfile;
  fetchExtra?: (tokens: any) => Promise<any>;
}

export interface OAuthClientConfig {
  secret?: string;
  stateTtlMs?: number;
  providers?: Record<string, OAuthProviderConfig>;
}

export class OAuthClient {
  secret: string;
  stateTtlMs: number;
  providers: Record<string, OAuthProviderConfig>;
  constructor(config?: OAuthClientConfig);
  registerProvider(name: string, options?: OAuthProviderConfig): this;
  getProvider(name: string): OAuthProviderConfig;
  getProviderNames(): string[];
  getAuthorizationUrl(providerName: string, options?: {
    redirectUri?: string;
    scopes?: string[] | string;
    stateData?: Record<string, any>;
    pkce?: boolean;
    extraParams?: Record<string, any>;
  }): { url: string; state: string; codeVerifier?: string };
  exchangeCode(providerName: string, params: {
    code: string;
    redirectUri?: string;
    codeVerifier?: string;
  }): Promise<Record<string, any>>;
  fetchUserProfile(providerName: string, tokens: Record<string, any>): Promise<OAuthUserProfile>;
  handleCallback(providerName: string, params: {
    code: string;
    state: string;
    redirectUri?: string;
  }): Promise<{ provider: string; user: OAuthUserProfile; tokens: Record<string, any>; stateData: Record<string, any> }>;
}

export function createOAuthClient(config?: OAuthClientConfig): OAuthClient;
export function generatePKCE(): { codeVerifier: string; codeChallenge: string; codeChallengeMethod: 'S256' };
export function createSignedState(payload: Record<string, any>, secret: string): string;
export function verifySignedState(stateString: string, secret: string, maxAgeMs?: number): Record<string, any>;

export interface OAuthPluginOptions {
  client?: OAuthClient;
  providers?: Record<string, OAuthProviderConfig>;
  secret?: string;
  pathPrefix?: string;
  routes?: boolean;
  pkce?: boolean;
  stateTtlMs?: number;
  defaultReturnTo?: string;
  /** Absolute origins `returnTo` may redirect to; same-site paths are always allowed */
  allowedRedirectOrigins?: string[];
  failureRedirect?: string;
  findOrCreateUser?: (params: {
    provider: string;
    profile: OAuthUserProfile;
    tokens: Record<string, any>;
    stateData: Record<string, any>;
    req: any;
    res: any;
    db?: any;
  }) => Promise<any>;
  onSuccess?: (params: {
    provider: string;
    user: any;
    profile: OAuthUserProfile;
    tokens: Record<string, any>;
    stateData: Record<string, any>;
    req: any;
    res: any;
    client: OAuthClient;
  }) => Promise<void | any>;
  onError?: (params: {
    error: Error | OAuthError;
    provider: string;
    req: any;
    res: any;
    client: OAuthClient;
  }) => Promise<void | any>;
  db?: any;
}

export function oauthPlugin(options?: OAuthPluginOptions): WebspressoPlugin;

// ==========================================
// 2FA / TOTP (RFC 6238, RFC 4226, RFC 4648)
// ==========================================

export interface Base32EncodeOptions {
  padding?: boolean;
}

export interface TotpSecretOptions extends Base32EncodeOptions {
  length?: number;
}

export interface HotpOptions {
  digits?: number;
  algorithm?: 'sha1' | 'sha256' | 'sha512' | string;
  encoding?: 'base32' | 'ascii' | 'utf8' | 'hex';
}

export interface TotpOptions extends HotpOptions {
  time?: number | Date;
  step?: number;
  epoch?: number;
}

export interface TotpVerifyOptions extends TotpOptions {
  window?: number;
  detailed?: boolean;
}

export interface TotpUriOptions {
  secret: string;
  account?: string;
  issuer?: string;
  label?: string;
  algorithm?: string;
  digits?: number;
  period?: number;
}

export interface QrSvgOptions {
  size?: number;
  margin?: number;
  darkColor?: string;
  lightColor?: string;
  version?: number;
  ecc?: 'L' | 'M' | 'Q' | 'H';
  mask?: number;
}

export interface RecoveryCodeOptions {
  count?: number;
  length?: number;
  hyphen?: boolean;
}

export interface TotpSetupOptions extends TotpSecretOptions {
  user?: any;
  account?: string;
  issuer?: string;
  recoveryCodeCount?: number;
  qrOptions?: QrSvgOptions;
  algorithm?: string;
  digits?: number;
  period?: number;
}

export interface TotpSetupResult {
  secret: string;
  uri: string;
  qrSvg: string;
  qrDataUri: string;
  recoveryCodes: string[];
  recoveryCodesHashed: string[];
}

export function base32Encode(buffer: Buffer | string, options?: Base32EncodeOptions): string;
export function base32Decode(input: string): Buffer;
export function generateTotpSecret(options?: TotpSecretOptions): string;
export function generateHotp(secret: string | Buffer, counter: number | bigint, options?: HotpOptions): string;
export function verifyHotp(token: string, secret: string | Buffer, counter: number | bigint, options?: HotpOptions): boolean;
export function generateTotp(secret: string | Buffer, options?: TotpOptions): string;
export function verifyTotp(token: string, secret: string | Buffer, options?: TotpVerifyOptions): boolean | { valid: boolean; delta: number | null };
export function generateTotpUri(options: TotpUriOptions): string;
export function generateTotpQrSvg(uriOrOptions: string | TotpUriOptions, svgOptions?: QrSvgOptions): string;
export function generateTotpQrDataUri(uriOrOptions: string | TotpUriOptions, svgOptions?: QrSvgOptions): string;
export function generateRecoveryCodes(options?: RecoveryCodeOptions): string[];
export function hashRecoveryCode(code: string): string;
export function verifyRecoveryCode(code: string, hashedCodes: string[]): { valid: boolean; matchedIndex: number; remainingHashedCodes: string[] };
export function createTotpSetup(options?: TotpSetupOptions): TotpSetupResult;

export function createQrMatrix(text: string, options?: QrSvgOptions): { matrix: boolean[][]; size: number; version: number };
export function generateQrSvg(text: string, options?: QrSvgOptions): string;
export function generateQrDataUri(text: string, options?: QrSvgOptions): string;

export namespace totp {
  export {
    base32Encode,
    base32Decode,
    generateTotpSecret,
    generateHotp,
    verifyHotp,
    generateTotp,
    verifyTotp,
    generateTotpUri,
    generateTotpQrSvg,
    generateTotpQrDataUri,
    generateRecoveryCodes,
    hashRecoveryCode,
    verifyRecoveryCode,
    createTotpSetup,
    createQrMatrix,
    generateQrSvg,
    generateQrDataUri,
  };
}

// --- Magic Link / Passwordless Authentication ---

export interface BuildMagicLinkUrlOptions {
  baseUrl?: string;
  path?: string;
  token: string;
}

export interface FormatMagicLinkHtmlOptions {
  name?: string;
  magicLinkUrl: string;
  expiresMinutes?: number;
}

export interface MagicLinkVerifyMiddlewareOptions {
  tokenParam?: string;
  redirectTo?: string;
  failureRedirect?: string;
  markEmailVerified?: boolean;
  jwt?: boolean;
}

export interface MagicLinkRequestOptions {
  baseUrl?: string;
  path?: string;
  tokenTtlMs?: number;
  hideUserNotFound?: boolean;
  buildMagicLinkUrl?: (token: string) => string;
}

export interface MagicLinkRequestResult {
  sent: boolean;
  userFound: boolean;
  expiresAt?: Date;
  token?: string;
  magicLinkUrl?: string;
}

export interface MagicLinkVerifyResult {
  ok: true;
  user: any;
  userId: string | number;
  accessToken?: string;
  refreshToken?: string;
}

export function buildMagicLinkUrl(options: BuildMagicLinkUrlOptions): string;
export function formatMagicLinkHtml(options: FormatMagicLinkHtmlOptions): string;
export function createMagicLinkVerifyMiddleware(authManager: any, options?: MagicLinkVerifyMiddlewareOptions): (req: any, res: any, next: any) => Promise<any>;
export function createMagicLinkRequestHandler(authManager: any, options?: MagicLinkRequestOptions): (req: any, res: any) => Promise<any>;

export namespace magicLink {
  export {
    buildMagicLinkUrl,
    formatMagicLinkHtml,
    createMagicLinkVerifyMiddleware,
    createMagicLinkRequestHandler,
  };
}

// Active Devices & Session Management
export interface DeviceInfo {
  browser: string;
  os: string;
  device: 'desktop' | 'mobile' | 'tablet' | 'bot' | 'unknown';
  isMobile: boolean;
  isTablet: boolean;
  isDesktop: boolean;
  isBot: boolean;
}

export interface UserSession {
  id?: number | string;
  session_id: string;
  user_id: number | string;
  ip_address?: string | null;
  user_agent?: string | null;
  browser?: string | null;
  os?: string | null;
  device?: string | null;
  last_active_at: Date;
  created_at?: Date;
  is_current?: boolean;
}

export interface SessionTracker {
  track(sessionId: string, userId: string | number, metadata?: { ip?: string; userAgent?: string; browser?: string; os?: string; device?: string }): Promise<UserSession | null>;
  touch(sessionId: string): Promise<boolean>;
  get(sessionId: string): Promise<UserSession | null>;
  list(userId: string | number, currentSessionId?: string | null): Promise<UserSession[]>;
  isSessionValid(sessionId: string, userId?: string | number | null): Promise<boolean>;
  revoke(sessionId: string): Promise<boolean>;
  revokeOthers(userId: string | number, currentSessionId?: string | null): Promise<number>;
  revokeAll(userId: string | number): Promise<number>;
  purgeExpired(maxAgeMs: number): Promise<number>;
}

export interface SessionManagerOptions {
  tracker?: SessionTracker;
  sessionStore?: any;
  touchThrottleMs?: number;
  emitter?: any;
}

export class SessionManager {
  constructor(options?: SessionManagerOptions);
  tracker: SessionTracker;
  sessionStore?: any;
  touchThrottleMs: number;
  emitter?: any;
  track(sessionId: string, userId: string | number, req?: any): Promise<UserSession | null>;
  touch(sessionId: string): Promise<boolean>;
  isSessionValid(sessionId: string, userId?: string | number | null): Promise<boolean>;
  listSessions(userId: string | number, currentSessionId?: string | null): Promise<UserSession[]>;
  revokeSession(sessionId: string, options?: { userId?: string | number; revokedBy?: string }): Promise<boolean>;
  revokeOtherSessions(userId: string | number, currentSessionId: string): Promise<number>;
  revokeAllSessions(userId: string | number): Promise<number>;
}

export function parseUserAgent(userAgent?: string): DeviceInfo;
export function getClientIp<T = string>(req?: any, fallback?: T): string | T;
export function createUserSessionsTable(knex: any): Promise<void>;
export function dropUserSessionsTable(knex: any): Promise<void>;
export function createKnexSessionTracker(db: any, options?: { tableName?: string }): SessionTracker;
export function createMemorySessionTracker(): SessionTracker;
export function createKvSessionTracker(kv: any, options?: { prefix?: string; ttlSeconds?: number }): SessionTracker;
export function createListSessionsHandler(authManager: any): (req: any, res: any) => Promise<any>;
export function createRevokeSessionHandler(authManager: any): (req: any, res: any) => Promise<any>;

export interface RedisSessionStoreOptions {
  client?: any;
  url?: string;
  prefix?: string;
  ttl?: number;
  disableTouch?: boolean;
  inMemory?: boolean;
  serializer?: { parse: (s: string) => any; stringify: (o: any) => string };
}

export class RedisSessionStore {
  constructor(options?: RedisSessionStoreOptions);
  prefix: string;
  ttl: number;
  disableTouch: boolean;
  get(sid: string, callback?: (err?: any, session?: any) => void): void;
  set(sid: string, session: any, callback?: (err?: any) => void): void;
  destroy(sid: string, callback?: (err?: any) => void): void;
  touch(sid: string, session: any, callback?: (err?: any) => void): void;
  all(callback?: (err?: any, sessions?: any[]) => void): void;
  length(callback?: (err?: any, count?: number) => void): void;
  clear(callback?: (err?: any) => void): void;
  close(): Promise<void>;
}

export function createRedisSessionStore(options?: RedisSessionStoreOptions): RedisSessionStore;
export function createRedisSessionTracker(options?: {
  client?: any;
  url?: string;
  prefix?: string;
  ttlSeconds?: number;
  inMemory?: boolean;
}): SessionTracker;
export function createMiniRedisClient(urlOrOptions?: string | { host?: string; port?: number; password?: string; db?: number; inMemory?: boolean }): any;

export namespace sessions {
  export {
    SessionManager,
    createUserSessionsTable,
    dropUserSessionsTable,
    createKnexSessionTracker,
    createMemorySessionTracker,
    createKvSessionTracker,
    createRedisSessionStore,
    createRedisSessionTracker,
    RedisSessionStore,
    createMiniRedisClient,
    getClientIp,
    parseUserAgent,
    createListSessionsHandler,
    createRevokeSessionHandler,
  };
}

// Custom Management Commands (Django & Adonis Ace-inspired)
export interface CommandOption {
  flags: string;
  description?: string;
  defaultValue?: any;
}

export interface CommandExecutionContext {
  db: any;
  queue: any;
  services: any;
  mailer: any;
  events: any;
  logger: any;
  args: string[];
  flags: Record<string, any>;
}

export interface CommandDefinition {
  name: string;
  description?: string;
  options?: CommandOption[];
  handle: (ctx: CommandExecutionContext) => Promise<any> | any;
}

export interface CommandRegistry {
  register(cmd: CommandDefinition): CommandDefinition;
  reload(): void;
  has(name: string): boolean;
  get(name: string): CommandDefinition | null;
  list(): CommandDefinition[];
  names(): string[];
  readonly commandsDir: string;
}

export function defineCommand(definition: CommandDefinition): CommandDefinition;
export function createCommandRegistry(options?: { commandsDir?: string; autoLoad?: boolean }): CommandRegistry;
export function executeCommand(
  commandDef: CommandDefinition,
  executionOptions?: Partial<CommandExecutionContext>
): Promise<{ success: boolean; result?: any; error?: Error; durationMs: number }>;

export namespace commands {
  export {
    defineCommand,
    createCommandRegistry,
    executeCommand,
  };
}

// --- Row Level Security Plugin ---
export interface RlsPluginOptions {
  bypassRoles?: string[] | ((user: Record<string, any> | null, req: any) => boolean) | false;
  getUser?: (req: any) => Record<string, any> | null;
  getTenantId?: (req: any, user: Record<string, any> | null) => unknown;
  global?: boolean;
  enabled?: boolean;
}

export function rlsPlugin(options?: RlsPluginOptions): import('./core/plugins').Plugin;
export function createRlsMiddleware(options?: RlsPluginOptions): (req: any, res: any, next: (err?: any) => void) => void;

// --- Security Shield Plugin ---
export interface SecurityPluginOptions {
  headers?: boolean | {
    csp?: boolean | Record<string, string[] | boolean | string>;
    cspReportOnly?: boolean;
    hsts?: boolean | { maxAge?: number; includeSubDomains?: boolean; preload?: boolean; force?: boolean };
    frameGuard?: 'SAMEORIGIN' | 'DENY' | string | boolean;
    noSniff?: boolean;
    referrerPolicy?: string | boolean;
    permissionsPolicy?: string | boolean;
    xssFilter?: boolean;
    dnsPrefetchControl?: boolean;
    crossOriginOpenerPolicy?: string | boolean;
    crossOriginResourcePolicy?: string | boolean;
    hidePoweredBy?: boolean;
    generateNonce?: boolean;
  };
  firewall?: boolean | {
    whitelist?: string[];
    blacklist?: string[];
    autoBan?: {
      enabled?: boolean;
      threshold?: number;
      window?: string | number;
      duration?: string | number;
    };
  };
  honeypot?: boolean | {
    honeypots?: boolean | string[];
    detectTraversal?: boolean;
    blockBadBots?: boolean;
    instantBan?: boolean;
    violationWeight?: number;
    honeypotStatus?: number;
  };
  bruteForce?: boolean | {
    routes?: string[];
    maxAttempts?: number;
    window?: string | number;
    lockout?: string | number;
    progressiveDelay?: boolean;
    banOnExceeded?: boolean;
  };
  incidents?: boolean | {
    maxSize?: number;
  };
  adminPanel?: boolean;
  adminTitle?: string;
  adminApiPrefix?: string;
  menuOrder?: number;
}

export function securityPlugin(options?: SecurityPluginOptions): import('./core/plugins').Plugin & {
  api?: {
    getFirewall(): any;
    getIncidentRecorder(): any;
    isBanned(ip: string): { banned: boolean; reason?: string; expiresAt?: number };
    ban(ip: string, options?: { reason?: string; duration?: string | number; meta?: Record<string, any> }): any;
    unban(ip: string): boolean;
    listBanned(options?: { page?: number; limit?: number; search?: string; reason?: string }): any;
    getStats(): any;
    audit(app?: any): any;
  };
};
export function createSecurityHeadersMiddleware(options?: any): RequestHandler;
export function createFirewallMiddleware(firewall: any): RequestHandler;

export class FirewallManager {
  constructor(options?: any);
  isBanned(ip: string): { banned: boolean; reason?: string; expiresAt?: number; isPermanent?: boolean; remainingMs?: number };
  isWhitelisted(ip: string): boolean;
  ban(ip: string, options?: { reason?: string; duration?: string | number; meta?: Record<string, any> }): any;
  unban(ip: string): boolean;
  recordViolation(ip: string, violation?: { type?: string; weight?: number; path?: string; userAgent?: string }): { banned: boolean; count: number; autoBanned: boolean };
  listBanned(filter?: { page?: number; limit?: number; search?: string; reason?: string }): { items: any[]; total: number; page: number; limit: number; totalPages: number };
  getStats(): { activeBans: number; permanentBans: number; autoBans24h: number; totalBans: number; totalViolations: number; whitelistCount: number; blacklistCount: number };
}

export class IncidentRecorder {
  constructor(options?: { maxSize?: number });
  record(data: {
    type: string;
    ip: string;
    method?: string;
    path?: string;
    userAgent?: string;
    reason?: string;
    actionTaken?: 'blocked' | 'banned' | 'throttled' | 'warned' | string;
    details?: Record<string, any>;
  }): any;
  list(filter?: { limit?: number; type?: string; search?: string }): { items: any[]; total: number };
  clear(): void;
  getStats(): { last24hCount: number; breakdown: Record<string, number> };
}

export function auditSecurityPosture(context?: {
  options?: any;
  firewall?: any;
  incidentRecorder?: any;
  app?: any;
}): {
  score: number;
  grade: string;
  checks: Array<{ id: string; category: string; title: string; description: string; passed: boolean; weight: number; recommendation: string | null }>;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  auditedAt: string;
};

// --- Structured Cloud Logging ---
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent';
export type LogFormat = 'auto' | 'gcp' | 'aws' | 'json' | 'pretty';

export interface LoggerOptions {
  format?: LogFormat;
  level?: LogLevel;
  stream?: NodeJS.WritableStream;
  defaultMeta?: Record<string, unknown>;
  redact?: string[];
  project?: string;
  exclude?: string[];
}

export class CloudLogger {
  constructor(options?: LoggerOptions);
  format: LogFormat;
  level: LogLevel;
  child(additionalMeta?: Record<string, unknown>): CloudLogger;
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  fatal(message: string, meta?: Record<string, unknown>): void;
  log(level: string, message: string, meta?: Record<string, unknown>): void;
}

export function createLogger(options?: LoggerOptions): CloudLogger;
export function createLogMiddleware(logger?: CloudLogger, options?: LoggerOptions): RequestHandler;
export function extractTraceContext(req: unknown): {
  traceId: string;
  spanId?: string | null;
  sampled: boolean;
  raw?: string | null;
  platform?: string;
};

// --- Cloud Metrics & Distributed Tracing ---

export interface MetricLabels {
  [key: string]: string | number;
}

export interface MetricSeries<T = unknown> {
  labels: MetricLabels;
  value?: number;
  sum?: number;
  count?: number;
  buckets?: Array<{ le: number | string; count: number }>;
}

export class Counter {
  name: string;
  help: string;
  type: 'counter';
  constructor(name: string, help?: string);
  inc(labels?: MetricLabels, value?: number): void;
  inc(value?: number): void;
  get(labels?: MetricLabels): number;
  reset(): void;
  toPrometheus(): string;
}

export class Gauge {
  name: string;
  help: string;
  type: 'gauge';
  constructor(name: string, help?: string);
  set(labels: MetricLabels, value: number): void;
  set(value: number): void;
  inc(labels?: MetricLabels, value?: number): void;
  inc(value?: number): void;
  dec(labels?: MetricLabels, value?: number): void;
  dec(value?: number): void;
  get(labels?: MetricLabels): number;
  reset(): void;
  toPrometheus(): string;
}

export class Histogram {
  name: string;
  help: string;
  type: 'histogram';
  buckets: number[];
  constructor(name: string, help?: string, buckets?: number[]);
  observe(labels: MetricLabels, value: number): void;
  observe(value: number): void;
  reset(): void;
  toPrometheus(): string;
}

export class MetricsRegistry {
  constructor();
  counter(name: string, help?: string): Counter;
  gauge(name: string, help?: string): Gauge;
  histogram(name: string, help?: string, buckets?: number[]): Histogram;
  remove(name: string): void;
  reset(): void;
  formatPrometheus(): string;
  formatJson(): Record<string, unknown>;
}

export function createMetricsRegistry(): MetricsRegistry;

export interface MetricsConfig {
  /** Enable or disable metrics collection and endpoint (default: true if metrics option is provided) */
  enabled?: boolean;
  /** Custom endpoint path (default: '/metrics') */
  path?: string;
  /** Whether to collect default Node.js system, event loop, pool, and cache metrics (default: true) */
  collectDefault?: boolean;
  /** Whether to inject x-trace-id and W3C traceparent response headers (default: true) */
  traceHeader?: boolean;
  /** Authentication bearer token required to access /metrics (string or { token: string }) */
  auth?: string | { token: string } | null;
  /** Custom histogram latency buckets in seconds */
  buckets?: number[];
}

export function setupMetricsMiddleware(
  app: unknown,
  options?: boolean | MetricsConfig,
  context?: Record<string, unknown>
): {
  config: MetricsConfig;
  registry: MetricsRegistry;
  requestMiddleware: RequestHandler;
  getPrometheusMetrics: (scrapeContext?: Record<string, unknown>) => string;
  getJsonMetrics: (scrapeContext?: Record<string, unknown>) => Record<string, unknown>;
  requestsTotal: Counter;
  requestDuration: Histogram;
  activeRequests: Gauge;
} | null;

export namespace metrics {
  export {
    MetricsRegistry,
    createMetricsRegistry,
    Counter,
    Gauge,
    Histogram,
    setupMetricsMiddleware,
    MetricsConfig,
  };
}

export interface ConsoleOptions {
  rootDir?: string;
  configPath?: string;
  env?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  useColors?: boolean;
  history?: boolean;
  historyPath?: string;
  banner?: boolean;
  prompt?: string;
  eval?: string;
}

export interface ConsoleContext {
  db: any;
  models: Record<string, any>;
  services: any;
  service: (name: string, input?: any, ctx?: any) => Promise<any>;
  queue: any;
  events: any;
  flags: any;
  cache: any;
  mailer: any;
  webspresso: any;
  env: string;
  rootDir: string;
  context: ConsoleContext;
  help: () => void;
  reload: () => Promise<{ models: string[]; services: string[] }>;
  [key: string]: any;
}

export interface ConsoleSession {
  replServer: any;
  context: ConsoleContext;
  meta: {
    env: string;
    rootDir: string;
    hasDb: boolean;
    modelsCount: number;
    modelNames: string[];
    hasServices: boolean;
    servicesCount: number;
    serviceNames: string[];
  };
  teardown: () => Promise<void>;
}

export function buildConsoleContext(options?: ConsoleOptions): Promise<{
  context: ConsoleContext;
  meta: ConsoleSession['meta'];
  teardown: () => Promise<void>;
}>;

export function startConsole(options?: ConsoleOptions): Promise<ConsoleSession>;

export function evaluateInConsole(
  code: string,
  options?: ConsoleOptions
): Promise<{ result?: any; output: string | null; error?: Error }>;

export namespace repl {
  export {
    buildConsoleContext,
    startConsole,
    evaluateInConsole,
    ConsoleOptions,
    ConsoleContext,
    ConsoleSession,
  };
}

// --- Ambient Request & Execution Context (AsyncLocalStorage) ---
export interface RequestContextStore {
  req?: any;
  res?: any;
  db?: DatabaseInstance | any;
  user?: any;
  auth?: any;
  session?: any;
  logger?: any;
  service?: (name: string, input?: any, opts?: any) => Promise<any>;
  queue?: any;
  cache?: any;
  [key: string]: any;
}

export function runWithContext<T>(context: RequestContextStore, fn: () => T): T;
export function withContext<T>(overrides: Partial<RequestContextStore>, fn: () => T): T;
export function getContext(): RequestContextStore | null;
export function useContext<T = RequestContextStore>(): T;
export function useDb<T = DatabaseInstance>(): T | null;
export function useAuth<T = any>(): T | null;
export function useUser<T = any>(): T | null;
export function useLogger(): any;
export function useReq<T = any>(): T | null;
export function useRes<T = any>(): T | null;
export function useParams<T = Record<string, string>>(): T;
export function useQuery<T = Record<string, any>>(): T;
export function useService<T = any>(name: string, input?: any, opts?: any): Promise<T>;
export function useQueue(): any;
export function useCache(): any;
export function useBreaker(name: string, options?: any): any;
export function useTransaction<T = any>(callback: (trx: any) => Promise<T>): Promise<T>;







// --- Runtime exports that previously had no declarations ---------------------------------

/** Aliases of definePage / defineModule */
export declare const page: typeof definePage;
export declare const module: typeof defineModule;

/** Circuit breaker state constants */
export declare const STATE_CLOSED: 'CLOSED';
export declare const STATE_OPEN: 'OPEN';
export declare const STATE_HALF_OPEN: 'HALF_OPEN';

/** Health probe helpers (core/health) */
export function probeDatabase(db: unknown): Promise<{ status: 'up' | 'down' | 'skipped'; latencyMs?: number; error?: string; message?: string }>;
export function probeQueue(queue: unknown): Promise<{ status: 'up' | 'down' | 'skipped'; stats?: Record<string, unknown>; error?: string; message?: string }>;
export function probeCustomChecks(
  checks?: Record<string, (context: unknown) => Promise<unknown> | unknown>,
  context?: unknown,
  timeoutMs?: number
): Promise<Record<string, { status: 'up' | 'down'; error?: string; [key: string]: unknown }>>;
export function formatMb(bytes: number): string;
export function createEventLoopMonitor(options?: { resolution?: number }): {
  start(): void;
  stop(): void;
  getStats(): { meanMs: number; maxMs: number; p50Ms: number; p99Ms: number };
};
export function getSystemMetrics(monitor?: unknown): Record<string, unknown>;

/** ORM cache configuration normalizer */
export function normalizeCacheConfig(config: unknown): Record<string, unknown>;

/** Route mounting (advanced) */
export function mountDiscoveredRoutes(
  app: import('express').Application,
  routeTable: unknown,
  options?: Record<string, unknown>
): { routeMetadata: Array<Record<string, unknown>>; registerDynamicDiscoveredRoutes: () => void };

/** ORM repository factory and relation loaders (advanced) */
export function createRepository<T = Record<string, any>>(
  model: ModelDefinition<T>,
  knex: import('knex').Knex | import('knex').Knex.Transaction,
  scopeContext?: ScopeContext,
  cacheLayer?: unknown
): Repository<T>;
export function loadRelations(
  records: Record<string, any>[],
  model: ModelDefinition<any>,
  relations: string[] | Record<string, unknown>,
  knex: import('knex').Knex,
  options?: Record<string, unknown>
): Promise<Record<string, any>[]>;
export function loadRelation(
  records: Record<string, any>[],
  model: ModelDefinition<any>,
  relationName: string,
  knex: import('knex').Knex,
  options?: Record<string, unknown>
): Promise<Record<string, any>[]>;
export function parseRelationTree(includes: string | string[]): Record<string, unknown>;

/** Kernel repository base class (core/kernel) */
export declare const BaseRepository: KernelBaseRepositoryConstructor;

/** Static export helpers (core/export) */
export function urlToFilePath(url: string, outDir?: string): string;
export function generateSitemapXml(urls: Array<string | { loc: string; lastmod?: string | Date; changefreq?: string; priority?: number }>, options?: { baseUrl?: string }): string;
export function copyDirRecursive(src: string, dest: string): void;

/** Native dual auth (core/auth) */
export function createAuth(config: Record<string, unknown>): any;
export function quickAuth(options: Record<string, unknown>): any;
export function createAuthMiddleware(authManager: unknown, options?: Record<string, unknown>): import('express').RequestHandler;
export function setupAuthMiddleware(app: import('express').Application, authManager: unknown, options?: Record<string, unknown>): void;

/** Dev tooling */
export function createDevReloadHub(options?: Record<string, unknown>): {
  broadcast(event: string, data?: unknown): void;
  close(): void;
  [key: string]: unknown;
};
export function createWebspressoClient(options?: { baseUrl?: string; fetch?: typeof fetch; headers?: Record<string, string> }): any;
export class WebspressoClientError extends Error {
  status?: number;
  body?: unknown;
}
export function buildSwaggerUiHtml(options?: { specUrl?: string; title?: string; [key: string]: unknown }): string;
export function buildScalarUiHtml(options?: { specUrl?: string; title?: string; [key: string]: unknown }): string;

/** Plugin helpers re-exported from webspresso/plugins */
export function createBasicAuthMiddleware(options?: BasicAuthPluginOptions): import('express').RequestHandler;
export function polarPlugin(options?: Record<string, unknown>): WebspressoPlugin;
export class WebhookDispatcher {
  constructor(options?: Record<string, unknown>);
  dispatch(event: string, payload?: unknown, options?: Record<string, unknown>): Promise<unknown>;
  [key: string]: any;
}

/** Namespaced module objects (each also exposes the typed top-level exports above) */
export declare const context: Record<string, any>;
export declare const appContext: Record<string, any>;
export declare const requestContext: Record<string, any>;
export declare const requestContextStorage: import('async_hooks').AsyncLocalStorage<any>;
export declare const services: {
  ServiceRegistry: typeof ServiceRegistry;
  createServiceRegistry: typeof createServiceRegistry;
  defineService: typeof defineService;
  [key: string]: any;
};
export declare const errors: {
  WebspressoError: typeof WebspressoError;
  HttpError: typeof HttpError;
  normalizeError: typeof normalizeError;
  [key: string]: any;
};
export declare const orm: {
  createDatabase: typeof createDatabase;
  createRepository: typeof createRepository;
  [key: string]: any;
};
export declare const studio: Record<string, any>;
export declare const auth: {
  createAuth: typeof createAuth;
  quickAuth: typeof quickAuth;
  [key: string]: any;
};
export declare const validation: {
  z: typeof z;
  [key: string]: any;
};
export declare const queue: {
  Job: typeof Job;
  QueueManager: typeof QueueManager;
  createQueueManager: typeof createQueueManager;
  [key: string]: any;
};
export declare const dev: Record<string, any>;
export declare const typegen: Record<string, any>;
export declare const webhooks: typeof webhooksPlugin & Record<string, any>;
export declare const mail: {
  Mailer: typeof Mailer;
  createMailer: typeof createMailer;
  [key: string]: any;
};
export declare const logger: {
  CloudLogger: typeof CloudLogger;
  createLogger: typeof createLogger;
  [key: string]: any;
};
export declare const flags: {
  FeatureFlagManager: typeof FeatureFlagManager;
  createFeatureFlagManager: typeof createFeatureFlagManager;
  [key: string]: any;
};

/* ============================================================================
 * Datastar Client Behavior Layer & SSR Fragments (core/client)
 * ========================================================================= */

export type ClientConcurrencyPolicy = 'latest' | 'drop' | 'queue' | 'parallel';
export type ClientRequestErrorKind = 'http' | 'network' | 'validation' | 'canceled' | 'timeout';

export class ClientRequestError<TData = unknown> extends Error {
  readonly kind: ClientRequestErrorKind;
  readonly status: number | null;
  readonly code: string;
  readonly data: TData | null;
  readonly fieldErrors: Record<string, string>;
  readonly fieldErrorList: Record<string, string[]>;
  readonly issues: Array<{ path: string; message: string; code?: string }>;
  readonly formError: string | null;
  readonly method: string;
  readonly url: string;
  readonly key: string;
  readonly isCanceled: boolean;
  readonly isValidation: boolean;
  readonly isNetwork: boolean;
  readonly isHttp: boolean;
  readonly isTimedOut: boolean;
  readonly retryable: boolean;
  readonly details: unknown;
  readonly isDropped: boolean;
  readonly isSuperseded: boolean;
  readonly dispatched: boolean;
  readonly outcomeUnknown: boolean;
  readonly outcome: 'unknown' | 'failed' | 'not_sent';
  readonly cause?: unknown;
  constructor(options: {
    message: string;
    kind: ClientRequestErrorKind;
    status?: number;
    code?: string;
    data?: TData | null;
    fieldErrors?: Record<string, string>;
    formError?: string;
    method?: string;
    url?: string;
    key?: string;
    cause?: unknown;
    isTimedOut?: boolean;
    isDropped?: boolean;
    isSuperseded?: boolean;
    dispatched?: boolean;
    outcomeUnknown?: boolean;
    outcome?: 'unknown' | 'failed' | 'not_sent';
  });
}

export interface ClientRetryOptions {
  count?: number;
  delay?: number;
  maxDelay?: number;
  backoff?: 'exponential' | 'linear';
  statusCodes?: number[];
  onRetry?: (err: Error | ClientRequestError, attempt: number, delay: number) => void;
}

export interface ClientRequestCallOptions<
  TQuery = Record<string, unknown>,
  TParams = Record<string, string | number>
> {
  query?: TQuery;
  params?: TParams;
  headers?: Record<string, string>;
  idempotencyKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  key?: string;
  concurrency?: ClientConcurrencyPolicy;
  policy?: ClientConcurrencyPolicy;
  formData?: boolean;
  skipInvalidation?: boolean;
  timeout?: number;
  retry?: boolean | number | ClientRetryOptions;
  retryMutations?: boolean;
  onUploadProgress?: (progress: {
    loaded: number;
    total: number;
    percent: number | null;
    lengthComputable: boolean;
  }) => void;
}

export interface AppApiRouteMap {
  GET: Record<string, { input: any; response: any }>;
  POST: Record<string, { input: any; response: any }>;
  PUT: Record<string, { input: any; response: any }>;
  PATCH: Record<string, { input: any; response: any }>;
  DELETE: Record<string, { input: any; response: any }>;
}

export type ClientRefetchPolicy = boolean | 'always';
export type ClientRequestStatus = 'idle' | 'pending' | 'success' | 'failure';

export interface ClientTaskStateSyncOptions<TState extends Record<string, any> = Record<string, any>> {
  statusKey?: keyof TState | string;
  stateKey?: keyof TState | string;
  pendingKey?: keyof TState | string;
  dataKey?: keyof TState | string;
  errorKey?: keyof TState | string;
}

export interface ClientTask<TData = any, TArgs extends unknown[] = any[]> {
  readonly pending: boolean;
  readonly loading: boolean;
  readonly refreshing: boolean;
  readonly signal: AbortSignal | null;
  readonly status: ClientRequestStatus;
  readonly data: TData | null;
  readonly error: ClientRequestError | Error | null;
  readonly errorMessage: string;
  readonly stale: boolean;
  readonly lastUpdatedAt: number;
  readonly lastArgs: TArgs;
  isStale(): boolean;
  run(...args: TArgs): Promise<TData | undefined>;
  cancel(): void;
  reset(): void;
  dispose(): void;
}

export interface ClientTaskOptions {
  concurrency?: ClientConcurrencyPolicy;
  policy?: ClientConcurrencyPolicy;
  key?: string;
  mutation?: boolean;
  kind?: 'query' | 'mutation';
  staleTime?: number | string;
  refetchOnMount?: ClientRefetchPolicy;
  refetchOnVisit?: ClientRefetchPolicy;
  refetchOnWindowFocus?: ClientRefetchPolicy;
  refetchOnFocus?: ClientRefetchPolicy;
  refetchOnReconnect?: ClientRefetchPolicy;
  refetchInterval?: number | string | false;
  refetchIntervalInBackground?: boolean;
  stateKey?: string;
  pendingKey?: string;
  dataKey?: string;
  errorKey?: string;
  syncState?: string | ClientTaskStateSyncOptions;
}

export interface ClientFormFillOptions {
  baseline?: boolean;
}

export interface ClientApiClient {
  get<
    P extends string,
    TResponse = P extends keyof AppApiRouteMap['GET'] ? AppApiRouteMap['GET'][P]['response'] : unknown,
    TQuery = P extends keyof AppApiRouteMap['GET'] ? AppApiRouteMap['GET'][P]['input']['query'] : Record<string, unknown>,
    TParams = P extends keyof AppApiRouteMap['GET'] ? AppApiRouteMap['GET'][P]['input']['params'] : Record<string, string | number>
  >(
    url: P,
    options?: ClientRequestCallOptions<TQuery, TParams>
  ): Promise<TResponse>;

  post<
    P extends string,
    TResponse = P extends keyof AppApiRouteMap['POST'] ? AppApiRouteMap['POST'][P]['response'] : unknown,
    TBody = P extends keyof AppApiRouteMap['POST'] ? AppApiRouteMap['POST'][P]['input']['body'] : unknown,
    TQuery = P extends keyof AppApiRouteMap['POST'] ? AppApiRouteMap['POST'][P]['input']['query'] : Record<string, unknown>,
    TParams = P extends keyof AppApiRouteMap['POST'] ? AppApiRouteMap['POST'][P]['input']['params'] : Record<string, string | number>
  >(
    url: P,
    body?: TBody,
    options?: ClientRequestCallOptions<TQuery, TParams>
  ): Promise<TResponse>;

  put<
    P extends string,
    TResponse = P extends keyof AppApiRouteMap['PUT'] ? AppApiRouteMap['PUT'][P]['response'] : unknown,
    TBody = P extends keyof AppApiRouteMap['PUT'] ? AppApiRouteMap['PUT'][P]['input']['body'] : unknown,
    TQuery = P extends keyof AppApiRouteMap['PUT'] ? AppApiRouteMap['PUT'][P]['input']['query'] : Record<string, unknown>,
    TParams = P extends keyof AppApiRouteMap['PUT'] ? AppApiRouteMap['PUT'][P]['input']['params'] : Record<string, string | number>
  >(
    url: P,
    body?: TBody,
    options?: ClientRequestCallOptions<TQuery, TParams>
  ): Promise<TResponse>;

  patch<
    P extends string,
    TResponse = P extends keyof AppApiRouteMap['PATCH'] ? AppApiRouteMap['PATCH'][P]['response'] : unknown,
    TBody = P extends keyof AppApiRouteMap['PATCH'] ? AppApiRouteMap['PATCH'][P]['input']['body'] : unknown,
    TQuery = P extends keyof AppApiRouteMap['PATCH'] ? AppApiRouteMap['PATCH'][P]['input']['query'] : Record<string, unknown>,
    TParams = P extends keyof AppApiRouteMap['PATCH'] ? AppApiRouteMap['PATCH'][P]['input']['params'] : Record<string, string | number>
  >(
    url: P,
    body?: TBody,
    options?: ClientRequestCallOptions<TQuery, TParams>
  ): Promise<TResponse>;

  delete<
    P extends string,
    TResponse = P extends keyof AppApiRouteMap['DELETE'] ? AppApiRouteMap['DELETE'][P]['response'] : unknown,
    TBody = P extends keyof AppApiRouteMap['DELETE'] ? AppApiRouteMap['DELETE'][P]['input']['body'] : unknown,
    TQuery = P extends keyof AppApiRouteMap['DELETE'] ? AppApiRouteMap['DELETE'][P]['input']['query'] : Record<string, unknown>,
    TParams = P extends keyof AppApiRouteMap['DELETE'] ? AppApiRouteMap['DELETE'][P]['input']['params'] : Record<string, string | number>
  >(
    url: P,
    body?: TBody,
    options?: ClientRequestCallOptions<TQuery, TParams>
  ): Promise<TResponse>;

  raw(url: string, options?: RequestInit & ClientRequestCallOptions): Promise<Response>;
  stream(url: string, options?: ClientRequestCallOptions): Promise<ReadableStream<Uint8Array> | Response>;
  abortKey(key: string): void;
  abortAll(): void;
}

export interface StorageAdapter {
  readonly type: 'local' | 'session' | 'memory';
  readonly prefix: string;
  get<T = any>(key: string, defaultValue?: T): T;
  set(key: string, value: any): boolean;
  remove(key: string): boolean;
  has(key: string): boolean;
  keys(): string[];
  clear(): boolean;
  scoped(subPrefix: string): StorageAdapter;
}

export interface ClientStorage {
  readonly local: StorageAdapter;
  readonly session: StorageAdapter;
  readonly memory: StorageAdapter;
  readonly prefix: string;
  scoped(subPrefix: string): ClientStorage;
}

export interface ControllerPersistConfig<TState extends Record<string, any> = Record<string, any>> {
  keys?: (keyof TState & string)[];
  storage?: 'local' | 'session' | 'memory';
  key?: string;
  debounce?: number;
}

export interface AppClientServices {}

export interface ClientServiceMountHostOptions {
  key?: string;
  name?: string;
  target?: HTMLElement | null;
  selector?: string;
  container?: HTMLElement | null;
  root?: Document | HTMLElement | null;
  tagName?: string;
  id?: string;
  className?: string;
  attributes?: Record<string, string | number | boolean | null | undefined>;
  createOnly?: boolean;
  clearOnUnmount?: boolean;
}

export interface ClientServiceHostHandle {
  readonly key: string;
  readonly el: ControllerElement;
  readonly created: boolean;
  readonly mounted: boolean;
  clear(): void;
  onUnmount(cleanupFn: (el: ControllerElement) => void): () => void;
  unmount(): void;
  destroy(): void;
}

export interface ClientServiceHostHelper {
  mount(keyOrOptions?: string | ClientServiceMountHostOptions, options?: ClientServiceMountHostOptions): ClientServiceHostHandle;
  get(key?: string): ClientServiceHostHandle | null;
  has(key?: string): boolean;
  unmount(key?: string): boolean;
}

export interface ClientServiceContext<TServices = AppClientServices> {
  readonly name: string;
  readonly api: ClientApiClient;
  readonly storage: ClientStorage & { readonly global: ClientStorage; readonly root: ClientStorage };
  readonly signal: AbortSignal;
  readonly root: Document | HTMLElement | null;
  readonly runtime: ClientRuntime<TServices> | null;
  readonly t: ClientTranslator | null;
  readonly locale: string;
  readonly services: ClientServicesRegistry<TServices>;
  readonly host: ClientServiceHostHelper;
  mountHost(keyOrOptions?: string | ClientServiceMountHostOptions, options?: ClientServiceMountHostOptions): ClientServiceHostHandle;
  onCleanup(cleanupFn: () => void): () => void;
  onDispose(cleanupFn: () => void): () => void;
  isDisposed(): boolean;
}

export interface ClientServiceDefinition<TService = any> {
  readonly __isWebspressoClientService: true;
  readonly __serviceType?: TService;
  readonly name: string | null;
  readonly load: ((ctx: ClientServiceContext) => Promise<any> | any) | null;
  readonly create: ((ctx: ClientServiceContext, loaded?: any) => Promise<TService> | TService) | null;
  readonly dispose: ((instance: TService, ctx: ClientServiceContext) => void | Promise<void>) | null;
}

export type InferClientServiceExport<T> =
  T extends ClientServiceDefinition<infer S>
    ? S
    : T extends (...args: any[]) => infer R
      ? Awaited<R> extends ClientServiceDefinition<infer S>
        ? S
        : Awaited<R>
      : T extends { createService: (...args: any[]) => infer R }
        ? Awaited<R>
        : T extends { setup: (...args: any[]) => infer R }
          ? Awaited<R>
          : T extends { create: (...args: any[]) => infer R }
            ? Awaited<R>
            : T;

export type InferClientService<T> =
  T extends ClientServiceDefinition<infer S>
    ? S
    : T extends { default: infer D }
      ? InferClientServiceExport<D>
      : InferClientServiceExport<T>;

export type InferClientServicesMap<TMap> = {
  [K in keyof TMap]: InferClientService<TMap[K]>;
};

export type ResolvedClientServicesMap<TServices = AppClientServices> =
  [keyof TServices] extends [never]
    ? AppClientServices
    : InferClientServicesMap<TServices>;

export type ClientServiceKey<TServices = AppClientServices> =
  [keyof ResolvedClientServicesMap<TServices>] extends [never]
    ? string
    : keyof ResolvedClientServicesMap<TServices> & string;

export interface ClientServicesRegistry<TServices = AppClientServices> {
  get<K extends ClientServiceKey<TServices>>(
    name: K
  ): Promise<
    K extends keyof ResolvedClientServicesMap<TServices>
      ? ResolvedClientServicesMap<TServices>[K]
      : any
  >;
  has(name: string): boolean;
  isInitialized(name: string): boolean;
  peek<K extends ClientServiceKey<TServices>>(
    name: K
  ): K extends keyof ResolvedClientServicesMap<TServices>
    ? ResolvedClientServicesMap<TServices>[K] | undefined
    : any;
  register<TDef>(name: string, definition: TDef): ClientServiceDefinition<InferClientService<TDef>>;
  registerAll(services: Record<string, unknown>): void;
  dispose(): void;
  destroy(): void;
  readonly isDisposed: boolean;
}

export function defineClientService<TLoaded, TService>(definition: {
  name?: string;
  load: (ctx: ClientServiceContext) => Promise<TLoaded> | TLoaded;
  create: (ctx: ClientServiceContext, loaded: TLoaded) => Promise<TService> | TService;
  dispose?: (instance: TService, ctx: ClientServiceContext) => void | Promise<void>;
}): ClientServiceDefinition<TService>;

export function defineClientService<TLoaded>(definition: {
  name?: string;
  load: (ctx: ClientServiceContext) => Promise<TLoaded> | TLoaded;
  dispose?: (instance: InferClientService<TLoaded>, ctx: ClientServiceContext) => void | Promise<void>;
}): ClientServiceDefinition<InferClientService<TLoaded>>;

export function defineClientService<TService>(definition: {
  name?: string;
  create: (ctx: ClientServiceContext) => Promise<TService> | TService;
  dispose?: (instance: TService, ctx: ClientServiceContext) => void | Promise<void>;
}): ClientServiceDefinition<TService>;

export function defineClientService<TService>(definition: {
  name?: string;
  setup: (ctx: ClientServiceContext) => Promise<TService> | TService;
  dispose?: (instance: TService, ctx: ClientServiceContext) => void | Promise<void>;
}): ClientServiceDefinition<TService>;

export function defineClientService<TService>(
  factory: (ctx: ClientServiceContext) => Promise<TService> | TService
): ClientServiceDefinition<Awaited<TService>>;

export function createClientServiceRegistry<TServices extends Record<string, any> = AppClientServices>(options?: {
  root?: Document | HTMLElement | null;
  api?: ClientApiClient;
  storage?: ClientStorage;
  debug?: Record<string, any>;
  services?: TServices;
}): ClientServicesRegistry<TServices>;

export function createClientHostManager(options?: {
  root?: Document | HTMLElement | null;
  debug?: Record<string, any>;
}): ClientServiceHostHelper & { dispose(): void; readonly isDisposed: boolean };

export interface ClientFormSubmitResult<TData = any> {
  ok: boolean;
  submitted?: boolean;
  data?: TData;
  refreshOk?: boolean;
  refreshError?: Error | null;
  hookError?: Error | null;
  error?: ClientRequestError | Error;
  aborted?: boolean;
  outcomeUnknown?: boolean;
  outcome?: 'unknown' | 'failed' | 'not_sent';
}

export interface ClientFormHookMeta<
  TValues extends Record<string, any> = Record<string, any>,
  TResponse = any,
  TServices = AppClientServices
> {
  values: TValues;
  form: ClientFormHandle<TValues, TResponse, TServices>;
  services: ClientServicesRegistry<TServices>;
  refreshOk?: boolean;
  refreshError?: Error | null;
}

export interface ClientFormHandle<
  TValues extends Record<string, any> = Record<string, any>,
  TResponse = any,
  TServices = AppClientServices
> {
  readonly name: string;
  readonly el: HTMLFormElement | null;
  readonly services: ClientServicesRegistry<TServices>;
  readonly pending: boolean;
  readonly dirty: boolean;
  readonly touched: boolean;
  readonly touchedFields: string[];
  readonly submitted: boolean;
  readonly inputRevision: number;
  readonly draftKey: string;
  readonly baseline: TValues;
  readonly errors: Record<string, string>;
  readonly formError: string | null;
  readonly lastError: ClientRequestError | Error | null;
  readonly fieldErrors: Partial<Record<keyof TValues & string, string>> & Record<string, string>;
  disabled: boolean;
  isTouched(fieldName?: keyof TValues & string | string): boolean;
  touch(fieldName?: keyof TValues & string | string): this;
  untouch(fieldName?: keyof TValues & string | string): this;
  validateField(
    fieldName: (keyof TValues & string) | string,
    options?: { url?: string; method?: string; contextFields?: string[] | '*' }
  ): Promise<{
    ok: boolean;
    valid?: boolean;
    stale?: boolean;
    canceled?: boolean;
    networkError?: boolean;
    errors?: Record<string, string>;
    error?: Error;
  }>;
  readonly uploads: Array<{
    field: string;
    name: string;
    size: number;
    status: 'uploading' | 'done' | 'error' | 'canceled';
    loaded: number;
    total: number;
    percent: number | null;
    error: string | null;
  }>;
  cancelUpload(): boolean;
  createPreviewUrl(file: File | Blob, fieldName?: string): string | null;
  revokePreviewUrls(fieldName?: string): void;
  values(): TValues;
  read(submitter?: HTMLElement | null): TValues;
  fill(values: Partial<TValues> & Record<string, unknown>, options?: ClientFormFillOptions): this;
  setAction(url: string): this;
  setRouteParams(params: Record<string, string | number>): this;
  setDisabled(disabled: boolean): this;
  reset(): void;
  clear(): void;
  setErrors(fieldErrors?: Partial<Record<keyof TValues & string, string>>, formError?: string): void;
  clearErrors(): void;
  saveDraft(): boolean;
  restoreDraft(): boolean;
  clearDraft(): boolean;
  setDraftKey(nextKey: string, options?: { restore?: boolean }): this;
  readonly hasDraft: boolean;
  submit(submitter?: HTMLElement | null | Record<string, unknown>): Promise<ClientFormSubmitResult<TResponse>>;
  beforeSubmit(
    callback: (values: TValues, meta: { form: ClientFormHandle<TValues, TResponse, TServices>; submitter?: HTMLElement | null; action: string; method: string }) => boolean | Promise<boolean>
  ): () => void;
  onSuccess(
    callback: (data: TResponse, meta: ClientFormHookMeta<TValues, TResponse, TServices>) => void | Promise<void>
  ): () => void;
  onError(
    callback: (
      error: ClientRequestError | Error,
      meta: ClientFormHookMeta<TValues, TResponse, TServices>
    ) => void | Promise<void>
  ): () => void;
  destroy(): void;
}

export interface ControllerFormsRegistry<TServices = AppClientServices> {
  <TValues extends Record<string, any> = Record<string, any>, TResponse = any>(
    formNameOrElement: string | HTMLFormElement,
    options?: {
      resetOnSuccess?: boolean;
      clearOnSuccess?: boolean;
      redirectOnSuccess?: string | ((data: TResponse) => string | void);
      onSuccess?: (data: TResponse, meta: ClientFormHookMeta<TValues, TResponse, TServices>) => void | Promise<void>;
    }
  ): ClientFormHandle<TValues, TResponse, TServices>;
  get<TValues extends Record<string, any> = Record<string, any>, TResponse = any>(
    formNameOrElement: string | HTMLFormElement,
    options?: {
      resetOnSuccess?: boolean;
      clearOnSuccess?: boolean;
      redirectOnSuccess?: string | ((data: TResponse) => string | void);
      onSuccess?: (data: TResponse, meta: ClientFormHookMeta<TValues, TResponse, TServices>) => void | Promise<void>;
    }
  ): ClientFormHandle<TValues, TResponse, TServices>;
  all(): ClientFormHandle<any, any, TServices>[];
}

export interface FragmentRefreshResult {
  ok: boolean;
  partial?: boolean;
  refreshed: string[];
  errors?: Error[];
  skipped?: boolean;
  canceled?: boolean;
  superseded?: boolean;
  error?: Error | null;
  timings?: {
    loadMs: number;
    renderMs: number;
  };
}

export interface FragmentRefreshOptions {
  replaceInput?: boolean;
  timeout?: number;
  throwOnError?: boolean;
  mode?: 'replace' | 'append' | 'prepend';
  limit?: number;
  target?: string;
  removeKeys?: string[];
  onBeforePatch?: (el: Element, inst: any) => void;
  onAfterPatch?: (el: Element, inst: any) => void;
  onSuccess?: (result: FragmentRefreshResult) => void | Promise<void>;
  onFailure?: (error: Error) => void | Promise<void>;
  onError?: (error: Error) => void | Promise<void>;
  onSettled?: (result: FragmentRefreshResult | null, error: Error | null) => void | Promise<void>;
  onComplete?: (result: FragmentRefreshResult | null, error: Error | null) => void | Promise<void>;
}

export interface ControllerFragmentHandle<TInput extends Record<string, any> = Record<string, any>> {
  readonly input: TInput;
  readonly inputs: Record<string, TInput>;
  refresh(
    nextInput?: Partial<TInput> & Record<string, unknown>,
    options?: FragmentRefreshOptions
  ): Promise<FragmentRefreshResult>;
}

export interface ControllerErrorMeta {
  action?: string;
  task?: string;
  event?: Event;
  actionEl?: HTMLElement | null;
  phase?: 'action' | 'task' | 'connect' | 'disconnect' | 'beforePatch' | 'afterPatch';
  [key: string]: unknown;
}

export interface FragmentPatchHookMeta {
  fragmentId?: string | null;
  fragmentName?: string | null;
  isFragmentRoot?: boolean;
  isDescendant?: boolean;
}

export type WatchSource<T = any> =
  | (() => T)
  | string
  | [WatchSource<any>, ...WatchSource<any>[]]
  | Record<string, any>;

export type WatchCleanupCallback = (cleanupFn: () => void) => void;

export type WatchCallback<T = any> = (
  newValue: T,
  oldValue: T | undefined,
  onCleanup: (cleanupFn: () => void) => void
) => void;

export interface WatchOptions {
  immediate?: boolean;
  deep?: boolean;
  once?: boolean;
}

export interface WatchDescriptor<T = any> extends WatchOptions {
  handler: WatchCallback<T>;
}

export type ControllerErrorHandler<
  TState extends Record<string, any> = Record<string, any>,
  TTasks extends Record<string, ClientTask> = Record<string, ClientTask>,
  TServices = AppClientServices
> = (
  err: Error | ClientRequestError,
  ctx: ControllerContext<TState, TTasks, TServices>,
  meta?: ControllerErrorMeta
) => void | boolean;

export interface ClientLogger {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
  log(message: string, data?: unknown): void;
}

export interface ControllerContext<
  TState extends Record<string, any> = Record<string, any>,
  TTasks extends Record<string, ClientTask> = Record<string, ClientTask>,
  TServices = AppClientServices
> {
  readonly el: HTMLElement;
  /** Mutable per-instance bag for imperative helpers and non-reactive caches (since `ctx` itself is frozen). */
  readonly locals: Record<string, any>;
  /** Dev-only structured logger mirrored to console & Webspresso DevTools (tree-shaken no-op in production). */
  readonly log: ClientLogger;
  /** Deep-frozen active route metadata (`path`, `pattern`, `params`, `query`). */
  readonly route: {
    readonly path: string;
    readonly pattern: string;
    readonly params: Record<string, string>;
    readonly query: Record<string, string>;
  };
  /** Deep-frozen public context provided via `fsy.clientContext()`, `bootClient({ context })`, or `runtime.provide()`. */
  readonly context: Readonly<Record<string, any>>;
  /** Safely read a dot-path value from the injected client context. */
  inject<T = any>(key: string, fallback?: T): T;
  /** Reactive client translator hydrated via `fsy.clientI18n()` / `definePage({ clientI18n })`. */
  readonly t: ClientTranslator | null;
  /** Active reactive BCP-47 locale (re-triggers `computed`/`effect`/`watch` on `runtime.setLocale()`). */
  readonly locale: string;
  readonly instanceId: string;
  readonly name: string;
  readonly state: TState;
  readonly api: ClientApiClient;
  readonly services: ClientServicesRegistry<TServices>;
  readonly forms: ControllerFormsRegistry<TServices>;
  readonly tasks: TTasks;
  readonly signal: AbortSignal;
  readonly isConnected: () => boolean;
  readonly isDisposed: () => boolean;
  readonly isBusy: boolean;
  isActionBusy(actionName: string): boolean;
  readonly lastError: Error | null;
  clearError(): void;
  readonly storage: ClientStorage & { readonly global: ClientStorage; readonly root: ClientStorage };
  readonly persistenceConflicts: Array<Record<string, unknown>>;
  clearPersistedState(): void;
  retryFailedFragments(): Promise<FragmentRefreshResult>;
  onError(listener: (err: Error, meta?: ControllerErrorMeta) => void): () => void;
  task<TData = any, TArgs extends unknown[] = any[]>(
    runFn: (...args: TArgs) => Promise<TData>,
    options?: ClientTaskOptions
  ): ClientTask<TData, TArgs>;
  request<TData = any>(
    stateKeyOrOptions: keyof TState | string | (ClientTaskStateSyncOptions<TState> & { rethrow?: boolean }),
    fn: (opts: { signal?: AbortSignal }) => Promise<TData>
  ): Promise<TData | undefined>;
  param(name: string, actionEl?: ControllerElement | HTMLElement): string | null;
  target<T extends ControllerElement = ControllerElement>(targetName: string): T | null;
  targets<T extends ControllerElement = ControllerElement>(targetName: string): T[];
  on(
    targetOrEvent: EventTarget | string,
    eventOrHandler: string | ((event: Event) => void),
    maybeHandlerOrOptions?: ((event: Event) => void) | AddEventListenerOptions,
    maybeOptions?: AddEventListenerOptions
  ): () => void;
  emit<TDetail = unknown>(eventName: string, detail?: TDetail, options?: CustomEventInit<TDetail>): boolean;
  /** Broadcast a message to all other open browser tabs on the same origin. */
  broadcast<TPayload = unknown>(topic: string, payload?: TPayload): boolean;
  /** Subscribe to cross-tab broadcasts from other tabs (auto-unsubscribed on disconnect). */
  onBroadcast<TPayload = unknown>(
    topic: string,
    handler: (payload: TPayload, msg: { kind: string; topic: string; senderId: string }) => void
  ): () => void;
  effect(fn: () => void | (() => void)): () => void;
  watch<T = any>(
    source: WatchSource<T>,
    callback: WatchCallback<T>,
    options?: WatchOptions
  ): () => void;
  interval(fn: () => void, ms: number): () => void;
  timeout(fn: () => void, ms: number): () => void;
  invalidate(tags: string | string[]): Promise<{ ok?: boolean; refreshed: string[]; errors?: Error[]; skipped?: boolean }>;
  refresh<TInput extends Record<string, any> = Record<string, any>>(
    idOrName: string,
    nextInput?: Partial<TInput> & Record<string, unknown>,
    options?: FragmentRefreshOptions
  ): Promise<FragmentRefreshResult>;
  fragment<TInput extends Record<string, any> = Record<string, any>>(
    idOrName: string
  ): ControllerFragmentHandle<TInput>;
}

export type ControllerComputedGetter<
  TState extends Record<string, any> = Record<string, any>,
  TResult = any,
  TTasks extends Record<string, ClientTask> = Record<string, ClientTask>
> = (ctx: { state: Readonly<TState>; el: HTMLElement; tasks: TTasks }) => TResult;

export interface ClientTaskGetShorthand<
  P extends string = string,
  TState extends Record<string, any> = Record<string, any>,
  TServices = AppClientServices,
  TQuery = P extends keyof AppApiRouteMap['GET'] ? AppApiRouteMap['GET'][P]['input']['query'] : Record<string, unknown>,
  TParams = P extends keyof AppApiRouteMap['GET'] ? AppApiRouteMap['GET'][P]['input']['params'] : Record<string, string | number>
> extends ClientTaskOptions {
  get: P | ((ctx: ControllerContext<TState, Record<string, ClientTask>, TServices>, ...args: any[]) => string);
  query?: TQuery | ((ctx: ControllerContext<TState, Record<string, ClientTask>, TServices>, ...args: any[]) => TQuery);
  params?: TParams | ((ctx: ControllerContext<TState, Record<string, ClientTask>, TServices>, ...args: any[]) => TParams);
  headers?: Record<string, string>;
  timeout?: number;
  retry?: number | ClientRetryOptions;
  raw?: boolean;
  credentials?: RequestCredentials;
}

export type ControllerTaskFactory<
  TState extends Record<string, any> = Record<string, any>,
  TData = any,
  TServices = AppClientServices
> =
  | ((
      ctx: ControllerContext<TState, Record<string, ClientTask>, TServices>
    ) =>
      | ClientTask<TData>
      | ({ run: (...args: any[]) => Promise<TData> } & ClientTaskOptions)
      | ((...args: any[]) => Promise<TData>))
  | ({ run: (...args: any[]) => Promise<TData> } & ClientTaskOptions)
  | (ClientTaskOptions & {
      get: string | ((ctx: ControllerContext<TState, Record<string, ClientTask>, TServices>, ...args: any[]) => string);
      query?:
        | Record<string, unknown>
        | ((ctx: ControllerContext<TState, Record<string, ClientTask>, TServices>, ...args: any[]) => Record<string, unknown>);
      params?:
        | Record<string, string | number>
        | ((ctx: ControllerContext<TState, Record<string, ClientTask>, TServices>, ...args: any[]) => Record<string, string | number>);
      headers?: Record<string, string>;
      timeout?: number;
      retry?: number | ClientRetryOptions;
      raw?: boolean;
      credentials?: RequestCredentials;
    });

export type InferControllerTask<T> =
  T extends { get: infer P extends string }
    ? ClientTask<P extends keyof AppApiRouteMap['GET'] ? AppApiRouteMap['GET'][P]['response'] : unknown>
    : T extends { get: (...args: any[]) => string }
      ? ClientTask<unknown>
      : T extends (...args: any[]) => infer R
        ? R extends ClientTask<infer D, infer A>
          ? ClientTask<D, A>
          : R extends { run: (...args: infer A) => Promise<infer D> }
            ? ClientTask<D, A>
            : R extends (...args: infer A) => Promise<infer D>
              ? ClientTask<D, A>
              : ClientTask
        : T extends { run: (...args: infer A) => Promise<infer D> }
          ? ClientTask<D, A>
          : ClientTask;

export type ResolvedControllerTasks<TTasks extends Record<string, any>> = {
  [K in keyof TTasks]: InferControllerTask<TTasks[K]>;
};

export interface ControllerElement extends HTMLElement {
  data(): Record<string, unknown>;
  data<T = any>(key: string): T;
  data(key: string, value: unknown): this;
  data(entries: Record<string, unknown>): this;
}

export type ControllerActionHandler<
  TState extends Record<string, any> = Record<string, any>,
  TTasks extends Record<string, ClientTask> = Record<string, ClientTask>,
  TServices = AppClientServices
> = (
  ctx: ControllerContext<TState, TTasks, TServices>,
  event: Event,
  actionEl: ControllerElement
) => unknown | Promise<unknown>;

export interface ControllerDefinition<
  TState extends Record<string, any> = Record<string, any>,
  TComputed extends Record<
    string,
    ControllerComputedGetter<
      TState,
      any,
      ResolvedControllerTasks<[TTasks][TTasks extends any ? 0 : never]>
    >
  > = Record<string, ControllerComputedGetter<TState>>,
  TTasks extends Record<string, ControllerTaskFactory<[TState][TState extends any ? 0 : never], any, [TServices][TServices extends any ? 0 : never]>> = Record<string, ControllerTaskFactory<TState, any, any>>,
  TServices = AppClientServices
> {
  name?: string;
  state?: () => TState;
  computed?: TComputed;
  tasks?: TTasks;
  connect?: (
    ctx: ControllerContext<
      [TState][TState extends any ? 0 : never] & { readonly [K in keyof TComputed]: ReturnType<TComputed[K]> },
      ResolvedControllerTasks<TTasks>,
      TServices
    >
  ) => void | (() => void);
  disconnect?: (
    ctx: ControllerContext<
      [TState][TState extends any ? 0 : never] & { readonly [K in keyof TComputed]: ReturnType<TComputed[K]> },
      ResolvedControllerTasks<TTasks>,
      TServices
    >
  ) => void;
  beforePatch?: (
    ctx: ControllerContext<
      [TState][TState extends any ? 0 : never] & { readonly [K in keyof TComputed]: ReturnType<TComputed[K]> },
      ResolvedControllerTasks<TTasks>,
      TServices
    >,
    meta: FragmentPatchHookMeta
  ) => void;
  afterPatch?: (
    ctx: ControllerContext<
      [TState][TState extends any ? 0 : never] & { readonly [K in keyof TComputed]: ReturnType<TComputed[K]> },
      ResolvedControllerTasks<TTasks>,
      TServices
    >,
    meta: FragmentPatchHookMeta
  ) => void | Promise<void>;
  onError?: ControllerErrorHandler<
    [TState][TState extends any ? 0 : never] & { readonly [K in keyof TComputed]: ReturnType<TComputed[K]> },
    ResolvedControllerTasks<TTasks>,
    TServices
  >;
  persist?: ControllerPersistConfig<TState> | (keyof TState & string)[] | 'local' | 'session' | null;
  watch?: Record<string, WatchCallback<any> | WatchDescriptor<any>>;
  actions?: {
    [actionName: string]: ControllerActionHandler<
      [TState][TState extends any ? 0 : never] & { readonly [K in keyof TComputed]: ReturnType<TComputed[K]> },
      ResolvedControllerTasks<TTasks>,
      TServices
    >;
  };
}

export function defineController<
  TState extends Record<string, any> = Record<string, any>,
  TComputed extends Record<
    string,
    ControllerComputedGetter<
      TState,
      any,
      ResolvedControllerTasks<[TTasks][TTasks extends any ? 0 : never]>
    >
  > = Record<string, ControllerComputedGetter<TState>>,
  TTasks extends Record<string, ControllerTaskFactory<[TState][TState extends any ? 0 : never], any, [TServices][TServices extends any ? 0 : never]>> = Record<string, ControllerTaskFactory<TState, any, any>>,
  TServices = AppClientServices
>(
  definition: ControllerDefinition<TState, TComputed, TTasks, TServices>
): ControllerDefinition<TState, TComputed, TTasks, TServices> & { __isWebspressoController: true };

export function watch<T = any>(
  source: WatchSource<T>,
  callback: WatchCallback<T>,
  options?: WatchOptions
): () => void;

export function deriveControllerNameFromPath(filePath: string): string;

export interface FragmentLoaderContext<TInput = Record<string, unknown>> {
  input: TInput;
  instanceId: string;
  fragmentName: string;
  pagePath: string;
  req: import('express').Request;
  res: import('express').Response;
  ctx: PageContext;
  db: DatabaseInstance | null;
  user: any;
  auth: any;
  params: Record<string, string>;
  query: Record<string, unknown>;
  service: PageContext['service'];
  memo<T>(key: string, factory: () => T | Promise<T>): Promise<T>;
}

export interface FragmentDefinition<TInput = Record<string, unknown>, TData = Record<string, unknown>> {
  template: string;
  dependsOn?: string[];
  schema?: ZodTypeAny | Record<string, ZodTypeAny> | ((helpers: { z: typeof z }) => ZodTypeAny | Record<string, ZodTypeAny>);
  auth?: boolean | string | string[] | ((user: any, ctx: PageContext) => boolean | Promise<boolean>);
  middleware?: Array<string | import('express').RequestHandler>;
  staleTime?: number | string;
  refetchOnWindowFocus?: ClientRefetchPolicy;
  refetchOnFocus?: ClientRefetchPolicy;
  refetchOnReconnect?: ClientRefetchPolicy;
  refetchOnMount?: ClientRefetchPolicy;
  refetchOnVisit?: ClientRefetchPolicy;
  refetchInterval?: number | string | false;
  refetchIntervalInBackground?: boolean;
  lazy?: boolean;
  placeholder?: string | ((ctx: { input: TInput; instanceId: string; name: string }) => string);
  placeholderTemplate?: string;
  load?: (context: FragmentLoaderContext<TInput>) => TData | Promise<TData>;
}

export function defineFragment<TInput = Record<string, unknown>, TData = Record<string, unknown>>(
  definition: FragmentDefinition<TInput, TData>
): FragmentDefinition<TInput, TData> & { __isWebspressoFragment: true };

export interface ApiResultEnvelope<TData = unknown> {
  readonly __isWebspressoApiResult: true;
  readonly data: TData;
  readonly invalidate: string[];
  readonly status?: number;
  readonly headers?: Record<string, string>;
}

export function apiResult<TData = unknown>(
  data: TData,
  meta?: {
    invalidate?: string | string[];
    status?: number;
    headers?: Record<string, string>;
  }
): ApiResultEnvelope<TData>;

export function isApiResultEnvelope(value: unknown): value is ApiResultEnvelope;
export function sendApiResult(req: any, res: any, envelope: ApiResultEnvelope): void;
export function createControllerRuntime(options?: Record<string, unknown>): Record<string, any>;

export function createApiClient(options?: Record<string, unknown>): ClientApiClient;
export function createFormHandle(formEl: HTMLFormElement, options?: Record<string, unknown>): ClientFormHandle;
export function parseFormElement(formEl: HTMLFormElement, options?: Record<string, unknown>): {
  data: Record<string, unknown>;
  values: Record<string, unknown>;
  formData: FormData | null;
  isMultipart: boolean;
};
export interface ClientApiCsrfConfig {
  cookie?: string | (() => string | null | undefined);
  header?: string;
  methods?: string[];
}

export interface ClientApiRequestContext {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  credentials?: RequestCredentials;
  options?: ClientRequestCallOptions;
}

export interface ClientApiConfig {
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  timeout?: number;
  csrf?: false | ClientApiCsrfConfig;
  headers?:
    | Record<string, string>
    | ((req: { method: string; url: string; body?: unknown; options?: ClientRequestCallOptions }) =>
        Record<string, string> | Promise<Record<string, string>>);
  beforeRequest?: (req: ClientApiRequestContext) => ClientApiRequestContext | void | Promise<ClientApiRequestContext | void>;
  onError?: (err: ClientRequestError, req: ClientApiRequestContext) => void;
}

export interface ClientRuntimeOptions<TServices extends Record<string, any> = AppClientServices> {
  root?: Document | Element;
  document?: Document | Element;
  fetch?: typeof fetch;
  baseUrl?: string;
  api?: ClientApiConfig;
  fragmentEndpoint?: string;
  datastar?: Record<string, unknown>;
  debug?: boolean | Record<string, unknown>;
  devtools?: boolean;
  devtoolsOptions?: Record<string, unknown>;
  observe?: boolean;
  hmr?: boolean;
  staleTime?: number | string;
  refetchOnWindowFocus?: ClientRefetchPolicy;
  refetchOnFocus?: ClientRefetchPolicy;
  refetchOnReconnect?: ClientRefetchPolicy;
  refetchOnMount?: ClientRefetchPolicy;
  refetchOnVisit?: ClientRefetchPolicy;
  refetchInterval?: number | string | false;
  refetchIntervalInBackground?: boolean;
  lazyLoader?: (name: string, el: Element) => Promise<any>;
  confirm?: (info: { message: string; title: string | null; okText: string | null; cancelText: string | null; element: Element | null }) => boolean | Promise<boolean>;
  realtime?: any;
  realtimeOptions?: { event?: string; mapPayload?: (payload: any) => string | string[]; onError?: (err: unknown) => void };
  controllers?: Record<string, any>;
  services?: TServices;
  i18n?: ClientI18nOptions | ClientI18nStore;
  getLocale?: () => string | null | undefined;
  [key: string]: unknown;
}

export interface ClientRuntime<TServices = AppClientServices> {
  readonly api: ClientApiClient;
  readonly services: ClientServicesRegistry<TServices>;
  readonly fragments: Record<string, any>;
  readonly controllers: Record<string, any>;
  readonly datastar: Record<string, any>;
  readonly adapter: Record<string, any>;
  readonly i18n: ClientI18nStore;
  readonly t: ClientTranslator;
  readonly locale: string;
  setLocale(nextLocale: string, options?: ClientI18nSetLocaleOptions): Promise<{ locale: string; refreshed: boolean }>;
  readonly debug: Record<string, any>;
  register(name: string, definition: any, meta?: Record<string, unknown>): any;
  registerService<TDef>(name: string, definition: TDef): ClientServiceDefinition<InferClientService<TDef>>;
  mount(targetRoot?: Document | Element): Promise<any[]>;
  rescan(targetRoot?: Document | Element): Promise<any[]>;
  unmount(targetRoot?: Document | Element): void;
  destroy(): void;
  dispose(): void;
  connectRealtime(
    client: any,
    options?: { event?: string; mapPayload?: (payload: any) => string | string[]; onError?: (err: unknown) => void }
  ): () => void;
  getControllerInstance(el: Element, name?: string): any;
  getController(el: Element, name?: string): any;
  invalidate(tags: string | string[], meta?: Record<string, unknown>): Promise<any>;
  refresh(idOrName: string, input?: Record<string, unknown>, opts?: FragmentRefreshOptions): Promise<FragmentRefreshResult>;
  mountDevtool(opts?: Record<string, unknown>): ClientDevtoolHandle;
  forms: {
    parse: typeof parseFormElement;
    create<TValues extends Record<string, any> = Record<string, any>, TResponse = any>(
      formEl: HTMLFormElement,
      formOpts?: Record<string, unknown>
    ): ClientFormHandle<TValues, TResponse, TServices>;
  };
  [key: string]: any;
}

export function createFragmentCoordinator(options?: Record<string, unknown>): Record<string, any>;
export function createClientRuntime<TServices extends Record<string, any> = AppClientServices>(
  options?: ClientRuntimeOptions<TServices>
): ClientRuntime<TServices>;
export function bootClient<TServices extends Record<string, any> = AppClientServices>(
  options?: ClientRuntimeOptions<TServices>
): ClientRuntime<TServices>;
export function createLiteClientRuntime<TServices extends Record<string, any> = AppClientServices>(
  options?: ClientRuntimeOptions<TServices>
): Record<string, any> & { readonly services: ClientServicesRegistry<TServices> };
export function bootLiteClient<TServices extends Record<string, any> = AppClientServices>(
  options?: ClientRuntimeOptions<TServices>
): Record<string, any> & { readonly services: ClientServicesRegistry<TServices> };
export function createDatastarAdapter(options?: Record<string, unknown>): Record<string, any>;
export function createClientDebugger(options?: { enabled?: boolean; maxEvents?: number }): Record<string, any>;
export interface ClientDevtoolHandle {
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
  getSnapshot(): Record<string, unknown>;
  getState(controllerName: string): Record<string, unknown> | null;
  refresh(fragmentName: string): Promise<any>;
  highlight(controllerOrFragmentName: string): boolean;
  destroy(): void;
}

export function mountDevtool(
  runtime: any,
  options?: {
    position?: 'bottom-right' | 'bottom-left';
    open?: boolean;
    pollInterval?: number;
    studioUrl?: string;
  }
): ClientDevtoolHandle;

export function createClientStorage(options?: { prefix?: string }): ClientStorage;
export declare const defaultStorage: ClientStorage;

// --- Client i18n Contracts (`webspresso/client/i18n`) ---

/**
 * Module-augmentable interface for strongly-typed client translation keys:
 * ```ts
 * declare module 'webspresso' {
 *   interface AppI18nMessages {
 *     common: { save: string; cancel: string };
 *   }
 * }
 * ```
 */
export interface AppI18nMessages {}

type I18nJoin<K, P> = K extends string ? (P extends string ? `${K}.${P}` : never) : never;
type I18nPrevDepth = [never, 0, 1, 2, 3, 4, 5, 6, 7];

export type I18nDotPaths<T, D extends number = 7> = [D] extends [never]
  ? never
  : T extends Record<string, any>
    ? {
        [K in keyof T & string]: T[K] extends string
          ? K
          : T[K] extends Record<string, any>
            ? K | I18nJoin<K, I18nDotPaths<T[K], I18nPrevDepth[D]>>
            : never;
      }[keyof T & string]
    : never;

export type I18nKey<TMessages = AppI18nMessages> = keyof TMessages extends never
  ? string
  : I18nDotPaths<TMessages> | (string & {});

export interface ClientI18nAllowOptions {
  /** Positive dot-segment namespaces to hydrate (e.g. `['common', 'cart']`). Wildcard `'*'` is rejected. */
  allow?: string[];
  /** Explicit dot-path keys to hydrate (e.g. `['nav.home', 'actions.save']`). */
  keys?: string[];
}

export interface ClientI18nSetLocaleOptions {
  messages?: Record<string, any>;
  merge?: boolean;
  refreshFragments?: boolean;
  updateHtmlLang?: boolean;
  onRefreshFragments?: (nextLocale: string, opts?: ClientI18nSetLocaleOptions) => Promise<any> | any;
}

export interface ClientI18nOptions {
  root?: Document | Element;
  locale?: string;
  defaultLocale?: string;
  messages?: Record<string, any>;
  hydrate?: boolean;
  signals?: { value: (key: string) => any; setValue: (key: string, val: any) => void; upsertIfMissing?: (key: string, val: any) => void };
  onRefreshFragments?: (nextLocale: string, opts?: ClientI18nSetLocaleOptions) => Promise<any> | any;
}

export interface ClientI18nSnapshot {
  locale: string;
  defaultLocale: string;
  namespaces: string[];
  keyCount: number;
}

export interface ClientTranslator<TMessages = AppI18nMessages> {
  (key: I18nKey<TMessages>, params?: Record<string, unknown> | string, defaultValue?: string | null): string;
  plural(key: I18nKey<TMessages>, count: number, params?: Record<string, unknown>): string;
  plural(count: number, forms: Record<string, string>, params?: Record<string, unknown>): string;
  number(value: number | string | null | undefined, options?: Intl.NumberFormatOptions): string;
  formatNumber(value: number | string | null | undefined, options?: Intl.NumberFormatOptions): string;
  currency(amount: number | string | null | undefined, currency?: string, options?: Intl.NumberFormatOptions): string;
  formatCurrency(amount: number | string | null | undefined, currency?: string, options?: Intl.NumberFormatOptions): string;
  date(value: Date | number | string | null | undefined, options?: Intl.DateTimeFormatOptions): string;
  formatDate(value: Date | number | string | null | undefined, options?: Intl.DateTimeFormatOptions): string;
  relativeTime(value: number | string | null | undefined, unit?: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string;
  formatRelativeTime(value: number | string | null | undefined, unit?: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string;
  has(key: I18nKey<TMessages>): boolean;
  exists(key: I18nKey<TMessages>): boolean;
  readonly locale: string;
  readonly defaultLocale: string;
  readonly messages: Readonly<Record<string, any>>;
  readonly translations: Readonly<Record<string, any>>;
}

export interface ClientI18nStore<TMessages = AppI18nMessages> {
  readonly t: ClientTranslator<TMessages>;
  readonly locale: string;
  readonly defaultLocale: string;
  readonly messages: Readonly<Record<string, any>>;
  setLocale(nextLocale: string, options?: ClientI18nSetLocaleOptions): Promise<{ locale: string; refreshed: boolean }>;
  subscribe(listener: (event: { locale: string; defaultLocale: string; messages: Readonly<Record<string, any>> }) => void): () => void;
  getSnapshot(): ClientI18nSnapshot;
  bindSignals(signals: ClientI18nOptions['signals']): void;
}

export declare const CLIENT_I18N_ELEMENT_ID: '__webspresso_i18n__';
export function isValidBcp47Locale(raw: unknown): boolean;
export function readDomI18n(root?: Document | Element | null): { locale?: string; defaultLocale?: string; messages?: Record<string, any> } | null;
export function createClientI18n<TMessages = AppI18nMessages>(options?: ClientI18nOptions): ClientI18nStore<TMessages>;

export declare const client: {
  defineController: typeof defineController;
  deriveControllerNameFromPath: typeof deriveControllerNameFromPath;
  createClientRuntime: typeof createClientRuntime;
  bootClient: typeof bootClient;
  createLiteClientRuntime: typeof createLiteClientRuntime;
  bootLiteClient: typeof bootLiteClient;
  ClientRequestError: typeof ClientRequestError;
  createApiClient: typeof createApiClient;
  createFormHandle: typeof createFormHandle;
  parseFormElement: typeof parseFormElement;
  createFragmentCoordinator: typeof createFragmentCoordinator;
  defineFragment: typeof defineFragment;
  apiResult: typeof apiResult;
  isApiResultEnvelope: typeof isApiResultEnvelope;
  createDatastarAdapter: typeof createDatastarAdapter;
  createClientDebugger: typeof createClientDebugger;
  createClientStorage: typeof createClientStorage;
  defaultStorage: typeof defaultStorage;
  mountDevtool: typeof mountDevtool;
  createClientI18n: typeof createClientI18n;
  readDomI18n: typeof readDomI18n;
  isValidBcp47Locale: typeof isValidBcp47Locale;
  CLIENT_I18N_ELEMENT_ID: typeof CLIENT_I18N_ELEMENT_ID;
  [key: string]: any;
};

// Re-exported ORM factory builder
export declare class FactoryBuilder {
  constructor(model: any, definitionFn?: Function);
  [key: string]: any;
}
