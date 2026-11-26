'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const configModule = require('../src/config');

test('merge fills in the documented defaults', () => {
  const config = configModule.merge({});
  assert.equal(config.port, 443);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.projectsRoot, '/srv/odoo');
  assert.equal(config.tls.mode, 'selfsigned');
  assert.equal(config.console.enabled, true);
  assert.deepEqual(config.users, []);
});

test('merge keeps nested console and limits overrides', () => {
  const config = configModule.merge({ console: { enabled: false }, limits: { textBytes: 2048 } });
  assert.equal(config.console.enabled, false);
  assert.equal(config.console.allowSudo, true);
  assert.equal(config.limits.textBytes, 2048);
  assert.equal(config.limits.uploadBytes, 50 * 1024 * 1024);
});

test('validate accepts a normal configuration and coerces the port', () => {
  const checked = configModule.validate({ port: '8443', projectsRoot: '/srv/odoo' });
  assert.equal(checked.ok, true);
  assert.equal(checked.config.port, 8443);
});

test('validate refuses an impossible port', () => {
  assert.equal(configModule.validate({ port: 0 }).ok, false);
  assert.equal(configModule.validate({ port: 70000 }).ok, false);
  assert.equal(configModule.validate({ port: 'abc' }).ok, false);
});

test('validate refuses a relative projects folder', () => {
  assert.equal(configModule.validate({ projectsRoot: 'srv/odoo' }).ok, false);
});

test('validate requires cert and key when tls.mode is files', () => {
  assert.equal(configModule.validate({ tls: { mode: 'files' } }).ok, false);
  const ok = configModule.validate({
    tls: { mode: 'files', certFile: '/etc/ssl/a.pem', keyFile: '/etc/ssl/a.key' },
  });
  assert.equal(ok.ok, true);
});

test('validate refuses users without a scrypt hash', () => {
  assert.equal(configModule.validate({ users: [{ username: 'a', passwordHash: 'plain' }] }).ok, false);
  assert.equal(configModule.validate({ users: [{ username: '' }] }).ok, false);
});

test('applyEnv overrides host, port, folder and TLS mode', () => {
  const base = configModule.merge({});
  process.env.DOOEXT_WEB_PORT = '8443';
  process.env.DOOEXT_WEB_HOST = '127.0.0.1';
  process.env.DOOEXT_WEB_PROJECTS_ROOT = '/tmp/stacks';
  process.env.DOOEXT_WEB_TLS = 'none';
  try {
    const config = configModule.applyEnv(base);
    assert.equal(config.port, 8443);
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.projectsRoot, '/tmp/stacks');
    assert.equal(config.tls.mode, 'none');
    assert.equal(base.port, 443, 'the original object is not mutated');
  } finally {
    delete process.env.DOOEXT_WEB_PORT;
    delete process.env.DOOEXT_WEB_HOST;
    delete process.env.DOOEXT_WEB_PROJECTS_ROOT;
    delete process.env.DOOEXT_WEB_TLS;
  }
});
