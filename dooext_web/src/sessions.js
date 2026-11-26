'use strict';

const crypto = require('crypto');

/**
 * In-memory sessions: a restart signs everybody out, which is the right
 * behaviour for a small admin UI and avoids a second store on disk.
 */

const COOKIE = 'dooext_web_session';

function createStore({ ttlMs = 12 * 60 * 60 * 1000 } = {}) {
  const sessions = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [token, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(token);
    }
  }, 10 * 60 * 1000).unref();

  function create(user, ip) {
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(token, {
      username: user.username,
      role: user.role,
      ip: ip || '',
      createdAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
    });
    return token;
  }

  function get(token) {
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      sessions.delete(token);
      return null;
    }
    return session;
  }

  function destroy(token) {
    if (token) sessions.delete(token);
  }

  return { create, get, destroy, ttlMs };
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      out[name] = part.slice(index + 1).trim();
    }
  }
  return out;
}

function serializeCookie(name, value, { maxAgeSeconds = 0, secure = true } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (secure) parts.push('Secure');
  if (maxAgeSeconds > 0) parts.push(`Max-Age=${Math.floor(maxAgeSeconds)}`);
  if (maxAgeSeconds <= 0) parts.push('Max-Age=0');
  return parts.join('; ');
}

module.exports = { COOKIE, createStore, parseCookies, serializeCookie };
