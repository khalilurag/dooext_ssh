'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseContainers } = require('../src/docker');

test('parseContainers reads one container per JSON line', () => {
  const stdout = [
    '{"Name":"odoo-test-web-1","Service":"web","State":"running","Status":"Up 2 hours","Publishers":[{"PublishedPort":9000}]}',
    '{"Name":"odoo-test-db-1","Service":"db","State":"exited","Status":"Exited (0) 3 minutes ago"}',
  ].join('\n');
  const containers = parseContainers(stdout);
  assert.equal(containers.length, 2);
  assert.equal(containers[0].name, 'odoo-test-web-1');
  assert.equal(containers[0].service, 'web');
  assert.equal(containers[1].state, 'exited');
});

test('parseContainers ignores empty and non-JSON lines', () => {
  assert.deepEqual(parseContainers(''), []);
  assert.deepEqual(parseContainers('\n\n'), []);
  assert.deepEqual(parseContainers('NAME  SERVICE  STATE\n'), []);
});
