#!/bin/bash
# Watchdog: checks sessions every 5 minutes, restarts if missing.
# Cron: */5 * * * * ~/marveen/scripts/watchdog.sh

INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LOG="$INSTALL_DIR/logs/watchdog.log"
mkdir -p "$INSTALL_DIR/logs"

# Dashboard port: config-driven (.env WEB_PORT), default 3420.
[ -f "$INSTALL_DIR/.env" ] && WEB_PORT="$(grep -E '^WEB_PORT=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"')"
WEB_PORT="${WEB_PORT:-3420}"

timestamp() { date '+%Y-%m-%d %H:%M:%S'; }

# Resolve which channel an agent must be respawned on, from its OWN
# agent-config.json channelProvider -- the same field src/web/agent-process.ts
# launches from. Sets AGENT_PROVIDER / TOKEN_VAR / STATE_ENV_VAR.
#
# Hardcoding telegram here had two failure modes for a non-telegram agent:
# (a) no TELEGRAM_BOT_TOKEN in its .env, so the loop hit "no bot token,
# skipping" and the watchdog NEVER restarted it -- precisely the agent the
# watchdog exists for stayed dead, while the log line looked routine; or
# (b) it came back on the wrong channel and was mute on its real one.
#
# Unknown / missing / malformed provider falls back to telegram, matching
# the pre-existing default so single-channel telegram installs are unaffected.
resolve_agent_provider() {
  local agent_dir="$1"
  AGENT_PROVIDER=$(python3 -c "import json; d=json.load(open('$agent_dir/agent-config.json')); print(d.get('channelProvider','telegram'))" 2>/dev/null || echo telegram)
  [ -n "$AGENT_PROVIDER" ] || AGENT_PROVIDER=telegram
  case "$AGENT_PROVIDER" in
    slack)      TOKEN_VAR="SLACK_BOT_TOKEN";      STATE_ENV_VAR="SLACK_STATE_DIR" ;;
    discord)    TOKEN_VAR="DISCORD_BOT_TOKEN";    STATE_ENV_VAR="DISCORD_STATE_DIR" ;;
    teams)      TOKEN_VAR="TEAMS_BOT_TOKEN";      STATE_ENV_VAR="TEAMS_STATE_DIR" ;;
    googlechat) TOKEN_VAR="GOOGLECHAT_BOT_TOKEN"; STATE_ENV_VAR="GOOGLECHAT_STATE_DIR" ;;
    *)          AGENT_PROVIDER=telegram; TOKEN_VAR="TELEGRAM_BOT_TOKEN"; STATE_ENV_VAR="TELEGRAM_STATE_DIR" ;;
  esac
}

# Self-test hook: print the resolution for one agent dir and exit, without
# touching tmux, the dashboard API or the log. Lets the contract be tested
# from fixtures (scripts/__tests__/watchdog-provider.test.sh) instead of
# requiring a live agent with a real bot token.
if [ "${1:-}" = "--resolve-provider" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --resolve-provider <agent-dir>" >&2; exit 2; }
  resolve_agent_provider "$2"
  echo "provider=$AGENT_PROVIDER token_var=$TOKEN_VAR state_env_var=$STATE_ENV_VAR"
  exit 0
fi

# ISOLATION PARITY: the dashboard launches every sub-agent with a per-agent
# CLAUDE_CONFIG_DIR (agent-process.ts provisions <agent>/.claude-config, gated
# on the fleet OAuth token) so plugin registries never clobber each other in
# the shared ~/.claude. channel-watchdog.sh already rebuilds the same CFG_ENV
# on its respawn path (channel-watchdog.sh:183-201); this watchdog's tmux
# launch dropped it, so the FIRST auto-recovery silently moved an agent back
# onto the shared ~/.claude. Same gating as agent-process.ts: no token file ->
# no isolation (degraded shared mode is then the intended behaviour). The
# token is read inside the pane via $(cat), so the literal secret never lands
# in the command string, `ps` output or tmux pane history.
agent_launch_env() {
  local AGENT_DIR="$1"
  if [ -d "$AGENT_DIR/.claude-config" ] && [ -s "$INSTALL_DIR/store/.claude-oauth-token" ]; then
    printf '%s' "export CLAUDE_CONFIG_DIR=\"$AGENT_DIR/.claude-config\" && export CLAUDE_CODE_OAUTH_TOKEN=\"\$(cat '$INSTALL_DIR/store/.claude-oauth-token')\" && "
  fi
}

# WDSANDBOXNODE1119: the node to run the dashboard's code with. This script's PATH (below) has the Homebrew,
# Linuxbrew and /usr/local bins, not a node from nvm or elsewhere, so the dashboard records the one it runs on
# (process.execPath) in store/.dashboard-node at start. It is taken only as one line holding an absolute path to an
# existing executable file, with no quote and no colon (it also goes in front of PATH for npm start); anything else is
# ignored and never run. Otherwise the node on PATH, and a log line says so. Prints nothing when there is neither.
dashboard_node() {
  local F="$INSTALL_DIR/store/.dashboard-node" N=""
  if [ -f "$F" ]; then N="$(cat "$F" 2>/dev/null; printf x)"; N="${N%x}"; N="${N%$'\n'}"; fi
  case "$N" in
    *"'"*|*'"'*|*:*|*$'\n'*) ;;
    /*) if [ -f "$N" ] && [ -x "$N" ]; then printf '%s' "$N"; return 0; fi ;;
  esac
  N="$(command -v node)"
  echo "$(timestamp) [watchdog] dashboard node not recorded or not usable ($F); using the node on PATH: ${N:-none}" >> "$LOG"
  printf '%s' "$N"
}

# BASHSANDBOX1022: an agent on the owner's BASH_SANDBOX_AGENTS list runs its Bash in Claude
# Code's sandbox, from a --settings file the dashboard writes on every start of it (and removes
# for an agent the switch does not list). A restart from here must carry the same file, or the
# first auto-recovery would bring the agent back unsandboxed.
# WDSANDBOXMARKER1119: the file on disk does not decide (any process of this user can delete or
# edit it). The restart writes it the way the dashboard's start does, through the same function
# (scripts/bash-sandbox-sync.mjs -> dist/web/bash-sandbox.js), from the owner's list and sources.
# Prints the flag (empty for an unlisted agent); returns 1 when the file cannot be produced (no
# node or dist, an unreadable owner source, a write failure, an unexpected answer): the caller
# then does not start the agent, as the dashboard refuses it (fail closed).
agent_sandbox_flag() {
  local NODE OUT
  NODE="$(dashboard_node)"
  [ -n "$NODE" ] || return 1
  OUT="$("$NODE" "$INSTALL_DIR/scripts/bash-sandbox-sync.mjs" "$1" 2>>"$LOG")" || return 1
  case "$OUT" in
    "settings=") return 0 ;;
    *"'"*|*$'\n'*) return 1 ;;
    "settings=/"*"/store/bash-sandbox/$1.settings.json") printf " --settings '%s'" "${OUT#settings=}" ;;
    *) return 1 ;;
  esac
}

# AGENTTOKENS1104: which dashboard token the agent runs with, decided and prepared by the dashboard's own code
# (scripts/agent-token-prepare.mjs -> dist/web/agent-tokens.js), as in startAgentProcess. Sets TOKEN_ENV, the piece of the
# launch command (empty for everyone while AGENT_TOKENS_FOR is empty). Returns 1 with the reason in TOKEN_REFUSAL when a
# listed agent has no valid token of its own, or the decision cannot be made: it is then not started, and never falls back
# to the shared token.
TOKEN_STEP_FAILED="the token step did not run (no node, or no matching dashboard build)"
agent_token_env() {
  local NODE OUT
  TOKEN_ENV=""; TOKEN_REFUSAL="$TOKEN_STEP_FAILED"
  NODE="$(dashboard_node)"
  [ -n "$NODE" ] || return 1
  OUT="$("$NODE" "$INSTALL_DIR/scripts/agent-token-prepare.mjs" "$1" 2>>"$LOG")" || return 1
  case "$OUT" in
    "none") ;;
    "unset") TOKEN_ENV="unset MARVEEN_TOKEN_FILE && " ;;
    "refused="*) TOKEN_REFUSAL="${OUT#refused=}"; return 1 ;;
    *"'"*|*$'\n'*) return 1 ;;
    "own=/"*"/agents/$1/.dashboard-token") TOKEN_ENV="export MARVEEN_TOKEN_FILE='${OUT#own=}' && " ;;
    *) return 1 ;;
  esac
  TOKEN_REFUSAL=""
}

# One message to the main agent per refusal, not one per tick: the reason is kept in store/agent-token-refused/<id>, and
# the message goes again only when the reason changes or after a start that worked. Not sent = not recorded, so the next
# tick tries again. A step that did not run is the same for every agent, so it is one message for all of them.
notify_token_refusal() {
  local WHO="$1" SUBJECT="Agent $1 was not started"
  if [ "$2" = "$TOKEN_STEP_FAILED" ]; then WHO=".step"; SUBJECT="Stopped agents are not started"; fi
  local F="$INSTALL_DIR/store/agent-token-refused/$WHO"
  [ "$(cat "$F" 2>/dev/null)" = "$2" ] && return 0
  if bash "$INSTALL_DIR/scripts/agent-msg.sh" "$MAIN_AGENT_ID" "$MAIN_AGENT_ID" "[watchdog] $SUBJECT: $2 (AGENT_TOKENS_FOR). This lasts until it is fixed; the message is sent once per reason." >> "$LOG" 2>&1; then
    mkdir -p "${F%/*}" && printf '%s\n' "$2" > "$F"
  fi
}

# CODEMODEFOLLOW1119: the dashboard decides whether an agent runs in Code Mode (resolveCodeModeLaunch: the owner's
# switch AND the agent's own isolated config dir with the caveat keys) and keeps store/code-mode/<id>.on in step on
# every start; the owner's "off" removes it at once. This restart follows that decision instead of copying the rule:
# 1 only with the marker AND this launch on the agent's own .claude-config (agent_launch_env), else an explicit 0, so
# an inherited value never decides. A missing marker is off, the safe direction (see code-mode-caveats.ts).
agent_code_mode_env() {
  local ON=0
  if [ -f "$INSTALL_DIR/store/code-mode/$1.on" ] && [ -n "$(agent_launch_env "$2")" ]; then ON=1; fi
  printf '%s' "export CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=$ON && "
}

# Self-test hook, mirroring --resolve-provider: print the launch-env prefix
# for one agent dir and exit, so the isolation contract is testable from
# fixtures (scripts/__tests__/watchdog-config-isolation.test.sh).
if [ "${1:-}" = "--sandbox-flag" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --sandbox-flag <agent-id>" >&2; exit 2; }
  if FLAG="$(agent_sandbox_flag "$2")"; then echo "flag=$FLAG"; else echo "flag=REFUSED"; fi
  exit 0
fi
if [ "${1:-}" = "--token-env" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --token-env <agent-id>" >&2; exit 2; }
  if agent_token_env "$2"; then echo "env=$TOKEN_ENV"; else echo "env=REFUSED:$TOKEN_REFUSAL"; fi
  exit 0
fi
if [ "${1:-}" = "--code-mode-env" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --code-mode-env <agent-id>" >&2; exit 2; }
  echo "env=$(agent_code_mode_env "$2" "$INSTALL_DIR/agents/$2/")"
  exit 0
fi
if [ "${1:-}" = "--launch-env" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --launch-env <agent-dir>" >&2; exit 2; }
  ENV_PREFIX="$(agent_launch_env "$2")"
  if [ -n "$ENV_PREFIX" ]; then echo "isolation=yes prefix=$ENV_PREFIX"; else echo "isolation=no"; fi
  exit 0
fi

# An agent is READY to be started only once both personality files exist. The
# dashboard wizard creates the directory first and generates CLAUDE.md /
# SOUL.md afterwards through an LLM call that can take minutes
# (routes/agents.ts: "Generating agent CLAUDE.md and SOUL.md..."), so a
# directory alone proves nothing about whether the agent is finished. Claude
# Code reads CLAUDE.md at startup: a session started before the files land
# comes up with no identity, no rules and no persona, and stays that way
# until restarted by hand -- from the outside the creation looks failed.
agent_is_scaffolded() {
  [ -f "$1/CLAUDE.md" ] && [ -f "$1/SOUL.md" ]
}

# Self-test hook, mirroring --resolve-provider: evaluate the predicate and
# exit before touching tmux, so the contract is testable from fixtures
# (scripts/__tests__/watchdog-scaffold-guard.test.sh).
if [ "${1:-}" = "--check-scaffolded" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --check-scaffolded <agent-dir>" >&2; exit 2; }
  if agent_is_scaffolded "$2"; then echo "scaffolded=yes"; else echo "scaffolded=no"; fi
  exit 0
fi

# MIOAGENTINSTALL1114 (plan 7.4, 7.5): the package start guard. This loop starts
# agents WITHOUT startAgentProcess, so it carries the server guard's three
# conditions itself, with the same texts:
#   1. the name is on the hidden list the server writes (store/agent-package-hidden.json:
#      the names under a VALID install marker); a missing or unreadable list is an
#      empty list (logged): the watchdog then starts as it always did;
#   2. CLAUDE.md starts with the shell prefix, but PACKAGE.md is missing, a link,
#      not a regular file, unreadable or empty;
#   3. .package/manifest.json exists and is not empty, but CLAUDE.md is not a
#      regular file starting with the shell prefix.
# The prefix bytes live in scripts/lib/package-shell-prefix (a test binds them to the
# server's constant). They are compared through a pipe (head -c N | cmp), never read
# into a variable: bash drops NUL bytes and trailing newlines there, and two inputs
# the server refuses would look like the shell (plan 7.5, Dani B3).
PACKAGE_SHELL_PREFIX_FILE="$INSTALL_DIR/scripts/lib/package-shell-prefix"
PACKAGE_HIDDEN_LIST="$INSTALL_DIR/store/agent-package-hidden.json"

# 0 when $1 is a regular file (not a link) whose first bytes are the prefix. Any
# failure of the compare (an unreadable file) is "not the shell".
starts_with_package_shell() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ -f "$PACKAGE_SHELL_PREFIX_FILE" ] || return 1
  local n
  n=$(LC_ALL=C wc -c < "$PACKAGE_SHELL_PREFIX_FILE" | tr -d ' ')
  LC_ALL=C head -c "$n" "$1" 2>/dev/null | LC_ALL=C cmp -s - "$PACKAGE_SHELL_PREFIX_FILE"
}

# 0 when the readable regular file $1 holds no byte other than space, tab, LF, VT,
# FF and CR (plan 7.5: the six bytes, LC_ALL=C; a BOM or a no-break space is content).
file_is_blank() {
  [ "$(LC_ALL=C tr -d ' \011\012\013\014\015' < "$1" 2>/dev/null | LC_ALL=C head -c 1 | LC_ALL=C wc -c | tr -d ' ')" = 0 ]
}

# 0 when PACKAGE.md is present: a regular, readable, non-empty file, not a link.
# The link test comes first: [ -f ] and [ -s ] follow a link (Dani C3).
package_layer_present() {
  [ ! -L "$1" ] && [ -f "$1" ] && [ -r "$1" ] && ! file_is_blank "$1"
}

# 0 when the manifest file exists and is not empty. Fail closed: a link, a folder
# or an unreadable file in its place counts as a non-empty manifest.
package_manifest_present() {
  [ -L "$1" ] || [ -e "$1" ] || return 1
  [ ! -L "$1" ] && [ -f "$1" ] && [ -r "$1" ] || return 0
  ! file_is_blank "$1"
}

# 0 when the agent name $1 stands on the hidden list $2. A missing or unreadable list
# answers 1 (not hidden); the caller logs that once per tick.
package_install_hidden() {
  [ -f "$2" ] || return 1
  python3 -c 'import json,sys
try:
    names = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(1)
sys.exit(0 if isinstance(names, list) and sys.argv[2] in names else 1)' "$2" "$1" 2>/dev/null
}

# Prints the refusal text, or nothing when the agent may start. $1 agent dir, $2 name,
# $3 the hidden list file.
package_start_refusal() {
  local d="${1%/}"
  if package_install_hidden "$2" "$3"; then echo "Package install incomplete"; return; fi
  if starts_with_package_shell "$d/CLAUDE.md"; then
    package_layer_present "$d/PACKAGE.md" || echo "Package files missing: run a package repair"
    return
  fi
  if package_manifest_present "$d/.package/manifest.json"; then
    echo "Package shell broken: CLAUDE.md must start with the PACKAGE.md and LOCAL.md import lines"
  fi
}

# AGENTISO1123 (PR-A): this restart launches with --dangerously-skip-permissions and writes no profile settings, so
# it must not start an agent whose security profile is strict (it would run in bypass, not dontAsk), nor one whose
# configured profile is missing or unreadable (the dashboard refuses that start). Both are left to the dashboard's
# start path. Resolved as the TS side does: agent-config.json securityProfile (absent, blank or 'default' = none
# configured; then a team.role 'leader' gets 'applier', everyone else 'default'), then
# templates/profiles/<id>.json -> permissionMode. A none-configured profile that cannot be read falls back to
# default.json, as on the TS side. Prints "strict", "unknown" or nothing (may start).
agent_profile_refusal() {
  local cfg="${1%/}/agent-config.json" out
  if out="$(python3 - "$cfg" "$INSTALL_DIR/templates/profiles" <<'PY'
import json, os, sys
cfg_path, profiles = sys.argv[1], sys.argv[2]
try:
    with open(cfg_path, encoding="utf-8") as fh:
        cfg = json.load(fh)
except Exception:
    cfg = {}
if not isinstance(cfg, dict):
    cfg = {}
stored = cfg.get("securityProfile")
stored = stored.strip() if isinstance(stored, str) else ""
explicit = bool(stored) and stored != "default"
team = cfg.get("team") if isinstance(cfg.get("team"), dict) else {}
pid = stored if explicit else ("applier" if team.get("role") == "leader" else "default")

def load(name):
    if "/" in name or name in (".", ".."):
        return None
    try:
        with open(os.path.join(profiles, name + ".json"), encoding="utf-8") as fh:
            p = json.load(fh)
    except Exception:
        return None
    fs = p.get("filesystem") if isinstance(p, dict) else None
    if not isinstance(fs, dict) or not isinstance(fs.get("allow"), list) or not isinstance(fs.get("deny"), list):
        return None
    return p

p = load(pid)
if p is None:
    if explicit:
        print("unknown")
        sys.exit(0)
    p = load("default") or {}
print("strict" if p.get("permissionMode") == "strict" else "")
PY
)"; then
    printf '%s' "$out"
  else
    # No python3: refuse only an agent that names a profile; one with none configured starts as before.
    grep -Eq '"securityProfile"[[:space:]]*:[[:space:]]*"[^"]' "$cfg" 2>/dev/null \
      && ! grep -Eq '"securityProfile"[[:space:]]*:[[:space:]]*"[[:space:]]*default[[:space:]]*"' "$cfg" 2>/dev/null \
      && printf 'unknown'
  fi
}

# Self-test hook: watchdog.sh --check-profile <agent-dir>
if [ "${1:-}" = "--check-profile" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --check-profile <agent-dir>" >&2; exit 2; }
  echo "profile=$(agent_profile_refusal "$2")"
  exit 0
fi

# Self-test hook: watchdog.sh --check-package <agent-dir> [hidden-list-file]
if [ "${1:-}" = "--check-package" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --check-package <agent-dir> [hidden-list-file]" >&2; exit 2; }
  REFUSAL="$(package_start_refusal "$2" "$(basename "${2%/}")" "${3:-$PACKAGE_HIDDEN_LIST}")"
  if [ -z "$REFUSAL" ]; then echo "package=ok"; else echo "package=refused:$REFUSAL"; fi
  exit 0
fi


# NATIVECLAUDEFIRST1011 (#1896): $HOME/.local/bin first, as in channels.sh -- the
# sub-agent restart below resolves claude by name (CLAUDE_BIN) under this PATH.
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$HOME/.bun/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
. "$INSTALL_DIR/scripts/fleet-venv-prefix.sh" 2>/dev/null || fleet_venv_prefix() { :; }

TOKEN=""
if [ -f "$INSTALL_DIR/store/.dashboard-token" ]; then
  TOKEN=$(cat "$INSTALL_DIR/store/.dashboard-token")
fi
# VOICETOKENLEAK1101 round 3: never in a child's environment (an exported TOKEN the caller had keeps its export
# attribute through the assignment), and never on curl's argv (the redelivery request below passes it by process
# substitution).
export -n TOKEN

# REPLAYNOENVELOPE1114: after a confirmed restart, ask the dashboard to put this agent's delivered, not closed
# messages back in its queue (POST /api/agents/<id>/redeliver-open). The message router then delivers them again
# through its normal path: envelope with sender and msg_id, a note that it is a redelivery, the pane mapping, the
# chunker, the delivery trace, the seen sweep. This script types NOTHING into the pane any more (the Python replay
# it used to call typed raw content with no envelope), and the call carries only the agent name: the server
# chooses the rows (never a system directive, each row at most once). No token, no dashboard or a non-200 answer
# means no redelivery, and each of those is a line in $LOG, never silent.
request_open_redelivery() {
  local AGENT_ID="$1"
  local RESPONSE HTTP_CODE BODY COUNT

  if [ -z "$TOKEN" ]; then
    echo "$(timestamp) [watchdog] $AGENT_ID: nincs dashboard token, ujrakezbesites kihagyva" >> "$LOG"
    return
  fi

  # The token goes in a header read from a process substitution (printf is a builtin): never on curl's argv, never
  # exported. -w appends the HTTP code on its own last line; without -f curl exits 0 on a 4xx/5xx too, so the code
  # is what tells success. An empty -X POST sends no body, which is the only body the endpoint accepts.
  if ! RESPONSE=$(curl -s -m 5 -X POST \
    -H @<(printf 'Authorization: Bearer %s\n' "$TOKEN") \
    -w '\n%{http_code}' \
    "http://localhost:${WEB_PORT}/api/agents/${AGENT_ID}/redeliver-open" 2>/dev/null); then
    echo "$(timestamp) [watchdog] $AGENT_ID: dashboard nem erheto el, ujrakezbesites kihagyva" >> "$LOG"
    return
  fi
  HTTP_CODE=$(printf '%s' "$RESPONSE" | tail -n1)
  BODY=$(printf '%s' "$RESPONSE" | sed '$d')
  if [ "$HTTP_CODE" != "200" ]; then
    echo "$(timestamp) [watchdog] $AGENT_ID: redeliver-open HTTP $HTTP_CODE, ujrakezbesites kihagyva" >> "$LOG"
    return
  fi
  COUNT=$(printf '%s' "$BODY" | sed -n 's/.*"requeued":\([0-9][0-9]*\).*/\1/p' | head -n1)
  if [ -z "$COUNT" ]; then
    echo "$(timestamp) [watchdog] $AGENT_ID: redeliver-open HTTP 200, de a valaszban nincs requeued szam" >> "$LOG"
    return
  fi
  # Quiet on zero: a restart with nothing to put back is the normal case.
  if [ "$COUNT" -gt 0 ]; then
    echo "$(timestamp) [watchdog] $AGENT_ID: $COUNT uzenet visszateve ujrakezbesitesre (redeliver-open)" >> "$LOG"
  fi
}

# ── Dashboard ──────────────────────────────────────────────────────────────
DASHBOARD_PID=$(ps -ef | grep "node dist/index.js" | grep -v grep | awk '{print $2}' | head -1)
if [ -z "$DASHBOARD_PID" ]; then
  echo "$(timestamp) [watchdog] Dashboard down, restarting..." >> "$LOG"
  # WDSANDBOXNODE1119: npm and the node it starts come from the dashboard's own node directory first.
  NODE_BIN="$(dashboard_node)"
  cd "$INSTALL_DIR" && PATH="${NODE_BIN:+$(dirname "$NODE_BIN"):}$PATH" nohup npm start >> "$INSTALL_DIR/logs/dashboard.log" 2>&1 &
  sleep 5
  NEW_PID=$(ps -ef | grep "node dist/index.js" | grep -v grep | awk '{print $2}' | head -1)
  echo "$(timestamp) [watchdog] Dashboard restarted (PID: ${NEW_PID:-?})" >> "$LOG"
fi

# ── Main agent session ─────────────────────────────────────────────────────
MAIN_AGENT_ID="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
MAIN_AGENT_ID="${MAIN_AGENT_ID:-marveen}"
MAIN_SESSION="${MAIN_AGENT_ID}-channels"

if ! tmux has-session -t "=$MAIN_SESSION:" 2>/dev/null; then
  # Mutual-exclusion gate, mirroring channel-watchdog.sh's gate 4. The dashboard
  # channel-monitor, channel-watchdog.sh, systemd (Restart=always) and this cron
  # loop can all recreate the main channels session; they coordinate through the
  # shared respawn stamp (store/.channel-last-respawn, written by channels.sh).
  # Without this gate this loop spawned a competing channels.sh every 5 min while
  # another actor was mid-respawn -> two claude processes contending for the same
  # bot token (409) and rapid-exit (root-caused 2026-08-06, ~4.5h outage). Defer
  # while a respawn is inside the grace window (same 15 min as channel-watchdog.sh);
  # only act as the last-resort backstop once every other actor has stopped trying.
  MAIN_RESPAWN_STAMP="$INSTALL_DIR/store/.channel-last-respawn"
  _mlast=0
  [ -f "$MAIN_RESPAWN_STAMP" ] && _mlast="$(stat -c %Y "$MAIN_RESPAWN_STAMP" 2>/dev/null || echo 0)"
  if [ "$(( $(date +%s) - _mlast ))" -lt 900 ]; then
    echo "$(timestamp) [watchdog] $MAIN_SESSION missing but a respawn is within the 900s grace -- deferring (systemd/channels.sh/channel-watchdog cover it)" >> "$LOG"
  else
    echo "$(timestamp) [watchdog] $MAIN_SESSION missing, restarting..." >> "$LOG"
    nohup "$INSTALL_DIR/scripts/channels.sh" >> "$INSTALL_DIR/logs/marveen-channels.log" 2>&1 &
    sleep 5
    if tmux has-session -t "=$MAIN_SESSION:" 2>/dev/null; then
      echo "$(timestamp) [watchdog] $MAIN_SESSION restarted OK" >> "$LOG"
    else
      echo "$(timestamp) [watchdog] $MAIN_SESSION restart FAILED" >> "$LOG"
    fi
  fi
fi

# ── Sub-agents: restart if missing ────────────────────────────────────────
if [ ! -d "$INSTALL_DIR/agents" ]; then
  exit 0
fi

CLAUDE_BIN="$(command -v claude)"

# The server writes the hidden list on every start (an empty one too), so a missing
# list is abnormal: say so once per tick, then start as before (plan 7.2, J1/f).
if [ ! -f "$PACKAGE_HIDDEN_LIST" ]; then
  echo "$(timestamp) [watchdog] agent package hidden list missing ($PACKAGE_HIDDEN_LIST); treated as empty" >> "$LOG"
fi

for AGENT_DIR in "$INSTALL_DIR/agents"/*/; do
  AGENT_ID=$(basename "$AGENT_DIR")
  SESSION_NAME="agent-${AGENT_ID}"

  if tmux has-session -t "=$SESSION_NAME:" 2>/dev/null; then
    continue
  fi

  # Do not start a half-scaffolded agent: the wizard's LLM call may still be
  # writing CLAUDE.md / SOUL.md. The next tick starts it once both exist.
  if ! agent_is_scaffolded "$AGENT_DIR"; then
    echo "$(timestamp) [watchdog] $AGENT_ID: personality files not ready yet (wizard still generating?), skipping this tick" >> "$LOG"
    continue
  fi

  PKG_REFUSAL="$(package_start_refusal "$AGENT_DIR" "$AGENT_ID" "$PACKAGE_HIDDEN_LIST")"
  if [ -n "$PKG_REFUSAL" ]; then
    echo "$(timestamp) [watchdog] $AGENT_ID: not started: $PKG_REFUSAL" >> "$LOG"
    continue
  fi

  # AGENTISO1123: no restart attempt for these, so there is nothing to loop on; one line per agent per tick.
  PROFILE_REFUSAL="$(agent_profile_refusal "$AGENT_DIR")"
  if [ -n "$PROFILE_REFUSAL" ]; then
    echo "$(timestamp) [watchdog] $AGENT_ID: not started: strict/unknown profile ($PROFILE_REFUSAL): left to the dashboard start path" >> "$LOG"
    continue
  fi

  echo "$(timestamp) [watchdog] $AGENT_ID missing, restarting..." >> "$LOG"

  resolve_agent_provider "$AGENT_DIR"

  CHAN_DIR="$AGENT_DIR/.claude/channels/$AGENT_PROVIDER"
  BOT_TOKEN=$(grep "$TOKEN_VAR" "$CHAN_DIR/.env" 2>/dev/null | cut -d= -f2- | head -1)
  # MODELLATEST1223: "latest:<family>" is a choice, not a model id. The model its last start settled on is recorded beside
  # it (src/web/latest-model.ts); without a usable record the family name itself is an alias the CLI knows.
  MODEL=$(python3 -c "exec('''import json; d=json.load(open('$AGENT_DIR/agent-config.json')); m=d.get('model','claude-haiku-4-5')
if str(m).startswith('latest:'):
    r=d.get('latestModel'); r=r if isinstance(r,dict) and r.get('choice')==m else {}
    f=r.get('fallback'); m=(f.get('model') if isinstance(f,dict) else None) or r.get('model') or m[7:]
print(m)''')" 2>/dev/null || echo "claude-haiku-4-5")

  if [ -z "$BOT_TOKEN" ]; then
    echo "$(timestamp) [watchdog] $AGENT_ID: no $AGENT_PROVIDER bot token, skipping" >> "$LOG"
    continue
  fi

  ISO_ENV="$(agent_launch_env "$AGENT_DIR")"
  # FLEETVENV923: the fleet venv's bin/ first, as in startAgentProcess -- a
  # watchdog restart must not hand the agent a different python3 (#1626 review).
  FLEET_VENV_PREFIX="$(fleet_venv_prefix "$INSTALL_DIR" "$LOG")"
  CODE_MODE_ENV="$(agent_code_mode_env "$AGENT_ID" "$AGENT_DIR")"
  # PREFIXCACHE1213: same opt-in marker as excludeDynamicPromptFlag() in agent-process.ts, so a respawn here starts the agent as the dashboard would.
  EXCLUDE_DYNAMIC_FLAG=""
  if [ -e "$AGENT_DIR/.exclude-dynamic-prompt" ]; then EXCLUDE_DYNAMIC_FLAG=" --exclude-dynamic-system-prompt-sections"; fi
  if ! SANDBOX_FLAG="$(agent_sandbox_flag "$AGENT_ID")"; then
    echo "$(timestamp) [watchdog] $AGENT_ID: not started: bash-sandbox settings could not be produced (fail-closed, BASH_SANDBOX_AGENTS)" >> "$LOG"
    continue
  fi
  if ! agent_token_env "$AGENT_ID"; then
    echo "$(timestamp) [watchdog] $AGENT_ID: not started: $TOKEN_REFUSAL (fail-closed, AGENT_TOKENS_FOR)" >> "$LOG"
    notify_token_refusal "$AGENT_ID" "$TOKEN_REFUSAL"
    continue
  fi
  rm -f "$INSTALL_DIR/store/agent-token-refused/$AGENT_ID" "$INSTALL_DIR/store/agent-token-refused/.step"

  CMD="${ISO_ENV}export PATH=\"${FLEET_VENV_PREFIX}\$HOME/.local/bin:/opt/homebrew/bin:\$HOME/.bun/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin:\$PATH\" && unset TELEGRAM_BOT_TOKEN SLACK_BOT_TOKEN SLACK_APP_TOKEN DISCORD_BOT_TOKEN MARVEEN_MAIN_SESSION_ID && export CLAUDE_CODE_DISABLE_AGENT_VIEW=1 && { [ \"\$(id -u)\" != 0 ] || export IS_SANDBOX=1; } && export ${STATE_ENV_VAR}=\"$CHAN_DIR\" && ${CODE_MODE_ENV}${TOKEN_ENV}cd \"$AGENT_DIR\" && { node \"$INSTALL_DIR/dist/web/api-helper-launch.js\" \"$AGENT_ID\" \"$CLAUDE_BIN\" --unsupported-watchdog-launch || node \"$INSTALL_DIR/scripts/api-helper-restore.cjs\" \"$AGENT_DIR/CLAUDE.md\" || :; } && ${CLAUDE_BIN} --dangerously-skip-permissions${EXCLUDE_DYNAMIC_FLAG} --model '$MODEL' --channels plugin:${AGENT_PROVIDER}@claude-plugins-official${SANDBOX_FLAG}"

  tmux new-session -d -s "$SESSION_NAME" "$CMD" 2>/dev/null
  sleep 2

  if tmux has-session -t "=$SESSION_NAME:" 2>/dev/null; then
    echo "$(timestamp) [watchdog] $AGENT_ID restarted OK" >> "$LOG"
    request_open_redelivery "$AGENT_ID"
  else
    echo "$(timestamp) [watchdog] $AGENT_ID restart FAILED" >> "$LOG"
  fi
done
