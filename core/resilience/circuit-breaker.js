'use strict';

/**
 * Webspresso Enterprise Circuit Breaker
 * Protects downstream systems from cascading failures with CLOSED, OPEN, and HALF_OPEN states,
 * rolling window failure rates, per-call execution timeouts, graceful fallbacks, and event monitoring.
 * @module core/resilience/circuit-breaker
 */

const EventEmitter = require('events');
const { parseDurationMs } = require('../utils/time');
const { CircuitBreakerOpenError, CircuitBreakerTimeoutError } = require('./errors');

const STATE_CLOSED = 'CLOSED';
const STATE_OPEN = 'OPEN';
const STATE_HALF_OPEN = 'HALF_OPEN';

/**
 * @typedef {Object} CircuitBreakerOptions
 * @property {string} [name='default'] - Breaker identifier
 * @property {number} [failureThreshold=5] - Consecutive failure count to open circuit
 * @property {number} [failureRateThreshold] - Percentage failure rate threshold (0.1 to 1.0)
 * @property {number} [minimumRequests=5] - Minimum requests in rolling window for failure rate calculation
 * @property {number|string} [rollingWindowMs=10000] - Rolling window for metrics in ms or duration string
 * @property {number} [successThreshold=2] - Consecutive successes in HALF_OPEN to close circuit
 * @property {number} [halfOpenMaxCalls] - Concurrent trial calls allowed in HALF_OPEN (defaults to successThreshold);
 *   extra calls are rejected like OPEN so a recovering dependency is not flooded
 * @property {number|string} [resetTimeout=10000] - Duration in ms or duration string to stay OPEN before HALF_OPEN
 * @property {number|string} [timeout=0] - Per-call execution timeout in ms or duration string (0 = disabled)
 * @property {function(Error, ...*): *} [fallback] - Fallback handler when OPEN or call fails
 * @property {function(Error): boolean} [isFailure] - Custom error classifier predicate
 * @property {function(string, string, CircuitBreaker): void} [onStateChange] - State transition listener
 */

class CircuitBreaker extends EventEmitter {
  /**
   * @param {CircuitBreakerOptions} [options]
   */
  constructor(options = {}) {
    super();

    this.name = options.name || 'default';
    this.failureThreshold = typeof options.failureThreshold === 'number' ? Math.max(1, options.failureThreshold) : 5;
    this.failureRateThreshold = typeof options.failureRateThreshold === 'number'
      ? Math.min(1, Math.max(0.01, options.failureRateThreshold))
      : null;
    this.minimumRequests = typeof options.minimumRequests === 'number' ? Math.max(1, options.minimumRequests) : 5;
    
    this.rollingWindowMs = options.rollingWindowMs !== undefined
      ? parseDurationMs(options.rollingWindowMs, 10000)
      : (options.rollingWindow !== undefined ? parseDurationMs(options.rollingWindow, 10000) : 10000);

    this.successThreshold = typeof options.successThreshold === 'number' ? Math.max(1, options.successThreshold) : 2;
    this.halfOpenMaxCalls = typeof options.halfOpenMaxCalls === 'number'
      ? Math.max(1, options.halfOpenMaxCalls)
      : this.successThreshold;
    this._halfOpenInFlight = 0;

    this.resetTimeoutMs = options.resetTimeout !== undefined
      ? parseDurationMs(options.resetTimeout, 10000)
      : (options.resetTimeoutMs !== undefined ? parseDurationMs(options.resetTimeoutMs, 10000) : 10000);

    this.timeoutMs = options.timeout !== undefined
      ? parseDurationMs(options.timeout, 0)
      : (options.timeoutMs !== undefined ? parseDurationMs(options.timeoutMs, 0) : 0);

    this.fallback = typeof options.fallback === 'function' ? options.fallback : null;
    this.isFailure = typeof options.isFailure === 'function'
      ? options.isFailure
      : (err) => {
          if (!err) return false;
          const status = err.status || err.statusCode || err.response?.status;
          if (typeof status === 'number' && status >= 400 && status < 500 && status !== 429) {
            return false;
          }
          return true;
        };

    if (typeof options.onStateChange === 'function') {
      this.on('stateChange', options.onStateChange);
    }

    this.state = STATE_CLOSED;
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.lastStateChange = Date.now();
    this.lastFailureTime = null;
    this.lastSuccessTime = null;

    /** @type {Array<{ time: number, success: boolean }>} Rolling window samples */
    this._samples = [];
    this._samplesHead = 0;
    this._failureCount = 0;

    this.metrics = {
      totalCalls: 0,
      successfulCalls: 0,
      failedCalls: 0,
      rejectedCalls: 0,
      timedOutCalls: 0,
      fallbackCalls: 0,
    };
  }

  static get STATE_CLOSED() { return STATE_CLOSED; }
  static get STATE_OPEN() { return STATE_OPEN; }
  static get STATE_HALF_OPEN() { return STATE_HALF_OPEN; }

  get isClosed() { return this.state === STATE_CLOSED; }
  get isOpen() { return this.state === STATE_OPEN; }
  get isHalfOpen() { return this.state === STATE_HALF_OPEN; }

  /**
   * Transition circuit breaker state
   * @private
   */
  _transitionTo(newState) {
    if (this.state === newState) return;

    const oldState = this.state;
    this.state = newState;
    this._stateEpoch = (this._stateEpoch || 0) + 1;
    this._halfOpenInFlight = 0;
    this.lastStateChange = Date.now();

    if (newState === STATE_CLOSED) {
      this.consecutiveFailures = 0;
      this.consecutiveSuccesses = 0;
      this.emit('close', this);
    } else if (newState === STATE_OPEN) {
      this.consecutiveSuccesses = 0;
      this.emit('open', this);
    } else if (newState === STATE_HALF_OPEN) {
      this.consecutiveSuccesses = 0;
      this.emit('halfOpen', this);
    }

    this.emit('stateChange', oldState, newState, this);
  }

  /**
   * Manually force open the circuit
   */
  open() {
    this._transitionTo(STATE_OPEN);
    return this;
  }

  /**
   * Manually force close the circuit
   */
  close() {
    this._transitionTo(STATE_CLOSED);
    return this;
  }

  /**
   * Manually transition to half-open
   */
  halfOpen() {
    this._transitionTo(STATE_HALF_OPEN);
    return this;
  }

  /**
   * Reset circuit breaker state and metrics
   */
  reset() {
    this.state = STATE_CLOSED;
    this._stateEpoch = (this._stateEpoch || 0) + 1;
    this._halfOpenInFlight = 0;
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.lastStateChange = Date.now();
    this.lastFailureTime = null;
    this.lastSuccessTime = null;
    this._samples = [];
    this._samplesHead = 0;
    this._failureCount = 0;

    this.metrics.totalCalls = 0;
    this.metrics.successfulCalls = 0;
    this.metrics.failedCalls = 0;
    this.metrics.rejectedCalls = 0;
    this.metrics.timedOutCalls = 0;
    this.metrics.fallbackCalls = 0;

    return this;
  }

  /**
   * Prune sample measurements outside the rolling window using an amortized O(1) head pointer
   * @private
   */
  _pruneSamples() {
    const len = this._samples.length;
    if (this._samplesHead >= len) return;
    const cutoff = Date.now() - this.rollingWindowMs;
    if (this._samples[this._samplesHead].time >= cutoff) return;

    while (this._samplesHead < len && this._samples[this._samplesHead].time < cutoff) {
      if (!this._samples[this._samplesHead].success) {
        this._failureCount--;
      }
      this._samplesHead++;
    }

    if (this._failureCount < 0) this._failureCount = 0;

    if (this._samplesHead >= len) {
      this._samples = [];
      this._samplesHead = 0;
      this._failureCount = 0;
    } else if (this._samplesHead >= 64 && this._samplesHead * 2 >= len) {
      // Compact only when at least 50% of buffer is consumed and >= 64 slots
      this._samples = this._samples.slice(this._samplesHead);
      this._samplesHead = 0;
    }
  }

  /**
   * Record invocation sample in rolling window
   * @private
   */
  _recordSample(success) {
    this._samples.push({ time: Date.now(), success });
    if (!success) {
      this._failureCount++;
    }
    this._pruneSamples();
  }

  /**
   * Calculate current failure rate in rolling window (0.0 to 1.0)
   */
  getFailureRate() {
    this._pruneSamples();
    const activeCount = this._samples.length - this._samplesHead;
    if (activeCount <= 0) return 0;
    return this._failureCount / activeCount;
  }

  /**
   * Process successful call
   * @private
   */
  _onSuccess(callEpoch) {
    this.lastSuccessTime = Date.now();
    this.metrics.successfulCalls++;
    this._recordSample(true);

    const isStaleEpoch = callEpoch !== undefined && callEpoch !== this._stateEpoch;
    if (this.state === STATE_HALF_OPEN) {
      if (!isStaleEpoch) {
        this.consecutiveSuccesses++;
        if (this.consecutiveSuccesses >= this.successThreshold) {
          this._transitionTo(STATE_CLOSED);
        }
      }
    } else if (this.state === STATE_CLOSED) {
      this.consecutiveFailures = 0;
    }

    this.emit('success', this);
  }

  /**
   * Process failed call
   * @private
   */
  _onFailure(err, callEpoch) {
    this.lastFailureTime = Date.now();
    this.metrics.failedCalls++;
    this._recordSample(false);

    const isStaleEpoch = callEpoch !== undefined && callEpoch !== this._stateEpoch;
    if (this.state === STATE_HALF_OPEN) {
      // Ignore stale failures from an earlier epoch so they don't prematurely trip HALF_OPEN
      if (!isStaleEpoch) {
        this._transitionTo(STATE_OPEN);
      }
    } else if (this.state === STATE_CLOSED) {
      this.consecutiveFailures++;

      // Check consecutive failures
      if (this.consecutiveFailures >= this.failureThreshold) {
        this._transitionTo(STATE_OPEN);
      } else if (
        this.failureRateThreshold !== null &&
        (this._samples.length - this._samplesHead) >= this.minimumRequests &&
        this.getFailureRate() >= this.failureRateThreshold
      ) {
        this._transitionTo(STATE_OPEN);
      }
    }

    this.emit('failure', err, this);
  }

  /**
   * Execute an async function protected by this circuit breaker.
   *
   * @param {Function} fn - Async or sync function to execute
   * @param {...*} args - Arguments forwarded to fn
   * @returns {Promise<*>}
   */
  async execute(fn, ...args) {
    this.metrics.totalCalls++;

    // 1. Check if OPEN state should attempt recovery to HALF_OPEN
    let rejectCall = false;
    if (this.state === STATE_OPEN) {
      const now = Date.now();
      if (now - this.lastStateChange >= this.resetTimeoutMs) {
        this._transitionTo(STATE_HALF_OPEN);
      } else {
        // Fast-fail: Circuit is OPEN and reset timeout has not expired
        rejectCall = true;
      }
    }
    // Only a limited number of trial calls may probe a recovering dependency at once
    if (!rejectCall && this.state === STATE_HALF_OPEN && this._halfOpenInFlight >= this.halfOpenMaxCalls) {
      rejectCall = true;
    }

    if (rejectCall) {
      this.metrics.rejectedCalls++;
      const openErr = new CircuitBreakerOpenError(this.name, this.resetTimeoutMs);

      if (this.fallback) {
        this.metrics.fallbackCalls++;
        this.emit('fallback', openErr, this);
        return await this.fallback(openErr, ...args);
      }

      throw openErr;
    }

    const isTrialCall = this.state === STATE_HALF_OPEN;
    const callEpoch = this._stateEpoch || 0;
    if (isTrialCall) this._halfOpenInFlight++;

    // 2. Execute operation with optional timeout
    let timerId = null;
    let timedOut = false;

    try {
      let execPromise;
      if (this.timeoutMs > 0) {
        const timeoutPromise = new Promise((_, reject) => {
          timerId = setTimeout(() => {
            timedOut = true;
            this.metrics.timedOutCalls++;
            const timeoutErr = new CircuitBreakerTimeoutError(this.name, this.timeoutMs);
            this.emit('timeout', timeoutErr, this);
            reject(timeoutErr);
          }, this.timeoutMs);
          if (typeof timerId?.unref === 'function') timerId.unref();
        });

        const targetPromise = Promise.resolve().then(() => fn(...args));
        // Attach catch handler to prevent unhandled rejection if fn rejects after timeout
        targetPromise.catch(() => {});

        execPromise = Promise.race([
          targetPromise,
          timeoutPromise,
        ]);
      } else {
        execPromise = Promise.resolve().then(() => fn(...args));
      }

      const result = await execPromise;
      this._onSuccess(callEpoch);
      return result;
    } catch (err) {
      const isCountedFailure = this.isFailure(err);
      if (isCountedFailure) {
        this._onFailure(err, callEpoch);
      }

      // If fallback configured, invoke fallback on error
      if (this.fallback) {
        this.metrics.fallbackCalls++;
        this.emit('fallback', err, this);
        return await this.fallback(err, ...args);
      }

      throw err;
    } finally {
      if (timerId) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (isTrialCall && (this._stateEpoch || 0) === callEpoch) {
        this._halfOpenInFlight = Math.max(0, this._halfOpenInFlight - 1);
      }
    }
  }

  /**
   * Manually record a success (useful for tests or custom telemetry integration)
   * @returns {CircuitBreaker}
   */
  recordSuccess() {
    this.metrics.totalCalls++;
    this._onSuccess();
    return this;
  }

  /**
   * Manually record a failure (useful for tests or custom telemetry integration)
   * @param {Error} [err]
   * @returns {CircuitBreaker}
   */
  recordFailure(err = new Error('Circuit breaker failure recorded')) {
    this.metrics.totalCalls++;
    this._onFailure(err);
    return this;
  }

  /**
   * Get the current circuit breaker state
   * @returns {'CLOSED'|'OPEN'|'HALF_OPEN'}
   */
  getState() {
    return this.state;
  }

  /**
   * Wrap a function with this circuit breaker
   * @param {Function} fn
   * @returns {Function}
   */
  wrap(fn) {
    return (...args) => this.execute(fn, ...args);
  }

  /**
   * Telemetry stats snapshot
   */
  getStats() {
    this._pruneSamples();
    return {
      name: this.name,
      state: this.state,
      totalCalls: this.metrics.totalCalls,
      successfulCalls: this.metrics.successfulCalls,
      successes: this.metrics.successfulCalls,
      failedCalls: this.metrics.failedCalls,
      failures: this.metrics.failedCalls,
      rejectedCalls: this.metrics.rejectedCalls,
      timedOutCalls: this.metrics.timedOutCalls,
      fallbackCalls: this.metrics.fallbackCalls,
      consecutiveFailures: this.consecutiveFailures,
      consecutiveSuccesses: this.consecutiveSuccesses,
      failureRate: this.getFailureRate(),
      lastFailureTime: this.lastFailureTime,
      lastSuccessTime: this.lastSuccessTime,
      lastStateChange: this.lastStateChange,
    };
  }
}

/**
 * Factory helper
 * @param {CircuitBreakerOptions} [options]
 * @returns {CircuitBreaker}
 */
function createCircuitBreaker(options) {
  return new CircuitBreaker(options);
}

module.exports = {
  CircuitBreaker,
  createCircuitBreaker,
  STATE_CLOSED,
  STATE_OPEN,
  STATE_HALF_OPEN,
};
