'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { hashPassword, verifyPassword, findUser, authenticate } = require('../src/auth');

test('a password hash verifies only with the same password', () => {
  const hash = hashPassword('correct horse battery');
  assert.match(hash, /^scrypt\$/);
  assert.equal(verifyPassword('correct horse battery', hash), true);
  assert.equal(verifyPassword('correct horse batterY', hash), false);
  assert.equal(verifyPassword('', hash), false);
});

test('hashes are salted, so the same password gives different hashes', () => {
  const a = hashPassword('same-password');
  const b = hashPassword('same-password');
  assert.notEqual(a, b);
  assert.equal(verifyPassword('same-password', a), true);
  assert.equal(verifyPassword('same-password', b), true);
});

test('short passwords are refused', () => {
  assert.throws(() => hashPassword('short'), /at least 8/);
});

test('malformed stored hashes never throw', () => {
  assert.equal(verifyPassword('anything', ''), false);
  assert.equal(verifyPassword('anything', 'plaintext'), false);
  assert.equal(verifyPassword('anything', 'scrypt$1$2$3$4$5'), false);
  assert.equal(verifyPassword('anything', null), false);
});

test('findUser matches case-insensitively', () => {
  const users = [{ username: 'Alice', passwordHash: 'x' }];
  assert.equal(findUser(users, 'alice').username, 'Alice');
  assert.equal(findUser(users, ' ALICE ').username, 'Alice');
  assert.equal(findUser(users, 'bob'), null);
});

test('authenticate returns the public record and honours the viewer role', () => {
  const users = [
    { username: 'admin', role: 'admin', passwordHash: hashPassword('admin-password') },
    { username: 'reader', role: 'viewer', passwordHash: hashPassword('reader-password') },
  ];
  assert.deepEqual(authenticate(users, 'admin', 'admin-password'), { username: 'admin', role: 'admin' });
  assert.deepEqual(authenticate(users, 'reader', 'reader-password'), { username: 'reader', role: 'viewer' });
  assert.equal(authenticate(users, 'admin', 'wrong-password'), null);
  assert.equal(authenticate(users, 'nobody', 'admin-password'), null);
});
