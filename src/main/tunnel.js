'use strict';

const { spawn } = require('child_process');

const ssh = require('./ssh');
const servers = require('./servers');
const { probeFree, waitForPort } = require('./lib/ports');

/**
 * One SSH port forward per remote project:
 *
 *   ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort> user@server
 *
 * The server publishes Odoo on its own loopback only, so nothing has to be open
 * on the internet and odoo-http.js keeps talking to 127.0.0.1 — just a different
 * port than a local project would use.
 */

const RANGE = [18069, 18169];

const tunnels = new Map();

function alive(entry) {
  return !!entry && entry.child.exitCode === null && entry.child.signalCode === null;
}

function status(name) {
  const entry = tunnels.get(name);
  if (!entry) return { up: false, localPort: null, remotePort: null, error: null, serverLabel: null };
  const up = alive(entry) && entry.ready;
  return {
    up,
    localPort: entry.localPort,
    remotePort: entry.remotePort,
    error: up ? null : entry.error || null,
    serverLabel: entry.server ? entry.server.label : null,
  };
}

function close(name) {
  const entry = tunnels.get(name);
  if (!entry) return { ok: true, closed: false };
  tunnels.delete(name);
  try {
    entry.child.kill();
  } catch {
    /* already gone */
  }
  return { ok: true, closed: true };
}

function closeAll() {
  [...tunnels.keys()].forEach((name) => close(name));
}

async function choosePort(preferred) {
  const inUse = new Set([...tunnels.values()].filter(alive).map((entry) => entry.localPort));
  const usable = async (port) => (port && !inUse.has(port) && (await probeFree(port)) ? port : null);

  if (preferred) {
    // eslint-disable-next-line no-await-in-loop
    const picked = await usable(Number(preferred));
    if (picked) return picked;
  }
  for (let port = RANGE[0]; port <= RANGE[1]; port += 1) {
    // eslint-disable-next-line no-await-in-loop
    const picked = await usable(port);
    if (picked) return picked;
  }
  return null;
}

/**
 * Open (or reuse) the tunnel for a remote project. Resolves once the local port
 * actually accepts connections, so callers can probe Odoo immediately.
 */
async function open(project) {
  const remote = project && project.remote;
  if (!remote || !remote.serverId) return { ok: false, error: 'This application does not run on a server.' };

  const server = servers.get(remote.serverId);
  if (!server) return { ok: false, error: 'Its server is no longer configured. Add it again under Settings → Servers.' };

  const remotePort = Number(remote.webPort) || Number(project.httpPort);
  if (!remotePort) return { ok: false, error: 'This application has no published web port on the server.' };

  const existing = tunnels.get(project.name);
  if (existing && alive(existing) && existing.ready) {
    return { ok: true, localPort: existing.localPort, remotePort: existing.remotePort, server, reused: true };
  }
  if (existing) close(project.name);

  const localPort = await choosePort(remote.tunnelPort);
  if (!localPort) return { ok: false, error: `No free local port for the tunnel (${RANGE[0]}-${RANGE[1]}).` };

  const args = ssh.connectionArgs(server, [
    '-N',
    // Fail loudly instead of running without the forward.
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ServerAliveCountMax=3',
    '-L',
    `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    ssh.destination(server),
  ]);

  let child;
  try {
    child = spawn('ssh', args, { windowsHide: true });
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }

  const entry = { child, localPort, remotePort, server, ready: false, error: null, stderr: '' };
  tunnels.set(project.name, entry);

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.stderr.on('data', (d) => {
      entry.stderr += d.toString();
    });
    child.on('error', (error) => {
      entry.error = String((error && error.message) || error);
      finish();
    });
    child.on('close', () => {
      entry.ready = false;
      finish();
    });
    // 10 s is enough for a forward on a host that just answered ssh.
    waitForPort(localPort, { attempts: 40, delayMs: 250 }).then((ok) => {
      if (ok) entry.ready = true;
      else entry.error = ssh.describeFailure({ stderr: entry.stderr });
      finish();
    });
  });

  if (!entry.ready || !alive(entry)) {
    entry.ready = false;
    const error = entry.error || ssh.describeFailure({ stderr: entry.stderr }) || 'The SSH tunnel did not come up.';
    close(project.name);
    return { ok: false, error };
  }

  return { ok: true, localPort, remotePort, server, reused: false };
}

module.exports = { RANGE, open, close, closeAll, status, alive };
