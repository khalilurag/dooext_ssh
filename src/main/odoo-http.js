'use strict';

const http = require('http');

/**
 * Talks to a project's Odoo over HTTP on 127.0.0.1:<host port>.
 * Used to answer the two questions the UI cares about:
 *   - is Odoo up yet?
 *   - does a database exist, and if not, create one
 */

function request({ port, method = 'GET', path: urlPath = '/', body = null, headers = {}, hostname = '127.0.0.1', timeoutMs = 15000 }) {
  return new Promise((resolve) => {
    const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    const finalHeaders = { ...headers };
    if (payload) finalHeaders['Content-Length'] = payload.length;

    const req = http.request({ hostname, port, method, path: urlPath, headers: finalHeaders, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => {
        text += d;
      });
      res.on('end', () => resolve({ ok: true, status: res.statusCode, headers: res.headers, text }));
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 0, error: `timed out after ${timeoutMs}ms` });
    });
    req.on('error', (error) => resolve({ ok: false, status: 0, error: error.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

/** Odoo is serving when the database selector or web client answers. */
async function serverUp(port, { timeoutMs = 4000 } = {}) {
  const paths = ['/web/database/selector', '/web/login', '/'];
  for (const candidate of paths) {
    // eslint-disable-next-line no-await-in-loop
    const res = await request({ port, path: candidate, timeoutMs });
    if (res.ok && res.status >= 200 && res.status < 400) return true;
  }
  return false;
}

async function waitForServer(port, { attempts = 20, delayMs = 1500 } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (await serverUp(port)) return true;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

async function listDatabases(port) {
  const res = await request({
    port,
    method: 'POST',
    path: '/web/database/list',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: {} }),
  });
  if (!res.ok) return { ok: false, error: res.error, databases: [] };
  try {
    const parsed = JSON.parse(res.text);
    if (parsed.error) return { ok: false, error: parsed.error?.data?.message || 'Odoo refused the request', databases: [] };
    return { ok: true, databases: parsed.result || [] };
  } catch {
    return { ok: false, error: 'Unexpected response from Odoo', databases: [] };
  }
}

/**
 * Same form the database selector posts. country_code is required by Odoo 15+.
 */
async function createDatabase({ port, masterPassword, name, login, password, countryCode, phone = '', lang = 'en_US', demo = false, timeoutMs = 900000 }) {
  const form = new URLSearchParams({
    master_pwd: masterPassword,
    name,
    login,
    password,
    phone,
    lang,
    country_code: countryCode || '',
  });
  if (demo) form.set('demo', '1');

  const res = await request({
    port,
    method: 'POST',
    path: '/web/database/create',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    timeoutMs, // a fresh database installs base modules: slow
  });

  if (!res.ok) return { ok: false, error: res.error };
  if (res.status >= 300 && res.status < 400) return { ok: true, database: name };

  let message = null;
  try {
    const parsed = JSON.parse(res.text);
    if (parsed.error) message = parsed.error?.data?.message || parsed.error?.message || null;
    else return { ok: true, database: name };
  } catch {
    // Odoo returns HTML when it rendered a page instead of JSON.
    if (res.status === 200 && /create database|odoo/i.test(res.text)) return { ok: true, database: name };
  }
  return { ok: false, error: strim(message) || 'Odoo did not create the database' };
}

/** Sign in once to prove the credentials we just created actually work. */
async function authenticate({ port, database, login, password }) {
  const res = await request({
    port,
    method: 'POST',
    path: '/web/session/authenticate',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { db: database, login, password } }),
    timeoutMs: 30000,
  });
  if (!res.ok) return { ok: false, error: res.error };
  try {
    const parsed = JSON.parse(res.text);
    if (parsed.error) return { ok: false, error: parsed.error?.data?.message || parsed.error?.message || 'Odoo refused the credentials' };
    const uid = parsed.result && parsed.result.uid;
    if (!uid) return { ok: false, error: 'Odoo returned no user id' };
    return { ok: true, uid, userName: parsed.result.name || null };
  } catch {
    return { ok: false, error: 'Unexpected response from Odoo' };
  }
}

function strim(html) {
  if (!html) return null;
  return String(html)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

module.exports = { request, serverUp, waitForServer, listDatabases, createDatabase, authenticate };
