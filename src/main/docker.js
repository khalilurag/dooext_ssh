'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const { parsePublishedPorts, parseSsListeners } = require('./lib/ports');
const ssh = require('./ssh');
const servers = require('./servers');

/**
 * Thin wrapper around the docker CLI. Everything is async and never throws for
 * an expected failure (docker not installed, container missing): callers get a
 * result object they can show to the user.
 *
 * A project whose stack lives on a server is driven through ssh with the very
 * same subcommands, so every action in the UI works the same way for both.
 */

let composeCommand = null; // ['docker','compose'] or ['docker-compose']

/* ---------------- remote helpers ---------------- */

function isRemote(project) {
  return !!(project && project.remote && project.remote.serverId);
}

function serverFor(project) {
  return isRemote(project) ? servers.get(project.remote.serverId) : null;
}

function remoteBase(project) {
  const dir = String((project.remote && project.remote.remoteDir) || servers.DEFAULT_REMOTE_DIR);
  return dir.replace(/\\/g, '/').replace(/\/+$/, '') || servers.DEFAULT_REMOTE_DIR;
}

function remoteProjectDir(project) {
  return `${remoteBase(project)}/${project.name}`;
}

function remoteComposeFile(project) {
  return `${remoteProjectDir(project)}/docker-compose.yml`;
}

function remoteComposeCommand(project, args) {
  return ['docker', 'compose', '-f', ssh.shellQuote(remoteComposeFile(project)), ...args.map((arg) => ssh.shellQuote(arg))].join(' ');
}

/* ---------------- local CLI ---------------- */

function run(command, args, { cwd, timeoutMs = 180000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { cwd, windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error.message || error), command, args });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      resolve({ code: -1, stdout, stderr: `${stderr}\n[timed out after ${timeoutMs}ms]`, timedOut: true, command, args });
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}`, command, args });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code == null ? -1 : code, stdout, stderr, command, args });
    });
  });
}

async function detectCompose() {
  if (composeCommand) return composeCommand;
  const plugin = await run('docker', ['compose', 'version'], { timeoutMs: 30000 });
  const pluginText = `${plugin.stdout}${plugin.stderr}`;
  if (plugin.code === 0 && /Docker Compose version/i.test(pluginText)) {
    composeCommand = ['docker', 'compose'];
    return composeCommand;
  }
  const legacy = await run('docker-compose', ['version'], { timeoutMs: 30000 });
  const legacyText = `${legacy.stdout}${legacy.stderr}`;
  if (legacy.code === 0 && /docker-compose version/i.test(legacyText)) {
    composeCommand = ['docker-compose'];
    return composeCommand;
  }
  return null;
}

async function info() {
  const [version, compose] = await Promise.all([run('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 30000 }), detectCompose()]);
  const text = `${version.stdout}${version.stderr}`.trim();
  return {
    ok: version.code === 0 && !!text,
    serverVersion: version.code === 0 ? text : null,
    compose: compose ? compose.join(' ') : null,
    error: version.code === 0 ? null : text || 'Docker CLI not found',
  };
}

function composeArgs(project, args) {
  return [...(composeCommand || ['docker', 'compose']).slice(1), '-f', path.join(project.dir, 'docker-compose.yml'), ...args];
}

function composeBase(project) {
  const base = (composeCommand || ['docker', 'compose'])[0];
  return { base, args: composeArgs(project, []) };
}

async function compose(project, args, options = {}) {
  const server = serverFor(project);
  if (server) {
    const command = `cd ${ssh.shellQuote(remoteProjectDir(project))} && ${remoteComposeCommand(project, args)}`;
    const result = await ssh.run(server, command, { timeoutMs: options.timeoutMs || 180000 });
    return { ...result, command: 'ssh', remote: true, args: [command] };
  }
  await detectCompose();
  const { base, args: prefix } = composeBase(project);
  return run(base, [...prefix, ...args], { cwd: project.dir, ...options });
}

async function up(project) {
  return compose(project, ['up', '-d'], { timeoutMs: 300000 });
}

async function stop(project) {
  return compose(project, ['stop'], { timeoutMs: 180000 });
}

async function down(project, { volumes = false } = {}) {
  return compose(project, volumes ? ['down', '-v'] : ['down'], { timeoutMs: 180000 });
}

async function restart(project) {
  const result = await compose(project, ['restart'], { timeoutMs: 240000 });
  if (result.code === 0) return result;
  // Fall back to up -d (works when the stack was never created).
  return up(project);
}

/**
 * Host ports published by *any* running container. A local bind probe cannot
 * see Docker's port proxy on Windows, so two running stacks can otherwise be
 * handed the same port and the second `up` fails with "port is already
 * allocated".
 */
async function publishedPorts() {
  const result = await run('docker', ['ps', '--format', '{{.Ports}}'], { timeoutMs: 30000 });
  if (result.code !== 0) return [];
  return parsePublishedPorts(result.stdout);
}

/**
 * The same question for a server: everything it already listens on, plus the
 * ports its containers publish (docker's proxy is invisible to ss as well).
 */
async function portUsageOn(server) {
  if (!server) return { ok: false, claimed: [], error: 'No server to inspect.' };
  const [listeners, published] = await Promise.all([
    ssh.run(server, 'ss -ltn', { timeoutMs: 30000 }),
    ssh.run(server, "docker ps --format '{{.Ports}}'", { timeoutMs: 30000 }),
  ]);
  if (listeners.code !== 0) {
    return { ok: false, claimed: [], error: ssh.describeFailure(listeners) };
  }
  return {
    ok: true,
    claimed: [...new Set([...parseSsListeners(listeners.stdout), ...parsePublishedPorts(published.stdout)])],
  };
}

/** Names of running containers; null when docker is unavailable (unknown, not empty). */
async function runningContainers() {
  const result = await run('docker', ['ps', '--format', '{{.Names}}'], { timeoutMs: 30000 });
  if (result.code !== 0) return null;
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function containerState(containerName, server = null) {
  const result = server
    ? await ssh.run(server, `docker inspect --format '{{.State.Status}}' ${ssh.shellQuote(containerName)}`, { timeoutMs: 30000 })
    : await run('docker', ['inspect', '--format', '{{.State.Status}}', containerName], { timeoutMs: 30000 });
  if (result.code !== 0) return 'missing';
  const status = result.stdout.trim();
  return status || 'unknown';
}

async function status(project) {
  const server = serverFor(project);
  if (server) {
    // One ssh round trip for both containers: the UI polls this every tick, and
    // a connection per container would double the chatter and the latency.
    const result = await ssh.run(
      server,
      `docker inspect --format '{{.Name}}={{.State.Status}}' ${ssh.shellQuote(project.webContainer)} ${ssh.shellQuote(project.dbContainer)}`,
      { timeoutMs: 20000 },
    );
    const found = {};
    String(result.stdout || '')
      .split(/\r?\n/)
      .forEach((line) => {
        const match = /^\/(.+?)=(\w+)$/.exec(line.trim());
        if (match) found[match[1]] = match[2];
      });
    const web = found[project.webContainer] || 'missing';
    const db = found[project.dbContainer] || 'missing';
    return { web, db, running: web === 'running' };
  }
  const [web, db] = await Promise.all([containerState(project.webContainer), containerState(project.dbContainer)]);
  return { web, db, running: web === 'running' };
}

async function logs(containerName, { tail = 300, project = null } = {}) {
  const server = project ? serverFor(project) : null;
  const count = Number(tail) > 0 ? Math.floor(Number(tail)) : 300;
  const result = server
    ? await ssh.run(server, `docker logs --tail ${count} ${ssh.shellQuote(containerName)}`, { timeoutMs: 60000 })
    : await run('docker', ['logs', '--tail', String(count), containerName], { timeoutMs: 30000 });
  return {
    ok: result.code === 0,
    text: `${result.stdout}${result.stderr}` || (result.code === 0 ? '' : `No logs (${result.stderr.trim() || 'container not found'})`),
  };
}

async function exec(containerName, args, { timeoutMs = 600000, project = null } = {}) {
  const server = project ? serverFor(project) : null;
  if (server) {
    return ssh.run(server, `docker exec ${ssh.shellQuote(containerName)} ${args.map((arg) => ssh.shellQuote(arg)).join(' ')}`, { timeoutMs });
  }
  return run('docker', ['exec', containerName, ...args], { timeoutMs });
}

/**
 * Copy the local project folder (the source of truth the user edits) to the
 * server. Run before starting a remote stack and from the "copy files" button.
 */
async function sync(project) {
  const server = serverFor(project);
  if (!server) return { ok: true, skipped: true };
  // A server-hosted application has no local folder to copy: its files are
  // written on the server and edited there.
  if (!project.dir) return { ok: true, skipped: true, server };

  const base = remoteBase(project);
  const made = await ssh.run(server, `mkdir -p ${ssh.shellQuote(base)}`, { timeoutMs: 30000 });
  if (made.code !== 0) return { ok: false, error: ssh.describeFailure(made) };

  const copied = await ssh.upload(server, project.dir, base, { recursive: true, timeoutMs: 900000 });
  if (copied.code !== 0) return { ok: false, error: ssh.describeFailure(copied) };

  return { ok: true, host: server.host, path: `${base}/${project.name}`, server: server.label };
}

/** Push just the files dooext rewrote (repair), without the filestore. */
async function syncFiles(project, relativePaths = []) {
  const server = serverFor(project);
  if (!server) return { ok: true, skipped: true };
  if (!project.dir) return { ok: true, skipped: true, server };

  const target = remoteProjectDir(project);
  const made = await ssh.run(server, `mkdir -p ${ssh.shellQuote(`${target}/config`)}`, { timeoutMs: 30000 });
  if (made.code !== 0) return { ok: false, error: ssh.describeFailure(made) };

  for (const relative of relativePaths) {
    const local = path.join(project.dir, relative);
    if (!fs.existsSync(local)) continue;
    const remote = `${target}/${relative.split(path.sep).join('/')}`;
    // eslint-disable-next-line no-await-in-loop
    const result = await ssh.upload(server, local, remote, { timeoutMs: 120000 });
    if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };
  }
  return { ok: true, host: server.host, path: target };
}

module.exports = {
  isRemote,
  serverFor,
  remoteBase,
  remoteProjectDir,
  remoteComposeFile,
  run,
  detectCompose,
  info,
  compose,
  up,
  stop,
  down,
  restart,
  status,
  containerState,
  publishedPorts,
  portUsageOn,
  runningContainers,
  logs,
  exec,
  sync,
  syncFiles,
};
