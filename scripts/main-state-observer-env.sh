# shellcheck shell=bash
# MAINSTATEOBSRESPAWN1222: the agent-state-observer prefix for the out-of-process main respawns, channel-watchdog.sh
# and stuck-modal-guard.sh. channels.sh loads the mod into the main session when .env has MAIN_AGENT_STATE_OBSERVER=1
# (MAINSTATEOBS1212), but every respawn rebuilt the launch command without it, so the mod was gone after the first
# recovery and the dashboard's quota reading lost the main agent's file. The same helper and the same acceptance
# rule as channels.sh's own block (the in-process respawns get it from mainStateObserverRespawnEnv):
#   stdout: ONE line that starts `export CLAUDE_CODE_PLUGIN_DIRS=`, ends ` && ` and carries no `;`, `&`, `|` or
#           backtick in between (read from the helper's fd 3), or nothing.
#   rc: always 0. Flag not the literal 1, no node, no dist (a half-updated tree), or any helper failure: nothing, and
#       the respawn goes on as before (the observer is a reading aid, never a reason to keep a wedged session).
# usage: main_state_observer_env <install_dir> <node_bin> <flag> <main_agent_id> <claude_bin> <log_file>
main_state_observer_env() {
  local dir="$1" node="$2" flag="$3" id="${4:-marveen}" claude="$5" log="$6" raw core
  [ "$flag" = "1" ] || return 0
  if [ -z "$node" ] || [ ! -f "$dir/dist/web/state-observer.js" ] || [ ! -f "$dir/scripts/main-agent-state-observer.mjs" ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') main-state-observer-env: MAIN_AGENT_STATE_OBSERVER=1 but node or the dist build is missing -- observer skipped." >> "$log"
    return 0
  fi
  raw="$(MARVEEN_CONTRACT_FD=3 "$node" "$dir/scripts/main-agent-state-observer.mjs" "$flag" "$id" "$claude" 3>&1 2>>"$log" 1>&2 || true)"
  case "$raw" in
    "export CLAUDE_CODE_PLUGIN_DIRS="*" && ")
      core="${raw#export CLAUDE_CODE_PLUGIN_DIRS=}"
      core="${core% && }"
      if [ "$(printf '%s\n' "$raw" | wc -l | tr -d ' ')" = "1" ] && ! printf '%s' "$core" | grep -q '[;&|`]'; then
        printf '%s' "$raw"
      else
        echo "$(date '+%Y-%m-%d %H:%M:%S') main-state-observer-env: WARN main-agent-state-observer.mjs printed a multi-line or command-separator value -- observer skipped." >> "$log"
      fi
      ;;
    "") ;;
    *) echo "$(date '+%Y-%m-%d %H:%M:%S') main-state-observer-env: WARN main-agent-state-observer.mjs printed an unexpected value -- observer skipped." >> "$log" ;;
  esac
  return 0
}
