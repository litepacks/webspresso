import { describe, it, expect, vi, afterEach } from 'vitest';
import { createMiniDomEnvironment } from '../../utils/mini-dom.js';

const { createExtensionApiHandlers } = require('../../../plugins/admin-panel/core/api-extensions');
const { createApiHandlers } = require('../../../plugins/admin-panel/api');
const { AdminRegistry } = require('../../../plugins/admin-panel/core/registry');
const { createCustomPageApiHandlers } = require('../../../plugins/admin-panel/modules/custom-pages');
const { createUserManagementApiHandlers } = require('../../../plugins/admin-panel/modules/user-management');
const { scopeFingerprint } = require('../../../core/orm/cache/fingerprint');
const { OrmCacheLayer } = require('../../../core/orm/cache/layer');
const { createDatabase, defineModel, zdb } = require('../../../core/orm');
const { createExchangeServices } = require('../../../core/services/builtins/exchange');
const { createSystemServices } = require('../../../core/services/builtins/system');
const { createDatastarAdapter } = require('../../../core/client/adapter/datastar');
const {
  executeAndRenderFragment,
  createFragmentRefreshHandler,
} = require('../../../core/client/server-fragments');
const { createFormHandle } = require('../../../core/client/forms');
const { createControllerRuntime, defineController } = require('../../../core/client/controller');
const { mountDevtool } = require('../../../core/client/devtool');

function createMockRes() {
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
    send(payload) {
      this.body = payload;
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
  };
  return res;
}

describe('Audit Wave-9: Admin Panel RBAC, Hooks & Settings Hardening', () => {
  it('blocks bulk-delete and bulk-restore when model is readOnly or lacks permissions', async () => {
    const deleteSpy = vi.fn();
    const restoreSpy = vi.fn();
    const readOnlyModel = {
      name: 'AuditLog',
      primaryKey: 'id',
      softDelete: true,
      admin: { enabled: true, readOnly: true },
    };
    const noDeleteModel = {
      name: 'Invoice',
      primaryKey: 'id',
      softDelete: true,
      admin: { enabled: true, permissions: { delete: false, edit: false } },
    };
    const db = {
      getAllModels: () => [readOnlyModel, noDeleteModel],
      getModel: (n) => (n === 'AuditLog' ? readOnlyModel : noDeleteModel),
      getRepository: () => ({ delete: deleteSpy, restore: restoreSpy }),
    };
    const registry = new AdminRegistry();
    registry.registerBulkAction('bulk-delete', { label: 'Delete', models: '*', handler: async () => {} });
    registry.registerBulkAction('bulk-restore', { label: 'Restore', models: '*', handler: async () => {} });
    const { bulkActionHandler } = createExtensionApiHandlers({ db, registry });

    const res1 = createMockRes();
    await bulkActionHandler(
      { params: { model: 'AuditLog', actionId: 'bulk-delete' }, body: { ids: [1, 2] } },
      res1
    );
    expect(res1.statusCode).toBe(403);
    expect(deleteSpy).not.toHaveBeenCalled();

    const res2 = createMockRes();
    await bulkActionHandler(
      { params: { model: 'Invoice', actionId: 'bulk-delete' }, body: { ids: [1] } },
      res2
    );
    expect(res2.statusCode).toBe(403);
    expect(deleteSpy).not.toHaveBeenCalled();

    const res3 = createMockRes();
    await bulkActionHandler(
      { params: { model: 'Invoice', actionId: 'bulk-restore' }, body: { ids: [1] } },
      res3
    );
    expect(res3.statusCode).toBe(403);
    expect(restoreSpy).not.toHaveBeenCalled();
  });

  it('blocks restoreRecordHandler when model is readOnly or permissions.edit === false', async () => {
    const restoreSpy = vi.fn();
    const model = {
      name: 'Order',
      primaryKey: 'id',
      softDelete: true,
      admin: { enabled: true, permissions: { edit: false } },
    };
    const db = {
      getAllModels: () => [model],
      getModel: (n) => (n === 'Order' ? model : null),
      getRepository: () => ({ restore: restoreSpy }),
    };

    const { restoreRecordHandler } = createApiHandlers({ db });
    const res = createMockRes();
    await restoreRecordHandler({ params: { model: 'Order', id: '42' } }, res);
    expect(res.statusCode).toBe(403);
    expect(restoreSpy).not.toHaveBeenCalled();
  });

  it('enforces widget.permission in widgetDataHandler', async () => {
    const registry = new AdminRegistry();
    registry.registerWidget('revenue', {
      title: 'Revenue',
      permission: 'admin',
      dataLoader: async () => ({ total: 9999 }),
    });
    const { widgetDataHandler } = createExtensionApiHandlers({ db: {}, registry });

    const deniedRes = createMockRes();
    await widgetDataHandler(
      { params: { widgetId: 'revenue', id: 'revenue' }, query: {}, session: { adminUser: { id: 2, role: 'viewer' } } },
      deniedRes
    );
    expect(deniedRes.statusCode).toBe(403);

    const allowedRes = createMockRes();
    await widgetDataHandler(
      { params: { widgetId: 'revenue', id: 'revenue' }, query: {}, session: { adminUser: { id: 1, role: 'superadmin' } } },
      allowedRes
    );
    expect(allowedRes.statusCode).toBe(200);
    expect(allowedRes.body).toEqual({ data: { total: 9999 } });
  });

  it('strips protected runtime keys in settingsUpdateHandler', async () => {
    const registry = new AdminRegistry();
    Object.assign(registry.settings, { siteName: 'Old', uploadUrl: '/safe', adminPath: '/_admin' });
    const { settingsUpdateHandler } = createExtensionApiHandlers({ db: {}, registry });

    const res = createMockRes();
    await settingsUpdateHandler(
      {
        body: {
          siteName: 'New',
          uploadUrl: 'https://evil.example/upload',
          adminPath: '/hacked',
          sessionSecret: 'stolen',
          __proto__: { polluted: true },
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    const updated = registry.settings;
    expect(updated.siteName).toBe('New');
    expect(updated.uploadUrl).toBe('/safe');
    expect(updated.adminPath).toBe('/_admin');
    expect(updated.sessionSecret).toBeUndefined();
    expect(({}).polluted).toBeUndefined();
  });

  it('quickEditHandler and batchEditHandler reject hidden fields, sanitize richText, and run beforeUpdate/afterUpdate hooks', async () => {
    const beforeSpy = vi.fn(({ data }) => {
      data.hooked = true;
    });
    const afterSpy = vi.fn();
    const updateSpy = vi.fn(async (id, data) => ({ id, ...data }));

    const model = defineModel({
      name: 'Post',
      table: 'posts',
      hidden: ['passwordHash'],
      schema: {
        id: zdb.id(),
        title: zdb.string(),
        bio: zdb.text().optional(),
        passwordHash: zdb.string().optional(),
      },
      admin: {
        enabled: true,
        customFields: {
          bio: { type: 'rich-text' },
        },
      },
    });
    const db = {
      getAllModels: () => [model],
      getModel: (n) => (n === 'Post' ? model : null),
      getRepository: () => ({
        findById: async (id) => ({ id, title: 'Old' }),
        update: updateSpy,
      }),
    };
    const registry = new AdminRegistry();
    registry.registerHook('beforeUpdate', beforeSpy);
    registry.registerHook('afterUpdate', afterSpy);

    const { quickEditHandler, batchEditHandler } = createApiHandlers({ db, registry });

    const hiddenRes = createMockRes();
    await quickEditHandler(
      { params: { model: 'Post', id: '1' }, body: { passwordHash: 'pwn' } },
      hiddenRes
    );
    expect(hiddenRes.statusCode).toBe(403);
    expect(updateSpy).not.toHaveBeenCalled();

    const rtRes = createMockRes();
    await quickEditHandler(
      {
        params: { model: 'Post', id: '1' },
        body: { bio: '<p>Hello</p><script>alert(1)</script>' },
      },
      rtRes
    );
    expect(rtRes.statusCode).toBe(200);
    expect(beforeSpy).toHaveBeenCalledTimes(1);
    expect(afterSpy).toHaveBeenCalledTimes(1);
    const savedArg = updateSpy.mock.calls[0][1];
    expect(savedArg.bio).not.toContain('<script>');
    expect(savedArg.hooked).toBe(true);

    updateSpy.mockClear();
    beforeSpy.mockClear();
    afterSpy.mockClear();
    const batchRes = createMockRes();
    await batchEditHandler(
      {
        params: { model: 'Post' },
        body: {
          updates: [
            {
              id: '1',
              changes: {
                passwordHash: 'pwn',
                bio: '<b>Ok</b><img src=x onerror=alert(1)>',
              },
            },
          ],
        },
      },
      batchRes
    );
    expect(batchRes.statusCode).toBe(200);
    expect(beforeSpy).toHaveBeenCalledTimes(1);
    expect(afterSpy).toHaveBeenCalledTimes(1);
    const batchSaved = updateSpy.mock.calls[0][1];
    expect(batchSaved.passwordHash).toBeUndefined();
    expect(batchSaved.bio).not.toContain('onerror');
  });

  it('enforces page.permission in custom-pages getPageData and executePageAction', async () => {
    const registry = new AdminRegistry();
    const mod = createCustomPageApiHandlers({ db: {}, registry });
    registry.registerPage('secret-page', {
      title: 'Secret',
      path: '/secret',
      permission: 'admin',
      dataLoader: async () => ({ secret: 123 }),
      actions: { run: async () => ({ ok: true }) },
    });

    const r1 = createMockRes();
    await mod.getPageData(
      { params: { pageId: 'secret-page', id: 'secret-page' }, query: {}, session: { adminUser: { id: 5, role: 'editor' } } },
      r1
    );
    expect(r1.statusCode).toBe(403);

    const r2 = createMockRes();
    await mod.executePageAction(
      {
        params: { pageId: 'secret-page', id: 'secret-page', action: 'run' },
        body: {},
        session: { adminUser: { id: 5, role: 'editor' } },
      },
      r2
    );
    expect(r2.statusCode).toBe(403);

    const r3 = createMockRes();
    await mod.getPageData(
      { params: { pageId: 'secret-page', id: 'secret-page' }, query: {}, session: { adminUser: { id: 1, role: 'admin' } } },
      r3
    );
    expect(r3.statusCode).toBe(200);
    expect(r3.body).toEqual({ data: { secret: 123 } });
  });

  it('does not double-hash $scrypt$ password hashes in user-management', async () => {
    const scryptHash = '$scrypt$16384$8$1$abc$def';
    const updateSpy = vi.fn(async (_id, data) => ({ id: 1, ...data }));
    const db = {
      getModel: () => ({ name: 'AdminUser', table: 'admin_users', schema: {} }),
      getRepository: () => ({
        findById: async () => ({ id: 1, email: 'a@b.com', role: 'editor' }),
        update: updateSpy,
      }),
    };
    const mod = createUserManagementApiHandlers({ db, config: { userModel: 'AdminUser' } });

    const res = createMockRes();
    await mod.updateUser(
      {
        params: { id: '1' },
        body: { password: scryptHash },
        session: { adminUser: { id: 99, role: 'superadmin' } },
      },
      res
    );
    expect(res.statusCode).toBe(200);
    expect(updateSpy.mock.calls[0][1].password).toBe(scryptHash);
  });
});

describe('Audit Wave-9: ORM Cache, Driver Diagnostics & Built-in Services', () => {
  it('createDatabase does not throw ReferenceError: driverMap is not defined on missing client', () => {
    expect(() => createDatabase({ client: 'nonexistent-driver-xyz' })).not.toThrow(/driverMap/);
  });

  it('exchange.export uses repo.query().where(where).limit(limit).list()', async () => {
    const listSpy = vi.fn(async () => [{ id: 1, status: 'active' }]);
    const limitSpy = vi.fn(() => ({ list: listSpy }));
    const whereSpy = vi.fn(() => ({ limit: limitSpy }));
    const db = {
      getModel: () => ({ name: 'Order', table: 'orders' }),
      getRepository: () => ({
        query: () => ({ where: whereSpy, limit: limitSpy, list: listSpy }),
      }),
    };
    const services = createExchangeServices({ db });
    const out = await services['exchange.export'].handler(
      { model: 'Order', format: 'json', where: { status: 'active' }, limit: 10 },
      { db }
    );
    expect(whereSpy).toHaveBeenCalledWith({ status: 'active' });
    expect(limitSpy).toHaveBeenCalledWith(10);
    expect(out.rowCount ?? out.count).toBe(1);
  });

  it('system.health, system.cache-flush, and system.info use actual CacheLayer and Database APIs', async () => {
    const invalidateModelSpy = vi.fn(async () => 3);
    const db = {
      getAllModels: () => [{ name: 'User' }, { name: 'Post' }],
      cache: {
        getMetrics: () => ({ hits: 10, misses: 2 }),
        invalidateModel: invalidateModelSpy,
        purge: vi.fn(async () => {}),
      },
      knex: { raw: async () => 1 },
    };
    const services = createSystemServices({ db });

    const health = await services['system.health'].handler({}, { db });
    expect(health.cache).toEqual({ hits: 10, misses: 2 });

    const flushed = await services['system.cache-flush'].handler({ scope: 'all', model: 'User' }, { db });
    expect(invalidateModelSpy).toHaveBeenCalledWith('User');
    expect(flushed.ormCachePurged).toBe(true);

    const info = await services['system.info'].handler({}, { db });
    expect(info.models).toEqual(['User', 'Post']);
  });

  it('scopeFingerprint includes userRole so different roles get isolated cache keys', () => {
    const fpAdmin = scopeFingerprint({ tenantId: 't1', user: { id: 1, role: 'admin' } });
    const fpGuest = scopeFingerprint({ tenantId: 't1', user: { id: 1, role: 'guest' } });
    expect(fpAdmin.userRole).toBe('admin');
    expect(fpGuest.userRole).toBe('guest');
    expect(fpAdmin).not.toEqual(fpGuest);
  });

  it('ORM CacheLayer tags eager-loaded related models and bypasses cache when related model has RLS', async () => {
    const Author = defineModel({
      name: 'Author',
      table: 'authors',
      cache: { strategy: 'smart' },
      rls: { read: () => true },
      schema: { id: zdb.id(), name: zdb.string() },
    });
    const Tag = defineModel({
      name: 'Tag',
      table: 'tags',
      cache: { strategy: 'smart' },
      schema: { id: zdb.id(), label: zdb.string() },
    });
    const Article = defineModel({
      name: 'Article',
      table: 'articles',
      cache: { strategy: 'smart' },
      schema: { id: zdb.id(), authorId: zdb.integer(), tagId: zdb.integer() },
      relations: {
        author: { type: 'belongsTo', model: 'Author', foreignKey: 'authorId' },
        tag: { type: 'belongsTo', model: 'Tag', foreignKey: 'tagId' },
      },
    });
    const models = new Map([
      ['Author', Author],
      ['Tag', Tag],
      ['Article', Article],
    ]);
    const cacheLayer = new OrmCacheLayer(
      { enabled: true },
      { getModel: (name) => models.get(name) || null }
    );

    const tags = cacheLayer.buildReadTags(Article, 'smart', 'collection', null, ['tag']);
    expect(tags).toContain('model:Tag');
    expect(tags).toContain('table:tags');

    expect(cacheLayer.shouldBypassRead(Article, null, ['tag'])).toBe(false);
    expect(cacheLayer.shouldBypassRead(Article, null, ['author'])).toBe(true);
  });
});

describe('Audit Wave-9: Client Runtime Security, Fragments, Forms & DevTool', () => {
  let domEnv = null;

  afterEach(() => {
    if (domEnv) {
      domEnv.restore();
      domEnv = null;
    }
  });

  it('datastar data-w-attr:* blocks data:image/svg+xml, data:application/xhtml+xml, and object[data]', () => {
    domEnv = createMiniDomEnvironment();
    const doc = domEnv.document;
    const root = doc.createElement('div');
    const a1 = doc.createElement('a');
    a1.setAttribute('data-w-attr:href', 'svgUrl');
    const o1 = doc.createElement('object');
    o1.setAttribute('data-w-attr:data', 'jsUrl');
    const a2 = doc.createElement('a');
    a2.setAttribute('data-w-attr:href', 'xhtmlUrl');
    const a3 = doc.createElement('a');
    a3.setAttribute('data-w-attr:href', 'safeUrl');
    root.appendChild(a1);
    root.appendChild(o1);
    root.appendChild(a2);
    root.appendChild(a3);
    doc.body.appendChild(root);

    const adapter = createDatastarAdapter();
    const { state } = adapter.createIsolatedControllerState('test:1', {
      svgUrl: 'data:image/svg+xml,<svg onload=alert(1)>',
      jsUrl: 'javascript:alert(1)',
      xhtmlUrl: 'data:application/xhtml+xml,<html/>',
      safeUrl: 'https://webspresso.dev',
    });

    const cleanup = adapter.bindControllerDom({
      instanceId: 'test:1',
      rootEl: root,
      state,
      isConnected: () => true,
      invokeAction: () => {},
    });
    expect(a1.getAttribute('href')).toBeNull();
    expect(o1.getAttribute('data')).toBeNull();
    expect(a2.getAttribute('href')).toBeNull();
    expect(a3.getAttribute('href')).toBe('https://webspresso.dev');
    if (typeof cleanup === 'function') cleanup();
  });

  it('server-fragments stops immediately when middleware sends a response and deduplicates nested child fragments', async () => {
    const loadSpy = vi.fn(async () => ({ ok: true }));
    const res1 = createMockRes();
    const result = await executeAndRenderFragment({
      name: 'protected',
      fragmentDef: {
        template: 'partials/protected.njk',
        middleware: [
          (_req, res) => {
            res.status(401).json({ error: 'Unauthorized' });
          },
        ],
        load: loadSpy,
      },
      instanceId: 'protected:default',
      pagePath: '/demo',
      rawInput: {},
      req: {},
      res: res1,
      ctx: {},
      nunjucksEnv: { render: () => '<div>ok</div>' },
    });
    expect(result.headersSent).toBe(true);
    expect(res1.statusCode).toBe(401);
    expect(loadSpy).not.toHaveBeenCalled();

    const parentLoad = vi.fn(async () => ({}));
    const childLoad = vi.fn(async () => ({ count: 7 }));
    const nunjucksEnv = {
      render(tpl, ctx) {
        if (tpl === 'partials/parent.njk') {
          return `<section>${ctx.fsy.fragment('child')}</section>`;
        }
        return `<span>${ctx.count}</span>`;
      },
    };
    const handler = createFragmentRefreshHandler({
      getPageEntries: () => [
        {
          routePath: '/demo',
          pageMod: {
            fragments: {
              parent: { template: 'partials/parent.njk', load: parentLoad },
              child: { template: 'partials/child.njk', load: childLoad },
            },
          },
        },
      ],
      nunjucksEnv,
    });
    const req = {
      method: 'POST',
      headers: {},
      body: {
        pagePath: '/demo',
        fragments: [
          { name: 'parent', instanceId: 'parent:default' },
          { name: 'child', instanceId: 'child:default' },
        ],
      },
    };
    const res2 = createMockRes();
    const nextSpy = vi.fn();
    await handler(req, res2, nextSpy);
    expect(nextSpy).not.toHaveBeenCalled();
    expect(res2.statusCode).toBe(200);
    expect(parentLoad).toHaveBeenCalledTimes(1);
    expect(childLoad).toHaveBeenCalledTimes(1);
  });

  it('forms.js blocks double submits during async confirmation', async () => {
    domEnv = createMiniDomEnvironment();
    const doc = domEnv.document;
    const form = doc.createElement('form');
    form.setAttribute('data-w-form', 'deleteForm');
    form.setAttribute('action', '/api/delete');
    form.setAttribute('method', 'POST');
    form.setAttribute('data-w-confirm', 'Delete item?');
    doc.body.appendChild(form);

    let resolveConfirm;
    const confirmSpy = vi.fn(
      () =>
        new Promise((r) => {
          resolveConfirm = r;
        })
    );
    const requestSpy = vi.fn(async () => ({ ok: true, data: { deleted: true } }));

    const fh = createFormHandle(form, {
      api: { request: requestSpy },
      confirm: confirmSpy,
    });

    const p1 = fh.submit();
    const p2 = fh.submit();
    const r2 = await p2;
    expect(r2).toEqual({ submitted: false, reason: 'pending' });
    expect(confirmSpy).toHaveBeenCalledTimes(1);

    resolveConfirm(true);
    await p1;
    expect(requestSpy).toHaveBeenCalledTimes(1);
    fh.destroy();
  });

  it('controller.js guards duplicate async confirm clicks and skips action if disconnected during confirm', async () => {
    domEnv = createMiniDomEnvironment();
    const doc = domEnv.document;

    const root = doc.createElement('div');
    root.setAttribute('data-w-controller', 'confirmCtrl');
    const btn = doc.createElement('button');
    btn.setAttribute('data-w-click', 'remove');
    btn.setAttribute('data-w-confirm', 'Really remove?');
    root.appendChild(btn);
    doc.body.appendChild(root);

    let resolveConfirm;
    const confirmSpy = vi.fn(
      () =>
        new Promise((r) => {
          resolveConfirm = r;
        })
    );
    const removeSpy = vi.fn();

    const datastar = createDatastarAdapter();
    const ctrlRuntime = createControllerRuntime({
      api: { request: vi.fn() },
      datastar,
      confirm: confirmSpy,
    });
    ctrlRuntime.register(
      'confirmCtrl',
      defineController({
        actions: { remove: removeSpy },
      })
    );
    ctrlRuntime.mountSubtree(doc.body);

    btn.dispatchEvent({ type: 'click', target: btn, preventDefault() {} });
    btn.dispatchEvent({ type: 'click', target: btn, preventDefault() {} });
    expect(confirmSpy).toHaveBeenCalledTimes(1);

    ctrlRuntime.destroyAll();
    resolveConfirm(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(removeSpy).not.toHaveBeenCalled();
  });

  it('devtool.js returns structured network snapshot without runtime.debug and restores recordEvent on destroy', () => {
    domEnv = createMiniDomEnvironment();

    const origRecordEvent = vi.fn();
    global.window.__REDUX_DEVTOOLS_EXTENSION__ = {
      connect: () => ({
        init: vi.fn(),
        send: vi.fn(),
      }),
    };

    const runtimeWithDebug = {
      controllers: { getActiveInstances: () => [] },
      fragments: { getInstances: () => [] },
      debug: {
        getSnapshot: () => ({
          activeRequests: [],
          causalChains: [],
          fragmentTimings: [],
          events: [],
          logs: [{ level: 'info', msg: 'hello' }],
        }),
        recordEvent: origRecordEvent,
      },
    };

    const dt1 = mountDevtool(runtimeWithDebug, { open: true });
    expect(runtimeWithDebug.debug.recordEvent).not.toBe(origRecordEvent);
    dt1.destroy();
    expect(runtimeWithDebug.debug.recordEvent).toBe(origRecordEvent);

    const runtimeNoDebug = {
      controllers: { getActiveInstances: () => [] },
      fragments: { getInstances: () => [] },
    };
    const dt2 = mountDevtool(runtimeNoDebug, { open: true });
    expect(() => dt2.open()).not.toThrow();
    dt2.destroy();
  });
});
