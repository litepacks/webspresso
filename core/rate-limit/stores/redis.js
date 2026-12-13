/**
 * Webspresso Redis Rate Limit Store
 * Distributed sliding window rate limiter backed by Redis.
 * Supports official redis, ioredis, or Webspresso MiniRedisClient.
 * @module core/rate-limit/stores/redis
 */

'use strict';

class RedisRateLimitStore {
  /**
   * @param {Object} options
   * @param {Object} options.client - Redis client instance
   * @param {string} [options.prefix='rl:'] - Key prefix
   * @param {boolean} [options.passOnStoreError=true] - Fail-open on Redis connection errors
   */
  constructor(options = {}) {
    if (!options.client) {
      throw new Error('[RedisRateLimitStore] Requires an initialized redis client');
    }
    this.client = options.client;
    this.prefix = options.prefix || 'rl:';
    this.passOnStoreError = options.passOnStoreError !== false;
  }

  _getKey(key) {
    return `${this.prefix}${key}`;
  }

  /**
   * Increment request count for key within windowMs
   * @param {string} key
   * @param {number} windowMs
   * @returns {Promise<{ totalHits: number, resetTime: Date }>}
   */
  async increment(key, windowMs) {
    const redisKey = this._getKey(key);
    const now = Date.now();
    const threshold = now - windowMs;
    const member = `${now}-${Math.random().toString(36).slice(2, 8)}`;

    try {
      // 1. If client supports multi() with sorted sets (ioredis / node-redis v4)
      if (typeof this.client.multi === 'function') {
        const multi = this.client.multi();
        if (typeof multi.zremrangebyscore === 'function') {
          // ioredis style
          multi.zremrangebyscore(redisKey, 0, threshold);
          multi.zadd(redisKey, now, member);
          multi.zcard(redisKey);
          multi.pexpire(redisKey, windowMs + 1000);
        } else if (typeof multi.zRemRangeByScore === 'function') {
          // node-redis v4 style
          multi.zRemRangeByScore(redisKey, 0, threshold);
          multi.zAdd(redisKey, { score: now, value: member });
          multi.zCard(redisKey);
          multi.pExpire(redisKey, windowMs + 1000);
        } else {
          throw new Error('[RedisRateLimitStore] Redis multi() does not support sorted set commands');
        }

        const execRes = await multi.exec();
        if (!Array.isArray(execRes) || execRes.length < 3) {
          throw new Error('[RedisRateLimitStore] Redis multi().exec() returned invalid response');
        }
        // Handle ioredis tuple [err, res] vs node-redis single value
        const zcardRes = execRes[2];
        if (Array.isArray(zcardRes) && zcardRes[0]) {
          throw zcardRes[0];
        }
        const count = Array.isArray(zcardRes) ? zcardRes[1] : zcardRes;

        return {
          totalHits: Number(count) || 1,
          resetTime: new Date(now + windowMs),
        };
      }

      // 2. Fallback using individual commands (ioredis / node-redis v4)
      if (typeof this.client.zremrangebyscore === 'function' && typeof this.client.zadd === 'function') {
        await this.client.zremrangebyscore(redisKey, 0, threshold);
        await this.client.zadd(redisKey, now, member);
        const count = await this.client.zcard(redisKey);
        if (typeof this.client.pexpire === 'function') {
          await this.client.pexpire(redisKey, windowMs + 1000);
        }
        return {
          totalHits: Number(count) || 1,
          resetTime: new Date(now + windowMs),
        };
      }

      if (typeof this.client.zRemRangeByScore === 'function' && typeof this.client.zAdd === 'function') {
        await this.client.zRemRangeByScore(redisKey, 0, threshold);
        await this.client.zAdd(redisKey, { score: now, value: member });
        const count = await this.client.zCard(redisKey);
        if (typeof this.client.pExpire === 'function') {
          await this.client.pExpire(redisKey, windowMs + 1000);
        }
        return {
          totalHits: Number(count) || 1,
          resetTime: new Date(now + windowMs),
        };
      }

      // 3. Fallback using raw sendCommand (e.g. MiniRedisClient)
      if (typeof this.client.sendCommand === 'function') {
        await this.client.sendCommand(['ZREMRANGEBYSCORE', redisKey, '0', String(threshold)]);
        await this.client.sendCommand(['ZADD', redisKey, String(now), member]);
        const count = await this.client.sendCommand(['ZCARD', redisKey]);
        await this.client.sendCommand(['PEXPIRE', redisKey, String(windowMs + 1000)]);
        return {
          totalHits: Number(count) || 1,
          resetTime: new Date(now + windowMs),
        };
      }

      // 4. Fallback using key per time bucket
      const bucket = Math.floor(now / windowMs);
      const bucketKey = `${redisKey}:${bucket}`;
      this._lastBucketKeys = this._lastBucketKeys || new Map();
      const maxTracked = this.maxTrackedKeys || 10000;
      if (this._lastBucketKeys.size >= maxTracked && !this._lastBucketKeys.has(redisKey)) {
        const oldestKey = this._lastBucketKeys.keys().next().value;
        if (oldestKey !== undefined) {
          this._lastBucketKeys.delete(oldestKey);
        }
      }
      this._lastBucketKeys.set(redisKey, bucketKey);
      let count = 1;
      if (typeof this.client.incr === 'function') {
        count = await this.client.incr(bucketKey);
        if (count === 1 && typeof this.client.pexpire === 'function') {
          await this.client.pexpire(bucketKey, windowMs + 1000);
        }
      } else {
        throw new Error('[RedisRateLimitStore] Redis client does not implement supported rate-limit commands');
      }

      return {
        totalHits: Number(count) || 1,
        resetTime: new Date((bucket + 1) * windowMs),
      };
    } catch (err) {
      if (this.passOnStoreError) {
        // Fail-open: allow request to proceed if Redis is down
        return {
          totalHits: 1,
          resetTime: new Date(now + windowMs),
        };
      }
      throw err;
    }
  }

  /**
   * Decrement request count
   * @param {string} key
   * @returns {Promise<void>}
   */
  async decrement(key) {
    const redisKey = this._getKey(key);
    const targetKey = (this._lastBucketKeys && this._lastBucketKeys.get(redisKey)) || redisKey;
    try {
      if (typeof this.client.zpopmax === 'function') {
        await this.client.zpopmax(redisKey, 1);
      } else if (typeof this.client.zPopMax === 'function') {
        await this.client.zPopMax(redisKey);
      } else if (typeof this.client.sendCommand === 'function') {
        await this.client.sendCommand(['ZPOPMAX', redisKey, '1']);
      } else if (typeof this.client.decr === 'function') {
        await this.client.decr(targetKey);
      }
    } catch (_) {}
  }

  /**
   * Reset hits for a single key
   * @param {string} key
   * @returns {Promise<void>}
   */
  async resetKey(key) {
    const redisKey = this._getKey(key);
    const targetKey = (this._lastBucketKeys && this._lastBucketKeys.get(redisKey)) || null;
    try {
      if (typeof this.client.del === 'function') {
        await this.client.del(redisKey);
        if (targetKey && targetKey !== redisKey) {
          await this.client.del(targetKey);
        }
      } else if (typeof this.client.sendCommand === 'function') {
        await this.client.sendCommand(['DEL', redisKey]);
      }
      if (this._lastBucketKeys) {
        this._lastBucketKeys.delete(redisKey);
      }
    } catch (_) {}
  }

  /**
   * Reset all keys matching prefix
   * @returns {Promise<void>}
   */
  async resetAll() {
    try {
      if (typeof this.client.keys === 'function' && typeof this.client.del === 'function') {
        const keys = await this.client.keys(`${this.prefix}*`);
        if (keys && keys.length > 0) {
          await this.client.del(...keys);
        }
      }
    } catch (_) {}
  }
}

module.exports = {
  RedisRateLimitStore,
};
