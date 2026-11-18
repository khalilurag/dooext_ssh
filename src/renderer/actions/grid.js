/**
 * Table behaviour: sort a column, choose the density, open a row's menu.
 *
 * Sorting and density are view state, so they live here and repaint the pane;
 * the rows themselves stay markup produced by the table's own view.
 */

import { registerActions } from '../actions.js';

export function registerGridActions(app) {
  registerActions({
    'user-sort': ({ trigger }) => {
      const key = trigger.dataset.key || 'uid';
      const current = app.state.userSort;
      app.state.userSort =
        current.key === key ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' };
      app.renderMain();
      const again = document.getElementById(`th-${key}`);
      if (again) again.focus({ preventScroll: true });
      return undefined;
    },

    'grid-density': () => {
      app.state.density = app.state.density === 'compact' ? 'comfortable' : 'compact';
      try {
        window.localStorage.setItem('dooext.density', app.state.density);
      } catch {
        // A locked profile keeps the choice for this window only.
      }
      app.renderMain();
      return undefined;
    },

    'user-menu': ({ trigger }) => {
      const wrap = trigger.closest('.menu-wrap');
      const menu = wrap && wrap.querySelector('.row-menu');
      if (!menu) return undefined;
      const opening = menu.hidden;
      document.querySelectorAll('.row-menu').forEach((node) => {
        node.hidden = true;
      });
      document.querySelectorAll('[data-sact="user-menu"]').forEach((node) => node.setAttribute('aria-expanded', 'false'));
      menu.hidden = !opening;
      trigger.setAttribute('aria-expanded', String(opening));
      if (opening) {
        const first = menu.querySelector('button');
        if (first) first.focus({ preventScroll: true });
      }
      return undefined;
    },
  });
}
