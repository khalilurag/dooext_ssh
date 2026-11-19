/**
 * Column widths for the data grid.
 *
 * A table paints from a template string on every render, so a width cannot live
 * on the `<th>`: it has to be part of the markup. `<colgroup>` is what makes
 * that work with a sticky header — the header and the body read the same
 * columns, so the head cannot drift away from the rows while a column is
 * dragged. The chosen widths are stored per grid key in this profile.
 */

const STORAGE = 'dooext.grid.';
const MIN_WIDTH = 64;
const MAX_WIDTH = 900;
const STEP = 16;

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Saved widths in pixels, already clamped and free of junk. */
export function readWidths(key) {
  const store = storage();
  if (!store) return {};
  try {
    const parsed = JSON.parse(store.getItem(STORAGE + key) || '{}');
    const out = {};
    Object.entries(parsed || {}).forEach(([name, value]) => {
      const px = Math.round(Number(value));
      if (Number.isFinite(px) && px >= MIN_WIDTH && px <= MAX_WIDTH) out[name] = px;
    });
    return out;
  } catch {
    return {};
  }
}

export function saveWidths(key, widths) {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(STORAGE + key, JSON.stringify(widths));
  } catch {
    // A full or locked profile keeps the widths for this render only.
  }
}

export function clearWidths(key) {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(STORAGE + key);
  } catch {
    // Nothing stored, nothing to clear.
  }
}

export function clampWidth(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return MIN_WIDTH;
  return Math.min(Math.max(Math.round(number), MIN_WIDTH), MAX_WIDTH);
}

/**
 * The `<colgroup>` for a table: saved pixels when there are any, the view's own
 * percentages otherwise, so a first visit looks exactly like it used to.
 */
export function gridColgroup(key, columns, actionsWidth) {
  const widths = readWidths(key);
  const cell = (name, percent) => {
    const px = widths[name];
    return `<col data-col="${name}" style="width:${px ? `${px}px` : `${percent}%`}" />`;
  };
  return `<colgroup>${columns.map(([name, , percent]) => cell(name, percent)).join('')}${cell('actions', actionsWidth)}</colgroup>`;
}

function columnOf(table, name) {
  return [...table.querySelectorAll('colgroup col')].find((col) => col.dataset.col === name) || null;
}

/** Every column's current width in pixels, measured before the layout changes. */
function measure(table) {
  const tableWidth = table.getBoundingClientRect().width || 0;
  const widths = {};
  table.querySelectorAll('colgroup col').forEach((col) => {
    const style = String(col.style.width || '');
    const numeric = parseFloat(style) || 0;
    const fromPercent = style.includes('%') ? (numeric / 100) * tableWidth : numeric;
    widths[col.dataset.col] = clampWidth(col.getBoundingClientRect().width || fromPercent || 120);
  });
  return widths;
}

/** Freeze every column at its measured pixel width before one of them moves. */
function freeze(table) {
  const widths = measure(table);
  table.style.tableLayout = 'fixed';
  table.querySelectorAll('colgroup col').forEach((col) => {
    const px = widths[col.dataset.col];
    if (px) col.style.width = `${px}px`;
  });
  return widths;
}

/**
 * Wire drag-to-resize on every `table[data-grid]` inside `root`.
 *
 * Delegated from `root` because the tables are re-painted constantly, and the
 * drag itself listens on `window` so the pointer may leave the table (or the
 * window edge) mid-drag without the column sticking to the cursor.
 */
export function initGridResizing(root, options = {}) {
  if (!root) return () => {};
  let drag = null;

  const finish = () => {
    if (!drag) return;
    const { table, key, widths } = drag;
    table.classList.remove('is-resizing');
    if (key) saveWidths(key, widths);
    drag = null;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
  };

  function onMove(event) {
    if (!drag) return;
    const width = clampWidth(drag.startWidth + (event.clientX - drag.startX));
    const col = columnOf(drag.table, drag.col);
    if (!col) return;
    col.style.width = `${width}px`;
    drag.widths[drag.col] = width;
    drag.widths = { ...drag.widths, ...measure(drag.table) };
  }

  root.addEventListener('pointerdown', (event) => {
    const handle = event.target.closest && event.target.closest('.col-resize');
    if (!handle) return;
    const table = handle.closest('table[data-grid]');
    if (!table) return;
    const col = handle.dataset.col;
    const widths = freeze(table);
    const startWidth = widths[col] || 120;
    drag = { table, col, key: table.dataset.grid, startX: event.clientX, startWidth, widths: { ...widths } };
    table.classList.add('is-resizing');
    if (typeof handle.setPointerCapture === 'function') {
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        // The window listeners below do the same job without capture.
      }
    }
    event.preventDefault();
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  });

  // A handle is a keyboard target too: 16px per arrow press, saved as it goes.
  root.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const handle = event.target.closest && event.target.closest('.col-resize');
    if (!handle) return;
    const table = handle.closest('table[data-grid]');
    if (!table) return;
    event.preventDefault();
    const col = columnOf(table, handle.dataset.col);
    if (!col) return;
    const widths = freeze(table);
    const width = clampWidth(widths[handle.dataset.col] + (event.key === 'ArrowRight' ? STEP : -STEP));
    col.style.width = `${width}px`;
    if (table.dataset.grid) saveWidths(table.dataset.grid, { ...widths, ...measure(table) });
  });

  root.addEventListener('dblclick', (event) => {
    const handle = event.target.closest && event.target.closest('.col-resize');
    if (!handle) return;
    const table = handle.closest('table[data-grid]');
    if (!table) return;
    event.preventDefault();
    if (table.dataset.grid) clearWidths(table.dataset.grid);
    table.style.tableLayout = '';
    table.querySelectorAll('colgroup col').forEach((col) => {
      col.style.width = '';
    });
    if (typeof options.onReset === 'function') options.onReset();
  });

  return finish;
}
