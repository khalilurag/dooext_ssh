'use strict';

/**
 * Update checks, on purpose kept boring and off by default in development.
 *
 * `electron-updater` needs a packaged build and a `publish` block in
 * package.json; loading it in `npm start` would only produce noise, so nothing
 * is required until the app is actually installed. Updates download in the
 * background and install when the app quits — never mid-session, because this
 * app may be holding SSH sessions and tunnels open.
 */

const { app } = require('electron');

let updater = null;
let wired = false;

const state = { status: 'idle', version: null, error: null, checkedAt: null };

function load() {
  if (updater !== null) return updater;
  try {
    updater = require('electron-updater').autoUpdater;
  } catch {
    updater = false;
  }
  return updater;
}

function status() {
  return { ...state };
}

function report(window, logger, patch) {
  Object.assign(state, patch, { checkedAt: new Date().toISOString() });
  if (logger && patch.status === 'error') logger.warn('update check failed', patch.error);
  if (window && !window.isDestroyed()) window.webContents.send('app:update', status());
}

function init({ logger, window }) {
  if (!app.isPackaged) {
    state.status = 'disabled';
    return status();
  }
  const autoUpdater = load();
  if (!autoUpdater) {
    state.status = 'unavailable';
    logger.warn('electron-updater is installed but could not be loaded');
    return status();
  }
  if (!wired) {
    wired = true;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = {
      info: (message) => logger.info('updater', message),
      warn: (message) => logger.warn('updater', message),
      error: (message) => logger.error('updater', message),
      debug: () => {},
    };
    autoUpdater.on('checking-for-update', () => report(window, logger, { status: 'checking' }));
    autoUpdater.on('update-available', (info) => report(window, logger, { status: 'available', version: info && info.version }));
    autoUpdater.on('update-not-available', () => report(window, logger, { status: 'current' }));
    autoUpdater.on('update-downloaded', (info) => report(window, logger, { status: 'downloaded', version: info && info.version }));
    autoUpdater.on('error', (error) => report(window, logger, { status: 'error', error: String((error && error.message) || error) }));
  }
  // Ten seconds in: the window is up, SSH sessions are not yet busy.
  setTimeout(() => check({ logger, window }), 10000).unref();
  return status();
}

async function check({ logger, window }) {
  if (!app.isPackaged) {
    state.status = 'disabled';
    return { ok: false, ...status(), error: 'Updates are only checked in an installed build.' };
  }
  const autoUpdater = load();
  if (!autoUpdater) return { ok: false, ...status(), error: 'The updater is not available in this build.' };
  try {
    const result = await autoUpdater.checkForUpdates();
    return { ok: true, ...status(), version: (result && result.updateInfo && result.updateInfo.version) || null };
  } catch (error) {
    report(window, logger, { status: 'error', error: String((error && error.message) || error) });
    return { ok: false, ...status() };
  }
}

module.exports = { init, check, status };
