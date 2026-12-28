/**
 * Webspresso ORM - Utilities
 * Internal helper functions
 * @module core/orm/utils
 */

const { toCamelCase, toSnakeCase } = require('../utils/string');
const { pick, omit, ensureArray, deepClone } = require('../utils/object');
const { omitHiddenColumns, sanitizeForOutput } = require('./hidden');

const snakeToCamel = toCamelCase;
const camelToSnake = toSnakeCase;

/**
 * Format date for database
 * @param {Date} date - Date to format
 * @returns {string}
 */
function formatDateForDb(date) {
  return date.toISOString();
}

/**
 * Generate timestamp for migration filename
 * @returns {string} Format: YYYYMMDD_HHmmss
 */
function generateMigrationTimestamp() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  
  return `${year}${month}${day}_${hours}${minutes}${seconds}`;
}

module.exports = {
  pick,
  omit,
  omitHiddenColumns,
  sanitizeForOutput,
  formatDateForDb,
  generateMigrationTimestamp,
  snakeToCamel,
  camelToSnake,
  ensureArray,
  deepClone,
};

