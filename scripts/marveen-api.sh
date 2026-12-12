#!/usr/bin/env bash
# marveen-api.sh -- the dashboard-API calls a sub-agent's CLAUDE.md prescribes, with no `$(cat token)`.
#
# WHY (#2232): a strict-profile agent runs under `defaultMode: dontAsk`, where a command
# substitution never matches the allow-list, so every `curl ... -H "Authorization: Bearer
# $(cat <token>)"` recipe was auto-denied. This one allow-listed entry point reads the token
# itself (scripts/lib/marveen_api.py, never in an argv) and takes every payload from a file.
#
# Usage: bash scripts/marveen-api.sh <verb> [args]   (bash scripts/marveen-api.sh --help lists them)
#   message <from> <to> <content-file> [--priority high|normal]
#     runs the existing scripts/agent-msg.sh (its checks, retries and failure log), the text from
#     the file on its stdin.
#   every other verb, the three promise ones included: scripts/lib/marveen_api.py.
#   promise-add <agent> <to-whom> <due> <what-file> [--card <id>]
#     records that the agent promised the file's text to <to-whom> by <due> (decimal epoch seconds only);
#     the agent goes in X-Agent-Id, the promised work comes from the file.
#   promise-close <id> <agent> done|withdrawn <reason-file>
#     closes one of the agent's own promises with the reason from the file.
#   promise-list <agent> [--status open|done|withdrawn]
#     the agent's promises (the open ones without --status) as the server's raw JSON answer.
#   memory-search <agent> <query> [--strict | --hybrid] [...]
#     keyword search by default; --hybrid adds the vector (meaning) branch (mode=hybrid on the memories route). The first
#     output line is the X-Memory-Search label either way; with --hybrid it is the hybrid one (fts=, vector=,
#     vector-only=), and --strict together with --hybrid is refused (exit 2). The full list: --help.
# Env: the same as agent-msg.sh -- MARVEEN_API_BASE, MARVEEN_WEB_PORT, WEB_PORT, MARVEEN_TOKEN_FILE.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "${1:-}" = "message" ]; then
  shift
  # agent-msg.sh reads MARVEEN_API_BASE and MARVEEN_TOKEN_FILE too: the same guard first.
  python3 "$DIR/lib/marveen_api.py" --check-env || exit 2
  # The token file it will read: missing, unreadable or empty stops here, never an empty Bearer.
  python3 "$DIR/lib/marveen_api.py" --check-token || exit 2
  PRIORITY=()
  ARGS=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --priority) [ "$#" -ge 2 ] || { echo "FAIL: --priority needs a value" >&2; exit 2; }; PRIORITY=(--priority "$2"); shift 2 ;;
      --priority=*) PRIORITY=(--priority "${1#--priority=}"); shift ;;
      --*) echo "FAIL: message: unknown option $1" >&2; exit 2 ;;
      *) ARGS+=("$1"); shift ;;
    esac
  done
  if [ "${#ARGS[@]}" -ne 3 ]; then
    echo "FAIL: usage: bash scripts/marveen-api.sh message <from> <to> <content-file> [--priority high|normal]" >&2
    exit 2
  fi
  FROM="${ARGS[0]}"; TO="${ARGS[1]}"; FILE="${ARGS[2]}"
  if [ "$FILE" = "-" ]; then
    exec bash "$DIR/agent-msg.sh" ${PRIORITY[@]+"${PRIORITY[@]}"} "$FROM" "$TO" -
  fi
  [ -r "$FILE" ] || { echo "FAIL: cannot read $FILE; nothing was sent." >&2; exit 2; }
  # A recipe payload file (api-<kind>.txt, one fixed name per kind) is emptied after a successful send and an empty one
  # stops here, so an old text is never sent twice (VOICETOKENLEAK1101 PR-A1, Dani 65157/1); the same rule as the
  # python verbs (marveen_api.py read_text).
  case "$(basename "$FILE")" in
    api-*.txt)
      if ! grep -q '[^[:space:]]' "$FILE"; then
        echo "FAIL: $FILE is empty: a recipe payload file is emptied after each send, write the new text first; nothing was sent." >&2
        exit 2
      fi
      rc=0
      bash "$DIR/agent-msg.sh" ${PRIORITY[@]+"${PRIORITY[@]}"} "$FROM" "$TO" - < "$FILE" || rc=$?
      if [ "$rc" -eq 0 ]; then
        : > "$FILE" || echo "WARN: sent, but could not empty $FILE; empty it before the next use." >&2
      fi
      exit "$rc"
      ;;
  esac
  exec bash "$DIR/agent-msg.sh" ${PRIORITY[@]+"${PRIORITY[@]}"} "$FROM" "$TO" - < "$FILE"
fi

exec python3 "$DIR/lib/marveen_api.py" "$@"
