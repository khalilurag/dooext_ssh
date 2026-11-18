'use strict';

const ssh = require('./ssh');
const servers = require('./servers');
const parse = require('./lib/accounts-parse');
const systemParse = require('./lib/system-parse');
const sudoPlan = require('./lib/sudo-plan');
// Account parsing is defined in accounts-parse.js but it relies on the shared
// sections() helper from system-parse.js.

/**
 * Linux accounts, groups and sudo.
 *
 * Reads happen over one ssh round trip as the app's own user; anything that
 * changes the system runs as root through the saved sudo password (fed to
 * `sudo -S` on stdin) or NOPASSWD sudoers.
 *
 * Two rules are enforced here rather than in the UI, because the UI is not the
 * only caller: the account this app is connected as can never be deleted,
 * locked or stripped of sudo, and system accounts (uid < 1000) can never be
 * deleted from here.
 */

const USERNAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const GROUP_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const HOME_RE = /^\/[A-Za-z0-9._/-]*$/;
const KEY_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+[A-Za-z0-9+/=]+(\s+.*)?$/;
const MIN_PASSWORD = 6;

function elevated(server, command, options = {}) {
  const password = server && server.id ? servers.sudoPassword(server.id) : null;
  if (password) return ssh.runSudo(server, command, { ...options, password });
  return ssh.run(server, `sudo -n sh -c ${ssh.shellQuote(command)}`, options);
}

function elevationError(result) {
  const text = `${(result && result.stderr) || ''}${(result && result.stdout) || ''}`;
  if (/sorry, try again|incorrect password attempt/i.test(text)) {
    return 'sudo refused the saved password for this server — update it in Settings → Servers.';
  }
  if (/not in the sudoers|password is required|a terminal is required|no tty present|not allowed to run sudo|is not allowed/i.test(text)) {
    return 'This action needs root and sudo wants a password. Save the sudo password for this server in Settings → Servers, or add a NOPASSWD sudoers entry.';
  }
  return ssh.describeFailure(result);
}

function failure(result) {
  return { ok: false, error: ssh.describeFailure(result) };
}

/** The cleanest line of a failed command's output, for a toast. */
function reason(result) {
  const line = `${(result.stderr || '').trim()}\n${(result.stdout || '').trim()}`
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .pop();
  return line || 'The command failed on the server.';
}

async function selfUser(server) {
  const result = await ssh.run(server, 'id -un', { timeoutMs: 20000 });
  return result.code === 0 ? result.stdout.trim() : '';
}

/* ---------------- read ---------------- */

async function accounts(server) {
  const password = server && server.id ? servers.sudoPassword(server.id) : null;
  const base = await ssh.run(
    server,
    [
      "echo '##whoami'",
      'id -un',
      "echo '##passwd'",
      'getent passwd',
      "echo '##group'",
      'getent group',
      "echo '##shells'",
      'cat /etc/shells 2>/dev/null',
      "echo '##lastlog'",
      'lastlog 2>/dev/null',
    ].join('\n'),
    { timeoutMs: 45000 },
  );
  if (!base.stdout.trim()) return failure(base);

  const parts = systemParse.sections(base.stdout);
  const users = parse.parsePasswd(parts.passwd);
  const groups = parse.parseGroupFile(parts.group);
  const whoami = (parts.whoami || '').trim();
  const shells = (parts.shells || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('/'));
  const lastlog = parse.parseLastlog(parts.lastlog);
  const groupName = new Map(groups.map((group) => [String(group.gid), group.name]));

  // Reading password status and the sudoers files needs root, so it is a second
  // call: a server without a saved password still gets the account list.
  const probe = password
    ? await ssh.runSudo(server, "passwd -Sa; echo '##sudoers'; cat /etc/sudoers /etc/sudoers.d/* 2>/dev/null; echo '##visudo'; visudo -c 2>&1", {
        password,
        timeoutMs: 45000,
      })
    : await ssh.run(server, "sudo -n sh -c \"passwd -Sa; echo '##sudoers'; cat /etc/sudoers /etc/sudoers.d/* 2>/dev/null; echo '##visudo'; visudo -c 2>&1\"", {
        timeoutMs: 45000,
      });

  const privileged = probe.code === 0;
  const lifted = privileged ? systemParse.sections(probe.stdout) : {};
  const status = privileged ? parse.parsePasswdStatus(probe.stdout) : {};
  const sudoers = privileged ? parse.parseSudoers(lifted.sudoers) : { users: [], groups: [], nopasswd: [] };
  const visudoRaw = privileged ? (lifted.visudo || '').trim() : '';

  const sudoGroup = groups.find((group) => group.name === 'sudo') || groups.find((group) => group.name === 'admin');
  const sudoMembers = new Set([...(sudoGroup ? sudoGroup.members : []), ...sudoers.users]);
  if (sudoers.groups.includes('sudo') && sudoGroup) sudoGroup.members.forEach((member) => sudoMembers.add(member));

  return {
    ok: true,
    whoami,
    sudoAvailable: privileged,
    sudoError: privileged ? null : elevationError(probe),
    shells: shells.length ? shells : ['/bin/bash', '/bin/sh'],
    users: users
      .map((user) => ({
        ...user,
        primaryGroup: groupName.get(String(user.gid)) || String(user.gid),
        status: status[user.name] ? parse.describeStatus(status[user.name]) : 'unknown',
        locked: status[user.name] === 'L',
        lastLogin: Object.prototype.hasOwnProperty.call(lastlog, user.name) ? lastlog[user.name] : null,
        system: user.uid < 1000,
        sudo: sudoMembers.has(user.name),
      }))
      .sort((a, b) => a.uid - b.uid || a.name.localeCompare(b.name)),
    groups: groups
      .map((group) => ({
        ...group,
        members: [...new Set(group.members)].sort(),
        // gid below 1000 or at the nobody end of the range: a group the system
        // ships, not one the user made, so the UI must not offer to remove it.
        system: group.gid < 1000 || group.gid >= 60000,
      }))
      .sort((a, b) => a.gid - b.gid),
    sudo: {
      group: sudoGroup ? sudoGroup.name : null,
      members: [...sudoMembers].sort(),
      nopasswd: sudoers.nopasswd,
      validate: visudoRaw
        ? { ok: !/syntax error|parse error/i.test(visudoRaw), text: visudoRaw }
        : { ok: false, text: 'sudoers could not be read (root is required).' },
    },
  };
}

/* ---------------- guards ---------------- */

async function guardSelf(server, name, action, verb) {
  const self = await selfUser(server);
  if (self && name === self) {
    return `You are connected as ${self}. ${verb} would cut this app off from the server — use another administrator account.`;
  }
  if (name === 'root') return 'The root account is managed on the server itself, not from here.';
  return null;
}

async function guardSystemAccount(server, name) {
  const result = await ssh.run(server, `getent passwd ${ssh.shellQuote(name)}`, { timeoutMs: 20000 });
  if (result.code !== 0 || !result.stdout.trim()) return `There is no account called ${name} on this server.`;
  const uid = Number(result.stdout.split(':')[2]);
  if (Number.isFinite(uid) && uid < 1000) {
    return `${name} is a system account (uid ${uid}) and is not deleted from here.`;
  }
  return null;
}

/* ---------------- users ---------------- */

async function createUser(server, { name, gecos, shell, home, group, password, createHome = true, expiryDays } = {}) {
  const user = String(name || '').trim();
  if (!USERNAME_RE.test(user)) {
    return { ok: false, error: 'A username starts with a letter or underscore and uses lowercase letters, digits, "-" and "_" (max 32).' };
  }
  const exists = await ssh.run(server, `getent passwd ${ssh.shellQuote(user)}`, { timeoutMs: 20000 });
  if (exists.code === 0 && exists.stdout.trim()) return { ok: false, error: `${user} already exists.` };

  const shellPath = String(shell || '/bin/bash').trim();
  const homePath = String(home || `/home/${user}`).trim();
  if (!HOME_RE.test(homePath)) return { ok: false, error: 'The home directory must be an absolute path.' };
  if (password && String(password).length < MIN_PASSWORD) {
    return { ok: false, error: `The password must be at least ${MIN_PASSWORD} characters.` };
  }
  const groupName = String(group || '').trim();
  if (groupName && !GROUP_RE.test(groupName)) return { ok: false, error: 'That is not a group name.' };

  const args = [createHome ? '-m' : '-M', '-s', shellPath, '-d', homePath, '-c', String(gecos || user)];
  if (groupName) args.push('-g', groupName);
  args.push(user);

  const created = await elevated(server, `useradd ${args.map((arg) => ssh.shellQuote(arg)).join(' ')}`, { timeoutMs: 60000 });
  if (created.code !== 0) return { ok: false, error: elevationError(created) };

  if (password) {
    const applied = await setPassword(server, user, password);
    if (!applied.ok) return { ok: false, error: `The account exists but the password was not set: ${applied.error}` };
  }
  if (expiryDays) {
    const days = Number(expiryDays);
    if (Number.isInteger(days) && days > 0) await setExpiry(server, user, days);
  }
  return { ok: true, name: user };
}

async function updateUser(server, { name, gecos, shell, home } = {}) {
  const user = String(name || '').trim();
  if (!USERNAME_RE.test(user)) return { ok: false, error: 'That is not a username.' };

  const args = [];
  if (gecos !== undefined) args.push('-c', String(gecos));
  if (shell) args.push('-s', String(shell));
  if (home) {
    if (!HOME_RE.test(String(home))) return { ok: false, error: 'The home directory must be an absolute path.' };
    args.push('-d', String(home));
  }
  if (!args.length) return { ok: false, error: 'Nothing to change.' };

  const result = await elevated(server, `usermod ${args.map((arg) => ssh.shellQuote(arg)).join(' ')} ${ssh.shellQuote(user)}`, {
    timeoutMs: 60000,
  });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, name: user };
}

async function deleteUser(server, { name, removeHome = false } = {}) {
  const user = String(name || '').trim();
  if (!USERNAME_RE.test(user)) return { ok: false, error: 'That is not a username.' };

  const selfReason = await guardSelf(server, user, 'delete', `Deleting ${user}`);
  if (selfReason) return { ok: false, error: selfReason };
  const systemReason = await guardSystemAccount(server, user);
  if (systemReason) return { ok: false, error: systemReason };

  const result = await elevated(server, `userdel ${removeHome ? '-r ' : ''}${ssh.shellQuote(user)}`, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, name: user };
}

async function setLocked(server, name, locked) {
  const user = String(name || '').trim();
  if (!USERNAME_RE.test(user)) return { ok: false, error: 'That is not a username.' };

  if (locked) {
    const selfReason = await guardSelf(server, user, 'lock', `Locking ${user}`);
    if (selfReason) return { ok: false, error: selfReason };
  }

  const result = await elevated(server, `usermod ${locked ? '-L' : '-U'} ${ssh.shellQuote(user)}`, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, name: user, locked };
}

async function setPassword(server, name, password) {
  const user = String(name || '').trim();
  if (!USERNAME_RE.test(user)) return { ok: false, error: 'That is not a username.' };
  const secret = String(password || '');
  if (secret.length < MIN_PASSWORD) return { ok: false, error: `The password must be at least ${MIN_PASSWORD} characters.` };

  // base64 on stdin: the password itself never appears in a command line or in
  // the output of anything the app shows.
  const payload = Buffer.from(`${user}:${secret}`, 'utf8').toString('base64');
  const result = await elevated(server, `echo ${ssh.shellQuote(payload)} | base64 -d | chpasswd`, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, name: user };
}

/** `chage -M <days>`: how long a password may live before it must change. */
async function setExpiry(server, name, days) {
  const user = String(name || '').trim();
  if (!USERNAME_RE.test(user)) return { ok: false, error: 'That is not a username.' };
  const value = Number(days);
  if (!Number.isInteger(value) || value < 0 || value > 99999) {
    return { ok: false, error: 'Password expiry is a number of days between 0 and 99999.' };
  }
  const result = await elevated(server, `chage -M ${value} ${ssh.shellQuote(user)}`, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, name: user, days: value };
}

/* ---------------- ssh keys ---------------- */

async function homeOf(server, name) {
  const result = await ssh.run(server, `getent passwd ${ssh.shellQuote(name)}`, { timeoutMs: 20000 });
  if (result.code !== 0 || !result.stdout.trim()) return null;
  return result.stdout.split(':')[5] || null;
}

async function sshKeys(server, name) {
  const user = String(name || '').trim();
  if (!USERNAME_RE.test(user)) return { ok: false, error: 'That is not a username.' };
  const home = await homeOf(server, user);
  if (!home) return { ok: false, error: `There is no account called ${user}.` };

  const result = await elevated(server, `cat ${ssh.shellQuote(`${home}/.ssh/authorized_keys`)} 2>&1`, { timeoutMs: 30000 });
  const text = (result.stdout || '').trim();
  if (result.code !== 0) {
    if (/no such file|not found/i.test(text)) return { ok: true, name: user, keys: [] };
    return { ok: false, error: elevationError(result) };
  }
  const keys = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const parts = line.split(/\s+/);
      return {
        line,
        type: parts[0],
        comment: parts.slice(2).join(' '),
        fingerprint: `${parts[1] ? `${parts[1].slice(0, 16)}…` : ''}`,
      };
    });
  return { ok: true, name: user, keys };
}

async function addSshKey(server, name, key) {
  const user = String(name || '').trim();
  const text = String(key || '').trim().replace(/\s+/g, ' ');
  if (!USERNAME_RE.test(user)) return { ok: false, error: 'That is not a username.' };
  if (!KEY_RE.test(text)) return { ok: false, error: 'That is not an OpenSSH public key (ssh-ed25519, ssh-rsa, ecdsa-sha2-…).' };

  const home = await homeOf(server, user);
  if (!home) return { ok: false, error: `There is no account called ${user}.` };
  const dir = `${home}/.ssh`;
  const file = `${dir}/authorized_keys`;
  const payload = Buffer.from(`${text}\n`, 'utf8').toString('base64');

  const command = [
    `mkdir -p ${ssh.shellQuote(dir)}`,
    `touch ${ssh.shellQuote(file)}`,
    `echo ${ssh.shellQuote(payload)} | base64 -d >> ${ssh.shellQuote(file)}`,
    `chmod 700 ${ssh.shellQuote(dir)}`,
    `chmod 600 ${ssh.shellQuote(file)}`,
    `chown -R ${ssh.shellQuote(`${user}:`)} ${ssh.shellQuote(dir)}`,
  ].join(' && ');

  const result = await elevated(server, command, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, name: user };
}

async function removeSshKey(server, name, key) {
  const user = String(name || '').trim();
  const text = String(key || '').trim();
  if (!USERNAME_RE.test(user)) return { ok: false, error: 'That is not a username.' };
  if (!text) return { ok: false, error: 'Which key should be removed?' };

  const home = await homeOf(server, user);
  if (!home) return { ok: false, error: `There is no account called ${user}.` };
  const file = `${home}/.ssh/authorized_keys`;
  const pattern = Buffer.from(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'utf8').toString('base64');

  // Matching the whole line, not a substring: one key must never take another
  // key's comment with it.
  const command = [
    `test -f ${ssh.shellQuote(file)}`,
    `pattern=$(echo ${ssh.shellQuote(pattern)} | base64 -d)`,
    `tmp=$(mktemp)`,
    `grep -vxF -- "$pattern" ${ssh.shellQuote(file)} > "$tmp" || true`,
    `cat "$tmp" > ${ssh.shellQuote(file)}`,
    `rm -f "$tmp"`,
  ].join(' && ');

  const result = await elevated(server, command, { timeoutMs: 60000 });
  if (result.code !== 0) {
    if (/no such file/i.test(`${result.stdout}${result.stderr}`)) return { ok: true, name: user };
    return { ok: false, error: elevationError(result) };
  }
  return { ok: true, name: user };
}

/* ---------------- groups ---------------- */

/**
 * A group the system shipped cannot be renamed or removed from here: `sudo`
 * carries the privilege this app uses, and `nogroup` (65534) backs everything
 * that owns no files.
 */
async function guardSystemGroup(server, name) {
  if (['sudo', 'admin', 'root', 'nogroup'].includes(name)) return `${name} is a system group and stays as it is.`;
  const info = await ssh.run(server, `getent group ${ssh.shellQuote(name)}`, { timeoutMs: 20000 });
  if (info.code !== 0) return `There is no group called ${name} on this server.`;
  const gid = Number((String(info.stdout).split(':')[2] || '').trim());
  if (Number.isFinite(gid) && (gid < 1000 || gid >= 60000)) {
    return `${name} is a system group (gid ${gid}) and stays as it is.`;
  }
  return null;
}

async function createGroup(server, { name } = {}) {
  const group = String(name || '').trim();
  if (!GROUP_RE.test(group)) return { ok: false, error: 'A group name starts with a letter or underscore and uses lowercase letters, digits, "-" and "_".' };
  const result = await elevated(server, `groupadd ${ssh.shellQuote(group)}`, { timeoutMs: 30000 });
  if (result.code !== 0) {
    if (/already exists/i.test(`${result.stdout}${result.stderr}`)) return { ok: false, error: `The group ${group} already exists.` };
    return { ok: false, error: elevationError(result) };
  }
  return { ok: true, name: group };
}

async function renameGroup(server, { name, newName } = {}) {
  const group = String(name || '').trim();
  const next = String(newName || '').trim();
  if (!GROUP_RE.test(group) || !GROUP_RE.test(next)) return { ok: false, error: 'That is not a group name.' };
  const systemReason = await guardSystemGroup(server, group);
  if (systemReason) return { ok: false, error: systemReason };
  const result = await elevated(server, `groupmod -n ${ssh.shellQuote(next)} ${ssh.shellQuote(group)}`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, name: next };
}

async function deleteGroup(server, { name } = {}) {
  const group = String(name || '').trim();
  if (!GROUP_RE.test(group)) return { ok: false, error: 'That is not a group name.' };
  const systemReason = await guardSystemGroup(server, group);
  if (systemReason) return { ok: false, error: systemReason };

  const members = await ssh.run(server, `getent group ${ssh.shellQuote(group)}`, { timeoutMs: 20000 });
  if (members.code === 0 && members.stdout.trim()) {
    const listed = (members.stdout.trim().split(':')[3] || '').split(',').filter(Boolean);
    if (listed.length) return { ok: false, error: `${group} still has ${listed.length} member(s): ${listed.join(', ')}.` };
  }

  const result = await elevated(server, `groupdel ${ssh.shellQuote(group)}`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, name: group };
}

async function addMember(server, { group, name } = {}) {
  const target = String(group || '').trim();
  const user = String(name || '').trim();
  if (!GROUP_RE.test(target) || !USERNAME_RE.test(user)) return { ok: false, error: 'Pick a real group and a real account.' };
  const result = await elevated(server, `usermod -aG ${ssh.shellQuote(target)} ${ssh.shellQuote(user)}`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, group: target, name: user };
}

async function removeMember(server, { group, name } = {}) {
  const target = String(group || '').trim();
  const user = String(name || '').trim();
  if (!GROUP_RE.test(target) || !USERNAME_RE.test(user)) return { ok: false, error: 'Pick a real group and a real account.' };
  if (target === 'sudo' || target === 'admin') {
    // Losing the last sudo member would lock everybody out of sudo.
    const members = await ssh.run(server, `getent group ${ssh.shellQuote(target)}`, { timeoutMs: 20000 });
    const listed = members.code === 0 ? (members.stdout.trim().split(':')[3] || '').split(',').filter(Boolean) : [];
    if (listed.length <= 1) return { ok: false, error: `${target} would be left with no members — sudo access would be lost.` };
  }
  const result = await elevated(server, `gpasswd -d ${ssh.shellQuote(user)} ${ssh.shellQuote(target)}`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, group: target, name: user };
}

/* ---------------- sudo ---------------- */

/**
 * Both groups root can come from, in one round trip. A server can have either
 * or both: Ubuntu ships `sudo`, older Debian hands used `admin`, and an account
 * in the second one is every bit as privileged as the first.
 */
async function privilegeGroups(server) {
  const result = await ssh.run(server, 'getent group sudo; getent group admin', { timeoutMs: 20000 });
  return sudoPlan.parseGroupLines(result.stdout);
}

/**
 * `/etc/sudoers.d/<user>` grants its own privilege, apart from any group.
 * Returns null when the question could not be asked (no root), which is not the
 * same as "there is no file": guessing here would report a demotion that never
 * happened.
 */
async function sudoDropIn(server, user) {
  const path = `/etc/sudoers.d/${user}`;
  const result = await elevated(server, `test -f ${ssh.shellQuote(path)} && echo yes || echo no`, { timeoutMs: 20000 });
  if (/\byes\b/.test(result.stdout)) return true;
  if (/\bno\b/.test(result.stdout)) return false;
  return null;
}

async function grantSudo(server, name) {
  const user = String(name || '').trim();
  if (!USERNAME_RE.test(user)) return { ok: false, error: 'That is not a username.' };

  const wanted = sudoPlan.planGrant({ groups: await privilegeGroups(server), user });
  if (!wanted.ok) return wanted;
  if (!wanted.changed) return { ok: true, name: user, group: wanted.group, already: true };

  const result = await elevated(
    server,
    `usermod -aG ${ssh.shellQuote(wanted.group)} ${ssh.shellQuote(user)}`,
    { timeoutMs: 30000 },
  );
  if (result.code !== 0) return { ok: false, error: elevationError(result) };

  // usermod can answer 0 and still leave the account where it was (a read-only
  // /etc, a group file replaced underneath). Ask the server, not the exit code.
  const after = sudoPlan.planGrant({ groups: await privilegeGroups(server), user });
  if (after.changed) {
    return { ok: false, error: `${user} is still not in ${wanted.group} after the change. Check /etc/group on the server.` };
  }
  return { ok: true, name: user, group: wanted.group };
}

async function revokeSudo(server, name) {
  const user = String(name || '').trim();
  if (!USERNAME_RE.test(user)) return { ok: false, error: 'That is not a username.' };

  const selfReason = await guardSelf(server, user, 'revoke-sudo', `Removing sudo from ${user}`);
  if (selfReason) return { ok: false, error: selfReason };

  const before = await privilegeGroups(server);
  const dropInPath = `/etc/sudoers.d/${user}`;
  const dropIn = await sudoDropIn(server, user);
  if (dropIn === null) {
    return { ok: false, error: 'Reading /etc/sudoers.d needs root. Save the sudo password for this server in Settings → Servers.' };
  }
  const wanted = sudoPlan.planRevoke({ groups: before, user, dropIn });
  if (!wanted.ok) return wanted;
  // Nothing on the server gives this account root. Reporting a completed
  // demotion here was the silent failure the account panel used to show.
  if (!wanted.changed) return { ok: true, name: user, already: true, changed: false, group: before[0] ? before[0].name : 'sudo' };

  const quote = ssh.shellQuote.bind(ssh);
  for (const group of wanted.groups) {
    const result = await elevated(server, `gpasswd -d ${quote(user)} ${quote(group)}`, { timeoutMs: 30000 });
    if (result.code !== 0) return { ok: false, error: elevationError(result) };
  }
  if (wanted.dropIn) {
    const removed = await elevated(server, `rm -f ${quote(dropInPath)} && visudo -c`, { timeoutMs: 30000 });
    if (removed.code !== 0) {
      return { ok: false, error: `The group membership was changed but ${dropInPath} could not be removed: ${reason(removed)}` };
    }
  }

  // Verify instead of trusting the exit code: a write that did not land would
  // otherwise leave the interface promising a standard account that can still
  // run anything as root.
  const left = await sudoDropIn(server, user);
  const still = sudoPlan.holdsPrivilege({
    groups: await privilegeGroups(server),
    user,
    dropIn: left === true || left === null,
  });
  if (still) {
    return {
      ok: false,
      error: `${user} still has root access after the change. Look at /etc/group and /etc/sudoers.d on the server.`,
    };
  }
  return { ok: true, name: user, groups: wanted.groups, changed: true };
}

async function validateSudoers(server) {
  const result = await elevated(server, 'visudo -c', { timeoutMs: 30000 });
  if (result.code !== 0) {
    const text = `${result.stdout}${result.stderr}`.trim();
    // visudo reports a broken file with exit 1; anything else is an access problem.
    if (/syntax error|parse error|unknown user|aliased to undefined/i.test(text)) {
      return { ok: false, error: text.split(/\r?\n/).filter(Boolean).slice(-3).join(' '), text };
    }
    return { ok: false, error: elevationError(result) };
  }
  return { ok: true, text: `${result.stdout}${result.stderr}`.trim() };
}

module.exports = {
  accounts,
  createUser,
  updateUser,
  deleteUser,
  setLocked,
  setPassword,
  setExpiry,
  sshKeys,
  addSshKey,
  removeSshKey,
  createGroup,
  renameGroup,
  deleteGroup,
  addMember,
  removeMember,
  grantSudo,
  revokeSudo,
  validateSudoers,
};
