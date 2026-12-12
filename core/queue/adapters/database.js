/**
 * Knex Database-Backed Queue Adapter
 * @module core/queue/adapters/database
 */

'use strict';

const { Job } = require('../job');
const { safeJsonParse } = require('../../utils/json');

class DatabaseQueueAdapter {
  /**
   * @param {Object} options
   * @param {import('knex').Knex} options.knex - Knex instance
   * @param {string} [options.tableName='webspresso_jobs'] - Queue table name
   */
  constructor(options = {}) {
    if (!options.knex) {
      throw new Error('DatabaseQueueAdapter requires a Knex instance in options.knex');
    }
    this.knex = options.knex;
    this.tableName = options.tableName || 'webspresso_jobs';
    this._tableChecked = false;
  }

  /**
   * Ensure the jobs table exists in the database
   */
  async ensureTable() {
    if (this._tableChecked) return;

    const exists = await this.knex.schema.hasTable(this.tableName);
    if (!exists) {
      await this.knex.schema.createTable(this.tableName, (table) => {
        table.string('id').primary();
        table.string('name').notNullable().index();
        table.text('data').nullable();
        table.string('status').notNullable().defaultTo('pending').index();
        table.integer('attempts').notNullable().defaultTo(0);
        table.integer('max_attempts').notNullable().defaultTo(3);
        table.text('backoff').nullable();
        table.integer('priority').notNullable().defaultTo(10);
        table.integer('timeout').notNullable().defaultTo(30000);
        table.integer('progress').notNullable().defaultTo(0);
        table.text('result').nullable();
        table.text('error').nullable();
        table.dateTime('run_at').notNullable().index();
        table.dateTime('created_at').notNullable();
        table.dateTime('updated_at').notNullable();
        table.index(['status', 'run_at', 'priority']);
      });
    }

    this._tableChecked = true;
  }

  /**
   * Enqueue a job into the database
   * @param {Job} job
   * @returns {Promise<Job>}
   */
  async enqueue(job) {
    await this.ensureTable();
    const jobInstance = job instanceof Job ? job : new Job(job);

    await this.knex(this.tableName).insert({
      id: String(jobInstance.id),
      name: jobInstance.name,
      data: JSON.stringify(jobInstance.data),
      status: jobInstance.status,
      attempts: jobInstance.attempts,
      max_attempts: jobInstance.maxAttempts,
      backoff: JSON.stringify(jobInstance.backoff),
      priority: jobInstance.priority,
      timeout: jobInstance.timeout,
      progress: jobInstance.progressValue,
      result: jobInstance.result ? JSON.stringify(jobInstance.result) : null,
      error: jobInstance.error ? (jobInstance.error.message || String(jobInstance.error)) : null,
      run_at: jobInstance.runAt,
      created_at: jobInstance.createdAt,
      updated_at: jobInstance.updatedAt,
    });

    return jobInstance;
  }

  /**
   * Dequeue next pending job
   * @param {string[]} [jobNames]
   * @returns {Promise<Job|null>}
   */
  async dequeue(jobNames = []) {
    const jobs = await this.dequeueMany(jobNames, 1);
    return jobs.length > 0 ? jobs[0] : null;
  }

  /**
   * Dequeue multiple pending jobs up to limit in a single transaction
   * @param {string[]} [jobNames]
   * @param {number} [limit=1]
   * @returns {Promise<Job[]>}
   */
  async dequeueMany(jobNames = [], limit = 1) {
    await this.ensureTable();
    const now = new Date();
    const take = Math.max(1, limit || 1);

    return this.knex.transaction(async (trx) => {
      let query = trx(this.tableName)
        .where('status', 'pending')
        .where('run_at', '<=', now)
        .orderBy('priority', 'desc')
        .orderBy('run_at', 'asc')
        .limit(take);

      if (jobNames && jobNames.length > 0) {
        query = query.whereIn('name', jobNames);
      }

      // If Postgres or MySQL support forUpdate / skipLocked
      const client = this.knex.client?.config?.client;
      const supportsSkipLocked =
        client === 'pg' || client === 'postgres' || client === 'postgresql' || client === 'mysql' || client === 'mysql2';
      if (supportsSkipLocked) {
        try {
          query = query.forUpdate().skipLocked();
        } catch {}
      }

      const rows = await query;
      if (!rows || rows.length === 0) return [];

      const ids = rows.map((r) => r.id);
      const updatedAt = new Date();

      if (take === 1) {
        const row = rows[0];
        const nextAttempts = Number(row.attempts) + 1;
        const updated = await trx(this.tableName)
          .where('id', row.id)
          .where('status', 'pending')
          .update({
            status: 'running',
            attempts: nextAttempts,
            updated_at: updatedAt,
          });

        if (!updated) return [];

        return [this._rowToJob({
          ...row,
          status: 'running',
          attempts: nextAttempts,
          updated_at: updatedAt,
        })];
      }

      if (!supportsSkipLocked) {
        // Claim each row atomically on dialects without FOR UPDATE SKIP LOCKED (e.g. SQLite)
        const claimed = [];
        for (const row of rows) {
          const nextAttempts = Number(row.attempts) + 1;
          const updated = await trx(this.tableName)
            .where('id', row.id)
            .where('status', 'pending')
            .update({
              status: 'running',
              attempts: nextAttempts,
              updated_at: updatedAt,
            });
          if (updated) {
            claimed.push(
              this._rowToJob({
                ...row,
                status: 'running',
                attempts: nextAttempts,
                updated_at: updatedAt,
              })
            );
          }
        }
        return claimed;
      }

      const updated = await trx(this.tableName)
        .whereIn('id', ids)
        .where('status', 'pending')
        .update({
          status: 'running',
          attempts: trx.raw('attempts + 1'),
          updated_at: updatedAt,
        });

      if (!updated) return [];

      return rows.map((row) =>
        this._rowToJob({
          ...row,
          status: 'running',
          attempts: Number(row.attempts) + 1,
          updated_at: updatedAt,
        })
      );
    });
  }

  /**
   * Requeue jobs abandoned in 'running' state by a crashed or killed worker.
   * A job counts as abandoned once it has not been updated for its own timeout plus graceMs
   * (the owning worker would already have timed it out). Exhausted jobs are marked failed.
   * @param {Object} [options]
   * @param {number} [options.graceMs=60000]
   * @param {Array<string|number>} [options.excludeIds] - Jobs still running in this process
   * @returns {Promise<number>} Number of recovered jobs
   */
  async recoverStale(options = {}) {
    await this.ensureTable();
    const graceMs = Math.max(0, options.graceMs ?? 60000);
    const exclude = new Set((options.excludeIds || []).map(String));
    const now = new Date();

    const rows = await this.knex(this.tableName).where('status', 'running');
    let recovered = 0;
    for (const row of rows) {
      const timeout = Number(row.timeout);
      if (exclude.has(String(row.id)) || !timeout || timeout <= 0) continue;
      const cutoff = new Date(now.getTime() - timeout - graceMs);
      if (new Date(row.updated_at).getTime() > cutoff.getTime()) continue;

      const exhausted = Number(row.attempts) >= Number(row.max_attempts);
      // Conditional update: a worker that completes or fails the job concurrently wins
      const changed = await this.knex(this.tableName)
        .where({ id: row.id, status: 'running' })
        .where('updated_at', '<=', cutoff)
        .update(exhausted
          ? { status: 'failed', error: 'Worker stopped while processing job', updated_at: now }
          : { status: 'pending', run_at: now, updated_at: now });
      recovered += Number(changed) || 0;
    }
    return recovered;
  }

  /**
   * Mark job as completed
   * @param {string|number} jobId
   * @param {any} [result]
   * @returns {Promise<Job|null>}
   */
  async complete(jobId, result = null) {
    await this.ensureTable();
    const updatedAt = new Date();
    await this.knex(this.tableName)
      .where('id', String(jobId))
      .update({
        status: 'completed',
        result: result !== undefined ? JSON.stringify(result) : null,
        progress: 100,
        updated_at: updatedAt,
      });

    return this.getJob(jobId);
  }

  /**
   * Mark job as failed
   * @param {string|number} jobId
   * @param {any} [error]
   * @returns {Promise<Job|null>}
   */
  async fail(jobId, error = null) {
    await this.ensureTable();
    const updatedAt = new Date();
    const errorStr = error ? (error.message || String(error)) : null;

    await this.knex(this.tableName)
      .where('id', String(jobId))
      .update({
        status: 'failed',
        error: errorStr,
        updated_at: updatedAt,
      });

    return this.getJob(jobId);
  }

  /**
   * Reschedule job for retry
   * @param {string|number} jobId
   * @param {number} delayMs
   * @param {any} [error]
   * @returns {Promise<Job|null>}
   */
  async retry(jobId, delayMs, error = null) {
    await this.ensureTable();
    const updatedAt = new Date();
    const runAt = new Date(Date.now() + Math.max(0, delayMs));
    const errorStr = error ? (error.message || String(error)) : null;

    await this.knex(this.tableName)
      .where('id', String(jobId))
      .update({
        status: 'pending',
        run_at: runAt,
        error: errorStr,
        updated_at: updatedAt,
      });

    return this.getJob(jobId);
  }

  /**
   * Get job by ID
   * @param {string|number} jobId
   * @returns {Promise<Job|null>}
   */
  async getJob(jobId) {
    await this.ensureTable();
    const row = await this.knex(this.tableName).where('id', String(jobId)).first();
    if (!row) return null;
    return this._rowToJob(row);
  }

  /**
   * Get stats summary
   * @returns {Promise<{ pending: number, delayed: number, running: number, completed: number, failed: number, total: number }>}
   */
  async getStats() {
    await this.ensureTable();
    const rows = await this.knex(this.tableName)
      .select('status')
      .count('* as count')
      .groupBy('status');

    const stats = { pending: 0, delayed: 0, running: 0, completed: 0, failed: 0, total: 0 };
    for (const r of rows) {
      const count = Number(r.count || r.COUNT || 0);
      if (r.status in stats) {
        stats[r.status] = count;
      }
      stats.total += count;
    }

    try {
      const now = new Date();
      const delayedRow = await this.knex(this.tableName)
        .where('status', 'pending')
        .where('run_at', '>', now)
        .count('* as count')
        .first();
      stats.delayed = Number(delayedRow?.count || delayedRow?.COUNT || 0);
    } catch {}

    return stats;
  }

  /**
   * Delete completed or failed jobs older than a cutoff date
   * @param {Object} [options={}]
   * @param {string|string[]} [options.status=['completed']] - Job statuses to prune
   * @param {Date|string|number} [options.olderThan] - Explicit cutoff date
   * @param {number} [options.days=7] - Retention in days (used if olderThan not provided)
   * @param {number} [options.retentionDays] - Alias for days
   * @param {number} [options.limit] - Max number of records to delete
   * @returns {Promise<number>} Number of deleted jobs
   */
  async clean(options = {}) {
    await this.ensureTable();

    let olderThan;
    if (options.olderThan !== undefined) {
      olderThan = options.olderThan instanceof Date
        ? options.olderThan
        : new Date(options.olderThan);

      if (Number.isNaN(olderThan.getTime())) {
        throw new Error('clean: invalid olderThan date');
      }
    } else {
      const rawDays = options.days !== undefined
        ? options.days
        : (options.retentionDays !== undefined ? options.retentionDays : 7);
      const days = typeof rawDays === 'number' ? rawDays : Number(rawDays);
      if (Number.isNaN(days) || days < 0) {
        throw new Error('clean: days must be a non-negative number');
      }
      olderThan = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    }

    let statuses = ['completed'];
    if (options.status) {
      if (Array.isArray(options.status)) {
        statuses = options.status;
      } else if (typeof options.status === 'string') {
        if (options.status === '*' || options.status === 'all') {
          statuses = ['completed', 'failed', 'pending'];
        } else {
          statuses = options.status.split(',').map((s) => s.trim()).filter(Boolean);
        }
      }
    }

    const client = this.knex?.client?.config?.client;
    const isSqlite = client === 'sqlite3' || client === 'better-sqlite3';

    let query = this.knex(this.tableName);

    if (statuses.length === 1) {
      query = query.where('status', statuses[0]);
    } else if (statuses.length > 1) {
      query = query.whereIn('status', statuses);
    }

    if (isSqlite) {
      const iso = olderThan.toISOString();
      const cutoffMs = olderThan.getTime();
      query = query.where((builder) => {
        builder
          .whereRaw(
            "((typeof(updated_at) = 'integer' and updated_at < ?) or (typeof(updated_at) = 'text' and updated_at < ?))",
            [cutoffMs, iso]
          )
          .orWhere((b2) => {
            b2.whereNull('updated_at').andWhereRaw(
              "((typeof(created_at) = 'integer' and created_at < ?) or (typeof(created_at) = 'text' and created_at < ?))",
              [cutoffMs, iso]
            );
          });
      });
    } else {
      query = query.where((builder) => {
        builder.where('updated_at', '<', olderThan)
          .orWhere((b2) => {
            b2.whereNull('updated_at').andWhere('created_at', '<', olderThan);
          });
      });
    }

    if (typeof options.limit === 'number' && options.limit > 0) {
      const rows = await query.clone().select('id').limit(options.limit);
      if (rows.length === 0) return 0;
      const ids = rows.map((r) => r.id);
      const deleted = await this.knex(this.tableName).whereIn('id', ids).del();
      return Number(deleted) || 0;
    }

    const deleted = await query.del();
    return Number(deleted) || 0;
  }

  /**
   * Clear all jobs from table
   * @returns {Promise<void>}
   */
  async clear() {
    await this.ensureTable();
    await this.knex(this.tableName).del();
  }

  /**
   * List jobs with filtering, search, pagination, and sorting
   * @param {Object} [filter={}]
   * @param {string} [filter.status] - 'all', 'pending', 'delayed', 'running', 'completed', 'failed'
   * @param {string} [filter.name] - Job name
   * @param {string} [filter.search] - Substring search in id, name, error, data
   * @param {number} [filter.page=1]
   * @param {number} [filter.limit=20]
   * @param {string} [filter.sortBy='createdAt']
   * @param {'asc'|'desc'} [filter.sortOrder='desc']
   * @returns {Promise<{ jobs: Job[], total: number, page: number, limit: number, totalPages: number }>}
   */
  async listJobs(filter = {}) {
    await this.ensureTable();
    const page = Math.max(1, Number(filter.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(filter.limit) || 20));
    const offset = (page - 1) * limit;
    const now = new Date();

    const applyFilters = (query) => {
      if (filter.status && filter.status !== 'all') {
        if (filter.status === 'delayed') {
          query.where('status', 'pending').where('run_at', '>', now);
        } else if (filter.status === 'pending') {
          query.where('status', 'pending').where('run_at', '<=', now);
        } else {
          query.where('status', filter.status);
        }
      }

      if (filter.name) {
        query.where('name', filter.name);
      }

      if (filter.search) {
        const term = `%${filter.search}%`;
        query.where((qb) => {
          qb.where('id', 'like', term)
            .orWhere('name', 'like', term)
            .orWhere('error', 'like', term)
            .orWhere('data', 'like', term);
        });
      }
      return query;
    };

    const countQuery = applyFilters(this.knex(this.tableName).count('* as count')).first();
    const totalRow = await countQuery;
    const total = Number(totalRow?.count || totalRow?.COUNT || 0);

    const sortColumnMap = {
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      runAt: 'run_at',
      priority: 'priority',
      status: 'status',
      name: 'name',
    };
    const sortBy = sortColumnMap[filter.sortBy] || 'created_at';
    const sortOrder = filter.sortOrder === 'asc' ? 'asc' : 'desc';

    const rows = await applyFilters(this.knex(this.tableName).select('*'))
      .orderBy(sortBy, sortOrder)
      .offset(offset)
      .limit(limit);

    const jobs = rows.map((r) => this._rowToJob(r));
    return {
      jobs,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  /**
   * Reschedule or retry a job immediately or with delay
   * @param {string|number} jobId
   * @param {Object} [options={}]
   * @param {number} [options.delayMs=0]
   * @param {boolean} [options.resetAttempts=true]
   * @returns {Promise<Job|null>}
   */
  async retryJob(jobId, options = {}) {
    await this.ensureTable();
    const delayMs = options.delayMs || options.delay || 0;
    const runAt = new Date(Date.now() + Math.max(0, delayMs));
    const updatedAt = new Date();

    const updates = {
      status: 'pending',
      run_at: runAt,
      error: null,
      updated_at: updatedAt,
    };
    if (options.resetAttempts !== false) {
      updates.attempts = 0;
    }

    const updated = await this.knex(this.tableName)
      .where('id', String(jobId))
      .update(updates);

    if (!updated) return null;
    return this.getJob(jobId);
  }

  /**
   * Bulk retry jobs by ID
   * @param {Array<string|number>} jobIds
   * @param {Object} [options={}]
   * @returns {Promise<{ retried: number, jobs: Job[] }>}
   */
  async bulkRetry(jobIds = [], options = {}) {
    const results = [];
    for (const id of jobIds) {
      const retried = await this.retryJob(id, options);
      if (retried) results.push(retried);
    }
    return { retried: results.length, jobs: results };
  }

  /**
   * Cancel (delete) a job by ID
   * @param {string|number} jobId
   * @returns {Promise<{ success: boolean, id: string|number }>}
   */
  async cancelJob(jobId) {
    await this.ensureTable();
    const deleted = await this.knex(this.tableName)
      .where('id', String(jobId))
      .del();
    return { success: deleted > 0, id: jobId };
  }

  /**
   * Convert DB row to Job instance
   * @private
   */
  _rowToJob(row) {
    const data = safeJsonParse(row.data, {});
    const backoff = safeJsonParse(row.backoff, { type: 'exponential', delay: 1000 }) || { type: 'exponential', delay: 1000 };
    const result = safeJsonParse(row.result, null);

    return new Job({
      id: row.id,
      name: row.name,
      data,
      status: row.status,
      attempts: Number(row.attempts),
      maxAttempts: Number(row.max_attempts),
      backoff,
      priority: Number(row.priority),
      timeout: Number(row.timeout),
      progress: Number(row.progress),
      result,
      error: row.error,
      runAt: row.run_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
}

module.exports = { DatabaseQueueAdapter };
