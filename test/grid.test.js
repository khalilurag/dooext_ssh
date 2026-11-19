'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { JSDOM } = require('jsdom');

/**
 * The grid module is an ES module the browser loads directly, so these tests
 * import the same file with a jsdom window installed as the global. The table
 * is real DOM with real event listeners — a drag that does not resize or does
 * not save the width fails here.
 */

const GRID_URL = pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'lib', 'grid.js')).href;

async function loadGrid(markup, url) {
  const dom = new JSDOM(`<!doctype html><body>${markup}</body>`, { url });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const grid = await import(GRID_URL);
  grid.initGridResizing(dom.window.document.body);
  return { dom, grid };
}

function tableMarkup(widths) {
  const cells = ['name', 'uid'].map(
    (name) =>
      `<col data-col="${name}" style="width:${widths[name]}px" /><th>${name}<span class="col-resize" data-col="${name}" role="separator" tabindex="0"></span></th>`,
  );
  return `<table data-grid="users"><colgroup>${cells.map((cell) => cell.split('<th>')[0]).join('')}</colgroup><thead><tr>${cells
    .map((cell) => `<th>${cell.split('<th>')[1]}`)
    .join('')}</tr></thead></table>`;
}

const fire = (dom, type, target, x) =>
  target.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x }));

test('dragging a column edge resizes it and remembers the width', async () => {
  const { dom } = await loadGrid(tableMarkup({ name: 160, uid: 80 }), 'https://dooext.test/grid-drag');
  const handle = dom.window.document.querySelector('.col-resize[data-col="name"]');
  assert.ok(handle, 'the column edge must exist');

  fire(dom, 'pointerdown', handle, 200);
  fire(dom, 'pointermove', dom.window, 260);
  fire(dom, 'pointerup', dom.window, 260);

  assert.equal(dom.window.document.querySelector('col[data-col="name"]').style.width, '220px');
  const saved = JSON.parse(dom.window.localStorage.getItem('dooext.grid.users'));
  assert.equal(saved.name, 220);

  // The next render is a template string again: the saved width has to be in it.
  const { grid } = { grid: await import(GRID_URL) };
  const markup = grid.gridColgroup('users', [['name', 'Account', 24], ['uid', 'UID', 6]], 22);
  assert.match(markup, /data-col="name" style="width:220px"/);
  assert.match(markup, /data-col="uid" style="width:80px"/, 'the untouched column keeps its measured width');
});

test('a column cannot be dragged below its minimum, and arrow keys resize it too', async () => {
  const { dom } = await loadGrid(tableMarkup({ name: 160, uid: 80 }), 'https://dooext.test/grid-clamp');
  const handle = dom.window.document.querySelector('.col-resize[data-col="name"]');

  fire(dom, 'pointerdown', handle, 200);
  fire(dom, 'pointermove', dom.window, -400);
  fire(dom, 'pointerup', dom.window, -400);
  assert.equal(dom.window.document.querySelector('col[data-col="name"]').style.width, '64px');

  handle.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.equal(dom.window.document.querySelector('col[data-col="name"]').style.width, '80px');
  assert.equal(JSON.parse(dom.window.localStorage.getItem('dooext.grid.users')).name, 80);
});

test('a double-click on the edge puts the default widths back', async () => {
  const { dom } = await loadGrid(tableMarkup({ name: 160, uid: 80 }), 'https://dooext.test/grid-reset');
  dom.window.localStorage.setItem('dooext.grid.users', JSON.stringify({ name: 300 }));
  const handle = dom.window.document.querySelector('.col-resize[data-col="name"]');

  fire(dom, 'pointerdown', handle, 200);
  fire(dom, 'pointerup', dom.window, 200);
  assert.ok(dom.window.localStorage.getItem('dooext.grid.users'), 'a drag stores widths');

  fire(dom, 'dblclick', handle, 200);
  assert.equal(dom.window.localStorage.getItem('dooext.grid.users'), null);
  assert.equal(dom.window.document.querySelector('col[data-col="name"]').style.width, '');
});
