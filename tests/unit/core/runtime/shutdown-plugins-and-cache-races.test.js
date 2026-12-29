'use strict';

import { describe, it, expect, vi } from 'vitest';
import http from 'http';

const { ShutdownManager, NodeHttpAdapter } = require('../../../../core/shutdown');
const { createTaggedLruCache } = require('../../../../core/cache');
const { createPluginManager } = require('../../../../core/plugins/plugin-manager');

describe('Wave 2 — WI-CORE-1: 3-Phase Shutdown & NodeHttpAdapter.forceClose()', () => {
  it('executes strict 3-phase order: stop accept + pre-drain -> drain -> post-drain -> hooks', async () => {
    const events = [];
    let resolveDrain;
    const drainPromise = new Promise((r) => {
      resolveDrain = r;
    });

    const adapter = {
      closeIdleConnections: vi.fn(() => events.push('adapter:closeIdle')),
      close: vi.fn(() => {
        events.push('adapter:close:start');
        return drainPromise.then(() => {
          events.push('adapter:close:drained');
        });
      }),
      forceClose: vi.fn(() => events.push('adapter:forceClose')),
    };

    const manager = new ShutdownManager({
      mode: 'graceful',
      timeout: 2000,
      logger: null,
      exitOnSignal: false,
    });
    manager.registerAdapter(adapter);

    manager.registerDisposer('pre-1', async () => {
      events.push('pre-drain:1');
    }, { phase: 'pre-drain' });

    manager.registerDisposer('pre-2', async () => {
      events.push('pre-drain:2');
      // Simulate closing long-lived SSE stream so HTTP drain can finish
      setTimeout(() => resolveDrain(), 10);
    }, { phase: 'pre-drain' });

    manager.registerDisposer('post-1', async () => {
      events.push('post-drain:1');
    }); // default phase is 'post-drain'

    manager.registerDisposer('post-2', async () => {
      events.push('post-drain:2');
    }, { phase: 'post-drain' });

    manager.onShutdown(async () => {
      events.push('hook:1');
    });

    await manager.close('test');

    expect(events).toEqual([
      'adapter:closeIdle',
      'adapter:close:start',
      'pre-drain:2',
      'pre-drain:1',
      'adapter:closeIdle',
      'adapter:close:drained',
      'post-drain:2',
      'post-drain:1',
      'hook:1',
    ]);
    expect(adapter.forceClose).not.toHaveBeenCalled();
  });

  it('keeps DB (post-drain) alive during in-flight HTTP request while pre-drain closes SSE stream', async () => {
    let dbClosed = false;
    let requestSawOpenDb = false;
    let sseRes = null;
    let resolveInFlightStarted;
    let resolveSseStarted;
    const inFlightStarted = new Promise((r) => { resolveInFlightStarted = r; });
    const sseStarted = new Promise((r) => { resolveSseStarted = r; });

    const server = http.createServer(async (req, res) => {
      if (req.url === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': connected\n\n');
        sseRes = res;
        resolveSseStarted();
        return;
      }
      resolveInFlightStarted();
      await new Promise((r) => setTimeout(r, 40));
      requestSawOpenDb = !dbClosed;
      res.writeHead(200, { connection: 'close' });
      res.end(dbClosed ? 'db-closed' : 'ok');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const adapter = new NodeHttpAdapter(server);
    const manager = new ShutdownManager({
      mode: 'graceful',
      timeout: 2000,
      logger: null,
      exitOnSignal: false,
    });
    manager.registerAdapter(adapter);

    // Pre-drain disposer closes open SSE streams
    manager.registerDisposer('sse-hub', () => {
      if (sseRes && !sseRes.writableEnded) {
        sseRes.end();
      }
    }, { phase: 'pre-drain' });

    // Post-drain disposer closes DB pool only after active requests finish
    manager.registerDisposer('db-pool', () => {
      dbClosed = true;
    }, { phase: 'post-drain' });

    // Open SSE stream + in-flight HTTP request
    const sseReq = http.get(`http://127.0.0.1:${port}/sse`, (res) => {
      res.resume();
    });
    sseReq.on('error', () => {});

    let workBody = '';
    const workDone = new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/work`, (res) => {
        res.on('data', (c) => { workBody += c; });
        res.on('end', resolve);
      });
      req.on('error', reject);
    });

    await Promise.all([sseStarted, inFlightStarted]);

    const closeStart = Date.now();
    const closePromise = manager.close('sigterm');
    await Promise.all([workDone, closePromise]);
    const closeDuration = Date.now() - closeStart;

    expect(workBody).toBe('ok');
    expect(requestSawOpenDb).toBe(true);
    expect(dbClosed).toBe(true);
    expect(server.listening).toBe(false);
    expect(closeDuration).toBeLessThan(1000);
  });

  it('registerDisposer returns an idempotent unregister() handle and supports unregisterDisposer(nameOrFn)', async () => {
    const called = [];
    const manager = new ShutdownManager({ logger: null, exitOnSignal: false });

    const fnShared1 = () => called.push('shared-1');
    const fnShared2 = () => called.push('shared-2');
    const fnByRef = () => called.push('by-ref');
    const fnByName = () => called.push('by-name');
    const fnKept = () => called.push('kept');

    const unreg1 = manager.registerDisposer('shared', fnShared1);
    manager.registerDisposer('shared', fnShared2);
    manager.registerDisposer('ref-plugin', fnByRef);
    manager.registerDisposer('remove-me', fnByName);
    manager.registerDisposer(fnKept, { name: 'object-overload', phase: 'pre-drain' });

    // Unregister only the first 'shared' disposer via handle
    expect(unreg1()).toBe(true);
    expect(unreg1()).toBe(false); // idempotent

    // Unregister by function reference
    expect(manager.unregisterDisposer(fnByRef)).toBe(true);
    expect(manager.unregisterDisposer(fnByRef)).toBe(false);

    // Unregister by name
    expect(manager.unregisterDisposer('remove-me')).toBe(true);
    expect(manager.unregisterDisposer('non-existent')).toBe(false);

    await manager.close('test');

    expect(called).toEqual(['kept', 'shared-2']);
  });

  it('NodeHttpAdapter.forceClose() always calls server.close() before closeAllConnections() and socket destruction', () => {
    const order = [];
    const fakeSocket = {
      destroyed: false,
      destroy: vi.fn(function () {
        order.push('socket.destroy');
        this.destroyed = true;
      }),
      once: vi.fn(),
      removeListener: vi.fn(),
    };

    const fakeServer = {
      listening: true,
      on: vi.fn(),
      removeListener: vi.fn(() => order.push('server.removeListener')),
      close: vi.fn((cb) => {
        order.push('server.close');
        if (cb) cb();
      }),
      closeAllConnections: vi.fn(() => {
        order.push('server.closeAllConnections');
      }),
    };

    const adapter = new NodeHttpAdapter(fakeServer);
    adapter._trackSocket(fakeSocket);

    adapter.forceClose();

    expect(fakeServer.close).toHaveBeenCalledTimes(1);
    expect(fakeServer.closeAllConnections).toHaveBeenCalledTimes(1);
    expect(fakeSocket.destroy).toHaveBeenCalledTimes(1);
    expect(order.indexOf('server.close')).toBe(0);
    expect(order.indexOf('server.closeAllConnections')).toBe(1);
    expect(order.indexOf('socket.destroy')).toBe(2);
    expect(order.indexOf('server.removeListener')).toBeGreaterThan(2);
  });

  it('NodeHttpAdapter.forceClose() stops a real http.Server from listening and terminates hanging sockets', async () => {
    let resolveReq;
    const reqReceived = new Promise((r) => { resolveReq = r; });

    const server = http.createServer((_req, _res) => {
      resolveReq();
      // Intentionally hang
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const adapter = new NodeHttpAdapter(server);

    const clientErr = new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/hang`, () => {});
      req.on('error', resolve);
    });

    await reqReceived;
    adapter.forceClose();
    await adapter.close();
    await clientErr;

    expect(server.listening).toBe(false);
  });
});

describe('Wave 2 — WI-CORE-15: TaggedLruCache.getOrSet() Race Fixes', () => {
  it('does not populate stale value or tags if invalidateTag() runs while getOrSet() is in-flight', async () => {
    const cache = createTaggedLruCache({ maxEntries: 50 });
    let resolveLoader;
    const loaderGate = new Promise((r) => { resolveLoader = r; });

    const pending = cache.getOrSet(
      'user:1',
      async () => {
        await loaderGate;
        return { id: 1, name: 'Stale Alice' };
      },
      { tags: ['users', 'user:1'] }
    );

    // Mutation invalidates tag while loader is in-flight
    cache.invalidateTag('users');

    resolveLoader();
    const returned = await pending;

    // Caller still receives the resolved value, but cache must NOT be poisoned
    expect(returned).toEqual({ id: 1, name: 'Stale Alice' });
    expect(cache.has('user:1')).toBe(false);
    expect(cache.get('user:1')).toBeUndefined();
    expect(cache.hasTag('users')).toBe(false);
    expect(cache.hasTag('user:1')).toBe(false);
    expect(cache._tagEpochs.size).toBe(0);
  });

  it('does not populate stale value if invalidateTags() runs while getOrSet() is in-flight', async () => {
    const cache = createTaggedLruCache({ maxEntries: 50 });
    let resolveLoader;
    const loaderGate = new Promise((r) => { resolveLoader = r; });

    const pending = cache.getOrSet(
      'order:42',
      async () => {
        await loaderGate;
        return { id: 42, status: 'pending' };
      },
      { tags: ['orders', 'customer:7'] }
    );

    cache.invalidateTags(['other', 'customer:7']);
    resolveLoader();
    await pending;

    expect(cache.has('order:42')).toBe(false);
    expect(cache.hasTag('orders')).toBe(false);
    expect(cache.hasTag('customer:7')).toBe(false);
  });

  it('prevents post-invalidation caller from coalescing onto a stale in-flight loader', async () => {
    const cache = createTaggedLruCache({ maxEntries: 50 });
    let resolveV1;
    let resolveV2;
    const gateV1 = new Promise((r) => { resolveV1 = r; });
    const gateV2 = new Promise((r) => { resolveV2 = r; });

    const p1 = cache.getOrSet(
      'profile:1',
      async () => {
        await gateV1;
        return { version: 1 };
      },
      { tags: ['profiles'] }
    );

    // Invalidate while v1 is in-flight
    cache.invalidateTag('profiles');

    // Second caller arrives after invalidation while v1 is still in-flight
    const p2 = cache.getOrSet(
      'profile:1',
      async () => {
        await gateV2;
        return { version: 2 };
      },
      { tags: ['profiles'] }
    );

    // Resolve v2 first, then stale v1 finishes later
    resolveV2();
    const res2 = await p2;
    expect(res2).toEqual({ version: 2 });
    expect(cache.get('profile:1')).toEqual({ version: 2 });

    resolveV1();
    const res1 = await p1;
    expect(res1).toEqual({ version: 1 });

    // Stale v1 must NOT overwrite v2 or corrupt tags
    expect(cache.get('profile:1')).toEqual({ version: 2 });
    expect(cache.getKeysForTag('profiles')).toEqual(['profile:1']);
    expect(cache._tagEpochs.size).toBe(0);
  });

  it('does not clobber value or tags when set() overwrites a key while getOrSet() is in-flight', async () => {
    const cache = createTaggedLruCache({ maxEntries: 50 });
    let resolveLoader;
    const loaderGate = new Promise((r) => { resolveLoader = r; });

    const pending = cache.getOrSet(
      'item:1',
      async () => {
        await loaderGate;
        return 'old-value';
      },
      { tags: ['old-tag'] }
    );

    // Concurrent direct write with newer value and different tags
    cache.set('item:1', 'fresh-value', { tags: ['new-tag'] });

    resolveLoader();
    await pending;

    expect(cache.get('item:1')).toBe('fresh-value');
    expect(cache.hasTag('new-tag')).toBe(true);
    expect(cache.getKeysForTag('new-tag')).toEqual(['item:1']);
    expect(cache.hasTag('old-tag')).toBe(false);
  });

  it('does not repopulate cache if delete() or clear() occurs while getOrSet() is in-flight', async () => {
    const cache = createTaggedLruCache({ maxEntries: 50 });

    // delete() race
    let resolveDel;
    const delGate = new Promise((r) => { resolveDel = r; });
    const pDel = cache.getOrSet('k-del', async () => {
      await delGate;
      return 'stale-del';
    }, { tags: ['t-del'] });

    cache.delete('k-del');
    resolveDel();
    await pDel;
    expect(cache.has('k-del')).toBe(false);
    expect(cache.hasTag('t-del')).toBe(false);

    // clear() race
    let resolveClr;
    const clrGate = new Promise((r) => { resolveClr = r; });
    const pClr = cache.getOrSet('k-clr', async () => {
      await clrGate;
      return 'stale-clr';
    }, { tags: ['t-clr'] });

    cache.clear();
    resolveClr();
    await pClr;
    expect(cache.has('k-clr')).toBe(false);
    expect(cache.hasTag('t-clr')).toBe(false);
  });
});

describe('Wave 2 — WI-CORE-15: PluginManager Rollback & Disposer Hygiene', () => {
  it('never leaks disposers into ShutdownManager and reverts all partial registrations on async register() failure', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pm = createPluginManager();
    const shutdownManager = new ShutdownManager({ logger: null, exitOnSignal: false });
    const middlewares = { existingMw: () => 'orig' };
    const rollbackLog = [];

    // Pre-existing helper/filter to ensure overwritten entries are restored cleanly
    pm.addHelper('sharedHelper', () => 'original-helper', 'core');
    pm.addFilter('sharedFilter', (v) => `orig:${v}`, 'core');

    const failingPlugin = {
      name: 'broken-async-plugin',
      version: '1.0.0',
      api: { ping: () => 'pong' },
      csp: { 'script-src': ['https://bad.example.com'] },
      async setup() {
        return () => rollbackLog.push('setup-disposer');
      },
      async register(ctx) {
        ctx.onDispose(() => rollbackLog.push('register-disposer'));
        ctx.addHelper('brokenHelper', () => 'bad');
        ctx.addHelper('sharedHelper', () => 'overwritten');
        ctx.addFilter('brokenFilter', (v) => v);
        ctx.addFilter('sharedFilter', (v) => `bad:${v}`);
        ctx.addRequestHelper(() => ({ badReqHelper: true }));
        ctx.addRoute('GET', '/broken-route', () => {});
        ctx.registerClientController('brokenCtrl', '/tmp/broken.client.js');
        ctx.registerClientService('brokenSvc', '/tmp/broken.service.js');
        ctx.registerFragment('brokenFrag', { template: '<div>bad</div>' });
        ctx.middlewares.brokenMw = () => 'bad';
        ctx.middlewares.existingMw = () => 'tampered';
        throw new Error('register boom');
      },
    };

    await pm.register([failingPlugin], {
      shutdownManager,
      middlewares,
    });

    // Plugin & API removed
    expect(pm.hasPlugin('broken-async-plugin')).toBe(false);
    expect(pm.getPluginAPI('broken-async-plugin')).toBeUndefined();

    // Disposers ran in reverse during rollback and were NEVER leaked into ShutdownManager
    expect(rollbackLog).toEqual(['register-disposer', 'setup-disposer']);
    expect(pm.getDisposers()).toHaveLength(0);

    // ShutdownManager close must NOT re-run rolled-back disposers
    await shutdownManager.close('test');
    expect(rollbackLog).toEqual(['register-disposer', 'setup-disposer']);

    // Partial registrations cleanly reverted
    const helpers = pm.getHelpers();
    expect(helpers.brokenHelper).toBeUndefined();
    expect(helpers.sharedHelper()).toBe('original-helper');
    expect(pm.registeredFilters.has('brokenFilter')).toBe(false);
    expect(pm.registeredFilters.get('sharedFilter')('x')).toBe('orig:x');
    expect(pm.getRequestHelpers({})).toBeNull();
    expect(pm.customRoutes).toHaveLength(0);
    expect(pm.getClientControllers()).toHaveLength(0);
    expect(pm.getClientServices()).toHaveLength(0);
    expect(pm.getFragment('brokenFrag')).toBeNull();
    expect(pm.getCspDirectives()).toEqual({});
    expect(middlewares.brokenMw).toBeUndefined();
    expect(middlewares.existingMw()).toBe('orig');

    warnSpy.mockRestore();
  });

  it('reverts partial registrations and prevents ShutdownManager leaks on registerSync() sync and async failures', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pm = createPluginManager();
    const shutdownManager = new ShutdownManager({ logger: null, exitOnSignal: false });
    const middlewares = {};
    const disposerCalls = [];

    const syncFailing = {
      name: 'sync-fail',
      setup() {
        return () => disposerCalls.push('sync-setup-disposer');
      },
      register(ctx) {
        ctx.addHelper('syncBad', () => 1);
        ctx.middlewares.syncMw = () => {};
        throw new Error('sync fail');
      },
    };

    const asyncFailing = {
      name: 'async-fail-in-sync',
      async register(ctx) {
        ctx.onDispose(() => disposerCalls.push('async-disposer'));
        ctx.addHelper('asyncBad', () => 2);
        ctx.middlewares.asyncMw = () => {};
        await Promise.resolve();
        throw new Error('async fail');
      },
    };

    pm.registerSync([syncFailing, asyncFailing], {
      shutdownManager,
      middlewares,
    });
    await pm.whenReady();

    expect(pm.hasPlugin('sync-fail')).toBe(false);
    expect(pm.hasPlugin('async-fail-in-sync')).toBe(false);
    expect(pm.getHelpers().syncBad).toBeUndefined();
    expect(pm.getHelpers().asyncBad).toBeUndefined();
    expect(middlewares.syncMw).toBeUndefined();
    expect(middlewares.asyncMw).toBeUndefined();
    expect(disposerCalls).toEqual(['sync-setup-disposer', 'async-disposer']);

    // ShutdownManager must NOT invoke any of the rolled-back disposers
    await shutdownManager.close('test');
    expect(disposerCalls).toEqual(['sync-setup-disposer', 'async-disposer']);

    warnSpy.mockRestore();
  });

  it('registers disposers with ShutdownManager on success and detaches them on pm.dispose() without double-disposal', async () => {
    const pm = createPluginManager();
    const shutdownManager = new ShutdownManager({ logger: null, exitOnSignal: false });
    const disposeSpy = vi.fn();

    const goodPlugin = {
      name: 'healthy-plugin',
      register(ctx) {
        ctx.onDispose(disposeSpy, { phase: 'pre-drain' });
      },
    };

    await pm.register([goodPlugin], { shutdownManager });
    expect(pm.hasPlugin('healthy-plugin')).toBe(true);

    // Manual pm.dispose() runs disposer once and detaches from ShutdownManager
    await pm.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);

    // Subsequent shutdownManager.close() must NOT double-run the detached disposer
    await shutdownManager.close('test');
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });
});
