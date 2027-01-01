import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '../..');

describe('@webspressojs/polar workspace package pilot', () => {
  it('declares valid workspace package.json metadata, exports, and peerDependencies', () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(rootPkg.workspaces).toContain('packages/*');

    const polarPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'packages', 'polar', 'package.json'), 'utf8'));
    expect(polarPkg.name).toBe('@webspressojs/polar');
    expect(polarPkg.exports['.']).toMatchObject({
      types: './index.d.ts',
      import: './index.mjs',
      require: './index.js',
    });
    expect(polarPkg.peerDependencies.webspresso).toBeDefined();
    expect(polarPkg.publishConfig.access).toBe('public');
  });

  it('loads cleanly via CommonJS and returns a valid polarPlugin instance', () => {
    const polarMod = require('../../packages/polar');
    expect(typeof polarMod).toBe('function');
    expect(typeof polarMod.polarPlugin).toBe('function');
    expect(typeof polarMod.createWebhookRawBodyMiddleware).toBe('function');
    expect(typeof polarMod.mergePolarCspDirectives).toBe('function');
    expect(typeof polarMod.generatePolarMigration).toBe('function');

    const instance = polarMod.polarPlugin({ accessToken: 'polar_test', enabled: false });
    expect(instance.name).toBe('polar');
    expect(typeof instance.register).toBe('function');
    expect(typeof instance.onRoutesReady).toBe('function');
  });

  it('supports native Node.js ESM named imports from packages/polar/index.mjs', () => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          import def, {
            polarPlugin,
            verifyPolarWebhook,
            createWebhookRawBodyMiddleware,
            mergePolarCspDirectives,
            generatePolarMigration,
          } from './packages/polar/index.mjs';
          console.log(JSON.stringify({
            def: typeof def,
            polarPlugin: typeof polarPlugin,
            verifyPolarWebhook: typeof verifyPolarWebhook,
            createWebhookRawBodyMiddleware: typeof createWebhookRawBodyMiddleware,
            mergePolarCspDirectives: typeof mergePolarCspDirectives,
            generatePolarMigration: typeof generatePolarMigration,
            pluginName: polarPlugin({ enabled: false }).name,
          }));
        `,
      ],
      { cwd: ROOT, encoding: 'utf8' }
    );

    const parsed = JSON.parse(out.trim());
    expect(parsed).toEqual({
      def: 'function',
      polarPlugin: 'function',
      verifyPolarWebhook: 'function',
      createWebhookRawBodyMiddleware: 'function',
      mergePolarCspDirectives: 'function',
      generatePolarMigration: 'function',
      pluginName: 'polar',
    });
  });
});
