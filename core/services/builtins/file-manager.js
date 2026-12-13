/**
 * Built-in File Manager Services
 * @module src/services/builtins/file-manager
 */

const path = require('path');
const os = require('os');
const fs = require('fs/promises');
const { z } = require('zod');
const { ValidationError, NotFoundError } = require('../../errors');
const {
  listFiles,
  createDirectory,
  renameItem,
  deleteItem,
  moveItem,
  saveUploadedFile,
  getFileContent,
  saveFileContent,
} = require('../../../plugins/file-manager/core');
const { parseBase64 } = require('./media');

/**
 * Create built-in file manager services map
 * @param {Object} [options]
 * @param {string} [options.baseDir]
 * @param {string} [options.publicBasePath]
 * @returns {Record<string, Object>}
 */
function createFileManagerServices(options = {}) {
  const defaultBaseDir = path.resolve(
    options.baseDir || options.defaultBaseDir || path.join(process.cwd(), 'public', 'uploads')
  );
  const defaultPublicBase = options.publicBasePath || '/uploads';
  const tmpDirRoot = path.resolve(os.tmpdir());

  function resolveConfinedBaseDir(customBaseDir) {
    if (!customBaseDir) return defaultBaseDir;
    const resolved = path.resolve(customBaseDir);
    const inDefault = resolved === defaultBaseDir || resolved.startsWith(defaultBaseDir + path.sep);
    const inTmp = resolved === tmpDirRoot || resolved.startsWith(tmpDirRoot + path.sep);
    if (!inDefault && !inTmp && options.allowExternalBaseDir !== true) {
      throw new ValidationError('baseDir override must reside within the configured uploads directory');
    }
    return resolved;
  }

  function resolveConfinedSourceFile(filePath) {
    const resolved = path.resolve(filePath);
    const inDefault = resolved.startsWith(defaultBaseDir + path.sep);
    const inTmp = resolved.startsWith(tmpDirRoot + path.sep);
    if (!inDefault && !inTmp && options.allowExternalFilePath !== true) {
      throw new ValidationError('filePath must reside within the configured uploads or temp directory');
    }
    return resolved;
  }

  return {
    'fileManager.list': {
      auth: 'admin',
      schema: z.object({
        path: z.string().optional().default(''),
        search: z.string().optional(),
        type: z.string().optional(),
        sort: z.enum(['name', 'size', 'mtime', 'ext']).optional().default('name'),
        order: z.enum(['asc', 'desc']).optional().default('asc'),
        page: z.number().int().positive().optional(),
        perPage: z.number().int().positive().optional(),
        baseDir: z.string().optional(),
        publicBasePath: z.string().optional(),
      }),
      async handler(input) {
        const baseDir = resolveConfinedBaseDir(input.baseDir);
        const publicBasePath = input.publicBasePath || defaultPublicBase;

        return listFiles(baseDir, input.path, {
          search: input.search,
          type: input.type,
          sort: input.sort,
          order: input.order,
          page: input.page,
          perPage: input.perPage,
          publicBasePath,
        });
      },
    },

    'fileManager.mkdir': {
      auth: 'admin',
      schema: z.object({
        path: z.string().optional().default(''),
        name: z.string().min(1, 'Directory name is required'),
        baseDir: z.string().optional(),
      }),
      async handler(input) {
        const baseDir = resolveConfinedBaseDir(input.baseDir);
        return createDirectory(baseDir, input.path, input.name);
      },
    },

    'fileManager.rename': {
      auth: 'admin',
      schema: z.object({
        path: z.string().min(1, 'Target path is required'),
        newName: z.string().min(1, 'New name is required'),
        baseDir: z.string().optional(),
      }),
      async handler(input) {
        const baseDir = resolveConfinedBaseDir(input.baseDir);
        return renameItem(baseDir, input.path, input.newName);
      },
    },

    'fileManager.delete': {
      auth: 'admin',
      schema: z.object({
        path: z.string().min(1, 'Path is required'),
        baseDir: z.string().optional(),
      }),
      async handler(input) {
        const baseDir = resolveConfinedBaseDir(input.baseDir);
        return deleteItem(baseDir, input.path);
      },
    },

    'fileManager.move': {
      auth: 'admin',
      schema: z.object({
        source: z.string().min(1, 'Source path is required'),
        destination: z.string().optional().default(''),
        baseDir: z.string().optional(),
      }),
      async handler(input) {
        const baseDir = resolveConfinedBaseDir(input.baseDir);
        return moveItem(baseDir, input.source, input.destination);
      },
    },

    'fileManager.upload': {
      auth: 'admin',
      schema: z.object({
        path: z.string().optional().default(''),
        buffer: z.any().optional(),
        base64: z.string().optional(),
        filePath: z.string().optional(),
        originalName: z.string().min(1).default('upload.bin'),
        mimeType: z.string().optional(),
        baseDir: z.string().optional(),
        publicBasePath: z.string().optional(),
      }),
      async handler(input) {
        let {
          path: targetRelPath,
          buffer,
          base64,
          filePath,
          originalName,
          mimeType,
          baseDir: customBaseDir,
          publicBasePath: customPublicBase,
        } = input;
        const baseDir = resolveConfinedBaseDir(customBaseDir);
        const publicBasePath = customPublicBase || defaultPublicBase;

        if (buffer && !(buffer instanceof Buffer) && !(buffer instanceof Uint8Array)) {
          if (typeof buffer === 'string') {
            buffer = Buffer.from(buffer);
          } else {
            throw new ValidationError('Invalid buffer provided');
          }
        }

        if (!buffer && base64) {
          const parsed = parseBase64(base64);
          buffer = parsed.buffer;
          if (parsed.mimeType && (!mimeType || mimeType === 'application/octet-stream')) {
            mimeType = parsed.mimeType;
          }
        } else if (!buffer && filePath) {
          const safeSrcPath = resolveConfinedSourceFile(filePath);
          try {
            buffer = await fs.readFile(safeSrcPath);
            if (!originalName || originalName === 'upload.bin') {
              originalName = path.basename(filePath);
            }
          } catch (err) {
            throw new NotFoundError(`Source file not found: ${filePath}`, { cause: err });
          }
        }

        if (!buffer || buffer.length === 0) {
          throw new ValidationError('No file content provided');
        }

        return saveUploadedFile(
          baseDir,
          targetRelPath,
          buffer,
          originalName,
          mimeType,
          publicBasePath
        );
      },
    },

    'fileManager.getContent': {
      auth: 'admin',
      schema: z.object({
        path: z.string().min(1, 'Path is required'),
        baseDir: z.string().optional(),
        maxTextBytes: z.number().int().positive().optional(),
      }),
      async handler(input) {
        const baseDir = resolveConfinedBaseDir(input.baseDir);
        return getFileContent(baseDir, input.path, {
          maxTextBytes: input.maxTextBytes,
        });
      },
    },

    'fileManager.saveContent': {
      auth: 'admin',
      schema: z.object({
        path: z.string().min(1, 'Path is required'),
        content: z.string(),
        overwrite: z.boolean().optional().default(true),
        newName: z.string().optional(),
        baseDir: z.string().optional(),
        publicBasePath: z.string().optional(),
      }),
      async handler(input) {
        const baseDir = resolveConfinedBaseDir(input.baseDir);
        const publicBasePath = input.publicBasePath || defaultPublicBase;
        return saveFileContent(baseDir, input.path, input.content, {
          overwrite: input.overwrite,
          newName: input.newName,
          publicBasePath,
        });
      },
    },
  };
}

module.exports = {
  createFileManagerServices,
};
