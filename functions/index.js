'use strict';

/* ============================================================================
   WM Prayer Gathering — automatic GroupMe post
   ----------------------------------------------------------------------------
   Runs every evening at 7:00 PM Pacific and posts to the Work Mission GroupMe,
   reusing the schedule the morning-prayer-app keeps in Firestore.

   What it posts, by the evening it runs:
     • Sun–Thu : tomorrow's gathering (host + 7:00 AM + Zoom), PLUS a
                 "Rest of this week" list of the remaining weekday hosts.
     • Friday  : "Next week's hosts" preview (Mon–Fri) + the standing Zoom block.
     • Saturday: nothing (tomorrow is Sunday — no gathering).

   Per day, the host comes from the sheet: a member name = gathering,
   PRAY DAILY APP = holiday, VOLUNTEER = open slot, absent = skipped/no post.

   Data model (written by morning-prayer-app/app.js):
     mpg_schedule/{YYYY-MM-DD}  { date, host, event, reading, readingUrl, readingTitle }
     mpg_overrides/{YYYY-MM-DD} { host, prevHost, ... }   (override host wins)
     mpg_app/settings           { zoomUrl, ... }
     mpg_app/pwp                { weeks: [ { month, week, startDate, endDate,
                                            weekly1, weekly2, monthlyTheme, ... } ] }
     mpg_sent/{YYYY-MM-DD}       our own dedup markers (Functions-only)
   ========================================================================== */

const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

initializeApp();
const db = getFirestore();

const REGION = 'us-central1';
const TZ = 'America/Los_Angeles';

// The GroupMe Bot ID is a secret set with:
//   firebase functions:secrets:set GROUPME_BOT_ID
const GROUPME_BOT_ID = defineSecret('GROUPME_BOT_ID');
// The GroupMe access token — needed only to turn host names into real @mentions
// (reads the group's member list to match a name to an account). Set by the
// setup script. If it's ever unavailable, posts simply go out without mentions.
const GROUPME_ACCESS_TOKEN = defineSecret('GROUPME_ACCESS_TOKEN');

/* ---- constants mirrored from morning-prayer-app/app.js ---- */
const OPEN_HOST = 'VOLUNTEER';
const APP_HOST = 'PRAY DAILY APP'; // holiday sentinel: no live gathering
const GATHERING_TIME = '7:00 AM';
const DEFAULT_ZOOM_URL =
  'https://us06web.zoom.us/j/82586736166?pwd=A4MGUfOHu2lUeI3ofjIZbd49a3J1DK.1';
// Static details for the recurring Zoom meeting. If the Zoom link ever changes,
// update these too (or move them into mpg_app/settings.meetingId / .passcode).
const MEETING_ID = '825 8673 6166';
const PASSCODE = 'PRAY';

const TAGLINE = '\n\nLet’s walk with Mother 24 hours a day! God bless you!';

/* ---- date helpers (all anchored to Pacific / the schedule's calendar) ---- */

// Today's date in America/Los_Angeles as YYYY-MM-DD (en-CA formats that way).
function laToday(now) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
}

// Add n calendar days to a YYYY-MM-DD string (DST-safe: anchored at noon UTC).
function addDaysISO(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

// Day of week for a YYYY-MM-DD: 0=Sun … 6=Sat.
function dowOf(iso) {
  return new Date(iso + 'T12:00:00Z').getUTCDay();
}

// "Monday, June 29" (used for the featured day header).
function fmtDate(iso) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC'
  });
}

// "Tue, Jul 21" (used in the week lists).
function shortDate(iso) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC'
  });
}

/* ---- schedule reads (override host wins, mirroring the app's effectiveHost) ---- */

// Effective host/event for one day.
async function effectiveDay(iso) {
  const [s, o] = await Promise.all([
    db.collection('mpg_schedule').doc(iso).get(),
    db.collection('mpg_overrides').doc(iso).get()
  ]);
  const entry = s.exists ? (s.data() || {}) : null;
  const ov = o.exists ? (o.data() || {}) : null;
  const host = (ov && ov.host) ? ov.host : (entry ? (entry.host || '') : '');
  const event = entry ? (entry.event || '') : '';
  // Readings live on the schedule doc only (overrides carry host changes, not readings).
  const reading = entry ? (entry.reading || '') : '';
  const readingUrl = entry ? (entry.readingUrl || '') : '';
  const readingTitle = entry ? (entry.readingTitle || '') : '';
  return { host, event, reading, readingUrl, readingTitle };
}

/* ---- PWP goals (mpg_app/pwp, written by morning-prayer-app from the PWP sheet) ---- */

// The list of PWP weeks, or [] if the doc is missing/empty.
async function pwpWeeks() {
  const s = await db.collection('mpg_app').doc('pwp').get();
  return (s.exists && s.data().weeks) || [];
}

// The PWP week whose date range contains the given day (mirrors app.js currentPwpWeek).
function pwpWeekFor(iso, weeks) {
  return weeks.find(w => w.startDate <= iso && iso <= w.endDate) || null;
}

// A week's monthly theme; falls back to any week in the same month that carries one.
function monthlyThemeOf(week, weeks) {
  if (!week) return '';
  if (week.monthlyTheme) return week.monthlyTheme;
  const w = weeks.find(x => x.month === week.month && x.monthlyTheme);
  return w ? w.monthlyTheme : '';
}

// Effective host for many days in one batched read; returns only days that have
// a host (absent days are dropped), in the order given.
async function getDays(isoList) {
  if (!isoList.length) return [];
  const schedRefs = isoList.map(iso => db.collection('mpg_schedule').doc(iso));
  const ovRefs = isoList.map(iso => db.collection('mpg_overrides').doc(iso));
  const snaps = await db.getAll(...schedRefs, ...ovRefs);
  const n = isoList.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const s = snaps[i], o = snaps[n + i];
    const entry = s.exists ? (s.data() || {}) : null;
    const ov = o.exists ? (o.data() || {}) : null;
    const host = (ov && ov.host) ? ov.host : (entry ? (entry.host || '') : '');
    if (host) out.push({ iso: isoList[i], host });
  }
  return out;
}

/* ---- text building ---- */

function zoomBlock(zoom) {
  return GATHERING_TIME + ' Prayer Gathering\n' +
    'Join Zoom Meeting\n' + zoom + '\n\n' +
    'Meeting ID: ' + MEETING_ID + '\n' +
    'Passcode: ' + PASSCODE;
}

// The featured "tomorrow" block (no tagline — that's added when composing).
function buildFeature(iso, host, zoom) {
  if (host === APP_HOST) {
    return 'There is no meeting tomorrow. Please complete the Pray Daily app in place of WM Prayer Gathering.';
  }
  const hostLine = host === OPEN_HOST
    ? 'Host: still needed — please volunteer!'
    : 'Host: ' + host;
  return '🙏 Tomorrow’s WM Prayer Gathering — ' + fmtDate(iso) + '\n' +
    hostLine + '\n\n' + zoomBlock(zoom);
}

// The featured day's Bible reading + link (blank if the day has no reading).
function readingBlock(day) {
  if (!day.reading) return '';
  let b = '\n\n📖 Reading: ' + day.reading;
  if (day.readingUrl) b += '\n' + day.readingUrl;
  return b;
}

// The week's PWP as ONE section, no emoji: the two weekly goals, and — only on the
// Sunday post (includeTheme) — the month's theme appended to the same section.
// label = "This week" / "Next week". Blank when there's no data.
function pwpBlock(week, label, includeTheme, weeks) {
  if (!week) return '';
  const lines = [];
  const goals = [week.weekly1, week.weekly2].filter(Boolean).map(g => '• ' + g);
  if (goals.length) lines.push(label + '’s PWP goals:', ...goals);
  if (includeTheme) {
    const theme = monthlyThemeOf(week, weeks);
    if (theme) lines.push('This month’s theme: ' + theme);
  }
  return lines.length ? '\n\n' + lines.join('\n') : '';
}

// One line in a week list.
function lineForDay(iso, host) {
  const d = shortDate(iso);
  if (host === APP_HOST) return d + ' — No meeting (holiday)';
  if (host === OPEN_HOST) return d + ' — Volunteer needed';
  return d + ' — ' + host;
}

/* ---- compose the whole post for a given "tomorrow" date ---- */
async function composePost(tomorrowIso) {
  const setSnap = await db.collection('mpg_app').doc('settings').get();
  const zoom = (setSnap.exists && setSnap.data().zoomUrl) || DEFAULT_ZOOM_URL;
  const weeks = await pwpWeeks();
  const dow = dowOf(tomorrowIso);

  // Saturday-evening run (tomorrow = Sunday): never post.
  if (dow === 0) return { date: tomorrowIso, willPost: false, text: '' };

  // Friday-evening run (tomorrow = Saturday): next week's hosts (Mon–Fri).
  if (dow === 6) {
    const nextMon = addDaysISO(tomorrowIso, 2);
    const week = [0, 1, 2, 3, 4].map(k => addDaysISO(nextMon, k));
    const days = await getDays(week);
    if (!days.length) return { date: tomorrowIso, willPost: false, text: '' };
    // The Friday preview lists hosts only — no Zoom block (the daily posts carry it).
    const header = '🙏 Next week’s WM Prayer Gatherings — ' + GATHERING_TIME + ' daily';
    const list = '📅 Hosts next week:\n' + days.map(d => lineForDay(d.iso, d.host)).join('\n');
    // Next week's PWP goals (the week that contains next Monday).
    const pwp = pwpBlock(pwpWeekFor(nextMon, weeks), 'Next week', false, weeks);
    const text = header + '\n\n' + list + pwp + TAGLINE;
    // The Friday lookahead mentions each next-week host once (a scan with a moving
    // cursor so two identical names would still map to their own lines).
    const mentions = [];
    let cursor = 0;
    for (const d of days) {
      if (!isRealHost(d.host)) continue;
      const at = text.indexOf('— ' + d.host, cursor);
      if (at >= 0) { mentions.push({ name: d.host, at: at + '— '.length }); cursor = at + d.host.length; }
    }
    return { date: tomorrowIso, willPost: true, text, mentions };
  }

  // Mon–Fri run: featured tomorrow + the rest of this week (through Friday).
  const feat = await effectiveDay(tomorrowIso);
  if (!feat.host) return { date: tomorrowIso, willPost: false, text: '' };
  let text = buildFeature(tomorrowIso, feat.host, zoom);

  // Mention only the featured host (the "Host: <name>" line). The rest-of-week
  // list names are left un-mentioned so people aren't pinged again every day.
  const mentions = [];
  if (isRealHost(feat.host)) {
    const at = text.indexOf('Host: ' + feat.host);
    if (at >= 0) mentions.push({ name: feat.host, at: at + 'Host: '.length });
  }

  // Featured day's reading, then this week's PWP (weekly goals + — only on the
  // Sunday-evening run, which features Monday, dow === 1 — the monthly theme).
  text += readingBlock(feat);
  text += pwpBlock(pwpWeekFor(tomorrowIso, weeks), 'This week', dow === 1, weeks);

  const restCount = 5 - dow; // weekdays after tomorrow, through Friday
  const restDates = [];
  for (let k = 1; k <= restCount; k++) restDates.push(addDaysISO(tomorrowIso, k));
  const restDays = await getDays(restDates);
  if (restDays.length) {
    text += '\n\n📅 Rest of this week:\n' + restDays.map(d => lineForDay(d.iso, d.host)).join('\n');
  }
  return { date: tomorrowIso, willPost: true, text: text + TAGLINE, mentions };
}

/* ---- @mentions: match a scheduled host name to a real GroupMe account ---- */

// A host we can actually mention (a person, not a holiday/volunteer sentinel).
function isRealHost(h) { return !!h && h !== APP_HOST && h !== OPEN_HOST; }

// Lowercase, drop titles/punctuation/emoji, collapse spaces → comparable tokens.
function normName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
}
// A schedule name like "E. Simon Kwak" → "simon kwak" (drop the leading title initial).
function hostKey(h) { return normName(h).replace(/^[a-z]\s/, ''); }

// GroupMe counts mention offsets in Unicode code points (an emoji is 1), so measure
// with the spread operator rather than String.length (which counts UTF-16 units).
function codePointLen(str) { return [...str].length; }

// Read the members of the group this bot posts to: bots-list → our group_id → members.
async function fetchGroupMembers(botId, token) {
  const enc = encodeURIComponent(token);
  const botsRes = await fetch('https://api.groupme.com/v3/bots?token=' + enc);
  const bots = ((await botsRes.json()).response) || [];
  const me = bots.find(b => b.bot_id === botId);
  if (!me || !me.group_id) return [];
  const gRes = await fetch('https://api.groupme.com/v3/groups/' + me.group_id + '?token=' + enc);
  const g = ((await gRes.json()).response) || {};
  return (g.members || []).map(m => ({ user_id: m.user_id, norm: normName(m.nickname || m.name || '') }));
}

// Find the user_id for a host name: exact normalized match, else all host tokens present.
function matchMember(host, members) {
  const key = hostKey(host);
  const tokens = key.split(' ').filter(Boolean);
  if (tokens.length < 2) return null; // need at least first + last to be confident
  const exact = members.find(m => m.norm === key);
  if (exact) return exact.user_id;
  const contains = members.find(m => {
    const mt = new Set(m.norm.split(' '));
    return tokens.every(t => mt.has(t));
  });
  return contains ? contains.user_id : null;
}

// Build a GroupMe "mentions" attachment from composePost's spans, or null if none
// resolve. loci are [codePointStart, codePointLength]. Any unmatched host is skipped
// (its name still appears as plain text), so a bad match never pings the wrong person.
async function buildMentions(text, spans, botId, token) {
  if (!token || !spans || !spans.length) return { attachment: null, matched: 0, total: 0 };
  const members = await fetchGroupMembers(botId, token);
  const user_ids = [], loci = [];
  for (const s of spans) {
    const uid = matchMember(s.name, members);
    if (!uid) continue;
    user_ids.push(uid);
    loci.push([codePointLen(text.slice(0, s.at)), codePointLen(s.name)]);
  }
  const attachment = user_ids.length ? { type: 'mentions', user_ids, loci } : null;
  return { attachment, matched: user_ids.length, total: spans.length };
}

/* ---- GroupMe Bot API ---- */
async function postToGroupMe(botId, text, attachments) {
  const body = { bot_id: botId, text: text };
  if (attachments && attachments.length) body.attachments = attachments;
  const resp = await fetch('https://api.groupme.com/v3/bots/post', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw new Error('GroupMe post failed: ' + resp.status + ' ' + detail);
  }
}

/* ---- 1. the daily 7:00 PM Pacific post ---- */
exports.wmGroupmePost = onSchedule(
  { schedule: '0 19 * * *', timeZone: TZ, region: REGION,
    secrets: [GROUPME_BOT_ID, GROUPME_ACCESS_TOKEN] },
  async () => {
    const iso = addDaysISO(laToday(new Date()), 1); // tomorrow
    const info = await composePost(iso);
    if (!info.willPost) {
      logger.info('wmGroupmePost: nothing to post', { date: iso });
      return;
    }
    const marker = db.collection('mpg_sent').doc(iso);
    if ((await marker.get()).exists) {
      logger.info('wmGroupmePost: already posted for this date — skipping', { date: iso });
      return;
    }
    const botId = GROUPME_BOT_ID.value();
    // Turn host names into real @mentions when possible; never let it block the post.
    let attachments;
    try {
      let token = '';
      try { token = GROUPME_ACCESS_TOKEN.value(); } catch (_) { token = ''; }
      const m = await buildMentions(info.text, info.mentions, botId, token);
      if (m.attachment) attachments = [m.attachment];
      logger.info('wmGroupmePost: mentions', { matched: m.matched, total: m.total });
    } catch (e) {
      logger.warn('wmGroupmePost: mention step failed — posting without mentions', { err: String(e) });
    }
    await postToGroupMe(botId, info.text, attachments);
    await marker.set({ t: Date.now(), text: info.text });
    logger.info('wmGroupmePost: posted', { date: iso });

    // prune dedup markers older than 30 days
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    const old = await db.collection('mpg_sent').where('t', '<', cutoff).get();
    await Promise.all(old.docs.map(m => m.ref.delete().catch(() => {})));
  }
);

/* ---- 2. preview endpoint (read-only, never posts) ----
   Returns the exact composed post for any "tomorrow" date as JSON, so every
   scenario can be checked safely:
     /wmGroupmePostPreview                 -> tomorrow (what runs tonight)
     /wmGroupmePostPreview?date=2026-07-20 -> the post featuring Mon Jul 20
   The schedule is already world-readable via Firestore rules. */
exports.wmGroupmePostPreview = onRequest({ region: REGION }, async (req, res) => {
  const q = (req.query.date || '').toString();
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : addDaysISO(laToday(new Date()), 1);
  const info = await composePost(iso);
  res.set('Cache-Control', 'no-store');
  res.json(info);
});
