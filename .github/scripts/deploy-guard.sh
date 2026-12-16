#!/usr/bin/env bash
# Deploy guard for the GroupMe prayer post (Firebase project lv-wm-prayer, shared).
#
# lv-wm-prayer also serves the Morning Prayer app (Hosting, Firestore rules),
# which this repository must never touch. The release workflow may deploy only
# the Cloud Functions named in PINNED_FUNCTIONS below, by name.
#
# Usage:
#   deploy-guard.sh only
#       Print the pinned --only value built from PINNED_FUNCTIONS.
#   deploy-guard.sh source
#       Fail closed unless the repository still matches what the pinned deploy
#       expects: one default Functions codebase in functions/, index.js exports
#       exactly PINNED_FUNCTIONS, and every setting the code reads comes from
#       Secret Manager (nothing that would only exist on Anthony's Mac).
#   deploy-guard.sh window
#       Refuse to run from 18:30 to 19:15 America/Los_Angeles (the 7 PM post;
#       the early start leaves room for a deploy that is still running).
#   deploy-guard.sh command <the full command, starting with npx>
#       Check the exact deploy command the workflow is about to run.
#   deploy-guard.sh result <deploy exit code> <deploy log>
#       After the deploy: explain the outcome in the job summary. If
#       firebase-tools stopped only because the Artifact Registry cleanup
#       policy is missing, say plainly that the Functions ARE live, name the
#       one-time fix, and still exit non-zero so the run is noticed.
#
# Exit 0 means allowed. Anything else prints BLOCKED and exits 1.
set -euo pipefail

PROJECT="lv-wm-prayer"
FIREBASE_TOOLS="firebase-tools@15"
# The one list of Functions this repository releases (Anthony, 2026-09-28:
# all three live GroupMe Functions. The 2026-12-15 pull request adds mpgMember
# and mpgAdmin, the Morning Prayer member and admin actions). Changing the scope
# is a one-line edit here.
PINNED_FUNCTIONS=(wmGroupmePost wmGroupmePostPreview wmScheduleSync mpgMember mpgAdmin)
# Secret Manager secrets the code may read (defineSecret). Anything else fails closed.
ALLOWED_SECRETS=(GROUPME_BOT_ID GROUPME_ACCESS_TOKEN)
ROOT="${GUARD_REPO_ROOT:-$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)}"

block() { echo "BLOCKED: $*" >&2; exit 1; }

pinned_only() {
  local out="" f
  for f in "${PINNED_FUNCTIONS[@]}"; do out="${out:+$out,}functions:$f"; done
  echo "$out"
}

check_source() {
  local idx="$ROOT/functions/index.js"
  [ -f "$idx" ] || block "functions/index.js is missing."
  node -e '
    const fs = require("fs");
    const fail = m => { console.error("BLOCKED: " + m); process.exit(1); };
    const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const keys = Object.keys(c);
    if (keys.some(k => k !== "functions")) fail("firebase.json must configure Functions only (found: " + keys.join(", ") + "); Hosting and rules in lv-wm-prayer belong to morning-prayer-app.");
    const f = c.functions;
    if (!f || Array.isArray(f)) fail("firebase.json must have exactly one Functions codebase.");
    if (f.source !== "functions") fail("the Functions source must be \"functions\".");
    if (f.codebase && f.codebase !== "default") fail("the Functions codebase must be the default one, so functions:<name> cannot match a codebase.");
    if (f.predeploy || f.postdeploy) fail("predeploy/postdeploy hooks are not expected; review them before releasing.");
    // Google decommissions each Node.js runtime on a fixed date; after that,
    // existing functions can no longer be updated on it
    // (https://docs.cloud.google.com/functions/docs/runtime-support).
    // Warn from the deprecation date (six months before), refuse from the
    // decommission date.
    const RUNTIME_END = {
      nodejs20: { deprecated: "2026-04-30", decommissioned: "2026-10-30" },
      nodejs22: { deprecated: "2027-04-30", decommissioned: "2027-10-31" },
    };
    const end = RUNTIME_END[f.runtime];
    if (end) {
      if (new Date() >= new Date(end.decommissioned + "T00:00:00Z")) fail("firebase.json still uses the " + f.runtime + " runtime, which Google decommissioned on " + end.decommissioned + "; updates are refused. Move to a newer Node.js runtime in a reviewed pull request first.");
      if (new Date() >= new Date(end.deprecated + "T00:00:00Z")) console.log("::warning::firebase.json uses " + f.runtime + ", which Google decommissions on " + end.decommissioned + " (https://docs.cloud.google.com/functions/docs/runtime-support). Plan the move to a newer Node.js runtime.");
    }
    console.log("Guard: firebase.json has one default Functions codebase in functions/ and nothing else.");
  ' "$ROOT/firebase.json"

  local exported pinned
  exported="$(grep -oE '^exports\.[A-Za-z0-9_]+' "$idx" | sed 's/^exports\.//' | sort | tr '\n' ' ')"
  pinned="$(printf '%s\n' "${PINNED_FUNCTIONS[@]}" | sort | tr '\n' ' ')"
  [ "$exported" = "$pinned" ] || block "functions/index.js exports [ $exported] but the pinned release list is [ $pinned]. Update PINNED_FUNCTIONS in .github/scripts/deploy-guard.sh deliberately (a missing name could delete a live function; an extra one would never be released)."
  if grep -nE 'module\.exports|exports\[' "$idx" >/dev/null; then block "functions/index.js uses a dynamic export form the guard cannot check."; fi

  # Anything that would only exist on this Mac fails closed.
  if grep -nE 'define(String|Int|Float|Boolean|List|JsonSecret)\b' "$idx" >/dev/null; then
    block "functions/index.js reads a parameter from a .env file (define$(grep -oE 'define(String|Int|Float|Boolean|List|JsonSecret)' "$idx" | head -n1 | sed 's/^define//')). Those .env files are not in Git, so CI cannot deploy it. Move it to Secret Manager or commit a non-secret .env, then update this guard."
  fi
  if grep -nE 'functions\.config\(|process\.env\.[A-Z]' "$idx" >/dev/null; then
    block "functions/index.js reads runtime config or environment variables (functions.config() or process.env) that may only exist on the Mac. Review and update this guard before releasing."
  fi
  local s
  while IFS= read -r s; do
    [ -z "$s" ] && continue
    printf '%s\n' "${ALLOWED_SECRETS[@]}" | grep -qx "$s" || block "functions/index.js uses secret '$s', which is not in ALLOWED_SECRETS. Confirm it exists in Secret Manager for $PROJECT, then add it here."
  done < <(grep -oE "defineSecret\(['\"][A-Z0-9_]+['\"]\)" "$idx" | sed -E "s/defineSecret\(['\"]([A-Z0-9_]+)['\"]\)/\1/")
  if ls "$ROOT"/functions/.env* "$ROOT"/functions/.runtimeconfig.json >/dev/null 2>&1; then
    block "functions/ holds .env or .runtimeconfig.json files; review what they carry before releasing from CI."
  fi
  [ -f "$ROOT/functions/package-lock.json" ] || block "functions/package-lock.json is missing, so npm ci cannot install the exact dependencies."
  echo "Guard: index.js exports exactly the pinned Functions ($(pinned_only)); it reads only Secret Manager secrets (${ALLOWED_SECRETS[*]}); nothing it needs lives only on the Mac."
}

check_window() {
  local hm
  hm="$(TZ=America/Los_Angeles date +%H%M)"
  hm=$((10#$hm))
  if [ "$hm" -ge 1830 ] && [ "$hm" -le 1915 ]; then
    block "it is $(TZ=America/Los_Angeles date +%H:%M) in Las Vegas. Releases are refused from 18:30 to 19:15 Pacific so the 7 PM GroupMe post is never mid-update. Run again after 19:15."
  fi
  echo "Guard: $(TZ=America/Los_Angeles date +%H:%M) Pacific is outside the 18:30 to 19:15 post window."
}

# After the deploy. firebase-tools 15 updates the Functions first and only then
# sets up the Artifact Registry cleanup policy; in --non-interactive mode
# without --force, a missing policy makes it exit non-zero AFTER the Functions
# are already live (deploy/functions/prompts.js promptForCleanupPolicyDays).
# This workflow never passes --force. The summary says what really happened.
CLEANUP_MSG="Functions successfully deployed but could not set up cleanup policy"
ERRORS_MSG="Functions deploy had errors with the following functions:"
check_result() {
  local rc="${1:-}" log="${2:-}" summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
  [[ "$rc" =~ ^[0-9]+$ ]] || block "result needs the deploy exit code (got '$rc')."
  [ -n "$log" ] && [ -f "$log" ] || block "deploy log '$log' not found."
  local plain f confirmed=() unconfirmed=()
  # firebase-tools colours its output in CI; strip the colour codes first.
  plain="$(perl -pe 's/\e\[[0-9;]*m//g' "$log")"
  for f in "${PINNED_FUNCTIONS[@]}"; do
    if grep -qE "functions\[$f\([a-z0-9-]+\)\] (Successful (create|update) operation\.|Skipped \(No changes detected\))" <<<"$plain"; then
      confirmed+=("$f")
    else
      unconfirmed+=("$f")
    fi
  done
  local had_errors=0; grep -qF "$ERRORS_MSG" <<<"$plain" && had_errors=1
  local names; names="$(printf '`%s` ' "${PINNED_FUNCTIONS[@]}")"

  if grep -qF "$CLEANUP_MSG" <<<"$plain"; then
    if [ "${#unconfirmed[@]}" -eq 0 ] && [ "$had_errors" -eq 0 ]; then
      {
        echo "### Release result: the ${#PINNED_FUNCTIONS[@]} GroupMe Functions ARE live"
        echo ""
        echo "The new code of ${names}is deployed and serving. Do not rerun this release to fix the red mark."
        echo ""
        echo "Only the Artifact Registry cleanup policy is missing in lv-wm-prayer (it deletes old container images so they do not add a small monthly storage bill). firebase-tools stops with an error when it is missing, because this workflow never passes \`--force\`."
        echo ""
        echo "One-time fix, run by Anthony from the Mac (about 1 minute; it changes a project setting, so only with his go):"
        echo ""
        echo "\`npx firebase-tools functions:artifacts:setpolicy --project lv-wm-prayer\`"
        echo ""
        echo "This run is marked failed on purpose so it gets noticed."
      } | tee -a "$summary"
      echo "::error::The GroupMe Functions ARE live; only the Artifact Registry cleanup policy is missing. One-time fix: npx firebase-tools functions:artifacts:setpolicy --project lv-wm-prayer (never --force)."
      exit 1
    fi
    {
      echo "### Release result: finished with errors, and the cleanup policy is also missing"
      echo ""
      echo "Confirmed live in the log: ${confirmed[*]:-none}. Not confirmed: ${unconfirmed[*]:-none}."
      echo ""
      echo "Read the deploy step's log before doing anything else. The cleanup policy one-time fix (Anthony, from the Mac, only with his go) is \`npx firebase-tools functions:artifacts:setpolicy --project lv-wm-prayer\`."
    } | tee -a "$summary"
    echo "::error::The GroupMe release finished with errors. Confirmed live: ${confirmed[*]:-none}. Not confirmed: ${unconfirmed[*]:-none}."
    exit 1
  fi

  if [ "$rc" -ne 0 ] || [ "$had_errors" -eq 1 ]; then
    {
      echo "### Release result: failed (exit $rc)"
      echo ""
      echo "Confirmed live in the log: ${confirmed[*]:-none}. Not confirmed: ${unconfirmed[*]:-none}."
      echo ""
      echo "Read the deploy step's log. Functions listed as confirmed are already running the new code."
    } | tee -a "$summary"
    echo "::error::The GroupMe release failed (exit $rc). Confirmed live: ${confirmed[*]:-none}. Not confirmed: ${unconfirmed[*]:-none}."
    [ "$rc" -ne 0 ] && exit "$rc"
    exit 1
  fi

  if [ "${#unconfirmed[@]}" -ne 0 ]; then
    {
      echo "### Release result: firebase-tools exited 0, but the log does not confirm every Function"
      echo ""
      echo "Confirmed: ${confirmed[*]:-none}. Not confirmed: ${unconfirmed[*]}. Check the deploy step's log."
    } | tee -a "$summary"
    echo "::error::The deploy exited 0 but the log does not confirm: ${unconfirmed[*]}."
    exit 1
  fi
  {
    echo "### Release result: done"
    echo ""
    echo "Live now: $names"
  } | tee -a "$summary"
}

check_command() {
  local got=("$@")
  local joined=" ${got[*]:-} "
  [ "${#got[@]}" -gt 0 ] || block "empty command."
  [ "${got[0]}" = "npx" ] && [ "${got[1]:-}" = "--yes" ] && [ "${got[2]:-}" = "$FIREBASE_TOOLS" ] || block "only 'npx --yes $FIREBASE_TOOLS ...' may run here; got: ${got[*]}"
  case "$joined" in
    *" --force "*) block "--force is never allowed (it lets firebase-tools delete live Functions without asking)." ;;
    *" --except "*) block "--except is never allowed; the scope must be named with --only." ;;
  esac
  local i only_val="" only_count=0 project_val=""
  for ((i = 0; i < ${#got[@]}; i++)); do
    case "${got[$i]}" in
      --only) only_count=$((only_count + 1)); only_val="${got[$((i + 1))]:-}" ;;
      --only=*) only_count=$((only_count + 1)); only_val="${got[$i]#--only=}" ;;
      --project|-P) project_val="${got[$((i + 1))]:-}" ;;
      --project=*) project_val="${got[$i]#--project=}" ;;
    esac
  done
  [ "${got[3]:-}" = "deploy" ] || block "only 'deploy' is allowed (got '${got[3]:-}')."
  [ "$only_count" -gt 0 ] || block "bare 'firebase deploy' would also deploy or delete things Morning Prayer owns in lv-wm-prayer."
  [ "$only_count" -eq 1 ] || block "more than one --only flag."
  [ -n "$only_val" ] || block "empty --only scope."
  case ",$only_val," in
    *,functions,*) block "bare '--only functions' would offer to delete any lv-wm-prayer Function not in this code; name each function." ;;
  esac
  case "$only_val" in
    *hosting*|*firestore*|*storage*|*database*|*rules*|*indexes*|*auth*|*remoteconfig*|*extensions*|*dataconnect*|*apphosting*) block "only the pinned Functions are deployed here; '$only_val' reaches Morning Prayer's Hosting, rules or other targets." ;;
  esac
  if [ -n "$project_val" ] && [ "$project_val" != "$PROJECT" ]; then
    block "wrong project '$project_val'; this workflow only deploys to $PROJECT."
  fi
  local pinned; pinned="$(pinned_only)"
  [ "$only_val" = "$pinned" ] || block "the --only scope '$only_val' is not exactly the pinned list '$pinned'."
  local want=(npx --yes "$FIREBASE_TOOLS" deploy --only "$pinned" --project "$PROJECT" --non-interactive)
  if [ "${#got[@]}" -ne "${#want[@]}" ]; then
    block "command differs from the pinned release command.
  expected: ${want[*]}
  got:      ${got[*]}"
  fi
  for ((i = 0; i < ${#want[@]}; i++)); do
    [ "${got[$i]}" = "${want[$i]}" ] || block "command differs from the pinned release command at argument $((i + 1)) ('${got[$i]}' instead of '${want[$i]}').
  expected: ${want[*]}
  got:      ${got[*]}"
  done
  echo "Guard: allowed release command: ${got[*]}"
}

case "${1:-}" in
  only) pinned_only ;;
  source) check_source ;;
  window) check_window ;;
  command) shift; check_command "$@" ;;
  result) shift; check_result "$@" ;;
  *) block "usage: deploy-guard.sh only | source | window | command <command...> | result <exit code> <log>" ;;
esac
