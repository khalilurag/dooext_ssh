'use strict';

/**
 * The server's own addressing: what netplan has configured, and the one
 * dangerous edit this app allows — writing a new netplan file and applying it.
 *
 * Applying a network change can cut the very SSH connection that asked for it,
 * so every apply schedules a systemd timer that puts the previous file back
 * after three minutes. The app then asks whether to keep the change; answering
 * cancels that timer, and closing the app without answering does not.
 */

const ssh = require('./ssh');
const servers = require('./servers');
const parse = require('./lib/netplan-parse');

const FILE_RE = /^\/etc\/netplan\/[A-Za-z0-9._-]+\.yaml$/;
const BACKUP_DIR = '/var/lib/dooext/netplan';
const REVERT_UNIT = 'dooext-netplan-revert';
// Which file the pending revert belongs to: the banner has to name the file it
// will put back, and after a restart that is the only record left.
const PENDING = `${BACKUP_DIR}/pending`;
const REVERT_SECONDS = 180;

function elevated(server, command, options = {}) {
  const password = server && server.id ? servers.sudoPassword(server.id) : null;
  if (password) return ssh.runSudo(server, command, { ...options, password });
  return ssh.run(server, `sudo -n sh -c ${ssh.shellQuote(command)}`, options);
}

function backupFor(file) {
  return `${BACKUP_DIR}/${file.split('/').pop()}.bak`;
}

// A file this app created has no previous version to copy back, so a marker next
// to the backup records that the revert has to delete the file instead of
// writing an empty one (which netplan would refuse, leaving the machine
// configured by nothing at all).
function absentFor(backup) {
  return `${backup}.absent`;
}

function lastLine(result) {
  return `${result.stdout || ''}${result.stderr || ''}`
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .pop();
}

/** The netplan files, the machine's addresses, its gateway and any pending revert. */
async function read(server) {
  const listing = await elevated(server, 'ls -1 /etc/netplan/*.yaml 2>/dev/null || true', { timeoutMs: 20000 });
  const paths = listing.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((path) => FILE_RE.test(path));

  const files = await Promise.all(
    paths.map(async (file) => {
      const out = await elevated(server, `cat ${file}`, { timeoutMs: 20000 });
      return { path: file, content: String(out.stdout || '').trimEnd() };
    }),
  );

  const configScript = [
    'python3 - <<\'DOOEXT_YAML\'',
    'import glob, json, yaml',
    'out = []',
    "for path in sorted(glob.glob('/etc/netplan/*.yaml')):",
    '    try:',
    '        with open(path) as handle:',
    '            out.append({\'path\': path, \'data\': yaml.safe_load(handle) or {}})',
    '    except Exception as exc:',
    '        out.append({\'path\': path, \'error\': str(exc)})',
    'print(json.dumps(out))',
    'DOOEXT_YAML',
  ].join('\n');

  const [addresses, routes, pending, backups, pendingFile, config] = await Promise.all([
    ssh.run(server, 'ip -4 -o addr show', { timeoutMs: 20000 }),
    ssh.run(server, 'ip route show default', { timeoutMs: 20000 }),
    elevated(server, `systemctl is-active ${REVERT_UNIT}.timer 2>/dev/null || true`, { timeoutMs: 20000 }),
    elevated(server, `ls -1 ${BACKUP_DIR}/*.bak 2>/dev/null || true`, { timeoutMs: 20000 }),
    elevated(server, `cat ${PENDING} 2>/dev/null || true`, { timeoutMs: 20000 }),
    // The files themselves are read as YAML by the server's own python, so the
    // interface form sees exactly what netplan sees, not this app's guess at it.
    elevated(server, configScript, { timeoutMs: 30000 }),
  ]);

  let netplanConfig = { ethernets: {}, errors: [] };
  try {
    netplanConfig = parse.mergeNetplan(JSON.parse(config.stdout || '[]'));
  } catch (error) {
    netplanConfig = { ethernets: {}, errors: [`Could not read the netplan files: ${error.message}`] };
  }

  return {
    ok: true,
    files,
    addresses: parse.parseAddresses(addresses.stdout),
    route: parse.parseDefaultRoute(routes.stdout),
    revertPending: pending.stdout.trim() === 'active',
    // A kept change can still be undone by hand, so the copies stay listed.
    backups: backups.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((item) => item && item.endsWith('.bak')),
    config: netplanConfig,
    pendingFile: String(pendingFile.stdout || '').trim() || null,
    revertSeconds: REVERT_SECONDS,
  };
}

/**
 * Validate, back up and write the file. If netplan refuses it, the previous
 * file is put straight back, so a rejected edit leaves nothing behind.
 */
async function stage(server, file, content, { backup = backupFor(file), keepBackup = false } = {}) {
  const check = parse.validateConfig(content);
  if (!check.ok) return check;
  if (!FILE_RE.test(String(file || ''))) {
    return { ok: false, error: 'Only a .yaml file directly inside /etc/netplan can be written.' };
  }

  const text = String(content).trimEnd();
  // The status is read before restoring: the exit code has to survive the
  // recovery, so `exit` carries it out of the script.
  const absent = absentFor(backup);
  const saveBackup = keepBackup
    ? [
        `if [ -f ${backup} ]; then :; elif [ -f ${file} ]; then cp -p ${file} ${backup}; fi`,
      ]
    : [
        // A check keeps its own copy in /tmp: it must never overwrite the copy
        // that a real revert would go back to. A real edit always takes a fresh
        // copy, or marks that there was nothing to copy.
        `if [ -f ${file} ]; then cp -p ${file} ${backup}; rm -f ${absent}; else rm -f ${backup}; : > ${absent}; fi`,
      ];

  const script = [
    'set -e',
    `mkdir -p $(dirname ${backup})`,
    ...saveBackup,
    `cat > ${file} <<'DOOEXT_NETPLAN'\n${text}\nDOOEXT_NETPLAN`,
    `chmod 600 ${file}`,
    'if ! OUT=$(netplan generate 2>&1); then',
    '  echo "$OUT"',
    `  if [ -f ${backup} ]; then cp -p ${backup} ${file}; else rm -f ${file}; fi`,
    '  netplan generate >/dev/null 2>&1 || true',
    '  exit 1',
    'fi',
  ].join('\n');

  const result = await elevated(server, script, { timeoutMs: 60000 });
  if (result.code !== 0) {
    // netplan's first lines name the offence; the caret lines after them only
    // point at the character, so they are kept out of the sentence.
    const said = `${result.stdout || ''}${result.stderr || ''}`
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && line !== '^' && !/^\^+$/.test(line))
      .slice(0, 3)
      .join(' ')
      .slice(0, 400)
      .trim();
    return { ok: false, error: `netplan rejected that configuration: ${said || 'no explanation given'}`, output: said };
  }
  return { ok: true, backup };
}

/** Check without keeping anything: a check must not change what boots next. */
async function check(server, payload) {
  const { file, content } = payload || {};
  // The file is put back from a temporary copy of itself, so checking a bad
  // edit never leaves the disk holding a configuration that is not applied.
  const temp = `/tmp/dooext-netplan-check-${String(file).split('/').pop()}`;
  const staged = await stage(server, file, content, { backup: temp, keepBackup: true });
  if (!staged.ok) {
    await elevated(server, `cp -p ${temp} ${file} 2>/dev/null; rm -f ${temp}; true`, { timeoutMs: 60000 });
    return staged;
  }
  await elevated(server, `cp -p ${temp} ${file} && rm -f ${temp} && netplan generate`, { timeoutMs: 60000 });
  return { ok: true, message: 'netplan accepts it; the file on disk is unchanged.', files: (await read(server)).files };
}

/** Write it, apply it, and schedule the revert that undoes it unless kept. */
async function apply(server, payload) {
  const { file, content } = payload || {};
  const staged = await stage(server, file, content);
  if (!staged.ok) return staged;

  const absent = absentFor(staged.backup);
  const restore = `if [ -f ${staged.backup} ]; then cp -p ${staged.backup} ${file}; else rm -f ${file}; fi`;
  const revert = `${restore} && rm -f ${absent} && rm -f ${PENDING} && netplan apply`;
  const script = [
    `printf '%s\\n' ${ssh.shellQuote(file)} > ${PENDING}`,
    `systemd-run --unit=${REVERT_UNIT} --on-active=${REVERT_SECONDS} --collect /bin/sh -c ${ssh.shellQuote(revert)} 2>&1`,
    'netplan apply 2>&1',
  ].join(' && ');

  const result = await elevated(server, script, { timeoutMs: 90000 });
  if (result.code !== 0) {
    // The timer may or may not exist; either way the old file goes back so a
    // reboot cannot start with a configuration that did not apply.
    await elevated(
      server,
      `systemctl stop ${REVERT_UNIT}.timer >/dev/null 2>&1; rm -f ${PENDING}; ${restore}; netplan apply >/dev/null 2>&1; true`,
      { timeoutMs: 90000 },
    );
    return { ok: false, error: `The change was not applied and the old file is back: ${lastLine(result) || 'netplan apply failed'}` };
  }

  return {
    ok: true,
    revertPending: true,
    revertSeconds: REVERT_SECONDS,
    message: `Applied. It reverts by itself in ${Math.round(REVERT_SECONDS / 60)} minutes unless you keep it.`,
    output: `${result.stdout || ''}${result.stderr || ''}`.trim(),
  };
}

/** Cancel the automatic revert: the change stays. */
async function keep(server) {
  const result = await elevated(
    server,
    `systemctl stop ${REVERT_UNIT}.timer >/dev/null 2>&1; systemctl reset-failed ${REVERT_UNIT}.service >/dev/null 2>&1; rm -f ${PENDING}; true`,
    { timeoutMs: 30000 },
  );
  if (result.code !== 0) return { ok: false, error: `Could not cancel the revert: ${lastLine(result) || 'systemctl refused'}` };
  return { ok: true, revertPending: false, message: 'Kept: the automatic revert is cancelled.' };
}

/** Put the previous file back now, without waiting for the timer. */
async function revert(server, payload) {
  const file = String((payload && payload.file) || '');
  if (!FILE_RE.test(file)) return { ok: false, error: 'Only a .yaml file directly inside /etc/netplan can be restored.' };
  const backup = backupFor(file);
  const absent = absentFor(backup);

  const result = await elevated(
    server,
    [
      'set -e',
      // Either there is a copy to put back, or the file is one this app added
      // and undoing the change means it goes away again.
      // Either there is a copy to put back, or the file is one this app added
      // and undoing the change means it goes away again. Saying which of the
      // two is missing is more useful than netplan's silence about it.
      `if [ -f ${backup} ]; then :; elif [ -f ${absent} ]; then :; else echo 'dooext has no copy of this file from before the last apply' >&2; exit 3; fi`,
      `systemctl stop ${REVERT_UNIT}.timer >/dev/null 2>&1 || true`,
      `if [ -f ${backup} ]; then cp -p ${backup} ${file}; else rm -f ${file}; fi`,
      `rm -f ${absent} ${PENDING}`,
      'netplan apply 2>&1',
    ].join('\n'),
    { timeoutMs: 90000 },
  );
  if (result.code !== 0) {
    const said = lastLine(result);
    return {
      ok: false,
      error: `Could not restore ${file}: ${
        /no copy of this file/.test(said) ? `dooext has no copy from before the last apply, so there is nothing of its own to put back.` : said || 'netplan apply failed'
      }`,
    };
  }
  return { ok: true, revertPending: false, message: 'The previous network configuration is back.' };
}

module.exports = { read, check, apply, keep, revert, elevated, absentFor };
