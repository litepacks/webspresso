/**
 * Webspresso In-Memory Rate Limit Store
 * Sliding window algorithm with automatic cleanup and memory bound safety.
 * @module core/rate-limit/stores/memory
 */

'use strict';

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
   * Increment request count for a given key within windowMs
   * @param {string} key
   * @param {number} windowMs
   * @returns {Promise<{ totalHits: number, resetTime: Date }>}
   */
  async increment(key, windowMs) {
    const now = Date.now();
    const threshold = now - windowMs;
    if (windowMs > this._maxWindowMs) {
      this._maxWindowMs = windowMs;
    }

    let timestamps = this.hits.get(key);
    if (!timestamps || timestamps.length === 0) {
      if (this.hits.has(key)) {
        this.hits.delete(key);
      } else if (this.hits.size >= this.maxKeys) {
        const oldestKey = this.hits.keys().next().value;
        if (oldestKey !== undefined) this.hits.delete(oldestKey);
      }
      this.hits.set(key, [now]);
      return {
        totalHits: 1,
        resetTime: new Date(now + windowMs),
      };
    }

    // Filter out expired timestamps only if the oldest timestamp is expired
    if (timestamps[0] <= threshold) {
      let validIndex = 0;
      const len = timestamps.length;
      while (validIndex < len && timestamps[validIndex] <= threshold) {
        validIndex++;
      }
      if (validIndex >= len) {
        timestamps = [now];
        // Refresh key recency for true LRU eviction order
        this.hits.delete(key);
        this.hits.set(key, timestamps);
        return {
          totalHits: 1,
          resetTime: new Date(now + windowMs),
        };
      }
      timestamps = timestamps.slice(validIndex);
    }

    if (timestamps.length < this.maxHitsPerKey) {
      timestamps.push(now);
    }

    // Refresh key recency in Map insertion order (true LRU)
    this.hits.delete(key);
    this.hits.set(key, timestamps);

    const oldest = timestamps[0];
    const resetTime = new Date(oldest + windowMs);

    return {
      totalHits: timestamps.length,
      resetTime,
    };
  }

  /**
   * Decrement request count (e.g. when request is skipped or failed)
   * @param {string} key
   * @returns {Promise<void>}
   */
  async decrement(key) {
    const timestamps = this.hits.get(key);
    if (timestamps && timestamps.length > 0) {
      timestamps.pop();
      if (timestamps.length === 0) {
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
    for (const [key, timestamps] of this.hits.entries()) {
      if (timestamps.length === 0) {
        this.hits.delete(key);
      } else {
        const latest = timestamps[timestamps.length - 1];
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
