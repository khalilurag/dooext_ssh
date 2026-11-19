/**
 * The one navigation column folds to a rail of marks. The choice belongs to the
 * person, not to the session, so it is remembered per profile like the theme.
 */

const KEY = 'dooext.sidebar';

export function readCollapsed() {
  try {
    return window.localStorage.getItem(KEY) === 'collapsed';
  } catch {
    // A locked profile simply starts expanded.
    return false;
  }
}

export function saveCollapsed(collapsed) {
  try {
    window.localStorage.setItem(KEY, collapsed ? 'collapsed' : 'expanded');
  } catch {
    // Nothing to save; the window keeps the state it has.
  }
}
