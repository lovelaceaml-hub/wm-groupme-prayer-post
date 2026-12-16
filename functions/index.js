'use strict';

/* ============================================================================
   WM Prayer Gathering — automatic GroupMe post
   ----------------------------------------------------------------------------
   Runs every evening at 7:00 PM Pacific and posts to the Work Mission GroupMe,
   reusing the schedule the morning-prayer-app keeps in Firestore.

   What it posts, by the evening it runs:
     • Sun–Thu : tomorrow's gathering (host + 7:00 AM + Zoom), PLUS a
                 "Rest of this week" list of the remaining weekday hosts.
     • Friday  : "Next week's hosts" preview (Mon to Fri), hosts only, no Zoom block.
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
const GROUPME_MAX_TEXT = 1000;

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
  return {
    host: plainText(host, 60), event: plainText(event, 80), reading: plainText(reading, 120),
    readingUrl: safeReadingUrl(readingUrl), readingTitle: plainText(readingTitle, 120)
  };
}

// Browsers of the Morning Prayer app may write these documents (anonymous sign-in), so
// nothing from them reaches the group as a link unless it points at a known site.
const READING_HOSTS = ['watv.org', 'docs.google.com', 'drive.google.com'];
function plainText(value, max) {
  return String(value || '').replace(/https?:\/\/\S+|www\.\S+/gi, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
function safeReadingUrl(value) {
  try {
    const raw = String(value || '').trim();
    // A few schedule rows hold a link without https:// in front.
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : 'https://' + raw);
    const ok = u.protocol === 'https:' && READING_HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h));
    return ok ? u.href : '';
  } catch { return ''; }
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
  if (host === APP_HOST) return d + ' — No meeting (Pray Daily App)';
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
  // Token in a header, not the URL, so it cannot end up in proxy or error logs.
  const opts = { headers: { 'X-Access-Token': token }, signal: AbortSignal.timeout(8000) };
  const botsRes = await fetch('https://api.groupme.com/v3/bots', opts);
  if (!botsRes.ok) throw new Error('GroupMe bots lookup failed: ' + botsRes.status);
  const bots = ((await botsRes.json()).response) || [];
  const me = bots.find(b => b.bot_id === botId);
  if (!me || !me.group_id) return [];
  const gRes = await fetch('https://api.groupme.com/v3/groups/' + encodeURIComponent(me.group_id),
    { headers: { 'X-Access-Token': token }, signal: AbortSignal.timeout(8000) });
  if (!gRes.ok) throw new Error('GroupMe group lookup failed: ' + gRes.status);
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
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    const err = new Error('GroupMe post failed: ' + resp.status + ' ' + detail);
    err.status = resp.status; // GroupMe answered with an error, so nothing was posted
    throw err;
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
    // GroupMe bot posts are limited to 1000 characters; warn so it shows in the logs.
    if (codePointLen(info.text) > GROUPME_MAX_TEXT) {
      logger.warn('wmGroupmePost: text is over the GroupMe limit', { date: iso, len: codePointLen(info.text) });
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
    // Claim the date atomically before posting, so two overlapping runs (a retry or
    // a manual run) can never both post. create() fails if the marker already exists.
    const marker = db.collection('mpg_sent').doc(iso);
    try {
      await marker.create({ t: Date.now(), status: 'pending' });
    } catch (e) {
      if (e && e.code === 6) { // ALREADY_EXISTS
        logger.info('wmGroupmePost: already posted for this date — skipping', { date: iso });
        return;
      }
      throw e;
    }
    try {
      await postToGroupMe(botId, info.text, attachments);
    } catch (e) {
      if (e && e.status) {
        await marker.delete().catch(() => {}); // GroupMe refused it: free the date for a retry
      } else {
        // Timeout or network error: GroupMe may still have posted, so keep the claim.
        await marker.set({ t: Date.now(), status: 'unknown' }).catch(() => {});
        logger.error('wmGroupmePost: post outcome unknown — date kept claimed', { date: iso, err: String(e) });
      }
      throw e;
    }
    // No post text here: it carries the Zoom link and passcode.
    await marker.set({ t: Date.now(), status: 'sent', len: info.text.length });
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
   The response carries the Zoom link and passcode, so it is private: call it
   with an identity token, e.g.
     curl -H "Authorization: Bearer $(gcloud auth print-identity-token)" <url> */
exports.wmGroupmePostPreview = onRequest({ region: REGION, invoker: 'private' }, async (req, res) => {
  const q = (req.query.date || '').toString();
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(q) && addDaysISO(q, 0) === q; // rejects 2026-13-45
  const iso = valid ? q : addDaysISO(laToday(new Date()), 1);
  res.set('Cache-Control', 'no-store');
  try {
    res.json(await composePost(iso));
  } catch (e) {
    logger.error('wmGroupmePostPreview: compose failed', { date: iso, err: String(e) });
    res.status(500).json({ error: 'compose failed' });
  }
});

/* ============================================================================
   Sheet → Firestore sync (server-side)
   ----------------------------------------------------------------------------
   Ported from morning-prayer-app/app.js's client-side syncSchedule/syncPwp.
   The client-side sync only runs when a browser has the member app open
   (throttled 5 min/device) — if nobody opens it, Firestore (and this file's
   own reads above) stays stale indefinitely. This runs on a timer instead,
   so the schedule stays current with zero action from anyone.

   Windowed on purpose: this function's only job is keeping the GroupMe posts
   correct, and composePost() above never looks more than ~7 days ahead — so
   only mpg_schedule/mpg_overrides docs in a small rolling window are
   read/written (not the whole year the client syncs), keeping every run
   cheap. mpg_app/pwp is synced in full (it's only ~52 small week objects).

   NOTE: syncHostKey/syncSameHost/SYNC_HOST_ALIASES are deliberately NOT
   named hostKey/sameHost/HOST_ALIASES — this file already has a differently
   -behaved hostKey()/normName() above (used for @mention matching, in the
   @mentions section). A same-named function here would silently shadow that one
   (duplicate top-level function declarations are legal JS — the later one
   wins) and quietly break @mentions with no error anywhere. Keep names
   distinct from the @mention helpers above.
   ========================================================================== */

/* ---- ported verbatim from morning-prayer-app/app.js ---- */

function pad(n) { return (n < 10 ? '0' : '') + n; }

function normSpace(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }

// Honorific-stripping + known sheet-side spelling fixes, so a schedule host
// can be matched against an override host (mirrors app.js's HOST_ALIASES /
// hostKey / sameHost — kept in sync manually; see app.js if roster names change).
const SYNC_HOST_ALIASES = {
  'fikir slieshi': 'fikir sileshi',
  'artus woodberry': 'artus woodberry jr.',
  'cecilia': 'cecilia contreras',
  'jason solis-quisehuatl': 'jason solis'
};
function syncHostKey(name) {
  let n = normSpace(name).toLowerCase();
  const m = n.match(/^[a-z]\.\s+(.*)$/);
  if (m) n = m[1];
  return SYNC_HOST_ALIASES[n] || n;
}
function syncSameHost(a, b) { return syncHostKey(a) !== '' && syncHostKey(a) === syncHostKey(b); }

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
        if (s[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
// Accepts "2026-01-05", "1/5/2026", and "Mon, Jan 05, 2026".
function parseSheetDate(v) {
  const s = normSpace(v);
  if (!s) return '';
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return m[3] + '-' + pad(+m[1]) + '-' + pad(+m[2]);
  m = s.match(/^(?:[A-Za-z]{3},\s*)?([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m && MONTHS[m[1].toLowerCase()] != null) {
    return m[3] + '-' + pad(MONTHS[m[1].toLowerCase()] + 1) + '-' + pad(+m[2]);
  }
  return '';
}

async function fetchCsv(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const text = await res.text();
  if (/^\s*</.test(text)) throw new Error('got a web page, not CSV — is the tab published to the web as CSV?');
  return parseCSV(text);
}

function headerIndex(row, names) {
  const lower = row.map(c => normSpace(c).toLowerCase());
  for (const n of names) {
    const i = lower.indexOf(n);
    if (i !== -1) return i;
  }
  return -1;
}

/* ---- rolling window: only the dates composePost() could ever use ---- */

const SYNC_WINDOW_BEFORE_DAYS = 3;
const SYNC_WINDOW_AFTER_DAYS = 10;

function syncWindowDates() {
  const from = addDaysISO(laToday(new Date()), -SYNC_WINDOW_BEFORE_DAYS);
  const n = SYNC_WINDOW_BEFORE_DAYS + SYNC_WINDOW_AFTER_DAYS + 1;
  const dates = [];
  for (let k = 0; k < n; k++) dates.push(addDaysISO(from, k));
  return dates;
}

/* ---- schedule: parse the FULL sheet (the 30-row guard needs full
   coverage, matching app.js's original half-published-tab protection),
   then diff/write only the windowed subset ---- */

function parseScheduleRows(rows) {
  const head = rows[0] || [];
  const ci = {
    date: headerIndex(head, ['date']),
    host: headerIndex(head, ['host']),
    event: headerIndex(head, ['event']),
    reading: headerIndex(head, ['daily reading', 'reading']),
    url: headerIndex(head, ['chapter link', 'link']),
    title: headerIndex(head, ['chapter title', 'title'])
  };
  if (ci.date === -1 || ci.host === -1) throw new Error('missing Date/Host columns');
  const incoming = {};
  rows.slice(1).forEach(r => {
    const iso = parseSheetDate(r[ci.date]);
    if (!iso) return;
    const host = normSpace(r[ci.host]);
    const event = ci.event === -1 ? '' : normSpace(r[ci.event]);
    const dow = dowOf(iso);
    const weekday = dow >= 1 && dow <= 5;
    if (!host && !(weekday && event)) return;
    incoming[iso] = {
      date: iso,
      host,
      event,
      reading: ci.reading === -1 ? '' : normSpace(r[ci.reading]),
      readingUrl: ci.url === -1 ? '' : normSpace(r[ci.url]),
      readingTitle: ci.title === -1 ? '' : normSpace(r[ci.title])
    };
  });
  return { incoming, totalParsed: Object.keys(incoming).length };
}

async function syncScheduleWindowed(url, dates) {
  const rows = await fetchCsv(url);
  const { incoming, totalParsed } = parseScheduleRows(rows);
  if (totalParsed < 30) {
    throw new Error('only ' + totalParsed + ' rows parsed — refusing to touch the schedule');
  }

  const schedRefs = dates.map(iso => db.collection('mpg_schedule').doc(iso));
  const ovRefs = dates.map(iso => db.collection('mpg_overrides').doc(iso));
  const snaps = await db.getAll(...schedRefs, ...ovRefs);

  const batch = db.batch();
  let changed = 0, deleted = 0, cleared = 0;
  dates.forEach((iso, i) => {
    const sSnap = snaps[i], oSnap = snaps[dates.length + i];
    const nw = incoming[iso];
    const cur = sSnap.exists ? sSnap.data() : null;
    if (nw) {
      if (!cur || ['host', 'event', 'reading', 'readingUrl', 'readingTitle'].some(f => (cur[f] || '') !== nw[f])) {
        batch.set(sSnap.ref, nw); changed++;
      }
    } else if (cur) {
      batch.delete(sSnap.ref); deleted++;
    }
    // reconcile: sheet now matches an override -> the override has been applied
    if (oSnap.exists) {
      const o = oSnap.data();
      if (nw && (syncSameHost(nw.host, o.host) || nw.host === o.host)) {
        batch.delete(oSnap.ref); cleared++;
      }
    }
  });
  await batch.commit();
  return { checked: dates.length, changed, deleted, overridesCleared: cleared, totalParsed };
}

/* ---- PWP: no windowing needed, it's only ~52 small week objects ---- */

async function syncPwpFromSheet(url) {
  const rows = await fetchCsv(url);
  const head = rows[0] || [];
  const ci = {
    month: headerIndex(head, ['month']),
    week: headerIndex(head, ['week']),
    date: headerIndex(head, ['date']),
    weekly1: headerIndex(head, ['weekly pwp #1']),
    weekly2: headerIndex(head, ['weekly pwp #2']),
    theme: headerIndex(head, ['monthly pwp #1']),
    quote: headerIndex(head, ['monthly pwp #2']),
    activity: headerIndex(head, ['monthly pwp #3'])
  };
  if (ci.week === -1 || ci.date === -1) throw new Error('missing Week/Date columns');
  const weeks = {};
  rows.slice(1).forEach(r => {
    const iso = parseSheetDate(r[ci.date]);
    const month = parseInt(r[ci.month], 10);
    const week = normSpace(r[ci.week]);
    if (!iso || !week || isNaN(month)) return;
    const key = month + '|' + week;
    const w = weeks[key] || (weeks[key] = {
      month, week, startDate: iso, endDate: iso,
      weekly1: '', weekly2: '', monthlyTheme: '', monthlyQuote: '', monthlyActivity: ''
    });
    if (iso < w.startDate) w.startDate = iso;
    if (iso > w.endDate) w.endDate = iso;
    [['weekly1', ci.weekly1], ['weekly2', ci.weekly2], ['monthlyTheme', ci.theme],
     ['monthlyQuote', ci.quote], ['monthlyActivity', ci.activity]].forEach(([f, i]) => {
      const v = i === -1 ? '' : normSpace(r[i]);
      if (v && !w[f]) w[f] = v;
    });
  });
  const list = Object.values(weeks).sort((a, b) => a.startDate < b.startDate ? -1 : 1);
  if (list.length < 10) throw new Error('only ' + list.length + ' PWP weeks parsed');

  const current = await pwpWeeks();
  if (JSON.stringify(list) !== JSON.stringify(current)) {
    await db.collection('mpg_app').doc('pwp').set({ weeks: list });
    return { status: 'updated', weeks: list.length };
  }
  return { status: 'unchanged', weeks: list.length };
}

/* ---- orchestrator: both jobs run independently — one failing must not
   block the other (mirrors app.js's syncAll per-job try/catch) ---- */

async function runSync() {
  const dates = syncWindowDates();
  const settSnap = await db.collection('mpg_app').doc('settings').get();
  const settings = settSnap.exists ? settSnap.data() : {};
  const result = {
    ranAt: new Date().toISOString(),
    window: { from: dates[0], to: dates[dates.length - 1] },
    schedule: null, pwp: null, errors: []
  };
  if (settings.scheduleCsvUrl) {
    try { result.schedule = await syncScheduleWindowed(settings.scheduleCsvUrl, dates); }
    catch (e) { result.errors.push('schedule: ' + (e.message || e)); }
  } else result.errors.push('schedule: no scheduleCsvUrl set');
  if (settings.pwpCsvUrl) {
    try { result.pwp = await syncPwpFromSheet(settings.pwpCsvUrl); }
    catch (e) { result.errors.push('pwp: ' + (e.message || e)); }
  } else result.errors.push('pwp: no pwpCsvUrl set');
  return result;
}

/* ---- 3. the automatic sync — keeps Firestore fresh without anyone ever
   needing to open the member app. Runs every 30 min, 7 AM-10:30 PM Pacific
   (comfortably covers same-day edits before the 7 PM post). No secrets:
   this never talks to GroupMe, only Firestore + the published Sheet CSVs. ---- */
exports.wmScheduleSync = onSchedule(
  { schedule: '*/30 7-22 * * *', timeZone: TZ, region: REGION },
  async () => {
    const result = await runSync();
    logger.info('wmScheduleSync: done', result);
  }
);

/* ============================================================================
   4. Morning Prayer member and admin actions (callable from the app).
   The code lives in mpg-members.js; see the top of that file for who may do
   what. Exported here by name so the deploy guard can check the list.
   ========================================================================== */
const mpgCallables = require('./mpg-members').callables({ db, region: REGION });
exports.mpgMember = mpgCallables.mpgMember;
exports.mpgAdmin = mpgCallables.mpgAdmin;
