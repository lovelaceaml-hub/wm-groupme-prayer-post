// One-time setup: give the WM bot its picture and enable real @mentions.
//
// GroupMe has no "edit bot" API, so a picture can only be attached by creating a
// NEW bot with the image and destroying the old one. This script does that safely:
//   1. reads your current bot from the stored secret,
//   2. uploads the WM logo to GroupMe's image service,
//   3. TEST FIRST — makes a throwaway bot in your test group, posts a message with
//      the new picture and a real @mention, and waits for you to confirm it looks right,
//   4. only then goes live: creates the real new bot (with the picture), saves your
//      token + the new bot ID as secrets, deploys, and finally removes the old bot.
// If the go-live deploy fails, it rolls the bot ID back so nothing breaks.
//
// The token is read from the GROUPME_TOKEN environment variable (the .command wrapper
// prompts for it with hidden input) — it is never printed and never written to the repo.

import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import readline from 'node:readline';

const PROJECT = 'lv-wm-prayer';
const TEST_GROUP = '111990163';          // "WM Poll Test" — safe throwaway target
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOGO = join(REPO, 'assets', 'wm-logo.png');
const API = 'https://api.groupme.com/v3';
// On this Mac the Firebase CLI runs through npx (there's no `firebase` binary), and
// npx needs a writable cache. The .command wrapper puts node/npx on PATH.
const FB = 'npx -y firebase-tools@15';
// Name each function: lv-wm-prayer is shared with morning-prayer-app, and a
// bare `--only functions` could delete or overwrite Functions it does not own.
const ONLY = 'functions:wmGroupmePost,functions:wmGroupmePostPreview,functions:wmScheduleSync,functions:mpgMember,functions:mpgAdmin';
const FB_ENV = { ...process.env, npm_config_cache: process.env.npm_config_cache || '/tmp/npm-cache' };

const token = (process.env.GROUPME_TOKEN || '').trim();

function die(msg) { console.error('\n❌ ' + msg + '\n'); process.exit(1); }
function ok(msg) { console.log('✅ ' + msg); }
function step(msg) { console.log('\n— ' + msg); }

function ask(q) {
  return new Promise((res) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(q, (a) => { rl.close(); res(a.trim()); });
  });
}

// ---- GroupMe helpers ------------------------------------------------------
async function gmGet(path) {
  const r = await fetch(`${API}${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) die(`GroupMe GET ${path} failed: ${r.status} ${JSON.stringify(j)}`);
  return j.response;
}
async function gmPost(path, body) {
  const r = await fetch(`${API}${path}?token=${encodeURIComponent(token)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) die(`GroupMe POST ${path} failed: ${r.status} ${JSON.stringify(j)}`);
  return j.response;
}
async function createBot(name, groupId, avatarUrl) {
  const res = await gmPost('/bots', { bot: { name, group_id: groupId, avatar_url: avatarUrl } });
  return res.bot.bot_id;
}
async function destroyBot(botId) {
  try { await gmPost('/bots/destroy', { bot_id: botId }); } catch (_) { /* best effort */ }
}
async function uploadLogo() {
  const buf = readFileSync(LOGO);
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'image/png' }), 'wm-logo.png');
  const r = await fetch('https://image.groupme.com/pictures', {
    method: 'POST', headers: { 'X-Access-Token': token }, body: fd
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.payload || !j.payload.picture_url) die(`Image upload failed: ${r.status} ${JSON.stringify(j)}`);
  return j.payload.picture_url;
}

// GroupMe counts mention offsets in Unicode code points (an emoji is 1).
const cpLen = (s) => [...s].length;

// ---- firebase secret helpers ---------------------------------------------
function secretGet(name) {
  return execSync(`${FB} functions:secrets:access ${name} --project ${PROJECT}`,
    { encoding: 'utf8', env: FB_ENV }).trim();
}
function secretSet(name, value) {
  const tmp = join(tmpdir(), `.wm-secret-${name}-${process.pid}.tmp`);
  writeFileSync(tmp, value, { mode: 0o600 });
  try {
    execSync(`${FB} functions:secrets:set ${name} --data-file "${tmp}" --project ${PROJECT}`,
      { stdio: 'inherit', env: FB_ENV });
  } finally { try { unlinkSync(tmp); } catch (_) {} }
}

// ---- main -----------------------------------------------------------------
(async () => {
  if (!token) die('No token provided. Re-run and paste your GroupMe access token when asked.');

  step('Reading your current bot…');
  let oldBotId;
  try { oldBotId = secretGet('GROUPME_BOT_ID'); }
  catch (_) { die('Could not read the current bot ID from Firebase. Make sure you are signed in (the `firebase` command).'); }
  const bots = await gmGet('/bots');
  const current = (bots || []).find((b) => b.bot_id === oldBotId);
  if (!current) die('Your token could not find the current bot. Double-check you copied the whole access token.');
  const botName = current.name;
  const realGroup = current.group_id;
  ok(`Found bot "${botName}" posting to group ${realGroup}.`);

  step('Uploading the WM logo to GroupMe…');
  const pictureUrl = await uploadLogo();
  ok('Logo uploaded.');

  // ---- TEST FIRST: throwaway bot in the test group -----------------------
  step('Setting up a test in your test group (nothing touches the real group yet)…');
  const members = await gmGet(`/groups/${TEST_GROUP}`).then((g) => g.members || []);
  if (!members.length) die('Your test group has no members to mention. Add yourself to the test group and re-run.');
  const who = members[0];
  const testBotId = await createBot(botName + ' (test)', TEST_GROUP, pictureUrl);
  const testText =
    `WM bot test 🙏 — the name below should appear highlighted/tappable and should ping ${who.nickname}:\n\n` +
    `${who.nickname}\n\n` +
    `Also check: the sender's picture should be the WM logo. This is only a test.`;
  const at = testText.indexOf(who.nickname + '\n\n');
  const loci = [[cpLen(testText.slice(0, at)), cpLen(who.nickname)]];
  await gmPost('/bots/post', {
    bot_id: testBotId, text: testText,
    attachments: [{ type: 'mentions', user_ids: [who.user_id], loci }]
  });
  ok('Posted a test message to the test group.');

  console.log('\n👉 Open GroupMe and look at your TEST group now. Check two things:');
  console.log(`   1. Is "${who.nickname}" shown highlighted/tappable (a real mention)?`);
  console.log('   2. Is the message sender\'s picture the WM logo?');
  const answer = (await ask('\nDid BOTH look right? Type y to go live, or n to stop: ')).toLowerCase();

  await destroyBot(testBotId); // clean up the throwaway either way

  if (answer !== 'y' && answer !== 'yes') {
    console.log('\nStopped — nothing on the real bot was changed. Tell Claude what looked wrong');
    console.log('(a screenshot of the test message helps) and it will adjust.\n');
    process.exit(0);
  }

  // ---- GO LIVE ------------------------------------------------------------
  step('Creating the new real bot (with the WM picture)…');
  const newBotId = await createBot(botName, realGroup, pictureUrl);
  ok('New bot created.');

  step('Saving your token and the new bot ID as secrets…');
  secretSet('GROUPME_ACCESS_TOKEN', token);
  secretSet('GROUPME_BOT_ID', newBotId);
  ok('Secrets saved.');

  step('Deploying the bot with the new features (this can take a couple of minutes)…');
  try {
    execSync(`${FB} deploy --only ${ONLY} --project ${PROJECT}`,
      { stdio: 'inherit', cwd: REPO, env: FB_ENV });
  } catch (_) {
    console.error('\n⚠️  Deploy failed — rolling back so nothing breaks…');
    secretSet('GROUPME_BOT_ID', oldBotId); // point back at the still-alive old bot
    await destroyBot(newBotId);
    die('Rolled back to the old bot. Nothing was lost. Send Claude the error shown above.');
  }

  step('Removing the old bot…');
  await destroyBot(oldBotId);
  ok('Old bot removed.');

  console.log('\n🎉 All done! The bot now has the WM picture and will @mention hosts.');
  console.log('   Check any upcoming post safely here (it never posts):');
  console.log('   https://us-central1-lv-wm-prayer.cloudfunctions.net/wmGroupmePostPreview\n');
})();
