'use strict';

const ssh = require('./ssh');
const system = require('./system');
const dockerApi = require('./docker-api');
const backupParse = require('./lib/backup-parse');
const { sections } = require('./lib/system-parse');

/**
 * Server backups: PostgreSQL dumps of the stack's databases and archives of
 * folders (Odoo's filestore, config, addons), written to ~/dooext/backups on the
 * server.
 *
 * Everything happens on the server. A dump is produced by the database
 * container's own pg_dump and lands in the backup folder through a shell
 * pipeline; nothing binary passes through this machine unless the user asks for
 * a download. That is why a dump can be hundreds of megabytes without the app
 * holding it in memory.
 *
 * Container discovery is the Docker Engine API's (list + inspect); the data
 * pipeline inside the container is `docker exec`, which is the only way to run
 * pg_dump in the container that owns the data while the file stays server-side.
 */

const BACKUP_SUBDIR = 'dooext/backups';
const DUMP_TIMEOUT = 1800000;
const SOURCE_TTL = 30000;
const homes = new Map();
// Listing what can be backed up costs an inspect per container plus a psql per
// database, so the tab reuses a recent answer instead of asking on every reload.
const sourceCache = new Map();

function backupDir(server) {
  return `"$HOME/${BACKUP_SUBDIR}"`;
}

/** The absolute folder, found once per server (scp cannot use `$HOME`). */
async function backupHome(server) {
  const key = server.id || `${server.user}@${server.host}`;
  if (homes.has(key)) return homes.get(key);
  const result = await ssh.run(server, 'printf %s "$HOME"', { timeoutMs: 20000 });
  const home = String(result.stdout || '').trim();
  if (!home.startsWith('/')) return null;
  homes.set(key, home);
  return home;
}

async function absolutePath(server, name) {
  const home = await backupHome(server);
  return home ? `${home}/${BACKUP_SUBDIR}/${name}` : null;
}

function serverStamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  // Folder names sort newest-first with this shape, and it needs no server call.
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function postgresUser(detail) {
  const env = (detail && detail.postgresUser) || null;
  return env || null;
}

/**
 * What can be backed up: every database in a postgres container, and the host
 * folders the containers mount (which is where Odoo's filestore and config live).
 */
async function sources(server, { fresh = false } = {}) {
  const key = server.id || `${server.user}@${server.host}`;
  const cached = sourceCache.get(key);
  if (!fresh && cached && Date.now() - cached.at < SOURCE_TTL) return cached.value;

  const list = await dockerApi.containers(server);
  if (!list.ok) return { ok: false, error: list.error, databases: [], folders: [] };

  const databases = [];
  const folders = [];
  const seenFolders = new Set();

  for (const container of list.containers) {
    const name = String(container.names || '').split(',')[0].trim();
    if (!name) continue;
    // eslint-disable-next-line no-await-in-loop
    const info = await dockerApi.inspect(server, name);
    if (!info.ok) continue;
    const detail = info.detail;

    detail.mounts.forEach((mount) => {
      if (mount.type !== 'bind' || !mount.source || !mount.source.startsWith('/')) return;
      if (seenFolders.has(mount.source)) return;
      seenFolders.add(mount.source);
      folders.push({ path: mount.source, container: name });
    });

    const isDatabase = /(^|_)db$/.test(name) || /postgres/i.test(detail.image || '');
    if (!isDatabase || !detail.running) continue;

    // -d postgres: without it psql looks for a database named after the user.
    const query = `psql -U USER -d postgres -At -F'|' -c "SELECT datname, pg_size_pretty(pg_database_size(datname)) FROM pg_database WHERE datallowconn ORDER BY datname"`;
    const candidates = [postgresUser(detail), 'postgres', 'odoo'].filter(Boolean);
    for (const user of candidates) {
      // eslint-disable-next-line no-await-in-loop
      const result = await ssh.run(server, `docker exec ${ssh.shellQuote(name)} ${query.replace('USER', ssh.shellQuote(user))} 2>&1`, {
        timeoutMs: 30000,
      });
      if (result.code !== 0) continue;
      backupParse.parseDatabases(result.stdout).forEach((database) => {
        databases.push({ ...database, container: name, user });
      });
      break;
    }
  }

  folders.sort((a, b) => a.path.localeCompare(b.path));
  const value = { ok: true, databases, folders };
  sourceCache.set(key, { at: Date.now(), value });
  return value;
}

async function list(server) {
  const result = await ssh.run(
    server,
    `mkdir -p ${backupDir(server)} && find ${backupDir(server)} -maxdepth 1 -type f -printf '%T@|%s|%f\\n' 2>/dev/null | sort -t'|' -k1,1nr`,
    { timeoutMs: 60000 },
  );
  if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };
  const entries = backupParse.parseListing(result.stdout);
  return {
    ok: true,
    entries,
    total: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    totalSize: backupParse.humanSize(entries.reduce((sum, entry) => sum + entry.bytes, 0)),
  };
}

/** Dump one database. The container's own pg_dump writes straight to disk. */
async function createDatabase(server, { container, database, user }) {
  const stamp = serverStamp();
  const name = backupParse.nameFor({ kind: 'database', container, label: database, stamp });
  const command = [
    'set -o pipefail',
    `mkdir -p ${backupDir(server)}`,
    `file=${backupDir(server)}/${name}`,
    `docker exec ${ssh.shellQuote(container)} pg_dump -U ${ssh.shellQuote(user || 'postgres')} -Fc ${ssh.shellQuote(database)} | gzip -1 > "$file"`,
    'SIZE=$(stat -c %s "$file")',
    'echo "SIZE=$SIZE"',
  ].join('\n');

  const result = await ssh.run(server, command, { timeoutMs: DUMP_TIMEOUT });
  if (result.code !== 0) {
    // A failed pipeline can leave a truncated file behind; it must not be listed.
    await ssh.run(server, `rm -f ${backupDir(server)}/${name}`, { timeoutMs: 20000 });
    return { ok: false, error: describeCreateFailure(result, 'pg_dump') };
  }
  return { ok: true, name, kind: 'database', label: database, bytes: backupParse.parseWrittenSize(result.stdout) };
}

async function createFolder(server, { path }) {
  const value = String(path || '').trim().replace(/\/+$/, '');
  if (!/^\/[A-Za-z0-9._/-]+$/.test(value) || value.includes('..')) {
    return { ok: false, error: 'Use an absolute folder path with no spaces, quotes or "..".' };
  }
  const base = value.split('/').pop();
  if (!base) return { ok: false, error: 'That is the root folder — pick a folder inside it.' };

  const stamp = serverStamp();
  const name = backupParse.nameFor({ kind: 'folder', label: base, stamp });
  const command = [
    `test -d ${ssh.shellQuote(value)} || { echo 'missing'; exit 4; }`,
    `mkdir -p ${backupDir(server)}`,
    `file=${backupDir(server)}/${name}`,
    // Archive the contents, not the folder itself, so an extract lands exactly
    // where it is pointed instead of gaining a level.
    `tar czf "$file" -C ${ssh.shellQuote(value)} .`,
    'SIZE=$(stat -c %s "$file")',
    'echo "SIZE=$SIZE"',
  ].join('\n');

  const result = await ssh.run(server, command, { timeoutMs: DUMP_TIMEOUT });
  if (result.code !== 0) {
    await ssh.run(server, `rm -f ${backupDir(server)}/${name}`, { timeoutMs: 20000 });
    if (result.code === 4) return { ok: false, error: `${value} is not a folder on this server.` };
    return { ok: false, error: describeCreateFailure(result, 'tar') };
  }
  return { ok: true, name, kind: 'folder', label: base, bytes: backupParse.parseWrittenSize(result.stdout) };
}

/* ---------------- the daily schedule ---------------- */

const SCHEDULE_SCRIPT = '/usr/local/bin/dooext-backup.sh';
const SCHEDULE_SERVICE = '/etc/systemd/system/dooext-backup.service';
const SCHEDULE_TIMER = '/etc/systemd/system/dooext-backup.timer';
const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;

/**
 * The daily backup is a systemd timer around one shell script, not a cron line
 * and not a job in this app: it has to keep running when the window is closed,
 * and `systemctl list-timers` then answers "when is the next one" honestly.
 *
 * The script writes to the same folder the tab lists (the SSH user's home, not
 * root's), keeps the newest N dumps and deletes older ones by name, so a manual
 * backup is never caught by the cleanup.
 */
function scheduleScript({ database, container, user, keepDays, dir }) {
  return [
    '#!/bin/sh',
    `# dooext schedule database=${database} container=${container} user=${user} keep=${keepDays}`,
    'set -eu',
    `DIR=${ssh.shellQuote(dir)}`,
    'mkdir -p "$DIR"',
    'STAMP=$(date +%Y%m%d-%H%M%S)',
    `FILE="$DIR/scheduled-$STAMP-${database}.sql.gz"`,
    `docker exec ${ssh.shellQuote(container)} pg_dump -U ${ssh.shellQuote(user)} -Fc ${ssh.shellQuote(database)} | gzip -1 > "$FILE"`,
    'SIZE=$(stat -c %s "$FILE")',
    `find "$DIR" -maxdepth 1 -name 'scheduled-*.sql.gz' -mtime +${keepDays} -delete`,
    'echo "wrote $FILE ($SIZE bytes)"',
  ].join('\n');
}

async function schedule(server) {
  const result = await ssh.run(
    server,
    [
      "echo '##enabled'",
      'systemctl is-enabled dooext-backup.timer 2>&1',
      "echo '##timer'",
      'systemctl list-timers dooext-backup.timer --all --no-pager 2>&1',
      "echo '##script'",
      `head -3 ${SCHEDULE_SCRIPT} 2>/dev/null || echo missing`,
    ].join('\n'),
    { timeoutMs: 30000 },
  );
  if (result.code !== 0 && !result.stdout.trim()) return { ok: false, error: ssh.describeFailure(result) };

  const parts = sections(result.stdout);
  const header = parts.script || '';
  if (/missing/.test(header.split(/\r?\n/).pop() || '')) {
    return { ok: true, schedule: { installed: false, enabled: false, next: '', database: '', container: '', keepDays: 0 } };
  }

  const field = (name) => (new RegExp(`${name}=(\\S+)`).exec(header) || [])[1] || '';
  const enabled = /^enabled/m.test(parts.enabled || '');
  const nextMatch = /([A-Z][a-z]{2} \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(parts.timer || '');

  return {
    ok: true,
    schedule: {
      installed: true,
      enabled,
      next: enabled && nextMatch ? nextMatch[1] : '',
      database: field('database'),
      container: field('container'),
      keepDays: Number(field('keep')) || 0,
    },
  };
}

async function setSchedule(server, payload = {}) {
  const database = String(payload.database || '').trim();
  const container = String(payload.container || '').trim();
  const user = String(payload.user || 'postgres').trim();
  const hour = Number(payload.hour);
  const keepDays = Number(payload.keepDays);

  if (!NAME_RE.test(database)) return { ok: false, error: 'Pick the database to dump from the list.' };
  if (!NAME_RE.test(container)) return { ok: false, error: 'That is not a container name.' };
  if (!NAME_RE.test(user)) return { ok: false, error: 'That is not a database user name.' };
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return { ok: false, error: 'Pick an hour between 0 and 23.' };
  if (!Number.isInteger(keepDays) || keepDays < 1 || keepDays > 365) {
    return { ok: false, error: 'Keep between 1 and 365 days of backups.' };
  }

  const home = await backupHome(server);
  if (!home) return { ok: false, error: 'Could not find the SSH user’s home folder on the server.' };

  const dir = `${home}/${BACKUP_SUBDIR}`;
  const script = scheduleScript({ database, container, user, keepDays, dir });
  const unit = [
    '[Unit]',
    'Description=dooext scheduled database backup',
    'After=docker.service',
    'Wants=docker.service',
    '',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${SCHEDULE_SCRIPT}`,
  ].join('\n');
  const timer = [
    '[Unit]',
    'Description=Daily dooext database backup',
    '',
    '[Timer]',
    `OnCalendar=*-*-* ${String(hour).padStart(2, '0')}:15:00`,
    'Persistent=true',
    'RandomizedDelaySec=300',
    '',
    '[Install]',
    'WantedBy=timers.target',
  ].join('\n');

  const command = [
    `cat > ${SCHEDULE_SCRIPT} <<'DOOEXT_EOF'`,
    script,
    'DOOEXT_EOF',
    `chmod 755 ${SCHEDULE_SCRIPT}`,
    `cat > ${SCHEDULE_SERVICE} <<'DOOEXT_EOF'`,
    unit,
    'DOOEXT_EOF',
    `cat > ${SCHEDULE_TIMER} <<'DOOEXT_EOF'`,
    timer,
    'DOOEXT_EOF',
    'systemctl daemon-reload',
    'systemctl enable --now dooext-backup.timer',
  ].join('\n');

  const result = await system.elevated(server, command, { timeoutMs: 120000 });
  if (result.code !== 0) return { ok: false, error: elevationFailure(result) };
  return schedule(server);
}

async function clearSchedule(server) {
  const command = [
    'systemctl disable --now dooext-backup.timer 2>/dev/null || true',
    `rm -f ${SCHEDULE_TIMER} ${SCHEDULE_SERVICE} ${SCHEDULE_SCRIPT}`,
    'systemctl daemon-reload',
  ].join('\n');
  const result = await system.elevated(server, command, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: elevationFailure(result) };
  return schedule(server);
}

function elevationFailure(result) {
  const text = `${(result && result.stderr) || ''}${(result && result.stdout) || ''}`;
  if (/sorry, try again|incorrect password/i.test(text)) {
    return 'sudo refused the saved password for this server — update it in Settings → Servers.';
  }
  if (/password is required|not in the sudoers|a terminal is required|no tty present/i.test(text)) {
    return 'Scheduling a backup needs root. Save the sudo password for this server in Settings → Servers.';
  }
  return ssh.describeFailure(result);
}

function describeCreateFailure(result, tool) {
  const text = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  if (/No space left on device/i.test(text)) return 'The server ran out of disk space while writing the backup.';
  if (/permission denied/i.test(text)) return `The SSH user is not allowed to read what ${tool} needs.`;
  if (/no pg_hba|role .* does not exist|database .* does not exist/i.test(text)) {
    return `The database refused ${tool}: ${text.split('\n').filter(Boolean).slice(-1)[0]}`;
  }
  if (/timed out/i.test(text)) return `The ${tool} run took too long and was stopped.`;
  const line = text.split('\n').map((value) => value.trim()).filter(Boolean).slice(-1)[0] || '';
  return `${tool} failed${line ? `: ${line}` : '.'}`;
}

async function create(server, payload = {}) {
  const kind = payload.kind === 'folder' ? 'folder' : 'database';
  if (kind === 'folder') return createFolder(server, payload);

  const container = String(payload.container || '').trim();
  const database = String(payload.database || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container)) return { ok: false, error: 'Pick the database container to dump.' };
  if (!database) return { ok: false, error: 'Pick the database to dump.' };

  // The user may not be saved in the UI; ask the container for it.
  let user = String(payload.user || '').trim();
  if (!user) {
    const info = await dockerApi.inspect(server, container);
    user = (info.ok && info.detail.postgresUser) || 'postgres';
  }
  return createDatabase(server, { container, database, user });
}

/** Restore a database dump into a NEW database, or extract an archive into a folder. */
async function restore(server, payload = {}) {
  const name = String(payload.name || '').trim();
  const described = backupParse.describeName(name);
  if (!described) return { ok: false, error: 'That is not a backup this app made.' };

  if (described.kind === 'folder') {
    const target = String(payload.target || '').trim().replace(/\/+$/, '');
    const problem = backupParse.checkRestoreTarget(target);
    if (problem) return { ok: false, error: problem };

    const command = [
      `file=${backupDir(server)}/${name}`,
      'test -s "$file" || { echo missing; exit 4; }',
      `target=${ssh.shellQuote(target)}`,
      'if [ -d "$target" ] && [ -n "$(ls -A "$target" 2>/dev/null)" ]; then echo notempty; exit 5; fi',
      'mkdir -p "$target"',
      'tar xzf "$file" -C "$target"',
      'echo OK',
    ].join('\n');
    const result = await ssh.run(server, command, { timeoutMs: DUMP_TIMEOUT });
    if (result.code === 4) return { ok: false, error: 'That backup file is missing from the server.' };
    if (result.code === 5) return { ok: false, error: `${target} already has files in it — restore into an empty folder.` };
    if (result.code !== 0) return { ok: false, error: describeCreateFailure(result, 'tar') };
    return { ok: true, kind: 'folder', target };
  }

  const database = String(payload.database || '').trim();
  if (!backupParse.isDatabaseName(database)) {
    return { ok: false, error: 'Use a lowercase name for the new database: letters, digits and underscores, starting with a letter.' };
  }
  if (database === described.label) {
    return { ok: false, error: `That dump already is ${database} — restore into a new name so nothing is overwritten.` };
  }

  const container = described.container;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(String(container || ''))) {
    return { ok: false, error: 'The dump does not name a container to restore into.' };
  }
  const info = await dockerApi.inspect(server, container);
  if (!info.ok) return { ok: false, error: info.error };
  const user = info.detail.postgresUser || String(payload.user || '').trim() || 'postgres';

  const command = [
    'set -o pipefail',
    `file=${backupDir(server)}/${name}`,
    'test -s "$file" || { echo missing; exit 4; }',
    `exists=$(docker exec ${ssh.shellQuote(container)} psql -U ${ssh.shellQuote(user)} -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='${database}'")`,
    '[ -z "$exists" ] || { echo exists; exit 5; }',
    `docker exec ${ssh.shellQuote(container)} psql -U ${ssh.shellQuote(user)} -d postgres -q -c 'CREATE DATABASE "${database}"'`,
    `gunzip -c "$file" | docker exec -i ${ssh.shellQuote(container)} pg_restore -U ${ssh.shellQuote(user)} -d ${ssh.shellQuote(database)} --no-owner --no-privileges`,
    'echo OK',
  ].join('\n');

  const result = await ssh.run(server, command, { timeoutMs: DUMP_TIMEOUT });
  if (result.code === 4) return { ok: false, error: 'That backup file is missing from the server.' };
  if (result.code === 5) return { ok: false, error: `A database named ${database} already exists — pick another name.` };
  if (result.code !== 0) {
    return { ok: false, error: describeCreateFailure(result, 'pg_restore'), database };
  }
  return { ok: true, kind: 'database', database, container };
}

async function remove(server, name) {
  if (!backupParse.isSafeName(String(name || ''))) return { ok: false, error: 'That is not a backup this app made.' };
  const result = await ssh.run(server, `rm -f ${backupDir(server)}/${name} && echo GONE`, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };
  return { ok: true, name };
}

/** Copy one backup to this machine (the only path that moves the bytes). */
async function download(server, name, localPath) {
  if (!backupParse.isSafeName(String(name || ''))) return { ok: false, error: 'That is not a backup this app made.' };
  const remote = await absolutePath(server, name);
  if (!remote) return { ok: false, error: 'Could not work out the backup folder on this server.' };
  const result = await ssh.download(server, remote, localPath, { timeoutMs: 1800000 });
  if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };
  return { ok: true, name, path: localPath };
}

/** Where backups live, for the caption under the tab title. */
async function location(server) {
  const home = await backupHome(server);
  return home ? `${home}/${BACKUP_SUBDIR}` : null;
}

module.exports = {
  sources,
  list,
  create,
  restore,
  remove,
  download,
  location,
  backupHome,
  schedule,
  setSchedule,
  clearSchedule,
};
