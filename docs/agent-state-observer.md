# agent-state-observer

An **observe-only** Claude Code mod that writes one agent's live state to a
JSON file. It is **off by default** and enabled per agent.

## What it does

On session, turn and tool events it writes `<install>/store/mod-state/<agent>.json`:

| Field | Meaning |
|---|---|
| `state` | `starting`, `idle`, `working`, `awaiting_approval` or `ended` |
| `since` / `updated_at` / `alive_at` | epoch ms; `alive_at` is refreshed every minute while the session lives |
| `history` | the last 200 state transitions (`ts`, `from`, `to`, `tool`, `reason`) |
| `usage` | the session's rate-limit readings (`rateLimits`: `kind`, `percentUsed`, `resetsAt`), context % and cost |
| `usage_history` | the last 200 changed usage readings |
| `first_usage_probe` | whether the first completed turn produced any rate-limit reading |

Notes on the readings:

- `rateLimits` come from the **session's own last API response**. An idle
  agent's values age while other agents use the same account.
- A `five_hour` entry disappears when its window resets and returns with the
  next API response: a missing `five_hour` means "no open window".

## What it never does

Every hook passes its event on and returns the engine's result unchanged: it
never denies, rewrites or delays a tool call or a turn, and it draws nothing.
A failed write is swallowed. **Nothing in the product reads the state file
yet**; alerting on it is a later, separately measured step.

## Turning it on and off

On, for one agent: add `"stateObserver": true` to `agents/<name>/agent-config.json`
and restart that agent. The launcher then exports, into that agent's launch
command only:

```
CLAUDE_CODE_PLUGIN_DIRS=<install>/plugins/agent-state-observer
MARVEEN_AGENT_ID=<name>
MARVEEN_STATE_OBSERVER_DIR=<install>/store/mod-state
```

The mod takes its name and output folder from these two variables and writes
nothing without them.

Off: remove the key (or set it to `false`) and restart the agent.

Pause without a restart:

- `touch <install>/store/mod-state/DISABLE` stops every agent's writes.
- `touch <install>/store/mod-state/DISABLE-<name>` stops one agent's writes.

Delete the file to resume.

## The main agent

The main agent's session is started by `scripts/channels.sh`, so the per-agent `stateObserver` field never
reaches it. The dashboard's 7-day / 5-hour quota number comes from these state files, and the main agent is the
one that spends the quota: without its file the number can lag well behind the real value (measured
2026-12-12: 38% shown, 45-46% real, the only file was an idle sub-agent's).

Opt-in, default OFF: add `MAIN_AGENT_STATE_OBSERVER=1` to the install's `.env` (only the literal `1`) and restart
the channels session. `scripts/channels.sh` then runs `scripts/main-agent-state-observer.mjs`, which applies
`decideMainAgentStateObserver` (the same 2.1.287 floor) and prints the same three-variable `export` prefix a
sub-agent gets, with the main agent id (`MAIN_AGENT_ID`, default `marveen`) as `MARVEEN_AGENT_ID`. The prefix goes
into both main launch commands in `channels.sh` (the normal one and the `/tmp` EPERM fallback). Flag off, CLI
below the floor or not measurable, missing `node` or `dist/`, or any helper failure: the prefix is empty and the
session starts exactly as before, with at most a line in `store/channels-failures.log`.

Not covered: the respawn commands of `scripts/channel-watchdog.sh` and `scripts/stuck-modal-guard.sh`, and the
dashboard's own respawn, build their launch command themselves and do not carry the prefix. A main session that
one of them relaunched runs without the observer until the next `channels.sh` start.

## When it does not load

The launcher logs `agent-state-observer launch decision` with the reason, and
the agent starts exactly as before, with no error and no alert, when:

- Claude Code is older than **2.1.287** (mods), or its version cannot be measured;
- the agent is the main agent and its own opt-in is off (it is started by the channels service, not by this
  launcher: see **The main agent** below);
- the agent is remote, or runs as another OS user (the mod and state folders
  are local paths of the installing user).
