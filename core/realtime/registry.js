/**
 * Realtime Subscription Registry & Subscription Handle
 * @module core/realtime/registry
 */

const { RealtimeError } = require('./errors');

/**
 * Generate a deterministic composite key for a subscription from identifier and params
 * 
 * @param {string} identifier
 * @param {Object} [params={}]
 * @returns {string}
 */
function createSubscriptionKey(identifier, params = {}) {
  if (!identifier || typeof identifier !== 'string') {
    throw new RealtimeError('INVALID_ARGUMENT', 'Subscription identifier must be a non-empty string');
  }

  let serializedParams = '';
  if (params && typeof params === 'object' && Object.keys(params).length > 0) {
    const sortedKeys = Object.keys(params).sort();
    const sortedObj = {};
    for (const key of sortedKeys) {
      sortedObj[key] = params[key];
    }
    serializedParams = JSON.stringify(sortedObj);
  }

  return `${identifier}::${serializedParams}`;
}

function normalizeCallbacks(callbacks = {}) {
  return {
    connected: typeof callbacks.connected === 'function' ? callbacks.connected : null,
    disconnected: typeof callbacks.disconnected === 'function' ? callbacks.disconnected : null,
    rejected: typeof callbacks.rejected === 'function' ? callbacks.rejected : null,
    received: typeof callbacks.received === 'function' ? callbacks.received : null,
  };
}

function hasAnyCallback(callbacks) {
  if (!callbacks || typeof callbacks !== 'object') return false;
  return Boolean(
    typeof callbacks.connected === 'function' ||
    typeof callbacks.disconnected === 'function' ||
    typeof callbacks.rejected === 'function' ||
    typeof callbacks.received === 'function'
  );
}

/**
 * Child handle for additional subscribers sharing an active RealtimeSubscription channel
 */
class RealtimeSubscriberHandle {
  constructor(channel, entry) {
    this._channel = channel;
    this._entry = entry;
    this.key = channel.key;
    this.identifier = channel.identifier;
    this.params = channel.params;
    this.callbacks = entry.callbacks;
    this._isUnsubscribed = false;
  }

  send(data) {
    if (this._isUnsubscribed || this._channel._isUnsubscribed) {
      throw new RealtimeError('SUBSCRIPTION_REJECTED', 'Cannot send data on an unsubscribed channel');
    }
    this._channel._sendRaw(data);
  }

  perform(action, data) {
    if (this._isUnsubscribed || this._channel._isUnsubscribed) {
      throw new RealtimeError('SUBSCRIPTION_REJECTED', 'Cannot perform action on an unsubscribed channel');
    }
    this._channel._performRaw(action, data);
  }

  unsubscribe() {
    if (this._isUnsubscribed) return;
    this._isUnsubscribed = true;
    this._entry.unsubscribed = true;
    this._channel._removeSubscriber(this._entry);
  }
}

/**
 * Realtime Subscription Handle
 */
class RealtimeSubscription {
  /**
   * @param {Object} options
   * @param {string} options.key - Unique subscription key
   * @param {string} options.identifier - Topic/Channel identifier (e.g. "project:123")
   * @param {Object} [options.params={}] - Parameters passed to subscription
   * @param {Object} [options.callbacks={}] - Callbacks { connected, disconnected, rejected, received }
   * @param {Function} options.onUnsubscribe - Internal unsubscribe callback
   * @param {Function} options.onSend - Internal send handler
   * @param {Function} options.onPerform - Internal perform handler
   */
  constructor({ key, identifier, params = {}, callbacks = {}, onUnsubscribe, onSend, onPerform }) {
    this.key = key;
    this.identifier = identifier;
    this.params = params;
    this.callbacks = normalizeCallbacks(callbacks);
    this._onUnsubscribe = onUnsubscribe;
    this._onSend = onSend;
    this._onPerform = onPerform;
    this._isUnsubscribed = false;
    this._primaryUnsubscribed = false;
    this._adapterSub = null;
    /** @type {Set<{ callbacks: Object, unsubscribed: boolean }>} */
    this._subscribers = new Set();
    this._primaryEntry = null;

    if (hasAnyCallback(callbacks)) {
      this._primaryEntry = { callbacks: this.callbacks, unsubscribed: false };
      this._subscribers.add(this._primaryEntry);
    }
  }

  /**
   * Attach an additional subscriber to this channel for multi-subscriber fan-out
   * @param {Object} callbacks
   * @returns {RealtimeSubscriberHandle}
   */
  addSubscriber(callbacks = {}) {
    const entry = {
      callbacks: normalizeCallbacks(callbacks),
      unsubscribed: false,
    };
    this._subscribers.add(entry);
    return new RealtimeSubscriberHandle(this, entry);
  }

  /**
   * Number of active fan-out subscribers attached to this channel
   * @returns {number}
   */
  get subscriberCount() {
    return this._subscribers.size;
  }

  _sendRaw(data) {
    if (typeof this._onSend === 'function') {
      this._onSend(this, data);
    }
  }

  _performRaw(action, data) {
    if (typeof this._onPerform === 'function') {
      this._onPerform(this, action, data);
    }
  }

  /**
   * Send data to this subscription
   * @param {unknown} data
   */
  send(data) {
    if (this._isUnsubscribed || this._primaryUnsubscribed) {
      throw new RealtimeError('SUBSCRIPTION_REJECTED', 'Cannot send data on an unsubscribed channel');
    }
    this._sendRaw(data);
  }

  /**
   * Perform an action on this subscription
   * @param {string} action
   * @param {unknown} [data]
   */
  perform(action, data) {
    if (this._isUnsubscribed || this._primaryUnsubscribed) {
      throw new RealtimeError('SUBSCRIPTION_REJECTED', 'Cannot perform action on an unsubscribed channel');
    }
    this._performRaw(action, data);
  }

  _removeSubscriber(entry) {
    if (entry) {
      entry.unsubscribed = true;
      this._subscribers.delete(entry);
    }
    if (this._subscribers.size === 0 && (this._primaryEntry !== null || this._primaryUnsubscribed)) {
      this._finalizeUnsubscribe();
    }
  }

  _finalizeUnsubscribe() {
    if (this._isUnsubscribed) return;
    this._isUnsubscribed = true;
    this._primaryUnsubscribed = true;
    for (const entry of this._subscribers) {
      entry.unsubscribed = true;
    }
    this._subscribers.clear();
    if (typeof this._onUnsubscribe === 'function') {
      this._onUnsubscribe(this);
    }
  }

  /**
   * Unsubscribe from this channel (only tears down transport when last subscriber leaves)
   */
  unsubscribe() {
    if (this._isUnsubscribed || this._primaryUnsubscribed) return;
    this._primaryUnsubscribed = true;
    if (this._primaryEntry) {
      this._primaryEntry.unsubscribed = true;
      this._subscribers.delete(this._primaryEntry);
    }
    if (this._subscribers.size === 0) {
      this._finalizeUnsubscribe();
    }
  }

  notifyReceived(data) {
    if (this._isUnsubscribed) return;
    const size = this._subscribers.size;
    if (size === 0) return;
    if (size === 1) {
      for (const entry of this._subscribers) {
        if (!entry.unsubscribed && entry.callbacks.received) {
          try {
            entry.callbacks.received(data);
          } catch (err) {
            console.error(`[realtime] Error in received callback for "${this.identifier}":`, err);
          }
        }
      }
      return;
    }
    for (const entry of Array.from(this._subscribers)) {
      if (entry.unsubscribed || !entry.callbacks.received) continue;
      try {
        entry.callbacks.received(data);
      } catch (err) {
        console.error(`[realtime] Error in received callback for "${this.identifier}":`, err);
      }
    }
  }

  notifyConnected() {
    if (this._isUnsubscribed) return;
    for (const entry of Array.from(this._subscribers)) {
      if (entry.unsubscribed || !entry.callbacks.connected) continue;
      try {
        entry.callbacks.connected();
      } catch (err) {
        console.error(`[realtime] Error in connected callback for "${this.identifier}":`, err);
      }
    }
  }

  notifyDisconnected() {
    if (this._isUnsubscribed) return;
    for (const entry of Array.from(this._subscribers)) {
      if (entry.unsubscribed || !entry.callbacks.disconnected) continue;
      try {
        entry.callbacks.disconnected();
      } catch (err) {
        console.error(`[realtime] Error in disconnected callback for "${this.identifier}":`, err);
      }
    }
  }

  notifyRejected(error) {
    if (this._isUnsubscribed) return;
    for (const entry of Array.from(this._subscribers)) {
      if (entry.unsubscribed || !entry.callbacks.rejected) continue;
      try {
        entry.callbacks.rejected(error);
      } catch (err) {
        console.error(`[realtime] Error in rejected callback for "${this.identifier}":`, err);
      }
    }
  }
}

/**
 * Subscription Registry
 */
class SubscriptionRegistry {
  constructor() {
    /** @type {Map<string, RealtimeSubscription>} */
    this.subscriptions = new Map();
  }

  has(key) {
    return this.subscriptions.has(key);
  }

  get(key) {
    return this.subscriptions.get(key);
  }

  register({ identifier, params = {}, callbacks = {}, onSend, onPerform, onAdapterSubscribe, onAdapterUnsubscribe }) {
    const key = createSubscriptionKey(identifier, params);

    // If already registered and active, fan out callbacks instead of overwriting
    if (this.subscriptions.has(key)) {
      const existing = this.subscriptions.get(key);
      if (!existing._isUnsubscribed) {
        if (hasAnyCallback(callbacks)) {
          return existing.addSubscriber(callbacks);
        }
        return existing;
      }
    }

    const subscription = new RealtimeSubscription({
      key,
      identifier,
      params,
      callbacks,
      onUnsubscribe: (sub) => {
        this.subscriptions.delete(key);
        if (typeof onAdapterUnsubscribe === 'function') {
          onAdapterUnsubscribe(sub);
        }
      },
      onSend,
      onPerform,
    });

    this.subscriptions.set(key, subscription);

    if (typeof onAdapterSubscribe === 'function') {
      subscription._adapterSub = onAdapterSubscribe(subscription);
    }

    return subscription;
  }

  restoreAll(onAdapterSubscribe) {
    if (typeof onAdapterSubscribe !== 'function') return;

    for (const [key, sub] of this.subscriptions.entries()) {
      if (!sub._isUnsubscribed) {
        try {
          sub._adapterSub = onAdapterSubscribe(sub);
        } catch (err) {
          console.error(`[realtime] Failed to restore subscription "${sub.identifier}":`, err);
        }
      } else {
        this.subscriptions.delete(key);
      }
    }
  }

  notifyAllDisconnected() {
    for (const sub of this.subscriptions.values()) {
      if (!sub._isUnsubscribed) {
        sub.notifyDisconnected();
      }
    }
  }

  clear() {
    for (const sub of Array.from(this.subscriptions.values())) {
      sub._finalizeUnsubscribe();
    }
    this.subscriptions.clear();
  }

  getAll() {
    return Array.from(this.subscriptions.values()).filter((s) => !s._isUnsubscribed);
  }
}

module.exports = {
  createSubscriptionKey,
  RealtimeSubscription,
  RealtimeSubscriberHandle,
  SubscriptionRegistry,
};
