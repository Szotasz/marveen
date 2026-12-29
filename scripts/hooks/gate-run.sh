#!/bin/sh
# gate-run.sh -- the launcher every PreToolUse gate runs through (HOOKFAILCLOSED1202).
#
# usage: /bin/sh <install>/scripts/hooks/gate-run.sh gate=LABEL [mark] DEADLINE_SEC INTERPRETER [ARGS...]
#   mark: the gate leaves a verdict mark (gate-verdict.mjs / gate_verdict.py) as the first step of its main branch, and
#         an exit 0 without a deny on stdout is let through only with that mark (HOOKVERDICT1202). Every shipped gate
#         passes it; an install's own extra hooks do not, and keep the exit-code rule.
# (gate=LABEL, not a bare script name: a bare name is read as a relative script path by the stale-hook prune)
#
# WHY. Claude Code blocks a tool call only on exit 2 or on exit 0 with a deny on stdout. Every other
# outcome lets the call through: exit 1, a signal, a missing command, invalid output, and its own hook
# timeout (measured on 2.1.333). The inline tail around every gate command (failClosedGateRun in
# src/web/agent-scaffold.ts) already maps a non-0/2 exit to 2. This launcher closes what the tail
# cannot:
#   - a deadline that works without coreutils `timeout` (a stock macOS has none), inside the hook
#     timeout, so a hung gate is denied here instead of being allowed by Claude Code's timeout;
#   - a clean environment: the gate starts from `env -i` plus a fixed allowlist, so a variable that
#     steers the interpreter (NODE_OPTIONS, OPENSSL_CONF, PYTHON*, DYLD_*, BASH_ENV, ...) never
#     reaches it, whether it would crash the gate or quietly change its verdict;
#   - one line per fail-closed denial in store/hook-errors.log (gate, reason, time; never the payload);
#   - the owner's emergency switch, store/.gate-crash-failopen: while it exists, a gate that FAILED
#     (not one that decided) lets the call through instead of blocking it, and every such pass is
#     logged. It never switches a gate off: exit 2 and a deny on stdout still block.
#
# ROLLOUT. The new path is on only while store/.gate-run-v2 exists. Without it the launcher execs the
# gate exactly as before. Both markers sit on the db-write-gate's protected list: an agent cannot
# create or remove them.
#
# The inline tail stays around this launcher as the outer net: a missing or broken launcher exits
# with something other than 0 (a shell syntax error is 2, a missing file 127), and either blocks.
#
# Only absolute tool paths and shell builtins below: the agent's PATH must not choose what this runs.
# The gate itself still gets the agent's PATH, because two email gates resolve with it which `node`
# the agent's own command would run, and a different PATH would change their verdict.

if [ "$#" -lt 3 ]; then
  echo "governance-kapu (fail-closed): gate-run.sh: hianyzo argumentum. A hivas TILTVA." >&2
  exit 2
fi
label=${1#gate=}
shift
need_mark=0
if [ "$1" = mark ]; then need_mark=1; shift; fi
deadline=$1
shift
if [ "$#" -lt 1 ]; then
  echo "governance-kapu (fail-closed): gate-run.sh: hianyzo kapu-parancs. A hivas TILTVA." >&2
  exit 2
fi
case $0 in
  /*) ;;
  *) echo "governance-kapu (fail-closed): gate-run.sh: nem abszolut uton hivva ($0). A hivas TILTVA." >&2; exit 2 ;;
esac
# The PHYSICAL install root (symlinks resolved), so the store/ markers are the install's own wherever
# the launcher was reached from. $0 is absolute, so CDPATH plays no part in this cd.
root=$(cd -P -- "${0%/*}/../.." 2>/dev/null && pwd -P) || root=
if [ -z "$root" ]; then
  echo "governance-kapu (fail-closed): gate-run.sh: a telepites gyokere nem allapithato meg ($0). A hivas TILTVA." >&2
  exit 2
fi
case $deadline in
  ''|*[!0-9]*) echo "governance-kapu (fail-closed): gate-run.sh: ervenytelen hatarido ($deadline). A hivas TILTVA." >&2; exit 2 ;;
esac

if [ ! -f "$root/store/.gate-run-v2" ]; then
  exec "$@"
fi

log() {
  printf '%s [gate-run] %s: %s\n' "$(/bin/date '+%Y-%m-%dT%H:%M:%S%z')" "$label" "$1" >>"$root/store/hook-errors.log" 2>/dev/null
}

# While the owner's emergency switch is on, every gate run says so in the log, not only a failed one, so the
# switch cannot stay on unnoticed (the heartbeat reports it as well).
[ -f "$root/store/.gate-crash-failopen" ] && log "VESZ-KAPCSOLO BE (store/.gate-crash-failopen): egy hibazo kapu hivasa atmegy"

# A bare interpreter name is resolved here, never on the agent's PATH: a "python3" planted in a writable
# directory early on that PATH would otherwise run instead of the gate, exit 0 and allow. The dashboard records
# its own node (store/.dashboard-node) and the python3 it found (store/.hook-python) at start, both protected;
# without a usable record the usual system locations are tried, and with none the call is denied.
interp() { # $1 = python3 | node -> prints an absolute path or nothing
  r=
  case $1 in
    python3) f="$root/store/.hook-python"; set -- /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3 ;;
    node) f="$root/store/.dashboard-node"; set -- /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node ;;
    *) return 0 ;;
  esac
  [ -f "$f" ] && IFS= read -r r <"$f"
  case $r in /*) [ -x "$r" ] || r= ;; *) r= ;; esac
  if [ -z "$r" ]; then
    for c in "$@"; do [ -x "$c" ] && { r=$c; break; }; done
  fi
  printf '%s' "$r"
}
case $1 in
  python3|node)
    abs=$(interp "$1")
    if [ -z "$abs" ]; then
      log "fail-closed: no $1 interpreter"
      echo "governance-kapu (fail-closed): $label: a kapu interpretere ($1) nem talalhato a rogzitett helyen. A KAPU hibazott, nem a parancs tiltott; a hivas ezert TILTVA. Javitas: inditsd ujra a dashboardot." >&2
      exit 2
    fi
    shift
    set -- "$abs" "$@"
    ;;
esac

d=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/gate-run.XXXXXXXX" 2>/dev/null) || d=
[ -n "$d" ] && [ -d "$d" ] && : >"$d/verdict" || d=
# A one-time nonce the gate writes into its mark (Dani, HOOKVERDICT1202 2.): a mark without this run's nonce does not count.
nonce=
[ -n "$d" ] && nonce=$(/usr/bin/od -An -N16 -tx1 /dev/urandom 2>/dev/null | /usr/bin/tr -d ' \n')
case $nonce in
  ????????????????????????????????) ;;
  *) [ -n "$d" ] && /bin/rm -rf "$d"; d= ;;
esac
if [ -z "$d" ] || [ ! -d "$d" ]; then
  log "fail-closed: no temp dir"
  echo "governance-kapu (fail-closed): $label: a kapu nem indithato (nincs ideiglenes mappa, betelt lemez?). A KAPU hibazott, nem a parancs tiltott; a hivas ezert TILTVA." >&2
  exit 2
fi

# The gate runs in the background so the watchdog can end it. A background job's stdin is /dev/null
# unless redirected, so the payload goes through fd 9. Job control (set -m) puts the gate in its own
# process group where the shell supports it without a tty (bash, the macOS /bin/sh), so the deadline
# also ends the gate's children; dash cannot, and there only the gate process is ended. Its stdout and
# stderr go to files, so a surviving child never holds Claude Code's pipe open.
set -m 2>/dev/null
case $- in *m*) jc=1 ;; *) jc=0 ;; esac
exec 9<&0
/usr/bin/env -i \
  "GATE_VERDICT_FILE=$d/verdict" "GATE_VERDICT_NONCE=$nonce" \
  ${PATH+"PATH=$PATH"} ${CDPATH+"CDPATH=$CDPATH"} ${HOME+"HOME=$HOME"} ${USER+"USER=$USER"} \
  ${LOGNAME+"LOGNAME=$LOGNAME"} ${PWD+"PWD=$PWD"} ${OLDPWD+"OLDPWD=$OLDPWD"} ${TMPDIR+"TMPDIR=$TMPDIR"} \
  ${LANG+"LANG=$LANG"} ${LC_ALL+"LC_ALL=$LC_ALL"} ${LC_CTYPE+"LC_CTYPE=$LC_CTYPE"} ${TZ+"TZ=$TZ"} \
  ${XDG_CONFIG_HOME+"XDG_CONFIG_HOME=$XDG_CONFIG_HOME"} \
  ${CLAUDE_PROJECT_DIR+"CLAUDE_PROJECT_DIR=$CLAUDE_PROJECT_DIR"} ${CLAUDE_CONFIG_DIR+"CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR"} \
  ${TELEGRAM_STATE_DIR+"TELEGRAM_STATE_DIR=$TELEGRAM_STATE_DIR"} ${SLACK_STATE_DIR+"SLACK_STATE_DIR=$SLACK_STATE_DIR"} \
  ${DISCORD_STATE_DIR+"DISCORD_STATE_DIR=$DISCORD_STATE_DIR"} ${GOOGLECHAT_STATE_DIR+"GOOGLECHAT_STATE_DIR=$GOOGLECHAT_STATE_DIR"} \
  ${MARVEEN_AGENT_NAME+"MARVEEN_AGENT_NAME=$MARVEEN_AGENT_NAME"} ${MARVEEN_AGENT_ID+"MARVEEN_AGENT_ID=$MARVEEN_AGENT_ID"} \
  ${MAIN_AGENT_ID+"MAIN_AGENT_ID=$MAIN_AGENT_ID"} ${HEARTBEAT_AGENT_ID+"HEARTBEAT_AGENT_ID=$HEARTBEAT_AGENT_ID"} \
  ${MARVEEN_MAIN_SESSION_ID+"MARVEEN_MAIN_SESSION_ID=$MARVEEN_MAIN_SESSION_ID"} \
  ${OWNER_NAME+"OWNER_NAME=$OWNER_NAME"} ${MARVEEN_LANG+"MARVEEN_LANG=$MARVEEN_LANG"} \
  ${CHANNEL_PROVIDER+"CHANNEL_PROVIDER=$CHANNEL_PROVIDER"} ${WEB_PORT+"WEB_PORT=$WEB_PORT"} \
  ${BASH_EGRESS_AGENT_VENDOR_HOSTS+"BASH_EGRESS_AGENT_VENDOR_HOSTS=$BASH_EGRESS_AGENT_VENDOR_HOSTS"} \
  ${GMAIL_CREDENTIALS_PATH+"GMAIL_CREDENTIALS_PATH=$GMAIL_CREDENTIALS_PATH"} ${GMAIL_OAUTH_PATH+"GMAIL_OAUTH_PATH=$GMAIL_OAUTH_PATH"} \
  ${MARVEEN_DISABLED_HOOKS+"MARVEEN_DISABLED_HOOKS=$MARVEEN_DISABLED_HOOKS"} \
  ${MARVEEN_HOOK_INPUT_MAX_BYTES+"MARVEEN_HOOK_INPUT_MAX_BYTES=$MARVEEN_HOOK_INPUT_MAX_BYTES"} \
  "$@" <&9 9<&- >"$d/o" 2>"$d/e" &
p=$!
exec 9<&-
(
  i=0
  while [ "$i" -lt "$deadline" ]; do
    /bin/sleep 1
    kill -0 "$p" 2>/dev/null || exit 0
    i=$((i + 1))
  done
  : >"$d/t"
  kill -TERM -- -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null
  /bin/sleep 1
  kill -KILL -- -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null
) </dev/null >/dev/null 2>&1 &
set +m 2>/dev/null
# The braces take the shell's own "Terminated" job notice off stderr (Dani #3277 (2)); the status is kept.
{ wait "$p"; } 2>/dev/null
rc=$?
why=
if [ -f "$d/t" ]; then
  why="hatarido (${deadline} s)"
  [ "$jc" = 1 ] || why="$why; job control nelkul csak a kapu folyamata allt le, egy gyerekfolyamata eletben maradhatott"
fi
# What an exit 0 is worth: a deny on stdout stands as it is; otherwise stdout must be empty or one JSON object, and a
# gate that passed "mark" must have left its verdict mark (its main branch ran). $(...) drops trailing newlines.
out=$(/bin/cat "$d/o")
denied=0
case $out in
  *'"permissionDecision":"deny"'*|*'"permissionDecision": "deny"'*) denied=1 ;;
esac
marked=0
[ "$(/bin/cat "$d/verdict" 2>/dev/null)" = "entered $nonce" ] && marked=1
/bin/cat "$d/e" >&2
/bin/rm -rf "$d"
# The gate's stdout goes out ONLY with a decision that stands (exit 2, or an accepted exit 0). On every failure path it
# is dropped: a failed gate's partial "allow" must never reach Claude Code, not even through the emergency switch
# (Dani #3277 (1)).
emit() { [ -n "$out" ] && printf '%s\n' "$out"; return 0; }

if [ -z "$why" ]; then
  case $rc in
    2) emit; exit 2 ;;
    0)
      case $out in
        ''|'{'*'}') ;;
        *) why="ervenytelen kimenet (nem egy JSON-objektum)" ;;
      esac
      if [ -z "$why" ] && [ "$need_mark" = 1 ] && [ "$denied" = 0 ] && [ "$marked" = 0 ]; then
        why="nincs verdikt-jel: a kapu fo aga nem futott le"
      fi
      [ -z "$why" ] && { emit; exit 0; }
      ;;
    *) why="rc=$rc" ;;
  esac
fi

if [ -f "$root/store/.gate-crash-failopen" ]; then
  log "FAIL-OPEN (store/.gate-crash-failopen): $why"
  echo "governance-kapu (VESZ-KAPCSOLO BE): $label: a kapu hibazott ($why), a hivas a vesz-kapcsolo miatt ATMEGY. Kikapcsolas: store/.gate-crash-failopen torlese." >&2
  exit 0
fi
log "fail-closed: $why"
echo "governance-kapu (fail-closed): $label: a KAPU hibazott ($why), nem a parancs tiltott. A hivas ezert TILTVA. Javitas: a kapu fajlja, egy fuggosege vagy a kornyezet hibas; a hibauzenet fent, a sor a store/hook-errors.log-ban." >&2
exit 2
