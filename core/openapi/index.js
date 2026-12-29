'use strict';

/**
 * Webspresso OpenAPI 3.0 Schema & Document Builders
 * @module core/openapi
 */

const {
  expressPathToOpenApi,
  resolveRouteFilePath,
  inferOperationSummary,
  inferOperationTags,
  expandZodObjectToParameters,
  buildOperation,
  buildOpenApiDocument,
} = require('./build-from-api-routes');

const {
  generateOrmOpenApiSchemas,
  columnToOpenApiType,
} = require('./orm-components');

module.exports = {
  buildOpenApiDocument,
  buildOperation,
  expressPathToOpenApi,
  resolveRouteFilePath,
  inferOperationSummary,
  inferOperationTags,
  expandZodObjectToParameters,
  generateOrmOpenApiSchemas,
  columnToOpenApiType,
};
