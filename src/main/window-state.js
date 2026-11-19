'use strict';

/**
 * Remembers where the window was.
 *
 * The interesting part is not saving the numbers but trusting them: a monitor
 * can be unplugged, so a saved position is only reused when the window would
 * still be reachable on one of the displays that exist now. Otherwise the size
 * is kept and the position is dropped, which centres the window.
 */

const fs = require('fs');
const path = require('path');

const DEFAULTS = { width: 1280, height: 820, minWidth: 940, minHeight: 620, maxWidth: 3840, maxHeight: 2160 };
const MIN_VISIBLE_X = 120;
const MIN_VISIBLE_Y = 80;

function number(value, fallback) {
  return Number.isFinite(value) ? Math.round(value) : fallback;
}

function clamp(value, low, high) {
  return Math.min(Math.max(value, low), high);
}

function visibleOn(bounds, area) {
  const overlapX = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
  const overlapY = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
  return overlapX >= MIN_VISIBLE_X && overlapY >= MIN_VISIBLE_Y;
}

/** The BrowserWindow bounds to use, given whatever was stored last time. */
function resolveState(stored, workAreas, defaults = DEFAULTS) {
  const base = { ...DEFAULTS, ...defaults };
  const state = {
    width: base.width,
    height: base.height,
    maximized: false,
  };
  if (!stored || typeof stored !== 'object') return state;

  state.width = clamp(number(stored.width, base.width), base.minWidth, base.maxWidth);
  state.height = clamp(number(stored.height, base.height), base.minHeight, base.maxHeight);
  state.maximized = stored.maximized === true;

  const areas = (Array.isArray(workAreas) ? workAreas : []).filter(
    (area) => area && Number.isFinite(area.x) && Number.isFinite(area.y) && area.width > 0 && area.height > 0,
  );
  if (!areas.length) return state;

  const x = number(stored.x, null);
  const y = number(stored.y, null);
  if (x === null || y === null) return state;

  if (areas.some((area) => visibleOn({ x, y, width: state.width, height: state.height }, area))) {
    state.x = x;
    state.y = y;
  }
  return state;
}

function clean(state) {
  const out = {
    width: number(state.width, DEFAULTS.width),
    height: number(state.height, DEFAULTS.height),
    maximized: state.maximized === true,
  };
  if (Number.isFinite(state.x) && Number.isFinite(state.y)) {
    out.x = number(state.x, 0);
    out.y = number(state.y, 0);
  }
  return out;
}

/** Reads and writes the small JSON file next to the app's config. */
function createStore(file) {
  return {
    file,
    load(workAreas) {
      let stored = null;
      try {
        stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        stored = null;
      }
      return resolveState(stored, workAreas);
    },
    save(state) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify(clean(state), null, 2)}\n`, 'utf8');
      } catch {
        // Losing the window position is never worth an error dialog.
      }
    },
  };
}

module.exports = { DEFAULTS, resolveState, createStore, visibleOn };
