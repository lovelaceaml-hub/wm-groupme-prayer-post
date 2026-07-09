# Creation Guide — how the WM GroupMe post works

For whoever maintains, changes, or rebuilds this later.

---

## The idea

GroupMe has a simple, official **Bot API**: you register a bot in a group and `POST` text to it.
So the whole thing is a small scheduled job in the cloud that, each evening, decides what tomorrow's
prayer-gathering post should say and sends it to the bot. No always-on computer is needed (unlike
the Signal side, which has no API and needs a server).

## Shape

```
Firebase (project lv-wm-prayer)
  Cloud Scheduler ──(daily 7:00 PM PT)──▶ wmGroupmePost
                                             ├─ read tomorrow from Firestore:
                                             │    mpg_schedule/{date} + mpg_overrides/{date}
                                             │    (override host wins; PRAY DAILY APP = holiday,
                                             │     VOLUNTEER = open, zoomUrl from mpg_app/settings)
                                             ├─ build the message (buildMessage)
                                             └─ POST to GroupMe Bot API ──▶ the group
                                          (dedup marker written to mpg_sent/{date})
```

Data comes from the **morning-prayer-app**, which syncs the *2026 Schedule – Prayer Gathering*
Google Sheet into Firestore. This project only reads it, so the two stay in step automatically.

## The code — `functions/index.js`

- **`wmGroupmePost`** — `onSchedule('0 19 * * *', { timeZone: 'America/Los_Angeles' })`, region
  `us-central1`. Computes *tomorrow* (Pacific), reads `mpg_schedule/{date}` and applies
  `mpg_overrides/{date}` (an approved override host wins, mirroring the app's `effectiveHost`),
  builds the text, and posts it. Writes `mpg_sent/{date}` so a retry/redeploy can't double-post;
  prunes those markers after 30 days.
- **`wmGroupmePostPreview`** — a read-only HTTP endpoint returning `{date, host, willPost, text}`
  for any `?date=`. Used to check wording safely; it never posts.
- **`buildMessage(iso, host, event, zoom)`** — the three message shapes (gathering / holiday /
  volunteer), each ending with the closing line. Meeting ID and Passcode are the constants
  `MEETING_ID` / `PASSCODE`; the Zoom link comes from `mpg_app/settings.zoomUrl`.
- Date helpers (`laToday`, `addDaysISO`, `fmtDate`) keep everything anchored to the Pacific
  calendar and DST-safe.

## Secrets & config

- **`GROUPME_BOT_ID`** — a Firebase secret (`firebase functions:secrets:set GROUPME_BOT_ID`). The
  bot's post URL is `POST https://api.groupme.com/v3/bots/post` with `{ bot_id, text }`.
- The GroupMe **group** is determined by which group the bot was created in — not by any value in
  this repo.

## Deploy ownership (important)

This repo is the **sole owner of Cloud Functions** in `lv-wm-prayer`. The prayer app repo deploys
only hosting + Firestore rules. Keep it that way: deploy functions only from here, and deploy the
prayer app with `--only hosting,firestore`.

## Rebuild from nothing

1. `firebase login` as the owner of `lv-wm-prayer`.
2. Create a GroupMe bot, set `GROUPME_BOT_ID` secret (Setup Guide, Steps 1–2).
3. `firebase deploy --only functions`.
That's the whole system. Built on Firebase Functions v2, the same pattern as the sibling
`worship-duty-app/functions`.
