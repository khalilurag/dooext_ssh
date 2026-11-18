'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const names = require('./lib/names');
const composeLib = require('./lib/compose');
const odooConf = require('./lib/odoo-conf');
const projectMeta = require('./lib/project-meta');
const fsx = require('./lib/fsx');
const { pickFreePort, pickFreePortAsync } = require('./lib/ports');
const settings = require('./settings');
const docker = require('./docker');
const hosts = require('./hosts');
const servers = require('./servers');
const ssh = require('./ssh');

const ODOO_IMAGES = ['odoo:latest', 'odoo:19.0', 'odoo:18.0', 'odoo:17.0', 'odoo:16.0', 'odoo:15.0'];
const DB_IMAGES = ['postgres:latest', 'postgres:17', 'postgres:16', 'postgres:15', 'postgres:13'];

// Local end of an SSH tunnel: distinct from the web/db ranges so a local
// project can never be handed the port a tunnel wants.
const TUNNEL_RANGE = [18069, 18169];

function root() {
  return settings.resolvedRoot();
}

function listNames() {
  const base = root();
  if (!fs.existsSync(base)) return [];
  return fs
    .readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function dirFor(name) {
  const base = root();
  const dir = path.join(base, name);
  if (!names.isInside(base, dir)) throw new Error('Invalid project name');
  return dir;
}

function remoteDirOf(value) {
  const text = String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return text || servers.DEFAULT_REMOTE_DIR;
}

/* -------- server-hosted applications: the server is the source of truth --------
 *
 * A project that runs on a server has no folder on this PC. Its compose file,
 * odoo.conf and addons are written onto the server when it is created and edited
 * there afterwards (Files tab). All the app keeps locally is the small record
 * below, next to the server list in its own config.json — nothing to upload,
 * nothing to drift, nothing lost if this PC is wiped.
 */

function remoteRecords() {
  const stored = settings.read().remoteProjects;
  return Array.isArray(stored) ? stored.filter((record) => record && record.name) : [];
}

function remoteRecord(name) {
  return remoteRecords().find((record) => record.name === name) || null;
}

function putRemoteRecord(record) {
  const rest = remoteRecords().filter((item) => item.name !== record.name);
  settings.write({ remoteProjects: [...rest, record].sort((a, b) => a.name.localeCompare(b.name)) });
  return record;
}

function dropRemoteRecord(name) {
  settings.write({ remoteProjects: remoteRecords().filter((item) => item.name !== name) });
}

/** Drop the empty values a patch carries, so a record never grows blanks. */
function pruneOdoo(patch) {
  const out = {};
  Object.entries(patch || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') out[key] = value;
  });
  return out;
}

/** The descriptor for an application whose files live only on its server. */
function describeRecord(record) {
  const server = servers.get(record.serverId);
  const base = remoteDirOf(record.remoteDir || (server && server.remoteDir));
  const tunnelPort = record.tunnelPort ? Number(record.tunnelPort) : null;
  const remoteUrl = tunnelPort ? `http://localhost:${tunnelPort}` : null;
  const dbUser = record.dbUser || 'admin';
  const dbPassword = record.dbPassword || 'admin';
  const host = server ? server.host : 'localhost';

  return {
    name: record.name,
    // No local folder: everything the app would open lives on the server.
    dir: null,
    exists: true,
    hasCompose: true,
    kind: 'remote',
    domain: null,
    hostsEntry: false,
    httpPort: record.webPort || null,
    dbPort: record.dbPort || null,
    odooImage: record.odooImage || null,
    dbImage: record.dbImage || null,
    platform: 'linux/amd64',
    platformBroken: false,
    missingHttpInterface: false,
    webContainer: record.name,
    dbContainer: `${record.name}_db`,
    masterPassword: record.masterPassword || null,
    createdAt: record.createdAt || new Date().toISOString(),
    siteUrl: remoteUrl,
    localUrl: remoteUrl,
    remote: {
      serverId: record.serverId,
      remoteDir: base,
      webPort: record.webPort || null,
      dbPort: record.dbPort || null,
      tunnelPort,
      server: server
        ? {
            id: server.id,
            label: server.label,
            host: server.host,
            user: server.user,
            port: server.port,
            remoteDir: server.remoteDir,
          }
        : null,
      missingServer: !server,
      path: `${base}/${record.name}`,
    },
    odoo: { ...(record.odoo || {}) },
    dbCredentials: {
      host,
      port: record.dbPort || null,
      database: 'postgres',
      username: dbUser,
      password: dbPassword,
      dsn: `postgres://${encodeURIComponent(dbUser)}:${encodeURIComponent(dbPassword)}@${host}:${record.dbPort || ''}/postgres`,
    },
  };
}

/**
 * Write a project's files onto the server, byte for byte: base64 through stdin,
 * so quotes, `$`, CRLF or anything else survives the shell.
 */
async function writeFilesOnServer(server, dir, files) {
  const folders = [`${dir}/config`, `${dir}/addons`];
  const made = await ssh.run(server, `mkdir -p -- ${folders.map((folder) => ssh.shellQuote(folder)).join(' ')}`, {
    timeoutMs: 30000,
  });
  if (made.code !== 0) return { ok: false, error: ssh.describeFailure(made) };

  for (const [relative, text] of Object.entries(files)) {
    const payload = Buffer.from(String(text), 'utf8').toString('base64');
    // eslint-disable-next-line no-await-in-loop
    const result = await ssh.runInput(server, `base64 -d > ${ssh.shellQuote(`${dir}/${relative}`)}`, `${payload}\n`, {
      timeoutMs: 60000,
    });
    if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };
  }
  return { ok: true, path: dir };
}

/** Build the descriptor the UI works with, from what is actually on disk. */
function describe(name) {
  const dir = dirFor(name);
  // A server-hosted application has no folder here at all.
  if (!fs.existsSync(dir)) {
    const record = remoteRecord(name);
    if (record) return describeRecord(record);
  }
  const composePath = path.join(dir, 'docker-compose.yml');
  const confPath = path.join(dir, 'config', 'odoo.conf');
  const hasCompose = fs.existsSync(composePath);
  const composeText = hasCompose ? fs.readFileSync(composePath, 'utf8') : '';
  const confText = fs.existsSync(confPath) ? fs.readFileSync(confPath, 'utf8') : '';
  const parsed = composeLib.parse(composeText, name);
  const remoteMeta = projectMeta.remoteFor(dir);
  const kind = remoteMeta ? 'remote' : 'local';
  const server = remoteMeta ? servers.get(remoteMeta.serverId) : null;
  const siteDomain = names.domain(name);
  const hostsEntry = kind === 'remote' ? false : hosts.has(siteDomain);
  const stat = fs.statSync(dir);
  const dbUser = parsed.dbUser || 'admin';
  const dbPassword = parsed.dbPassword || 'admin';
  const remoteFolder = remoteMeta ? remoteDirOf(remoteMeta.remoteDir || (server && server.remoteDir)) : null;
  const tunnelPort = remoteMeta && remoteMeta.tunnelPort ? Number(remoteMeta.tunnelPort) : null;

  // A remote instance answers on the server's own loopback, so the only URL a
  // browser on this PC can use is the tunnel's local one.
  const remoteUrl = tunnelPort ? `http://localhost:${tunnelPort}` : null;

  return {
    name,
    dir,
    exists: true,
    hasCompose,
    kind,
    domain: kind === 'remote' ? null : siteDomain,
    hostsEntry,
    httpPort: parsed.httpPort,
    dbPort: parsed.dbPort,
    odooImage: parsed.odooImage,
    dbImage: parsed.dbImage,
    platform: parsed.platform,
    // DevOdoo wrote windows/amd64, which stops the Linux images from starting.
    platformBroken: parsed.platform === 'windows/amd64',
    missingHttpInterface: !!confText && !/http_interface/.test(confText),
    webContainer: parsed.webContainer || name,
    dbContainer: parsed.dbContainer || `${name}_db`,
    masterPassword: odooConf.getMasterPassword(confText),
    // mtime moves on every repair/config edit, so prefer the real creation time
    // (Windows records it); fall back to mtime where it is not available.
    createdAt: new Date(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs).toISOString(),
    siteUrl: kind === 'remote' ? remoteUrl : parsed.httpPort ? `http://${siteDomain}:${parsed.httpPort}` : null,
    localUrl: kind === 'remote' ? remoteUrl : parsed.httpPort ? `http://localhost:${parsed.httpPort}` : null,
    remote:
      kind === 'remote'
        ? {
            ...remoteMeta,
            server: server
              ? {
                  id: server.id,
                  label: server.label,
                  host: server.host,
                  user: server.user,
                  port: server.port,
                  remoteDir: server.remoteDir,
                }
              : null,
            missingServer: !server,
            remoteDir: remoteFolder,
            path: `${remoteFolder}/${name}`,
            webPort: parsed.httpPort,
            dbPort: parsed.dbPort,
            tunnelPort,
          }
        : null,
    // The Odoo sign-in dooext created (or would create) for this project. Odoo
    // has no user until a database exists, which is why this is stored apart
    // from the PostgreSQL credentials below.
    odoo: projectMeta.odooFor(dir, { name, dbPassword }),
    dbCredentials: {
      // For a remote stack the database port is published on the server's
      // loopback, so "for psql/DBeaver" means "over SSH".
      host: kind === 'remote' && server ? server.host : siteDomain,
      port: parsed.dbPort,
      database: 'postgres',
      username: dbUser,
      password: dbPassword,
      dsn: `postgres://${encodeURIComponent(dbUser)}:${encodeURIComponent(dbPassword)}@${kind === 'remote' && server ? server.host : 'localhost'}:${parsed.dbPort}/postgres`,
    },
  };
}

function list() {
  const names = [...new Set([...listNames(), ...remoteRecords().map((record) => record.name)])];
  return names
    .map((name) => {
      try {
        return describe(name);
      } catch {
        return { name, exists: false, hasCompose: false };
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function get(name) {
  const project = describe(name);
  if (!project.hasCompose) throw new Error(`${name} has no docker-compose.yml`);
  return project;
}

/** Every server-hosted application the app knows about. */
function remoteList() {
  return remoteRecords().map((record) => describeRecord(record));
}

async function create({
  name,
  odooImage = 'odoo:latest',
  dbImage = 'postgres:latest',
  odooLogin,
  odooPassword,
  odooDatabase,
  countryCode,
  lang,
  demo = false,
  serverId = null,
  remoteDir = null,
} = {}) {
  const check = names.validate(name);
  if (!check.ok) throw new Error(check.error);
  const clean = check.name;

  const dir = dirFor(clean);
  // A server-hosted project has no folder here, so its record is what makes the
  // name taken.
  if (fs.existsSync(dir) || remoteRecord(clean)) throw new Error(`A project named "${clean}" already exists.`);

  const server = serverId ? servers.get(serverId) : null;
  if (serverId && !server) throw new Error('That server is not configured any more (Settings → Servers).');

  const ranges = settings.read();
  const others = list();
  const notes = [];
  let httpPort = null;
  let dbPort = null;
  let tunnelPort = null;

  if (server) {
    // Ports have to be free *on the server*, and its docker proxy is invisible
    // to ss, so both sources are consulted. Ports already claimed by this
    // server's other projects are reserved even while they are stopped.
    const onServer = others.filter((project) => project.kind === 'remote' && project.remote && project.remote.serverId === server.id);
    const usage = await docker.portUsageOn(server);
    if (!usage.ok) throw new Error(`Cannot check which ports ${server.label} already uses: ${usage.error}`);

    const claimed = [
      ...new Set([
        ...[...onServer.map((project) => project.httpPort), ...onServer.map((project) => project.dbPort)].filter(Boolean),
        ...usage.claimed,
      ]),
    ];
    httpPort = pickFreePort({ claimed, start: ranges.httpPortRange[0], end: ranges.httpPortRange[1] });
    dbPort = pickFreePort({ claimed, start: ranges.dbPortRange[0], end: ranges.dbPortRange[1] });
    if (!httpPort || !dbPort) throw new Error(`No free port available on ${server.label} in the configured ranges.`);

    const tunnelClaims = onServer.map((project) => project.remote && project.remote.tunnelPort).filter(Boolean);
    tunnelPort = await pickFreePortAsync({ claimed: tunnelClaims, start: TUNNEL_RANGE[0], end: TUNNEL_RANGE[1] });
    if (!tunnelPort) throw new Error(`No free local port for the SSH tunnel (${TUNNEL_RANGE[0]}-${TUNNEL_RANGE[1]}).`);
  } else {
    const fileClaims = others
      .map((project) => [project.httpPort, project.dbPort])
      .flat()
      .filter(Boolean);
    // Ports held by running containers from other folders (or another app) are
    // invisible to a local bind probe on Windows, so ask Docker as well.
    const claimed = [...new Set([...fileClaims, ...(await docker.publishedPorts())])];

    httpPort = await pickFreePortAsync({ claimed, start: ranges.httpPortRange[0], end: ranges.httpPortRange[1] });
    dbPort = await pickFreePortAsync({ claimed, start: ranges.dbPortRange[0], end: ranges.dbPortRange[1] });
    if (!httpPort || !dbPort) throw new Error('No free port available in the configured ranges.');
  }

  const masterPassword = odooConf.randomPassword();

  if (server) {
    // Generate the whole stack straight onto the server and keep only a record
    // here: with no local folder there is nothing to upload and nothing that can
    // drift away from what is actually running.
    const remoteFolder = remoteDirOf(remoteDir || server.remoteDir);
    const remotePath = `${remoteFolder}/${clean}`;
    const odoo = {
      database: odooDatabase || clean,
      login: odooLogin || projectMeta.DEFAULT_LOGIN,
      password: odooPassword || 'admin',
      countryCode: countryCode || projectMeta.DEFAULT_COUNTRY,
      lang: lang || projectMeta.DEFAULT_LANG,
      demo: !!demo,
    };
    const written = await writeFilesOnServer(server, remotePath, {
      'docker-compose.yml': composeLib.generate({
        name: clean,
        httpPort,
        dbPort,
        odooImage,
        dbImage,
        // Remote stacks bind Odoo to the server's loopback: this PC reaches it
        // through an SSH tunnel, never over the network.
        bindHost: '127.0.0.1',
      }),
      'config/odoo.conf': odooConf.generate({ masterPassword }),
      'dooext.json': `${JSON.stringify(
        { version: 1, odoo, remote: { serverId: server.id, remoteDir: remoteFolder, webPort: httpPort, dbPort, tunnelPort } },
        null,
        2,
      )}\n`,
    });
    if (!written.ok) throw new Error(`The stack could not be written on ${server.label}: ${written.error}`);

    putRemoteRecord({
      name: clean,
      serverId: server.id,
      remoteDir: remoteFolder,
      webPort: httpPort,
      dbPort,
      tunnelPort,
      odooImage,
      dbImage,
      masterPassword,
      dbUser: 'admin',
      dbPassword: 'admin',
      createdAt: new Date().toISOString(),
      odoo,
    });

    notes.push(`The stack was written to ${server.user}@${server.host}:${remotePath}.`);
    notes.push('Odoo stays on the server’s loopback; dooext opens an SSH tunnel when it needs to talk to it.');
    return { project: describe(clean), notes };
  }

  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'addons'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'odoo'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'volumes'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'docker-compose.yml'),
    composeLib.generate({
      name: clean,
      httpPort,
      dbPort,
      odooImage,
      dbImage,
      // Remote stacks bind Odoo to the server's loopback: the Windows app
      // reaches it through an SSH tunnel, never over the network.
      bindHost: server ? '127.0.0.1' : null,
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'config', 'odoo.conf'), odooConf.generate({ masterPassword }), 'utf8');

  // Credentials for the Odoo database dooext is about to create, so the UI can
  // show what to type on the site instead of only PostgreSQL's user.
  projectMeta.write(dir, {
    version: 1,
    odoo: {
      database: odooDatabase || clean,
      login: odooLogin || projectMeta.DEFAULT_LOGIN,
      password: odooPassword || 'admin',
      countryCode: countryCode || projectMeta.DEFAULT_COUNTRY,
      lang: lang || projectMeta.DEFAULT_LANG,
      demo: !!demo,
    },
  });

  const siteDomain = names.domain(clean);
  try {
    const result = hosts.add(siteDomain);
    notes.push(result.already ? `${siteDomain} was already in the hosts file.` : `Added 127.0.0.1 ${siteDomain} to the hosts file.`);
  } catch (error) {
    if (error.code === 'HOSTS_PERMISSION') {
      notes.push(`${siteDomain} is not in the hosts file yet (needs administrator rights). Use "Add hosts entry" or open ${`http://localhost:${httpPort}`}.`);
    } else {
      notes.push(`Could not edit the hosts file: ${error.message}`);
    }
  }

  return { project: describe(clean), notes };
}

/** Remember the credentials used for an Odoo database (Database tab, imports). */
function saveOdoo(name, patch) {
  const project = get(name);
  if (!project.dir) {
    // No folder to write dooext.json into — the record is the only place.
    const record = remoteRecord(name) || { name };
    putRemoteRecord({ ...record, name, odoo: { ...(record.odoo || {}), ...pruneOdoo(patch) } });
    return describe(name);
  }
  projectMeta.update(project.dir, patch, { name: project.name, dbPassword: project.dbCredentials.password });
  return describe(name);
}

/** What provisioning created (database, sign-in), for either kind of project. */
function updateOdoo(project, patch) {
  return saveOdoo(project.name, patch);
}

/** Remove a project: tear the stack down first, then delete its folder. */
async function remove(name, { keepFiles = false } = {}) {
  const project = get(name);
  let compose = null;
  try {
    compose = await docker.down(project, { volumes: true });
  } catch (error) {
    compose = { code: -1, stderr: String(error.message || error) };
  }

  // A server-hosted application has no local folder: deleting it means the
  // stack and, unless asked to keep them, the files on the server.
  if (!project.dir) {
    const server = project.remote && project.remote.serverId ? servers.get(project.remote.serverId) : null;
    let gone = { ok: true };
    if (!keepFiles && server) {
      const result = await ssh.run(server, `rm -rf -- ${ssh.shellQuote(project.remote.path)}`, { timeoutMs: 120000 });
      gone = result.code === 0 ? { ok: true } : { ok: false, error: ssh.describeFailure(result) };
    }
    dropRemoteRecord(name);
    return {
      ok: true,
      compose,
      deleted: !keepFiles && gone.ok,
      hostsRemoved: true,
      warnings: [
        compose && compose.code !== 0 ? `docker compose down: ${(compose.stderr || '').trim().split('\n').slice(-1)[0]}` : null,
        gone.ok ? null : `the folder on the server could not be deleted (${gone.error})`,
      ].filter(Boolean),
    };
  }

  const removal = keepFiles ? { ok: true } : await fsx.removeFolder(project.dir);
  const hostsRemoved = project.domain ? hosts.remove(project.domain) : { ok: true, removed: 0, foreign: 0 };
  return {
    ok: true,
    compose,
    deleted: !keepFiles && removal.ok,
    hostsRemoved: hostsRemoved.ok,
    warnings: [
      compose && compose.code !== 0 ? `docker compose down: ${(compose.stderr || '').trim().split('\n').slice(-1)[0]}` : null,
      removal.ok ? null : `the folder could not be deleted (${removal.error}); close any editor or terminal using it and remove it by hand`,
      hostsRemoved.ok ? null : `hosts file: ${hostsRemoved.error}`,
      hostsRemoved.ok && hostsRemoved.foreign > 0 && !hostsRemoved.removed
        ? `the hosts entry for ${project.domain} was left alone (it carries no "${hosts.MARKER}" marker) — remove it by hand if it is no longer wanted`
        : null,
      project.kind === 'remote' ? `the folder ${project.remote.path} was left on ${project.remote.server ? project.remote.server.label : 'the server'}; remove it there if it is no longer wanted` : null,
    ].filter(Boolean),
  };
}

/** Repair a project created by the old app (windows/amd64 platform, no bind). */
function repair(name) {
  const project = get(name);
  // Its docker-compose.yml is on the server, where the Files tab can edit it.
  if (!project.dir) {
    return { ok: false, error: 'This application lives on its server — edit its files in the Files tab.' };
  }
  const changes = [];
  const composePath = path.join(project.dir, 'docker-compose.yml');
  const originalCompose = fs.readFileSync(composePath, 'utf8');
  let composeText = originalCompose;
  if (project.platformBroken) {
    const next = composeText.replace(/^(\s*)platform:\s*windows\/amd64\s*$/m, '$1platform: linux/amd64');
    if (next !== composeText) {
      composeText = next;
      changes.push('platform: windows/amd64 -> linux/amd64');
    }
  }
  if (!/^\s*platform:/m.test(composeText)) {
    // Only report a change when the insertion point actually existed.
    const next = composeText.replace(/^(services:\s*\n\s*web:\s*\n)/m, '$1    platform: linux/amd64\n');
    if (next !== composeText) {
      composeText = next;
      changes.push('added platform: linux/amd64');
    }
  }
  if (composeText !== originalCompose) fs.writeFileSync(composePath, composeText, 'utf8');

  const confPath = path.join(project.dir, 'config', 'odoo.conf');
  if (fs.existsSync(confPath)) {
    const confText = fs.readFileSync(confPath, 'utf8');
    if (!/^\s*http_interface\s*=/m.test(confText)) {
      const next = /\[options\]\r?\n/.test(confText)
        ? confText.replace(/(\[options\]\r?\n)/, '$1http_interface=0.0.0.0\r\n')
        : `[options]\r\nhttp_interface=0.0.0.0\r\n${confText}`;
      fs.writeFileSync(confPath, next, 'utf8');
      changes.push('added http_interface=0.0.0.0');
    }
  }

  const domain = project.domain;
  if (domain && !hosts.has(domain)) {
    try {
      hosts.add(domain);
      changes.push(`added ${domain} to the hosts file`);
    } catch (error) {
      changes.push(`hosts entry: ${error.message}`);
    }
  }

  return { ok: true, changes, project: describe(name) };
}

/** Export to a .zip using Windows' own Compress-Archive (no extra dependency). */
async function exportZip(name, destination) {
  const project = get(name);
  const dest = destination || path.join(require('os').homedir(), 'Downloads', `${name}-export.zip`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const script = `Compress-Archive -Path '${path.join(project.dir, '*').replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`;
  const result = await new Promise((resolve) => {
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (error) => resolve({ code: -1, stderr: error.message }));
    child.on('close', (code) => resolve({ code, stderr }));
  });
  return { ok: result.code === 0 && fs.existsSync(dest), path: dest, error: result.code === 0 ? null : result.stderr.trim(), format: 'zip' };
}

/**
 * Export a project. A local project keeps the zip; a remote one is whatever is
 * in its folder *on the server*, streamed back as a tar.gz (compressing the
 * remote filestore locally would mean downloading it twice).
 */
async function exportArchive(name, destination) {
  const project = get(name);
  if (project.kind !== 'remote') return exportZip(name, destination);

  const server = servers.get(project.remote.serverId);
  const dest = destination || path.join(require('os').homedir(), 'Downloads', `${name}-export.tar.gz`);
  if (!server) return { ok: false, error: 'Its server is no longer configured.', path: dest, format: 'tar.gz' };

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const command = `cd ${ssh.shellQuote(project.remote.remoteDir)} && tar czf - ${ssh.shellQuote(project.name)}`;
  const args = [...ssh.connectionArgs(server), ssh.destination(server), command];

  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    const child = spawn('ssh', args, { windowsHide: true });
    const out = fs.createWriteStream(dest);
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.stdout.pipe(out);
    child.on('error', (error) => finish({ ok: false, error: `ssh failed: ${error.message}`, path: dest, format: 'tar.gz' }));
    out.on('error', (error) => finish({ ok: false, error: error.message, path: dest, format: 'tar.gz' }));
    child.on('close', (code) => {
      out.end();
      if (code !== 0) {
        try {
          fs.unlinkSync(dest);
        } catch {
          /* nothing to clean up */
        }
        finish({ ok: false, error: ssh.describeFailure({ stderr }), path: dest, format: 'tar.gz' });
        return;
      }
      finish({ ok: true, path: dest, error: null, format: 'tar.gz' });
    });
  });
}

module.exports = {
  TUNNEL_RANGE,
  root,
  list,
  listNames,
  get,
  describe,
  create,
  remove,
  repair,
  remoteList,
  updateOdoo,
  saveOdoo,
  exportZip,
  exportArchive,
  ODOO_IMAGES,
  DB_IMAGES,
};
