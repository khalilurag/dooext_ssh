'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Docker Desktop maps a container file mode of 0444 to Windows'
 * FILE_ATTRIBUTE_READONLY, and Odoo writes its filestore exactly like that.
 * `fs.rmSync(dir, { recursive: true, force: true })` then fails with EPERM on
 * those files and leaves the whole project folder behind — a deleted project
 * that never disappears. Clearing the attribute first fixes it.
 */

function clearReadOnly(target) {
  try {
    fs.chmodSync(target, 0o666);
    return true;
  } catch {
    return false;
  }
}

function remove(target) {
  let stats;
  try {
    stats = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }

  if (stats.isDirectory()) {
    for (const entry of fs.readdirSync(target)) remove(path.join(target, entry));
    fs.rmdirSync(target);
    return;
  }

  try {
    fs.unlinkSync(target);
  } catch (error) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
    clearReadOnly(target);
    fs.unlinkSync(target);
  }
}

/**
 * remove() with a bounded retry: Windows can keep a just-stopped container's
 * bind mount busy for a few seconds. Never retries forever, and never uses
 * fs.rmSync's exponential backoff (which turns a locked file into a freeze).
 */
async function removeFolder(dir, { attempts = 8, delayMs = 500 } = {}) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      remove(dir);
      return { ok: true, attempts: attempt + 1 };
    } catch (error) {
      last = error;
      if (!['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'ENOENT'].includes(error.code)) break;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  if (last && last.code === 'ENOENT') return { ok: true, attempts };
  const detail = last ? `${last.code || last.message}${last.path ? ` on ${last.path}` : ''}` : 'unknown error';
  return { ok: false, error: detail };
}

module.exports = { remove, removeFolder, clearReadOnly };
