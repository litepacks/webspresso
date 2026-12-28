/**
 * Webspresso ORM - Migration Manager
 * Wraps Knex migrations API
 * @module core/orm/migrations
 */

const { generateMigrationTimestamp } = require('../utils');
const {
  DEFAULT_STALE_LOCK_THRESHOLD_MS,
  inspectMigrationLock,
  freeStaleMigrationLock,
} = require('../migrate-cloud');

/**
 * Create a migration manager
 * @param {import('knex').Knex} knex - Knex instance
 * @param {import('../types').MigrationConfig} config - Migration configuration
 * @returns {import('../types').MigrationManager}
 */
function createMigrationManager(knex, config = {}) {
  const {
    directory = './migrations',
    tableName = 'knex_migrations',
  } = config;

  const migrationConfig = {
    directory,
    tableName,
  };

  return {
    /**
     * Run all pending migrations
     * @returns {Promise<import('../types').MigrationResult>}
     */
    async latest() {
      const [batch, migrations] = await knex.migrate.latest(migrationConfig);
      return {
        batch,
        migrations,
      };
    },

    /**
     * Rollback migrations
     * @param {Object} [options={}]
     * @param {boolean} [options.all=false] - Rollback all migrations
     * @returns {Promise<import('../types').MigrationResult>}
     */
    async rollback(options = {}) {
      const rollbackConfig = {
        ...migrationConfig,
        ...(options.all ? { all: true } : {}),
      };
      const [batch, migrations] = await knex.migrate.rollback(rollbackConfig);
      return {
        batch,
        migrations,
      };
    },

    /**
     * Get current migration version
     * @returns {Promise<string>}
     */
    async currentVersion() {
      return knex.migrate.currentVersion(migrationConfig);
    },

    /**
     * Get migration status
     * @returns {Promise<import('../types').MigrationStatus[]>}
     */
    async status() {
      // Get completed migrations from database
      const completedResult = await knex.migrate.list(migrationConfig);
      const [completed, pending] = completedResult;

      const statuses = [];

      // Add completed migrations
      for (const migration of completed) {
        statuses.push({
          name: migration.name || migration,
          completed: true,
          ran_at: migration.migration_time || null,
          batch: migration.batch || null,
        });
      }

      // Add pending migrations
      for (const migration of pending) {
        statuses.push({
          name: migration.name || migration,
          completed: false,
          ran_at: null,
          batch: null,
        });
      }

      // Sort by name
      statuses.sort((a, b) => a.name.localeCompare(b.name));

      return statuses;
    },

    /**
     * Create a new migration file
     * @param {string} name - Migration name
     * @param {Object} [options={}]
     * @param {string} [options.content] - Custom migration content
     * @returns {Promise<string>} Created file path
     */
    async make(name, options = {}) {
      const { content } = options;
      
      if (content) {
        // Use custom stub with content
        const timestamp = generateMigrationTimestamp();
        const filename = `${timestamp}_${name}.js`;
        
        // Knex's make doesn't support custom content directly,
        // so we return the filename and content for the CLI to write
        return {
          filename,
          filepath: `${directory}/${filename}`,
          content,
        };
      }

      // Use default Knex make
      const result = await knex.migrate.make(name, migrationConfig);
      return {
        filename: result.split('/').pop(),
        filepath: result,
        content: null,
      };
    },

    /**
     * Run specific migration up
     * @param {string} name - Migration name
     * @returns {Promise<void>}
     */
    async up(name) {
      await knex.migrate.up({ ...migrationConfig, name });
    },

    /**
     * Run specific migration down
     * @param {string} name - Migration name
     * @returns {Promise<void>}
     */
    async down(name) {
      await knex.migrate.down({ ...migrationConfig, name });
    },

    /**
     * Safely release a stale migration lock.
     * Refuses to break fresh/active or unverifiable locks unless `{ force: true }` is passed.
     * @param {Object} [options={}]
     * @param {boolean} [options.force=false] - Forcefully release even a fresh/active lock
     * @param {number} [options.staleLockThresholdMs=600000] - Minimum lock age (ms) to consider a lease stale
     * @returns {Promise<{ unlocked: boolean, reason: string, ageMs?: number }>}
     */
    async unlock(options = {}) {
      const {
        force = false,
        staleLockThresholdMs = DEFAULT_STALE_LOCK_THRESHOLD_MS,
      } = options;

      if (force) {
        await freeStaleMigrationLock(knex, migrationConfig);
        return { unlocked: true, reason: 'forced' };
      }

      const inspection = await inspectMigrationLock(knex, migrationConfig, {
        force: false,
        staleLockThresholdMs,
      });

      if (!inspection.locked) {
        return { unlocked: false, reason: inspection.reason };
      }

      if (inspection.stale) {
        await freeStaleMigrationLock(knex, migrationConfig);
        return {
          unlocked: true,
          reason: inspection.reason,
          ...(inspection.ageMs !== undefined ? { ageMs: inspection.ageMs } : {}),
        };
      }

      if (inspection.reason === 'lease_fresh') {
        throw new Error(
          `Migration lock "${inspection.lockTable}" is still fresh ` +
          `(age ${inspection.ageMs}ms <= threshold ${staleLockThresholdMs}ms). ` +
          'Pass { force: true } to break an active lock.'
        );
      }

      if (inspection.reason === 'advisory_lock_held') {
        throw new Error(
          `Migration lock "${inspection.lockTable}" is actively held by another process (DB advisory lock busy). ` +
          'Pass { force: true } to break an active lock.'
        );
      }

      throw new Error(
        `Migration lock "${inspection.lockTable}" age cannot be verified ` +
        '(no lease timestamp or DB advisory lock available). ' +
        'Pass { force: true } to force unlock.'
      );
    },

    /**
     * Get the migration configuration
     * @returns {Object}
     */
    getConfig() {
      return { ...migrationConfig };
    },

    /**
     * Check if migrations table exists
     * @returns {Promise<boolean>}
     */
    async hasTable() {
      return knex.schema.hasTable(tableName);
    },

    /**
     * Compare models with live database schema
     * @param {Object} [options={}]
     * @returns {Promise<{ hasChanges: boolean, changes: Array<Object> }>}
     */
    async diff(options = {}) {
      const { diffSchema } = require('./diff');
      return diffSchema({ knex, ...options });
    },

    /**
     * Auto-generate migrations from schema diffs (Django-inspired makemigrations)
     * @param {Object} [options={}]
     * @returns {Promise<{ hasChanges: boolean, created: Array<Object>, skipped: Array<Object> }>}
     */
    async makeMigrations(options = {}) {
      const { makeMigrations } = require('./diff');
      return makeMigrations({
        knex,
        migrationDir: directory,
        ...options,
      });
    },
  };
}

/**
 * Default migration template
 * @returns {string}
 */
function getDefaultMigrationTemplate() {
  return `/**
 * Migration: 
 */

exports.up = function(knex) {
  return knex.schema.createTable('table_name', (table) => {
    table.bigIncrements('id').primary();
    table.timestamps(true, true);
  });
};

exports.down = function(knex) {
  return knex.schema.dropTableIfExists('table_name');
};
`;
}

module.exports = {
  createMigrationManager,
  getDefaultMigrationTemplate,
  diffSchema: require('./diff').diffSchema,
  makeMigrations: require('./diff').makeMigrations,
};

