/**
 * File upload plugin — multipart parsing, validation, pluggable storage.
 * @module plugins/upload
 */

const multer = require('multer');
const path = require('path');
const { createLocalFileProvider } = require('./local-file-provider');
const { ensureLeadingSlash } = require('../../core/utils/url');
const { ensureArray } = require('../../core/utils/object');

/**
 * @typedef {import('express').Request} ExpressRequest
 */

/**
 * @typedef {Object} UploadPutArgs
 * @property {Buffer} [buffer]
 * @property {import('stream').Readable} [stream]
 * @property {string} originalName
 * @property {string} mimeType
 * @property {number} size
 * @property {ExpressRequest} req
 */

/**
 * @typedef {Object} UploadPutResult
 * @property {string} publicUrl
 * @property {string} [key]
 */

/**
 * @typedef {Object} UploadStorageProvider
 * @property {(args: UploadPutArgs) => Promise<UploadPutResult>} put
 */

/**
 * @param {string} [p]
 * @returns {string}
 */
function normalizeRoutePath(p) {
  return ensureLeadingSlash((p || '/api/upload').trim());
}

/**
 * @param {string} [name]
 * @returns {string} lowercase extension without dot
 */
function extensionFromName(name) {
  return path.extname(path.basename(name || '')).replace(/^\./, '').toLowerCase();
}

// Types a browser can execute when served from the app's own origin. Uploaded scripts satisfy
// `script-src 'self'`, so an uploaded .html + .js pair would run with the site's privileges.
const EXECUTABLE_EXTENSIONS = new Set([
  'html', 'htm', 'xhtml', 'xht', 'shtml', 'svg', 'svgz', 'js', 'mjs', 'cjs',
  'xml', 'xsl', 'xslt', 'wasm', 'swf', 'hta', 'php', 'phtml',
]);
const EXECUTABLE_MIME_PATTERN = /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|(text|application)\/(x-)?(java|ecma)script|(text|application)\/xml|application\/wasm|application\/x-shockwave-flash)\b/i;

/**
 * Whether an upload would be executable by a browser (by MIME type or original extension).
 * @param {string} mime
 * @param {string} ext - lowercase extension without dot
 * @returns {boolean}
 */
function isExecutableUpload(mime, ext) {
  return EXECUTABLE_MIME_PATTERN.test(String(mime || '')) || EXECUTABLE_EXTENSIONS.has(ext);
}

/**
 * @param {number} maxBytes
 * @param {string} fieldName
 * @returns {import('express').RequestHandler}
 */
function createMulterMiddleware(maxBytes, fieldName, multiple, maxFiles) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: multiple ? maxFiles : 1 },
  });
  return multiple ? upload.array(fieldName, maxFiles) : upload.single(fieldName);
}

/**
 * @param {unknown} err
 * @returns {{ status: number, message: string }}
 */
function multerErrorResponse(err) {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return { status: 413, message: 'File too large' };
    }
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      return { status: 400, message: 'Invalid upload (too many files or unexpected field)' };
    }
    return { status: 400, message: err.message || 'Upload error' };
  }
  return { status: 400, message: err instanceof Error ? err.message : String(err) };
}

/**
 * @param {Object} [options]
 * @param {string} [options.path='/api/upload'] — POST route
 * @param {UploadStorageProvider} [options.provider] — Storage backend; default: local disk
 * @param {Object} [options.local] — Shorthand for createLocalFileProvider when provider omitted
 * @param {string} [options.local.destDir]
 * @param {string} [options.local.publicBasePath]
 * @param {number} [options.maxBytes=10485760] — 10 MiB default
 * @param {string[]|null} [options.mimeAllowlist] — If set, reject other MIME types (415)
 * @param {string[]|null} [options.extensionAllowlist] — Optional extra guard on original extension
 * @param {boolean} [options.allowExecutable=false] — Accept HTML/SVG/JS/XML uploads (rejected by default
 *   unless listed in mimeAllowlist/extensionAllowlist; serve them from a separate origin if you do)
 * @param {import('express').RequestHandler|import('express').RequestHandler[]} [options.middleware]
 * @param {string} [options.fieldName='file'] — Multipart field name
 * @param {boolean} [options.multiple=false] — Allow multiple file uploads
 * @param {number} [options.maxFiles=10] — Max files to allow when multiple is true
 * @returns {Object} Webspresso plugin
 */
function uploadPlugin(options = {}) {
  const {
    path: routePath = '/api/upload',
    provider: userProvider,
    local,
    maxBytes = 10 * 1024 * 1024,
    mimeAllowlist = null,
    extensionAllowlist = null,
    allowExecutable = false,
    middleware = [],
    fieldName = 'file',
    multiple = false,
    maxFiles = 10,
  } = options;

  const normalizedPath = normalizeRoutePath(routePath);

  const provider =
    userProvider ||
    createLocalFileProvider({
      destDir: local?.destDir,
      publicBasePath: local?.publicBasePath,
    });

  const mw = ensureArray(middleware).filter(Boolean);
  if (mw.length === 0 && process.env.NODE_ENV === 'production') {
    const warnMsg = `[webspresso:upload] ${normalizedPath} accepts uploads without authentication. Pass uploadPlugin({ middleware: [...] }) to restrict it.`;
    if (typeof process.emitWarning === 'function') {
      process.emitWarning(warnMsg, 'SecurityWarning');
    } else {
      console.warn(warnMsg);
    }
  }
  const parseMultipart = createMulterMiddleware(maxBytes, fieldName, multiple, maxFiles);

  function mountRoutes(ctx) {
    if (!ctx || typeof ctx.addRoute !== 'function') return;

    if (ctx.app && typeof ctx.app.set === 'function') {
      ctx.app.set('webspresso.uploadPath', normalizedPath);
    }

    const handler = (req, res) => {
      parseMultipart(req, res, async (err) => {
        if (err) {
          const { status, message } = multerErrorResponse(err);
          return res.status(status).json({ error: message, message });
        }

        const files = multiple ? (req.files || []) : (req.file ? [req.file] : []);
        if (files.length === 0) {
          return res.status(400).json({ error: 'No file uploaded', message: 'No file uploaded' });
        }

        // Validate all files first
        for (const file of files) {
          if (!file || !file.buffer) {
            return res.status(400).json({ error: 'No file uploaded', message: 'No file uploaded' });
          }

          const mime = file.mimetype || 'application/octet-stream';
          const originalName = file.originalname || 'upload';
          const ext = extensionFromName(originalName);

          if (mimeAllowlist && mimeAllowlist.length && !mimeAllowlist.includes(mime)) {
            return res.status(415).json({ error: 'MIME type not allowed', message: 'MIME type not allowed' });
          }
          if (
            extensionAllowlist &&
            extensionAllowlist.length &&
            (!ext || !extensionAllowlist.includes(ext))
          ) {
            return res.status(400).json({ error: 'File extension not allowed', message: 'File extension not allowed' });
          }
          const isExecMime = isExecutableUpload(mime, '');
          const isExecExt = Boolean(ext) && isExecutableUpload('', ext);
          const mimeInAllowlist = Boolean(mimeAllowlist && mimeAllowlist.includes(mime));
          const extInAllowlist = Boolean(extensionAllowlist && ext && extensionAllowlist.includes(ext));
          // Allow executable upload only when every executable dimension is explicitly permitted:
          // - An executable MIME (e.g. text/html) MUST be explicitly present in mimeAllowlist
          // - An executable extension (e.g. .svg/.html) MUST be in extensionAllowlist, or permitted via an allowlisted executable MIME when no extensionAllowlist is set
          const execMimeOk = !isExecMime || mimeInAllowlist;
          const execExtOk = !isExecExt || extInAllowlist || (mimeInAllowlist && !(extensionAllowlist && extensionAllowlist.length));
          const explicitlyAllowed = execMimeOk && execExtOk;
          if (!allowExecutable && (isExecMime || isExecExt) && !explicitlyAllowed) {
            return res.status(415).json({ error: 'File type not allowed', message: 'File type not allowed' });
          }
        }

        try {
          const uploadPromises = files.map(async (file) => {
            const mime = file.mimetype || 'application/octet-stream';
            const originalName = file.originalname || 'upload';
            const result = await provider.put({
              buffer: file.buffer,
              originalName,
              mimeType: mime,
              size: file.size,
              req,
            });
            return {
              url: result.publicUrl,
              publicUrl: result.publicUrl,
              key: result.key,
            };
          });

          const results = await Promise.all(uploadPromises);

          if (multiple) {
            res.json(results);
          } else {
            res.json(results[0]);
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          res.status(500).json({ error: message, message });
        }
      });
    };

    ctx.addRoute('post', normalizedPath, ...mw, handler);

    // Direct presigned upload endpoint for cloud storage (AWS S3, GCS, R2)
    if (options.presigned) {
      const presignPath = options.presignedRoute ? ensureLeadingSlash(options.presignedRoute) : `${normalizedPath}/presign`;
      const presignMw = ensureArray(options.presignedMiddleware || options.middleware || []);

      ctx.addRoute('post', presignPath, ...presignMw, async (req, res) => {
        if (!provider || typeof provider.createSignedUploadUrl !== 'function') {
          return res.status(400).json({
            error: 'Configured upload provider does not support direct presigned uploads',
          });
        }

        const { originalName, mimeType, expiresInSeconds, expiresInMs } = req.body || {};
        if (!originalName || typeof originalName !== 'string') {
          return res.status(400).json({ error: 'originalName is required in request body' });
        }

        const resolvedMime = String(mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
        const ext = extensionFromName(originalName);
        const isExecMime = isExecutableUpload(resolvedMime, '');
        const isExecExt = Boolean(ext) && isExecutableUpload('', ext);
        const activeMimeAllowlist = mimeAllowlist || (Array.isArray(options.allowedMimeTypes) ? options.allowedMimeTypes.map((m) => String(m).trim().toLowerCase()) : null);
        const execMimeExplicitlyAllowed = !isExecMime || (activeMimeAllowlist && activeMimeAllowlist.includes(resolvedMime));
        const execExtExplicitlyAllowed = !isExecExt || (extensionAllowlist && extensionAllowlist.includes(ext));

        if (!allowExecutable && (isExecMime || isExecExt) && !(execMimeExplicitlyAllowed && execExtExplicitlyAllowed)) {
          return res.status(400).json({ error: `Disallowed file type for presigned upload: ${originalName}` });
        }

        if (activeMimeAllowlist && activeMimeAllowlist.length > 0 && !activeMimeAllowlist.includes(resolvedMime)) {
          return res.status(400).json({ error: `MIME type "${resolvedMime}" is not allowed` });
        }

        if (extensionAllowlist && extensionAllowlist.length > 0 && (!ext || !extensionAllowlist.includes(ext))) {
          return res.status(400).json({ error: `File extension ".${ext || ''}" is not allowed` });
        }

        const maxExpSec = typeof options.maxPresignExpiresInSeconds === 'number' ? options.maxPresignExpiresInSeconds : 3600;
        const safeExpiresSec = expiresInSeconds !== undefined
          ? Math.min(Math.max(1, Number(expiresInSeconds) || 300), maxExpSec)
          : undefined;
        const safeExpiresMs = expiresInMs !== undefined
          ? Math.min(Math.max(1000, Number(expiresInMs) || 300000), maxExpSec * 1000)
          : undefined;

        try {
          // Never accept arbitrary client-supplied `key` to prevent cross-tenant/prefix bucket overwrites
          const result = await provider.createSignedUploadUrl({
            originalName,
            mimeType: resolvedMime,
            expiresInSeconds: safeExpiresSec,
            expiresInMs: safeExpiresMs,
          });
          return res.json(result);
        } catch (err) {
          return res.status(500).json({ error: err.message || 'Failed to create presigned upload URL' });
        }
      });

      if (process.env.NODE_ENV !== 'production') {
        console.log(`  Upload plugin: POST ${presignPath} (Presigned URL)`);
      }
    }

    if (process.env.NODE_ENV !== 'production') {
      console.log(`  Upload plugin: POST ${normalizedPath}`);
    }
  }

  return {
    name: 'upload',
    version: '1.0.0',
    description: 'Multipart file uploads with pluggable storage',

    api: {
      scanOrphanedUploads(opts = {}) {
        const { scanOrphanedUploads } = require('./orphan-pruner');
        return scanOrphanedUploads({
          destDir: local?.destDir,
          publicBasePath: local?.publicBasePath,
          ...opts,
        });
      },
      pruneOrphanedUploads(opts = {}) {
        const { pruneOrphanedUploads } = require('./orphan-pruner');
        return pruneOrphanedUploads({
          destDir: local?.destDir,
          publicBasePath: local?.publicBasePath,
          ...opts,
        });
      },
    },

    register(ctx) {
      if (ctx.app && ctx.app.serviceRegistry) {
        const { createMediaServices } = require('../../src/services/builtins/media');
        const mediaServices = createMediaServices({
          provider,
          destDir: local?.destDir,
          publicBasePath: local?.publicBasePath,
        });
        for (const [name, def] of Object.entries(mediaServices)) {
          if (!ctx.app.serviceRegistry.has(name)) {
            ctx.app.serviceRegistry.register(name, def);
          }
        }
      }
      if (typeof ctx.addRoute === 'function' && !ctx.core) {
        mountRoutes(ctx);
      }
    },

    onRoutesReady(ctx) {
      mountRoutes(ctx);
    },
  };
}

const {
  scanOrphanedUploads,
  pruneOrphanedUploads,
} = require('./orphan-pruner');
const {
  createR2FileProvider,
  createS3FileProvider,
  generateStorageKey,
} = require('./s3-provider');
const {
  createGcsFileProvider,
} = require('./gcs-provider');

module.exports = {
  uploadPlugin,
  createLocalFileProvider,
  createR2FileProvider,
  createS3FileProvider,
  createGcsFileProvider,
  generateStorageKey,
  scanOrphanedUploads,
  pruneOrphanedUploads,
  isExecutableUpload,
};
