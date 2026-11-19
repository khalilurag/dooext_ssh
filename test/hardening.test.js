'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const log = require('../src/main/log');
const windowState = require('../src/main/window-state');
const guard = require('../src/main/lib/ipc-guard');

/* ---------------- log redaction ---------------- */

test('a password or token never reaches a log line in clear text', () => {
  const line = log.redactText('connecting with password=hunter2 and token: abc123 --password hunter3');
  assert.equal(/hunter2|hunter3|abc123/.test(line), false, line);
});

test('private keys, bearer headers and configured secrets are redacted', () => {
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAsecretbody\n-----END OPENSSH PRIVATE KEY-----';
  assert.equal(log.redactText(pem).includes('AAAAsecretbody'), false);
  assert.equal(log.redactText('Authorization: Bearer abcdefghijklmnop').includes('abcdefghijklmnop'), false);
  assert.deepEqual(log.redact({ password: 'p', nested: { token: 't', host: 'example' }, name: 'unfadmin' }), {
    password: '[redacted]',
    nested: { token: '[redacted]', host: 'example' },
    name: 'unfadmin',
  });
});

test('the logger writes one JSON object per line and never throws on bad data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-log-'));
  const file = path.join(dir, 'logs', 'dooext.log');
  const logger = log.createLogger({ file, mirror: false, maxBytes: 1024 });
  logger.info('saved the server', { host: '192.168.101.133', sudoSecret: 'ciphertext' });
  const circular = { name: 'x' };
  circular.self = circular;
  assert.doesNotThrow(() => logger.error('boom', circular));

  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0]);
  assert.equal(first.msg, 'saved the server');
  assert.equal(first.data.sudoSecret, '[redacted]');
  assert.equal(first.data.host, '192.168.101.133');
  assert.equal(JSON.parse(lines[1]).level, 'error');
});

test('the log file rotates instead of growing without limit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-rotate-'));
  const file = path.join(dir, 'dooext.log');
  const logger = log.createLogger({ file, mirror: false, maxBytes: 200 });
  for (let index = 0; index < 8; index += 1) logger.info(`line ${index} ${'x'.repeat(40)}`);
  assert.ok(fs.existsSync(`${file}.1`), 'the rotated file should exist');
  assert.ok(fs.statSync(`${file}.1`).size >= 200, 'the rotated file keeps the older lines');
  // A write may cross the threshold by one line, which is why this is not 200 exactly.
  assert.ok(fs.statSync(file).size < 400, 'the live file restarts from the current lines');
});

/* ---------------- window state ---------------- */

test('a saved window position is reused only when it is still on a screen', () => {
  const areas = [{ x: 0, y: 0, width: 1920, height: 1040 }];
  const kept = windowState.resolveState({ x: 200, y: 120, width: 1280, height: 820 }, areas);
  assert.equal(kept.x, 200);
  assert.equal(kept.y, 120);

  const unplugged = windowState.resolveState({ x: -3000, y: -2000, width: 1280, height: 820 }, areas);
  assert.equal('x' in unplugged, false, 'an off-screen position is dropped');
  assert.equal(unplugged.width, 1280);
});

test('garbage window state falls back to the defaults and cannot shrink the window', () => {
  assert.deepEqual(windowState.resolveState('nonsense', []), { width: 1280, height: 820, maximized: false });
  const silly = windowState.resolveState({ width: 10, height: 99999, maximized: 'yes' }, []);
  assert.equal(silly.width, 940);
  assert.equal(silly.height, 2160);
  assert.equal(silly.maximized, false);
});

/* ---------------- IPC gate ---------------- */

test('only the app’s own file page may call the main process', () => {
  assert.equal(guard.isTrustedUrl('file:///D:/khalil/projs/odoo/dooext_ssh/src/renderer/index.html'), true);
  assert.equal(guard.isTrustedUrl('https://example.com/'), false);
  assert.equal(guard.isTrustedUrl('http://localhost:3000/'), false);
  assert.equal(guard.isTrustedUrl('javascript:alert(1)'), false);
  assert.equal(guard.isTrustedUrl(''), false);
  assert.equal(
    guard.isTrustedSender({ senderFrame: { url: 'https://evil.example/app' }, sender: { getURL: () => 'file:///x/index.html' } }),
    false,
    'the frame that sent the message wins over the window URL',
  );
});

test('IPC arguments are plain, bounded JSON', () => {
  assert.deepEqual(guard.checkArguments('server:overview', ['srv_odoo_local']), ['srv_odoo_local']);
  assert.throws(() => guard.checkArguments('server:overview', [{}]), guard.IpcInputError);
  assert.throws(() => guard.checkArguments('server:overview', ['']), guard.IpcInputError);
  assert.throws(() => guard.checkArguments('server:overview', ['x'.repeat(500 * 1024)]), guard.IpcInputError);
  assert.throws(() => guard.checkArguments('server:run', [{ id: 'srv', command: '' }]), guard.IpcInputError);
  assert.throws(() => guard.checkArguments('server:run', [{ id: 'srv', command: { toString: 1 } }]), guard.IpcInputError);
  assert.deepEqual(guard.checkArguments('server:run', [{ id: 'srv', command: 'ufw status' }]), [{ id: 'srv', command: 'ufw status' }]);
});

test('prototype keys and non-JSON values are refused', () => {
  const poisoned = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.throws(() => guard.checkArguments('servers:save', [poisoned]), guard.IpcInputError);
  assert.throws(() => guard.checkArguments('servers:save', [{ host: '10.0.0.2', fn: () => {} }]), guard.IpcInputError);
  assert.throws(() => guard.checkArguments('servers:save', [{ host: '10.0.0.2', port: Number.NaN }]), guard.IpcInputError);
});

test('links and destructive actions are restricted to what the UI offers', () => {
  assert.throws(() => guard.checkArguments('shell:openExternal', ['javascript:alert(1)']), guard.IpcInputError);
  assert.throws(() => guard.checkArguments('shell:openExternal', ['file:///C:/Windows/System32']), guard.IpcInputError);
  assert.doesNotThrow(() => guard.checkArguments('shell:openExternal', ['https://www.odoo.com/documentation']));
  assert.throws(() => guard.checkArguments('server:containerAction', [{ id: 'srv', container: 'web', action: 'explode' }]), guard.IpcInputError);
  assert.doesNotThrow(() => guard.checkArguments('server:containerAction', [{ id: 'srv', container: 'web', action: 'restart' }]));
  assert.throws(() => guard.checkArguments('server:signalProcess', [{ id: 'srv', pid: -1, signal: 'KILL' }]), guard.IpcInputError);
});
