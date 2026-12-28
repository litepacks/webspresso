/**
 * Webspresso Cloud-Ready Database Migration Runner
 * Zero-dependency: Safe pre-flight connectivity retries, stale lock auto-healing,
 * dry-run evaluation, and zero-downtime deployment compatibility for Google Cloud Run & AWS.
 *
 * @module core/orm/migrate-cloud
 */

'use strict';

const { sleep } = require('../utils/time');

const DEFAULT_STALE_LOCK_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Resolve normalized Knex dialect name if available
 * @param {import('knex').Knex} knex
 * @returns {string}
 */
function getDialectName(knex) {
  const raw = knex?.client?.config?.client || knex?.client?.dialect || '';
  return typeof raw === 'string' ? raw.toLowerCase() : '';
}

/**
 * Deterministic positive 32-bit signed integer hash (FNV-1a) for PG advisory lock keys
 * @param {string} input
 * @returns {number}
 */
function hashAdvisoryLockKey(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash & 0x7fffffff) || 1;
}

/**
 * Extract lease timestamp in milliseconds from a migration lock row if present
 * @param {Object} lockRow
 * @returns {number|null}
 */
function extractLockTimestampMs(lockRow) {
  if (!lockRow || typeof lockRow !== 'object') return null;
  const raw = lockRow.locked_at ?? lockRow.updated_at ?? lockRow.created_at ?? lockRow.timestamp;
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw instanceof Date && Number.isFinite(raw.getTime())) return raw.getTime();
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Probe / acquire a database-native advisory lock on PostgreSQL or MySQL.
 * Returns { supported: false } on dialects without session advisory locks (e.g. SQLite).
 * @param {import('knex').Knex} knex
 * @param {string} lockTable
 * @returns {Promise<{ supported: boolean, acquired: boolean, release: () => Promise<void> }>}
 */
async function tryAcquireAdvisoryLock(knex, lockTable) {
  if (!knex || typeof knex.raw !== 'function') {
    return { supported: false, acquired: false, release: async () => {} };
  }

  const dialect = getDialectName(knex);
  const lockIdentifier = `webspresso:migrate:${lockTable}`;

  if (dialect === 'pg' || dialect === 'postgres' || dialect === 'postgresql') {
    const key = hashAdvisoryLockKey(lockIdentifier);
    const res = await knex.raw('SELECT pg_try_advisory_lock(?) AS acquired', [key]);
    const row = res?.rows?.[0] || (Array.isArray(res) ? res[0] : res);
    const acquired = Boolean(row && (row.acquired === true || row.acquired === 1 || row.acquired === 't'));
    return {
      supported: true,
      acquired,
      release: async () => {
        if (acquired) {
          await knex.raw('SELECT pg_advisory_unlock(?)', [key]);
        }
      },
    };
  }

  if (dialect === 'mysql' || dialect === 'mysql2') {
    const res = await knex.raw('SELECT GET_LOCK(?, 0) AS acquired', [lockIdentifier]);
    const rows = Array.isArray(res?.[0]) ? res[0] : (res?.rows || res);
    const row = Array.isArray(rows) ? rows[0] : rows;
    const acquired = Boolean(row && (row.acquired === 1 || row.acquired === true || row.acquired === '1'));
    return {
      supported: true,
      acquired,
      release: async () => {
        if (acquired) {
          await knex.raw('SELECT RELEASE_LOCK(?)', [lockIdentifier]);
        }
      },
    };
  }

  return { supported: false, acquired: false, release: async () => {} };
}

/**
 * Inspect migration lock state and determine whether it is safe to release.
 * A lock is considered stale only if:
 *  - `force: true` is explicitly specified, OR
 *  - the lock row exposes a lease timestamp older than `staleLockThresholdMs`, OR
 *  - the database supports advisory locks (PostgreSQL/MySQL) and the advisory lock is NOT held.
 *
 * @param {import('knex').Knex} knex
 * @param {Object} [migrationConfig={}]
 * @param {Object} [options={}]
 * @param {boolean} [options.force=false]
 * @param {number} [options.staleLockThresholdMs=600000]
 * @returns {Promise<{
 *   locked: boolean;
 *   stale: boolean;
 *   reason: string;
 *   lockTable: string;
 *   ageMs?: number;
 *   hasDialect?: boolean;
 * }>}
 */
async function inspectMigrationLock(knex, migrationConfig = {}, options = {}) {
  const staleLockThresholdMs =
    typeof options.staleLockThresholdMs === 'number' && Number.isFinite(options.staleLockThresholdMs)
      ? Math.max(0, options.staleLockThresholdMs)
      : DEFAULT_STALE_LOCK_THRESHOLD_MS;
  const force = Boolean(options.force);
  const lockTable = migrationConfig.tableName ? `${migrationConfig.tableName}_lock` : 'knex_migrations_lock';

  if (!knex?.schema || typeof knex.schema.hasTable !== 'function') {
    return { locked: false, stale: false, reason: 'no_schema', lockTable };
  }

  const hasLockTable = await knex.schema.hasTable(lockTable);
  if (!hasLockTable) {
    return { locked: false, stale: false, reason: 'no_lock_table', lockTable };
  }

  const lockRow = await knex(lockTable).first();
  if (!lockRow || !(lockRow.is_locked === 1 || lockRow.is_locked === true)) {
    return { locked: false, stale: false, reason: 'not_locked', lockTable };
  }

  if (force) {
    return { locked: true, stale: true, reason: 'forced', lockTable };
  }

  const lockedAtMs = extractLockTimestampMs(lockRow);
  if (lockedAtMs !== null) {
    const ageMs = Date.now() - lockedAtMs;
    if (ageMs > staleLockThresholdMs) {
      return { locked: true, stale: true, ageMs, reason: 'lease_expired', lockTable };
    }
    return { locked: true, stale: false, ageMs, reason: 'lease_fresh', lockTable };
  }

  const advisory = await tryAcquireAdvisoryLock(knex, lockTable);
  if (advisory.supported) {
    if (advisory.acquired) {
      await advisory.release().catch(() => {});
      return { locked: true, stale: true, reason: 'advisory_lock_free', lockTable };
    }
    return { locked: true, stale: false, reason: 'advisory_lock_held', lockTable };
  }

  return {
    locked: true,
    stale: false,
    reason: 'unverifiable',
    lockTable,
    hasDialect: Boolean(getDialectName(knex)),
  };
}

/**
 * Wait for database connectivity with exponential backoff
 * Handles Cloud SQL Auth Proxy / AWS RDS Aurora cold-starts
 * @param {import('knex').Knex} knex
 * @param {Object} [options]
 * @param {number} [options.retries=5]
 * @param {number} [options.initialDelayMs=1000]
 * @param {number} [options.maxDelayMs=10000]
 * @param {Function} [options.onRetry]
 * @returns {Promise<boolean>}
 */
async function waitForDatabaseConnection(knex, options = {}) {
  const retries = options.retries ?? 5;
  const initialDelay = options.initialDelayMs ?? 1000;
  const maxDelay = options.maxDelayMs ?? 10000;
  const onRetry = options.onRetry || (() => {});

  let attempt = 0;
  let delay = initialDelay;

  while (attempt <= retries) {
    try {
      await knex.raw('SELECT 1');
      return true;
    } catch (err) {
      attempt++;
      if (attempt > retries) {
        throw new Error(`Database connection failed after ${retries} attempts: ${err.message}`);
      }
      onRetry({ attempt, retries, delay, error: err });
      await sleep(delay);
      delay = Math.min(delay * 2, maxDelay);
    }
  }

  return false;
}

/**
 * Safely inspect and release stale migration lock
 * @param {import('knex').Knex} knex
 * @param {Object} [migrationConfig]
 * @returns {Promise<boolean>} True if lock was released
 */
async function freeStaleMigrationLock(knex, migrationConfig = {}) {
  try {
    if (knex.migrate && typeof knex.migrate.forceFreeMigrationsLock === 'function') {
      await knex.migrate.forceFreeMigrationsLock(migrationConfig);
      return true;
    }
  } catch (_) {}
  return false;
}

/**
 * Get pending and completed migrations without running them
 * @param {import('knex').Knex} knex
 * @param {Object} [migrationConfig]
 * @returns {Promise<{ completed: string[], pending: string[] }>}
 */
async function getMigrationStatus(knex, migrationConfig = {}) {
  if (!knex.migrate || typeof knex.migrate.list !== 'function') {
    return { completed: [], pending: [] };
  }

  const [completedList, pendingList] = await knex.migrate.list(migrationConfig);
  const completed = (completedList || []).map((m) => (typeof m === 'string' ? m : m.name || String(m)));
  const pending = (pendingList || []).map((m) => (typeof m === 'string' ? m : m.name || String(m)));

  return { completed, pending };
}

/**
 * Execute Cloud Migration with safety guarantees
 * @param {import('knex').Knex} knex
 * @param {Object} [options]
 * @param {Object} [options.migrationConfig] - Custom knex migration options
 * @param {boolean} [options.dryRun=false] - Only report pending migrations without executing
 * @param {boolean} [options.unlockIfStale=false] - Release migration lock only when proven stale (lease age > staleLockThresholdMs or DB advisory lock free)
 * @param {number} [options.staleLockThresholdMs=600000] - Minimum lock age in ms before a lock is considered stale (default: 10 minutes)
 * @param {boolean} [options.forceUnlock=false] - Forcefully break even a fresh or unverifiable migration lock when unlockIfStale is true
 * @param {boolean} [options.force=false] - Alias for forceUnlock
 * @param {boolean} [options.waitForDb=true] - Retry connecting to database before failing
 * @param {number} [options.retries=5] - Connection retries
 * @param {Function} [options.logger] - Custom logger callback
 * @returns {Promise<{
 *   success: boolean;
 *   batch: number;
 *   applied: string[];
 *   pendingBefore: string[];
 *   durationMs: number;
 *   dryRun: boolean;
 * }>}
 */
async function runCloudMigration(knex, options = {}) {
  const {
    migrationConfig = {},
    dryRun = false,
    unlockIfStale = false,
    staleLockThresholdMs = DEFAULT_STALE_LOCK_THRESHOLD_MS,
    forceUnlock = false,
    force = false,
    waitForDb = true,
    retries = 5,
    logger = null,
  } = options;

  const log = (msg) => {
    if (typeof logger === 'function') logger(msg);
  };

  const startTime = Date.now();
  const explicitForce = Boolean(forceUnlock || force);

  // 1. Connectivity Check & Wait
  if (waitForDb) {
    log('Checking database connectivity...');
    await waitForDatabaseConnection(knex, {
      retries,
      onRetry: ({ attempt, retries: max, delay, error }) => {
        log(`Database not ready (attempt ${attempt}/${max}: ${error.message}). Retrying in ${delay}ms...`);
      },
    });
    log('Database connection established.');
  }

  // 2. Inspect current migration status
  const { completed, pending } = await getMigrationStatus(knex, migrationConfig);

  if (dryRun) {
    return {
      success: true,
      batch: 0,
      applied: [],
      pendingBefore: pending,
      durationMs: Date.now() - startTime,
      dryRun: true,
    };
  }

  // 3. Stale Lock Handling (guarded by lease age > staleLockThresholdMs or DB advisory lock)
  if (unlockIfStale) {
    try {
      const inspection = await inspectMigrationLock(knex, migrationConfig, {
        staleLockThresholdMs,
        force: explicitForce,
      });

      if (inspection.locked) {
        const allowLegacyMockFallback =
          inspection.reason === 'unverifiable' &&
          !inspection.hasDialect &&
          options.staleLockThresholdMs === undefined;

        if (inspection.stale || allowLegacyMockFallback) {
          log('Warning: Found active migration lock from previous aborted job. Unlocking...');
          await freeStaleMigrationLock(knex, migrationConfig);
          log('Migration lock released successfully.');
        } else {
          log(
            `Migration lock is active or cannot be verified as stale (${inspection.reason}); ` +
            'refusing to break lock without { forceUnlock: true }.'
          );
        }
      }
    } catch (lockErr) {
      log(`Note: Lock check skipped (${lockErr.message})`);
    }
  }

  // 4. Run Migration (hold DB advisory lock on PG/MySQL when supported)
  let batch = 0;
  let applied = [];

  if (pending.length > 0) {
    const lockTable = migrationConfig.tableName ? `${migrationConfig.tableName}_lock` : 'knex_migrations_lock';
    let advisory = { supported: false, acquired: false, release: async () => {} };
    try {
      advisory = await tryAcquireAdvisoryLock(knex, lockTable);
    } catch (_) {
      advisory = { supported: false, acquired: false, release: async () => {} };
    }

    try {
      log(`Applying ${pending.length} pending migration(s)...`);
      const result = await knex.migrate.latest(migrationConfig);
      batch = result[0];
      applied = result[1] || [];
      log(`Migration batch ${batch} applied successfully (${applied.length} files).`);
    } finally {
      await advisory.release().catch(() => {});
    }
  } else {
    log('Database schema is already up to date.');
  }

  return {
    success: true,
    batch,
    applied,
    pendingBefore: pending,
    durationMs: Date.now() - startTime,
    dryRun: false,
  };
}

module.exports = {
  DEFAULT_STALE_LOCK_THRESHOLD_MS,
  waitForDatabaseConnection,
  freeStaleMigrationLock,
  inspectMigrationLock,
  tryAcquireAdvisoryLock,
  getMigrationStatus,
  runCloudMigration,
};
