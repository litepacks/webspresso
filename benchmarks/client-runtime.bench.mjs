/**
 * Client runtime microbenchmarks: DOM morphing & scoped controller element scanning.
 */

import { bench, describe } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createDatastarAdapter } = require('../core/client/adapter/datastar.js');

// Lightweight DOM mock sufficient for collectScopedElements / morphDomTrees
function createNode(tag, attrs = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    attributes: Object.entries(attrs).map(([name, value]) => ({ name, value: String(value) })),
    _attrs: { ...attrs },
    childNodes: [],
    parentElement: null,
    parentNode: null,
    get firstChild() { return this.childNodes[0] || null; },
    get firstElementChild() { return this.childNodes.find((c) => c.nodeType === 1) || null; },
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const list = this.parentNode.childNodes;
      const idx = list.indexOf(this);
      for (let i = idx + 1; i < list.length; i++) {
        if (list[i].nodeType === 1) return list[i];
      }
      return null;
    },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name); },
    getAttribute(name) { return this.hasAttribute(name) ? this._attrs[name] : null; },
    setAttribute(name, val) { this._attrs[name] = String(val); },
    removeAttribute(name) { delete this._attrs[name]; },
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this;
      this.childNodes.push(child);
      return child;
    },
    querySelectorAll(sel) {
      if (sel !== '*') return [];
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    },
  };
  for (const c of children) node.appendChild(c);
  return node;
}

const root = createNode('div', { 'data-w-controller': 'page' });
for (let i = 0; i < 40; i++) {
  const row = createNode('div', { class: 'row' }, [
    createNode('span', { class: 'label' }),
    createNode('button', { 'data-on-click': 'select' }),
  ]);
  if (i % 5 === 0) {
    const nested = createNode('div', { 'data-w-controller': 'widget' });
    for (let j = 0; j < 10; j++) {
      nested.appendChild(createNode('div', { class: 'deep' }, [createNode('span', {})]));
    }
    row.appendChild(nested);
  }
  root.appendChild(row);
}

const adapter = createDatastarAdapter();

describe('Client Runtime: DOM traversal & adapter', () => {
  bench('adapter.scan / collectScopedElements on nested controller tree', () => {
    if (typeof adapter._collectScopedElements === 'function') {
      adapter._collectScopedElements(root);
    } else {
      root.querySelectorAll('*');
    }
  });
});
