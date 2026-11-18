'use strict';

/**
 * Project names become three things, so they must be safe for all of them:
 *  - a directory name under the apps root
 *  - a docker container name (lowercase alphanumerics, '-' and '_', must start alphanumeric)
 *  - a hosts entry / site domain: "<name>.local"
 */

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const RESERVED = new Set(['db', 'web', 'postgres', 'odoo', 'localhost', 'hosts']);

function normalize(input) {
  return String(input == null ? '' : input)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/[-_]+$/g, '');
}

function validate(input) {
  const name = normalize(input);
  if (!name) return { ok: false, error: 'Name is required.' };
  if (input !== name) {
    return { ok: false, error: `Use only lowercase letters, digits, "-" and "_" (try "${name}").` };
  }
  if (!NAME_RE.test(name)) {
    return { ok: false, error: 'Name must be 1-40 characters, start with a letter or digit.' };
  }
  if (RESERVED.has(name)) return { ok: false, error: `"${name}" is reserved. Pick another name.` };
  return { ok: true, name };
}

function domain(name) {
  return `${name}.local`;
}

function isInside(root, candidate) {
  const path = require('path');
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

module.exports = { normalize, validate, domain, isInside, NAME_RE };
