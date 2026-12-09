/**
 * Webspresso ORM - Semantic Database Errors & Driver Normalization
 * @module core/orm/errors
 */

const { WebspressoError } = require('../errors/base');
const { ConflictError, BadRequestError } = require('../errors/http');

class OrmError extends WebspressoError {
  constructor(message, details = {}) {
    super(message, {
      code: details.code || 'ORM_ERROR',
      ...details,
    });
    this.name = 'OrmError';
    this.model = details.model || null;
  }
}

class UniqueConstraintError extends ConflictError {
  constructor(message = 'Unique constraint violation', details = {}) {
    super(message, {
      code: 'UNIQUE_CONSTRAINT_ERROR',
      ...details,
    });
    this.name = 'UniqueConstraintError';
    this.model = details.model || null;
    this.column = details.column || null;
    this.constraint = details.constraint || null;
  }
}

class ForeignKeyError extends BadRequestError {
  constructor(message = 'Foreign key constraint violation', details = {}) {
    super(message, {
      code: 'FOREIGN_KEY_ERROR',
      ...details,
    });
    this.name = 'ForeignKeyError';
    this.model = details.model || null;
    this.column = details.column || null;
    this.constraint = details.constraint || null;
  }
}

class NotNullError extends BadRequestError {
  constructor(message = 'NOT NULL constraint violation', details = {}) {
    super(message, {
      code: 'NOT_NULL_ERROR',
      ...details,
    });
    this.name = 'NotNullError';
    this.model = details.model || null;
    this.column = details.column || null;
  }
}

class OptimisticLockError extends ConflictError {
  constructor(message = 'Record was modified by another transaction', details = {}) {
    super(message, {
      code: 'OPTIMISTIC_LOCK_ERROR',
      ...details,
    });
    this.name = 'OptimisticLockError';
    this.model = details.model || null;
    this.recordId = details.recordId ?? null;
    this.expectedVersion = details.expectedVersion ?? null;
  }
}

/**
 * Extract column name from SQLite / Postgres / MySQL constraint error messages.
 * @param {Error} err
 * @returns {string|null}
 */
function extractConstraintColumn(err) {
  if (err && typeof err.column === 'string' && err.column) return err.column;
  const msg = String((err && err.message) || '');
  // SQLite: "UNIQUE constraint failed: users.email" or "NOT NULL constraint failed: users.name"
  const sqliteMatch = msg.match(/constraint failed:\s*(?:[a-zA-Z0-9_]+\.)?([a-zA-Z0-9_]+)/i);
  if (sqliteMatch) return sqliteMatch[1];
  // Postgres detail: "Key (email)=(a@b.com) already exists."
  const pgDetail = String((err && err.detail) || '');
  const lowerPgDetail = pgDetail.toLowerCase();
  let searchPos = 0;
  while (searchPos < lowerPgDetail.length) {
    const keyStart = lowerPgDetail.indexOf('key (', searchPos);
    if (keyStart === -1) break;
    const colStart = keyStart + 5;
    const closeParen = pgDetail.indexOf(')', colStart);
    if (closeParen === -1) break;
    if (closeParen > colStart && pgDetail.charCodeAt(closeParen + 1) === 61 /* '=' */) {
      return pgDetail.slice(colStart, closeParen);
    }
    searchPos = closeParen + 1;
  }
  return null;
}

/**
 * Normalize driver-specific database constraint errors into semantic ORM errors.
 * Non-constraint errors are returned unchanged.
 *
 * @param {Error} err
 * @param {string} [modelName]
 * @returns {Error}
 */
function normalizeDbError(err, modelName = null) {
  if (!err || err instanceof WebspressoError) return err;

  const code = err.code ? String(err.code) : '';
  const errno = err.errno;
  const msg = String(err.message || '');
  const column = extractConstraintColumn(err);
  const constraint = err.constraint || null;

  // 1. Unique constraint violation
  if (
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
    code === 'ER_DUP_ENTRY' ||
    errno === 1062 ||
    (code === 'SQLITE_CONSTRAINT' && /UNIQUE constraint/i.test(msg)) ||
    /UNIQUE constraint failed|duplicate key value violates unique constraint|Duplicate entry/i.test(msg)
  ) {
    return new UniqueConstraintError(
      column
        ? `${modelName ? `${modelName}.` : ''}${column} already exists`
        : 'Unique constraint violation',
      { model: modelName, column, constraint, cause: err }
    );
  }

  // 2. Foreign key constraint violation
  if (
    code === '23503' ||
    code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ||
    code === 'ER_NO_REFERENCED_ROW' ||
    code === 'ER_NO_REFERENCED_ROW_2' ||
    code === 'ER_ROW_IS_REFERENCED' ||
    code === 'ER_ROW_IS_REFERENCED_2' ||
    errno === 1451 ||
    errno === 1452 ||
    (code === 'SQLITE_CONSTRAINT' && /FOREIGN KEY constraint/i.test(msg)) ||
    /FOREIGN KEY constraint failed|violates foreign key constraint/i.test(msg)
  ) {
    return new ForeignKeyError(
      column
        ? `Invalid foreign key reference for ${modelName ? `${modelName}.` : ''}${column}`
        : 'Foreign key constraint violation',
      { model: modelName, column, constraint, cause: err }
    );
  }

  // 3. NOT NULL constraint violation
  if (
    code === '23502' ||
    code === 'SQLITE_CONSTRAINT_NOTNULL' ||
    code === 'ER_BAD_NULL_ERROR' ||
    errno === 1048 ||
    (code === 'SQLITE_CONSTRAINT' && /NOT NULL constraint/i.test(msg)) ||
    /NOT NULL constraint failed|violates not-null constraint|cannot be null/i.test(msg)
  ) {
    return new NotNullError(
      column
        ? `${modelName ? `${modelName}.` : ''}${column} cannot be null`
        : 'NOT NULL constraint violation',
      { model: modelName, column, cause: err }
    );
  }

  return err;
}

module.exports = {
  OrmError,
  UniqueConstraintError,
  ForeignKeyError,
  NotNullError,
  OptimisticLockError,
  normalizeDbError,
};
