'use strict';

/**
 * Webspresso API Definition Helper
 * @module src/api/define-api
 */

/**
 * Defines an API route with schema validation, response metadata, and handler
 * @param {Object} config
 * @param {string} [config.description] - Endpoint description for OpenAPI
 * @param {Array<string>} [config.tags] - Endpoint tags for OpenAPI
 * @param {Array<string|Function>} [config.middleware] - Named or functional middlewares
 * @param {string|{ key: string, statusCode?: number, message?: string }} [config.flag] - Feature flag required to access this endpoint
 * @param {Object|Function} [config.schema] - Request schemas (params, query, body, headers)
 * @param {boolean|string[]} [config.validateFields] - Opt-in field-level validation without running mutation handler
 * @param {Function} [config.validate] - Optional async read-only validation hook: async (ctx, fields) => ({ field: 'msg' })
 * @param {Object} [config.response] - Expected response schemas by status code
 * @param {boolean|{ name?: string, title?: string, description?: string, annotations?: Object, outputSchema?: Object, icons?: Array }} [config.mcp] - Expose this API endpoint directly as an MCP Tool
 * @param {Function} config.handler - Request handler: async (req, ctx) => data
 * @returns {Object}
 */
function defineApi(config = {}) {
  if (typeof config === 'function') {
    return {
      handler: config,
      __isWebspressoApi: true,
    };
  }

  return {
    ...config,
    __isWebspressoApi: true,
  };
}

module.exports = {
  defineApi,
};
