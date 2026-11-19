'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

/**
 * The server pane dispatches through the action registry only. These tests read
 * the source the way the browser does — as text — because the renderer modules
 * need a document to import — and check the two things that can silently rot:
 * an action in the markup with no handler, and the same action handled twice.
 */

const ROOT = path.join(__dirname, '..', 'src', 'renderer');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

function mapKeys(source, startMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} not found`);
  let depth = 0;
  let end = start;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  const block = source.slice(start, end);
  // Only the map's own keys count: a handler body may contain `title:` and
  // friends, and those are not actions. Keys may be quoted or bare (`refresh:`
  // and `'tab-auto':` are both used).
  const names = [];
  let level = 0;
  block.split('\n').forEach((line) => {
    if (level === 1) {
      const match = line.match(/^\s*'?([A-Za-z][A-Za-z0-9_-]*)'?:\s/);
      if (match) names.push(match[1]);
    }
    for (const char of line) {
      if (char === '{') level += 1;
      else if (char === '}') level -= 1;
    }
  });
  return names;
}

const serverActions = mapKeys(app, 'const SERVER_ACTIONS = {');
const navigationActions = mapKeys(fs.readFileSync(path.join(ROOT, 'actions', 'navigation.js'), 'utf8'), 'registerActions({');
const gridActions = mapKeys(fs.readFileSync(path.join(ROOT, 'actions', 'grid.js'), 'utf8'), 'registerActions({');

const registered = new Set([...serverActions, ...navigationActions, ...gridActions]);

test('the server action switch is gone and the dispatcher only uses the registry', () => {
  const start = app.indexOf('async function onServerAction(');
  const body = app.slice(start, app.indexOf('\n}\n', start));
  assert.ok(start > 0);
  assert.equal(/switch\s*\(act\)/.test(body), false, 'onServerAction must not keep a switch');
  assert.equal(/hasAction/.test(body), false, 'no fallback path is needed once every action is registered');
  assert.ok(serverActions.length >= 60, `expected the whole switch to be migrated, got ${serverActions.length}`);
});

// The share drawer is its own dialog with its own listeners: its buttons never
// travel through the pane's dispatcher (they live in #panel-root, not #main).
const PANEL_LOCAL = new Set(['share-open', 'share-start', 'share-stop', 'share-allow']);

test('every data-sact in the markup has exactly one handler', () => {
  const used = new Set([...app.matchAll(/data-sact="([a-z0-9-]+)"/g)].map((match) => match[1]));
  const missing = [...used].filter((name) => !registered.has(name) && !PANEL_LOCAL.has(name)).sort();
  assert.deepEqual(missing, [], `no handler registered for: ${missing.join(', ')}`);
});

test('no action is registered twice, which would silently shadow a handler', () => {
  const all = [...serverActions, ...navigationActions, ...gridActions];
  const duplicates = all.filter((name, index) => all.indexOf(name) !== index);
  assert.deepEqual([...new Set(duplicates)], []);
});

test('the handlers that carry destructive work are all registered', () => {
  ['user-details', 'user-delete', 'user-lock', 'sudo-grant', 'sudo-revoke', 'files-delete', 'container-remove', 'netplan-revert'].forEach((name) =>
    assert.ok(registered.has(name), `${name} must be handled`),
  );
});
