/**
 * Parse admin model CRUD paths for audit logging
 * @module plugins/audit-log/parse
 */

const { escapeRegExp } = require('../../core/utils/regex');

/**
 * Escape string for use in RegExp
 * @param {string} s
 * @returns {string}
 */
const escapeRegex = escapeRegExp;

/**
 * Parse mutation target from request path relative to admin base (no trailing slash).
 * @param {string} adminPath - e.g. /_admin
 * @param {string} method - HTTP method uppercased
 * @param {string} reqPath - req.path
 * @returns {{ action: string, resourceModel: string, resourceId: string|null }|null}
 */
function parseAdminModelAudit(adminPath, method, reqPath) {
  const base = adminPath.replace(/\/$/, '');
  if (!reqPath.startsWith(base)) {
    return null;
  }
  const rel = reqPath.slice(base.length);
  const M = method.toUpperCase();

  // Batch edit: PATCH /api/models/:model/records/batch-edit
  const batchEditMatch = /^\/api\/models\/([^/]+)\/records\/batch-edit$/.exec(rel);
  if (batchEditMatch && M === 'PATCH') {
    return { action: 'batch_update', resourceModel: batchEditMatch[1], resourceId: null };
  }

  // Quick edit: PATCH /api/models/:model/records/:id/quick-edit
  const quickEditMatch = /^\/api\/models\/([^/]+)\/records\/([^/]+)\/quick-edit$/.exec(rel);
  if (quickEditMatch && M === 'PATCH') {
    return { action: 'update', resourceModel: quickEditMatch[1], resourceId: quickEditMatch[2] };
  }

  // Inline mutations: POST/PUT/DELETE /api/models/:model/records/:id/inlines/:inlineModel(/:inlineId)
  const inlineMatch = /^\/api\/models\/([^/]+)\/records\/([^/]+)\/inlines\/([^/]+)(?:\/([^/]+))?$/.exec(rel);
  if (inlineMatch) {
    const inlineModel = inlineMatch[3];
    const inlineId = inlineMatch[4] || null;
    if (M === 'POST' && !inlineId) return { action: 'create', resourceModel: inlineModel, resourceId: null };
    if ((M === 'PUT' || M === 'PATCH') && inlineId) return { action: 'update', resourceModel: inlineModel, resourceId: inlineId };
    if (M === 'DELETE' && inlineId) return { action: 'delete', resourceModel: inlineModel, resourceId: inlineId };
    return null;
  }

  const re = /^\/api\/models\/([^/]+)\/records(?:\/([^/]+))?(?:\/(restore))?$/;
  const m = re.exec(rel);
  if (!m) {
    return null;
  }

  const resourceModel = m[1];
  const idPart = m[2];
  const isRestore = m[3] === 'restore';

  if (M === 'POST' && !idPart) {
    return { action: 'create', resourceModel, resourceId: null };
  }
  if (M === 'POST' && idPart && isRestore) {
    return { action: 'restore', resourceModel, resourceId: idPart };
  }
  if ((M === 'PUT' || M === 'PATCH') && idPart && !isRestore) {
    return { action: 'update', resourceModel, resourceId: idPart };
  }
  if (M === 'DELETE' && idPart && !isRestore) {
    return { action: 'delete', resourceModel, resourceId: idPart };
  }

  return null;
}

module.exports = {
  escapeRegex,
  parseAdminModelAudit,
};
