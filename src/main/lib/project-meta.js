'use strict';

const fs = require('fs');
const path = require('path');

/**
 * dooext keeps the credentials it used for the *Odoo* database (as opposed to
 * PostgreSQL's own user) in dooext.json inside the project folder.
 *
 * That distinction is the whole point of this file: Odoo never creates a
 * database on its own, so an app that only shows PostgreSQL credentials leaves
 * the user staring at Odoo's "create your first database" form. Storing what we
 * created lets the UI show exactly what to type on the site.
 */

const FILE = 'dooext.json';

const DEFAULT_LOGIN = 'admin';
const DEFAULT_COUNTRY = 'US';
const DEFAULT_LANG = 'en_US';

function filePath(dir) {
  return path.join(dir, FILE);
}

/** Defaults for a project that has no dooext.json yet (e.g. a DevOdoo folder). */
function defaults({ name, dbPassword = 'admin' } = {}) {
  return {
    version: 1,
    odoo: {
      database: name || null,
      login: DEFAULT_LOGIN,
      // DevOdoo's compose hardcodes POSTGRES_PASSWORD=admin, so the PostgreSQL
      // password is the one value the user already has for an old project.
      password: dbPassword || 'admin',
      countryCode: DEFAULT_COUNTRY,
      lang: DEFAULT_LANG,
    },
  };
}

function read(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath(dir), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function write(dir, meta) {
  fs.writeFileSync(filePath(dir), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return meta;
}

function prune(object) {
  Object.keys(object).forEach((key) => {
    if (object[key] === undefined || object[key] === null || object[key] === '') delete object[key];
  });
  return object;
}

/**
 * Merge a partial Odoo (and, for a remote project, remote) override into
 * dooext.json, creating the file if needed. Flat keys are the Odoo sign-in, so
 * existing callers did not have to change.
 */
function update(dir, patch = {}, fallback = {}) {
  const current = read(dir) || defaults(fallback);
  const { remote, ...odooPatch } = patch || {};
  const next = {
    ...current,
    version: 1,
    odoo: prune({ ...(current.odoo || {}), ...odooPatch }),
  };
  if (remote !== undefined) {
    if (remote === null) {
      delete next.remote;
    } else {
      const merged = prune({ ...(current.remote || {}), ...remote });
      if (merged.serverId) next.remote = merged;
      else delete next.remote;
    }
  }
  return write(dir, next);
}

/** Where this project's stack runs, or null for a local project. */
function remoteFor(dir) {
  const meta = read(dir);
  const remote = meta && meta.remote;
  if (!remote || !remote.serverId) return null;
  return remote;
}

/** What the UI and the provisioner should use for this project. */
function odooFor(dir, { name, dbPassword } = {}) {
  const fallback = defaults({ name, dbPassword });
  const meta = read(dir);
  const odoo = { ...fallback.odoo, ...((meta && meta.odoo) || {}) };
  if (!odoo.database) odoo.database = name || null;
  return odoo;
}

module.exports = {
  FILE,
  DEFAULT_LOGIN,
  DEFAULT_COUNTRY,
  DEFAULT_LANG,
  filePath,
  defaults,
  read,
  write,
  update,
  remoteFor,
  odooFor,
};
