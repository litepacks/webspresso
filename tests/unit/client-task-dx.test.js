import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  defineController,
  createClientRuntime,
  createClientDebugger,
  mountDevtool,
} from '../../core/client/index.js';
import { createMiniDomEnvironment } from '../utils/mini-dom.js';

describe('Client Task DX, Concurrency, Loading/Refreshing & Causal Diagnostics', () => {
  let domEnv = null;

  beforeEach(() => {
    domEnv = createMiniDomEnvironment();
  });

  afterEach(() => {
    if (domEnv) {
      domEnv.restore();
      domEnv = null;
    }
  });

  function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeJsonResponse(data, status = 200, headers = {}) {
    const hdrs = new Map(
      Object.entries({ 'content-type': 'application/json', ...headers }).map(([k, v]) => [k.toLowerCase(), v])
    );
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (k) => hdrs.get(String(k).toLowerCase()) || null,
      },
      text: async () => (data === undefined ? '' : JSON.stringify(data)),
    };
  }

  describe('1. Shorthand GET Task & Backwards Compatibility', () => {
    it('supports shorthand { get, query, params, staleTime, refetchOnMount } and evaluates dynamic query/params at run() time', async () => {
      const fetchCalls = [];
      const mockFetch = vi.fn(async (url, init) => {
        fetchCalls.push({ url, init });
        return makeJsonResponse({ count: fetchCalls.length, url });
      });

      domEnv.document.body.innerHTML = `<div data-w-controller="notes"></div>`;
      let capturedCtx = null;

      const controller = defineController({
        state: () => ({
          filter: 'initial',
          orgId: 'org-1',
        }),
        tasks: {
          insights: {
            get: '/api/orgs/:orgId/insights',
            params: ({ state }) => ({ orgId: state.orgId }),
            query: ({ state }) => ({ q: state.filter }),
            staleTime: '10s',
            refetchOnMount: true,
          },
        },
        connect(ctx) {
          capturedCtx = ctx;
        },
      });

      const runtime = createClientRuntime({
        document: domEnv.document,
        controllers: { notes: controller },
        fetch: mockFetch,
      });
      runtime.mount();

      // refetchOnMount triggers initial run automatically
      await new Promise((r) => setTimeout(r, 15));
      expect(fetchCalls.length).toBe(1);
      expect(fetchCalls[0].url).toBe('/api/orgs/org-1/insights?q=initial');
      expect(capturedCtx.tasks.insights.data).toEqual({
        count: 1,
        url: '/api/orgs/org-1/insights?q=initial',
      });

      // Mutate state and call run() -> dynamic params/query read fresh state at run() time
      capturedCtx.state.orgId = 'org-2';
      capturedCtx.state.filter = 'updated';
      await capturedCtx.tasks.insights.run();

      expect(fetchCalls.length).toBe(2);
      expect(fetchCalls[1].url).toBe('/api/orgs/org-2/insights?q=updated');
      expect(capturedCtx.tasks.insights.data.count).toBe(2);

      runtime.destroy();
    });

    it('preserves function-based task definition ({ api }) => ({ run, concurrency })', async () => {
      const mockFetch = vi.fn(async (url) => makeJsonResponse({ ok: true, url }));
      domEnv.document.body.innerHTML = `<div data-w-controller="legacy"></div>`;
      let capturedTasks = null;

      const controller = defineController({
        tasks: {
          stats: ({ api }) => ({
            run: (cat) => api.get('/api/stats', cat ? { query: { cat } } : undefined),
            concurrency: 'latest',
          }),
        },
        connect({ tasks }) {
          capturedTasks = tasks;
        },
      });

      const runtime = createClientRuntime({
        document: domEnv.document,
        controllers: { legacy: controller },
        fetch: mockFetch,
      });
      runtime.mount();

      const res = await capturedTasks.stats.run('eng');
      expect(res).toEqual({ ok: true, url: '/api/stats?cat=eng' });
      expect(capturedTasks.stats.data).toEqual({ ok: true, url: '/api/stats?cat=eng' });

      runtime.destroy();
    });
  });

  describe('2. Task -> API AbortSignal Propagation & Concurrency Contracts', () => {
    it('aborts the underlying fetch() AbortSignal when task.cancel() is called', async () => {
      let capturedSignal = null;
      const mockFetch = vi.fn((_url, init) => {
        capturedSignal = init.signal;
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      });

      domEnv.document.body.innerHTML = `<div data-w-controller="abort-test"></div>`;
      let capturedTasks = null;

      const controller = defineController({
        tasks: {
          search: { get: '/api/search' },
        },
        connect({ tasks }) {
          capturedTasks = tasks;
        },
      });

      const runtime = createClientRuntime({
        document: domEnv.document,
        controllers: { 'abort-test': controller },
        fetch: mockFetch,
      });
      runtime.mount();

      const runPromise = capturedTasks.search.run();
      expect(capturedTasks.search.pending).toBe(true);
      expect(capturedSignal).not.toBeNull();
      expect(capturedSignal.aborted).toBe(false);

      capturedTasks.search.cancel();
      expect(capturedSignal.aborted).toBe(true);
      expect(capturedTasks.search.pending).toBe(false);

      const res = await runPromise;
      expect(res).toBeUndefined();
      expect(capturedTasks.search.error).toBeNull();

      runtime.destroy();
    });

    it('aborts previous underlying fetch() when latest task is re-run before completion', async () => {
      const signals = [];
      const deferreds = [];
      const mockFetch = vi.fn((_url, init) => {
        signals.push(init.signal);
        const d = createDeferred();
        deferreds.push(d);
        init.signal.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          d.reject(err);
        });
        return d.promise;
      });

      domEnv.document.body.innerHTML = `<div data-w-controller="latest-abort"></div>`;
      let capturedTasks = null;

      const controller = defineController({
        tasks: {
          search: ({ api }) => ({
            run: (q) => api.get('/api/search', { query: { q } }),
            concurrency: 'latest',
          }),
        },
        connect({ tasks }) {
          capturedTasks = tasks;
        },
      });

      const runtime = createClientRuntime({
        document: domEnv.document,
        controllers: { 'latest-abort': controller },
        fetch: mockFetch,
      });
      runtime.mount();

      const p1 = capturedTasks.search.run('a');
      expect(signals[0].aborted).toBe(false);

      const p2 = capturedTasks.search.run('ab');
      expect(signals[0].aborted).toBe(true);
      expect(signals[1].aborted).toBe(false);

      deferreds[1].resolve(makeJsonResponse({ items: ['ab'] }));
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBeUndefined();
      expect(r2).toEqual({ items: ['ab'] });
      expect(capturedTasks.search.data).toEqual({ items: ['ab'] });
      expect(capturedTasks.search.pending).toBe(false);

      runtime.destroy();
    });

    it('prevents stale writes after cancel() even if underlying promise is non-abortable', async () => {
      const d = createDeferred();
      domEnv.document.body.innerHTML = `<div data-w-controller="non-abortable"></div>`;
      let capturedTasks = null;

      const controller = defineController({
        tasks: {
          work: () => ({
            run: () => d.promise,
            concurrency: 'parallel',
          }),
        },
        connect({ tasks }) {
          capturedTasks = tasks;
        },
      });

      const runtime = createClientRuntime({
        document: domEnv.document,
        controllers: { 'non-abortable': controller },
      });
      runtime.mount();

      const p = capturedTasks.work.run();
      capturedTasks.work.cancel();

      d.resolve('stale-value');
      const result = await p;
      expect(result).toBeUndefined();
      expect(capturedTasks.work.data).toBeNull();

      runtime.destroy();
    });

    it('propagates errors in queue concurrency policy without stalling subsequent queued runs', async () => {
      let attempt = 0;
      domEnv.document.body.innerHTML = `<div data-w-controller="queue-err"></div>`;
      let capturedTasks = null;

      const controller = defineController({
        onError() {},
        tasks: {
          job: () => ({
            run: async (val) => {
              attempt += 1;
              if (attempt === 1) throw new Error('first-failed');
              return `ok:${val}`;
            },
            concurrency: 'queue',
          }),
        },
        connect({ tasks }) {
          capturedTasks = tasks;
        },
      });

      const runtime = createClientRuntime({
        document: domEnv.document,
        controllers: { 'queue-err': controller },
      });
      runtime.mount();

      const p1 = capturedTasks.job.run('1');
      const p2 = capturedTasks.job.run('2');

      await expect(p1).rejects.toThrow('first-failed');
      await expect(p2).resolves.toBe('ok:2');
      expect(capturedTasks.job.data).toBe('ok:2');

      runtime.destroy();
    });
  });

  describe('3. Derived loading vs refreshing States (including falsy/null/empty responses)', () => {
    it.each([null, undefined, false, 0, '', []])(
      'transitions from loading to refreshing after first success even when response is %j',
      async (falsyResult) => {
        let d1 = createDeferred();
        let d2 = createDeferred();
        let call = 0;

        domEnv.document.body.innerHTML = `<div data-w-controller="falsy-load"></div>`;
        let capturedCtx = null;

        const controller = defineController({
          tasks: {
            items: () => ({
              run: () => {
                call += 1;
                return call === 1 ? d1.promise : d2.promise;
              },
            }),
          },
          computed: {
            isLoading: ({ tasks }) => tasks.items.loading,
            isRefreshing: ({ tasks }) => tasks.items.refreshing,
          },
          connect(ctx) {
            capturedCtx = ctx;
          },
        });

        const runtime = createClientRuntime({
          document: domEnv.document,
          controllers: { 'falsy-load': controller },
        });
        runtime.mount();

        const t = capturedCtx.tasks.items;
        expect(t.loading).toBe(false);
        expect(t.refreshing).toBe(false);

        // First load
        const p1 = t.run();
        expect(t.pending).toBe(true);
        expect(t.loading).toBe(true);
        expect(t.refreshing).toBe(false);
        expect(capturedCtx.state.isLoading).toBe(true);
        expect(capturedCtx.state.isRefreshing).toBe(false);

        d1.resolve(falsyResult);
        await p1;

        expect(t.pending).toBe(false);
        expect(t.loading).toBe(false);
        expect(t.refreshing).toBe(false);

        // Second run -> MUST be refreshing: true, loading: false!
        const p2 = t.run();
        expect(t.pending).toBe(true);
        expect(t.loading).toBe(false);
        expect(t.refreshing).toBe(true);
        expect(capturedCtx.state.isLoading).toBe(false);
        expect(capturedCtx.state.isRefreshing).toBe(true);

        d2.resolve(falsyResult);
        await p2;
        expect(t.pending).toBe(false);
        expect(t.loading).toBe(false);
        expect(t.refreshing).toBe(false);

        // reset() restores initial state so next run is loading: true again
        t.reset();
        d1 = createDeferred();
        call = 0;
        const p3 = t.run();
        expect(t.loading).toBe(true);
        expect(t.refreshing).toBe(false);
        d1.resolve(falsyResult);
        await p3;

        runtime.destroy();
      }
    );

    it('keeps loading: true (not refreshing) on retry after initial request failure', async () => {
      let call = 0;
      const d1 = createDeferred();
      const d2 = createDeferred();

      domEnv.document.body.innerHTML = `<div data-w-controller="retry-load"></div>`;
      let capturedTasks = null;

      const controller = defineController({
        onError() {},
        tasks: {
          stats: () => ({
            run: () => {
              call += 1;
              return call === 1 ? d1.promise : d2.promise;
            },
          }),
        },
        connect({ tasks }) {
          capturedTasks = tasks;
        },
      });

      const runtime = createClientRuntime({
        document: domEnv.document,
        controllers: { 'retry-load': controller },
      });
      runtime.mount();

      const t = capturedTasks.stats;
      const p1 = t.run();
      expect(t.loading).toBe(true);
      expect(t.refreshing).toBe(false);

      d1.reject(new Error('network-down'));
      await expect(p1).rejects.toThrow('network-down');
      expect(t.loading).toBe(false);
      expect(t.refreshing).toBe(false);
      expect(t.error).toBeTruthy();

      // Retry after first failure: still loading: true!
      const p2 = t.run();
      expect(t.loading).toBe(true);
      expect(t.refreshing).toBe(false);

      d2.resolve({ ok: true });
      await p2;
      expect(t.loading).toBe(false);
      expect(t.refreshing).toBe(false);
      expect(t.error).toBeNull();

      runtime.destroy();
    });
  });

  describe('4. DevTools Causal Chain Diagnostics', () => {
    it('records activeFragmentTags on no-match and ownershipWarnings on fragment root conflict', async () => {
      const debuggerInst = createClientDebugger({ enabled: true });

      domEnv.document.body.innerHTML = `
        <div
          data-w-fragment="notes-list"
          data-w-fragment-id="notes-list:main"
          data-w-depends-on="notes"
          data-w-text="someSignal"
        >
          <p>Original</p>
        </div>
        <div data-w-controller="diag"></div>
      `;

      const mockFetch = vi.fn(async (url) => {
        if (url === '/api/unmatched') {
          return makeJsonResponse({ data: { id: 1 }, invalidate: ['billing'] }, 201);
        }
        if (url === '/api/notes') {
          return makeJsonResponse({ data: { id: 2 }, invalidate: ['notes'] }, 201);
        }
        if (url === '/__webspresso/fragments') {
          return makeJsonResponse({
            fragments: {
              'notes-list:main': {
                html: `<div data-w-fragment="notes-list" data-w-fragment-id="notes-list:main" data-w-depends-on="notes" data-w-text="someSignal"><p>Updated</p></div>`,
                loadMs: 2,
                renderMs: 1,
              },
            },
          });
        }
        return makeJsonResponse({});
      });

      let capturedApi = null;
      const runtime = createClientRuntime({
        document: domEnv.document,
        controllers: {
          diag: defineController({
            connect({ api }) {
              capturedApi = api;
            },
          }),
        },
        fetch: mockFetch,
        debug: debuggerInst,
      });
      runtime.mount();

      // 1. Unmatched invalidation -> records activeFragmentTags
      const res1 = await capturedApi.post('/api/unmatched', {});
      await res1.__refreshPromise;

      // 2. Matched invalidation with ownership conflict on fragment root -> records ownershipWarnings
      const res2 = await capturedApi.post('/api/notes', {});
      await res2.__refreshPromise;

      const snap = debuggerInst.getSnapshot();
      expect(snap.causalChains.length).toBe(2);

      const noMatchChain = snap.causalChains[0];
      expect(noMatchChain.refresh.status).toBe('skipped-no-matching-fragment');
      expect(noMatchChain.refresh.activeFragmentTags).toContain('notes');

      const matchedChain = snap.causalChains[1];
      expect(matchedChain.refresh.matchedFragments).toEqual([
        { name: 'notes-list', instanceId: 'notes-list:main' },
      ]);
      expect(matchedChain.ownershipWarnings.length).toBe(1);
      expect(matchedChain.ownershipWarnings[0].attributes).toContain('data-w-text');

      // Verify devtool renders causal diagnostics cleanly without throwing
      const devtool = mountDevtool(runtime, { open: true });
      const hostEl = domEnv.document.querySelector('[data-webspresso-devtool]') || domEnv.document.body.lastElementChild;
      const rootNode = (hostEl && hostEl.shadowRoot) || hostEl || domEnv.document.body;
      const netTabBtn = rootNode.querySelector('button[data-tab="network"]');
      expect(netTabBtn).not.toBeNull();
      netTabBtn.dispatchEvent(new domEnv.window.Event('click', { bubbles: true }));
      const rendered = rootNode.innerHTML || '';
      expect(rendered).toContain('No active fragment matched');
      expect(rendered).toContain('Ownership conflict warning');
      devtool.destroy();
      runtime.destroy();
    });
  });

  describe('5. Example App Progressive Enhancement (No-JS HTML Redirect)', () => {
    it('redirects on HTML form POST without JS and returns JSON apiResult for XHR requests', async () => {
      const todosPost = require('../../examples/client-behavior/pages/api/todos.post.js');

      const redirectCalls = [];
      const makeRes = () => ({
        status: () => ({ json: (v) => v }),
        redirect: (code, target) => {
          redirectCalls.push({ code, target });
          return { redirected: target, code };
        },
      });

      // 1. Plain HTML form submission (JS off)
      const htmlReq = {
        headers: { accept: 'text/html,application/xhtml+xml' },
        input: { body: { title: 'No JS Task', priority: 'medium', category: 'testing', notes: '' } },
      };
      const htmlOut = await todosPost.handler(htmlReq, makeRes());
      expect(redirectCalls).toEqual([{ code: 303, target: '/todos' }]);
      expect(htmlOut).toEqual({ redirected: '/todos', code: 303 });

      // 2. XHR / JSON submission (JS on)
      const xhrReq = {
        headers: { 'x-requested-with': 'XMLHttpRequest', accept: 'application/json' },
        input: { body: { title: 'JS Task', priority: 'high', category: 'testing', notes: '' } },
      };
      const jsonOut = await todosPost.handler(xhrReq, makeRes());
      expect(jsonOut.__isWebspressoApiResult).toBe(true);
      expect(jsonOut.status).toBe(201);
      expect(jsonOut.invalidate).toEqual(['todos']);
    });
  });

  describe('6. HTML Event Modifiers (key, system, self, once, prevent)', () => {
    it('filters keydown events by key/system modifiers and only calls preventDefault on match', () => {
      domEnv.document.body.innerHTML = `
        <div data-w-controller="keys">
          <input data-w-target="box" data-w-on:keydown.escape="onEsc" data-w-on:keydown.ctrl.enter.prevent="onCtrlEnter" />
          <div data-w-target="outer" data-w-on:click.self="onOuterSelf">
            <button data-w-target="inner" data-w-on:click.once="onInnerOnce">Go</button>
          </div>
        </div>
      `;

      const calls = [];
      const runtime = createClientRuntime({
        document: domEnv.document,
        controllers: {
          keys: defineController({
            actions: {
              onEsc: () => calls.push('esc'),
              onCtrlEnter: () => calls.push('ctrl+enter'),
              onOuterSelf: () => calls.push('outer-self'),
              onInnerOnce: () => calls.push('inner-once'),
            },
          }),
        },
      });
      runtime.mount();

      const box = domEnv.document.querySelector('[data-w-target="box"]');
      const outer = domEnv.document.querySelector('[data-w-target="outer"]');
      const inner = domEnv.document.querySelector('[data-w-target="inner"]');

      const makeKeyEvent = (props) =>
        Object.assign(new domEnv.window.Event('keydown', { cancelable: true, bubbles: true }), props);
      const makeClickEvent = () =>
        new domEnv.window.Event('click', { bubbles: true, cancelable: true });

      // Non-matching key -> must NOT trigger or preventDefault
      const evA = makeKeyEvent({ key: 'a' });
      box.dispatchEvent(evA);
      expect(calls).toEqual([]);
      expect(evA.defaultPrevented).toBe(false);

      // Matching Escape
      box.dispatchEvent(makeKeyEvent({ key: 'Escape' }));
      expect(calls).toEqual(['esc']);

      // Enter without ctrl -> must NOT trigger or preventDefault
      const evEnterOnly = makeKeyEvent({ key: 'Enter' });
      box.dispatchEvent(evEnterOnly);
      expect(calls).toEqual(['esc']);
      expect(evEnterOnly.defaultPrevented).toBe(false);

      // Ctrl+Enter -> triggers and calls preventDefault
      const evCtrlEnter = makeKeyEvent({ key: 'Enter', ctrlKey: true });
      box.dispatchEvent(evCtrlEnter);
      expect(calls).toEqual(['esc', 'ctrl+enter']);
      expect(evCtrlEnter.defaultPrevented).toBe(true);

      // Clicking inner button triggers inner-once once, and does NOT trigger outer's .self listener
      inner.dispatchEvent(makeClickEvent());
      inner.dispatchEvent(makeClickEvent());
      expect(calls).toEqual(['esc', 'ctrl+enter', 'inner-once']);

      // Clicking outer directly triggers .self
      outer.dispatchEvent(makeClickEvent());
      expect(calls).toEqual(['esc', 'ctrl+enter', 'inner-once', 'outer-self']);

      runtime.destroy();
    });
  });
});
