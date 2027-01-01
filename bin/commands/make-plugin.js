'use strict';

/**
 * Webspresso CLI - make:plugin Command
 * Scaffolds a Webspresso plugin in plugins/<name>/index.(js|ts)
 * @module bin/commands/make-plugin
 */

const fs = require('fs');
const path = require('path');

/**
 * Convert raw plugin name to safe kebab-case directory/plugin identifier.
 * @param {string} raw
 * @returns {string}
 */
function toKebabName(raw) {
  return String(raw || '')
    .trim()
    .replace(/\.(js|ts|mjs|cjs)$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[_\s]+/g, '-')
    .replace(/[^a-zA-Z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
}

/**
 * Convert kebab-case to camelCase factory prefix.
 * @param {string} kebab
 * @returns {string}
 */
function toCamelName(kebab) {
  return kebab.replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

/**
 * Generate plugin source code (CommonJS or TypeScript/ESM).
 * @param {string} kebabName
 * @param {{ ts?: boolean }} [options]
 * @returns {string}
 */
function generatePluginContent(kebabName, options = {}) {
  const camel = toCamelName(kebabName);
  const factoryName = camel.endsWith('Plugin') ? camel : `${camel}Plugin`;

  if (options.ts) {
    return `/**
 * Webspresso Plugin: ${kebabName}
 *
 * Usage in config/app.ts:
 *   import { ${factoryName} } from '../plugins/${kebabName}/index.ts';
 *   createApp({ plugins: [${factoryName}({ enabled: true })] });
 */

export interface ${camel.charAt(0).toUpperCase() + camel.slice(1)}PluginOptions {
  enabled?: boolean;
  prefix?: string;
}

export function ${factoryName}(options: ${camel.charAt(0).toUpperCase() + camel.slice(1)}PluginOptions = {}) {
  const config = {
    enabled: options.enabled !== false,
    prefix: options.prefix || '/_${kebabName}',
  };

  return {
    name: '${kebabName}',
    version: '1.0.0',
    dependencies: [] as string[],

    /**
     * Called during app bootstrap before file routes are mounted.
     */
    register(ctx: any) {
      if (!config.enabled) return;

      // Register a named middleware available in defineApi({ middleware: ['${camel}'] })
      if (ctx.registerMiddleware) {
        ctx.registerMiddleware('${camel}', (_req: any, _res: any, next: () => void) => {
          next();
        });
      }

      // Expose an inter-plugin API for other plugins or routes
      if (ctx.exposeApi) {
        ctx.exposeApi('${kebabName}', {
          getConfig: () => ({ ...config }),
        });
      }

      // Register cleanup logic executed during graceful shutdown
      if (ctx.onDispose) {
        ctx.onDispose(async () => {
          // Close connections, timers, or file handles here
        });
      }
    },

    /**
     * Called after all file-based routes have been mounted.
     */
    onRoutesReady(_ctx: any) {
      // Optional post-route initialization
    },
  };
}

export default ${factoryName};
`;
  }

  return `'use strict';

/**
 * Webspresso Plugin: ${kebabName}
 *
 * Usage in config/app.js:
 *   const { ${factoryName} } = require('../plugins/${kebabName}');
 *   createApp({ plugins: [${factoryName}({ enabled: true })] });
 */

/**
 * @param {Object} [options]
 * @param {boolean} [options.enabled=true]
 * @param {string} [options.prefix='/_${kebabName}']
 */
function ${factoryName}(options = {}) {
  const config = {
    enabled: options.enabled !== false,
    prefix: options.prefix || '/_${kebabName}',
  };

  return {
    name: '${kebabName}',
    version: '1.0.0',
    dependencies: [],

    /**
     * Called during app bootstrap before file routes are mounted.
     * @param {Object} ctx
     */
    register(ctx) {
      if (!config.enabled) return;

      // Register a named middleware available in defineApi({ middleware: ['${camel}'] })
      if (ctx.registerMiddleware) {
        ctx.registerMiddleware('${camel}', (_req, _res, next) => {
          next();
        });
      }

      // Expose an inter-plugin API for other plugins or routes
      if (ctx.exposeApi) {
        ctx.exposeApi('${kebabName}', {
          getConfig: () => ({ ...config }),
        });
      }

      // Register cleanup logic executed during graceful shutdown
      if (ctx.onDispose) {
        ctx.onDispose(async () => {
          // Close connections, timers, or file handles here
        });
      }
    },

    /**
     * Called after all file-based routes have been mounted.
     * @param {Object} ctx
     */
    onRoutesReady(_ctx) {
      // Optional post-route initialization
    },
  };
}

module.exports = {
  ${factoryName},
  default: ${factoryName},
};
`;
}

/**
 * Generate a Vitest unit test file for the scaffolded plugin.
 * @param {string} kebabName
 * @param {{ ts?: boolean }} [options]
 * @returns {string}
 */
function generatePluginTestContent(kebabName, options = {}) {
  const camel = toCamelName(kebabName);
  const factoryName = camel.endsWith('Plugin') ? camel : `${camel}Plugin`;
  const importPath = options.ts ? './index.ts' : './index.js';

  return `import { describe, it, expect, vi } from 'vitest';
import { ${factoryName} } from '${importPath}';

describe('${factoryName}', () => {
  it('exposes standard plugin metadata and registers cleanly', () => {
    const plugin = ${factoryName}({ prefix: '/_custom' });
    expect(plugin.name).toBe('${kebabName}');
    expect(plugin.version).toBe('1.0.0');

    const registerMiddleware = vi.fn();
    const exposeApi = vi.fn();
    const onDispose = vi.fn();

    plugin.register({ registerMiddleware, exposeApi, onDispose });

    expect(registerMiddleware).toHaveBeenCalledWith('${camel}', expect.any(Function));
    expect(exposeApi).toHaveBeenCalledWith('${kebabName}', expect.any(Object));
    expect(onDispose).toHaveBeenCalledTimes(1);
  });

  it('skips registration when enabled: false', () => {
    const plugin = ${factoryName}({ enabled: false });
    const registerMiddleware = vi.fn();
    plugin.register({ registerMiddleware });
    expect(registerMiddleware).not.toHaveBeenCalled();
  });
});
`;
}

function registerCommand(program) {
  program
    .command('make:plugin <name>')
    .alias('plugin:make')
    .description('Scaffold a Webspresso plugin in plugins/<name>/index.(js|ts)')
    .option('--ts', 'Generate a TypeScript/ESM plugin', false)
    .option('--with-test', 'Also generate a Vitest unit test file alongside the plugin', false)
    .option('--root <dir>', 'Root directory of the project', process.cwd())
    .action((nameArg, options) => {
      const rootDir = path.resolve(options.root || process.cwd());
      const rawName = String(nameArg || '').trim();

      if (!rawName || rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
        console.error('❌ Invalid plugin name. Use a simple name like "audit-trail" or "stripe-billing".');
        process.exitCode = 1;
        return;
      }

      const kebabName = toKebabName(rawName);
      if (!kebabName) {
        console.error('❌ Plugin name must contain alphanumeric characters.');
        process.exitCode = 1;
        return;
      }

      const pluginDir = path.join(rootDir, 'plugins', kebabName);
      const ext = options.ts ? 'ts' : 'js';
      const entryPath = path.join(pluginDir, `index.${ext}`);

      if (fs.existsSync(entryPath)) {
        console.error(`❌ Plugin file already exists: ${path.relative(rootDir, entryPath)}`);
        process.exitCode = 1;
        return;
      }

      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(entryPath, generatePluginContent(kebabName, { ts: Boolean(options.ts) }), 'utf-8');
      console.log(`\n✅ Created plugin: ${path.relative(rootDir, entryPath)}`);

      if (options.withTest) {
        const testPath = path.join(pluginDir, `${kebabName}.test.${ext}`);
        fs.writeFileSync(testPath, generatePluginTestContent(kebabName, { ts: Boolean(options.ts) }), 'utf-8');
        console.log(`✅ Created plugin test: ${path.relative(rootDir, testPath)}`);
      }
      console.log('');
    });
}

module.exports = {
  registerCommand,
  toKebabName,
  toCamelName,
  generatePluginContent,
  generatePluginTestContent,
};
