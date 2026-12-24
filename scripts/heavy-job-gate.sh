#!/usr/bin/env bash
# Admission gate for heavy jobs: one at a time, memory floor, cgroup cap.
# Thin wrapper; the logic and the full usage text live in heavy-job-gate.py,
# the guide in docs/heavy-job-gate.md.
#   heavy-job-gate.sh [--min-mb N] [--max-mem 2G] [--swap-max 256M] [--wait-sec S] [--label TEXT] [--allow-uncapped] [--max-sec N] [--agent NAME] [--local-ok TEXT] [--notify-done] -- <command...>
# Gate exit codes: 64 usage, 73 lock busy / older jobs still queued, 74 lock file
# or FIFO queue unusable, 75 memory floor not met or unreadable, 76 job stopped
# after --max-sec, 77 no verified capped scope, 128+signo if signalled while
# queued or waiting for memory;
# otherwise the command's own code.
#
# --notify-done (handled here, not by the gate): when the job ends (any exit code, also a queue refusal), send ONE
# inter-agent message from --agent NAME (or HEAVY_JOB_AGENT) to itself with the label, the exit code and the seconds.
# A job started detached, `(nohup heavy-job-gate.sh ... &)`, wakes no session when it ends: the harness wakes a
# session only for a run_in_background task. A run_in_background call does not need the flag.
# shortcut: with the flag the gate runs as a background child of this script, so the job's stdin is /dev/null;
# fine for a detached job, upgrade to a fd-0 dup if a flagged job ever has to read stdin.
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

args=(); notify=0; agent="${HEAVY_JOB_AGENT:-}"; label=""; prev=""; past=0
for a in "$@"; do
  if [ "$past" = 0 ]; then
    case "$a" in
      --) past=1 ;;
      --notify-done) notify=1; continue ;;
    esac
    case "$prev" in --agent) agent="$a" ;; --label) label="$a" ;; esac
    prev="$a"
  fi
  args+=("$a")
done

[ "$notify" = 1 ] || exec python3 "$here/heavy-job-gate.py" "$@"

if [ -z "$agent" ]; then
  echo "heavy-job-gate: --notify-done needs --agent NAME (or HEAVY_JOB_AGENT); no message will be sent" >&2
  exec python3 "$here/heavy-job-gate.py" "${args[@]}"
fi

python3 "$here/heavy-job-gate.py" "${args[@]}" & child=$!
trap 'kill -TERM "$child" 2>/dev/null' TERM INT
wait "$child"; rc=$?
while kill -0 "$child" 2>/dev/null; do wait "$child"; rc=$?; done   # a trapped signal ends wait early: keep waiting for the real exit code
"$here/agent-msg.sh" "$agent" "$agent" "[heavy-job-gate done] label=${label:-?} exit=$rc dur=${SECONDS}s (the output is in the job's own log file)" >&2 \
  || echo "heavy-job-gate: the done-message to $agent failed (job exit $rc)" >&2
exit "$rc"
