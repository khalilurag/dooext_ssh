'use strict';

const fs = require('fs/promises');
const path = require('path');

const exec = require('./exec');
const { validProjectName, resolveWithin } = require('./lib/paths');

/**
 * The Odoo test stacks on this server are ordinary docker compose folders. This
 * module finds them, reports their containers, and starts/stops/restarts and
 * tails their logs. Every docker call uses an argument array — no composing of
 * shell strings from folder names.
 */

const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yaml', 'compose.yml'];
const TAIL_MAX = 2000;

async function findComposeFile(dir) {
  for (const name of COMPOSE_FILES) {
    try {
      const stat = await fs.stat(path.join(dir, name));
      if (stat.isFile()) return path.join(dir, name);
    } catch {
      /* try the next name */
    }
  }
  return null;
}

async function readMeta(dir) {
  for (const name of ['dooext.json', '.dooext.json']) {
    try {
      const raw = await fs.readFile(path.join(dir, name), 'utf8');
      const meta = JSON.parse(raw);
      return {
        login: meta.login || meta.odooLogin || null,
        database: meta.database || meta.db || null,
        webPort: Number(meta.webPort || meta.port) || null,
      };
    } catch {
      /* not a dooext project, or not readable */
    }
  }
  return null;
}

async function scan(root) {
  let dirents;
  try {
    dirents = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { root, projects: [], missingRoot: true };
    throw error;
  }

  const projects = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
    const dir = path.join(root, dirent.name);
    const composeFile = await findComposeFile(dir);
    if (!composeFile) continue;
    const meta = await readMeta(dir);
    let mtime = null;
    try {
      mtime = (await fs.stat(composeFile)).mtime.toISOString();
    } catch {
      /* ignore */
    }
    projects.push({ name: dirent.name, dir, composeFile: path.basename(composeFile), meta, mtime });
  }
  projects.sort((a, b) => a.name.localeCompare(b.name));
  return { root, projects, missingRoot: false };
}

async function findProject(root, name) {
  const check = validProjectName(name);
  if (!check.ok) throw new Error(check.error);
  const dir = resolveWithin(root, path.join(root, name));
  const composeFile = await findComposeFile(dir);
  if (!composeFile) throw new Error('That folder does not contain a docker compose file.');
  return { name, dir, composeFile };
}

function parseContainers(stdout) {
  const containers = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const row = JSON.parse(text);
      containers.push({
        service: row.Service || row.service || '',
        name: row.Name || row.name || '',
        state: row.State || row.state || '',
        status: row.Status || row.status || '',
        ports: row.Publishers || row.Ports || '',
      });
    } catch {
      /* docker sometimes prints a bare line; the table view hides it */
    }
  }
  return containers;
}

async function status(project) {
  const result = await exec.runFile('docker', ['compose', 'ps', '--all', '--format', 'json'], {
    cwd: project.dir,
    timeoutMs: 30000,
  });
  if (result.code !== 0) {
    return { ok: false, error: exec.describe(result) || 'docker compose ps failed.', containers: [] };
  }
  const containers = parseContainers(result.stdout);
  const running = containers.filter((item) => /running|up/i.test(item.state)).length;
  return { ok: true, containers, running, total: containers.length };
}

async function dockerInfo() {
  const [version, compose, ps, disk] = await Promise.all([
    exec.runFile('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 20000 }),
    exec.runFile('docker', ['compose', 'version'], { timeoutMs: 20000 }),
    exec.runFile('docker', ['ps', '-a', '--format', '{{json .}}'], { timeoutMs: 30000 }),
    exec.runFile('docker', ['system', 'df'], { timeoutMs: 30000 }),
  ]);

  return {
    installed: version.code === 0,
    version: version.code === 0 ? version.stdout.trim() : null,
    compose: compose.code === 0 ? (compose.stdout.trim().split('\n')[0] || null) : null,
    error: version.code === 0 ? null : exec.describe(version),
    containers: ps.code === 0
      ? String(ps.stdout)
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            try {
              const row = JSON.parse(line);
              return {
                id: row.ID,
                name: row.Names,
                image: row.Image,
                state: row.State,
                status: row.Status,
                ports: row.Ports,
              };
            } catch {
              return null;
            }
          })
          .filter(Boolean)
      : [],
    disk: disk.code === 0 ? disk.stdout.trim() : null,
  };
}

const ACTIONS = {
  up: ['up', '-d', '--no-build'],
  start: ['start'],
  stop: ['stop'],
  restart: ['restart'],
};

async function act(root, name, action) {
  if (!Object.prototype.hasOwnProperty.call(ACTIONS, action)) throw new Error('Unknown action.');
  const project = await findProject(root, name);
  const result = await exec.runFile('docker', ['compose', ...ACTIONS[action]], {
    cwd: project.dir,
    timeoutMs: 240000,
  });
  return {
    ok: result.code === 0,
    action,
    project: project.name,
    output: `${result.stdout || ''}${result.stderr ? `\n${result.stderr}` : ''}`.trim(),
    error: result.code === 0 ? null : exec.describe(result) || 'The compose command failed.',
  };
}

async function logs(root, name, tail = 200) {
  const project = await findProject(root, name);
  const lines = Math.min(Math.max(Number(tail) || 200, 1), TAIL_MAX);
  const result = await exec.runFile(
    'docker',
    ['compose', 'logs', '--no-color', '--tail', String(lines)],
    { cwd: project.dir, timeoutMs: 30000 },
  );
  if (result.code !== 0) return { ok: false, error: exec.describe(result) || 'docker compose logs failed.', text: '' };
  return { ok: true, project: project.name, tail: lines, text: `${result.stdout}${result.stderr}`.trim() };
}

let cachedDocker = null;
let cachedAt = 0;

/** Cached for a few seconds so an overview refresh does not spawn docker 4x. */
async function cachedInfo(maxAgeMs = 5000) {
  if (cachedDocker && Date.now() - cachedAt < maxAgeMs) return cachedDocker;
  cachedDocker = await dockerInfo();
  cachedAt = Date.now();
  return cachedDocker;
}

module.exports = { COMPOSE_FILES, scan, findProject, status, dockerInfo, cachedInfo, act, logs, parseContainers };
