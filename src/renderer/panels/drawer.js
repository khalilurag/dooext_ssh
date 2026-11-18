/**
 * A right-side drawer, not a page swap.
 *
 * Details used to replace the whole pane, so opening one account lost the list
 * you were scanning. The drawer keeps the list where it is, closes on Escape or
 * a click outside, keeps Tab inside while it is open, and hands focus back to
 * the control that opened it when it goes away.
 */

import { esc, trapFocus } from '../lib/dom.js';
import { icon } from '../components/icons.js';

export function createDrawer({ root, onClose } = {}) {
  let release = null;

  function close() {
    if (!root || root.hidden) return;
    if (release) {
      release();
      release = null;
    }
    root.hidden = true;
    root.innerHTML = '';
    document.body.classList.remove('drawer-open');
    if (onClose) onClose();
  }

  function open({ title, description = '', body = '', footer = '', wide = false }) {
    if (!root) return null;
    // Opening a confirmation over an open drawer replaces it: the caller keeps
    // the flow, so no onClose runs here.
    if (release) {
      release();
      release = null;
    }
    root.hidden = false;
    document.body.classList.add('drawer-open');
    root.innerHTML = `
      <div class="drawer-scrim" data-drawer-close></div>
      <section class="panel${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}" tabindex="-1">
        <header>
          <div>
            <h3>${esc(title)}</h3>
            ${description ? `<p>${description}</p>` : ''}
          </div>
          <button class="btn icon-only" data-panel-close title="Close" aria-label="Close">${icon('close')}</button>
        </header>
        <div class="body">${body}</div>
        <footer>${footer}</footer>
      </section>`;
    const panel = root.querySelector('.panel');
    root.querySelector('[data-drawer-close]').addEventListener('click', close);
    root.querySelector('[data-panel-close]').addEventListener('click', close);
    release = trapFocus(panel, { onEscape: close });
    panel.focus({ preventScroll: true });
    return panel;
  }

  return { open, close, get isOpen() { return Boolean(root && !root.hidden); } };
}
