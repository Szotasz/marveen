#!/usr/bin/env bash
# Compose a Codex pane command only after checking the launch binary.
set -euo pipefail
# Issue #3490, relay only, Linux only. Codex takes the first bwrap on PATH that it
# does not skip, and probes only that one with `--help`. It skips a candidate it
# could write to: under the relay profile the only writable root is the workspace,
# which is the process cwd, judged by the directory and by the file a link points
# to. When the probe lacks --as-pid-1 or --perms, Codex uses the bubblewrap it ships
# with; it does not try the next candidate. When the bwrap it takes lacks --argv0,
# Codex runs the sandbox's inner stage from its arg0 helper link under the Codex
# home, which the relay profile hides, so the agent dies at start.
# Read from the Codex 0.172.0 source (linux-sandbox launcher.rs and
# linux_run_main.rs) and measured with Codex 0.172.0 and Debian 12's
# bubblewrap 0.8.0; the check follows the same probe, in the pane's own
# environment. Prints "ok", "unsupported <path>" or "undecided <path>".
# Nothing on PATH (or nothing Codex would take) is "ok": Codex then uses the
# bubblewrap it ships with (measured: it does, and says so as a warning).
relay_bwrap_verdict() {
  [ "$(uname -s)" = Linux ] || { echo ok; return; }
  local cwd dir candidate real bwrap=''
  cwd=$(pwd -P)
  local IFS=:
  for dir in $PATH; do
    [ -n "$dir" ] || continue
    candidate="$dir/bwrap"
    [ -f "$candidate" ] && [ -x "$candidate" ] || continue
    real=$(cd "$(dirname "$candidate")" && pwd -P)/bwrap
    # Codex skips a candidate under the process cwd (the writable workspace).
    case "$real" in "$cwd"/*) continue ;; esac
    if [ -L "$candidate" ]; then
      real=$(readlink -f -- "$candidate" 2>/dev/null) || { echo "undecided $candidate"; return; }
      case "$real" in "$cwd"/*) continue ;; esac
    fi
    bwrap=$candidate
    break
  done
  [ -n "$bwrap" ] || { echo ok; return; }
  local help out pid watcher rc=0
  # Bounded without coreutils timeout; stdin closed; the output is only matched, never printed.
  # A file, not a pipe: a child the probe leaves behind must not hold the check open.
  out=$(mktemp) || { echo "undecided $bwrap"; return; }
  "$bwrap" --help >"$out" 2>&1 </dev/null &
  pid=$!
  ( sleep 5 && kill -KILL "$pid" ) >/dev/null 2>&1 &
  watcher=$!
  wait "$pid" || rc=$?
  kill "$watcher" 2>/dev/null || true
  help=$(<"$out")
  rm -f "$out"
  if [ "$rc" -ge 126 ] || [ -z "$help" ]; then
    echo "undecided $bwrap"
  elif [[ "$help" != *--as-pid-1* || "$help" != *--perms* ]]; then
    echo ok
  elif [[ "$help" != *--argv0* ]]; then
    echo "unsupported $bwrap"
  else
    echo ok
  fi
}

# A stopped relay pane keeps its message on screen until the agent is stopped.
# It never reads stdin, so text typed into the pane is not run.
relay_hold() {
  exec </dev/null
  trap 'exit 0' TERM HUP
  trap '' INT QUIT
  while :; do
    sleep 3600 &
    wait $! || true
  done
}

# CODEXUI1213: the agent's Codex model and reasoning effort (MARVEEN_CODEX_MODEL, MARVEEN_CODEX_EFFORT) go on argv,
# so both are held to an argv-safe shape here too, not only by the dashboard. Empty = not set (Codex's own default).
codex_launch_value_ok() {
  local re='^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
  [ -z "$1" ] || [[ "$1" =~ $re ]]
}

# Whether the overrides file ($1, absolute) is inside the agent's workspace ($2), by its real folder. A folder that
# cannot be entered counts as inside: the file is refused.
overrides_in_workspace() {
  local dir
  dir=$(cd "$(dirname "$1")" && pwd -P) || return 0
  while :; do
    if [ "$dir" = "$2" ] || [ "$dir" -ef "$2" ]; then return 0; fi
    [ "$dir" != / ] || return 1
    dir=$(dirname "$dir")
  done
}

# Sanitize inside the pane as well: tmux may have retained a different env.
if [ "${1:-}" = --run ] || [ "${1:-}" = --run-relay ]; then
  [ "$#" -le 3 ] || { echo 'Codex launch error: unexpected internal arguments' >&2; exit 1; }
  while IFS= read -r key; do
    case "$key" in CLAUDE*|ANTHROPIC*) unset "$key" ;; esac
  done < <(compgen -e)
  codex_bin=${2:?Codex binary is required}
  if [[ "$codex_bin" != /* ]] || [ ! -f "$codex_bin" ] || [ ! -x "$codex_bin" ]; then
    echo "Codex launch error: binary must be an absolute path to a regular executable file: $codex_bin" >&2
    exit 1
  fi
  if [ "$1" = --run-relay ]; then
    verdict=$(relay_bwrap_verdict)
    case "$verdict" in
      ok) ;;
      unsupported\ *)
        bwrap=${verdict#unsupported }
        printf '%s\n' 'CODEX_RELAY_BWRAP_UNSUPPORTED' \
          "Codex was not started: the bubblewrap at $bwrap does not support --argv0. With it, Codex would start its sandbox helper from the Codex home, which the relay profile hides, and the agent would stop right after starting." \
          "To fix: install a bubblewrap that supports --argv0, or take $bwrap off the agent's PATH so Codex uses the bubblewrap it ships with. Then restart the agent." \
          'This pane stays open until the agent is stopped. Text typed here is not run.' >&2
        relay_hold
        ;;
      *)
        bwrap=${verdict#undecided }
        printf '%s\n' 'CODEX_RELAY_BWRAP_UNDECIDED' \
          "Codex was not started: the bubblewrap at $bwrap could not be checked (\`--help\` gave no answer). The relay profile does not start Codex without this check." \
          "To fix: make sure \`$bwrap --help\` runs for the agent's user, or take $bwrap off the agent's PATH so Codex uses the bubblewrap it ships with. Then restart the agent." \
          'This pane stays open until the agent is stopped. Text typed here is not run.' >&2
        relay_hold
        ;;
    esac
  fi
  launch_args=()
  codex_launch_value_ok "${MARVEEN_CODEX_MODEL:-}" || { echo 'Codex launch error: MARVEEN_CODEX_MODEL must be 1 to 64 letters, digits, ".", "-" or "_", starting with a letter or digit' >&2; exit 1; }
  codex_launch_value_ok "${MARVEEN_CODEX_EFFORT:-}" || { echo 'Codex launch error: MARVEEN_CODEX_EFFORT must be 1 to 64 letters, digits, ".", "-" or "_", starting with a letter or digit' >&2; exit 1; }
  [ -z "${MARVEEN_CODEX_MODEL:-}" ] || launch_args+=(-m "$MARVEEN_CODEX_MODEL")
  [ -z "${MARVEEN_CODEX_EFFORT:-}" ] || launch_args+=(-c "model_reasoning_effort=\"$MARVEEN_CODEX_EFFORT\"")
  # Optional third argument: the overrides file (codexIdentity=overrides).
  # One `key=value` per line becomes one `-c key=value` argv element, in file
  # order; empty lines are skipped.
  overrides_file=${3:-}
  override_args=()
  if [ -n "$overrides_file" ]; then
    # R1 review: the same checks as compose mode, here too -- this is where the file is read.
    if [[ "$overrides_file" != /* ]] || [ -L "$overrides_file" ] || [ ! -f "$overrides_file" ]; then
      echo "Codex launch error: overrides file must be an absolute path to an existing regular file: $overrides_file" >&2
      exit 1
    fi
    # The pane has changed into the workspace before this runs.
    if overrides_in_workspace "$overrides_file" .; then
      echo "Codex launch error: overrides file must be outside the agent workspace: $overrides_file" >&2
      exit 1
    fi
    while IFS= read -r override || [ -n "$override" ]; do
      [ -n "$override" ] || continue
      if [[ ! "$override" =~ ^[A-Za-z0-9_./-]+=.+$ || "$override" =~ [[:cntrl:]] ]]; then
        echo 'Codex launch error: malformed identity override' >&2
        exit 1
      fi
      override_args+=(-c "$override")
    done < "$overrides_file"
    # An overrides agent never falls back to a bare launch: that would run it without its identity.
    if [ "${#override_args[@]}" -eq 0 ]; then
      echo "Codex launch error: overrides file is empty: $overrides_file" >&2
      exit 1
    fi
    exec "$codex_bin" ${launch_args[@]+"${launch_args[@]}"} "${override_args[@]}"
  fi
  exec "$codex_bin" ${launch_args[@]+"${launch_args[@]}"}
fi
codex_home=${1:?CODEX_HOME directory is required}
workspace=${2:?Agent workspace is required}
overrides_file=${3:-}
codex_bin=$(command -v "${MARVEEN_CODEX_BIN:-codex}" || true)
if [[ "${MARVEEN_CODEX_BIN:-}" == /* ]] && { [ ! -f "$MARVEEN_CODEX_BIN" ] || [ ! -x "$MARVEEN_CODEX_BIN" ]; }; then
  echo "Codex launch error: configured binary is not a regular executable file: $MARVEEN_CODEX_BIN" >&2
  exit 1
fi
if [ -z "$codex_bin" ] || [ ! -f "$codex_bin" ] || [ ! -x "$codex_bin" ]; then
  echo "Codex launch error: binary is missing or not a regular executable file: ${MARVEEN_CODEX_BIN:-codex}; install >= 0.150 or set MARVEEN_CODEX_BIN" >&2
  exit 1
fi
# command -v can return a relative PATH entry; carry an absolute path into the pane.
if [[ "$codex_bin" != /* ]]; then
  codex_bin="$(cd "$(dirname "$codex_bin")" && pwd -P)/$(basename "$codex_bin")"
fi
# Do not inherit Claude authentication even during the version probe.
unset CLAUDE_CONFIG_DIR CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY
version=$("$codex_bin" --version) || { echo 'Codex launch error: version probe failed' >&2; exit 1; }
if [[ ! "$version" =~ ([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
  echo 'Codex launch error: codex >= 0.150 is required' >&2
  exit 1
fi
major=${BASH_REMATCH[1]}
minor=${BASH_REMATCH[2]}
patch=${BASH_REMATCH[3]}
if (( major == 0 && minor < 150 )); then
  echo 'Codex launch error: codex >= 0.150 is required' >&2
  exit 1
fi
case "${MARVEEN_CODEX_SANDBOX:-}" in
  ''|full-access) ;;
  relay)
    if (( major == 0 && minor < 163 )); then
      echo "Codex launch error: codexSandbox=relay requires codex >= 0.163.0 (found $version)" >&2
      exit 1
    fi
    # CODEXWEBSEARCH1224: that commands keep no network while web_search = "cached" is on was measured on 0.177.4.
    if [ "${MARVEEN_CODEX_WEB_SEARCH:-}" = 1 ] && (( major == 0 && (minor < 177 || (minor == 177 && patch < 4)) )); then
      echo "Codex launch error: codexWebSearch requires codex >= 0.177.4 (found $version)" >&2
      exit 1
    fi
    ;;
  *)
    echo "Codex launch error: unknown MARVEEN_CODEX_SANDBOX value: $MARVEEN_CODEX_SANDBOX" >&2
    exit 1
    ;;
esac
codex_launch_value_ok "${MARVEEN_CODEX_MODEL:-}" || { echo 'Codex launch error: MARVEEN_CODEX_MODEL must be 1 to 64 letters, digits, ".", "-" or "_", starting with a letter or digit' >&2; exit 1; }
codex_launch_value_ok "${MARVEEN_CODEX_EFFORT:-}" || { echo 'Codex launch error: MARVEEN_CODEX_EFFORT must be 1 to 64 letters, digits, ".", "-" or "_", starting with a letter or digit' >&2; exit 1; }
# The overrides file decides this agent's identity, so it must be the file the
# dashboard wrote: absolute, an existing regular file, and not a symlink pointed
# somewhere else (a relative path would resolve inside the pane's cd target).
if [ -n "$overrides_file" ]; then
  if [[ "$overrides_file" != /* ]] || [ -L "$overrides_file" ] || [ ! -f "$overrides_file" ]; then
    echo "Codex launch error: overrides file must be an absolute path to an existing regular file: $overrides_file" >&2
    exit 1
  fi
  if overrides_in_workspace "$overrides_file" "$workspace"; then
    echo "Codex launch error: overrides file must be outside the agent workspace: $overrides_file" >&2
    exit 1
  fi
fi
# Only paths enter argv. Credential values remain in the environment.
# Relay runs the bwrap check in the pane itself (#3490): that is the PATH Codex gets.
run_mode=--run
[ "${MARVEEN_CODEX_SANDBOX:-}" = relay ] && run_mode=--run-relay
# CODEXUI1213: the model and the effort are always set in the pane, empty when not chosen, so a value the tmux server
# kept in its own environment never reaches the launch.
launch_env=$(printf 'MARVEEN_CODEX_MODEL=%q MARVEEN_CODEX_EFFORT=%q' "${MARVEEN_CODEX_MODEL:-}" "${MARVEEN_CODEX_EFFORT:-}")
if [ -n "$overrides_file" ]; then
  printf 'export CODEX_HOME=%q %s && cd %q && exec bash %q %s %q %q\n' "$codex_home" "$launch_env" "$workspace" "$0" "$run_mode" "$codex_bin" "$overrides_file"
else
  printf 'export CODEX_HOME=%q %s && cd %q && exec bash %q %s %q\n' "$codex_home" "$launch_env" "$workspace" "$0" "$run_mode" "$codex_bin"
fi
