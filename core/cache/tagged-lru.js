'use strict';

/**
 * Webspresso - Tagged LRU Cache
 * Combines zero-allocation O(1) LRU eviction, byte budget constraints, and
 * bidirectional tag-based invalidation for ORM query caching and full-app caching.
 * Guaranteed zero dangling Set memory leaks on LRU evictions.
 * @module core/cache/tagged-lru
 */

const { LruCache, safeClone } = require('./lru');

/**
 * Normalizes input tags into clean string array
 * @param {string|string[]|Set<string>} tags
 * @returns {string[]}
 */
function normalizeTags(tags) {
  if (!tags) return [];
  if (typeof tags === 'string') return [tags.trim()];
  if (tags instanceof Set) return Array.from(tags).map(String);
  if (Array.isArray(tags)) return tags.map(String).filter(Boolean);
  return [];
}

class TaggedLruCache {
  /**
   * @param {import('./lru').LruCacheOptions} [options]
   */
  constructor(options = {}) {
    /** @type {Map<string, Set<string>>} */
    this.tagToKeys = new Map();

    /** @type {Map<string, Set<string>>} */
    this.keyToTags = new Map();

    /** @type {Map<string, number>} Monotonic invalidation epoch per tag while getOrSet calls are in-flight */
    this._tagEpochs = new Map();

    /** @type {number} Global invalidation epoch incremented on clear() */
    this._globalEpoch = 0;

    /** @type {Map<string, { promise: Promise<*>, tagSnapshots: Array<[string, number]>|null, globalEpoch: number }>} */
    this._inFlight = new Map();

    /** @type {number} Count of active in-flight getOrSet executions */
    this._activeInFlightCount = 0;

    const userOnEvict = options.onEvict;

    // Connect internal LRU eviction directly to tag cleanup
    this.lru = new LruCache({
      ...options,
      onEvict: (key, value, reason) => {
        this._removeKeyFromTags(key);
        if (typeof userOnEvict === 'function') {
          userOnEvict(key, value, reason);
        }
      },
    });
  }

  get size() {
    return this.lru.size;
  }

  get currentBytes() {
    return this.lru.currentBytes;
  }

  get maxBytes() {
    return this.lru.maxBytes;
  }

  get trackBytes() {
    return this.lru.trackBytes;
  }

  get maxEntries() {
    return this.lru.maxEntries;
  }

  get hits() {
    return this.lru.hits;
  }

  get misses() {
    return this.lru.misses;
  }

  get hitRate() {
    return this.lru.hitRate;
  }

  get evictions() {
    return this.lru.evictions;
  }

  get expirations() {
    return this.lru.expirations;
  }

  /**
   * Clean up all tag mappings for a key (called on eviction, deletion, or tag rewrite)
   * @private
   */
  _removeKeyFromTags(key) {
    const tags = this.keyToTags.get(key);
    if (!tags) return;

    if (typeof tags === 'string') {
      const set = this.tagToKeys.get(tags);
      if (set) {
        set.delete(key);
        if (set.size === 0) {
          this.tagToKeys.delete(tags);
        }
      }
    } else if (Array.isArray(tags)) {
      for (let i = 0; i < tags.length; i++) {
        const set = this.tagToKeys.get(tags[i]);
        if (set) {
          set.delete(key);
          if (set.size === 0) {
            this.tagToKeys.delete(tags[i]);
          }
        }
      }
    } else {
      for (const tag of tags) {
        const set = this.tagToKeys.get(tag);
        if (set) {
          set.delete(key);
          if (set.size === 0) {
            this.tagToKeys.delete(tag);
          }
        }
      }
    }

    this.keyToTags.delete(key);
  }

  /**
   * Associate tags with a key (stores compact string or string[] instead of per-key Set)
   * @private
   */
  _addKeyToTags(key, tags) {
    if (!tags || tags.length === 0) return;

    if (tags.length === 1) {
      const tag = tags[0];
      this.keyToTags.set(key, tag);
      let keySet = this.tagToKeys.get(tag);
      if (!keySet) {
        keySet = new Set();
        this.tagToKeys.set(tag, keySet);
      }
      keySet.add(key);
      return;
    }

    const dedup = [];
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      if (dedup.indexOf(tag) === -1) {
        dedup.push(tag);
        let keySet = this.tagToKeys.get(tag);
        if (!keySet) {
          keySet = new Set();
          this.tagToKeys.set(tag, keySet);
        }
        keySet.add(key);
      }
    }
    this.keyToTags.set(key, dedup.length === 1 ? dedup[0] : dedup);
  }

  /**
   * Retrieve item by key
   */
  get(key) {
    const lru = this.lru;
    const entry = lru._store.get(key);
    if (!entry) {
      lru.misses++;
      return undefined;
    }
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      lru.expirations++;
      lru.misses++;
      lru._removeEntry(key, entry, 'expire');
      return undefined;
    }
    if (lru._store.size > 1) {
      lru._store.delete(key);
      lru._store.set(key, entry);
    }
    lru.hits++;
    return lru.cloneOnRead ? safeClone(entry.value) : entry.value;
  }

  /**
   * Peek item without updating LRU order
   */
  peek(key) {
    return this.lru.peek(key);
  }

  /**
   * Check existence
   */
  has(key) {
    return this.lru.has(key);
  }

  /**
   * Store item with optional tags, TTL, and size
   *
   * @param {string} key
   * @param {*} value
   * @param {Object} [options]
   * @param {string|string[]} [options.tags]
   * @param {string|number} [options.ttl]
   * @param {number} [options.ttlMs]
   * @param {number} [options.size]
   * @returns {this}
   */
  set(key, value, options = {}) {
    const tags = normalizeTags(options.tags);

    // Supersede any in-flight getOrSet for this key so stale results/tags cannot clobber this write
    this._inFlight.delete(key);

    // Clear previous tags before lru.set so stale tags never survive if lru.set rejects (e.g. > maxBytes)
    if (this.keyToTags.has(key)) {
      this._removeKeyFromTags(key);
    }

    // Run lru.set first so any internal _removeEntry('delete') on overwrite fires onEvict BEFORE we bind new tags
    this.lru.set(key, value, options);

    if (tags.length > 0 && this.lru.has(key)) {
      this._addKeyToTags(key, tags);
    }

    return this;
  }

  /**
   * Delete single key
   */
  delete(key) {
    this._inFlight.delete(key);
    this._removeKeyFromTags(key);
    return this.lru.delete(key);
  }

  /**
   * Alias for delete
   */
  del(key) {
    return this.delete(key);
  }

  /**
   * Invalidate all keys matching a specific tag
   *
   * @param {string} tag
   * @returns {number} Count of invalidated keys
   */
  invalidateTag(tag) {
    const tagStr = String(tag);
    if (this._activeInFlightCount > 0) {
      this._tagEpochs.set(tagStr, (this._tagEpochs.get(tagStr) || 0) + 1);
    }

    const keySet = this.tagToKeys.get(tagStr);
    if (!keySet || keySet.size === 0) return 0;

    // Copy keys to array to avoid mutating set during iteration
    const keys = Array.from(keySet);
    for (const key of keys) {
      this._inFlight.delete(key);
      this.lru.delete(key);
    }

    this.tagToKeys.delete(tagStr);
    return keys.length;
  }

  /**
   * Invalidate multiple tags in a single operation
   *
   * @param {string[]|string} tags
   * @returns {number} Total count of invalidated keys
   */
  invalidateTags(tags) {
    const normalized = normalizeTags(tags);
    if (normalized.length === 0) return 0;

    if (this._activeInFlightCount > 0) {
      for (const t of normalized) {
        this._tagEpochs.set(t, (this._tagEpochs.get(t) || 0) + 1);
      }
    }

    const toDelete = new Set();
    for (const t of normalized) {
      const keys = this.tagToKeys.get(t);
      if (keys) {
        for (const k of keys) {
          toDelete.add(k);
        }
      }
    }

    for (const k of toDelete) {
      this._inFlight.delete(k);
      this.lru.delete(k);
    }

    for (const t of normalized) {
      this.tagToKeys.delete(t);
    }

    return toDelete.size;
  }

  /**
   * Check if a tag exists and has active keys
   * @param {string} tag
   * @returns {boolean}
   */
  hasTag(tag) {
    const keys = this.tagToKeys.get(String(tag));
    return Boolean(keys && keys.size > 0);
  }

  /**
   * Get all active keys for a tag
   * @param {string} tag
   * @returns {string[]}
   */
  getKeysForTag(tag) {
    const keys = this.tagToKeys.get(String(tag));
    return keys ? Array.from(keys) : [];
  }

  /**
   * Purge everything
   */
  clear() {
    this._globalEpoch++;
    this._inFlight.clear();
    this._tagEpochs.clear();
    this.tagToKeys.clear();
    this.keyToTags.clear();
    this.lru.clear();
    return this;
  }

  /**
   * Actively prune expired entries
   */
  pruneExpired() {
    return this.lru.pruneExpired();
  }

  /**
   * Check whether an in-flight getOrSet execution has been invalidated by clear() or tag invalidation.
   * @private
   */
  _isInFlightStale(entry) {
    if (this._globalEpoch !== entry.globalEpoch) {
      return true;
    }
    if (entry.tagSnapshots) {
      for (const [tag, epoch] of entry.tagSnapshots) {
        if ((this._tagEpochs.get(tag) || 0) !== epoch) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Thundering herd stampede protection with tagging support and tag-invalidation epoch safety.
   * Captures per-tag generation epochs before executing the loader; if any tag or the cache
   * is invalidated or overwritten while in-flight, stale results/tags will not populate the cache.
   */
  async getOrSet(key, asyncFactory, options = {}) {
    const cached = this.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const existing = this._inFlight.get(key);
    if (existing && !this._isInFlightStale(existing)) {
      const inFlightVal = await existing.promise;
      return this.lru.clone ? safeClone(inFlightVal) : inFlightVal;
    }

    const tags = normalizeTags(options.tags);
    const tagSnapshots = tags.length > 0
      ? tags.map((t) => [t, this._tagEpochs.get(t) || 0])
      : null;
    const globalEpoch = this._globalEpoch;

    this._activeInFlightCount++;
    try {
      const executionPromise = (async () => {
        return await asyncFactory(key);
      })();

      const entry = {
        promise: executionPromise,
        tagSnapshots,
        globalEpoch,
      };
      this._inFlight.set(key, entry);

      let result;
      try {
        result = await executionPromise;
      } catch (err) {
        if (this._inFlight.get(key) === entry) {
          this._inFlight.delete(key);
        }
        throw err;
      }

      const stillCurrent = this._inFlight.get(key) === entry;
      if (stillCurrent) {
        this._inFlight.delete(key);
      }

      if (stillCurrent && !this._isInFlightStale(entry)) {
        this.set(key, result, options);
      }

      return this.lru.clone ? safeClone(result) : result;
    } finally {
      this._activeInFlightCount--;
      if (this._activeInFlightCount === 0 && this._tagEpochs.size > 0) {
        this._tagEpochs.clear();
      }
    }
  }

  /**
   * Returns stats compatible with both LruCache and ORM CacheProvider
   */
  getSizeStats() {
    return {
      entries: this.lru.size,
      tags: this.tagToKeys.size,
      currentBytes: this.lru.currentBytes,
      maxBytes: this.lru.maxBytes,
      maxEntries: this.lru.maxEntries,
      hits: this.lru.hits,
      misses: this.lru.misses,
      hitRate: this.lru.hitRate,
      evictions: this.lru.evictions,
      expirations: this.lru.expirations,
    };
  }

  getStats() {
    return this.getSizeStats();
  }

  resetStats() {
    this.lru.resetStats();
  }

  keys() {
    return this.lru.keys();
  }

  values() {
    return this.lru.values();
  }

  entries() {
    return this.lru.entries();
  }

  [Symbol.iterator]() {
    return this.lru.entries();
  }

  forEach(callback, thisArg) {
    this.lru.forEach(callback, thisArg);
  }
}

/**
 * Factory helper
 * @param {import('./lru').LruCacheOptions} [options]
 * @returns {TaggedLruCache}
 */
function createTaggedLruCache(options) {
  return new TaggedLruCache(options);
}

module.exports = {
  TaggedLruCache,
  createTaggedLruCache,
  normalizeTags,
};
