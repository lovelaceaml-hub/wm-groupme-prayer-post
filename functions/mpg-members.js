'use strict';

/* ============================================================================
   Morning Prayer app: member and admin actions that browsers may no longer
   write directly (Firestore rules, October 2026, keep mpg_app/settings and
   mpg_members read-only for every browser).

   Two callable Functions:
     mpgMember  createPin, verifyPin, signOut, markAttendance
     mpgAdmin   unlock, lock, changePin, resetMemberPin, saveSetting, syncRoster

   Who is asking: every browser signs in anonymously, so request.auth.uid is a
   per-device id that the browser cannot forge. A correct PIN binds that uid to
   one member (or to admin) in mpg_sessions/{uid}. Later actions trust only
   that server-side record, never a name, PIN hash or role sent by the browser.

   Server-only collections (no rule matches them, so browsers can neither read
   nor write them; the Admin SDK bypasses rules):
     mpg_pins/{slug}      member PIN record { algo, salt, hash, setAt, ver }
     mpg_private/adminPin admin PIN record  { algo, salt, hash, setAt, ver }
     mpg_sessions/{uid}   { member, memberVer, memberAt, adminVer, adminAt }
     mpg_limits/{key}     wrong-guess counter { count, windowStart, lockedUntil }

   Moving off the old public hashes: until now the SHA-256 PIN hashes sat in
   the browser-readable mpg_members/{slug}.pinHash and
   mpg_app/settings.adminPinHash. They are still accepted ("sha256-legacy"),
   moved into the private collections, and replaced by scrypt hashes on the
   next correct PIN. The old admin hash was world-readable, so an unlock with
   it stores the upgrade with mustChange: true, and every admin action except
   changePin, lock and unlock is refused until a new 6-digit PIN is chosen.
   Choosing it (and every later unlock) moves the remaining member hashes out
   of the public member list.
   ========================================================================== */

const crypto = require('node:crypto');
const { HttpsError } = require('firebase-functions/v2/https');

const MEMBER_PIN = /^\d{6}$/;
// New admin PINs are 6 digits; unlock still takes the old 4-digit PIN until
// it is changed (an old PIN always carries mustChange, see unlock below).
const ADMIN_PIN = /^\d{6}$/;
const ADMIN_UNLOCK_PIN = /^(\d{4}|\d{6})$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const APP_HOST = 'PRAY DAILY APP';

const MEMBER_TRIES = 5;
const MEMBER_LOCK_MS = 15 * 60 * 1000;
const ADMIN_TRIES = 5;
const ADMIN_LOCK_MS = 60 * 60 * 1000;
const ADMIN_SESSION_MS = 7 * 24 * 60 * 60 * 1000;

const SETTING_KEYS = ['zoomUrl', 'scheduleCsvUrl', 'pwpCsvUrl', 'rosterCsvUrl', 'attendanceCsvUrl'];
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/* ---------------- small helpers ---------------- */

function fail(code, message, details) { return new HttpsError(code, message, details); }

function str(v, max = 200) { return typeof v === 'string' ? v.slice(0, max) : ''; }

function realIsoDate(s) {
  if (!ISO.test(s)) return false;
  const d = new Date(s + 'T12:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}

function minutes(ms) {
  const n = Math.max(1, Math.ceil(ms / 60000));
  return n + (n === 1 ? ' minute' : ' minutes');
}

function sha256Hex(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function sameHex(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function scryptHex(pin, saltHex) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(pin, Buffer.from(saltHex, 'hex'), 32, SCRYPT, (err, key) => err ? reject(err) : resolve(key.toString('hex')));
  });
}

/* ver changes with every new PIN; a session is valid only for the ver it
   was unlocked with, so a reset or PIN change locks every other device. */
async function newPinRecord(pin, setAt) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { algo: 'scrypt', salt, hash: await scryptHex(pin, salt), setAt, ver: crypto.randomBytes(8).toString('hex') };
}

/* legacyPrefix is what the old app hashed in front of the PIN: '<slug>:' for
   members, 'admin:' for the admin PIN. */
async function pinMatches(record, pin, legacyPrefix) {
  if (!record || typeof record.hash !== 'string') return false;
  if (record.algo === 'scrypt' && typeof record.salt === 'string') {
    return sameHex(await scryptHex(pin, record.salt), record.hash);
  }
  if (record.algo === 'sha256-legacy') return sameHex(sha256Hex(legacyPrefix + pin), record.hash);
  return false;
}

/* ---------------- the handlers (Firestore passed in, so tests use a fake) ---------------- */

function createHandlers({ db, deleteField, now = () => Date.now(), fetchImpl = (...a) => fetch(...a) }) {
  const pins = slug => db.collection('mpg_pins').doc(slug);
  const members = slug => db.collection('mpg_members').doc(slug);
  const sessions = uid => db.collection('mpg_sessions').doc(uid);
  const limits = key => db.collection('mpg_limits').doc(key);
  const adminPinRef = db.collection('mpg_private').doc('adminPin');
  const settingsRef = db.collection('mpg_app').doc('settings');

  function uidOf(request) {
    const uid = request && request.auth && request.auth.uid;
    if (!uid) throw fail('unauthenticated', 'The app is not connected yet. Reload the page and try again.');
    return uid;
  }

  /* ---- guess limiting: every attempt is counted before the PIN is checked,
     so parallel guesses cannot slip past the limit ---- */
  async function reserveAttempt(key, max, lockMs) {
    const ref = limits(key);
    const outcome = await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      const d = snap.exists ? snap.data() : {};
      const t = now();
      if (d.lockedUntil && d.lockedUntil > t) return { lockedFor: d.lockedUntil - t };
      const fresh = !d.windowStart || t - d.windowStart > lockMs;
      const count = (fresh ? 0 : (d.count || 0)) + 1;
      if (count > max) {
        tx.set(ref, { count: 0, windowStart: t, lockedUntil: t + lockMs });
        return { lockedFor: lockMs };
      }
      tx.set(ref, { count, windowStart: fresh ? t : d.windowStart, lockedUntil: 0 });
      return { left: max - count };
    });
    if (outcome.lockedFor) {
      throw fail('resource-exhausted', 'Too many wrong tries. Wait ' + minutes(outcome.lockedFor) + ' and try again.');
    }
    return outcome.left;
  }
  async function wrongPin(key, left, lockMs) {
    if (left <= 0) {
      const t = now();
      await limits(key).set({ count: 0, windowStart: t, lockedUntil: t + lockMs });
      throw fail('permission-denied', 'Wrong PIN. Too many wrong tries: wait ' + minutes(lockMs) + ' and try again.');
    }
    throw fail('permission-denied', 'Wrong PIN. ' + left + (left === 1 ? ' try' : ' tries') + ' left.');
  }

  /* ---- member PIN records ---- */
  async function memberPinRecord(slug) {
    const [pinSnap, memberSnap] = await Promise.all([pins(slug).get(), members(slug).get()]);
    if (!memberSnap.exists) return { member: null, record: null };
    const member = memberSnap.data();
    if (pinSnap.exists) return { member, record: pinSnap.data() };
    if (typeof member.pinHash === 'string' && member.pinHash) {
      return { member, record: { algo: 'sha256-legacy', hash: member.pinHash, setAt: member.pinSetAt || 0 }, legacy: true };
    }
    return { member, record: null };
  }

  async function bindMember(uid, slug, ver) {
    await sessions(uid).set({ member: slug, memberVer: ver, memberAt: now() }, { merge: true });
  }

  async function requireMember(uid, slug) {
    const snap = await sessions(uid).get();
    const s = snap.exists ? snap.data() : {};
    const relock = fail('permission-denied', 'Your profile is locked on this device. Enter your PIN again.', { relock: 'member' });
    if (!s.member || s.member !== slug) throw relock;
    const pinSnap = await pins(slug).get();
    if (!pinSnap.exists || !s.memberVer || pinSnap.data().ver !== s.memberVer) throw relock;
    return slug;
  }

  /* ---- admin PIN record ---- */
  async function adminPinRecord() {
    const [pinSnap, settingsSnap] = await Promise.all([adminPinRef.get(), settingsRef.get()]);
    if (pinSnap.exists) return { record: pinSnap.data() };
    const settings = settingsSnap.exists ? settingsSnap.data() : {};
    if (typeof settings.adminPinHash === 'string' && settings.adminPinHash) {
      return { record: { algo: 'sha256-legacy', hash: settings.adminPinHash, setAt: 0 }, legacy: true };
    }
    return { record: null };
  }

  async function requireAdmin(uid, action) {
    const [snap, pinSnap] = await Promise.all([sessions(uid).get(), adminPinRef.get()]);
    const s = snap.exists ? snap.data() : {};
    const ok = s.adminAt && now() - s.adminAt < ADMIN_SESSION_MS &&
      pinSnap.exists && !!s.adminVer && pinSnap.data().ver === s.adminVer;
    if (!ok) throw fail('permission-denied', 'Manage is locked on this device. Enter the admin PIN again.', { relock: 'admin' });
    const record = pinSnap.data();
    if (record.mustChange && action !== 'changePin') {
      throw fail('failed-precondition', 'Choose a new 6-digit admin PIN before using Manage.', { mustChange: true });
    }
    return record;
  }

  /* Moves every SHA-256 hash still in the public member list into mpg_pins.
     Safe to run again: members already moved have an empty pinHash. */
  async function migrateMemberPins() {
    const snap = await db.collection('mpg_members').get();
    let moved = 0;
    let batch = db.batch();
    let ops = 0;
    for (const doc of snap.docs) {
      const m = doc.data();
      if (typeof m.pinHash !== 'string' || !m.pinHash || !SLUG.test(doc.id)) continue;
      const existing = await pins(doc.id).get();
      if (!existing.exists) {
        batch.set(pins(doc.id), { algo: 'sha256-legacy', hash: m.pinHash, setAt: m.pinSetAt || 0 });
        ops++;
      }
      batch.update(members(doc.id), { pinHash: '', hasPin: true });
      ops++;
      moved++;
      if (ops >= 400) { await batch.commit(); batch = db.batch(); ops = 0; }
    }
    if (ops) await batch.commit();
    return moved;
  }

  /* ================= mpgMember ================= */

  async function member(request) {
    const uid = uidOf(request);
    const data = (request && request.data) || {};
    const action = str(data.action, 40);
    const slug = str(data.slug, 100);
    if (action !== 'signOut' && !SLUG.test(slug)) throw fail('invalid-argument', 'Pick your name again, then try once more.');

    if (action === 'createPin') {
      const pin = str(data.pin, 20);
      if (!MEMBER_PIN.test(pin)) throw fail('invalid-argument', 'PIN must be exactly 6 digits.');
      const setAt = now();
      const record = await newPinRecord(pin, setAt);
      await db.runTransaction(async tx => {
        const [memberSnap, pinSnap] = await Promise.all([tx.get(members(slug)), tx.get(pins(slug))]);
        if (!memberSnap.exists || memberSnap.data().active === false) throw fail('not-found', 'That name is not on the member list. Pick your name again.');
        if (pinSnap.exists || memberSnap.data().pinHash) throw fail('already-exists', 'This profile already has a PIN. Unlock it with the current PIN.');
        tx.set(pins(slug), record);
        tx.update(members(slug), { pinHash: '', hasPin: true, pinSetAt: setAt });
        tx.set(sessions(uid), { member: slug, memberVer: record.ver, memberAt: setAt }, { merge: true });
      });
      return { ok: true };
    }

    if (action === 'verifyPin') {
      const pin = str(data.pin, 20);
      if (!MEMBER_PIN.test(pin)) throw fail('invalid-argument', 'PIN must be exactly 6 digits.');
      const key = 'member-' + slug;
      const left = await reserveAttempt(key, MEMBER_TRIES, MEMBER_LOCK_MS);
      const { member: m, record, legacy } = await memberPinRecord(slug);
      if (!m) throw fail('not-found', 'That name is not on the member list. Pick your name again.');
      if (!record) throw fail('failed-precondition', 'This profile has no PIN yet. Create one first.');
      if (!(await pinMatches(record, pin, slug + ':'))) return wrongPin(key, left, MEMBER_LOCK_MS);
      await limits(key).delete();
      let ver = record.ver;
      if (record.algo !== 'scrypt' || !ver) {
        // Correct PIN on an old SHA-256 hash: store a scrypt hash instead.
        const upgraded = await newPinRecord(pin, record.setAt || now());
        await pins(slug).set(upgraded);
        if (legacy || m.pinHash) await members(slug).update({ pinHash: '', hasPin: true });
        ver = upgraded.ver;
      }
      await bindMember(uid, slug, ver);
      return { ok: true };
    }

    if (action === 'signOut') {
      await sessions(uid).set({ member: '', memberVer: '', memberAt: 0 }, { merge: true });
      return { ok: true };
    }

    if (action === 'markAttendance') {
      await requireMember(uid, slug);
      const date = str(data.date, 20);
      if (!realIsoDate(date)) throw fail('invalid-argument', 'That date could not be read. Refresh and try again.');
      if (typeof data.attended !== 'boolean') throw fail('invalid-argument', 'Tap the day again.');
      const [schedSnap, overrideSnap] = await Promise.all([
        db.collection('mpg_schedule').doc(date).get(),
        db.collection('mpg_overrides').doc(date).get()
      ]);
      const host = overrideSnap.exists && overrideSnap.data().host
        ? overrideSnap.data().host
        : (schedSnap.exists ? schedSnap.data().host : '');
      if (!schedSnap.exists || host === APP_HOST) throw fail('failed-precondition', 'There was no gathering that day.');
      await db.runTransaction(async tx => {
        const snap = await tx.get(members(slug));
        if (!snap.exists) throw fail('not-found', 'That name is not on the member list. Pick your name again.');
        const zoom = snap.data().attendedZoom || {};
        if (zoom[date]) throw fail('failed-precondition', 'This day is already recorded from the Zoom report.');
        tx.update(members(slug), { ['attended.' + date]: data.attended ? true : deleteField() });
      });
      return { ok: true };
    }

    throw fail('invalid-argument', 'Unknown action. Reload the app and try again.');
  }

  /* ================= mpgAdmin ================= */

  async function admin(request) {
    const uid = uidOf(request);
    const data = (request && request.data) || {};
    const action = str(data.action, 40);

    if (action === 'unlock') {
      const pin = str(data.pin, 20);
      if (!ADMIN_UNLOCK_PIN.test(pin)) throw fail('invalid-argument', 'Enter the admin PIN (6 digits, or the old 4-digit PIN).');
      const left = await reserveAttempt('admin', ADMIN_TRIES, ADMIN_LOCK_MS);
      const { record, legacy } = await adminPinRecord();
      if (!record) throw fail('failed-precondition', 'No admin PIN is set up yet.');
      if (!(await pinMatches(record, pin, 'admin:'))) return wrongPin('admin', left, ADMIN_LOCK_MS);
      await limits('admin').delete();
      let ver = record.ver;
      let mustChange = !!record.mustChange || !ADMIN_PIN.test(pin);
      if (record.algo !== 'scrypt' || !ver) {
        // The old SHA-256 admin hash was readable by anyone: keep it working
        // only long enough to choose a new PIN.
        mustChange = true;
        const upgraded = { ...(await newPinRecord(pin, record.setAt || now())), mustChange: true };
        await adminPinRef.set(upgraded);
        if (legacy) await settingsRef.set({ adminPinHash: deleteField(), adminPinSet: true }, { merge: true });
        ver = upgraded.ver;
      } else if (mustChange && !record.mustChange) {
        await adminPinRef.set({ mustChange: true }, { merge: true });
      }
      await sessions(uid).set({ adminAt: now(), adminVer: ver }, { merge: true });
      if (mustChange) return { ok: true, mustChange: true, moved: 0 };
      const moved = await migrateMemberPins();
      return { ok: true, mustChange: false, moved };
    }

    if (action === 'lock') {
      await sessions(uid).set({ adminAt: 0, adminVer: '' }, { merge: true });
      return { ok: true };
    }

    const current = await requireAdmin(uid, action);

    if (action === 'changePin') {
      const pin = str(data.pin, 20);
      if (!ADMIN_PIN.test(pin)) throw fail('invalid-argument', 'The new admin PIN must be exactly 6 digits.');
      if (await pinMatches(current, pin, 'admin:')) throw fail('invalid-argument', 'Choose a different PIN from the current one.');
      const record = await newPinRecord(pin, now());
      await adminPinRef.set(record);
      await settingsRef.set({ adminPinHash: deleteField(), adminPinSet: true }, { merge: true });
      await sessions(uid).set({ adminAt: now(), adminVer: record.ver }, { merge: true });
      const moved = await migrateMemberPins();
      return { ok: true, moved };
    }

    if (action === 'resetMemberPin') {
      const slug = str(data.slug, 100);
      if (!SLUG.test(slug)) throw fail('invalid-argument', 'Choose a member first.');
      const snap = await members(slug).get();
      if (!snap.exists) throw fail('not-found', 'That member is not on the list any more. Refresh and try again.');
      const batch = db.batch();
      batch.delete(pins(slug));
      batch.update(members(slug), { pinHash: '', hasPin: false });
      batch.delete(limits('member-' + slug));
      await batch.commit();
      return { ok: true };
    }

    if (action === 'saveSetting') {
      const key = str(data.key, 40);
      if (!SETTING_KEYS.includes(key)) throw fail('invalid-argument', 'That setting cannot be changed here.');
      const value = str(data.value, 4000).trim();
      const problem = settingProblem(key, value);
      if (problem) throw fail('invalid-argument', problem);
      await settingsRef.set({ [key]: value }, { merge: true });
      return { ok: true };
    }

    if (action === 'syncRoster') {
      const settingsSnap = await settingsRef.get();
      const settings = settingsSnap.exists ? settingsSnap.data() : {};
      const notes = [];
      for (const [label, url, job] of [['Roster', settings.rosterCsvUrl, syncRoster], ['Attendance', settings.attendanceCsvUrl, syncAttendance]]) {
        if (!url) { notes.push(label + ': no URL set'); continue; }
        try { notes.push(label + ': ' + await job(url)); } catch (e) { notes.push(label + ': failed, ' + (e.message || e)); }
      }
      return { ok: true, note: notes.join(' · ') };
    }

    throw fail('invalid-argument', 'Unknown action. Reload the app and try again.');
  }

  /* ================= roster and Zoom attendance sync (ported from app.js) ================= */

  async function fetchCsv(url) {
    if (!sheetUrlOk(url)) throw new Error('only published Google Sheets links are allowed');
    const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    if (/^\s*</.test(text)) throw new Error('got a web page, not CSV. Is the tab published to the web as CSV?');
    return parseCSV(text);
  }

  async function currentMembers() {
    const snap = await db.collection('mpg_members').get();
    const out = {};
    snap.docs.forEach(d => { out[d.id] = d.data(); });
    return out;
  }

  async function commit(changes) {
    for (let i = 0; i < changes.length; i += 400) {
      const batch = db.batch();
      changes.slice(i, i + 400).forEach(([slug, data]) => batch.set(members(slug), data, { merge: true }));
      await batch.commit();
    }
  }

  async function syncRoster(url) {
    const rows = await fetchCsv(url);
    const found = parseRoster(rows);
    if (found.length < 10) throw new Error('only ' + found.length + ' roster rows parsed');
    const cur = await currentMembers();
    const changes = [];
    const seen = new Set();
    found.forEach(f => {
      const slug = slugify(f.name);
      if (!SLUG.test(slug)) return;
      seen.add(slug);
      const c = cur[slug];
      const team = f.inactive ? (c ? c.team : 'Inactive') : f.team;
      if (!c) {
        changes.push([slug, { name: f.name, team, role: 'member', active: !f.inactive, pinHash: '', hasPin: false, attended: {}, attendedZoom: {} }]);
      } else if (c.name !== f.name || c.team !== team || c.active !== !f.inactive) {
        // Only the roster fields change; PINs and attendance are never touched.
        changes.push([slug, { name: f.name, team, active: !f.inactive }]);
      }
    });
    Object.keys(cur).forEach(slug => {
      const m = cur[slug];
      if (!seen.has(slug) && m.team !== 'Leadership' && m.active) changes.push([slug, { active: false }]);
    });
    await commit(changes);
    return changes.length + ' roster change' + (changes.length === 1 ? '' : 's');
  }

  async function syncAttendance(urlBlob) {
    const urls = String(urlBlob).split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    if (!urls.length) throw new Error('no CSV links set');
    const cur = await currentMembers();
    const zoom = {};
    const coveredMonths = new Set();
    const unmatched = new Set();
    let totalMarks = 0;
    for (const url of urls) {
      const rows = await fetchCsv(url);
      let marks;
      const flat = parseAttendanceFlat(rows);
      if (flat) {
        marks = flat.marks;
        flat.months.forEach(mk => coveredMonths.add(mk));
      } else {
        const g = parseAttendanceGrid(rows);
        if (!g) throw new Error('a link is neither the flat attendance tab nor a monthly grid tab');
        coveredMonths.add(g.monthKey);
        marks = [];
        g.members.forEach(mem => mem.days.forEach(iso => marks.push({ name: mem.name, iso })));
      }
      marks.forEach(({ name, iso }) => {
        const slug = attendSlug(name);
        if (!Object.hasOwn(cur, slug)) { unmatched.add(name); return; }
        (zoom[slug] || (zoom[slug] = {}))[iso] = true;
        totalMarks++;
      });
    }
    if (totalMarks < 5) throw new Error('only ' + totalMarks + ' attendance marks parsed, refusing to update');
    const changes = [];
    Object.keys(cur).forEach(slug => {
      const was = cur[slug].attendedZoom || {};
      const next = {};
      Object.keys(was).forEach(iso => { if (!coveredMonths.has(iso.slice(0, 7))) next[iso] = true; });
      Object.keys(zoom[slug] || {}).forEach(iso => { next[iso] = true; });
      if (Object.keys(was).sort().join(',') !== Object.keys(next).sort().join(',')) changes.push([slug, next]);
    });
    // Replace the whole attendedZoom map (merge would keep removed days).
    for (let i = 0; i < changes.length; i += 400) {
      const batch = db.batch();
      changes.slice(i, i + 400).forEach(([slug, next]) => batch.update(members(slug), { attendedZoom: next }));
      await batch.commit();
    }
    let note = coveredMonths.size + ' month' + (coveredMonths.size === 1 ? '' : 's') + ', ' +
      changes.length + ' member' + (changes.length === 1 ? '' : 's') + ' updated';
    if (unmatched.size) note += ' · ' + unmatched.size + ' name(s) not on roster';
    return note;
  }

  return { member, admin, migrateMemberPins };
}

/* ---------------- setting checks ---------------- */

function sheetUrlOk(u) {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && url.hostname === 'docs.google.com' && url.pathname.startsWith('/spreadsheets/');
  } catch (e) { return false; }
}

function settingProblem(key, value) {
  if (!value) return '';
  if (key === 'zoomUrl') {
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && (url.hostname === 'zoom.us' || url.hostname.endsWith('.zoom.us'))) return '';
    } catch (e) { /* falls through */ }
    return 'The Zoom link must start with https:// and be a zoom.us link.';
  }
  const links = key === 'attendanceCsvUrl' ? value.split(/[\n,]+/).map(s => s.trim()).filter(Boolean) : [value];
  if (links.length > 24 || !links.every(sheetUrlOk)) {
    return 'Use the link from Google Sheets, File, Share, Publish to web, as CSV (it starts with https://docs.google.com/spreadsheets/).';
  }
  return '';
}

/* ---------------- parsing, ported from morning-prayer-app/app.js ---------------- */

const HOST_ALIASES = {
  'fikir slieshi': 'fikir sileshi',
  'artus woodberry': 'artus woodberry jr.',
  'cecilia': 'cecilia contreras',
  'jason solis-quisehuatl': 'jason solis'
};
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function pad(n) { return (n < 10 ? '0' : '') + n; }
function normSpace(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
function slugify(s) { return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
function attendSlug(name) {
  const n = normSpace(name).toLowerCase();
  return slugify(Object.hasOwn(HOST_ALIASES, n) ? HOST_ALIASES[n] : n);
}

function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const s = String(text == null ? '' : text);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += c;
  }
  if (inQuotes) throw new Error('the CSV ended inside a quoted field. Refresh the source and try again.');
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function parseSheetDate(v) {
  const s = normSpace(v);
  let iso = '';
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) iso = m[0];
  else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) iso = m[3] + '-' + pad(+m[1]) + '-' + pad(+m[2]);
  else if ((m = s.match(/^(?:[A-Za-z]{3},\s*)?([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/))) {
    const month = MONTHS[m[1].toLowerCase()];
    if (month !== undefined) iso = m[3] + '-' + pad(month + 1) + '-' + pad(+m[2]);
  }
  return iso && realIsoDate(iso) ? iso : '';
}

function headerIndex(row, names) {
  const lower = row.map(c => normSpace(c).toLowerCase());
  for (const n of names) {
    const i = lower.indexOf(n);
    if (i !== -1) return i;
  }
  return -1;
}

/* Team Structure sheet: lower block is rows of "Team X | Member Name". */
function parseRoster(rows) {
  const found = [];
  rows.forEach(r => {
    const team = normSpace(r[0]);
    const name = normSpace(r[1]);
    if (!name || !/^(team\s|x\s*-\s*inactive)/i.test(team)) return;
    if (/^team leader|^team assistant|^member count/i.test(team)) return;
    found.push({ team, name, inactive: /inactive/i.test(team) });
  });
  return found;
}

function parseAttendanceGrid(rows) {
  let year = null, monthIdx = -1;
  for (const r of rows) {
    for (const cell of r) {
      const c = normSpace(cell).toLowerCase();
      if (!c.includes('attendance')) continue;
      const yr = c.match(/\b(20\d{2})\b/);
      const mn = MONTH_NAMES.findIndex(nm => c.includes(nm));
      if (yr && mn >= 0) { year = +yr[1]; monthIdx = mn; break; }
    }
    if (year != null) break;
  }
  if (year == null) return null;
  let headerRow = -1, dayCols = {};
  for (let i = 0; i < rows.length; i++) {
    if (normSpace(rows[i][0]).toLowerCase() !== 'member') continue;
    const dc = {};
    rows[i].forEach((cell, idx) => {
      const t = normSpace(cell);
      const n = parseInt(t, 10);
      if (n >= 1 && n <= 31 && String(n) === t) dc[idx] = n;
    });
    if (Object.keys(dc).length >= 20) { headerRow = i; dayCols = dc; break; }
  }
  if (headerRow === -1) return null;
  const monthKey = year + '-' + pad(monthIdx + 1);
  const members = [];
  for (let i = headerRow + 1; i < rows.length; i++) {
    const name = normSpace(rows[i][0]);
    if (!name) continue;
    const low = name.toLowerCase();
    if (low === 'member') break;
    if (/[•·]|^team\b|inactive|^\/|meetings/.test(low)) continue;
    const days = [];
    for (const idx in dayCols) {
      const iso = monthKey + '-' + pad(dayCols[idx]);
      if (/[✓✔]/.test(normSpace(rows[i][idx])) && realIsoDate(iso)) days.push(iso);
    }
    members.push({ name, days });
  }
  return { year, monthIdx, monthKey, members };
}

function parseAttendanceFlat(rows) {
  const head = rows[0] || [];
  const di = headerIndex(head, ['date']);
  const mi = headerIndex(head, ['member', 'name']);
  if (di === -1 || mi === -1) return null;
  const marks = [], months = new Set();
  rows.slice(1).forEach(r => {
    const iso = parseSheetDate(r[di]);
    const name = normSpace(r[mi]);
    if (!iso || !name) return;
    marks.push({ name, iso });
    months.add(iso.slice(0, 7));
  });
  return { marks, months };
}

/* ---------------- the deployable callables ---------------- */

// Browsers that may call these: the live site and its Hosting preview channels.
const ALLOWED_ORIGINS = [
  'https://lv-wm-prayer.web.app',
  'https://lv-wm-prayer.firebaseapp.com',
  /^https:\/\/lv-wm-prayer--[a-z0-9-]+\.web\.app$/
];

function callables({ db, region }) {
  const { onCall } = require('firebase-functions/v2/https');
  const { FieldValue } = require('firebase-admin/firestore');
  const handlers = createHandlers({ db, deleteField: () => FieldValue.delete() });
  // maxInstances caps the cost of anyone hammering these with fake devices.
  const opts = { region, cors: ALLOWED_ORIGINS, maxInstances: 3, memory: '256MiB', timeoutSeconds: 60 };
  return {
    mpgMember: onCall(opts, request => handlers.member(request)),
    mpgAdmin: onCall({ ...opts, timeoutSeconds: 120 }, request => handlers.admin(request))
  };
}

module.exports = {
  callables,
  createHandlers,
  settingProblem,
  parseCSV,
  parseRoster,
  parseAttendanceGrid,
  parseAttendanceFlat,
  attendSlug,
  ALLOWED_ORIGINS
};
