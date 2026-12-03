---
name: idle-agent-round
description: Every 5 minutes, but a model turn only when something changed - give the next piece of work to a sub-agent that has run out of it
---

# Idle-agent round

Optional and disabled by default: switch it on in the dashboard's schedules view.

## What reaches you

The preCheck (`{{PROJECT_ROOT}}/scripts/prechecks/idle-agent-precheck.sh`) has already measured, at no model cost.
You only get this turn when at least one sub-agent is idle (no `assistant` entry in its newest transcript for
25+ minutes) or could not be measured, the last round is at least 10 minutes old, and the situation (idle set,
open cards of the idle agents) differs from the last round you got, or that round is over 2 hours old.

The `[Pre-check]` block lists the agents with their idle minutes. Do not measure again. A "not measurable" line
does NOT mean nobody is idle: look at those agents by hand.

## What to do

For each idle agent, decide whether it gets new work, and if it does, send it one concrete task in an
inter-agent message (on its own card, with a deadline and where the result goes).

**Hand-out policy (rewrite this for your fleet):**
1. The agent's own next open card that is not blocked on someone else.
2. Otherwise nothing: an agent may stay idle. Do not invent work, and do not write to the owner unless a decision is theirs.

## Parking an agent

An agent that waits on outside input (a reply, a login, a review) should not count as idle. Park it until a time,
in epoch seconds:

```bash
python3 - <<'PY'
import json, os, time
p = '{{PROJECT_ROOT}}/store/precheck/idle-agent-round.parked.json'
os.makedirs(os.path.dirname(p), exist_ok=True)
try: d = json.load(open(p))
except Exception: d = {}
d['AGENT_NAME'] = int(time.time()) + 4 * 3600
json.dump(d, open(p, 'w'))
PY
```

An entry whose time has passed is ignored; the agent counts again.

## Settings

`{{PROJECT_ROOT}}/store/precheck/idle-agent-round.config.json`, every key optional:
`{"idleMinutes": 25, "cooldownMinutes": 10, "fingerprintWindowMinutes": 120}`.
