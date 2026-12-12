/**
 * CSV / XLSX import (admin multipart upload)
 * @module plugins/data-exchange/import
 */

const multer = require('multer');
let ExcelJS = null;
function getExcelJS() {
  if (!ExcelJS) {
    try {
      ExcelJS = require('exceljs');
    } catch {
      throw new Error(
        "The 'exceljs' package is required for Excel import in dataExchangePlugin. Install it with: npm install exceljs"
      );
    }
  }
  return ExcelJS;
}
const { parse: parseCsv } = require('csv-parse/sync');
const { buildHeaderMapping, dataRowsToObjects } = require('./parse-table');

function allowedImportColumns(model) {
  const hidden = new Set(model.hidden || []);
  const cols = new Set();
  if (model.columns && typeof model.columns.keys === 'function') {
    for (const c of model.columns.keys()) {
      if (!hidden.has(c)) cols.add(c);
    }
  }
  if (model.schema && model.schema.shape) {
    for (const c of Object.keys(model.schema.shape)) {
      if (!hidden.has(c)) cols.add(c);
    }
  }
  return Array.from(cols);
}

/**
 * @param {*} raw
 * @param {import('../../core/orm/types').ColumnMeta|undefined} meta
 * @param {string} column
 */
function coerceCell(raw, meta, column) {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'number' && Number.isNaN(raw)) return undefined;

  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t === '') return undefined;
    raw = t;
  }

  if (!meta || !meta.type) {
    if (typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw)) {
      const num = Number(raw);
      if (!Number.isNaN(num)) return num;
    }
    if (raw === 'true' || raw === 'yes') return true;
    if (raw === 'false' || raw === 'no') return false;
    return raw;
  }

  switch (meta.type) {
    case 'bigint':
    case 'integer': {
      if (typeof raw === 'number') return Math.trunc(raw);
      const n = parseInt(String(raw), 10);
      if (Number.isNaN(n)) throw new Error(`Invalid integer for ${column}`);
      return n;
    }
    case 'decimal':
    case 'float': {
      if (typeof raw === 'number') return raw;
      const n = parseFloat(String(raw));
      if (Number.isNaN(n)) throw new Error(`Invalid number for ${column}`);
      return n;
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return raw;
      const s = String(raw).toLowerCase();
      if (s === 'true' || s === '1' || s === 'yes') return true;
      if (s === 'false' || s === '0' || s === 'no') return false;
      throw new Error(`Invalid boolean for ${column}`);
    }
    case 'date':
    case 'datetime':
    case 'timestamp': {
      if (raw instanceof Date) return raw;
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) throw new Error(`Invalid date for ${column}`);
      return raw;
    }
    case 'json': {
      if (typeof raw === 'object') return raw;
      try {
        return JSON.parse(String(raw));
      } catch {
        throw new Error(`Invalid JSON for ${column}`);
      }
    }
    default:
      return raw;
  }
}

function buildPayloadForRow(model, data, mode) {
  const allowed = new Set(allowedImportColumns(model));
  const payload = {};
  for (const [col, raw] of Object.entries(data)) {
    if (!allowed.has(col)) continue;
    const meta = model.columns?.get ? model.columns.get(col) : undefined;
    let v;
    try {
      v = coerceCell(raw, meta, col);
    } catch (e) {
      e.column = col;
      e.value = raw;
      throw e;
    }
    if (v === undefined) continue;
    payload[col] = v;
  }

  const pk = model.primaryKey || 'id';
  const pkMeta = model.columns?.get ? model.columns.get(pk) : undefined;
  if (mode === 'insert') {
    // In insert mode, remove auto-increment / auto-generated primary key
    // so new records are created without unique constraint collision
    if (pkMeta?.autoIncrement || pkMeta?.auto === 'create' || payload[pk] === undefined || payload[pk] === null || payload[pk] === '') {
      delete payload[pk];
    }
  }

  return payload;
}

function parseCsvToRows(buffer) {
  const text = buffer.toString('utf8');
  const records = parseCsv(text, {
    relaxColumnCount: true,
    skipEmptyLines: true,
  });
  if (records.length === 0) return [];
  return records.map((row) => row.map((c) => (c === '' ? '' : c)));
}

async function parseXlsxToRows(buffer, options = {}) {
  const maxRows = typeof options.maxRows === 'number' ? options.maxRows : 20000;
  const maxCols = typeof options.maxCols === 'number' ? options.maxCols : 512;
  const ExcelLib = getExcelJS();
  const wb = new ExcelLib.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const rows = [];
  ws.eachRow({ includeEmpty: true }, (row) => {
    if (rows.length > maxRows) return;
    let maxCol = 0;
    row.eachCell({ includeEmpty: true }, (_cell, colNumber) => {
      if (colNumber <= maxCols) {
        maxCol = Math.max(maxCol, colNumber);
      }
    });
    const arr = [];
    for (let c = 1; c <= maxCol; c++) {
      arr.push(cellValueToPlain(row.getCell(c)));
    }
    rows.push(arr);
  });
  return rows;
}

function cellValueToPlain(cell) {
  if (!cell) return '';
  const v = cell.value;
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    if (v.error) return '';
    if ('text' in v && typeof v.text === 'string') return v.text;
    if ('richText' in v && Array.isArray(v.richText)) {
      return v.richText.map((t) => (t && t.text) ? t.text : '').join('');
    }
    if ('result' in v && v.result !== undefined) {
      return cellValueToPlain({ value: v.result });
    }
    if ('hyperlink' in v) {
      return v.text || v.hyperlink || '';
    }
    if (typeof v.toString === 'function' && v.toString !== Object.prototype.toString) {
      return v.toString();
    }
    return '';
  }
  return v;
}

function createMulter(maxFileBytes) {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxFileBytes, files: 1 },
  });
}

/**
 * @param {object} opts
 * @param {import('../../core/orm/database').Database} opts.db
 * @param {number} opts.maxRows
 * @param {number} opts.maxFileBytes
 */
function createImportHandler(opts) {
  const { db, maxRows, maxFileBytes } = opts;
  const upload = createMulter(maxFileBytes).single('file');

  return async function importHandler(req, res) {
    upload(req, res, async (multerErr) => {
      try {
        if (multerErr) {
          const code = multerErr.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
          return res.status(code).json({
            error: multerErr.code === 'LIMIT_FILE_SIZE' ? 'File too large' : multerErr.message,
          });
        }

        const modelName = req.params.model;
        const { getModel } = require('../../core/orm/model');
        const model = db.getModel ? db.getModel(modelName) : getModel(modelName);
        if (!model || !model.admin?.enabled) {
          return res.status(404).json({ error: 'Model not found or not enabled' });
        }

        const modeRaw = (req.query.mode || req.body?.mode || 'insert').toLowerCase();
        const mode = modeRaw === 'upsert' ? 'upsert' : 'insert';
        let upsertKey = req.query.upsertKey || req.body?.upsertKey || model.primaryKey;
        upsertKey = String(upsertKey);

        const allowedCols = allowedImportColumns(model);
        if (!allowedCols.includes(upsertKey)) {
          return res.status(400).json({ error: `upsertKey "${upsertKey}" is not a column` });
        }
        if (model.hidden?.includes(upsertKey)) {
          return res.status(400).json({ error: `upsertKey "${upsertKey}" is not allowed` });
        }

        if (!req.file || !req.file.buffer) {
          return res.status(400).json({ error: 'Missing file field' });
        }

        const name = (req.file.originalname || '').toLowerCase();
        const isCsv = name.endsWith('.csv') || (req.file.mimetype || '').includes('csv');
        let rows;
        if (isCsv) {
          rows = parseCsvToRows(req.file.buffer);
        } else {
          try {
            rows = await parseXlsxToRows(req.file.buffer);
          } catch (e) {
            return res.status(400).json({ error: `Invalid spreadsheet: ${e.message}` });
          }
        }

        if (rows.length < 2) {
          return res.status(400).json({ error: 'File must include a header row and at least one data row' });
        }

        let columnMapping = null;
        if (req.body?.columnMapping) {
          try {
            columnMapping = typeof req.body.columnMapping === 'string'
              ? JSON.parse(req.body.columnMapping)
              : req.body.columnMapping;
          } catch {}
        } else if (req.query.columnMapping) {
          try {
            columnMapping = JSON.parse(req.query.columnMapping);
          } catch {}
        }

        const allowedKeys = allowedImportColumns(model);
        let headerMapping;

        if (columnMapping && typeof columnMapping === 'object') {
          // dataRowsToObjects() expects an array indexed by column position (like buildHeaderMapping)
          headerMapping = rows[0].map((h) => {
            const targetCol = columnMapping[String(h || '').trim()];
            return targetCol && allowedKeys.includes(targetCol) ? targetCol : null;
          });
        } else {
          headerMapping = buildHeaderMapping(rows[0], allowedKeys);
        }

        const objects = dataRowsToObjects(rows, headerMapping);
        if (objects.length > maxRows) {
          return res.status(400).json({ error: `Too many data rows (${objects.length}). Limit is ${maxRows}.` });
        }

        const isAtomic =
          req.query.atomic === 'true' ||
          req.query.atomic === '1' ||
          req.body?.atomic === 'true' ||
          req.body?.atomic === true ||
          opts?.atomic === true;

        const repo = db.getRepository(model.name);
        const summary = {
          success: true,
          created: 0,
          updated: 0,
          failed: 0,
          totalRows: objects.length,
          errors: [],
        };

        const runRowProcessing = async (targetRepo) => {
          for (const { rowNumber, data } of objects) {
            try {
              const payload = buildPayloadForRow(model, data, mode);
              if (Object.keys(payload).length === 0) {
                summary.failed++;
                const errMsg = 'No mappable columns';
                summary.errors.push({ row: rowNumber, column: null, message: errMsg });
                if (isAtomic) {
                  throw new Error(`Row ${rowNumber}: ${errMsg}`);
                }
                continue;
              }

              if (mode === 'insert') {
                await targetRepo.create(payload);
                summary.created++;
                continue;
              }

              const keyMeta = model.columns?.get ? model.columns.get(upsertKey) : undefined;
              let keyVal;
              try {
                keyVal = coerceCell(data[upsertKey], keyMeta, upsertKey);
              } catch (e) {
                summary.failed++;
                summary.errors.push({
                  row: rowNumber,
                  column: upsertKey,
                  value: data[upsertKey],
                  message: e.message || 'Bad upsert key',
                });
                if (isAtomic) throw e;
                continue;
              }

              if (keyVal === undefined || keyVal === null) {
                const insertPayload = { ...payload };
                delete insertPayload[upsertKey];
                await targetRepo.create(insertPayload);
                summary.created++;
                continue;
              }

              const existing = await targetRepo.findOne({ [upsertKey]: keyVal });
              if (existing) {
                const id = existing[model.primaryKey];
                await targetRepo.update(id, payload);
                summary.updated++;
              } else {
                await targetRepo.create({ ...payload, [upsertKey]: keyVal });
                summary.created++;
              }
            } catch (e) {
              summary.failed++;
              summary.errors.push({
                row: rowNumber,
                column: e.column || null,
                value: e.value !== undefined ? e.value : null,
                message: e.message || String(e),
              });
              if (isAtomic) {
                throw e;
              }
            }
          }
        };

        if (isAtomic && typeof db.transaction === 'function') {
          try {
            await db.transaction(async (trxContext) => {
              const trxRepo = trxContext.getRepository ? trxContext.getRepository(model.name) : repo;
              await runRowProcessing(trxRepo);
            });
          } catch (txErr) {
            return res.status(400).json({
              success: false,
              created: 0,
              updated: 0,
              failed: objects.length,
              error: `Atomic import rolled back: ${txErr.message}`,
              errors: summary.errors,
            });
          }
        } else {
          await runRowProcessing(repo);
        }

        summary.success = summary.failed === 0;
        res.json(summary);
      } catch (err) {
        console.error('[data-exchange] import:', err);
        res.status(500).json({ error: err.message || 'Import failed' });
      }
    });
  };
}

module.exports = {
  createImportHandler,
  createMulter,
  allowedImportColumns,
  parseCsvToRows,
  parseXlsxToRows,
  buildPayloadForRow,
};
