// Model List Component
const ModelList = {
  _load() {
    state.loading = true;
    state.error = null;
    m.redraw();
    return api.get('/models')
      .then(result => {
        state.models = result.models || [];
      })
      .catch(err => {
        state.error = err.message;
      })
      .finally(() => {
        state.loading = false;
        m.redraw();
      });
  },
  oninit(vnode) {
    vnode.state._stopPoll = null;
    vnode.state.refreshing = false;
    ModelList._load();
    vnode.state._stopPoll = runAdminAutoRefresh(() => ModelList._load());
  },
  onremove(vnode) {
    if (vnode.state._stopPoll) vnode.state._stopPoll();
  },
  view: (vnode) => m(Layout, [
    m('.flex.items-center.justify-between.mb-6', [
      m('h2.text-2xl.font-bold', 'Models'),
      m(RefreshIconButton, {
        title: 'Reload models',
        spinning: vnode.state.refreshing || state.loading,
        onclick: () => {
          vnode.state.refreshing = true;
          m.redraw();
          ModelList._load().finally(() => {
            vnode.state.refreshing = false;
            m.redraw();
          });
        },
      }),
    ]),
    state.error ? m('.bg-red-100.border.border-red-400.text-red-700.px-4.py-3.rounded.mb-4', state.error) : null,
    state.loading
      ? m('p.text-gray-600', 'Loading models...')
      : state.models.length === 0
        ? m('p.text-gray-600', 'No models enabled in admin panel. Make sure your models have admin: { enabled: true }')
        : m('.grid.grid-cols-1.md:grid-cols-2.lg:grid-cols-3.gap-4', 
            state.models.map(model => 
              m('a.bg-white dark:bg-slate-800.p-6.rounded.shadow.hover:shadow-lg.transition', {
                href: '/models/' + model.name,
                onclick: (e) => {
                  e.preventDefault();
                  m.route.set('/models/' + model.name);
                }
              }, [
                model.icon ? m('span.text-2xl.mb-2.block', model.icon) : null,
                m('h3.font-semibold.text-lg', model.label || model.name),
                m('p.text-sm.text-gray-600 dark:text-slate-400.mt-2', model.table),
              ])
            )
          ),
  ]),
};

// Format cell value based on column type
function formatCellValue(value, col, record = null) {
  if (value === null || value === undefined) {
    return m('span.text-gray-400 dark:text-slate-500.italic', 'null');
  }

  const customRendererType = (col && col.customField && col.customField.type) || (col && col.type);
  const custom = window.__customFieldRenderers && window.__customFieldRenderers[customRendererType];
  if (custom && custom.display) {
    try {
      if (typeof custom.display === 'object' && custom.display.view) {
        return m(custom.display, { value, col, record });
      } else if (typeof custom.display === 'function') {
        return custom.display(value, record);
      }
    } catch (err) {
      console.error('[Admin Panel] Error rendering custom field display for "' + customRendererType + '":', err);
      return String(value);
    }
  }

  // Badge formatting for status / enum / mapped values
  const badgeMap = (col && col.badge) || (col && col.customField && col.customField.badge);
  if (badgeMap && typeof badgeMap === 'object') {
    const valStr = String(value);
    const color = badgeMap[valStr] || badgeMap['*'] || 'gray';
    const colorClasses = {
      green: 'bg-green-100 text-green-800 dark:bg-green-950/60 dark:text-green-300 border border-green-200 dark:border-green-800',
      red: 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300 border border-red-200 dark:border-red-800',
      blue: 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200 dark:border-blue-800',
      amber: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800',
      yellow: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800',
      purple: 'bg-purple-100 text-purple-800 dark:bg-purple-950/60 dark:text-purple-300 border border-purple-200 dark:border-purple-800',
      violet: 'bg-purple-100 text-purple-800 dark:bg-purple-950/60 dark:text-purple-300 border border-purple-200 dark:border-purple-800',
      indigo: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800',
      gray: 'bg-gray-100 text-gray-800 dark:bg-slate-800 dark:text-slate-300 border border-gray-200 dark:border-slate-700',
    }[color] || 'bg-gray-100 text-gray-800 dark:bg-slate-800 dark:text-slate-300 border border-gray-200 dark:border-slate-700';

    return m('span.inline-flex.items-center.px-2.5.py-0.5.rounded-full.text-xs.font-medium.' + colorClasses, valStr);
  }

  switch (col?.type) {
    case 'boolean':
      return value 
        ? m('span.inline-flex.items-center.px-2.py-1.rounded-full.text-xs.font-medium.bg-green-100.text-green-800', '✓ Yes')
        : m('span.inline-flex.items-center.px-2.py-1.rounded-full.text-xs.font-medium.bg-gray-100 dark:bg-slate-800.text-gray-600', '✗ No');
    
    case 'datetime':
    case 'timestamp':
      try {
        const date = new Date(value);
        return isNaN(date.getTime()) ? String(value) : date.toLocaleString();
      } catch { return String(value); }
    
    case 'date':
      try {
        const date = new Date(value);
        return isNaN(date.getTime()) ? String(value) : date.toLocaleDateString();
      } catch { return String(value); }
    
    case 'json':
    case 'array':
      if (Array.isArray(value)) {
        return value.length > 0 
          ? m('span.text-xs.bg-gray-100 dark:bg-slate-800.px-2.py-1.rounded', value.slice(0, 3).join(', ') + (value.length > 3 ? '...' : ''))
          : m('span.text-gray-400', '[]');
      }
      if (typeof value === 'object') {
        return m('span.text-xs.bg-gray-100 dark:bg-slate-800.px-2.py-1.rounded.font-mono', '{...}');
      }
      return String(value);
    
    case 'text': {
      const textStr = String(value);
      return textStr.length > 50 ? textStr.substring(0, 50) + '...' : textStr;
    }

    case 'file': {
      const s = String(value);
      const short = s.length > 72 ? s.substring(0, 72) + '…' : s;
      if (/^https?:\/\//.test(s) || s.startsWith('/')) {
        return m('a.text-indigo-600.dark:text-indigo-400.hover:underline.break-all', {
          href: s,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, short);
      }
      return short || m('span.text-gray-400', '—');
    }

    case 'files': {
      if (Array.isArray(value)) {
        return value.length > 0
          ? m('div.flex.gap-1.items-center', [
              m('span.text-xs.bg-gray-100.dark:bg-slate-800.px-2.py-1.rounded.mr-1', `${value.length} files`),
              ...value.slice(0, 2).map(s => {
                const isImg = /\.(jpe?g|png|gif|webp|svg|avif|bmp|ico)(\?|#|$)/i.test(s);
                if (isImg) {
                  return m('img.h-6.w-6.rounded.object-cover.border.border-gray-200.dark:border-slate-700.bg-white', { src: s });
                }
                return m('a.text-xs.text-indigo-600.dark:text-indigo-400.hover:underline', { href: s, target: '_blank' }, '📄');
              })
            ])
          : m('span.text-gray-400.dark:text-slate-500.italic', 'empty');
      }
      return String(value);
    }
    
    default: {
      const str = String(value);
      return str.length > 100 ? str.substring(0, 100) + '...' : str;
    }
  }
}

/** Bulk field definitions with type date / datetime / timestamp (no predefined options). */
function bulkFieldUsesTemporalInput(field) {
  const t = field?.type;
  return t === 'date' || t === 'datetime' || t === 'timestamp';
}

// Load bulk-updatable fields for a model
async function loadBulkFields(modelName) {
  try {
    const response = await api.get('/extensions/bulk-fields/' + modelName);
    state.bulkFields = response.fields || [];
    m.redraw();
  } catch (err) {
    console.error('Failed to load bulk fields:', err);
    state.bulkFields = [];
  }
}

// Execute bulk field update
async function executeBulkFieldUpdate(modelName, field, value, ids) {
  try {
    const response = await api.post('/extensions/bulk-update/' + modelName, {
      ids: ids,
      field: field,
      value: value,
    });
    return response;
  } catch (err) {
    throw err;
  }
}

// Execute bulk field update
async function executeBulkFieldUpdateWithSelectAll(modelName, field, value, selectedIds, selectAllMode, filters) {
  try {
    const payload = selectAllMode 
      ? { selectAll: true, filters: filters, field: field, value: value }
      : { ids: selectedIds, field: field, value: value };
    const response = await api.post('/extensions/bulk-update/' + modelName, payload);
    return response;
  } catch (err) {
    throw err;
  }
}

// Bulk Field Update Dropdown Component
const BulkFieldUpdateDropdown = {
  oninit(vnode) {
    vnode.state.bulkTemporalInput = '';
    vnode.state._bulkFieldName = null;
    vnode.state._triggerEl = null;
    vnode.state._popoverEl = null;
    vnode.state.popoverPos = null;
    vnode.state._listenersAttached = false;

    vnode.state.updatePopoverPosition = (isWide) => {
      const el = vnode.state._triggerEl;
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth || document.documentElement.clientWidth || 1024;
      const vh = window.innerHeight || document.documentElement.clientHeight || 768;
      if (rect.bottom < 0 || rect.top > vh) return false;
      const menuWidth = Math.min(isWide ? 288 : 256, vw - 16);
      const estimatedHeight = 320;
      const spaceBelow = vh - rect.bottom;
      const spaceAbove = rect.top;
      const flipAbove = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
      const left = Math.max(8, Math.min(rect.left, vw - menuWidth - 8));
      vnode.state.popoverPos = flipAbove
        ? {
            left: Math.round(left) + 'px',
            bottom: Math.round(vh - rect.top + 4) + 'px',
            top: 'auto',
          }
        : {
            left: Math.round(left) + 'px',
            top: Math.round(rect.bottom + 4) + 'px',
            bottom: 'auto',
          };
      return true;
    };

    vnode.state._onWindowScroll = (e) => {
      if (!state.bulkFieldDropdownOpen) return;
      if (vnode.state._popoverEl && e && e.target && vnode.state._popoverEl.contains(e.target)) {
        return;
      }
      const isWide = !!(state.selectedBulkField && bulkFieldUsesTemporalInput(state.selectedBulkField));
      if (!vnode.state.updatePopoverPosition(isWide)) {
        state.bulkFieldDropdownOpen = false;
        state.selectedBulkField = null;
        vnode.state._detachListeners();
      }
      m.redraw();
    };

    vnode.state._onWindowResize = () => {
      if (!state.bulkFieldDropdownOpen) return;
      const isWide = !!(state.selectedBulkField && bulkFieldUsesTemporalInput(state.selectedBulkField));
      if (!vnode.state.updatePopoverPosition(isWide)) {
        state.bulkFieldDropdownOpen = false;
        state.selectedBulkField = null;
        vnode.state._detachListeners();
      }
      m.redraw();
    };

    vnode.state._onKeyDown = (e) => {
      if (state.bulkFieldDropdownOpen && e.key === 'Escape') {
        state.bulkFieldDropdownOpen = false;
        state.selectedBulkField = null;
        vnode.state._detachListeners();
        m.redraw();
      }
    };

    vnode.state._attachListeners = () => {
      if (vnode.state._listenersAttached || typeof window === 'undefined') return;
      window.addEventListener('scroll', vnode.state._onWindowScroll, true);
      window.addEventListener('resize', vnode.state._onWindowResize);
      window.addEventListener('keydown', vnode.state._onKeyDown);
      vnode.state._listenersAttached = true;
    };

    vnode.state._detachListeners = () => {
      if (!vnode.state._listenersAttached || typeof window === 'undefined') return;
      window.removeEventListener('scroll', vnode.state._onWindowScroll, true);
      window.removeEventListener('resize', vnode.state._onWindowResize);
      window.removeEventListener('keydown', vnode.state._onKeyDown);
      vnode.state._listenersAttached = false;
    };
  },
  onupdate(vnode) {
    if (!state.bulkFieldDropdownOpen && vnode.state._listenersAttached) {
      vnode.state._detachListeners();
    }
  },
  onremove(vnode) {
    if (typeof vnode.state._detachListeners === 'function') {
      vnode.state._detachListeners();
    }
    vnode.state._triggerEl = null;
    vnode.state._popoverEl = null;
  },
  view: (vnode) => {
    const { modelName, selectedIds, selectAllMode, filters, onComplete } = vnode.attrs;

    const sf = state.selectedBulkField;
    if (sf && bulkFieldUsesTemporalInput(sf)) {
      if (vnode.state._bulkFieldName !== sf.name) {
        vnode.state._bulkFieldName = sf.name;
        vnode.state.bulkTemporalInput = '';
      }
    }
    
    if (!state.bulkFields || state.bulkFields.length === 0) {
      return null;
    }
    
    const menuWide = !!(sf && bulkFieldUsesTemporalInput(sf));

    return m('.relative.inline-block', [
      // Hoisted backdrop to close popover when clicked outside
      state.bulkFieldDropdownOpen && m('.fixed.inset-0.z-admin-dropdown', {
        onclick: () => {
          state.bulkFieldDropdownOpen = false;
          state.selectedBulkField = null;
          vnode.state._detachListeners();
          m.redraw();
        },
      }),

      // Dropdown trigger
      m('button.inline-flex.items-center.gap-1.px-3.py-1.5.text-sm.font-medium.text-purple-600.bg-white dark:bg-slate-800.border.border-purple-200.rounded.hover:bg-purple-50.transition-colors', {
        disabled: state.bulkActionInProgress,
        class: state.bulkFieldDropdownOpen ? 'relative z-admin-dropdown' : '',
        oncreate: (v) => { vnode.state._triggerEl = v.dom; },
        onupdate: (v) => { vnode.state._triggerEl = v.dom; },
        onclick: (e) => {
          e.stopPropagation();
          const nextOpen = !state.bulkFieldDropdownOpen;
          state.bulkFieldDropdownOpen = nextOpen;
          state.selectedBulkField = null;
          if (nextOpen) {
            vnode.state.updatePopoverPosition(false);
            vnode.state._attachListeners();
          } else {
            vnode.state._detachListeners();
          }
          m.redraw();
        },
      }, [
        m('svg.w-4.h-4', { fill: 'none', viewBox: '0 0 24 24', stroke: 'currentColor' },
          m('path', { 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-width': '2', d: 'M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z' })
        ),
        'Set Field',
        m('svg.w-4.h-4.ml-1', { fill: 'none', viewBox: '0 0 24 24', stroke: 'currentColor' },
          m('path', { 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-width': '2', d: 'M19 9l-7 7-7-7' })
        ),
      ]),
      
      // Dropdown menu (viewport-fixed with hoisted backdrop)
      state.bulkFieldDropdownOpen && m(menuWide ? '.fixed.z-admin-dropdown.w-72.bg-white dark:bg-slate-800.rounded-lg.shadow-lg.border.border-gray-200 dark:border-slate-600.overflow-hidden' : '.fixed.z-admin-dropdown.w-64.bg-white dark:bg-slate-800.rounded-lg.shadow-lg.border.border-gray-200 dark:border-slate-600.overflow-hidden', {
        style: vnode.state.popoverPos ? {
          left: vnode.state.popoverPos.left,
          top: vnode.state.popoverPos.top,
          bottom: vnode.state.popoverPos.bottom,
        } : {},
        oncreate: (v) => { vnode.state._popoverEl = v.dom; },
        onupdate: (v) => { vnode.state._popoverEl = v.dom; },
        onremove: () => { vnode.state._popoverEl = null; },
        onclick: (e) => e.stopPropagation(),
      }, [
        // Dropdown content
        m('.bg-white dark:bg-slate-800', [
          // Header
          m('.px-3.py-2.bg-gray-50 dark:bg-slate-900.border-b.border-gray-200 dark:border-slate-700', [
            m('span.text-xs.font-medium.text-gray-500 dark:text-slate-400.uppercase.tracking-wider',
              state.selectedBulkField
                ? (bulkFieldUsesTemporalInput(state.selectedBulkField)
                  ? 'Set date / time'
                  : 'Select Value')
                : 'Select Field'
            ),
          ]),

          // Field list or value list or temporal inputs
          m('.max-h-64.overflow-y-auto', [
            state.selectedBulkField && bulkFieldUsesTemporalInput(state.selectedBulkField)
              ? m('.px-3.py-3.space-y-2', [
                  state.selectedBulkField.nullable
                    ? m('button.w-full.px-3.py-2.text-left.text-sm.rounded.border.border-gray-200.dark:border-slate-600.text-gray-700.dark:text-slate-200.hover:bg-purple-50.dark:hover:bg-slate-700.transition-colors', {
                        onclick: async () => {
                          state.bulkActionInProgress = true;
                          state.bulkFieldDropdownOpen = false;
                          m.redraw();
                          try {
                            await executeBulkFieldUpdateWithSelectAll(
                              modelName,
                              state.selectedBulkField.name,
                              null,
                              selectedIds,
                              selectAllMode,
                              filters,
                            );
                            state.selectedBulkField = null;
                            vnode.state.bulkTemporalInput = '';
                            vnode.state._bulkFieldName = null;
                            if (onComplete) onComplete();
                          } catch (err) {
                            notifyError('Error: ' + err.message);
                          } finally {
                            state.bulkActionInProgress = false;
                            m.redraw();
                          }
                        },
                      }, 'Clear (set null)')
                    : null,
                  m('label.block.text-xs.text-gray-500.dark:text-slate-400', 'Value'),
                  m('input.w-full.px-2.py-1.5.text-sm.border.border-gray-200.dark:border-slate-600.rounded.bg-white.dark:bg-slate-900.text-gray-900.dark:text-slate-100', {
                    type: state.selectedBulkField.type === 'date' ? 'date' : 'datetime-local',
                    value: vnode.state.bulkTemporalInput,
                    oninput: (e) => {
                      vnode.state.bulkTemporalInput = e.target.value;
                    },
                  }),
                  m('button.w-full.mt-1.px-3.py-2.text-sm.font-medium.text-white.bg-purple-600.rounded.hover:bg-purple-700.transition-colors', {
                    onclick: async () => {
                      const trimmed = vnode.state.bulkTemporalInput && String(vnode.state.bulkTemporalInput).trim();
                      if (!trimmed) {
                        if (state.selectedBulkField.nullable) {
                          notifyWarning('Enter a date/time or use Clear (set null).');
                        } else {
                          notifyWarning('Please enter a value.');
                        }
                        return;
                      }
                      state.bulkActionInProgress = true;
                      state.bulkFieldDropdownOpen = false;
                      m.redraw();
                      try {
                        await executeBulkFieldUpdateWithSelectAll(
                          modelName,
                          state.selectedBulkField.name,
                          trimmed,
                          selectedIds,
                          selectAllMode,
                          filters,
                        );
                        state.selectedBulkField = null;
                        vnode.state.bulkTemporalInput = '';
                        vnode.state._bulkFieldName = null;
                        if (onComplete) onComplete();
                      } catch (err) {
                        notifyError('Error: ' + err.message);
                      } finally {
                        state.bulkActionInProgress = false;
                        m.redraw();
                      }
                    },
                  }, 'Apply to selected'),
                ])
              : state.selectedBulkField
                ? state.selectedBulkField.options.map(option =>
                  m('button.w-full.px-3.py-2.text-left.text-sm.hover:bg-purple-50.flex.items-center.justify-between.transition-colors', {
                    onclick: async () => {
                      state.bulkActionInProgress = true;
                      state.bulkFieldDropdownOpen = false;
                      m.redraw();

                      try {
                        await executeBulkFieldUpdateWithSelectAll(modelName, state.selectedBulkField.name, option.value, selectedIds, selectAllMode, filters);
                        state.selectedBulkField = null;
                        if (onComplete) onComplete();
                      } catch (err) {
                        notifyError('Error: ' + err.message);
                      } finally {
                        state.bulkActionInProgress = false;
                        m.redraw();
                      }
                    },
                  }, [
                    m('span.text-gray-700', String(option.label)),
                    state.selectedBulkField.type === 'boolean' && m('span.ml-2',
                      option.value === true
                        ? m('span.inline-flex.items-center.px-2.py-0.5.rounded-full.text-xs.font-medium.bg-green-100.text-green-800', '✓')
                        : m('span.inline-flex.items-center.px-2.py-0.5.rounded-full.text-xs.font-medium.bg-gray-100.dark:bg-slate-800.text-gray-600', '✗')
                    ),
                  ])
                )
                : state.bulkFields.map(field =>
                  m('button.w-full.px-3.py-2.text-left.text-sm.hover:bg-purple-50.flex.items-center.justify-between.transition-colors', {
                    onclick: () => {
                      state.selectedBulkField = field;
                      vnode.state.updatePopoverPosition(bulkFieldUsesTemporalInput(field));
                      m.redraw();
                    },
                  }, [
                    m('.flex.items-center.gap-2', [
                      m('span.text-gray-700', formatColumnLabel(field.label || field.name)),
                      m('span.text-xs.text-gray-400.dark:text-slate-500.uppercase', field.type),
                    ]),
                    m('svg.w-4.h-4.text-gray-400', { fill: 'none', viewBox: '0 0 24 24', stroke: 'currentColor' },
                      m('path', { 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-width': '2', d: 'M9 5l7 7-7 7' })
                    ),
                  ])
                ),
            
            // Back button when viewing values
            state.selectedBulkField && m('button.w-full.px-3.py-2.text-left.text-sm.text-gray-500 dark:text-slate-400.hover:bg-gray-50 dark:hover:bg-slate-800/50 dark:hover:bg-slate-800/50.border-t.border-gray-100 dark:border-slate-700.flex.items-center.gap-1', {
              onclick: () => {
                state.selectedBulkField = null;
                m.redraw();
              },
            }, [
              m('svg.w-4.h-4', { fill: 'none', viewBox: '0 0 24 24', stroke: 'currentColor' },
                m('path', { 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-width': '2', d: 'M15 19l-7-7 7-7' })
              ),
              'Back to fields',
            ]),
          ]),
        ]),
      ]),
    ]);
  },
};

// Get columns to display in table (respects listColumns if configured, else limits to reasonable number)
function getDisplayColumns(columns, modelMeta = null) {
  if (!columns || columns.length === 0) return [];

  // Filter out hidden columns (password_hash, api_token, etc.)
  const visible = [...columns].filter((col) => !col.hidden);

  // If model defines listColumns, respect the explicit column list and ordering
  if (modelMeta?.listColumns && Array.isArray(modelMeta.listColumns) && modelMeta.listColumns.length > 0) {
    const colMap = new Map(visible.map((c) => [c.name, c]));
    const customList = [];
    for (const name of modelMeta.listColumns) {
      if (colMap.has(name)) {
        customList.push(colMap.get(name));
      }
    }
    if (customList.length > 0) {
      return customList;
    }
  }

  // Prioritize: id, name/title, then others (excluding long text/json fields)
  const priority = ['id', 'name', 'title', 'email', 'slug', 'status', 'published', 'created_at'];
  const exclude = ['password', 'content', 'body', 'description']; // Usually too long

  const sorted = visible.sort((a, b) => {
    const aIdx = priority.indexOf(a.name);
    const bIdx = priority.indexOf(b.name);
    if (aIdx !== -1 && bIdx !== -1) return aIdx - bIdx;
    if (aIdx !== -1) return -1;
    if (bIdx !== -1) return 1;
    return 0;
  });
  
  // Filter and limit
  return sorted
    .filter(col => !exclude.includes(col.name) && col.type !== 'text' && col.type !== 'json')
    .slice(0, 6); // Max 6 columns for readability
}

/** Sent to records API / URL when applying filters */
function filterPayloadIsActive(f) {
  if (!f) return false;
  if (f.op === 'is_null' || f.op === 'is_not_null') return true;
  if (Array.isArray(f.value) && f.value.length > 0) return true;
  return f.value !== '' || !!f.from || !!f.to;
}

// Build query string from filters
function buildFilterQuery(filters) {
  if (!filters || Object.keys(filters).length === 0) return '';
  
  const params = [];
  for (const [col, filter] of Object.entries(filters)) {
    if (!filter || (!filterPayloadIsActive(filter))) continue;

    if (filter.op === 'is_null' || filter.op === 'is_not_null') {
      params.push('filter[' + col + '][op]=' + encodeURIComponent(filter.op));
      continue;
    }
    if (filter.op === 'between') {
      params.push('filter[' + col + '][op]=between');
      if (filter.from) params.push('filter[' + col + '][from]=' + encodeURIComponent(filter.from));
      if (filter.to) params.push('filter[' + col + '][to]=' + encodeURIComponent(filter.to));
    } else if (filter.op === 'in' && Array.isArray(filter.value)) {
      params.push('filter[' + col + '][op]=in');
      filter.value.forEach(v => params.push('filter[' + col + '][value]=' + encodeURIComponent(v)));
    } else {
      if (filter.op) params.push('filter[' + col + '][op]=' + encodeURIComponent(filter.op));
      if (filter.value !== undefined && filter.value !== null && filter.value !== '') {
        params.push('filter[' + col + '][value]=' + encodeURIComponent(filter.value));
      }
    }
  }
  
  return params.length > 0 ? '&' + params.join('&') : '';
}

// Parse query string to filters
function parseFilterQuery(queryString) {
  const filters = {};
  if (!queryString) return filters;
  
  const params = new URLSearchParams(queryString);
  const filterParams = Object.create(null);
  
  // Group filter parameters using simple string parsing (no regex needed)
  for (const [key, value] of params.entries()) {
    // Parse filter[column][prop] format
    if (key.startsWith('filter[')) {
      const firstClose = key.indexOf(']');
      const secondOpen = key.indexOf('[', firstClose);
      const secondClose = key.indexOf(']', secondOpen);
      
      if (firstClose > 7 && secondOpen > firstClose && secondClose > secondOpen) {
        const col = key.substring(7, firstClose);
        const prop = key.substring(secondOpen + 1, secondClose);
        
        if (col === '__proto__' || col === 'constructor' || col === 'prototype') continue;
        if (prop === '__proto__' || prop === 'constructor' || prop === 'prototype') continue;

        if (!filterParams[col]) filterParams[col] = Object.create(null);
        if (prop === 'value' && filterParams[col].value) {
          // Multiple values for 'in' operator
          if (!Array.isArray(filterParams[col].value)) {
            filterParams[col].value = [filterParams[col].value];
          }
          filterParams[col].value.push(value);
        } else {
          filterParams[col][prop] = value;
        }
      }
    }
  }
  
  // Convert to filter format
  for (const [col, data] of Object.entries(filterParams)) {
    if (data.op === 'between') {
      filters[col] = { op: 'between', from: data.from || '', to: data.to || '' };
    } else if (data.op === 'in') {
      filters[col] = { op: 'in', value: Array.isArray(data.value) ? data.value : [data.value] };
    } else if (data.op === 'is_null' || data.op === 'is_not_null') {
      filters[col] = { op: data.op };
    } else {
      filters[col] = { op: data.op || 'contains', value: data.value || '' };
    }
  }
  
  return filters;
}

// Load records with pagination, filters, and sorting
function loadRecords(modelName, page = 1, filters = null, sortColumn = undefined, sortDirection = undefined) {
  state.loading = true;
  state.error = null;
  
  const perPage = state.pagination.perPage || 20;
  const activeFilters = filters !== null ? filters : state.filters;
  const activeSortCol = sortColumn !== undefined ? sortColumn : state.sortColumn;
  const activeSortDir = sortDirection !== undefined ? sortDirection : state.sortDirection;
  
  state.sortColumn = activeSortCol;
  state.sortDirection = activeSortDir;
  
  const filterQuery = buildFilterQuery(activeFilters);
  
  // Update URL with filters and sort params
  const queryParams = new URLSearchParams();
  queryParams.set('page', page);
  if (state.trashedView) {
    queryParams.set('trashed', 'only');
  }
  if (activeSortCol && activeSortDir) {
    queryParams.set('sort', activeSortCol);
    queryParams.set('order', activeSortDir);
  }
  if (Object.keys(activeFilters).length > 0) {
    for (const [col, filter] of Object.entries(activeFilters)) {
      if (!filter || !filterPayloadIsActive(filter)) continue;
      if (filter.op === 'is_null' || filter.op === 'is_not_null') {
        queryParams.set('filter[' + col + '][op]', filter.op);
        continue;
      }
      if (filter.op === 'between') {
        queryParams.set('filter[' + col + '][op]', 'between');
        if (filter.from) queryParams.set('filter[' + col + '][from]', filter.from);
        if (filter.to) queryParams.set('filter[' + col + '][to]', filter.to);
      } else if (filter.op === 'in' && Array.isArray(filter.value)) {
        queryParams.set('filter[' + col + '][op]', 'in');
        filter.value.forEach(v => queryParams.append('filter[' + col + '][value]', v));
      } else {
        if (filter.op) queryParams.set('filter[' + col + '][op]', filter.op);
        if (filter.value !== undefined && filter.value !== null && filter.value !== '') {
          queryParams.set('filter[' + col + '][value]', filter.value);
        }
      }
    }
  }
  
  // Update browser URL without reload
  const newUrl = window.location.pathname + (queryParams.toString() ? '?' + queryParams.toString() : '');
  window.history.replaceState({}, '', newUrl);
  
  const trashedParam = state.trashedView ? '&trashed=only' : '';
  const sortParam = activeSortCol && activeSortDir ? '&sort=' + encodeURIComponent(activeSortCol) + '&order=' + encodeURIComponent(activeSortDir) : '';
  return api.get('/models/' + modelName + '/records?page=' + page + '&perPage=' + perPage + trashedParam + filterQuery + sortParam)
    .then(result => {
      state.records = result.data || [];
      state.pagination = {
        page: result.pagination?.page || page,
        perPage: result.pagination?.perPage || perPage,
        total: result.pagination?.total || state.records.length,
        totalPages: result.pagination?.totalPages || Math.ceil((result.pagination?.total || state.records.length) / perPage),
      };
    })
    .catch(err => {
      state.error = err.message;
    })
    .finally(() => {
      state.loading = false;
      m.redraw();
    });
}

// Initialize model data
function initializeModelView(modelName) {
  state.records = [];
  state.currentModelMeta = null;
  state.pagination = { page: 1, perPage: 20, total: 0, totalPages: 0 };
  state.filterPanelOpen = false;
  state.filterDrawerOpen = false;
  state.selectedRecords = new Set(); // Bulk selection
  state.selectAllMode = false; // Reset select all mode
  state.trashedView = false; // Soft delete: show trashed records
  state.bulkActionInProgress = false;
  state.bulkFields = []; // Reset bulk fields
  state.bulkFieldDropdownOpen = false;
  state.selectedBulkField = null;
  state._currentModelName = modelName;
  
  // Parse filters and sorting from URL query string
  const urlParams = new URLSearchParams(window.location.search);
  const page = parseInt(urlParams.get('page')) || 1;
  state.filters = parseFilterQuery(window.location.search);
  
  const rawSort = urlParams.get('sort');
  const rawOrder = (urlParams.get('order') || '').toLowerCase();
  state.sortColumn = rawSort || null;
  state.sortDirection = rawOrder === 'asc' ? 'asc' : rawOrder === 'desc' ? 'desc' : null;
  
  // Load model metadata first, then records
  state.loading = true;
  api.get('/models/' + modelName)
    .then(modelMeta => {
      state.currentModelMeta = modelMeta;
      state.currentModel = modelMeta;
      if (typeof setAdminPageTitle === 'function') {
        setAdminPageTitle(modelMeta?.label || modelName);
      }
      if (!state.sortColumn && modelMeta?.defaultSort?.column) {
        state.sortColumn = modelMeta.defaultSort.column;
        state.sortDirection = (modelMeta.defaultSort.order || 'desc').toLowerCase();
      }
      // Load bulk-updatable fields for this model
      loadBulkFields(modelName);
      return loadRecords(modelName, page, state.filters, state.sortColumn, state.sortDirection);
    })
    .catch(err => {
      state.error = err.message;
      state.loading = false;
      m.redraw();
    });
}
