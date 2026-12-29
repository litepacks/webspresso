/**
 * Webspresso In-Memory Rate Limit Store
 * Sliding window algorithm with automatic cleanup and memory bound safety.
 * @module core/rate-limit/stores/memory
 */

'use strict';

class HitBucket {
  constructor(buf, head = 0) {
    this.buf = buf;
    this.head = head;
  }
  get length() {
    return this.buf.length - this.head;
  }
}

class MemoryRateLimitStore {
  /**
   * @param {Object} [options]
   * @param {number} [options.cleanupIntervalMs=30000] - Interval to sweep expired keys
   */
  constructor(options = {}) {
    /** @type {Map<string, number[]>} Map of key -> timestamps */
    this.hits = new Map();
    this.cleanupIntervalMs = options.cleanupIntervalMs || 30000;
    this.maxKeys = options.maxKeys || 50000;
    this.maxHitsPerKey = options.maxHitsPerKey || 10000;
    this._maxWindowMs = 60000;

    // Periodic sweep to prevent memory growth
    this._cleanupTimer = setInterval(() => {
      this.sweep();
    }, this.cleanupIntervalMs);

    if (this._cleanupTimer.unref) {
      this._cleanupTimer.unref();
    }
  }

  /**
   * Synchronous hot-path increment using O(1) head pointer with amortized compaction.
   * @param {string} key
   * @param {number} windowMs
   * @returns {{ totalHits: number, resetTime: Date }}
   */
  incrementSync(key, windowMs) {
    const now = Date.now();
    const threshold = now - windowMs;
    if (windowMs > this._maxWindowMs) {
      this._maxWindowMs = windowMs;
    }

    let entry = this.hits.get(key);
    if (Array.isArray(entry)) {
      entry = new HitBucket(entry, 0);
      this.hits.set(key, entry);
    }
    if (!entry || entry.head >= entry.buf.length) {
      if (entry) {
        this.hits.delete(key);
      } else if (this.hits.size >= this.maxKeys) {
        const oldestKey = this.hits.keys().next().value;
        if (oldestKey !== undefined) this.hits.delete(oldestKey);
      }
      this.hits.set(key, new HitBucket([now], 0));
      return {
        totalHits: 1,
        resetTime: new Date(now + windowMs),
      };
    }

    let { buf, head } = entry;
    const len = buf.length;

    // Advance head pointer past expired timestamps in O(1) amortized (no slice per hit)
    if (buf[head] <= threshold) {
      while (head < len && buf[head] <= threshold) {
        head++;
      }
      if (head >= len) {
        entry.buf = [now];
        entry.head = 0;
        if (this.hits.size >= (this.maxKeys >> 1)) {
          this.hits.delete(key);
          this.hits.set(key, entry);
        }
        return {
          totalHits: 1,
          resetTime: new Date(now + windowMs),
        };
      }
      // Compact only when dead prefix is substantial
      if (head >= 64 && head * 2 >= len) {
        buf = buf.slice(head);
        head = 0;
        entry.buf = buf;
      }
      entry.head = head;
    }

    const activeCount = buf.length - head;
    if (activeCount < this.maxHitsPerKey) {
      buf.push(now);
    }

    // Refresh key recency only when map is approaching eviction threshold
    if (this.hits.size >= (this.maxKeys >> 1)) {
      this.hits.delete(key);
      this.hits.set(key, entry);
    }

    const oldest = buf[head];
    return {
      totalHits: buf.length - head,
      resetTime: new Date(oldest + windowMs),
    };
  }

  /**
   * Increment request count for a given key within windowMs
   * @param {string} key
   * @param {number} windowMs
   * @returns {Promise<{ totalHits: number, resetTime: Date }>}
   */
  async increment(key, windowMs) {
    return this.incrementSync(key, windowMs);
  }

  /**
   * Decrement request count (e.g. when request is skipped or failed)
   * @param {string} key
   * @returns {Promise<void>}
   */
  async decrement(key) {
    const entry = this.hits.get(key);
    if (!entry) return;
    if (Array.isArray(entry)) {
      entry.pop();
      if (entry.length === 0) this.hits.delete(key);
      return;
    }
    if (entry.head < entry.buf.length) {
      entry.buf.pop();
      if (entry.head >= entry.buf.length) {
        this.hits.delete(key);
      }
    }
  }

  /**
   * Reset hits for a single key
   * @param {string} key
   * @returns {Promise<void>}
   */
  async resetKey(key) {
    this.hits.delete(key);
  }

  /**
   * Reset all stored keys
   * @returns {Promise<void>}
   */
  async resetAll() {
    this.hits.clear();
  }

  /**
   * Sweep stale keys that have no recent hits
   */
  sweep() {
    const now = Date.now();
    const expiryMs = Math.max(this._maxWindowMs * 2, 60000);
    for (const [key, entry] of this.hits.entries()) {
      if (!entry) {
        this.hits.delete(key);
        continue;
      }
      const buf = Array.isArray(entry) ? entry : entry.buf;
      const head = Array.isArray(entry) ? 0 : entry.head;
      if (!buf || head >= buf.length) {
        this.hits.delete(key);
      } else {
        const latest = buf[buf.length - 1];
        if (now - latest > expiryMs) {
          this.hits.delete(key);
        }
      }
    }
  }

  /**
   * Destroy store and stop background cleanup timer
   */
  destroy() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    this.hits.clear();
  }
}

module.exports = {
  MemoryRateLimitStore,
};
