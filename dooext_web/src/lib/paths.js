'use strict';

const path = require('path').posix;

// The app targets Ubuntu, but it is developed and tested on Windows too, so an
// absolute drive path is accepted as a root as well.
const WINDOWS_ROOT = /^[A-Za-z]:\//;

/**
 * Every path the web UI touches is confined to one folder (the projects root).
 * These helpers are pure and unit-tested: a `..` must never climb out, and a
 * sibling folder whose name merely starts with the root must not be accepted.
 */

function isAbsolutePath(value) {
  const text = String(value == null ? '' : value).trim().replace(/\\/g, '/');
  return text.startsWith('/') || WINDOWS_ROOT.test(text);
}

function normalizeRoot(root) {
  const value = String(root == null ? '' : root).trim().replace(/\\/g, '/');
  if (!value.startsWith('/') && !WINDOWS_ROOT.test(value)) {
    throw new Error('The managed folder must be an absolute path.');
  }
  const normalized = path.normalize(value);
  const fsRoot = WINDOWS_ROOT.test(value) ? `${normalized.slice(0, 2)}/` : '/';
  if (normalized === fsRoot) return fsRoot;
  return normalized.replace(/\/+$/, '') || fsRoot;
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(String(value));
}

/** Absolute, normalised path that is guaranteed to live inside `root`. */
function resolveWithin(root, target) {
  const base = normalizeRoot(root);
  const raw = String(target == null || target === '' ? base : target).trim();
  if (hasControlChars(raw)) throw new Error('That path contains control characters.');

  const absolute = isAbsolutePath(raw) ? raw.replace(/\\/g, '/') : path.join(base, raw);
  const normalized = path.normalize(absolute);

  if (base === '/') return normalized;
  if (normalized === base) return normalized;
  if (!normalized.startsWith(`${base}/`)) {
    throw new Error('That path is outside the folder this app may manage.');
  }
  return normalized;
}

/** Path as shown in the UI: relative to the root, `.` for the root itself. */
function relativeTo(root, target) {
  const base = normalizeRoot(root);
  const full = resolveWithin(base, target);
  if (full === base) return '.';
  return full.slice(base === '/' ? 1 : base.length + 1);
}

/** One entry name, as typed by a user. No separators, no traversal. */
function validName(name) {
  const value = String(name == null ? '' : name).trim();
  if (!value) return { ok: false, error: 'A name is required.' };
  if (value === '.' || value === '..') return { ok: false, error: 'That name is not allowed.' };
  if (value.includes('/') || value.includes('\\')) {
    return { ok: false, error: 'A name cannot contain slashes — use Rename or the path field to move an entry.' };
  }
  if (hasControlChars(value)) return { ok: false, error: 'A name cannot contain control characters.' };
  if (value.length > 255) return { ok: false, error: 'A name cannot be longer than 255 characters.' };
  return { ok: true, name: value };
}

/** A compose project folder: one existing directory name, nothing else. */
function validProjectName(name) {
  const value = String(name == null ? '' : name).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    return { ok: false, error: 'Unknown project.' };
  }
  return { ok: true, name: value };
}

module.exports = { isAbsolutePath, normalizeRoot, resolveWithin, relativeTo, validName, validProjectName };
