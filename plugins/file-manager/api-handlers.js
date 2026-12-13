/**
 * File Manager Admin API Handlers with RBAC & Storage Quota
 * @module plugins/file-manager/api-handlers
 */

const multer = require('multer');
const core = require('./core');

/**
 * Create Multer middleware for in-memory upload parsing
 * @param {number} maxBytes
 * @param {number} maxFiles
 */
function createUploadMiddleware(maxBytes, maxFiles = 20) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: maxFiles },
  });
  return upload.array('files', maxFiles);
}

/**
 * Helper to check RBAC permissions
 * @param {import('express').Request} req
 * @param {string} action
 * @param {Record<string, string[]>|null} permissions
 * @returns {boolean}
 */
function isActionAllowed(req, action, permissions) {
  if (!permissions || !permissions[action]) {
    return true; // No restriction specified
  }

  const allowedRoles = permissions[action];
  if (!Array.isArray(allowedRoles) || allowedRoles.includes('*')) {
    return true;
  }

  const adminUser = req.session && req.session.adminUser;
  if (!adminUser || !adminUser.role) {
    return false;
  }

  return allowedRoles.includes(adminUser.role);
}

/**
 * @param {Object} options
 * @param {string} options.baseDir
 * @param {string} options.publicBasePath
 * @param {number} [options.maxUploadBytes=10485760]
 * @param {number|null} [options.maxTotalStorageBytes]
 * @param {string[]|null} [options.allowedExtensions]
 * @param {string[]|null} [options.allowedMimeTypes]
 * @param {Record<string, string[]>|null} [options.permissions]
 * @param {Object} [options.security]
 */
function createFileManagerApiHandlers(options = {}) {
  const baseDir = options.baseDir || './public/uploads';
  const publicBasePath = options.publicBasePath || '/uploads';
  const maxUploadBytes = options.maxUploadBytes || 10 * 1024 * 1024;
  const maxTotalStorageBytes = options.maxTotalStorageBytes || null;
  const allowedExtensions = options.allowedExtensions || null;
  const allowedMimeTypes = options.allowedMimeTypes || null;
  const permissions = options.permissions || null;
  const securityOpts = options.security || {};

  const parseUpload = options.uploadMiddleware || createUploadMiddleware(maxUploadBytes);

  return {
    async list(req, res) {
      if (!isActionAllowed(req, 'list', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: list' });
      }

      try {
        const relPath = req.query.path || '';
        const search = req.query.search || undefined;
        const type = req.query.type || undefined;
        const sort = req.query.sort || 'name';
        const order = req.query.order || 'asc';
        const page = req.query.page ? parseInt(req.query.page, 10) : undefined;
        const perPage = req.query.perPage ? parseInt(req.query.perPage, 10) : undefined;

        const result = await core.listFiles(baseDir, relPath, {
          search,
          type,
          sort,
          order,
          page,
          perPage,
          publicBasePath,
        });

        const storage = await core.getDetailedStorageStats(baseDir, {
          maxTotalStorageBytes,
        });

        return res.json({ success: true, ...result, storage });
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    async mkdir(req, res) {
      if (!isActionAllowed(req, 'mkdir', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: mkdir' });
      }

      try {
        const { path: relPath = '', name } = req.body || {};
        if (!name) {
          return res.status(400).json({ success: false, error: 'Directory name is required' });
        }
        const result = await core.createDirectory(baseDir, relPath, name);
        return res.status(201).json({ success: true, data: result });
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    async rename(req, res) {
      if (!isActionAllowed(req, 'rename', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: rename' });
      }

      try {
        const { path: itemPath, newName } = req.body || {};
        if (!itemPath || !newName) {
          return res.status(400).json({ success: false, error: 'Path and newName are required' });
        }
        const hasRenameOpts = Boolean(allowedExtensions || options.security);
        const result = hasRenameOpts
          ? await core.renameItem(baseDir, itemPath, newName, {
              allowedExtensions,
              sanitizeSvg: options.security?.sanitizeSvg,
              validateMagicBytes: options.security?.validateMagicBytes,
            })
          : await core.renameItem(baseDir, itemPath, newName);
        return res.json({ success: true, data: result });
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    async move(req, res) {
      if (!isActionAllowed(req, 'move', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: move' });
      }

      try {
        const { source, destination = '' } = req.body || {};
        if (!source) {
          return res.status(400).json({ success: false, error: 'Source path is required' });
        }
        const result = await core.moveItem(baseDir, source, destination);
        return res.json({ success: true, data: result });
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    async delete(req, res) {
      if (!isActionAllowed(req, 'delete', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: delete' });
      }

      try {
        const { path: itemPath } = req.body || {};
        if (!itemPath) {
          return res.status(400).json({ success: false, error: 'Path is required' });
        }
        const result = await core.deleteItem(baseDir, itemPath);
        return res.json({ success: true, data: result });
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    upload(req, res) {
      if (!isActionAllowed(req, 'upload', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: upload' });
      }

      parseUpload(req, res, async (err) => {
        if (err) {
          if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ success: false, error: 'File too large' });
          }
          return res.status(400).json({ success: false, error: err.message || 'Upload error' });
        }

        const files = req.files || (req.file ? [req.file] : []);
        if (!files || files.length === 0) {
          return res.status(400).json({ success: false, error: 'No files uploaded' });
        }

        const targetRelPath = req.query.path || (req.body && req.body.path) || '';

        // Storage Quota Check
        if (maxTotalStorageBytes && typeof maxTotalStorageBytes === 'number') {
          const currentUsage = await core.calculateStorageUsage(baseDir);
          const incomingBytes = files.reduce((acc, f) => acc + (f.size || f.buffer?.length || 0), 0);
          if (currentUsage + incomingBytes > maxTotalStorageBytes) {
            return res.status(507).json({
              success: false,
              error: 'Storage quota exceeded for this instance',
            });
          }
        }

        // Validate allowed extensions and MIME types
        for (const f of files) {
          const ext = (f.originalname || '').split('.').pop().toLowerCase();
          if (allowedExtensions && allowedExtensions.length && !allowedExtensions.includes(ext)) {
            return res.status(400).json({
              success: false,
              error: `File extension .${ext} is not allowed`,
            });
          }
          if (allowedMimeTypes && allowedMimeTypes.length && !allowedMimeTypes.includes(f.mimetype)) {
            return res.status(415).json({
              success: false,
              error: `MIME type ${f.mimetype} is not allowed`,
            });
          }
        }

        try {
          const uploaded = [];
          for (const file of files) {
            const saved = await core.saveUploadedFile(
              baseDir,
              targetRelPath,
              file.buffer,
              file.originalname,
              file.mimetype,
              publicBasePath,
              { ...securityOpts, allowedExtensions }
            );
            uploaded.push(saved);
          }

          return res.status(201).json({
            success: true,
            files: uploaded,
            count: uploaded.length,
          });
        } catch (saveErr) {
          const status = saveErr.statusCode || saveErr.status || 500;
          return res.status(status).json({ success: false, error: saveErr.message });
        }
      });
    },

    async saveImage(req, res) {
      if (!isActionAllowed(req, 'upload', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: upload' });
      }

      try {
        const { path: itemPath, dataUrl, overwrite, newName } = req.body || {};
        if (!itemPath || !dataUrl) {
          return res.status(400).json({ success: false, error: 'Path and dataUrl are required' });
        }

        const result = await core.saveEditedImage(baseDir, itemPath, dataUrl, {
          overwrite: overwrite === true || overwrite === 'true',
          newName,
          publicBasePath,
          allowedExtensions,
          maxTotalStorageBytes,
          sanitizeSvg: securityOpts.sanitizeSvg,
          validateMagicBytes: securityOpts.validateMagicBytes,
        });

        return res.status(200).json({ success: true, file: result });
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    async getFileContent(req, res) {
      if (!isActionAllowed(req, 'read', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: read' });
      }

      try {
        const itemPath = req.query.path;
        if (!itemPath) {
          return res.status(400).json({ success: false, error: 'Path query parameter is required' });
        }

        const result = await core.getFileContent(baseDir, itemPath, {
          maxTextBytes: 5 * 1024 * 1024,
        });

        return res.status(200).json({ success: true, ...result });
      } catch (err) {
        const status = err.statusCode || err.status || (err.name === 'NotFoundError' ? 404 : 400);
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    async saveFileContent(req, res) {
      if (!isActionAllowed(req, 'upload', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: upload' });
      }

      try {
        const { path: itemPath, content, overwrite, newName } = req.body || {};
        if (!itemPath || typeof content !== 'string') {
          return res.status(400).json({ success: false, error: 'Path and content string are required' });
        }

        const targetExt = (newName || itemPath).split('.').pop().toLowerCase();
        if (allowedExtensions && allowedExtensions.length && !allowedExtensions.includes(targetExt)) {
          return res.status(400).json({ success: false, error: `File extension .${targetExt} is not allowed` });
        }
        if (maxTotalStorageBytes && maxTotalStorageBytes > 0) {
          const currentUsage = await core.calculateStorageUsage(baseDir);
          if (currentUsage + Buffer.byteLength(content, 'utf8') > maxTotalStorageBytes) {
            return res.status(507).json({ success: false, error: 'Storage quota exceeded for this instance' });
          }
        }

        const result = await core.saveFileContent(baseDir, itemPath, content, {
          overwrite: overwrite === true || overwrite === 'true',
          newName,
          publicBasePath,
        });

        return res.status(200).json({ success: true, file: result });
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    async batchDelete(req, res) {
      if (!isActionAllowed(req, 'delete', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: delete' });
      }

      try {
        const { paths: itemPaths } = req.body || {};
        if (!Array.isArray(itemPaths) || itemPaths.length === 0) {
          return res.status(400).json({ success: false, error: 'paths array is required' });
        }

        const result = await core.batchDelete(baseDir, itemPaths);
        return res.status(200).json(result);
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    async batchMove(req, res) {
      if (!isActionAllowed(req, 'move', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: move' });
      }

      try {
        const { paths: itemPaths, destination = '' } = req.body || {};
        if (!Array.isArray(itemPaths) || itemPaths.length === 0) {
          return res.status(400).json({ success: false, error: 'paths array is required' });
        }

        const result = await core.batchMove(baseDir, itemPaths, destination);
        return res.status(200).json(result);
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    async downloadZip(req, res) {
      if (!isActionAllowed(req, 'read', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: read' });
      }

      try {
        let itemPaths = [];
        if (req.method === 'POST') {
          itemPaths = (req.body && req.body.paths) || [];
        } else {
          const raw = req.query.paths;
          if (Array.isArray(raw)) {
            itemPaths = raw;
          } else if (typeof raw === 'string') {
            itemPaths = raw.split(',').map(s => s.trim()).filter(Boolean);
          }
        }

        if (!Array.isArray(itemPaths) || itemPaths.length === 0) {
          return res.status(400).json({ success: false, error: 'At least one path is required for zip download' });
        }

        const { buffer, filename, size, fileCount } = await core.createZipFromPaths(baseDir, itemPaths);

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Content-Length', String(size));
        res.setHeader('X-Archive-Files-Count', String(fileCount));
        return res.end(buffer);
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },

    async getStorageStats(req, res) {
      if (!isActionAllowed(req, 'list', permissions)) {
        return res.status(403).json({ success: false, error: 'Permission denied for action: list' });
      }

      try {
        const forceRefresh = req.query.refresh === 'true' || req.query.force === 'true';
        const stats = await core.getDetailedStorageStats(baseDir, {
          forceRefresh,
          maxTotalStorageBytes,
        });
        return res.json({ success: true, stats });
      } catch (err) {
        const status = err.statusCode || err.status || 400;
        return res.status(status).json({ success: false, error: err.message });
      }
    },
  };
}

module.exports = {
  createFileManagerApiHandlers,
  createUploadMiddleware,
  isActionAllowed,
};
