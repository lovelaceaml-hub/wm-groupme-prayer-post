# Setup Guide — WM GroupMe Prayer-Gathering Post

How to deploy this from scratch (or redeploy after changes). It deploys to the existing Firebase
project **`lv-wm-prayer`**, so it can read the prayer schedule already stored there.

You need: the `firebase` CLI logged in to the Google account that owns `lv-wm-prayer`, and a GroupMe
account that is a member of the target group.

---

## 1. Create the GroupMe bot

1. Go to **https://dev.groupme.com/bots** and sign in.
2. Click **Create Bot**, choose the target **group** (use a test group first), give it a **name**,
   and **Submit**.
3. Copy the **Bot ID** it shows.

### Give the bot a picture + turn on @mentions (the easy way)
**Just double-click `scripts/Set Up WM Bot.command`.** It asks for your GroupMe access token
(from https://dev.groupme.com/ → "Access Token"), then does everything below automatically:
uploads the WM logo, tests it in your test group and waits for you to confirm, then creates the
new bot with the picture, saves the token so host names become real @mentions, deploys, and
removes the old bot. If the deploy fails it rolls back so nothing breaks. Its deploy names the
three functions only (never a bare `--only functions`), but it runs from the Mac outside the
release workflow and its 18:30–19:15 Pacific check, so run it only on Anthony's go and not near 7 PM. The manual steps below
are only for reference.

### Give the bot a picture (manual reference)
GroupMe only accepts a picture that lives on **its own image service** — an outside URL (postimg,
Google Drive, etc.) will not stick, and an **SVG must be converted to PNG first**. To set one:

```bash
# 1) upload the image to GroupMe (needs your GroupMe access token from dev.groupme.com)
curl -X POST https://image.groupme.com/pictures \
  -H "X-Access-Token: <TOKEN>" -F "file=@picture.png"
# -> returns {"payload":{"picture_url":"https://i.groupme.com/..."}}
```

Because GroupMe has no "update bot" call, attach the picture by **re-creating** the bot with an
`avatar_url` (this yields a new Bot ID), then destroy the old one:

```bash
curl -X POST "https://api.groupme.com/v3/bots?token=<TOKEN>" -H 'Content-Type: application/json' \
  -d '{"bot":{"name":"WM","group_id":"<GROUP_ID>","avatar_url":"https://i.groupme.com/..."}}'
curl -X POST "https://api.groupme.com/v3/bots/destroy?token=<TOKEN>" -H 'Content-Type: application/json' \
  -d '{"bot_id":"<OLD_BOT_ID>"}'
```

Find `group_id` and existing bots with: `curl "https://api.groupme.com/v3/bots?token=<TOKEN>"`.

---

## 2. Store the Bot ID as a secret (never in code)

```bash
cd wm-groupme-prayer-post
firebase functions:secrets:set GROUPME_BOT_ID --project lv-wm-prayer         # paste the Bot ID when prompted
firebase functions:secrets:set GROUPME_ACCESS_TOKEN --project lv-wm-prayer   # optional: turns host names into @mentions
```

---

## 3. Make sure billing is on

Cloud Functions require the project to be on the **Blaze (pay-as-you-go)** plan. At one post a day
this stays effectively free, but a billing account must be linked once at
https://console.firebase.google.com → *lv-wm-prayer* → **Upgrade**. (This is already done.)

---

## 4. Deploy

```bash
cd wm-groupme-prayer-post
firebase deploy --only functions:wmGroupmePost,functions:wmGroupmePostPreview,functions:wmScheduleSync --project lv-wm-prayer
```

This creates/updates three functions in `lv-wm-prayer`:
- **`wmGroupmePost`** — the scheduled 7:00 PM Pacific post.
- **`wmGroupmePostPreview`** — a read-only endpoint to preview any date's text.
- **`wmScheduleSync`** — runs every 30 minutes (7 AM–10:30 PM Pacific) and keeps `mpg_schedule`/
  `mpg_overrides`/`mpg_app/pwp` in step with the Google Sheets automatically, so nobody has to open
  the member app for a schedule edit to reach the bot. See `CREATION-GUIDE.md` for how it works.

If it warns about a cleanup policy, run once:
`firebase functions:artifacts:setpolicy --location us-central1 --force`.

---

## 5. Test

- **Preview (never posts):** open
  `https://us-central1-lv-wm-prayer.cloudfunctions.net/wmGroupmePostPreview?date=2026-07-10`
  and try a gathering date, a holiday (`2026-01-01`), and a weekend.
- **Real delivery:** `curl -X POST https://api.groupme.com/v3/bots/post -H 'Content-Type: application/json' -d '{"bot_id":"<BOT_ID>","text":"test"}'` and confirm it lands in the group.
- **Sync (never posts, only writes Firestore):** trigger it once via `gcloud scheduler jobs run
  firebase-schedule-wmScheduleSync-us-central1 --project lv-wm-prayer --location us-central1`, then
  `firebase functions:log --only wmScheduleSync --project lv-wm-prayer` — look for
  `"errors":[]` and a non-zero `schedule.checked`.

---

## 6. Go live (switch from the test group to the real group)

1. Create a **new** bot in the real Work Mission group (Step 1), copy its Bot ID.
2. Update the secret and redeploy:
   ```bash
   firebase functions:secrets:set GROUPME_BOT_ID   # paste the REAL group's Bot ID
   firebase deploy --only functions:wmGroupmePost,functions:wmGroupmePostPreview,functions:wmScheduleSync --project lv-wm-prayer
   ```

---

## Notes / gotchas

- **This project owns the Cloud Functions for `lv-wm-prayer`.** The sibling `morning-prayer-app`
  repo deploys only hosting + Firestore rules there (`firebase deploy --only hosting,firestore`).
  Do **not** run a full `firebase deploy` from `morning-prayer-app` — with no functions defined it
  could offer to delete these functions.
- The schedule/holiday/host data lives in the prayer app's Firestore (`mpg_schedule`,
  `mpg_overrides`, `mpg_app/settings`, `mpg_app/pwp`; plus this project's own `mpg_sent` markers). This project reads them at post time **and** keeps them
  synced from the Google Sheets via `wmScheduleSync` (every 30 min) — see `CREATION-GUIDE.md`.
