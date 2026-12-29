/**
 * Webspresso SSR Streaming & Chunked Transfer Engine
 * @module core/ssr/stream
 */

'use strict';

const { Readable } = require('stream');

function escapeHtmlAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeCommentText(str) {
  return String(str || '').replace(/--!?>/g, '--&gt;');
}

function escapeJsStringLiteral(str) {
  return JSON.stringify(String(str))
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Creates a readable HTML stream for Nunjucks templates supporting deferred data slots
 * @param {Object} options
 * @param {import('nunjucks').Environment} options.env - Nunjucks environment
 * @param {string} options.templatePath - Template name or path
 * @param {Object} [options.context={}] - Render context
 * @param {Object} [options.defer] - Map of deferred promises { [slotName]: Promise<any> | { promise: Promise<any>, template?: string } }
 * @returns {Readable}
 */
function createHtmlStream(options = {}) {
  const {
    env,
    templatePath,
    context = {},
    defer = {},
    nonce: optionNonce,
    loadingTemplate,
    layouts = [],
    signal: optionSignal,
    transformHtml = null,
  } = options;
  const signal = optionSignal || context.signal || null;
  const rawNonce = optionNonce || context.nonce || context.cspNonce || '';
  const nonce = rawNonce ? escapeHtmlAttr(rawNonce) : '';
  const scriptTag = nonce ? `<script nonce="${nonce}">` : '<script>';

  if (!env) {
    throw new Error('createHtmlStream requires a valid Nunjucks environment in options.env');
  }

  const stream = new Readable({
    read() {}, // No-op, data is pushed asynchronously
  });

  if (signal) {
    if (signal.aborted) {
      stream.destroy(signal.reason || new Error('Aborted'));
      return stream;
    }
    const onAbort = () => {
      stream.destroy(signal.reason || new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    stream.once('close', () => {
      signal.removeEventListener('abort', onAbort);
    });
  }

  (async () => {
    try {
      if (stream.destroyed || signal?.aborted) return;

      const deferredKeys = Object.keys(defer);

      if (deferredKeys.length === 0) {
        // Standard template streaming (render and stream)
        let html = env.render(templatePath, context);
        if (layouts && layouts.length > 0) {
          const { applyCascadingLayouts } = require('../../src/routing/cascading');
          html = applyCascadingLayouts(env, layouts, html, context);
        }
        if (typeof transformHtml === 'function') {
          html = await transformHtml(html);
        }
        if (!stream.destroyed) {
          stream.push(html);
          stream.push(null);
        }
        return;
      }

      // Render loading skeleton if provided
      let loadingHtml = '';
      if (loadingTemplate) {
        try {
          loadingHtml = env.render(loadingTemplate, { ...context, __streaming: true });
        } catch (_) {
          loadingHtml = '';
        }
      }

      // Initial shell rendering with deferred slot placeholders
      const shellContext = {
        ...context,
        __streaming: true,
        loadingHtml,
        __loadingHtml: loadingHtml,
        loadingSkeleton: loadingHtml,
      };

      for (const key of deferredKeys) {
        shellContext[key] = null;
      }

      let shellHtml = env.render(templatePath, shellContext);

      // Check slot-specific loading templates first
      for (const key of deferredKeys) {
        const deferredItem = defer[key];
        if (deferredItem && typeof deferredItem === 'object' && deferredItem.loadingTemplate) {
          try {
            const slotLoadingHtml = env.render(deferredItem.loadingTemplate, { ...context, __streaming: true });
            const escapedKey = String(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const slotRegex = new RegExp(
              `(<([a-zA-Z0-9_-]+)\\b[^>]*data-stream-target=["']${escapedKey}["'][^>]*>)\\s*(<\\/\\2>)`,
              'g'
            );
            shellHtml = shellHtml.replace(slotRegex, (_, open, _tag, close) => `${open}${slotLoadingHtml}${close}`);
          } catch (_) {}
        }
      }

      // If empty stream targets exist and default loadingHtml is available, populate them
      if (loadingHtml) {
        shellHtml = shellHtml.replace(
          /(<([a-zA-Z0-9_-]+)\b[^>]*data-stream-target=["'][^"']+["'][^>]*>)\s*(<\/\2>)/g,
          (_, open, _tag, close) => `${open}${loadingHtml}${close}`
        );
      }

      // Wrap shell with cascading nested layouts if provided
      if (layouts && layouts.length > 0) {
        const { applyCascadingLayouts } = require('../../src/routing/cascading');
        shellHtml = applyCascadingLayouts(env, layouts, shellHtml, shellContext);
      }

      if (typeof transformHtml === 'function') {
        shellHtml = await transformHtml(shellHtml);
      }

      // Check if template contains streaming slot markers, or split at first slot
      // We push the initial shell chunk immediately to start browser TTFB & CSS download
      if (!stream.destroyed) {
        stream.push(shellHtml);
      }

      // Resolve deferred promises in parallel
      const resolutionPromises = deferredKeys.map(async (key) => {
        const deferredItem = defer[key];
        let promise;
        if (typeof deferredItem === 'function') {
          try {
            promise = deferredItem();
          } catch (fnErr) {
            promise = Promise.reject(fnErr);
          }
        } else if (deferredItem && typeof deferredItem.then === 'function') {
          promise = deferredItem;
        } else if (deferredItem && typeof deferredItem.promise === 'function') {
          try {
            promise = deferredItem.promise();
          } catch (fnErr) {
            promise = Promise.reject(fnErr);
          }
        } else if (deferredItem && deferredItem.promise) {
          promise = deferredItem.promise;
        } else {
          promise = deferredItem;
        }

        const slotTemplate = (deferredItem && typeof deferredItem === 'object') ? deferredItem.template : null;
        const errorTemplate = (deferredItem && typeof deferredItem === 'object') ? deferredItem.errorTemplate : null;
        const onError = (deferredItem && typeof deferredItem === 'object') ? deferredItem.onError : null;

        try {
          const resolvedData = await promise;
          if (stream.destroyed || signal?.aborted) {
            return;
          }
          let slotHtml = '';
          if (slotTemplate) {
            slotHtml = env.render(slotTemplate, { ...context, [key]: resolvedData });
            if (typeof transformHtml === 'function') {
              slotHtml = await transformHtml(slotHtml);
            }
          } else {
            const rawStr = typeof resolvedData === 'string' ? resolvedData : JSON.stringify(resolvedData);
            // HTML-escape raw/JSON deferred slot values when no slotTemplate is provided to prevent XSS
            slotHtml = String(rawStr ?? '')
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#39;');
          }

          const safeKeyAttr = escapeHtmlAttr(key);
          const safeKeyJs = escapeJsStringLiteral(key);
          // Push an out-of-order streaming chunk with inline replacement script or comment
          const slotChunk = `
<template data-stream-slot="${safeKeyAttr}">${slotHtml}</template>
${scriptTag}
(function(){
  var k = ${safeKeyJs};
  var t = document.querySelector('template[data-stream-slot="' + k + '"]');
  var target = document.querySelector('[data-stream-target="' + k + '"]') || document.getElementById('stream-target-' + k);
  if (t && target) {
    target.innerHTML = '';
    target.appendChild(t.content.cloneNode(true));
  }
})();
</script>`;
          if (!stream.destroyed) {
            stream.push(slotChunk);
          }
        } catch (slotErr) {
          if (stream.destroyed || signal?.aborted) {
            return;
          }
          if (typeof onError === 'function') {
            try { onError(slotErr); } catch (_) {}
          }
          let errorHtml = '';
          if (errorTemplate) {
            try {
              errorHtml = env.render(errorTemplate, { ...context, error: slotErr, [key]: null });
            } catch (_) {}
          }

          const safeKeyAttr = escapeHtmlAttr(key);
          const safeKeyJs = escapeJsStringLiteral(key);
          const safeSlotErrMsg = process.env.NODE_ENV === 'production'
            ? 'Deferred slot failed'
            : escapeCommentText(slotErr && slotErr.message ? slotErr.message : 'Unknown error');
          const errorChunk = errorHtml ? `
<template data-stream-slot="${safeKeyAttr}">${errorHtml}</template>
${scriptTag}
(function(){
  var k = ${safeKeyJs};
  var t = document.querySelector('template[data-stream-slot="' + k + '"]');
  var target = document.querySelector('[data-stream-target="' + k + '"]') || document.getElementById('stream-target-' + k);
  if (t && target) {
    target.innerHTML = '';
    target.appendChild(t.content.cloneNode(true));
  }
})();
</script>` : `
<template data-stream-slot="${safeKeyAttr}">
  <!-- Slot Error (${escapeCommentText(key)}): ${safeSlotErrMsg} -->
</template>`;
          if (!stream.destroyed) {
            stream.push(errorChunk);
          }
        }
      });

      await Promise.all(resolutionPromises);
      if (!stream.destroyed) {
        stream.push(null); // End of stream
      }
    } catch (err) {
      if (!stream.destroyed) {
        stream.destroy(err);
      }
    }
  })();

  return stream;
}

/**
 * Render template directly to Express response as a chunked stream
 * @param {import('express').Response} res - Express response object
 * @param {string} templatePath - Template name
 * @param {Object} [context={}] - Context data
 * @param {Object} [options] - Additional options
 * @param {import('nunjucks').Environment} options.env - Nunjucks environment
 * @param {Object} [options.defer] - Deferred slot promises
 * @param {number} [options.status=200] - HTTP status code
 * @param {boolean} [options.flushImmediately=true] - Flush headers immediately
 * @param {string} [options.loadingTemplate] - Loading skeleton template
 * @param {Array<Object>} [options.layouts] - Cascading layouts
 * @param {AbortSignal} [options.signal] - AbortSignal for cancellation
 * @returns {Promise<void>}
 */
function renderStream(res, templatePath, context = {}, options = {}) {
  return new Promise((resolve, reject) => {
    const {
      env,
      defer = {},
      status = 200,
      flushImmediately = true,
      nonce: optionNonce,
      loadingTemplate,
      layouts,
      signal: optionSignal,
      transformHtml = null,
    } = options;

    const req = options.req || res?.req || context?.req;
    const signal = optionSignal || req?.signal || context?.signal;

    const nonce =
      optionNonce ||
      res?.locals?.cspNonce ||
      res?.locals?.nonce ||
      context?.cspNonce ||
      context?.nonce ||
      '';

    if (!env) {
      return reject(new Error('renderStream requires a valid Nunjucks environment in options.env'));
    }

    if (res.headersSent) {
      return reject(new Error('Cannot render stream: headers already sent'));
    }

    // Opt out of buffered HTTP compression so SSR chunks flush immediately (TTFB)
    if (typeof res.compress === 'function') {
      res.compress(false);
    } else {
      res._noCompression = true;
    }

    if (typeof res.status === 'function') {
      res.status(status);
    } else {
      res.statusCode = status;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');

    if (flushImmediately && typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const stream = createHtmlStream({
      env,
      templatePath,
      context,
      defer,
      nonce,
      loadingTemplate,
      layouts,
      signal,
      transformHtml,
    });

    let finished = false;
    let onDrain = null;

    const detachListeners = () => {
      if (res && typeof res.removeListener === 'function') {
        res.removeListener('close', onResClose);
        res.removeListener('error', onResError);
        if (onDrain) {
          res.removeListener('drain', onDrain);
          onDrain = null;
        }
      }
      if (req && typeof req.removeListener === 'function') {
        req.removeListener('aborted', cleanup);
      }
    };

    const cleanup = () => {
      if (finished) return;
      finished = true;
      detachListeners();
      if (!stream.destroyed) {
        stream.destroy();
      }
      resolve();
    };

    const onResClose = () => {
      if (!res.writableFinished) {
        cleanup();
      }
    };

    const onResError = (err) => {
      if (!finished) {
        finished = true;
        detachListeners();
        if (!stream.destroyed) {
          stream.destroy(err);
        }
        reject(err);
      }
    };

    if (typeof res.on === 'function') {
      res.on('close', onResClose);
      res.on('error', onResError);
    }

    if (req && typeof req.on === 'function') {
      req.on('aborted', cleanup);
    }

    stream.on('data', (chunk) => {
      if (!finished && !res.writableEnded && !res.destroyed) {
        const canContinue = res.write(chunk);
        if (canContinue === false && typeof res.once === 'function') {
          stream.pause();
          onDrain = () => {
            onDrain = null;
            if (!finished && !stream.destroyed) {
              stream.resume();
            }
          };
          res.once('drain', onDrain);
        }
      }
    });

    stream.on('end', () => {
      if (!finished) {
        finished = true;
        detachListeners();
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        resolve();
      }
    });

    stream.on('error', (err) => {
      if (!finished) {
        finished = true;
        detachListeners();
        if (!res.headersSent) {
          if (typeof res.status === 'function') {
            res.status(500);
          } else {
            res.statusCode = 500;
          }
          if (typeof res.send === 'function') {
            res.send('Streaming Render Error');
          } else if (typeof res.end === 'function') {
            res.end('Streaming Render Error');
          }
        } else if (!res.writableEnded && !res.destroyed) {
          if (typeof res.write === 'function') {
            const safeErrMsg = process.env.NODE_ENV === 'production'
              ? 'Streaming error'
              : escapeCommentText(err.message || 'Unknown error');
            res.write(`<!-- Streaming Error: ${safeErrMsg} -->`);
          }
          if (typeof res.end === 'function') {
            res.end();
          }
        }
        reject(err);
      }
    });
  });
}

module.exports = {
  createHtmlStream,
  renderStream,
};
