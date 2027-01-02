# Vendored: claude-plugins-official Discord channel plugin (server.ts only)

- **Upstream**: https://github.com/anthropics/claude-plugins-official, `external_plugins/discord`
  (Apache-2.0, (c) Anthropic; `LICENSE` next to each version is upstream's).
- **Pinned**: version 0.0.4. `0.0.4/upstream/server.ts` is the upstream file **verbatim**
  (sha256 `6edc17d9e9d04930967361ba51c8e03b8f8508647a1dfc11d79ee6a0eb1010b7`), identical to the
  marketplace copy and to upstream main on 2026-11-11 (last code commit there: 48aa4351, 2026-04-14).
- **Pinned, also**: version 0.0.6 (DCPLUGIN006, 2026-11-23). `0.0.6/upstream/server.ts` is the marketplace file
  verbatim (sha256 `400387f4dd86ca1fea85a15a545ff8a486efaccffc7ee46c67b29f889904a515`). Upstream 0.0.4 -> 0.0.6 adds
  a `list_emojis` tool, its own `create_thread` tool, and skips the thread-starter system message.
  `0.0.6/overlay/` is the 0.0.4 overlay three-way merged onto it (`git merge-file`, base: 0.0.4 upstream). The one
  conflict was `create_thread`: the overlay's (DCEXT1111 F5) stays, and upstream's tool definition and case are
  dropped (a `MARVEEN-PATCH(dc006)` line marks the case). `marveen-ext.ts` is the 0.0.4 file unchanged. Tests:
  `src/__tests__/patch-discord-plugin-006.test.ts`. 0.0.4 stays vendored for installs whose cache still holds it.
  - PR5 (DCEXT1111 A9, G2, D4, D5): the same diff as on 0.0.4 (`git diff` of `0.0.4/overlay/`, applied three-way); one
    conflict, the `messageCreate` guard: A9's bot gate first, then 0.0.6's thread-starter skip, both kept.
    `discord-plugin-ext.test.ts` runs on 0.0.6 too (`discord-plugin-ext-006.test.ts`).
- **Ours**: `0.0.4/overlay/` -- the plugin as Marveen runs it. Changed lines in `server.ts` carry
  a `MARVEEN-PATCH(...)` / `MARVEEN-EXT` marker; the new logic lives in `marveen-ext.ts`.
  Review it as a diff: `diff 0.0.4/upstream/server.ts 0.0.4/overlay/server.ts`.
- **What the overlay changes** (DCEXT1111):
  - answer buttons on `reply` (the former DCBTN1023 patch, its lines still tagged `MARVEEN-PATCH(dcbtn1023)`);
  - F1: a tool-permission prompt goes to the owner only (`DISCORD_OWNER_USER_ID`, else the sole paired DM, else
    nobody), and only the owner, in a DM, decides it (upstream: every paired DM, and a typed `yes <code>` from
    any guild channel too);
  - F2: paired DM channels are opened at start, so a restart does not make them "not allowlisted";
  - F3: a voice message carries `voice="true"`;
  - F4: messages that came while the plugin was down are delivered once at start (`recovered="true"`), at most
    every 10 minutes, REST only (`DISCORD_BACKFILL`, cursor in `$DISCORD_STATE_DIR/backfill-cursor.json`);
  - F5: `fetch_messages` pages with `before`/`after`; a `create_thread` tool.
  - Hermes parity, PR1:
    - D1: every outgoing message pings users only, never `@everyone`/`@here`/a role (client default; no call
      site overrides it, tested);
    - A1: a follow-up in the bot's own thread under an opted-in channel needs no @mention
      (`$DISCORD_STATE_DIR/bot-threads.json`);
    - A2: a reply carries `reply_to_*` (what it answers);
    - A3: a forwarded message arrives with its text and files, `forwarded="1"`;
    - D2: a reply needing more than 8 messages is refused before anything is sent.
  - Hermes parity, PR2:
    - B1: roles per channel (`DISCORD_CHANNEL_POLICY`): a role holder may speak and click there;
    - E1: a wedged gateway is noticed and the client logs in again, governed for IDENTIFY: at most every
      5 min, backoff 5 to 60 min, max 20 per 24 h (`$DISCORD_STATE_DIR/reconnects.json`). Event silence alone
      never triggers it. Readiness comes from the shard events (`shardReady`/`shardResume` vs
      `shardReconnecting`/`shardDisconnect`), not `client.isReady()`: in discord.js 14.25.1
      `Client#destroy()` leaves `ws.destroyed` true for good, and a second `destroy()` does nothing, so
      the reconnect resets it before logging in again.
  - Hermes parity, PR3:
    - D3: "typing" is renewed every 9 s until the reply goes to that channel, at most 10 min (never for a
      recovered message);
    - A4: per channel (`DISCORD_CHANNEL_POLICY` `"history": true`, off by default) an addressed message gets
      what the allowed senders said since the bot's last message, max 20, in a marked
      `[Recent channel messages]` block;
    - D8: `reply` takes an `embed` and a `select` menu; a choice comes back like a button click
      (`select="true"`), through the same access check;
    - G1: a read-only `discord_info` tool (servers, channels, roles, pins, members), only for servers that have
      an opted-in channel;
    - A5: an edit goes through the gate again (`edited="1"`); a delete is reported (`deleted="1"`) only for a
      message that reached the session (bounded memory, 1000 ids).
  - Hermes parity, PR4:
    - C1: per channel (`DISCORD_CHANNEL_POLICY` `"autoThread": true`, off by default, only where the bot must be
      addressed) an addressed message opens a thread on itself and the session answers there (`auto_thread="1"`,
      `chat_id` = the thread). A failed open sends one line to the channel and no turn;
    - C2: a `rename_thread` tool, only for a thread the bot opened itself;
    - C4: `reply` to an allowed forum channel opens a new post (title: the first line, max 100; files on the
      starter message);
    - F1s-F3s: the dashboard's command menu (written into `marveen-ext.json` by the applier) is registered as
      slash commands, offered only in the bot's DMs, again only when the list changed
      (`$DISCORD_STATE_DIR/slash-sync.json`). Only the owner (`DISCORD_OWNER_USER_ID`, paired, in a DM) may use
      them; the plugin acks privately within Discord's 3 s and passes the same `/word` text with `slash="1"`, and
      the main command hook (`scripts/hooks/marveen-commands.py`) answers it as on Telegram. Only READ commands run
      from Discord: a write needs the Telegram inbound evidence. Without an owner setting nothing is registered
      (commands registered earlier stay, and are refused);
    - A6: the bot's own threads (A1 list) get a recovery cursor too; at start at most 20 of them are looked into,
      with the same 10-minute lock and per-channel caps.
  - Hermes parity, PR5 (Zoli 2026-11-11):
    - A9: another bot's message passes only when its TEXT names this bot (`<@id>`), in an allowed server channel that
      names that bot in its allowFrom (a role does not count; an empty allowFrom never lets a bot in), never in a
      DM, never our own; marked `is_bot="1"`. Not @everyone/@here, a role, a pattern, or a reply to us. Loop guard per
      channel (a thread counts with its parent): 30 s between two, at most 3 per 10 min, then one log line;
    - G2: `pin_message` / `unpin_message`, listed only with `DISCORD_ADMIN_ACTIONS=pin`, only in allowed channels.
      Deleting messages and changing roles are not built (an inventory test pins that);
    - D4: the answered message gets ✅ once the reply has gone out to that chat (never for a failed reply), with or
      without an ack reaction (Zoli 2026-11-15); an ack set in access.json stays as it was;
    - D5: `edit_message` over 2000 characters: the first part is the edit, the rest new messages after it (reply's
      chunking, max 8 parts, refused before anything changes). It cuts at `textChunkLimit` like `reply`, on purpose:
      an edited answer splits where the same answer sent fresh would. A channel that cannot take new messages refuses
      a multi-part edit before editing; a failed follow-up reports the edit and how many new messages went out.
- **Voice channels** (DISCORDVOICE1204, default OFF): `marveen-voice.ts` (identical in both versions), loaded with
  `import()` only when `DISCORD_VOICE` is on; off, the plugin adds no intent, no tool, no instruction line. The bot
  joins a voice channel in `DISCORD_VOICE_CHANNELS` that is opted in (`access.json` groups) when a paired member is
  in it, one per server, and leaves 30 s after the last one left; `voice_join` is the manual way (the owner must be
  in the channel). Only paired speakers are received at all (global allowFrom, and the channel's own if it has one);
  the raw Opus goes to `scripts/voice/voice-daemon.py` (faster-whisper + Piper, unix socket `$DISCORD_STATE_DIR/voice.sock`,
  started with a minimal env, never the token). A transcript without the wake word (`DISCORD_VOICE_WAKE_WORD`,
  default the first word of `BOT_NAME`) is dropped and its text is not logged; one that has it reaches the session
  as `discord_voice="1"`. A reply into that channel is plain text only, written to the channel chat and spoken.
  The voice-channel libraries (@discordjs/voice 0.19.2 with DAVE, opusscript) are NOT the plugin's: they are
  lockfile-pinned in `scripts/voice/discord-js/` and installed by `DISCORD_VOICE_DEPS=1 scripts/install-voice.sh`
  into `<voice dir>/js`, loaded from there. Tests: `src/__tests__/discord-voice.test.ts`, `scripts/voice/test_voice_daemon.py`.
- **How it gets in**: `scripts/patch-discord-plugin.py`, at every channel start, puts the overlay
  over a cached `server.ts` ONLY when that file is this exact upstream version (or our own earlier
  output). Any other file -- a plugin update -- is left as shipped, with one loud log line.
- **Switch**: `DISCORD_PLUGIN_EXT=off` puts the verbatim upstream file back at the next channel start.
- **Dependencies**: none added to the plugin (voice: see above); the overlay uses only what the plugin's own `node_modules` has
  (discord.js 14.25.1, @modelcontextprotocol/sdk).
- **Version bumps are never silent**: when upstream ships a new version, add
  `vendor/discord-plugin/<new>/upstream/server.ts` verbatim, port the overlay onto it as a reviewed
  diff, run `src/__tests__/patch-discord-plugin.test.ts`, then let the old version folder go.
