'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const ssh = require('./ssh');

/**
 * Most servers people set up by hand accept a username and password, but every
 * ssh call this app makes is batch mode — a password prompt would block the
 * Electron main process with no way to answer it.
 *
 * So a password is used exactly once: sign in with it over an ssh2 session,
 * append dooext's public key to ~/.ssh/authorized_keys, prove the key works,
 * and never store the password. From then on the server is an ordinary
 * key-authenticated target and every other module (docker, tunnel, files,
 * system) keeps using the OpenSSH client.
 */

let ssh2 = null;
function library() {
  if (!ssh2) ssh2 = require('ssh2');
  return ssh2;
}

const KEY_NAME = 'id_ed25519';

/**
 * An ed25519 key next to the app's settings. ssh-keygen produces the OpenSSH
 * format the Windows client expects, which is more portable than generating one
 * in JavaScript.
 */
function ensureKeyPair(keyDir, { regenerate = false } = {}) {
  fs.mkdirSync(keyDir, { recursive: true });
  const identityFile = path.join(keyDir, KEY_NAME);
  const publicFile = `${identityFile}.pub`;

  if (!regenerate && fs.existsSync(identityFile) && fs.existsSync(publicFile)) {
    return { identityFile, publicKey: fs.readFileSync(publicFile, 'utf8').trim(), created: false };
  }

  return new Promise((resolve, reject) => {
    const args = ['-t', 'ed25519', '-N', '', '-C', 'dooext', '-f', identityFile];
    if (regenerate) args.push('-q');
    execFile('ssh-keygen', args, { windowsHide: true }, (error, _stdout, stderr) => {
      if (error) {
        reject(new Error(`ssh-keygen failed: ${String(stderr || error.message || error).trim()}`));
        return;
      }
      try {
        resolve({ identityFile, publicKey: fs.readFileSync(publicFile, 'utf8').trim(), created: true });
      } catch (readError) {
        reject(new Error(`The key was created but ${publicFile} could not be read.`));
      }
    });
  });
}

function connect(server, password) {
  const { Client } = library();
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(client);
    };
    const timer = setTimeout(() => {
      try {
        client.end();
      } catch {
        /* already gone */
      }
      finish(new Error('The SSH connection timed out.'));
    }, 35000);

    client.once('ready', () => finish(null));
    client.once('error', (error) => finish(error));
    try {
      client.connect({
        host: server.host,
        port: Number(server.port) || 22,
        username: server.user,
        password,
        readyTimeout: 30000,
        tryKeyboard: false,
      });
    } catch (error) {
      finish(error);
    }
  });
}

function exec(client, command) {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) {
        reject(error);
        return;
      }
      let stdout = '';
      let stderr = '';
      stream.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      stream.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      stream.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  });
}

/**
 * Install dooext's public key on a server that only accepts a password.
 * The password is a parameter and never leaves this function.
 */
async function install(server, password, { keyDir } = {}) {
  if (!server || !server.host) return { ok: false, error: 'No server to install a key on.' };
  if (!server.user) return { ok: false, error: 'The SSH user is required.' };
  if (!password) return { ok: false, error: 'Type the password to install a key with.' };
  if (!keyDir) return { ok: false, error: 'No key folder was given.' };

  let key;
  try {
    key = await ensureKeyPair(keyDir);
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }

  let client;
  try {
    client = await connect(server, password);
  } catch (error) {
    const message = String((error && error.message) || error);
    if (/all configured authentication methods failed|authentication failed/i.test(message)) {
      return { ok: false, error: 'The server rejected that username and password.' };
    }
    if (/timed out/i.test(message)) return { ok: false, error: 'The connection timed out — is the server reachable?' };
    return { ok: false, error: `Could not sign in with the password: ${message}` };
  }

  try {
    const quoted = ssh.shellQuote(key.publicKey);
    const command = [
      'mkdir -p ~/.ssh',
      'chmod 700 ~/.ssh',
      'touch ~/.ssh/authorized_keys',
      'chmod 600 ~/.ssh/authorized_keys',
      `grep -qxF ${quoted} ~/.ssh/authorized_keys || echo ${quoted} >> ~/.ssh/authorized_keys`,
    ].join(' && ');

    const result = await exec(client, command);
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(-1)[0];
      return { ok: false, error: `Could not add the key to ~/.ssh/authorized_keys${detail ? `: ${detail}` : ''}` };
    }
  } catch (error) {
    return { ok: false, error: `Could not add the key on the server: ${String((error && error.message) || error)}` };
  } finally {
    try {
      client.end();
    } catch {
      /* already closed */
    }
  }

  // Prove the key really works before the password is discarded.
  const check = await ssh.run(
    { host: server.host, port: server.port, user: server.user, identityFile: key.identityFile },
    'id -un',
    { timeoutMs: 30000 },
  );
  if (check.code !== 0) {
    return {
      ok: false,
      identityFile: key.identityFile,
      error: `The key was added but signing in with it failed: ${ssh.describeFailure(check)}`,
    };
  }

  return {
    ok: true,
    identityFile: key.identityFile,
    publicKey: key.publicKey,
    created: key.created,
    user: check.stdout.trim() || server.user,
  };
}

module.exports = { KEY_NAME, ensureKeyPair, install };
