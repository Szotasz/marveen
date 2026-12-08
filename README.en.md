# Marveen

**Magyar:** [README.md](README.md)

![Marveen Banner](banner.png)

[![Node.js](https://img.shields.io/badge/Node.js-20+-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite](https://img.shields.io/badge/SQLite-FTS5+Vector-003B57?logo=sqlite&logoColor=white)](https://www.sqlite.org/)
[![Claude Code](https://img.shields.io/badge/Claude_Code-Anthropic-D97757?logo=anthropic&logoColor=white)](https://claude.ai/code)
[![Ollama](https://img.shields.io/badge/Ollama-nomic--embed-000000?logo=ollama&logoColor=white)](https://ollama.com/)
[![Telegram](https://img.shields.io/badge/Telegram-Bot_API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots)
[![Slack](https://img.shields.io/badge/Slack-Socket_Mode-4A154B?logo=slack&logoColor=white)](https://api.slack.com/)
[![GitHub stars](https://img.shields.io/github/stars/Szotasz/marveen?style=social)](https://github.com/Szotasz/marveen)

> Your AI team that keeps working while you sleep.

Marveen is an AI assistant framework built on Claude Code. You can build your own AI team that talks to you on Telegram, Slack or Discord, works on its own, and also works together.

Marveen is a self-hostable **agent harness** for Claude Code: it runs a team of AI agents, each with its own chat channel (Telegram, Slack or Discord), persistent memory, scheduled tasks, and MCP tools, lets them delegate work to one another, and gives you a web dashboard to watch and steer them.

## Features

- **AI Team**: Several agents, each with its own channel (Telegram, Slack or Discord), personality and memory
- **Mission Control**: Web dashboard (http://localhost:3420) for managing the team
- **Inter-agent communication**: Agents can delegate tasks to each other
- **Schedules**: Cron-based tasks run automatically
- **Kanban**: Task board with AI auto-breakdown; Jira-like views: swimlanes (grouping by assignee or priority), per-column WIP limit, stuck-card marking (card-aging), subtask nesting and a card editor
- **Heartbeat**: Quiet background monitoring that only speaks up when something matters (calendar, email, kanban)
- **Memory**: Hot/Warm/Cold tier system with hybrid search (FTS5 + vector) and a graph view
- **MCP Connectors**: Gmail, Calendar, Drive, Notion, Slack and other services
- **Skills**: Reusable capabilities for the agents
- **Self-learning**: Agents automatically learn from their work and create skills

## 📚 Documentation

Detailed, per-feature descriptions are in the [`docs/`](docs/README.md) folder. Each page takes two angles: 🎯 *what it does / why it matters* + 🛠 *how it works*.

| Feature | Page |
|---------|-----|
| Heartbeat + gradual autonomy | [docs/heartbeat-autonomy.md](docs/heartbeat-autonomy.md) |
| Memory system (FTS5 + vector + RRF) | [docs/memory-system.md](docs/memory-system.md) |
| Kanban (auto-breakdown, swimlane, WIP limit, card-aging) | [docs/en/kanban.md](docs/en/kanban.md) |
| Agent fleet + inter-agent | [docs/en/agent-fleet.md](docs/en/agent-fleet.md) |
| Federation (connecting several instances, with a dashboard menu) | [docs/en/federation.md](docs/en/federation.md) |
| Skill-factory (self-learning) | [docs/skill-factory.md](docs/skill-factory.md) |
| Channels (Telegram / Slack / Discord) | [docs/en/channels.md](docs/en/channels.md) |
| Printing-press CLIs | [docs/printing-press-cli.md](docs/printing-press-cli.md) |
| Skool CLI | [docs/skool-cli.md](docs/skool-cli.md) |
| connectors.hu | [docs/connectors-hu.md](docs/connectors-hu.md) |
| Vault & encryption | [docs/en/vault.md](docs/en/vault.md) |
| Dream-engine | [docs/dream-engine.md](docs/dream-engine.md) |
| Background tasks | [docs/background-tasks.md](docs/background-tasks.md) |
| Scheduled tasks | [docs/scheduled-tasks.md](docs/scheduled-tasks.md) |
| Migration (to another machine) | [docs/en/MIGRATION.md](docs/en/MIGRATION.md) |
| Conversation continuity | [docs/conversation-continuity.md](docs/conversation-continuity.md) |
| Channel reply-guard | [docs/channel-reply-guard.md](docs/channel-reply-guard.md) |
| Telegram progress indicator | [docs/telegram-progress-indicator.md](docs/telegram-progress-indicator.md) |
| Slack progress indicator | [docs/slack-progress-indicator.md](docs/slack-progress-indicator.md) |
| New assistant onboarding | [docs/onboarding-uj-asszisztens.md](docs/onboarding-uj-asszisztens.md) |

## Self-learning & Seeds

Agents automatically learn from their work: after a complex task or a recovery from an error, they write themselves a reusable skill (a recipe), and they patch existing ones in a targeted way. Skills load token-efficiently, on 3 levels (progressive disclosure). Fleet-wide skills and scheduled tasks spread to every install from the `seed-skills/` and `seed-scheduled-tasks/` folders (idempotent: existing customizations are not overwritten).

→ **Details:** [docs/skill-factory.md](docs/skill-factory.md)

## Memory system

Every agent has its own layered memory (hot / warm / cold / shared), stored in SQLite. Search is hybrid: FTS5 full-text + semantic vector (Ollama `nomic-embed-text`), fused with RRF. Memories go through salience decay (old, unused items fade, but are never deleted), and a daily log is written every evening. The `PreCompact` hook automatically saves important decisions before the context is compacted. The dashboard also has a graph view.

→ **Details:** [docs/memory-system.md](docs/memory-system.md)

## Installation

### macOS / Linux

```bash
cd ~
git clone --branch main https://github.com/Szotasz/marveen.git
cd marveen
./install.sh
```

By default the dashboard starts on port 3420 (`http://localhost:3420`). To set a custom port:

```bash
./install-linux.sh --port 3421   # or: WEB_PORT=3421 ./install-linux.sh
```

### Windows (WSL)

```powershell
irm https://raw.githubusercontent.com/Szotasz/marveen/main/install-windows.ps1 | iex
```

Or manually:
```powershell
git clone --branch main https://github.com/Szotasz/marveen.git
cd marveen
.\install-windows.ps1
```

The Windows installer automatically sets up WSL (Windows Subsystem for Linux) and installs Marveen inside it.

> **If the PowerShell window closes / the installer does not get past the WSL+Ubuntu step:** open Ubuntu (Start menu → Ubuntu), then run the Linux installer directly in the WSL Ubuntu shell (bypassing the PowerShell wrapper):
> ```bash
> cd ~ && curl -fsSL https://raw.githubusercontent.com/Szotasz/marveen/main/install-linux.sh -o install.sh && bash install.sh
> ```
> This is the reliable route when the `wsl.exe`/Windows-claude environment gets tangled up.

### Docker (English)

Marveen also runs as a container with Docker Compose, on any Linux server with Docker:

```bash
git clone -b main https://github.com/Szotasz/marveen.git && cd marveen
docker compose up -d
docker compose logs marveen   # the dashboard link
```

The dashboard listens on the server's `127.0.0.1` only: connect with Marveen Bridge or an SSH tunnel, or use your own domain with automatic HTTPS (`MARVEEN_DOMAIN=... docker compose --profile tls up -d`). The setup wizard in the dashboard asks for the owner, the Claude login (`claude setup-token`) and the chat channel. Full guide: [docs/docker.md](docs/docker.md).

The installer walks you through the setup:
1. Checking and installing dependencies
2. Claude Code login
3. Creating a Telegram bot
4. Personal settings (the bot's name and the product/brand name)
5. Starting the services

### Branding (your own brand name)

The platform can be freely branded at install time. There are two **independent** settings:

| Setting | What it is | Default |
|-----------|-------|---------|
| `BOT_NAME` | The display name of the main agent (e.g. `MyAssistant`) | `Marveen` |
| `BRAND_NAME` | The name of the product / system in the dashboard header (browser title, sidebar, mobile top bar) | `BOT_NAME` |

The installer asks for both. If you just press Enter, everything stays `Marveen` (behavior is unchanged compared to existing installs). If you give a separate brand name, the whole interface and the OS service identifiers are created with it as well:

```bash
# Example: the agent is named "MyAssistant", the product "AcmeAI"
#   Mi legyen a botod neve? [Marveen]: MyAssistant
#   Mi a termék/márka neve? [MyAssistant]: AcmeAI
```

These keys appear in `.env` (see `.env.example`):

```env
BOT_NAME=MyAssistant
BRAND_NAME=AcmeAI
MAIN_AGENT_ID=myassistant   # internal agent identifier (ASCII slug of BOT_NAME)
SERVICE_ID=acmeai           # OS service identifier (ASCII slug of BRAND_NAME)
```

The installer derives the `MAIN_AGENT_ID` and `SERVICE_ID` values automatically; you rarely need to edit them by hand. If `BRAND_NAME` equals `BOT_NAME` (the default), `SERVICE_ID` equals `MAIN_AGENT_ID`, so the launchd/systemd unit names are byte-identical to an unbranded install: an in-place update does not break.

## Usage

### Dashboard
Open: http://localhost:3420

### Channel (Telegram, Slack or Discord)

During installation you can choose a channel provider (on both Linux and macOS). The default is Telegram.

#### Telegram (default)
Write to your bot on Telegram, and Marveen answers.

#### Slack (alternative)

The installer walks you through Slack setup automatically, but you can also set it up manually:

1. Create a Slack App on the [Slack API](https://api.slack.com/apps) page
2. Enable Socket Mode (Settings > Socket Mode > Enable)
3. Generate an App-Level Token (`xapp-...`) with the `connections:write` scope
4. Add the Bot Token Scopes (OAuth & Permissions): `chat:write`, `channels:read`, `files:write`, `files:read`
5. Install the App to your workspace: you get the Bot User OAuth Token (`xoxb-...`)
6. Invite the bot to the channel you want (`/invite @BotNev`)
7. Set these in the `.env` file:
   ```
   CHANNEL_PROVIDER=slack
   SLACK_BOT_TOKEN=xoxb-...
   SLACK_APP_TOKEN=xapp-...
   SLACK_CHANNEL_ID=C01234ABCDE
   ```
8. The Slack channel plugin is installed automatically: `slack@jeremylongshore/claude-code-slack-channel`


#### Discord (alternative)

The installer walks you through it (option 3 on both Linux and macOS), but you can also set it up manually:

1. Create an application on the [Discord Developer Portal](https://discord.com/developers/applications)
2. On the Bot tab, add the bot and copy the token
3. Privileged Gateway Intents: turn on MESSAGE CONTENT INTENT
4. OAuth2 > URL Generator: bot scope, then invite the bot to your server
5. With Developer Mode, copy the channel ID and your own (operator) user ID
6. Set these in the `.env` file:
   ```
   CHANNEL_PROVIDER=discord
   DISCORD_BOT_TOKEN=...
   DISCORD_CHANNEL_ID=...
   OPERATOR_DISCORD_USER_ID=...
   ```
7. The Discord channel plugin is installed automatically: `discord@claude-plugins-official`

Details (managed-settings allowlist, pairing): [docs/en/channels.md](docs/en/channels.md).

To switch channels, run `./install.sh` again or edit the `.env` file manually.

### Agents
Create new agents on the Team page. Each one has:
- Its own Telegram bot
- Its own personality (SOUL.md)
- Its own instructions (CLAUDE.md)
- Its own memory and skills

### Telegram bot profile picture

The installer automatically generates a pixel-art avatar and sends it to you on Telegram with the setup instructions. If you want a custom image:

1. Put the file at `agents/<AGENT_NEVE>/avatar.png` (png/jpg/jpeg/webp)
2. Restart the service (`./scripts/stop.sh && ./scripts/start.sh`)
3. The install flow sends the avatar to the Telegram chat again

**Setting it on your Telegram bot:**
1. Open the [@BotFather](https://t.me/BotFather) chat
2. Send the `/setuserpic` command
3. Pick your bot from the list
4. Send the image you received

You can also change the avatar on the dashboard (Team page): click the bot's card, pick one from the gallery or upload your own, and the system automatically sends it to the Telegram chat.

### Schedules
Setting up timed tasks and heartbeat monitors:
- List view, daily timeline and weekly view
- Task: always reports the result
- Heartbeat: quiet check, only notifies when something matters

### Vault & Encryption

The API keys, tokens and passwords of the MCP servers are managed by an encrypted Vault (AES-256-GCM); the master key is in the Keychain on macOS (file-based fallback on Linux). `.mcp.json` holds only `vault:SECRET_ID` references, so the plaintext keys are not left lying around readable. You can manage secrets on the dashboard's Vault page, and Scan & Import finds existing plaintext keys.

→ **Details:** [docs/en/vault.md](docs/en/vault.md)

### Agent monitoring

The `monitor_agents.sh` script gathers the tmux sessions of all running agents into a single `monitor` session; with iTerm2 Control Mode (`-CC`) each agent appears as a separate iTerm tab.

```bash
# Locally (on the machine where the agents run):
./scripts/monitor_agents.sh

# Remotely (from a laptop over SSH, with iTerm2):
ssh macmini -t "~/marveen/scripts/monitor_agents.sh"

# If a new agent started and you do not see it in the monitor: kill + restart:
ssh macmini "/opt/homebrew/bin/tmux kill-session -t monitor" && \
  ssh macmini -t "~/marveen/scripts/monitor_agents.sh"
```

The script automatically discovers the running `agent-*` and `marveen-channels` sessions. Deleting the monitor session does not affect the agent sessions: it only removes the linked-window references.

### Per-agent budget

In the CostOps configuration (`costops-config.json`) you can set a monthly budget per agent (`budgets`, `scope: "agent"`); prices come from `token_prices`, and the system does not estimate a model without a price, it marks it as unpriced. The `warning` and `hard` levels alert once a month. The `hard` level also only alerts: it does not stop or slow down the agent. If a month also has unpriced tokens, a separate alert goes out about them, once a month, because they are not included in the budget percentage.

### Remote access key enrollment

A helper that lets an operator enroll a single device's SSH public key with a tightly restricted `authorized_keys` entry, then hands back a copyable connection bundle. Each device carries its own revocation id (`marveen-remote:<uuid>`) so access can be replaced or removed per device.

Run it with the public key line as a single quoted argument:

```bash
npm run remote-enroll -- "ssh-ed25519 <base64 key> marveen-remote:<uuid>"
# optional flags:
npm run remote-enroll -- --host 203.0.113.10 --port 2222 "ssh-ed25519 <base64 key> marveen-remote:<uuid>"
```

The public key line must be exactly three fields (type, key, comment) with no `authorized_keys` options and no extra fields. Only `ssh-ed25519` keys are accepted, and the comment must be `marveen-remote:<uuid>` (uuid v4).

It appends (or replaces, when the same id is re-enrolled) this restricted line to the invoking user's `~/.ssh/authorized_keys`:

```
restrict,port-forwarding,permitopen="127.0.0.1:3420",permitlisten="127.0.0.1:1",command="/bin/false" ssh-ed25519 <base64 key> marveen-remote:<uuid>
```

`restrict` disables pty, agent, and X11 forwarding; the forced command is `/bin/false`; the only endpoint the key may open is `127.0.0.1:3420`, and the only one it may listen on is loopback port 1, which nothing uses (an sshd older than 7.8 does not know `permitlisten`; there the line is written without it, with a warning). The write is atomic (temp file plus rename) and guarded by an `authorized_keys.lock` file so concurrent runs cannot corrupt the list. `~/.ssh` is created 0700 and `authorized_keys` 0600 when missing; if either already exists with looser permissions the tool warns instead of changing them silently.

After enrolling, it prints a base64 connection bundle between clearly marked delimiters. The bundle carries the host, SSH port and user, the fixed remote port (3420), the device id, the machine's `ssh-ed25519` host key, and -- by default -- the dashboard bearer token (`DASHBOARD_TOKEN` env or `store/.dashboard-token`), so the connecting app can authenticate against the dashboard without a separate step. A token-bearing bundle is a SECRET: hand it over on a private channel only, never by email or shared chat. Pass `--no-dashboard-token` to emit a token-free bundle (the device user must then obtain the dashboard access URL out of band). If no token can be found the tool warns and emits a token-free bundle. The host key is looked up in the known public-key locations (`/etc/ssh`, `/private/etc/ssh`, Homebrew and `/usr/local` prefixes) and, when none of those files exist -- as on stock macOS -- read from the running SSH server itself via `ssh-keyscan` on loopback. The connecting side requires the host key, so if it cannot be obtained from any source the tool exits with an error instead of printing an unusable bundle; start the SSH server (macOS: System Settings > General > Sharing > Remote Login) and re-run. When `--host` is not given, the tool prints a hint to verify the resolved address is the one the device will reach.

To revoke a device, delete the line whose comment matches its id (`marveen-remote:<uuid>`) from `~/.ssh/authorized_keys`.

### Updating
```bash
./update.sh
```

### Stop / Start
```bash
./scripts/stop.sh
./scripts/start.sh
```

### VPS / AWS EC2 installation (server)

On a Linux VPS (Ubuntu 22+, Debian 12+) `./install.sh` automatically runs `install-linux.sh`. On a headless server, logging in requires an OAuth token, because there is no browser.

```bash
# 1. On YOUR OWN machine (where you have a browser):
claude setup-token
# Copy the generated token (sk-ant-oat01-...)

# 2. On the VPS:
export CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...
cd ~
git clone --branch main https://github.com/Szotasz/marveen.git
cd marveen
./install.sh    # automatically runs install-linux.sh
```

The token is valid for 1 year. Do not set `ANTHROPIC_API_KEY` alongside it.

**Important VPS-specific notes:**
- **RAM**: at least 2 GB recommended (t3.small). On a 1 GB machine the npm build may fail without swap; the installer warns you and offers to create swap.
- **claude.ai MCPs**: if many MCP connectors are enabled in your claude.ai account, the headless claude session tries to load all of them, which can cause instability. Before installing, disable the MCPs you do not need on the claude.ai Settings page.
- **Running directly**: `./install-linux.sh` (Linux) or `./install-macos.sh` (macOS) if you want to skip OS detection.
- **Custom Homebrew prefix (macOS)**: if Homebrew is not under `/opt/homebrew` or `/usr/local`, and `brew` is not on the PATH in the installer's shell (for example when run over SSH, non-interactively), give the prefix: `MARVEEN_BREW_PREFIX=$HOME/homebrew ./install-macos.sh`. Without it the installer does not find the existing Homebrew and installs a second one.
- **Install without questions (scripted)**: `./install-linux.sh --non-interactive`, every answer from an environment variable, the secrets from a file. Details: [docs/install-non-interactive.md](docs/install-non-interactive.md).

## Requirements

- macOS, Linux, or Windows 10/11 (with WSL)
- Node.js 20+
- Claude Code CLI (Claude Max/Pro subscription required)
- Telegram account or Slack workspace

## Community and support

Have a question? Join the AI a mindennapokban community:

- **Skool community**: [skool.com/ai-a-mindennapokban](https://skool.com/ai-a-mindennapokban): tutorials, questions, sharing experience
- **YouTube**: [AI a mindennapokban](https://www.youtube.com/@aiamindennapokban): videos, tutorials
- **Website**: [aiamindennapokban.hu](https://aiamindennapokban.hu)

## Support the project

If you find Marveen useful, support its development:

[![Support](https://img.shields.io/badge/Támogatás-Donably-orange)](https://www.donably.com/ai-a-mindennapokban-szabolccsal)

## Thanks

Marveen builds on several external projects and concepts. The full list (source, author, license, how we use it) is in the [ATTRIBUTIONS.md](./ATTRIBUTIONS.md) file. Thanks to Perplexity AI (Bumblebee), Artem Zhutov (handoff / retrospective / skill-management skill suite), Mike Van Horn (printing-press), Andrej Karpathy (CLAUDE.md pattern), and Matt Pocock (handoff design tips) for their work.

## Made by

**Szota Szabolcs**, AI consultant, creator of the "AI a mindennapokban" channel

[![GitHub](https://img.shields.io/github/stars/Szotasz/marveen?style=social)](https://github.com/Szotasz/marveen)
