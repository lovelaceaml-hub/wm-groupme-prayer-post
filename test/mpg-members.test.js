'use strict';

/* Tests for functions/mpg-members.js with an in-memory fake Firestore.
   Run from the repository root (after npm ci --prefix functions):
     node --test test/
   Every person, PIN and link here is made up. Nothing touches a real project. */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { beforeEach, describe, it } = require('node:test');
const { FakeFirestore, deleteField } = require('./fake-firestore');
const { createHandlers, settingProblem } = require('../functions/mpg-members');

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const DAY = 24 * 60 * 60 * 1000;
const SHEET = 'https://docs.google.com/spreadsheets/d/e/fake-id/pub?gid=1&single=true&output=csv';

let db, clock, h, sheets;
const call = (fn, uid, data) => h[fn]({ auth: uid ? { uid } : undefined, data });
const member = (uid, data) => call('member', uid, data);
const admin = (uid, data) => call('admin', uid, data);
const NEW_ADMIN = '135790';
// Unlock with the old public 4-digit PIN, then choose the new 6-digit one.
async function adminReady(uid) {
  await admin(uid, { action: 'unlock', pin: '4321' });
  await admin(uid, { action: 'changePin', pin: NEW_ADMIN });
}
const rejectsWith = (promise, code, re) => assert.rejects(promise, e => e.code === code && (!re || re.test(e.message)));

beforeEach(() => {
  clock = Date.UTC(2099, 0, 10, 15);
  sheets = {};
  db = new FakeFirestore({
    'mpg_members/pat-example': { name: 'Pat Example', team: 'Team 1', role: 'member', active: true, pinHash: '', attended: {}, attendedZoom: {} },
    'mpg_members/sam-sample': { name: 'Sam Sample', team: 'Team 2', role: 'member', active: true, pinHash: sha('sam-sample:111111'), pinSetAt: 5, attended: {}, attendedZoom: { '2099-01-06': true } },
    'mpg_members/lee-leader': { name: 'Lee Leader', team: 'Leadership', role: 'member', active: true, pinHash: '', attended: {}, attendedZoom: {} },
    'mpg_app/settings': { zoomUrl: 'https://us06web.zoom.us/j/1', scheduleCsvUrl: '', pwpCsvUrl: '', rosterCsvUrl: SHEET + '&r', attendanceCsvUrl: SHEET + '&a', adminPinHash: sha('admin:4321') },
    'mpg_schedule/2099-01-05': { date: '2099-01-05', host: 'B. Pat Example' },
    'mpg_schedule/2099-01-06': { date: '2099-01-06', host: 'S. Sam Sample' },
    'mpg_schedule/2099-01-07': { date: '2099-01-07', host: 'PRAY DAILY APP' },
    'mpg_schedule/2099-01-08': { date: '2099-01-08', host: 'B. Pat Example' },
    'mpg_overrides/2099-01-08': { date: '2099-01-08', host: 'PRAY DAILY APP' }
  });
  h = createHandlers({
    db,
    deleteField,
    now: () => clock,
    fetchImpl: async url => {
      if (!(url in sheets)) return new Response('missing', { status: 404 });
      return new Response(sheets[url]);
    }
  });
});

describe('who is asking', () => {
  it('refuses calls with no sign-in', async () => {
    await rejectsWith(member(null, { action: 'verifyPin', slug: 'pat-example', pin: '123456' }), 'unauthenticated');
    await rejectsWith(admin(null, { action: 'unlock', pin: '4321' }), 'unauthenticated');
  });

  it('ignores a role, name or PIN hash the browser sends', async () => {
    await rejectsWith(admin('dev-1', { action: 'saveSetting', key: 'zoomUrl', value: 'https://zoom.us/j/2', admin: true, adminPinHash: sha('admin:4321') }), 'permission-denied', /Manage is locked/);
    await rejectsWith(member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-05', attended: true, pinHash: sha('sam-sample:111111') }), 'permission-denied', /Enter your PIN again/);
    assert.deepEqual(db.data('mpg_members/sam-sample').attended, {});
  });
});

describe('member PINs', () => {
  it('a first PIN is stored as a private scrypt hash and unlocks this device only', async () => {
    assert.deepEqual(await member('dev-1', { action: 'createPin', slug: 'pat-example', pin: '246810' }), { ok: true });
    const record = db.data('mpg_pins/pat-example');
    assert.equal(record.algo, 'scrypt');
    assert.notEqual(record.hash, sha('pat-example:246810'));
    const pub = db.data('mpg_members/pat-example');
    assert.equal(pub.pinHash, '');
    assert.equal(pub.hasPin, true);
    assert.equal(db.data('mpg_sessions/dev-1').member, 'pat-example');
    await member('dev-1', { action: 'markAttendance', slug: 'pat-example', date: '2099-01-05', attended: true });
    await rejectsWith(member('dev-2', { action: 'markAttendance', slug: 'pat-example', date: '2099-01-05', attended: true }), 'permission-denied');
  });

  it('a second first-PIN is refused, so nobody can replace a PIN that way', async () => {
    await member('dev-1', { action: 'createPin', slug: 'pat-example', pin: '246810' });
    await rejectsWith(member('dev-2', { action: 'createPin', slug: 'pat-example', pin: '000000' }), 'already-exists');
    await rejectsWith(member('dev-2', { action: 'createPin', slug: 'sam-sample', pin: '000000' }), 'already-exists');
    await rejectsWith(member('dev-2', { action: 'createPin', slug: 'nobody-here', pin: '000000' }), 'not-found');
  });

  it('checks PIN format', async () => {
    await rejectsWith(member('dev-1', { action: 'createPin', slug: 'pat-example', pin: '12345' }), 'invalid-argument', /6 digits/);
    await rejectsWith(member('dev-1', { action: 'verifyPin', slug: '../x', pin: '123456' }), 'invalid-argument');
  });

  it('an old SHA-256 PIN still works once and is replaced by a private scrypt hash', async () => {
    assert.deepEqual(await member('dev-1', { action: 'verifyPin', slug: 'sam-sample', pin: '111111' }), { ok: true });
    assert.equal(db.data('mpg_pins/sam-sample').algo, 'scrypt');
    assert.equal(db.data('mpg_members/sam-sample').pinHash, '');
    assert.equal(db.data('mpg_members/sam-sample').hasPin, true);
    await member('dev-2', { action: 'verifyPin', slug: 'sam-sample', pin: '111111' });
  });

  it('five wrong PINs lock that profile for 15 minutes', async () => {
    await rejectsWith(member('dev-1', { action: 'verifyPin', slug: 'sam-sample', pin: '000001' }), 'permission-denied', /4 tries left/);
    for (let i = 2; i <= 4; i++) await rejectsWith(member('dev-' + i, { action: 'verifyPin', slug: 'sam-sample', pin: '00000' + i }), 'permission-denied');
    await rejectsWith(member('dev-5', { action: 'verifyPin', slug: 'sam-sample', pin: '000005' }), 'permission-denied', /wait 15 minutes/);
    // Even the right PIN, from a fresh device, waits out the lock.
    await rejectsWith(member('dev-6', { action: 'verifyPin', slug: 'sam-sample', pin: '111111' }), 'resource-exhausted', /Wait 15 minutes/);
    clock += 16 * 60 * 1000;
    assert.deepEqual(await member('dev-6', { action: 'verifyPin', slug: 'sam-sample', pin: '111111' }), { ok: true });
    assert.equal(db.data('mpg_limits/member-sam-sample'), undefined);
  });

  it('the PIN records, sessions and counters live outside the public member list', async () => {
    await member('dev-1', { action: 'createPin', slug: 'pat-example', pin: '246810' });
    const pub = JSON.stringify(db.data('mpg_members/pat-example'));
    assert.ok(!pub.includes(db.data('mpg_pins/pat-example').hash));
    assert.ok(!pub.includes(db.data('mpg_pins/pat-example').salt));
  });
});

describe('a pinHash written by a browser before the rules release', () => {
  it('cannot take over a member whose PIN is already private', async () => {
    await member('owner', { action: 'createPin', slug: 'pat-example', pin: '246810' });
    // What the old first-PIN rule still allows: any browser sets pinHash when it is empty.
    await db.collection('mpg_members').doc('pat-example').update({ pinHash: sha('pat-example:999999'), pinSetAt: 1 });
    await rejectsWith(member('intruder', { action: 'verifyPin', slug: 'pat-example', pin: '999999' }), 'permission-denied', /Wrong PIN/);
    await rejectsWith(member('intruder', { action: 'createPin', slug: 'pat-example', pin: '999999' }), 'already-exists');
    const before = db.data('mpg_pins/pat-example');
    await adminReady('admin-dev'); // runs the member hash move
    assert.deepEqual(db.data('mpg_pins/pat-example'), before);
    assert.equal(db.data('mpg_members/pat-example').pinHash, '');
    await member('owner', { action: 'verifyPin', slug: 'pat-example', pin: '246810' });
  });
});

describe('tap-to-mark attendance', () => {
  beforeEach(async () => { await member('dev-1', { action: 'verifyPin', slug: 'sam-sample', pin: '111111' }); });

  it('marks and unmarks a gathering day for the unlocked member only', async () => {
    await member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-05', attended: true });
    assert.deepEqual(db.data('mpg_members/sam-sample').attended, { '2099-01-05': true });
    await member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-05', attended: false });
    assert.deepEqual(db.data('mpg_members/sam-sample').attended, {});
    await rejectsWith(member('dev-1', { action: 'markAttendance', slug: 'pat-example', date: '2099-01-05', attended: true }), 'permission-denied');
  });

  it('refuses days with no gathering, Zoom-recorded days and bad dates', async () => {
    await rejectsWith(member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-07', attended: true }), 'failed-precondition', /no gathering/);
    await rejectsWith(member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-08', attended: true }), 'failed-precondition', /no gathering/);
    await rejectsWith(member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-09', attended: true }), 'failed-precondition');
    await rejectsWith(member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-06', attended: true }), 'failed-precondition', /Zoom/);
    await rejectsWith(member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-02-30', attended: true }), 'invalid-argument');
    await rejectsWith(member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-05', attended: 'yes' }), 'invalid-argument');
  });

  it('switching profile on the device ends the member session', async () => {
    await member('dev-1', { action: 'signOut' });
    await rejectsWith(member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-05', attended: true }), 'permission-denied');
  });
});

describe('admin', () => {
  it('the old public admin PIN unlocks only far enough to choose a new 6-digit PIN', async () => {
    assert.deepEqual(await admin('admin-dev', { action: 'unlock', pin: '4321' }), { ok: true, mustChange: true, moved: 0 });
    const settings = db.data('mpg_app/settings');
    assert.equal('adminPinHash' in settings, false);
    assert.equal(settings.adminPinSet, true);
    assert.equal(db.data('mpg_private/adminPin').mustChange, true);
    // Nothing moves and nothing else is allowed until a new PIN is chosen.
    assert.equal(db.data('mpg_members/sam-sample').pinHash, sha('sam-sample:111111'));
    for (const data of [{ action: 'saveSetting', key: 'zoomUrl', value: 'https://zoom.us/j/2' }, { action: 'resetMemberPin', slug: 'sam-sample' }, { action: 'syncRoster' }]) {
      await rejectsWith(admin('admin-dev', data), 'failed-precondition', /Choose a new 6-digit admin PIN/);
    }
    await assert.rejects(admin('admin-dev', { action: 'syncRoster' }), e => e.details && e.details.mustChange === true);
    // Unlocking again (another device, or later) still asks for the change.
    assert.equal((await admin('laptop', { action: 'unlock', pin: '4321' })).mustChange, true);
    await rejectsWith(admin('admin-dev', { action: 'changePin', pin: '8642' }), 'invalid-argument', /6 digits/);
    assert.deepEqual(await admin('admin-dev', { action: 'changePin', pin: NEW_ADMIN }), { ok: true, moved: 1 });
    assert.equal('mustChange' in db.data('mpg_private/adminPin'), false);
    assert.equal(db.data('mpg_members/sam-sample').pinHash, '');
    assert.equal(db.data('mpg_pins/sam-sample').algo, 'sha256-legacy');
    await admin('admin-dev', { action: 'saveSetting', key: 'zoomUrl', value: 'https://zoom.us/j/2' });
    // The old 4-digit PIN no longer opens Manage; the new one does, with no change step.
    await rejectsWith(admin('laptop', { action: 'unlock', pin: '4321' }), 'permission-denied', /Wrong PIN/);
    assert.deepEqual(await admin('laptop', { action: 'unlock', pin: NEW_ADMIN }), { ok: true, mustChange: false, moved: 0 });
    // The member's old PIN keeps working after the move.
    assert.deepEqual(await member('dev-1', { action: 'verifyPin', slug: 'sam-sample', pin: '111111' }), { ok: true });
    assert.equal(db.data('mpg_pins/sam-sample').algo, 'scrypt');
  });

  it('a new admin PIN cannot be the current one', async () => {
    await adminReady('admin-dev');
    await rejectsWith(admin('admin-dev', { action: 'changePin', pin: NEW_ADMIN }), 'invalid-argument', /different PIN/);
    await admin('admin-dev', { action: 'changePin', pin: '246802' });
  });

  it('five wrong admin PINs lock Manage for an hour on every device', async () => {
    for (let i = 1; i <= 5; i++) await rejectsWith(admin('dev-' + i, { action: 'unlock', pin: '000' + i }), 'permission-denied', /Wrong PIN/);
    await rejectsWith(admin('dev-9', { action: 'unlock', pin: '4321' }), 'resource-exhausted', /60 minutes/);
    clock += 61 * 60 * 1000;
    await admin('dev-9', { action: 'unlock', pin: '4321' });
    await rejectsWith(admin('dev-9', { action: 'unlock', pin: '12345' }), 'invalid-argument');
  });

  it('admin actions need an unlocked session that has not expired', async () => {
    await rejectsWith(admin('admin-dev', { action: 'resetMemberPin', slug: 'sam-sample' }), 'permission-denied', /Manage is locked/);
    await adminReady('admin-dev');
    await admin('admin-dev', { action: 'saveSetting', key: 'zoomUrl', value: 'https://zoom.us/j/2' });
    clock += 8 * DAY;
    await rejectsWith(admin('admin-dev', { action: 'saveSetting', key: 'zoomUrl', value: 'https://zoom.us/j/3' }), 'permission-denied');
    assert.equal(db.data('mpg_app/settings').zoomUrl, 'https://zoom.us/j/2');
  });

  it('lock ends the admin session', async () => {
    await adminReady('admin-dev');
    await admin('admin-dev', { action: 'lock' });
    await rejectsWith(admin('admin-dev', { action: 'resetMemberPin', slug: 'sam-sample' }), 'permission-denied');
  });

  it('changing the admin PIN locks Manage on every other device', async () => {
    await adminReady('phone');
    await admin('laptop', { action: 'unlock', pin: NEW_ADMIN });
    await admin('phone', { action: 'changePin', pin: '864200' });
    await admin('phone', { action: 'saveSetting', key: 'zoomUrl', value: 'https://zoom.us/j/4' });
    await rejectsWith(admin('laptop', { action: 'saveSetting', key: 'zoomUrl', value: 'https://zoom.us/j/5' }), 'permission-denied');
    await rejectsWith(admin('laptop', { action: 'unlock', pin: NEW_ADMIN }), 'permission-denied', /Wrong PIN/);
    await admin('laptop', { action: 'unlock', pin: '864200' });
    await rejectsWith(admin('phone', { action: 'changePin', pin: '12' }), 'invalid-argument');
  });

  it('a PIN reset clears the member PIN and ends their sessions', async () => {
    await member('dev-1', { action: 'verifyPin', slug: 'sam-sample', pin: '111111' });
    await adminReady('admin-dev');
    await admin('admin-dev', { action: 'resetMemberPin', slug: 'sam-sample' });
    assert.equal(db.data('mpg_pins/sam-sample'), undefined);
    assert.equal(db.data('mpg_members/sam-sample').hasPin, false);
    await rejectsWith(member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-05', attended: true }), 'permission-denied');
    await member('dev-1', { action: 'createPin', slug: 'sam-sample', pin: '222222' });
    await member('dev-1', { action: 'markAttendance', slug: 'sam-sample', date: '2099-01-05', attended: true });
  });

  it('settings accept only known keys and safe links', async () => {
    await adminReady('admin-dev');
    await rejectsWith(admin('admin-dev', { action: 'saveSetting', key: 'adminPinHash', value: 'x' }), 'invalid-argument');
    await rejectsWith(admin('admin-dev', { action: 'saveSetting', key: 'zoomUrl', value: 'https://evil.example/zoom.us' }), 'invalid-argument', /zoom\.us/);
    await rejectsWith(admin('admin-dev', { action: 'saveSetting', key: 'rosterCsvUrl', value: 'http://169.254.169.254/' }), 'invalid-argument', /docs\.google\.com/);
    await admin('admin-dev', { action: 'saveSetting', key: 'attendanceCsvUrl', value: SHEET + '\n' + SHEET + '&x' });
    await admin('admin-dev', { action: 'saveSetting', key: 'pwpCsvUrl', value: '' });
    assert.equal(db.data('mpg_app/settings').pwpCsvUrl, '');
    assert.equal(settingProblem('zoomUrl', 'https://us06web.zoom.us/j/9?pwd=x'), '');
  });
});

describe('roster and Zoom attendance sync', () => {
  const roster = [
    'Team,Name',
    'Team 1,Pat Example',
    'Team 3,Sam Sample',
    ...Array.from({ length: 9 }, (_, i) => 'Team 2,Made Up Person ' + (i + 1)),
    'X - Inactive,Gone Person'
  ].join('\n');
  const attendance = [
    'Week,Date,Weekday,Member',
    ...['2099-01-05', '2099-01-06', '2099-01-08', '2099-01-09', '2099-01-12'].map(d => '2,' + d + ',Mon,Pat Example'),
    '2,2099-01-05,Mon,Not On Roster'
  ].join('\n');

  it('updates names, teams and Zoom marks without touching PINs or self-marks', async () => {
    await member('dev-1', { action: 'createPin', slug: 'pat-example', pin: '246810' });
    await member('dev-1', { action: 'markAttendance', slug: 'pat-example', date: '2099-01-05', attended: true });
    await adminReady('admin-dev');
    sheets[SHEET + '&r'] = roster;
    sheets[SHEET + '&a'] = attendance;
    const { note } = await admin('admin-dev', { action: 'syncRoster' });
    assert.match(note, /Roster: 11 roster changes/);
    assert.match(note, /Attendance: 1 month, 2 members updated · 1 name\(s\) not on roster/);
    const pat = db.data('mpg_members/pat-example');
    assert.equal(pat.hasPin, true);
    assert.deepEqual(pat.attended, { '2099-01-05': true });
    assert.equal(Object.keys(pat.attendedZoom).length, 5);
    const sam = db.data('mpg_members/sam-sample');
    assert.equal(sam.team, 'Team 3');
    assert.deepEqual(sam.attendedZoom, {}); // January is covered by the feed and Sam has no marks there
    assert.equal(db.data('mpg_pins/sam-sample').algo, 'sha256-legacy');
    assert.equal(db.data('mpg_members/lee-leader').active, true); // Leadership is never deactivated
    assert.equal(db.data('mpg_members/gone-person').active, false);
    assert.equal(db.data('mpg_members/made-up-person-1').hasPin, false);
  });

  it('refuses a short roster and reports a missing link', async () => {
    await adminReady('admin-dev');
    sheets[SHEET + '&r'] = 'Team 1,Pat Example';
    const { note } = await admin('admin-dev', { action: 'syncRoster' });
    assert.match(note, /Roster: failed, only 1 roster rows parsed/);
    assert.match(note, /Attendance: failed, HTTP 404/);
  });

  it('needs an unlocked admin', async () => {
    await rejectsWith(admin('dev-1', { action: 'syncRoster' }), 'permission-denied');
  });
});
