#!/usr/bin/env bash
# #2834: preCheck wrapper for idle-agent-round (runPreCheck runs `bash <this
# file>`). The logic and its fail-open contract live in the Python file next to
# it. If that cannot even start, the round runs and is told so: the exit status
# is forced to 0 and the line below is printed, never SKIP on a first failure.
here=${0%/*}
python3 "$here/idle_agent_precheck.py" 2>/dev/null && exit 0
# Like the Python's own failure path: the line once, then again only after
# fingerprintWindowMinutes (config, default 120). The marker holds the epoch of
# the last forwarded line; the Python removes it on its next good run.
dir=${IAP_ROOT:-$here/../..}/store/precheck
marker=$dir/idle-agent-round.wrapper-failure
now=${IAP_NOW:-$(date +%s)}
now=${now%.*}
win=
{ [[ $(<"$dir/idle-agent-round.config.json") =~ \"fingerprintWindowMinutes\"[[:space:]]*:[[:space:]]*([0-9]+) ]] && win=${BASH_REMATCH[1]}; } 2>/dev/null
[[ $win =~ ^[1-9][0-9]*$ ]] || win=120
{ last=$(<"$marker"); } 2>/dev/null
if [[ $last =~ ^[0-9]+$ ]] && (( now - last >= 0 && now - last < win * 60 )); then
  echo SKIP
  exit 0
fi
{ mkdir -p "$dir" && echo "$now" > "$marker.$$" && mv -f "$marker.$$" "$marker"; } 2>/dev/null
echo 'Idle-agent precheck: not measurable (the check did not run). This does not mean nobody is idle: check the agents by hand.'
exit 0
