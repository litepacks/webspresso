'use strict';

/**
 * Wave 1 Track D Regression Tests (WI-CORE-7, WI-CORE-8, WI-CORE-9)
 * - WI-CORE-7: Multi-DB ALS isolation in transactional services + afterRollbackCallbacks execution
 * - WI-CORE-8: Outer ALS context preservation in executeService() + useTransaction() -> useService() propagation
 * - WI-CORE-9: Built-in queue services enforce auth: 'admin'
 *
 * @vitest-environment node
 */

const {
  createDatabase,
  defineModel,
  zdb,
  UnauthorizedError,
  ForbiddenError,
} = require('../../../../index');
const { clearRegistry } = require('../../../../core/orm/model');
const {
  onTransactionCommit,
  onTransactionRollback,
  hasAmbientTransaction,
} = require('../../../../core/orm/transaction');
const { createServiceRegistry } = require('../../../../core/services');
const { createQueueServices } = require('../../../../core/services/builtins/queue');
const { QueueManager, MemoryQueueAdapter } = require('../../../../core/queue');
const {
  runWithContext,
  getContext,
  useDb,
  useReq,
  useRes,
  useLogger,
  useUser,
  useService,
  useTransaction,
} = require('../../../../core/context/request');

describe('Wave 1 Track D: Core Async, Transactions, Context & Queue Auth', () => {
  describe('WI-CORE-7: Transactional service multi-DB ALS isolation & afterRollbackCallbacks', () => {
    let dbA;
    let dbB;

    beforeEach(async () => {
      clearRegistry();
      dbA = createDatabase({
        client: 'better-sqlite3',
        connection: { filename: ':memory:' },
        useNullAsDefault: true,
      });
      dbB = createDatabase({
        client: 'better-sqlite3',
        connection: { filename: ':memory:' },
        useNullAsDefault: true,
      });

      defineModel({
        name: 'ItemA',
        table: 'items_a',
        schema: { id: zdb.id(), title: zdb.string() },
      });
      defineModel({
        name: 'ItemB',
        table: 'items_b',
        schema: { id: zdb.id(), title: zdb.string() },
      });

      await dbA.knex.schema.createTable('items_a', (t) => {
        t.increments('id');
        t.string('title');
      });
      await dbB.knex.schema.createTable('items_b', (t) => {
        t.increments('id');
        t.string('title');
      });
    });

    afterEach(async () => {
      await dbA.knex.destroy();
      await dbB.knex.destroy();
      clearRegistry();
    });

    it('starts an isolated transaction on DB B even while an ambient transaction is active on DB A', async () => {
      const registry = createServiceRegistry();
      let dbBAmbientInside = false;
      let dbBTrxDistinct = false;

      registry.register('dbB.failingWrite', {
        transaction: true,
        async handler(input, ctx) {
          dbBAmbientInside = hasAmbientTransaction(dbB.knex);
          dbBTrxDistinct = Boolean(ctx.trx && ctx.trx !== dbA.knex);
          await ctx.db.getRepository('ItemB').create({ title: input.title });
          throw new Error('DB B failure');
        },
      });

      registry.register('dbA.outerWork', {
        transaction: true,
        async handler(input, ctx) {
          await ctx.db.getRepository('ItemA').create({ title: 'committed-A' });

          // Call a transactional service targeting DB B while DB A's transaction is active
          await expect(
            registry.call('dbB.failingWrite', { title: 'rolled-back-B' }, { db: dbB })
          ).rejects.toThrow('DB B failure');

          return { ok: true };
        },
      });

      const result = await registry.call('dbA.outerWork', {}, { db: dbA });
      expect(result).toEqual({ ok: true });
      expect(dbBAmbientInside).toBe(true);
      expect(dbBTrxDistinct).toBe(true);

      // DB A committed its row, while DB B rolled back its failed transaction
      const rowsA = await dbA.knex('items_a').select('*');
      const rowsB = await dbB.knex('items_b').select('*');
      expect(rowsA.map((r) => r.title)).toEqual(['committed-A']);
      expect(rowsB).toEqual([]);
    });

    it('also isolates DB B transactional service when called inside dbA.transaction()', async () => {
      const registry = createServiceRegistry();

      registry.register('dbB.fail', {
        transaction: true,
        async handler(input, ctx) {
          await ctx.db.getRepository('ItemB').create({ title: 'should-rollback' });
          throw new Error('boom-B');
        },
      });

      await dbA.transaction(async (trxA) => {
        await trxA.getRepository('ItemA').create({ title: 'keep-A' });
        await expect(
          registry.call('dbB.fail', {}, { db: dbB })
        ).rejects.toThrow('boom-B');
      });

      expect((await dbA.knex('items_a').select('*')).map((r) => r.title)).toEqual(['keep-A']);
      expect(await dbB.knex('items_b').select('*')).toEqual([]);
    });

    it('executes afterRollbackCallbacks (and not afterCommit) when a transactional service fails', async () => {
      const registry = createServiceRegistry();
      const events = [];

      registry.register('tx.rollbackTest', {
        transaction: true,
        async handler(input, ctx) {
          onTransactionCommit(() => events.push('ambient-commit-should-not-run'));
          onTransactionRollback((err) => events.push(`ambient-rollback:${err.message}`));
          ctx.afterCommit(() => events.push('ctx-commit-should-not-run'));
          ctx.afterRollback((err) => events.push(`ctx-rollback:${err.message}`));
          ctx.db.afterRollback(() => {
            events.push('db-rollback-throws');
            throw new Error('secondary rollback error');
          });

          await ctx.db.getRepository('ItemA').create({ title: 'temp' });
          throw new Error('primary-failure');
        },
      });

      await expect(
        registry.call('tx.rollbackTest', {}, { db: dbA })
      ).rejects.toThrow('primary-failure');

      expect(events).toEqual([
        'ambient-rollback:primary-failure',
        'ctx-rollback:primary-failure',
        'db-rollback-throws',
      ]);
      expect(await dbA.knex('items_a').select('*')).toEqual([]);
    });

    it('executes afterCommitCallbacks (and not afterRollback) when a transactional service commits', async () => {
      const registry = createServiceRegistry();
      const events = [];

      registry.register('tx.commitTest', {
        transaction: true,
        async handler(input, ctx) {
          onTransactionCommit(() => events.push('ambient-commit'));
          onTransactionRollback(() => events.push('ambient-rollback-should-not-run'));
          ctx.afterCommit(() => events.push('ctx-commit'));
          ctx.afterRollback(() => events.push('ctx-rollback-should-not-run'));

          await ctx.db.getRepository('ItemA').create({ title: 'saved' });
          return { saved: true };
        },
      });

      const res = await registry.call('tx.commitTest', {}, { db: dbA });
      expect(res).toEqual({ saved: true });
      expect(events).toEqual(['ambient-commit', 'ctx-commit']);
      expect((await dbA.knex('items_a').select('*')).map((r) => r.title)).toEqual(['saved']);
    });
  });

  describe('WI-CORE-8: Outer ALS context preservation & useTransaction() -> useService() propagation', () => {
    let db;

    beforeEach(async () => {
      clearRegistry();
      db = createDatabase({
        client: 'better-sqlite3',
        connection: { filename: ':memory:' },
        useNullAsDefault: true,
      });

      defineModel({
        name: 'Ledger',
        table: 'ledgers',
        schema: { id: zdb.id(), entry: zdb.string() },
      });

      await db.knex.schema.createTable('ledgers', (t) => {
        t.increments('id');
        t.string('entry');
      });
    });

    afterEach(async () => {
      await db.knex.destroy();
      clearRegistry();
    });

    it('preserves outer ALS fields (req, res, logger, user, traceId) inside executeService()', async () => {
      const registry = createServiceRegistry();
      const req = { url: '/api/orders', method: 'POST' };
      const res = { statusCode: 200 };
      const logger = { debug: vi.fn(), info: vi.fn(), error: vi.fn() };
      const user = { id: 77, role: 'editor' };
      const traceId = 'trace-xyz-999';

      let captured = null;

      registry.register('audit.inspect', {
        async handler(input, ctx) {
          captured = {
            ctxReq: ctx.req,
            ctxRes: ctx.res,
            ctxLogger: ctx.logger,
            ctxUser: ctx.user,
            ctxTraceId: ctx.traceId,
            ctxExtra: ctx.extra,
            hookReq: useReq(),
            hookRes: useRes(),
            hookLogger: useLogger(),
            hookUser: useUser(),
            hookTraceId: getContext().traceId,
            hookDb: useDb(),
          };
          return { ok: true };
        },
      });

      const outerStore = { req, res, logger, user, traceId, db };
      await runWithContext(outerStore, async () => {
        // Explicit ctx only supplies { extra: 'custom' } — outer ALS fields must not be dropped
        await registry.call('audit.inspect', {}, { extra: 'custom' });

        // Outer store must remain intact and unmutated
        expect(getContext()).toBe(outerStore);
        expect(outerStore.extra).toBeUndefined();
      });

      expect(captured.ctxReq).toBe(req);
      expect(captured.ctxRes).toBe(res);
      expect(captured.ctxLogger).toBe(logger);
      expect(captured.ctxUser).toBe(user);
      expect(captured.ctxTraceId).toBe(traceId);
      expect(captured.ctxExtra).toBe('custom');
      expect(captured.hookReq).toBe(req);
      expect(captured.hookRes).toBe(res);
      expect(captured.hookLogger).toBe(logger);
      expect(captured.hookUser).toBe(user);
      expect(captured.hookTraceId).toBe(traceId);
      expect(captured.hookDb).toBe(db);
    });

    it('propagates txDb and trx cleanly when calling useService() inside useTransaction()', async () => {
      const registry = createServiceRegistry();
      let seenTrxInChild = null;
      let seenUseDbMatchesCtxDb = false;

      registry.register('ledger.append', {
        async handler(input, ctx) {
          seenTrxInChild = ctx.trx;
          seenUseDbMatchesCtxDb = useDb() === ctx.db;
          return ctx.db.getRepository('Ledger').create({ entry: input.entry });
        },
      });

      registry.register('ledger.orchestrate', {
        async handler(input) {
          return useTransaction(async () => {
            await useService('ledger.append', { entry: input.entry });
            if (input.shouldFail) {
              throw new Error('rollback-orchestration');
            }
            return { committed: true };
          });
        },
      });

      // 1. Failing useTransaction must roll back writes performed inside useService()
      await expect(
        registry.call('ledger.orchestrate', { entry: 'uncommitted-row', shouldFail: true }, { db })
      ).rejects.toThrow('rollback-orchestration');

      expect(seenTrxInChild).toBeTruthy();
      expect(seenUseDbMatchesCtxDb).toBe(true);
      expect(await db.knex('ledgers').select('*')).toEqual([]);

      // 2. Succeeding useTransaction commits writes performed inside useService()
      const okRes = await registry.call(
        'ledger.orchestrate',
        { entry: 'committed-row', shouldFail: false },
        { db }
      );
      expect(okRes).toEqual({ committed: true });
      expect((await db.knex('ledgers').select('*')).map((r) => r.entry)).toEqual(['committed-row']);
    });

    it('propagates txDb and trx when useTransaction() wraps useService() from an HTTP-like context', async () => {
      const registry = createServiceRegistry();

      registry.register('ledger.add', {
        async handler(input, ctx) {
          expect(ctx.trx).toBeTruthy();
          await ctx.db.getRepository('Ledger').create({ entry: input.entry });
          return { added: true };
        },
      });

      const req = {
        db,
        service: (name, input, opts) => registry.call(name, input, opts?.ctx || { req, db }, opts),
      };

      await expect(
        runWithContext({ req, db, service: req.service }, async () => {
          await useTransaction(async () => {
            await useService('ledger.add', { entry: 'http-rolled-back' });
            throw new Error('abort-http-tx');
          });
        })
      ).rejects.toThrow('abort-http-tx');

      expect(await db.knex('ledgers').select('*')).toEqual([]);
    });
  });

  describe('WI-CORE-9: Built-in queue services enforce auth: "admin"', () => {
    let queueManager;
    let registry;

    beforeEach(() => {
      queueManager = new QueueManager({
        adapter: new MemoryQueueAdapter(),
        autoStart: false,
      });
      registry = createServiceRegistry();
      const queueServices = createQueueServices({ queueManager });
      for (const [name, def] of Object.entries(queueServices)) {
        registry.register(name, def);
      }
    });

    afterEach(async () => {
      await queueManager.drain(50);
    });

    const guardedServices = [
      { name: 'queue.stats', input: {} },
      { name: 'queue.list', input: {} },
      { name: 'queue.get', input: { id: 'job-1' } },
      { name: 'queue.retry', input: { id: 'job-1' } },
      { name: 'queue.bulk-retry', input: { ids: ['job-1'] } },
      { name: 'queue.dispatch', input: { name: 'email.send', data: { to: 'a@b.com' } } },
    ];

    it('declares auth: "admin" on all exposed built-in queue services', () => {
      const svcs = createQueueServices({ queueManager });
      for (const svcName of [
        'queue.dispatch',
        'queue.retry',
        'queue.bulk-retry',
        'queue.list',
        'queue.get',
        'queue.stats',
        'queue.cancel',
        'queue.clean',
        'queue.purge',
        'queue.pause',
        'queue.resume',
      ]) {
        expect(svcs[svcName].auth).toBe('admin');
      }
    });

    it('rejects unauthenticated callers with UnauthorizedError', async () => {
      for (const { name, input } of guardedServices) {
        await expect(registry.call(name, input, {})).rejects.toThrow(UnauthorizedError);
      }
    });

    it('rejects authenticated non-admin callers with ForbiddenError', async () => {
      const regularUserCtx = { user: { id: 10, role: 'user' } };
      for (const { name, input } of guardedServices) {
        await expect(registry.call(name, input, regularUserCtx)).rejects.toThrow(ForbiddenError);
      }
    });

    it('allows admin callers and internal skipAuth callers', async () => {
      const adminCtx = { user: { id: 1, role: 'admin' } };

      const dispatched = await registry.call(
        'queue.dispatch',
        { name: 'report.build', data: { id: 1 } },
        adminCtx
      );
      expect(dispatched.id).toBeDefined();

      const stats = await registry.call('queue.stats', {}, adminCtx);
      expect(stats.total).toBe(1);

      const list = await registry.call('queue.list', {}, adminCtx);
      expect(list.total).toBe(1);

      const fetched = await registry.call('queue.get', { id: dispatched.id }, adminCtx);
      expect(fetched.name).toBe('report.build');

      const retried = await registry.call('queue.retry', { id: dispatched.id }, adminCtx);
      expect(retried).toBeDefined();

      const bulkRetried = await registry.call('queue.bulk-retry', { ids: [dispatched.id] }, adminCtx);
      expect(bulkRetried).toBeDefined();

      // Internal/system callers can still invoke with skipAuth: true
      const systemStats = await registry.call('queue.stats', {}, {}, { skipAuth: true });
      expect(systemStats.total).toBeGreaterThanOrEqual(1);
    });
  });
});
