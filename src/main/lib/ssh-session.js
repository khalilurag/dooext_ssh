'use strict';

const fs = require('fs');
const { Client } = require('ssh2');

/**
 * A shared SSH connection per server, so a tab that needs three answers does
 * not pay for three logins.
 *
 * ssh.exe is spawned per command by ssh.js, and a fresh key exchange plus
 * authentication costs about half a second against a server on the LAN
 * (measured: 503-561 ms for `ssh host true`). The Docker tab already keeps an
 * ssh2 connection open for the Docker socket; this does the same for plain
 * commands, and every read that used to spawn ssh.exe now rides one session.
 *
 * The module is deliberately allowed to say "not for me": it returns null and
 * the caller falls back to ssh.exe. That is what keeps password-authenticated
 * servers, odd key formats and sshd setups that refuse exec working exactly as
 * before, and it is why a failure here can never show up as a wrong error
 * message — ssh.exe produces the real one.
 *
 * Windows has no ControlMaster (Win32-OpenSSH does not implement connection
 * multiplexing), so this is the only route to a reused connection there.
 */

const IDLE_MS = 45000;
const READY_MS = 8000;
// After a connection or exec refusal, ssh.exe takes over for a while: retrying
// a hopeless ssh2 connect on every command would add its timeout to each one.
const RETRY_AFTER_MS = 120000;

const pools = new Map();
const skipped = new Map();

function keyOf(server) {
  if (!server || !server.host) return null;
  if (!server.identityFile) return null;
  // The key file's timestamp is part of the key: replacing the key on disk must
  // not leave an old authenticated session serving a new one.
  let stamp = '';
  try {
    stamp = String(fs.statSync(server.identityFile).mtimeMs);
  } catch {
    return null;
  }
  return [server.id || '', server.user || '', server.host, Number(server.port) || 22, server.identityFile, stamp].join('|');
}

function dropPool(key) {
  const entry = pools.get(key);
  if (!entry) return;
  pools.delete(key);
  clearTimeout(entry.timer);
  try {
    entry.client.end();
  } catch {
    /* already closed */
  }
}

function touch(key) {
  const entry = pools.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => dropPool(key), IDLE_MS);
  // An idle session must never be the reason the app stays alive.
  if (entry.timer.unref) entry.timer.unref();
}

function openClient(server) {
  let privateKey;
  try {
    privateKey = fs.readFileSync(server.identityFile);
  } catch (error) {
    return Promise.reject(error);
  }

  const client = new Client();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try {
          client.end();
        } catch {
          /* already closed */
        }
        reject(error);
      } else {
        resolve(client);
      }
    };
    const timer = setTimeout(() => finish(new Error('ETIMEDOUT')), READY_MS);

    client.on('ready', () => finish(null));
    client.on('error', (error) => finish(error));
    client.connect({
      host: server.host,
      port: Number(server.port) || 22,
      username: server.user,
      privateKey,
      readyTimeout: READY_MS,
      keepaliveInterval: 20000,
      keepaliveCountMax: 3,
    });
  });
}

async function connectionFor(server, key) {
  const existing = pools.get(key);
  if (existing) {
    touch(key);
    return existing.client;
  }

  const client = await openClient(server);
  const entry = { client, timer: null };
  pools.set(key, entry);
  client.on('close', () => {
    if (pools.get(key) === entry) pools.delete(key);
  });
  client.on('error', () => dropPool(key));
  touch(key);
  return client;
}

function isSkipped(key) {
  const block = skipped.get(key);
  if (!block) return false;
  if (block.until > Date.now()) return true;
  skipped.delete(key);
  return false;
}

function skip(key, reason) {
  skipped.set(key, { until: Date.now() + RETRY_AFTER_MS, reason: String(reason || '') });
  dropPool(key);
}

/**
 * Run one command on the server over the shared session.
 *
 * Resolves to the same {code, stdout, stderr, timedOut} shape ssh.js produces,
 * or to null when this transport is not usable here — the caller then runs the
 * real ssh.exe. A command is never sent twice: fallback only happens while the
 * connection is still being established, before the command could run.
 */
async function exec(server, command, { timeoutMs = 120000, input = null } = {}) {
  // Escape hatch: DOOEXT_SSH_SESSION=off makes every command spawn ssh.exe, the
  // way the app worked before the shared session existed.
  if (process.env.DOOEXT_SSH_SESSION === 'off') return null;
  const key = keyOf(server);
  if (!key || isSkipped(key)) return null;

  let client;
  try {
    client = await connectionFor(server, key);
  } catch (error) {
    skip(key, (error && error.message) || error);
    return null;
  }

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let channel = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        if (channel) channel.close();
      } catch {
        /* already gone */
      }
      finish({ code: -1, stdout, stderr: `${stderr}\n[timed out after ${timeoutMs}ms]`, timedOut: true });
    }, timeoutMs);

    client.exec(command, (error, stream) => {
      if (error) {
        // The command never started, so ssh.exe may still run it. sshd that
        // refuses exec over ssh2 gets ssh.exe back for a while.
        skip(key, (error && error.message) || error);
        finish(null);
        return;
      }

      channel = stream;
      stream.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      stream.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      stream.on('close', (code) => {
        finish({ code: code == null ? -1 : code, stdout, stderr });
      });
      stream.on('error', (streamError) => {
        stderr += String((streamError && streamError.message) || streamError);
      });

      if (input != null) {
        try {
          stream.end(typeof input === 'string' || Buffer.isBuffer(input) ? input : String(input));
        } catch {
          /* the remote end closed first; the exit code says why */
        }
      }
    });
  });
}

function closeAll() {
  for (const key of [...pools.keys()]) dropPool(key);
}

/** Test seam: the pool bookkeeping, without a server. */
function state() {
  return { pools: [...pools.keys()], skipped: [...skipped.keys()] };
}

module.exports = { exec, closeAll, keyOf, state };
