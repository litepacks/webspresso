/**
 * Admin Panel API Extensions
 * API handlers for registry-based extensions
 * @module plugins/admin-panel/core/api-extensions
 */

const os = require('os');
const https = require('https');
const { sanitizeForOutput } = require('../../../core/orm/utils');
const { buildFilteredQuery } = require('../../../core/orm/query-filters');
const { safeJsonParse } = require('../../../core/utils/json');

function getWebspressoVersion() {
  try {
    const pkg = require('../../../package.json');
    return pkg.version || '0.0.1';
  } catch {
    return '0.0.1';
  }
}

let npmVersionCache = {
  latestVersion: null,
  checkedAt: 0,
  inFlight: null,
};

function fetchLatestNpmVersion(force = false) {
  if ((process.env.NODE_ENV === 'test' || process.env.VITEST) && !force) {
    return Promise.resolve(npmVersionCache.latestVersion || getWebspressoVersion());
  }

  const now = Date.now();
  if (!force && npmVersionCache.latestVersion && (now - npmVersionCache.checkedAt < 30 * 60 * 1000)) {
    return Promise.resolve(npmVersionCache.latestVersion);
  }

  if (npmVersionCache.inFlight) {
    return npmVersionCache.inFlight;
  }

  npmVersionCache.inFlight = new Promise((resolve) => {
    const req = https.get('https://registry.npmjs.org/webspresso/latest', {
      headers: {
        'User-Agent': 'Webspresso-Admin-Version-Check',
        'Accept': 'application/json',
      },
      timeout: 3000,
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(npmVersionCache.latestVersion);
      }
      let rawData = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { rawData += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(rawData);
          if (parsed && typeof parsed.version === 'string') {
            npmVersionCache.latestVersion = parsed.version;
            npmVersionCache.checkedAt = Date.now();
            return resolve(parsed.version);
          }
        } catch {}
        npmVersionCache.checkedAt = Date.now();
        resolve(npmVersionCache.latestVersion);
      });
    });

    req.on('timeout', () => {
      req.destroy();
      npmVersionCache.checkedAt = Date.now();
      resolve(npmVersionCache.latestVersion);
    });

    req.on('error', () => {
      npmVersionCache.checkedAt = Date.now();
      resolve(npmVersionCache.latestVersion);
    });
  }).finally(() => {
    npmVersionCache.inFlight = null;
  });

  return npmVersionCache.inFlight;
}

function compareSemver(v1, v2) {
  if (!v1 || !v2) return 0;
  const p1 = String(v1).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const p2 = String(v2).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
    const n1 = p1[i] || 0;
    const n2 = p2[i] || 0;
    if (n1 > n2) return 1;
    if (n1 < n2) return -1;
  }
  return 0;
}

function formatUptime(seconds) {
  const sec = Math.floor(seconds || 0);
  const d = Math.floor(sec / (3600 * 24));
  const h = Math.floor((sec % (3600 * 24)) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const parts = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return parts.join(' ');
}

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 MB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}



/**
 * Get all record IDs matching filters (for selectAll mode)
 * @param {Object} repo - Repository instance
 * @param {Object} filters - Filter object
 * @param {string} primaryKey - Primary key column name
 * @param {Object} [options] - Options (onlyTrashed for soft delete)
 * @returns {Promise<Array>} Array of IDs
 */
async function getAllMatchingIds(repo, filters, primaryKey = 'id', options = {}) {
  const query = buildFilteredQuery(repo, filters, options);
  const records = await query.select(primaryKey).list();
  return records.map(r => r[primaryKey]);
}

const BULK_TEMPORAL_TYPES = new Set(['date', 'datetime', 'timestamp']);

/**
 * Bulk field update: coerce date / datetime / timestamp body values to Date (or null).
 * @param {object} columnMeta - ORM column metadata
 * @param {unknown} raw
 * @param {string} fieldName
 * @returns {{ value: Date|null }|{ error: string }}
 */
function coerceBulkTemporalValue(columnMeta, raw, fieldName) {
  const nullable = !!columnMeta.nullable;
  const empty =
    raw === null ||
    raw === undefined ||
    (typeof raw === 'string' && raw.trim() === '');

  if (empty) {
    if (nullable) return { value: null };
    return { error: `Field "${fieldName}" requires a value` };
  }

  if (columnMeta.type === 'date') {
    if (typeof raw !== 'string') return { error: `Invalid date value for "${fieldName}"` };
    const s = raw.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      return { error: `Date must be YYYY-MM-DD for "${fieldName}"` };
    }
    const d = new Date(`${s}T12:00:00.000Z`);
    if (Number.isNaN(d.getTime())) return { error: `Invalid date for "${fieldName}"` };
    return { value: d };
  }

  if (columnMeta.type === 'datetime' || columnMeta.type === 'timestamp') {
    if (typeof raw !== 'string') return { error: `Invalid datetime value for "${fieldName}"` };
    const s = raw.trim();
    let d;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) {
      d = new Date(s);
    } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(s)) {
      d = new Date(s);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      d = new Date(`${s}T00:00:00`);
    } else {
      d = new Date(s);
    }
    if (Number.isNaN(d.getTime())) {
      return { error: `Invalid datetime for "${fieldName}"` };
    }
    return { value: d };
  }

  return { error: `Field "${fieldName}" is not a temporal type` };
}

/**
 * Create extension API handlers
 * @param {Object} options - Options
 * @param {Object} options.registry - Admin registry instance
 * @param {Object} options.db - Database instance
 * @param {Object} options.auth - Auth instance (optional)
 * @returns {Object} API handlers
 */
function createExtensionApiHandlers(options) {
  const { registry, db, auth } = options;

  /**
   * Get admin config (pages, widgets, menu, settings)
   */
  function configHandler(req, res) {
    try {
      const config = registry.toClientConfig();
      res.json(config);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Load widget data
   */
  async function widgetDataHandler(req, res) {
    try {
      const { widgetId } = req.params;
      const widget = registry.widgets.get(widgetId);

      if (!widget) {
        return res.status(404).json({ error: 'Widget not found' });
      }

      if (widget.permission) {
        const userRole = req.session?.adminUser?.role;
        const allowed = Array.isArray(widget.permission) ? widget.permission : [widget.permission];
        if (userRole && userRole !== 'superadmin' && !allowed.includes(userRole)) {
          return res.status(403).json({ error: 'Forbidden: insufficient permission for this widget' });
        }
      }

      if (!widget.dataLoader) {
        return res.json({ data: null });
      }

      const data = await widget.dataLoader({ db, req, user: req.session?.adminUser });
      res.json({ data });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Execute model action
   */
  async function actionHandler(req, res) {
    try {
      const { actionId, model: modelName, id } = req.params;
      const action = registry.actions.get(actionId);

      if (!action) {
        return res.status(404).json({ error: 'Action not found' });
      }

      // Check if action applies to model
      if (action.models !== '*') {
        const models = Array.isArray(action.models) ? action.models : [action.models];
        if (!models.includes(modelName)) {
          return res.status(403).json({ error: 'Action not available for this model' });
        }
      }

      const { getModel } = require('../../../core/orm/model');
      const model = db.getModel ? db.getModel(modelName) : getModel(modelName);
      if (model && (model.admin === false || model.admin?.enabled === false || (model.columns && !model.admin?.enabled))) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }
      if (actionId === 'bulk-delete' && (model?.admin?.readOnly === true || model?.admin?.permissions?.delete === false)) {
        return res.status(403).json({ error: `Deleting is disabled for model "${modelName}"` });
      }
      if (actionId === 'bulk-restore' && (model?.admin?.readOnly === true || model?.admin?.permissions?.edit === false)) {
        return res.status(403).json({ error: `Editing/restoring is disabled for model "${modelName}"` });
      }

      // Get record
      const repo = db.getRepository(modelName);
      const record = await repo.findById(id);

      if (!record) {
        return res.status(404).json({ error: 'Record not found' });
      }

      // Check visibility
      if (action.visible && !action.visible(record, modelName)) {
        return res.status(403).json({ error: 'Action not available for this record' });
      }

      // Execute action
      const context = {
        db,
        req,
        user: req.session?.adminUser,
        body: req.body,
        model: modelName,
        modelName,
        name: modelName,
      };
      const modelArg = Object.assign(new String(modelName), context, {
        name: modelName,
        modelName,
        model: modelName,
        valueOf: () => modelName,
        toString: () => modelName,
        [Symbol.toPrimitive]: () => modelName,
      });
      const result = await action.handler(record, modelArg, context);

      res.json({ success: true, result });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Execute bulk action
   * Supports both specific IDs and selectAll mode with filters
   */
  async function bulkActionHandler(req, res) {
    try {
      const { actionId, model: modelName } = req.params;
      const { ids, selectAll, filters, trashed } = req.body;

      const action = registry.bulkActions.get(actionId);

      if (!action) {
        return res.status(404).json({ error: 'Bulk action not found' });
      }

      // Check if action applies to model
      if (action.models !== '*') {
        const models = Array.isArray(action.models) ? action.models : [action.models];
        if (!models.includes(modelName)) {
          return res.status(403).json({ error: 'Action not available for this model' });
        }
      }

      const { getModel } = require('../../../core/orm/model');
      const model = db.getModel ? db.getModel(modelName) : getModel(modelName);
      if (model && (model.admin === false || model.admin?.enabled === false || (model.columns && !model.admin?.enabled))) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }
      if (actionId === 'bulk-delete' && (model?.admin?.readOnly === true || model?.admin?.permissions?.delete === false)) {
        return res.status(403).json({ error: `Deleting is disabled for model "${modelName}"` });
      }
      if (actionId === 'bulk-restore' && (model?.admin?.readOnly === true || model?.admin?.permissions?.edit === false)) {
        return res.status(403).json({ error: `Editing/restoring is disabled for model "${modelName}"` });
      }
      const primaryKey = model?.primaryKey || 'id';
      const repo = db.getRepository(modelName);

      // Options for getAllMatchingIds (e.g. onlyTrashed for bulk-restore)
      const fetchOptions = (actionId === 'bulk-restore' && trashed && model?.scopes?.softDelete)
        ? { onlyTrashed: true }
        : {};

      // Determine IDs to process
      let recordIds;
      if (selectAll) {
        recordIds = await getAllMatchingIds(repo, filters, primaryKey, fetchOptions);
      } else {
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
          return res.status(400).json({ error: 'No records selected' });
        }
        recordIds = ids;
      }

      if (recordIds.length === 0) {
        return res.status(400).json({ error: 'No records match the criteria' });
      }

      // Get records (for bulk-restore with trashed, findById won't find them - pass minimal { id })
      let records;
      if (actionId === 'bulk-restore' && trashed && model?.scopes?.softDelete) {
        records = recordIds.map(id => ({ id }));
      } else {
        records = [];
        for (const id of recordIds) {
          const record = await repo.findById(id);
          if (record) records.push(record);
        }
      }

      if (records.length === 0) {
        return res.status(404).json({ error: 'No valid records found' });
      }

      // Execute action
      const context = {
        db,
        req,
        user: req.session?.adminUser,
        body: req.body,
        model: modelName,
        modelName,
        name: modelName,
      };
      const modelArg = Object.assign(new String(modelName), context, {
        name: modelName,
        modelName,
        model: modelName,
        valueOf: () => modelName,
        toString: () => modelName,
        [Symbol.toPrimitive]: () => modelName,
      });
      const result = await action.handler(records, modelArg, context);

      res.json({ success: true, result, affected: records.length });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Bulk update field values (enum, boolean, date, datetime, timestamp)
   * Supports both specific IDs and selectAll mode with filters
   */
  async function bulkUpdateFieldHandler(req, res) {
    try {
      const { model: modelName } = req.params;
      const { ids, selectAll, filters, field, value } = req.body;

      if (!field) {
        return res.status(400).json({ error: 'Field name is required' });
      }

      const { getModel } = require('../../../core/orm/model');
      const model = db.getModel ? db.getModel(modelName) : getModel(modelName);

      if (!model || !model.admin?.enabled) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      if (model.admin.readOnly || model.admin.permissions?.edit === false) {
        return res.status(403).json({ error: 'Model is read-only or edit is not permitted' });
      }

      const hiddenSet = new Set(model.hidden || []);
      if (hiddenSet.has(field)) {
        return res.status(403).json({ error: `Field "${field}" is hidden and cannot be bulk-updated` });
      }

      // Get field metadata - model.columns is Map<string, ColumnMeta>
      const columnMeta = model.columns.get(field);
      if (!columnMeta) {
        return res.status(400).json({ error: `Field "${field}" not found in model` });
      }

      const enumValues = columnMeta.enumValues || columnMeta.enum;
      const isEnum = enumValues && Array.isArray(enumValues);
      const isBoolean = columnMeta.type === 'boolean';
      const isTemporal =
        BULK_TEMPORAL_TYPES.has(columnMeta.type) &&
        columnMeta.auto !== 'create' &&
        columnMeta.auto !== 'update';

      if (!isEnum && !isBoolean && !isTemporal) {
        return res.status(400).json({
          error: `Field "${field}" is not bulk-updatable (allowed: enum, boolean, date, datetime, timestamp)`,
        });
      }

      // Validate value for enum fields
      if (isEnum && !enumValues.includes(value)) {
        return res.status(400).json({ error: `Invalid value "${value}" for enum field "${field}"` });
      }

      let updateValue = value;
      if (isBoolean) {
        updateValue = value === true || value === 'true' || value === 1 || value === '1';
      } else if (isTemporal) {
        const coerced = coerceBulkTemporalValue(columnMeta, value, field);
        if (coerced.error) {
          return res.status(400).json({ error: coerced.error });
        }
        updateValue = coerced.value;
      }

      // Get repository and determine IDs
      const repo = db.getRepository(modelName);
      let recordIds;
      
      if (selectAll) {
        // Get all matching record IDs based on filters
        const primaryKey = model.primaryKey || 'id';
        recordIds = await getAllMatchingIds(repo, filters, primaryKey);
      } else {
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
          return res.status(400).json({ error: 'No records selected' });
        }
        recordIds = ids;
      }

      if (recordIds.length === 0) {
        return res.status(400).json({ error: 'No records match the criteria' });
      }

      // Perform bulk update
      let updated = 0;

      for (const id of recordIds) {
        try {
          await repo.update(id, { [field]: updateValue });
          updated++;
        } catch (e) {
          console.error(`Failed to update record ${id}:`, e.message);
        }
      }

      res.json({
        success: true,
        result: {
          message: `${updated} of ${recordIds.length} records updated`,
          updated,
          field,
          value: updateValue,
        },
        affected: updated,
      });
    } catch (error) {
      console.error('Bulk update field error:', error);
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Get bulk-updatable fields for a model (enum, boolean, date, datetime, timestamp)
   */
  function bulkFieldsHandler(req, res) {
    try {
      const { model: modelName } = req.params;

      const { getModel } = require('../../../core/orm/model');
      const model = db.getModel ? db.getModel(modelName) : getModel(modelName);

      if (!model || !model.admin?.enabled) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      const hiddenSet = new Set(model.hidden || []);
      const bulkFields = [];

      // model.columns is a Map<string, ColumnMeta> - values are already metadata objects
      for (const [fieldName, columnMeta] of model.columns.entries()) {
        if (hiddenSet.has(fieldName)) continue;

        // Check for enum - schema uses 'enumValues' property
        const enumValues = columnMeta.enumValues || columnMeta.enum;
        const isEnum = enumValues && Array.isArray(enumValues);
        const isBoolean = columnMeta.type === 'boolean';
        const isTemporal =
          BULK_TEMPORAL_TYPES.has(columnMeta.type) &&
          columnMeta.auto !== 'create' &&
          columnMeta.auto !== 'update';

        if (isEnum) {
          bulkFields.push({
            name: fieldName,
            type: 'enum',
            label: columnMeta.label || fieldName,
            options: enumValues.map(v => ({ value: v, label: v })),
          });
        } else if (isBoolean) {
          bulkFields.push({
            name: fieldName,
            type: 'boolean',
            label: columnMeta.label || fieldName,
            options: [
              { value: true, label: 'True' },
              { value: false, label: 'False' },
            ],
          });
        } else if (isTemporal) {
          bulkFields.push({
            name: fieldName,
            type: columnMeta.type,
            label: columnMeta.label || fieldName,
            nullable: !!columnMeta.nullable,
          });
        }
      }

      res.json({ fields: bulkFields });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Dashboard stats - includes count, last updated, column count for each model
   */
  async function dashboardStatsHandler(req, res) {
    try {
      const stats = {};
      const { getAllModels } = require('../../../core/orm/model');
      
      // Get all admin-enabled models
      const allModels = db.getAllModels ? db.getAllModels() : Array.from(getAllModels().values());
      const modelList = Array.isArray(allModels) ? allModels : Array.from(allModels.values());

      for (const model of modelList) {
        if (model.admin?.enabled) {
          try {
            const repo = db.getRepository(model.name);
            const count = await repo.count();
            
            // Get column count
            const columnCount = model.columns ? model.columns.size : 0;
            
            // Get last created/updated record
            let lastCreated = null;
            let lastUpdated = null;
            
            // Try to get the most recently created record
            const createdAtCol = model.columns?.has('created_at') ? 'created_at' : 
                                 model.columns?.has('createdAt') ? 'createdAt' : null;
            const updatedAtCol = model.columns?.has('updated_at') ? 'updated_at' : 
                                 model.columns?.has('updatedAt') ? 'updatedAt' : null;
            
            if (createdAtCol) {
              try {
                const lastRecord = await repo.query()
                  .orderBy(createdAtCol, 'desc')
                  .first();
                if (lastRecord && lastRecord[createdAtCol]) {
                  lastCreated = lastRecord[createdAtCol];
                }
              } catch (e) {
                // Column might not exist or be queryable
              }
            }
            
            if (updatedAtCol) {
              try {
                const lastRecord = await repo.query()
                  .orderBy(updatedAtCol, 'desc')
                  .first();
                if (lastRecord && lastRecord[updatedAtCol]) {
                  lastUpdated = lastRecord[updatedAtCol];
                }
              } catch (e) {
                // Column might not exist or be queryable
              }
            }
            
            stats[model.name] = {
              name: model.name,
              label: model.admin.label || model.name,
              icon: model.admin.icon,
              count,
              columnCount,
              lastCreated,
              lastUpdated,
              table: model.table,
            };
          } catch (e) {
            stats[model.name] = { 
              name: model.name, 
              label: model.admin?.label || model.name,
              count: 0, 
              error: e.message 
            };
          }
        }
      }

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('onDashboardLoad', { stats, req, user: req.session?.adminUser, db });
      }

      res.json({ stats });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Get admin settings
   */
  function settingsGetHandler(req, res) {
    try {
      const settings = registry.settings || {};
      res.json({ settings });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Update admin settings
   */
  function settingsUpdateHandler(req, res) {
    try {
      const updates = req.body && typeof req.body === 'object' ? req.body : {};
      const PROTECTED_SETTINGS_KEYS = new Set([
        'uploadUrl',
        'adminPath',
        'sessionSecret',
        '__proto__',
        'constructor',
        'prototype',
      ]);

      const safeUpdates = {};
      for (const [k, v] of Object.entries(updates)) {
        if (!PROTECTED_SETTINGS_KEYS.has(k)) {
          safeUpdates[k] = v;
        }
      }

      // Merge with existing settings (configure expects flat key-value at top level)
      const currentSettings = registry.settings || {};
      const newSettings = { ...currentSettings, ...safeUpdates };
      registry.settings = newSettings;
      
      res.json({ success: true, settings: registry.settings });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Export records (CSV/JSON)
   * Supports both GET (with ids in query) and POST (with ids in body)
   * Also supports selectAll mode with filters
   */
  async function exportHandler(req, res) {
    try {
      // Support both path param and query param for model name
      const modelName = req.params.model || req.query.model;
      const format = req.query.format || 'json';
      // Support selectAll and filters from body (POST) or query (GET)
      const body = req.body || {};
      let selectAll = body.selectAll ?? req.query.selectAll;
      let filters = body.filters ?? req.query.filters;
      if (typeof selectAll === 'string') selectAll = selectAll === 'true';
      if (typeof filters === 'string') {
        filters = safeJsonParse(filters, undefined);
      }

      // Support IDs from query string (GET) or body (POST)
      let idList = null;
      if (req.body?.ids && Array.isArray(req.body.ids)) {
        idList = req.body.ids;
      } else if (req.query.ids) {
        idList = req.query.ids.split(',');
      }
      
      if (!modelName) {
        return res.status(400).json({ error: 'Model name is required' });
      }
      
      const { getModel } = require('../../../core/orm/model');
      const model = db.getModel ? db.getModel(modelName) : getModel(modelName);

      if (!model || !model.admin?.enabled) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      const repo = db.getRepository(model.name);
      let records;

      if (selectAll) {
        // Use filtered query to get all matching records
        const query = buildFilteredQuery(repo, filters);
        records = await query.list();
      } else if (idList && idList.length > 0) {
        // Fetch specific IDs
        records = [];
        for (const id of idList) {
          const record = await repo.findById(id);
          if (record) records.push(record);
        }
      } else {
        // Fetch all records
        records = await repo.findAll();
      }

      if (format === 'csv') {
        // CSV export (exclude hidden columns)
        const hiddenSet = new Set(model.hidden || []);
        const columns = Array.from(model.columns.keys()).filter((c) => !hiddenSet.has(c));
        const header = columns.join(',');
        const rows = records.map(record => {
          return columns.map(col => {
            const val = record[col];
            if (val === null || val === undefined) return '';
            let str = typeof val === 'object' ? JSON.stringify(val) : String(val);
            // Neutralize CSV formula injection (=, +, -, @, \t, \r)
            if (/^[\s\r\n]*[=+\-@\t\r]/.test(str)) {
              str = `'${str}`;
            }
            if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
              return `"${str.replace(/"/g, '""')}"`;
            }
            return str;
          }).join(',');
        });

        const csvContent = [header, ...rows].join('\n');
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${modelName}_export.csv"`);
        res.json({ data: csvContent, format: 'csv' });
      } else {
        // JSON export (exclude hidden columns)
        res.json({ data: sanitizeForOutput(records, model), model: modelName, exportedAt: new Date().toISOString() });
      }
    } catch (error) {
      console.error('Export error:', error);
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Activity log (if enabled)
   */
  async function activityLogHandler(req, res) {
    try {
      const { page = 1, perPage = 50 } = req.query;
      
      // Check if activity_logs table exists
      const hasTable = await db.knex.schema.hasTable('admin_activity_logs');
      if (!hasTable) {
        return res.json({ data: [], pagination: { page: 1, perPage, total: 0, totalPages: 0 } });
      }

      const offset = (page - 1) * perPage;
      const total = await db.knex('admin_activity_logs').count('id as count').first();
      const logs = await db.knex('admin_activity_logs')
        .orderBy('created_at', 'desc')
        .limit(perPage)
        .offset(offset);

      res.json({
        data: logs,
        pagination: {
          page: parseInt(page),
          perPage: parseInt(perPage),
          total: total?.count || 0,
          totalPages: Math.ceil((total?.count || 0) / perPage),
        },
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * System info & Webspresso version check
   */
  async function systemInfoHandler(req, res) {
    try {
      const force = req.query && req.query.force === 'true';
      const currentVersion = getWebspressoVersion();
      const latestVersion = await fetchLatestNpmVersion(force);
      const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);

      const mem = process.memoryUsage();
      const dbClient = db?.knex?.client?.config?.client || 'knex';

      res.json({
        success: true,
        webspressoVersion: currentVersion,
        latestVersion: latestVersion || currentVersion,
        hasUpdate,
        nodeVersion: process.version,
        platform: `${os.type()} ${os.release()} (${process.platform})`,
        arch: process.arch,
        environment: process.env.NODE_ENV || 'development',
        uptimeSeconds: Math.floor(process.uptime()),
        uptimeFormatted: formatUptime(process.uptime()),
        memory: {
          heapUsed: formatBytes(mem.heapUsed),
          heapTotal: formatBytes(mem.heapTotal),
          rss: formatBytes(mem.rss),
        },
        database: {
          client: String(dbClient),
        },
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  return {
    configHandler,
    widgetDataHandler,
    actionHandler,
    bulkActionHandler,
    bulkUpdateFieldHandler,
    bulkFieldsHandler,
    dashboardStatsHandler,
    exportHandler,
    activityLogHandler,
    settingsGetHandler,
    settingsUpdateHandler,
    systemInfoHandler,
  };
}

module.exports = {
  createExtensionApiHandlers,
  buildFilteredQuery,
  getAllMatchingIds,
  coerceBulkTemporalValue,
  getWebspressoVersion,
  fetchLatestNpmVersion,
  compareSemver,
  formatUptime,
  formatBytes,
};
