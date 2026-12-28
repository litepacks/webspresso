/**
 * Webspresso ORM - Migration Scaffolding
 * Generate migration code from model schema
 * @module core/orm/migrations/scaffold
 */

const { getColumnMeta, validateFkAction } = require('../schema-helpers');

/**
 * Safely serialize any string as a JavaScript single-quoted string literal
 * @param {*} str
 * @returns {string}
 */
function toJsSingleQuotedString(str) {
  return `'${String(str)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')}'`;
}

/**
 * Sanitize text interpolated into a JS block comment so it cannot terminate the comment
 * @param {*} str
 * @returns {string}
 */
function sanitizeCommentText(str) {
  return String(str)
    .replace(/\*\//g, '* /')
    .replace(/[\r\n\u2028\u2029]+/g, ' ');
}

/**
 * Build a Knex foreign key statement for a column with references metadata
 * @param {string} columnName
 * @param {import('../types').ColumnMeta} meta
 * @returns {string|null}
 */
function buildForeignKeyLine(columnName, meta) {
  if (!meta || !meta.references) return null;
  let fk =
    `table.foreign(${toJsSingleQuotedString(columnName)})` +
    `.references(${toJsSingleQuotedString(meta.referenceColumn || 'id')})` +
    `.inTable(${toJsSingleQuotedString(meta.references)})`;

  if (meta.onDelete) {
    const action = validateFkAction(meta.onDelete, 'onDelete');
    fk += `.onDelete(${toJsSingleQuotedString(action)})`;
  }
  if (meta.onUpdate) {
    const action = validateFkAction(meta.onUpdate, 'onUpdate');
    fk += `.onUpdate(${toJsSingleQuotedString(action)})`;
  }
  return `${fk};`;
}

/**
 * Build a Knex index or unique constraint statement from a normalized model index descriptor
 * @param {{ columns: string[], unique?: boolean, name?: string|null }} idx
 * @returns {string}
 */
function generateIndexLine(idx) {
  const colsList = idx.columns.map((c) => toJsSingleQuotedString(c)).join(', ');
  const method = idx.unique ? 'unique' : 'index';
  if (idx.name) {
    return `table.${method}([${colsList}], ${toJsSingleQuotedString(idx.name)});`;
  }
  return `table.${method}([${colsList}]);`;
}

/**
 * Build a Knex dropIndex or dropUnique statement for migration rollback
 * @param {{ columns: string[], unique?: boolean, name?: string|null }} idx
 * @returns {string}
 */
function generateDropIndexLine(idx) {
  const colsList = idx.columns.map((c) => toJsSingleQuotedString(c)).join(', ');
  const method = idx.unique ? 'dropUnique' : 'dropIndex';
  if (idx.name) {
    return `table.${method}([${colsList}], ${toJsSingleQuotedString(idx.name)});`;
  }
  return `table.${method}([${colsList}]);`;
}

/**
 * Generate migration code from a model definition
 * @param {import('../types').ModelDefinition} model - Model definition
 * @returns {string} Migration file content
 */
function scaffoldMigration(model) {
  const { table, columns, indexes = [] } = model;
  const tableLiteral = toJsSingleQuotedString(table);
  const safeTableComment = sanitizeCommentText(table);

  const columnLines = [];
  const indexLines = [];
  const indexLineSet = new Set();
  const foreignKeyLines = [];

  // Process each column
  for (const [columnName, meta] of columns.entries()) {
    const { line, indexLine, fkLine } = generateColumnLine(columnName, meta);
    columnLines.push(line);
    if (indexLine && !indexLineSet.has(indexLine)) {
      indexLineSet.add(indexLine);
      indexLines.push(indexLine);
    }
    if (fkLine) foreignKeyLines.push(fkLine);
  }

  // Process model-level composite / explicit indexes
  if (Array.isArray(indexes)) {
    for (const idx of indexes) {
      if (!idx || !Array.isArray(idx.columns) || idx.columns.length === 0) continue;
      const line = generateIndexLine(idx);
      if (!indexLineSet.has(line)) {
        indexLineSet.add(line);
        indexLines.push(line);
      }
    }
  }

  // Generate the migration content
  const lines = [
    '/**',
    ` * Migration: Create ${safeTableComment} table`,
    ' * Auto-generated from model schema',
    ' */',
    '',
    'exports.up = function(knex) {',
    `  return knex.schema.createTable(${tableLiteral}, (table) => {`,
  ];

  // Add column definitions
  for (const line of columnLines) {
    lines.push(`    ${line}`);
  }

  // Add indexes
  if (indexLines.length > 0) {
    lines.push('');
    lines.push('    // Indexes');
    for (const line of indexLines) {
      lines.push(`    ${line}`);
    }
  }

  // Add foreign keys
  if (foreignKeyLines.length > 0) {
    lines.push('');
    lines.push('    // Foreign keys');
    for (const line of foreignKeyLines) {
      lines.push(`    ${line}`);
    }
  }

  lines.push('  });');
  lines.push('};');
  lines.push('');
  lines.push('exports.down = function(knex) {');
  lines.push(`  return knex.schema.dropTableIfExists(${tableLiteral});`);
  lines.push('};');
  lines.push('');

  return lines.join('\n');
}

/**
 * Generate a single column line for migration
 * @param {string} columnName - Column name
 * @param {import('../types').ColumnMeta} meta - Column metadata
 * @returns {{ line: string, indexLine: string|null, fkLine: string|null }}
 */
function generateColumnLine(columnName, meta) {
  const parts = [];
  const colLiteral = toJsSingleQuotedString(columnName);
  let indexLine = null;
  const fkLine = buildForeignKeyLine(columnName, meta);

  // Determine column type and method
  switch (meta.type) {
    case 'bigint':
      if (meta.primary && meta.autoIncrement) {
        parts.push(`table.bigIncrements(${colLiteral})`);
      } else if (meta.references) {
        parts.push(`table.bigInteger(${colLiteral}).unsigned()`);
      } else {
        parts.push(`table.bigInteger(${colLiteral})`);
      }
      break;

    case 'integer':
      if (meta.primary && meta.autoIncrement) {
        parts.push(`table.increments(${colLiteral})`);
      } else {
        parts.push(`table.integer(${colLiteral})`);
      }
      break;

    case 'string': {
      const maxLength = Number.isFinite(Number(meta.maxLength)) && Number(meta.maxLength) > 0
        ? Number(meta.maxLength)
        : 255;
      parts.push(`table.string(${colLiteral}, ${maxLength})`);
      break;
    }

    case 'text':
      parts.push(`table.text(${colLiteral})`);
      break;

    case 'file': {
      const fileLen = Number.isFinite(Number(meta.maxLength)) && Number(meta.maxLength) > 0
        ? Number(meta.maxLength)
        : 2048;
      parts.push(`table.string(${colLiteral}, ${fileLen})`);
      break;
    }

    case 'float':
      parts.push(`table.float(${colLiteral})`);
      break;

    case 'decimal': {
      const precision = Number.isFinite(Number(meta.precision)) && Number(meta.precision) > 0
        ? Number(meta.precision)
        : 10;
      const scale = Number.isFinite(Number(meta.scale)) && Number(meta.scale) >= 0
        ? Number(meta.scale)
        : 2;
      parts.push(`table.decimal(${colLiteral}, ${precision}, ${scale})`);
      break;
    }

    case 'boolean':
      parts.push(`table.boolean(${colLiteral})`);
      break;

    case 'date':
      parts.push(`table.date(${colLiteral})`);
      break;

    case 'datetime':
      parts.push(`table.datetime(${colLiteral})`);
      break;

    case 'timestamp':
      parts.push(`table.timestamp(${colLiteral})`);
      break;

    case 'json':
      parts.push(`table.json(${colLiteral})`);
      break;

    case 'array':
      // Array is stored as JSON in database
      parts.push(`table.json(${colLiteral})`);
      break;

    case 'files':
      // Multiple files are stored as JSON in database
      parts.push(`table.json(${colLiteral})`);
      break;

    case 'enum': {
      const enumValues = meta.enumValues || [];
      const valuesStr = enumValues.map((v) => toJsSingleQuotedString(v)).join(', ');
      parts.push(`table.enum(${colLiteral}, [${valuesStr}])`);
      break;
    }

    case 'uuid':
      parts.push(`table.uuid(${colLiteral})`);
      break;

    case 'nanoid': {
      const nanoLen = Number.isFinite(Number(meta.maxLength)) && Number(meta.maxLength) > 0
        ? Number(meta.maxLength)
        : 21;
      parts.push(`table.string(${colLiteral}, ${nanoLen})`);
      break;
    }

    default:
      parts.push(`table.string(${colLiteral})`);
  }

  // Add constraints
  if (meta.primary && !meta.autoIncrement) {
    parts.push('.primary()');
  }

  if (meta.unique) {
    parts.push('.unique()');
  }

  if (meta.nullable) {
    parts.push('.nullable()');
  } else if (!meta.primary) {
    parts.push('.notNullable()');
  }

  if (meta.default !== undefined) {
    if (typeof meta.default === 'string') {
      parts.push(`.defaultTo(${toJsSingleQuotedString(meta.default)})`);
    } else if (meta.default === null) {
      parts.push('.defaultTo(null)');
    } else if (typeof meta.default === 'object') {
      parts.push(`.defaultTo(${toJsSingleQuotedString(JSON.stringify(meta.default))})`);
    } else {
      parts.push(`.defaultTo(${meta.default})`);
    }
  }

  // Auto timestamps get default to knex.fn.now()
  if (meta.auto === 'create' || meta.auto === 'update') {
    parts.push('.defaultTo(knex.fn.now())');
  }

  // Generate index line if needed
  if (meta.index && !meta.unique && !meta.primary) {
    indexLine = `table.index([${colLiteral}]);`;
  }

  return {
    line: parts.join('') + ';',
    indexLine,
    fkLine,
  };
}

/**
 * Generate migration code for adding/dropping/altering columns and indexes on an existing table
 * @param {string} tableName - Table name
 * @param {Map<string, import('../types').ColumnMeta>} columns - Columns to add
 * @param {string[]} [removedColumns=[]] - Column names to drop
 * @param {Object} [options={}]
 * @param {Map<string, import('../types').ColumnMeta>} [options.alteredColumns] - Existing columns to alter
 * @param {Array<{ columns: string[], unique?: boolean, name?: string|null }>} [options.addedIndexes] - Model indexes to add
 * @returns {string} Migration file content
 */
function scaffoldAlterMigration(tableName, columns, removedColumns = [], options = {}) {
  const tableLiteral = toJsSingleQuotedString(tableName);
  const safeTableComment = sanitizeCommentText(tableName);
  const alteredColumns = options.alteredColumns instanceof Map ? options.alteredColumns : new Map();
  const addedIndexes = Array.isArray(options.addedIndexes) ? options.addedIndexes : [];

  const columnLines = [];
  const indexLines = [];
  const indexLineSet = new Set();
  const foreignKeyLines = [];
  const dropLines = [];

  for (const [columnName, meta] of columns.entries()) {
    const { line, indexLine, fkLine } = generateColumnLine(columnName, meta);
    columnLines.push(line);
    if (indexLine && !indexLineSet.has(indexLine)) {
      indexLineSet.add(indexLine);
      indexLines.push(indexLine);
    }
    if (fkLine) foreignKeyLines.push(fkLine);
    dropLines.push(`table.dropColumn(${toJsSingleQuotedString(columnName)});`);
  }

  for (const [columnName, meta] of alteredColumns.entries()) {
    const { line } = generateColumnLine(columnName, meta);
    const alterLine = line.endsWith(';') ? `${line.slice(0, -1)}.alter();` : `${line}.alter();`;
    columnLines.push(alterLine);
  }

  for (const removedCol of removedColumns) {
    columnLines.push(`table.dropColumn(${toJsSingleQuotedString(removedCol)});`);
  }

  for (const idx of addedIndexes) {
    if (!idx || !Array.isArray(idx.columns) || idx.columns.length === 0) continue;
    const idxLine = generateIndexLine(idx);
    if (!indexLineSet.has(idxLine)) {
      indexLineSet.add(idxLine);
      indexLines.push(idxLine);
      dropLines.push(generateDropIndexLine(idx));
    }
  }

  const lines = [
    '/**',
    ` * Migration: Alter ${safeTableComment} table`,
    ' * Auto-generated',
    ' */',
    '',
    'exports.up = function(knex) {',
    `  return knex.schema.alterTable(${tableLiteral}, (table) => {`,
  ];

  for (const line of columnLines) {
    lines.push(`    ${line}`);
  }

  if (indexLines.length > 0) {
    lines.push('');
    for (const line of indexLines) {
      lines.push(`    ${line}`);
    }
  }

  if (foreignKeyLines.length > 0) {
    lines.push('');
    for (const line of foreignKeyLines) {
      lines.push(`    ${line}`);
    }
  }

  lines.push('  });');
  lines.push('};');
  lines.push('');
  lines.push('exports.down = function(knex) {');
  lines.push(`  return knex.schema.alterTable(${tableLiteral}, (table) => {`);

  if (alteredColumns.size > 0) {
    lines.push('    // Note: Revert altered column definitions manually if needed.');
  }

  for (const line of dropLines) {
    lines.push(`    ${line}`);
  }

  lines.push('  });');
  lines.push('};');
  lines.push('');

  return lines.join('\n');
}

/**
 * Generate migration code for a drop table
 * @param {string} tableName - Table name
 * @returns {string} Migration file content
 */
function scaffoldDropMigration(tableName) {
  const tableLiteral = toJsSingleQuotedString(tableName);
  const safeTableComment = sanitizeCommentText(tableName);
  return `/**
 * Migration: Drop ${safeTableComment} table
 */

exports.up = function(knex) {
  return knex.schema.dropTableIfExists(${tableLiteral});
};

exports.down = function(knex) {
  // Note: This down migration is empty because we don't know the original schema.
  // If you need to restore the table, please add the schema manually.
  return Promise.resolve();
};
`;
}

/**
 * Generate migration name from model
 * @param {import('../types').ModelDefinition} model - Model definition
 * @param {string} [action='create'] - Action (create, alter, drop)
 * @returns {string}
 */
function generateMigrationName(model, action = 'create') {
  return `${action}_${model.table}_table`;
}

module.exports = {
  scaffoldMigration,
  scaffoldAlterMigration,
  scaffoldDropMigration,
  generateColumnLine,
  generateIndexLine,
  generateDropIndexLine,
  generateMigrationName,
  toJsSingleQuotedString,
};
