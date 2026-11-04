# User Manual — WM GroupMe Prayer-Gathering Post

How to use and adjust the automatic GroupMe post. For normal changes you never touch code — you
just keep your schedule sheet up to date.

---

## What it does automatically

Every evening at **7:00 PM (Las Vegas time)** it looks up **tomorrow** in your
*2026 Schedule – Prayer Gathering* Google Sheet and posts to the Work Mission GroupMe:

- **A gathering day** →
  > 🙏 Tomorrow's WM Prayer Gathering — Friday, July 10
  > Host: B. Example Host
  >
  > 7:00 AM Prayer Gathering
  > Join Zoom Meeting
  > (Zoom link)
  >
  > Meeting ID: (the `MEETING_ID` constant in functions/index.js)
  > Passcode: (the `PASSCODE` constant)
  >
  > 📖 Reading: (tomorrow's daily reading)
  > (link to the reading)
  >
  > This week's PWP goals:
  > • (Weekly PWP #1)
  > • (Weekly PWP #2)
  >
  > Let's walk with Mother 24 hours a day! God bless you!
- **A "Prayer Daily" (holiday) day** → *"There is no meeting tomorrow. Please complete the Pray
  Daily app in place of WM Prayer Gathering."* (plus the closing line)
- **A day still needing a host** → same as a gathering, but *"Host: still needed — please
  volunteer!"*
- **A day with nothing scheduled** (weekends/gaps) → **no post.**

**The daily reading + its link** come from the *Daily Reading* and *Chapter Link* columns of the
*2026 Schedule – Prayer Gathering* sheet, and appear only for tomorrow's featured meeting (the
week lists below stay as just dates + hosts).

**The weekly PWP goals** come from your *PWP Card 2026* sheet (Weekly PWP #1 / #2) and appear on
every daily post, matched to the current week's dates.

The weekly goals and the monthly theme share **one plain (no-emoji) PWP section.** On **Sunday**
nights only, the kickoff post adds a **"This month's theme:"** line to that same section (from the
*Monthly PWP #1* column) — just once a week.

On **Sunday–Thursday** nights, the post also adds a **"Rest of this week"** list of the remaining
weekday hosts (e.g. `Wed, Jul 22 — B. Example Host`; holidays show "No meeting (Pray Daily App)",
volunteer days show "Volunteer needed").

On **Friday** nights it posts **"Next week's hosts"** — the whole Mon–Fri lineup for the coming
week (no Zoom block; the daily posts carry that) — followed by **next week's** PWP goals.
**Saturday** posts nothing.

> **Important:** the reading, the PWP goals, and the theme only appear if that data is filled in on
> the connected **Google Sheets** (*2026 Schedule – Prayer Gathering* and *PWP Card 2026*). Editing
> a spreadsheet file on your Mac does **not** sync — always edit the online Google Sheets. If a
> reading or goal is blank, that line is simply left out and the rest of the post is unaffected.

The post appears from your GroupMe **bot** (name and picture you chose).

**Host @mentions:** the featured host's name is posted as a real GroupMe **@mention** — it shows
highlighted/tappable and **pings that person** that it's their day. The bot matches the schedule
name (e.g. "B. Example Host") to that person's GroupMe account by name, ignoring the title initial.
If it can't confidently match someone (they're not in the group, or their GroupMe nickname is too
different), their name is simply left as plain text — **no one wrong ever gets pinged.** The
**Friday** look-ahead @mentions each of next week's hosts once. To make this work the bot needs
your GroupMe access token saved once — that's what the **Set Up WM Bot** script does.

**Picture & @mentions setup:** double-click `scripts/Set Up WM Bot.command` (see the Setup Guide).
It handles the WM picture and turns on @mentions in one go, testing in your test group first.

---

## How the host is chosen each day

It is **not** stored anywhere in this project. Each night the function reads *tomorrow's row* from
your Google Sheet (through the prayer app's live copy of it) and uses whatever host name is there.
So the only thing you maintain is the sheet — exactly as you already do:

- Put a member's name in a date → that person is posted as the host.
- Put `PRAY DAILY APP` → the holiday "no meeting" notice is posted.
- Put `VOLUNTEER` → the "host still needed" version is posted.
- Leave a day out → nothing is posted.

**Changes you make in the sheet show up automatically, within 30 minutes at most — nothing else to
do.** (Before 2026-08-01, this only updated when someone happened to open the member app; now a
timer checks the sheet on its own every 30 minutes, all day, so it can't go stale even if nobody
opens the app.)

---

## Common changes

- **Who's hosting / holidays:** edit the Google Sheet. Nothing else to do.
- **The Zoom link, Meeting ID, or Passcode:** the link comes from the prayer app's settings
  (`mpg_app/settings.zoomUrl`); the Meeting ID and Passcode are constants near the top of
  `functions/index.js` (`MEETING_ID`, `PASSCODE`). Ask Claude to change them, then release through the Firebase release workflow (Anthony's go only).
- **The wording / closing line / 7:00 PM time:** in `functions/index.js` — `composePost()`
  (with `buildFeature()` for the featured "tomorrow" block) for wording and the `'0 19 * * *'`
  schedule for the time. Change, then release through the Firebase release workflow.
- **Which GroupMe group it posts to:** that is set by **which group the bot belongs to.** To move
  it to a different group, make a bot in that group and update the `GROUPME_BOT_ID` secret (see the
  Setup Guide, "Go live").
- **The bot's picture:** re-run `scripts/Set Up WM Bot.command` (GroupMe can't edit a bot's
  picture in place — the script swaps in a new bot with the picture for you). See the Setup Guide.

---

## Check what it will post (safe, never posts)

Open the preview link in a browser (address is printed when it's deployed), adding a date:

```
https://us-central1-lv-wm-prayer.cloudfunctions.net/wmGroupmePostPreview?date=2026-07-10
```

It returns the date, the host, whether it would post, and the exact text — try a gathering date, a
holiday date (e.g. `2026-01-01`), and a weekend to see all outcomes.

## Send a real test post

Post through the bot with a one-liner (this really posts to the bot's group):

```bash
curl -X POST https://api.groupme.com/v3/bots/post \
  -H 'Content-Type: application/json' \
  -d '{"bot_id":"<YOUR_BOT_ID>","text":"test"}'
```

## If posts stop

First: the post has been **paused on purpose since 2026-09-14**. Its Cloud Scheduler job
`firebase-schedule-wmGroupmePost-us-central1` is PAUSED, so nothing posts until Anthony resumes it.
If that is not the reason, read on.

Check the function logs in the Firebase Console → **Functions → wmGroupmePost → Logs**, and confirm
the bot still exists at https://dev.groupme.com/bots.
