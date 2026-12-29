'use strict';

/**
 * Schema Applicator
 * Parses and validates request input against compiled schemas
 * @module core/validation/apply
 */

const { ensureZodCompat } = require('./zod-introspect');
const { sanitizeInput } = require('./index');
ensureZodCompat();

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
  // No schema means no validation
  if (!compiledSchema) {
    req.input = EMPTY_INPUT;
    return;
  }

  // Initialize req.input
  req.input = {
    body: undefined,
    params: undefined,
    query: undefined,
  };

  // Parse body if schema exists
  if (compiledSchema.body) {
    req.input.body = compiledSchema.body.parse(sanitizeInput(req.body));
  }

  // Parse params if schema exists
  if (compiledSchema.params) {
    req.input.params = compiledSchema.params.parse(sanitizeInput(req.params));
  }

  // Parse query if schema exists
  if (compiledSchema.query) {
    req.input.query = compiledSchema.query.parse(sanitizeInput(req.query));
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
