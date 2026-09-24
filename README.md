# WM GroupMe Prayer-Gathering Post

Automatically posts to the Work Mission **GroupMe** every evening at **7:00 PM Pacific** about the
**next day's** prayer gathering — the host, the 7:00 AM time, and the full Zoom join details — or a
holiday notice, or nothing, based on the schedule.

## Quick links

- **Website:** none — this posts to GroupMe automatically every night at 7 PM; there's nothing to open.
- **Status:** Live
- **Docs:**
  - [User Manual](docs/USER-MANUAL.md) — use and adjust the automatic GroupMe post
  - [Setup Guide](docs/SETUP-GUIDE.md) — deploy this from scratch
  - [Creation Guide](docs/CREATION-GUIDE.md) — how the WM GroupMe post works
  - [All documents →](docs/)
- **For testing:** https://us-central1-lv-wm-prayer.cloudfunctions.net/wmGroupmePostPreview — shows what tonight's post would say, without sending it.

It runs entirely in the cloud as a **Firebase Cloud Function** (no computer needs to stay on) and
reuses the schedule that the [morning-prayer-app](https://github.com/lovelaceaml-hub/morning-prayer-app)
already keeps in Firestore, so there is no separate spreadsheet to maintain.

- **Where it runs:** Firebase project `lv-wm-prayer` (same project as the prayer app).
- **What it posts through:** a GroupMe **bot** (the bot's ID is stored as a Firebase secret).
- **When:** every day at 7:00 PM America/Los_Angeles.

## Layout
- `functions/index.js` — the scheduled function `wmGroupmePost`, a read-only preview endpoint, and
  `wmScheduleSync` (every 30 min — keeps the schedule/PWP data synced from the Google Sheets on its
  own, no browser needed).
- `functions/package.json` — its dependencies.
- `firebase.json` / `.firebaserc` — deploy config (targets `lv-wm-prayer`).
- `scripts/` — the one-time **Set Up WM Bot** helper (bot picture and @mentions).
- `assets/` — the bot's logo.
- `docs/` — plain-language **User Manual**, **Setup Guide**, and **Creation Guide**.

## Tests

There are no automated tests yet. A quick safety check is `node --check functions/index.js`,
which only confirms the code parses.

## Deploying

It's deployed as a Firebase Cloud Function with `firebase deploy --only functions` from this repo,
after the GroupMe bot ID is stored as a Firebase secret. The full steps are in the
[Setup Guide](docs/SETUP-GUIDE.md).

## What it posts

**Weeknights (Sun–Thu, 7 PM)** — the next day's gathering **plus a "Rest of this week" list** of
the remaining weekday hosts:

| Tomorrow is… | The featured block |
| --- | --- |
| A gathering (a member is hosting) | Host + 7:00 AM + Join Zoom Meeting + Meeting ID + Passcode |
| A **Prayer Daily** (holiday) day | "There is no meeting tomorrow. Please complete the Pray Daily app…" |
| A volunteer slot | Same as a gathering, but "Host: still needed — please volunteer!" |

In the week list, each day shows `Wkdy, Mon D — Host` (holiday → "No meeting (Pray Daily App)", volunteer →
"Volunteer needed"; days with nothing scheduled are skipped).

**Friday (7 PM)** — instead of a next-day feature, it posts **next week's host lineup** (Mon–Fri)
with the standing Zoom block. **Saturday** posts nothing.

Every post ends with: *"Let's walk with Mother 24 hours a day! God bless you!"*

See `docs/USER-MANUAL.md` for day-to-day use and `docs/SETUP-GUIDE.md` to deploy from scratch.
