'use strict';

const odooHttp = require('./odoo-http');
const meta = require('./lib/project-meta');
const projectsLib = require('./projects');
const docker = require('./docker');
const tunnel = require('./tunnel');

/**
 * Odoo ships with an empty PostgreSQL database and no Odoo database at all, so
 * a fresh stack always answers with its "create your first database" form. That
 * form is not a bug, but it is *our* job to fill it in: dooext already knows the
 * master password (config/odoo.conf) and the credentials it generated.
 *
 * ensureDatabase() is therefore called twice in the app's life:
 *   - right after a project is created and started (create dialog)
 *   - from "Open Site" for a project that has none yet (older projects, imports)
 *
 * A remote project is reached through its SSH tunnel, so this is also where the
 * tunnel is opened; the HTTP work below is identical for both kinds.
 */

const CREATE_TIMEOUT_MS = 900000; // base modules install: slow, but bounded

/** Where Odoo answers for this project: the tunnel's local port, or its own. */
async function resolvePort(project, options = {}) {
  if (options.port) return { port: options.port, tunnel: null };
  if (project.kind !== 'remote') return { port: project.httpPort, tunnel: null };
  const opened = await tunnel.open(project);
  if (!opened.ok) return { port: null, tunnel: opened };
  return { port: opened.localPort, tunnel: opened };
}

async function ensureDatabase(project, options = {}) {
  const {
    database,
    login,
    password,
    countryCode,
    lang,
    demo,
    masterPassword,
    attempts = 40,
    delayMs = 1500,
    onProgress = () => {},
  } = options;

  const report = (stage, message) => {
    try {
      onProgress({ name: project.name, stage, message });
    } catch {
      // progress reporting is cosmetic; never let it break provisioning
    }
  };

  const resolved = await resolvePort(project, options);
  if (!resolved.port) {
    return { ok: false, error: (resolved.tunnel && resolved.tunnel.error) || 'This project has no published web port (check its docker-compose.yml).' };
  }
  const port = resolved.port;

  const wanted = database || (project.odoo && project.odoo.database) || project.name;
  const creds = {
    login: login || (project.odoo && project.odoo.login) || meta.DEFAULT_LOGIN,
    password: password || (project.odoo && project.odoo.password) || 'admin',
    countryCode: countryCode || (project.odoo && project.odoo.countryCode) || meta.DEFAULT_COUNTRY,
    lang: lang || (project.odoo && project.odoo.lang) || meta.DEFAULT_LANG,
    // A project created with demo data keeps that choice when Open Site has to
    // install the database later; passing false here silently dropped it.
    demo: demo == null ? !!(project.odoo && project.odoo.demo) : !!demo,
  };

  if (project.kind === 'remote') report('tunnel', `Tunnel open on 127.0.0.1:${port}.`);
  report('wait', 'Waiting for Odoo to answer…');
  const up = await odooHttp.waitForServer(port, { attempts, delayMs });
  if (!up) return { ok: false, error: 'Odoo did not answer in time — open the Logs tab to see why.', databases: [] };

  const before = await odooHttp.listDatabases(port);
  const existing = before.databases || [];

  if (existing.includes(wanted)) {
    return { ok: true, created: false, database: wanted, databases: existing, login: creds.login };
  }
  // Something usable is already there: never silently install a second
  // database, because two databases make Odoo show a picker instead of a login.
  if (existing.length) {
    return { ok: true, created: false, database: existing[0], databases: existing, login: creds.login };
  }
  if (!before.ok) {
    return { ok: false, error: `Odoo would not list its databases: ${before.error || 'unknown error'}`, databases: [] };
  }

  const master = masterPassword || project.masterPassword;
  if (!master) return { ok: false, error: 'config/odoo.conf has no admin_passwd, so Odoo cannot be asked to create a database.' };

  report('create', `Creating the Odoo database "${wanted}" and installing base modules (30-90 s)…`);
  const created = await odooHttp.createDatabase({
    port,
    masterPassword: master,
    name: wanted,
    login: creds.login,
    password: creds.password,
    countryCode: creds.countryCode,
    lang: creds.lang,
    demo: creds.demo,
    timeoutMs: CREATE_TIMEOUT_MS,
  });
  if (!created.ok) return { ok: false, error: created.error, databases: existing };

  report('verify', 'Checking the database and the sign-in…');
  const after = await odooHttp.listDatabases(port);
  const databases = after.databases || [];
  if (after.ok && !databases.includes(wanted)) {
    return { ok: false, error: `Odoo reported success but "${wanted}" is not in its database list.`, databases };
  }

  const auth = await odooHttp.authenticate({ port, database: wanted, login: creds.login, password: creds.password });
  // Where this belongs depends on the project: dooext.json in a local folder,
  // or the app's own record for an application that only lives on a server.
  const odooPatch = {
    database: wanted,
    login: creds.login,
    password: creds.password,
    countryCode: creds.countryCode,
    lang: creds.lang,
    demo: creds.demo,
  };
  if (project.dir) {
    meta.update(project.dir, odooPatch, { name: project.name, dbPassword: project.dbCredentials && project.dbCredentials.password });
  } else {
    projectsLib.updateOdoo(project, odooPatch);
  }

  return {
    ok: true,
    created: true,
    database: wanted,
    databases: databases.length ? databases : [wanted],
    login: creds.login,
    password: creds.password,
    signedIn: auth.ok,
    warning: auth.ok ? null : `The database exists, but signing in as "${creds.login}" failed (${auth.error || 'wrong credentials'}).`,
  };
}

/**
 * What the New-application dialog runs: write the project files, copy them to
 * the server when there is one, start the stack, then create the Odoo database.
 * Kept out of ipc.js so it can be exercised (and is, by tools/verify-provision.js
 * and tools/verify-remote.js) without a window.
 */
async function createAndStart(options = {}, { onProgress = () => {} } = {}) {
  const created = await projectsLib.create(options);
  const name = created.project.name;
  if (options.start === false) {
    return { ...created, project: projectsLib.describe(name), provision: null };
  }

  let result;
  try {
    let copied = { ok: true, skipped: true };
    if (created.project.kind === 'remote') {
      onProgress({ name, stage: 'sync', message: 'Copying the stack to the server…' });
      copied = await docker.sync(created.project);
    }

    if (!copied.ok) {
      result = { ok: false, error: `Could not copy the project to the server: ${copied.error}` };
    } else {
      onProgress({ name, stage: 'start', message: 'Starting the containers…' });
      const up = await docker.up(created.project);
      if (up.code !== 0) {
        const detail = `${up.stdout}${up.stderr}`.trim().split('\n').filter(Boolean).slice(-1)[0];
        result = { ok: false, error: detail || 'docker compose up failed' };
      } else {
        result = await ensureDatabase(projectsLib.get(name), {
          database: options.odooDatabase,
          login: options.odooLogin,
          password: options.odooPassword,
          countryCode: options.countryCode,
          demo: options.demo,
          onProgress,
        });
      }
    }
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }

  return { ...created, project: projectsLib.describe(name), provision: result };
}

module.exports = { ensureDatabase, createAndStart, resolvePort };
