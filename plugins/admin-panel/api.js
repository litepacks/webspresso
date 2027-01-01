/**
 * Admin Panel API Routes
 * CRUD endpoints for admin panel
 * @module plugins/admin-panel/api
 */

const { getAllModels, getModel } = require('../../core/orm/model');
const { sanitizeForOutput } = require('../../core/orm/utils');
const { isRichTextEmpty } = require('./lib/is-rich-text-empty');
const { sanitizeRichHtml } = require('./lib/sanitize-rich-html');
const { LoginRateLimiter } = require('./lib/login-rate-limiter');
const { createAuthHandlers } = require('./handlers/auth');
const { createInlineAndRelationHandlers, normalizeRelationManagers } = require('./handlers/inlines-and-relations');
const { createBulkAndActionHandlers, normalizeActionModal } = require('./handlers/bulk-and-actions');

/**
 * Create API route handlers
 * @param {Object} options - Options
 * @param {string} options.path - Admin panel path
 * @param {Object} options.db - Database instance
 * @param {Object} options.AdminUser - AdminUser model
 * @param {Function} options.hashPassword - Bcrypt hash function
 * @param {Function} options.comparePassword - Bcrypt compare function
 * @param {boolean} [options.richTextSanitize=true] - Sanitize rich-text HTML before create/update
 * @param {boolean|Object} [options.loginRateLimit] - Login rate limiting options
 * @returns {Object} Route handlers
 */
function createApiHandlers(options) {
  const {
    path,
    db,
    registry,
    AdminUser,
    hashPassword,
    comparePassword,
    richTextSanitize = true,
    loginRateLimit,
  } = options;
  const adminPath = path || '/_admin';
  const apiPath = `${adminPath}/api`;
  const rateLimiter = options.rateLimiter || new LoginRateLimiter(loginRateLimit);

  /** Strip XSS vectors from rich-text columns present on body; nullable columns normalize empty → null */
  function mutateRichTextFieldsInBody(body, model) {
    if (!richTextSanitize || !model.admin?.customFields) return;
    for (const [colName, colMeta] of model.columns) {
      if (model.admin.customFields[colName]?.type !== 'rich-text') continue;
      if (!(colName in body)) continue;
      const raw = body[colName];
      if (raw === null || raw === undefined) continue;
      if (typeof raw !== 'string') continue;
      body[colName] = sanitizeRichHtml(raw);
      if (colMeta.nullable && isRichTextEmpty(body[colName])) {
        body[colName] = null;
      }
    }
  }

  // Helper to get model from db instance or global registry
  function getModelFromDb(modelName) {
    if (db && typeof db.getModel === 'function') {
      try {
        return db.getModel(modelName);
      } catch {
        // Fall through to global registry
      }
    }
    return getModel(modelName);
  }

  // Helper to check if model has column (supports zdb and zod shapes)
  function hasColumn(model, colName) {
    if (!model || !colName) return false;
    if (model.columns && typeof model.columns.has === 'function' && model.columns.has(colName)) return true;
    if (model.schema?.shape && colName in model.schema.shape) return true;
    return false;
  }

  // Get AdminUser repository
  let AdminUserRepo = null;
  if (db && AdminUser) {
    AdminUserRepo = db.getRepository(AdminUser.name);
  }

  const {
    checkHandler,
    setupHandler,
    loginHandler,
    logoutHandler,
    meHandler,
    updateProfileHandler,
  } = createAuthHandlers({
    AdminUserRepo,
    hashPassword,
    comparePassword,
    rateLimiter,
    getModelFromDb,
  });

  /**
   * Get all models (admin enabled)
   */
  function modelsHandler(req, res) {
    try {
      // Use db.getAllModels() if available (local registry), fallback to global registry
      const allModels = db && typeof db.getAllModels === 'function' 
        ? db.getAllModels() 
        : Array.from(getAllModels().values());
      
      const adminModels = [];

      // Handle both Map entries and array of models
      const modelList = Array.isArray(allModels) ? allModels : Array.from(allModels.values());

      for (const model of modelList) {
        if (model.admin && model.admin.enabled === true) {
          adminModels.push({
            name: model.name,
            table: model.table,
            label: model.admin.label || model.name,
            icon: model.admin.icon || null,
            primaryKey: model.primaryKey,
            columns: Array.from(model.columns.keys()),
            relations: Object.keys(model.relations),
            group: model.admin.group || null,
            readOnly: model.admin.readOnly === true,
            permissions: model.admin.permissions || null,
            displayField: model.admin.displayField || null,
            defaultSort: model.admin.defaultSort || null,
            inlines: model.admin.inlines || null,
        relationManagers: normalizeRelationManagers(model),
            listEditable: model.admin.listEditable || null,
            dateHierarchy: model.admin.dateHierarchy || null,
            listFilter: model.admin.listFilter || null,
          });
        }
      }

      res.json({ models: adminModels });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

/**
 * Helper to determine if a column is sortable based on model and column configs
 */
function isColumnSortable(name, meta, model) {
  if (!meta) return false;
  if (model.admin && model.admin.sortable === false) return false;
  if (model.admin && Array.isArray(model.admin.sortableColumns)) {
    return model.admin.sortableColumns.includes(name);
  }
  if (model.admin?.columns?.[name]?.sortable !== undefined) {
    return Boolean(model.admin.columns[name].sortable);
  }
  if (meta.sortable !== undefined) {
    return Boolean(meta.sortable);
  }
  if (meta.ui?.sortable !== undefined) {
    return Boolean(meta.ui.sortable);
  }
  const nonSortableTypes = ['json', 'array', 'file'];
  return !nonSortableTypes.includes(meta.type);
}

  /**
   * Get model metadata
   */
  function modelHandler(req, res) {
    try {
      const { model: modelName } = req.params;
      const model = getModelFromDb(modelName);

      if (!model) {
        return res.status(404).json({ error: 'Model not found' });
      }

      if (!model.admin || model.admin.enabled !== true) {
        return res.status(403).json({ error: 'Model not enabled in admin panel' });
      }

      // Build column metadata (hidden columns excluded from list/forms for security)
      const hiddenSet = new Set(model.hidden || []);
      const columns = [];
      for (const [name, meta] of model.columns) {
        const isHidden = hiddenSet.has(name);
        const colAdminConfig = model.admin.columns?.[name] || null;
        columns.push({
          name,
          type: meta.type,
          nullable: meta.nullable || false,
          default: meta.default,
          maxLength: meta.maxLength,
          enumValues: meta.enumValues,
          references: meta.references,
          primary: meta.primary || false,
          auto: meta.auto || null, // 'create' | 'update' for timestamps
          autoIncrement: meta.autoIncrement || false,
          customField: model.admin.customFields?.[name] || null,
          validations: meta.validations || null,
          ui: meta.ui ? { ...meta.ui, hidden: isHidden || meta.ui.hidden } : (isHidden ? { hidden: true } : null),
          hidden: isHidden, // Excluded from list display and API responses
          sortable: isColumnSortable(name, meta, model),
          badge: colAdminConfig?.badge || meta.badge || model.admin.customFields?.[name]?.badge || null,
        });
      }

      res.json({
        name: model.name,
        table: model.table,
        label: model.admin.label || model.name,
        icon: model.admin.icon || null,
        primaryKey: model.primaryKey,
        columns,
        relations: Object.keys(model.relations),
        queries: Object.keys(model.admin.queries || {}),
        softDelete: !!model.scopes?.softDelete,
        listColumns: model.admin.listColumns || null,
        searchFields: model.admin.searchFields || null,
        displayField: model.admin.displayField || null,
        readOnly: model.admin.readOnly === true,
        permissions: model.admin.permissions || null,
        defaultSort: model.admin.defaultSort || null,
        group: model.admin.group || null,
        columnsConfig: model.admin.columns || null,
        relationsConfig: model.admin.relations || null,
        inlines: model.admin.inlines || null,
        listEditable: model.admin.listEditable || null,
        dateHierarchy: model.admin.dateHierarchy || null,
        listFilter: model.admin.listFilter || null,
        actions: [
          ...(registry && typeof registry.getActionsForModel === 'function' ? registry.getActionsForModel(model.name) : []),
          ...(Array.isArray(model.admin.actions) ? model.admin.actions : []),
        ].reduce((acc, a) => {
          if (!acc.some(x => x.id === a.id)) {
            acc.push({
              id: a.id,
              label: a.label,
              icon: a.icon || null,
              color: a.color || 'gray',
              confirm: a.confirm === true,
              confirmMessage: a.confirmMessage || null,
              showWhen: typeof a.showWhen === 'object' && a.showWhen !== null ? a.showWhen : null,
              modal: normalizeActionModal(a.modal),
            });
          }
          return acc;
        }, []),
        bulkActions: [
          ...(registry && typeof registry.getBulkActionsForModel === 'function' ? registry.getBulkActionsForModel(model.name) : []),
          ...(Array.isArray(model.admin.bulkActions) ? model.admin.bulkActions : []),
        ].reduce((acc, a) => {
          if (!acc.some(x => x.id === a.id)) {
            acc.push({
              id: a.id,
              label: a.label,
              icon: a.icon || null,
              color: a.color || 'gray',
              confirm: a.confirm !== false,
              confirmMessage: a.confirmMessage || null,
              modal: normalizeActionModal(a.modal),
            });
          }
          return acc;
        }, []),
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Get records (paginated)
   */
  async function recordsListHandler(req, res) {
    try {
      const { model: modelName } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      const repo = db.getRepository(model.name);
      const page = parseInt(req.query.page) || 1;
      const perPage = parseInt(req.query.perPage) || 15;
      const offset = (page - 1) * perPage;

      // Build query (with soft delete scope if applicable)
      let query = repo.query();
      let countQuery = repo.query();
      if (model.scopes?.softDelete) {
        const trashed = req.query.trashed;
        if (trashed === 'only') {
          query = query.onlyTrashed();
          countQuery = countQuery.onlyTrashed();
        } else if (trashed === 'include') {
          query = query.withTrashed();
          countQuery = countQuery.withTrashed();
        }
      }

      // Date hierarchy filter (Django date_hierarchy-inspired)
      const dateHierarchyCol = req.query.date_field || model.admin?.dateHierarchy;
      if (dateHierarchyCol && hasColumn(model, dateHierarchyCol)) {
        const { year, month, day, date_from, date_to } = req.query;
        if (year) {
          const yr = String(year);
          if (month) {
            const mo = String(month).padStart(2, '0');
            if (day) {
              const da = String(day).padStart(2, '0');
              query = query.where(dateHierarchyCol, 'like', `${yr}-${mo}-${da}%`);
              countQuery = countQuery.where(dateHierarchyCol, 'like', `${yr}-${mo}-${da}%`);
            } else {
              query = query.where(dateHierarchyCol, 'like', `${yr}-${mo}%`);
              countQuery = countQuery.where(dateHierarchyCol, 'like', `${yr}-${mo}%`);
            }
          } else {
            query = query.where(dateHierarchyCol, 'like', `${yr}%`);
            countQuery = countQuery.where(dateHierarchyCol, 'like', `${yr}%`);
          }
        }
        if (date_from) {
          query = query.where(dateHierarchyCol, '>=', date_from);
          countQuery = countQuery.where(dateHierarchyCol, '>=', date_from);
        }
        if (date_to) {
          query = query.where(dateHierarchyCol, '<=', date_to);
          countQuery = countQuery.where(dateHierarchyCol, '<=', date_to);
        }
      }

      // Parse filter parameters from query string
      // Express's qs library automatically parses filter[column][prop] into nested objects
      // So req.query.filter is already { column: { op: '...', value: '...' } }
      const filterParams = req.query.filter || {};

      // Apply filters
      for (const [colName, filter] of Object.entries(filterParams)) {
        if (!model.columns.has(colName) || !filter || typeof filter !== 'object') {
          continue;
        }
        const colMeta = model.columns.get(colName);
        const colType = colMeta?.type || 'string';
        const op = filter.op || (colType === 'boolean' ? 'eq' : 'contains');
        const value = filter.value;
        const from = filter.from;
        const to = filter.to;

        if (op === 'is_null') {
          query = query.whereNull(colName);
          countQuery = countQuery.whereNull(colName);
          continue;
        }
        if (op === 'is_not_null') {
          query = query.whereNotNull(colName);
          countQuery = countQuery.whereNotNull(colName);
          continue;
        }

        // Handle boolean values - convert string 'true'/'false' to actual boolean
        if (colType === 'boolean' && value !== undefined && value !== null && value !== '') {
          const boolValue = value === 'true' || value === true ? 1 : 0;
          query = query.where(colName, '=', boolValue);
          countQuery = countQuery.where(colName, '=', boolValue);
          continue;
        }

        if (op === 'between' && (from || to)) {
          if (from && to) {
            query = query.whereBetween(colName, [from, to]);
            countQuery = countQuery.whereBetween(colName, [from, to]);
          } else if (from) {
            query = query.where(colName, '>=', from);
            countQuery = countQuery.where(colName, '>=', from);
          } else if (to) {
            query = query.where(colName, '<=', to);
            countQuery = countQuery.where(colName, '<=', to);
          }
        } else if (op === 'in' && Array.isArray(value) && value.length > 0) {
          query = query.whereIn(colName, value);
          countQuery = countQuery.whereIn(colName, value);
        } else if (value !== undefined && value !== null && value !== '') {
          switch (op) {
            case 'contains':
              // Apply LIKE for string/text/file types, or if type is unknown
              if (colType === 'string' || colType === 'text' || colType === 'file' || !colMeta) {
                query = query.where(colName, 'like', `%${value}%`);
                countQuery = countQuery.where(colName, 'like', `%${value}%`);
              }
              break;
            case 'equals':
              query = query.where(colName, '=', value);
              countQuery = countQuery.where(colName, '=', value);
              break;
            case 'starts_with':
              if (colType === 'string' || colType === 'text' || colType === 'file' || !colMeta) {
                query = query.where(colName, 'like', `${value}%`);
                countQuery = countQuery.where(colName, 'like', `${value}%`);
              }
              break;
            case 'ends_with':
              if (colType === 'string' || colType === 'text' || colType === 'file' || !colMeta) {
                query = query.where(colName, 'like', `%${value}`);
                countQuery = countQuery.where(colName, 'like', `%${value}`);
              }
              break;
            case 'gt':
              query = query.where(colName, '>', value);
              countQuery = countQuery.where(colName, '>', value);
              break;
            case 'gte':
              query = query.where(colName, '>=', value);
              countQuery = countQuery.where(colName, '>=', value);
              break;
            case 'lt':
              query = query.where(colName, '<', value);
              countQuery = countQuery.where(colName, '<', value);
              break;
            case 'lte':
              query = query.where(colName, '<=', value);
              countQuery = countQuery.where(colName, '<=', value);
              break;
            case 'eq':
            default:
              query = query.where(colName, '=', value);
              countQuery = countQuery.where(colName, '=', value);
              break;
          }
        }
      }

      // Search support (respects model.admin.searchFields if configured, falls back to string columns)
      if (req.query.search) {
        const searchTerm = `%${req.query.search}%`;
        let stringColumns;
        if (Array.isArray(model.admin.searchFields) && model.admin.searchFields.length > 0) {
          stringColumns = model.admin.searchFields.filter((colName) => model.columns.has(colName));
        } else {
          stringColumns = Array.from(model.columns.entries())
            .filter(([_, meta]) => meta.type === 'string' || meta.type === 'text' || meta.type === 'file')
            .map(([name]) => name);
        }

        if (stringColumns.length > 0) {
          query = query.where(function() {
            for (let i = 0; i < stringColumns.length; i++) {
              if (i === 0) {
                this.where(stringColumns[i], 'like', searchTerm);
              } else {
                this.orWhere(stringColumns[i], 'like', searchTerm);
              }
            }
          });
          countQuery = countQuery.where(function() {
            for (let i = 0; i < stringColumns.length; i++) {
              if (i === 0) {
                this.where(stringColumns[i], 'like', searchTerm);
              } else {
                this.orWhere(stringColumns[i], 'like', searchTerm);
              }
            }
          });
        }
      }

      // Get total count with filters applied
      const total = await countQuery.count();

      // Apply pagination
      query = query.offset(offset).limit(perPage);

      // Apply sorting
      const primaryKey = model.primaryKey || 'id';
      const sortParam = req.query.sort;
      const orderParam = (req.query.order || req.query.direction || '').toLowerCase();

      if (sortParam && model.columns.has(sortParam)) {
        const sortOrder = orderParam === 'asc' ? 'asc' : 'desc';
        const colMeta = model.columns.get(sortParam);
        if (isColumnSortable(sortParam, colMeta, model)) {
          query = query.orderBy(sortParam, sortOrder);
        } else {
          query = query.orderBy(primaryKey, 'desc');
        }
      } else if (model.admin.defaultSort && model.admin.defaultSort.column && model.columns.has(model.admin.defaultSort.column)) {
        const defCol = model.admin.defaultSort.column;
        const defOrder = (model.admin.defaultSort.order || model.admin.defaultSort.direction || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
        query = query.orderBy(defCol, defOrder);
      } else {
        query = query.orderBy(primaryKey, 'desc');
      }

      // Get records
      const records = await query.list();

      res.json({
        data: sanitizeForOutput(records, model),
        pagination: {
          page,
          perPage,
          total,
          totalPages: Math.ceil(total / perPage),
        },
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Get single record
   */
  async function recordHandler(req, res) {
    try {
      const { model: modelName, id } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      const repo = db.getRepository(model.name);
      const record = await repo.findById(id);

      if (!record) {
        return res.status(404).json({ error: 'Record not found' });
      }

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('onRecordView', { model: model.name, id, record, req, user: req.session?.adminUser, db });
      }

      const sanitized = sanitizeForOutput(record, model);

      // Auto-load inlines (Django Inlines-inspired)
      if (model.admin?.inlines && Array.isArray(model.admin.inlines)) {
        const inlinesData = {};
        for (const inlineDef of model.admin.inlines) {
          const targetModel = getModelFromDb(inlineDef.model);
          if (targetModel) {
            const targetRepo = db.getRepository(targetModel.name);
            const fk = inlineDef.foreignKey || `${model.name.toLowerCase()}_id`;
            const rows = await targetRepo.query().where(fk, id).find();
            inlinesData[inlineDef.model] = sanitizeForOutput(rows, targetModel);
          }
        }
        sanitized._inlines = inlinesData;
      }

      res.json({ data: sanitized });
    } catch (error) {
      const statusCode = error.statusCode || error.status || 500;
      res.status(statusCode).json({ error: error.message });
    }
  }

  /**
   * Sync inline child records for a parent record (Django Inlines-inspired)
   */
  async function syncInlines(parentRecord, inlinesPayload, model) {
    if (!model.admin?.inlines || !inlinesPayload || typeof inlinesPayload !== 'object') {
      return;
    }
    for (const inlineDef of model.admin.inlines) {
      const inlineModelName = inlineDef.model;
      const items = inlinesPayload[inlineModelName];
      if (!Array.isArray(items)) continue;

      const targetModel = getModelFromDb(inlineModelName);
      if (!targetModel) continue;

      const targetRepo = db.getRepository(targetModel.name);
      const fk = inlineDef.foreignKey || `${model.name.toLowerCase()}_id`;
      const parentId = parentRecord[model.primaryKey || 'id'];

      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const itemId = item[targetModel.primaryKey || 'id'];
        const hiddenTargetCols = new Set(targetModel.hidden || []);

        if (item._delete === true || item._destroy === true) {
          if (itemId) {
            const existing = await targetRepo.findById(itemId);
            if (!existing || String(existing[fk]) !== String(parentId)) continue;
            await targetRepo.delete(itemId);
          }
        } else if (itemId) {
          const existing = await targetRepo.findById(itemId);
          if (!existing || String(existing[fk]) !== String(parentId)) continue;
          const cleanItem = { ...item };
          delete cleanItem._delete;
          delete cleanItem._destroy;
          delete cleanItem[fk];
          for (const h of hiddenTargetCols) delete cleanItem[h];
          await targetRepo.update(itemId, cleanItem);
        } else {
          const cleanItem = { ...item, [fk]: parentId };
          delete cleanItem._delete;
          delete cleanItem._destroy;
          for (const h of hiddenTargetCols) delete cleanItem[h];
          await targetRepo.create(cleanItem);
        }
      }
    }
  }

  /** Extract structured field errors from Zod, ORM or database validation exceptions */
  function extractValidationErrors(error) {
    if (!error) return null;
    const fields = {};
    if (error.errors && typeof error.errors === 'object') {
      if (Array.isArray(error.errors)) {
        for (const item of error.errors) {
          if (item.path && item.message) {
            const key = Array.isArray(item.path) ? item.path.join('.') : String(item.path);
            fields[key] = item.message;
          }
        }
      } else {
        Object.assign(fields, error.errors);
      }
    } else if (error.issues && Array.isArray(error.issues)) {
      for (const issue of error.issues) {
        const key = issue.path && issue.path.length > 0 ? issue.path.join('.') : 'root';
        fields[key] = issue.message;
      }
    } else if (error.fields && typeof error.fields === 'object') {
      Object.assign(fields, error.fields);
    }
    return Object.keys(fields).length > 0 ? fields : null;
  }

  /**
   * Strip mass-assignment protected fields (model.hidden, tenant_id, deleted_at, PK, proto keys)
   * from Admin CRUD create/update payloads.
   */
  function sanitizeAdminWritePayload(body, model) {
    const forbidden = new Set(['__proto__', 'constructor', 'prototype', '_inlines', 'inlines', 'tenant_id', 'deleted_at']);
    const pk = model?.primaryKey || 'id';
    forbidden.add(pk);
    if (model?.tenantField) forbidden.add(model.tenantField);
    if (model?.softDeletes?.column) forbidden.add(model.softDeletes.column);
    if (Array.isArray(model?.hidden)) {
      for (const h of model.hidden) forbidden.add(h);
    } else if (model?.hidden instanceof Set) {
      for (const h of model.hidden) forbidden.add(h);
    }
    const clean = {};
    if (!body || typeof body !== 'object') return clean;
    for (const key of Object.keys(body)) {
      if (forbidden.has(key)) continue;
      clean[key] = body[key];
    }
    return clean;
  }

  /**
   * Create record
   */
  async function createRecordHandler(req, res) {
    try {
      const { model: modelName } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      if (model.admin.readOnly === true) {
        return res.status(403).json({ error: `Model "${model.name}" is read-only` });
      }
      if (model.admin.permissions?.create === false) {
        return res.status(403).json({ error: `Creation is disabled for model "${model.name}"` });
      }

      mutateRichTextFieldsInBody(req.body, model);

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('beforeCreate', { model: model.name, data: req.body, req, user: req.session?.adminUser, db });
      }

      // Validate rich-text fields
      for (const [colName, colMeta] of model.columns) {
        if (model.admin.customFields?.[colName]?.type === 'rich-text' && !colMeta.nullable) {
          const value = req.body[colName];
          if (isRichTextEmpty(value)) {
            return res.status(400).json({ 
              error: `Field "${colName}" is required`,
              fields: { [colName]: `Field "${colName}" is required` },
            });
          }
        }
      }

      const payload = sanitizeAdminWritePayload(req.body, model);
      const inlinesData = req.body?._inlines || req.body?.inlines;

      const repo = db.getRepository(model.name);
      const record = await repo.create(payload);

      if (inlinesData) {
        await syncInlines(record, inlinesData, model);
      }

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('afterCreate', { model: model.name, record, data: req.body, req, user: req.session?.adminUser, db });
      }

      res.status(201).json({ data: sanitizeForOutput(record, model) });
    } catch (error) {
      const fields = extractValidationErrors(error);
      const statusCode = error.statusCode || error.status || (error.name === 'ForbiddenError' ? 403 : error.name === 'NotFoundError' ? 404 : 400);
      res.status(statusCode).json({ error: error.message, ...(fields ? { fields } : {}) });
    }
  }

  /**
   * Update record
   */
  async function updateRecordHandler(req, res) {
    try {
      const { model: modelName, id } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      if (model.admin.readOnly === true) {
        return res.status(403).json({ error: `Model "${model.name}" is read-only` });
      }
      if (model.admin.permissions?.edit === false) {
        return res.status(403).json({ error: `Editing is disabled for model "${model.name}"` });
      }

      mutateRichTextFieldsInBody(req.body, model);

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('beforeUpdate', { model: model.name, id, data: req.body, req, user: req.session?.adminUser, db });
      }

      // Validate rich-text fields (only if field is being updated)
      for (const [colName, colMeta] of model.columns) {
        if (colName in req.body && model.admin.customFields?.[colName]?.type === 'rich-text' && !colMeta.nullable) {
          const value = req.body[colName];
          if (isRichTextEmpty(value)) {
            return res.status(400).json({ 
              error: `Field "${colName}" is required`,
              fields: { [colName]: `Field "${colName}" is required` },
            });
          }
        }
      }

      const payload = sanitizeAdminWritePayload(req.body, model);
      const inlinesData = req.body?._inlines || req.body?.inlines;

      const repo = db.getRepository(model.name);
      const record = await repo.update(id, payload);

      if (!record) {
        return res.status(404).json({ error: 'Record not found' });
      }

      if (inlinesData) {
        await syncInlines(record, inlinesData, model);
      }

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('afterUpdate', { model: model.name, id, record, data: req.body, req, user: req.session?.adminUser, db });
      }

      res.json({ data: sanitizeForOutput(record, model) });
    } catch (error) {
      const fields = extractValidationErrors(error);
      const statusCode = error.statusCode || error.status || (error.name === 'ForbiddenError' ? 403 : error.name === 'NotFoundError' ? 404 : 400);
      res.status(statusCode).json({ error: error.message, ...(fields ? { fields } : {}) });
    }
  }

  /**
   * Delete record (soft delete if model has softDelete scope)
   */
  async function deleteRecordHandler(req, res) {
    try {
      const { model: modelName, id } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      if (model.admin.readOnly === true) {
        return res.status(403).json({ error: `Model "${model.name}" is read-only` });
      }
      if (model.admin.permissions?.delete === false) {
        return res.status(403).json({ error: `Deletion is disabled for model "${model.name}"` });
      }

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('beforeDelete', { model: model.name, id, req, user: req.session?.adminUser, db });
      }

      const repo = db.getRepository(model.name);
      const deleted = await repo.delete(id);

      if (!deleted) {
        return res.status(404).json({ error: 'Record not found' });
      }

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('afterDelete', { model: model.name, id, req, user: req.session?.adminUser, db });
      }

      res.json({ success: true });
    } catch (error) {
      const statusCode = error.statusCode || error.status || (error.name === 'ForbiddenError' ? 403 : 500);
      res.status(statusCode).json({ error: error.message });
    }
  }

  /**
   * Restore soft-deleted record
   */
  async function restoreRecordHandler(req, res) {
    try {
      const { model: modelName, id } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }
      if (model.admin.readOnly === true || model.admin.permissions?.edit === false) {
        return res.status(403).json({ error: `Restoring is disabled for model "${model.name}"` });
      }

      if (!model.scopes?.softDelete) {
        return res.status(400).json({ error: 'Model does not support soft delete' });
      }

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('beforeRestore', { model: model.name, id, req, user: req.session?.adminUser, db });
      }

      const repo = db.getRepository(model.name);
      const record = await repo.restore(id);

      if (!record) {
        return res.status(404).json({ error: 'Record not found in trash' });
      }

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('afterRestore', { model: model.name, id, record, req, user: req.session?.adminUser, db });
      }

      res.json({ success: true, data: sanitizeForOutput(record, model) });
    } catch (error) {
      const statusCode = error.statusCode || error.status || (error.name === 'ForbiddenError' ? 403 : 500);
      res.status(statusCode).json({ error: error.message });
    }
  }

  /**
   * Execute custom query
   */
  async function queryHandler(req, res) {
    try {
      const { model: modelName, query: queryName } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      const queryFn = model.admin.queries?.[queryName];
      if (!queryFn || typeof queryFn !== 'function') {
        return res.status(404).json({ error: 'Query not found' });
      }

      const repo = db.getRepository(model.name);
      const result = await queryFn(repo);

      const sanitized = (result && typeof result === 'object')
        ? sanitizeForOutput(result, model)
        : result;

      res.json({ data: sanitized });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Reset admin users (TEST ONLY)
   * Clears all admin users from the database
   */
  async function resetHandler(req, res) {
    // Only allow in test environment
    if (process.env.NODE_ENV !== 'test') {
      return res.status(403).json({ error: 'Only available in test environment' });
    }

    try {
      // Try to delete all admin users using db.knex directly
      // This works even if AdminUserRepo is not set up
      if (db && db.knex) {
        const tableExists = await db.knex.schema.hasTable('admin_users');
        if (tableExists) {
          const deleted = await db.knex('admin_users').del();
          console.log(`[TEST RESET] Deleted ${deleted} admin users`);
          res.json({ success: true, message: `Deleted ${deleted} admin users` });
        } else {
          res.json({ success: true, message: 'admin_users table does not exist' });
        }
      } else {
        res.json({ success: true, message: 'No database instance' });
      }
    } catch (error) {
      console.error('[TEST RESET] Error:', error.message);
      res.status(500).json({ error: error.message });
    }
  }


  const {
    relationHandler,
    inlineListHandler,
    inlineCreateHandler,
    inlineUpdateHandler,
    inlineDeleteHandler,
  } = createInlineAndRelationHandlers({ db, getModelFromDb });

  const {
    quickEditHandler,
    batchEditHandler,
    dateHierarchyHandler,
    filterFacetsHandler,
    modelActionHandler,
  } = createBulkAndActionHandlers({
    db,
    registry,
    getModelFromDb,
    hasColumn,
    mutateRichTextFieldsInBody,
  });


  return {
    checkHandler,
    setupHandler,
    loginHandler,
    logoutHandler,
    meHandler,
    updateProfileHandler,
    modelsHandler,
    modelHandler,
    recordsListHandler,
    recordHandler,
    createRecordHandler,
    updateRecordHandler,
    deleteRecordHandler,
    restoreRecordHandler,
    relationHandler,
    queryHandler,
    resetHandler,
    rateLimiter,
    resetLoginAttempts: (ip) => rateLimiter.reset(ip),
    inlineListHandler,
    inlineCreateHandler,
    inlineUpdateHandler,
    inlineDeleteHandler,
    quickEditHandler,
    batchEditHandler,
    dateHierarchyHandler,
    filterFacetsHandler,
    modelActionHandler,
  };
}

module.exports = {
  createApiHandlers,
  LoginRateLimiter,
};
