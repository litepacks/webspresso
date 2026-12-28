/**
 * Wire ModelEvents to ORM cache invalidation
 * Supports multiple DB/cache layers (e.g. tests); each layer receives mutation events.
 * @module core/orm/cache/listeners
 */

const { ModelEvents, Hooks } = require('../events');
const modelModule = require('../model');

/** @type {Set<import('./layer').OrmCacheLayer>} */
const layers = new Set();
let hooked = false;
let unsubs = [];

/**
 * @param {import('./layer').OrmCacheLayer} cacheLayer
 */
function registerOrmCacheListeners(cacheLayer) {
  layers.add(cacheLayer);
  if (hooked) return;
  hooked = true;

  /**
   * @param {*} record
   * @param {import('../events').EventContext} ctx
   * @param {'create'|'update'|'delete'|'restore'} op
   */
  function handleMutation(record, ctx, op) {
    const modelName = ctx.model;
    const model = modelModule.getModel(modelName);
    if (!model) return;

    for (const layer of layers) {
      if (!layer.strategyFor(model)) continue;
      const strat = layer.strategyFor(model);
      const tags = layer.tagsForMutation(model, strat, op, record);
      layer.scheduleInvalidate(ctx.trx, tags);
    }
  }

  const onAfterCreate = (record, ctx) => {
    handleMutation(record, ctx, 'create');
  };
  const onAfterUpdate = (record, ctx) => {
    handleMutation(record, ctx, 'update');
  };
  const onAfterDelete = (record, ctx) => {
    handleMutation(record, ctx, 'delete');
  };
  const onAfterRestore = (record, ctx) => {
    handleMutation(record, ctx, 'restore');
  };

  onAfterCreate._isOrmCacheListener = true;
  onAfterUpdate._isOrmCacheListener = true;
  onAfterDelete._isOrmCacheListener = true;
  onAfterRestore._isOrmCacheListener = true;

  unsubs = [
    ModelEvents.on(`*.${Hooks.AFTER_CREATE}`, onAfterCreate),
    ModelEvents.on(`*.${Hooks.AFTER_UPDATE}`, onAfterUpdate),
    ModelEvents.on(`*.${Hooks.AFTER_DELETE}`, onAfterDelete),
    ModelEvents.on(`*.${Hooks.AFTER_RESTORE}`, onAfterRestore),
  ];
}

/**
 * @param {import('./layer').OrmCacheLayer} cacheLayer
 */
function unregisterOrmCacheListeners(cacheLayer) {
  layers.delete(cacheLayer);
  if (layers.size === 0 && hooked) {
    for (const unsub of unsubs) {
      if (typeof unsub === 'function') unsub();
    }
    unsubs = [];
    hooked = false;
  }
}

function _resetForTesting() {
  for (const unsub of unsubs) {
    if (typeof unsub === 'function') unsub();
  }
  unsubs = [];
  layers.clear();
  hooked = false;
}

module.exports = {
  registerOrmCacheListeners,
  unregisterOrmCacheListeners,
  _resetForTesting,
};
