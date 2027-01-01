import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '../../..');

describe('ESM dual entrypoints', () => {
  it('supports named ESM imports from root index.esm.mjs in native Node.js', () => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          import pkg, {
            createApp,
            createDatabase,
            defineModel,
            defineService,
            definePage,
            defineApi,
            defineModule,
            defineFragment,
            apiResult,
            mcpPlugin,
            adminPanelPlugin,
            polarPlugin,
            lazyPlugin,
            zdb,
            NotFoundError,
            RouterError,
            normalizeError,
            renderDevErrorHtml,
          } from './index.esm.mjs';
          const result = {
            hasDefault: typeof pkg === 'object' && pkg !== null,
            createApp: typeof createApp,
            createDatabase: typeof createDatabase,
            defineModel: typeof defineModel,
            defineService: typeof defineService,
            definePage: typeof definePage,
            defineApi: typeof defineApi,
            defineModule: typeof defineModule,
            defineFragment: typeof defineFragment,
            apiResult: typeof apiResult,
            mcpPlugin: typeof mcpPlugin,
            adminPanelPlugin: typeof adminPanelPlugin,
            polarPlugin: typeof polarPlugin,
            lazyPlugin: typeof lazyPlugin,
            zdb: typeof zdb,
            NotFoundError: typeof NotFoundError,
            sameErrorClass: NotFoundError === pkg.NotFoundError,
          };
          console.log(JSON.stringify(result));
        `,
      ],
      { cwd: ROOT, encoding: 'utf8' }
    );

    const parsed = JSON.parse(out.trim());
    expect(parsed.hasDefault).toBe(true);
    expect(parsed.createApp).toBe('function');
    expect(parsed.createDatabase).toBe('function');
    expect(parsed.defineModel).toBe('function');
    expect(parsed.defineService).toBe('function');
    expect(parsed.definePage).toBe('function');
    expect(parsed.defineApi).toBe('function');
    expect(parsed.defineModule).toBe('function');
    expect(parsed.defineFragment).toBe('function');
    expect(parsed.apiResult).toBe('function');
    expect(parsed.mcpPlugin).toBe('function');
    expect(parsed.adminPanelPlugin).toBe('function');
    expect(parsed.polarPlugin).toBe('function');
    expect(parsed.lazyPlugin).toBe('function');
    expect(parsed.zdb).toBe('object');
    expect(parsed.NotFoundError).toBe('function');
    expect(parsed.sameErrorClass).toBe(true);
  });

  it('keeps core/client/index.mjs in sync with core/client/index.js', () => {
    const cjsKeys = Object.keys(require('../../../core/client/index.js')).sort();
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import * as m from './core/client/index.mjs'; console.log(JSON.stringify(Object.keys(m).filter(k => k !== 'default').sort()));",
      ],
      { cwd: ROOT, encoding: 'utf8' }
    );
    const esmKeys = JSON.parse(out.trim());
    expect(esmKeys).toEqual(cjsKeys);
  });

  it('keeps core/orm/index.mjs in sync with core/orm/index.js', () => {
    const cjsKeys = Object.keys(require('../../../core/orm/index.js')).sort();
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import * as m from './core/orm/index.mjs'; console.log(JSON.stringify(Object.keys(m).filter(k => k !== 'default').sort()));",
      ],
      { cwd: ROOT, encoding: 'utf8' }
    );
    const esmKeys = JSON.parse(out.trim());
    expect(esmKeys).toEqual(cjsKeys);
  });
});
