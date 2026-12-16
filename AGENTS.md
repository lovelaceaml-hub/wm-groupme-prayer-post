# AGENTS.md: WM GroupMe prayer post

Shared defaults: `~/.claude/INSTRUCTIONS.md`

## Orientation

Five Firebase Cloud Functions (2nd gen, Node.js 22, us-central1) in the Firebase project
`lv-wm-prayer`, which is shared with `morning-prayer-app` (its Hosting and Firestore rules):

- `wmGroupmePost`: the nightly 7 PM Pacific GroupMe post. **Paused since 2026-09-14** via
  its Cloud Scheduler job `firebase-schedule-wmGroupmePost-us-central1` (reversible when
  requested).
- `wmScheduleSync`: live, every 30 minutes from 7 AM to 10:30 PM Pacific. Copies the published
  schedule and PWP Sheets into Firestore so the Morning Prayer app (https://lv-wm-prayer.web.app)
  shows current hosts.
- `wmGroupmePostPreview`: live, read-only preview of what a post would say
  (https://us-central1-lv-wm-prayer.cloudfunctions.net/wmGroupmePostPreview?date=YYYY-MM-DD).
- `mpgMember` and `mpgAdmin` (`functions/mpg-members.js`, added 2026-12-15): callable Functions the
  Morning Prayer app uses for PINs, admin settings, PIN resets, tap-to-mark attendance and the
  roster and Zoom attendance sync. They must be public to callers (invoker allUsers) and check who
  is asking themselves.

Read first: `README.md`, `docs/HANDOFF.md`, `functions/index.js`, `.github/scripts/deploy-guard.sh`.

## Plan and Build log

No active plan and no active section. The last plan that changed this repository is the
2026-09-28 Cloud Deploys plan, kept in the Projects root (`/Users/anthony/Projects/docs/`).
Small maintenance changes are logged in `docs/HANDOFF.md` under "Change log".

## Verification

Before a release (Node.js 22, `npm_config_cache=/tmp/npm-cache` on Anthony's Mac):

```bash
npm ci --prefix functions
node --check functions/index.js
bash .github/scripts/deploy-guard.sh source
node --test test/mpg-members.test.js
```

Read-only behaviour check: compare the preview handler's output for upcoming dates with the live
preview endpoint (the 2026-10-01 runtime move did this for 10 dates). When testing `wmGroupmePost`
or `wmScheduleSync` locally, mock or isolate Firestore writes from production.

After a release: `gcloud functions list --project lv-wm-prayer` shows all five ACTIVE on the
expected runtime; `gcloud scheduler jobs list --location us-central1 --project lv-wm-prayer`
shows the GroupMe job PAUSED and the sync job ENABLED; the next `wmScheduleSync: done`
log line has `errors: []`.

## Technical notes and conventions

- **Shared project.** Because `lv-wm-prayer` is shared with `morning-prayer-app`, target the
  five named functions explicitly (`PINNED_FUNCTIONS`) rather than bare `firebase deploy` or
  `--only functions`.
- **Release path.** Deploy via the "Firebase release" workflow (`workflow_dispatch` on `main`):
  https://github.com/lovelaceaml-hub/wm-groupme-prayer-post/actions/workflows/firebase-release.yml.
  The workflow skips the 18:30 to 19:15 Pacific posting window, omits `--force`, and deploys
  `PINNED_FUNCTIONS`. Pushing to `main` does not auto-deploy.
- **Runtime.** Node.js 22 until Google ends updates on 2027-10-31 (the guard warns starting
  2027-04-30). Update `firebase.json`, `functions/package.json` engines, and the workflow's
  Node version together.
- **Secrets.** `GROUPME_BOT_ID` and `GROUPME_ACCESS_TOKEN` live in Secret Manager; the deploy key
  is the GitHub secret `FIREBASE_SERVICE_ACCOUNT` (rotate by 2027-09-29). Keep Zoom meeting IDs,
  passcodes, and tokens out of docs and logs.
- **`scripts/setup-wm-bot.mjs`** deploys the five named functions (narrowed 2026-11-03). It runs
  from the Mac, outside the release workflow and its 18:30 to 19:15 window guard, so only on
  Anthony's go.
- Firestore data belongs to `morning-prayer-app`; this repo reads it and writes windowed updates
  to `mpg_schedule`, `mpg_overrides`, `mpg_app/pwp`, and `mpg_sent` markers.
