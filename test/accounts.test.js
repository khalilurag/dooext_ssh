'use strict';

/**
 * Regression cover for "Make standard" in the account panel.
 *
 * The live failure was silent: the panel closed with "X is now a standard
 * account." while the account could still run commands as root. The backend
 * reported success whenever the group listing did not name the account, which
 * is exactly the case where it had nothing to remove — a no-op dressed up as a
 * change. These tests pin the decision so that can never be reported as success
 * again, and cover the second hole: an account made an administrator through the
 * `admin` group (Ubuntu's older name) was never removed from it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const plan = require('../src/main/lib/sudo-plan');

function output(rows) {
  return rows.map(([name, members]) => `${name}:x:27:${members.join(',')}`).join('\n');
}

test('group output is parsed with members, empty groups included', () => {
  const groups = plan.parseGroupLines(`${output([['sudo', ['unfadmin', 'dooextprobe']], ['admin', []]])}\n`);
  assert.deepEqual(groups, [
    { name: 'sudo', members: ['unfadmin', 'dooextprobe'] },
    { name: 'admin', members: [] },
  ]);
  assert.deepEqual(plan.privilegeGroups(groups).map((group) => group.name), ['sudo', 'admin']);
});

test('a demotion of an account that is not in any privilege group is not a change', () => {
  // The panel believed the account was an administrator; the server does not
  // agree. Reporting "changed" here was the bug: nothing ran, nothing changed.
  const groups = plan.parseGroupLines(output([['sudo', ['unfadmin']], ['admin', []]]));
  const result = plan.planRevoke({ groups, user: 'dooextprobe', dropIn: false });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(result.nothing, true);
  assert.deepEqual(result.groups, []);
});

test('a demotion removes the account from sudo and from the older admin group', () => {
  const groups = plan.parseGroupLines(output([['sudo', ['unfadmin', 'dooextprobe']], ['admin', ['unfadmin', 'dooextprobe']]]));
  const result = plan.planRevoke({ groups, user: 'dooextprobe' });
  assert.equal(result.changed, true);
  assert.deepEqual(result.groups, ['sudo', 'admin']);
});

test('a sudoers drop-in is removed even when the account left the group', () => {
  const groups = plan.parseGroupLines(output([['sudo', ['unfadmin']]]));
  const result = plan.planRevoke({ groups, user: 'dooextprobe', dropIn: true });
  assert.equal(result.changed, true);
  assert.equal(result.dropIn, true);
  assert.deepEqual(result.groups, []);
});

test('the last member of a privilege group is refused', () => {
  const groups = plan.parseGroupLines(output([['sudo', ['unfadmin']]]));
  const result = plan.planRevoke({ groups, user: 'unfadmin' });
  assert.equal(result.ok, false);
  assert.match(result.error, /would be left with no members/);
});

test('a second group that would be emptied is refused too, even when sudo has others', () => {
  const groups = plan.parseGroupLines(output([['sudo', ['unfadmin', 'dooextprobe']], ['admin', ['dooextprobe']]]));
  const result = plan.planRevoke({ groups, user: 'dooextprobe' });
  assert.equal(result.ok, false);
  assert.match(result.error, /^admin would be left/);
});

test('granting picks the group the server has and skips a needless change', () => {
  const empty = plan.parseGroupLines(output([['admin', []]]));
  assert.deepEqual(plan.planGrant({ groups: empty, user: 'dooextprobe' }), {
    ok: true,
    changed: true,
    already: [],
    group: 'admin',
  });
  const granted = plan.parseGroupLines(output([['sudo', ['unfadmin', 'dooextprobe']]]));
  const again = plan.planGrant({ groups: granted, user: 'dooextprobe' });
  assert.equal(again.changed, false);
  assert.deepEqual(again.already, ['sudo']);
});

test('verification sees privilege that is still there', () => {
  const groups = plan.parseGroupLines(output([['sudo', ['unfadmin', 'dooextprobe']]]));
  assert.equal(plan.holdsPrivilege({ groups, user: 'dooextprobe' }), true);
  assert.equal(plan.holdsPrivilege({ groups, user: 'dooextprobe', dropIn: true }), true);
  const removed = plan.parseGroupLines(output([['sudo', ['unfadmin']]]));
  assert.equal(plan.holdsPrivilege({ groups: removed, user: 'dooextprobe' }), false);
});
