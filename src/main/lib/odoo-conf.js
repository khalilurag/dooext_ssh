'use strict';

/**
 * Odoo's `odoo.conf` is a stripped-down ini file:
 *   [options]
 *   key = value
 * plus the keys Odoo accepts without a section (older files). We only ever
 * generate the [options] form, but we must be able to read hand-edited files.
 */

function parse(text) {
  const options = {};
  let section = null;
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) return;
      const sectionMatch = /^\[(.+)\]$/.exec(trimmed);
      if (sectionMatch) {
        section = sectionMatch[1].trim();
        return;
      }
      const eq = trimmed.indexOf('=');
      if (eq === -1) return;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (section === null || section === 'options') options[key] = value;
    });
  return options;
}

function getMasterPassword(text) {
  return parse(text).admin_passwd || null;
}

/** 24 chars, same shape as DevOdoo's generated master password. */
function randomPassword(length = 24) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  const bytes = require('crypto').randomBytes(length);
  for (let i = 0; i < length; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

/**
 * The two entries that matter for a DevOdoo-style stack:
 *  - http_interface: Odoo >= 19 binds 127.0.0.1 by default, which is
 *    unreachable through a published docker port. Must be 0.0.0.0.
 *  - port: the port *inside the container network* (db:5432), not the host
 *    port mapped in docker-compose.yml.
 */
function generate({ masterPassword, dbHost = 'db', dbUser = 'admin', dbPassword = 'admin', dbPort = 5432 } = {}) {
  const lines = [
    '[options]',
    'http_interface=0.0.0.0',
    `admin_passwd=${masterPassword || randomPassword()}`,
    `host=${dbHost}`,
    `user=${dbUser}`,
    `password=${dbPassword}`,
    `port=${dbPort}`,
    'addons_path=/mnt/extra-addons',
    'proxy_mode=True',
    'data_dir=/var/lib/odoo',
  ];
  return `${lines.join('\r\n')}\r\n`;
}

module.exports = { parse, getMasterPassword, randomPassword, generate };
