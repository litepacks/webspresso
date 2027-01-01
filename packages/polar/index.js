'use strict';

/**
 * @webspressojs/polar
 * Official Polar.sh subscription billing plugin for Webspresso.
 *
 * Resolves via peer dependency `webspresso/plugins/polar` when installed externally,
 * or falls back to the monorepo `../../plugins/polar` source during local development.
 */

function loadPolarModule(subpath) {
  try {
    return require(subpath ? `webspresso/plugins/polar/${subpath}` : 'webspresso/plugins/polar');
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') {
      return require(subpath ? `../../plugins/polar/${subpath}` : '../../plugins/polar');
    }
    throw err;
  }
}

const polarPlugin = loadPolarModule();
const { verifyPolarWebhook, handlePolarWebhookEvent, createWebhookRawBodyMiddleware } = loadPolarModule('src/webhooks');
const { polarCspDirectives, mergePolarCspDirectives, isValidCheckoutRedirectUrl, isValidPortalRedirectUrl } = loadPolarModule('src/urls');
const { generatePolarMigration } = loadPolarModule('src/migration');
const { resolvePolarConfig } = loadPolarModule('src/config');
const { polarEnvSchema, parsePolarEnv } = loadPolarModule('src/env.schema');
const { syncBillingForAppUser } = loadPolarModule('src/billing-hooks');

module.exports = polarPlugin;
module.exports.polarPlugin = polarPlugin;
module.exports.default = polarPlugin;
module.exports.verifyPolarWebhook = verifyPolarWebhook;
module.exports.handlePolarWebhookEvent = handlePolarWebhookEvent;
module.exports.createWebhookRawBodyMiddleware = createWebhookRawBodyMiddleware;
module.exports.polarCspDirectives = polarCspDirectives;
module.exports.mergePolarCspDirectives = mergePolarCspDirectives;
module.exports.isValidCheckoutRedirectUrl = isValidCheckoutRedirectUrl;
module.exports.isValidPortalRedirectUrl = isValidPortalRedirectUrl;
module.exports.generatePolarMigration = generatePolarMigration;
module.exports.resolvePolarConfig = resolvePolarConfig;
module.exports.polarEnvSchema = polarEnvSchema;
module.exports.parsePolarEnv = parsePolarEnv;
module.exports.syncBillingForAppUser = syncBillingForAppUser;
