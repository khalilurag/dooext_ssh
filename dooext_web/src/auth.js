'use strict';

const crypto = require('crypto');

/**
 * Passwords are stored as scrypt hashes in config.json (mode 0600). Nothing
 * here ever needs to recover a password, so only the derived key is kept.
 */

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 32;

function scrypt(password, salt, keylen = KEYLEN, options = {}) {
  return crypto.scryptSync(String(password), salt, keylen, {
    N: options.N || N,
    r: options.r || R,
    p: options.p || P,
    maxmem: 96 * 1024 * 1024,
  });
}

function hashPassword(password) {
  const text = String(password == null ? '' : password);
  if (text.length < 8) throw new Error('The password must be at least 8 characters long.');
  const salt = crypto.randomBytes(16);
  const derived = scrypt(text, salt);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const options = { N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]) };
    if (!Number.isInteger(options.N) || !Number.isInteger(options.r) || !Number.isInteger(options.p)) return false;
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (!salt.length || !expected.length) return false;
    const derived = scrypt(password, salt, expected.length, options);
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function findUser(users, username) {
  const name = String(username == null ? '' : username).trim().toLowerCase();
  if (!name || !Array.isArray(users)) return null;
  return users.find((user) => String(user && user.username).toLowerCase() === name) || null;
}

/** Returns the public user record (never the hash) or null. */
function authenticate(users, username, password) {
  const user = findUser(users, username);
  if (!user) {
    // Equalise the failed-login cost so a missing user is not obviously faster.
    verifyPassword(String(password == null ? '' : password), hashPasswordPlaceholder());
    return null;
  }
  if (!verifyPassword(password, user.passwordHash)) return null;
  return { username: user.username, role: user.role === 'viewer' ? 'viewer' : 'admin' };
}

// A real hash of a random value, computed once, for the missing-user path.
let placeholder = null;
function hashPasswordPlaceholder() {
  if (!placeholder) {
    const salt = crypto.randomBytes(16);
    placeholder = `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${scrypt('dooext-web-placeholder', salt).toString('base64')}`;
  }
  return placeholder;
}

module.exports = { hashPassword, verifyPassword, findUser, authenticate };
