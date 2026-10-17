# AGENTS.md: WM GroupMe prayer post

## Full-suite testing requires Anthony's explicit approval (2026-10-17)

This rule applies to every agent and project, including delegated agents, CI,
release wrappers and scheduled jobs. It supersedes any older instruction below
that says to run a full suite by default.

- Run a full repository or project test suite only when Anthony's current prompt
  explicitly requests full-suite testing, or after recommending the exact suite
  and receiving his explicit approval immediately before executing it.
- Approval covers only the named project, suite and run. A generic request to
  test, verify, finish, release or deploy is not approval for a full suite.
- Keep focused checks tied to the change: selected test files or cases, syntax,
  types, lint, guards and limited smoke checks. Do not recreate a full suite by
  splitting it into several supposedly focused commands.
- Full suites must not start automatically on pushes, pull-request updates,
  merges or schedules. In workflows, use a manual dispatch and an explicit
  `full_suite_approved` input that defaults to false. Agents may set it true only
  for the current user-authorized run; a release request alone does not qualify.
- Pass this rule and the precise approved scope to every helper. Before invoking
  a script, package command, deploy hook or workflow, inspect what it runs. Report
  focused evidence and any full suite left unrun without claiming a full pass.

## Orientation

Three Firebase Cloud Functions (2nd gen, Node.js 22, us-central1) in the Firebase project
`lv-wm-prayer`, which is shared with `morning-prayer-app` (its Hosting and Firestore rules):

- `wmGroupmePost`: the nightly 7 PM Pacific GroupMe post. **Paused since 2026-09-14** by pausing
  its Cloud Scheduler job `firebase-schedule-wmGroupmePost-us-central1` (reversible). It stays
  paused until Anthony says otherwise; never resume it on your own.
- `wmScheduleSync`: live, every 30 minutes from 7 AM to 10:30 PM Pacific. Copies the published
  schedule and PWP Sheets into Firestore so the Morning Prayer app (https://lv-wm-prayer.web.app)
  shows current hosts.
- `wmGroupmePostPreview`: live, read-only preview of what a post would say
  (https://us-central1-lv-wm-prayer.cloudfunctions.net/wmGroupmePostPreview?date=YYYY-MM-DD).

Read first: `README.md`, `docs/HANDOFF.md`, `functions/index.js`, `.github/scripts/deploy-guard.sh`.

## Plan and Build log

No active plan and no active section. The last plan that changed this repository is the
2026-09-28 Cloud Deploys plan, kept in the Projects root (`/Users/anthony/Projects/docs/`), not
here. Small maintenance changes are logged in `docs/HANDOFF.md` under "Change log".

## Verification

Before a release (Node.js 22, `npm_config_cache=/tmp/npm-cache` on Anthony's Mac):

```bash
npm ci --prefix functions
node --check functions/index.js
bash .github/scripts/deploy-guard.sh source
```

Read-only behaviour check: compare the preview handler's output for upcoming dates with the live
preview endpoint (the 2026-10-01 runtime move did this for 10 dates). Never call `wmGroupmePost`
or `wmScheduleSync` locally against production without blocking Firestore writes first.

After a release: `gcloud functions list --project lv-wm-prayer` shows all three ACTIVE on the
expected runtime; `gcloud scheduler jobs list --location us-central1 --project lv-wm-prayer`
shows the GroupMe job still PAUSED and the sync job ENABLED; the next `wmScheduleSync: done`
log line has `errors: []`.

## Traps and boundaries

- **Shared project.** Never run a bare `firebase deploy` or a bare `--only functions`; either can
  delete or overwrite what `morning-prayer-app` owns. Name all three functions.
- **Release path.** Production only on Anthony's go in chat, through the "Firebase release"
  workflow (`workflow_dispatch` on `main`):
  https://github.com/lovelaceaml-hub/wm-groupme-prayer-post/actions/workflows/firebase-release.yml.
  It refuses 18:30 to 19:15 Pacific, never uses `--force`, and deploys only `PINNED_FUNCTIONS`.
  Pushing to `main` deploys nothing by itself.
- **Runtime.** Node.js 22 until Google stops updates on 2027-10-31; the guard warns from
  2027-04-30 and refuses after that. Move `firebase.json`, `functions/package.json` engines and
  the workflow's Node version together.
- **Secrets.** `GROUPME_BOT_ID` and `GROUPME_ACCESS_TOKEN` live in Secret Manager; the deploy key is
  the GitHub secret `FIREBASE_SERVICE_ACCOUNT` (rotate by 2027-09-29). Never copy the Zoom meeting
  ID, passcode or any token into docs or logs.
- **`scripts/setup-wm-bot.mjs`** still runs a bare `--only functions` deploy. Do not run it until
  that is narrowed to the three named functions.
- Firestore data belongs to `morning-prayer-app`; this repo only reads it, plus the sync's
  windowed writes to `mpg_schedule`, `mpg_overrides` and `mpg_app/pwp`, and `mpg_sent` markers.
