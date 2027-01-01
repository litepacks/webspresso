/**
 * Pluggable Template Engine Adapter Contract
 *
 * Decouples Webspresso's SSR layer from Nunjucks 3 so applications can keep the
 * battle-tested Nunjucks default OR plug in any modern engine (Vento, Eta, Edge,
 * Liquid, Handlebars, etc.) via `createApp({ templateEngine })`.
 *
 * @module core/ssr/template-engine
 */

const { configureSafeNunjucks, registerDefaultNunjucksFilters } = require('../../src/server/nunjucks');

/**
 * Wrap a custom template engine implementation into a validated Webspresso
 * `TemplateEngineAdapter` compatible with `nunjucksEnv` call sites (`render`,
 * `renderString`, `addFilter`, `addGlobal`).
 *
 * @param {Object} spec
 * @param {string} spec.name - Engine identifier (e.g. 'eta', 'vento', 'edge')
 * @param {string[]} [spec.extensions=['.njk']] - Supported template file extensions
 * @param {(name: string, ctx?: Object, cb?: Function) => string} spec.render
 * @param {(src: string, ctx?: Object, opts?: Object, cb?: Function) => string} [spec.renderString]
 * @param {(name: string, fn: Function) => void} [spec.addFilter]
 * @param {(name: string, value: any) => void} [spec.addGlobal]
 * @param {Function} [spec.getTemplate]
 * @param {any} [spec.raw]
 */
function createCustomTemplateAdapter(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new TypeError('createCustomTemplateAdapter() requires an adapter specification object.');
  }
  if (typeof spec.render !== 'function') {
    throw new TypeError('TemplateEngineAdapter must implement render(templateName, context, cb?).');
  }

  const filters = new Map();
  const globals = new Map();

  const adapter = {
    name: String(spec.name || 'custom'),
    extensions: Array.isArray(spec.extensions) && spec.extensions.length > 0 ? [...spec.extensions] : ['.njk'],
    raw: spec.raw !== undefined ? spec.raw : spec,
    filters,
    globals,

    render(name, ctx = {}, cb) {
      const mergedCtx = globals.size > 0 ? Object.assign(Object.fromEntries(globals), ctx) : ctx;
      if (typeof cb === 'function') {
        try {
          const out = spec.render(name, mergedCtx, cb);
          if (typeof out === 'string') cb(null, out);
          return out;
        } catch (err) {
          cb(err);
          return undefined;
        }
      }
      return spec.render(name, mergedCtx);
    },

    renderString(src, ctx = {}, opts, cb) {
      if (typeof opts === 'function') {
        cb = opts;
        opts = undefined;
      }
      const mergedCtx = globals.size > 0 ? Object.assign(Object.fromEntries(globals), ctx) : ctx;
      if (typeof spec.renderString === 'function') {
        if (typeof cb === 'function') {
          try {
            const out = spec.renderString(src, mergedCtx, opts, cb);
            if (typeof out === 'string') cb(null, out);
            return out;
          } catch (err) {
            cb(err);
            return undefined;
          }
        }
        return spec.renderString(src, mergedCtx, opts);
      }
      // Minimal safe fallback if custom adapter omits renderString
      const out = String(src || '');
      if (typeof cb === 'function') {
        cb(null, out);
        return undefined;
      }
      return out;
    },

    addFilter(name, fn) {
      filters.set(name, fn);
      if (typeof spec.addFilter === 'function') {
        spec.addFilter(name, fn);
      }
      return adapter;
    },

    addGlobal(name, value) {
      globals.set(name, value);
      if (typeof spec.addGlobal === 'function') {
        spec.addGlobal(name, value);
      }
      return adapter;
    },

    getFilter(name) {
      return filters.get(name);
    },

    getTemplate: typeof spec.getTemplate === 'function' ? spec.getTemplate.bind(spec) : undefined,
  };

  return adapter;
}

/**
 * Create the default Nunjucks `TemplateEngineAdapter` wrapping `configureSafeNunjucks`.
 *
 * @param {string[]} templateDirs
 * @param {Object} [options]
 */
function createNunjucksAdapter(templateDirs, options = {}) {
  const env = configureSafeNunjucks(templateDirs, options);
  registerDefaultNunjucksFilters(env);

  return {
    name: 'nunjucks',
    extensions: ['.njk'],
    raw: env,
    render: env.render.bind(env),
    renderString: env.renderString.bind(env),
    addFilter: env.addFilter.bind(env),
    addGlobal: env.addGlobal.bind(env),
    getFilter: env.getFilter.bind(env),
    getTemplate: env.getTemplate.bind(env),
  };
}

/**
 * Resolve `options.templateEngine` into `{ templateEngine, nunjucksEnv }`.
 * Supports:
 * - omitted / null -> default Nunjucks adapter
 * - factory function `({ templateDirs, isDev, precompiledLoader }) => adapter`
 * - prebuilt `TemplateEngineAdapter` object
 */
function resolveTemplateEngine(templateEngineOption, context) {
  const { templateDirs, isDev, precompiledLoader, nunjucksConfig } = context;

  if (!templateEngineOption) {
    const adapter = createNunjucksAdapter(templateDirs, nunjucksConfig || {
      autoescape: true,
      noCache: isDev,
      watch: false,
      precompiledLoader,
    });
    return { templateEngine: adapter, nunjucksEnv: adapter.raw };
  }

  const resolved =
    typeof templateEngineOption === 'function'
      ? templateEngineOption({ templateDirs, isDev, precompiledLoader })
      : templateEngineOption;

  const adapter =
    resolved && typeof resolved.addFilter === 'function' && typeof resolved.addGlobal === 'function' && resolved.name
      ? resolved
      : createCustomTemplateAdapter(resolved);

  return {
    templateEngine: adapter,
    // Keep nunjucksEnv pointing to the underlying env (or adapter itself for custom engines)
    nunjucksEnv: adapter.name === 'nunjucks' && adapter.raw ? adapter.raw : adapter,
  };
}

module.exports = {
  createCustomTemplateAdapter,
  createNunjucksAdapter,
  resolveTemplateEngine,
};
