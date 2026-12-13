/**
 * Dev Command
 * Start development server
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

/**
 * Build node --watch arguments with additional watch paths
 * @param {string} [projectRoot=process.cwd()]
 * @returns {string[]} Node arguments
 */
function buildWatchArgs(projectRoot = process.cwd()) {
  const args = ['--watch'];
  
  // Add watch paths for server-side code directories:
  // - pages: File-based routing and companion loaders
  // - models: ORM database models
  // - services: Business logic services
  // - jobs: Background queues and scheduled cron workers
  // - listeners: Decoupled events and signals
  // - modules / src/modules: Modular domain packages
  // - plugins / src/plugins: Local plugin extensions
  // - config: App config and credentials
  // - migrations: DB migration definitions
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
  
  args.push('server.js');
  return args;
}

function registerCommand(program) {
  program
    .command('dev')
    .description('Start development server')
    .option('-p, --port <port>', 'Port number (default: $PORT or 7331)')
    .option('--no-css', 'Skip CSS watch (if Tailwind is set up)')
    .option('--no-js', 'Skip client JS watch (if esbuild / watch:js is set up)')
    .action((options) => {
      if (!fs.existsSync('server.js')) {
        console.error('❌ server.js not found! Make sure you are in a Webspresso project.');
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
        fs.existsSync('esbuild.config.js')
      );
      const shouldWatchJs = hasJsWatch && options.js !== false && Boolean(packageJson.scripts && packageJson.scripts['watch:js']);
      
      // Build watch arguments
      const watchArgs = buildWatchArgs();
      const watchDirs = watchArgs.filter(a => a.startsWith('--watch-path')).map(a => a.split('=')[1]);
      
      const watchingLabels = ['server.js'];
      if (watchDirs.length) watchingLabels.push(...watchDirs);
      if (shouldWatchCss) watchingLabels.push('CSS');
      if (shouldWatchJs) watchingLabels.push('JS (esbuild)');

      // Generate initial .webspresso/types.d.ts and .webspresso/api.d.ts and warn on dynamic/mismatched HTML form fields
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

      console.log(`\n🚀 Starting development server on port ${options.port}...`);
      console.log(`   Watching: ${watchingLabels.join(', ')}\n`);

      const managedProcesses = [];
      let isCleaningUp = false;

      const isPosix = process.platform !== 'win32';
      const cleanup = (code = 0) => {
        if (isCleaningUp) return;
        isCleaningUp = true;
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

      const server = spawn(process.execPath, watchArgs, {
        stdio: 'inherit',
        detached: isPosix,
        env: { ...process.env, PORT: options.port, NODE_ENV: 'development' },
      });
      managedProcesses.push(server);
      server.on('exit', (code) => cleanup(code || 0));
    });
}

module.exports = { registerCommand, buildWatchArgs };
