/**
 * Wave 1 P0 Contracts:
 * - WI-ORM-1: RLS & Tenant Fail-Closed Hardening
 * - WI-ORM-2: Transaction Immutability, Multi-DB ALS Isolation & Commit/Rollback Hooks
 */

const {
  createDatabase,
  defineModel,
  clearRegistry,
  zdb,
  onTransactionCommit,
  onTransactionRollback,
  getAmbientTransaction,
  hasAmbientTransaction,
} = require('../../../core/orm');
const txModule = require('../../../core/orm/transaction');
const { ForbiddenError } = require('../../../core/errors');

describe('WI-ORM-2: Transaction Immutability, Multi-DB ALS & Lifecycle Hooks', () => {
  let db1;
  let db2;

  beforeAll(async () => {
    clearRegistry();

    db1 = createDatabase({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      cache: false,
    });

    db2 = createDatabase({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      cache: false,
    });

    await db1.knex.schema.createTable('w2_items', (t) => {
      t.increments('id').primary();
      t.string('name').notNullable();
      t.integer('tenant_id').nullable();
      t.integer('user_id').nullable();
    });

    await db2.knex.schema.createTable('w2_audit', (t) => {
      t.increments('id').primary();
      t.string('event').notNullable();
    });

    defineModel({
      name: 'W2Item',
      table: 'w2_items',
      schema: {
        id: zdb.id(),
        name: zdb.string(),
        tenant_id: zdb.integer().nullable().optional(),
        user_id: zdb.integer().nullable().optional(),
      },
      scopes: { tenant: 'tenant_id' },
      rls: { userColumn: 'user_id' },
    });

    defineModel({
      name: 'W2Audit',
      table: 'w2_audit',
      schema: {
        id: zdb.id(),
        event: zdb.string(),
      },
    });
  });

  beforeEach(async () => {
    await db1.knex('w2_items').delete();
    await db2.knex('w2_audit').delete();
  });

  afterAll(async () => {
    await db1.destroy();
    await db2.destroy();
    clearRegistry();
  });

  it('exports onTransactionCommit and onTransactionRollback from both core/orm and core/orm/transaction', () => {
    expect(typeof onTransactionCommit).toBe('function');
    expect(typeof onTransactionRollback).toBe('function');
    expect(onTransactionCommit).toBe(txModule.onTransactionCommit);
    expect(onTransactionRollback).toBe(txModule.onTransactionRollback);
  });

  it('makes TransactionContext immutable for forTenant, forUser, withoutRls, and withoutTenant', async () => {
    await db1.knex('w2_items').insert([
      { name: 'T1-U1', tenant_id: 1, user_id: 10 },
      { name: 'T1-U2', tenant_id: 1, user_id: 20 },
      { name: 'T2-U1', tenant_id: 2, user_id: 10 },
    ]);

    await db1.transaction(async (trx) => {
      const baseScope = trx.getScopeContext();
      expect(baseScope.tenantId).toBeUndefined();
      expect(baseScope.user).toBeNull();
      expect(baseScope.rlsDisabled).toBe(false);
      expect(baseScope.tenantDisabled).toBe(false);

      const t1 = trx.forTenant(1);
      const t2 = trx.forTenant(2);
      const u10 = t1.forUser({ id: 10 });
      const u20 = t1.forUser({ id: 20 });
      const noRls = t1.withoutRls();
      const noTenant = trx.withoutTenant().withoutRls();

      // Original trx is completely untouched
      expect(trx.getScopeContext()).toEqual(baseScope);
      // Derived contexts are distinct instances with isolated scopes
      expect(t1).not.toBe(trx);
      expect(t2).not.toBe(t1);
      expect(u10).not.toBe(t1);
      expect(u20).not.toBe(u10);
      expect(noRls).not.toBe(t1);
      expect(noTenant).not.toBe(trx);

      expect(t1.getScopeContext().tenantId).toBe(1);
      expect(t2.getScopeContext().tenantId).toBe(2);
      expect(u10.getScopeContext().user).toEqual({ id: 10 });
      expect(u20.getScopeContext().user).toEqual({ id: 20 });
      expect(noRls.getScopeContext().rlsDisabled).toBe(true);
      expect(t1.getScopeContext().rlsDisabled).toBe(false);
      expect(noTenant.getScopeContext().tenantDisabled).toBe(true);

      // Verify actual query isolation using the derived contexts
      const rowsU10 = await u10.getRepository('W2Item').findAll();
      expect(rowsU10.map((r) => r.name)).toEqual(['T1-U1']);

      const rowsU20 = await u20.getRepository('W2Item').findAll();
      expect(rowsU20.map((r) => r.name)).toEqual(['T1-U2']);

      const rowsNoRlsT1 = await noRls.getRepository('W2Item').findAll();
      expect(rowsNoRlsT1.map((r) => r.name).sort()).toEqual(['T1-U1', 'T1-U2']);

      const rowsAll = await noTenant.getRepository('W2Item').findAll();
      expect(rowsAll).toHaveLength(3);
    });
  });

  it('isolates AsyncLocalStorage transactions per root Knex instance in multi-DB apps', async () => {
    const auditRepo = db2.getRepository('W2Audit');

    await expect(
      db1.transaction(async (trx1) => {
        expect(db1.hasActiveTransaction()).toBe(true);
        expect(db1.getAmbientTransaction()).toBe(trx1.trx);

        // db2 MUST NOT see db1's ambient transaction
        expect(db2.hasActiveTransaction()).toBe(false);
        expect(db2.getAmbientTransaction()).toBeNull();
        expect(hasAmbientTransaction(db1.knex)).toBe(true);
        expect(hasAmbientTransaction(db2.knex)).toBe(false);
        expect(getAmbientTransaction(db2.knex)).toBeNull();

        // Write to db1 (inside trx1) and db2 (auto-commit outside trx1)
        await trx1.forTenant(1).forUser({ id: 1 }).getRepository('W2Item').create({ name: 'WillRollback' });
        await auditRepo.create({ event: 'committed-on-db2' });

        // Force db1 rollback
        throw new Error('rollback db1');
      })
    ).rejects.toThrow('rollback db1');

    // db1 rolled back
    const db1Rows = await db1.knex('w2_items').select('*');
    expect(db1Rows).toHaveLength(0);

    // db2 was NOT hijacked by db1's transaction, so its write persisted
    const db2Rows = await db2.knex('w2_audit').select('*');
    expect(db2Rows).toHaveLength(1);
    expect(db2Rows[0].event).toBe('committed-on-db2');
  });

  it('supports concurrent/nested transactions across db1 and db2 independently', async () => {
    await db1.transaction(async (trx1) => {
      await trx1.forTenant(1).forUser({ id: 1 }).getRepository('W2Item').create({ name: 'DB1-Committed' });

      // Start and roll back a db2 transaction while inside db1's transaction
      await expect(
        db2.transaction(async (trx2) => {
          expect(db1.getAmbientTransaction()).toBe(trx1.trx);
          expect(db2.getAmbientTransaction()).toBe(trx2.trx);
          await db2.getRepository('W2Audit').create({ event: 'db2-rolled-back' });
          throw new Error('fail db2');
        })
      ).rejects.toThrow('fail db2');

      // db1 transaction is still active and healthy
      expect(db1.getAmbientTransaction()).toBe(trx1.trx);
      expect(db2.getAmbientTransaction()).toBeNull();
    });

    const db1Rows = await db1.knex('w2_items').select('*');
    expect(db1Rows).toHaveLength(1);
    expect(db1Rows[0].name).toBe('DB1-Committed');

    const db2Rows = await db2.knex('w2_audit').select('*');
    expect(db2Rows).toHaveLength(0);
  });

  it('fires afterCommit / onTransactionCommit on commit and afterRollback / onTransactionRollback on rollback', async () => {
    const events = [];

    // Outside transaction: onTransactionCommit runs immediately, onTransactionRollback is a no-op
    onTransactionCommit(() => events.push('outside-commit'));
    onTransactionRollback(() => events.push('outside-rollback'));
    expect(events).toEqual(['outside-commit']);
    events.length = 0;

    // 1. Committed transaction
    await db2.transaction(async (trx) => {
      trx.afterCommit(() => events.push('trx-afterCommit'));
      trx.forTenant(1).afterCommit(() => events.push('derived-afterCommit'));
      onTransactionCommit(() => events.push('ambient-commit'), db2.knex);
      trx.afterRollback(() => events.push('trx-afterRollback-should-not-run'));
      onTransactionRollback(() => events.push('ambient-rollback-should-not-run'), db2.knex);

      await db2.getRepository('W2Audit').create({ event: 'ok' });
      expect(events).toEqual([]); // Not fired yet before commit
    });

    expect(events).toEqual(['trx-afterCommit', 'derived-afterCommit', 'ambient-commit']);
    events.length = 0;

    // 2. Rolled-back transaction (also ensures rollback hook error does not mask original error)
    let capturedErr = null;
    await expect(
      db2.transaction(async (trx) => {
        trx.afterCommit(() => events.push('commit-should-not-run'));
        trx.afterRollback((err) => {
          capturedErr = err;
          events.push('trx-afterRollback');
        });
        trx.forTenant(9).afterRollback(() => {
          events.push('derived-afterRollback-throws');
          throw new Error('hook-boom');
        });
        onTransactionRollback(() => events.push('ambient-rollback'), db2.knex);

        await db2.getRepository('W2Audit').create({ event: 'rolled-back' });
        throw new Error('original-tx-failure');
      })
    ).rejects.toThrow('original-tx-failure');

    expect(capturedErr).toBeInstanceOf(Error);
    expect(capturedErr.message).toBe('original-tx-failure');
    expect(events).toEqual(['trx-afterRollback', 'derived-afterRollback-throws', 'ambient-rollback']);
  });

  it('handles nested savepoint afterCommit and afterRollback hooks accurately', async () => {
    const events = [];

    // Case A: Inner savepoint rolls back, outer commits
    await db2.transaction(async (outer) => {
      outer.afterCommit(() => events.push('outer-commit'));
      outer.afterRollback(() => events.push('outer-rollback'));

      await expect(
        outer.transaction(async (inner) => {
          inner.afterCommit(() => events.push('inner-fail-commit'));
          inner.afterRollback(() => events.push('inner-fail-rollback'));
          throw new Error('savepoint-fail');
        })
      ).rejects.toThrow('savepoint-fail');

      await outer.transaction(async (innerOk) => {
        innerOk.afterCommit(() => events.push('inner-ok-commit'));
        innerOk.afterRollback(() => events.push('inner-ok-rollback'));
      });
    });

    expect(events).toEqual(['inner-fail-rollback', 'outer-commit', 'inner-ok-commit']);
    events.length = 0;

    // Case B: Inner savepoint succeeds, then outer rolls back -> inner's afterRollback MUST run
    await expect(
      db2.transaction(async (outer) => {
        outer.afterCommit(() => events.push('outer-commit'));
        outer.afterRollback(() => events.push('outer-rollback'));

        await outer.transaction(async (innerOk) => {
          innerOk.afterCommit(() => events.push('inner-ok-commit'));
          innerOk.afterRollback(() => events.push('inner-ok-rollback'));
        });

        throw new Error('outer-fail');
      })
    ).rejects.toThrow('outer-fail');

    expect(events).toEqual(['outer-rollback', 'inner-ok-rollback']);
  });
});

describe('WI-ORM-1: RLS & Multi-Tenant Fail-Closed Hardening', () => {
  let db;

  beforeAll(async () => {
    clearRegistry();

    db = createDatabase({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      cache: false,
    });

    await db.knex.schema.createTable('w1_articles', (t) => {
      t.increments('id').primary();
      t.integer('tenant_id').notNullable();
      t.integer('user_id').notNullable();
      t.string('slug').notNullable().unique();
      t.string('title').notNullable();
      t.string('status').defaultTo('draft');
      t.integer('views').defaultTo(0);
      t.integer('locked_counter').defaultTo(0);
      t.timestamp('deleted_at').nullable();
    });

    await db.knex.schema.createTable('w1_tenant_only', (t) => {
      t.increments('id').primary();
      t.integer('tenant_id').notNullable();
      t.string('name').notNullable();
      t.integer('score').defaultTo(0);
    });

    await db.knex.schema.createTable('w1_readonly_docs', (t) => {
      t.increments('id').primary();
      t.integer('user_id').notNullable();
      t.integer('views').defaultTo(0);
    });

    defineModel({
      name: 'W1Article',
      table: 'w1_articles',
      schema: {
        id: zdb.id(),
        tenant_id: zdb.integer().optional(),
        user_id: zdb.integer().optional(),
        slug: zdb.string(),
        title: zdb.string(),
        status: zdb.string().optional(),
        views: zdb.integer().optional(),
        locked_counter: zdb.integer().optional(),
        deleted_at: zdb.datetime().nullable().optional(),
      },
      softDelete: true,
      rls: {
        tenantColumn: 'tenant_id',
        userColumn: 'user_id',
        read: () => ({ status: 'published' }),
        update: () => ({ status: 'draft' }),
        validateUpdate: (_user, data) => !('locked_counter' in data),
      },
    });

    defineModel({
      name: 'W1TenantOnly',
      table: 'w1_tenant_only',
      schema: {
        id: zdb.id(),
        tenant_id: zdb.integer(),
        name: zdb.string(),
        score: zdb.integer().optional(),
      },
      scopes: { tenant: 'tenant_id' },
    });

    defineModel({
      name: 'W1ReadOnlyDoc',
      table: 'w1_readonly_docs',
      schema: {
        id: zdb.id(),
        user_id: zdb.integer(),
        views: zdb.integer().optional(),
      },
      rls: {
        userColumn: 'user_id',
        update: false,
      },
    });
  });

  beforeEach(async () => {
    await db.knex('w1_articles').delete();
    await db.knex('w1_tenant_only').delete();
    await db.knex('w1_readonly_docs').delete();
  });

  afterAll(async () => {
    await db.destroy();
    clearRegistry();
  });

  it('ALWAYS ANDs rls.tenantColumn and rls.userColumn with action/generic RLS rules', async () => {
    await db.knex('w1_articles').insert([
      { tenant_id: 1, user_id: 10, slug: 't1-u10-pub', title: 'T1 U10 Pub', status: 'published' },
      { tenant_id: 1, user_id: 10, slug: 't1-u10-draft', title: 'T1 U10 Draft', status: 'draft' },
      { tenant_id: 1, user_id: 20, slug: 't1-u20-pub', title: 'T1 U20 Pub', status: 'published' },
      { tenant_id: 2, user_id: 10, slug: 't2-u10-pub', title: 'T2 U10 Pub', status: 'published' },
    ]);

    const repo = db.getRepository('W1Article');

    // User 10 in Tenant 1: must match status='published' AND user_id=10 AND tenant_id=1
    const visible = await repo.forUser({ id: 10, tenantId: 1 }).findAll();
    expect(visible.map((r) => r.slug)).toEqual(['t1-u10-pub']);

    // Missing tenant fails closed even though rls.read returns { status: 'published' }
    const noTenant = await repo.forUser({ id: 10 }).findAll();
    expect(noTenant).toHaveLength(0);

    // Unauthenticated fails closed
    const guest = await repo.forUser(null).findAll();
    expect(guest).toHaveLength(0);
  });

  it('fails closed on model.scopes.tenant when tenantId is undefined unless withoutTenant() is called', async () => {
    await db.knex('w1_tenant_only').insert([
      { tenant_id: 1, name: 'Alpha', score: 10 },
      { tenant_id: 2, name: 'Beta', score: 20 },
    ]);

    const repo = db.getRepository('W1TenantOnly');

    // Fail-closed by default when tenantId is undefined
    expect(await repo.findAll()).toHaveLength(0);
    expect(await repo.query().list()).toHaveLength(0);
    expect(await repo.count()).toBe(0);
    expect(await repo.query().update({ score: 999 })).toBe(0);
    expect(await repo.query().delete()).toBe(0);

    // Scoped to tenant 1
    const t1Rows = await repo.forTenant(1).findAll();
    expect(t1Rows.map((r) => r.name)).toEqual(['Alpha']);

    // Explicit opt-out via QueryBuilder.withoutTenant(), repo.withoutTenant(), and db.withoutTenant()
    const qbAll = await repo.query().withoutTenant().orderBy('tenant_id', 'asc').list();
    expect(qbAll.map((r) => r.name)).toEqual(['Alpha', 'Beta']);

    const repoAll = await repo.withoutTenant().findAll();
    expect(repoAll).toHaveLength(2);

    const dbAll = await db.withoutTenant().query('W1TenantOnly').list();
    expect(dbAll).toHaveLength(2);
  });

  it('hardens upsert/upsertBatch: strips ownership columns on object-form updateColumns', async () => {
    const repo = db.getRepository('W1Article').forUser({ id: 10, tenantId: 1 });
    await repo.create({ slug: 'own-doc', title: 'Initial', status: 'draft' });

    // Attempt to hijack user_id and tenant_id via object-form updateColumns
    await repo.upsert(
      { slug: 'own-doc', title: 'Updated', status: 'draft' },
      'slug',
      { title: 'Updated via Object', user_id: 999, tenant_id: 888 }
    );

    const row = await db.knex('w1_articles').where('slug', 'own-doc').first();
    expect(row.title).toBe('Updated via Object');
    expect(row.user_id).toBe(10);
    expect(row.tenant_id).toBe(1);
  });

  it('hardens upsert/upsertBatch: enforces custom RLS update rules and softDelete on conflicts', async () => {
    const repo = db.getRepository('W1Article').forUser({ id: 10, tenantId: 1 });

    // 1. Published row violates rls.update (status: 'draft') -> conflict must throw ForbiddenError
    await db.knex('w1_articles').insert({
      tenant_id: 1,
      user_id: 10,
      slug: 'published-doc',
      title: 'Published',
      status: 'published',
    });

    await expect(
      repo.upsert({ slug: 'published-doc', title: 'Overwrite Attempt', status: 'draft' }, 'slug')
    ).rejects.toThrow(ForbiddenError);

    const stillPublished = await db.knex('w1_articles').where('slug', 'published-doc').first();
    expect(stillPublished.title).toBe('Published');

    // 2. Soft-deleted draft row -> conflict must throw ForbiddenError under default softDelete scope
    await db.knex('w1_articles').insert({
      tenant_id: 1,
      user_id: 10,
      slug: 'trashed-doc',
      title: 'Trashed',
      status: 'draft',
      deleted_at: new Date(),
    });

    await expect(
      repo.upsert({ slug: 'trashed-doc', title: 'Revive Attempt', status: 'draft' }, 'slug')
    ).rejects.toThrow(ForbiddenError);

    const stillTrashed = await db.knex('w1_articles').where('slug', 'trashed-doc').first();
    expect(stillTrashed.title).toBe('Trashed');
  });

  it('hardens upsertBatch: skips empty existingQuery and uses whereIn for single targetCol', async () => {
    const executedSql = [];
    const listener = (q) => {
      if (q && q.sql) executedSql.push(q.sql);
    };
    db.knex.on('query', listener);

    try {
      const repo = db.getRepository('W1Article').forUser({ id: 10, tenantId: 1 });

      // 1. Upsert on default primaryKey ('id') when rows have NO id -> must NOT run SELECT conflict check
      executedSql.length = 0;
      await repo.upsertBatch([
        { slug: 'no-id-1', title: 'No ID 1', status: 'draft' },
        { slug: 'no-id-2', title: 'No ID 2', status: 'draft' },
      ]);
      const selectQueriesNoId = executedSql.filter((s) => /^\s*select\b/i.test(s));
      expect(selectQueriesNoId).toHaveLength(0);

      // 2. Upsert on single targetCol ('slug') -> must use `in (?, ?)` rather than `or`
      executedSql.length = 0;
      await repo.upsertBatch(
        [
          { slug: 'no-id-1', title: 'Updated 1', status: 'draft' },
          { slug: 'no-id-2', title: 'Updated 2', status: 'draft' },
        ],
        'slug'
      );
      const selectQueriesSingleTarget = executedSql.filter((s) => /^\s*select\b/i.test(s));
      expect(selectQueriesSingleTarget.length).toBeGreaterThan(0);
      expect(selectQueriesSingleTarget[0].toLowerCase()).toContain(' in ');
      expect(selectQueriesSingleTarget[0].toLowerCase()).not.toContain(' or ');
    } finally {
      db.knex.off('query', listener);
    }
  });

  it('enforces checkUpdateRls on increment and decrement (rls.update=false, ownership cols, validateUpdate)', async () => {
    const [roId] = await db.knex('w1_readonly_docs').insert({ user_id: 1, views: 5 });
    const roRepo = db.getRepository('W1ReadOnlyDoc').forUser({ id: 1 });

    // rls.update === false -> increment & decrement rejected
    await expect(roRepo.increment(roId, 'views', 1)).rejects.toThrow(ForbiddenError);
    await expect(roRepo.decrement(roId, 'views', 1)).rejects.toThrow(ForbiddenError);
    await expect(roRepo.query().where('id', roId).increment('views', 1)).rejects.toThrow(ForbiddenError);

    // Ownership column reassignment via increment/decrement (even when delta === user.id!)
    const [artId] = await db.knex('w1_articles').insert({
      tenant_id: 1,
      user_id: 1,
      slug: 'inc-test',
      title: 'Inc Test',
      status: 'draft',
      views: 10,
      locked_counter: 0,
    });
    const artRepo = db.getRepository('W1Article').forUser({ id: 1, tenantId: 1 });

    await expect(artRepo.increment(artId, 'user_id', 1)).rejects.toThrow(ForbiddenError);
    await expect(artRepo.decrement(artId, 'tenant_id', 1)).rejects.toThrow(ForbiddenError);

    // Custom validateUpdate rejects locked_counter
    await expect(artRepo.increment(artId, 'locked_counter', 1)).rejects.toThrow(ForbiddenError);
    await expect(artRepo.decrement(artId, 'locked_counter', 1)).rejects.toThrow(ForbiddenError);

    // Allowed column increment/decrement works
    const incRes = await artRepo.query().where('id', artId).increment('views', 5);
    expect(incRes).toBe(1);
    const decRes = await artRepo.query().where('id', artId).decrement('views', 2);
    expect(decRes).toBe(1);
    const afterArt = await db.knex('w1_articles').where('id', artId).first();
    expect(afterArt.views).toBe(13);

    // model.scopes.tenant column reassignment via increment/decrement rejected
    const [tId] = await db.knex('w1_tenant_only').insert({ tenant_id: 1, name: 'T1', score: 5 });
    const tRepo = db.getRepository('W1TenantOnly').forTenant(1);
    await expect(tRepo.increment(tId, 'tenant_id', 1)).rejects.toThrow(ForbiddenError);
    await expect(tRepo.decrement(tId, 'tenant_id', 1)).rejects.toThrow(ForbiddenError);
  });
});
