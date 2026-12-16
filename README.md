# WM GroupMe Prayer-Gathering Post

Automatically posts to the Work Mission **GroupMe** every evening at **7:00 PM Pacific** about the
**next day's** prayer gathering — the host, the 7:00 AM time, and the full Zoom join details — or a
holiday notice, or nothing, based on the schedule.

## Quick links

- **Website:** none — this posts to GroupMe automatically every night at 7 PM; there's nothing to open.
- **Status:** Nightly GroupMe post paused since 2026-09-14 (its Cloud Scheduler job is paused, which
  is reversible; it posts nothing until someone resumes it). Schedule sync live: `wmScheduleSync`
  keeps the Morning Prayer schedule current every 30 minutes.
- **Docs:**
  - [Handoff](docs/HANDOFF.md), current state, change log and next work
  - [Agent instructions](AGENTS.md), deploy rules and checks for any AI agent working here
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
- `functions/mpg-members.js` — `mpgMember` and `mpgAdmin`, the callable Functions the Morning Prayer
  app uses for PINs, admin settings, PIN resets, tap-to-mark attendance and the roster and Zoom
  attendance sync (the browser may no longer write those itself). Who may do what is explained at
  the top of the file.
- `functions/package.json` — its dependencies.
- `test/` — tests for `mpg-members.js` with an in-memory fake Firestore (made-up people only).
- `firebase.json` / `.firebaserc` — deploy config (targets `lv-wm-prayer`).
- `scripts/` — the one-time **Set Up WM Bot** helper (bot picture and @mentions). It deploys the
  five named functions straight from the Mac, so run it only on Anthony's go.
- `assets/` — the bot's logo.
- `docs/` — plain-language **User Manual**, **Setup Guide**, and **Creation Guide**.

## Tests

`node --test test/mpg-members.test.js` (after `npm ci --prefix functions`) tests the Morning Prayer
member and admin Functions against an in-memory fake Firestore; nothing reaches a real project.
The GroupMe post itself has no automated tests yet: `node --check functions/index.js` only confirms
the code parses. The release guard's own check is `bash .github/scripts/deploy-guard.sh source`.

## Deploying

It's deployed as five Firebase Cloud Functions (`wmGroupmePost`, `wmGroupmePostPreview`,
`wmScheduleSync`, and Morning Prayer's `mpgMember` and `mpgAdmin`) from this repo, after the GroupMe
bot ID is stored as a Firebase secret. Always name all five; never run a bare `firebase deploy` or a bare `--only functions`, because the
`lv-wm-prayer` project is shared with Morning Prayer:

```bash
firebase deploy --only functions:wmGroupmePost,functions:wmGroupmePostPreview,functions:wmScheduleSync,functions:mpgMember,functions:mpgAdmin --project lv-wm-prayer
```

The full steps are in the [Setup Guide](docs/SETUP-GUIDE.md).

### Releasing from a cloud session

Added 2026-09-28 with PR #3 (Cloud Deploys plan). The rules above still apply.

- There is no preview for this repository.
- Production: only when Anthony says in chat to release the GroupMe post, or when he presses Run
  workflow himself at
  https://github.com/lovelaceaml-hub/wm-groupme-prayer-post/actions/workflows/firebase-release.yml
  (branch `main`). This is enforced by instruction, not by GitHub (GitHub Free has no protected
  branches). If the permission system refuses, do not work around it.
- Pinned scope: the command above with `--non-interactive`, built from `PINNED_FUNCTIONS` in
  `.github/scripts/deploy-guard.sh`. It never uses `--force`, refuses to run between 18:30 and
  19:15 Pacific, and fails closed unless `functions/index.js` exports exactly those five.
- Permission pre-check: firebase-tools tests `actAs` on the App Engine default account before any
  Functions deploy, and the deploy account deliberately lacks it (2nd gen Functions run as the
  compute account instead). The deploy step therefore sets `FIREBASE_SKIP_INFORMATIONAL_IAM`
  (Anthony's go, 2026-10-01), which skips only firebase-tools' advisory permission self-tests;
  Google still authorizes every real API call.
- First real release: 2026-10-02 06:53 UTC (October 1 in Las Vegas), green, all three Functions
  updated:
  https://github.com/lovelaceaml-hub/wm-groupme-prayer-post/actions/runs/36975719008
- Runtime: `firebase.json` uses `nodejs22` (moved from `nodejs20` in October 2026, before Google
  stopped updates to Node.js 20 functions on 2026-10-30). Google stops updates to Node.js 22
  functions on 2027-10-31; the button warns from 2027-04-30 and refuses after 2027-10-31 until
  the runtime moves again (a separate reviewed change).
- The button does NOT deploy Morning Prayer's Hosting or Firestore rules.
- Rollback: there is no one-click rollback for Functions. Revert the change on `main`, then
  release again. Functions console: https://console.firebase.google.com/project/lv-wm-prayer/functions
- Deploy key: service account `gh-functions-deploy@lv-wm-prayer` in the repository secret
  `FIREBASE_SERVICE_ACCOUNT`. It can deploy code that runs as the project's default compute
  account, which holds Editor on `lv-wm-prayer`, so treat the key as Editor-level. Rotate the key
  by 2027-09-29.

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

**Friday (7 PM)**: instead of a next-day feature, it posts **next week's host lineup** (Mon to Fri),
hosts only with no Zoom block (the daily posts carry it). **Saturday** posts nothing.

Every post ends with: *"Let's walk with Mother 24 hours a day! God bless you!"*

See `docs/USER-MANUAL.md` for day-to-day use and `docs/SETUP-GUIDE.md` to deploy from scratch.
