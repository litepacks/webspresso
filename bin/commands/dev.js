/**
 * Dev Command
 * Start development server with watch, TS/ESM support, live typegen, CSS/JS watchers, and devReload
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

/**
 * Resolve the server entrypoint (`server.js` or `server.ts`) in the project root.
 * @param {string} [projectRoot=process.cwd()]
 * @returns {{ entry: string, isTs: boolean } | null}
 */
function resolveServerEntry(projectRoot = process.cwd()) {
  if (fs.existsSync(path.join(projectRoot, 'server.js'))) {
    return { entry: 'server.js', isTs: false };
  }
  if (fs.existsSync(path.join(projectRoot, 'server.ts'))) {
    return { entry: 'server.ts', isTs: true };
  }
  return null;
}

/**
 * Build node --watch arguments with additional watch paths
 * @param {string} [projectRoot=process.cwd()]
 * @param {string} [entry='server.js']
 * @returns {string[]} Node arguments
 */
function buildWatchArgs(projectRoot = process.cwd(), entry = 'server.js') {
  const args = ['--watch'];

  // Add watch paths for server-side code directories:
  const watchPaths = [
    'pages',
    'models',
    'services',
    'jobs',
    'listeners',
    'modules',
    'plugins',
    'config',
    'migrations',
    'src/models',
    'src/services',
    'src/jobs',
    'src/listeners',
    'src/modules',
    'src/plugins',
  ];

  for (const dir of watchPaths) {
    const fullPath = path.isAbsolute(dir) ? dir : path.join(projectRoot, dir);
    if (fs.existsSync(fullPath)) {
      args.push(`--watch-path=./${dir}`);
    }
  }

  // Also watch .env files if present
  const envFiles = ['.env', '.env.local', '.env.development'];
  for (const envFile of envFiles) {
    const fullPath = path.join(projectRoot, envFile);
    if (fs.existsSync(fullPath)) {
      args.push(`--watch-path=./${envFile}`);
    }
  }

  args.push(entry);
  return args;
}

/**
 * Build the spawn command + arguments for either JS (`node --watch`) or TS (`tsx watch`).
 * @param {string} [projectRoot=process.cwd()]
 * @returns {{ command: string, args: string[], entry: string, isTs: boolean, watchDirs: string[] } | null}
 */
function buildServerSpawnSpec(projectRoot = process.cwd()) {
  const resolved = resolveServerEntry(projectRoot);
  if (!resolved) return null;

  const watchArgs = buildWatchArgs(projectRoot, resolved.entry);
  const watchDirs = watchArgs
    .filter((a) => a.startsWith('--watch-path='))
    .map((a) => a.split('=')[1]);

  if (!resolved.isTs) {
    return {
      command: process.execPath,
      args: watchArgs,
      entry: resolved.entry,
      isTs: false,
      watchDirs,
    };
  }

  // Prefer project-local tsx binary; fall back to npx tsx
  const binName = process.platform === 'win32' ? 'tsx.cmd' : 'tsx';
  const localTsx = path.join(projectRoot, 'node_modules', '.bin', binName);
  if (fs.existsSync(localTsx)) {
    return {
      command: localTsx,
      args: ['watch', resolved.entry],
      entry: resolved.entry,
      isTs: true,
      watchDirs,
    };
  }

  return {
    command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    args: ['tsx', 'watch', resolved.entry],
    entry: resolved.entry,
    isTs: true,
    watchDirs,
  };
}

/**
 * Start a lightweight in-process debounced watcher that keeps `.webspresso/types.d.ts`
 * and `.webspresso/api.d.ts` up to date when models, services, or API routes change.
 *
 * @param {string} [projectRoot=process.cwd()]
 * @param {Function} [onRegenerate]
 * @returns {{ close: () => void, watchedDirs: string[] }}
 */
function startTypegenWatcher(projectRoot = process.cwd(), onRegenerate) {
  const candidateDirs = ['models', 'src/models', 'services', 'src/services', 'pages/api', 'src/api'];
  const watchedDirs = candidateDirs
    .map((d) => path.resolve(projectRoot, d))
    .filter((d) => fs.existsSync(d));

  const watchers = [];
  let debounceTimer = null;

  const trigger = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      try {
        if (typeof onRegenerate === 'function') {
          onRegenerate();
        } else {
          const { generateTypes } = require('../../src/dev/typegen');
          generateTypes({ rootDir: projectRoot, silent: true });
        }
      } catch (_) {
        // Non-fatal during rapid file edits
      }
    }, 250);
  };

  for (const dir of watchedDirs) {
    try {
      const watcher = fs.watch(dir, { recursive: true }, (_eventType, filename) => {
        if (!filename) return;
        if (/\.(js|ts|mjs|cjs)$/.test(String(filename))) {
          trigger();
        }
      });
      watcher.on('error', () => {});
      watchers.push(watcher);
    } catch (_) {
      // Ignore platforms/directories that don't support recursive watch
    }
  }

  return {
    watchedDirs,
    close() {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      for (const w of watchers) {
        try { w.close(); } catch (_) {}
      }
    },
  };
}

function registerCommand(program) {
  program
    .command('dev')
    .description('Start development server (supports server.js & server.ts, live reload, and typegen)')
    .option('-p, --port <port>', 'Port number (default: $PORT or 7331)')
    .option('--no-css', 'Skip CSS watch (if Tailwind is set up)')
    .option('--no-js', 'Skip client JS watch (if esbuild / watch:js is set up)')
    .option('--no-typegen', 'Skip automatic typegen regeneration and watch')
    .option('--no-reload', 'Disable browser SSE live-reload for templates and assets')
    .action((options) => {
      const spawnSpec = buildServerSpawnSpec(process.cwd());
      if (!spawnSpec) {
        console.error('❌ server.js or server.ts not found! Make sure you are in a Webspresso project.');
        process.exit(1);
      }

      options.port = options.port || process.env.PORT || '7331';
      process.env.PORT = options.port;
      process.env.NODE_ENV = 'development';

      let packageJson = {};
      if (fs.existsSync('package.json')) {
        try {
          packageJson = JSON.parse(fs.readFileSync('package.json', 'utf-8'));
        } catch (_) {}
      }
      const hasTailwindV3 = fs.existsSync('tailwind.config.js') && fs.existsSync('src/input.css');
      const hasTailwindV4 = fs.existsSync('src/input.css') && Boolean(
        (packageJson.devDependencies && (packageJson.devDependencies['@tailwindcss/cli'] || packageJson.devDependencies['tailwindcss'])) ||
        (packageJson.scripts && packageJson.scripts['watch:css'])
      );
      const hasTailwind = hasTailwindV3 || hasTailwindV4;
      const shouldWatchCss = hasTailwind && options.css !== false;

      const hasJsWatch = Boolean(
        (packageJson.scripts && packageJson.scripts['watch:js']) ||
        fs.existsSync('src/client/main.js') ||
        fs.existsSync('src/client/main.ts') ||
        fs.existsSync('pages/index.client.ts') ||
        fs.existsSync('esbuild.config.js')
      );
      const shouldWatchJs = hasJsWatch && options.js !== false && Boolean(packageJson.scripts && packageJson.scripts['watch:js']);
      const shouldRunTypegen = options.typegen !== false;
      const enableDevReload = options.reload !== false;

      const watchingLabels = [spawnSpec.entry];
      if (spawnSpec.watchDirs.length) watchingLabels.push(...spawnSpec.watchDirs);
      if (shouldWatchCss) watchingLabels.push('CSS');
      if (shouldWatchJs) watchingLabels.push('JS (esbuild)');
      if (shouldRunTypegen) watchingLabels.push('TypeGen');
      if (enableDevReload) watchingLabels.push('LiveReload (.njk/CSS)');

      // Generate initial .webspresso/types.d.ts and .webspresso/api.d.ts and warn on dynamic/mismatched HTML form fields
      let typegenWatcher = null;
      if (shouldRunTypegen) {
        try {
          const { generateTypes, checkTemplateFormContracts } = require('../../src/dev/typegen');
          generateTypes({ rootDir: process.cwd(), silent: true });
          const formCheck = checkTemplateFormContracts(process.cwd());
          for (const w of formCheck.warnings) {
            console.warn(`⚠️  [Form Check] ${w.message}`);
          }
          for (const e of formCheck.errors) {
            console.warn(`❌ [Form Contract Mismatch] ${e.message}`);
          }
        } catch (_) {}

        typegenWatcher = startTypegenWatcher(process.cwd());
      }

      console.log(`\n🚀 Starting development server (${spawnSpec.isTs ? 'TypeScript/ESM' : 'Node.js'}) on port ${options.port}...`);
      console.log(`   Watching: ${watchingLabels.join(', ')}\n`);

      const managedProcesses = [];
      let isCleaningUp = false;

      const isPosix = process.platform !== 'win32';
      const cleanup = (code = 0) => {
        if (isCleaningUp) return;
        isCleaningUp = true;
        if (typegenWatcher) {
          typegenWatcher.close();
          typegenWatcher = null;
        }
        for (const p of managedProcesses) {
          try {
            if (p && !p.killed) {
              if (isPosix && p.pid) {
                try {
                  process.kill(-p.pid, 'SIGTERM');
                } catch (_) {
                  p.kill('SIGTERM');
                }
              } else {
                p.kill('SIGTERM');
              }
            }
          } catch (_) {}
        }
        process.exit(code);
      };

      process.once('SIGINT', () => cleanup(0));
      process.once('SIGTERM', () => cleanup(0));

      if (shouldWatchCss) {
        const cssWatch = spawn('npm', ['run', 'watch:css'], {
          stdio: 'inherit',
          shell: !isPosix,
          detached: isPosix,
        });
        managedProcesses.push(cssWatch);
        cssWatch.on('exit', () => cleanup(0));
      }

      if (shouldWatchJs) {
        const jsWatch = spawn('npm', ['run', 'watch:js'], {
          stdio: 'inherit',
          shell: !isPosix,
          detached: isPosix,
        });
        managedProcesses.push(jsWatch);
        jsWatch.on('exit', () => cleanup(0));
      }

      const serverEnv = {
        ...process.env,
        PORT: options.port,
        NODE_ENV: 'development',
        ...(enableDevReload ? {} : { WEBSPRESSO_DEV_RELOAD: '0' }),
      };

      const server = spawn(spawnSpec.command, spawnSpec.args, {
        stdio: 'inherit',
        shell: !isPosix,
        detached: isPosix,
        env: serverEnv,
      });
      managedProcesses.push(server);
      server.on('exit', (code) => cleanup(code || 0));
    });
}

module.exports = {
  registerCommand,
  buildWatchArgs,
  resolveServerEntry,
  buildServerSpawnSpec,
  startTypegenWatcher,
};
