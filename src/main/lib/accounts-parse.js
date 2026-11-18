/**
 * Parsing for the account module. Everything here is pure: the ssh side lives in
 * accounts.js, so the shapes can be reasoned about (and later tested) alone.
 */

/** `getent passwd`: name:passwd:uid:gid:gecos:home:shell */
function parsePasswd(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && line.includes(':'))
    .map((line) => {
      const fields = line.split(':');
      if (fields.length < 7) return null;
      return {
        name: fields[0],
        uid: Number(fields[2]),
        gid: Number(fields[3]),
        gecos: (fields[4] || '').split(',')[0],
        home: fields[5],
        shell: fields[6],
      };
    })
    .filter(Boolean);
}

/** `getent group`: name:passwd:gid:member1,member2 */
function parseGroupFile(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && line.includes(':'))
    .map((line) => {
      const fields = line.split(':');
      if (fields.length < 3) return null;
      return {
        name: fields[0],
        gid: Number(fields[2]),
        members: (fields[3] || '')
          .split(',')
          .map((member) => member.trim())
          .filter(Boolean),
      };
    })
    .filter(Boolean);
}

/** `passwd -Sa`: name status lastchange min max warn inactive (status is L, P or NP). */
function parsePasswdStatus(text) {
  const status = {};
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const match = /^(\S+)\s+(L|P|NP|PS)\s/.exec(line.trim());
      if (match) status[match[1]] = match[2];
    });
  return status;
}

/** A status letter as something a person can read. */
function describeStatus(letter) {
  if (letter === 'P' || letter === 'PS') return 'password set';
  if (letter === 'L') return 'locked';
  if (letter === 'NP') return 'no password';
  return 'unknown';
}

/**
 * `lastlog`: one row per account, columns filled in by spaces, and the row
 * "**Never logged in**" when there is nothing to show.
 */
function parseLastlog(text) {
  const out = {};
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed || /^Username\s+Port/i.test(trimmed)) return;
      if (/\*\*Never logged in\*\*/i.test(trimmed)) {
        out[trimmed.split(/\s{2,}/)[0]] = null;
        return;
      }
      const name = /^(\S+)/.exec(trimmed);
      if (!name) return;
      const rest = trimmed.slice(name[1].length).trim();
      // The date is the last 5+ words; anything before it is port and origin.
      const date = /(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+[+-]\d{4}\s+\d{4})$/.exec(rest);
      out[name[1]] = date ? date[1].trim() : rest || null;
    });
  return out;
}

/**
 * Usernames with a sudo rule, from /etc/sudoers and /etc/sudoers.d/*.
 * Group rules (`%sudo ALL=...`) are returned separately: they say which group
 * carries the privilege, not who is in it.
 */
function parseSudoers(text) {
  const users = new Set();
  const groups = new Set();
  const nopasswd = new Set();
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('@')) return;
      const match = /^([^=\s]+)\s+.*ALL\s*=\s*(\([^)]*\))?\s*(NOPASSWD:\s*)?ALL/i.exec(trimmed);
      if (!match) return;
      const subject = match[1];
      if (subject.startsWith('%')) groups.add(subject.slice(1));
      else if (subject !== 'ALL') users.add(subject);
      if (match[3]) nopasswd.add(subject.startsWith('%') ? subject.slice(1) : subject);
    });
  return { users: [...users], groups: [...groups], nopasswd: [...nopasswd] };
}

module.exports = {
  parsePasswd,
  parseGroupFile,
  parsePasswdStatus,
  describeStatus,
  parseLastlog,
  parseSudoers,
};
