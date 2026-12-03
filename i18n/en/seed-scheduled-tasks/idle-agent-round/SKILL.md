---
name: idle-agent-round
description: Every 5 minutes, but a model turn only when something changed - give the next piece of work to a sub-agent that has run out of it
---

# Idle-agent round

Optional and disabled by default: switch it on in the dashboard's schedules view.

## What reaches you

The preCheck (`{{INSTALL_DIR}}/scripts/prechecks/idle-agent-precheck.sh`) has already measured, at no model cost.
You only get this turn when at least one sub-agent is idle (no `assistant` entry in its newest transcript for
25+ minutes) or could not be measured, the last round is at least 10 minutes old, and the situation (idle set,
open cards of the idle agents) differs from the last round you got, or that round is over 2 hours old.
An agent whose pane shows a turn at work or a running background sub-agent is already left out.

The `[Pre-check]` block lists the agents with their idle minutes. Do not re-measure the idle time, but look at the
agent's pane before you hand out work: a background shell or a Monitor is not in the measurement, and an agent
waiting on one looks idle. A "not measurable" line does NOT mean nobody is idle: look at those agents by hand.
The same measurement failure reaches you once per 2 hours; when measuring works again you get one
"measurable again" line.

## What to do

For each idle agent, decide whether it gets new work, and if it does, send it one concrete task in an
inter-agent message (on its own card, with a deadline and where the result goes).

**Hand-out policy (rewrite this for your fleet):**
1. The agent's own next open card that is not blocked on someone else.
2. Otherwise nothing: an agent may stay idle. Do not invent work, and do not write to the owner unless a decision is theirs.

## Parking an agent

An agent that waits on outside input (a reply, a login, a review) should not count as idle. Park it for a number
of minutes (`--minutes 0` unparks it):

```bash
python3 {{INSTALL_DIR}}/scripts/prechecks/idle_agent_precheck.py --park AGENT_NAME --minutes 240
```

It writes `{{INSTALL_DIR}}/store/precheck/idle-agent-round.parked.json` in one step (a temporary file, then a
rename), so the check never reads a half-written list. An entry whose time has passed is ignored; the agent
counts again.

## Settings

`{{INSTALL_DIR}}/store/precheck/idle-agent-round.config.json`, every key optional:
`{"idleMinutes": 25, "cooldownMinutes": 10, "fingerprintWindowMinutes": 120}`.
