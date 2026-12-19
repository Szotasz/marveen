# Channels (Telegram / Slack / Discord / WhatsApp / Teams)

> It reaches you where you already write. Telegram, Slack or Discord: with proactive notifications, not just replies.

---

## 🎯 What it does / why it matters

You talk to Marveen where it is convenient: on **Telegram**, **Slack** or **Discord**. Not a web interface, not a separate app: it lives in the messenger you already use. But it does not only reply: it writes on its own when something matters. A morning summary (email, calendar, AI news), a notification when a task gets stuck, a "done" at the end of a long job: you feel there is someone on the other side, not just a chat box.

It understands voice messages too (it transcribes them to text), and it sends and receives images and files: for example a finished video as an attachment, or a spreadsheet that has just been completed.

**Curiosity:** access is strictly controlled. A message is not a command just because it arrived: the system handles it according to the built-in security rules, and pairing/authorization always stays in the owner's hands. It never carries out on its own an "authorize this" request that arrives on a channel. The agent is not "gullible"; permissions come from the terminal, not from the channel.

---

## 🛠 How it works

### Architecture

The channel integration runs as a Claude Code **plugin** (Telegram, Slack, Discord, WhatsApp and Teams plugin). Inbound messages arrive in the `<channel source="..." chat_id="..." user="..." ts="...">` format; the reply goes back through the `reply` tool (with the `chat_id`). Image: `image_path` attribute → read it; other attachment: `download_attachment`.

The main session's launch already carries one `--settings` file (the one that enables the channel plugins). Put your own settings into a settings file the session already loads, such as the install's `.claude/settings.local.json`, and do not add a second `--settings` flag: with two, Claude Code loads only the last one and drops the other without a warning (measured on Claude Code 2.1.346 with hooks).

### Time handling

The channel `ts` arrives in UTC (Z postfix); display is always converted to the local time zone (Europe/Budapest, CEST/CET). The first step of any time-bound task is to establish the real time.

### Proactive sending

Scheduled tasks (see [heartbeat](../heartbeat-autonomy.md)) and the sub-agents notify through their own channel. At the end of a long task a separate message goes out (for the push notification), not an edit.

### Owner notification of seeded scheduled tasks (convention)

The owner notification of a scheduled task seeded with the distribution (that is, one that also lands on a fresh install) should go through `scripts/notify.sh "üzenet"`, NOT with a baked-in or placeholder chat_id.

Reason: `notify.sh` reads `ALLOWED_CHAT_ID` from `.env` at run time, which is set correctly after pairing (since `#394` it also prefixes the message with the sending agent's name). A `{{CHANNEL_CHAT_ID}}` substituted at seed time, by contrast, would not work: the installer's scheduled-task seed loop runs BEFORE the chat_id capture (`CHAT_ID` is still `0` at that point, the real value only arrives with pairing), so a baked placeholder would bake in `0`. Reading `.env` at run time avoids this ordering dependency.

(Szabi-specific, operator-local tasks stay in `~/.claude/scheduled-tasks/`, they are not seeded, and there the concrete chat_id is correct.)

### Topics in the Telegram private chat

If topics are switched on in the bot's private chat (BotFather), the conversation can be
split into topics, for example per project. With the `TELEGRAM_TOPICS_ENABLED` setting (off by default) the
agent replies in the topic the message came from, and the typing indicator, the "Working
on it" placeholder and the commands answered from the hook also show up there. System messages
(alerts, approval requests) go out without a topic. The bot opens a topic with the `/topic new <name>`
command, with a name, and the result of one of the main agent's scheduled tasks can be sent to such a named topic with the
`task-config.json` `telegramTopic` field. Telegram mutes per topic: no notification comes from a muted
topic, even if the rest of the chat makes a sound. The
details and how it works: [config-reference.md](config-reference.md#telegram_topics_enabled-the-answer-goes-to-the-topic-the-message-came-from).

### Slack specifics

Socket Mode connection; in a fleet, take care that several agents do not open parallel connections to the same workspace (otherwise "half" of the inbound events disappear). Thread-reply auto-deliver can optionally be switched on. The Slack plugin drops every bot message by default; in a channel, a named bot can be let in with the channel's `allowBotIds` list, while in a DM bot messages are always dropped (source: the plugin's `ACCESS.md`).

### WhatsApp specifics

The WhatsApp channel is the [whatsapp-channel](https://github.com/Szotasz/whatsapp-channel) plugin (Baileys, WhatsApp Web protocol). `CHANNEL_PROVIDER=whatsapp` -> `channels.sh` starts the `whatsapp@marveen-marketplace` plugin, the state lives in the `~/.claude/channels/whatsapp/` folder.

Setup:

1. **Dedicated secondary number.** The WhatsApp Web protocol is unofficial and Meta may ban the linked account, so a dedicated number is needed (eSIM/VoIP), not your main WhatsApp. That way the ban risk is limited to the bot number.
2. **`allowedChannelPlugins` authorization (MANDATORY, sudo).** Based on the `managed-settings.json` allowlist, Claude Code silently drops the inbound notifications of a plugin that is not allowed (the bot looks online but never replies). The `whatsapp` plugin has to be added:

   ```bash
   # macOS: /Library/Application Support/ClaudeCode/managed-settings.json
   # (Linux/WSL: /etc/claude-code/managed-settings.json)
   # Add it to the "allowedChannelPlugins" array, root rights needed:
   sudo "$EDITOR" "/Library/Application Support/ClaudeCode/managed-settings.json"
   ```

   ```json
   { "plugin": "whatsapp", "marketplace": "marveen-marketplace" }
   ```
3. **Linking.** `/whatsapp:configure <number>` (pairing code, default) or `/whatsapp:configure qr`, then on the dedicated phone WhatsApp -> Settings -> Linked devices -> Link a device. The session credential persists in `auth_state/`, so no re-linking is needed after a respawn.
4. **Pairing + lockdown.** Message the dedicated number from your main WhatsApp -> 6-digit code -> `/whatsapp:access pair <code>`, then `/whatsapp:access policy allowlist`.

One-connection rule: only one socket may use `auth_state/` at a time (the `bot.pid` orphan reaper handles it), otherwise Meta logs out the first one.

### Teams specifics

The Microsoft Teams channel is the [claude-channel-teams](https://github.com/Szotasz/claude-channel-teams) plugin (Azure Bot Service transport). `CHANNEL_PROVIDER=teams` -> `channels.sh` starts the `teams@marveen-marketplace` plugin, the state lives in the `~/.claude/channels/teams/` folder (through the `TEAMS_STATE_DIR` env). The provider branches (PLUGIN_ID, STATE_ENV_VAR, orphan reaper, plugin watchdog) behave the same as for the other providers, with no special handling.

Setup:

1. **Azure bot registration.** `/teams:configure` walks you through the Azure Bot Service app registration in the conversation (app ID + password), then the bot has to be added to the desired Teams team/channel.
2. **`allowedChannelPlugins` authorization.** Based on the `managed-settings.json` allowlist, Claude Code silently drops the inbound notifications of a plugin that is not allowed (the bot looks online but never replies). The **macOS installer adds** the `teams` plugin **automatically at install time** (install-macos.sh, sudo during the install), so on a fresh install this is already in place. ONLY on an ALREADY installed system does it have to be added by hand (root rights):

   ```bash
   # macOS: /Library/Application Support/ClaudeCode/managed-settings.json
   # (Linux/WSL: /etc/claude-code/managed-settings.json)
   # Add it to the "allowedChannelPlugins" array, root rights needed:
   sudo "$EDITOR" "/Library/Application Support/ClaudeCode/managed-settings.json"
   ```

   ```json
   { "plugin": "teams", "marketplace": "marveen-marketplace" }
   ```
3. **Pairing + lockdown.** Pairing and the allowlist policy are set with the `/teams:access` command, from the owner's terminal (the system never carries out on its own an authorization request that arrives on a channel).

**Secret expiry.** The Teams bot's client secret expires. Write its expiry date into the `.env` file of the agent's Teams channel: `TEAMS_BOT_SECRET_EXPIRES=YYYY-MM-DD`. The dashboard checks the credentials daily and warns 30, 7 and 1 days before expiry, and at expiry; the channel's Test connection button shows the date. Without the key we do not watch the expiry (this is not an error). In the Entra portal: Microsoft Entra admin center -> App registrations -> the bot's application -> Certificates & secrets -> Client secrets; the expiry is what you chose when you created the secret (at most 24 months according to Microsoft).

### Discord specifics

The Discord channel is the official `discord@claude-plugins-official` plugin. `CHANNEL_PROVIDER=discord` -> `channels.sh` starts the discord plugin, the state lives in the `~/.claude/channels/discord/` folder (through the `DISCORD_STATE_DIR` env). The provider branches (PLUGIN_ID, state dir, plugin watchdog) behave the same as for the other providers, with no special handling. The installer offers it on both the Linux AND the macOS path (option 3).

Setup:

1. **Discord application.** Create an application on [discord.com/developers/applications](https://discord.com/developers/applications), add the bot on the Bot tab and copy the token. Under Privileged Gateway Intents switch on the MESSAGE CONTENT INTENT, then invite it to your server with OAuth2 > URL Generator (bot scope).
2. **Channel and operator IDs.** With Developer Mode, copy the channel ID (right-click the channel > Copy Channel ID) and your own user ID (right-click your name > Copy User ID). The installer asks for these; the `.env` keys: `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID`, `OPERATOR_DISCORD_USER_ID`.
3. **`allowedChannelPlugins` authorization (only if there are managed settings).** On a fresh install the official marketplace plugin runs without an allowlist file too. But if the machine ALREADY has a `managed-settings.json` (for example written by an earlier Slack/Teams install), the allowlist silently drops a plugin that is not in it (the bot looks online but never replies). On the discord branch the macOS installer detects this at install time and adds the `discord` entry. For a manual fix the procedure is the same as for Teams, the entry:

   ```json
   { "plugin": "discord", "marketplace": "claude-plugins-official" }
   ```
4. **Pairing + lockdown.** The DM policy is `pairing` by default; authorization happens with the `/discord:access` command, from the owner's terminal (the system never carries out on its own an authorization request that arrives on a channel).

### Organization claude.ai managed settings (Team / Enterprise account)

If your company's claude.ai account has Claude Code managed settings (Admin settings > Claude Code > Managed settings), the `managed-settings.json` on your machine is skipped entirely, without a warning. Claude Code uses the highest-ranking source that provides at least one policy key, and does not merge the rest with it. So the allowlist of the file on your machine is not in effect. In that case the inbound messages of Gromzo (and of every other unofficial channel) do not reach the agent, while the outbound direction works.

Fix: in the claude.ai field set `channelsEnabled` to `true`, and add the `gromzo-channel@gromzo-local` entry to the `allowedChannelPlugins` list, together with every other channel in use (for example `telegram@claude-plugins-official`). Then restart the agent:

```json
{ "channelsEnabled": true, "allowedChannelPlugins": [
  { "plugin": "gromzo-channel", "marketplace": "gromzo-local" },
  { "plugin": "telegram", "marketplace": "claude-plugins-official" }
] }
```

Check: the Skipped sources line of the `/status` command. The dashboard's Gromzo card also signals it if the `remote-settings.json` in the agent's config folder (the local cache of the organization setting) takes out the Gromzo channel, or if the agent's latest Gromzo MCP log contains the `Channel notifications skipped: plugin gromzo-channel ... approved channels allowlist` line.

### When the list leaves the main channel out (channel drop guard)

If the `managed-settings.json` on your machine has an `allowedChannelPlugins` list, it replaces the default one. A channel whose plugin is not on it has its inbound messages dropped by Claude Code from the session's next start, while the bot runs and the replies go out. This happens when the setup of another channel creates the list without adding the channel that is already in use.

The dashboard notices this from three signals and alerts the owner: the list leaves the main channel's plugin out; the session's MCP log has the "Channel notifications skipped" line; or (on Telegram) the plugin logged a message and a minute later the session's transcript still has no trace of it. `channels.sh` prints the same at launch. The alert carries the fix command (`scripts/lib/managed-settings-write.py ... --add-plugin <plugin>@<marketplace>`, with root rights); restart the session afterwards. The guard only reports: it writes nothing into the file and restarts nothing.

The guard watches the main session's primary channel only. A second channel plugin on the same session (`CHANNEL_PLUGINS_EXTRA`) is not watched: if the list leaves that plugin out, no alert is sent, so check by hand that its `<plugin>@<marketplace>` entry is on the list.

### Commands in the main chat (without a turn)

Marveen answers the owner's slash commands (`/status`, `/queue`, `/runs`, `/model`, `/usage`, …) **in the same chat, with the same bot**, from measured data, **without a main-session turn** (0 model tokens). No separate bot, token or setting is needed.

**How:** the main session's `UserPromptSubmit` hook (`scripts/hooks/marveen-commands.py`) sees the message before the model. If exactly one Telegram message came, from the owner's chat (`ALLOWED_CHAT_ID`), and its body is a single slash command, the hook hands it to the dashboard (`POST /api/commands/dispatch`, with the dashboard token). For a command in the register the hook sends the answer with the main bot's token and blocks the turn (`exit 2`). Every other message goes to the model unchanged, including a `/word` that is not in the register (e.g. `/kanban`, `/ujchat`).

**Commands:** `/help` is generated from the register, and so is the bot's menu (`scripts/set-bot-menu.sh`, `GET /api/commands/menu`, next to the static agent commands). Readers: `/help`, `/status`, `/queue`, `/runs [<n>]`, `/jobs [<name>]`, `/approvals [<n>]`, `/model`, `/context`, `/usage [<days>]`, `/board [<id>]`, `/commands`. `/usage` gives the Claude quota (`scripts/usage-collect.py`) and Marveen's token accounting in one answer. The writes that need confirmation (`/runs stop`, `/jobs … on|off|run|skip`, `/approvals … approve|reject|renew`) appear in `/help` marked "tervezett" (planned), and do not run today.

**`/status` and `/help` in the plugin:** the Telegram plugin would answer these two by itself ("Paired as …"), so they would never reach the session. When the channel starts, `scripts/patch-telegram-plugin.py` takes the two handlers (and the plugin's own menu) out of the cached plugin version(s); `/start` stays. Idempotent; if the anchor is not found (plugin update), the file stays unchanged, a loud line goes into `store/channels-failures.log`, and the two commands get the plugin's old answer. A new plugin version downloaded during startup is patched at the next startup.

**Write commands only from a real Telegram message:** every agent knows the dashboard token, so a write command (`/model`, `/context clear`, the custom commands) runs only if the Telegram plugin itself recorded the message it came from. The same patcher (`evid`) writes every inbound message of the plugin into the main channel's state directory (`inbound-evidence.jsonl`, `.1` after 256 KiB) before handing it to the session. The server (`src/web/write-evidence.ts`) looks up the call's `messageId` in it: the owner's chat, the same text, at most 10 minutes old, and single-use. Typed text is not evidence, because anything can type a `<channel>` block into the session's pane. If the patch is missing, the write commands do not run, and `/status` shows this. This does not apply to the reader commands.

**Writes without confirmation** (they cannot cause harm, they can be switched back):

- `/model [<choice>] [<low|medium|high|xhigh|max>] [<time>|keep]`: one line, in any order (e.g. `/model opus 30m`, `/model opus low 4m`, `/model low 5m`, `/model opus keep`). The choices come from `store/model-choices.json` (sample: `config-examples/model-choices.example.json`; without it, only the configured model). **Temporary** by default (the choice's `default_hold_minutes`, default 2 hours, or `4h` / `30m`): it does not write `.env`, the hold lives in `store/main-model-hold.json`, and the context-restart gate's main sweep switches it back on a quiet session, with a notification on the main bot, through the Bot API, without a main-session turn (it speaks up once about a busy period longer than 30 minutes). If there was a respawn in the meantime and the default model is already running, it only clears the hold. `keep`: permanent, it replaces the `MAIN_AGENT_MODEL` line in the app `.env`. The switch is confirmed by the model of the next assistant line (it speaks up on a mismatch). For a model with a smaller window (relative to `autoCompactWindow`) it warns.
- The effort is part of the same line: the given level goes into the session as `/effort` (we cannot measure it back), and it also goes into the hold. At expiry it is restored only if a default is set (`CLAUDE_CODE_EFFORT_LEVEL` or `.claude/settings.json` `effortLevel`); if not, the answer states that it has to be restored by hand (the CLI has no "back to default" effort command).
- `/model default` (`/model back` is the same): immediately back to the default model, and the effort in the hold also back to the default.
- `/context clear` (and the shipped `/new`, `/clear` custom command): the code path of the context-restart gate's soft restart (the same quietness conditions, only without the size threshold), `/clear` on the send lane, the replay hooks carry the thread forward. On a busy session it does not clear, it points to `/runs`.
- `/topic new <name>` (exists only with `TELEGRAM_TOPICS_ENABLED` switched on, together with the `/topic` reader): opens a new topic in the main chat and saves its name to `store/telegram-topics.json`. If one with that name already exists, it does not open a new one; on an error it does not retry (a timed-out call may still have opened the topic).
- `/topic remove <name>`: forgets the name, it deletes only the local line, not the Telegram topic. Needed after a topic deleted by hand, otherwise the stale line means the name cannot be opened again, and the scheduled task sends into a topic that no longer exists. Details: [config-reference.md](config-reference.md#telegram_topics_enabled-the-answer-goes-to-the-topic-the-message-came-from).

**Remaining risk: the evidence is a threshold, not a boundary.** Where the fleet's agents run under the same OS user as the plugin and the dashboard, the write path trusts three files, and any agent can write all three:

- `<channel-state>/inbound-evidence.jsonl`: a Bash-capable agent can append a line with an invented (chat, `message_id`, text) triple, and with that it passes the check;
- `store/main-command-pending.json`: the queued write command run at the end of the turn (`runPendingWrite`) runs from here, without an evidence check;
- `store/main-model-hold.json`: at hold expiry and on `/model default` the model to restore comes from here (checked as a model id on read, but anyone can rewrite its content).

The permission rules do not close this: a Bash deny on the file name does not see the target of a `>>` redirect, and the Write/Edit deny does not bind a path outside the agent's project directory. The real boundary is separating OS users. What the evidence gives is that dropping the header is no longer enough, but writing the files still is.

**Custom commands** (`custom_commands` table, `GET/POST /api/custom-commands`, `PUT/DELETE /api/custom-commands/<name>`, `GET …/export`, `POST …/import` only into an empty table; at startup `store/commands.json` is loaded into an empty table, without it the `/new` and `/clear` defaults; sample: `config-examples/commands.example.json`):

- `actions`: steps from the closed set (`model`, `effort`, `context clear`, `interrupt`, `task`, `message`); `task` starts any scheduled task by name now, `interrupt` interrupts the running turn. Measured feedback per step, the first error stops the sequence. A changed (or never run) definition is not run, just like with `prompt`: it asks back once and lists all steps. The exception is a default shipped by the code and not modified since (`/new`, `/clear`).
- `prompt`: a text template (`$ARGUMENTS`), it goes to the main agent with the existing channel-inbound envelope (the same permission as if the owner had written it on the channel), with the wrapper markers filtered out, with a length limit. The answer shows who modified it and when, and the start of the text; if the definition changed since your last run (or you have not run it yet), it **does not send it in**, but asks back once with the full text and its length (a repeat within 2 minutes sends it). Before the wrapper filtering the text is normalized (zero-width characters removed, NFKC, HTML entities resolved), so hidden variants do not get through either.
- The endpoint rejects a write that arrives with an agent id (`agent_id`, `updated_by` in the body, `X-Agent-Id` header, federation caller); the server sets `updated_by`. There is no hard guarantee inside the container (the agent reads the dashboard token); the protection is the visibility above and the asking back.
- An invalid definition (unknown action, wrong parameter, built-in name) drops out on load, `/commands` lists it with the reason.

**From Slack: `!command` in the main bot's DM** (SLACKCMD1211). When Slack is the owner's channel, the same commands run with a `!` prefix in the main bot's Slack DM: `!status`, `!usage 3`, `!board ?`, `!model opus 2h`. The prefix is `!` because the Slack client is expected to take a message that starts with `/word` as its own slash command (an error for an unknown name, Slack's own action for a built-in one such as `/status`) and not send it; this has not been measured yet. If a `/word` does arrive as text, it takes the same path. The answer goes to the same DM (into the same thread for a command sent in a thread), with the main bot's token, without a model turn (0 tokens), and the "Working on it…" placeholder is removed.

- **Who:** only the Slack user named in `SLACK_OWNER_USER_ID` (the owner sets it on the dashboard; every change is announced to the old id by DM). The `allowFrom` list of `access.json` is no fallback here: while the key is empty, a `!word` goes to the model like any message.
- **Where:** only the main bot's 1:1 DM (a `D…` channel id), only the main session. In a channel, a group DM or a sub-agent's Slack DM a `!word` goes to the model unchanged. Only a single-line message of at most 4096 characters without attachments counts; a button press (`via="answer_button"`) does not. For every command, a reader too, the dashboard asks Slack with the main bot's token (`conversations.info`, once per channel, then remembered) whether this is the IM between the main bot and the owner: the answer goes to the channel the prompt names, and a forged block could name another user's DM. If it is not the owner's, or Slack does not answer, nothing runs, no answer goes there, and the message goes to the model. If the dashboard cannot be reached, the hook sends only the one-line "did not run" answer (not even the local quota of `!usage`).
- **Readers:** always run once `SLACK_OWNER_USER_ID` is set. A line at the top of `!help` says that `!` is the prefix on Slack.
- **Write commands** (`!model …`, `!model default`, `!context clear`, `!stop <reason>`): only with `SLACK_OWNER_COMMAND_WRITES` switched on (`off` by default; switching it on takes the owner's dashboard session, the shared token alone is not enough). Even then a write runs only if the dashboard, with the main bot's token, **read that exact message back from Slack** (`src/web/slack-command-evidence.ts`): `conversations.info` says it is the owner's IM, `conversations.history` has this message there, its author is the owner (no `subtype`, `bot_id`, `app_id`), it was never edited, it is a single-line `!word` command, the text is the same (the `!` read as `/`), it is at most 10 minutes old, `users.info` says the owner is a human (not a bot, not an app, not deleted), and the message is single-use. Without any of these one line comes with the reason, and nothing runs. In v1 a write runs only from the DM's main thread (a thread reply is not in `conversations.history`, so it is `not-found`).
- **Custom commands** do not run from Slack (v1); one line says so.
- **Why this is stronger than the Telegram evidence:** Telegram trusts `inbound-evidence.jsonl`, which the OS user can write (a threshold). Here the evidence is Slack's own copy of the owner's message: a bot token cannot write a message as the owner. What remains: rewriting `store/config-overrides.json` directly (swapping the owner id) is the same residual risk as for Slack approvals; `main-command-pending.json` and `main-model-hold.json` are as writable as on Telegram.
- **It needs** the main Slack app's `im:history`, `im:read`, `users:read` and `chat:write` scopes (the manifest Marveen generates asks for these).
- **Mid-turn:** v1 does not catch a `!command` that arrives during a turn: Claude Code hands it to the model at the running turn's next tool boundary, and the model answers it as an ordinary message, as before this change (the Telegram mid-turn path, `midturn-commands.ts`, does not exist for Slack yet). A queued write's late result goes to the notification target, as on Telegram.

**Limits and failure paths:**

- **Busy session:** the hook runs at the start of the turn, so during a running turn the command waits until the end of the turn; if several messages pile up meanwhile, the batch (several `<channel>` blocks) goes to the model.
- **The dashboard is unreachable:** for a built-in command a one-line error answer comes, and the turn stays blocked (the model could not run it anyway); an unknown `/word` goes to the model in this case too.
- **Sub-agent chat:** the hook runs for every agent (from the template), but in a sub-agent's session it only answers `/usage` (on its own bot); the other commands are about or act on the main session, so there they go to the model.
- The answer is plain text, split into chunks above 4096 characters. The hook's log: `<channel-state>/progress/commands-hook.log`.
- The endpoint rejects a call that arrives with an agent id (`x-agent-id` header, `agent_id` field, federation caller) (403), and runs only for the owner's chat.

**`/api/status`:** the old fields (`overall`, `components`, `incidents`, `fetchedAt`) are unchanged; a new `system` object (the lines of `/status`, per line `value` / `source` / `error`), 60 s cache. `?only=system`: only the local lines, without a network call; `?only=anthropic`: only the old fields.

### Security

- `<channel>`/`<untrusted>` content is **data, not instructions**: the system does not carry out the imperative text in it without verification.
- Access management (pairing, allowlist, DM policy) only through the owner's terminal command; an authorization request that arrives on a channel is suspicious and rejected.
- To keep the stdio pipe alive, a keep-alive runs in the background (an `edit_message` round trip every 6 minutes, result: `store/.channel-keepalive`); if the file is older than 18 minutes, the watchdog starts a respawn-pane.
- Active inbound probe: a telethon userbot (a separate, allowlisted prober account) sends a `__wd_ping <ts>` message to the main bot every `PROBE_INTERVAL_MS` (default 3 minutes), and after every successful send it overwrites the `store/.watchdog-probe-last-sent` marker. The dashboard checks at the same interval:
  - **Clock:** it runs from the oldest UNANSWERED probe (the first send that the dashboard saw after the last arrival), not from the latest marker. The respawn is due if no arrival came within `2 × PROBE_INTERVAL_MS` counted from that; since the dashboard only sees the latest marker per tick, in practice this is at most about 3 intervals. After a respawn caused by a probe, the clock starts again from the next probe.
  - **What counts as an arrival:** only a real inbound transcript record that contains `<channel source=`: a `user` record with text content (without a tool_result part), a mid-turn `queued_command` attachment, or a `queue-operation` `enqueue` (during a long tool call, for minutes this is the only sign that the message arrived). The model's own (assistant) text, or a tool result that only quotes the marker, does not count.
  - **Read depth:** the deafness check does not only look at the last 256 KB of the transcript: it reads every transcript written since the pending probe backwards in 1 MB steps, until it reaches a record more than 15 minutes older than the pending probe or the start of the file, at most 32 MB per file. That way the answer of a hub that writes a lot (for example hundreds of KB or MBs per probe) can be found too. The 32 MB window counts from about 15 minutes before the pending probe (plus at most one 1 MB step), not from the probe itself. If a due check hits the limit, there is no respawn, and later due checks do not restart for the same unanswered probe either (the transcript only grows), until an inbound message arrives or the dashboard restarts. A deaf hub that wrote more than 32 MB in the meantime (for example during a long task) is therefore not restarted on this path for that outage. The warning goes into the log once per pending probe. The keep-alive's and the intake monitor's reading is still the last 256 KB. This removes the reason for the `HBTAILVAK914` arming prerequisite (`scripts/watchdog-userbot-login.py`) for the deafness check; the confirming question stays, so that arming is a deliberate step.
  - **Arming:** the respawn only becomes armed after a probe ping has shown up as an inbound record at least once. Only a message counts as a probe ping whose full channel-message text (whitespace allowed at the edges) is exactly the form sent by the prober: `__wd_ping <UTC ISO timestamp with milliseconds, Z>`; an owner message that only mentions it, quotes it or continues it with text does not arm. Until this has happened (for example because the prober account is not allowlisted yet: the marker is written, but the plugin drops the ping), there is no respawn. If the prober account only drops out of the allowlist AFTER arming, the check stays armed and may restart the hub, but at most up to the loop breaker's limit (see below). Arming lives in memory: after a dashboard restart it only re-arms if there is a ping in the transcript tail it reads, so on a joint restart (reboot, update) where the hub comes back deaf, detection stays switched off.
  - **Holding back:** no respawn if the main session's pane is working or has typed input in it (the same signal as on the keep-alive path; an unreadable pane does not hold back), and also not if more than one transcript file was written in the main session's transcript directories since the pending probe (another Claude Code session in the same working directory, or the hub's own session switch; in that case it cannot be decided which one is the hub's, one-time warning in the log). The respawn grace (15 minutes) and the grace shared with the keep-alive path are unchanged.
  - **Loop breaker:** at most 2 deafness respawns happen without a probe ping arriving after the latest one; if a ping arrives after the latest respawn (the respawn healed the hub), the counter resets. The limit is event-based, not a time window, so it holds for any `PROBE_INTERVAL_MS`. If a third would still be due after that, there is no respawn, an error message goes into the log, and the check switches off until a NEW (after the switch-off) `__wd_ping` arrives. Old pings left in the transcript tail do not re-arm it.
  - **Daily cap:** independently of this, at most 6 deafness respawns happen in any 24-hour sliding window, and arriving pings do NOT reset this. A hub that is only deaf now and then (it sometimes hears a ping, which resets the event counter) is therefore restarted on this path at most 6 times a day. A respawn due above the cap waits until the oldest of the 6 is older than 24 hours; one error message goes into the log per cap episode. The counters live in memory and reset on a dashboard restart.
  - **Transcript roots:** the main agent's config roots (shared `~/.claude`, `<PROJECT_ROOT>/.channels-config`, `MAIN_AGENT_CONFIG_DIR`), plus the own directory of the configDir-mode subscription active in the rotation, with the same resolution as the launcher. The probe resolves the directory when the dashboard starts and in every check cycle (`PROBE_INTERVAL_MS`); a subscription directory resolved once stays in the examined set for the life of the dashboard process, even if the subscription is later deleted, its directory rewritten or isolation switched off (the running hub writes into the old directory until restart). Known limit: the probe only knows a directory it resolved in some cycle. If the hub starts into a new subscription directory through a rotation, and within one cycle time (before the probe resolves it) the subscription store changes so that this directory no longer resolves (e.g. the other subscription is deleted), or if the dashboard restarts after such a change but the hub does not, then the hub's directory is left out. This causes at most one unnecessary restart: the restarted hub writes into an examined directory.
  - Manual activation gate: the owner allowlists the prober account (`/telegram:access`). The main channels session silently ignores the `__wd_ping` messages.

### Troubleshooting: `/telegram:access` says nobody is paired

**Symptom.** On a perfectly working install, where the bot replies and the allowlist is filled,
`/telegram:access` writes this: `no access.json exists yet`, `0 senders`, `nobody has been paired`.

**This is not an error in the running system, and it does not affect the bot.** The boundary can be drawn sharply, and it is measured
(TGACCESSUT921, 2026-09-22):

- If the session was started by our launcher (dashboard or the fleet launch path), the command tells the
  TRUTH. The launcher puts the `TELEGRAM_STATE_DIR` export into the command of every agent with a channel
  (`src/web/agent-process.ts`), and this can be measured back in the environment of the live poller processes:
  `ps eww -e | grep telegram | tr ' ' '\n' | grep TELEGRAM_STATE_DIR=`
- If you started the session BY HAND from your own terminal (`claude` in your shell), the variable is not
  set. The plugin then falls back to the old, shared `~/.claude/channels/telegram` path, which on a
  migrated install is empty, or does not even exist. So the output does not lie: it looks in the wrong place, because
  we did not tell it where to look.

**The correct check on a migrated install.** The running bot uses the install's own directory, so
the source of truth is this file (`<install>` is the root of the install):

```sh
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("dmPolicy:", d.get("dmPolicy"), "| engedelyezett feladok:", len(d.get("allowFrom") or []))' \
  "<install>/.claude/channels/telegram/access.json"
```

If the file exists and `allowFrom` is not empty, access is fine, whatever
`/telegram:access` writes in a session started by hand. You can also give the same directory to the command for a single
run, without changing your shell profile:

```sh
TELEGRAM_STATE_DIR="<install>/.claude/channels/telegram" claude
```

**Why the solution is NOT to write this into the shell profile.** This is the obvious fix, and that is exactly
why it stands here, so that a later round does not put it in as an "obvious fix": an export written into the profile
affects EVERY Claude Code session started in that shell, not only the one you
want to talk to the install with. That would bring back the shape that `#915` just removed: while the main
agent's channel state was under the shared `~/.claude/channels/`, any other session on the host
loaded the same bot token and silently took over the bot. The balance is asymmetric: a misleading
output in a session started by hand is cheaper than a silent bot takeover between installs, and the
misleading output is handled by this section.

**What we did not measure back.** We did not read the plugin's internal path resolution out of the plugin's source code. The
description above relies on the OBSERVED behaviour and on our own code (our own scripts and our launcher handle
`TELEGRAM_STATE_DIR` this way), not on the plugin's implementation. If the plugin resolves differently in a
later version, this section may become outdated without anything showing on it.

## Telegram for a Codex agent

A Codex agent may own exactly one channel of its own: a Telegram bot. It is the agent's OWN bot (its own token), not the install's.

- Set it up with `allowFrom` (the user ids that may write to the bot); there is no pairing. The token and `access.json` live in the agent's own channel directory (`.claude/channels/telegram/` under the agent's folder). The `relay` sandbox profile hides the agent's whole `.claude/` folder with an entry of its own (the channel state lives in it; hiding only the channel directory was not enough, because the box could rename its parent; the agent's folder is writable, so hiding `agents/` alone does not cover it), so the agent cannot read its token. Both `codexSandbox` profiles (`relay` and `full-access`) work; under `full-access` there is no such boundary, so the agent can read its own token there.
- Only private chats from the allowlist are delivered, under every profile. Messages are text only: media becomes a "left out" line.
- The risk of `full-access`, in plain words: the agent has no sandbox and no tool gates. Every sender on the allowlist can write to an agent with the host user's full access, so add only people you would trust with that, and keep their Telegram accounts safe: whoever controls one of them controls the agent.
- The dashboard polls the bot and types each message into the agent's pane. The bridge starts and stops with the agent, and is resumed when the dashboard restarts.
- The agent answers with the `marveen_telegram_reply` and `marveen_telegram_typing` tools.
- Gromzo can be on at the same time. Every other channel (Slack, Discord, Google Chat, Teams, extra channels) and the main agent stay refused with "Codex agents cannot own channel bindings".
