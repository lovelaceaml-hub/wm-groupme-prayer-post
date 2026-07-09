'use strict';

/* ============================================================================
   WM Prayer Gathering — automatic GroupMe post
   ----------------------------------------------------------------------------
   Every evening at 7:00 PM Pacific this posts a reminder to the Work Mission
   GroupMe about the NEXT day's prayer gathering, reusing the same schedule the
   morning-prayer-app already keeps in Firestore. Three outcomes:

     • a member is hosting  -> gathering reminder (host + 7:00 AM + Zoom link)
     • PRAY DAILY APP day   -> "no meeting tomorrow, use the Pray Daily app"
     • nothing scheduled    -> no post at all

   Data model (written by morning-prayer-app/app.js):
     mpg_schedule/{YYYY-MM-DD}  { date, host, event, reading, ... }
     mpg_overrides/{YYYY-MM-DD} { host, prevHost, ... }   (override host wins)
     mpg_app/settings           { zoomUrl, ... }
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

// "Monday, June 29" for a YYYY-MM-DD (stable regardless of server timezone).
function fmtDate(iso) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC'
  });
}

/* ---- message text for a given day ---- */
function buildMessage(iso, host, event, zoom) {
  const when = fmtDate(iso);
  const tagline = '\n\nLet’s walk with Mother 24 hours a day! God bless you!';
  if (host === APP_HOST) {
    return 'There is no meeting tomorrow. Please complete the Pray Daily app in place of WM Prayer Gathering.' + tagline;
  }
  const hostLine = host === OPEN_HOST
    ? 'Host: still needed — please volunteer!'
    : 'Host: ' + host;
  return '🙏 Tomorrow’s WM Prayer Gathering — ' + when + '\n' +
    hostLine + '\n\n' +
    GATHERING_TIME + ' Prayer Gathering\n' +
    'Join Zoom Meeting\n' +
    zoom + '\n\n' +
    'Meeting ID: ' + MEETING_ID + '\n' +
    'Passcode: ' + PASSCODE + tagline;
}

/* ---- decide what (if anything) to post for a date ----
   Mirrors the app's effectiveHost(): an override host wins over the sheet. */
async function computePost(iso) {
  const [schedSnap, ovSnap, setSnap] = await Promise.all([
    db.collection('mpg_schedule').doc(iso).get(),
    db.collection('mpg_overrides').doc(iso).get(),
    db.collection('mpg_app').doc('settings').get()
  ]);
  const entry = schedSnap.exists ? (schedSnap.data() || {}) : null;
  const ov = ovSnap.exists ? (ovSnap.data() || {}) : null;
  const host = (ov && ov.host) ? ov.host : (entry ? (entry.host || '') : '');
  const event = entry ? (entry.event || '') : '';
  const zoom = (setSnap.exists && setSnap.data().zoomUrl) || DEFAULT_ZOOM_URL;

  if (!host) return { date: iso, host: '', willPost: false, text: '' };
  return { date: iso, host, willPost: true, text: buildMessage(iso, host, event, zoom) };
}

/* ---- GroupMe Bot API ---- */
async function postToGroupMe(botId, text) {
  const resp = await fetch('https://api.groupme.com/v3/bots/post', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bot_id: botId, text: text })
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw new Error('GroupMe post failed: ' + resp.status + ' ' + detail);
  }
}

/* ---- 1. the daily 7:00 PM Pacific post ---- */
exports.wmGroupmePost = onSchedule(
  { schedule: '0 19 * * *', timeZone: TZ, region: REGION, secrets: [GROUPME_BOT_ID] },
  async () => {
    const iso = addDaysISO(laToday(new Date()), 1); // tomorrow
    const info = await computePost(iso);
    if (!info.willPost) {
      logger.info('wmGroupmePost: nothing scheduled — no post', { date: iso });
      return;
    }
    const marker = db.collection('mpg_sent').doc(iso);
    if ((await marker.get()).exists) {
      logger.info('wmGroupmePost: already posted for this date — skipping', { date: iso });
      return;
    }
    await postToGroupMe(GROUPME_BOT_ID.value(), info.text);
    await marker.set({ t: Date.now(), text: info.text });
    logger.info('wmGroupmePost: posted', { date: iso, host: info.host });

    // prune dedup markers older than 30 days
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    const old = await db.collection('mpg_sent').where('t', '<', cutoff).get();
    await Promise.all(old.docs.map(m => m.ref.delete().catch(() => {})));
  }
);

/* ---- 2. preview endpoint (read-only, never posts) ----
   Lets us verify the exact text for any date, e.g. to confirm the holiday and
   no-post cases without touching real data or the group:
     /wmGroupmePostPreview            -> tomorrow
     /wmGroupmePostPreview?date=2026-01-01
   Returns JSON { date, host, willPost, text }. The schedule is already
   world-readable via Firestore rules, so this exposes nothing new. */
exports.wmGroupmePostPreview = onRequest({ region: REGION }, async (req, res) => {
  const q = (req.query.date || '').toString();
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : addDaysISO(laToday(new Date()), 1);
  const info = await computePost(iso);
  res.set('Cache-Control', 'no-store');
  res.json(info);
});
