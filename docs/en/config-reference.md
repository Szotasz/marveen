# Configuration Reference

> Which file does what, where it lives, what it contains. All configuration files in one place.

---

## store/ -- Runtime State

These files are managed by the dashboard and change at runtime. They are not checked into git (`.gitignore`).

| File | Editable | Description |
|------|----------|-------------|
| `store/.dashboard-token` | no | Dashboard Bearer token -- required for all `/api/*` calls |
| `store/federation.json` | dashboard UI (Federation page) | Federation config: enabled, systemId, peers[] with per-peer inbound/outbound tokens (0600) -- see docs/en/federation.md |
| `store/autonomy-config.json` | dashboard UI | Heartbeat autonomy levels by category (1=notify, 2=propose, 3=autonomous) |
| `store/dashboard-settings.json` | dashboard UI | GitHub repo integration, update settings |
| `store/agents-desired.json` | dashboard UI | Which sub-agents to keep alive (auto-restart list) |
| `store/auto-restart.json` | dashboard UI | Per-agent auto-restart config (enabled, mode, dailyTime) |
| `store/vault.json` | dashboard UI | Encrypted secrets (AES-256-GCM) |
| `store/.vault-key` | no | Vault decryption key (migrated to OS keychain when available) |
| `store/schedule-last-run.json` | automatic | Last-run timestamps for scheduled tasks (crash-safe skip guard) |
| `store/kanban-audit-state.json` | automatic | Last kanban audit timestamp |
| `store/claudeclaw.db` | not directly | SQLite database -- memory, kanban, messages, token log, etc. |
| `store/config-overrides.json` | dashboard UI | Settings-page overrides (plain values only, never contains secrets) |
| `store/update.pid` | automatic | Update process PID file (concurrency lock) |
| `store/telegram-topics.json` | `/topic new <name>` (Telegram) | The named topics of the main chat: `{ "chatId", "topics": { "<name>": <message_thread_id> } }` (0600); written only while `TELEGRAM_TOPICS_ENABLED` is on |
| `store/extra-hooks.json` | by hand; the main agent only with `EXTRA_HOOKS_MAIN_AGENT_WRITE=on` (optional) | Install-local extra hooks for every sub-agent's generated `settings.json`, after the built-in gates -- see below |
| `store/.extra-hooks-digest.json` | automatic (the dashboard) | The extras' digest last announced to the owner (0600): the sync compares `store/extra-hooks.json` and the files of `local-hooks/` against it and sends a security notice on a difference. No agent may write it (db-write-gate) |

### Dashboard language

A `HU / EN` button appears in the bottom-left corner of the sidebar. Clicking it switches the entire interface immediately -- navigation labels, buttons, messages, and the Documentation page all re-render in the newly selected language. The choice persists within the browser session.

To make a particular language the default for every new visit, set `DASHBOARD_LANG` to `hu` or `en` on the Settings page (System module). The sidebar button overrides the server default; if no client-side choice has been stored, `DASHBOARD_LANG` takes effect.

The Documentation page follows the global language setting -- there is no separate docs language selector.

---

### Settings page

The "Settings" entry in the dashboard's left-hand navigation opens the configuration UI, where env-backed parameters can be viewed and changed directly in the browser -- no `.env` editing or server access required.

**How to change a value**

Settings are grouped by module (Kanban, System, Heartbeat). Each row shows:
- the key name and its description,
- the current value in an editable input (number fields show the valid range; colour fields show a colour picker with a preview swatch; enum-style keys show a dropdown).

Editing an input marks the row as dirty. A sticky save bar appears at the bottom of the page showing the number of pending changes, with two buttons:
- **Save** -- saves all dirty rows at once. Rows that fail validation are flagged with an error; the rest are saved.
- **Reset** -- restores all inputs to their last-loaded values; the save bar disappears.

**What does a validation error mean?**

If you enter an invalid value (e.g. 150 where the maximum is 100, or a colour that isn't in `#rrggbb` format), an error message appears directly below the row after you press Save. The other rows are saved; only the failing row stays dirty. Fix the value and press Save again.

**Unsaved-change guard**

If you try to leave the Settings page (by clicking another menu entry or closing the browser tab) while there are unsaved changes, the browser shows a confirmation dialog. Dismissing it keeps you on the page with the dirty values intact.

**When is a restart required?**

Some rows carry a "Requires restart" badge -- changes to those settings (e.g. `DASHBOARD_PUBLIC_URL`, `OLLAMA_URL`, `HEARTBEAT_AGENT_ENABLED`) only take effect after the next server restart. Kanban and heartbeat window settings (e.g. `KANBAN_WIP_*`, `KANBAN_AGING_*`, `HEARTBEAT_START_HOUR`) apply immediately, no restart needed.

**What can you configure?**

Settings are organised into three modules:

*Kanban* -- how the kanban board behaves:
- WIP limits and badge colours: how many cards per column before the badge turns yellow or red (available since v1)
- Card aging: after how many hours a stale-card indicator appears in yellow, orange, or red -- if your team works in longer cycles, raise the default 24h/72h/168h thresholds accordingly
- Archiving: how many days after a card is closed before it moves to the archive automatically (default: 30 days)
- Swimlane default: which grouping the kanban board opens in ("none", "by assignee", "by priority")

*System* -- infrastructure parameters:
- The publicly accessible URL of the dashboard (used by webhooks and external links; restart required)
- The Ollama embedding server URL (used for memory search; restart required)
- Default UI language (`DASHBOARD_LANG`): `hu` or `en` -- the sidebar button overrides this per-session, but when no client-side choice is stored this value applies on every new visit (no restart needed)

*Heartbeat* -- the background summary agent:
- On/off toggle: "1" = active, "0" = stopped (restart required)
- Active window: which hours of the day the agent is allowed to run (e.g. 9-23 = daytime only)

---

### Settings System

The dashboard Settings page manages a three-layer configuration system.

**Resolution order (first match wins):**
1. `store/config-overrides.json` -- overrides saved by the dashboard
2. `.env` -- project-level values (read fresh on every request, not frozen at boot)
3. Registry default (`src/config-registry.ts`)

**`store/config-overrides.json` structure:**

```json
{
  "KANBAN_WIP_PLANNED": 10,
  "KANBAN_WIP_WARN_PCT": 80,
  "KANBAN_WIP_OK_COLOR": "#6b7280"
}
```

Only overridden keys appear in the file; the rest fall through to the registry default. Writes are atomic (tmp file + rename), so partial writes are impossible.

**Settings registry (`src/config-registry.ts`):**

Every dashboard-editable setting is a registry entry with the following fields:

| Field | Type | Description |
|-------|------|-------------|
| `key` | string | ENV-compatible key (e.g. `KANBAN_WIP_PLANNED`) |
| `type` | `int` / `color` / `string` / `boolean` | Value type (drives validation + UI widget). `boolean` renders as an on/off checkbox with a canonical `"1"`/`"0"` value |
| `default` | any | Fallback when no override and no `.env` entry |
| `description` | string | Human-readable description shown in the UI |
| `module` | string | Grouping label on the Settings page (e.g. `kanban`) |
| `secret` | boolean | If `true`: the API never returns the value; POST is rejected |
| `requiresRestart` | boolean | If `true`: a badge warns the user that the value takes effect after restart |
| `min` / `max` | number? | Bounds for `int` type |
| `valueSet` | string[]? | If set: only these values are accepted (select widget in UI) |

**Registry -- Kanban module:**

| Key | Type | Default | Constraint | Restart |
|-----|------|---------|------------|---------|
| `KANBAN_WIP_PLANNED` | int | 0 (unlimited) | max 100 | no |
| `KANBAN_WIP_IN_PROGRESS` | int | 0 | max 100 | no |
| `KANBAN_WIP_WAITING` | int | 0 | max 100 | no |
| `KANBAN_WIP_DONE` | int | 0 | max 100 | no |
| `KANBAN_WIP_WARN_PCT` | int | 80 | min 1, max 100 | no |
| `KANBAN_WIP_OK_COLOR` | color | `#6b7280` | #rrggbb | no |
| `KANBAN_WIP_WARN_COLOR` | color | `#c9a000` | #rrggbb | no |
| `KANBAN_WIP_FULL_COLOR` | color | `#d46b00` | #rrggbb | no |
| `KANBAN_WIP_OVER_COLOR` | color | `#c53030` | #rrggbb | no |
| `KANBAN_ARCHIVE_DONE_DAYS` | int | 30 | min 1, max 365 | no |
| `KANBAN_DISPATCH_SKIP_AGENTS` | string | (empty) | agent names, comma-separated, for example `pm,reviewer` (an agent listed here is not woken when a card is moved to `in_progress`, see `kanban.md`) | no |
| `KANBAN_CLAIM_LOCK` | boolean | `0` | `0` or `1` (card claim lock, see `kanban.md`) | no |
| `KANBAN_AGING_WARN_H` | int | 24 | min 1, max 8760 | no |
| `KANBAN_AGING_CAUTION_H` | int | 72 | min 1, max 8760 | no |
| `KANBAN_AGING_CRITICAL_H` | int | 168 | min 1, max 8760 | no |
| `KANBAN_AGING_WARN_COLOR` | color | `#c9a000` | #rrggbb | no |
| `KANBAN_AGING_CAUTION_COLOR` | color | `#d46b00` | #rrggbb | no |
| `KANBAN_AGING_CRITICAL_COLOR` | color | `#c53030` | #rrggbb | no |
| `KANBAN_SWIMLANE_DEFAULT_GROUP` | string | `none` | `none`, `assignee`, `priority` | no |
| `KANBAN_SWIMLANE_SEPARATOR_COLOR` | color | `#374151` | #rrggbb | no |

**Registry -- System module:**

| Key | Type | Default | Description | Restart |
|-----|------|---------|-------------|---------|
| `DASHBOARD_PUBLIC_URL` | string | (empty) | Publicly accessible URL of the dashboard | yes |
| `OLLAMA_URL` | string | `http://localhost:11434` | Ollama API base URL | yes |
| `MEMORY_IMPORT_CATEGORIZE_MODEL` | string | (empty) | Ollama model that tiers memories on import (override); empty = auto-detect an installed `gemma4`, else all warm | yes |
| `MEMORY_CONTENT_FILTER_STRICT_COMMANDS` | boolean | `0` (off) | Strict command-syntax group of the memory content filter (curl http(s), bash -c, eval(, exec(, import subprocess, rm -rf) on memory POST/PUT/PATCH; cost: prose that only quotes a command form is a 400 too | yes |
| `CLI_INVENTORY_DIRS` | string | (empty) | Comma-separated absolute or `~/` folders whose subfolders the CLI inventory (Connections > CLI page, `GET /api/cli-inventory`) reads as tools (one `manifest.json` per subfolder), at most 16, no spaces, no `..`, e.g. `~/printing-press/library`. Empty (the default) means the inventory is off and nothing runs. The inventory starts the `*-pp-cli` files it finds there with the dashboard user's rights (`agent-context` or `--help`, with a timeout and a scrubbed environment): configure only folders you trust. The owner's dashboard session starts a run (with `INTERNAL_APPROVALS=log` the main agent's own session too); any other caller gets the saved inventory. Only the owner may set it (dashboard login), not the shared agent token, and a .env line does not count, because whoever changes it chooses what the dashboard runs. See [cli-inventory](cli-inventory.md) | no |
| `OSS_INVENTORY_NOTES_DIRS` | string | `research` | Comma-separated folder names inside each agent folder whose `*.md` research notes the adopted open-source inventory (Connectors page, `GET /api/opensource-inventory`) reads for star counts and measured before/after effects, e.g. `research,kutatas`; plain names only (no `/`, no `..`) | no |
| `OSS_INVENTORY_OWN_OWNERS` | string | (empty) | Comma-separated repository owner names for the adopted open-source inventory, e.g. your own GitHub account(s). Clones the scan reaches that have a readable http(s) or ssh origin are listed unless their origin owner name is in OSS_INVENTORY_OWN_OWNERS. The scan does not look inside another clone, node_modules, caches, virtual environments, unpacked vendor packages or symlinked folders. The owner name is the first path segment of the clone's own origin URL, matched on any host (the host is not compared); a matched clone, a fork of third-party code kept under such an owner included, is counted (`summary.unlisted_clones`), not listed. Ownership is not inferred from the installation's remotes. Clones without a readable http(s) or ssh origin are counted, not listed | no |

**Registry -- Audit module (excerpt):**

| Key | Type | Default | Description | Restart |
|-----|------|---------|-------------|---------|
| `AGENT_TOKENS` | boolean | `0` (off) | Own dashboard token for every sub-agent (`agents/<name>/.dashboard-token`) with a server-side scope and identity binding; see `docs/agens-azonositas-api.md` section 8 | no (applies at the sub-agent's next start) |
| `AGENT_TOKENS_FOR` | string | empty | Own dashboard token only for the listed sub-agents (names, separated by commas or blanks). A listed agent without a valid token of its own does not start. Changed on the Settings page with the owner's login, or one agent at a time with the owner's Gromzo approval; a `.env` line has no effect; see `docs/agens-azonositas-api.md` section 8 | no (applies at the sub-agent's next start) |
| `SKILL_QUARANTINE` | boolean | `0` (off) | Skill quarantine. On: every new or improved skill (proposal, generation, import) waits for the owner's approval. Off (default): it goes live at once, with the scan, the hash binding and an audit line (`store/skills-audit.jsonl`); what the scan cannot show in full (for example because the findings list reached its cap), or where it finds a strong shape (a forged tag or header, an instruction override, invisible Unicode, running downloaded code, a long encoded blob), waits for approval. Turning it off over the API takes the dashboard login | no |

**Registry -- Security module (excerpt):**

| Key | Type | Default | Description | Restart |
|-----|------|---------|-------------|---------|
| `INTERNAL_APPROVALS` | string | `ask` | Approval of the steps that stay inside the server and the owner's own account. `ask`: every such step waits for the owner's button. `log`: it runs without the button and leaves an action-log row; most of them only the main agent's own session may ask for this way. Mail, posts, comments, messages, payments, invites with a guest, external shares, a schedule's `command` and `preCheck`, and new Slack app scopes need the button on both values. Only the owner may set it to `log` (dashboard login), and a .env line does not count. Step by step (Hungarian): [heartbeat-autonomy](../heartbeat-autonomy.md) | no |
| `DRIVE_WORK_WITHOUT_ASKING` | string | `off` | Work on the owner's Google Drive without a button per file. `off`: uploading a local file and moving, copying or converting an existing one always waits for the owner's button. `on`: these run and leave an action-log row when the target is the work folder (`OWNER_DRIVE_FOLDER`) or an allowed folder. `subfolders`: the same for the folders inside these, when exactly the people who can open the allowed folder above can open the subfolder. A share, a public link, an overwrite, the trash and any other folder (with `on`, a subfolder too) always need the button. Only the owner may set it to `on` or `subfolders` (a Gromzo approval or a dashboard login), and a .env line does not count. Details (Hungarian): [heartbeat-autonomy](../heartbeat-autonomy.md) | no |

**Registry -- Heartbeat module:**

| Key | Type | Default | Constraint | Restart |
|-----|------|---------|------------|---------|
| `HEARTBEAT_START_HOUR` | int | 9 | min 0, max 22 | no |
| `HEARTBEAT_END_HOUR` | int | 23 | min 1, max 24 | no |
| `HEARTBEAT_AGENT_ENABLED` | string | `1` | `0` or `1` | yes |
**Registry -- Idea-box module:**

| Key | Type | Default | Constraint | Restart |
|-----|------|---------|------------|---------|
| `IDEA_BREAKDOWN_MAX_SUBTASKS` | int | 10 | min 2, max 20 | no |
| `IDEA_STALE_DAYS` | int | 7 | min 1, max 365 | no |

**Registry -- Channels module:**

| Key | Type | Default | Platform | Restart |
|-----|------|---------|----------|---------|
| `MAIN_AGENT_ISOLATED_CONFIG` | boolean | `0` (off) | macOS only | yes |
| `TELEGRAM_TOPICS_ENABLED` | boolean | `0` (off) | all | yes (channel start) |
| `TELEGRAM_REACTIONS_ENABLED` | boolean | `0` (off) | all | yes (channel start) |
| `TELEGRAM_REPLY_BUTTONS` | boolean | `1` (on) | all | yes (channel start) |
| `TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS` | int (min 0, max 8760) | `0` (never expire) | all | yes (channel start) |

#### `MAIN_AGENT_ISOLATED_CONFIG` -- main-agent config isolation (macOS)

**What it is for.** An opt-in fix for the periodic `401 Invalid authentication
credentials` / "Please run /login" the main channels agent hits on macOS. Symptom:
the main bot goes silent every so often, needs a manual `/login`, and recurs a few
days later -- while the sub-agents never drop.

**Root cause.** By default the main channels agent uses the shared `~/.claude`
config dir. On macOS that authenticates from the **rotating Keychain OAuth session**,
which periodically expires → 401. The sub-agents instead run with their own isolated
`CLAUDE_CONFIG_DIR` and the long-lived fleet setup-token
(`store/.claude-oauth-token`), so they stay stable.

**What it does when on.** The main agent gets the SAME isolated config dir as the
sub-agents (`<install>/.channels-config`: shared parts symlinked, but its own
`settings.json`/`plugins/` state and NO `.credentials.json`). It then authenticates
from the stable `CLAUDE_CODE_OAUTH_TOKEN` instead of the expiring Keychain.

**Single gate.** The on/off decision is made by one helper
(`ensureMainAgentIsolatedConfigDir`), which reads the effective setting (resolution:
`config-overrides.json` > `.env` > default `0`). All THREE main-agent launch paths
call this helper, so the toggle governs them uniformly:
1. the `scripts/channels.sh` boot (launch helper),
2. the dashboard channel-monitor `--continue` resume respawn,
3. the dashboard channel-monitor fresh hard-restart respawn.

**Gating (when it is a no-op).** No effect (keeps the shared `~/.claude`) when: not
macOS; no valid fleet setup-token; or no built `dist/`. On Linux the rotating
`credentials.json` is handled by the separate credentials-guard instead.

**Enabling.** Dashboard: *Settings → Channels → `MAIN_AGENT_ISOLATED_CONFIG`* (the
toggle writes to `store/config-overrides.json`). Or by hand: `MAIN_AGENT_ISOLATED_CONFIG=1`
in `.env`. The change takes effect on the next channels-session restart (the
`requiresRestart` badge signals this).

**Reverting.** Turn it OFF (dashboard) or set `MAIN_AGENT_ISOLATED_CONFIG=0` (`.env`),
then restart the channels session -- all three launch paths fall back to the shared
`~/.claude` behaviour.

#### `TELEGRAM_TOPICS_ENABLED`: the answer goes to the topic the message came from

**What it is for.** Telegram allows topics in a bot's private chat as well (switched on
for the bot in BotFather). Every message is then written in a topic, but the Telegram
plugin does not pass the topic id on to the agent, and its `reply` tool cannot address
a topic: the answer lands outside the topic.

**What it does when on.** At channel start `scripts/patch-telegram-plugin.py` (the same
script that handles `/status` and the inbound evidence) adds a patch to the plugin source:
- the `<channel>` tag of a topic message carries a `message_thread_id` attribute (only
  for a real topic message, `is_topic_message`);
- the typing indicator shows in the topic;
- the new, optional `message_thread_id` parameter of the `reply` tool sends every text
  chunk and every attached file into the topic; a value that is not a positive integer
  is an error, and nothing is sent;
- the plugin's instructions and the `telegram-reply-directive.py` hook ask the agent to
  pass the topic back.

Marveen's own answer paths follow the same topic: the "Dolgozom rajta" placeholder and
its fallback senders (`telegram_progress*.py`), the commands the hook answers
(`marveen-commands.py`, mid-turn commands included), and the fallback poller's handoff
(`channel-coordinator`).

For a message without a topic every call is exactly what it is with the switch off.

**Shared plugin cache.** The patch changes the plugin source in the plugin cache
(`$CLAUDE_CONFIG_DIR/plugins/cache`, else `~/.claude/plugins/cache`), and every Claude Code
session that uses the same cache loads the Telegram plugin from there, sessions outside
Marveen included. They see the optional `message_thread_id` parameter of the `reply` tool
and the attribute on a topic message's tag as well; as long as they do not pass the
parameter, they behave as before.

**What does not change.** The `chat_id` stays the same, so owner identification, command
permissions and approvals are not affected. Alerts, approval requests and the voice reply
still go out without a topic; a scheduled task's result goes to a topic only when the task
asks for it (below).

**Named topics (`/topic`).** While the switch is on, `/topic` appears in `/help` and in the
bot menu, in three forms: `/topic` lists the named topics, `/topic new <name>` (a write command,
main chat only) opens a new topic with the Bot API's `createForumTopic` and stores its name
with the returned `message_thread_id` in `store/telegram-topics.json`. This is needed
because with user-created topics switched off in BotFather only the bot can open a topic,
and because only the Bot API hands out the id. A name that already exists opens no new
topic. On an error the command does not retry: a timed-out call may still have opened the
topic, and the answer says so. `/topic remove <name>` (a write) forgets a name: it removes
the local row only, not the Telegram topic. It is needed after a topic is deleted by hand in
Telegram; otherwise the stale row keeps the name from being opened again, and a scheduled
task pointing at it sends into a topic that no longer exists. The file also records the chat its topics belong to; if the
main chat changes, the old topics are dropped on the next write and are never used before
that. With the switch off `/topic` does not exist (the dashboard decides at start), so
`/help`, the menu and command handling are what they are today.

**Scheduled task result into a topic (`telegramTopic`).** In a task's `task-config.json`,
`"telegramTopic": "<name>"` names a topic opened with `/topic new`. The runner turns the name
into the topic's id from `store/telegram-topics.json` and writes `message_thread_id` next to
the `chat_id` in the task's delivery instruction, so the agent gets the number and never
guesses it from the name. It works only for the main agent's tasks delivered on Telegram:
named topics exist only in the main bot's chat, and a topic id is valid only in the chat of
the bot that opened it. If the name is not found, the task belongs to a sub-agent, or it
delivers on another channel, the result goes to the chat without a topic and a warning in
the log says why. With the switch off the runner does not look at the field, and the
instruction is letter for letter what it is today.

**Muting.** In a chat with topics, Telegram mutes per topic: a muted topic sends no
notification even while the rest of the chat does. If an answer "did not arrive", check
whether its topic is muted first.

**Enabling.** Dashboard: *Settings → Channels → `TELEGRAM_TOPICS_ENABLED`*, or
`TELEGRAM_TOPICS_ENABLED=1` in `.env`. It takes effect at the next channel start. While
it is on, the "Telegram plugin-patch" row of `/status` measures the patch as well: a
missing one shows as a `HIÁNYZIK (témák)` line.

**Reverting.** Turn it OFF and restart the channel: the script takes the patch out, and
the plugin file is byte for byte what it was before the patch.

**After a plugin update.** The next channel start patches the new plugin version. If the
anchors of the patch do not match, the whole patch is left out (one loud line in
`store/channels-failures.log`, and `/status` says so); answers then land outside the
topic, and the channel itself keeps working.

#### `TELEGRAM_REPLY_BUTTONS`: answer buttons on Telegram

**What it is for.** On (the default), an agent may put one-tap answer buttons under a
question: the reply tool's `buttons` field. Off, no agent sends buttons. A non-empty
`buttons` list is dropped by the channel, the message goes out without buttons, and the
tool result warns the agent to ask in plain text. An empty list (`buttons: []`) still
takes off a keyboard left earlier under the input field. A button sent before the switch
still answers once when tapped.

**Turning it off.** Dashboard: *Settings → Channels → `TELEGRAM_REPLY_BUTTONS`*, or
`TELEGRAM_REPLY_BUTTONS=0` in `.env`. The next channel start rewrites the plugin source.
Running agents keep the old code until their own plugin process restarts: restarting the
session brings it to them.

#### `TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS`: answer buttons expire

**What it is for.** A button on an old question can still be tapped long after the conversation
moved on. With a max age set (say `24`), a tap on a question older than that does not reach the
agent: the toast asks to type the answer, and the question's buttons give way to a single "⏱ Expired,
type your answer" button, as an answered question keeps its "✓ <label>". The age counts from the
question's send time (the Telegram message's own timestamp), so it holds across a plugin restart.
An answered question still gets "You already answered this." The buttons change on a tap only,
never by themselves. The toasts and that label follow `AGENT_TEXT_LANG` (`en` as quoted here;
any other value or unset: Hungarian, "⏱ Lejárt, írd be a választ"), like every toast of the button
branch.

**Setting it.** Dashboard: *Settings → Channels → `TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS`*, or for
example `TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS=24` in `.env`. Whole hours from 0 to 8760; `0` (the
default) turns it off, and the plugin source is then exactly what it is today. An invalid value
means no expiry, logged in one line in `store/channels-failures.log`. It takes effect at the next
channel start, for running agents when their session restarts.

#### `TELEGRAM_REACTIONS_ENABLED`: Telegram reactions reach the agent

**What it is for.** An emoji reaction the owner puts on a message never reached the agent: the
plugin asks Telegram for its default update types, and reactions are not among them. With the
switch on, the plugin asks for grammY's own default list plus `message_reaction`. A reaction goes
on only from the paired owner in their private chat, through the plugin's own gate. The agent
gets it as `(reaction 👍)` (like a sticker: `(sticker 😀)`), with the message it is on in
`reply_to_message_id`. When the agent sent that message since the plugin started, `reply_to_text`
carries a single-line excerpt of it (at most 300 characters, from the last 500 sent messages;
after a restart only the id is left). Only an added reaction goes on, not a removed one; a custom
emoji shows as `(custom emoji)`.

A reaction has no message id of its own, so it is not written to the inbound evidence log: it can
never be the evidence for an owner write command (such as `/model`), the inbound replay does not
see it, and the conversation ledger does not record it. Nothing waits for an answer to it either:
no "Dolgozom rajta…" placeholder, the Stop hook does not demand a Telegram reply, and instead of
the mandatory-reply directive the agent gets a short note that this is a reaction, not a question.

A reaction is not an approval either. The note says so, and also when a reaction arrives together
with a message: if a step needs the owner's explicit go-ahead (an approval, something outward-facing
or irreversible), the agent asks for it in writing and waits for a text answer. A thumbs-up on a
"Mehet?" is one tap with no evidence row, and it does not say what it approves. The formal approval
paths go through the approvals API, which a reaction never reaches.

**Setting it.** Dashboard: *Settings → Channels → `TELEGRAM_REACTIONS_ENABLED`*, or
`TELEGRAM_REACTIONS_ENABLED=1` in `.env`. Every reaction is one more turn for the agent, so it is
off by default; off, the plugin source is exactly what it is today, and Telegram goes back to the
default update types at the next start. It takes effect at the next channel start, for running
agents when their session restarts.

**API endpoints:**

`GET /api/settings` -- fetch all non-secret settings:

```bash
curl -s -H "Authorization: Bearer $(cat store/.dashboard-token)" \
  http://localhost:3420/api/settings
```

Response: `{ "settings": [ { "key", "type", "value", "default", "description", "module", "requiresRestart", "min", "max", "valueSet" }, ... ] }`

`POST /api/settings` -- save a single setting:

```bash
curl -s -X POST http://localhost:3420/api/settings \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $(cat store/.dashboard-token)" \
  -d '{"key": "KANBAN_WIP_WARN_PCT", "value": 75}'
```

Success response: `{ "ok": true, "key": "KANBAN_WIP_WARN_PCT", "value": 75, "requiresRestart": false }`

Error response: `{ "error": "..." }` (400 validation error, 403 secret key, 404 unknown key)

**Hot-reload:** after a successful POST, the `/api/marveen` `kanbanWip` block immediately reflects the new value with no restart needed (for keys where `requiresRestart: false`).

**Change log:** every successful POST appends an audit row to the `config_change_log` SQLite table (key, old value, new value, actor, timestamp). For secret keys the value is stored as `null`. There is no UI for this table; query it directly:

```sql
SELECT key, old_value, new_value, actor, datetime(created_at, 'unixepoch', 'localtime')
FROM config_change_log ORDER BY created_at DESC LIMIT 20;
```

---

### autonomy-config.json Structure

```json
{
  "version": 1,
  "categories": [
    {
      "key": "kanban_archive_done",
      "label": "Archive done cards older than 7 days",
      "level": 2,
      "locked": false,
      "maxLevel": 3
    }
  ]
}
```

Autonomy levels: `1` = notify only, `2` = propose + approval required, `3` = autonomous + reports afterwards. `locked: true` means max level is 1 (cannot be raised due to hard safety rule).

### extra-hooks.json Structure

Optional. An install that wants one more hook in every sub-agent (an own PreToolUse gate, an
action log) does not patch `agent-scaffold.ts`: the entry goes here, and the scaffold writes it
into every sub-agent's generated `agents/<name>/.claude/settings.json`, on spawn and on dashboard
start (so existing agents get it without a respawn).

```json
{
  "entries": [
    { "event": "PreToolUse", "matcher": "Bash", "script": "local-hooks/post-gate.py", "timeout": 120, "failClosed": true },
    { "event": "PostToolUse", "matcher": "Bash", "script": "local-hooks/action-log.py", "failClosed": false }
  ]
}
```

| Field | Required | Meaning |
|-------|----------|---------|
| `event` | yes | `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit`, `Stop`, `SubagentStop`, `SessionStart`, `SessionEnd`, `PreCompact` or `Notification`. With `EXTRA_HOOKS_MAIN_AGENT_WRITE` on, `PreToolUse` and `PostToolUse` only (see below) |
| `matcher` | no | Claude Code matcher (regex), at most 500 characters; without it the hook runs on every call |
| `script` | yes | Path relative to the project root, inside `local-hooks/` (gitignored), `.py`, `.mjs` or `.js`; letters, digits and `_ . / @ + -` only, no `..` |
| `timeout` | no | Seconds, 1..600, default 10 |
| `failClosed` | yes | `true`: the same wrapper as the built-in gates (a missing interpreter or any exit other than 0 and 2 = deny, deadline 2 s before the timeout). Allowed on `PreToolUse` only, because on `UserPromptSubmit` a crash would block every prompt. `false`: a plain call, a crash does not block. A `.py` script runs with `python3 -B` either way (no bytecode written) |
| `scope` | no | `"subagents"` (the default): every sub-agent's generated settings. `"main"`: the main agent's project-local `.claude/settings.local.json`, the file the main session loads (the `--main-scope` egress parser uses it too), each command behind `[ "$CLAUDE_PROJECT_DIR" = '<root>' ] \|\| exit 0;`: a sub-agent session loads that file as well, and there the hook does nothing. Only the marked extra entries are replaced; the owner's own keys in the file stay. Any other value skips the entry. With `EXTRA_HOOKS_MAIN_AGENT_WRITE` on, `"main"` is skipped too |
| `description` | no | Free text, not used by the scaffold |

What an entry can NOT do: replace, remove or reorder a built-in hook (an extra is appended AFTER
the built-in hooks of its event, and the scaffold only ever removes its own entries, the ones
whose command starts with `: extra-hook;`); point anywhere but `<root>/local-hooks/` (symlinks
resolved, so an agent directory cannot be linked in), under a volatile tmp directory or at a
missing file (the same registration guard the built-in gates use); use a path or matcher that
contains a file name of `scripts/` or `scripts/hooks/`, where the built-in gates live (the
built-in injectors find their own entries by script name); rename a script whose name collides.

Who may write it: `store/extra-hooks.json` and `local-hooks/` decide what runs in EVERY
sub-agent's session, with no gate in front of it. By default only the operator, by hand. The main
agent only once the owner has switched `EXTRA_HOOKS_MAIN_AGENT_WRITE` on for this install
(MAINEXTRAHOOKS1123):

| Key | Value | Default | Where |
|-----|-------|---------|-------|
| `EXTRA_HOOKS_MAIN_AGENT_WRITE` | `on` / `off` | `off` | Settings, Agents tab, or `store/config-overrides.json` by hand |

- Overrides-only: a `.env` line does not switch it on. Switching it on needs a logged-in owner
  session or a full-scope device key, not the shared token.
- The `db-write-gate` reads the switch straight from `store/config-overrides.json` on every call,
  and only the literal `"on"` (trimmed, any case) opens it. A missing or unparsable file, a missing
  key, `"off"`, `true`, `"1"`, `"yes"`: OFF.
- OFF, the main agent is denied the pair exactly like a sub-agent: the `db-write-gate` denies it by
  real path (file tools, MCP file tools, Bash). ON, the main agent installs the entry and the script
  itself on the owner's request, with its native tools or Bash.
- A sub-agent writes neither in either state.
- No agent writes the switch itself: `store/config-overrides.json` is denied to every agent (since
  APPROVALSLACK1030), so the main agent cannot flip its own switch. The announced digest
  (`store/.extra-hooks-digest.json`) is denied the same way, so a pre-written digest cannot hide a
  change.
- Every other install gate file (`.claude/settings*.json`, `scripts/hooks/`,
  `store/autonomy-config.json`, ...) stays denied to the main agent in both states.

While the switch is ON the file may be agent-written, so the dashboard loads only gate-shaped
entries from it:

- `PreToolUse` and `PostToolUse` events. The rest (`UserPromptSubmit`, `SessionStart`,
  `PreCompact`, `Notification`, `Stop`, `SubagentStop`, `SessionEnd`, `PostToolUseFailure`) is
  skipped: a context injector's output lands in the session as hook feedback the harness reads as
  the user's, not as a message to judge, and the others are no gate.
- No `"scope": "main"` entry either: it would write the main agent's own
  `.claude/settings.local.json`, which no agent may change. One an earlier sync wrote is taken out
  by the next one.
- A skipped entry gets an error-level log line (`extra-hooks.json: invalid entries IGNORED`, the
  reason reads `refused while EXTRA_HOOKS_MAIN_AGENT_WRITE is on`); the other entries load.
- OFF, the file is the operator's own and the full event set is available.
- Limit: switching it off does not vet what the main agent wrote while it was on. Read the file and
  `local-hooks/` before switching off.
- A `PreToolUse` or `PostToolUse` hook can still answer the model (a deny reason,
  `additionalContext`), but only tied to one tool call.

The owner is told of every change, whatever the switch says. On every sync (dashboard start,
sub-agent spawn) the dashboard compares the sha256 of the file, of each script it names and of
every other file under `local-hooks/` (a named script has `local-hooks/` on its import path, so a
helper is code too) with the digest last announced (`store/.extra-hooks-digest.json`). On a
difference a security notice goes to the owner (`notifySecurityEvent`, the Telegram or Slack alert
channel): what is new, what changed, what went, and the switch state. A restart with unchanged
files sends nothing; the first sync with a non-blank file announces it once; a deleted file is
announced too. A lost or unparsable record can only cause a notice, never suppress one.
Compiled Python counts like any other file (`__pycache__/`, `*.pyc`: Python runs them, so a planted
one is code); only `.DS_Store` does not. A `.py` extra is started with `python3 -B`, so a normal run
writes no bytecode and causes no notice. Where a `.py` extra already ran without `-B`, the first sync
after the update announces the `__pycache__/` files it left, once.

The operator and the main agent do not run the sub-agents' self-pace gate. What that gate
guarantees for a sub-agent is narrower than "a sub-agent cannot write them", so here is exactly
what it does:

- It denies a sub-agent's native file-tool write (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`)
  to either, by name and by resolved real path.
- It denies a sub-agent's Bash command that **spells** one of the protected names, unless the
  command is a plain read (`cat`, `grep`, `ls`, ...) with no output redirect onto it. "Spells"
  includes:
  - quoting, backslashes, `$'...'`, escapes and literal string concatenation
    (`lo''cal-hooks`, `ext""ra-hooks.json`, `'extra-'+'hooks.json'` in `python3 -c`);
  - a variable assigned a literal in the same command (`D=local; ... $D-hooks`);
  - a glob, brace or partly-unresolved word that can expand onto the name: with at least three
    of the name's own characters (`*-hooks`, `$X-hooks`), or with any characters right under the
    real project root or store directory (a literal `cd` and symlinks are followed);
  - a program that names the files it creates itself (`cp`, `mv`, `ln`, `install`, `rsync`,
    `tar`, `unzip`, `cpio`, `patch`) pointed at the project root or the store directory itself.
  The rule and its message are the same as for `store/egress-allowlist.json`.
- It does **not** stop a sub-agent that wants to write the file. A name the command never
  spells passes: a path built at run time (`chr()`, `base64`, a `$(...)` that prints it), a script
  file written earlier and then run, or another program (an interpreter, `git apply` /
  `git checkout`, a build tool) writing under a directory it picks itself. All agents
  run as one OS user, so these files are in the same trust domain as every agent's own
  `settings.json`, which a sub-agent can also edit.
- To make up for that limit, a change is made visible. Every time the extras are synced
  (dashboard start, sub-agent spawn), the dashboard logs the sha256 of the file, of each
  `local-hooks/` script it names and of the directory's other files (`extra-hooks.json: sha256 of
  the file, of each script it names and of every other local-hooks/ file`). It logs once per
  distinct content: the first sync after a start always logs, later ones only on a change. A
  content the owner was not told about yet also goes to the owner as a notice (above).

For the same reason a script may not live in an agent's own directory (`agents/<name>/`): there
the agent writes with no gate at all.

Missing file, blank file or `{"entries": []}`: the generated settings are byte-identical to a
render without this feature. Invalid JSON or the wrong shape: no extra is added; an invalid
entry: only that entry is skipped. Both are logged at error level
(`extra-hooks.json: invalid entries IGNORED`), and neither touches a built-in gate. Removing an
entry from the file removes it from the agents on the next spawn or dashboard start.

The main agent's hooks are the repo-shipped `.claude/settings.json`, which the scaffold never
writes (#1305), so this file does not affect the main agent.

`scripts/hook-load-watch.py` probes an extra `PreToolUse` hook for loading like the built-in ones,
and `scripts/boot-hook-prune.py` removes it once its script is gone.

---

## agents/<name>/ -- Sub-agent Configuration

Every sub-agent's directory is gitignored (`agents/` folder), keeping secrets safe.

| File | Editable | Description |
|------|----------|-------------|
| `agents/<name>/agent-config.json` | dashboard UI | Model, team hierarchy, permission profile |
| `agents/<name>/.mcp.json` | manually | MCP servers for this agent (gitignored!) |
| `agents/<name>/.claude/settings.json` | scaffold + manually | Claude Code permissions, hooks, allowed tools |
| `agents/<name>/CLAUDE.md` | manually | Agent instructions and persona |
| `agents/<name>/SOUL.md` | manually | Optional deeper persona descriptor |
| `agents/<name>/avatar.png` | manually | Agent Telegram bot profile picture |
| `agents/<name>/.dashboard-token` | automatic (`AGENT_TOKENS=1` or `AGENT_TOKENS_FOR`) | The sub-agent's own dashboard token (0600); with it the server allows only the agent API |

### agent-config.json Structure

```json
{
  "model": "claude-sonnet-5",
  "profileId": "developer-senior",
  "displayName": "Researcher",
  "team": {
    "role": "member",
    "reportsTo": "marveen",
    "delegatesTo": [],
    "autoDelegation": false,
    "trustFrom": []
  }
}
```

`displayName` (optional) is the name people read for the agent: the dashboard, the federation roster a peer pulls, Gromzo and a generated Slack manifest. The agent id, its folder and every route stay the folder name. Without it, the folder name shows with a capital first letter. It is edited in the agent detail window with the pencil next to the name, and needs the owner login (`PUT /api/agents/<name>` `{"displayName": "..."}`; the shared token cannot write it). The text becomes one line without control characters, cut to 60 characters; an empty name removes the field.

`env` (optional) is the agent's own, NON-SECRET environment: `{"NAME": "value"}`. It reaches the agent's claude process and every hook command under it. The dashboard strips the `env` key from `.claude/settings.json` and `settings.local.json` on every start (#2497), so this field is the supported place for a per-agent variable.
- Writing: `PUT /api/agents/<name>` `{"env": {...}}`, with the owner login only; the shared token and the agent itself cannot write it. `null` or `{}` removes the field.
- Reserved names (fail-closed: the whole save is refused and nothing is written):
  - every name this install's own code reads or sets (generated from the code: `src/web/agent-env-reserved.ts`, `node scripts/gen-agent-env-reserved.mjs`);
  - path and loader variables (`PATH`, `HOME`, `NODE_*`, `LD_*`, `DYLD_*` and the like);
  - the proxy variables in any letter case;
  - every `CLAUDE*`, `ANTHROPIC_*` and `MARVEEN_*`;
  - the channel, git, SSH and TLS-trust variables.
- A value is one line (no line break, NUL or other control character) of at most 1024 characters; at most 32 variables.
- A secret does NOT belong here: the value sits in plain text in `agent-config.json` and the agent can read it. Secrets go into the Vault (an MCP server's env with a `vault:<id>` reference).
- Only a local Claude agent's launch exports it: a Codex or remote agent's save is refused, and it does not apply to the main agent.
- The launch command exports these right after the channel-state fence and BEFORE its other fixed exports, so the dashboard's value wins on a clash. They are checked again at launch, and an entry that fails is left out; the log names it, never its value.
- Not secret, and not hidden either: the stored map is part of the `GET /api/agents` answer, so every agent holding the fleet token can read every agent's env.
- It takes effect at the next start.

---

## templates/ -- Agent Creation Templates

These templates are populated during agent scaffolding and placed into `agents/<name>/`.

| File / Folder | Description |
|---------------|-------------|
| `templates/CLAUDE.md.template` | Default CLAUDE.md template for new agents |
| `templates/SOUL.md.template` | Default SOUL.md template |
| `templates/settings.json.template` | Claude Code settings template (hooks, permissions) |
| `templates/profiles/` | Permission profile templates (JSON files) |
| `templates/scheduled-tasks/` | Built-in scheduled tasks (morning briefing, memoria-heartbeat, etc.) |

### Permission Profiles (templates/profiles/)

| Profile | permissionMode | Description |
|---------|---------------|-------------|
| `default.json` | permissive | Default fallback, everything allowed |
| `developer-senior.json` | permissive | SSH/AWS/sudo blocked, otherwise unrestricted |
| `developer-junior.json` | strict | Strict sandbox, only allowed paths |
| `marketer.json` | strict | Marketing-specific access |
| `researcher.json` | strict | Researcher profile, limited writes |

Profile is set via the `profileId` field in `agent-config.json` and configurable from the dashboard "Agents" view.

Under a strict profile Claude Code runs in `dontAsk` mode, where a command substitution
(`$(cat <token>)`) never matches the allow-list, so such an agent cannot run the token `curl`
recipes (#2232). It reaches the dashboard API through `scripts/marveen-api.sh` instead, which
reads the token itself and takes every text from a file (`bash scripts/marveen-api.sh --help`
lists the verbs). The helper and `scripts/agent-msg.sh` are on the `developer-junior.json`
allow-list, and the generated CLAUDE.md blocks give a strict agent this recipe; every other
agent keeps the `curl` recipe unchanged. The helper sends the token only to a loopback address, or to exactly the
`AGENT_API_ORIGIN` / `DASHBOARD_PUBLIC_URL` in the install's `.env` (`MARVEEN_API_BASE`), and reads it only from a `.dashboard-token` file.

---

## Memory: daily-log mirror and date filter

There is nothing to configure: both are always on. Details: [memory-system.md](memory-system.md) (Hungarian).

| What | Behaviour |
|------|-----------|
| Log mirror | Every `POST /api/daily-log` entry also creates a `cold`-tier, `episodic` `memories` row (`[Napló YYYY-MM-DD HH:MM] <text>`, keywords `napi-naplo, YYYY-MM-DD`); the `daily_log_memory` table holds the link. Text that fails the memory content filter is still saved to the log, without a mirror (`memory_mirror: "skipped:content-filter"`). An optional `date` (`YYYY-MM-DD`, today or earlier) files a backfilled entry, and its mirror, under that day; a malformed, nonexistent or future date is a 400, never a silent fallback to today. The mirror of an entry backfilled to an earlier day is labelled without a clock time (`[Napló YYYY-MM-DD] <text>`), because the write time belongs to another day. The label and the keyword carry the filed day, but the mirror's `created_at` is the write time, so the memory search date filter (`date=`, `since`/`until`) finds a backfilled entry under the day it was written; to find it under the filed day, use the `napi-naplo, YYYY-MM-DD` keyword or `GET /api/daily-log?date=`. The response `date` field is the day actually stored. |
| Backfill | `npx tsx scripts/daily-log-backfill-memories.ts [--db <path>] [--apply]`. A dry run by default that writes nothing (the database is opened read-only, no migration); `--apply` writes, idempotent. |
| Date filter | `GET /api/memories?...&date=<expression>` or `&since=YYYY-MM-DD&until=YYYY-MM-DD`, calendar days in the install time zone (`APP_TZ`). Applied in SQL before the LIMIT in every search branch. An invalid value is a 400. The `X-Memory-Search` header carries `date=<from>..<to>` with the range actually used. |
| Relevance | The similarity floor (`MEMORY_VECTOR_MIN_MARGIN`, `MEMORY_VECTOR_BASELINE_MIN_ROWS`, `MEMORY_VECTOR_SMALL_CORPUS_MIN_SIMILARITY`) is computed from the candidates inside the date window; a narrow window can fall back to the small-corpus floor. |
| Indexes | `memories(agent_id, created_at)`, `memories(category, created_at)` (created at startup, idempotent). |

---

## Promise log v1: `/api/promises`

An agent records a promise **explicitly**: to whom, what, by when, and optionally the kanban card it belongs to. There is nothing to configure. Nothing is ever inferred from a message or from any other text -- a promise exists only because an agent filed it through this API.

| Route | Body | Answer |
|-------|------|--------|
| `POST /api/promises` | `{ "to_whom": "Alex", "what": "Send the weekly report", "due_at": 1893456000, "card_id": "a1b2c3d4" }` | `201 { "promise": { ... } }` |
| `GET /api/promises?agent=<id>&status=<status>` | -- | `200 [ { ... }, ... ]` (a bare array) |
| `PUT /api/promises/<id>` | `{ "status": "done", "close_reason": "Sent on Friday" }` | `200 { "promise": { ... } }` |

A promise row: `id`, `agent` (who promised), `to_whom`, `what`, `due_at`, `card_id`, `status`, `close_reason`, `nudged_at`, `escalated_at`, `created_at`, `updated_at`. A field that is not set is `null`.

| What | Behaviour |
|------|-----------|
| Open promise cap | An authenticated agent may hold at most **20 open promises** (`MAX_OPEN_PROMISES_PER_AGENT`). At capacity a new `POST /api/promises` answers `429 { "error": "Open promise limit reached", "rule": "promise-open-limit", "limit": 20 }` and writes nothing; the response carries no `Retry-After`, because capacity frees up when a promise closes, not at any known time. Only **open** rows count, per agent: `done` and `withdrawn` rows never do, closing one frees a slot immediately, and an open row still counts once its reminders have fired (nudged or escalated) whatever its deadline. The cap is on **outstanding work** -- not a lifetime total, and not a rate per hour -- and old rows are not removed to make room. It follows the authenticated caller, so no request field or header can move it to another agent. |
| Fields | `to_whom` is a label (a person, a group or an agent) and never a delivery address: at most 256 bytes. `what`: at most 8192 bytes. `close_reason`: at most 2000 bytes, required to close. All three are trimmed; interior newlines are kept. `due_at` is **UTC epoch seconds**, a whole number that must not already be overdue when filed: the API enforces the server's current time, accepting `due_at >= now - 60` (a 60-second grace for ordinary clock and request delay; `now - 60` is accepted, `now - 61`, `0` and any older deadline are a `400`), and millisecond timestamps are rejected -- no unit is guessed. `card_id` is a loose reference: stored exactly as sent, and the card need not exist. |
| Listing | `GET` returns the **open** promises by default. `status` is `open`, `done` or `withdrawn`; `agent` narrows to one agent; the two combine. Order: `due_at`, then `created_at`, then `id`. There is no single-promise GET, no edit, no reopen and no DELETE. |
| Who writes | Only a token. Under default, shared-token operation only the **main agent** can record promises: the shared dashboard token files and closes promises as the configured main agent (`MAIN_AGENT_ID`) and is refused when its `X-Agent-Id` names any other agent. That refusal only stops an honest caller: `X-Agent-Id` is self-declared, so **a nonmain agent holding the shared token can still act as the main agent** by naming it, or by sending no header. Proper sub-agent use requires the operator to enable `AGENT_TOKENS=1` and provision each agent's own credential: with it, the promise belongs to that agent whatever the request says -- an `X-Agent-Id` header, and the body's `agent`, `agent_id` and `from`, are ignored. Only a per-agent credential binds a promise to the agent that wrote it. An owner's browser session is read-only, like every other principal. |
| Who reads | A per-agent credential sees only its own promises. The shared token and an owner browser session see every agent's. |
| Closing | Only the promising agent closes its promise, and only with a reason. Repeating exactly the same close answers `200` with the row as it is (nothing is rewritten); any other re-close is `409 Promise already closed`. Another agent's promise is `403`, an unknown id `404`. |
| Reminders | A sweep runs **once a minute** in the dashboard. At the deadline it queues one internal reminder to the promising agent; still open **one hour** later, one internal escalation to the main agent. Neither carries the promise's own text: both carry only the event, the promise id, the promising agent and the deadline. That text is agent-written, and both are server-origin (`system`) rows, so the agent reads it in the promise list. Both are agent-to-agent queue messages only -- never a human channel -- and each is queued once per promise. |
| Storage | The `promises` table in `store/claudeclaw.db`, created at startup with `CREATE TABLE IF NOT EXISTS`; no other table is touched. Rows, close reasons and the two reminder markers survive a restart, so a deadline that passed while the dashboard was down is caught by the first sweep after start and nothing is sent twice. |

The sweep is one of the dashboard's background services: with `WEB_ONLY=true`, or on a second instance, it does not run. Promises can still be filed, listed and closed there, but no reminder is queued.

### Filing, closing and listing: the helper, the MCP tools, the Notes page

Nothing of this is configuration: all three clients are always on, and each one uses the same rule as the API itself -- **the promiser is the credential, never an argument**. `<agent>` below is the agent the credential belongs to (a role-like label such as `scout`); it goes in the `X-Agent-Id` header and in the list filter, and the server still decides from the token.

#### Shell: `scripts/marveen-api.sh`

The same entry point as every other verb, with the same environment and nothing new to set: `MARVEEN_API_BASE` (loopback, or exactly the install's own `AGENT_API_ORIGIN` / `DASHBOARD_PUBLIC_URL`), `MARVEEN_WEB_PORT` / `WEB_PORT`, and `MARVEEN_TOKEN_FILE` (a `.dashboard-token` file, the agent's own; a set one that is missing or empty never falls back to the shared token). The token is read by the helper and never appears on the command line.

```bash
bash scripts/marveen-api.sh promise-add scout ops-lead 1893456000 api-promise.txt --card a1b2c3d4
bash scripts/marveen-api.sh promise-close 0a1b2c3d scout done api-reason.txt
bash scripts/marveen-api.sh promise-list scout --status open
```

| Verb | What it sends |
|------|---------------|
| `promise-add <agent> <to-whom> <due> <what-file> [--card <id>]` | `POST /api/promises` with `{ "to_whom", "what", "due_at" }`, plus `card_id` only with `--card` |
| `promise-close <id> <agent> done\|withdrawn <reason-file>` | `PUT /api/promises/<id>` with `{ "status", "close_reason" }` |
| `promise-list <agent> [--status open\|done\|withdrawn]` | `GET /api/promises?agent=<agent>&status=<status>`; the server's raw JSON answer is printed as it came |

| Rule | Behaviour |
|------|-----------|
| The deadline | `<due>` is **decimal epoch seconds only**: digits, up to 12 of them, at most `253402300799`, leading zeroes allowed. No sign, decimal point, exponent, whitespace or date text, and no unit or date is ever guessed -- a millisecond timestamp is a usage error, not converted. The API enforces the server's current time: a deadline older than `now - 60` is refused (`400`) at filing, so `<due>` must name a moment at or after that. |
| The texts | `<to-whom>` is the short recipient label (a person, a group or an agent -- never an address). The helper accepts only word characters (Python's `\w`: letters, digits, `_` and other number signs of any script), spaces and `. - @` in it, on one line, because it is a command-line argument; the server and the MCP tool keep the wider text rule. The promised work and the close reason come **only from a file**, or `-` for stdin; neither is ever a command-line argument. The text is sent as the file holds it and the server trims it. |
| A refused call | Exit `2`, nothing sent: a wrong argument count, an unknown option, an option given twice or without a value, an invalid agent, promise id, card id, status or deadline, an unreadable file, or a text the server would refuse (empty once trimmed, a NUL, invalid UTF-8, over 256 / 8192 / 2000 bytes). There is no `--agent` and no flag for a raw body. |
| Recipe files | A `<what-file>` or `<reason-file>` named `api-<kind>.txt` (`api-promise.txt`, `api-reason.txt`, ...) follows the rule of every other verb: it is emptied after a successful `2xx`, so one text is never sent twice, and an emptied file stops the next call. An HTTP failure (`1`), a transport failure (`3`) or a usage error (`2`) leaves it as it is, for the retry. A file with any other name is left alone. |
| Exit codes | `0` on `2xx`; `1` on any other status (`403` another agent's promise, `404` unknown id, `409` already closed another way); `2` usage, token or environment; `3` the dashboard could not be reached. |
| No retry | `promise-add` is never retried automatically: a `POST` has no request deduplication key. After a `3` (the request may have been filed, only the answer is missing) list the promises back before filing it again. |
| Who can write | The helper reads the token from the file named by `MARVEEN_TOKEN_FILE`, otherwise from the shared dashboard token file (`store/.dashboard-token`). With the shared token `<agent>` is self-declared: the server refuses a nonmain name (`403`), but a nonmain agent that names the main agent files, closes and lists as the main agent. Only a per-agent credential (`AGENT_TOKENS`, enabled and provisioned by the operator) binds a promise to the agent that wrote it. |

#### MCP: the `marveen-dashboard` tools (relay profile)

Under `codexSandbox=relay` (the default for a Codex agent created without the dashboard login; one the owner creates is `full-access` unless it asks for `relay`, CODEXOPEN1214) the `marveen-dashboard` MCP server is the file-relay shim, which holds no secret: every call becomes a request file that the relay daemon outside the sandbox forwards with the agent's own credential. These three tools are part of that relay-backed server, appended to its eight older ones. The promiser is always the agent the server runs for (`MARVEEN_AGENT_NAME`): no tool takes an agent argument, and a supplied `agent`, `agent_id` or `from` is ignored. The shim entry is rendered when the agent's `.mcp.json` names `marveen-dashboard`, or when the agent has `gromzo: true`: a relay agent's Gromzo reply (`marveen_gromzo_reply`) goes out only through the shim, and a seat config rendered earlier without it gets it at the next start (CODEXGROMZOREPLY1214). The shim entry also carries `default_tools_approval_mode = "approve"`: without it Codex (measured on 0.177.4) refuses every shim call under `approval_policy = "never"`. An older shim entry rendered without that line gets it at the next start, when the file holds exactly that older render. A `full-access` agent with `gromzo: true` gets the same shim entry as its `marveen-dashboard` server, beside its other inherited servers (an inherited entry of that name is replaced), and the relay daemon and the Gromzo bridge start for it as well (CODEXOPEN1214). An agent whose channel is its own Telegram bot gets the same shim entry and the relay daemon in either profile, because its replies (`marveen_telegram_reply`) go out only through the shim; a seat config rendered before the agent had that channel gets the entry at the next start (CODEXTGREPLY1216). In full-access mode the shim protects no token: the agent runs as the dashboard user and can read the token itself. There the shim is only the reply path, with the same checks on the reply.

| Tool | Arguments | Call |
|------|-----------|------|
| `marveen_promise_add` | required `to_whom` (string), `what` (string), `due_at` (integer, `0`..`253402300799`, UTC Unix seconds); optional `card_id` (string, `^[A-Za-z0-9_-]{1,64}$`) | `POST /api/promises`. The schema's numeric range stays as listed, but the API enforces the server's current time: a `due_at` older than `now - 60` (a 60-second grace) is refused with `400 due_at`; no client clock is consulted |
| `marveen_promise_close` | required `id` (string, `^[0-9a-f]{8}$`), `status` (`done` or `withdrawn`), `close_reason` (string) | `PUT /api/promises/<id>` |
| `marveen_promise_list` | optional `status` (`open`, `done` or `withdrawn`; `open` when omitted) | `GET /api/promises?agent=<agent>&status=<status>` |

A wrong argument is a JSON-RPC `-32602` and writes no request at all, whether or not the client checked the schema: the shim validates the types, the deadline's range, the id and card patterns and the text limits (trimmed, in UTF-8 bytes, no NUL) itself, and so does the relay for a request written directly into its spool. `card_id` is left out of the request when absent; the tool does not accept `null` for it (the raw API does). A successful call answers the server's body as text (`201 { "promise": ... }`, `200 { "promise": ... }`, or the bare array for a listing); a failure is an error result that names the status (`relay 403: ...`). The agent name the shim runs under has to be a valid agent id, or every promise tool answers `-32602`.

#### Dashboard: the Notes page

Under the notes, **Open promises** lists the open promises of every agent, read only: the promiser, to whom, the promise with its id, the due date (in the browser's timezone; *Overdue* once the deadline has passed) and the card. The list is fetched again on **every visit** to the page -- a language switch re-enters the page, so it is redrawn in the new language -- and nothing polls in the background. A failed or malformed answer shows *Could not load promises.* instead of old rows, and the next visit simply tries again. The browser has no control to file or close a promise: that is what the helper and the MCP tools are for.

Promise notices are **internal agent queue messages**: the due reminder goes to the promising agent and the overdue escalation to the main agent. Nothing here sends a message to a human, and no client of this API should forward a promise notice to one automatically.

---

## ~/.claude/scheduled-tasks/ -- Scheduled Tasks

Each task lives in its own folder with two files. Detailed description: [scheduled-tasks.md](scheduled-tasks.md).

| File | Description |
|------|-------------|
| `SKILL.md` | YAML frontmatter (name, description) + prompt body |
| `task-config.json` | Cron expression, agent, type, behaviour flags |

---

## ~/.claude/channels/ -- Channel Access

| File | Description |
|------|-------------|
| `~/.claude/channels/telegram/access.json` | Telegram allowFrom list, paired senders |
| `~/.claude/channels/slack/access.json` | Slack allowFrom list |

---

## .mcp.json -- MCP Servers

MCP configurations are scoped: agent `agents/<name>/.mcp.json` files contain only the servers relevant to that agent. The `.mcp.json` at the project root applies to the main agent (marveen/Jarvis).

```json
{
  "mcpServers": {
    "gitlab": {
      "command": "npx",
      "args": ["-y", "@zereight/mcp-gitlab"],
      "env": {
        "GITLAB_PERSONAL_ACCESS_TOKEN": "...",
        "GITLAB_API_URL": "https://gitlab.com/api/v4"
      }
    },
    "google-workspace": {
      "command": "npx",
      "args": ["-y", "google-workspace-mcp", "serve"]
    }
  }
}
```

**Important:** the `agents/` folder is gitignored, so secrets in `.mcp.json` files don't end up in the repository. Verify the project-root `.mcp.json` is also gitignored.

---

## Environment Variables (.env / launchd plist)

Key configuration variables live in the launchd plist (`~/Library/LaunchAgents/com.marveen.dashboard.plist`) or `.env` file.

| Variable | Description |
|----------|-------------|
| `CHANNEL_PROVIDER` | `telegram` or `slack` |
| `TELEGRAM_BOT_TOKEN` | Telegram bot API token |
| `ALLOWED_CHAT_ID` | The single allowed Telegram chat ID |
| `SLACK_BOT_TOKEN` | Slack bot token (if Slack provider) |
| `SLACK_CHANNEL_ID` | Slack channel ID |
| `WEB_PORT` | Dashboard port (default: 3420). Can be set at install time via the `--port <N>` CLI flag (`./install-linux.sh --port 3421`) or as an env variable (`WEB_PORT=3421 ./install.sh`). |
| `ANTHROPIC_API_KEY` | Claude API key |
| `OWNER_NAME` | Owner name (e.g. "Jónás Gergő") |
| `BOT_NAME` | Main agent name (e.g. "Jarvis") |
| `VOICE_TRANSCRIBE_INBOUND` | `1` = transcribe inbound voice notes for text-mode agents too (default off; per-agent `voice.transcribeInbound` overrides). See `voice.md` |
| `MARVEEN_WHISPER_DEVICE` | Device for voice-note transcription (faster-whisper): `cpu` (default), `cuda` or `auto`. An unknown value keeps `cpu`. See `voice.md` |
| `MARVEEN_WHISPER_COMPUTE_TYPE` | Compute type for voice-note transcription: `int8` (default) or another CTranslate2 name (on a GPU, e.g. `int8_float16`). An unknown value keeps `int8`. See `voice.md` |
| `USAGE_LIMIT_NOTICE_ROUTE` | Where the scheduler's usage-limit notice goes: `both` (default) = the owner's private chat (with the screen line) AND the main agent's message queue (without any screen text), `owner` = the owner's chat only, `main` = the main agent only (the owner's chat if the message cannot be written). When the main agent itself is out of usage, it goes to the owner's chat. Takes effect immediately. Only the owner can set `main` (an override key); a `.env` line `main` is ignored, `owner` still counts. |
| `WEB_ONLY` | `true` = every background service off (schedule runner, router, monitors, worker pre-start). **Read from the process environment only** (`WEB_ONLY=true node dist/index.js`); a `.env` line has no effect, there is no dotenv |
| `MARVEEN_ALLOW_SECOND_INSTANCE_SERVICES` | A second instance (git worktree, a clone under a temp dir) runs no background services even without WEB_ONLY, because its schedule runner would fire the global scheduled tasks into the live sessions. `1` = run them anyway (a deliberate test instance), logged as a warning at start. **Process environment only**, as `WEB_ONLY`. A second instance is a git worktree or a clone under a temp dir (`/tmp`, `/private/tmp`, `/var/folders`, the OS tmpdir): a plain `git clone` OUTSIDE those counts as an install and runs the services, so there `WEB_ONLY=true` is the guard |
| `MARVEEN_SPAWN_BROKER` | The dashboard routes its four central tmux helper calls through a small spawn broker process, so the dashboard's main process does not start each tmux child itself. `off` = the broker does not start, every such call runs directly from the dashboard process, as before the broker (useful for troubleshooting or stepping back). Any other value or unset = the broker is used. **Read from the process environment only**, like `WEB_ONLY`; a `.env` line has no effect, there is no dotenv. It is read when the broker starts, so a change needs a dashboard restart |
| `MXD_DASH_SOCK` | marveen-mxd's dash.sock path. **The other way round: read from the `.env` file only** (per call), never from the process environment; without it the platform default, the live socket. A test instance sets it in its own `.env` |

---

## Related Documents

- [Vault and Encryption](vault.md)
- [MCP Configuration](mcp-config.md)
- [Scheduled Tasks](scheduled-tasks.md)
- [Security Model](security.md)
- [Migration](MIGRATION.md)
