'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeRoot, resolveWithin, relativeTo, validName, validProjectName } = require('../src/lib/paths');

test('normalizeRoot accepts absolute folders and strips trailing slashes', () => {
  assert.equal(normalizeRoot('/srv/odoo/'), '/srv/odoo');
  assert.equal(normalizeRoot('/srv//odoo/./'), '/srv/odoo');
  assert.equal(normalizeRoot('/'), '/');
});

test('normalizeRoot rejects relative folders', () => {
  assert.throws(() => normalizeRoot('srv/odoo'), /absolute/);
  assert.throws(() => normalizeRoot(''), /absolute/);
});

test('resolveWithin joins relative paths under the root', () => {
  assert.equal(resolveWithin('/srv/odoo', 'a/b'), '/srv/odoo/a/b');
  assert.equal(resolveWithin('/srv/odoo', './a'), '/srv/odoo/a');
  assert.equal(resolveWithin('/srv/odoo', '/srv/odoo/a'), '/srv/odoo/a');
  assert.equal(resolveWithin('/srv/odoo', '.'), '/srv/odoo');
});

test('resolveWithin refuses traversal and sibling folders', () => {
  assert.throws(() => resolveWithin('/srv/odoo', '../etc/passwd'), /outside/);
  assert.throws(() => resolveWithin('/srv/odoo', 'a/../../etc'), /outside/);
  assert.throws(() => resolveWithin('/srv/odoo', '/srv/odoo-other/x'), /outside/);
  assert.throws(() => resolveWithin('/srv/odoo', '/etc/passwd'), /outside/);
});

test('resolveWithin refuses control characters', () => {
  assert.throws(() => resolveWithin('/srv/odoo', 'a\u0000b'), /control/);
});

test('relativeTo shows paths relative to the root', () => {
  assert.equal(relativeTo('/srv/odoo', '/srv/odoo'), '.');
  assert.equal(relativeTo('/srv/odoo', '/srv/odoo/a/b.txt'), 'a/b.txt');
  assert.throws(() => relativeTo('/srv/odoo', '/srv/other'), /outside/);
});

test('validName accepts ordinary file names', () => {
  assert.deepEqual(validName('docker-compose.yml'), { ok: true, name: 'docker-compose.yml' });
  assert.equal(validName('  notes.txt  ').name, 'notes.txt');
  assert.equal(validName('a file with spaces').ok, true);
});

test('validName refuses traversal and separators', () => {
  assert.equal(validName('..').ok, false);
  assert.equal(validName('.').ok, false);
  assert.equal(validName('a/b').ok, false);
  assert.equal(validName('a\\b').ok, false);
  assert.equal(validName('').ok, false);
  assert.equal(validName('x'.repeat(256)).ok, false);
});

test('validProjectName only accepts a plain folder name', () => {
  assert.equal(validProjectName('odoo-test_1').ok, true);
  assert.equal(validProjectName('../etc').ok, false);
  assert.equal(validProjectName('a/b').ok, false);
  assert.equal(validProjectName('').ok, false);
  assert.equal(validProjectName('.hidden').ok, false);
});
