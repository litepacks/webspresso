import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createTempDir, cleanupDir } = require('../utils');
const {
  resolveServerEntry,
  buildServerSpawnSpec,
  startTypegenWatcher,
} = require('../../bin/commands/dev');

describe('CLI `webspresso dev` TS/ESM, live-reload & typegen support', () => {
  const tempDirs = [];

  function makeTemp() {
    const dir = createTempDir('ws-dev-test-');
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length) {
      cleanupDir(tempDirs.pop());
    }
  });

  it('resolves server.js and server.ts entrypoints cleanly', () => {
    const emptyDir = makeTemp();
    expect(resolveServerEntry(emptyDir)).toBeNull();

    const jsDir = makeTemp();
    fs.writeFileSync(path.join(jsDir, 'server.js'), '// js');
    expect(resolveServerEntry(jsDir)).toEqual({ entry: 'server.js', isTs: false });

    const tsDir = makeTemp();
    fs.writeFileSync(path.join(tsDir, 'server.ts'), '// ts');
    expect(resolveServerEntry(tsDir)).toEqual({ entry: 'server.ts', isTs: true });
  });

  it('builds node --watch spawn spec for JS projects and tsx watch spec for TS projects', () => {
    const jsDir = makeTemp();
    fs.writeFileSync(path.join(jsDir, 'server.js'), '// js');
    fs.mkdirSync(path.join(jsDir, 'pages'), { recursive: true });
    const jsSpec = buildServerSpawnSpec(jsDir);
    expect(jsSpec.command).toBe(process.execPath);
    expect(jsSpec.isTs).toBe(false);
    expect(jsSpec.args).toContain('--watch');
    expect(jsSpec.args).toContain('--watch-path=./pages');
    expect(jsSpec.args[jsSpec.args.length - 1]).toBe('server.js');

    const tsDir = makeTemp();
    fs.writeFileSync(path.join(tsDir, 'server.ts'), '// ts');
    const tsSpec = buildServerSpawnSpec(tsDir);
    expect(tsSpec.isTs).toBe(true);
    expect(tsSpec.args).toContain('watch');
    expect(tsSpec.args).toContain('server.ts');

    // Prefer local node_modules/.bin/tsx when present
    const localBinDir = path.join(tsDir, 'node_modules', '.bin');
    fs.mkdirSync(localBinDir, { recursive: true });
    const binName = process.platform === 'win32' ? 'tsx.cmd' : 'tsx';
    const localTsx = path.join(localBinDir, binName);
    fs.writeFileSync(localTsx, '#!/bin/sh\n');
    const localTsSpec = buildServerSpawnSpec(tsDir);
    expect(localTsSpec.command).toBe(localTsx);
    expect(localTsSpec.args).toEqual(['watch', 'server.ts']);
  });

  it('starts and cleanly closes in-process typegen watcher for existing project dirs', () => {
    const dir = makeTemp();
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'pages', 'api'), { recursive: true });

    const watcher = startTypegenWatcher(dir, () => {});
    expect(watcher.watchedDirs.length).toBe(2);
    expect(() => watcher.close()).not.toThrow();
  });
});
