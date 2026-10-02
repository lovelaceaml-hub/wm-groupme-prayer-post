# Handoff: WM GroupMe prayer post

## Current state (2026-10-02 UTC, the night of October 1 in Las Vegas)

- **Nightly GroupMe post: paused** since 2026-09-14. Its Cloud Scheduler job
  `firebase-schedule-wmGroupmePost-us-central1` is PAUSED, so nothing posts. The code, bot and
  secrets are kept. Resuming is Anthony's call only.
- **Schedule sync: live.** `wmScheduleSync` runs every 30 minutes from 7 AM to 10:30 PM Pacific
  and keeps the Morning Prayer app's hosts current (https://lv-wm-prayer.web.app).
- **Preview endpoint: live.**
  https://us-central1-lv-wm-prayer.cloudfunctions.net/wmGroupmePostPreview
- **Runtime:** Node.js 22 on all three functions since 2026-10-02 06:55 UTC.
- **Release button works.** First real run: 2026-10-02 06:53 UTC,
  https://github.com/lovelaceaml-hub/wm-groupme-prayer-post/actions/runs/36975719008 (green, all
  three functions updated).

## Change log

### 2026-10-01 (Pacific): Node.js 20 to 22, release button fixed

Why: Google stops updates to Node.js 20 Cloud Functions on 2026-10-30, and `wmScheduleSync` keeps
Morning Prayer's schedule current. Found by the 2026-10-01 git cleanup audit.

- PR #4 (https://github.com/lovelaceaml-hub/wm-groupme-prayer-post/pull/4), merged as `5710719`:
  runtime `nodejs22` in `firebase.json`, `functions/package.json` engines and the release
  workflow; the deploy guard's runtime check now knows Node.js 20 and 22 dates; README status.
- Release button: the deploy step sets `FIREBASE_SKIP_INFORMATIONAL_IAM` (Anthony's go in chat).
  firebase-tools otherwise stops on its advisory `actAs` test against the App Engine account,
  which these functions never run as. It grants nothing.
- Starting point: `main` at `9f60a4f`, clean, no pre-existing local work. Changes were made in a
  separate worktree; Anthony's checkout was not touched.

Evidence:

- Local, Node.js 22.23.3: `npm ci`, `node --check`, guard `source` check pass; guard date cases
  with a fake clock 7 of 7; preview output byte-identical to the live endpoint for 10 dates;
  read-only sync rehearsal (writes blocked) fetched and parsed both Sheets.
- Live, after release: all three functions ACTIVE on `nodejs22`; GroupMe scheduler job still
  PAUSED; sync job ENABLED; live preview identical to the tested code for 10 dates; one sync run
  triggered at 06:56 UTC logged `wmScheduleSync: done` on revision `wmschedulesync-00003-cex`
  with `errors: []` (14 days checked, nothing needed changing; PWP 53 weeks unchanged); the
  Morning Prayer data showed hosts matching the schedule Sheet for 2026-10-01 to 2026-10-10.
- Not checked: the Morning Prayer pages themselves, which sit behind a member name and PIN.

## Next work (none urgent)

1. `scripts/setup-wm-bot.mjs` still deploys with a bare `--only functions`; narrow it to the three
   named functions before anyone reruns it.
2. The GitHub Actions runner warns that `actions/checkout@v4` and `actions/setup-node@v4` target
   Node.js 20 (GitHub already runs them on 24); move to newer major versions sometime.
3. Dead code: the `GROUPME_PAUSE_UNTIL` guard in `functions/index.js` expired on 2026-08-09.
4. Node.js 22 updates end 2027-10-31 (the guard warns from 2027-04-30). Rotate the deploy key by
   2027-09-29.
