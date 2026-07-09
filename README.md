# WM GroupMe Prayer-Gathering Post

Automatically posts to the Work Mission **GroupMe** every evening at **7:00 PM Pacific** about the
**next day's** prayer gathering — the host, the 7:00 AM time, and the full Zoom join details — or a
holiday notice, or nothing, based on the schedule.

It runs entirely in the cloud as a **Firebase Cloud Function** (no computer needs to stay on) and
reuses the schedule that the [morning-prayer-app](https://github.com/lovelaceaml-hub/morning-prayer-app)
already keeps in Firestore, so there is no separate spreadsheet to maintain.

- **Where it runs:** Firebase project `lv-wm-prayer` (same project as the prayer app).
- **What it posts through:** a GroupMe **bot** (the bot's ID is stored as a Firebase secret).
- **When:** every day at 7:00 PM America/Los_Angeles.

## Layout
- `functions/index.js` — the scheduled function `wmGroupmePost` and a read-only preview endpoint.
- `functions/package.json` — its dependencies.
- `firebase.json` / `.firebaserc` — deploy config (targets `lv-wm-prayer`).
- `docs/` — plain-language **User Manual**, **Setup Guide**, and **Creation Guide**.

## The three kinds of post
| Tomorrow is… | The post |
| --- | --- |
| A gathering (a member is hosting) | Host + 7:00 AM + Join Zoom Meeting + Meeting ID + Passcode |
| A **Prayer Daily** (holiday) day | "There is no meeting tomorrow. Please complete the Pray Daily app…" |
| A volunteer slot | Same as a gathering, but "Host: still needed — please volunteer!" |
| Nothing scheduled | Nothing is posted |

Every post ends with: *"Let's walk with Mother 24 hours a day! God bless you!"*

See `docs/USER-MANUAL.md` for day-to-day use and `docs/SETUP-GUIDE.md` to deploy from scratch.
