/**
 * Wave 2 ORM Verification Suite:
 * - WI-ORM-3: Cache Correctness, Scope Fingerprinting, Commit-Deferred Invalidation & Single-Flight Coalescing
 * - WI-ORM-8: ORM Hot-Path Optimizations & Memory-Bounded Telemetry
 * - WI-ORM-9: Transactional BFS Cascade Delete / ForceDelete / Restore
 */

const {
  zdb,
  defineModel,
  clearRegistry,
  getModel,
  createDatabase,
  ModelEvents,
  Hooks,
  OrmCacheLayer,
  createMemoryCacheProvider,
} = require('../../../core/orm');
const { scopeFingerprint, hashKey } = require('../../../core/orm/cache/fingerprint');
const { createRepository } = require('../../../core/orm/repository');

// =============================================================================
// WI-ORM-3: Scope Fingerprinting, Fail-Closed Includes, Commit Invalidation & Single-Flight
// =============================================================================
describe('WI-ORM-3: Cache Correctness, Scope Fingerprinting & Single-Flight Coalescing', () => {
  describe('scopeFingerprint & hashKey isolation', () => {
    const model = { name: 'Item', table: 'items', primaryKey: 'id' };

    it('distinguishes tenantId: undefined vs null vs tenantDisabled vs concrete tenantId', () => {
      const fpUndef = scopeFingerprint({ tenantId: undefined });
      const fpNull = scopeFingerprint({ tenantId: null });
      const fpDisabled = scopeFingerprint({ tenantId: undefined, tenantDisabled: true });
      const fpT1 = scopeFingerprint({ tenantId: 't1' });

      expect(fpUndef).not.toEqual(fpNull);
      expect(fpUndef).not.toEqual(fpDisabled);
      expect(fpNull).not.toEqual(fpDisabled);
      expect(fpNull).not.toEqual(fpT1);

      const keys = new Set([
        hashKey(model, { tenantId: undefined }, { op: 'findAll' }),
        hashKey(model, { tenantId: null }, { op: 'findAll' }),
        hashKey(model, { tenantId: undefined, tenantDisabled: true }, { op: 'findAll' }),
        hashKey(model, { tenantId: 't1' }, { op: 'findAll' }),
      ]);
      expect(keys.size).toBe(4);
    });

    it('includes full user object (roles, flags, claims) and custom context keys', () => {
      const kRoleA = hashKey(model, { user: { id: 1, roles: ['viewer'] } }, { op: 'findAll' });
      const kRoleB = hashKey(model, { user: { id: 1, roles: ['viewer', 'editor'] } }, { op: 'findAll' });
      const kAdmin = hashKey(model, { user: { id: 1, isAdmin: true } }, { op: 'findAll' });
      const kCustomUs = hashKey(model, { region: 'us-east' }, { op: 'findAll' });
      const kCustomEu = hashKey(model, { region: 'eu-west' }, { op: 'findAll' });

      expect(kRoleA).not.toBe(kRoleB);
      expect(kRoleA).not.toBe(kAdmin);
      expect(kCustomUs).not.toBe(kCustomEu);
    });
  });

  describe('fail-closed include resolution in OrmCacheLayer', () => {
    beforeAll(() => {
      clearRegistry();
      defineModel({
        name: 'CachePublicAuthor',
        table: 'c_pub_authors',
        schema: { id: zdb.id(), name: zdb.string() },
        cache: 'auto',
      });
      defineModel({
        name: 'CacheRlsSecret',
        table: 'c_rls_secrets',
        schema: { id: zdb.id(), author_id: zdb.integer(), secret: zdb.string() },
        rls: { userColumn: 'author_id' },
        cache: 'auto',
      });
      defineModel({
        name: 'CacheArticle',
        table: 'c_articles',
        schema: { id: zdb.id(), author_id: zdb.integer(), title: zdb.string() },
        relations: {
          author: { type: 'belongsTo', model: () => 'CachePublicAuthor', foreignKey: 'author_id' },
          secrets: { type: 'hasMany', model: () => 'CacheRlsSecret', foreignKey: 'author_id' },
          broken: { type: 'hasMany', model: () => 'NonExistentModelXYZ', foreignKey: 'author_id' },
        },
        cache: 'auto',
      });
    });

    afterAll(() => {
      clearRegistry();
    });

    it('resolves lazy string relation models and bypasses when related model has RLS', () => {
      const layer = new OrmCacheLayer(createMemoryCacheProvider());
      const article = getModel('CacheArticle');

      // Safe public relation -> cacheable
      expect(layer.shouldBypassRead(article, {}, ['author'])).toBe(false);
      // Object-form safe relation -> cacheable
      expect(layer.shouldBypassRead(article, {}, [{ author: true }])).toBe(false);
      // Lazy-string relation pointing to RLS model -> MUST bypass
      expect(layer.shouldBypassRead(article, {}, ['secrets'])).toBe(true);
      expect(layer.shouldBypassRead(article, {}, [{ secrets: true }])).toBe(true);
    });

    it('fails closed (bypasses cache) on unresolved relations, callbacks, or constraint objects', () => {
      const layer = new OrmCacheLayer(createMemoryCacheProvider());
      const article = getModel('CacheArticle');

      expect(layer.shouldBypassRead(article, {}, ['unknownRel'])).toBe(true);
      expect(layer.shouldBypassRead(article, {}, ['broken'])).toBe(true);
      expect(layer.shouldBypassRead(article, {}, [{ author: (qb) => qb.limit(1) }])).toBe(true);
      expect(layer.shouldBypassRead(article, {}, [(qb) => qb])).toBe(true);
      expect(layer.shouldBypassRead(article, {}, [{ author: { limit: 5 } }])).toBe(true);
    });
  });

  describe('single-flight coalescing (inFlight) in wrapRead', () => {
    it('coalesces concurrent misses into a single executor call and returns independent clones', async () => {
      const layer = new OrmCacheLayer(createMemoryCacheProvider());
      const model = { name: 'CoalesceItem', table: 'coalesce_items', primaryKey: 'id', cache: 'auto' };

      let execCount = 0;
      let resolveExec;
      const executor = () => {
        execCount += 1;
        return new Promise((resolve) => {
          resolveExec = () => resolve({ id: 1, nested: { label: 'original' } });
        });
      };

      const p1 = layer.wrapRead(model, {}, {}, 'k-single', ['model:CoalesceItem'], executor);
      const p2 = layer.wrapRead(model, {}, {}, 'k-single', ['model:CoalesceItem'], executor);
      const p3 = layer.wrapRead(model, {}, {}, 'k-single', ['model:CoalesceItem'], executor);

      expect(execCount).toBe(1);
      resolveExec();

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1).toEqual({ id: 1, nested: { label: 'original' } });
      expect(r2).toEqual({ id: 1, nested: { label: 'original' } });
      expect(r3).toEqual({ id: 1, nested: { label: 'original' } });

      // Independent clones (NEVER clone: false)
      r1.nested.label = 'mutated-by-r1';
      expect(r2.nested.label).toBe('original');
      expect(r3.nested.label).toBe('original');

      const r4 = await layer.wrapRead(model, {}, {}, 'k-single', ['model:CoalesceItem'], executor);
      expect(r4.nested.label).toBe('original');
      expect(execCount).toBe(1);

      const metrics = layer.getMetrics();
      expect(metrics.misses).toBe(1);
      expect(metrics.coalesced).toBe(2);
      expect(metrics.hits).toBe(1);
    });

    it('cleans up inFlight on executor rejection so subsequent calls retry', async () => {
      const layer = new OrmCacheLayer(createMemoryCacheProvider());
      const model = { name: 'FailItem', table: 'fail_items', primaryKey: 'id', cache: 'auto' };

      let attempt = 0;
      const executor = async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('transient failure');
        return { id: 1, ok: true };
      };

      await expect(
        Promise.all([
          layer.wrapRead(model, {}, {}, 'k-fail', ['model:FailItem'], executor),
          layer.wrapRead(model, {}, {}, 'k-fail', ['model:FailItem'], executor),
        ])
      ).rejects.toThrow('transient failure');

      expect(layer.inFlight.size).toBe(0);

      const recovered = await layer.wrapRead(model, {}, {}, 'k-fail', ['model:FailItem'], executor);
      expect(recovered).toEqual({ id: 1, ok: true });
      expect(attempt).toBe(2);
    });

    it('does not cache stale result if invalidated while read is in-flight', async () => {
      const layer = new OrmCacheLayer(createMemoryCacheProvider());
      const model = { name: 'RaceItem', table: 'race_items', primaryKey: 'id', cache: 'auto' };

      let resolveFirst;
      const p1 = layer.wrapRead(
        model,
        {},
        {},
        'k-race',
        ['model:RaceItem'],
        () => new Promise((r) => { resolveFirst = () => r({ id: 1, v: 'stale' }); })
      );

      // Concurrent write invalidates tag before read resolves
      layer.invalidateTags(['model:RaceItem']);
      resolveFirst();

      const res1 = await p1;
      expect(res1.v).toBe('stale');

      // Cache must NOT have been poisoned with 'stale'
      const res2 = await layer.wrapRead(
        model,
        {},
        {},
        'k-race',
        ['model:RaceItem'],
        async () => ({ id: 1, v: 'fresh' })
      );
      expect(res2.v).toBe('fresh');
    });
  });

  describe('smart strategy & commit-deferred invalidation (no double invalidation)', () => {
    let db;

    beforeAll(async () => {
      clearRegistry();
      defineModel({
        name: 'SmartNote',
        table: 'smart_notes',
        schema: {
          id: zdb.id(),
          title: zdb.string(),
          deleted_at: zdb.timestamp({ nullable: true }),
        },
        scopes: { softDelete: true },
        cache: 'smart',
      });

      db = createDatabase({
        client: 'better-sqlite3',
        connection: { filename: ':memory:' },
        useNullAsDefault: true,
        models: './tests/fixtures/models-empty',
        cache: { enabled: true, defaultStrategy: 'smart' },
      });
      db.registerModel(getModel('SmartNote'));

      await db.knex.schema.createTable('smart_notes', (t) => {
        t.increments('id').primary();
        t.string('title').notNullable();
        t.timestamp('deleted_at').nullable();
      });
    });

    afterAll(async () => {
      await db.destroy();
      clearRegistry();
    });

    beforeEach(async () => {
      await db.knex('smart_notes').del();
      await db.knex('smart_notes').insert([
        { id: 1, title: 'Note 1' },
        { id: 2, title: 'Note 2' },
      ]);
      db.cache.purge();
      db.cache.resetMetrics();
    });

    it('smart create preserves existing PK caches and invalidates once (no double invalidation)', async () => {
      const repo = db.getRepository('SmartNote');
      await repo.findById(1);
      await repo.findAll();
      db.cache.resetMetrics();

      await repo.create({ title: 'Note 3' });
      expect(db.cache.getMetrics().invalidations).toBe(1);

      // PK cache for id=1 is STILL warm (smart create only invalidates q:SmartNote)
      await repo.findById(1);
      expect(db.cache.getMetrics().hits).toBe(1);

      // Collection cache was invalidated
      await repo.findAll();
      expect(db.cache.getMetrics().misses).toBe(1);
    });

    it('smart delete and restore preserve other rows PK caches and invalidate once', async () => {
      const repo = db.getRepository('SmartNote');
      await repo.findById(1);
      await repo.findById(2);
      db.cache.resetMetrics();

      await repo.delete(2);
      expect(db.cache.getMetrics().invalidations).toBe(1);

      // Row 1 PK cache must remain intact
      await repo.findById(1);
      expect(db.cache.getMetrics().hits).toBe(1);

      // Row 2 PK cache was invalidated
      expect(await repo.findById(2)).toBeNull();

      db.cache.resetMetrics();
      await repo.restore(2);
      expect(db.cache.getMetrics().invalidations).toBe(1);

      // Row 1 PK cache still warm
      await repo.findById(1);
      expect(db.cache.getMetrics().hits).toBe(1);
    });

    it('defers cache invalidation until transaction commit and preserves cache on rollback', async () => {
      const repo = db.getRepository('SmartNote');
      const initial = await repo.findById(1);
      expect(initial.title).toBe('Note 1');
      db.cache.resetMetrics();

      // Rollback transaction: cache must NOT be invalidated
      await expect(
        db.transaction(async (trx) => {
          await trx.getRepository('SmartNote').update(1, { title: 'Rolled Back' });
          // Still inside uncommitted transaction -> invalidations must still be 0
          expect(db.cache.getMetrics().invalidations).toBe(0);
          throw new Error('force rollback');
        })
      ).rejects.toThrow('force rollback');

      expect(db.cache.getMetrics().invalidations).toBe(0);
      const afterRollback = await repo.findById(1);
      expect(afterRollback.title).toBe('Note 1');
      expect(db.cache.getMetrics().hits).toBe(1);

      // Committed transaction: invalidates AFTER commit
      db.cache.resetMetrics();
      await db.transaction(async (trx) => {
        await trx.getRepository('SmartNote').update(1, { title: 'Committed Title' });
        expect(db.cache.getMetrics().invalidations).toBe(0);
      });
      expect(db.cache.getMetrics().invalidations).toBe(1);

      const afterCommit = await repo.findById(1);
      expect(afterCommit.title).toBe('Committed Title');
    });
  });
});

// =============================================================================
// WI-ORM-8: Hot-Path Optimizations & Memory-Bounded Telemetry
// =============================================================================
describe('WI-ORM-8: ORM Hot-Path & Memory-Bounded Telemetry', () => {
  it('caches dialect supportsReturning per Knex client and skips returning() after fallback', async () => {
    clearRegistry();
    const model = defineModel({
      name: 'MockRetModel',
      table: 'mock_ret',
      schema: { id: zdb.id(), name: zdb.string() },
    });

    let returningCalls = 0;
    let plainInsertCalls = 0;
    let nextId = 1;
    const rows = new Map();

    const fakeClient = { config: { client: 'custom-no-ret' } };
    const fakeKnex = (table) => {
      let currentInsert = null;
      let whereId = null;
      const builder = {
        insert(payload) {
          currentInsert = payload;
          return builder;
        },
        returning() {
          returningCalls += 1;
          return Promise.reject(new Error('RETURNING is not supported'));
        },
        where(_col, val) {
          whereId = val;
          return builder;
        },
        first() {
          return Promise.resolve(rows.get(whereId) || null);
        },
        then(resolve, reject) {
          plainInsertCalls += 1;
          const id = nextId++;
          rows.set(id, { id, ...currentInsert });
          return Promise.resolve([id]).then(resolve, reject);
        },
      };
      return builder;
    };
    fakeKnex.client = fakeClient;

    const repo = createRepository(model, fakeKnex);
    const r1 = await repo.create({ name: 'First' });
    expect(r1).toEqual({ id: 1, name: 'First' });
    // First insert probed returning('*') and returning('id') then fell back
    expect(returningCalls).toBe(2);
    expect(plainInsertCalls).toBe(1);

    // Second insert MUST use cached 'none' mode and NEVER call returning() again
    const r2 = await repo.create({ name: 'Second' });
    expect(r2).toEqual({ id: 2, name: 'Second' });
    expect(returningCalls).toBe(2);
    expect(plainInsertCalls).toBe(2);

    clearRegistry();
  });

  it('caches resolved event listeners per (model, hook) and invalidates on on/off/removeAllListeners', () => {
    const fn1 = () => {};
    const fn2 = () => {};

    const unsub1 = ModelEvents.on('HotModel.beforeCreate', fn1);
    const listA = ModelEvents.getMatchingListeners('HotModel', 'beforeCreate');
    const listB = ModelEvents.getMatchingListeners('HotModel', 'beforeCreate');
    // Same cached frozen array reference
    expect(listA).toBe(listB);
    expect(Object.isFrozen(listA)).toBe(true);
    expect(ModelEvents.hasListeners('HotModel', 'beforeCreate')).toBe(true);
    expect(ModelEvents.hasListeners('HotModel', 'afterDelete')).toBe(false);

    // Adding a wildcard listener invalidates cache
    const unsub2 = ModelEvents.on('*.beforeCreate', fn2);
    const listC = ModelEvents.getMatchingListeners('HotModel', 'beforeCreate');
    expect(listC).not.toBe(listA);
    expect(listC).toEqual([fn1, fn2]);

    // Removing invalidates cache
    unsub1();
    const listD = ModelEvents.getMatchingListeners('HotModel', 'beforeCreate');
    expect(listD).toEqual([fn2]);

    unsub2();
    expect(ModelEvents.hasListeners('HotModel', 'beforeCreate')).toBe(false);
  });

  it('uses scope-qualified fast-path string key for simple findById and falls back for complex scopes', () => {
    const layer = new OrmCacheLayer(createMemoryCacheProvider());
    const model = { name: 'User', table: 'users', primaryKey: 'id', cache: 'smart' };

    const kUndef = layer.findByIdFingerprint(model, { tenantId: undefined }, 42);
    const kNull = layer.findByIdFingerprint(model, { tenantId: null }, 42);
    const kT1 = layer.findByIdFingerprint(model, { tenantId: 't1' }, 42);
    const kDisabled = layer.findByIdFingerprint(model, { tenantId: undefined, tenantDisabled: true }, 42);
    const kTrashed = layer.findByIdFingerprint(model, { tenantId: 't1', withTrashed: true }, 42);

    expect(kUndef.startsWith('pk|User|users|id|')).toBe(true);
    expect(new Set([kUndef, kNull, kT1, kDisabled, kTrashed]).size).toBe(5);

    // Falls back to 40-char hex SHA-256 hash when user, custom context, select, or withs are present
    const kWithUser = layer.findByIdFingerprint(model, { user: { id: 1 } }, 42);
    const kWithSelect = layer.findByIdFingerprint(model, { tenantId: 't1' }, 42, ['id', 'name']);
    const kWithCustom = layer.findByIdFingerprint(model, { region: 'eu' }, 42);
    expect(kWithUser).toMatch(/^[a-f0-9]{40}$/);
    expect(kWithSelect).toMatch(/^[a-f0-9]{40}$/);
    expect(kWithCustom).toMatch(/^[a-f0-9]{40}$/);
  });

  it('streams createBatch and upsertBatch chunk-by-chunk with returning: false and atomic rollback', async () => {
    clearRegistry();
    defineModel({
      name: 'StreamRow',
      table: 'stream_rows',
      schema: {
        id: zdb.id(),
        code: zdb.string().min(1),
        val: zdb.integer(),
      },
    });

    const db = createDatabase({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      models: './tests/fixtures/models-empty',
      cache: false,
    });
    db.registerModel(getModel('StreamRow'));

    await db.knex.schema.createTable('stream_rows', (t) => {
      t.increments('id').primary();
      t.string('code').unique().notNullable();
      t.integer('val').notNullable();
    });

    const repo = db.getRepository('StreamRow');
    const items = Array.from({ length: 25 }, (_, i) => ({ code: `C${i}`, val: i }));

    // returning: false should return [] while inserting all chunks
    const res = await repo.createBatch(items, { chunkSize: 7, returning: false });
    expect(res).toEqual([]);
    expect(await repo.count()).toBe(25);

    // upsertBatch chunk-by-chunk updates existing rows and inserts new ones
    const upsertItems = [
      { code: 'C0', val: 999 },
      { code: 'C1', val: 888 },
      { code: 'C25', val: 25 },
      { code: 'C26', val: 26 },
    ];
    const upserted = await repo.upsertBatch(upsertItems, 'code', { chunkSize: 2 });
    expect(upserted.length).toBe(4);
    expect((await repo.findOne({ code: 'C0' })).val).toBe(999);
    expect(await repo.count()).toBe(27);

    // Atomic rollback if a later chunk fails validation
    await expect(
      repo.createBatch(
        [
          { code: 'NEW_A', val: 1 },
          { code: 'NEW_B', val: 2 },
          { code: '', val: 3 }, // chunk 2 fails Zod min(1)
        ],
        { chunkSize: 2 }
      )
    ).rejects.toThrow();
    expect(await repo.findOne({ code: 'NEW_A' })).toBeNull();

    await db.destroy();
    clearRegistry();
  });

  it('bounds queryStartTimes Map so abandoned queries cannot leak memory', async () => {
    const slowEvents = [];
    const db = createDatabase({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      models: './tests/fixtures/models-empty',
      cache: false,
      slowQueryThresholdMs: 1,
      maxTrackedQueries: 16,
      onSlowQuery: (info) => slowEvents.push(info),
    });

    // Simulate 200 abandoned queries that never emit query-response or query-error
    for (let i = 0; i < 200; i++) {
      db.knex.emit('query', { __knexQueryUid: `abandoned_${i}`, sql: 'SELECT 1' });
    }

    // Now emit a real query + response pair and ensure telemetry still works
    db.knex.emit('query', { __knexQueryUid: 'real_1', sql: 'SELECT 42', method: 'raw' });
    await new Promise((r) => setTimeout(r, 5));
    db.knex.emit('query-response', [], { __knexQueryUid: 'real_1', sql: 'SELECT 42', method: 'raw' });

    expect(slowEvents.some((e) => e.sql === 'SELECT 42')).toBe(true);
    await db.destroy();
  });
});

// =============================================================================
// WI-ORM-9: Transactional BFS Cascade Delete / ForceDelete / Restore
// =============================================================================
describe('WI-ORM-9: Transactional BFS Cascade Delete, ForceDelete & Restore', () => {
  let db;
  let queries = [];

  beforeAll(async () => {
    clearRegistry();

    defineModel({
      name: 'BfsAuthor',
      table: 'bfs_authors',
      schema: {
        id: zdb.id(),
        tenant_id: zdb.string(),
        name: zdb.string(),
        deleted_at: zdb.timestamp({ nullable: true }),
      },
      relations: {
        posts: {
          type: 'hasMany',
          model: () => 'BfsPost',
          foreignKey: 'author_id',
          cascade: true,
        },
      },
      scopes: { softDelete: true, tenant: 'tenant_id' },
      cache: 'auto',
    });

    defineModel({
      name: 'BfsPost',
      table: 'bfs_posts',
      schema: {
        id: zdb.id(),
        tenant_id: zdb.string(),
        author_id: zdb.integer(),
        title: zdb.string(),
        deleted_at: zdb.timestamp({ nullable: true }),
      },
      relations: {
        comments: {
          type: 'hasMany',
          model: () => 'BfsComment',
          foreignKey: 'post_id',
          cascade: true,
        },
      },
      scopes: { softDelete: true, tenant: 'tenant_id' },
      cache: 'auto',
    });

    defineModel({
      name: 'BfsComment',
      table: 'bfs_comments',
      schema: {
        id: zdb.id(),
        tenant_id: zdb.string(),
        post_id: zdb.integer(),
        body: zdb.string(),
        deleted_at: zdb.timestamp({ nullable: true }),
      },
      scopes: { softDelete: true, tenant: 'tenant_id' },
      cache: 'auto',
    });

    db = createDatabase({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      models: './tests/fixtures/models-empty',
      cache: { enabled: true, defaultStrategy: 'auto' },
    });

    db.registerModel(getModel('BfsAuthor'));
    db.registerModel(getModel('BfsPost'));
    db.registerModel(getModel('BfsComment'));

    await db.knex.schema.createTable('bfs_authors', (t) => {
      t.increments('id').primary();
      t.string('tenant_id').notNullable();
      t.string('name').notNullable();
      t.timestamp('deleted_at').nullable();
    });

    await db.knex.schema.createTable('bfs_posts', (t) => {
      t.increments('id').primary();
      t.string('tenant_id').notNullable();
      t.integer('author_id').notNullable().references('id').inTable('bfs_authors');
      t.string('title').notNullable();
      t.timestamp('deleted_at').nullable();
    });

    await db.knex.schema.createTable('bfs_comments', (t) => {
      t.increments('id').primary();
      t.string('tenant_id').notNullable();
      t.integer('post_id').notNullable().references('id').inTable('bfs_posts');
      t.string('body').notNullable();
      t.timestamp('deleted_at').nullable();
    });

    db.knex.on('query', (q) => {
      queries.push(q.sql);
    });
  });

  afterAll(async () => {
    await db.destroy();
    clearRegistry();
  });

  beforeEach(async () => {
    await db.knex('bfs_comments').del();
    await db.knex('bfs_posts').del();
    await db.knex('bfs_authors').del();
    db.cache.purge();
    queries = [];
  });

  it('uses BFS whereIn batching + PK-only select (no select *) + auto-transaction for 10 posts x 3 comments', async () => {
    const t1 = db.forTenant('tenant-1');
    const author = await t1.getRepository('BfsAuthor').create({ name: 'Prolific' });
    const postRepo = t1.getRepository('BfsPost');
    const commentRepo = t1.getRepository('BfsComment');

    for (let i = 0; i < 10; i++) {
      const post = await postRepo.create({ author_id: author.id, title: `Post ${i}` });
      for (let j = 0; j < 3; j++) {
        await commentRepo.create({ post_id: post.id, body: `Comment ${i}-${j}` });
      }
    }

    queries = [];
    const deleted = await t1.getRepository('BfsAuthor').delete(author.id);
    expect(deleted).toBe(true);

    // 1. Auto-wrapped in transaction (BEGIN / COMMIT)
    expect(queries.some((s) => /\bBEGIN\b/i.test(s))).toBe(true);
    expect(queries.some((s) => /\bCOMMIT\b/i.test(s))).toBe(true);

    // 2. BFS batching: only 1 SELECT on bfs_comments (with WHERE post_id IN (...)), NOT 10 separate queries!
    const commentSelects = queries.filter((s) => /select\b.*\bfrom\s+[`"]?bfs_comments[`"]?/i.test(s));
    expect(commentSelects).toHaveLength(1);
    expect(commentSelects[0]).toMatch(/\bin\s*\(/i);

    // 3. PK-only selection when no user AFTER_DELETE listeners exist (even with cache enabled!)
    expect(commentSelects[0]).not.toMatch(/select\s+\*/i);
    expect(commentSelects[0]).toMatch(/select\s+[`"]?id[`"]?/i);

    // 4. All 30 comments soft-deleted
    expect(await commentRepo.count()).toBe(0);

    // 5. Restore also uses BFS batching + auto-transaction
    queries = [];
    const restored = await t1.getRepository('BfsAuthor').restore(author.id);
    expect(restored).not.toBeNull();
    expect(queries.some((s) => /\bBEGIN\b/i.test(s))).toBe(true);
    expect(queries.some((s) => /\bCOMMIT\b/i.test(s))).toBe(true);
    const restoreCommentSelects = queries.filter((s) => /select\b.*\bfrom\s+[`"]?bfs_comments[`"]?/i.test(s));
    expect(restoreCommentSelects).toHaveLength(1);
    expect(restoreCommentSelects[0]).not.toMatch(/select\s+\*/i);
    expect(await commentRepo.count()).toBe(30);

    // 6. forceDelete deletes leaves (bfs_comments) before bfs_posts before bfs_authors (FK-safe!)
    queries = [];
    const forceDeleted = await t1.getRepository('BfsAuthor').forceDelete(author.id);
    expect(forceDeleted).toBe(true);
    const delCommentsIdx = queries.findIndex((s) => /delete\s+from\s+[`"]?bfs_comments[`"]?/i.test(s));
    const delPostsIdx = queries.findIndex((s) => /delete\s+from\s+[`"]?bfs_posts[`"]?/i.test(s));
    const delAuthorsIdx = queries.findIndex((s) => /delete\s+from\s+[`"]?bfs_authors[`"]?/i.test(s));
    expect(delCommentsIdx).toBeGreaterThan(-1);
    expect(delPostsIdx).toBeGreaterThan(delCommentsIdx);
    expect(delAuthorsIdx).toBeGreaterThan(delPostsIdx);
  });

  it('selects full rows and emits AFTER_DELETE when a user listener is registered', async () => {
    const t1 = db.forTenant('tenant-1');
    const author = await t1.getRepository('BfsAuthor').create({ name: 'HookAuthor' });
    const post = await t1.getRepository('BfsPost').create({ author_id: author.id, title: 'HookPost' });
    await t1.getRepository('BfsComment').create({ post_id: post.id, body: 'Full Body Here' });

    const deletedBodies = [];
    const unsub = ModelEvents.on('BfsComment.afterDelete', (rec) => {
      deletedBodies.push(rec.body);
    });

    try {
      await t1.getRepository('BfsAuthor').delete(author.id);
      expect(deletedBodies).toEqual(['Full Body Here']);
    } finally {
      unsub();
    }
  });

  it('re-applies tenant scope on every BFS read and write (never mutates cross-tenant rows)', async () => {
    const t1 = db.forTenant('tenant-1');
    const author = await t1.getRepository('BfsAuthor').create({ name: 'Tenant1Author' });
    const t1Post = await t1.getRepository('BfsPost').create({ author_id: author.id, title: 'T1 Post' });

    // Inject a cross-tenant child row pointing to the same author_id
    const [crossTenantPostId] = await db.knex('bfs_posts').insert({
      tenant_id: 'tenant-2',
      author_id: author.id,
      title: 'T2 Post',
    });

    await t1.getRepository('BfsAuthor').delete(author.id);

    // Tenant 1 post is soft-deleted
    const rawT1 = await db.knex('bfs_posts').where('id', t1Post.id).first();
    expect(rawT1.deleted_at).not.toBeNull();

    // Tenant 2 post is UNTOUCHED
    const rawT2 = await db.knex('bfs_posts').where('id', crossTenantPostId).first();
    expect(rawT2.deleted_at).toBeNull();
  });

  it('rolls back parent delete atomically if a mid-cascade child write fails', async () => {
    const t1 = db.forTenant('tenant-1');
    const author = await t1.getRepository('BfsAuthor').create({ name: 'AtomicAuthor' });
    const post = await t1.getRepository('BfsPost').create({ author_id: author.id, title: 'AtomicPost' });

    // Install a SQLite trigger that aborts any soft-delete update on bfs_posts
    await db.knex.raw(`
      CREATE TRIGGER fail_post_soft_delete
      BEFORE UPDATE OF deleted_at ON bfs_posts
      BEGIN
        SELECT RAISE(ABORT, 'simulated cascade failure');
      END;
    `);

    try {
      await expect(t1.getRepository('BfsAuthor').delete(author.id)).rejects.toThrow(/simulated cascade failure/i);

      // Parent author MUST NOT be soft-deleted because the auto-transaction rolled back!
      const rawAuthor = await db.knex('bfs_authors').where('id', author.id).first();
      expect(rawAuthor.deleted_at).toBeNull();
      const rawPost = await db.knex('bfs_posts').where('id', post.id).first();
      expect(rawPost.deleted_at).toBeNull();
    } finally {
      await db.knex.raw('DROP TRIGGER IF EXISTS fail_post_soft_delete');
    }
  });
});
