# Claude Code 2.1.353, rejected sign-in on a previously signed-in config (GAUTH401CACHED1219)

Real `tmux capture-pane -p` output, 150x50 pane, captured 2026-12-19 (card comment 46603). The config had been
signed in before (cached feature flags) and ran with a fake token, so every authenticated call returned 401.

- `startup-policy-wait.txt`: the session started with a development channel
  (`--dangerously-load-development-channels`). The channel neither started nor was "ignored": the startup notices
  say it waits for the organization's policy and drops messages until then. A channel message sent then was dropped.
- `failed-turn.txt`: the same config without a channel, started with a prompt. The turn failed; its line opens
  with the "∷" (U+2237) system-line glyph.

No token or key is in either file: the 401 text carries no value.
