# shellcheck shell=bash
# The processes the reap passes of scripts/channels.sh must never signal.
# Sourced by scripts/channels.sh.
#
# Both passes pick their candidates from the process ENVIRONMENT: the first
# looks for <PROVIDER>_STATE_DIR=<main channel dir>, the second for a
# CLAUDE_PLUGIN_ROOT that names the provider. A child inherits its parent's
# environment, so the selection is not limited to pollers. Whatever started
# channels.sh from a shell that had the variable exported is selected too, and
# that includes this script and its own parents.
#
# One of those parents is the detached update finalizer. It runs start.sh and
# writes the update verdict only AFTER start.sh returns, so the reap killed it
# in the middle of the restart: the update had succeeded, and the dashboard
# kept a stale verdict, or a false "failed" one left by an earlier attempt
# (measured 2026-09-30; the history is in #1740).
#
# Sparing this process and its ancestors cannot spare a real orphan: a
# left-over poller belongs to a previous tmux server, so it is never an
# ancestor of the run that reaps it.

# The pids that must not be signalled, one per line: $1 (default: this shell)
# and every ancestor of it, pid 1 excluded. `$$` is the script's own pid even
# inside a $( ) or a pipeline, which is what makes the default usable there.
# The walk is bounded, so a ps that answers nonsense cannot loop it.
channel_reap_protected_pids() {
  local pid="${1:-$$}" depth=0
  while [ "$depth" -lt 64 ]; do
    case "$pid" in '' | *[!0-9]*) break ;; esac
    [ "$pid" -gt 1 ] || break
    printf '%s\n' "$pid"
    pid="$(/bin/ps -o ppid= -p "$pid" 2>/dev/null | tr -d '[:space:]')"
    depth=$((depth + 1))
  done
}

# stdin: candidate pids, separated by any whitespace. stdout: the candidates
# that are not protected, on one line. $1 is passed on to
# channel_reap_protected_pids. A pid is compared as a whole word (12 does not
# protect 123).
channel_reap_drop_protected() {
  local protected
  protected="$(channel_reap_protected_pids "${1:-$$}" | tr '\n' ' ')"
  tr -s '[:space:]' '\n' | awk -v skip=" $protected" 'NF && index(skip, " " $1 " ") == 0 { printf "%s ", $1 }'
}
