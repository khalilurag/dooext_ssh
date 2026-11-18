/**
 * Ctrl+K: one input that reaches every place and every action.
 *
 * The list is built by the shell (servers, tabs, accounts, actions) and this
 * component owns only the input, the filtering and the keyboard: arrows move,
 * Enter chooses, Escape closes, and the first match is chosen when nothing is
 * highlighted.
 */

import { esc } from '../lib/dom.js';

export function mountPalette({ root, items = [], onChoose, onClose }) {
  if (!root) return null;
  const groups = [];
  for (const item of items) {
    let group = groups.find((entry) => entry.name === item.group);
    if (!group) {
      group = { name: item.group, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  }

  root.hidden = false;
  root.innerHTML = `
    <div class="palette-scrim" data-palette-close></div>
    <section class="palette" role="dialog" aria-modal="true" aria-label="Command palette">
      <div class="palette-search">
        <span class="palette-icon" aria-hidden="true">⌘</span>
        <input id="palette-input" class="text-input" type="text" placeholder="Jump to a server, a tab, an account or an action…" aria-label="Search" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list" />
        <kbd>Esc</kbd>
      </div>
      <div class="palette-list" id="palette-list" role="listbox" aria-label="Results"></div>
    </section>`;

  const input = root.querySelector('#palette-input');
  const list = root.querySelector('#palette-list');
  let matches = items;
  let active = 0;

  function paint() {
    if (!matches.length) {
      list.innerHTML = '<p class="palette-empty">Nothing matches that.</p>';
      return;
    }
    let index = 0;
    list.innerHTML = groups
      .map((group) => {
        const rows = group.items.filter((item) => matches.includes(item));
        if (!rows.length) return '';
        return `<p class="palette-group">${esc(group.name)}</p>${rows
          .map((item) => {
            const here = index;
            index += 1;
            return `<button type="button" class="palette-row${here === active ? ' active' : ''}" role="option" aria-selected="${here === active}" data-palette-index="${here}">
              <span class="palette-label">${esc(item.label)}</span>
              ${item.hint ? `<span class="palette-hint">${esc(item.hint)}</span>` : ''}
            </button>`;
          })
          .join('')}`;
      })
      .join('');
    const current = list.querySelector('.palette-row.active');
    if (current) current.scrollIntoView({ block: 'nearest' });
  }

  function filter(value) {
    const needle = String(value || '').trim().toLowerCase();
    matches = !needle
      ? items
      : items.filter((item) => `${item.label} ${item.hint || ''} ${item.group}`.toLowerCase().includes(needle));
    active = 0;
    paint();
  }

  function choose(index) {
    const item = matches[index];
    if (!item) return;
    close();
    item.run();
  }

  function close() {
    root.hidden = true;
    root.innerHTML = '';
    document.removeEventListener('keydown', onKey, true);
    if (onClose) onClose();
  }

  function onKey(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === 'ArrowDown' || (event.key === 'n' && event.ctrlKey)) {
      event.preventDefault();
      active = Math.min(matches.length - 1, active + 1);
      paint();
      return;
    }
    if (event.key === 'ArrowUp' || (event.key === 'p' && event.ctrlKey)) {
      event.preventDefault();
      active = Math.max(0, active - 1);
      paint();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      choose(active);
    }
  }

  document.addEventListener('keydown', onKey, true);
  input.addEventListener('input', () => filter(input.value));
  root.addEventListener('click', (event) => {
    if (event.target.closest('[data-palette-close]')) {
      close();
      return;
    }
    const row = event.target.closest('[data-palette-index]');
    if (row) choose(Number(row.dataset.paletteIndex));
  });
  input.focus();
  paint();

  return { close, filter };
}
