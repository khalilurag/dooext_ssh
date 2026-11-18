'use strict';

const net = require('net');

const INTERNAL_HTTP = 8069; // odoo web port inside the container
const INTERNAL_DB = 5432; // postgres port inside the container

/**
 * Pull the host-side port out of a compose file for one container port.
 * Handles both `'9000:8069'` (local) and `'127.0.0.1:9000:8069'` (remote stacks
 * that publish on the server's loopback only).
 */
function hostPortFor(composeText, containerPort) {
  const re = new RegExp(`(?:^|[\\s'"-]|:)(\\d{2,5}):${containerPort}(?:['"\\s]|$)`, 'm');
  const m = re.exec(String(composeText || ''));
  return m ? Number(m[1]) : null;
}

function readHostPorts(composeText) {
  return {
    http: hostPortFor(composeText, INTERNAL_HTTP),
    db: hostPortFor(composeText, INTERNAL_DB),
  };
}

/** First port in [start, end] that is neither claimed nor in use locally. */
/**
 * Host ports published by running containers, parsed from
 * `docker ps --format '{{.Ports}}'` output such as
 * `0.0.0.0:9000->8069/tcp, [::]:9000->8069/tcp`.
 */
function parsePublishedPorts(text) {
  const found = new Set();
  const matches = String(text || '').matchAll(/(?:^|[,\s])(?:[\d.]+|\[::\]|:::)?:(\d{2,5})->/g);
  for (const match of matches) found.add(Number(match[1]));
  return [...found];
}

function pickFreePort({ claimed = [], start, end, isFree }) {
  for (let port = start; port <= end; port += 1) {
    if (!claimed.includes(port) && (isFree ? isFree(port) : true)) return port;
  }
  return null;
}

function probeFree(port, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen({ port, host, exclusive: true });
  });
}

async function pickFreePortAsync({ claimed, start, end }) {
  for (let port = start; port <= end; port += 1) {
    if (claimed.includes(port)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await probeFree(port)) return port;
  }
  return null;
}

/**
 * Ports a Linux server is already listening on, from `ss -ltn`:
 *
 *   State  Recv-Q Send-Q Local Address:Port  Peer Address:Port
 *   LISTEN 0      4096   0.0.0.0:9000        0.0.0.0:*
 *   LISTEN 0      4096   127.0.0.1:631       0.0.0.0:*
 *
 * A local bind probe cannot see the server's ports, so this is how remote port
 * picking avoids a collision.
 */
function parseSsListeners(text) {
  const found = new Set();
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 4 || columns[0] !== 'LISTEN') return;
      const match = /:(\d{1,5})$/.exec(columns[3]);
      if (match) found.add(Number(match[1]));
    });
  return [...found];
}

/** Does something accept connections on this port right now? */
function canConnect(port, { host = '127.0.0.1', timeoutMs = 1000 } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect({ port: Number(port), host });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/** Bounded wait for a listener (an SSH tunnel's local end). */
async function waitForPort(port, { attempts = 20, delayMs = 250, host = '127.0.0.1' } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (await canConnect(port, { host })) return true;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

module.exports = {
  INTERNAL_HTTP,
  INTERNAL_DB,
  hostPortFor,
  readHostPorts,
  parsePublishedPorts,
  parseSsListeners,
  pickFreePort,
  pickFreePortAsync,
  probeFree,
  canConnect,
  waitForPort,
};
