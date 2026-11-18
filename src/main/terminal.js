'use strict';

const crypto = require('crypto');
const fs = require('fs');

const { Client } = require('ssh2');

const servers = require('./servers');

/**
 * Interactive SSH terminal. `ssh.exe` is no good here: it allocates a PTY from
 * whatever console it inherits, and this app spawns it without one, so sizing
 * the terminal would be guesswork. ssh2 opens a real channel and exposes
 * `setWindow`, which is exactly what xterm.js needs, and the app already depends
 * on it.
 *
 * One session per open terminal tab. Every session is closed when the tab goes
 * away, when the renderer asks, or on app quit, so no ssh client is left behind.
 */

const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 300;

const sessions = new Map();

function clampSize(cols, rows) {
  const width = Math.round(Number(cols) || 0);
  const height = Math.round(Number(rows) || 0);
  return {
    cols: Math.min(MAX_COLS, Math.max(MIN_COLS, width || 100)),
    rows: Math.min(MAX_ROWS, Math.max(MIN_ROWS, height || 30)),
  };
}

/** ssh2/passphrase failures as sentences instead of error codes. */
function explain(error) {
  const text = String((error && error.message) || error || '');
  if (/all configured authentication methods failed|authentication failure|permission denied/i.test(text)) {
    return 'The server refused this SSH key. Check the user name and the private key file for this server.';
  }
  if (/ECONNREFUSED/i.test(text)) return 'The server refused the connection on its SSH port.';
  if (/ENOTFOUND|EAI_AGAIN/i.test(text)) return 'Cannot resolve the server name.';
  if (/ETIMEDOUT|timed out/i.test(text)) return 'The SSH connection timed out — is the server reachable from this network?';
  if (/encrypted|passphrase/i.test(text)) return 'This key is protected by a passphrase, which this terminal cannot ask for.';
  return text || 'The SSH session failed.';
}

/**
 * Open a shell. `events.onData(sessionId, text)` streams output,
 * `events.onClose(sessionId)` says the channel ended. Resolves once the channel
 * is ready, so the renderer knows the difference between "connected" and
 * "waiting to connect".
 */
async function open(serverRef, size = {}, events = {}) {
  // The app passes an id; a test script may pass the server record itself.
  const server = typeof serverRef === 'string' ? servers.get(serverRef) : serverRef;
  if (!server || !server.host) return { ok: false, error: 'That server is not configured any more.' };
  if (!server.identityFile) return { ok: false, error: 'This server has no SSH key file configured.' };

  let privateKey;
  try {
    privateKey = fs.readFileSync(server.identityFile);
  } catch {
    return { ok: false, error: `The SSH key at ${server.identityFile} could not be read.` };
  }

  const sessionId = `term_${crypto.randomBytes(4).toString('hex')}`;
  const { cols, rows } = clampSize(size.cols, size.rows);
  const client = new Client();

  return new Promise((resolve) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client.end();
      } catch {
        /* already closed */
      }
      resolve({ ok: false, error: explain(error) });
    };
    const timer = setTimeout(() => fail(new Error('ETIMEDOUT')), 25000);

    client.on('ready', () => {
      client.shell({ term: 'xterm-256color', cols, rows }, (error, stream) => {
        if (error) return fail(error);
        settled = true;
        clearTimeout(timer);

        sessions.set(sessionId, { client, stream, serverId: server.id, cols, rows });
        const emit = (chunk) => {
          if (events.onData) events.onData(sessionId, chunk.toString('utf8'));
        };
        stream.on('data', emit);
        stream.stderr.on('data', emit);
        stream.on('close', () => {
          sessions.delete(sessionId);
          if (events.onClose) events.onClose(sessionId);
          try {
            client.end();
          } catch {
            /* already closed */
          }
        });
        client.on('close', () => {
          if (!sessions.has(sessionId)) return;
          sessions.delete(sessionId);
          if (events.onClose) events.onClose(sessionId);
        });
        resolve({ ok: true, sessionId, cols, rows });
      });
    });

    client.on('error', (error) => fail(error));
    client.connect({
      host: server.host,
      port: server.port,
      username: server.user,
      privateKey,
      readyTimeout: 20000,
      keepaliveInterval: 20000,
      keepaliveCountMax: 3,
    });
  });
}

function write(sessionId, data) {
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, error: 'That terminal is not connected any more.' };
  const text = String(data == null ? '' : data);
  if (!text) return { ok: true };
  session.stream.write(text);
  return { ok: true };
}

function resize(sessionId, cols, rows) {
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, error: 'That terminal is not connected any more.' };
  const size = clampSize(cols, rows);
  session.cols = size.cols;
  session.rows = size.rows;
  session.stream.setWindow(size.rows, size.cols);
  return { ok: true, ...size };
}

function close(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return { ok: true, closed: false };
  sessions.delete(sessionId);
  try {
    session.stream.end();
  } catch {
    /* already ended */
  }
  try {
    session.client.end();
  } catch {
    /* already closed */
  }
  return { ok: true, closed: true };
}

function closeAll() {
  [...sessions.keys()].forEach(close);
}

module.exports = { clampSize, open, write, resize, close, closeAll, sessions };
