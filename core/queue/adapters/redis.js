/**
 * Distributed Redis Queue Adapter
 * @module core/queue/adapters/redis
 */

'use strict';

const { Job } = require('../job');

class RedisQueueAdapter {
  /**
   * @param {Object} options
   * @param {any} options.client - ioredis or @redis/client instance
   * @param {string} [options.prefix='webspresso:queue:'] - Key prefix
   */
  constructor(options = {}) {
    if (!options.client) {
      throw new Error('RedisQueueAdapter requires a Redis client in options.client');
    }
    this.client = options.client;
    this.prefix = options.prefix || 'webspresso:queue:';
  }

  _key(name) {
    return this.prefix + name;
  }

  /**
   * Enqueue a job into Redis
   * @param {Job} job
   * @returns {Promise<Job>}
   */
  async enqueue(job) {
    const jobInstance = job instanceof Job ? job : new Job(job);
    const jobKey = this._key('job:' + jobInstance.id);
    const delayedKey = this._key('delayed');
    const waitingKey = this._key('waiting');

    const jobData = JSON.stringify(jobInstance.toJSON());

    // Save job payload
    if (typeof this.client.set === 'function') {
      await this.client.set(jobKey, jobData);
    }

    const now = Date.now();
    const runAt = jobInstance.runAt ? jobInstance.runAt.getTime() : now;

    if (runAt > now) {
      // Delayed job
      if (typeof this.client.zadd === 'function') {
        await this.client.zadd(delayedKey, runAt, String(jobInstance.id));
      } else if (typeof this.client.zAdd === 'function') {
        await this.client.zAdd(delayedKey, [{ score: runAt, value: String(jobInstance.id) }]);
      }
    } else {
      // Ready to process (score is negative priority to sort highest priority first)
      const score = (100 - (jobInstance.priority || 10)) * 1000000000000 + runAt;
      if (typeof this.client.zadd === 'function') {
        await this.client.zadd(waitingKey, score, String(jobInstance.id));
      } else if (typeof this.client.zAdd === 'function') {
        await this.client.zAdd(waitingKey, [{ score, value: String(jobInstance.id) }]);
      }
    }

    return jobInstance;
  }

  /**
   * Move due delayed jobs into waiting queue
   * @private
   */
  async _promoteDelayed() {
    const delayedKey = this._key('delayed');
    const waitingKey = this._key('waiting');
    const now = Date.now();

    try {
      let dueIds = [];
      if (typeof this.client.zrangebyscore === 'function') {
        dueIds = await this.client.zrangebyscore(delayedKey, 0, now);
      } else if (typeof this.client.zRangeByScore === 'function') {
        dueIds = await this.client.zRangeByScore(delayedKey, 0, now);
      }

      if (dueIds && dueIds.length > 0) {
        for (const id of dueIds) {
          const strId = String(id);
          // Atomically remove from delayed set first so concurrent workers cannot double-promote
          let removed = 0;
          if (typeof this.client.zrem === 'function') {
            removed = await this.client.zrem(delayedKey, strId);
          } else if (typeof this.client.zRem === 'function') {
            removed = await this.client.zRem(delayedKey, strId);
          }
          if (!removed) continue;

          const job = await this.getJob(id);
          if (job) {
            const score = (100 - (job.priority || 10)) * 1000000000000 + now;
            if (typeof this.client.zadd === 'function') {
              await this.client.zadd(waitingKey, score, strId);
            } else if (typeof this.client.zAdd === 'function') {
              await this.client.zAdd(waitingKey, [{ score, value: strId }]);
            }
          }
        }
      }
    } catch {}
  }

  /**
   * Dequeue next pending job
   * @param {string[]} [jobNames]
   * @returns {Promise<Job|null>}
   */
  async dequeue(jobNames = []) {
    await this._promoteDelayed();

    const waitingKey = this._key('waiting');
    const activeKey = this._key('active');

    let ids = [];
    if (typeof this.client.zrange === 'function') {
      ids = await this.client.zrange(waitingKey, 0, 50);
    } else if (typeof this.client.zRange === 'function') {
      ids = await this.client.zRange(waitingKey, 0, 50);
    }

    if (!ids || ids.length === 0) return null;

    for (const id of ids) {
      const job = await this.getJob(id);
      if (!job) {
        if (typeof this.client.zrem === 'function') await this.client.zrem(waitingKey, String(id));
        else if (typeof this.client.zRem === 'function') await this.client.zRem(waitingKey, String(id));
        continue;
      }

      if (jobNames.length > 0 && !jobNames.includes(job.name)) {
        continue;
      }

      // Claim: ZREM is atomic, so only the worker whose ZREM removed the id owns the job.
      // Concurrent workers read the same ids via ZRANGE; the losers get 0 and move on.
      let removed;
      if (typeof this.client.zrem === 'function') {
        removed = await this.client.zrem(waitingKey, String(id));
      } else if (typeof this.client.zRem === 'function') {
        removed = await this.client.zRem(waitingKey, String(id));
      }
      if (removed === 0 || removed === '0') {
        continue;
      }
      if (typeof this.client.sadd === 'function') {
        await this.client.sadd(activeKey, String(id));
      } else if (typeof this.client.sAdd === 'function') {
        await this.client.sAdd(activeKey, String(id));
      }

      job.status = 'running';
      job.attempts += 1;
      job.updatedAt = new Date();

      const jobKey = this._key('job:' + job.id);
      if (typeof this.client.set === 'function') {
        await this.client.set(jobKey, JSON.stringify(job.toJSON()));
      }

      return job;
    }

    return null;
  }

  /**
   * Dequeue multiple pending jobs up to limit
   * @param {string[]} [jobNames]
   * @param {number} [limit=1]
   * @returns {Promise<Job[]>}
   */
  async dequeueMany(jobNames = [], limit = 1) {
    if (limit <= 1) {
      const single = await this.dequeue(jobNames);
      return single ? [single] : [];
    }

    const jobs = [];
    for (let i = 0; i < limit; i++) {
      const job = await this.dequeue(jobNames);
      if (!job) break;
      jobs.push(job);
    }
    return jobs;
  }

  /**
   * Requeue jobs left in the active set by a crashed or killed worker.
   * A job counts as abandoned once it has not been updated for its own timeout plus graceMs.
   * @param {Object} [options]
   * @param {number} [options.graceMs=60000]
   * @param {Array<string|number>} [options.excludeIds] - Jobs still running in this process
   * @returns {Promise<number>} Number of recovered jobs
   */
  async recoverStale(options = {}) {
    const graceMs = Math.max(0, options.graceMs ?? 60000);
    const exclude = new Set((options.excludeIds || []).map(String));
    const activeKey = this._key('active');
    const now = Date.now();

    let ids = [];
    if (typeof this.client.smembers === 'function') ids = await this.client.smembers(activeKey);
    else if (typeof this.client.sMembers === 'function') ids = await this.client.sMembers(activeKey);

    let recovered = 0;
    for (const id of ids || []) {
      if (exclude.has(String(id))) continue;
      const job = await this.getJob(id);
      if (!job) continue;
      const timeout = Number(job.timeout);
      const updatedAt = job.updatedAt ? new Date(job.updatedAt).getTime() : 0;
      if (!timeout || timeout <= 0 || updatedAt + timeout + graceMs > now) continue;

      // SREM is atomic: only one recovering process wins the job
      let removed;
      if (typeof this.client.srem === 'function') removed = await this.client.srem(activeKey, String(id));
      else if (typeof this.client.sRem === 'function') removed = await this.client.sRem(activeKey, String(id));
      if (removed === 0 || removed === '0') continue;

      if (job.attempts >= job.maxAttempts) {
        await this.fail(id, new Error('Worker stopped while processing job'));
      } else {
        job.status = 'pending';
        job.runAt = new Date(now);
        job.updatedAt = new Date(now);
        await this.enqueue(job);
      }
      recovered++;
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
    const job = await this.getJob(jobId);
    if (!job) return null;

    const activeKey = this._key('active');
    const completedKey = this._key('completed');
    const jobKey = this._key('job:' + jobId);

    if (typeof this.client.srem === 'function') {
      await this.client.srem(activeKey, String(jobId));
      await this.client.sadd(completedKey, String(jobId));
    } else if (typeof this.client.sRem === 'function') {
      await this.client.sRem(activeKey, String(jobId));
      await this.client.sAdd(completedKey, String(jobId));
    }

    job.status = 'completed';
    job.result = result;
    job.progressValue = 100;
    job.updatedAt = new Date();

    if (typeof this.client.set === 'function') {
      await this.client.set(jobKey, JSON.stringify(job.toJSON()));
    }

    return job;
  }

  /**
   * Mark job as failed
   * @param {string|number} jobId
   * @param {any} [error]
   * @returns {Promise<Job|null>}
   */
  async fail(jobId, error = null) {
    const job = await this.getJob(jobId);
    if (!job) return null;

    const activeKey = this._key('active');
    const failedKey = this._key('failed');
    const jobKey = this._key('job:' + jobId);

    if (typeof this.client.srem === 'function') {
      await this.client.srem(activeKey, String(jobId));
      await this.client.sadd(failedKey, String(jobId));
    } else if (typeof this.client.sRem === 'function') {
      await this.client.sRem(activeKey, String(jobId));
      await this.client.sAdd(failedKey, String(jobId));
    }

    job.status = 'failed';
    job.error = error;
    job.updatedAt = new Date();

    if (typeof this.client.set === 'function') {
      await this.client.set(jobKey, JSON.stringify(job.toJSON()));
    }

    return job;
  }

  /**
   * Re-enqueue job for retry
   * @param {string|number} jobId
   * @param {number} delayMs
   * @param {any} [error]
   * @returns {Promise<Job|null>}
   */
  async retry(jobId, delayMs, error = null) {
    const job = await this.getJob(jobId);
    if (!job) return null;

    const activeKey = this._key('active');
    if (typeof this.client.srem === 'function') {
      await this.client.srem(activeKey, String(jobId));
    } else if (typeof this.client.sRem === 'function') {
      await this.client.sRem(activeKey, String(jobId));
    }

    job.status = 'pending';
    job.runAt = new Date(Date.now() + Math.max(0, delayMs));
    job.error = error;
    job.updatedAt = new Date();

    await this.enqueue(job);
    return job;
  }

  /**
   * Get job by ID
   * @param {string|number} jobId
   * @returns {Promise<Job|null>}
   */
  async getJob(jobId) {
    const jobKey = this._key('job:' + jobId);
    let raw = null;
    if (typeof this.client.get === 'function') {
      raw = await this.client.get(jobKey);
    }
    if (!raw) return null;

    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return new Job(parsed);
    } catch {
      return null;
    }
  }

  /**
   * Get stats
   * @returns {Promise<{ pending: number, running: number, completed: number, failed: number, total: number }>}
   */
  async getStats() {
    const waitingKey = this._key('waiting');
    const delayedKey = this._key('delayed');
    const activeKey = this._key('active');
    const completedKey = this._key('completed');
    const failedKey = this._key('failed');

    let pending = 0;
    let delayed = 0;
    let running = 0;
    let completed = 0;
    let failed = 0;

    try {
      if (typeof this.client.zcard === 'function') {
        pending = (await this.client.zcard(waitingKey)) || 0;
        delayed = (await this.client.zcard(delayedKey)) || 0;
        running = (await this.client.scard(activeKey)) || 0;
        completed = (await this.client.scard(completedKey)) || 0;
        failed = (await this.client.scard(failedKey)) || 0;
      } else if (typeof this.client.zCard === 'function') {
        pending = (await this.client.zCard(waitingKey)) || 0;
        delayed = (await this.client.zCard(delayedKey)) || 0;
        running = (await this.client.sCard(activeKey)) || 0;
        completed = (await this.client.sCard(completedKey)) || 0;
        failed = (await this.client.sCard(failedKey)) || 0;
      }
    } catch {}

    const totalPending = pending + delayed;
    return {
      pending: totalPending,
      delayed,
      running,
      completed,
      failed,
      total: totalPending + running + completed + failed,
    };
  }

  /**
   * Delete completed or failed jobs older than a cutoff date
   * @param {Object} [options={}]
   * @param {string|string[]} [options.status=['completed']]
   * @param {Date|string|number} [options.olderThan]
   * @param {number} [options.days=7]
   * @param {number} [options.retentionDays]
   * @param {number} [options.limit]
   * @returns {Promise<number>}
   */
  async clean(options = {}) {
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
          statuses = ['completed', 'failed'];
        } else {
          statuses = options.status.split(',').map((s) => s.trim()).filter(Boolean);
        }
      }
    }

    const cutoffTime = olderThan.getTime();
    let deletedCount = 0;
    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : Infinity;

    for (const status of statuses) {
      const setKey = this._key(status);
      let jobIds = [];
      try {
        if (typeof this.client.smembers === 'function') {
          jobIds = (await this.client.smembers(setKey)) || [];
        } else if (typeof this.client.sMembers === 'function') {
          jobIds = (await this.client.sMembers(setKey)) || [];
        }
      } catch {}

      for (const id of jobIds) {
        if (deletedCount >= limit) break;
        const job = await this.getJob(id);
        const jobTime = job?.updatedAt ? new Date(job.updatedAt).getTime() : 0;
        if (!job || jobTime < cutoffTime) {
          if (typeof this.client.srem === 'function') {
            await this.client.srem(setKey, id);
          } else if (typeof this.client.sRem === 'function') {
            await this.client.sRem(setKey, id);
          }
          if (typeof this.client.del === 'function') {
            await this.client.del(this._key('job:' + id));
          }
          deletedCount++;
        }
      }
    }

    return deletedCount;
  }

  /**
   * Clear all queue keys
   * @returns {Promise<void>}
   */
  async clear() {
    const keys = [
      this._key('waiting'),
      this._key('delayed'),
      this._key('active'),
      this._key('completed'),
      this._key('failed'),
    ];
    for (const k of keys) {
      if (typeof this.client.del === 'function') await this.client.del(k);
    }
  }
}

module.exports = { RedisQueueAdapter };
