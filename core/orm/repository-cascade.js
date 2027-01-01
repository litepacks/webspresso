/**
 * Webspresso ORM - Repository Cascade Operations
 * BFS-batched cascadeSoftDelete, cascadeHardDelete, and cascadeRestore with tenant/RLS enforcement.
 * Extracted from core/orm/repository.js for modular maintainability.
 *
 * @module core/orm/repository-cascade
 */

const { resolveRelationModel, isCascadeEnabled } = require('./model');
const {
  getSoftDeleteData,
  getRestoreData,
  getSoftDeleteColumn,
  applyTenantScope,
  applyRlsScope,
} = require('./scopes');
const { ModelEvents, createEventContext, Hooks } = require('./events');
const { calculateSafeChunkSize, chunkArray } = require('./batch');
const {
  hasNonCacheListeners,
  hasCascadeRelations,
  getMinimalCascadeSelectCols,
} = require('./repository-helpers');

/**
 * Create BFS cascade handlers bound to a repository's transaction/scope/cache context.
 * @param {Object} deps
 * @param {() => import('knex').Knex} deps.getActiveKnex
 * @param {() => any} deps.getHookTrx
 * @param {import('./types').ScopeContext} deps.scopeContext
 * @param {import('./cache/layer').OrmCacheLayer|null} deps.cacheLayer
 */
function createCascadeHandlers({ getActiveKnex, getHookTrx, scopeContext, cacheLayer }) {
  /**
   * Cascade soft-delete child records using level-by-level BFS whereIn batching.
   */
  async function cascadeSoftDelete(rootModel, rootRecord, deletedAt, options = {}) {
    const rootPk = rootRecord[rootModel.primaryKey];
    if (rootPk === undefined || rootPk === null) return;

    const visited = new Set([`${rootModel.name}:${rootPk}`]);
    const queue = [{ model: rootModel, records: [rootRecord] }];
    const activeKnex = getActiveKnex();
    const hookTrx = getHookTrx();
    const invalidatedModels = new Set();

    while (queue.length > 0) {
      const { model: currentModel, records: parentRecords } = queue.shift();

      for (const relation of Object.values(currentModel.relations || {})) {
        if (!['hasMany', 'hasOne'].includes(relation.type)) continue;
        if (!isCascadeEnabled(relation, 'delete')) continue;

        let relatedModel;
        try {
          relatedModel = resolveRelationModel(relation);
        } catch {
          continue;
        }
        if (!relatedModel || !relatedModel.scopes.softDelete) continue;

        const localKey = relation.localKey || currentModel.primaryKey;
        const foreignKey = relation.foreignKey;
        const parentValsSet = new Set();
        for (let i = 0; i < parentRecords.length; i++) {
          const v = parentRecords[i][localKey];
          if (v !== undefined && v !== null) parentValsSet.add(v);
        }
        if (parentValsSet.size === 0) continue;

        const parentVals = Array.from(parentValsSet);
        const deletedCol = getSoftDeleteColumn(relatedModel);
        const needsFullRows = hasNonCacheListeners(relatedModel.name, Hooks.AFTER_DELETE);
        const selectCols = needsFullRows
          ? ['*']
          : getMinimalCascadeSelectCols(relatedModel, 'delete');

        const parentChunks = chunkArray(parentVals, calculateSafeChunkSize(activeKnex, 1));
        const unvisitedChildren = [];
        for (const parentChunk of parentChunks) {
          let childQuery = activeKnex(relatedModel.table)
            .whereIn(foreignKey, parentChunk)
            .whereNull(deletedCol);
          childQuery = applyTenantScope(childQuery, scopeContext, relatedModel);
          childQuery = applyRlsScope(childQuery, scopeContext, relatedModel, 'delete');

          const rows = await childQuery.select(selectCols);
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const childPk = row[relatedModel.primaryKey];
            if (childPk === undefined || childPk === null) continue;
            const visitKey = `${relatedModel.name}:${childPk}`;
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);
            unvisitedChildren.push(row);
          }
        }

        if (unvisitedChildren.length === 0) continue;

        const childIds = unvisitedChildren.map((c) => c[relatedModel.primaryKey]);
        const idChunks = chunkArray(childIds, calculateSafeChunkSize(activeKnex, 1));
        const softDelPayload = getSoftDeleteData(deletedAt, relatedModel);
        for (const idChunk of idChunks) {
          let updateQb = activeKnex(relatedModel.table)
            .whereIn(relatedModel.primaryKey, idChunk)
            .whereNull(deletedCol);
          updateQb = applyTenantScope(updateQb, scopeContext, relatedModel);
          updateQb = applyRlsScope(updateQb, scopeContext, relatedModel, 'delete');
          await updateQb.update(softDelPayload);
        }

        if (needsFullRows) {
          for (let i = 0; i < unvisitedChildren.length; i++) {
            const childCtx = createEventContext(relatedModel.name, 'delete', hookTrx);
            ModelEvents.emit(relatedModel.name, Hooks.AFTER_DELETE, unvisitedChildren[i], childCtx);
          }
        } else if (cacheLayer && !invalidatedModels.has(relatedModel.name) && cacheLayer.strategyFor(relatedModel)) {
          invalidatedModels.add(relatedModel.name);
          cacheLayer.scheduleInvalidate(hookTrx, [`model:${relatedModel.name}`, `table:${relatedModel.table}`]);
        }

        if (hasCascadeRelations(relatedModel, 'delete')) {
          queue.push({ model: relatedModel, records: unvisitedChildren });
        }
      }
    }
  }

  /**
   * Cascade hard-delete child records using BFS discovery (top-down whereIn batching)
   * followed by bottom-up deletion (leaves first) to satisfy FK constraints.
   */
  async function cascadeHardDelete(rootModel, rootRecord, options = {}) {
    const rootPk = rootRecord[rootModel.primaryKey];
    if (rootPk === undefined || rootPk === null) return;

    const visited = new Set([`${rootModel.name}:${rootPk}`]);
    const queue = [{ model: rootModel, records: [rootRecord] }];
    const levelsToDelete = [];
    const activeKnex = getActiveKnex();
    const hookTrx = getHookTrx();

    // Phase 1: BFS top-down discovery
    while (queue.length > 0) {
      const { model: currentModel, records: parentRecords } = queue.shift();

      for (const relation of Object.values(currentModel.relations || {})) {
        if (!['hasMany', 'hasOne'].includes(relation.type)) continue;
        if (!isCascadeEnabled(relation, 'delete')) continue;

        let relatedModel;
        try {
          relatedModel = resolveRelationModel(relation);
        } catch {
          continue;
        }
        if (!relatedModel) continue;

        const localKey = relation.localKey || currentModel.primaryKey;
        const foreignKey = relation.foreignKey;
        const parentValsSet = new Set();
        for (let i = 0; i < parentRecords.length; i++) {
          const v = parentRecords[i][localKey];
          if (v !== undefined && v !== null) parentValsSet.add(v);
        }
        if (parentValsSet.size === 0) continue;

        const parentVals = Array.from(parentValsSet);
        const needsFullRows = hasNonCacheListeners(relatedModel.name, Hooks.AFTER_DELETE);
        const selectCols = needsFullRows
          ? ['*']
          : getMinimalCascadeSelectCols(relatedModel, 'delete');

        const parentChunks = chunkArray(parentVals, calculateSafeChunkSize(activeKnex, 1));
        const unvisitedChildren = [];
        for (const parentChunk of parentChunks) {
          let childQuery = activeKnex(relatedModel.table)
            .whereIn(foreignKey, parentChunk);
          childQuery = applyTenantScope(childQuery, scopeContext, relatedModel);
          childQuery = applyRlsScope(childQuery, scopeContext, relatedModel, 'delete');

          const rows = await childQuery.select(selectCols);
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const childPk = row[relatedModel.primaryKey];
            if (childPk === undefined || childPk === null) continue;
            const visitKey = `${relatedModel.name}:${childPk}`;
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);
            unvisitedChildren.push(row);
          }
        }

        if (unvisitedChildren.length === 0) continue;

        levelsToDelete.push({
          model: relatedModel,
          records: unvisitedChildren,
          needsFullRows,
        });

        if (hasCascadeRelations(relatedModel, 'delete')) {
          queue.push({ model: relatedModel, records: unvisitedChildren });
        }
      }
    }

    // Phase 2: Delete bottom-up (leaves first) to satisfy foreign key constraints
    const invalidatedModels = new Set();
    for (let i = levelsToDelete.length - 1; i >= 0; i--) {
      const { model: targetModel, records, needsFullRows } = levelsToDelete[i];
      const childIds = records.map((c) => c[targetModel.primaryKey]);
      const idChunks = chunkArray(childIds, calculateSafeChunkSize(activeKnex, 1));
      for (const idChunk of idChunks) {
        let delQb = activeKnex(targetModel.table)
          .whereIn(targetModel.primaryKey, idChunk);
        delQb = applyTenantScope(delQb, scopeContext, targetModel);
        delQb = applyRlsScope(delQb, scopeContext, targetModel, 'delete');
        await delQb.delete();
      }

      if (needsFullRows) {
        for (let j = 0; j < records.length; j++) {
          const childCtx = createEventContext(targetModel.name, 'delete', hookTrx);
          ModelEvents.emit(targetModel.name, Hooks.AFTER_DELETE, records[j], childCtx);
        }
      } else if (cacheLayer && !invalidatedModels.has(targetModel.name) && cacheLayer.strategyFor(targetModel)) {
        invalidatedModels.add(targetModel.name);
        cacheLayer.scheduleInvalidate(hookTrx, [`model:${targetModel.name}`, `table:${targetModel.table}`]);
      }
    }
  }

  /**
   * Cascade restore child records using level-by-level BFS whereIn batching.
   */
  async function cascadeRestore(rootModel, trashedRecord, parentDeletedAt, options = {}) {
    const rootPk = trashedRecord[rootModel.primaryKey];
    if (rootPk === undefined || rootPk === null) return;

    const visited = new Set([`${rootModel.name}:${rootPk}`]);
    const queue = [{ model: rootModel, records: [trashedRecord], deletedAt: parentDeletedAt }];
    const activeKnex = getActiveKnex();
    const hookTrx = getHookTrx();
    const invalidatedModels = new Set();

    while (queue.length > 0) {
      const { model: currentModel, records: parentRecords, deletedAt: levelDeletedAt } = queue.shift();

      for (const relation of Object.values(currentModel.relations || {})) {
        if (!['hasMany', 'hasOne'].includes(relation.type)) continue;
        if (!isCascadeEnabled(relation, 'restore')) continue;

        let relatedModel;
        try {
          relatedModel = resolveRelationModel(relation);
        } catch {
          continue;
        }
        if (!relatedModel || !relatedModel.scopes.softDelete) continue;

        const localKey = relation.localKey || currentModel.primaryKey;
        const foreignKey = relation.foreignKey;
        const parentValsSet = new Set();
        for (let i = 0; i < parentRecords.length; i++) {
          const v = parentRecords[i][localKey];
          if (v !== undefined && v !== null) parentValsSet.add(v);
        }
        if (parentValsSet.size === 0) continue;

        const parentVals = Array.from(parentValsSet);
        const deletedCol = getSoftDeleteColumn(relatedModel);
        const needsFullRows = hasNonCacheListeners(relatedModel.name, Hooks.AFTER_RESTORE);
        const selectCols = needsFullRows
          ? ['*']
          : getMinimalCascadeSelectCols(relatedModel, 'restore', deletedCol);

        const parentChunks = chunkArray(parentVals, calculateSafeChunkSize(activeKnex, 1));
        const unvisitedChildren = [];
        for (const parentChunk of parentChunks) {
          let childQuery = activeKnex(relatedModel.table)
            .whereIn(foreignKey, parentChunk)
            .whereNotNull(deletedCol);
          childQuery = applyTenantScope(childQuery, scopeContext, relatedModel);
          childQuery = applyRlsScope(childQuery, scopeContext, relatedModel, 'update');

          // Selective restore by matching deletion timestamp
          if (!options.allChildren && levelDeletedAt != null) {
            childQuery = childQuery.where(deletedCol, levelDeletedAt);
          }

          const rows = await childQuery.select(selectCols);
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const childPk = row[relatedModel.primaryKey];
            if (childPk === undefined || childPk === null) continue;
            const visitKey = `${relatedModel.name}:${childPk}`;
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);
            unvisitedChildren.push(row);
          }
        }

        if (unvisitedChildren.length === 0) continue;

        const childIds = unvisitedChildren.map((c) => c[relatedModel.primaryKey]);
        const idChunks = chunkArray(childIds, calculateSafeChunkSize(activeKnex, 1));
        const restorePayload = getRestoreData(relatedModel);
        for (const idChunk of idChunks) {
          let updateQb = activeKnex(relatedModel.table)
            .whereIn(relatedModel.primaryKey, idChunk)
            .whereNotNull(deletedCol);
          updateQb = applyTenantScope(updateQb, scopeContext, relatedModel);
          updateQb = applyRlsScope(updateQb, scopeContext, relatedModel, 'update');
          await updateQb.update(restorePayload);
        }

        if (needsFullRows) {
          for (let i = 0; i < unvisitedChildren.length; i++) {
            const child = unvisitedChildren[i];
            const childCtx = createEventContext(relatedModel.name, 'restore', hookTrx);
            ModelEvents.emit(relatedModel.name, Hooks.AFTER_RESTORE, { ...child, [deletedCol]: null, deleted_at: null }, childCtx);
          }
        } else if (cacheLayer && !invalidatedModels.has(relatedModel.name) && cacheLayer.strategyFor(relatedModel)) {
          invalidatedModels.add(relatedModel.name);
          cacheLayer.scheduleInvalidate(hookTrx, [`model:${relatedModel.name}`, `table:${relatedModel.table}`]);
        }

        if (hasCascadeRelations(relatedModel, 'restore')) {
          const nextDeletedAt = levelDeletedAt != null
            ? levelDeletedAt
            : (unvisitedChildren[0]?.[deletedCol] || null);
          queue.push({ model: relatedModel, records: unvisitedChildren, deletedAt: nextDeletedAt });
        }
      }
    }
  }

  return {
    cascadeSoftDelete,
    cascadeHardDelete,
    cascadeRestore,
  };
}

module.exports = {
  createCascadeHandlers,
};
