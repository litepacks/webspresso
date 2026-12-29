/**
 * Webspresso Redis Rate Limit Store
 * Distributed sliding window rate limiter backed by Redis.
 * Supports official redis, ioredis, or Webspresso MiniRedisClient.
 * @module core/rate-limit/stores/redis
 */

'use strict';

// Atomic sliding-window Lua script: prune expired entries, record hit, count, and refresh TTL in one round-trip
const SLIDING_WINDOW_LUA = [
  "redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[1])",
  "redis.call('ZADD', KEYS[1], ARGV[2], ARGV[3])",
  "local count = redis.call('ZCARD', KEYS[1])",
  "redis.call('PEXPIRE', KEYS[1], ARGV[4])",
  'return count',
].join('\n');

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

  _trackBucketKey(redisKey, bucketKey) {
    this._lastBucketKeys = this._lastBucketKeys || new Map();
    const maxTracked = this.maxTrackedKeys || 10000;
    if (this._lastBucketKeys.size >= maxTracked && !this._lastBucketKeys.has(redisKey)) {
      const oldestKey = this._lastBucketKeys.keys().next().value;
      if (oldestKey !== undefined) {
        this._lastBucketKeys.delete(oldestKey);
      }
    }
    this._lastBucketKeys.set(redisKey, bucketKey);
  }

  /**
   * Increment request count for key within windowMs
   * Uses atomic Lua script or MULTI/EXEC to prevent race conditions and immortal keys.
   * @param {string} key
   * @param {number} windowMs
   * @returns {Promise<{ totalHits: number, resetTime: Date }>}
   */
  async increment(key, windowMs) {
    const redisKey = this._getKey(key);
    const now = Date.now();
    const threshold = now - windowMs;
    const ttlMs = windowMs + 1000;
    const member = `${now}-${Math.random().toString(36).slice(2, 8)}`;

    try {
      // 1. Atomic Lua script via client.eval (ioredis or node-redis v4)
      if (typeof this.client.eval === 'function') {
        const isNodeRedisV4 =
          typeof this.client.zRemRangeByScore === 'function' ||
          (typeof this.client.sendCommand === 'function' && typeof this.client.zremrangebyscore !== 'function');

        const count = isNodeRedisV4
          ? await this.client.eval(SLIDING_WINDOW_LUA, {
              keys: [redisKey],
              arguments: [String(threshold), String(now), member, String(ttlMs)],
            })
          : await this.client.eval(
              SLIDING_WINDOW_LUA,
              1,
              redisKey,
              String(threshold),
              String(now),
              member,
              String(ttlMs)
            );

        return {
          totalHits: Number(count) || 1,
          resetTime: new Date(now + windowMs),
        };
      }

      // 2. Atomic MULTI/EXEC transaction (ioredis / node-redis v4)
      if (typeof this.client.multi === 'function') {
        const multi = this.client.multi();
        if (typeof multi.zremrangebyscore === 'function') {
          // ioredis style sorted set
          multi.zremrangebyscore(redisKey, 0, threshold);
          multi.zadd(redisKey, now, member);
          multi.zcard(redisKey);
          multi.pexpire(redisKey, ttlMs);

          const execRes = await multi.exec();
          if (!Array.isArray(execRes) || execRes.length < 3) {
            throw new Error('[RedisRateLimitStore] Redis multi().exec() returned invalid response');
          }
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

        if (typeof multi.zRemRangeByScore === 'function') {
          // node-redis v4 style sorted set
          multi.zRemRangeByScore(redisKey, 0, threshold);
          multi.zAdd(redisKey, { score: now, value: member });
          multi.zCard(redisKey);
          multi.pExpire(redisKey, ttlMs);

          const execRes = await multi.exec();
          if (!Array.isArray(execRes) || execRes.length < 3) {
            throw new Error('[RedisRateLimitStore] Redis multi().exec() returned invalid response');
          }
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

        if (typeof multi.incr === 'function' && (typeof multi.pexpire === 'function' || typeof multi.pExpire === 'function')) {
          // Atomic fixed-bucket INCR + PEXPIRE inside MULTI/EXEC (no immortal keys)
          const bucket = Math.floor(now / windowMs);
          const bucketKey = `${redisKey}:${bucket}`;
          this._trackBucketKey(redisKey, bucketKey);

          multi.incr(bucketKey);
          if (typeof multi.pexpire === 'function') {
            multi.pexpire(bucketKey, ttlMs);
          } else {
            multi.pExpire(bucketKey, ttlMs);
          }

          const execRes = await multi.exec();
          if (!Array.isArray(execRes) || execRes.length < 1) {
            throw new Error('[RedisRateLimitStore] Redis multi().exec() returned invalid response');
          }
          const incrRes = execRes[0];
          if (Array.isArray(incrRes) && incrRes[0]) {
            throw incrRes[0];
          }
          const count = Array.isArray(incrRes) ? incrRes[1] : incrRes;

          return {
            totalHits: Number(count) || 1,
            resetTime: new Date((bucket + 1) * windowMs),
          };
        }

        throw new Error('[RedisRateLimitStore] Redis multi() does not support sorted set or counter commands');
      }

      // 3. Atomic MULTI/EXEC over raw sendCommand (e.g. MiniRedisClient)
      if (typeof this.client.sendCommand === 'function') {
        await this.client.sendCommand(['MULTI']);
        try {
          await this.client.sendCommand(['ZREMRANGEBYSCORE', redisKey, '0', String(threshold)]);
          await this.client.sendCommand(['ZADD', redisKey, String(now), member]);
          await this.client.sendCommand(['ZCARD', redisKey]);
          await this.client.sendCommand(['PEXPIRE', redisKey, String(ttlMs)]);
          const execRes = await this.client.sendCommand(['EXEC']);
          if (!Array.isArray(execRes) || execRes.length < 3) {
            throw new Error('[RedisRateLimitStore] Redis MULTI/EXEC returned invalid response');
          }
          return {
            totalHits: Number(execRes[2]) || 1,
            resetTime: new Date(now + windowMs),
          };
        } catch (multiErr) {
          try {
            await this.client.sendCommand(['DISCARD']);
          } catch (_) {}
          throw multiErr;
        }
      }

      // 4. Fallback using individual sorted-set commands (ioredis / node-redis v4)
      if (typeof this.client.zremrangebyscore === 'function' && typeof this.client.zadd === 'function') {
        await this.client.zremrangebyscore(redisKey, 0, threshold);
        await this.client.zadd(redisKey, now, member);
        const count = await this.client.zcard(redisKey);
        if (typeof this.client.pexpire === 'function') {
          await this.client.pexpire(redisKey, ttlMs);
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
          await this.client.pExpire(redisKey, ttlMs);
        }
        return {
          totalHits: Number(count) || 1,
          resetTime: new Date(now + windowMs),
        };
      }

      // 5. Fallback using key per time bucket (refresh TTL defensively so keys never become immortal)
      const bucket = Math.floor(now / windowMs);
      const bucketKey = `${redisKey}:${bucket}`;
      this._trackBucketKey(redisKey, bucketKey);
      let count = 1;
      if (typeof this.client.incr === 'function') {
        count = await this.client.incr(bucketKey);
        if (typeof this.client.pexpire === 'function') {
          const shouldSetTtl = count === 1 ||
            typeof this.client.pttl !== 'function' ||
            (await this.client.pttl(bucketKey)) < 0;
          if (shouldSetTtl) {
            await this.client.pexpire(bucketKey, ttlMs);
          }
        } else if (typeof this.client.pExpire === 'function') {
          const shouldSetTtl = count === 1 ||
            typeof this.client.pTTL !== 'function' ||
            (await this.client.pTTL(bucketKey)) < 0;
          if (shouldSetTtl) {
            await this.client.pExpire(bucketKey, ttlMs);
          }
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
   * Non-blocking cursor-based SCAN loop to collect keys matching pattern
   * @param {string} pattern
   * @param {number} [count=100]
   * @returns {Promise<string[]>}
   * @private
   */
  async _scanKeys(pattern, count = 100) {
    const hasScan = typeof this.client.scan === 'function';
    const hasSendCommand = typeof this.client.sendCommand === 'function';

    if (!hasScan && !hasSendCommand) {
      if (typeof this.client.keys === 'function') {
        const res = await this.client.keys(pattern);
        return Array.isArray(res) ? res : [];
      }
      return [];
    }

    const isNodeRedisV4 = hasScan && (
      typeof this.client.scanIterator === 'function' ||
      typeof this.client.zRemRangeByScore === 'function'
    );
    const found = new Set();
    const seenCursors = new Set();
    let cursor = '0';

    while (true) {
      let res;
      if (hasScan) {
        if (isNodeRedisV4) {
          res = await this.client.scan(cursor, { MATCH: pattern, COUNT: count });
        } else {
          res = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', count);
        }
      } else {
        res = await this.client.sendCommand(['SCAN', cursor, 'MATCH', pattern, 'COUNT', String(count)]);
      }

      let nextCursor = '0';
      let batch = [];

      if (Array.isArray(res)) {
        nextCursor = String(res[0] ?? '0');
        batch = Array.isArray(res[1]) ? res[1] : [];
      } else if (res && typeof res === 'object') {
        nextCursor = String(res.cursor ?? '0');
        batch = Array.isArray(res.keys) ? res.keys : [];
      }

      for (const k of batch) {
        found.add(String(k));
      }

      if (nextCursor === '0' || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return Array.from(found);
  }

  /**
   * Reset all keys matching prefix (uses non-blocking SCAN + chunked DEL)
   * @returns {Promise<void>}
   */
  async resetAll() {
    try {
      const keys = await this._scanKeys(`${this.prefix}*`);
      if (keys.length > 0) {
        const CHUNK_SIZE = 500;
        for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
          const chunk = keys.slice(i, i + CHUNK_SIZE);
          if (typeof this.client.del === 'function') {
            await this.client.del(...chunk);
          } else if (typeof this.client.sendCommand === 'function') {
            await this.client.sendCommand(['DEL', ...chunk]);
          }
        }
      }
      if (this._lastBucketKeys) {
        this._lastBucketKeys.clear();
      }
    } catch (_) {}
  }
}

module.exports = {
  RedisRateLimitStore,
};
