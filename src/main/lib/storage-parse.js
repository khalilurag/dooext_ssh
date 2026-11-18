'use strict';

/**
 * Pure parsers for the Storage tab. `df`, `df -i`, `lsblk` and `du` output is
 * different enough between filesystems to deserve its own tested file, and none
 * of this spawns a process.
 */

/** Filesystem types that hold no user data: they cannot run out of room. */
const VIRTUAL_TYPES = new Set([
  'tmpfs',
  'devtmpfs',
  'ramfs',
  'squashfs',
  'overlay',
  'devpts',
  'proc',
  'sysfs',
  'cgroup',
  'cgroup2',
  'mqueue',
  'debugfs',
  'tracefs',
  'securityfs',
  'pstore',
  'bpf',
  'configfs',
  'fusectl',
  'hugetlbfs',
  'autofs',
  'nsfs',
  'binfmt_misc',
  'efivarfs',
]);

/**
 * `df -PkT` — one row per mounted filesystem. `-P` guarantees one line per
 * filesystem and `-T` adds the type, so the columns are stable:
 * filesystem, type, 1K-blocks, used, available, capacity, mount point.
 */
function parseFilesystems(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^Filesystem\s/i.test(line))
    .map((line) => {
      const columns = line.split(/\s+/);
      if (columns.length < 7) return null;
      const capacity = columns[5];
      if (!/^\d+%$/.test(capacity)) return null;
      const sizeKb = Number(columns[2]);
      const usedKb = Number(columns[3]);
      const availKb = Number(columns[4]);
      if (![sizeKb, usedKb, availKb].every(Number.isFinite)) return null;
      const type = columns[1];
      return {
        filesystem: columns[0],
        type,
        sizeKb,
        usedKb,
        availKb,
        percent: Number(capacity.replace('%', '')),
        mount: columns.slice(6).join(' '),
        virtual: VIRTUAL_TYPES.has(type),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.mount.localeCompare(b.mount));
}

/** `df -Pi` — inodes per filesystem: running out of them looks like a full disk. */
function parseInodes(text) {
  const byMount = new Map();
  String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^Filesystem\s/i.test(line))
    .forEach((line) => {
      const columns = line.split(/\s+/);
      if (columns.length < 6) return;
      const capacity = columns[4];
      if (!/^-?\d+%$/.test(capacity)) return;
      const total = Number(columns[1]);
      const used = Number(columns[2]);
      if (!Number.isFinite(total) || !Number.isFinite(used)) return;
      const mount = columns.slice(5).join(' ');
      // Some pseudo filesystems report 0 inodes; there is nothing to watch there.
      if (total <= 0) return;
      byMount.set(mount, {
        filesystem: columns[0],
        mount,
        total,
        used,
        free: Number(columns[3]) || 0,
        percent: Math.abs(Number(capacity.replace('%', ''))) || 0,
      });
    });
  return [...byMount.values()].sort((a, b) => b.percent - a.percent);
}

/**
 * `lsblk -P -b -o NAME,SIZE,TYPE,MOUNTPOINT,ROTA,MODEL` — the pair format keeps
 * a model name with spaces in one value, unlike the column layout.
 */
function parseBlockDevices(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const fields = {};
      const pair = /([A-Z:]+)="([^"]*)"/g;
      let match = pair.exec(line);
      while (match) {
        fields[match[1]] = match[2];
        match = pair.exec(line);
      }
      if (!fields.NAME) return null;
      return {
        name: fields.NAME,
        size: Number(fields.SIZE) || 0,
        type: fields.TYPE || '',
        mount: fields.MOUNTPOINT || '',
        rotational: fields.ROTA === '1',
        model: fields.MODEL || '',
      };
    })
    .filter(Boolean);
}

/**
 * `du -x -k --max-depth=1 <dir>` — kilobytes then a tab then the path. Returns
 * every entry, largest first; the caller decides how many to show.
 */
function parseDu(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d+)\s+(.+)$/.exec(line);
      if (!match) return null;
      return { kb: Number(match[1]), path: match[2] };
    })
    .filter(Boolean)
    .sort((a, b) => b.kb - a.kb);
}

/**
 * `smartctl -H /dev/sdX` — the drive's own opinion of itself.
 *
 * Two spellings matter: ATA drives answer "SMART overall-health self-assessment
 * test result: PASSED", SCSI and NVMe answer "SMART Health Status: OK". Everything
 * else (no smartctl, a USB bridge, a virtual disk) is a state of its own, and the
 * tab has to say which instead of guessing "healthy".
 */
function parseSmart(text) {
  const value = String(text || '').trim();
  if (!value) return { status: 'unknown', detail: '' };
  if (/command not found|not found|No such file/i.test(value)) {
    return { status: 'unavailable', detail: 'not installed' };
  }
  if (/must be root|permission denied|operation not permitted/i.test(value)) {
    return { status: 'unavailable', detail: 'needs root' };
  }
  if (/unable to detect device type|unknown usb bridge|does not support smart|unsupported/i.test(value)) {
    return { status: 'unsupported', detail: 'this drive does not report SMART' };
  }

  const ata = /overall-health self-assessment test result:\s*([A-Za-z]+)/i.exec(value);
  const scsi = /SMART Health Status:\s*([A-Za-z]+)/i.exec(value);
  const verdict = (ata || scsi || [])[1] || '';
  if (verdict) {
    const passed = /^(passed|ok)$/i.test(verdict);
    return { status: passed ? 'pass' : 'fail', detail: verdict.toUpperCase() };
  }

  const first = value.split(/\r?\n/).find((line) => line.trim()) || '';
  return { status: 'unknown', detail: first.trim().slice(0, 120) };
}

module.exports = {
  VIRTUAL_TYPES,
  parseSmart,
  parseFilesystems,
  parseInodes,
  parseBlockDevices,
  parseDu,
};
