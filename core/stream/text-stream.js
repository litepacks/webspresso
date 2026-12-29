'use strict';

/**
 * High-performance, zero-dependency Text and NDJSON streaming engine for Webspresso
 * Designed for LLM, AI tokens, and real-time chunked HTTP responses
 * @module core/stream/text-stream
 */

const EventEmitter = require('events');

/**
 * Controller for an active chunked text or JSON stream
 * @extends EventEmitter
 */
class TextStreamController extends EventEmitter {
  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {Object} [options]
   * @param {number} [options.status=200]
   * @param {string} [options.contentType='text/plain; charset=utf-8']
   * @param {Record<string, string>} [options.headers]
   * @param {boolean} [options.ndjson=false]
   */
  constructor(req, res, options = {}) {
    super();

    this.req = req;
    this.res = res;
    this.options = options;
    this.ndjson = options.ndjson === true;
    this.signal = options.signal || (req && req.signal) || null;

    this.isOpen = true;
    this.isClosed = false;
    this._cleanupBound = this._handleClose.bind(this);
    this._abortBound = null;
    this._socket = null;
    this._prevSocketTimeout = null;

    this._init();
  }

  /**
   * Initialize socket settings and HTTP response headers
   * @private
   */
  _init() {
    // 0. AbortSignal listener
    if (this.signal) {
      if (this.signal.aborted) {
        this.close();
        return;
      }
      this._abortBound = () => this.close();
      this.signal.addEventListener('abort', this._abortBound, { once: true });
    }

    // 1. Opt out of compression (zlib buffers chunks and breaks LLM real-time streaming)
    if (typeof this.res.compress === 'function') {
      this.res.compress(false);
    }

    // 2. Optimize socket for streaming
    const socket = this.req ? this.req.socket : null;
    if (socket) {
      if (typeof socket.setTimeout === 'function') {
        this._socket = socket;
        this._prevSocketTimeout = typeof socket.timeout === 'number' ? socket.timeout : null;
        socket.setTimeout(0);
      }
      if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
      if (typeof socket.setKeepAlive === 'function') socket.setKeepAlive(true);
    }

    // 3. Write chunked streaming headers
    if (!this.res.headersSent) {
      const status = this.options.status || 200;
      const contentType = this.ndjson
        ? (this.options.contentType || 'application/x-ndjson; charset=utf-8')
        : (this.options.contentType || 'text/plain; charset=utf-8');

      const isHttp2 = Boolean(
        this.req && typeof this.req.httpVersionMajor === 'number' && this.req.httpVersionMajor >= 2
      );
      const existingConn =
        this.res && typeof this.res.getHeader === 'function'
          ? String(this.res.getHeader('connection') || '').toLowerCase()
          : '';
      const isShuttingDown = Boolean(
        existingConn === 'close' ||
        (this.req && this.req.app && this.req.app.isShuttingDown) ||
        (this.options && this.options.isShuttingDown)
      );

      const customHeaders = this.options.headers || {};
      const headers = {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache, no-transform',
        ...(!isHttp2 && !isShuttingDown ? { 'Connection': 'keep-alive' } : {}),
        'X-Content-Type-Options': 'nosniff',
        ...customHeaders,
      };

      if (typeof this.res.writeHead === 'function') {
        this.res.writeHead(status, headers);
      } else {
        for (const [key, value] of Object.entries(headers)) {
          this.res.setHeader(key, value);
        }
        this.res.statusCode = status;
      }
    }

    if (typeof this.res.flushHeaders === 'function') {
      this.res.flushHeaders();
    }

    // 4. Listen for disconnect / termination
    // Note: Do NOT listen to `req.on('close')` because Node 16+ emits it as soon as
    // the request body finishes draining on POST requests, prematurely killing the response stream.
    if (this.req) {
      this.req.on('aborted', this._cleanupBound);
    }
    this.res.on('close', this._cleanupBound);
    this.res.on('finish', this._cleanupBound);
    this.res.on('error', this._cleanupBound);
  }

  /**
   * Internal termination handler
   * @private
   */
  _handleClose() {
    if (this.isClosed) return;
    this.isOpen = false;
    this.isClosed = true;

    if (this._abortBound && this.signal) {
      this.signal.removeEventListener('abort', this._abortBound);
      this._abortBound = null;
    }

    if (this.req) {
      this.req.removeListener('aborted', this._cleanupBound);
    }
    this.res.removeListener('close', this._cleanupBound);
    this.res.removeListener('finish', this._cleanupBound);
    this.res.removeListener('error', this._cleanupBound);

    if (this._socket && typeof this._socket.setTimeout === 'function' && !this._socket.destroyed) {
      if (this._prevSocketTimeout !== null && this._prevSocketTimeout !== undefined) {
        try {
          this._socket.setTimeout(this._prevSocketTimeout);
        } catch (_) {}
      }
    }
    this._socket = null;
    this._prevSocketTimeout = null;

    this.emit('close');
  }

  /**
   * Flush response buffer if supported by platform/adapter
   * @private
   */
  _flush() {
    if (typeof this.res.flush === 'function') {
      try {
        this.res.flush();
      } catch (_) {}
    }
  }

  /**
   * Write a text chunk or JSON object to the client
   * Handles backpressure if buffer fills
   * @param {string|Buffer|Object} chunk
   * @returns {Promise<boolean>} True when flushed or queued
   */
  async write(chunk) {
    if (!this.isOpen || this.isClosed || this.res.destroyed || this.res.writableEnded) {
      return false;
    }

    let payload;
    if (this.ndjson) {
      if (typeof chunk === 'string') {
        payload = chunk.endsWith('\n') ? chunk : `${chunk}\n`;
      } else {
        payload = `${JSON.stringify(chunk)}\n`;
      }
    } else {
      if (Buffer.isBuffer(chunk)) {
        payload = chunk;
      } else if (typeof chunk === 'object') {
        payload = JSON.stringify(chunk);
      } else {
        payload = String(chunk);
      }
    }

    return new Promise((resolve) => {
      try {
        const canContinue = this.res.write(payload);
        this._flush();

        if (!canContinue) {
          if (this.res.destroyed || this.res.writableEnded || !this.isOpen || this.isClosed) {
            resolve(false);
            return;
          }
          const onDrain = () => {
            cleanup();
            resolve(true);
          };
          const onClose = () => {
            cleanup();
            resolve(false);
          };
          const cleanup = () => {
            this.removeListener('close', onClose);
            if (this.res) {
              this.res.removeListener('drain', onDrain);
              this.res.removeListener('close', onClose);
              this.res.removeListener('finish', onClose);
              this.res.removeListener('error', onClose);
            }
          };
          this.once('close', onClose);
          this.res.once('drain', onDrain);
          this.res.once('close', onClose);
          this.res.once('finish', onClose);
          this.res.once('error', onClose);
        } else {
          resolve(true);
        }
      } catch (_) {
        this._handleClose();
        resolve(false);
      }
    });
  }

  /**
   * Pipes an async iterable, generator, or stream into this HTTP response
   * @param {AsyncIterable<any>|Iterable<any>|import('stream').Readable} source
   * @param {Function} [transform] - Optional transformer function
   * @returns {Promise<void>}
   */
  async pipe(source, transform) {
    if (!source) return;

    try {
      for await (const rawChunk of source) {
        if (!this.isOpen || this.isClosed || this.res.destroyed || this.res.writableEnded) {
          break;
        }

        const chunk = typeof transform === 'function' ? transform(rawChunk) : rawChunk;
        if (chunk === undefined || chunk === null) continue;

        const written = await this.write(chunk);
        if (!written || !this.isOpen || this.isClosed) {
          break;
        }
      }
    } catch (err) {
      this.emit('error', err);
      throw err;
    }
  }

  /**
   * Streams output from a generator or runner callback and closes the response on finish
   * @param {Function} runnerFn
   * @returns {Promise<void>}
   */
  async stream(runnerFn) {
    if (typeof runnerFn !== 'function') {
      throw new TypeError('stream() expects a function or generator');
    }

    try {
      const res = runnerFn(this);
      if (res && typeof res[Symbol.asyncIterator] === 'function') {
        await this.pipe(res);
      } else if (res && typeof res[Symbol.iterator] === 'function') {
        await this.pipe(res);
      } else if (res && typeof res.then === 'function') {
        await res;
      }
    } finally {
      this.close();
    }
  }

  /**
   * Close the stream and terminate the HTTP response
   */
  close() {
    try {
      if (!this.res.writableEnded && !this.res.destroyed) {
        this.res.end();
      }
    } catch (_) {}

    if (this.isClosed) return;
    this._handleClose();
  }

  /**
   * Alias for close()
   */
  end() {
    this.close();
  }
}

/**
 * Streams plain text (e.g. LLM / AI tokens, markdown) to the HTTP response
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {AsyncIterable<any>|Function|Object} sourceOrCallback
 * @param {Object} [maybeOptions]
 * @returns {TextStreamController|Promise<void>}
 */
function streamText(req, res, sourceOrCallback, maybeOptions = {}) {
  let source = null;
  let options = {};

  const isSource =
    typeof sourceOrCallback === 'function' ||
    (sourceOrCallback && (
      typeof sourceOrCallback[Symbol.asyncIterator] === 'function' ||
      typeof sourceOrCallback[Symbol.iterator] === 'function' ||
      typeof sourceOrCallback.pipe === 'function'
    ));

  if (isSource) {
    source = sourceOrCallback;
    options = maybeOptions || {};
  } else if (sourceOrCallback && typeof sourceOrCallback === 'object') {
    options = sourceOrCallback;
  }

  const controller = new TextStreamController(req, res, { ...options, ndjson: false });

  if (source) {
    if (typeof source === 'function') {
      return controller.stream(source);
    }
    return controller.pipe(source, options.map).finally(() => controller.close());
  }

  return controller;
}

/**
 * Streams newline-delimited JSON (NDJSON) objects to the HTTP response
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {AsyncIterable<any>|Function|Object} sourceOrCallback
 * @param {Object} [maybeOptions]
 * @returns {TextStreamController|Promise<void>}
 */
function streamJson(req, res, sourceOrCallback, maybeOptions = {}) {
  let source = null;
  let options = {};

  const isSource =
    typeof sourceOrCallback === 'function' ||
    (sourceOrCallback && (
      typeof sourceOrCallback[Symbol.asyncIterator] === 'function' ||
      typeof sourceOrCallback[Symbol.iterator] === 'function' ||
      typeof sourceOrCallback.pipe === 'function'
    ));

  if (isSource) {
    source = sourceOrCallback;
    options = maybeOptions || {};
  } else if (sourceOrCallback && typeof sourceOrCallback === 'object') {
    options = sourceOrCallback;
  }

  const controller = new TextStreamController(req, res, { ...options, ndjson: true });

  if (source) {
    if (typeof source === 'function') {
      return controller.stream(source);
    }
    return controller.pipe(source, options.map).finally(() => controller.close());
  }

  return controller;
}

module.exports = {
  TextStreamController,
  streamText,
  streamJson,
};
