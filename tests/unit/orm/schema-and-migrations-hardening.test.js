import { describe, it, expect, vi, beforeEach, afterAll, beforeAll } from 'vitest';
import knex from 'knex';
import fs from 'fs';
import os from 'os';
import path from 'path';

const {
  zdb,
  defineModel,
  clearRegistry,
  extractColumnsFromSchema,
} = require('../../../core/orm');
const {
  runCloudMigration,
  inspectMigrationLock,
  DEFAULT_STALE_LOCK_THRESHOLD_MS,
} = require('../../../core/orm/migrate-cloud');
const { createMigrationManager } = require('../../../core/orm/migrations');
const {
  scaffoldMigration,
  scaffoldAlterMigration,
  scaffoldDropMigration,
  generateColumnLine,
  toJsSingleQuotedString,
} = require('../../../core/orm/migrations/scaffold');
const {
  diffSchema,
  makeMigrations,
} = require('../../../core/orm/migrations/diff');

describe('WI-ORM-5: Cloud Migration Lock Safety & Scaffold/Diff Hardening', () => {
  describe('runCloudMigration & inspectMigrationLock safety', () => {
    function createMockKnex({ lockRow, dialect = 'better-sqlite3', rawImpl } = {}) {
      const forceFreeMigrationsLock = vi.fn().mockResolvedValue(true);
      const latest = vi.fn().mockResolvedValue([2, ['02_next.js']]);
      const list = vi.fn().mockResolvedValue([['01_init.js'], ['02_next.js']]);
      const raw = vi.fn(rawImpl || (async () => ({ rows: [] })));

      const mock = Object.assign(
        () => ({
          first: vi.fn().mockResolvedValue(lockRow),
        }),
        {
          client: dialect ? { config: { client: dialect } } : undefined,
          raw,
          schema: {
            hasTable: vi.fn().mockResolvedValue(true),
          },
          migrate: {
            list,
            latest,
            forceFreeMigrationsLock,
          },
        }
      );

      return { mock, forceFreeMigrationsLock, latest, raw };
    }

    it('defaults unlockIfStale to false and does not touch stale locks unless opted in', async () => {
      const oldTs = new Date(Date.now() - DEFAULT_STALE_LOCK_THRESHOLD_MS - 60_000).toISOString();
      const { mock, forceFreeMigrationsLock } = createMockKnex({
        lockRow: { is_locked: 1, locked_at: oldTs },
      });

      await runCloudMigration(mock, { waitForDb: false });
      expect(forceFreeMigrationsLock).not.toHaveBeenCalled();
    });

    it('refuses to break a fresh lock (age <= staleLockThresholdMs) unless forceUnlock is true', async () => {
      const freshTs = new Date(Date.now() - 5_000).toISOString();
      const { mock, forceFreeMigrationsLock } = createMockKnex({
        lockRow: { is_locked: 1, locked_at: freshTs },
      });

      const logs = [];
      await runCloudMigration(mock, {
        waitForDb: false,
        unlockIfStale: true,
        staleLockThresholdMs: 60_000,
        logger: (m) => logs.push(m),
      });

      expect(forceFreeMigrationsLock).not.toHaveBeenCalled();
      expect(logs.some((l) => l.includes('lease_fresh'))).toBe(true);

      // Now force break it
      await runCloudMigration(mock, {
        waitForDb: false,
        unlockIfStale: true,
        staleLockThresholdMs: 60_000,
        forceUnlock: true,
        logger: (m) => logs.push(m),
      });

      expect(forceFreeMigrationsLock).toHaveBeenCalledTimes(1);
    });

    it('releases a stale lock when lease age exceeds staleLockThresholdMs', async () => {
      const staleTs = new Date(Date.now() - 120_000).toISOString();
      const { mock, forceFreeMigrationsLock } = createMockKnex({
        lockRow: { is_locked: 1, locked_at: staleTs },
      });

      await runCloudMigration(mock, {
        waitForDb: false,
        unlockIfStale: true,
        staleLockThresholdMs: 60_000,
      });

      expect(forceFreeMigrationsLock).toHaveBeenCalledTimes(1);
    });

    it('uses PostgreSQL advisory lock when lock row has no timestamp', async () => {
      // Case 1: advisory lock is held by another runner -> refuse to unlock
      const held = createMockKnex({
        lockRow: { is_locked: 1 },
        dialect: 'pg',
        rawImpl: async (sql) => {
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: false }] };
          return { rows: [] };
        },
      });

      await runCloudMigration(held.mock, {
        waitForDb: false,
        unlockIfStale: true,
      });
      expect(held.forceFreeMigrationsLock).not.toHaveBeenCalled();

      // Case 2: advisory lock is free -> safe to unlock, and advisory lock is acquired & released around latest()
      const free = createMockKnex({
        lockRow: { is_locked: 1 },
        dialect: 'pg',
        rawImpl: async (sql) => {
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
          return { rows: [] };
        },
      });

      await runCloudMigration(free.mock, {
        waitForDb: false,
        unlockIfStale: true,
      });
      expect(free.forceFreeMigrationsLock).toHaveBeenCalledTimes(1);
      expect(free.raw).toHaveBeenCalledWith(
        expect.stringContaining('pg_advisory_unlock'),
        expect.any(Array)
      );
    });

    it('uses MySQL advisory lock when lock row has no timestamp', async () => {
      const held = createMockKnex({
        lockRow: { is_locked: 1 },
        dialect: 'mysql2',
        rawImpl: async (sql) => {
          if (sql.includes('GET_LOCK')) return [[{ acquired: 0 }]];
          return [[]];
        },
      });

      await runCloudMigration(held.mock, { waitForDb: false, unlockIfStale: true });
      expect(held.forceFreeMigrationsLock).not.toHaveBeenCalled();

      const free = createMockKnex({
        lockRow: { is_locked: 1 },
        dialect: 'mysql2',
        rawImpl: async (sql) => {
          if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
          return [[]];
        },
      });

      await runCloudMigration(free.mock, { waitForDb: false, unlockIfStale: true });
      expect(free.forceFreeMigrationsLock).toHaveBeenCalledTimes(1);
    });

    it('refuses to break unverifiable lock on SQLite without forceUnlock', async () => {
      const { mock, forceFreeMigrationsLock } = createMockKnex({
        lockRow: { is_locked: 1 },
        dialect: 'better-sqlite3',
      });

      await runCloudMigration(mock, { waitForDb: false, unlockIfStale: true });
      expect(forceFreeMigrationsLock).not.toHaveBeenCalled();

      await runCloudMigration(mock, { waitForDb: false, unlockIfStale: true, force: true });
      expect(forceFreeMigrationsLock).toHaveBeenCalledTimes(1);
    });

    it('inspectMigrationLock returns not_locked when is_locked is 0', async () => {
      const { mock } = createMockKnex({ lockRow: { is_locked: 0 } });
      const res = await inspectMigrationLock(mock);
      expect(res.locked).toBe(false);
      expect(res.reason).toBe('not_locked');
    });
  });

  describe('MigrationManager.unlock({ force?, staleLockThresholdMs? })', () => {
    function createManagerWithLock({ lockRow, dialect = 'better-sqlite3', rawImpl } = {}) {
      const forceFreeMigrationsLock = vi.fn().mockResolvedValue(true);
      const mockKnex = Object.assign(
        () => ({
          first: vi.fn().mockResolvedValue(lockRow),
        }),
        {
          client: dialect ? { config: { client: dialect } } : undefined,
          raw: vi.fn(rawImpl || (async () => ({ rows: [] }))),
          schema: {
            hasTable: vi.fn().mockResolvedValue(true),
          },
          migrate: {
            forceFreeMigrationsLock,
          },
        }
      );

      const manager = createMigrationManager(mockKnex, {
        directory: './migrations',
        tableName: 'knex_migrations',
      });

      return { manager, forceFreeMigrationsLock };
    }

    it('returns unlocked: false when lock is not held', async () => {
      const { manager, forceFreeMigrationsLock } = createManagerWithLock({
        lockRow: { is_locked: 0 },
      });

      const res = await manager.unlock();
      expect(res).toEqual({ unlocked: false, reason: 'not_locked' });
      expect(forceFreeMigrationsLock).not.toHaveBeenCalled();
    });

    it('throws on fresh lock unless { force: true } is passed', async () => {
      const { manager, forceFreeMigrationsLock } = createManagerWithLock({
        lockRow: { is_locked: 1, locked_at: new Date().toISOString() },
      });

      await expect(manager.unlock({ staleLockThresholdMs: 60_000 })).rejects.toThrow(
        /still fresh.*force: true/i
      );
      expect(forceFreeMigrationsLock).not.toHaveBeenCalled();

      const forced = await manager.unlock({ force: true });
      expect(forced).toEqual({ unlocked: true, reason: 'forced' });
      expect(forceFreeMigrationsLock).toHaveBeenCalledTimes(1);
    });

    it('releases stale lock when age > staleLockThresholdMs', async () => {
      const { manager, forceFreeMigrationsLock } = createManagerWithLock({
        lockRow: { is_locked: 1, locked_at: Date.now() - 90_000 },
      });

      const res = await manager.unlock({ staleLockThresholdMs: 30_000 });
      expect(res.unlocked).toBe(true);
      expect(res.reason).toBe('lease_expired');
      expect(res.ageMs).toBeGreaterThanOrEqual(90_000);
      expect(forceFreeMigrationsLock).toHaveBeenCalledTimes(1);
    });

    it('throws on unverifiable SQLite lock without force, succeeds with force: true', async () => {
      const { manager, forceFreeMigrationsLock } = createManagerWithLock({
        lockRow: { is_locked: 1 },
        dialect: 'better-sqlite3',
      });

      await expect(manager.unlock()).rejects.toThrow(/cannot be verified.*force: true/i);
      expect(forceFreeMigrationsLock).not.toHaveBeenCalled();

      const res = await manager.unlock({ force: true });
      expect(res).toEqual({ unlocked: true, reason: 'forced' });
      expect(forceFreeMigrationsLock).toHaveBeenCalledTimes(1);
    });

    it('throws when PostgreSQL advisory lock is held and unlocks when free', async () => {
      const held = createManagerWithLock({
        lockRow: { is_locked: 1 },
        dialect: 'pg',
        rawImpl: async () => ({ rows: [{ acquired: false }] }),
      });

      await expect(held.manager.unlock()).rejects.toThrow(/advisory lock busy.*force: true/i);
      expect(held.forceFreeMigrationsLock).not.toHaveBeenCalled();

      const free = createManagerWithLock({
        lockRow: { is_locked: 1 },
        dialect: 'pg',
        rawImpl: async () => ({ rows: [{ acquired: true }] }),
      });

      const res = await free.manager.unlock();
      expect(res).toEqual({ unlocked: true, reason: 'advisory_lock_free' });
      expect(free.forceFreeMigrationsLock).toHaveBeenCalledTimes(1);
    });
  });

  describe('scaffold.js safe identifier quoting via toJsSingleQuotedString()', () => {
    it('safely quotes hostile table, column, FK, and index identifiers without code injection', () => {
      const hostileTable = "users'); process.exit(1); // */\n";
      const hostileCol = "col'name\\test\n";
      const hostileRefTable = "other'table";
      const hostileRefCol = "ref'id";
      const hostileIdxName = "idx'evil\n*/";

      const model = {
        name: 'Hostile',
        table: hostileTable,
        columns: new Map([
          [
            hostileCol,
            {
              type: 'bigint',
              references: hostileRefTable,
              referenceColumn: hostileRefCol,
              onDelete: 'CASCADE',
              index: true,
              nullable: false,
            },
          ],
        ]),
        indexes: [{ columns: [hostileCol], unique: true, name: hostileIdxName }],
      };

      const createCode = scaffoldMigration(model);
      const alterCode = scaffoldAlterMigration(hostileTable, model.columns, [hostileCol]);
      const dropCode = scaffoldDropMigration(hostileTable);

      // Must parse as valid JavaScript without syntax errors
      expect(() => new Function('exports', createCode)).not.toThrow();
      expect(() => new Function('exports', alterCode)).not.toThrow();
      expect(() => new Function('exports', dropCode)).not.toThrow();

      // Must use exact escaped literals
      expect(createCode).toContain(`createTable(${toJsSingleQuotedString(hostileTable)}`);
      expect(createCode).toContain(`bigInteger(${toJsSingleQuotedString(hostileCol)})`);
      expect(createCode).toContain(`.references(${toJsSingleQuotedString(hostileRefCol)})`);
      expect(createCode).toContain(`.inTable(${toJsSingleQuotedString(hostileRefTable)})`);
      expect(createCode).toContain(`unique([${toJsSingleQuotedString(hostileCol)}], ${toJsSingleQuotedString(hostileIdxName)})`);
      expect(alterCode).toContain(`dropColumn(${toJsSingleQuotedString(hostileCol)})`);
      expect(dropCode).toContain(`dropTableIfExists(${toJsSingleQuotedString(hostileTable)})`);
    });
  });

  describe('diff.js customName validation (/^[a-zA-Z0-9_-]+$/)', () => {
    const mockKnex = {
      schema: { hasTable: vi.fn().mockResolvedValue(false) },
    };

    beforeEach(() => {
      clearRegistry();
    });

    it('rejects path traversal and invalid characters in makeMigrations({ name })', async () => {
      const badNames = [
        '../../etc/passwd',
        '../escape',
        'foo/bar',
        'foo\\bar',
        'bad name',
        'bad;name',
        'migration.js',
        '',
      ];

      for (const badName of badNames) {
        await expect(
          makeMigrations({
            knex: mockKnex,
            dryRun: true,
            name: badName,
          })
        ).rejects.toThrow(/Invalid migration name/);
      }
    });

    it('accepts valid customName matching /^[a-zA-Z0-9_-]+$/', async () => {
      defineModel({
        name: 'ValidItem',
        table: 'valid_items',
        schema: {
          id: zdb.id(),
          title: zdb.string(100),
        },
      });

      const res = await makeMigrations({
        knex: mockKnex,
        dryRun: true,
        modelsDir: './__nonexistent_models_dir__',
        name: 'create_valid_items-v2',
      });

      expect(res.hasChanges).toBe(true);
      expect(res.created[0].file).toMatch(/^\d{8}_\d{6}_create_valid_items-v2\.js$/);
    });
  });
});

describe('WI-ORM-7: zdb Chainable Constraints, Model Indexes & Schema Diff Alterations', () => {
  let rawKnex;

  beforeAll(() => {
    rawKnex = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
  });

  afterAll(async () => {
    if (rawKnex) {
      await rawKnex.destroy().catch(() => {});
    }
    clearRegistry();
  });

  beforeEach(async () => {
    clearRegistry();
    await rawKnex.schema.dropTableIfExists('orders');
    await rawKnex.schema.dropTableIfExists('accounts');
    await rawKnex.schema.dropTableIfExists('drift_items');
    await rawKnex.schema.dropTableIfExists('indexed_items');
  });

  describe('zdb SchemaBuilder chainable modifiers', () => {
    it('syncs .unique(), .index(), .default(), and .references() to _baseMeta while preserving numeric shorthand', () => {
      const codeField = zdb.string(200).unique().index().default('DEFAULT_CODE');
      const ownerField = zdb
        .integer()
        .references('accounts', 'id', { onDelete: 'cascade', onUpdate: 'set null' })
        .index();

      const schema = zdb.schema({
        id: zdb.id(),
        code: codeField,
        owner_id: ownerField,
        file_url: zdb.file(512).nullable(),
        short_id: zdb.nanoid(12),
      });

      const cols = extractColumnsFromSchema(schema);

      expect(cols.get('code')).toMatchObject({
        type: 'string',
        maxLength: 200,
        unique: true,
        index: true,
        default: 'DEFAULT_CODE',
        hasDefault: true,
      });

      expect(cols.get('owner_id')).toMatchObject({
        type: 'integer',
        references: 'accounts',
        referenceColumn: 'id',
        onDelete: 'CASCADE',
        onUpdate: 'SET NULL',
        index: true,
      });

      expect(cols.get('file_url')).toMatchObject({
        type: 'file',
        maxLength: 512,
        nullable: true,
      });

      expect(cols.get('short_id')).toMatchObject({
        type: 'nanoid',
        maxLength: 12,
      });

      // Zod runtime default also works
      const parsed = schema.parse({ owner_id: 7, file_url: null });
      expect(parsed.code).toBe('DEFAULT_CODE');
      expect(parsed.owner_id).toBe(7);
    });

    it('enforces whitelisted FK actions on .references() and foreignKey helpers', () => {
      expect(() =>
        zdb.integer().references('users', 'id', { onDelete: 'CASCADE; DROP TABLE users' })
      ).toThrow(/Invalid onDelete action/);

      expect(() =>
        zdb.integer().references('users', 'id', { onUpdate: 'EVIL_ACTION' })
      ).toThrow(/Invalid onUpdate action/);

      expect(() =>
        zdb.foreignKey('users', { onDelete: 'BOGUS' })
      ).toThrow(/Invalid onDelete action/);

      expect(() => zdb.integer().references('')).toThrow(/non-empty table name/);

      // All 5 whitelisted actions succeed
      for (const action of ['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION', 'SET DEFAULT']) {
        const b = zdb.integer().references('users', 'id', { onDelete: action, onUpdate: action });
        expect(b._baseMeta.onDelete).toBe(action);
        expect(b._baseMeta.onUpdate).toBe(action);
      }
    });

    it('emits chained modifiers and FK onDelete/onUpdate actions in scaffoldMigration', () => {
      const model = defineModel({
        name: 'Order',
        table: 'orders',
        schema: {
          id: zdb.id(),
          code: zdb.string(64).unique().default('ORD-0'),
          account_id: zdb.integer().references('accounts', 'id', {
            onDelete: 'CASCADE',
            onUpdate: 'RESTRICT',
          }).index(),
          status: zdb.string(32).default('pending'),
        },
      });

      const migration = scaffoldMigration(model);
      expect(migration).toContain("table.string('code', 64).unique().notNullable().defaultTo('ORD-0');");
      expect(migration).toContain("table.integer('account_id').notNullable();");
      expect(migration).toContain("table.index(['account_id']);");
      expect(migration).toContain(
        "table.foreign('account_id').references('id').inTable('accounts').onDelete('CASCADE').onUpdate('RESTRICT');"
      );
      expect(migration).toContain("table.string('status', 32).notNullable().defaultTo('pending');");
    });

    it('rejects non-whitelisted FK actions inside generateColumnLine as defense in depth', () => {
      expect(() =>
        generateColumnLine('user_id', {
          type: 'bigint',
          references: 'users',
          referenceColumn: 'id',
          onDelete: 'DROP TABLE users',
        })
      ).toThrow(/Invalid onDelete action/);
    });
  });

  describe('defineModel({ indexes })', () => {
    it('normalizes string, array, and object index descriptors and validates bad inputs', () => {
      const model = defineModel({
        name: 'IndexedItem',
        table: 'indexed_items',
        schema: {
          id: zdb.id(),
          tenant_id: zdb.integer(),
          slug: zdb.string(120),
          status: zdb.string(32),
          created_at: zdb.timestamp({ auto: 'create' }),
        },
        indexes: [
          'status',
          ['tenant_id', 'created_at'],
          { columns: ['tenant_id', 'slug'], unique: true, name: 'uq_indexed_items_tenant_slug' },
        ],
      });

      expect(model.indexes).toEqual([
        { columns: ['status'], unique: false, name: null },
        { columns: ['tenant_id', 'created_at'], unique: false, name: null },
        { columns: ['tenant_id', 'slug'], unique: true, name: 'uq_indexed_items_tenant_slug' },
      ]);

      expect(() =>
        defineModel({
          name: 'BadIdx1',
          table: 'bad_idx_1',
          schema: { id: zdb.id() },
          indexes: 'not-an-array',
        })
      ).toThrow(/indexes must be an array/);

      expect(() =>
        defineModel({
          name: 'BadIdx2',
          table: 'bad_idx_2',
          schema: { id: zdb.id() },
          indexes: [{ columns: [] }],
        })
      ).toThrow(/non-empty array of column name strings/);
    });

    it('scaffolds composite & unique model indexes and runs cleanly on SQLite', async () => {
      const model = defineModel({
        name: 'IndexedItem',
        table: 'indexed_items',
        schema: {
          id: zdb.id(),
          tenant_id: zdb.integer(),
          slug: zdb.string(120),
          status: zdb.string(32),
        },
        indexes: [
          ['tenant_id', 'status'],
          { columns: ['tenant_id', 'slug'], unique: true, name: 'uq_tenant_slug' },
        ],
      });

      const migration = scaffoldMigration(model);
      expect(migration).toContain("table.index(['tenant_id', 'status']);");
      expect(migration).toContain("table.unique(['tenant_id', 'slug'], 'uq_tenant_slug');");

      // Execute generated migration on real SQLite
      const mod = {};
      new Function('exports', 'knex', `${migration}; return exports.up(knex);`)(mod, rawKnex);
      await mod.up(rawKnex);

      // Subsequent diffSchema should detect NO missing indexes
      const diffAfter = await diffSchema({ knex: rawKnex, models: [model] });
      expect(diffAfter.hasChanges).toBe(false);
    });

    it('detects missing model indexes on an existing table in diffSchema and scaffolds alterTable', async () => {
      await rawKnex.schema.createTable('indexed_items', (table) => {
        table.bigIncrements('id').primary();
        table.integer('tenant_id').notNullable();
        table.string('slug', 120).notNullable();
      });

      const model = defineModel({
        name: 'IndexedItem',
        table: 'indexed_items',
        schema: {
          id: zdb.id(),
          tenant_id: zdb.integer(),
          slug: zdb.string(120),
        },
        indexes: [
          { columns: ['tenant_id', 'slug'], unique: true, name: 'uq_tenant_slug_new' },
        ],
      });

      const diff = await diffSchema({ knex: rawKnex, models: [model] });
      expect(diff.hasChanges).toBe(true);
      expect(diff.changes).toHaveLength(1);
      expect(diff.changes[0].type).toBe('alter_table');
      expect(diff.changes[0].addedIndexes).toHaveLength(1);
      expect(diff.changes[0].content).toContain(
        "table.unique(['tenant_id', 'slug'], 'uq_tenant_slug_new');"
      );
      expect(diff.changes[0].content).toContain(
        "table.dropUnique(['tenant_id', 'slug'], 'uq_tenant_slug_new');"
      );

      // Apply generated alter migration
      const mod = {};
      await new Function('exports', 'knex', `${diff.changes[0].content}; return exports.up(knex);`)(
        mod,
        rawKnex
      );

      // Verify subsequent diff reports no changes
      const diffAfter = await diffSchema({ knex: rawKnex, models: [model] });
      expect(diffAfter.hasChanges).toBe(false);
    });
  });

  describe('opt-in diffSchema({ detectAlterations: true })', () => {
    it('does not report column alterations by default (detectAlterations: false)', async () => {
      await rawKnex.schema.createTable('drift_items', (table) => {
        table.bigIncrements('id').primary();
        table.string('title', 100).notNullable();
        table.string('score', 50).nullable();
      });

      const model = defineModel({
        name: 'DriftItem',
        table: 'drift_items',
        schema: {
          id: zdb.id(),
          title: zdb.string(200).nullable(), // maxLength + nullable changed
          score: zdb.integer(),              // type + nullable changed
        },
      });

      const defaultDiff = await diffSchema({ knex: rawKnex, models: [model] });
      expect(defaultDiff.hasChanges).toBe(false);
    });

    it('detects nullable, type, and maxLength drift when detectAlterations: true and emits .alter()', async () => {
      await rawKnex.schema.createTable('drift_items', (table) => {
        table.bigIncrements('id').primary();
        table.string('title', 100).notNullable();
        table.string('score', 50).nullable();
        table.text('notes').nullable();
      });

      const model = defineModel({
        name: 'DriftItem',
        table: 'drift_items',
        schema: {
          id: zdb.id(),
          title: zdb.string(200).nullable(), // maxLength: 100 -> 200, nullable: false -> true
          score: zdb.integer(),              // type: varchar -> integer, nullable: true -> false
          notes: zdb.text().nullable(),      // unchanged
        },
      });

      const diff = await diffSchema({
        knex: rawKnex,
        models: [model],
        detectAlterations: true,
      });

      expect(diff.hasChanges).toBe(true);
      expect(diff.changes).toHaveLength(1);
      const change = diff.changes[0];
      expect(change.type).toBe('alter_table');
      expect(change.alteredColumns).toEqual(['title', 'score']);
      expect(change.alterations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ column: 'title', reason: 'nullable', from: false, to: true }),
          expect.objectContaining({ column: 'title', reason: 'maxLength', from: 100, to: 200 }),
          expect.objectContaining({ column: 'score', reason: 'nullable', from: true, to: false }),
          expect.objectContaining({ column: 'score', reason: 'type', to: 'integer' }),
        ])
      );
      expect(change.content).toContain("table.string('title', 200).nullable().alter();");
      expect(change.content).toContain("table.integer('score').notNullable().alter();");
      expect(change.content).not.toContain("'notes'");
    });

    it('passes detectAlterations through makeMigrations()', async () => {
      await rawKnex.schema.createTable('drift_items', (table) => {
        table.bigIncrements('id').primary();
        table.string('title', 100).notNullable();
      });

      defineModel({
        name: 'DriftItem',
        table: 'drift_items',
        schema: {
          id: zdb.id(),
          title: zdb.string(250),
        },
      });

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webspresso-mig-'));
      try {
        const res = await makeMigrations({
          knex: rawKnex,
          modelsDir: './__nonexistent_models_dir__',
          migrationDir: tmpDir,
          dryRun: true,
          detectAlterations: true,
        });

        expect(res.hasChanges).toBe(true);
        expect(res.created[0].alteredColumns).toEqual(['title']);
        expect(res.created[0].content).toContain("table.string('title', 250).notNullable().alter();");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
