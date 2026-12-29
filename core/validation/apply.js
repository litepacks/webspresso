'use strict';

/**
 * Schema Applicator
 * Parses and validates request input against compiled schemas
 * @module core/validation/apply
 */

const { sanitizeInput } = require('./index');

let _zodCompatEnsured = false;
function ensureCompatOnce() {
  if (_zodCompatEnsured) return;
  _zodCompatEnsured = true;
  require('./zod-introspect').ensureZodCompat();
}

const EMPTY_INPUT = Object.freeze({
  body: undefined,
  params: undefined,
  query: undefined,
});

/**
 * Apply compiled schema to request
 * Parses body, params, and query against their respective schemas
 * Sanitizes inputs against prototype pollution before validation
 * Stores validated results in req.input
 * 
 * @param {Object} req - Express request object
 * @param {Object|null} compiledSchema - Compiled schema from compileSchema
 * @returns {void}
 * @throws {ZodError} If validation fails
 */
function applySchema(req, compiledSchema) {
  // No schema or empty schema means no validation
  if (!compiledSchema) {
    req.input = EMPTY_INPUT;
    return;
  }

  const bodySchema = compiledSchema.body;
  const paramsSchema = compiledSchema.params;
  const querySchema = compiledSchema.query;

  if (!bodySchema && !paramsSchema && !querySchema) {
    req.input = EMPTY_INPUT;
    return;
  }

  ensureCompatOnce();

  // Initialize req.input
  const input = {
    body: undefined,
    params: undefined,
    query: undefined,
  };
  req.input = input;

  // Parse body if schema exists (skip sanitizeInput for non-objects)
  if (bodySchema) {
    const rawBody = req.body;
    input.body = bodySchema.parse(rawBody && typeof rawBody === 'object' ? sanitizeInput(rawBody) : rawBody);
  }

  // Parse params if schema exists
  if (paramsSchema) {
    const rawParams = req.params;
    input.params = paramsSchema.parse(rawParams && typeof rawParams === 'object' ? sanitizeInput(rawParams) : rawParams);
  }

  // Parse query if schema exists
  if (querySchema) {
    const rawQuery = req.query;
    input.query = querySchema.parse(rawQuery && typeof rawQuery === 'object' ? sanitizeInput(rawQuery) : rawQuery);
  }
}

let _translateValidationIssues = null;
function getTranslateValidationIssues() {
  if (!_translateValidationIssues) {
    try {
      _translateValidationIssues = require('../../src/api/validation-i18n').translateValidationIssues;
    } catch {
      _translateValidationIssues = (issues) => issues;
    }
  }
  return _translateValidationIssues;
}

function translateValidationIssues(issues, options) {
  return getTranslateValidationIssues()(issues, options);
}

module.exports = {
  applySchema,
  translateValidationIssues,
};
