# Client Behavior Layer, SSR Fragments & Typed Forms (`.agents/CLIENT.md`)

This guide covers Webspresso's Datastar-powered, SSR-integrated, strongly-typed client behavior layer (`core/client`), from interactive controllers to production asset bundling.

---

## 1. File Conventions & Boundaries

- **Co-Located Client Files**: Place browser behavior files alongside pages or views using `.client.ts` or `.client.js` (e.g. `pages/notes.client.ts`, `views/components/dropdown.client.ts`).
- **Route Exclusion**: `.client.js`, `.client.ts`, and `.d.ts` files are automatically excluded from SSR page and API route registration (`isClientBrowserFile`).
- **Server Import Boundary**: NEVER import server-only modules (`fs`, `knex`, `core/orm`, `models/`, `services/`, or server page loaders) inside `.client.*` files. `import type` is allowed in `.client.ts`.
- **Deterministic Controller Naming**:
  - `pages/notes.client.ts` → `notes`
  - `pages/settings/profile.client.ts` → `settings--profile`
  - `views/components/dropdown.client.ts` → `dropdown`
  - Duplicate resolved controller names without an explicit `defineController({ name })` fail at build/doctor time with `CONTROLLER_NAME_COLLISION`.

---

## 2. Two Explicit Data Flows & Single-Owner Rule

1. **Server-Managed View (`defineFragment` + `fsy.fragment` + `invalidate`)**:
   - Declare fragments in `pages/*.js` with `defineFragment({ template, dependsOn, schema, auth, middleware, load })`.
   - Render in Nunjucks via `{{ fsy.fragment('list', input) }}`.
   - Mutations return `apiResult(data, { invalidate: ['notes'] })` or `ctx.result(data, { invalidate: ['notes'] })`.
   - Invalidation headers (`X-Webspresso-Invalidate`) are emitted **only after successful execution and after ambient ORM transaction commit**.
2. **Client-Managed Data (`defineController` + `api.*`)**:
   - Explicitly call `await ctx.api.get('/api/notes/stats')` inside a controller action or lifecycle-bound task.
3. **Single Ownership Rule**:
   - A DOM value is owned by **either** a server fragment **or** a client binding (`data-w-text`, `data-w-show`, `data-w-disabled`, `data-w-model`), **never both**.
   - During fragment DOM morphing, attributes/values owned by client bindings (`data-w-*`) or dirty user-edited form inputs are preserved and never overwritten by server HTML.

---

## 2.1 Multi-Fragment Architecture & Inter-Fragment Communication

When multiple SSR fragments exist on a single page:

1. **Fragment Name vs Instance ID**:
   - `data-w-fragment="name"` indicates the fragment definition to invoke on the server.
   - `data-w-fragment-id="instanceId"` distinguishes distinct instances on the page (e.g. `list:default`, `list:sidebar`).
2. **Parent-Child Deduplication (`deduplicateParentChildFragments`) & Nested `childInputs` Preservation**:
   - If fragment B is nested inside fragment A's DOM subtree and both are invalidated by the same mutation tag, **fragment B is automatically dropped from the outgoing network request**.
   - Only fragment A is requested, alongside a `childInputs` map containing fragment B's active client-side input (`{ [childInstanceId]: child.input }`). When rendering fragment A on the server, `fsy.fragment()` merges `req.__fragmentChildInputs` over static template defaults so fragment B's server-rendered HTML genuinely reflects its active filter/page state.
   - Candidate inputs passed to `refresh(id, nextInput)` are only committed to `inst.input`, `data-w-fragment-input`, and storage after the server response succeeds with `reqVersion >= inst.version`; superseded or failed refreshes never corrupt applied input state.
3. **Communication Channels Between Fragments**:
   - **Tag Invalidation (`dependsOn`)**: Decoupled, multi-fragment refresh coalesced into a single `POST /__webspresso/fragments` HTTP call.
   - **Request Memoization (`ctx.memo`)**: Co-refreshed fragments share cached loaders/queries within the same request lifecycle.
   - **Programmatic Control (`ctx.refresh` / `ctx.fragment`)**: A controller can read another fragment's active input via `ctx.fragment('ordersList').input` or trigger a reload with new parameters: `await ctx.refresh('ordersList', { limit: 20 })`.
   - **DOM CustomEvents (`ctx.emit` / `ctx.on`)**: Controllers within sibling fragments communicate via decoupled custom events (e.g. `ctx.emit('category:selected', { id })` and `ctx.on(window, 'category:selected', ...)`).

---

## 3. Two-Way Data Binding (`data-w-model`)

Replace manual DOM reading/writing (`target('searchInput')?.value`, `input.value = ''`) with declarative `data-w-model="path"`:

```html
<input type="text" data-w-model="draft.search">

<select data-w-model="draft.status">
  <option value="all">All</option>
  <option value="active">Active</option>
</select>

<input type="number" data-w-model="draft.age">
<input type="checkbox" data-w-model="draft.agree">
<textarea data-w-model="draft.notes"></textarea>
```

### Invariants & Coercion Rules:
- **Nested Dot-Path Support**: Resolves and mutates nested state paths (`draft.search`, `filter.priority.level`).
- **Initial Value Ownership**: When controller `state` defines a value (including `null`, `false`, `0`, `''`), state is authoritative. Only if state is `undefined` will it seed from the server-rendered DOM value.
- **Empty Number Behavior**: Empty number inputs convert explicitly to `null`, never silent `0`.
- **IME / Composition Guard**: Typing during IME composition (`compositionstart`) does not fire model updates until `compositionend`.
- **File Input Exclusion**: File inputs are excluded from programmatic value bindings for browser security.
- **Loop Prevention**: Programmatic updates avoid infinite event/state loops.
- **`target()` API Preserved**: Keep `ctx.target(name)` and `ctx.targets(name)` strictly for focus, scrolling, layout measurement, and third-party widgets.

### 3.1 Enhanced Element `.data()` API (`actionEl` & `ctx.target`)
All action elements (`actionEl` passed as 3rd arg to actions) and targets (`ctx.target(name)`) provide a chainable, type-coerced `.data(key?, val?)` helper:
```ts
actions: {
  selectItem(ctx, event, actionEl) {
    // 1. Read with automatic primitive coercion (numbers, booleans, JSON)
    const id = actionEl.data('id');              // 42 (number)
    const active = actionEl.data('is-active');   // true (boolean)
    const activeCamel = actionEl.data('isActive'); // true (camelCase alias)

    // 2. Read all data attributes as an object
    const all = actionEl.data();                 // { id: 42, isActive: true }

    // 3. Chainable setter
    actionEl.data('status', 'selected');

    // 4. Also available on targets!
    ctx.target('badge').data('count', 10);
  },
}
```

---

## 4. Draft vs Applied Filter Pattern

For search/filter toolbars, maintain separate `draft` and `applied` states:

```ts
export default defineController({
  state: () => ({
    draft: { search: '', status: 'all', priority: 'all' },
    applied: { search: '', status: 'all', priority: 'all' },
    page: 1,
  }),
  actions: {
    async applyFilters({ state, refresh }) {
      const next = { ...state.draft };
      await refresh('list', { ...next, page: 1 }, {
        onSuccess() {
          state.applied = next;
          state.page = 1;
        },
      });
    },
    async nextPage({ state, refresh }) {
      const next = state.page + 1;
      await refresh('list', { ...state.applied, page: next }, {
        onSuccess() {
          state.page = next;
        },
      });
    },
    async resetFilters({ state, refresh }) {
      const initial = { search: '', status: 'all', priority: 'all' };
      await refresh('list', { ...initial, page: 1 }, {
        onSuccess() {
          state.draft = { ...initial };
          state.applied = { ...initial };
          state.page = 1;
        },
      });
    },
  },
});
```
- Inputs bind to `draft.*`.
- Pagination refreshes strictly with `applied.*`.
- Failed refresh does not claim draft values as successfully displayed.
- Do not guess pagination bounds; rely on server-rendered pagination indicators.

---

## 5. Derived Values (`computed`)

Compute summary texts and display badges reactively without manual synchronization:

```ts
export default defineController({
  state: () => ({
    applied: { search: '', status: 'all' },
    page: 1,
  }),
  computed: {
    filterSummaryText: ({ state }) =>
      `Showing: ${state.applied.status} • Page ${state.page}`,
    isFirstPage: ({ state }) => state.page === 1,
  },
});
```

### Invariants:
- **Read-Only**: Attempting to assign `state.myComputed = 'foo'` throws a `TypeError`.
- **Reactive Tracking**: Backed by Datastar signals. When underlying state or task signal updates, computed values re-evaluate automatically.
- **Side-Effect Free**: Mutating state or initiating network requests inside a computed getter throws an `Error`.
- **No Name Collision**: Defining the same key in both `state` and `computed` throws during validation.
- **Instance Isolated**: Computed values of instance A never leak to instance B.
- **Lifecycle Cleanup**: Automatically cleaned up on controller unmount.

### 5.1 Automatic Action & Task Busy States (`data-w-loading`, `data-w-loading-text`, `data-w-confirm`)

Async controller actions (`actions.save`) and `<form data-w-form>` submissions automatically manage button busy states and double-click protection without manual state booleans:

```html
<!-- 1. Automatic busy attribute, disabled state, text swap, class toggle & confirmation -->
<button
  data-w-click="deletePost"
  data-w-confirm="Are you sure you want to delete this record?"
  data-w-loading-text="Deleting..."
  data-w-loading-class="opacity-50 cursor-wait">
  Delete
</button>

<!-- 2. Declarative loading indicators (visible while action/task is running) -->
<button data-w-click="save">
  <span data-w-loading-hide="save">Save Changes</span>
  <span data-w-loading="save">Saving...</span>
</button>

<!-- 3. Controller-wide or task-specific loading indicator -->
<div data-w-loading>Processing...</div>
<div data-w-loading="loadStats">Loading statistics...</div>
```

- **Double-Click Guard**: While an async action on an element is in flight (`data-w-busy="true"`), duplicate clicks on that element are ignored (unless `data-w-allow-concurrent` is present).
- **Reactive Context Properties**: `ctx.isBusy` (boolean: whether any action or task is pending) and `ctx.isActionBusy('save')` (boolean) are reactive and can be read in `computed`, `watch`, or `data-w-show="$busy"`.

---

## 6. Typed Form Handle (`createFormHandle` / `ctx.forms`)

Enables programmatic form manipulation without direct element reading/writing:

```ts
const form = ctx.forms.get('edit-todo');

// 1. Programmatic fill
form.fill({ title: 'New title' }); // marks dirty = true, retains baseline

// 2. Baseline fill (loading record from API)
form.fill(todo, { baseline: true }); // sets new baseline, dirty = false, clears errors

// 3. Reset reverts to baseline
form.reset();

// 4. Update action endpoint and disabled state
form.setAction(`/api/todos/${todo.id}`);
form.disabled = true; // prevents submit while loading

// 5. Normalized values & baseline inspection
const values = form.read(); // or form.values
const base = form.baseline; // current clean baseline snapshot
const rev = form.inputRevision; // increments on every user input/change event (guards against overwriting in-flight edits)

// 6. Pre-submit guard & record-scoped draft keys
form.beforeSubmit((vals) => !state.isLoadingRecord);
form.setDraftKey(`form_draft:edit-todo:todo-${todo.id}`, { restore: false });
```
- **Debounced Draft Race Safety**: Any pending 150ms draft save timer is automatically canceled on `submit()`, `clearDraft()`, `saveDraft()`, `reset()`, `clear()`, `fill(..., { baseline: true })`, `setDraftKey()`, and `destroy()`, guaranteeing a submitted form never resurrects a stale draft.

### Form Semantics:
- `fill(values)` by default modifies field values without changing baseline.
- `fill(record, { baseline: true })` designates the record as the new baseline, resets `dirty = false`, and clears previous validation errors.
- `reset()` reverts all controls back to the active baseline.
- `clear()` empties all controls to blank state.
- Form values are NOT duplicated into controller state.

---

## 7. Client-Driven Edit Record Selection

When selecting an item from a list to edit, embed only the record ID:

```html
<button data-w-on:click="selectTodoForEdit" data-todo-id="{{ item.id }}">Edit</button>
```

```ts
async selectTodoForEdit({ state, forms, api }, _event, actionEl) {
  const id = actionEl.getAttribute('data-todo-id');
  if (!id || !id.trim()) return;

  const form = forms.get('edit-todo');
  if (!form) return;

  // Protect user's unsaved draft
  if (form.dirty && !window.confirm('Discard unsaved draft?')) return;

  state.selectedTodoId = Number(id);

  // Fetch record with stale response guard ('latest')
  const todo = await api.get(`/api/todos/${id}`, { concurrency: 'latest' });
  if (!todo || form.dirty) return;

  form.setAction(`/api/todos/${todo.id}`);
  form.fill(todo, { baseline: true });
}
```
- Rapid selection A → B: `concurrency: 'latest'` ensures stale response from A is ignored.
- In-flight dirty guard: if user edits during fetch, the response will not overwrite dirty input.
- Endpoint action URL is updated via `form.setAction()`.

---

## 8. Lifecycle-Bound Async Tasks (`tasks`)

Centralize `loading`, `refreshing`, `pending`, `error`, `data`, stale response guards, and `AbortSignal` cancellation into a declarative task:

```ts
export default defineController({
  tasks: {
    // Shorthand for GET queries (evaluates dynamic query/params at run() time):
    insights: {
      get: '/api/todos/insights',
      staleTime: '10s',
      refetchOnMount: true,
      refetchOnWindowFocus: true,
    },
    // Function form for mutations or custom multi-step flows:
    saveItem: ({ api }) => ({
      run: (payload: { title: string }) => api.post('/api/todos', payload),
      concurrency: 'latest', // 'latest' (default) | 'drop' | 'queue' | 'parallel'
    }),
  },
  computed: {
    hasInsights: ({ tasks }) => Boolean(tasks.insights?.data),
    headline: ({ tasks }) => tasks.insights?.data?.headline || '',
  },
  actions: {
    async loadInsights({ tasks }) {
      await tasks.insights.run();
    },
  },
});
```

### Task Invariants:
- Exposes reactive signals: `pending`, `loading` (`pending && !hasLoaded`), `refreshing` (`pending && hasLoaded`), `data`, `error`, `errorMessage`, `stale`, `signal`, `run()`, `cancel()`, `reset()`, `dispose()`.
- `hasLoaded` tracks whether any run has succeeded (not `data` truthiness), so `null`, `undefined`, `false`, `0`, or `[]` responses accurately transition from `loading` to `refreshing` on subsequent runs.
- `ctx.api.*` calls invoked synchronously inside `run()` automatically inherit the task's `AbortSignal`, so `task.cancel()` and `'latest'` superseding abort the underlying `fetch()`.
- HTML template binding: `data-w-disabled="tasks.insights.pending"`, `data-w-show="tasks.insights.loading"`, `data-w-show="tasks.insights.refreshing"`.
- Older request completing never prematurely clears `pending` of a newer running request.
- Automatically disposed on controller unmount.

---

## 8.1 Vue-Style Reactive Watchers (`watch`)

Webspresso controllers support Vue-style reactive watchers with getter functions, dot-paths, array sources, and side-effect cleanups:

```ts
import { defineController, watch } from 'webspresso/client';

export default defineController({
  state: () => ({
    status: 'idle',
    race: { status: 'idle', count: 0 },
  }),

  connect({ state, watch }) {
    let frame = 0;
    function stop() {
      if (frame) cancelAnimationFrame(frame);
    }
    function step() { /* ... */ }

    // Matches Vue 3 watch semantics:
    watch(
      () => state.race.status === 'running',
      (running) => {
        stop();
        if (running) frame = requestAnimationFrame(step);
      },
      { immediate: true },
    );
  },

  // Declarative watcher definition option:
  watch: {
    'race.count': {
      handler(newCount, oldCount) {
        if (newCount >= 100) this.actions.finish();
      },
      immediate: true,
      deep: true,
    },
  },
});
```

### Watcher Capabilities:
- **Getter function source**: `() => state.property === value`
- **Dot-path source**: `'race.status'` or `'filters.category'`
- **Array of sources**: `[() => state.a, () => state.b]`
- **Callback**: `(newValue, oldValue, onCleanup) => void`
- **Side-effect cleanup**: `onCleanup(() => { /* abort, cancel */ })`
- **Options**: `{ immediate: true, deep: true, once: true }`
- **Untracked execution**: Accessing state inside the callback does not register unwanted dependencies
- **Lifecycle cleanup**: Automatically cleaned up on controller disconnect/destroy

---

## 8.2 Client DevTools Dock & Inspector (`mountDevtool`)

In development mode (or when `debug: true` / `devtools: true`), Webspresso mounts an isolated, zero-dependency floating DevTools dock using Shadow DOM:

```ts
import { bootClient } from 'webspresso/client';

bootClient({
  debug: true,    // Auto-mounts DevTools in development
  devtools: true, // Customizable: { position: 'bottom-right', studioUrl: 'http://localhost:4567' }
});
```

### DevTool Tabs & Capabilities:
- **Collapsed Floating Pill**: Real-time counter of mounted controllers, active fragments, and dev server live-reload status (`⚡ Webspresso • 2 ctrls • 1 frag`).
- **🎮 Controllers Tab**: Inspects live reactive `state`, computed values, bound forms, and tasks with DOM element highlight.
- **🧩 Fragments Tab**: Displays active SSR partial fragments and offers one-click partial server refresh (`🔄 Refresh`).
- **🌐 Network & Causal Chains**: Live client API request timeline with concurrency policies (`latest`, `drop`) and invalidation chains.
- **💾 Storage Inspector**: Inspects and clears Webspresso-namespaced `localStorage` / `sessionStorage` (`w:*`).
- **🛠️ Studio & Server**: Direct launch buttons for Webspresso DB Studio (`npx webspresso studio`), Admin Panel (`/_admin`), and SSE live-reload hub.
- **🔌 Redux DevTools Bridge**: Automatically connects to browser Redux DevTools extension if installed.
- **⌨️ Shortcuts & Console**: Press **`Alt + W`** to toggle dock, or use `window.__WEBSPRESSO_DEVTOOLS__`.

---

## 9. Typed API Client & `.webspresso/api.d.ts`

- When route manifests are generated, `api.get('/api/todos/insights')` automatically derives its response type from `AppApiRouteMap`.
- Falls back safely to `unknown` escape hatch when dynamic.
- Client input schemas and server output schemas are strictly separated.
- `defineController` uses the non-inferable `NoInfer` pattern (`[TState][0]`) so action parameters destructure `{ state, forms, api, tasks }` with 100% type safety.

---

## 10. Asset Bundling & Production Deployment

### 10.1 Development vs Production Architecture

| Mode | Asset Delivery | Bundler / Transpiler | Manifest & Caching |
| :--- | :--- | :--- | :--- |
| **Dev Mode** | `webspresso dev` / `npm run dev` | esbuild `context()` API (or fallback) with sub-millisecond incremental rebuilds | Watched; live-reloaded via SSE (`devReloadHub`) |
| **Standalone Demo** | `http://localhost:3456/js/client-demo.js` | Built-in zero-dependency TypeScript transpiler in `server.js` | Single un-hashed bundle used **only** for the self-contained demo |
| **Production Build** | `webspresso build` (or `webspresso build:assets`) | Production esbuild minification, tree-shaking, content hashing (`[dir]/[name].[hash].js`) | `public/dist/manifest.json` with immutable cache headers |

> [!IMPORTANT]
> **Is `http://localhost:3456/js/client-demo.js` used in production?**
> **NO.** `client-demo.js` is strictly an example-specific helper (`examples/client-behavior/server.js`) designed to let the demo run independently with zero external build tools or pre-compilation steps.
> In a production Webspresso application, client behavior files are compiled into optimized, content-hashed bundles via `npx webspresso build`.

### 10.2 Production Build Workflow (`npx webspresso build`)

1. **Automatic Entrypoint Discovery (`src/bundle/index.js`)**:
   - Main entry: `src/client/main.{js,ts}` or `src/client/index.{js,ts}`
   - Page controllers: `pages/**/*.client.{js,ts,jsx,tsx}` or `src/pages/**/*.client.*`
   - Component controllers: `views/**/*.client.{js,ts,jsx,tsx}` or `src/views/**/*.client.*`
2. **Server Boundary Enforcement (`createServerBoundaryPlugin`)**:
   - Statically verifies and blocks any client code from importing server-only modules (`knex`, `better-sqlite3`, `express`, `services/*`, `models/*`, `core/orm/*`, or server page loaders).
3. **Content Hashing & Manifest Generation**:
   - Emits fingerprinted bundles into `public/dist/`:
     - `public/dist/main.8f2a1b.js`
     - `public/dist/pages/todos.3c9d4e.js`
   - Generates `public/dist/manifest.json`.
4. **Nunjucks Template Resolution**:
   - In layouts and templates, use built-in asset helpers:
     ```html
     <!-- Main application client runtime -->
     <script type="module" src="{{ fsy.js('main.js') }}"></script>

     <!-- Page-specific controller bundle -->
     <script type="module" src="{{ fsy.asset('pages/todos.js') }}"></script>
     ```
   - In production, `fsy.js()` / `fsy.asset()` automatically resolves the hashed file from `manifest.json`.
   - In development, it falls back to the unhashed file path.
5. **HTTP 103 Early Hints Integration**:
   - When Early Hints are enabled (`createApp({ earlyHints: true })`), Webspresso automatically emits `103 Early Hints` for the hashed client bundle before async SSR `load()` finishes, maximizing FCP and TTFB performance.
6. **Vite / External Bundler Support**:
   - If using Vite or Webpack, point Webspresso to the generated manifest:
     ```js
     createApp({
       assets: {
         manifestPath: 'public/dist/.vite/manifest.json',
         prefix: '/dist/',
       },
     });
     ```

---

## 11. Bundle Size & Browser Support Matrix

- **Runtime Size (Zero External Dependencies)**:
  - Full client runtime (`webspresso/core/client` = signals + controllers + watchers + forms + API client + SSR fragment reconciler & auto-revalidation + lifecycle tasks + client services & lazy UI hosts + storage, with `devtool.js` & `debug.js` stripped in production): **~36.3 KB Gzip** / **~31.6 KB Brotli** (~116.1 KB minified).
  - Lite client runtime (`webspresso/client/lite` = SSR fragments & auto-revalidation + native forms + API client + storage, with lazy service registry): **~19.1 KB Gzip** / **~16.9 KB Brotli** (~59.3 KB minified).
  - Datastar Signals & DOM Adapter alone: **~7.4 KB Gzip** / **~6.6 KB Brotli** (~21.4 KB minified).
  - Client Services & Lazy UI Host (`core/client/services.js` + `host.js`): **~4.2 KB Gzip** / **~3.8 KB Brotli** (~11.4 KB minified).
  - Namespaced Client Storage (`core/client/storage.js`): **~1.1 KB Gzip** / **~1.0 KB Brotli** (~2.9 KB minified).
- **A-la-Carte Subpath Exports**:
  - `webspresso/client` → Full suite (`bootClient`, `defineController`, `defineClientService`, `watch`)
  - `webspresso/client/lite` → Micro-footprint server-driven runtime (`bootLiteClient`, `createFormHandle`, `invalidate`, `defineClientService`)
  - `webspresso/client/fragments` → Pure fragment coordinator, auto-revalidation, and morphing
  - `webspresso/client/forms` → Native form enhancement, lifecycle hooks, and validation
  - `webspresso/client/storage` → Namespaced `localStorage`/`sessionStorage`/`memory` wrapper
- **Browser Compatibility**:
  - Chrome 80+, Safari 14+ (macOS & iOS), Firefox 78+ ESR / 80+, Edge 80+.
  - Global web traffic coverage: **>97.8%**.
  - Required primitives: `Proxy` (ES2015), `AbortController`, `MutationObserver`, `fetch`, `FormData`, `CustomEvent`, `template`.
  - IE11 is not supported (Proxy cannot be fully polyfilled).
- **Progressive Enhancement**:
  - Webspresso is 100% HTML-First SSR. If JS is disabled or fails to load, server HTML renders with 0ms delay, and standard HTML `<form>` submits continue working natively via HTTP POST.

---

## 12. Client Resilience & Error Boundaries

### 12.1 Fetch Request Timeout (`timeout`)
Prevent hanging network requests by specifying `timeout` (in milliseconds) on any `ctx.api` call:
```ts
// Aborts via AbortController after 5000ms if server does not respond
const data = await ctx.api.get('/api/reports/analytics', { timeout: 5000 });
```
When a timeout occurs, `ctx.api` throws a structured `ClientRequestError` with:
- `err.kind === 'timeout'`
- `err.isTimedOut === true`
- `err.status === 408`
- `err.code === 'REQUEST_TIMED_OUT'`

### 12.2 Idempotent Retry Engine (`retry`)
Safely retry transient failures on idempotent `GET` and `HEAD` requests:
```ts
// Retries up to 3 times with exponential backoff + randomized jitter
const stats = await ctx.api.get('/api/stats', {
  retry: {
    count: 3,
    delay: 300,        // base backoff delay (ms)
    maxDelay: 5000,    // maximum backoff delay (ms)
    backoff: 'exponential', // 'exponential' | 'linear'
    statusCodes: [408, 429, 502, 503, 504], // transient HTTP status codes
    onRetry: (err, attempt, delay) => {
      console.warn(`Retrying request (attempt ${attempt}) after ${delay}ms:`, err);
    },
  },
});
```
> [!IMPORTANT]
> **Strict Mutation Protection**: Mutations (`POST`, `PUT`, `PATCH`, `DELETE`) are **NEVER** retried automatically by default, even if `retry` is passed. Automatic retries on state-changing endpoints can duplicate side effects (e.g. charging a payment twice). To explicitly opt into retrying an idempotent mutation, pass `retryMutations: true`.
> Requests that are aborted, superseded by newer requests (`policy: 'latest'`), or dropped (`policy: 'drop'`) are **never** retried.

### 12.3 Fragment Batch Refresh Timeout & Lifecycle Callbacks
Fragment batch refreshes enforce a default timeout of 15,000ms. In addition, the 3rd parameter options object supports declarative lifecycle callbacks (`onSuccess`, `onFailure`, `onError`, `onSettled` / `onComplete`):
```ts
// Declarative callbacks with custom timeout
await ctx.refresh('feed', { page: 1 }, {
  timeout: 8000,
  onSuccess(res) {
    state.page = 1;
    console.log('Feed loaded:', res.refreshed);
  },
  onFailure(err) {
    state.errorMessage = err.message; // Suppresses uncaught rejection by default
  },
  onSettled(res, err) {
    state.loading = false;
  },
  throwOnError: false, // Set to true to re-throw after calling onFailure
});

// Or direct promise inspection
const res = await ctx.refresh('feed', { page: 1 });
if (res.ok) {
  state.page = 1;
}
```

### 12.4 Declarative Expression Logic (`&&`, `||`, Parentheses)
`data-w-show`, `data-w-class`, and other declarative Datastar attributes support logical operators with standard operator precedence and short-circuit evaluation:
```html
<!-- Logical AND with negation -->
<div data-w-show="isReady && !hasError">Ready to go!</div>

<!-- Logical OR with comparisons -->
<span data-w-show="status === 'active' || status === 'pending'">Processing</span>

<!-- Operator precedence & parenthesized grouping -->
<div data-w-show="(role === 'admin' || role === 'editor') && isVerified">Staff Access</div>

<!-- String literals with operator characters are preserved without false splits -->
<div data-w-show="category === 'Rock && Roll'">Music Category</div>
```

### 12.5 Controller Error Boundary (`onError` & `w-controller:error`)
Controllers provide isolated error boundaries for synchronous and asynchronous action throws and task failures:
```ts
export default defineController({
  name: 'profile-editor',
  state: () => ({ saving: false }),

  // 1. Definition-level error boundary
  onError(err, ctx, meta) {
    console.error(`[${ctx.name}] Error during ${meta.phase}:`, err);
    // ctx.lastError is automatically recorded
  },

  actions: {
    async save({ state, api, lastError, clearError }) {
      clearError(); // reset last error
      await api.post('/api/profile', { ... });
    },
  },
});
```
- **Context Access**: Read the most recent error via `ctx.lastError` and reset via `ctx.clearError()`.
- **Dynamic Listeners**: Attach dynamic listeners with `ctx.onError((err, meta) => void)` which automatically unregister on disconnect.
- **DOM Bubbling Event**: When an error occurs, `rootEl` dispatches a bubbling `w-controller:error` `CustomEvent` (`evt.detail = { error, controllerName, instanceId, action, phase }`) that can be caught at any container boundary or by global loggers.

---

## 13. Client Storage & State Persistence (`core/client/storage`)

Webspresso includes a zero-dependency, namespaced, quota-safe storage abstraction for offline resilience, form draft preservation, and state hydration.

### 13.1 Namespacing & Safety
- **Prefix Isolation**: All entries default to `w:` namespace (`w:<key>` or `w:<controller>:<key>`). Calling `adapter.clear()` only purges keys matching the adapter's prefix, never disturbing third-party browser storage.
- **Zero-Crash Resilience**: Catches `QuotaExceededError`, security/permission blocks, or corrupted JSON strings, falling back safely without unhandled exceptions.
- **SSR / Node.js Mocking**: In non-browser environments, seamlessly utilizes an in-memory `MemoryStorage` backend.

### 13.2 Declarative Controller State Persistence (`persist`)
```ts
export default defineController({
  name: 'filters',
  state: () => ({ search: '', category: 'all', page: 1 }),

  // Persist specific keys to localStorage with 50ms write debounce
  persist: {
    keys: ['search', 'category'],
    storage: 'local', // 'local' | 'session' | 'memory'
    debounce: 50,
  },

  actions: {
    reset(ctx) {
      ctx.state.search = '';
      ctx.state.category = 'all';
      ctx.clearPersistedState(); // Clears stored entry
    },
  },
});
```

### 13.3 Programmatic Context Storage (`ctx.storage`)
- `ctx.storage.local`: Scoped to `w:<controllerName>:` in `localStorage`.
- `ctx.storage.session`: Scoped to `w:<controllerName>:` in `sessionStorage`.
- `ctx.storage.memory`: In-memory volatile store.
- `ctx.storage.scoped(sub)`: Further nested sub-namespaces (e.g. `w:<controllerName>:<subprefix>:`).
- `ctx.storage.global`: Root application storage (`w:` prefix).

### 13.4 Form Draft Persistence (`data-w-persist-draft`)
```html
<form data-w-form="checkout" data-w-persist-draft="session">
  <input type="text" name="shipping_address">
  <!-- Sensitive fields are automatically excluded -->
  <input type="password" name="password">
  <input type="file" name="attachment">
  <input type="text" name="cvv" data-w-no-draft="true">
  <button type="submit">Submit</button>
</form>
```
- Restores draft on mount and emits bubbling `w-form:draft-restored` event.
- Excludes passwords, file inputs, and fields marked `data-w-no-draft="true"`.
- Clears draft automatically on successful submit.
- Programmatic API on form handle: `form.saveDraft()`, `form.restoreDraft()`, `form.clearDraft()`, `form.hasDraft`.

### 13.5 Fragment Input Persistence (`data-w-persist-input`)
```html
<div data-w-fragment="ordersList" data-w-persist-input="session">
  <!-- Contents -->
</div>
```
- Hydrates fragment input parameters from storage on initial mount if server HTML provides empty defaults.
- Updates storage automatically when fragment is refreshed with new inputs.
- Coordinator access: `coordinator.getStoredInput('ordersList')`, `coordinator.clearStoredInput('ordersList')`.

---

## 14. Client Services & Optional Lazy UI Hosts (`core/client/services` & `core/client/host`)

Applications can define shared, lazy-loaded client services (e.g. toast notifications, confirm dialogs, clipboard helpers) without adding UI widget opinions to core:

- **Registration (`defineClientService`)**:
  ```ts
  import { bootClient, defineClientService, type InferClientServicesMap } from 'webspresso/client';

  export const services = {
    toast: defineClientService({ load: () => import('./services/toast') }),
    clipboard: defineClientService({ load: () => import('./services/clipboard') }),
  };

  declare module 'webspresso' {
    interface AppClientServices extends InferClientServicesMap<typeof services> {}
  }

  bootClient({ services });
  ```
- **Explicit Lazy Resolution (`ctx.services.get(name)`)**:
  - In controller actions/hooks: `const toast = await services.get('toast');`
  - In form hooks: `form.onSuccess(async (data, { services }) => { const toast = await services.get('toast'); ... })`
  - Side-effect service errors inside `form.onSuccess` are isolated so they never mark a completed form mutation as rolled back or failed.
- **Lifecycle & Isolation Invariants**:
  - Scoped per `ClientRuntime` instance (shared across controllers in the same runtime; isolated across separate runtimes).
  - Concurrent `services.get(name)` calls share a single initialization promise.
  - Failed initialization cleans up partial resources/hosts and evicts the failed promise so subsequent calls can retry.
  - Unmounting a controller never disposes shared services; `runtime.destroy()` idempotently disposes all services, aborts/cleans late-resolving initializations, and unmounts UI hosts.
- **Optional UI Host (`mountHost`)**:
  - DOM-less services never allocate a host manager or touch the DOM.
  - Services that need shared UI call `mountHost(key, options)` inside `create(ctx)` to attach to a layout target or lazily create `<div data-w-host="<key>">` outside fragment patch regions, protected from removal during `morphDomTrees`.

---

## 15. React Query-Style Automatic Invalidation & Background Refetching

SSR Fragments (`defineFragment` / `[data-w-fragment]`), controller `tasks`, and `bootClient` support React Query-style automatic background revalidation:

- **Options**: `staleTime` (`number | '5s'`), `refetchOnWindowFocus` (`boolean | 'always'`), `refetchOnReconnect` (`boolean | 'always'`), `refetchOnMount` (`boolean | 'always'`), `refetchInterval` (`number | '10s' | false`), `refetchIntervalInBackground` (`boolean`, default `false`).
- **DOM Attributes**: `data-w-stale-time`, `data-w-refetch-on-focus`, `data-w-refetch-on-reconnect`, `data-w-refetch-on-mount`, `data-w-refetch-interval`, `data-w-refetch-in-background`.
- **Coalescing & Cleanup**: Multiple fragments triggered on window focus, reconnect, or interval ticks are deduplicated and batched into a single `POST /__webspresso/fragments` call. Hidden tabs pause `refetchInterval` by default (`refetchIntervalInBackground: false`), and all timers/listeners are cleaned up on unmount or `runtime.destroy()`.

---

## 16. Core Runtime Contracts & Invariants

1. **Mutation Success vs Refresh/Hook Error & Lost Mutation Responses (`outcomeUnknown`)**:
   - Once a server mutation (`POST`, `PUT`, `PATCH`, `DELETE`) commits and returns HTTP 2xx, `form.submit()` resolves with `{ ok: true, submitted: true, data }`.
   - If a subsequent automatic fragment invalidation refresh fails (e.g. HTTP 503) or an `onSuccess` callback / notification service throws, the mutation is **not** marked as failed or rolled back (`ok` remains `true`, and `refreshError` / `hookError` are attached to the result).
   - Calling `runtime.fragments.retryFailed()` (or `ctx.retryFailedFragments()`) retries **only** the failed fragment refresh batch (`POST /__webspresso/fragments`) without re-sending any mutation.
   - If a mutation request was already dispatched over the network (`error.dispatched === true`) and fails due to a timeout, network drop, or mid-flight abort before a response arrives, `ClientRequestError` sets `outcomeUnknown: true` and `outcome: 'unknown'` (and `form.submit()` returns `{ ok: false, outcomeUnknown: true, outcome: 'unknown' }`), distinguishing an uncertain commit state from pre-dispatch cancellation (`outcome: 'not_sent'`) or an explicit server error response (`outcome: 'failed'`).

2. **Form Baseline, Dirty Tracking, Reset/Clear & In-Flight Edits**:
   - `form.dirty` is computed against `form.baseline` (captured from initial SSR values, `form.fill(values, { baseline: true })`, or the last committed submission).
   - If the user edits a field back to its baseline value, `form.dirty` automatically returns to `false`.
   - Calling `form.submit()` cancels any pending debounced draft write (`saveDraft`) so a cleared draft is never resurrected after a fast submit.
   - If the user types new edits while `form.submit()` is in-flight, completion of the earlier submission updates `form.baseline` to the committed snapshot **without** running `clear()` / `reset()`, preserving the user's newer unsubmitted edits in the DOM, keeping `form.dirty === true`, and persisting the updated draft.

3. **Task Auto-Refetch Boundaries**:
   - Global `bootClient({ staleTime, refetchOnWindowFocus, refetchOnReconnect, refetchInterval })` options apply **only** to SSR fragments (`[data-w-fragment]`), never to controller tasks.
   - Controller tasks (`ctx.task` / `tasks: { ... }`) opt into background revalidation individually and reuse their most recent execution arguments (`task.lastArgs`).
   - Tasks marked `{ mutation: true }` or `{ kind: 'mutation' }` never auto-refetch on mount, focus, reconnect, or interval ticks.

4. **Fragment Input, Multi-Instance Targeting, Partial Batch Failure & Nested Preservation**:
   - `ctx.fragment(idOrName).input` resolves by exact `instanceId` (`data-w-fragment-id`), `<name>:default`, or fragment `name` (`data-w-fragment`), and `ctx.fragment(name).inputs` returns `{ [instanceId]: input }` across all mounted instances of that fragment.
   - `refresh(name, input)` refreshes all mounted instances with `data-w-fragment="<name>"` (deduplicating parent/child), whereas `refresh(instanceId, input)` refreshes only that specific instance.
   - `inst.input` is updated only when a newer response (`reqVersion >= inst.version`) is actually applied to the DOM; superseded responses neither patch the DOM nor run `onSuccess`.
   - During a parent fragment refresh, nested child fragments preserve their `instanceId`, runtime `input`, and active focused form controls/selection range.
   - If a multi-fragment refresh batch partially fails on the server, succeeded fragments are patched into the DOM while failed fragments are reported in `{ ok: false, partial: true, refreshed, errors }`, and `retryFailed()` retries only the failed fragment(s).

5. **Service & UI Host Ownership (`created: true` vs Layout Host)**:
   - `mountHost(key)` sets `host.created = true` when the runtime creates `<div data-w-host="<key>">`, and `host.created = false` when attaching to a pre-existing layout element.
   - On `runtime.destroy()`, runtime-created hosts (`created: true`) are removed from the DOM, whereas layout-owned hosts (`created: false`) are cleared and have their original attributes (`id`, `className`, custom attributes) restored without removing the element from the layout.

6. **Persistence Restore Priority & Reconciliation**:
   - Controller state priority: `state()` initial defaults → overridden by validated `persist` storage values on mount (corrupted or mismatched types are ignored).
   - Fragment input priority: SSR `data-w-fragment-input` represents the initial rendered HTML; if `data-w-persist-input` finds a differing stored filter, `inst.input` remains aligned with the visible SSR HTML until the automatic reconciliation refresh completes and patches the DOM.
   - Explicit user selection of default filter values (e.g. `status: 'all'`, `search: ''`) writes those values to storage so subsequent DOM scans never overwrite an explicit reset with stale storage.

---

## 17. LiveView / Livewire-Inspired Opt-In Enhancements

- **Widget DOM Ownership (`data-w-ignore`)**: `data-w-ignore` / `data-w-ignore="children"` preserves inner DOM while syncing root attributes; `data-w-ignore="self"` skips root attribute sync while morphing children; `data-w-ignore="all"` skips both. Parent removal or key change still removes the node and invokes `disconnect()` / cleanup.
- **Token-Level Class & Ownership Sync (`data-w-class`, `data-w-class:*`)**: Preserves client-managed class tokens during fragment patches while applying server class updates; removing `data-w-class`/`data-w-show`/`data-w-disabled`/`data-w-model` releases ownership immediately. Dev mode emits `ownership:conflict` diagnostics when server HTML also writes a client-owned token/attribute.
- **Patch Lifecycle Hooks (`beforePatch` / `afterPatch`)**: Defined on `defineController` (and per-refresh options). `beforePatch` runs synchronously before morphing (ancestor → descendant); `afterPatch` runs after morphing (descendant → ancestor). Never called on superseded responses; errors are isolated via `onError`; rapid patch bursts (>5 in 100ms) emit `PATCH_HOOK_LOOP_DETECTED`.
- **Form `touched`, `submitted`, & `errorDisplay: 'touched'`**: Tracks `touched` / `touchedFields` / `submitted` independently from `dirty`. With `data-w-error-mode="touched"`, errors appear only for touched fields until submit. `fill(..., { baseline: true })` resets `touched` and errors.
- **Delayed Loading Indicators (`data-w-loading-delay`)**: `disabled`, `data-w-busy`, and `aria-busy` apply immediately to prevent double-submit; visual `data-w-loading-text` / `data-w-loading-class` / `data-w-loading-hide` wait for the delay using generation tokens and unmount cleanup.
- **Event Debounce & Throttle (`data-w-on:input.debounce.300`)**: Supports `.debounce.<ms>` and `.throttle.<ms>` with `.leading` / `.trailing`, IME composition guard, captured `actionEl`, and automatic cancel on form `reset` or unmount while `data-w-model` updates immediately.
- **Lazy SSR Fragments (`lazy: true`)**: Skips `load()` on initial SSR, renders `placeholder` / `placeholderTemplate` with `data-w-lazy="visible"`, and loads via `IntersectionObserver` (batched) or explicit `refresh()`. Invalidations while unloaded mark stale without fetching. *Progressive enhancement note*: lazy fragment content requires JS in the browser; SEO-critical content should remain standard eager SSR.
- **Field-Level Server Validation (`defineApi({ validateFields, validate })`)**: `form.validateField(name)` sends `X-Webspresso-Validate-Fields` (skipping `handlerFn` on the server), ignores stale responses, preserves other field errors, and isolates network/5xx errors without marking fields invalid. Supports `data-w-validate="blur|debounce:300"`.
- **Incremental Keyed List Updates**: `fragment.refresh(input, { mode: 'append' | 'prepend', limit, target, removeKeys })` appends/prepends keyed items (`data-w-key` / `id`), updates existing keys in place via `morphDomTrees`, removes `removeKeys`, and trims to `limit`.
- **Upload Progress, Cancel & Previews**: Uses `XMLHttpRequest` when `onUploadProgress` is provided, exposing `form.uploads`, `form.cancelUpload()`, `form.createPreviewUrl()`, and automatic `URL.revokeObjectURL()` cleanup on reset/unmount.

---

## 18. Ergonomic Directives, Request State Sync & Centralized Error Tracking

- **Additional Directives (`data-w-submit`, `data-w-style:<prop>`, `data-w-attr:<name>`)**:
  - `data-w-submit="actionName"` binds a `<form>` submit event with automatic `event.preventDefault()`.
  - `data-w-style:<prop>="expr"` and `data-w-attr:<name>="expr"` reactively update inline CSS properties and HTML attributes (`null`/`undefined`/`false` removes the property/attribute).
  - CSP-safe expression evaluation supports ternary conditionals (`cond ? a : b`) and `+` concatenation/addition (`width + 'px'`).
- **Mutable Per-Instance Helpers (`ctx.locals`)**: `ctx` is frozen (`Object.freeze`) to protect framework contracts; store imperative per-instance helpers or non-reactive caches on `ctx.locals` instead of mutating `ctx` or DOM elements.
- **Automatic Request State Sync (`tasks` `stateKey`/`syncState` & `ctx.request()`)**:
  - Tasks accept `stateKey`, `pendingKey`, `dataKey`, `errorKey`, or `syncState` to automatically write `'idle' | 'pending' | 'success' | 'failure'` into reactive controller `state` (ignoring superseded `latest` runs), and expose `task.status` + `task.reset()`.
  - For ad-hoc requests inside actions, use `await ctx.request('saveStatus', ({ signal }) => ctx.api.post(...))` or `ctx.request({ statusKey, dataKey, errorKey }, fn)`.
- **Centralized Error Tracking (`createControllerRuntime({ onError })`)**: All runtime, async DOM action, `effect`, `interval`, `timeout`, `listener`, and cleanup/dispose errors route through `handleControllerError` -> `debug` + `options.onError`.
- **Safe Client Context & Route Provider (`ctx.route`, `ctx.context`, `ctx.inject()`, `fsy.clientContext()`)**:
  - Emit public SSR route & config data safely in templates via `{{ fsy.clientContext(data, { allow: ['publishOrigin', 'maxTokens'], schema }) | safe }}` (renders a CSP-safe `<script type="application/json" id="__webspresso_context__">` tag with HTML escaping).
  - Read deep-frozen route metadata (`ctx.route` -> `{ path, pattern, params, query }`) and injected values (`ctx.context`, `ctx.inject('features.ai', false)`) inside any controller.
  - Extend client-side via `bootClient({ context: { ... } })` or `runtime.provide(key, value)`. Security relies on explicit opt-in, positive `allow` / Zod `schema` filtering, null-prototype maps, and `deepFreeze` (never automatic server/env dumps).
- **Cross-Tab Sync (`sync`, `ctx.broadcast`, `ctx.onBroadcast`, `syncTabs`)**:
  - Share specific controller state keys across open browser tabs via `defineController({ sync: { keys: ['theme'], channel: 'prefs' } })` (echo-loop safe via `tabId`).
  - Fragment invalidations (`invalidate(['todos'])` / `apiResult`) automatically broadcast across tabs over `BroadcastChannel` (with `localStorage.storage` fallback; disable with `syncTabs: false`).
  - Send/receive custom cross-tab messages with `ctx.broadcast(topic, payload)` and `ctx.onBroadcast(topic, handler)` (auto-cleaned up on disconnect).
- **Dev-Only Client Logger (`ctx.log`, `runtime.log`)**:
  - `ctx.log.debug/info/warn/error(message, data)` logs to both the browser console and the Webspresso DevTools **Logs** tab (with automatic sensitive-key redaction).
  - Under `NODE_ENV=production`, `debug` / `devtool` modules are stripped via dead-code elimination and `ctx.log` resolves to zero-allocation `NOOP_LOGGER`.

---

## 19. Client i18n, Scoped Hydration & Fragment Locale Propagation

- **Zero-Leak Opt-In Hydration (`fsy.clientI18n()` & `definePage({ clientI18n })`)**:
  - Hydrate only explicitly allowlisted namespaces or keys into `<script type="application/json" id="__webspresso_i18n__">` using a positive dot-segment allowlist:
    - In templates: `{{ fsy.clientI18n({ allow: ['common', 'cart'], keys: ['nav.home'] }) }}` (returns a Nunjucks `SafeString`).
    - In page modules: `definePage({ clientI18n: { allow: ['common', 'cart'] }, load })` (auto-injects once before `</head>` unless already emitted).
  - `'*'` and `allowAll` are strictly rejected; segment-boundary matching ensures `allow: ['admin']` never matches `admin_secret`; fallback translations are pre-merged; max nesting depth is 8; `__proto__`/`constructor`/`prototype` are stripped; JSON is escaped with `escapeJsonForHtml`.
- **Reactive Client Translator (`webspresso/client/i18n`, `ctx.t`, `ctx.locale`, `runtime.setLocale`)**:
  - Controllers (`ControllerContext`) and Client Services (`ClientServiceContext`) receive `ctx.t` and reactive `ctx.locale`.
  - Exact server `createTranslator` parity: dot-path lookup, single-pass `{{param}}` interpolation (plain text only, immune to second-order injection), `t.plural(key, count, params)` (`Intl.PluralRules`), `t.number()`, `t.currency()`, `t.date()`, `t.relativeTime()`, `t.has()`.
  - `await runtime.setLocale(nextLocale, { messages?, merge?, refreshFragments? })` validates strict BCP-47 (`/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i`, max 16 chars), updates reactive `computed`/`effect`/`watch` consumers, updates `<html lang>`, and refreshes active SSR fragments with `X-Webspresso-Locale`.
  - **Lite Runtime (`webspresso/client/lite`)**: `+0 B` default overhead; opt in by passing `createLiteClientRuntime({ i18n: createClientI18n() })`.
- **Automatic Locale Propagation & Cache Safety**:
  - Fragment refreshes (`POST /__webspresso/fragments`) and client API calls automatically attach `X-Webspresso-Locale` (validated server-side via BCP-47).
  - SSR, API, and fragment responses emit `Vary: Accept-Language, X-Webspresso-Locale` to prevent shared-cache poisoning.









