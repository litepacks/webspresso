import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Command } = require('commander');
const { createTempDir, cleanupDir } = require('../utils');
const { registerCommand: registerNew } = require('../../bin/commands/new');

class ProcessExitError extends Error {
  constructor(code) {
    super(`Process exited with code ${code}`);
    this.exitCode = code;
  }
}

async function runNewCli(args, cwd) {
  const origCwd = process.cwd();
  const origLog = console.log;
  const origError = console.error;
  const origWarn = console.warn;
  const origExit = process.exit;

  let stdout = '';
  let stderr = '';

  console.log = (...msgs) => { stdout += msgs.join(' ') + '\n'; };
  console.error = (...msgs) => { stderr += msgs.join(' ') + '\n'; };
  console.warn = (...msgs) => { stdout += msgs.join(' ') + '\n'; };
  process.exit = (code = 0) => { throw new ProcessExitError(code); };

  const program = new Command();
  program.exitOverride();
  program.configureOutput({
    writeOut: (str) => { stdout += str; },
    writeErr: (str) => { stderr += str; },
  });
  registerNew(program);

  let exitCode = 0;
  try {
    process.chdir(cwd);
    await program.parseAsync(['node', 'webspresso', 'new', ...args]);
  } catch (err) {
    if (err instanceof ProcessExitError) {
      exitCode = err.exitCode;
    } else if (err && err.exitCode !== undefined) {
      exitCode = err.exitCode;
    } else {
      exitCode = 1;
      stderr += (err?.message || String(err)) + '\n';
    }
  } finally {
    process.chdir(origCwd);
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;
    process.exit = origExit;
  }

  return { exitCode, stdout, stderr };
}

describe('CLI `webspresso new` --ts and --kit starter kits', () => {
  const tempDirs = [];

  function makeTemp() {
    const dir = createTempDir('ws-kit-test-');
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length) {
      cleanupDir(tempDirs.pop());
    }
  });

  it('scaffolds a first-class TypeScript + ESM project with --ts', async () => {
    const tmp = makeTemp();
    const res = await runNewCli(['my-ts-app', '--ts', '-y', '--no-agents'], tmp);
    expect(res.exitCode).toBe(0);

    const projectDir = path.join(tmp, 'my-ts-app');
    expect(fs.existsSync(path.join(projectDir, 'tsconfig.json'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'server.ts'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'server.js'))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, 'config', 'app.ts'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'config', 'env.schema.ts'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'config', 'load-env.ts'))).toBe(true);

    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
    expect(pkg.type).toBe('module');
    expect(pkg.main).toBe('server.ts');
    expect(pkg.scripts.dev).toContain('tsx watch server.ts');
    expect(pkg.scripts.typecheck).toBe('tsc --noEmit');
    expect(pkg.devDependencies.typescript).toBeDefined();
    expect(pkg.devDependencies.tsx).toBeDefined();

    const serverTs = fs.readFileSync(path.join(projectDir, 'server.ts'), 'utf8');
    expect(serverTs).toContain("import { createApp } from 'webspresso'");
  });

  it('scaffolds the --kit saas starter with ORM, Admin SPA, 1-line MCP, and Polar hook', async () => {
    const tmp = makeTemp();
    const res = await runNewCli(['my-saas', '--kit', 'saas', '-y', '--no-agents'], tmp);
    expect(res.exitCode).toBe(0);

    const projectDir = path.join(tmp, 'my-saas');
    expect(fs.existsSync(path.join(projectDir, 'webspresso.db.js'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'models', 'User.js'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'models', 'Note.js'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'pages', 'api', 'notes.get.js'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'pages', 'api', 'notes.post.js'))).toBe(true);

    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
    expect(pkg.dependencies['better-sqlite3']).toBeDefined();

    const appConfig = fs.readFileSync(path.join(projectDir, 'config', 'app.js'), 'utf8');
    expect(appConfig).toContain('adminPanelPlugin');
    expect(appConfig).toContain('mcpPlugin');
    expect(appConfig).toContain('rateLimitPlugin');
    expect(appConfig).toContain('polarPlugin');

    const notesPost = fs.readFileSync(path.join(projectDir, 'pages', 'api', 'notes.post.js'), 'utf8');
    expect(notesPost).toContain('mcp:');
    expect(notesPost).toContain("getRepository('Note').create");

    const envExample = fs.readFileSync(path.join(projectDir, '.env.example'), 'utf8');
    expect(envExample).toContain('SESSION_SECRET=');
    expect(envExample).toContain('POLAR_ACCESS_TOKEN=');
  });

  it('combines --kit saas with --ts cleanly in ESM TypeScript mode', async () => {
    const tmp = makeTemp();
    const res = await runNewCli(['my-ts-saas', '--kit', 'saas', '--ts', '-y', '--no-agents'], tmp);
    expect(res.exitCode).toBe(0);

    const projectDir = path.join(tmp, 'my-ts-saas');
    expect(fs.existsSync(path.join(projectDir, 'models', 'User.ts'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'models', 'Note.ts'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'pages', 'api', 'notes.post.ts'))).toBe(true);

    const dbConfig = fs.readFileSync(path.join(projectDir, 'webspresso.db.js'), 'utf8');
    expect(dbConfig).toContain('export default');

    const appTs = fs.readFileSync(path.join(projectDir, 'config', 'app.ts'), 'utf8');
    expect(appTs).toContain('adminPanelPlugin');
    expect(appTs).toContain('mcpPlugin');
  });

  it('scaffolds the --kit interactive starter with core/client controller, fragment, and apiResult', async () => {
    const tmp = makeTemp();
    const res = await runNewCli(['my-interactive', '--kit', 'interactive', '-y', '--no-agents'], tmp);
    expect(res.exitCode).toBe(0);

    const projectDir = path.join(tmp, 'my-interactive');
    expect(fs.existsSync(path.join(projectDir, 'models', 'Task.js'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'pages', 'index.client.ts'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'pages', '_fragments', 'task-list.js'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'pages', '_fragments', 'task-list.njk'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'pages', 'api', 'tasks.post.js'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'pages', 'api', 'tasks', '[id]', 'toggle.post.js'))).toBe(true);

    const clientTs = fs.readFileSync(path.join(projectDir, 'pages', 'index.client.ts'), 'utf8');
    expect(clientTs).toContain("import { defineController } from 'webspresso/client'");

    const tasksPost = fs.readFileSync(path.join(projectDir, 'pages', 'api', 'tasks.post.js'), 'utf8');
    expect(tasksPost).toContain("invalidate: ['tasks']");

    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
    expect(pkg.devDependencies.esbuild).toBeDefined();
    expect(pkg.scripts['build:client']).toContain('pages/index.client.ts');
    expect(pkg.scripts['watch:js']).toContain('--watch');
  });

  it('rejects unknown --kit values with a clear error message', async () => {
    const tmp = makeTemp();
    const res = await runNewCli(['bad-app', '--kit', 'invalid-kit', '-y'], tmp);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('Unknown starter kit');
    expect(res.stderr).toContain('minimal, saas, interactive');
  });
});
