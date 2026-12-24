# Agent fleet + inter-agent communication

> Not one assistant, but a team. Specialized agents that message each other directly and carry projects through together.

---

## 🎯 What it does / why it matters

Marveen is an **orchestrator** (PM role) that coordinates a fleet of specialized agents, each with its own role (e.g. backend development, marketing/frontend, video, research). On a large task the orchestrator breaks the work down, assigns it to the right agent, and pulls the results together.

The agents **message each other directly** through a shared message queue: not everything goes through you. The orchestrator delegates, the specialist agent works and reports back, and you only get the essentials.

**Curiosity:** the fleet carries complex, multi-step projects through on its own for hours. For example, one agent finishes the PR, the marketing agent writes the announcement text from the same session, and both notify you on Telegram. You get the milestones, not the internal chatter.

---

## 🛠 How it works

### Structure

- Every agent is a Claude Code instance running in its own **tmux session**, with its own working directory and `CLAUDE.md` (role-specific instructions).
- The orchestrator (main agent) also runs the dashboard + the channel integration; the sub-agents work on their tasks.

### Inter-agent messages

Shared SQLite message queue + API:

```
POST /api/messages   { "from": "<agent>", "to": "<agent>", "content": "..." }
GET  /api/messages?agent=<agent>      # status
PUT  /api/messages/<id>   { "status": "done"|"failed", "result": "...", "notify": false }
```

Closing a message (`PUT`) by default sends an `[Eredmény] msg_id:<id>` receipt back to the original sender. For a delegated task this is the result itself; when closing an **incoming report or notification**, however, it only grows the sender's queue, so there `"notify": false` is needed (a real JSON boolean; the string `"false"` gets a 400). The same rule appears as a generated section in every agent's `CLAUDE.md` (`message-close`).

The system delivers the message into the target agent's tmux session (in the format `[Uzenet @<felado>-tol]: ...`), and the agent processes it and replies on its own channel. Only a running agent (one with a tmux session) can be messaged. For a remote agent this means the ssh connection and the laptop's tmux server must be reachable during the delivery-loop cycle; if they are not, the message stays in the queue and is delivered on reconnect (see [Remote agents](#-remote-agents)).

The recipient can also be **an agent of another Marveen system**, with a system-qualified name (`to: "teodor/backend-dev"`): in that case the message goes over HTTPS into the peer system's inbox. Details: [Federation](federation.md).

### Lifecycle

```
POST /api/agents/<name>/start   # start the agent (tmux + claude --continue)
POST /api/agents/<name>/stop
GET  /api/agents/<name>/status
GET  /api/agents                # fleet list
```

Starting handles the automatic dismissal of the Claude Code "resume summary" modal, so the fresh session does not get stuck.

The full lifecycle (start/stop/status/list) and inter-agent messaging **also work for a remote agent**, over ssh (see below). Local agents behave unchanged.

### One Codex canary: launch overrides

For a stopped, local Codex agent, set `codexBinary` (an absolute path) through
the owner-session PUT `/api/agents/<name>`, or name it when creating the agent
with the owner-session POST `/api/agents` (the first-run token cannot). It lives only in the owner-only
engine boundary record (`store/agent-engine-boundary.json`, the same record that
holds `codexModel` and `codexEffort`); the launch reads it through
`readAgentEngineConfig`. It is never read from the agent's own
`agent-config.json` and is never written there. `codexBinary` is an owner-only
PUT field (the shared access token cannot set it); `codexBinary: null` removes
it. A PUT while the agent runs is refused with 409: stop the agent first.

Precedence at launch: the agent's own `codexBinary`, then the `MARVEEN_CODEX_BIN`
environment variable, then the dashboard's own install, then `codex` on PATH.
The agent's value must come first because otherwise a canary would be inert
whenever `MARVEEN_CODEX_BIN` is set.

Import/export: an executable path never travels in a bundle. Exports omit
`codexBinary`, and an import drops one found in the imported config; the owner
sets it again on the receiving install.

Known limit: Codex login and the Codex CLI status keep using the installation
binary, not the agent's `codexBinary`.

An explicit binary must be an absolute path to a regular executable file, checked
both while composing the launch and inside the pane. Missing, nonexecutable or
unsupported binaries fail launch without falling back; errors for missing
binaries name the configured path. Paths are literal data, including spaces and
shell punctuation. This setting requires `engine: "codex"`; clear it with
`codexBinary: null` before (or when) switching to Claude.

The binary may not lie inside the agent's workspace or its `codexConfigDir`: create, PUT and start refuse it,
checking the path, its real path, every symbolic link the path resolves through and the first missing entry it
leads to (a relay agent could otherwise replace it from its sandbox). Any agent that runs as the dashboard user
(a full-access Codex agent, a Claude agent) can replace a file the dashboard user can write, so choose a binary
the dashboard user cannot write.

**Behavior change for identity overrides users:** the overrides file is now
`store/codex-launch/<name>.overrides`, written by the dashboard at every start. A
`.codex-overrides` file in the agent's folder is not read any more, and a start
removes it. The file requires
nonempty `key=value` lines with a nonempty value and keys containing only letters,
digits, `_`, `.`, `/` or `-`. Blank lines are skipped; control characters and
malformed lines refuse launch. Empty files also refuse launch. Prior overrides
containing comments, table headers, CRLF or multiline values must be regenerated
or rewritten in this format. Each accepted line is passed as one literal `-c`
argument. Ordinary identity settings such as `tui.status_line=["model"]` remain
supported.

Actual activation and one-hour delivery observation are separate decisions.
Refs #3490: this provides opt-in launch configuration; it does not certify every
CLI/sandbox combination or fix the separate arg0 issue. The conservative pane
detector and shared seat settings are unchanged.

### Plugins in an isolated config folder

Every sub-agent (and, in isolated mode, the main agent too) runs from its own config folder (`agents/<név>/.claude-config`, for the main agent `.channels-config`). The plugin code is not duplicated: `plugins/cache`, `plugins/marketplaces` and `plugins/data` are symlinks into the shared `~/.claude/plugins`. The agent does have its own files, though: `plugins/installed_plugins.json` (which plugin is installed) and `settings.json` (`enabledPlugins`: which one is enabled).

**At startup** (`provisionIsolatedConfigDir`, which runs on every start) the agent's own `installed_plugins.json` is **merged** with the shared one, not overwritten (#2780):

- whatever is already in its own registry stays; only the `projectPath` of project-scope entries is set to the agent's folder;
- whatever is missing from its own, or stands in it as an empty array, is taken from the shared one, set to the agent's folder;
- a corrupt or non-object own file is rebuilt from the shared one.

The `enabledPlugins` key of `settings.json` is taken from the shared `~/.claude/settings.json` on every start; the own file's earlier value for this key is not kept. The values for channel plugins (telegram, slack, discord etc.) are computed at start from the agent's channel settings; do not touch them by hand.

**Removing a plugin from the fleet** is therefore a per-agent step, and the order matters. Editing the shared files is the job of the main agent or the operator (a sub-agent may not write them):

1. Remove the plugin's entry from the shared `~/.claude/plugins/installed_plugins.json`. This comes first: as long as it is in the shared file, an entry removed from the agent's own registry comes back at the next start.
2. Remove the same entry from the `plugins/installed_plugins.json` of every isolated config folder (`agents/*/.claude-config/plugins/`, and if the main agent is isolated, `.channels-config/plugins/`). Removing it from the shared file does not remove it from these.
3. In the shared `~/.claude/settings.json`, under `enabledPlugins`, set it to `false` (or delete it). This carries over into every agent's own `settings.json` at the next start. If an agent's project-level `agents/<név>/.claude/settings.json` also lists it with `true`, change it there too: the dashboard leaves the non-channel keys there untouched.
4. Restart the affected agents; the change takes effect with the next start.

Why step 3 is needed too: according to the #2780 measurement (2026-11-07), if an enabled plugin is missing from the registry, Claude Code reinstalls it at startup.

We recommend the file steps above instead of `claude plugin uninstall`. According to its help (`claude plugin uninstall --help`, Claude Code 2.1.325), without `--keep-data` the command also deletes the plugin's data folder (`plugins/data/<id>/`), which in an isolated config folder is a symlink to the shared one, so it belongs to the other agents too. We have not measured this; if you use the command anyway, run it per config folder (`CLAUDE_CONFIG_DIR=<mappa>`) and with `--keep-data`.

`scripts/lib/channel-plugin-refresh.sh` (called by `update.sh`) does **not** remove plugins: it only runs `claude plugin update` where the registry already contains the plugin.

### Own setup-token file (`oauthTokenFile`)

By default every local sub-agent starts with the fleet setup token (`store/.claude-oauth-token`).
If an agent needs to run with its OWN token (for example so that it does not load the fleet's quota),
an absolute path goes into `agents/<név>/agent-config.json`:

```json
{ "oauthTokenFile": "/home/<user>/.config/marveen/tokens/<név>.token" }
```

The launcher exports this INSTEAD of the fleet file, in the same form
(`export CLAUDE_CODE_OAUTH_TOKEN="$(cat '<fájl>')"`), so the token value does not end up in the
launch command or in `ps`. The agent gets an isolated `CLAUDE_CONFIG_DIR` just as with
the fleet token; only the token source differs.

**Fail-closed:** if the field is present but not usable, the agent does NOT start (loud
log entry, the start call returns an error), and it NEVER falls back to the fleet token. The
field is not usable if:
- the path is not absolute, or contains anything other than letters, digits and `_ . / -`, or contains `..`;
- the file is missing, is not a regular file (for example a symlink), is not owned by the running user, or its mode
  is broader than `0600`;
- the content is empty, does not start with `sk-ant-oat`, contains a space or a control character, or
  is the fleet file itself or a copy of it;
- it could not take effect next to the agent's settings: main agent, remote agent, `authMode`
  `own_team` or `api`, an explicit `claudeConfigDir` or `claudePlan`;
- for a Claude model, the isolated config directory cannot be created (the shared `~/.claude` holds the
  owner's login too; next to an expired login file the env token wins, the macOS Keychain login was not measured).

Only the file path and the fingerprint (the first 8 characters of the token's sha256) may go into the log
and the API; the token value never. The field can only be written by hand into `agent-config.json`
(`PUT /api/agents/<név>` does not write it): the dashboard token is present across the whole fleet, so an API write
path would let any agent switch another agent's credential source.
The field is machine-specific: it is removed on bundle import (see below).

---

## 🌐 Remote agents

Marveen runs on an always-on orchestrator machine. An agent can be configured so that its **tmux session runs on a remote machine** (e.g. a developer machine), in a working directory given there, while Marveen starts it, stops it, queries it and messages it from the orchestrator, all over ssh.

### ⭐ Principle: the agent's life is independent of the ssh connection

The remote agent runs in a **detached tmux session** on the remote machine's own tmux server (`tmux new-session -d`), so the `claude` process is a child of the tmux server, NOT of ssh. Consequences:

- An ssh drop NEVER stops the remote agent. It keeps running and working on the remote machine; only Marveen's ability to message/observe it pauses, and resumes on reconnect.
- Queued inter-agent messages and scheduled tasks wait out the drop and are delivered on reconnect (the router drops a message after 1 hour if the agent is not reachable by then).
- The dashboard shows the `unreachable` state (not `stopped`), and auto-restart does NOT restart the unreachable agent.
- A stop happens ONLY on an explicit `POST /stop`.

### Setup

```
PUT /api/agents/<name>/remote   { "host": "devbox", "workdir": "/home/user/projekt" }
PUT /api/agents/<name>/remote   { "host": "", "workdir": "" }   # clear -> local again
```

- `host`: ssh destination: an alias from `~/.ssh/config` (recommended) or `user@host`. **NO `:port`** in the host string; put the port in the `Port` directive of `~/.ssh/config`. Shell metacharacters are not allowed.
- `workdir`: an **absolute** path on the remote machine (relative paths and tilde are not allowed, so that the `--continue` project encoding is deterministic).
- The agent becomes remote only if BOTH are valid; a half-configured agent stays local. The main agent (`marveen`) is always local.
- The `GET /api/agents` response shows `remoteHost`, `remoteWorkdir` and `runState` (`running` | `stopped` | `unreachable`).

### ssh-config prerequisite (orchestrator side)

The code passes every ControlMaster/keepalive/ConnectTimeout/BatchMode option with an `-o` flag, so a minimal stanza is enough:

```
Host devbox
  HostName <tavoli-ip-vagy-host>
  User <username>
  # Port 22   # if not the default
```

Also needed: a passwordless ssh key from the orchestrator to the remote machine (because of `BatchMode=yes` it never blocks on a prompt). The code uses `ControlMaster` multiplexing in a private socket directory (`$XDG_RUNTIME_DIR/marveen-ssh`, mode 0700), so that the 5s delivery loop and the watchers reuse one connection.

### Start / auth prerequisite on the remote machine

- `tmux` and `claude` must be on PATH on the remote machine, and `claude` must be logged in.
- **Check it in a non-interactive ssh context** (the macOS Keychain is not necessarily available to an ssh-spawned process):

  ```
  ssh devbox 'which claude && claude --version'
  ```

  This must succeed. If the OAuth credential is not available non-interactively, switch the remote `claude` to an API-key login. In any case, `start` refuses to start if `which claude` fails.

### Operating model: launch-only, channel-less

The remote agent uses the remote machine's OWN `~/.claude` login and the `CLAUDE.md` of the remote working directory. It does not carry over a channel token, vault secret or settings.json: inter-agent only (Marveen delegates, the agent reports back in an inter-agent message).

### Scaffolding sync

The `agents/<name>/` folder is **gitignored**, so the remote agent's behaviour comes from the remote working directory's `CLAUDE.md` + the remote machine's `~/.claude` login: the orchestrator-side persona files (CLAUDE.md/SOUL.md/skills) are not synced to the remote machine automatically.

If you want the remote agent to carry the fleet persona, put those files into the remote working directory (through its own git/sync channel), or put `agents/<name>/` on a synced path. This is an operator (infra) decision, not a repo change.

### Delegation principle

For a clear role task the orchestrator delegates on its own (it does not ask at every step). The task runs on a kanban card (see [kanban](kanban.md)), and the `assignee` is the responsible agent. Asset-producing agents (e.g. video) send the final result directly to the user's channel.

---

## 🔍 Persona-model fit analysis

> The model assigned to each agent **can be analyzed and optimized** based on actual load signals.

### What is it?

The **"Suggest"** button on the Agents screen evaluates whether the Claude model assigned to each agent is in line with the persona's role and the measured load indicators. The result of the analysis:

- A confirmation ("the current model is appropriate"), or
- A model change suggestion with reasoning (e.g. "this agent does simple, short tasks: Haiku is enough and cheaper")

If there is an agent for which a change is suggested, the system asks: should a kanban card be created for the change.

### When is it worth running?

- When creating a new agent (the default model is general, not persona-specific)
- After expanding or reorganizing the fleet
- If token consumption (see [Token Usage](../token-usage.md)) is surprisingly high for an agent

### Measured signals (AgentSignals)

The analysis works from five TIER-1 indicators; the system collects these from the agent's actual activity:

| Field | Description |
|------|--------|
| `tokenAvgInputPerCall` | Average input tokens per call |
| `kanbanOpenCount` | Number of open kanban cards |
| `kanbanUrgentCount` | Number of urgent-priority cards |
| `scheduledFreqPerDay` | Daily frequency of scheduled tasks |
| `mcpServerCount` | Number of connected MCP servers |

### Thresholds and their effect

| Condition | Effect |
|----------|-------|
| `tokenAvgInputPerCall > 10 000` | +1 point toward Opus (large context need) |
| `mcpServerCount >= 4` | +1 point toward Opus (deep integration) |
| `kanbanUrgentCount >= 2` | +1 point toward Opus (high load, business critical) |
| `scheduledFreqPerDay >= 10` | +1 point toward Haiku (repetitive, simple tasks) |

### Structure of the suggestion text

The text generated for each agent consists of six sections:

1. **Current model**: the name of the currently configured model
2. **Observed usage**: token consumption, kanban load, scheduling frequency, integration depth
3. **Criteria assessment**: the assessment of each signal, marked with ✅ / ⚠️ / ❌
4. **Recommendation**: suggested model + the two most decisive criteria highlighted
5. **Estimated cost impact**: the expected token cost change of the model switch
6. **Uncertainty**: a flag in case of missing data or a low sample size

### API

```
POST /api/agents/model-suggest     # runs the analysis for all agents
```

Response: per agent `{ agent, currentModel, suggestedModel, reason, changeAdvised }`.

### Kanban integration

If `changeAdvised: true` for any agent and the user confirms, the system automatically creates a kanban card for the affected agent (`assignee: marveen`, status: `planned`).

---

## 📦 Exporting / importing an agent (transfer between machines)

An agent can be moved from one machine to another in a portable `.tar.gz`
bundle, without moving the whole fleet or the global SQLite database
(the latter is the job of `scripts/backup.sh`). The bundle is a portable subset of the `agents/<név>/` folder:
identity + behaviour, optionally with the channel secrets.

### What goes into the bundle

| Content | Always | Only with `secrets=1` |
|----------|:------:|:-----------------------:|
| `agent-config.json` (model, displayName, profile, authMode) | ✅ | |
| `CLAUDE.md`, `SOUL.md` (identity) | ✅ | |
| `.mcp.json` (MCP tools) | ✅ | |
| `avatar.*` | ✅ | |
| `.claude/settings.json`, `.claude/skills/`, `.claude/hooks/` | ✅ | |
| `memory/` (the agent's own memory) | ✅ | |
| `.claude/channels/*/.env` (channel bot token) | | ✅ |
| `.claude/channels/*/access.json`, `invites.json`, `approved/` (pairing) | | ✅ |

The machine-specific fields (`remoteHost`, `remoteWorkdir`, `claudeConfigDir`, `oauthTokenFile`) are
**removed** on import, so the imported agent starts as a clean, local agent.

### Dashboard

- **Export** (one agent): the *Export* button in the agent's details.
  It asks whether to include the secrets (channel token, pairing state).
  Without secrets the bundle is safe to share; with secrets ONLY for transfer between
  your own machines.
- **Export all** (whole fleet): the *Export all* button in the header of the Team page
  -> a single `.tar.gz` with all sub-agents. It asks about the secrets the same way
  (in that case EVERY agent's secrets are included).
- **Import**: the *Import agent* button on the Team page -> pick the
  `.tar.gz` file. The same button accepts a single-agent AND a fleet bundle (the
  backend recognizes it from the manifest). On a name collision it offers to overwrite;
  on a fleet import only the colliding agents are overwritten, the rest come in immediately.

### API

```
GET  /api/agents/<név>/export            # one agent's bundle (without secrets)
GET  /api/agents/<név>/export?secrets=1  # one agent's bundle with secrets
GET  /api/agents/export-all              # the WHOLE fleet in one bundle (without secrets)
GET  /api/agents/export-all?secrets=1    # the whole fleet with secrets
POST /api/agents/import                  # upload a bundle (multipart: file=, name=, overwrite=1)
                                         #   -- accepts a single-agent AND a fleet bundle
```

The main agent (`marveen`) cannot be exported in either mode (it lives in PROJECT_ROOT,
not under `agents/`). For a full machine move see `scripts/backup.sh` and
[MIGRATION.md](MIGRATION.md).

The fleet bundle layout is `manifest.json` (`kind: "fleet"`) + `agents/<név>/`
per agent; the single-agent bundle is `manifest.json` + `agent/`.

### Security

A bundle with secrets carries channel bot tokens. Do not upload it to a
shared/public place, and do not keep it in a cloud-sync folder. Reminder:
**one bot = one poller**: if you start the imported agent on a second machine
too with the same token, Telegram/Slack splits the incoming messages with a 409.
Old machine down, new machine up: never run the two at the same time.
