/**
 * DOM primitives shared by the shell, the views and the panels.
 *
 * The app paints with template strings, which is cheap and easy to read but
 * replaces nodes wholesale. `renderRegion` is the one addition that matters:
 * it remembers what the user was doing inside the region — the focused field
 * with its caret, every scroll position — and puts it back after the paint, so
 * a refresh no longer throws away a half-typed filter.
 */

export const esc = (value) =>
  String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Elements a repaint may have to put focus back on. */
const FOCUSABLE = 'input, select, textarea, button, [href], [tabindex]:not([tabindex="-1"])';

function selectionOf(node) {
  try {
    if (typeof node.selectionStart === 'number') return [node.selectionStart, node.selectionEnd];
  } catch {
    // Some inputs (file, checkbox) throw rather than answer; no caret to keep.
  }
  return null;
}

function sameField(candidate, remembered) {
  if (!candidate || candidate.tagName !== remembered.tag) return false;
  if (remembered.id && candidate.id === remembered.id) return true;
  if (remembered.name && candidate.dataset && candidate.dataset[remembered.name] !== undefined) return true;
  return false;
}

/**
 * Paint `html` into `root`, then restore the caret and the scroll positions the
 * old markup had. Returns the same element for chaining.
 */
export function renderRegion(root, html) {
  if (!root) return root;
  const active = document.activeElement;
  const inside = active && active !== root && root.contains(active) ? active : null;
  const remembered = inside
    ? {
        tag: inside.tagName,
        id: inside.id || '',
        name: inside.dataset && inside.dataset.filter !== undefined ? 'filter' : '',
        selection: selectionOf(inside),
        value: typeof inside.value === 'string' ? inside.value : null,
        index: [...root.querySelectorAll(FOCUSABLE)].indexOf(inside),
      }
    : null;
  const scrolls = [...root.querySelectorAll('.table-wrap, [data-scroll]')].map((node) => [node.scrollTop, node.scrollLeft]);
  const rootScroll = root.scrollTop;

  root.innerHTML = html;
  root.scrollTop = rootScroll;

  [...root.querySelectorAll('.table-wrap, [data-scroll]')].forEach((node, index) => {
    if (!scrolls[index]) return;
    node.scrollTop = scrolls[index][0];
    node.scrollLeft = scrolls[index][1];
  });

  if (remembered) {
    const candidates = [...root.querySelectorAll(FOCUSABLE)];
    const target =
      (remembered.id && root.querySelector(`#${window.CSS.escape(remembered.id)}`)) ||
      candidates.find((node) => sameField(node, remembered)) ||
      candidates[remembered.index] ||
      null;
    if (target) {
      if (remembered.value !== null && 'value' in target && target.value !== remembered.value) {
        target.value = remembered.value;
      }
      if (typeof target.focus === 'function') target.focus({ preventScroll: true });
      if (remembered.selection && typeof target.setSelectionRange === 'function') {
        const [start, end] = remembered.selection;
        try {
          target.setSelectionRange(start, end);
        } catch {
          // Not a text field after all; keeping focus is enough.
        }
      }
    }
  }
  return root;
}

/** Everything inside `root` that can take focus, in document order. */
export function focusables(root) {
  if (!root) return [];
  return [...root.querySelectorAll(FOCUSABLE)].filter(
    (node) => !node.disabled && node.getClientRects().length > 0 && node.getAttribute('aria-hidden') !== 'true',
  );
}

/**
 * Keep Tab inside a panel until it closes, and put focus back where it came
 * from afterwards. Returns the release function.
 */
export function trapFocus(root, { onEscape } = {}) {
  const previous = document.activeElement;
  const onKey = (event) => {
    if (event.key === 'Escape' && onEscape) {
      event.stopPropagation();
      onEscape();
      return;
    }
    if (event.key !== 'Tab') return;
    const list = focusables(root);
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !root.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !root.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };
  root.addEventListener('keydown', onKey);
  return () => {
    root.removeEventListener('keydown', onKey);
    if (previous && typeof previous.focus === 'function' && document.contains(previous)) {
      previous.focus({ preventScroll: true });
    }
  };
}

/**
 * One tab stop per column of navigation.
 *
 * Without this, Tab has to walk every project, every server and all fourteen
 * sections before it reaches the page. The active item keeps tabindex 0, the
 * rest go to -1, and the arrow keys move between them — the pattern desktop
 * list boxes use.
 */
export function wireRovingNav(nav) {
  if (!nav || nav.dataset.roving === 'on') return;
  nav.dataset.roving = 'on';
  const items = () => [...nav.querySelectorAll('button:not([disabled])')];
  const normalize = () => {
    const list = items();
    if (!list.length) return;
    const current = list.find((item) => item.classList.contains('active')) || list[0];
    list.forEach((item) => item.setAttribute('tabindex', item === current ? '0' : '-1'));
  };
  nav.addEventListener('keydown', (event) => {
    const list = items();
    if (!list.length) return;
    const index = list.indexOf(document.activeElement);
    let next = null;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = list[(index + 1 + list.length) % list.length];
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = list[(index - 1 + list.length) % list.length];
    else if (event.key === 'Home') next = list[0];
    else if (event.key === 'End') next = list[list.length - 1];
    if (!next) return;
    event.preventDefault();
    list.forEach((item) => item.setAttribute('tabindex', item === next ? '0' : '-1'));
    next.focus();
  });
  normalize();
  // The lists are rebuilt on every render, so re-normalise when they change.
  new MutationObserver(normalize).observe(nav, { childList: true });
}

/** One listener for a whole list of rows, instead of one per row. */
export function delegate(root, type, selector, handler) {
  if (!root) return () => {};
  const listener = (event) => {
    const match = event.target.closest(selector);
    if (match && root.contains(match)) handler(event, match);
  };
  root.addEventListener(type, listener);
  return () => root.removeEventListener(type, listener);
}
