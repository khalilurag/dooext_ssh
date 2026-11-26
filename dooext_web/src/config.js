'use strict';

const fs = require('fs');
const path = require('path');

const { isAbsolutePath } = require('./lib/paths');

/**
 * One JSON file holds everything an installation needs: the listening address
 * and port, TLS material, user hashes and the folders to manage. It lives at
 * /etc/dooext-web/config.json in a normal install (readable only by the
 * service user); `DOOEXT_WEB_CONFIG` points somewhere else for a test run.
 */

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  host: '0.0.0.0',
  port: 443,
  projectsRoot: '/srv/odoo',
  // The port Odoo's own proxy publishes; only used to build "Open site" links.
  sitePort: 8069,
  tls: { mode: 'selfsigned', certFile: '', keyFile: '', hostnames: [] },
  dataDir: '',
  sessionTtlHours: 12,
  console: { enabled: true, allowSudo: true, sudoPassword: '' },
  limits: { uploadBytes: 50 * 1024 * 1024, textBytes: 1024 * 1024, commandTimeoutMs: 120000 },
  users: [],
};

function configPath() {
  return path.resolve(process.env.DOOEXT_WEB_CONFIG || path.join(ROOT, 'config.json'));
}

function merge(raw = {}) {
  const tls = { ...DEFAULTS.tls, ...(raw.tls || {}) };
  return {
    ...DEFAULTS,
    ...raw,
    port: Number(raw.port == null ? DEFAULTS.port : raw.port),
    sitePort: Number(raw.sitePort == null ? DEFAULTS.sitePort : raw.sitePort),
    sessionTtlHours: Number(raw.sessionTtlHours == null ? DEFAULTS.sessionTtlHours : raw.sessionTtlHours),
    tls: {
      ...tls,
      mode: ['selfsigned', 'files', 'none'].includes(tls.mode) ? tls.mode : 'selfsigned',
      hostnames: Array.isArray(tls.hostnames) ? tls.hostnames.map(String).filter(Boolean) : [],
    },
    console: { ...DEFAULTS.console, ...(raw.console || {}) },
    limits: { ...DEFAULTS.limits, ...(raw.limits || {}) },
    users: Array.isArray(raw.users) ? raw.users : [],
  };
}

function applyEnv(config) {
  const next = { ...config, tls: { ...config.tls } };
  if (process.env.DOOEXT_WEB_PORT) next.port = Number(process.env.DOOEXT_WEB_PORT);
  if (process.env.DOOEXT_WEB_HOST) next.host = process.env.DOOEXT_WEB_HOST;
  if (process.env.DOOEXT_WEB_PROJECTS_ROOT) next.projectsRoot = process.env.DOOEXT_WEB_PROJECTS_ROOT;
  if (process.env.DOOEXT_WEB_TLS) next.tls.mode = process.env.DOOEXT_WEB_TLS;
  return next;
}

function validate(raw) {
  const config = merge(raw);
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    return { ok: false, error: 'The port must be a whole number between 1 and 65535.' };
  }
  if (!String(config.host || '').trim()) return { ok: false, error: 'The listening address is required.' };
  if (!isAbsolutePath(config.projectsRoot)) {
    return { ok: false, error: 'The projects folder must be an absolute path, for example /srv/odoo.' };
  }
  if (!['selfsigned', 'files', 'none'].includes(config.tls.mode)) {
    return { ok: false, error: 'tls.mode must be selfsigned, files or none.' };
  }
  if (config.tls.mode === 'files' && (!config.tls.certFile || !config.tls.keyFile)) {
    return { ok: false, error: 'tls.mode=files needs tls.certFile and tls.keyFile.' };
  }
  for (const user of config.users) {
    if (!user || !String(user.username || '').trim() || !String(user.passwordHash || '').startsWith('scrypt$')) {
      return { ok: false, error: 'Every user needs a username and a scrypt password hash.' };
    }
  }
  return { ok: true, config };
}

function load() {
  const file = configPath();
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`No configuration at ${file}. Run "sudo bash install.sh", or create one from config.example.json.`);
    }
    throw new Error(`Cannot read ${file}: ${error.message}`);
  }
  const checked = validate(raw);
  if (!checked.ok) throw new Error(`${file}: ${checked.error}`);
  return applyEnv(checked.config);
}

function save(raw) {
  const checked = validate(raw);
  if (!checked.ok) throw new Error(checked.error);
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(checked.config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort on filesystems without modes */
  }
  return checked.config;
}

function dataDir(config) {
  return path.resolve(config.dataDir || path.join(ROOT, 'data'));
}

module.exports = { DEFAULTS, ROOT, configPath, merge, applyEnv, validate, load, save, dataDir };
