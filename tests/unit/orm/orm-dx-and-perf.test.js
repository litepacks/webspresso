import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const {
  createDatabase,
  defineModel,
  zdb,
  clearRegistry,
  UniqueConstraintError,
  ForeignKeyError,
  NotNullError,
  OptimisticLockError,
} = require('../../../core/orm');

describe('ORM Performance, Robustness & DX Improvements', () => {
  let db;
  let User;
  let Post;
  let slowQueries;

  beforeEach(async () => {
    clearRegistry();
    slowQueries = [];

    User = defineModel({
      name: 'DxUser',
      table: 'dx_users',
      timestamps: { snakeCase: true },
      softDelete: { snakeCase: true },
      optimisticLock: true,
      hidden: ['secret_token'],
      schema: {
        id: zdb.id(),
        name: zdb.string(),
        email: zdb.string(),
        role: zdb.string().default('member'),
        credits: zdb.integer().default(0),
        secret_token: zdb.string().optional(),
      },
      relations: {
        posts: {
          type: 'hasMany',
          model: 'DxPost',
          foreignKey: 'user_id',
        },
      },
    });

    Post = defineModel({
      name: 'DxPost',
      table: 'dx_posts',
      timestamps: { snakeCase: true },
      softDelete: { snakeCase: true },
      schema: {
        id: zdb.id(),
        user_id: zdb.integer(),
        title: zdb.string(),
        published: zdb.boolean().default(false),
        views: zdb.integer().default(0),
      },
      relations: {
        author: {
          type: 'belongsTo',
          model: 'DxUser',
          foreignKey: 'user_id',
        },
      },
    });

    db = createDatabase({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      cache: true,
      slowQueryThresholdMs: 0,
      onSlowQuery: (info) => slowQueries.push(info),
    });

    await db.knex.schema.createTable('dx_users', (t) => {
      t.increments('id').primary();
      t.string('name').notNullable();
      t.string('email').notNullable().unique();
      t.string('role').notNullable().defaultTo('member');
      t.integer('credits').notNullable().defaultTo(0);
      t.string('secret_token');
      t.integer('version').notNullable().defaultTo(1);
      t.timestamp('created_at');
      t.timestamp('updated_at');
      t.timestamp('deleted_at');
    });

    await db.knex.schema.createTable('dx_posts', (t) => {
      t.increments('id').primary();
      t.integer('user_id').notNullable().references('id').inTable('dx_users');
      t.string('title').notNullable();
      t.boolean('published').notNullable().defaultTo(false);
      t.integer('views').notNullable().defaultTo(0);
      t.timestamp('created_at');
      t.timestamp('updated_at');
      t.timestamp('deleted_at');
    });
  });

  afterEach(async () => {
    if (db) {
      await db.destroy();
      db = null;
    }
    clearRegistry();
  });

  it('sees uncommitted records in groupBy count() and paginate() inside an ambient transaction', async () => {
    const users = db.getRepository('DxUser');
    await users.create({ name: 'Alice', email: 'alice@example.com', role: 'admin' });

    await db.transaction(async () => {
      await users.create({ name: 'Bob', email: 'bob@example.com', role: 'editor' });

      const groupedCount = await users.query().groupBy('role').count();
      expect(groupedCount).toBe(2);

      const groupedPage = await users.query().select('role').groupBy('role').paginate(1, 10);
      expect(groupedPage.total).toBe(2);
      expect(groupedPage.data.length).toBe(2);
    });
  });

  it('uses SELECT ... LIMIT 1 for exists() instead of COUNT(*) and respects softDelete', async () => {
    const users = db.getRepository('DxUser');
    const u = await users.create({ name: 'Alice', email: 'alice@example.com' });

    const sqlSpy = [];
    const listener = (q) => sqlSpy.push(q.sql);
    db.knex.on('query', listener);

    expect(await users.exists({ email: 'alice@example.com' })).toBe(true);
    expect(await users.query().where('email', 'missing@example.com').exists()).toBe(false);

    db.knex.off('query', listener);

    expect(sqlSpy.some((s) => /limit\s+\?/i.test(s) && !/count\(/i.test(s))).toBe(true);

    await users.delete(u.id);
    expect(await users.exists({ email: 'alice@example.com' })).toBe(false);
  });

  it('respects softDelete in QueryBuilder.delete() and hard-deletes in forceDelete()', async () => {
    const users = db.getRepository('DxUser');
    const u1 = await users.create({ name: 'Soft', email: 'soft@example.com', role: 'temp' });
    await users.create({ name: 'Keep', email: 'keep@example.com', role: 'perm' });

    const softDeletedCount = await users.query().where('role', 'temp').delete();
    expect(softDeletedCount).toBe(1);

    // Excluded from normal queries
    expect(await users.query().where('id', u1.id).first()).toBeNull();
    // Still present with withTrashed()
    const trashed = await users.query().withTrashed().where('id', u1.id).first();
    expect(trashed).not.toBeNull();
    expect(trashed.deleted_at).not.toBeNull();

    // forceDelete permanently removes it
    const hardDeletedCount = await users.query().withTrashed().where('id', u1.id).forceDelete();
    expect(hardDeletedCount).toBe(1);
    expect(await users.query().withTrashed().where('id', u1.id).first()).toBeNull();
  });

  it('sets updated_at automatically on QueryBuilder.update()', async () => {
    const users = db.getRepository('DxUser');
    const u = await users.create({ name: 'Alice', email: 'alice@example.com' });
    const initialUpdatedAt = u.updated_at;

    await new Promise((r) => setTimeout(r, 15));
    await users.query().where('id', u.id).update({ name: 'Alice Updated' });

    const reloaded = await users.findById(u.id);
    expect(reloaded.name).toBe('Alice Updated');
    expect(reloaded.updated_at).not.toBe(initialUpdatedAt);
  });

  it('does not retry createBatch on constraint errors and normalizes into UniqueConstraintError', async () => {
    const users = db.getRepository('DxUser');
    await users.create({ name: 'Alice', email: 'dup@example.com' });

    let insertQueries = 0;
    const listener = (q) => {
      if (/insert into/i.test(q.sql)) insertQueries += 1;
    };
    db.knex.on('query', listener);

    await expect(
      users.createBatch([
        { name: 'Bob', email: 'bob@example.com' },
        { name: 'Dup', email: 'dup@example.com' },
      ])
    ).rejects.toThrow(UniqueConstraintError);

    db.knex.off('query', listener);
    expect(insertQueries).toBe(1);
  });

  it('supports cursorPaginate forward and backward', async () => {
    const users = db.getRepository('DxUser');
    for (let i = 1; i <= 5; i++) {
      await users.create({ name: `U${i}`, email: `u${i}@example.com` });
    }

    const p1 = await users.query().cursorPaginate({ limit: 2 });
    expect(p1.data.map((r) => r.name)).toEqual(['U1', 'U2']);
    expect(p1.hasMore).toBe(true);
    expect(p1.prevCursor).toBeNull();
    expect(p1.nextCursor).toBe(p1.data[1].id);

    const p2 = await users.query().cursorPaginate({ after: p1.nextCursor, limit: 2 });
    expect(p2.data.map((r) => r.name)).toEqual(['U3', 'U4']);
    expect(p2.hasMore).toBe(true);
    expect(p2.prevCursor).toBe(p2.data[0].id);

    const p3 = await users.query().cursorPaginate({ after: p2.nextCursor, limit: 2 });
    expect(p3.data.map((r) => r.name)).toEqual(['U5']);
    expect(p3.hasMore).toBe(false);
    expect(p3.nextCursor).toBeNull();

    const back = await users.query().cursorPaginate({ before: p3.prevCursor, limit: 2 });
    expect(back.data.map((r) => r.name)).toEqual(['U3', 'U4']);
  });

  it('supports atomic increment/decrement on QueryBuilder and Repository', async () => {
    const users = db.getRepository('DxUser');
    const u = await users.create({ name: 'Alice', email: 'alice@example.com', credits: 10 });

    const inc = await users.increment(u.id, 'credits', 5);
    expect(inc.credits).toBe(15);

    const dec = await users.decrement(u.id, 'credits', 3);
    expect(dec.credits).toBe(12);

    const affected = await users.query().where('id', u.id).increment('credits', 8);
    expect(affected).toBe(1);
    expect((await users.findById(u.id)).credits).toBe(20);
  });

  it('supports chunk(), pluck(), and value() (respecting hidden columns)', async () => {
    const users = db.getRepository('DxUser');
    for (let i = 1; i <= 5; i++) {
      await users.create({ name: `U${i}`, email: `u${i}@example.com`, secret_token: `sec-${i}` });
    }

    const chunks = [];
    await users.query().orderBy('id', 'asc').chunk(2, async (rows, idx) => {
      chunks.push({ idx, names: rows.map((r) => r.name) });
    });
    expect(chunks).toEqual([
      { idx: 0, names: ['U1', 'U2'] },
      { idx: 1, names: ['U3', 'U4'] },
      { idx: 2, names: ['U5'] },
    ]);

    // Early stop when callback returns false
    const stopped = [];
    await users.query().orderBy('id', 'asc').chunk(2, async (rows) => {
      stopped.push(rows.length);
      return false;
    });
    expect(stopped).toEqual([2]);

    const emails = await users.query().orderBy('id', 'asc').pluck('email');
    expect(emails).toEqual([
      'u1@example.com',
      'u2@example.com',
      'u3@example.com',
      'u4@example.com',
      'u5@example.com',
    ]);

    expect(await users.query().where('name', 'U3').value('email')).toBe('u3@example.com');
    expect(await users.query().where('name', 'Missing').value('email')).toBeNull();
    // Hidden column is stripped
    expect(await users.query().where('name', 'U1').value('secret_token')).toBeNull();
  });

  it('supports findOrCreate and updateOrCreate', async () => {
    const users = db.getRepository('DxUser');

    const created = await users.findOrCreate({ email: 'a@example.com' }, { name: 'First' });
    expect(created.name).toBe('First');

    const found = await users.findOrCreate({ email: 'a@example.com' }, { name: 'Second' });
    expect(found.id).toBe(created.id);
    expect(found.name).toBe('First');

    const updated = await users.updateOrCreate({ email: 'a@example.com' }, { name: 'Updated' });
    expect(updated.id).toBe(created.id);
    expect(updated.name).toBe('Updated');

    const inserted = await users.updateOrCreate({ email: 'b@example.com' }, { name: 'NewB' });
    expect(inserted.email).toBe('b@example.com');
    expect(inserted.name).toBe('NewB');
  });

  it('supports withCount() and whereHas() with soft-delete awareness', async () => {
    const users = db.getRepository('DxUser');
    const posts = db.getRepository('DxPost');

    const alice = await users.create({ name: 'Alice', email: 'alice@example.com' });
    const bob = await users.create({ name: 'Bob', email: 'bob@example.com' });

    const p1 = await posts.create({ user_id: alice.id, title: 'Pub 1', published: true });
    await posts.create({ user_id: alice.id, title: 'Draft 1', published: false });
    const pDel = await posts.create({ user_id: bob.id, title: 'Deleted Post', published: true });
    await posts.delete(pDel.id);

    const counted = await users.query().withCount('posts as postCount').orderBy('id', 'asc').list();
    expect(counted[0].postCount).toBe(2);
    expect(counted[1].postCount).toBe(0);

    const publishers = await users
      .query()
      .whereHas('posts', (qb) => qb.where('published', true))
      .list();
    expect(publishers.map((u) => u.id)).toEqual([alice.id]);
    expect(Boolean(p1.published)).toBe(true);
  });

  it('enforces optimisticLock version checks and throws OptimisticLockError on conflict', async () => {
    const users = db.getRepository('DxUser');
    const u = await users.create({ name: 'Alice', email: 'alice@example.com' });
    expect(u.version).toBe(1);

    const updated = await users.update(u.id, { name: 'Alice v2', version: 1 });
    expect(updated.version).toBe(2);

    await expect(
      users.update(u.id, { name: 'Stale v1', version: 1 })
    ).rejects.toThrow(OptimisticLockError);
  });

  it('normalizes SQLite constraint errors into UniqueConstraintError, ForeignKeyError, and NotNullError', async () => {
    const users = db.getRepository('DxUser');
    const posts = db.getRepository('DxPost');

    await users.create({ name: 'Alice', email: 'unique@example.com' });
    await expect(
      users.create({ name: 'Alice 2', email: 'unique@example.com' })
    ).rejects.toThrow(UniqueConstraintError);

    await expect(
      posts.create({ user_id: 999999, title: 'Orphan' })
    ).rejects.toThrow(ForeignKeyError);

    // Bypass Zod to hit DB NOT NULL constraint
    const { normalizeDbError } = require('../../../core/orm');
    let rawErr = null;
    try {
      await db.knex('dx_users').insert({ email: 'noname@example.com' });
    } catch (e) {
      rawErr = normalizeDbError(e, 'DxUser');
    }
    expect(rawErr).toBeInstanceOf(NotNullError);
  });

  it('invokes onSlowQuery callback when configured', async () => {
    const users = db.getRepository('DxUser');
    await users.create({ name: 'SlowCheck', email: 'slow@example.com' });
    expect(slowQueries.length).toBeGreaterThan(0);
    expect(slowQueries[0]).toHaveProperty('sql');
    expect(slowQueries[0]).toHaveProperty('durationMs');
  });
});
