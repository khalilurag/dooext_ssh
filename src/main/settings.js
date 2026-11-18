'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

/**
 * dooext keeps its own settings, but by default it adopts the projects folder
 * DevOdoo used, so existing environments show up without moving anything.
 */

const DEFAULTS = {
  appsRoot: null, // null = auto-detect
  editorCommand: 'code',
  httpPortRange: [9000, 9100],
  dbPortRange: [5433, 5533],
  // An application that runs on a server has no folder on this PC: its files
  // are generated straight onto the server and edited there. What the app needs
  // to drive it — server, folder, ports, Odoo sign-in — is kept here instead.
  remoteProjects: [],
};

function legacyRoot() {
  return path.join(os.homedir(), 'devodoo', 'Apps');
}

function ownRoot() {
  return path.join(os.homedir(), 'dooext', 'Apps');
}

function detectRoot() {
  return fs.existsSync(legacyRoot()) ? legacyRoot() : ownRoot();
}

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

let cache = null;

function read() {
  if (cache) return { ...cache };
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    stored = {};
  }
  cache = { ...DEFAULTS, ...stored };
  return { ...cache };
}

function write(patch) {
  cache = { ...read(), ...patch };
  const dir = path.dirname(configPath());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configPath(), `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
  return { ...cache };
}

function resolvedRoot() {
  const settings = read();
  return settings.appsRoot && fs.existsSync(settings.appsRoot) ? settings.appsRoot : detectRoot();
}

function setAppsRoot(dir) {
  if (!dir) return write({ appsRoot: null });
  const resolved = path.resolve(dir);
  fs.mkdirSync(resolved, { recursive: true });
  return write({ appsRoot: resolved });
}

function all() {
  const settings = read();
  return {
    ...settings,
    appsRoot: resolvedRoot(),
    appsRootIsLegacy: resolvedRoot() === legacyRoot(),
    configPath: configPath(),
  };
}

module.exports = {
  DEFAULTS,
  legacyRoot,
  ownRoot,
  detectRoot,
  configPath,
  read,
  write,
  all,
  resolvedRoot,
  setAppsRoot,
};
