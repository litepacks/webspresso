/**
 * Webspresso Distributed Redis Session Store & Tracker
 * Zero-dependency express-session store and device management tracker for stateless scale-out
 * (Google Cloud Run, AWS ECS/Fargate, Kubernetes, PM2 Cluster)
 * @module core/auth/redis-session
 */

'use strict';

const net = require('net');
const tls = require('tls');
const { EventEmitter } = require('events');
const { parseUserAgent } = require('./user-agent');

/**
 * In-Memory Redis Simulation Client
 * Useful for development, testing, and offline fallback without an active Redis instance.
 */
class InMemoryRedisClient extends EventEmitter {
  constructor() {
    super();
    /** @type {Map<string, { value: string, expiresAt: number | null }>} */
    this._data = new Map();
    /** @type {Map<string, Set<string>>} */
    this._sets = new Map();
    this.status = 'ready';
  }

  _isExpired(item) {
    if (!item || item.expiresAt === null) return false;
    return Date.now() > item.expiresAt;
  }

  async get(key) {
    const item = this._data.get(String(key));
    if (!item) return null;
    if (this._isExpired(item)) {
      this._data.delete(String(key));
      return null;
    }
    return item.value;
  }

  async set(key, val, ...args) {
    const k = String(key);
    const v = String(val);
    let ttlSeconds = null;

    if (args.length >= 2 && String(args[0]).toUpperCase() === 'EX') {
      ttlSeconds = Number(args[1]);
    } else if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
      if (args[0].ex || args[0].EX) {
        ttlSeconds = Number(args[0].ex || args[0].EX);
      }
    }

    const expiresAt = ttlSeconds && ttlSeconds > 0 ? Date.now() + (ttlSeconds * 1000) : null;
    this._data.set(k, { value: v, expiresAt });
    return 'OK';
  }

  async del(...keys) {
    const flatKeys = keys.flat().filter((k) => typeof k !== 'function');
    let count = 0;
    for (const k of flatKeys) {
      const sk = String(k);
      if (this._data.delete(sk)) count++;
      if (this._sets.delete(sk)) count++;
    }
    return count;
  }

  async expire(key, seconds) {
    const k = String(key);
    const item = this._data.get(k);
    if (!item || this._isExpired(item)) return 0;
    item.expiresAt = Date.now() + (Number(seconds) * 1000);
    return 1;
  }

  async ttl(key) {
    const k = String(key);
    const item = this._data.get(k);
    if (!item) return -2;
    if (this._isExpired(item)) {
      this._data.delete(k);
      return -2;
    }
    if (item.expiresAt === null) return -1;
    const remaining = Math.ceil((item.expiresAt - Date.now()) / 1000);
    return remaining > 0 ? remaining : -2;
  }

  async sadd(key, ...members) {
    const k = String(key);
    let set = this._sets.get(k);
    if (!set) {
      set = new Set();
      this._sets.set(k, set);
    }
    let added = 0;
    for (const m of members.flat()) {
      if (typeof m === 'function') continue;
      const sm = String(m);
      if (!set.has(sm)) {
        set.add(sm);
        added++;
      }
    }
    return added;
  }

  async srem(key, ...members) {
    const k = String(key);
    const set = this._sets.get(k);
    if (!set) return 0;
    let removed = 0;
    for (const m of members.flat()) {
      if (typeof m === 'function') continue;
      if (set.delete(String(m))) removed++;
    }
    if (set.size === 0) {
      this._sets.delete(k);
    }
    return removed;
  }

  async smembers(key) {
    const k = String(key);
    const set = this._sets.get(k);
    if (!set) return [];
    return Array.from(set);
  }

  async sismember(key, member) {
    const k = String(key);
    const set = this._sets.get(k);
    if (!set) return 0;
    return set.has(String(member)) ? 1 : 0;
  }

  async keys(pattern = '*') {
    const results = [];
    const regex = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$');
    for (const [k, item] of this._data.entries()) {
      if (!this._isExpired(item) && regex.test(k)) {
        results.push(k);
      }
    }
    for (const k of this._sets.keys()) {
      if (regex.test(k) && !results.includes(k)) {
        results.push(k);
      }
    }
    return results;
  }

  async scan(cursor = '0', ...args) {
    let pattern = '*';
    let count = 100;
    if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
      if (args[0].MATCH || args[0].match) pattern = String(args[0].MATCH || args[0].match);
      if (args[0].COUNT || args[0].count) count = Number(args[0].COUNT || args[0].count) || 100;
    } else {
      for (let i = 0; i < args.length; i++) {
        const token = String(args[i]).toUpperCase();
        if (token === 'MATCH' && i + 1 < args.length) {
          pattern = String(args[++i]);
        } else if (token === 'COUNT' && i + 1 < args.length) {
          count = Number(args[++i]) || 100;
        }
      }
    }
    const allKeys = await this.keys(pattern);
    const start = Math.max(0, parseInt(String(cursor), 10) || 0);
    const batchSize = Math.max(1, count);
    const batch = allKeys.slice(start, start + batchSize);
    const nextCursor = start + batchSize < allKeys.length ? String(start + batchSize) : '0';
    return [nextCursor, batch];
  }

  async ping() {
    return 'PONG';
  }

  async quit() {
    this._data.clear();
    this._sets.clear();
    this.status = 'end';
    return 'OK';
  }

  async disconnect() {
    return this.quit();
  }
}

/**
 * Lightweight Zero-Dependency RESP Redis Client over Node.js TCP/TLS Socket
 */
class MiniRedisClient extends EventEmitter {
  /**
   * @param {string|Object} urlOrOptions
   */
  constructor(urlOrOptions = {}) {
    super();

    let host = '127.0.0.1';
    let port = 6379;
    let username = null;
    let password = null;
    let db = 0;
    let useTls = false;

    if (typeof urlOrOptions === 'string') {
      try {
        const u = new URL(urlOrOptions);
        host = u.hostname || '127.0.0.1';
        port = u.port ? Number(u.port) : 6379;
        username = u.username ? decodeURIComponent(u.username) : null;
        password = u.password ? decodeURIComponent(u.password) : null;
        useTls = u.protocol === 'rediss:';
        if (u.pathname && u.pathname.length > 1) {
          const parsedDb = parseInt(u.pathname.slice(1), 10);
          if (!isNaN(parsedDb)) db = parsedDb;
        }
      } catch {
        // Fallback to default host/port
      }
      this.tlsOptions = {};
    } else if (typeof urlOrOptions === 'object' && urlOrOptions !== null) {
      host = urlOrOptions.host || '127.0.0.1';
      port = urlOrOptions.port ? Number(urlOrOptions.port) : 6379;
      username = urlOrOptions.username ? String(urlOrOptions.username) : null;
      password = urlOrOptions.password || null;
      db = urlOrOptions.db || 0;
      useTls = Boolean(urlOrOptions.tls);
      if (typeof urlOrOptions.tls === 'object' && urlOrOptions.tls !== null) {
        this.tlsOptions = { ...urlOrOptions.tls };
      } else {
        this.tlsOptions = {};
      }
    } else {
      this.tlsOptions = {};
    }

    this.host = host;
    this.port = port;
    this.username = username;
    this.password = password;
    this.db = db;
    this.useTls = useTls;

    this.socket = null;
    this.connected = false;
    this.connecting = false;
    this._queue = [];
    this._buffer = Buffer.alloc(0);
    this.status = 'init';
  }

  /**
   * Ensure TCP/TLS connection to Redis server
   * @returns {Promise<void>}
   */
  connect() {
    if (this.connected && this.socket && !this.socket.destroyed) {
      return Promise.resolve();
    }
    if (this._connectPromise) {
      return this._connectPromise;
    }

    this.connecting = true;
    this.status = 'connecting';

    this._connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      let socket = null;

      const onConnect = async () => {
        try {
          if (!socket || socket.destroyed || this.socket !== socket) {
            throw new Error('Redis connection closed');
          }
          if (this.password) {
            const authCmd = this.username
              ? ['AUTH', this.username, this.password]
              : ['AUTH', this.password];
            await this.sendCommand(authCmd, { bypassConnect: true });
          }
          if (this.db > 0) {
            await this.sendCommand(['SELECT', String(this.db)], { bypassConnect: true });
          }
          if (!socket || socket.destroyed || this.socket !== socket) {
            throw new Error('Redis connection closed');
          }
          this.connected = true;
          this.connecting = false;
          this.status = 'ready';
          this._connectPromise = null;
          this.emit('ready');
          settleResolve();
        } catch (err) {
          this._connectPromise = null;
          this.destroy();
          settleReject(err);
        }
      };

      const onError = (err) => {
        this.connecting = false;
        this.connected = false;
        this._connectPromise = null;
        this.status = 'error';
        if (this.listenerCount('error') > 0) {
          this.emit('error', err);
        }
        // Reject all queued commands
        while (this._queue.length > 0) {
          const item = this._queue.shift();
          item.reject(err);
        }
        settleReject(err);
      };

      try {
        if (this.useTls) {
          const tlsConnectOpts = {
            host: this.host,
            port: this.port,
            rejectUnauthorized: this.tlsOptions?.rejectUnauthorized !== undefined
              ? Boolean(this.tlsOptions.rejectUnauthorized)
              : true,
            ...(this.tlsOptions || {}),
          };
          socket = tls.connect(tlsConnectOpts, onConnect);
        } else {
          socket = net.createConnection({ host: this.host, port: this.port }, onConnect);
        }
        this.socket = socket;
      } catch (err) {
        return onError(err);
      }

      if (!socket || socket.destroyed) {
        return onError(new Error('Redis socket unavailable'));
      }

      if (typeof socket.setNoDelay === 'function') {
        socket.setNoDelay(true);
      }
      if (typeof socket.setKeepAlive === 'function') {
        socket.setKeepAlive(true, 10000);
      }

      socket.on('data', (chunk) => {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        this._buffer = this._buffer.length === 0 ? bufChunk : Buffer.concat([this._buffer, bufChunk]);
        this._processBuffer();
      });

      socket.on('error', (err) => {
        if (this.connecting) {
          onError(err);
        } else if (this.listenerCount('error') > 0) {
          this.emit('error', err);
        }
      });

      socket.on('close', () => {
        const wasConnecting = this.connecting;
        this.connected = false;
        this.connecting = false;
        this.status = 'close';
        this._buffer = Buffer.alloc(0);
        if (this.socket === socket) {
          this.socket = null;
        }
        const closeErr = new Error('Redis connection closed');
        while (this._queue.length > 0) {
          const item = this._queue.shift();
          item.reject(closeErr);
        }
        if (wasConnecting && this._connectPromise) {
          this._connectPromise = null;
          settleReject(closeErr);
        }
        this.emit('close');
      });
    });

    return this._connectPromise;
  }

  /**
   * Parse RESP stream response from UTF-8 Buffer
   * @private
   */
  _processBuffer() {
    while (this._queue.length > 0 && this._buffer.length > 0) {
      const parsed = this._parseResp(this._buffer);
      if (!parsed) break; // Incomplete response in buffer, wait for more data

      this._buffer = this._buffer.subarray(parsed.bytesRead);
      const pending = this._queue.shift();

      if (parsed.isError) {
        pending.reject(new Error(parsed.value));
      } else {
        pending.resolve(parsed.value);
      }
    }
  }

  /**
   * Parse a single RESP token using byte offsets (UTF-8 safe for multi-byte characters)
   * @param {Buffer|string} input
   * @returns {{ value: any, bytesRead: number, isError?: boolean }|null}
   * @private
   */
  _parseResp(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ''), 'utf8');
    if (buf.length === 0) return null;
    const type = buf[0];
    const crlf = buf.indexOf('\r\n');
    if (crlf === -1) return null;

    if (type === 43 /* '+' */) {
      return { value: buf.subarray(1, crlf).toString('utf8'), bytesRead: crlf + 2 };
    }

    if (type === 45 /* '-' */) {
      return { value: buf.subarray(1, crlf).toString('utf8'), bytesRead: crlf + 2, isError: true };
    }

    if (type === 58 /* ':' */) {
      return { value: parseInt(buf.subarray(1, crlf).toString('ascii'), 10), bytesRead: crlf + 2 };
    }

    if (type === 36 /* '$' */) {
      const len = parseInt(buf.subarray(1, crlf).toString('ascii'), 10);
      if (len === -1) {
        return { value: null, bytesRead: crlf + 2 };
      }
      const start = crlf + 2;
      const end = start + len;
      if (buf.length < end + 2) return null; // Not enough bytes yet
      return { value: buf.subarray(start, end).toString('utf8'), bytesRead: end + 2 };
    }

    if (type === 42 /* '*' */) {
      const count = parseInt(buf.subarray(1, crlf).toString('ascii'), 10);
      if (count === -1) {
        return { value: null, bytesRead: crlf + 2 };
      }
      let offset = crlf + 2;
      const arr = [];
      for (let i = 0; i < count; i++) {
        const item = this._parseResp(buf.subarray(offset));
        if (!item) return null;
        arr.push(item.value);
        offset += item.bytesRead;
      }
      return { value: arr, bytesRead: offset };
    }

    // Unrecognized protocol fallback
    return { value: buf.subarray(0, crlf).toString('utf8'), bytesRead: crlf + 2 };
  }

  /**
   * Send a raw Redis command
   * @param {Array<string|number>} args
   * @param {Object} [opts]
   * @returns {Promise<any>}
   */
  async sendCommand(args, opts = {}) {
    if ((!this.connected || !this.socket || this.socket.destroyed) && !opts.bypassConnect) {
      await this.connect();
    }

    const socket = this.socket;
    if (!socket || socket.destroyed || socket.writable === false) {
      throw new Error('Redis socket is not connected');
    }

    return new Promise((resolve, reject) => {
      // Encode command in RESP format: *<len>\r\n$<l1>\r\n<arg1>\r\n...
      let payload = `*${args.length}\r\n`;
      for (const arg of args) {
        const s = String(arg ?? '');
        payload += `$${Buffer.byteLength(s, 'utf8')}\r\n${s}\r\n`;
      }

      this._queue.push({ resolve, reject });
      try {
        socket.write(payload);
      } catch (err) {
        const idx = this._queue.findIndex((item) => item.reject === reject);
        if (idx !== -1) this._queue.splice(idx, 1);
        reject(err);
      }
    });
  }

  async get(key) {
    return await this.sendCommand(['GET', key]);
  }

  async set(key, val, ...args) {
    const cmd = ['SET', key, val];
    if (args.length >= 2 && String(args[0]).toUpperCase() === 'EX') {
      cmd.push('EX', args[1]);
    } else if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
      const ex = args[0].ex || args[0].EX;
      if (ex) cmd.push('EX', ex);
    }
    return await this.sendCommand(cmd);
  }

  async del(...keys) {
    return await this.sendCommand(['DEL', ...keys.flat()]);
  }

  async expire(key, seconds) {
    return await this.sendCommand(['EXPIRE', key, seconds]);
  }

  async ttl(key) {
    return await this.sendCommand(['TTL', key]);
  }

  async sadd(key, ...members) {
    return await this.sendCommand(['SADD', key, ...members.flat()]);
  }

  async srem(key, ...members) {
    return await this.sendCommand(['SREM', key, ...members.flat()]);
  }

  async smembers(key) {
    const res = await this.sendCommand(['SMEMBERS', key]);
    return Array.isArray(res) ? res : [];
  }

  async sismember(key, member) {
    return await this.sendCommand(['SISMEMBER', key, member]);
  }

  async keys(pattern = '*') {
    const res = await this.sendCommand(['KEYS', pattern]);
    return Array.isArray(res) ? res : [];
  }

  async scan(cursor = '0', ...args) {
    const cmd = ['SCAN', String(cursor)];
    if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
      if (args[0].MATCH || args[0].match) cmd.push('MATCH', String(args[0].MATCH || args[0].match));
      if (args[0].COUNT || args[0].count) cmd.push('COUNT', String(args[0].COUNT || args[0].count));
    } else {
      for (const arg of args) {
        cmd.push(String(arg));
      }
    }
    const res = await this.sendCommand(cmd);
    if (Array.isArray(res) && res.length >= 2) {
      return [String(res[0]), Array.isArray(res[1]) ? res[1] : []];
    }
    return ['0', []];
  }

  async ping() {
    return await this.sendCommand(['PING']);
  }

  async quit() {
    try {
      if (this.connected && this.socket && !this.socket.destroyed) {
        await this.sendCommand(['QUIT']);
      }
    } catch {
      // Ignore quit error
    } finally {
      this.destroy();
    }
    return 'OK';
  }

  destroy() {
    this.connected = false;
    this.connecting = false;
    this._connectPromise = null;
    this.status = 'end';
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed && typeof socket.destroy === 'function') {
      socket.destroy();
    }
    while (this._queue.length > 0) {
      const item = this._queue.shift();
      item.reject(new Error('Redis connection destroyed'));
    }
  }

  async disconnect() {
    return this.quit();
  }
}

/**
 * Factory helper for Redis client creation
 * @param {string|Object} [urlOrOptions]
 * @returns {MiniRedisClient|InMemoryRedisClient}
 */
function createMiniRedisClient(urlOrOptions = {}) {
  if (urlOrOptions?.inMemory || urlOrOptions === 'memory') {
    return new InMemoryRedisClient();
  }
  return new MiniRedisClient(urlOrOptions);
}

/**
 * Standardize call to any Redis client (ioredis, node-redis v4/v3, mini client, or in-memory)
 * @param {Object} client
 * @param {string} method
 * @param {Array<any>} args
 * @returns {Promise<any>}
 */
async function invokeRedis(client, method, args) {
  if (!client) {
    throw new Error(`[invokeRedis] Redis client instance is required.`);
  }

  let fn = client[method];
  if (typeof fn !== 'function') {
    const lower = method.toLowerCase();
    if (typeof client[lower] === 'function') {
      fn = client[lower];
    } else {
      throw new Error(`[invokeRedis] Redis client does not support method "${method}"`);
    }
  }

  if (client instanceof InMemoryRedisClient || client instanceof MiniRedisClient || typeof client.sendCommand === 'function') {
    return await fn.call(client, ...args);
  }

  // Handle callback vs Promise-based clients
  return new Promise((resolve, reject) => {
    let called = false;
    let result;
    try {
      result = fn.call(client, ...args, (err, val) => {
        if (called) return;
        called = true;
        if (err) return reject(err);
        resolve(val);
      });
    } catch (err) {
      return reject(err);
    }

    if (result && typeof result.then === 'function') {
      result.then(
        (val) => {
          if (!called) {
            called = true;
            resolve(val);
          }
        },
        (err) => {
          if (!called) {
            called = true;
            reject(err);
          }
        }
      );
    }
  });
}

/**
 * Non-blocking cursor-based SCAN loop over Redis keys matching `pattern`.
 * Supports MiniRedisClient, InMemoryRedisClient, ioredis, node-redis v4, and raw sendCommand.
 * Falls back to `keys()` only if the custom mock client does not expose `scan` or `sendCommand`.
 *
 * @param {Object} client
 * @param {string} pattern
 * @param {number} [count=100]
 * @returns {Promise<string[]>}
 */
async function scanRedisKeys(client, pattern, count = 100) {
  if (!client) return [];

  const hasScan = typeof client.scan === 'function';
  const hasSendCommand = typeof client.sendCommand === 'function';

  if (!hasScan && !hasSendCommand) {
    if (typeof client.keys === 'function') {
      const res = await invokeRedis(client, 'keys', [pattern]);
      return Array.isArray(res) ? res : [];
    }
    return [];
  }

  const isNodeRedisV4 = hasScan && typeof client.scanIterator === 'function';
  const found = new Set();
  const seenCursors = new Set();
  let cursor = '0';

  while (true) {
    let res;
    if (hasScan) {
      if (isNodeRedisV4) {
        res = await client.scan(cursor, { MATCH: pattern, COUNT: count });
      } else {
        res = await invokeRedis(client, 'scan', [cursor, 'MATCH', pattern, 'COUNT', count]);
      }
    } else {
      res = await client.sendCommand(['SCAN', cursor, 'MATCH', pattern, 'COUNT', String(count)]);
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
 * Get express-session Store class
 */
function getExpressSessionStoreClass() {
  try {
    const s = require('express-session');
    if (s && s.Store) return s.Store;
  } catch {
    // express-session not installed or running in standalone test
  }
  return EventEmitter;
}

const BaseStore = getExpressSessionStoreClass();

/**
 * Zero-Dependency Redis Session Store for Express-Session
 * Implements express-session Store contract: get, set, destroy, touch, all, length, clear
 */
class RedisSessionStore extends BaseStore {
  /**
   * @param {Object} options
   * @param {Object} [options.client] - Redis client (ioredis, @redis/client, or MiniRedisClient)
   * @param {string} [options.url] - Redis URL (auto-instantiates MiniRedisClient if client omitted)
   * @param {string} [options.prefix='sess:'] - Session key prefix
   * @param {number} [options.ttl=86400] - Default TTL in seconds (24h)
   * @param {boolean} [options.disableTouch=false] - Disable touch TTL renewal
   * @param {boolean} [options.inMemory=false] - Use in-memory client
   * @param {Object} [options.serializer=JSON] - Custom JSON serializer { parse, stringify }
   */
  constructor(options = {}) {
    super();

    this.prefix = options.prefix || 'sess:';
    this.ttl = Number(options.ttl || 86400);
    this.disableTouch = Boolean(options.disableTouch);
    this.serializer = options.serializer || JSON;

    if (options.client) {
      this.client = options.client;
    } else if (options.inMemory || (!options.url && !process.env.REDIS_URL)) {
      this.client = new InMemoryRedisClient();
    } else {
      const redisUrl = options.url || process.env.REDIS_URL;
      this.client = new MiniRedisClient(redisUrl);
    }

    this.emit('connect');
  }

  _getKey(sid) {
    return `${this.prefix}${sid}`;
  }

  /**
   * Calculate session TTL in seconds from express-session cookie
   * @param {Object} sess
   * @returns {number}
   */
  _getTtl(sess) {
    if (sess?.cookie?.maxAge) {
      const sec = Math.ceil(Number(sess.cookie.maxAge) / 1000);
      if (sec > 0) return sec;
    }
    return this.ttl;
  }

  /**
   * express-session get(sid, callback)
   */
  get(sid, callback = () => {}) {
    const key = this._getKey(sid);
    invokeRedis(this.client, 'get', [key])
      .then((raw) => {
        if (!raw) return callback(null, null);
        try {
          const sess = this.serializer.parse(raw);
          return callback(null, sess);
        } catch (err) {
          return callback(err);
        }
      })
      .catch((err) => callback(err));
  }

  /**
   * express-session set(sid, sess, callback)
   */
  set(sid, sess, callback = () => {}) {
    const key = this._getKey(sid);
    const ttl = this._getTtl(sess);

    let serialized;
    try {
      serialized = this.serializer.stringify(sess);
    } catch (err) {
      return callback(err);
    }

    invokeRedis(this.client, 'set', [key, serialized, 'EX', ttl])
      .then(() => callback(null))
      .catch((err) => callback(err));
  }

  /**
   * express-session destroy(sid, callback)
   */
  destroy(sid, callback = () => {}) {
    const key = this._getKey(sid);
    invokeRedis(this.client, 'del', [key])
      .then(() => callback(null))
      .catch((err) => callback(err));
  }

  /**
   * express-session touch(sid, sess, callback)
   */
  touch(sid, sess, callback = () => {}) {
    if (this.disableTouch) {
      return callback(null);
    }

    const key = this._getKey(sid);
    const ttl = this._getTtl(sess);

    invokeRedis(this.client, 'expire', [key, ttl])
      .then(() => callback(null))
      .catch((err) => callback(err));
  }

  /**
   * Fetch all active sessions (uses non-blocking SCAN)
   * @param {Function} [callback]
   */
  all(callback = () => {}) {
    const pattern = `${this.prefix}*`;
    scanRedisKeys(this.client, pattern)
      .then(async (keys) => {
        if (!Array.isArray(keys) || keys.length === 0) {
          return callback(null, []);
        }
        const rawResults = await Promise.all(
          keys.map((k) => invokeRedis(this.client, 'get', [k]).catch(() => null))
        );
        const sessions = [];
        for (const raw of rawResults) {
          if (raw) {
            try {
              sessions.push(this.serializer.parse(raw));
            } catch {
              // ignore invalid JSON
            }
          }
        }
        return callback(null, sessions);
      })
      .catch((err) => callback(err));
  }

  /**
   * Active sessions count (uses non-blocking SCAN)
   * @param {Function} [callback]
   */
  length(callback = () => {}) {
    const pattern = `${this.prefix}*`;
    scanRedisKeys(this.client, pattern)
      .then((keys) => callback(null, Array.isArray(keys) ? keys.length : 0))
      .catch((err) => callback(err));
  }

  /**
   * Delete all sessions (uses non-blocking SCAN and chunked DEL)
   * @param {Function} [callback]
   */
  clear(callback = () => {}) {
    const pattern = `${this.prefix}*`;
    scanRedisKeys(this.client, pattern)
      .then(async (keys) => {
        if (Array.isArray(keys) && keys.length > 0) {
          const CHUNK_SIZE = 500;
          for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
            await invokeRedis(this.client, 'del', keys.slice(i, i + CHUNK_SIZE));
          }
        }
        return callback(null);
      })
      .catch((err) => callback(err));
  }

  /**
   * Graceful close
   */
  async close() {
    if (this.client && typeof this.client.quit === 'function') {
      try {
        await this.client.quit();
      } catch {
        // Ignore close error
      }
    }
  }
}

/**
 * Factory for RedisSessionStore
 * @param {Object} [options]
 * @returns {RedisSessionStore}
 */
function createRedisSessionStore(options = {}) {
  return new RedisSessionStore(options);
}

/**
 * Distributed Redis Session Tracker Adapter for Webspresso Active Sessions & Devices
 * Manages active user sessions, device metadata, and remote session revocation across multiple container replicas.
 * @param {Object} [options]
 * @param {Object} [options.client] - Redis client instance
 * @param {string} [options.url] - Redis connection URL
 * @param {string} [options.prefix='sess:'] - Key prefix
 * @param {number} [options.ttlSeconds=2592000] - Default TTL in seconds (30 days)
 * @returns {Object} Session tracker adapter
 */
function createRedisSessionTracker(options = {}) {
  const prefix = options.prefix || 'sess:';
  const defaultTtl = options.ttlSeconds || 2592000;

  let client = options.client;
  if (!client) {
    if (options.inMemory || (!options.url && !process.env.REDIS_URL)) {
      client = new InMemoryRedisClient();
    } else {
      const redisUrl = options.url || process.env.REDIS_URL;
      client = new MiniRedisClient(redisUrl);
    }
  }

  const deviceKey = (sid) => `${prefix}device:${sid}`;
  const userKey = (uid) => `${prefix}user:${uid}`;

  return {
    client,

    /**
     * Record or update an active session for a user
     * @param {string} sessionId
     * @param {string|number} userId
     * @param {Object} [metadata]
     * @returns {Promise<Object>}
     */
    track: async (sessionId, userId, metadata = {}) => {
      if (!sessionId || !userId) return null;

      const ua = metadata.userAgent || '';
      const parsed = parseUserAgent(ua);
      const ip = metadata.ip || '127.0.0.1';
      const browser = metadata.browser || parsed.browser;
      const os = metadata.os || parsed.os;
      const device = metadata.device || parsed.device;
      const now = new Date();

      const existingRaw = await invokeRedis(client, 'get', [deviceKey(sessionId)]);
      let existing = null;
      if (existingRaw) {
        try { existing = JSON.parse(existingRaw); } catch {}
      }

      const record = {
        id: existing?.id || sessionId,
        session_id: sessionId,
        user_id: userId,
        ip_address: ip,
        user_agent: ua ? ua.slice(0, 1000) : null,
        browser,
        os,
        device,
        last_active_at: now.toISOString(),
        created_at: existing?.created_at || now.toISOString(),
      };

      // Store device record with TTL
      await invokeRedis(client, 'set', [deviceKey(sessionId), JSON.stringify(record), 'EX', defaultTtl]);
      // Add sessionId to user active set
      await invokeRedis(client, 'sadd', [userKey(userId), sessionId]);

      return record;
    },

    /**
     * Touch session to update last_active_at and refresh TTL
     * @param {string} sessionId
     * @returns {Promise<boolean>}
     */
    touch: async (sessionId) => {
      if (!sessionId) return false;
      const raw = await invokeRedis(client, 'get', [deviceKey(sessionId)]);
      if (!raw) return false;

      try {
        const record = JSON.parse(raw);
        record.last_active_at = new Date().toISOString();
        await invokeRedis(client, 'set', [deviceKey(sessionId), JSON.stringify(record), 'EX', defaultTtl]);
        return true;
      } catch {
        return false;
      }
    },

    /**
     * Get a session record by session_id
     * @param {string} sessionId
     * @returns {Promise<Object|null>}
     */
    get: async (sessionId) => {
      if (!sessionId) return null;
      const raw = await invokeRedis(client, 'get', [deviceKey(sessionId)]);
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },

    /**
     * List all active sessions for a user, marking the current session
     * @param {string|number} userId
     * @param {string} [currentSessionId]
     * @returns {Promise<Array<Object>>}
     */
    list: async (userId, currentSessionId = null) => {
      if (!userId) return [];
      const sids = await invokeRedis(client, 'smembers', [userKey(userId)]);
      if (!Array.isArray(sids) || sids.length === 0) return [];

      const rawResults = await Promise.all(
        sids.map((sid) =>
          invokeRedis(client, 'get', [deviceKey(sid)])
            .then((raw) => ({ sid, raw }))
            .catch(() => ({ sid, raw: null }))
        )
      );

      const list = [];
      const expiredSids = [];

      for (const { sid, raw } of rawResults) {
        if (!raw) {
          expiredSids.push(sid);
          continue;
        }
        try {
          const rec = JSON.parse(raw);
          list.push({
            ...rec,
            is_current: Boolean(currentSessionId && rec.session_id === currentSessionId),
          });
        } catch {
          expiredSids.push(sid);
        }
      }

      // Cleanup any expired session references from user set
      if (expiredSids.length > 0) {
        await invokeRedis(client, 'srem', [userKey(userId), ...expiredSids]);
      }

      return list.sort((a, b) => new Date(b.last_active_at).getTime() - new Date(a.last_active_at).getTime());
    },

    /**
     * Check if a session exists and belongs to the given user
     * @param {string} sessionId
     * @param {string|number} [userId]
     * @returns {Promise<boolean>}
     */
    isSessionValid: async (sessionId, userId = null) => {
      if (!sessionId) return false;
      const raw = await invokeRedis(client, 'get', [deviceKey(sessionId)]);
      if (!raw) return false;

      if (userId) {
        try {
          const rec = JSON.parse(raw);
          return String(rec.user_id) === String(userId);
        } catch {
          return false;
        }
      }
      return true;
    },

    /**
     * Revoke a single session
     * @param {string} sessionId
     * @returns {Promise<boolean>}
     */
    revoke: async (sessionId) => {
      if (!sessionId) return false;
      const raw = await invokeRedis(client, 'get', [deviceKey(sessionId)]);
      let userId = null;
      if (raw) {
        try {
          const rec = JSON.parse(raw);
          userId = rec.user_id;
        } catch {}
      }

      await invokeRedis(client, 'del', [deviceKey(sessionId)]);
      if (userId) {
        await invokeRedis(client, 'srem', [userKey(userId), sessionId]);
      }
      return true;
    },

    /**
     * Revoke all other sessions for user, keeping the current session active
     * @param {string|number} userId
     * @param {string} currentSessionId
     * @returns {Promise<number>} Number of revoked sessions
     */
    revokeOthers: async (userId, currentSessionId) => {
      if (!userId) return 0;
      const sids = await invokeRedis(client, 'smembers', [userKey(userId)]);
      if (!Array.isArray(sids) || sids.length === 0) return 0;

      const toRemove = sids.filter((sid) => sid !== currentSessionId);
      if (toRemove.length === 0) return 0;

      const keysToDel = toRemove.map((sid) => deviceKey(sid));
      await invokeRedis(client, 'del', keysToDel);
      await invokeRedis(client, 'srem', [userKey(userId), ...toRemove]);

      return toRemove.length;
    },

    /**
     * Revoke all sessions for a user (force logout from all devices)
     * @param {string|number} userId
     * @returns {Promise<number>} Number of revoked sessions
     */
    revokeAll: async (userId) => {
      if (!userId) return 0;
      const sids = await invokeRedis(client, 'smembers', [userKey(userId)]);
      if (!Array.isArray(sids) || sids.length === 0) return 0;

      const keysToDel = sids.map((sid) => deviceKey(sid));
      keysToDel.push(userKey(userId));
      await invokeRedis(client, 'del', keysToDel);

      return sids.length;
    },

    /**
     * Purge expired sessions (handled automatically by Redis TTL)
     * @returns {Promise<number>}
     */
    purgeExpired: async () => {
      return 0;
    },
  };
}

module.exports = {
  RedisSessionStore,
  createRedisSessionStore,
  createRedisSessionTracker,
  MiniRedisClient,
  InMemoryRedisClient,
  createMiniRedisClient,
  invokeRedis,
};
