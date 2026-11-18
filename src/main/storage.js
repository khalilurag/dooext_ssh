'use strict';

const ssh = require('./ssh');
const system = require('./system');
const parse = require('./lib/storage-parse');
const { sections } = require('./lib/system-parse');

/**
 * The Storage tab: what the disk is made of, how full it is, and where the
 * space went. Everything here is read-only — freeing space is a `rm` the user
 * has to mean, so it stays on the Console or the Files tab rather than behind
 * a button that could pick the wrong folder.
 */

const FULL_AT = 85;

/** An absolute POSIX path, with no `..` segment that could climb out of it. */
function safePath(value) {
  const text = String(value || '').trim();
  if (!text.startsWith('/')) return null;
  if (!/^\/[A-Za-z0-9._@+/-]*$/.test(text)) return null;
  if (text.split('/').includes('..')) return null;
  return text.replace(/\/+$/, '') || '/';
}

async function storage(server) {
  const script = [
    "echo '##df'",
    'df -PkT 2>/dev/null',
    "echo '##inodes'",
    'df -Pi 2>/dev/null',
    "echo '##lsblk'",
    'lsblk -P -b -o NAME,SIZE,TYPE,MOUNTPOINT,ROTA,MODEL 2>/dev/null',
    "echo '##mounts'",
    'cat /proc/mounts 2>/dev/null',
  ].join('\n');

  const result = await ssh.run(server, script, { timeoutMs: 45000 });
  if (!result.stdout.trim()) return { ok: false, error: ssh.describeFailure(result) };

  const parts = sections(result.stdout);
  const all = parse.parseFilesystems(parts.df);
  if (!all.length) return { ok: false, error: 'df returned nothing this app could read.' };

  const filesystems = all.filter((entry) => !entry.virtual);
  const virtual = all.filter((entry) => entry.virtual);
  const inodes = parse.parseInodes(parts.inodes);
  // Snap packages show up as a dozen loop devices; they are read-only images,
  // not storage the user can fill, so they would only bury the real disks.
  const devices = parse.parseBlockDevices(parts.lsblk).filter((device) => device.type !== 'loop');

  // A full disk is annoying; a dying one is urgent, and only the drive knows.
  // smartctl needs root, so this is one elevated call for every physical disk.
  const health = await diskHealth(server, devices.filter((device) => device.type === 'disk').map((device) => device.name));
  const healthByName = new Map(health.map((entry) => [entry.name, entry]));
  devices.forEach((device) => {
    device.health = healthByName.get(device.name) || null;
  });

  // A mount that is nearly full, or whose inodes are nearly used up, is the
  // thing this tab exists to reveal, so name it instead of leaving it in a table.
  const full = filesystems
    .filter((entry) => entry.percent >= FULL_AT)
    .map((entry) => `${entry.mount} is ${entry.percent}% full`);
  const inodePressure = inodes
    .filter((entry) => entry.percent >= FULL_AT && entry.mount !== '/boot/efi')
    .map((entry) => `${entry.mount} has used ${entry.percent}% of its inodes`);

  const failing = health
    .filter((entry) => entry.status === 'fail')
    .map((entry) => `/dev/${entry.name} reports ${entry.detail || 'a failing SMART health check'}`);

  return {
    ok: true,
    filesystems,
    virtual,
    inodes,
    devices,
    health,
    warnings: [...failing, ...full, ...inodePressure],
    totalKb: filesystems.reduce((sum, entry) => sum + entry.sizeKb, 0),
    usedKb: filesystems.reduce((sum, entry) => sum + entry.usedKb, 0),
    availKb: filesystems.reduce((sum, entry) => sum + entry.availKb, 0),
    mountPoints: ((parts.mounts || '').split(/\r?\n/).filter(Boolean)).length,
  };
}

/** SMART health for the physical disks, one elevated script for all of them. */
async function diskHealth(server, names) {
  if (!names.length) return [];
  const script = names
    .map((name) => `echo '##${name}'\nsmartctl -H ${ssh.shellQuote(`/dev/${name}`)} 2>&1`)
    .join('\n');
  const result = await system.elevated(server, script, { timeoutMs: 45000 });
  const parts = sections(result.stdout);
  return names.map((name) => ({ name, ...parse.parseSmart(parts[name] || '') }));
}

/**
 * Where the space inside one folder went: `du` one level deep, staying on that
 * filesystem so a bind mount or a docker volume cannot pull the walk off it.
 * Slow on a large tree, so it is a button rather than part of the tab load.
 */
async function directoryUsage(server, dir) {
  const path = safePath(dir);
  if (!path) return { ok: false, error: 'Use an absolute path like /var, /home or /var/lib/docker.' };

  const result = await ssh.run(
    server,
    `du -x -k --max-depth=1 ${ssh.shellQuote(path)} 2>/dev/null | sort -rn | head -40`,
    { timeoutMs: 180000 },
  );
  if (!result.stdout.trim()) {
    return { ok: false, error: `Nothing readable in ${path} — that folder may not exist, or this user cannot read it.` };
  }

  const entries = parse.parseDu(result.stdout);
  const self = entries.find((entry) => entry.path === path) || null;
  return {
    ok: true,
    path,
    totalKb: self ? self.kb : entries.reduce((sum, entry) => sum + entry.kb, 0),
    entries: entries.filter((entry) => entry.path !== path),
  };
}

module.exports = { FULL_AT, safePath, storage, directoryUsage };
