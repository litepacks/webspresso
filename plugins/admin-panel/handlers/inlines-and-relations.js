/**
 * Admin Panel Relation Managers & Inline Record Handlers
 * Extracted from plugins/admin-panel/api.js + extended with declarative relationManagers.
 * @module plugins/admin-panel/handlers/inlines-and-relations
 */

const { sanitizeForOutput } = require('../../../core/orm/utils');

/**
 * Normalize declarative model.admin.relationManagers into a serializable schema
 * for the Admin Panel SPA (compatible with Filament/Django relation manager tabs).
 */
function normalizeRelationManagers(model) {
  const raw = Array.isArray(model?.admin?.relationManagers) ? model.admin.relationManagers : [];
  if (raw.length === 0) return null;

  return raw.map((rm) => {
    const relDef = rm.relation && model.relations ? model.relations[rm.relation] : null;
    const targetModel = rm.model || relDef?.model || null;
    const foreignKey = rm.foreignKey || relDef?.foreignKey || (model.name.toLowerCase() + '_id');
    return {
      id: rm.id || rm.relation || targetModel,
      relation: rm.relation || null,
      model: targetModel,
      title: rm.title || rm.label || targetModel || rm.relation,
      foreignKey,
      columns: Array.isArray(rm.columns) ? [...rm.columns] : null,
      searchable: rm.searchable !== false,
      defaultSort: rm.defaultSort || null,
      canCreate: rm.canCreate !== false,
      canEdit: rm.canEdit !== false,
      canDelete: rm.canDelete !== false,
    };
  });
}

function createInlineAndRelationHandlers({ db, getModelFromDb }) {
  /**
   * Get relation data (with search, pagination, projection, and selected item inclusion)
   */
  async function relationHandler(req, res) {
    try {
      const { model: modelName, relation: relationName } = req.params;
      const model = getModelFromDb(modelName);

      if (!model || !model.admin || model.admin.enabled !== true) {
        return res.status(404).json({ error: 'Model not found or not enabled' });
      }

      const relation = model.relations[relationName];
      if (!relation) {
        return res.status(404).json({ error: 'Relation not found' });
      }

      const rawRelatedModel = typeof relation.model === 'function' ? relation.model() : relation.model;
      const relatedModel = typeof rawRelatedModel === 'string' ? getModelFromDb(rawRelatedModel) : rawRelatedModel;
      if (!relatedModel) {
        return res.status(404).json({ error: 'Related model not found' });
      }
      const relatedRepo = db.getRepository(relatedModel.name);

      const relationConfig = model.admin?.relations?.[relationName] || {};
      let displayField = relationConfig.displayField || relatedModel.admin?.displayField || null;
      const primaryKey = relatedModel.primaryKey || 'id';
      const searchFields = relationConfig.searchFields || relatedModel.admin?.searchFields || null;

      if (!displayField && relatedModel.columns) {
        const candidate = ['name', 'title', 'label', 'username', 'email', 'slug'].find(c => relatedModel.columns.has(c));
        if (candidate) {
          displayField = candidate;
        }
      }

      const search = (req.query.search || req.query.q || '').trim();
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const defaultLimit = typeof relationConfig.limit === 'number' && relationConfig.limit > 0 ? relationConfig.limit : 50;
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || req.query.perPage, 10) || defaultLimit));
      const isAll = req.query.all === 'true' || req.query.all === true;
      const selectedId = req.query.selected || req.query.includeId || null;

      let selectColumns = null;
      if (displayField && relatedModel.columns) {
        const cols = new Set([primaryKey]);
        if (relatedModel.columns.has(displayField)) {
          cols.add(displayField);
        }
        if (Array.isArray(searchFields)) {
          for (const sf of searchFields) {
            if (relatedModel.columns.has(sf)) cols.add(sf);
          }
        }
        selectColumns = Array.from(cols);
      }

      let query = relatedRepo.query();
      let countQuery = relatedRepo.query();

      // Apply search filter if provided
      if (search && relatedModel.columns) {
        const searchTerm = `%${search}%`;
        let targetSearchCols = [];
        if (Array.isArray(searchFields) && searchFields.length > 0) {
          targetSearchCols = searchFields.filter(col => relatedModel.columns.has(col));
        } else if (displayField && relatedModel.columns.has(displayField)) {
          targetSearchCols = [displayField];
        } else {
          targetSearchCols = Array.from(relatedModel.columns.entries())
            .filter(([_, meta]) => meta.type === 'string' || meta.type === 'text')
            .map(([name]) => name);
        }

        if (targetSearchCols.length > 0) {
          const filterFn = function() {
            for (let i = 0; i < targetSearchCols.length; i++) {
              if (i === 0) {
                this.where(targetSearchCols[i], 'like', searchTerm);
              } else {
                this.orWhere(targetSearchCols[i], 'like', searchTerm);
              }
            }
          };
          query = query.where(filterFn);
          countQuery = countQuery.where(filterFn);
        }
      }

      // Count total matches
      const total = await countQuery.count();

      // Ordering
      if (displayField && relatedModel.columns?.has(displayField)) {
        query = query.orderBy(displayField, 'asc');
      } else {
        query = query.orderBy(primaryKey, 'desc');
      }

      // Pagination
      if (isAll) {
        query = query.limit(1000);
      } else {
        const offset = (page - 1) * limit;
        query = query.offset(offset).limit(limit);
      }

      if (selectColumns && selectColumns.length > 0) {
        query = query.select(selectColumns);
      }

      let records = await query.list();

      // If selectedId was requested and is not present in the current paginated list, include it
      if (selectedId !== null && selectedId !== undefined && selectedId !== '') {
        const hasSelected = records.some(r => String(r[primaryKey]) === String(selectedId));
        if (!hasSelected) {
          try {
            const findOpts = selectColumns && selectColumns.length > 0 ? { select: selectColumns } : {};
            const selectedRecord = await relatedRepo.findById(selectedId, findOpts);
            if (selectedRecord) {
              records = [selectedRecord, ...records];
            }
          } catch (_) {
            // Ignore if invalid ID format
          }
        }
      }

      const totalPages = isAll ? 1 : Math.ceil(total / limit);
      const hasMore = isAll ? false : (page * limit < total);

      res.json({
        data: sanitizeForOutput(records, relatedModel),
        displayField,
        primaryKey,
        pagination: {
          page,
          limit: isAll ? total : limit,
          total,
          totalPages,
          hasMore,
        },
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }


  function resolveDeclaredInline(modelName, inlineModelName) {
    const model = getModelFromDb(modelName);
    if (!model || model.admin?.enabled !== true) {
      return null;
    }

    // 1. Check classic model.admin.inlines
    const inlineDef = (model.admin?.inlines || []).find((i) => i.model === inlineModelName);
    if (inlineDef) {
      const inlineModel = getModelFromDb(inlineModelName);
      if (!inlineModel) return null;
      const fk = inlineDef.foreignKey || (model.name.toLowerCase() + '_id');
      return {
        model,
        inlineModel,
        inlineDef,
        fk,
        canCreate: true,
        canEdit: true,
        canDelete: true,
        defaultSort: inlineDef.defaultSort || null,
      };
    }

    // 2. Check declarative model.admin.relationManagers (by model name, relation name, or id)
    const managers = normalizeRelationManagers(model) || [];
    const rmDef = managers.find(
      (m) => m.model === inlineModelName || m.relation === inlineModelName || m.id === inlineModelName
    );
    if (rmDef) {
      const resolvedTarget = getModelFromDb(rmDef.model || inlineModelName);
      if (!resolvedTarget) return null;
      return {
        model,
        inlineModel: resolvedTarget,
        inlineDef: rmDef,
        fk: rmDef.foreignKey,
        canCreate: rmDef.canCreate,
        canEdit: rmDef.canEdit,
        canDelete: rmDef.canDelete,
        defaultSort: rmDef.defaultSort,
      };
    }

    return null;
  }

  async function inlineListHandler(req, res) {
    try {
      const { model: modelName, id, inlineModel: inlineModelName } = req.params;
      const resolved = resolveDeclaredInline(modelName, inlineModelName);

      if (!resolved) {
        return res.status(404).json({ error: 'Model or inline model not found' });
      }

      const { inlineModel, fk, defaultSort } = resolved;
      const repo = db.getRepository(inlineModel.name);
      let qb = repo.query().where(fk, id);

      if (defaultSort && defaultSort.column) {
        qb = qb.orderBy(defaultSort.column, defaultSort.direction === 'desc' ? 'desc' : 'asc');
      }

      const records = await qb.find();
      res.json({ data: sanitizeForOutput(records, inlineModel) });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  async function inlineCreateHandler(req, res) {
    try {
      const { model: modelName, id, inlineModel: inlineModelName } = req.params;
      const resolved = resolveDeclaredInline(modelName, inlineModelName);

      if (!resolved) {
        return res.status(404).json({ error: 'Model or inline model not found' });
      }

      const { model, inlineModel, fk, canCreate } = resolved;
      if (
        !canCreate ||
        model.admin?.readOnly ||
        model.admin?.permissions?.edit === false ||
        inlineModel.admin?.readOnly ||
        inlineModel.admin?.permissions?.create === false
      ) {
        return res.status(403).json({ error: 'Inline creation is not permitted' });
      }

      const repo = db.getRepository(inlineModel.name);
      const payload = { ...(req.body || {}), [fk]: id };
      for (const h of inlineModel.hidden || []) delete payload[h];
      const record = await repo.create(payload);

      res.status(201).json({ data: sanitizeForOutput(record, inlineModel) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  }

  async function inlineUpdateHandler(req, res) {
    try {
      const { model: modelName, id, inlineModel: inlineModelName, inlineId } = req.params;
      const resolved = resolveDeclaredInline(modelName, inlineModelName);

      if (!resolved) {
        return res.status(404).json({ error: 'Inline model not found' });
      }

      const { model, inlineModel, fk, canEdit } = resolved;
      if (
        !canEdit ||
        model.admin?.readOnly ||
        model.admin?.permissions?.edit === false ||
        inlineModel.admin?.readOnly ||
        inlineModel.admin?.permissions?.edit === false
      ) {
        return res.status(403).json({ error: 'Inline update is not permitted' });
      }

      const repo = db.getRepository(inlineModel.name);
      if (typeof repo.findById === 'function') {
        const existing = await repo.findById(inlineId);
        if (!existing || String(existing[fk]) !== String(id)) {
          return res.status(404).json({ error: 'Inline record not found' });
        }
      }

      const payload = { ...(req.body || {}) };
      delete payload[fk];
      for (const h of inlineModel.hidden || []) delete payload[h];
      const record = await repo.update(inlineId, payload);

      if (!record) {
        return res.status(404).json({ error: 'Inline record not found' });
      }

      res.json({ data: sanitizeForOutput(record, inlineModel) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  }

  async function inlineDeleteHandler(req, res) {
    try {
      const { model: modelName, id, inlineModel: inlineModelName, inlineId } = req.params;
      const resolved = resolveDeclaredInline(modelName, inlineModelName);

      if (!resolved) {
        return res.status(404).json({ error: 'Inline model not found' });
      }

      const { model, inlineModel, fk, canDelete } = resolved;
      if (
        !canDelete ||
        model.admin?.readOnly ||
        model.admin?.permissions?.edit === false ||
        inlineModel.admin?.readOnly ||
        inlineModel.admin?.permissions?.delete === false
      ) {
        return res.status(403).json({ error: 'Inline deletion is not permitted' });
      }

      const repo = db.getRepository(inlineModel.name);
      if (typeof repo.findById === 'function') {
        const existing = await repo.findById(inlineId);
        if (!existing || String(existing[fk]) !== String(id)) {
          return res.status(404).json({ error: 'Inline record not found' });
        }
      }

      await repo.delete(inlineId);

      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }

  return {
    relationHandler,
    inlineListHandler,
    inlineCreateHandler,
    inlineUpdateHandler,
    inlineDeleteHandler,
  };
}

module.exports = {
  createInlineAndRelationHandlers,
  normalizeRelationManagers,
};
