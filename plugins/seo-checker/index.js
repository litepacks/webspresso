/**
 * Webspresso SEO Checker Plugin
 * Client-side SEO analysis tool integrated with dev toolbar
 * Inspired by django-check-seo
 */

const { generatePanelStyles, generatePanelHtml } = require('./panel');
const analyzerScript = require('./analyzer');
const { defaultSettings, checkDefinitions } = require('./checks');

/**
 * Create the SEO Checker plugin
 * @param {Object} options - Plugin options
 * @param {boolean} options.enabled - Force enable/disable (default: auto based on NODE_ENV)
 * @param {Object} options.settings - SEO check settings
 */
function seoCheckerPlugin(options = {}) {
  const {
    enabled,
    settings = {}
  } = options;

  // Merge settings with defaults
  const mergedSettings = { ...defaultSettings, ...settings };

  // Determine if enabled (default: only in development)
  const isEnabled = enabled !== undefined
    ? enabled
    : process.env.NODE_ENV !== 'production';

  return {
    name: 'seo-checker',
    version: '1.0.0',
    description: 'Client-side SEO analysis tool for development',

    /**
     * Called when plugin is registered
     */
    register(ctx) {
      if (!isEnabled) return;

      // Register dev link in toolbar
      ctx.registerDevLink({
        name: 'SEO Check',
        path: '#seo-checker',
        icon: '🔍',
        description: 'Analyze page SEO'
      });

      // Inject panel styles into head
      ctx.injectHead(generatePanelStyles(), { priority: 100, id: 'seo-checker-styles' });

      const safeSettings = JSON.stringify(mergedSettings)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
      const safeChecks = JSON.stringify(checkDefinitions)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');

      // Serve analyzer script from same-origin route so strict CSP (`script-src 'self'`) works without 'unsafe-inline'
      if (typeof ctx.addRoute === 'function') {
        ctx.addRoute('get', '/__webspresso/seo-checker/analyzer.js', (_req, res) => {
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          res.send(analyzerScript);
        });
      }

      // Inject panel HTML, CSP-safe JSON config, and external same-origin analyzer script into body
      ctx.injectBody(`
        ${generatePanelHtml(checkDefinitions)}
        <script type="application/json" id="__ws_seo_checker_config__" data-ws-globals="window.__SEO_CHECKER_SETTINGS__,window.__SEO_CHECKER_CHECKS__">{"settings":${safeSettings},"checks":${safeChecks}}</script>
        <script src="/__webspresso/seo-checker/analyzer.js" defer></script>
      `, { id: 'seo-checker-panel' });
    },

    /**
     * Plugin API
     */
    api: {
      /**
       * Get current settings
       */
      getSettings() {
        return { ...mergedSettings };
      },

      /**
       * Get check definitions
       */
      getChecks() {
        return [...checkDefinitions];
      },

      /**
       * Check if enabled
       */
      isEnabled() {
        return isEnabled;
      }
    }
  };
}

module.exports = seoCheckerPlugin;
