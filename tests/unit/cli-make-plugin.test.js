import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Command } = require('commander');
const { createTempDir, cleanupDir } = require('../utils');
const { registerCommand: registerMakePlugin, toKebabName, toCamelName } = require('../../bin/commands/make-plugin');

async function runMakePlugin(args) {
  const program = new Command();
  program.exitOverride();
  registerMakePlugin(program);

  const origExitCode = process.exitCode;
  const origLog = console.log;
  const origErr = console.error;
  let stdout = '';
  let stderr = '';
  console.log = (...m) => { stdout += m.join(' ') + '\n'; };
  console.error = (...m) => { stderr += m.join(' ') + '\n'; };
  process.exitCode = 0;

  try {
    await program.parseAsync(['node', 'webspresso', 'make:plugin', ...args]);
    return { exitCode: process.exitCode || 0, stdout, stderr };
  } finally {
    process.exitCode = origExitCode;
    console.log = origLog;
    console.error = origErr;
  }
}

describe('CLI `webspresso make:plugin`', () => {
  const tempDirs = [];

  function makeTemp() {
    const dir = createTempDir('ws-make-plugin-');
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length) cleanupDir(tempDirs.pop());
  });

  it('normalizes plugin names to kebab-case and camelCase', () => {
    expect(toKebabName('AuditTrail')).toBe('audit-trail');
    expect(toKebabName('stripe_billing.js')).toBe('stripe-billing');
    expect(toCamelName('audit-trail')).toBe('auditTrail');
  });

  it('scaffolds a runnable CJS plugin with --with-test and executes its register hook', async () => {
    const tmp = makeTemp();
    const res = await runMakePlugin(['StripeBilling', '--with-test', '--root', tmp]);
    expect(res.exitCode).toBe(0);

    const entryPath = path.join(tmp, 'plugins', 'stripe-billing', 'index.js');
    const testPath = path.join(tmp, 'plugins', 'stripe-billing', 'stripe-billing.test.js');
    expect(fs.existsSync(entryPath)).toBe(true);
    expect(fs.existsSync(testPath)).toBe(true);

    // Load and execute the generated plugin directly
    const { stripeBillingPlugin } = require(entryPath);
    const plugin = stripeBillingPlugin({ prefix: '/_billing' });
    expect(plugin.name).toBe('stripe-billing');
    expect(plugin.version).toBe('1.0.0');

    const registerMiddleware = vi.fn();
    const exposeApi = vi.fn();
    const onDispose = vi.fn();
    plugin.register({ registerMiddleware, exposeApi, onDispose });

    expect(registerMiddleware).toHaveBeenCalledWith('stripeBilling', expect.any(Function));
    expect(exposeApi).toHaveBeenCalledWith('stripe-billing', expect.any(Object));
    expect(onDispose).toHaveBeenCalledTimes(1);
  });

  it('scaffolds a TypeScript/ESM plugin when --ts is passed', async () => {
    const tmp = makeTemp();
    const res = await runMakePlugin(['feature-audit', '--ts', '--root', tmp]);
    expect(res.exitCode).toBe(0);

    const entryPath = path.join(tmp, 'plugins', 'feature-audit', 'index.ts');
    expect(fs.existsSync(entryPath)).toBe(true);
    const content = fs.readFileSync(entryPath, 'utf8');
    expect(content).toContain('export interface FeatureAuditPluginOptions');
    expect(content).toContain('export function featureAuditPlugin(');
  });

  it('rejects path traversal and duplicate plugin files', async () => {
    const tmp = makeTemp();
    const bad = await runMakePlugin(['../evil', '--root', tmp]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain('Invalid plugin name');

    const first = await runMakePlugin(['my-plugin', '--root', tmp]);
    expect(first.exitCode).toBe(0);
    const dup = await runMakePlugin(['my-plugin', '--root', tmp]);
    expect(dup.exitCode).toBe(1);
    expect(dup.stderr).toContain('already exists');
  });
});
