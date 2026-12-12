/**
 * Doctor Command — environment and project sanity checks
 */

const fs = require('fs');
const path = require('path');
const { resolveDbConfigIfExists, createDbInstance } = require('../utils/db');
const { isClientBrowserFile } = require('../../src/discovery/file-route-parser');
const {
  discoverClientControllers,
  findDefaultEntryPoints,
  validateClientBundleBoundaries,
} = require('../../src/bundle');
const { checkTemplateFormContracts } = require('../../src/dev/typegen');

/**
 * @param {string} enginesNode - e.g. ">=18.0.0", "^20.1.0"
 * @returns {boolean|null} null if could not interpret
 */
function nodeEngineOk(enginesNode) {
  const v = process.version;
  const major = parseInt(v.replace(/^v/, '').split('.')[0], 10);
  if (Number.isNaN(major)) return null;

  const s = String(enginesNode).trim();
  const ge = s.match(/^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (ge) {
    const reqMajor = parseInt(ge[1], 10);
    return major >= reqMajor;
  }
  const gt = s.match(/^>\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (gt) {
    const reqMajor = parseInt(gt[1], 10);
    return major > reqMajor;
  }
  const caret = s.match(/^\^\s*(\d+)/);
  if (caret) {
    const reqMajor = parseInt(caret[1], 10);
    return major === reqMajor;
  }
  const exact = s.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  if (exact) {
    const reqMajor = parseInt(exact[1], 10);
    return major === reqMajor;
  }
  return null;
}

function registerCommand(program) {
  program
    .command('doctor')
    .description('Check Node version, project layout, and optional database connectivity')
    .option('--db', 'Run a database connection test when webspresso.db.js or knexfile.js exists')
    .option('--strict', 'Exit with code 1 if any warning is reported')
    .option('-e, --env <environment>', 'Environment for DB config (with --db)', 'development')
    .action(async (options) => {
      const cwd = process.cwd();
      let errors = 0;
      let warnings = 0;

      const line = (icon, msg) => console.log(`  ${icon} ${msg}`);

      console.log('\nWebspresso Doctor');
      console.log('=================\n');

      console.log('Environment');
      console.log('-----------');
      line('✓', `Node.js ${process.version} (${process.platform}, ${process.arch})`);

      const pkgPath = path.join(cwd, 'package.json');
      let pkg = null;
      if (!fs.existsSync(pkgPath)) {
        line('✗', 'package.json not found (run this from a project directory)');
        errors += 1;
      } else {
        try {
          pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
          line('✓', `package.json readable (${pkg.name || 'unnamed'})`);
        } catch (e) {
          line('✗', `package.json invalid JSON: ${e.message}`);
          errors += 1;
        }
      }

      if (pkg && pkg.engines && pkg.engines.node) {
        const ok = nodeEngineOk(pkg.engines.node);
        if (ok === null) {
          line('⚠', `engines.node "${pkg.engines.node}" — could not verify; check manually`);
          warnings += 1;
        } else if (ok) {
          line('✓', `engines.node "${pkg.engines.node}" satisfied`);
        } else {
          line('⚠', `engines.node "${pkg.engines.node}" may not match current Node (adjust nvm / install)`);
          warnings += 1;
        }
      }

      console.log('\nProject layout');
      console.log('--------------');

      const serverPath = path.join(cwd, 'server.js');
      if (fs.existsSync(serverPath)) {
        line('✓', 'server.js present');
      } else {
        line('⚠', 'server.js not found (expected for standard Webspresso apps)');
        warnings += 1;
      }

      // Check anti-pattern directories
      const forbiddenRoutes = [path.join(cwd, 'routes'), path.join(cwd, 'src', 'routes')];
      for (const p of forbiddenRoutes) {
        if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
          line('⚠', `Anti-pattern detected: "${path.relative(cwd, p)}" folder found. Webspresso uses 100% file-based routing; move endpoints to "pages/api/".`);
          warnings += 1;
        }
      }

      const forbiddenControllers = [path.join(cwd, 'controllers'), path.join(cwd, 'src', 'controllers')];
      for (const p of forbiddenControllers) {
        if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
          line('⚠', `Anti-pattern detected: "${path.relative(cwd, p)}" folder found. Encapsulate business logic in "services/<domain>/<action>.js" instead of controllers.`);
          warnings += 1;
        }
      }

      const pagesPath = path.join(cwd, 'pages');
      if (fs.existsSync(pagesPath) && fs.statSync(pagesPath).isDirectory()) {
        line('✓', 'pages/ directory present');

        console.log('\nRouting and file-system checks');
        console.log('------------------------------');

        let routingChecksPassed = true;

        function getGenericSegment(name) {
          if (name.startsWith('[') && name.endsWith(']')) {
            const inner = name.slice(1, -1);
            if (inner.startsWith('...')) {
              return '*';
            }
            return ':param';
          }
          return name;
        }

        const VALID_API_METHODS = [
          '.get.js', '.post.js', '.put.js', '.patch.js', '.delete.js',
          '.get.ts', '.post.ts', '.put.ts', '.patch.ts', '.delete.ts',
        ];

        function scanRoutes(dirPath, relativeDir = '', isApi = false) {
          const children = fs.readdirSync(dirPath);
          const kept = [];

          for (const child of children) {
            if (child.startsWith('.') || isClientBrowserFile(child)) continue;
            const fullPath = path.join(dirPath, child);
            const relPath = relativeDir ? path.join(relativeDir, child) : child;
            const stats = fs.statSync(fullPath);

            // 1. Check case-sensitivity issues
            if (child !== child.toLowerCase()) {
              line('⚠', `Path "pages/${relPath}" contains uppercase letters. Use lowercase to avoid routing issues on case-sensitive filesystems.`);
              warnings += 1;
              routingChecksPassed = false;
            }

            if (stats.isDirectory()) {
              if (child.startsWith('_')) {
                line('⚠', `Directory "pages/${relPath}" starts with "_" and is ignored by file-based routing.`);
                warnings += 1;
                routingChecksPassed = false;
              }
              if (child === 'api' && relativeDir === '') {
                scanRoutes(fullPath, relPath, true);
              } else {
                scanRoutes(fullPath, relPath, isApi);
                if (!isApi) {
                  kept.push({ name: child, isDir: true, original: child });
                }
              }
            } else {
              const ext = path.extname(child);
              if (isApi) {
                if (ext === '.js' || ext === '.ts') {
                  const hasMethod = VALID_API_METHODS.some((m) => child.endsWith(m));
                  if (!hasMethod && !child.startsWith('_')) {
                    line('⚠', `API route "pages/${relPath}" is missing an HTTP method suffix (e.g. .get.js, .post.js).`);
                    warnings += 1;
                    routingChecksPassed = false;
                  }
                  const base = path.basename(child, ext);
                  kept.push({ name: base, isDir: false, original: child });
                }
              } else {
                if ((ext === '.js' || ext === '.ts') && VALID_API_METHODS.some((m) => child.endsWith(m))) {
                  line('⚠', `Route "pages/${relPath}" uses an HTTP method suffix outside "pages/api/" and will not run as a defineApi() endpoint. Move it under "pages/api/".`);
                  warnings += 1;
                  routingChecksPassed = false;
                }
                if (ext === '.njk') {
                  const base = path.basename(child, ext);
                  kept.push({ name: base, isDir: false, original: child });
                }
              }
            }
          }

          // 2. Check dynamic route collisions
          const groups = new Map();
          for (const item of kept) {
            const normalized = getGenericSegment(item.name);
            if (!groups.has(normalized)) {
              groups.set(normalized, []);
            }
            groups.get(normalized).push(item);
          }

          for (const [norm, items] of groups.entries()) {
            if (items.length > 1) {
              // A static folder (e.g. pages/blog/) alongside its companion page (pages/blog.njk)
              // is valid in file-based routing unless the segment itself is dynamic (:param/*catchall).
              const isStaticDirAndPagePair =
                !norm.startsWith(':') &&
                !norm.startsWith('*') &&
                items.length === 2 &&
                items.some((i) => i.isDir) &&
                items.some((i) => !i.isDir);
              if (isStaticDirAndPagePair) continue;

              const namesList = items.map(item => `"${item.original}"`).join(' and ');
              line('⚠', `Dynamic route collision in "pages/${relativeDir}": ${namesList} resolve to the same segment "${norm}" and will conflict at runtime.`);
              warnings += 1;
              routingChecksPassed = false;
            }
          }
        }

        scanRoutes(pagesPath, '');

        if (routingChecksPassed) {
          line('✓', 'All route paths are lowercase and free of dynamic collisions');
        }
      } else {
        line('⚠', 'pages/ not found (file-based routes may be missing)');
        warnings += 1;
      }

      console.log('\nClient Behavior & Form Contracts');
      console.log('--------------------------------');
      try {
        const controllers = discoverClientControllers(cwd);
        const entries = findDefaultEntryPoints(cwd);
        validateClientBundleBoundaries(entries, cwd);
        line('✓', `Client controllers verified (${controllers.length} controller(s), zero boundary leaks or collisions)`);
      } catch (clientErr) {
        line('✗', clientErr.message || String(clientErr));
        errors += 1;
      }

      try {
        const formCheck = checkTemplateFormContracts(cwd);
        for (const w of formCheck.warnings) {
          line('⚠', w.message);
          warnings += 1;
        }
        for (const e of formCheck.errors) {
          line('✗', e.message);
          errors += 1;
        }
        if (formCheck.errors.length === 0 && formCheck.warnings.length === 0) {
          line('✓', `Static HTML form contracts verified (${formCheck.checkedFormsCount} API form(s) checked)`);
        }
      } catch (formErr) {
        line('⚠', `Form contract check skipped: ${formErr.message}`);
        warnings += 1;
      }

      console.log('\nTailwind CSS');
      console.log('------------');
      const inputCssPath = path.join(cwd, 'src', 'input.css');
      if (fs.existsSync(inputCssPath)) {
        let isV4 = false;
        try {
          const inputCssContent = fs.readFileSync(inputCssPath, 'utf8');
          isV4 = inputCssContent.includes('@import "tailwindcss"') || inputCssContent.includes("@import 'tailwindcss'");
        } catch (_) {}

        if (isV4) {
          line('✓', 'Tailwind CSS v4 detected (@import "tailwindcss" — Oxide engine, zero-config)');
        } else {
          line('✓', 'Tailwind CSS v3 detected (PostCSS / tailwind.config.js)');
        }
        const outputCss = path.join(cwd, 'public', 'css', 'style.css');
        if (fs.existsSync(outputCss)) {
          line('✓', 'public/css/style.css compiled output present');
        } else {
          line('⚠', 'public/css/style.css not found. Run "npm run build:css" to compile stylesheets.');
          warnings += 1;
        }
      } else {
        line('○', 'No src/input.css found (Tailwind CSS not configured)');
      }

      console.log('\nAI Agent Guidelines');
      console.log('-------------------');
      const agentsMdPath = path.join(cwd, 'AGENTS.md');
      const agentsDirPath = path.join(cwd, '.agents');
      if (fs.existsSync(agentsMdPath) && fs.existsSync(agentsDirPath)) {
        line('✓', 'AGENTS.md and .agents/ topic guides present');
      } else {
        line('○', 'No AGENTS.md / .agents/ found. Tip: run "npx webspresso agents:init" to scaffold AI agent guidelines.');
      }

      console.log('\nEnvironment files');
      console.log('-----------------');

      const envExamplePath = path.join(cwd, '.env.example');
      const envPath = path.join(cwd, '.env');
      if (fs.existsSync(envExamplePath)) {
        line('✓', '.env.example present');
      } else {
        line('○', 'No .env.example (optional; new scaffolds include one)');
      }
      if (fs.existsSync(envPath)) {
        line('✓', '.env present');
      } else if (fs.existsSync(envExamplePath)) {
        line('⚠', 'No .env — copy .env.example to .env if the app expects env vars');
        warnings += 1;
      } else {
        line('○', 'No .env (fine if you do not use dotenv in this project)');
      }
      const loadEnvPath = path.join(cwd, 'config', 'load-env.js');
      if (fs.existsSync(loadEnvPath)) {
        line('✓', 'config/load-env.js present (dotenv chain scaffold)');
      }

      console.log('\nDatabase config');
      console.log('---------------');

      let resolved = null;
      let configLoadError = false;
      try {
        resolved = resolveDbConfigIfExists();
      } catch (e) {
        configLoadError = true;
        line('✗', `Database config could not be loaded: ${e.message}`);
        errors += 1;
      }

      if (resolved) {
        line('✓', `Found ${path.relative(cwd, resolved.path)}`);
      } else if (!configLoadError) {
        line('○', 'No webspresso.db.js or knexfile.js (ORM/CLI DB commands need one)');
      }

      if (options.db) {
        console.log('\nDatabase connection (--db)');
        console.log('--------------------------');
        if (!resolved) {
          line('○', 'Skipped — no database config file');
        } else {
          let knexMod;
          try {
            knexMod = require('knex');
          } catch {
            line('✗', 'knex is not installed. Run: npm install knex');
            errors += 1;
          }
          if (knexMod) {
            let knex;
            try {
              knex = await createDbInstance(resolved.config, options.env);
              await knex.raw('select 1');
              line('✓', `Connection OK (env: ${options.env})`);
            } catch (e) {
              line('✗', `Connection failed: ${e.message}`);
              errors += 1;
            } finally {
              if (knex && typeof knex.destroy === 'function') {
                try {
                  await knex.destroy();
                } catch {
                  /* ignore */
                }
              }
            }
          }
        }
      }

      console.log('');

      const strict = options.strict === true;
      const failWarnings = strict && warnings > 0;
      const exitCode = errors > 0 || failWarnings ? 1 : 0;

      if (errors > 0) {
        console.log(`Summary: ${errors} error(s)${warnings ? `, ${warnings} warning(s)` : ''}\n`);
      } else if (warnings > 0) {
        console.log(`Summary: ${warnings} warning(s)${strict ? ' (strict: treating as failure)' : ''}\n`);
      } else {
        console.log('Summary: all checks passed.\n');
      }

      process.exit(exitCode);
    });
}

module.exports = { registerCommand };
