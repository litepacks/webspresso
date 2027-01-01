import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createApp, createCustomTemplateAdapter, createNunjucksAdapter } = require('../../index');
const {
  normalizeRelationManagers,
  createInlineAndRelationHandlers,
} = require('../../plugins/admin-panel/handlers/inlines-and-relations');
const {
  normalizeActionModal,
  validateActionModalInput,
  createBulkAndActionHandlers,
} = require('../../plugins/admin-panel/handlers/bulk-and-actions');

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

describe('Pluggable TemplateEngineAdapter (Part C)', () => {
  it('exposes default Nunjucks adapter as app.templateEngine with full backward compatibility', () => {
    const { app, nunjucksEnv, templateEngine } = createApp({
      pagesDir: './tests/fixtures/empty-pages',
    });

    expect(templateEngine).toBeDefined();
    expect(templateEngine.name).toBe('nunjucks');
    expect(templateEngine.extensions).toEqual(['.njk']);
    expect(templateEngine.raw).toBe(nunjucksEnv);
    expect(app.templateEngine).toBe(templateEngine);
  });

  it('supports a custom pluggable TemplateEngineAdapter via createApp({ templateEngine })', () => {
    const custom = createCustomTemplateAdapter({
      name: 'mini-eta',
      extensions: ['.eta'],
      render(name, ctx) {
        return `<mini-eta template="${name}">${ctx.title || ''}</mini-eta>`;
      },
      renderString(src, ctx) {
        return src.replace('{{name}}', ctx.name || '');
      },
    });

    custom.addGlobal('siteName', 'Webspresso');
    custom.addFilter('upper', (s) => String(s).toUpperCase());

    const { app, templateEngine } = createApp({
      pagesDir: './tests/fixtures/empty-pages',
      templateEngine: custom,
    });

    expect(app.templateEngine).toBe(custom);
    expect(templateEngine.name).toBe('mini-eta');
    expect(templateEngine.render('home.eta', { title: 'Hello' })).toBe(
      '<mini-eta template="home.eta">Hello</mini-eta>'
    );
    expect(templateEngine.renderString('Hi {{name}}', { name: 'World' })).toBe('Hi World');
    expect(templateEngine.getFilter('upper')('ok')).toBe('OK');
  });

  it('validates custom adapter contract cleanly', () => {
    expect(() => createCustomTemplateAdapter(null)).toThrow(/specification object/);
    expect(() => createCustomTemplateAdapter({ name: 'broken' })).toThrow(/must implement render/);
    expect(typeof createNunjucksAdapter).toBe('function');
  });
});

describe('Admin Panel Modernization: Relation Managers & Action Modals (Part B)', () => {
  it('normalizes declarative relationManagers and enforces canCreate/canEdit/canDelete permissions', async () => {
    const OrderModel = {
      name: 'Order',
      table: 'orders',
      primaryKey: 'id',
      relations: {
        items: { type: 'hasMany', model: 'OrderItem', foreignKey: 'order_id' },
      },
      admin: {
        enabled: true,
        relationManagers: [
          {
            relation: 'items',
            title: 'Line Items',
            columns: ['sku', 'qty', 'price'],
            canCreate: false,
            defaultSort: { column: 'id', direction: 'desc' },
          },
        ],
      },
    };
    const OrderItemModel = {
      name: 'OrderItem',
      table: 'order_items',
      primaryKey: 'id',
      hidden: ['internal_cost'],
      admin: { enabled: true },
    };

    const managers = normalizeRelationManagers(OrderModel);
    expect(managers).toHaveLength(1);
    expect(managers[0]).toMatchObject({
      id: 'items',
      relation: 'items',
      model: 'OrderItem',
      title: 'Line Items',
      foreignKey: 'order_id',
      columns: ['sku', 'qty', 'price'],
      canCreate: false,
      canEdit: true,
      canDelete: true,
    });

    const mockFind = vi.fn(async () => [{ id: 1, order_id: 10, sku: 'A1', internal_cost: 5 }]);
    const mockOrderBy = vi.fn(() => ({ find: mockFind }));
    const mockWhere = vi.fn(() => ({ orderBy: mockOrderBy, find: mockFind }));
    const db = {
      getRepository: () => ({
        query: () => ({ where: mockWhere }),
        create: vi.fn(),
      }),
    };
    const getModelFromDb = (n) => (n === 'Order' ? OrderModel : n === 'OrderItem' ? OrderItemModel : null);

    const { inlineListHandler, inlineCreateHandler } = createInlineAndRelationHandlers({ db, getModelFromDb });

    // List via relationManager name ('items') applies defaultSort and strips hidden columns
    const listRes = createMockRes();
    await inlineListHandler({ params: { model: 'Order', id: '10', inlineModel: 'items' } }, listRes);
    expect(listRes.statusCode).toBe(200);
    expect(mockOrderBy).toHaveBeenCalledWith('id', 'desc');
    expect(listRes.body.data).toEqual([{ id: 1, order_id: 10, sku: 'A1' }]);

    // Create blocked by canCreate: false
    const createRes = createMockRes();
    await inlineCreateHandler(
      { params: { model: 'Order', id: '10', inlineModel: 'items' }, body: { sku: 'B2' } },
      createRes
    );
    expect(createRes.statusCode).toBe(403);
  });

  it('normalizes and validates declarative action.modal fields before invoking action handler', async () => {
    const modalSchema = {
      title: 'Refund Orders',
      description: 'Specify refund reason and percentage',
      confirmLabel: 'Issue Refund',
      fields: [
        { name: 'reason', label: 'Reason', type: 'text', required: true },
        { name: 'percent', label: 'Percent', type: 'number', default: 100 },
        { name: 'notify', label: 'Notify customer', type: 'boolean', default: true },
      ],
    };

    const normalized = normalizeActionModal(modalSchema);
    expect(normalized.title).toBe('Refund Orders');
    expect(normalized.fields).toHaveLength(3);

    // Missing required field fails cleanly with fieldErrors
    const bad = validateActionModalInput(modalSchema, { percent: '50' });
    expect(bad.valid).toBe(false);
    expect(bad.fieldErrors.reason).toContain('required');

    // Valid input coerces number & boolean and applies defaults
    const good = validateActionModalInput(modalSchema, { reason: 'Damaged', percent: '50' });
    expect(good.valid).toBe(true);
    expect(good.input).toEqual({ reason: 'Damaged', percent: 50, notify: true });

    // End-to-end modelActionHandler enforcement
    const handlerSpy = vi.fn(async ({ ids, input }) => ({ refunded: ids.length, reason: input.reason, percent: input.percent }));
    const OrderModel = {
      name: 'Order',
      primaryKey: 'id',
      admin: {
        enabled: true,
        actions: [{ id: 'refund', label: 'Refund', modal: modalSchema, handler: handlerSpy }],
      },
    };
    const db = { getRepository: () => ({}) };
    const { modelActionHandler } = createBulkAndActionHandlers({
      db,
      registry: null,
      getModelFromDb: () => OrderModel,
      hasColumn: () => true,
      mutateRichTextFieldsInBody: () => {},
    });

    const errRes = createMockRes();
    await modelActionHandler({ params: { model: 'Order', actionId: 'refund' }, body: { ids: [1, 2], input: {} } }, errRes);
    expect(errRes.statusCode).toBe(422);
    expect(errRes.body.fieldErrors.reason).toBeDefined();
    expect(handlerSpy).not.toHaveBeenCalled();

    const okRes = createMockRes();
    await modelActionHandler(
      { params: { model: 'Order', actionId: 'refund' }, body: { ids: [1, 2], input: { reason: 'Duplicate', percent: '25' } } },
      okRes
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toEqual({ success: true, refunded: 2, reason: 'Duplicate', percent: 25 });
  });
});
