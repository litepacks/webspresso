'use strict';

/**
 * Webspresso - Circuit Breaker Registry
 * Central registry for named CircuitBreaker instances across the application.
 * @module core/resilience/registry
 */

const { CircuitBreaker } = require('./circuit-breaker');

class CircuitBreakerRegistry {
  /**
   * @param {Object} [options]
   * @param {number} [options.maxBreakers=Infinity] - Optional cap on registered breakers (evicts least-recently-used when exceeded)
   */
  constructor(options = {}) {
    /** @type {Map<string, CircuitBreaker>} */
    this.breakers = new Map();
    this.maxBreakers =
      typeof options.maxBreakers === 'number' && Number.isFinite(options.maxBreakers) && options.maxBreakers > 0
        ? Math.floor(options.maxBreakers)
        : Infinity;
  }

  /**
   * Retrieve an existing circuit breaker or create a new one with options.
   * Refreshes recency on hit and enforces `maxBreakers` LRU eviction when configured.
   *
   * @param {string} name - Unique breaker identifier
   * @param {import('./circuit-breaker').CircuitBreakerOptions} [options]
   * @returns {CircuitBreaker}
   */
  getBreaker(name, options = {}) {
    if (!name || typeof name !== 'string') {
      name = 'default';
    }

    if (this.breakers.has(name)) {
      const existing = this.breakers.get(name);
      // Refresh recency in Map order
      this.breakers.delete(name);
      this.breakers.set(name, existing);
      return existing;
    }

    if (this.breakers.size >= this.maxBreakers) {
      const oldestKey = this.breakers.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.breakers.get(oldestKey);
        if (evicted && typeof evicted.removeAllListeners === 'function') {
          evicted.removeAllListeners();
        }
        this.breakers.delete(oldestKey);
      }
    }

    const breaker = new CircuitBreaker({ name, ...options });
    this.breakers.set(name, breaker);
    return breaker;
  }

  /**
   * Check if a named breaker exists
   * @param {string} name
   * @returns {boolean}
   */
  hasBreaker(name) {
    return this.breakers.has(name);
  }

  /**
   * Get all registered circuit breakers
   * @returns {CircuitBreaker[]}
   */
  getAllBreakers() {
    return Array.from(this.breakers.values());
  }

  /**
   * Get telemetry stats summary for all breakers
   * @returns {Record<string, Object>}
   */
  getStats() {
    const summary = {};
    for (const [name, breaker] of this.breakers.entries()) {
      summary[name] = breaker.getStats();
    }
    return summary;
  }

  /**
   * Reset all registered circuit breakers to CLOSED state
   */
  resetAll() {
    for (const breaker of this.breakers.values()) {
      breaker.reset();
    }
  }

  /**
   * Clear all registered breakers
   */
  clear() {
    for (const breaker of this.breakers.values()) {
      breaker.removeAllListeners();
    }
    this.breakers.clear();
  }
}

const circuitBreakerRegistry = new CircuitBreakerRegistry();

function getBreaker(name, options) {
  return circuitBreakerRegistry.getBreaker(name, options);
}

module.exports = {
  CircuitBreakerRegistry,
  circuitBreakerRegistry,
  getBreaker,
};
