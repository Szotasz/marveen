#!/usr/bin/env bash
# #2834: preCheck wrapper for idle-agent-round (runPreCheck runs `bash <this
# file>`). The logic and its fail-open contract live in the Python file next to
# it. If that cannot even start, the round runs and is told so: the exit status
# is forced to 0 and the line below is printed, never SKIP.
python3 "$(dirname "$0")/idle_agent_precheck.py" 2>/dev/null \
  || echo 'Idle-agent precheck: not measurable (the check did not run). This does not mean nobody is idle: check the agents by hand.'
exit 0
