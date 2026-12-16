# Handoff: WM GroupMe prayer post

## Current state (2026-10-02 UTC, the night of October 1 in Las Vegas)

- **Nightly GroupMe post: paused** since 2026-09-14. Its Cloud Scheduler job
  `firebase-schedule-wmGroupmePost-us-central1` is PAUSED, so nothing posts. The code, bot and
  secrets are kept. Resuming is Anthony's call only.
- **Schedule sync: live.** `wmScheduleSync` runs every 30 minutes from 7 AM to 10:30 PM Pacific
  and keeps the Morning Prayer app's hosts current (https://lv-wm-prayer.web.app).
- **Preview endpoint: live, private since 2026-12-15.** It answers 403 to the public.
  https://us-central1-lv-wm-prayer.cloudfunctions.net/wmGroupmePostPreview
- **Runtime:** Node.js 22 on all three functions since 2026-10-02 06:55 UTC.
- **Release button works.** First real run: 2026-10-02 06:53 UTC,
  https://github.com/lovelaceaml-hub/wm-groupme-prayer-post/actions/runs/36975719008 (green, all
  three functions updated).
- **Live matches main at `12e1cfa` (released 2026-12-15 Pacific).** Release run 49732052959 is marked failed:
  it updated `wmGroupmePost` and `wmScheduleSync`, then could not make the preview private, because the release
  account may not change who can call a function. `wmGroupmePostPreview` was deployed from the Mac with the
  Firebase CLI. Until that account gets the permission, a release that changes the preview's access fails again.
- The release did not turn the nightly post back on. It is still paused.

## Change log

### 2026-12-15: Morning Prayer member and admin Functions (released December 15)

Both were deployed from the Mac with the Firebase CLI, because the release account may not make a Function callable.
Only `mpgMember` and `mpgAdmin` were deployed; the GroupMe Functions were not touched and the post is still paused.

Branch `morning-prayer-member-actions`. Adds `mpgMember` and `mpgAdmin` (`functions/mpg-members.js`),
adds them to `PINNED_FUNCTIONS` and the setup script, and adds `test/` (fake Firestore, made-up people).
The GroupMe Functions' code is unchanged. Release this BEFORE the morning-prayer-app pull request.
The new Functions need public invoke access, and the release account could not set access on
2026-12-15 (see Current state), so the first release needs either that permission or a deploy from
the Mac by Anthony.

Follow-up commits on the same branch (coordinator review): the old admin PIN hash was readable by
anyone, so an unlock with it only allows choosing a new PIN (`mustChange`); every other admin action
is refused until then. New admin PINs are 6 digits (unlock still takes the old 4-digit PIN once).
The member hash move now runs when the new admin PIN is chosen, and on later unlocks.

Release order: 1. this repo's Functions; 2. morning-prayer-app Hosting; 3. Anthony unlocks Manage
and chooses a new 6-digit admin PIN straight away; 4. morning-prayer-app "Firestore rules release"
(removes the first-PIN exception, so the member list is fully read-only for browsers).

### 2026-12-09: cleanup review, not released

Branch `cleanup/2026-12-09`. Comment and doc fixes only (Friday preview has no Zoom block,
AGENTS.md no longer says the setup script uses a bare `--only functions`, this current-state
note). No code behavior changed and nothing was deployed.

### 2026-11-03 (Pacific): end-to-end review, not released

Branch `review/2026-11-03`; full write-up in `docs/reviews/2026-11-03-review.md`. Nothing was
deployed; the code changes go live only with the next release through the workflow.

- `wmGroupmePost`: the `mpg_sent` marker is claimed with an atomic `create()` just before posting
  (no double post from overlapping runs; a failed post frees the date) and no longer stores the
  post text. Members lookup sends the token in a header, checks status and times out; the post
  times out after 15 s; a warning is logged over 1000 characters. Expired `GROUPME_PAUSE_UNTIL`
  guard removed.
- `wmGroupmePostPreview`: impossible dates fall back to tomorrow; a compose error returns 500.
- `scripts/setup-wm-bot.mjs`: deploys the three named functions with `firebase-tools@15`.
- Release workflow: `actions/checkout` and `actions/setup-node` v4 to v5.
- Docs: Meeting ID and passcode removed from the User Manual; real member names there replaced with
  "B. Example Host"; paused status and release path stated.

### 2026-10-17: full-suite testing rule

`c1a829e` added the full-suite testing rule to AGENTS.md and `.github/copilot-instructions.md`.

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

1. Done 2026-11-03 (setup script narrowed, Actions v5, pause guard removed). See the review doc
   for what is left: dependency majors, moving the Zoom details out of code. (The preview is private since 2026-12-15.)
2. Node.js 22 updates end 2027-10-31 (the guard warns from 2027-04-30). Rotate the deploy key by
   2027-09-29.
