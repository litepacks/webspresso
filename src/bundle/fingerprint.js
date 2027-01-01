/**
 * Static Asset Fingerprinting for `webspresso build`
 *
 * Computes short 8-char SHA-256 content hashes for non-esbuild static files
 * (such as Tailwind's `public/css/style.css` and `/theme-init.js`) and merges
 * them into `public/dist/manifest.json` as `"/css/style.css?v=<hash8>"`.
 *
 * @module src/bundle/fingerprint
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Resolve configured fingerprint file list from webspresso.config.js / package.json + defaults.
 * @param {string} cwd
 * @param {string} publicDir
 * @param {string[]|null} [explicitFiles]
 * @returns {string[]}
 */
function resolveFingerprintTargets(cwd, publicDir, explicitFiles = null) {
  const targets = new Set();

  // Default: automatically fingerprint public/css/style.css if present
  if (fs.existsSync(path.join(publicDir, 'css', 'style.css'))) {
    targets.add('css/style.css');
  }

  // Optional: webspresso.config.js -> assets.fingerprint
  const configPath = path.join(cwd, 'webspresso.config.js');
  if (fs.existsSync(configPath)) {
    try {
      const cfg = require(configPath);
      const list = cfg && cfg.assets && Array.isArray(cfg.assets.fingerprint) ? cfg.assets.fingerprint : [];
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) targets.add(item.trim().replace(/^\/+/, ''));
      }
    } catch (_) {}
  }

  // Optional: package.json -> webspresso.assets.fingerprint
  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const list = pkg && pkg.webspresso && pkg.webspresso.assets && Array.isArray(pkg.webspresso.assets.fingerprint)
        ? pkg.webspresso.assets.fingerprint
        : [];
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) targets.add(item.trim().replace(/^\/+/, ''));
      }
    } catch (_) {}
  }

  // Explicit CLI/API overrides
  if (Array.isArray(explicitFiles)) {
    for (const item of explicitFiles) {
      if (typeof item === 'string' && item.trim()) targets.add(item.trim().replace(/^\/+/, ''));
    }
  }

  return Array.from(targets);
}

/**
 * Compute 8-char SHA-256 content hashes for static assets and merge into manifest.json.
 *
 * @param {Object} options
 * @param {string} [options.cwd=process.cwd()]
 * @param {string} [options.publicDir]
 * @param {string} [options.manifestPath]
 * @param {string[]|null} [options.files]
 * @returns {{ manifestPath: string, fingerprinted: Record<string, string>, count: number }}
 */
function fingerprintStaticAssets(options = {}) {
  const cwd = options.cwd || process.cwd();
  const publicDir = path.resolve(options.publicDir || path.join(cwd, 'public'));
  const manifestPath = path.resolve(options.manifestPath || path.join(publicDir, 'dist', 'manifest.json'));
  const targets = resolveFingerprintTargets(cwd, publicDir, options.files);

  const fingerprinted = {};
  for (const relRaw of targets) {
    const cleanRel = relRaw.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) continue;

    const absFile = path.resolve(publicDir, cleanRel);
    // Strict boundary check: file must reside within publicDir
    if (absFile !== publicDir && !absFile.startsWith(publicDir + path.sep)) continue;
    if (!fs.existsSync(absFile)) continue;

    const stat = fs.statSync(absFile);
    if (!stat.isFile()) continue;

    const buf = fs.readFileSync(absFile);
    const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
    fingerprinted[cleanRel] = `/${cleanRel}?v=${hash}`;
  }

  const count = Object.keys(fingerprinted).length;
  if (count > 0) {
    let existing = {};
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existing = parsed;
        }
      } catch (_) {}
    }

    const merged = { ...existing, ...fingerprinted };
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  }

  return { manifestPath, fingerprinted, count };
}

module.exports = {
  resolveFingerprintTargets,
  fingerprintStaticAssets,
};
