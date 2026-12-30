/**
 * HTTP Compression Middleware
 * Provides zero-dependency, threshold-based streaming response compression for Webspresso applications.
 * Uses native node:zlib with Brotli (br), Gzip, and Deflate support.
 * @module core/compression/middleware
 */

const { selectEncoding, getDefaultSupportedEncodings } = require('./negotiate');
const { isCompressible } = require('./compressible');
const { createCompressionStream, compressBufferSync } = require('./compression-stream');

const SYNC_COMPRESS_MAX_BYTES = 65536;

/**
 * Safely append a field to the HTTP Vary header
 * @param {import('http').ServerResponse} res
 * @param {string} field
 */
function appendVary(res, field) {
  const current = res.getHeader('Vary');
  if (!current) {
    res.setHeader('Vary', field);
    return;
  }

  const currentStr = Array.isArray(current) ? current.join(', ') : String(current);
  const parts = currentStr.split(',').map(s => s.trim().toLowerCase());

  if (parts.includes('*') || parts.includes(field.toLowerCase())) {
    return;
  }

  res.setHeader('Vary', `${currentStr}, ${field}`);
}

/**
 * Response helper to opt-out of compression for a specific route
 * @param {boolean} [enable=true]
 */
function resCompress(enable = true) {
  this._noCompression = !enable;
  return this;
}

const ORIG_SET_HEADER_KEY = Symbol('wsOrigSetHeader');
function identityGuardedSetHeader(field, val) {
  if (
    typeof field === 'string' &&
    field.length === 14 &&
    (field.charCodeAt(0) === 99 || field.charCodeAt(0) === 67) &&
    field.toLowerCase() === 'content-length'
  ) {
    if (this.getHeader('Content-Encoding')) {
      return this;
    }
  }
  return this[ORIG_SET_HEADER_KEY].call(this, field, val);
}

/**
 * Default compressibility filter
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @returns {boolean}
 */
function defaultFilter(req, res) {
  const contentType = res.getHeader('Content-Type');
  if (!contentType) return false;
  return isCompressible(contentType);
}

/**
 * Create Webspresso HTTP Response Compression Middleware
 * @param {Object} [options]
 * @param {number} [options.threshold=1024] - Minimum response size in bytes to apply compression
 * @param {number} [options.level=6] - Default compression level
 * @param {string[]} [options.encodings] - Supported encodings in preference order
 * @param {function(import('http').IncomingMessage, import('http').ServerResponse): boolean} [options.filter] - Custom filter function
 * @param {Object} [options.brotli] - Custom Brotli options
 * @param {Object} [options.gzip] - Custom Gzip options
 * @param {Object} [options.deflate] - Custom Deflate options
 * @returns {import('express').RequestHandler}
 */
function createCompressionMiddleware(options = {}) {
  const threshold = typeof options.threshold === 'number' && options.threshold >= 0 ? options.threshold : 1024;
  const customFilter = typeof options.filter === 'function' ? options.filter : null;
  const supportedEncodings = options.encodings || getDefaultSupportedEncodings();

  return function compressionMiddleware(req, res, next) {
    // Expose opt-out API on response object
    res._noCompression = false;
    res.compress = resCompress;

    if (req.method === 'HEAD') {
      return next();
    }

    const _setHeader = res.setHeader;

    // Fast-path: skip wrapping res.write/end/writeHead and chunk buffering when client accepts
    // no supported encoding, while preserving the Content-Length guard if Content-Encoding is set.
    const initialAcceptEncoding = req.headers && req.headers['accept-encoding'];
    const negotiatedEncoding = initialAcceptEncoding
      ? selectEncoding(initialAcceptEncoding, supportedEncodings)
      : null;
    if (!negotiatedEncoding || negotiatedEncoding === 'identity') {
      if (res.getHeader('Content-Encoding')) {
        res[ORIG_SET_HEADER_KEY] = _setHeader;
        res.setHeader = identityGuardedSetHeader;
      }
      return next();
    }

    const _write = res.write;
    const _end = res.end;
    const _writeHead = res.writeHead;

    let chunks = [];
    let bufferedBytes = 0;
    let compressStream = null;
    let decided = false;
    let shouldCompress = false;
    let headersFlushed = false;
    let pendingWriteHead = null;
    let downstreamPaused = false;

    // Defer installing the Content-Length setHeader guard until compression actually starts
    // (or immediately if Content-Encoding is already set on entry). This avoids wrapping
    // every middleware/route res.setHeader() call on the hot path.
    let setHeaderGuarded = false;
    function installSetHeaderGuard() {
      if (setHeaderGuarded) return;
      setHeaderGuarded = true;
      res.setHeader = function(field, val) {
        if (
          typeof field === 'string' &&
          field.length === 14 &&
          (field.charCodeAt(0) === 99 || field.charCodeAt(0) === 67) &&
          field.toLowerCase() === 'content-length'
        ) {
          if (shouldCompress || res.getHeader('Content-Encoding')) {
            return res;
          }
        }
        return _setHeader.call(res, field, val);
      };
    }
    if (res.getHeader('Content-Encoding')) {
      installSetHeaderGuard();
    }

    function checkCanCompress() {
      if (res._noCompression || res.locals?.compress === false || res.shouldCompress === false) {
        return false;
      }
      const code = res.statusCode || 200;
      if (code === 204 || code === 304) {
        return false;
      }
      if (res.getHeader('Content-Encoding')) {
        return false;
      }
      const contentType = res.getHeader('Content-Type');
      if (contentType && String(contentType).toLowerCase().includes('text/event-stream')) {
        return false;
      }
      if (customFilter) {
        return Boolean(customFilter(req, res));
      }
      if (!contentType) {
        return false;
      }
      return isCompressible(contentType);
    }

    function flushHeaders(compressing, encoding, contentLength) {
      if (headersFlushed) return;
      headersFlushed = true;

      if (compressing && encoding) {
        installSetHeaderGuard();
        appendVary(res, 'Accept-Encoding');
        if (typeof contentLength === 'number') {
          _setHeader.call(res, 'Content-Length', contentLength);
        } else {
          res.removeHeader('Content-Length');
        }
        _setHeader.call(res, 'Content-Encoding', encoding);
      }

      if (pendingWriteHead) {
        const { statusCode, reason, headers } = pendingWriteHead;
        if (compressing && headers) {
          delete headers['content-length'];
          delete headers['Content-Length'];
          if (typeof contentLength === 'number') {
            headers['content-length'] = String(contentLength);
          }
          headers['content-encoding'] = encoding;
        }
        if (reason) {
          _writeHead.call(res, statusCode, reason, headers);
        } else if (headers) {
          _writeHead.call(res, statusCode, headers);
        } else {
          _writeHead.call(res, statusCode);
        }
        pendingWriteHead = null;
      }
    }

    function startCompression() {
      if (decided) return;
      decided = true;

      const acceptEncoding = req.headers['accept-encoding'];
      const encoding = selectEncoding(acceptEncoding, supportedEncodings);

      if (!encoding || encoding === 'identity' || !checkCanCompress()) {
        shouldCompress = false;
        flushHeaders(false);
        if (chunks.length > 0) {
          for (const c of chunks) {
            _write.call(res, c);
          }
          chunks = [];
        }
        return;
      }

      const stream = createCompressionStream(encoding, options);
      if (!stream) {
        shouldCompress = false;
        flushHeaders(false);
        if (chunks.length > 0) {
          for (const c of chunks) {
            _write.call(res, c);
          }
          chunks = [];
        }
        return;
      }

      shouldCompress = true;
      compressStream = stream;
      flushHeaders(true, encoding);

      compressStream.on('data', (chunk) => {
        if (_write.call(res, chunk) === false) {
          downstreamPaused = true;
          compressStream.pause();
          res.once('drain', () => {
            downstreamPaused = false;
            if (compressStream && !compressStream.destroyed) {
              compressStream.resume();
            }
          });
        }
      });

      compressStream.on('end', () => {
        _end.call(res);
      });

      compressStream.on('error', () => {
        _end.call(res);
      });

      res.on('close', () => {
        if (compressStream && !compressStream.destroyed) {
          compressStream.destroy();
        }
      });

      if (chunks.length > 0) {
        for (const c of chunks) {
          compressStream.write(c);
        }
        chunks = [];
      }
    }

    res.writeHead = function(statusCode, reason, obj) {
      let headers = obj;
      let reasonPhrase = reason;
      if (typeof reason !== 'string') {
        headers = reason;
        reasonPhrase = undefined;
      }

      // Once the compress/no-compress decision has flushed headers, writeHead must reach Node.
      // Node calls res.writeHead() implicitly on the first write (res.send/res.end never call it
      // themselves); deferring that call here sent the body with no status line or headers.
      if (headersFlushed) {
        if (shouldCompress && headers && typeof headers === 'object' && !Array.isArray(headers)) {
          delete headers['content-length'];
          delete headers['Content-Length'];
          headers['content-encoding'] = res.getHeader('Content-Encoding');
        }
        if (reasonPhrase) return _writeHead.call(res, statusCode, reasonPhrase, headers);
        if (headers) return _writeHead.call(res, statusCode, headers);
        return _writeHead.call(res, statusCode);
      }

      // Apply writeHead's header object to the response now so the compression decision sees
      // Content-Type/Content-Length; flushHeaders() later strips Content-Length when compressing.
      if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
        for (const [key, value] of Object.entries(headers)) {
          if (value !== undefined) _setHeader.call(res, key, value);
        }
        headers = undefined;
      }

      res.statusCode = statusCode;
      pendingWriteHead = { statusCode, reason: reasonPhrase, headers };

      // Flush immediately for non-compressible responses (e.g. text/event-stream, 204, 304)
      if (!checkCanCompress()) {
        decided = true;
        shouldCompress = false;
        flushHeaders(false);
        return res;
      }

      let cl = res.getHeader('Content-Length');
      if (!cl && headers) {
        cl = headers['content-length'] || headers['Content-Length'];
      }

      const clNum = cl ? parseInt(cl, 10) : null;
      if (clNum !== null && !isNaN(clNum) && clNum < threshold) {
        decided = true;
        shouldCompress = false;
        flushHeaders(false);
      } else if (clNum !== null && !isNaN(clNum) && clNum >= threshold) {
        startCompression();
      }

      return res;
    };

    res.write = function(chunk, encoding, callback) {
      if (typeof chunk === 'function') {
        callback = chunk;
        chunk = undefined;
        encoding = undefined;
      } else if (typeof encoding === 'function') {
        callback = encoding;
        encoding = undefined;
      }
      if (!chunk) {
        if (typeof callback === 'function') callback();
        return true;
      }

      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8');

      if (!decided) {
        const ct = String(res.getHeader('Content-Type') || '').toLowerCase();
        const isStreamingContent = ct.includes('text/event-stream') || ct.includes('application/x-ndjson');
        const optedOut = Boolean(res._noCompression || res.locals?.compress === false || res.shouldCompress === false);
        if (optedOut || isStreamingContent || res.statusCode === 204 || res.statusCode === 304) {
          decided = true;
          shouldCompress = false;
          flushHeaders(false);
          for (const prev of chunks) {
            _write.call(res, prev);
          }
          chunks = [];
          return encoding !== undefined
            ? _write.call(res, chunk, encoding, callback)
            : _write.call(res, chunk, callback);
        }
        chunks.push(buf);
        bufferedBytes += buf.length;

        if (bufferedBytes >= threshold) {
          startCompression();
        }
        if (typeof callback === 'function') callback();
        return true;
      }

      if (shouldCompress && compressStream) {
        compressStream.write(buf, callback);
        return !downstreamPaused;
      } else {
        return _write.call(res, chunk, encoding, callback);
      }
    };

    res.end = function(chunk, encoding, callback) {
      if (typeof chunk === 'function') {
        callback = chunk;
        chunk = undefined;
        encoding = undefined;
      } else if (typeof encoding === 'function') {
        callback = encoding;
        encoding = undefined;
      }
      if (chunk) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8');
        if (!decided) {
          chunks.push(buf);
          bufferedBytes += buf.length;
        } else if (shouldCompress && compressStream) {
          compressStream.write(buf);
        } else {
          chunks.push(buf);
        }
      }

      if (!decided) {
        if (bufferedBytes >= threshold) {
          // One-shot fast path for single-shot responses <= 64 KB (res.send / res.json):
          // avoids Transform stream allocation + libuv threadpool hop and emits exact Content-Length.
          if (bufferedBytes <= SYNC_COMPRESS_MAX_BYTES) {
            const acceptEncoding = req.headers['accept-encoding'];
            const encoding = selectEncoding(acceptEncoding, supportedEncodings);
            if (encoding && encoding !== 'identity' && checkCanCompress()) {
              const payload = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bufferedBytes);
              const compressed = compressBufferSync(encoding, payload, options);
              if (compressed) {
                decided = true;
                shouldCompress = true;
                chunks = [];
                flushHeaders(true, encoding, compressed.length);
                return _end.call(res, compressed, callback);
              }
            }
          }
          startCompression();
        } else {
          decided = true;
          shouldCompress = false;
          flushHeaders(false);
        }
      }

      if (shouldCompress && compressStream) {
        if (chunks.length > 0) {
          for (const c of chunks) {
            compressStream.write(c);
          }
          chunks = [];
        }
        compressStream.end(callback);
      } else {
        flushHeaders(false);
        if (chunks.length > 0) {
          for (const c of chunks) {
            _write.call(res, c);
          }
          chunks = [];
        }
        return _end.call(res, callback);
      }
    };

    next();
  };
}

createCompressionMiddleware.filter = defaultFilter;

module.exports = {
  createCompressionMiddleware,
  appendVary,
};

