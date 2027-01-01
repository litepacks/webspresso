/**
 * Admin Panel Quick-Edit, Batch-Edit, Facets & Declarative Action Modal Handlers
 * Extracted from plugins/admin-panel/api.js for modular maintainability.
 * @module plugins/admin-panel/handlers/bulk-and-actions
 */

const { sanitizeForOutput } = require('../../../core/orm/utils');

/**
 * Normalize a declarative action.modal definition for the Admin Panel SPA.
 */
function normalizeActionModal(modal) {
  if (!modal || typeof modal !== 'object') return null;
  const fields = Array.isArray(modal.fields)
    ? modal.fields.map((f) => ({
        name: String(f.name || ''),
        label: f.label || f.name || '',
        type: f.type || 'text',
        required: Boolean(f.required),
        placeholder: f.placeholder || null,
        options: Array.isArray(f.options) ? f.options : null,
        default: f.default !== undefined ? f.default : null,
      })).filter((f) => f.name)
    : [];

  return {
    title: modal.title || 'Confirm Action',
    description: modal.description || null,
    confirmLabel: modal.confirmLabel || 'Confirm',
    cancelLabel: modal.cancelLabel || 'Cancel',
    fields,
  };
}

/**
 * Validate and coerce declared modal input fields before invoking an action handler.
 */
function validateActionModalInput(modalSchema, rawInput) {
  const normalized = normalizeActionModal(modalSchema);
  if (!normalized || normalized.fields.length === 0) {
    return { valid: true, input: rawInput && typeof rawInput === 'object' ? rawInput : {} };
  }

  const source = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const input = {};
  const fieldErrors = {};

  for (const field of normalized.fields) {
    let val = source[field.name];
    if ((val === undefined || val === null || val === '') && field.default !== null) {
      val = field.default;
    }
    if (field.required && (val === undefined || val === null || (typeof val === 'string' && !val.trim()))) {
      fieldErrors[field.name] = (field.label || field.name) + ' is required';
      continue;
    }
    if (field.type === 'number' && val !== undefined && val !== null && val !== '') {
      const num = Number(val);
      if (!Number.isFinite(num)) {
        fieldErrors[field.name] = (field.label || field.name) + ' must be a valid number';
        continue;
      }
      val = num;
    } else if (field.type === 'boolean' && val !== undefined && val !== null) {
      val = val === true || val === 'true' || val === '1' || val === 1;
    }
    if (val !== undefined) {
      input[field.name] = val;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    return { valid: false, fieldErrors };
  }
  return { valid: true, input };
}

function createBulkAndActionHandlers({ db, registry, getModelFromDb, hasColumn, mutateRichTextFieldsInBody }) {
  /**
   * Quick-edit a single record inline without full form submission (Django list_editable-inspired)
   */
  async function quickEditHandler(req, res) {
    try {
      const { model: modelName, id } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }
      if (model.admin.readOnly === true || model.admin.permissions?.edit === false) {
        return res.status(403).json({ error: `Editing is disabled for model "${model.name}"` });
      }

      const allowedCols = Array.isArray(model.admin.listEditable) ? model.admin.listEditable : null;
      const hiddenCols = new Set(Array.isArray(model.hidden) ? model.hidden : []);
      const updates = {};
      for (const [k, v] of Object.entries(req.body || {})) {
        if (hiddenCols.has(k)) {
          return res.status(403).json({ error: `Column "${k}" is hidden and cannot be quick-edited` });
        }
        if (allowedCols && !allowedCols.includes(k)) {
          return res.status(400).json({ error: `Column "${k}" is not list-editable on model "${model.name}"` });
        }
        if (hasColumn(model, k)) {
          updates[k] = v;
        }
      }

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: 'No valid editable fields provided' });
      }

      mutateRichTextFieldsInBody(updates, model);

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('beforeUpdate', { model: model.name, id, data: updates, req, user: req.session?.adminUser, db });
      }

      const repo = db.getRepository(model.name);
      const record = await repo.update(id, updates);
      if (!record) {
        return res.status(404).json({ error: 'Record not found' });
      }

      if (registry && typeof registry.runHooks === 'function') {
        await registry.runHooks('afterUpdate', { model: model.name, id, data: updates, record, req, user: req.session?.adminUser, db });
      }

      res.json({ success: true, data: sanitizeForOutput(record, model) });
    } catch (error) {
      const fields = extractValidationErrors(error);
      const statusCode = error.statusCode || error.status || 400;
      res.status(statusCode).json({ error: error.message, ...(fields ? { fields } : {}) });
    }
  }

  /**
   * Batch edit multiple records inline (Django list_editable bulk save)
   */
  async function batchEditHandler(req, res) {
    try {
      const { model: modelName } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }
      if (model.admin.readOnly === true || model.admin.permissions?.edit === false) {
        return res.status(403).json({ error: `Editing is disabled for model "${model.name}"` });
      }

      const updates = req.body.updates;
      if (!Array.isArray(updates) || updates.length === 0) {
        return res.status(400).json({ error: 'Array of updates is required' });
      }

      const allowedCols = Array.isArray(model.admin.listEditable) ? model.admin.listEditable : null;
      const hiddenCols = new Set(Array.isArray(model.hidden) ? model.hidden : []);
      const repo = db.getRepository(model.name);
      const results = [];

      for (const item of updates) {
        const { id, changes } = item;
        if (!id || !changes || typeof changes !== 'object') continue;

        const cleanChanges = {};
        for (const [k, v] of Object.entries(changes)) {
          if (hiddenCols.has(k)) continue;
          if (allowedCols && !allowedCols.includes(k)) continue;
          if (hasColumn(model, k)) {
            cleanChanges[k] = v;
          }
        }

        if (Object.keys(cleanChanges).length > 0) {
          mutateRichTextFieldsInBody(cleanChanges, model);
          if (registry && typeof registry.runHooks === 'function') {
            await registry.runHooks('beforeUpdate', { model: model.name, id, data: cleanChanges, req, user: req.session?.adminUser, db });
          }
          const updated = await repo.update(id, cleanChanges);
          if (updated) {
            if (registry && typeof registry.runHooks === 'function') {
              await registry.runHooks('afterUpdate', { model: model.name, id, data: cleanChanges, record: updated, req, user: req.session?.adminUser, db });
            }
            results.push(sanitizeForOutput(updated, model));
          }
        }
      }

      res.json({ success: true, count: results.length, records: results });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Date hierarchy drilldown aggregation (Django date_hierarchy-inspired)
   */
  async function dateHierarchyHandler(req, res) {
    try {
      const { model: modelName } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      const dateField = req.query.field || model.admin.dateHierarchy || 'created_at';
      if (!hasColumn(model, dateField)) {
        return res.status(400).json({ error: `Date field "${dateField}" does not exist on model "${model.name}"` });
      }

      const year = req.query.year ? parseInt(req.query.year) : null;
      const month = req.query.month ? parseInt(req.query.month) : null;

      const repo = db.getRepository(model.name);
      let query = repo.query().whereNotNull(dateField);

      // If drilldown to days
      if (year && month) {
        const prefix = `${year}-${String(month).padStart(2, '0')}`;
        query = query.where(dateField, 'like', `${prefix}%`);
        const rows = await query.select(dateField).find();

        const counts = {};
        for (const r of rows) {
          const val = String(r[dateField]);
          const dayMatch = val.match(/^\d{4}-\d{2}-(\d{2})/);
          if (dayMatch) {
            const d = parseInt(dayMatch[1]);
            counts[d] = (counts[d] || 0) + 1;
          }
        }

        const days = Object.entries(counts)
          .map(([d, count]) => ({ day: parseInt(d), count }))
          .sort((a, b) => a.day - b.day);

        return res.json({ level: 'days', year, month, items: days });
      }

      // If drilldown to months
      if (year) {
        query = query.where(dateField, 'like', `${year}%`);
        const rows = await query.select(dateField).find();

        const counts = {};
        for (const r of rows) {
          const val = String(r[dateField]);
          const match = val.match(/^\d{4}-(\d{2})/);
          if (match) {
            const m = parseInt(match[1]);
            counts[m] = (counts[m] || 0) + 1;
          }
        }

        const months = Object.entries(counts)
          .map(([m, count]) => ({ month: parseInt(m), count }))
          .sort((a, b) => a.month - b.month);

        return res.json({ level: 'months', year, items: months });
      }

      // Top level: drilldown by year
      const rows = await query.select(dateField).find();
      const counts = {};
      for (const r of rows) {
        const val = String(r[dateField]);
        const match = val.match(/^(\d{4})/);
        if (match) {
          const y = parseInt(match[1]);
          counts[y] = (counts[y] || 0) + 1;
        }
      }

      const years = Object.entries(counts)
        .map(([y, count]) => ({ year: parseInt(y), count }))
        .sort((a, b) => b.year - a.year);

      return res.json({ level: 'years', field: dateField, items: years });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * Filter facets aggregation for list_filter columns (Django list_filter-inspired)
   */
  async function filterFacetsHandler(req, res) {
    try {
      const { model: modelName } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      const requestedFields = req.query.fields
        ? req.query.fields.split(',').map(s => s.trim())
        : (model.admin.listFilter || model.admin.filterable || []);

      const hiddenSet = new Set(model.hidden || []);
      const repo = db.getRepository(model.name);
      const facets = {};

      for (const field of requestedFields) {
        if (!hasColumn(model, field) || hiddenSet.has(field)) continue;
        const rows = await repo.query().whereNotNull(field).select(field).find();
        const counts = {};
        for (const r of rows) {
          const val = r[field];
          const key = val === null || val === undefined ? '' : String(val);
          counts[key] = (counts[key] || 0) + 1;
        }
        facets[field] = Object.entries(counts).map(([value, count]) => ({
          value,
          count,
        })).sort((a, b) => b.count - a.count);
      }

      res.json({ facets });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }


  /**
   * Execute model action or bulk action (with declarative modal input validation)
   */
  async function modelActionHandler(req, res) {
    try {
      const { model: modelName, actionId } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      const { ids, input: rawInput } = req.body || {};
      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: 'Array of record ids is required' });
      }

      const modelActions = Array.isArray(model.admin.actions) ? model.admin.actions : [];
      const modelBulkActions = Array.isArray(model.admin.bulkActions) ? model.admin.bulkActions : [];
      const action = modelActions.find((a) => a.id === actionId) || modelBulkActions.find((a) => a.id === actionId);

      const repo = db.getRepository(model.name);

      if (action && typeof action.handler === 'function') {
        const validated = validateActionModalInput(action.modal, rawInput);
        if (!validated.valid) {
          return res.status(422).json({
            error: 'Action modal validation failed',
            fieldErrors: validated.fieldErrors,
          });
        }
        const result = await action.handler({
          ids,
          input: validated.input,
          model,
          repo,
          db,
          req,
          user: req.session?.adminUser,
        });
        return res.json({ success: true, ...(typeof result === 'object' ? result : { result }) });
      }

      if (registry && typeof registry.getBulkAction === 'function') {
        const bulkAction = registry.getBulkAction(actionId);
        if (bulkAction && typeof bulkAction.handler === 'function') {
          const validated = validateActionModalInput(bulkAction.modal, rawInput);
          if (!validated.valid) {
            return res.status(422).json({
              error: 'Action modal validation failed',
              fieldErrors: validated.fieldErrors,
            });
          }
          const records = await repo.query().whereIn(model.primaryKey || 'id', ids).find();
          const result = await bulkAction.handler(records, model.name, {
            db,
            req,
            input: validated.input,
            user: req.session?.adminUser,
          });
          return res.json({ success: true, ...(typeof result === 'object' ? result : { result }) });
        }
      }

      return res.status(404).json({ error: 'Action "' + actionId + '" not found for model "' + model.name + '"' });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  return {
    quickEditHandler,
    batchEditHandler,
    dateHierarchyHandler,
    filterFacetsHandler,
    modelActionHandler,
  };
}

module.exports = {
  createBulkAndActionHandlers,
  normalizeActionModal,
  validateActionModalInput,
};
