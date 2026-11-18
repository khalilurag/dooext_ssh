'use strict';

/**
 * "Make administrator" / "Make standard", decided without touching a server.
 *
 * A privilege change is the one place where reporting success without having
 * changed anything is dangerous: the account keeps root and the interface says
 * it does not. So the decision here is pure — parse what `getent` printed,
 * decide what has to run, and let the caller verify the machine afterwards with
 * `holdsPrivilege()` before it claims anything.
 */

const PRIVILEGE_GROUPS = ['sudo', 'admin'];

/**
 * `getent group sudo; getent group admin` → `[{ name, members }]`.
 * A group with no members still comes back, because "the group exists and is
 * empty" and "the group does not exist" have different answers.
 */
function parseGroupLines(text) {
  const groups = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(':');
    if (!parts[0] || parts.length < 3) continue;
    const members = String(parts[3] || '')
      .split(',')
      .map((member) => member.trim())
      .filter(Boolean);
    groups.push({ name: parts[0], members });
  }
  return groups;
}

/** Groups that actually grant root, in the order the server listed them. */
function privilegeGroups(groups) {
  return (groups || []).filter((group) => group && PRIVILEGE_GROUPS.includes(group.name));
}

/** The privilege groups whose member list names `user`. */
function holders(groups, user) {
  return (groups || [])
    .filter((group) => group && (group.members || []).includes(user))
    .map((group) => group.name);
}

/** Granting: which group to add, and whether there is anything to do. */
function planGrant({ groups = [], user, preferred = 'sudo' } = {}) {
  if (!user) return { ok: false, error: 'Pick an account first.' };
  const already = holders(groups, user);
  const existing = privilegeGroups(groups)[0];
  const group = existing ? existing.name : preferred;
  if (already.length) return { ok: true, changed: false, already, group: already[0] };
  return { ok: true, changed: true, already: [], group };
}

/**
 * Revoking: every group to leave, whether the sudoers drop-in has to go, or the
 * honest answer that this account has no privilege to take away.
 */
function planRevoke({ groups = [], user, dropIn = false } = {}) {
  if (!user) return { ok: false, error: 'Pick an account first.' };
  const held = (groups || []).filter((group) => group && (group.members || []).includes(user));
  if (!held.length && !dropIn) {
    return { ok: true, changed: false, nothing: true, groups: [], dropIn: false };
  }
  for (const group of held) {
    if ((group.members || []).length <= 1) {
      return { ok: false, error: `${group.name} would be left with no members — root access would be lost.` };
    }
  }
  return { ok: true, changed: true, nothing: false, groups: held.map((group) => group.name), dropIn: Boolean(dropIn) };
}

/** What the server says now: still able to run commands as root? */
function holdsPrivilege({ groups = [], user, dropIn = false } = {}) {
  return Boolean(dropIn) || holders(groups, user).length > 0;
}

module.exports = {
  PRIVILEGE_GROUPS,
  parseGroupLines,
  privilegeGroups,
  holders,
  planGrant,
  planRevoke,
  holdsPrivilege,
};
