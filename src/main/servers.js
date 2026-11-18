'use strict';

const crypto = require('crypto');
const os = require('os');
const path = require('path');

const settings = require('./settings');
const ssh = require('./ssh');

let safeStorage = null;
function secretStore() {
  if (safeStorage === null) {
    try {
      safeStorage = require('electron').safeStorage || false;
    } catch {
      safeStorage = false;
    }
  }
  return safeStorage || null;
}

/**
 * The remote machines dooext can drive: an Ubuntu server with Docker Engine and
 * the compose plugin, reached with ssh.exe and a private key. The list lives in
 * the app's own config file next to appsRoot/editorCommand.
 */

const DEFAULT_REMOTE_DIR = '/srv/dooext';
const DEFAULT_USER = 'ubuntu';

/** `~\...` means nothing to ssh.exe, so expand it to the real profile path. */
function expandHome(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text === '~') return os.homedir();
  if (/^~[\\/]/.test(text)) return path.join(os.homedir(), text.slice(2));
  return text;
}

function normalizeDir(value) {
  const text = String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return text || DEFAULT_REMOTE_DIR;
}

function normalize(raw = {}) {
  const host = String(raw.host || '').trim();
  return {
    id: raw.id || `srv_${crypto.randomBytes(4).toString('hex')}`,
    label: String(raw.label || '').trim() || host,
    host,
    port: Number(raw.port) > 0 ? Number(raw.port) : 22,
    user: String(raw.user || '').trim() || DEFAULT_USER,
    identityFile: expandHome(raw.identityFile),
    remoteDir: normalizeDir(raw.remoteDir),
    // Lives here encrypted with Windows DPAPI. It never reaches the renderer.
    sudoSecret: raw.sudoSecret ? String(raw.sudoSecret) : null,
  };
}

/** Stored records, encrypted secret included: main process only. */
function rawList() {
  const stored = settings.read().servers;
  if (!Array.isArray(stored)) return [];
  return stored.map(normalize);
}

/** What the renderer is allowed to see: no secret, only whether one exists. */
function view(server) {
  if (!server) return null;
  const { sudoSecret, ...rest } = server;
  return { ...rest, hasSudoPassword: !!sudoSecret };
}

function list() {
  return rawList().map(view);
}

function get(id) {
  if (!id) return null;
  return rawList().find((server) => server.id === id) || null;
}

function validate(raw = {}) {
  const host = String(raw.host || '').trim();
  if (!host) return { ok: false, error: 'The server address (host or IP) is required.' };
  if (/\s/.test(host)) return { ok: false, error: 'The server address cannot contain spaces.' };
  const port = Number(raw.port || 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'The SSH port must be 1-65535.' };
  if (!String(raw.user || '').trim()) return { ok: false, error: 'The SSH user is required.' };
  return { ok: true };
}

function save(payload = {}) {
  const check = validate(payload);
  if (!check.ok) throw new Error(check.error);

  const current = rawList();
  const existing = payload.id ? current.find((server) => server.id === payload.id) : null;
  const server = normalize({ ...(existing || {}), ...payload, id: existing ? existing.id : payload.id });
  const next = existing ? current.map((item) => (item.id === existing.id ? server : item)) : [...current, server];
  settings.write({ servers: next });
  return view(server);
}

/**
 * Save (or, with an empty password, forget) the sudo password for one server.
 * It is encrypted with the OS keystore, so the config file never holds it in
 * clear text and the renderer never receives it back.
 */
function setSudoPassword(id, password) {
  const current = rawList();
  const existing = current.find((server) => server.id === id);
  if (!existing) return { ok: false, error: 'That server is no longer configured.' };

  const text = String(password == null ? '' : password);
  let sudoSecret = null;
  if (text) {
    const store = secretStore();
    if (!store || !store.isEncryptionAvailable()) {
      return { ok: false, error: 'Windows cannot encrypt secrets for this profile, so the sudo password was not saved.' };
    }
    sudoSecret = store.encryptString(text).toString('base64');
  }

  const next = current.map((server) => (server.id === id ? { ...server, sudoSecret } : server));
  settings.write({ servers: next });
  return { ok: true, saved: !!text, server: view(next.find((server) => server.id === id)) };
}

/** The saved sudo password in clear text, or null. Used for `sudo -S` only. */
function sudoPassword(id) {
  const server = get(id);
  if (!server || !server.sudoSecret) return null;
  try {
    const store = secretStore();
    return store ? store.decryptString(Buffer.from(server.sudoSecret, 'base64')) : null;
  } catch {
    return null;
  }
}

function remove(id) {
  const current = rawList();
  const next = current.filter((server) => server.id !== id);
  settings.write({ servers: next });
  return { ok: true, removed: current.length - next.length };
}

/**
 * Prove the connection before the user relies on it: a key that ssh accepts, a
 * docker that answers, and a compose plugin. Everything is one ssh round trip
 * per question so a dead host fails in seconds.
 */
async function test(ref) {
  const server = typeof ref === 'string' ? get(ref) : normalize(ref || {});
  if (!server || !server.host) return { ok: false, error: 'No server to test.' };
  const check = validate(server);
  if (!check.ok) return { ok: false, error: check.error };

  const who = await ssh.run(server, 'id -un', { timeoutMs: 30000 });
  if (who.code !== 0) return { ok: false, error: ssh.describeFailure(who) };
  const user = who.stdout.trim() || server.user;

  const dockerVersion = await ssh.run(server, 'docker version --format "{{.Server.Version}}"', { timeoutMs: 30000 });
  if (dockerVersion.code !== 0) {
    const detail = ssh.describeFailure(dockerVersion);
    return {
      ok: false,
      user,
      error: `Signed in as ${user}, but Docker is not usable: ${detail}. Install Docker Engine and add "${user}" to the docker group.`,
    };
  }

  const compose = await ssh.run(server, 'docker compose version', { timeoutMs: 30000 });
  return {
    ok: true,
    user,
    docker: dockerVersion.stdout.trim() || null,
    compose: compose.code === 0 ? compose.stdout.trim().split('\n')[0] : null,
    error: compose.code === 0 ? null : 'Docker Compose v2 is missing — install the docker-compose-plugin.',
  };
}

module.exports = {
  DEFAULT_REMOTE_DIR,
  DEFAULT_USER,
  expandHome,
  normalizeDir,
  normalize,
  view,
  list,
  get,
  validate,
  save,
  setSudoPassword,
  sudoPassword,
  remove,
  test,
};
