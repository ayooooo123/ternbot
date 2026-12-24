#!/usr/bin/env bash
set -euo pipefail

BUN_BIN="${TERNBOT_BUN:-}"
if [ -z "$BUN_BIN" ]; then
  if [ -x /opt/homebrew/bin/bun ]; then
    BUN_BIN=/opt/homebrew/bin/bun
  elif [ -x /usr/local/bin/bun ]; then
    BUN_BIN=/usr/local/bin/bun
  else
    BUN_BIN="$(command -v bun)"
  fi
fi

# The Hub is the owner's surface: never carry the id of a bot that opened the tab.
unset TERNBOT_BOT_ID
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$BUN_BIN" "$SCRIPT_DIR/hub.ts" "$@"
