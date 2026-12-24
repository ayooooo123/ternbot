#!/usr/bin/env bash
set -euo pipefail

# TernBot deterministic launcher: opens Primary Thread or a Specialist Bot Tab
# in a Tern session using --session-id <uuid> + explicit -e extension loading.
#
# Usage:
#   launcher.sh primary [--session NAME] [--cwd DIR] [--dry-run]
#   launcher.sh bot <bot-id> [--session NAME] [--cwd DIR] [--prompt TEXT] [--max-time SEC] [--dry-run]

TERNBOT_DIR="${HOME}/.omp/agent/ternbot"
EXT_PATH="${TERNBOT_DIR}/extension.ts"
SESSIONS_DIR="${HOME}/.omp/agent/sessions/ternbot"
BOTS_JSON="${TERNBOT_DIR}/bots.json"

TERN_BIN="${TERN_BIN:-$(command -v tern || echo "${HOME}/.local/bin/tern")}"
OMP_BIN="${OMP_BIN:-$(command -v omp || echo "${HOME}/.local/bin/omp")}"
BUN_BIN="${BUN_BIN:-$(command -v bun || echo "/opt/homebrew/bin/bun")}"

MODE="${1:-primary}"
shift || true

BOT_ID=""
if [[ "${MODE}" == "bot" ]]; then
  BOT_ID="${1:-}"
  if [[ -z "${BOT_ID}" ]]; then
    echo "error: launcher.sh bot <bot-id> requires a bot id" >&2
    exit 2
  fi
  shift || true
elif [[ "${MODE}" != "primary" ]]; then
  echo "error: unknown mode '${MODE}' (expected 'primary' or 'bot')" >&2
  exit 2
fi

SESSION_OVERRIDE=""
CWD_OVERRIDE=""
INITIAL_PROMPT=""
MAX_TIME_OVERRIDE=""
DRY_RUN=0
ATTACH_PATHS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --session) SESSION_OVERRIDE="$2"; shift 2 ;;
    --cwd) CWD_OVERRIDE="$2"; shift 2 ;;
    --prompt) INITIAL_PROMPT="$2"; shift 2 ;;
    --attach) ATTACH_PATHS+=("$2"); shift 2 ;;
    --max-time) MAX_TIME_OVERRIDE="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "error: unknown flag '$1'" >&2; exit 2 ;;
  esac
done

mkdir -p "${TERNBOT_DIR}" "${SESSIONS_DIR}"

# Resolve sessionId, cwd, ternSession, preset, and autoresearch bounds from bots.json via bun.
META="$("${BUN_BIN}" -e '
import { loadRegistry } from "'"${TERNBOT_DIR}"'/registry.ts";
const mode = process.argv[1];
const botId = process.argv[2];
const reg = loadRegistry(process.cwd());
if (mode === "primary") {
  console.log(JSON.stringify({
    role: "primary",
    botId: "primary",
    sessionId: reg.primary.sessionId,
    cwd: reg.primary.cwd,
    ternSession: reg.primary.ternSession || "TernBot",
    preset: "primary",
    maxTime: 0,
    goal: ""
  }));
} else {
  const bot = reg.bots[botId];
  if (!bot) {
    console.error("bot not found: " + botId);
    process.exit(1);
  }
  console.log(JSON.stringify({
    role: "bot",
    botId: bot.id,
    sessionId: bot.sessionId,
    cwd: bot.cwd,
    ternSession: bot.ternSession || reg.primary.ternSession || "TernBot",
    preset: bot.preset,
    model: bot.model || "",
    maxTime: bot.autoresearch?.maxTimeSeconds || 0,
    goal: bot.autoresearch?.goal || ""
  }));
}
' "${MODE}" "${BOT_ID}")"

ROLE="$(printf '%s' "${META}" | "${BUN_BIN}" -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(d.role)')"
RESOLVED_BOT_ID="$(printf '%s' "${META}" | "${BUN_BIN}" -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(d.botId)')"
SESSION_ID="$(printf '%s' "${META}" | "${BUN_BIN}" -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(d.sessionId)')"
BOT_CWD="${CWD_OVERRIDE:-$(printf '%s' "${META}" | "${BUN_BIN}" -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(d.cwd)')}"
TERN_SESSION="${SESSION_OVERRIDE:-$(printf '%s' "${META}" | "${BUN_BIN}" -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(d.ternSession)')}"
PRESET="$(printf '%s' "${META}" | "${BUN_BIN}" -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(d.preset)')"
META_MAX_TIME="$(printf '%s' "${META}" | "${BUN_BIN}" -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(d.maxTime)')"
META_GOAL="$(printf '%s' "${META}" | "${BUN_BIN}" -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(d.goal)')"
META_MODEL="$(printf '%s' "${META}" | "${BUN_BIN}" -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(d.model || "")')"

MAX_TIME="${MAX_TIME_OVERRIDE:-${META_MAX_TIME}}"
BOT_SESSION_DIR="${SESSIONS_DIR}/${RESOLVED_BOT_ID}"
mkdir -p "${BOT_SESSION_DIR}"

if [[ -z "${INITIAL_PROMPT}" && "${PRESET}" == "lab" && -n "${META_GOAL}" ]]; then
  INITIAL_PROMPT="/autoresearch ${META_GOAL}"
fi

OMP_CMD=(
  env
  "TERNBOT_ROLE=${ROLE}"
  "TERNBOT_BOT_ID=${RESOLVED_BOT_ID}"
  "${OMP_BIN}"
  -e "${EXT_PATH}"
  --session-id "${SESSION_ID}"
  --session-dir "${BOT_SESSION_DIR}"
)

# A pinned model wins over the one the session saved (omp: an explicit --model skips the restore).
if [[ -n "${META_MODEL}" ]]; then
  OMP_CMD+=(--model "${META_MODEL}")
fi

if [[ -n "${MAX_TIME}" && "${MAX_TIME}" != "0" ]]; then
  OMP_CMD+=(--max-time "${MAX_TIME}")
fi

if [[ ${#ATTACH_PATHS[@]} -gt 0 ]]; then
  for attach_path in "${ATTACH_PATHS[@]}"; do
    if [[ -n "${attach_path}" ]]; then
      OMP_CMD+=("@${attach_path}")
    fi
  done
fi

if [[ -n "${INITIAL_PROMPT}" ]]; then
  if [[ "${INITIAL_PROMPT}" == -* || "${INITIAL_PROMPT}" == @* ]]; then
    OMP_CMD+=(--)
  fi
  OMP_CMD+=("${INITIAL_PROMPT}")
fi

SESSION_EXISTS=0
if [[ -n "${TERN_SESSION}" ]]; then
  if "${TERN_BIN}" ls --json 2>/dev/null | "${BUN_BIN}" -e '
    const target = process.argv[1];
    const data = JSON.parse(await Bun.stdin.text());
    const found = Array.isArray(data?.sessions) && data.sessions.some((s: { name?: string }) => s.name === target);
    process.exit(found ? 0 : 1);
  ' "${TERN_SESSION}"; then
    SESSION_EXISTS=1
  fi
fi

if [[ -n "${TERN_SESSION}" && "${SESSION_EXISTS}" == "0" ]]; then
  TERN_CMD=("${TERN_BIN}" new session "${TERN_SESSION}" --cwd "${BOT_CWD}" -- "${OMP_CMD[@]}")
else
  TERN_CMD=("${TERN_BIN}" new tab)
  if [[ -n "${TERN_SESSION}" ]]; then
    TERN_CMD+=("${TERN_SESSION}")
  fi
  TERN_CMD+=(--cwd "${BOT_CWD}" -- "${OMP_CMD[@]}")
fi

if [[ "${DRY_RUN}" == "1" ]]; then
  printf '%q ' "${TERN_CMD[@]}"
  printf '\n'
  exit 0
fi

# Guard against duplicate launches sharing the same --session-id and Unix socket.
LIVE_PANE="$("${BUN_BIN}" -e '
import { readRuntimeRecord } from "'"${TERNBOT_DIR}"'/registry.ts";
const rt = readRuntimeRecord(process.argv[1]);
if (rt) console.log(rt.ternPane || ("pid:" + rt.pid));
' "${RESOLVED_BOT_ID}")"

if [[ -n "${LIVE_PANE}" ]]; then
  if [[ "${LIVE_PANE}" != pid:* ]]; then
    "${TERN_BIN}" focus "${LIVE_PANE}" 2>/dev/null || true
  fi
  echo "${LIVE_PANE}"
  exit 0
fi

exec "${TERN_CMD[@]}"
