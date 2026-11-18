'use strict';

/**
 * Parsing and naming for the Backups tab. The backup files live on the server
 * and are named so the name itself says what is inside:
 *
 *   database__<container>__<database>__<YYYYmmdd-HHMMSS>.dump.gz
 *   folder__<label>__<YYYYmmdd-HHMMSS>.tar.gz
 *
 * Names are also the only thing a restore has to trust, so everything here is
 * strict: a name is either recognised or refused, and a name that reaches a
 * shell can never contain a slash, a space or a quote.
 */

const SEP = '__';
const KINDS = [['.dump.gz', 'database'], ['.tar.gz', 'folder']];

function humanSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0B';
  if (value < 1024) return `${value}B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const scaled = size >= 100 ? size.toFixed(0) : size >= 10 ? size.toFixed(1) : size.toFixed(2);
  // 1.00MB reads worse than 1MB; 1.50GB keeps its meaning as 1.5GB.
  const trimmed = scaled.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return `${trimmed}${units[unit]}`;
}

/** File names the app created, and nothing else, are ever acted on. */
function isSafeName(name) {
  const text = String(name || '');
  if (!text || text.length > 160) return false;
  if (text.startsWith('.') || text.includes('/') || text.includes('\\') || /\s/.test(text)) return false;
  return KINDS.some(([suffix]) => text.endsWith(suffix));
}

function kindOf(name) {
  const match = KINDS.find(([suffix]) => String(name || '').endsWith(suffix));
  return match ? match[1] : null;
}

/** A timestamp written by the server: 20261114-093000 → 2026-11-14 09:30. */
function formatStamp(stamp) {
  const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(String(stamp || ''));
  if (!match) return null;
  return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}`;
}

function nameFor({ kind, container, label, stamp }) {
  const safe = (value) => String(value || '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64);
  const suffix = kind === 'folder' ? '.tar.gz' : '.dump.gz';
  const parts = kind === 'folder' ? ['folder', safe(label)] : ['database', safe(container), safe(label)];
  return `${parts.join(SEP)}${SEP}${stamp}${suffix}`;
}

/** Everything the table needs from the name, or null when it is not ours. */
function describeName(name) {
  if (!isSafeName(name)) return null;
  const kind = kindOf(name);
  const suffix = kind === 'folder' ? '.tar.gz' : '.dump.gz';
  const parts = String(name).slice(0, -suffix.length).split(SEP);
  if (kind === 'folder') {
    if (parts.length < 3) return null;
    const stamp = parts[parts.length - 1];
    return { name, kind, container: null, label: parts.slice(1, -1).join(SEP), created: formatStamp(stamp) };
  }
  if (parts.length < 4) return null;
  const stamp = parts[parts.length - 1];
  return { name, kind, container: parts[1], label: parts[2], created: formatStamp(stamp) };
}

/**
 * `find … -printf '%T@|%s|%f\n'`, newest first. A line that does not parse is
 * skipped rather than shown as a broken row.
 */
function parseListing(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [mtime, size, ...rest] = line.split('|');
      const name = rest.join('|');
      const described = describeName(name);
      if (!described) return null;
      return {
        ...described,
        bytes: Number(size) || 0,
        size: humanSize(Number(size)),
        mtime: Number(mtime) || 0,
      };
    })
    .filter(Boolean);
}

/** `psql -At -F'|'` rows of `datname|pretty size`. */
function parseDatabases(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, size] = line.split('|');
      if (!name || !/^[A-Za-z0-9_.-]+$/.test(name)) return null;
      return { name, size: (size || '').trim() };
    })
    .filter(Boolean);
}

/** The `SIZE=<bytes>` line the create script prints for the new file. */
function parseWrittenSize(text) {
  const match = /^SIZE=(\d+)$/m.exec(String(text || ''));
  return match ? Number(match[1]) : null;
}

const DATABASE_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
const ABSOLUTE_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;
const SYSTEM_PATHS = new Set(['/', '/etc', '/usr', '/var', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/root', '/proc', '/sys', '/dev', '/home']);

function isDatabaseName(name) {
  return DATABASE_NAME_RE.test(String(name || ''));
}

/** A restore target: absolute, no `..`, and never a system directory. */
function checkRestoreTarget(target) {
  const value = String(target || '').trim();
  if (!value) return 'Type the folder to restore into.';
  if (!ABSOLUTE_PATH_RE.test(value)) return 'Use an absolute path with no spaces or quotes, such as /home/unfadmin/restores/filestore.';
  if (value.includes('..')) return 'A restore target cannot contain "..".';
  const trimmed = value.replace(/\/+$/, '') || '/';
  if (SYSTEM_PATHS.has(trimmed)) return `${trimmed} is a system folder — restore into a folder of your own.`;
  return null;
}

module.exports = {
  SEP,
  humanSize,
  isSafeName,
  kindOf,
  formatStamp,
  nameFor,
  describeName,
  parseListing,
  parseDatabases,
  parseWrittenSize,
  isDatabaseName,
  checkRestoreTarget,
};
