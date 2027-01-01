/**
 * Typecheck smoke: ensures index.d.ts matches public exports and generic inference.
 */
import type { Application } from 'express';
import {
  createApp,
  createCoreApp,
  CoreApp,
  createDatabase,
  defineModel,
  defineService,
  defineApi,
  api,
  zdb,
  restResourcePlugin,
  corsPlugin,
  apiKeyPlugin,
  createApiKeyMiddleware,
  webhooksPlugin,
  getAllModels,
  onTransactionCommit,
  onTransactionRollback,
  renderDevErrorHtml,
  type ZdbField,
  type InferModel,
  type InferModelShape,
  type InferModelCreate,
  type InferModelUpdate,
  type InferServiceInput,
  type InferServiceOutput,
  type InferApiBody,
  type InferApiQuery,
  type InferApiParams,
  type InferApiHeaders,
  type InferApiInput,
  type InferApiOutput,
  type Repository,
  type PaginatedResult,
  type WebspressoApplication,
  defineController,
  defineClientService,
  definePage,
  bootClient,
  createClientRuntime,
  createClientI18n,
  type ClientTranslator,
  type I18nDotPaths,
  type InferClientService,
  type InferClientServicesMap,
} from '../..';
import { z } from 'zod';

const { app }: { app: WebspressoApplication } = createApp({
  pagesDir: 'tests/fixtures/pages',
  viewsDir: 'tests/fixtures/views',
  pageAssets: { enabled: true, stylesheets: true, scripts: true },
  trustProxy: 1,
  plugins: [
    restResourcePlugin({ path: '/api/rest' }),
    corsPlugin({ origin: ['https://example.com'], credentials: true }),
    apiKeyPlugin({ prefix: 'wsp_live_', tableName: 'api_keys' }),
    webhooksPlugin({ endpointsTable: 'webhook_endpoints' }),
  ],
});

const _apiKeyMw = createApiKeyMiddleware({ scopes: ['users:read'] });
void _apiKeyMw;

void app;
void app.serviceRegistry;

const userSchema = zdb.schema({
  id: zdb.id(),
  email: zdb.string({ unique: true }),
  name: z.string().optional(),
  age: z.number().default(18),
});

const UserModel = defineModel({
  name: 'TsSmokeUser',
  table: 'ts_smoke_users',
  schema: userSchema,
  queryLimits: {
    maxLimit: 50,
    defaultLimit: 10,
    maxIncludes: 3,
  },
});

type User = InferModel<typeof UserModel>;
type CreateUser = InferModelCreate<typeof UserModel>;
type UpdateUser = InferModelUpdate<typeof UserModel>;

const db = createDatabase({
  client: 'better-sqlite3',
  connection: { filename: ':memory:' },
  useNullAsDefault: true,
  models: './tests/fixtures/models-empty',
});

// Generic repository type checks
const userRepo: Repository<User> = db.getRepository<User>('TsSmokeUser');

async function testRepositoryInference(): Promise<void> {
  const user: User | null = await userRepo.findById(1);
  if (user) {
    const id: string | number = user.id;
    const email: string = user.email;
    const name: string | undefined = user.name;
    const age: number = user.age;
    void id;
    void email;
    void name;
    void age;
  }

  const newUserData: CreateUser = { email: 'test@example.com', name: 'John' };
  const created: User = await userRepo.create(newUserData);
  void created.email;

  const updateData: UpdateUser = { name: 'Updated John' };
  await userRepo.update(1, updateData);

  const queryResult: User | null = await userRepo.query().where('email', 'test@example.com').first();
  void queryResult;

  const paginated: PaginatedResult<User> = await userRepo.query().paginate(1, 10);
  const total: number = paginated.total;
  const firstItem: User | undefined = paginated.data[0];
  void total;
  void firstItem;
}

// Service inference type checks
const createUserDto = z.object({
  email: z.string().email(),
  name: z.string(),
});

const createUserService = defineService({
  schema: createUserDto,
  auth: (user, ctx) => Boolean(user || ctx.req),
  cache: { ttl: '5m', key: (input) => `user-${(input as { email: string }).email}` },
  timeout: '10s',
  transaction: true,
  handler: async (input: { email: string; name: string }) => {
    return { success: true, userId: 123, email: input.email };
  },
});

type CreateUserInput = InferServiceInput<typeof createUserService>;
type CreateUserOutput = InferServiceOutput<typeof createUserService>;

async function testServiceInference(): Promise<void> {
  const input: CreateUserInput = { email: 'service@example.com', name: 'Service User' };
  const output: CreateUserOutput = await createUserService.handler(input, {});
  const success: boolean = output.success;
  const userId: number = output.userId;
  void success;
  void userId;
}

void testRepositoryInference();
void testServiceInference();
void db.knex;
void getAllModels();

const core: CoreApp = createCoreApp();
void core.services;
void core.service('some.service', { foo: 'bar' });
void app.service('some.service', { foo: 'bar' });
void app.core;

import { createSecretManager, loadSecrets, resolveSecret, SecretManager, createMetricsRegistry, MetricsRegistry } from '../..';
const sm: SecretManager = createSecretManager({ provider: 'memory' });
void sm.get('KEY');
void loadSecrets({ provider: 'auto', secrets: { DB: 'db-key' } });
void resolveSecret('MY_SECRET');

const metricsReg: MetricsRegistry = createMetricsRegistry();
metricsReg.counter('requests_total', 'Requests').inc({ status: 200 }, 1);
metricsReg.gauge('active_conns', 'Connections').set(5);
metricsReg.histogram('req_latency', 'Latency').observe(0.045);
void metricsReg.formatPrometheus();
void metricsReg.formatJson();

const metricsApp = createApp({
  pagesDir: './pages',
  metrics: {
    enabled: true,
    path: '/custom-metrics',
    collectDefault: true,
    traceHeader: true,
  },
});
void metricsApp.app.metrics;

// ==========================================
// defineApi Type Inference Smoke Tests
// ==========================================

// 1. Direct object schema inference
const createNoteApi = defineApi({
  description: 'Create a note with validated body and query',
  schema: {
    body: z.object({
      title: z.string().min(1),
      content: z.string(),
      priority: z.number().default(1),
    }),
    query: z.object({
      notify: z.enum(['true', 'false']).optional(),
    }),
    params: z.object({
      folderId: z.string(),
    }),
  },
  handler: async (req, res, ctx) => {
    // Automatic inference on req.input
    const title: string = req.input.body.title;
    const content: string = req.input.body.content;
    const priority: number = req.input.body.priority;
    const notify: 'true' | 'false' | undefined = req.input.query.notify;
    const folderId: string = req.input.params.folderId;

    // Automatic inference on req.body and req.query
    const bodyTitle: string = req.body.title;
    const queryNotify: 'true' | 'false' | undefined = req.query.notify;

    // Automatic inference on ctx
    const ctxTitle: string = ctx.body.title;
    const ctxFolder: string = ctx.params.folderId;

    void title;
    void content;
    void priority;
    void notify;
    void folderId;
    void bodyTitle;
    void queryNotify;
    void ctxTitle;
    void ctxFolder;

    return {
      success: true,
      noteId: 42,
    };
  },
});

type NoteApiInput = InferApiInput<typeof createNoteApi>;
type NoteApiBody = InferApiBody<typeof createNoteApi>;
type NoteApiQuery = InferApiQuery<typeof createNoteApi>;
type NoteApiParams = InferApiParams<typeof createNoteApi>;
type NoteApiOutput = InferApiOutput<typeof createNoteApi>;

const testNoteInput: NoteApiInput = {
  body: { title: 'Hello', content: 'World', priority: 2 },
  query: { notify: 'true' },
  params: { folderId: 'folder_123' },
};
void testNoteInput;

const testNoteOutput: NoteApiOutput = { success: true, noteId: 101 };
void testNoteOutput;

// 2. Functional schema inference
const updateUserApi = api({
  schema: ({ z }) => ({
    body: z.object({
      email: z.string().email(),
      age: z.number().optional(),
    }),
    headers: z.object({
      'x-api-version': z.string().default('v1'),
    }),
  }),
  handler: async (req) => {
    const email: string = req.input.body.email;
    const age: number | undefined = req.input.body.age;
    const apiVer: string | undefined = req.input.headers?.['x-api-version'];
    void email;
    void age;
    void apiVer;
    return { updated: true };
  },
});

type UpdateUserBody = InferApiBody<typeof updateUserApi>;
type UpdateUserHeaders = InferApiHeaders<typeof updateUserApi>;
const sampleUserBody: UpdateUserBody = { email: 'user@example.com', age: 30 };
void sampleUserBody;

const sampleUserHeaders: UpdateUserHeaders = { 'x-api-version': 'v2' };
void sampleUserHeaders;

// 3. Schema-less API
const pingApi = defineApi({
  handler: async (req, res, ctx) => {
    return { pong: true, url: req.url, method: req.method, locale: ctx.locale };
  },
});
void pingApi;

// 4. Client Behavior Controller inference (state, forms, api, tasks, computed)
const sampleController = defineController({
  state: () => ({
    count: 0,
    draft: { title: 'initial' },
    applied: { title: 'initial' },
  }),
  computed: {
    titleLength: ({ state }) => state.draft.title.length,
    isShortLoading: ({ tasks }) => tasks.shortInsights.loading,
  },
  tasks: {
    loadData: ({ api }) => ({
      run: () => api.get('/api/test'),
      concurrency: 'latest',
    }),
    shortInsights: {
      get: '/api/test',
      query: ({ state }) => ({ q: state.draft.title }),
      staleTime: '10s',
      refetchOnMount: true,
      refetchOnWindowFocus: true,
    },
  },
  connect({ state, forms, tasks }) {
    const _len: number = state.titleLength;
    const _isLoading: boolean = tasks.shortInsights.loading;
    const _isRefreshing: boolean = tasks.shortInsights.refreshing;
    const _sig: AbortSignal | null = tasks.shortInsights.signal;
    void _len;
    void _isLoading;
    void _isRefreshing;
    void _sig;
    const form = forms.get('test');
    if (form) form.clearErrors();
  },
  actions: {
    async updateDraft({ state, forms, api, tasks }, _event, actionEl) {
      const currentTitle: string = state.draft.title;
      state.draft.title = currentTitle + '!';
      const form = forms.get('test');
      if (form) form.fill({ title: 'new' });
      const res = await api.get('/api/test');
      void res;
      if (tasks.loadData) await tasks.loadData.run();
      await tasks.shortInsights.run();
      if (actionEl) {
        actionEl.getAttribute('data-id');
        actionEl.data('id');
        actionEl.data('id', 123);
        actionEl.data();
      }
    },
  },
});
// 5. Client Services & Optional UI Host Type Inference + Compile-Time Safety
const sampleClientServices = {
  toast: defineClientService({
    load: async ({ mountHost }) => {
      const host = mountHost('toast', { className: 'toast-container' });
      const _hostEl: HTMLElement = host.el;
      void _hostEl;
      return {
        default: () => ({
          success(message: string): string {
            return message;
          },
          dismiss(id?: string): void {
            void id;
          },
        }),
      };
    },
  }),
  clipboard: defineClientService({
    create: () => ({
      async copy(text: string): Promise<boolean> {
        return Boolean(text);
      },
    }),
  }),
};

type SampleToastApi = InferClientService<typeof sampleClientServices.toast>;
type SampleServicesMap = InferClientServicesMap<typeof sampleClientServices>;
const _sampleToastCheck: SampleToastApi = {
  success: (msg: string) => msg,
  dismiss: () => {},
};
void _sampleToastCheck;

const typedRuntime = createClientRuntime({
  services: sampleClientServices,
});

const typedBootRuntime = bootClient({
  services: sampleClientServices,
});
void typedBootRuntime;

async function verifyClientServiceTypes() {
  const toast = await typedRuntime.services.get('toast');
  const id: string = toast.success('Saved');
  toast.dismiss(id);

  const clipboard = await typedRuntime.services.get('clipboard');
  const copied: boolean = await clipboard.copy('hello');
  void copied;

  // Unknown service name must fail at compile time
  // @ts-expect-error - Unknown client service name
  await typedRuntime.services.get('unknownService');

  // Non-existent method on resolved service must fail at compile time
  // @ts-expect-error - Method does not exist on inferred toast service
  toast.nonExistentMethod();
}
void verifyClientServiceTypes;

const controllerWithTypedServices = defineController<
  { savedCount: number },
  Record<string, never>,
  Record<string, never>,
  typeof sampleClientServices
>({
  state: () => ({ savedCount: 0 }),
  connect({ forms }) {
    const form = forms.get<{ title: string }, { id: number }>('note-form');
    form.onSuccess(async (_data, { services, values }) => {
      const titleVal: string = values.title;
      void titleVal;
      const toast = await services.get('toast');
      toast.success('Created');
      // @ts-expect-error - Unknown service in form hook
      await services.get('invalidService');
    });
  },
  actions: {
    async save({ state, services }) {
      const toast = await services.get('toast');
      toast.success(`Saved #${++state.savedCount}`);
      // @ts-expect-error - Unknown service in controller action
      await services.get('missing');
    },
  },
});
void controllerWithTypedServices;

// 6. Client i18n TypeScript Contracts
interface DemoI18nMessages {
  common: { save: string; cancel: string };
  cart: { items: { one: string; other: string } };
}
type DemoPaths = I18nDotPaths<DemoI18nMessages>;
const _validPath: DemoPaths = 'common.save';
void _validPath;

const i18nStore = createClientI18n<DemoI18nMessages>({
  locale: 'en',
  defaultLocale: 'en',
  messages: { common: { save: 'Save', cancel: 'Cancel' } },
});
const _tr: ClientTranslator<DemoI18nMessages> = i18nStore.t;
const _savedLabel: string = _tr('common.save');
const _pluralLabel: string = _tr.plural('cart.items', 2);
const _formattedPrice: string = _tr.currency(19.99, 'USD');
const _hasSave: boolean = _tr.has('common.save');
void _savedLabel;
void _pluralLabel;
void _formattedPrice;
void _hasSave;

const i18nPage = definePage({
  clientI18n: { allow: ['common', 'cart'], keys: ['nav.home'] },
  load: () => ({ ok: true }),
});
void i18nPage;

async function verifyClientI18nRuntime() {
  const res = await typedRuntime.setLocale('tr', {
    messages: { common: { save: 'Kaydet' } },
    refreshFragments: true,
  });
  const _loc: string = res.locale;
  const _curLoc: string = typedRuntime.locale;
  const _label: string = typedRuntime.t('common.save');
  void _loc;
  void _curLoc;
  void _label;
}
void verifyClientI18nRuntime;

const i18nController = defineController({
  state: () => ({ count: 1 }),
  connect({ t, locale }) {
    const _loc: string = locale;
    const _txt: string = t ? t('common.save') : '';
    void _loc;
    void _txt;
  },
});
void i18nController;

// ==========================================
// 7. WI-ORM-6: End-to-End ORM Type Inference & API Contract Sync
// ==========================================

// Exact compile-time type equality helper (fails if either side collapses to `any`)
type AssertExact<T, U> =
  (<G>() => G extends T ? 1 : 2) extends (<G>() => G extends U ? 1 : 2) ? true : false;
type AssertTrue<T extends true> = T;

// 7a. Plain object schema + numeric shorthand + chainable DB modifiers + indexes
const ArticleModel = defineModel({
  name: 'TsSmokeArticle',
  table: 'ts_smoke_articles',
  indexes: [
    'slug',
    ['tenantId', 'status'],
    { columns: ['tenantId', 'slug'], unique: true, name: 'idx_articles_tenant_slug' },
  ],
  schema: {
    id: zdb.id(),
    tenantId: zdb.integer().index(),
    authorId: zdb.integer().references('users', { onDelete: 'CASCADE' }),
    slug: zdb.string(200).unique().index(),
    title: zdb.string(255).min(1),
    summary: zdb.text().nullable(),
    coverUrl: zdb.file(1024).optional(),
    status: zdb.enum(['draft', 'published']).default('draft'),
    isFeatured: zdb.boolean({ default: false }),
    tags: zdb.array(z.string()).default([]),
    meta: zdb.json<{ seoTitle?: string }>(),
    ...zdb.timestamps(),
    ...zdb.softDeletes(),
  },
});

type Article = InferModel<typeof ArticleModel>;
type CreateArticle = InferModelCreate<typeof ArticleModel>;

type _ArticleIdExact = AssertTrue<AssertExact<Article['id'], number>>;
type _ArticleSlugExact = AssertTrue<AssertExact<Article['slug'], string>>;
type _ArticleSummaryExact = AssertTrue<AssertExact<Article['summary'], string | null>>;
type _ArticleStatusExact = AssertTrue<AssertExact<Article['status'], 'draft' | 'published'>>;
type _ArticleFeaturedExact = AssertTrue<AssertExact<Article['isFeatured'], boolean>>;
type _ArticleTagsExact = AssertTrue<AssertExact<Article['tags'], string[]>>;
type _ArticleMetaExact = AssertTrue<AssertExact<Article['meta'], { seoTitle?: string }>>;
type _ArticleCreatedAtExact = AssertTrue<AssertExact<Article['createdAt'], Date>>;
type _ArticleDeletedAtExact = AssertTrue<AssertExact<Article['deletedAt'], Date | null>>;

// Required vs optional fields in InferModelCreate
const validCreateArticle: CreateArticle = {
  tenantId: 1,
  authorId: 42,
  slug: 'hello-world',
  title: 'Hello World',
};
void validCreateArticle;

// @ts-expect-error - Missing required fields (`slug`, `title`, `tenantId`, `authorId`)
const invalidCreateArticleMissing: CreateArticle = { status: 'draft' };
void invalidCreateArticleMissing;

const invalidArticleStatus: CreateArticle = {
  tenantId: 1,
  authorId: 42,
  slug: 'bad-status',
  title: 'Bad Status',
  // @ts-expect-error - Invalid enum literal must fail at compile time
  status: 'archived',
};
void invalidArticleStatus;

// 7b. Functional schema inference: schema: ({ zdb, z }) => ({ ... })
const FunctionalModel = defineModel({
  name: 'TsSmokeFunctional',
  table: 'ts_smoke_functional',
  schema: ({ zdb: zdbArg, z: zArg }) => ({
    id: zdbArg.uuid(),
    email: zdbArg.email(180).unique(),
    score: zdbArg.number({ default: 0 }),
    nickname: zArg.string().optional(),
  }),
});

type FunctionalRecord = InferModel<typeof FunctionalModel>;
type CreateFunctional = InferModelCreate<typeof FunctionalModel>;
type _FunctionalIdExact = AssertTrue<AssertExact<FunctionalRecord['id'], string>>;
type _FunctionalEmailExact = AssertTrue<AssertExact<FunctionalRecord['email'], string>>;
type _FunctionalScoreExact = AssertTrue<AssertExact<FunctionalRecord['score'], number>>;
type _FunctionalNicknameExact = AssertTrue<AssertExact<FunctionalRecord['nickname'], string | undefined>>;

const validCreateFunctional: CreateFunctional = { email: 'a@b.com' };
void validCreateFunctional;

// @ts-expect-error - email is required on create
const invalidCreateFunctional: CreateFunctional = { score: 10 };
void invalidCreateFunctional;

// 7c. Direct ZdbField & InferModelShape verification
const _fieldCheck: ZdbField<string, string> = zdb.string(120).unique().index();
const _nullableFieldCheck: ZdbField<string | null, string | null | undefined> = zdb.string(120).nullable();
const _defaultFieldCheck: ZdbField<number, number | undefined> = zdb.integer().default(0);
void _fieldCheck;
void _nullableFieldCheck;
void _defaultFieldCheck;

type DirectShape = InferModelShape<{
  code: ZdbField<string, string>;
  count: ZdbField<number, number | undefined>;
}>;
type _DirectShapeCode = AssertTrue<AssertExact<DirectShape['code'], string>>;
type _DirectShapeCount = AssertTrue<AssertExact<DirectShape['count'], number>>;

// 7d. Contract sync: Repository.exists(), QueryBuilder.withoutTenant(), TransactionContext, MigrationManager.unlock(), hooks
async function testOrmContractSync(): Promise<void> {
  const articleRepo = db.getRepository(ArticleModel);

  // Inferred Repository<Article> without explicit generic
  const found: Article | null = await articleRepo.findById(1);
  if (found) {
    const _st: 'draft' | 'published' = found.status;
    // @ts-expect-error - Non-existent property on inferred Article
    void found.nonExistentField;
    void _st;
  }

  // Repository.exists() with and without conditions
  const anyExists: boolean = await articleRepo.exists();
  const slugExists: boolean = await articleRepo.exists({ slug: 'hello-world' });
  void anyExists;
  void slugExists;

  // QueryBuilder.withoutTenant() & Repository.withoutTenant()
  const crossTenant: Article[] = await articleRepo.query().withoutTenant().where('status', 'published').get();
  const repoNoTenant: Article[] = await articleRepo.withoutTenant().find();
  void crossTenant;
  void repoNoTenant;

  // TransactionContext sync: knex, query, transaction, afterCommit, afterRollback, withoutTenant
  await db.transaction(async (trx) => {
    void trx.knex;
    const trxArticles: Article[] = await trx.query(ArticleModel).withoutTenant().get();
    void trxArticles;

    trx.afterCommit(() => {
      // post-commit hook
    });
    trx.afterRollback((err) => {
      void err;
    });

    const unscopedTrx = trx.withoutTenant();
    await unscopedTrx.transaction(async (nested) => {
      const nestedRepo = nested.getRepository(ArticleModel);
      await nestedRepo.exists();
    });
  });

  // Top-level ambient transaction hooks
  onTransactionCommit(() => {});
  onTransactionRollback((err) => {
    void err;
  });

  // MigrationManager.unlock(options?)
  await db.migrate.unlock();
  await db.migrate.unlock({ force: true, staleLockThresholdMs: 60000 });

  // Zero-augmentation ModelDefinition inference on db.getRepository(), db.query(), and ScopedDatabaseView
  const inferredUserRepo = db.getRepository(UserModel);
  const createdUser: User = await inferredUserRepo.create({ email: 'inferred@example.com' });
  const emails: string[] = await db.query(UserModel).pluck('email');
  const tenantUser: User | null = await db.forTenant('t1').query(UserModel).first();
  const scopedRepo = db.forUser({ id: 1 }).getRepository(UserModel);
  const scopedUser: User | null = await scopedRepo.findById(1);
  const devHtml: string = renderDevErrorHtml(new Error('boom'));
  void createdUser;
  void emails;
  void tenantUser;
  void scopedUser;
  void devHtml;
}
void testOrmContractSync;


