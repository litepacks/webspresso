/**
 * Admin Panel Z-Index & Scroll Isolation Contract Tests
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function walkJsFiles(dirRel) {
  const absDir = path.join(ROOT, dirRel);
  const results = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = path.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkJsFiles(rel));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(rel);
    }
  }
  return results;
}

describe('Admin Panel Z-Index & Scroll Layering Contract', () => {
  const indexSource = readRel('plugins/admin-panel/index.js');

  const LOCAL_TOKENS = [
    'base',
    'sticky-cell',
    'sticky-header',
    'sticky-corner',
  ];

  const GLOBAL_TOKENS = [
    'sticky-bar',
    'topbar',
    'sidebar-backdrop',
    'sidebar',
    'bulk-bar',
    'dropdown',
    'drawer-backdrop',
    'drawer',
    'modal-backdrop',
    'modal',
    'picker-modal',
    'confirm-modal',
    'toast',
    'tooltip',
  ];

  it('defines all canonical --z-* CSS tokens in plugins/admin-panel/index.js with strictly monotonic ordering', () => {
    const parseToken = (name) => {
      const re = new RegExp(`--z-${name}:\\s*(\\d+)\\s*;`);
      const match = indexSource.match(re);
      expect(match, `Missing CSS token --z-${name}`).not.toBeNull();
      return Number(match[1]);
    };

    const localValues = LOCAL_TOKENS.map(parseToken);
    for (let i = 1; i < localValues.length; i++) {
      expect(
        localValues[i],
        `Expected --z-${LOCAL_TOKENS[i]} (${localValues[i]}) > --z-${LOCAL_TOKENS[i - 1]} (${localValues[i - 1]})`
      ).toBeGreaterThan(localValues[i - 1]);
    }

    const globalValues = GLOBAL_TOKENS.map(parseToken);
    for (let i = 1; i < globalValues.length; i++) {
      expect(
        globalValues[i],
        `Expected --z-${GLOBAL_TOKENS[i]} (${globalValues[i]}) > --z-${GLOBAL_TOKENS[i - 1]} (${globalValues[i - 1]})`
      ).toBeGreaterThan(globalValues[i - 1]);
    }

    // Confirm Modal < Confirm < Toast and Picker < Confirm < Toast
    expect(parseToken('modal')).toBeLessThan(parseToken('picker-modal'));
    expect(parseToken('picker-modal')).toBeLessThan(parseToken('confirm-modal'));
    expect(parseToken('confirm-modal')).toBeLessThan(parseToken('toast'));
  });

  it('defines all canonical .z-admin-* utility classes and isolation helpers in plugins/admin-panel/index.js', () => {
    expect(indexSource).toMatch(/\.admin-scroll-isolate\s*\{[^}]*isolation:\s*isolate/);
    expect(indexSource).toMatch(/\.admin-sticky-thead\s*\{[^}]*z-index:\s*var\(--z-sticky-header\)/);

    for (const token of GLOBAL_TOKENS) {
      const re = new RegExp(`\\.z-admin-${token}\\s*\\{\\s*z-index:\\s*var\\(--z-${token}\\);\\s*\\}`);
      expect(indexSource, `Missing utility class .z-admin-${token}`).toMatch(re);
    }
  });

  it('aligns .admin-table-sticky-first to 48px matching checkbox column width', () => {
    expect(indexSource).toMatch(/\.admin-table-sticky-first\s*\{[^}]*left:\s*48px;/);
    expect(indexSource).toMatch(/\.admin-table-sticky-check\s*\{[^}]*z-index:\s*var\(--z-sticky-cell\);/);
    expect(indexSource).toMatch(/th\.admin-table-sticky-first\s*\{[^}]*z-index:\s*var\(--z-sticky-corner\);/);
  });

  it('isolates the record list scroll container with .admin-scroll-isolate and uses .admin-sticky-thead', () => {
    const recordListSource = readRel('plugins/admin-panel/client/parts/08-record-list.js');
    expect(recordListSource).toContain('.admin-scroll-isolate.overflow-auto');
    expect(recordListSource).toContain('.admin-sticky-thead');
  });

  it('has zero hardcoded 9999 or 10000 z-index values in admin-panel and built-in plugin admin components', () => {
    const filesToCheck = [
      ...walkJsFiles('plugins/admin-panel'),
      'plugins/file-manager/admin-component.js',
      'plugins/queue/admin-component.js',
      'plugins/security/admin-component.js',
      'plugins/webhooks/admin-component.js',
      'plugins/email/admin-component.js',
    ];

    const forbiddenPattern = /(?:z-index\s*:\s*(?:9999|10000)|z-\[(?:9999|10000)\])/;

    for (const rel of filesToCheck) {
      const content = readRel(rel);
      expect(content, `Found hardcoded 9999/10000 z-index in ${rel}`).not.toMatch(forbiddenPattern);
    }
  });

  it('uses semantic .z-admin-* layers across shell, popovers, modals, confirm, toast, and plugin components', () => {
    expect(readRel('plugins/admin-panel/modules/menu.js')).toContain('.z-admin-topbar');
    expect(readRel('plugins/admin-panel/modules/menu.js')).toContain('.z-admin-sidebar-backdrop');
    expect(readRel('plugins/admin-panel/modules/menu.js')).toContain('.z-admin-sidebar');
    expect(readRel('plugins/admin-panel/modules/menu.js')).toContain('.z-admin-toast');

    expect(readRel('plugins/admin-panel/modules/bulk-actions.js')).toContain('.z-admin-bulk-bar');
    expect(readRel('plugins/admin-panel/modules/bulk-actions.js')).toContain('lg:left-64');
    expect(readRel('plugins/admin-panel/modules/bulk-actions.js')).toContain('.z-admin-confirm-modal');

    expect(readRel('plugins/admin-panel/client/parts/02-filter-components.js')).toContain('.z-admin-drawer-backdrop');
    expect(readRel('plugins/admin-panel/client/parts/02-filter-components.js')).toContain('.z-admin-drawer');

    const fieldRenderers = readRel('plugins/admin-panel/client/parts/04-field-renderers.js');
    expect(fieldRenderers).toContain('z-admin-dropdown');
    expect(fieldRenderers).not.toContain('transition-colors.relative.z-30');

    expect(readRel('plugins/admin-panel/client/parts/07-model-list.js')).toContain('.z-admin-dropdown');
    expect(readRel('plugins/admin-panel/client/parts/09-record-form.js')).toContain('.z-admin-sticky-bar');

    const customPages = readRel('plugins/admin-panel/modules/custom-pages.js');
    expect(customPages).toContain('.z-admin-modal');
    expect(customPages).toContain('.z-admin-confirm-modal');
    expect(customPages).toContain('.z-admin-toast');

    const fileManager = readRel('plugins/file-manager/admin-component.js');
    expect(fileManager).toContain('.z-admin-picker-modal');
    expect(fileManager).toContain('.z-admin-bulk-bar');
    expect(fileManager).toContain('lg:left-64');
    expect(fileManager).toContain('.admin-scroll-isolate');
    expect(fileManager).toContain('window.notify');

    expect(readRel('plugins/queue/admin-component.js')).toContain('z-admin-modal');
    expect(readRel('plugins/queue/admin-component.js')).toContain('z-admin-toast');
    expect(readRel('plugins/security/admin-component.js')).toContain('.z-admin-modal');
    expect(readRel('plugins/webhooks/admin-component.js')).toContain('.z-admin-modal');
    expect(readRel('plugins/webhooks/admin-component.js')).toContain('.z-admin-toast');
    expect(readRel('plugins/email/admin-component.js')).toContain('.z-admin-modal');
    expect(readRel('plugins/email/admin-component.js')).toContain('.z-admin-toast');
  });
});
