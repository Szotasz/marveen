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
#   broadcast <from> <content-file> [--priority high|normal] [--include-stopped] [--dry-run]
#     the same text to every running agent the dashboard lists (GET /api/agents), the sender excluded: one
#     agent-msg.sh call each. The stopped ones are listed, not sent to (--include-stopped queues it for them too).
#     Exit 0 only when every send was accepted; a failed or held one is named (retry a failed one by one with message,
#     never rerun broadcast), and the file is kept.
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

if [ "${1:-}" = "broadcast" ]; then
  # BROADCAST1213: one text to every running agent, so a fleet-wide notice is not a hand-typed loop of `message`
  # calls (measured: the same notice went out by hand three times, 2026-12-02/06/12). Each send is one ordinary
  # agent-msg.sh call (its checks, retries, failure log and HELD rule); the stopped agents are listed, not sent to,
  # unless --include-stopped queues it for them too (agent-msg.sh: a stopped target's row waits until it starts).
  shift
  BC_USAGE="usage: bash scripts/marveen-api.sh broadcast <from> <content-file> [--priority high|normal] [--include-stopped] [--dry-run]"
  python3 "$DIR/lib/marveen_api.py" --check-env || exit 2
  python3 "$DIR/lib/marveen_api.py" --check-token || exit 2
  PRIORITY=()
  ARGS=()
  INCLUDE_STOPPED=0
  DRY_RUN=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --priority) [ "$#" -ge 2 ] || { echo "FAIL: --priority needs a value" >&2; exit 2; }; PRIORITY=(--priority "$2"); shift 2 ;;
      --priority=*) PRIORITY=(--priority "${1#--priority=}"); shift ;;
      --include-stopped) INCLUDE_STOPPED=1; shift ;;
      --dry-run) DRY_RUN=1; shift ;;
      --*) echo "FAIL: broadcast: unknown option $1" >&2; echo "$BC_USAGE" >&2; exit 2 ;;
      *) ARGS+=("$1"); shift ;;
    esac
  done
  if [ "${#ARGS[@]}" -ne 2 ]; then
    echo "FAIL: $BC_USAGE" >&2
    exit 2
  fi
  FROM="${ARGS[0]}"; FILE="${ARGS[1]}"
  if [ "${#PRIORITY[@]}" -gt 0 ] && [ "${PRIORITY[1]}" != "high" ] && [ "${PRIORITY[1]}" != "normal" ]; then
    echo "FAIL: --priority must be high or normal (absent = normal); nothing was sent." >&2
    exit 2
  fi
  # The text is sent once per recipient, so stdin is read into a private temp file first.
  TMP=""
  # An if, not `[ ] && rm`: under set -e a false test as the trap's last command would turn every exit into 1.
  cleanup() { if [ -n "$TMP" ]; then rm -f "$TMP"; fi; }
  trap cleanup EXIT
  if [ "$FILE" = "-" ]; then
    TMP="$(mktemp "${TMPDIR:-/tmp}/marveen-broadcast.XXXXXX")"
    chmod 600 "$TMP"
    cat > "$TMP"
    SRC="$TMP"
  else
    [ -r "$FILE" ] || { echo "FAIL: cannot read $FILE; nothing was sent." >&2; exit 2; }
    SRC="$FILE"
  fi
  if ! grep -q '[^[:space:]]' "$SRC"; then
    case "$(basename "$FILE")" in
      api-*.txt) echo "FAIL: $FILE is empty: a recipe payload file is emptied after each send, write the new text first; nothing was sent." >&2 ;;
      *) echo "FAIL: the content is empty; nothing was sent." >&2 ;;
    esac
    exit 2
  fi
  # The recipients: the dashboard's own agent list (GET /api/agents), minus the sender. A name the server would not
  # accept as an agent id is skipped loudly rather than passed on.
  AGENTS_JSON=""
  rc=0
  AGENTS_JSON="$(python3 "$DIR/lib/marveen_api.py" agents-list)" || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "FAIL: broadcast: could not read the agent list (exit $rc); nothing was sent." >&2
    exit "$rc"
  fi
  LISTING="$(printf '%s' "$AGENTS_JSON" | python3 -c '
import json, re, sys
name_re = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
sender = sys.argv[1]
try:
    data = json.load(sys.stdin)
except ValueError:
    print("ERR not-json"); sys.exit(0)
rows = data if isinstance(data, list) else data.get("agents") if isinstance(data, dict) else None
if not isinstance(rows, list):
    print("ERR no-agent-list"); sys.exit(0)
for a in rows:
    name = a.get("name") if isinstance(a, dict) else None
    if not isinstance(name, str) or name == sender:
        continue
    if not name_re.fullmatch(name):
        print("BAD " + json.dumps(name)); continue
    print(("RUN " if a.get("running") is True else "STOP ") + name)
' "$FROM")"
  case "$LISTING" in
    ERR*) echo "FAIL: broadcast: the agent list answer was not readable (${LISTING#ERR }); nothing was sent." >&2; exit 1 ;;
  esac
  RECIPIENTS=()
  STOPPED=()
  while IFS= read -r line; do
    case "$line" in
      "RUN "*) RECIPIENTS+=("${line#RUN }") ;;
      "STOP "*) STOPPED+=("${line#STOP }") ;;
      "BAD "*) echo "WARN: skipped an agent whose name is not a valid id: ${line#BAD }" >&2 ;;
    esac
  done <<< "$LISTING"
  if [ "$INCLUDE_STOPPED" -eq 1 ]; then
    RECIPIENTS+=(${STOPPED[@]+"${STOPPED[@]}"})
    STOPPED=()
  fi
  if [ "${#RECIPIENTS[@]}" -eq 0 ]; then
    echo "FAIL: broadcast: no recipient (no running agent other than $FROM); nothing was sent." >&2
    [ "${#STOPPED[@]}" -gt 0 ] && echo "NOT RUNNING (not sent): ${STOPPED[*]}"
    exit 1
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "DRY RUN, nothing was sent. Would send to: ${RECIPIENTS[*]}"
    [ "${#STOPPED[@]}" -gt 0 ] && echo "NOT RUNNING (would not be sent): ${STOPPED[*]}"
    exit 0
  fi
  SENT=(); FAILED=(); HELD=()
  for to in "${RECIPIENTS[@]}"; do
    out=""; rc=0
    out="$(bash "$DIR/agent-msg.sh" ${PRIORITY[@]+"${PRIORITY[@]}"} "$FROM" "$to" - < "$SRC" 2>&1)" || rc=$?
    printf '%s: %s\n' "$to" "$(printf '%s' "$out" | tail -n 1)"
    case "$rc" in
      0) SENT+=("$to") ;;
      5) HELD+=("$to") ;;
      *) FAILED+=("$to") ;;
    esac
  done
  echo "SUMMARY sent=${#SENT[@]} held=${#HELD[@]} failed=${#FAILED[@]} not-running=${#STOPPED[@]}"
  [ "${#STOPPED[@]}" -gt 0 ] && echo "NOT RUNNING (not sent; send to them later with the message verb): ${STOPPED[*]}"
  # agent-msg.sh exit 5: the pair budget held the row; it is stored as failed and never delivered, and an automatic
  # retry only makes another held row.
  [ "${#HELD[@]}" -gt 0 ] && echo "HELD (refused by the pair budget, NOT delivered; do not retry automatically): ${HELD[*]}"
  # A rerun of broadcast would send the text twice to the ones that already got it: retry these one by one.
  [ "${#FAILED[@]}" -gt 0 ] && echo "FAILED (retry each with the message verb; the file is kept): ${FAILED[*]}"
  if [ "${#FAILED[@]}" -gt 0 ] || [ "${#HELD[@]}" -gt 0 ]; then
    exit 1
  fi
  case "$(basename "$FILE")" in
    api-*.txt) : > "$FILE" || echo "WARN: sent, but could not empty $FILE; empty it before the next use." >&2 ;;
  esac
  exit 0
fi

exec python3 "$DIR/lib/marveen_api.py" "$@"
