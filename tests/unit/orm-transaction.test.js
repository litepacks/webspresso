/**
 * ORM transaction helpers
 */
const { createTransactionContext, runTransaction } = require('../../core/orm/transaction');

describe('core/orm/transaction', () => {
  describe('createTransactionContext', () => {
    it('exposes trx and immutable scope helpers', () => {
      const trx = { tag: 'trx' };
      const ctx = createTransactionContext(trx);
      expect(ctx.trx).toBe(trx);
      expect(typeof ctx.createRepository).toBe('function');
      const scoped = ctx.forTenant('tenant-1');
      expect(scoped).not.toBe(ctx);
      expect(scoped.getScopeContext().tenantId).toBe('tenant-1');
      expect(ctx.getScopeContext().tenantId).toBeUndefined();
    });

    it('uses provided scopeContext when passed without mutating original', () => {
      const trx = {};
      const scope = { tenantId: 'preset' };
      const ctx = createTransactionContext(trx, scope);
      expect(ctx.getScopeContext().tenantId).toBe('preset');
      const other = ctx.forTenant('other');
      expect(other.getScopeContext().tenantId).toBe('other');
      expect(ctx.getScopeContext().tenantId).toBe('preset');
    });
  });

  describe('runTransaction', () => {
    it('runs callback inside knex.transaction', async () => {
      const knex = {
        transaction: async (fn) => fn({ mock: true }),
      };
      const out = await runTransaction(knex, (ctx) => {
        expect(ctx.trx).toEqual({ mock: true });
        return 'ok';
      });
      expect(out).toBe('ok');
    });

    it('forwards optional scopeContext', async () => {
      const knex = {
        transaction: async (fn) => fn({}),
      };
      const scope = { tenantId: 't9' };
      await runTransaction(
        knex,
        (ctx) => {
          expect(ctx.getScopeContext().tenantId).toBe('t9');
        },
        scope,
      );
    });
  });
});
