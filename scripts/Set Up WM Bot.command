#!/bin/bash
# Double-click this file to give the WM bot its picture and turn on @mentions.
# It asks for your GroupMe access token (typed hidden), then does everything.

cd "$(dirname "$0")/.." || exit 1
export PATH="$HOME/.local/bin:$PATH"

echo "============================================================"
echo "  WM GroupMe bot — picture + @mentions setup"
echo "============================================================"
echo
echo "You'll need your GroupMe access token:"
echo "  1. Open  https://dev.groupme.com/  and sign in."
echo "  2. Click 'Access Token' at the top-right and copy it."
echo
read -r -s -p "Paste your access token here (it stays hidden), then press Enter: " GROUPME_TOKEN
echo
echo

if [ -z "$GROUPME_TOKEN" ]; then
  echo "No token entered. Nothing was changed. You can close this window."
  exit 1
fi

export GROUPME_TOKEN
node scripts/setup-wm-bot.mjs
STATUS=$?

echo
echo "You can close this window."
exit $STATUS
