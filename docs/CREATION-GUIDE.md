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
  Cloud Scheduler ──(every 30 min, 7 AM-10:30 PM PT)──▶ wmScheduleSync
                                             ├─ fetch the published-CSV Sheet links from
                                             │    mpg_app/settings (scheduleCsvUrl, pwpCsvUrl)
                                             └─ diff/write mpg_schedule + mpg_overrides (a small
                                                  rolling window) and mpg_app/pwp (in full)

  Cloud Scheduler ──(daily 7:00 PM PT)──▶ wmGroupmePost
                                             ├─ read tomorrow from Firestore:
                                             │    mpg_schedule/{date} + mpg_overrides/{date}
                                             │    (override host wins; PRAY DAILY APP = holiday,
                                             │     VOLUNTEER = open, zoomUrl from mpg_app/settings)
                                             ├─ build the message (buildMessage)
                                             └─ POST to GroupMe Bot API ──▶ the group
                                          (dedup marker written to mpg_sent/{date})
```

Data comes from the **morning-prayer-app**'s Google Sheets (*2026 Schedule – Prayer Gathering* →
`mpg_schedule`, *PWP Card 2026* → `mpg_app/pwp`). The prayer app has its own client-side sync too
(runs when a member's browser has the app open), but that alone left Firestore stale for days at a
time whenever nobody happened to open the app — this project's `wmScheduleSync` (added 2026-08-01)
closes that gap by syncing on its own timer, so this repo now **both reads and writes** those
collections, not read-only as originally documented.

## The code — `functions/index.js`

- **`wmGroupmePost`** — `onSchedule('0 19 * * *', { timeZone: 'America/Los_Angeles' })`, region
  `us-central1`. Computes *tomorrow* (Pacific) and calls `composePost()`, then posts it. Writes
  `mpg_sent/{date}` so a retry/redeploy can't double-post; prunes those markers after 30 days.
- **`composePost(tomorrowIso)`** — branches on `dowOf(tomorrow)`:
  - Mon–Fri → the featured `buildFeature()` block (gathering / holiday / volunteer, override host
    wins), then `readingBlock()` (tomorrow's `reading` + `readingUrl`) and `pwpBlock()` for the
    current week, plus a `📅 Rest of this week:` list of the remaining weekday hosts. `pwpBlock()`
    is one plain (no-emoji) section — the two weekly goals, and on the **Sunday** run (tomorrow =
    Monday, `dow === 1`, so `includeTheme` is true) the month's theme line folded into it.
  - Saturday (i.e. the **Friday** run) → a `📅 Hosts next week:` preview of next Mon–Fri (header
    only, **no Zoom block**), followed by `pwpBlock()` for **next** week.
  - Sunday (the **Saturday** run) → nothing.
  - The week lists use `getDays()` — one batched `db.getAll` over the schedule + override docs,
    dropping days with no host; `lineForDay()` formats each row.
  - PWP goals come from `pwpWeeks()` (reads `mpg_app/pwp.weeks`) and `pwpWeekFor(iso, weeks)`
    (the week whose `startDate..endDate` contains the day). Every new block returns `''` when its
    data is missing, so posts degrade gracefully.
  - **@mentions:** `composePost` also returns `mentions` — spans `{ name, at }` marking the host
    names to tag (the featured host on daily posts; every next-week host on the Friday post; the
    rest-of-week list is left un-tagged to avoid re-pinging). At post time `buildMentions()` reads
    the group's members (`fetchGroupMembers()` = bots-list → our `group_id` → members), matches
    each name with `matchMember()` (title-stripped, needs first + last; unmatched → skipped, stays
    plain text), and builds a GroupMe `mentions` attachment. **loci are measured in Unicode code
    points** (`codePointLen`, via the spread operator) because the posts contain emoji — using
    `String.length` (UTF-16) would shift tags right by one per preceding emoji. The whole step is
    wrapped in try/catch so a mention failure never blocks the post.
- **`wmGroupmePostPreview`** — a read-only HTTP endpoint returning `{date, willPost, text, mentions}`
  (the full composed post) for any `?date=`. Used to check every scenario safely; it never posts.
- **`wmScheduleSync`** — `onSchedule('*/30 7-22 * * *', { timeZone: 'America/Los_Angeles' })`. Ports
  `morning-prayer-app/app.js`'s client-side `syncSchedule`/`syncPwp` to run server-side via
  `firebase-admin` instead of waiting for a browser to open the member app. Reads the CSV links from
  `mpg_app/settings`, parses the full sheet (so the original ≥30-row "half-published tab" safety
  guard still sees full coverage), then diffs/batch-writes only a **rolling window**
  (`today-3 .. today+10`, `SYNC_WINDOW_BEFORE_DAYS`/`SYNC_WINDOW_AFTER_DAYS`) against
  `mpg_schedule`/`mpg_overrides` — `composePost()` above never looks further ahead than that, so
  there's no reason to touch the rest of the year on every run. `mpg_app/pwp` is synced in full (it's
  only ~52 small week objects). Logs a JSON summary (`{window, schedule:{changed,deleted,
  overridesCleared,totalParsed,checked}, pwp, errors}`) each run — check `firebase functions:log
  --only wmScheduleSync` if the schedule ever looks stale again.
  - **Gotcha for future edits:** this section ports `hostKey()`/`sameHost()`/`HOST_ALIASES` from
    app.js under the renamed `syncHostKey()`/`syncSameHost()`/`SYNC_HOST_ALIASES` — **do not**
    rename them back to match app.js. This file already has its own, differently-behaved
    `hostKey()`/`normName()` (used by `buildMentions()` for @mention matching); a same-named
    duplicate function declaration would silently shadow it (legal JS, no error) and quietly break
    @mentions with nothing in the logs to explain why.
  - The prayer app's own client-side sync still runs too (whenever someone opens it) — both write
    idempotent diffs against the same Sheet, so there's no conflict, just occasional redundant
    writes. `wmScheduleSync` doesn't scan `mpg_overrides` outside its window, so an override dated
    outside the rolling window won't self-clear until either its date rolls into the window or
    someone opens the member app — a deliberate scope limit, not a bug.
- **Constants:** Meeting ID / Passcode are `MEETING_ID` / `PASSCODE`; the closing `TAGLINE` ends
  every post; the Zoom link comes from `mpg_app/settings.zoomUrl`.
- Date helpers (`laToday`, `addDaysISO`, `dowOf`, `fmtDate`, `shortDate`) keep everything anchored
  to the Pacific calendar and DST-safe.

## Secrets & config

- **`GROUPME_BOT_ID`** — a Firebase secret (`firebase functions:secrets:set GROUPME_BOT_ID`). The
  bot's post URL is `POST https://api.groupme.com/v3/bots/post` with `{ bot_id, text, attachments }`.
- **`GROUPME_ACCESS_TOKEN`** — a Firebase secret used only to look up group members for @mentions.
  If it's ever missing, `GROUPME_ACCESS_TOKEN.value()` throws, which the post step swallows, so the
  bot still posts (just without mentions). Set by `scripts/Set Up WM Bot.command`.
- The GroupMe **group** is determined by which group the bot was created in — not by any value in
  this repo.
- **`scripts/Set Up WM Bot.command` + `scripts/setup-wm-bot.mjs`** — the one-time picture/@mention
  setup. Because GroupMe has no "edit bot" endpoint, the picture is attached by creating a new bot
  (new Bot ID) and destroying the old one; the script tests in the test group first, saves the two
  secrets, deploys, and rolls the Bot ID back if the deploy fails.

## Deploy ownership (important)

This repo is the **sole owner of Cloud Functions** in `lv-wm-prayer`. The prayer app repo deploys
only hosting + Firestore rules. Keep it that way: deploy functions only from here, and deploy the
prayer app with `--only hosting,firestore`.

## Rebuild from nothing

1. `firebase login` as the owner of `lv-wm-prayer`.
2. Create a GroupMe bot, set `GROUPME_BOT_ID` secret (Setup Guide, Steps 1–2).
3. `firebase deploy --only functions:wmGroupmePost,functions:wmGroupmePostPreview,functions:wmScheduleSync --project lv-wm-prayer`.
That's the whole system. Built on Firebase Functions v2, the same pattern as the sibling
`worship-duty-app/functions`.
