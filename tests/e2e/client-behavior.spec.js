const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  createClientBehaviorExampleApp,
  buildBrowserDemoBundle,
} = require('../../examples/client-behavior/server');
const store = require('../../examples/client-behavior/store');

let server;
let baseURL;

test.describe('Client Behavior Example App (Real Browser E2E)', () => {
  test.beforeAll(async () => {
    const exampleDir = path.resolve(__dirname, '../../examples/client-behavior');
    buildBrowserDemoBundle(exampleDir);

    const { app } = createClientBehaviorExampleApp({ isDev: true });
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseURL = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  test.beforeEach(() => {
    store.resetStore();
  });

  test.afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('validates form (422), creates todo via data-w-form, invalidates fragments, and runs shorthand insights task', async ({ page }) => {
    await page.goto(`${baseURL}/todos`);

    // 1. Trigger 422 validation error (< 3 chars)
    const createForm = page.locator('form[data-w-form="create-todo"]');
    const titleInput = createForm.locator('input[name="title"]');
    await titleInput.fill('ab');
    await createForm.locator('button[type="submit"]').click();

    await expect(createForm.locator('[data-w-error="title"]')).toContainText('at least 3 characters');

    // 2. Submit valid todo and verify fragment invalidation updates SSR list without full reload
    await titleInput.fill('Playwright E2E Task');
    await createForm.locator('button[type="submit"]').click();

    await expect(page.locator('[data-w-fragment="list"]')).toContainText('Playwright E2E Task');
    await expect(titleInput).toHaveValue(''); // data-w-clear="true"

    // 3. Run shorthand insights task (tasks.insights)
    const insightsBtn = page.getByTestId('load-insights-btn');
    await insightsBtn.click();

    const insightsPanel = page.getByTestId('insights-panel');
    await expect(insightsPanel).toBeVisible();
    await expect(page.getByTestId('insights-detail')).toContainText('Completion:');
  });

  test('preserves search input focus and typed value during fragment refresh', async ({ page }) => {
    await page.goto(`${baseURL}/todos`);

    const searchInput = page.locator('[data-w-target="searchInput"]');
    await searchInput.focus();
    await searchInput.fill('architecture');

    // Trigger fragment refresh via create-todo while search input is focused
    await page.evaluate(async () => {
      const res = await fetch('/api/todos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ title: 'Focused Refresh Item', priority: 'high', category: 'architecture' }),
      });
      if (!res.ok) throw new Error('Failed to create todo');
    });

    await expect(searchInput).toHaveValue('architecture');
  });

  test('submits native HTML form with JavaScript disabled and redirects back to /todos', async ({ browser }) => {
    const noJsContext = await browser.newContext({ javaScriptEnabled: false });
    const page = await noJsContext.newPage();

    try {
      await page.goto(`${baseURL}/todos`);

      const createForm = page.locator('form[data-w-form="create-todo"]');
      await createForm.locator('input[name="title"]').fill('No-JS Browser Task');
      await Promise.all([
        page.waitForURL(`${baseURL}/todos`),
        createForm.locator('button[type="submit"]').click(),
      ]);

      await expect(page.locator('[data-w-fragment="list"]')).toContainText('No-JS Browser Task');
    } finally {
      await noJsContext.close();
    }
  });
});
