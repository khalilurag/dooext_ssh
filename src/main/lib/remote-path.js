'use strict';

/**
 * Paths under a project's folder on the server. Everything the file manager
 * touches is addressed relatively, and nothing may climb out of the project
 * folder with `..`, so a request from the renderer can never reach
 * `/etc/shadow` even if it is malformed.
 */

function normalize(relative) {
  const raw = String(relative == null ? '' : relative).replace(/\\/g, '/').trim();
  if (raw === '' || raw === '.' || raw === '/') return '';
  const parts = raw.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..')) {
    throw new Error('That path leaves the project folder.');
  }
  return parts.join('/');
}

function join(root, relative) {
  const base = String(root || '').replace(/\/+$/, '');
  const clean = normalize(relative);
  return clean ? `${base}/${clean}` : base;
}

function dirname(relative) {
  const clean = normalize(relative);
  const index = clean.lastIndexOf('/');
  return index === -1 ? '' : clean.slice(0, index);
}

/** True when `relative` names something inside (or equal to) the root. */
function isInside(relative) {
  try {
    normalize(relative);
    return true;
  } catch {
    return false;
  }
}

module.exports = { normalize, join, dirname, isInside };
