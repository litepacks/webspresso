/**
 * WI-ORM-4 Security Contract Tests:
 * Fail-Closed Hidden-Field Security, Recursive Relation Sanitization,
 * Direct loadRelations Serialization, and Safe hasHiddenInGraph Plan Caching.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const {
  createDatabase,
  defineModel,
  clearRegistry,
  zdb,
} = require('../../../core/orm/index.js');
const { unregisterModel } = require('../../../core/orm/model.js');
const {
  isPublicColumn,
  buildFilteredQuery,
  applyColumnFilters,
} = require('../../../core/orm/query-filters.js');
const {
  applyHiddenSerialization,
  omitHiddenColumns,
  sanitizeForOutput,
  hasHiddenInGraph,
} = require('../../../core/orm/hidden.js');
const { loadRelations, loadRelation } = require('../../../core/orm/eager-loader.js');
const { buildSearchClause } = require('../../../core/orm/search.js');

describe.sequential('WI-ORM-4: Fail-Closed Hidden-Field Security & Recursive Sanitization', () => {
  let db;
  let UserModel;
  let PostModel;
  let CommentModel;
  let TagModel;
  let users;
  let posts;
  let comments;

  beforeEach(async () => {
    clearRegistry();
    db = createDatabase({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      cache: false,
    });

    await db.knex.schema.createTable('sec_users', (t) => {
      t.increments('id').primary();
      t.string('name').notNullable();
      t.string('email').notNullable();
      t.string('password_hash').notNullable();
      t.string('api_secret').nullable();
    });

    await db.knex.schema.createTable('sec_posts', (t) => {
      t.increments('id').primary();
      t.integer('user_id').notNullable();
      t.string('title').notNullable();
      t.string('internal_note').nullable();
    });

    await db.knex.schema.createTable('sec_comments', (t) => {
      t.increments('id').primary();
      t.integer('post_id').notNullable();
      t.integer('user_id').notNullable();
      t.string('body').notNullable();
    });

    await db.knex.schema.createTable('sec_tags', (t) => {
      t.increments('id').primary();
      t.string('label').notNullable();
    });

    UserModel = defineModel({
      name: 'SecUser',
      table: 'sec_users',
      hidden: ['password_hash', 'api_secret'],
      searchable: ['name', 'email'],
      schema: {
        id: zdb.id(),
        name: zdb.string(),
        email: zdb.string(),
        password_hash: zdb.string(),
        api_secret: zdb.string({ nullable: true }).optional(),
      },
      relations: {
        posts: { type: 'hasMany', model: 'SecPost', foreignKey: 'user_id' },
      },
    });

    PostModel = defineModel({
      name: 'SecPost',
      table: 'sec_posts',
      hidden: ['internal_note'],
      searchable: ['title'],
      schema: {
        id: zdb.id(),
        user_id: zdb.integer(),
        title: zdb.string(),
        internal_note: zdb.string({ nullable: true }).optional(),
      },
      relations: {
        author: { type: 'belongsTo', model: 'SecUser', foreignKey: 'user_id' },
        comments: { type: 'hasMany', model: 'SecComment', foreignKey: 'post_id' },
      },
    });

    // CommentModel intentionally has NO hidden fields of its own, but links to UserModel & PostModel
    CommentModel = defineModel({
      name: 'SecComment',
      table: 'sec_comments',
      hidden: [],
      schema: {
        id: zdb.id(),
        post_id: zdb.integer(),
        user_id: zdb.integer(),
        body: zdb.string(),
      },
      relations: {
        author: { type: 'belongsTo', model: 'SecUser', foreignKey: 'user_id' },
        post: { type: 'belongsTo', model: 'SecPost', foreignKey: 'post_id' },
      },
    });

    // TagModel has NO hidden fields and NO relations
    TagModel = defineModel({
      name: 'SecTag',
      table: 'sec_tags',
      hidden: [],
      schema: {
        id: zdb.id(),
        label: zdb.string(),
      },
    });

    db.registerModel(UserModel);
    db.registerModel(PostModel);
    db.registerModel(CommentModel);
    db.registerModel(TagModel);

    users = db.getRepository('SecUser');
    posts = db.getRepository('SecPost');
    comments = db.getRepository('SecComment');

    const alice = await users.create({
      name: 'Alice',
      email: 'alice@example.com',
      password_hash: 'HASH_ALICE_999',
      api_secret: 'SECRET_ALICE_XYZ',
    });
    const bob = await users.create({
      name: 'Bob',
      email: 'bob@example.com',
      password_hash: 'HASH_BOB_111',
      api_secret: 'SECRET_BOB_ABC',
    });

    const post1 = await posts.create({
      user_id: alice.id,
      title: 'Security Post',
      internal_note: 'TOP_SECRET_EDITORIAL_NOTE',
    });
    await comments.create({
      post_id: post1.id,
      user_id: bob.id,
      body: 'Great article!',
    });
  });

  afterEach(async () => {
    if (db) await db.destroy();
    clearRegistry();
  });

  describe('1. Fail-closed isPublicColumn()', () => {
    it('rejects when model is missing or model.columns is absent or empty', () => {
      expect(isPublicColumn(null, 'id')).toBe(false);
      expect(isPublicColumn(undefined, 'id')).toBe(false);
      expect(isPublicColumn({ name: 'NoCols' }, 'id')).toBe(false);
      expect(isPublicColumn({ name: 'NullCols', columns: null }, 'id')).toBe(false);
      expect(isPublicColumn({ name: 'EmptyCols', columns: new Map() }, 'id')).toBe(false);
      expect(isPublicColumn(UserModel, '')).toBe(false);
      expect(isPublicColumn(UserModel, null)).toBe(false);
    });

    it('rejects hidden and undeclared columns while allowing public columns', () => {
      expect(isPublicColumn(UserModel, 'password_hash')).toBe(false);
      expect(isPublicColumn(UserModel, 'api_secret')).toBe(false);
      expect(isPublicColumn(UserModel, 'nonexistent')).toBe(false);
      expect(isPublicColumn(UserModel, 'id')).toBe(true);
      expect(isPublicColumn(UserModel, 'email')).toBe(true);
    });
  });

  describe('2. buildFilteredQuery() & applyColumnFilters() fail-closed enforcement', () => {
    it('blocks hidden columns in buildFilteredQuery() so secrets cannot be oracle-filtered', async () => {
      const q = buildFilteredQuery(users, {
        password_hash: { op: 'contains', value: 'HASH_ALICE' },
      });
      const rows = await q.find();
      // Filter on hidden column was ignored -> returns all 2 rows, not just Alice
      expect(rows).toHaveLength(2);
    });

    it('blocks all filters in buildFilteredQuery() when model.columns is empty/absent', () => {
      const calls = [];
      const mockQ = {
        where: (...args) => { calls.push(['where', ...args]); return mockQ; },
      };

      buildFilteredQuery(mockQ, { email: 'alice@example.com' }, { model: { name: 'Empty', columns: new Map() } });
      buildFilteredQuery(mockQ, { email: 'alice@example.com' }, { model: { name: 'NoCols' } });
      buildFilteredQuery(mockQ, { email: 'alice@example.com' }, { model: null });

      expect(calls).toHaveLength(0);
    });

    it('blocks hidden columns and absent/empty model.columns in applyColumnFilters()', () => {
      const calls = [];
      const mockQ = {
        where: (...args) => { calls.push(['where', ...args]); return mockQ; },
      };

      applyColumnFilters(mockQ, null, UserModel, {
        query: {
          password_hash: { like: 'HASH%' },
          filter: { api_secret: 'SECRET_ALICE_XYZ' },
        },
      });
      expect(calls).toHaveLength(0);

      applyColumnFilters(mockQ, null, { name: 'Empty', columns: new Map() }, {
        query: { email: 'alice@example.com', filter: { name: 'Alice' } },
      });
      applyColumnFilters(mockQ, null, { name: 'NoCols' }, {
        query: { email: 'alice@example.com' },
      });
      expect(calls).toHaveLength(0);
    });
  });

  describe('3. search() fail-closed enforcement', () => {
    it('rejects searching hidden columns via query().search() and buildSearchClause()', () => {
      expect(() => users.query().search('HASH_ALICE', ['password_hash'])).toThrow(/hidden|searchable/i);
      expect(() => users.query().search('HASH_ALICE', ['email', 'password_hash'])).toThrow(/hidden|searchable/i);
      expect(() => users.query().search('SECRET', ['api_secret'])).toThrow(/hidden|searchable/i);
    });

    it('rejects searching undeclared columns or when model.columns is empty', () => {
      expect(() => users.query().search('test', ['non_existent'])).toThrow(/non-public|searchable/i);

      const emptyColsModel = {
        name: 'EmptySearchModel',
        table: 'sec_users',
        columns: new Map(),
        searchable: ['email'],
      };
      expect(() =>
        buildSearchClause({ knex: db.knex, model: emptyColsModel, term: 'alice' })
      ).toThrow(/non-public|searchable/i);
    });

    it('still allows searching declared public columns', async () => {
      const rows = await users.query().search('alice', ['email']).find();
      expect(rows).toHaveLength(1);
      expect(rows[0].name).toBe('Alice');
      expect(JSON.stringify(rows)).not.toContain('HASH_ALICE_999');
    });
  });

  describe('4. cursorPaginate() fail-closed enforcement', () => {
    it('rejects hidden cursorColumn to prevent cursor value leakage and binary-search oracle', async () => {
      await expect(
        users.query().cursorPaginate({ cursorColumn: 'password_hash', limit: 1 })
      ).rejects.toThrow(/Invalid cursorColumn/i);

      await expect(
        users.query().cursorPaginate({ cursorColumn: 'api_secret', limit: 1 })
      ).rejects.toThrow(/Invalid cursorColumn/i);
    });

    it('rejects unknown cursorColumn and empty model.columns', async () => {
      await expect(
        users.query().cursorPaginate({ cursorColumn: 'unknown_col', limit: 1 })
      ).rejects.toThrow(/Invalid cursorColumn/i);

      const emptyQb = users.query();
      emptyQb.model = { ...UserModel, columns: new Map() };
      await expect(
        emptyQb.cursorPaginate({ limit: 1 })
      ).rejects.toThrow(/Invalid cursorColumn/i);
    });

    it('works normally on public cursorColumn and omits hidden fields in serialized output', async () => {
      const page = await users.query().cursorPaginate({ cursorColumn: 'id', limit: 1 });
      expect(page.data).toHaveLength(1);
      expect(page.hasMore).toBe(true);
      expect(page.nextCursor).toBe(page.data[0].id);
      expect(JSON.stringify(page)).not.toContain('HASH_ALICE_999');
    });
  });

  describe('5. Aliased select(), pluck(), and value() protection', () => {
    it('rejects aliased select of hidden columns in string, qualified, quoted, implicit, and object forms', () => {
      expect(() => users.query().select('password_hash as pw')).toThrow(/Cannot select hidden or non-public/i);
      expect(() => users.query().select('sec_users.password_hash AS pw')).toThrow(/Cannot select hidden or non-public/i);
      expect(() => users.query().select('"password_hash" AS "pw"')).toThrow(/Cannot select hidden or non-public/i);
      expect(() => users.query().select('`sec_users`.`api_secret` as `s`')).toThrow(/Cannot select hidden or non-public/i);
      expect(() => users.query().select('password_hash pw')).toThrow(/Cannot select hidden or non-public/i);
      expect(() => users.query().select({ pw: 'password_hash' })).toThrow(/Cannot select hidden or non-public/i);
      expect(() => users.query().select({ pw: 'sec_users.password_hash' })).toThrow(/Cannot select hidden or non-public/i);
    });

    it('rejects aliased select when model.columns is empty (fail-closed)', () => {
      const emptyQb = users.query();
      emptyQb.model = { ...UserModel, columns: new Map() };
      expect(() => emptyQb.select('email as e')).toThrow(/Cannot select hidden or non-public/i);
    });

    it('allows aliased select of public columns and unaliased select of hidden columns (with toJSON omission)', async () => {
      const aliased = await users.query().select('id', 'email as user_email').orderBy('id', 'asc').first();
      expect(aliased.user_email).toBe('alice@example.com');

      const raw = await users.query().select('id', 'password_hash').orderBy('id', 'asc').first();
      expect(raw.password_hash).toBe('HASH_ALICE_999');
      expect(JSON.parse(JSON.stringify(raw))).toEqual({ id: raw.id });
    });

    it('blocks hidden, qualified, aliased, and empty-columns in pluck() and value()', async () => {
      for (const spec of [
        'password_hash',
        'sec_users.password_hash',
        'password_hash as pw',
        '"sec_users"."password_hash" AS "pw"',
        'api_secret as s',
      ]) {
        const plucked = await users.query().pluck(spec);
        expect(plucked.every((v) => v === undefined), `pluck(${spec})`).toBe(true);
        expect(JSON.stringify(plucked), `pluck(${spec})`).not.toContain('HASH_');
        expect(JSON.stringify(plucked), `pluck(${spec})`).not.toContain('SECRET_');

        const val = await users.query().value(spec);
        expect(val, `value(${spec})`).toBeNull();
      }

      // Fail-closed when model.columns is empty
      const emptyQb = users.query();
      emptyQb.model = { ...UserModel, columns: new Map() };
      expect(await emptyQb.pluck('email')).toEqual([]);
      expect(await emptyQb.value('email')).toBeNull();

      // Public column pluck & value still work
      expect(await users.query().orderBy('id', 'asc').pluck('email')).toEqual([
        'alice@example.com',
        'bob@example.com',
      ]);
      expect(await users.query().orderBy('id', 'asc').value('email')).toBe('alice@example.com');
    });
  });

  describe('6. Recursive sanitizeForOutput() & omitHiddenColumns()', () => {
    it('recursively strips hidden fields from nested relations even when root model has no hidden fields', async () => {
      const [comment] = await comments.query().include(['author', 'post.author']).find();
      // In-memory record still has hidden fields
      expect(comment.author.password_hash).toBe('HASH_BOB_111');
      expect(comment.post.internal_note).toBe('TOP_SECRET_EDITORIAL_NOTE');
      expect(comment.post.author.password_hash).toBe('HASH_ALICE_999');

      const sanitized = sanitizeForOutput(comment, CommentModel);
      expect(sanitized.body).toBe('Great article!');
      expect(sanitized.author.name).toBe('Bob');
      expect(sanitized.author.password_hash).toBeUndefined();
      expect(sanitized.author.api_secret).toBeUndefined();
      expect(sanitized.post.title).toBe('Security Post');
      expect(sanitized.post.internal_note).toBeUndefined();
      expect(sanitized.post.author.name).toBe('Alice');
      expect(sanitized.post.author.password_hash).toBeUndefined();
      expect(sanitized.post.author.api_secret).toBeUndefined();

      // Original object must not be mutated
      expect(comment.author.password_hash).toBe('HASH_BOB_111');
    });

    it('handles arrays, paginated results, and cyclic relation graphs safely', () => {
      const userObj = { id: 1, name: 'Alice', password_hash: 'SECRET', posts: [] };
      const postObj = { id: 10, title: 'Cycle', internal_note: 'HIDDEN', author: userObj };
      userObj.posts.push(postObj);

      const clean = omitHiddenColumns(userObj, UserModel);
      expect(clean.password_hash).toBeUndefined();
      expect(clean.posts[0].internal_note).toBeUndefined();
      expect(clean.posts[0].author).toBe(clean);

      const pageClean = sanitizeForOutput({ data: [userObj], total: 1, page: 1 }, UserModel);
      expect(pageClean.total).toBe(1);
      expect(pageClean.data[0].password_hash).toBeUndefined();
      expect(pageClean.data[0].posts[0].internal_note).toBeUndefined();
    });
  });

  describe('7. Direct loadRelations() & loadRelation() applyHiddenSerialization', () => {
    it('attaches hidden serialization to parent and nested relations when called directly', async () => {
      const rawPosts = await db.knex('sec_posts').select('*');
      await loadRelations(rawPosts, ['author', 'comments.author'], PostModel, db.knex);

      // In-process code can still read hidden fields
      expect(rawPosts[0].internal_note).toBe('TOP_SECRET_EDITORIAL_NOTE');
      expect(rawPosts[0].author.password_hash).toBe('HASH_ALICE_999');
      expect(rawPosts[0].comments[0].author.password_hash).toBe('HASH_BOB_111');

      // JSON serialization omits all hidden fields at every depth
      const serialized = JSON.stringify(rawPosts);
      expect(serialized).toContain('Security Post');
      expect(serialized).toContain('Great article!');
      expect(serialized).not.toContain('TOP_SECRET_EDITORIAL_NOTE');
      expect(serialized).not.toContain('HASH_ALICE_999');
      expect(serialized).not.toContain('SECRET_ALICE_XYZ');
      expect(serialized).not.toContain('HASH_BOB_111');
      expect(serialized).not.toContain('SECRET_BOB_ABC');
    });

    it('also applies hidden serialization via loadRelation() for single record', async () => {
      const rawComment = await db.knex('sec_comments').first();
      await loadRelation(rawComment, 'author', CommentModel, db.knex);

      expect(rawComment.author.password_hash).toBe('HASH_BOB_111');
      expect(JSON.stringify(rawComment)).not.toContain('HASH_BOB_111');
    });
  });

  describe('8. Safe hasHiddenInGraph plan flag & invalidation', () => {
    it('caches false when no model in a fully-resolved graph has hidden fields and skips serialization work', () => {
      const CleanChild = defineModel({
        name: 'CleanChild',
        table: 'clean_children',
        hidden: [],
        schema: { id: zdb.id(), parent_id: zdb.integer(), label: zdb.string() },
        relations: {
          parent: { type: 'belongsTo', model: 'CleanParent', foreignKey: 'parent_id' },
        },
      });
      const CleanParent = defineModel({
        name: 'CleanParent',
        table: 'clean_parents',
        hidden: [],
        schema: { id: zdb.id(), title: zdb.string() },
        relations: {
          children: { type: 'hasMany', model: 'CleanChild', foreignKey: 'parent_id' },
        },
      });

      // Cyclic graph with zero hidden fields terminates cleanly and caches false
      expect(hasHiddenInGraph(CleanParent)).toBe(false);
      expect(CleanParent._hiddenPlan.hasHiddenInGraph).toBe(false);
      expect(hasHiddenInGraph(CleanChild)).toBe(false);
      expect(hasHiddenInGraph(TagModel)).toBe(false);

      const rec = { id: 1, title: 'Clean', children: [{ id: 2, label: 'C1' }] };
      const out = applyHiddenSerialization(CleanParent, rec);
      expect(out).toBe(rec);
      expect(Object.prototype.hasOwnProperty.call(rec, 'toJSON')).toBe(false);
    });

    it('NEVER caches false while any lazy relation target is unresolved, and invalidates on late defineModel/unregisterModel', () => {
      const ParentWithLazy = defineModel({
        name: 'LazyParent',
        table: 'lazy_parents',
        hidden: [],
        schema: { id: zdb.id(), owner_id: zdb.integer() },
        relations: {
          owner: { type: 'belongsTo', model: 'LateSecretOwner', foreignKey: 'owner_id' },
        },
      });

      // Target 'LateSecretOwner' does not exist yet:
      // must return true (fail-closed) and NEVER cache false on _hiddenPlan
      expect(hasHiddenInGraph(ParentWithLazy)).toBe(true);
      expect(ParentWithLazy._hiddenPlan.hasHiddenInGraph).not.toBe(false);

      // Register LateSecretOwner WITHOUT hidden fields first
      defineModel({
        name: 'LateSecretOwner',
        table: 'late_owners',
        hidden: [],
        schema: { id: zdb.id(), name: zdb.string() },
      });

      // Plan was invalidated by defineModel -> now resolves cleanly with no hidden fields
      expect(hasHiddenInGraph(ParentWithLazy)).toBe(false);
      expect(ParentWithLazy._hiddenPlan.hasHiddenInGraph).toBe(false);

      // Now unregister and redefine LateSecretOwner WITH a hidden field
      unregisterModel('LateSecretOwner');
      // After unregister, target is unresolved again -> invalidated & fail-closed
      expect(hasHiddenInGraph(ParentWithLazy)).toBe(true);
      expect(ParentWithLazy._hiddenPlan.hasHiddenInGraph).not.toBe(false);

      defineModel({
        name: 'LateSecretOwner',
        table: 'late_owners',
        hidden: ['secret_key'],
        schema: { id: zdb.id(), name: zdb.string(), secret_key: zdb.string() },
      });

      // Plan invalidated again -> detects hidden field on redefined target
      expect(hasHiddenInGraph(ParentWithLazy)).toBe(true);
      expect(ParentWithLazy._hiddenPlan.hasHiddenInGraph).toBe(true);

      const row = { id: 1, owner_id: 2, owner: { id: 2, name: 'Bob', secret_key: 'TOP_SECRET' } };
      applyHiddenSerialization(ParentWithLazy, row);
      expect(JSON.stringify(row)).not.toContain('TOP_SECRET');
      expect(sanitizeForOutput(row, ParentWithLazy).owner.secret_key).toBeUndefined();
    });
  });
});
