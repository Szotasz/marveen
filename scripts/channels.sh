#!/bin/bash
# Main agent Channels -- Claude Code channel bridge in a tmux session.
#
# Supports Telegram (default) and Slack providers. The provider is read
# from CHANNEL_PROVIDER in .env; when absent, defaults to "telegram" for
# full backward compatibility.
#
# A LaunchAgent (macOS) vagy a systemd user unit (Linux) hívja. Működés:
# 1. Tmux session indul a claude processzel
# 2. A script vár amíg a session él
# 3. Ha a claude kilép, a tmux session záródik, a script is kilép
# 4. A launchd KeepAlive újraindítja -- kilépési kódtól függetlenül.
#    A systemd oldalon ez NEM volt igaz: a unit Restart=always nélkül a nulla
#    kilépési kódot "kész, nem kell újraindítani"-ként olvasta, így a csatorna
#    némán, véglegesen leállt. Ezért ad a watchdog-ág mostantól nem-nulla kódot,
#    és ezért Restart=always a unit -- a két platform szemantikája így egyezik.
#
# Kézzel rácsatlakozás: tmux attach -t <MAIN_AGENT_ID>-channels (pl. marveen-channels)

INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"

# WHO THE GUARD ALERTS IN THIS SCRIPT ARE SENT AS.
#
# The two alerts below report that the main agent came up on the SHARED
# ~/.claude, which can 401 into a silent channel -- so an alert that cannot be
# delivered defeats its own purpose. Measured 2026-09-26 against the live
# dashboard: `from=channels-sh-guard` is answered HTTP 403 "unknown agent",
# while the install's MAIN_AGENT_ID is accepted. The sender check
# (src/web/routes/messages.ts) takes the owner, an id listed in
# SYSTEM_SENDER_IDS, the voice channel, or a directory under agents/ --
# SYSTEM_SENDER_IDS is EMPTY by default (src/config.ts) and no
# agents/channels-sh-guard/ directory exists. Same defect and same fix as the
# prod-tree-guard hook (card ecb62920 closed the identical shape for
# `from=marveen`).
#
# SCOPE, SAID OUT LOUD: no alert has been lost to this on this install.
# store/channels-failures.log has zero "starting on SHARED" lines, so the
# trigger has never fired here. This is prevention, not a post-mortem.
_guard_sender() {
  # The SAME normalisation the server applies, so this can never pick a
  # spelling the API then refuses: parseSystemSenderIds (src/config.ts) splits
  # on commas and trims, sanitizeAgentIdent (src/prompt-safety.ts) drops every
  # character outside [A-Za-z0-9_-]. Case is significant there, so it is here.
  local want="channels-sh-guard" entry saved_ifs
  saved_ifs="$IFS"
  IFS=','
  for entry in ${SYSTEM_SENDER_IDS:-}; do
    entry="$(printf '%s' "$entry" | tr -dc 'A-Za-z0-9_-')"
    if [ "$entry" = "$want" ]; then
      IFS="$saved_ifs"
      printf '%s' "$want"
      return 0
    fi
  done
  IFS="$saved_ifs"
  # Not registered here: the id the API does accept. This mirrors the recipient
  # on the same two calls, which already resolves this way.
  printf '%s' "${MAIN_AGENT_ID:-marveen}"
}

# Read MAIN_AGENT_ID and CHANNEL_PROVIDER from .env WITHOUT exporting
# every variable into the shell environment. `set -a && source .env`
# would also export TELEGRAM_BOT_TOKEN, which then leaks into the tmux
# server's global environment and gets inherited by every sub-agent tmux
# session the dashboard starts later -- they'd all use the main agent's
# token and fight over the same getUpdates slot, 409 Conflict in a loop.
if [ -f "$INSTALL_DIR/.env" ]; then
  MAIN_AGENT_ID="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  # MAINSTATEOBS1212: opt-in (default OFF) to load the agent-state-observer mod into this session; only the literal 1.
  MAIN_AGENT_STATE_OBSERVER="$(grep -E '^MAIN_AGENT_STATE_OBSERVER=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  # Read for _guard_sender() below: it decides whether this script's guard
  # alerts may be sent under the guard's own name or must use the main agent's
  # id. Same read shape as the keys around it, and NOT exported, for the reason
  # the comment above gives.
  SYSTEM_SENDER_IDS="$(grep -E '^SYSTEM_SENDER_IDS=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  CHANNEL_PROVIDER="$(grep -E '^CHANNEL_PROVIDER=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  BOT_NAME="$(grep -E '^BOT_NAME=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  # Optional extra channel plugins to co-listen alongside the PRIMARY provider
  # (space-separated plugin IDs, e.g. "discord@claude-plugins-official"). The
  # primary provider still drives the orphan-reaper + liveness watchdog logic
  # below unchanged; the extras are best-effort co-listeners on the same session.
  CHANNEL_PLUGINS_EXTRA="$(grep -E '^CHANNEL_PLUGINS_EXTRA=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  # Optional per-install model override for the MAIN agent. Lives here rather
  # than in .claude/settings.json because that file is TRACKED: an install that
  # writes its model choice there carries a permanent local diff, which blocks
  # the update preflight's clean-tree check and silently reverts to the
  # repository's value on the next update. .env is per-install and gitignored.
  MAIN_AGENT_MODEL="$(grep -E '^MAIN_AGENT_MODEL=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  # Claude Code auth: pass API key or OAuth token so the tmux-spawned
  # claude process can authenticate. These are safe to export -- unlike
  # TELEGRAM_BOT_TOKEN they don't cause cross-session conflicts.
  _api_key="$(grep -E '^ANTHROPIC_API_KEY=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  [ -n "$_api_key" ] && export ANTHROPIC_API_KEY="$_api_key"
  _oauth="$(grep -E '^CLAUDE_CODE_OAUTH_TOKEN=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  # Fallback: the fleet setup-token file (written by the wizard / auth.sh /
  # the boot-time credentials sync). Keeps the MAIN agent on the same stable
  # token the sub-agents launch with, instead of the rotating
  # ~/.claude/.credentials.json, even when .env carries no auth key
  # (2026-07-15 bootcamp: terminal-pasted setup-token never reached .env).
  if [ -z "$_oauth" ] && [ -s "$INSTALL_DIR/store/.claude-oauth-token" ]; then
    _oauth="$(cat "$INSTALL_DIR/store/.claude-oauth-token")"
  fi
  [ -n "$_oauth" ] && export CLAUDE_CODE_OAUTH_TOKEN="$_oauth"
  unset _api_key _oauth
fi
# APIKEYSCOPE1107 (APIKULCSINDITAS1004 B): the install's auth mode (scripts/lib/auth-key-mode.sh; the dashboard's
# src/web/auth-key-mode.ts decides the same way from the same two inputs, a parity test keeps them equal):
#   subscription: an OAuth token exists; an ANTHROPIC_API_KEY next to it is an EXTRA that must not reach the fleet
#                 (it outranks the token: every pane would stop at "Detected a custom API key", every `claude -p` in a
#                 pane would bill it; measured 2026-11-07, Claude Code 2.1.319);
#   keyonly:      no OAuth token, the key IS the install's credential and stays the fleet's;
#   none:         neither.
# A missing lib = subscription: the key is then simply not distributed (the safe side).
KEY_MODE=subscription
if . "$INSTALL_DIR/scripts/lib/auth-key-mode.sh" 2>/dev/null; then
  KEY_MODE="$(auth_key_mode "$INSTALL_DIR")"
fi
# A new-session that happens to CREATE the tmux server hands it this shell's env as the global env: off key-only, the
# key stays out of it (the main pane gets its key from the pane-auth file anyway).
_AKM_ENV_UNSET=""
[ "$KEY_MODE" = keyonly ] || _AKM_ENV_UNSET="-u ANTHROPIC_API_KEY"
CHANNEL_PROVIDER="${CHANNEL_PROVIDER:-telegram}"
SESSION="${MAIN_AGENT_ID:-marveen}-channels"

# Resolve plugin ID from provider.
#
# PLUGIN_ID is the marketplace-qualified id the `--channels` flag takes.
# PLUGIN_PANE_ID is the *MCP server* id the /mcp TUI renders, which is a
# DIFFERENT string (`plugin:<plugin>:<mcp-server>`). Keep this map in sync with
# `pluginPaneId` in src/channel-provider.ts -- the post-init unlock below greps
# the /mcp pane for it.
resolve_plugin_ids() {
  case "$1" in
    slack)    PLUGIN_ID="slack-channel@marveen-marketplace"; PLUGIN_PANE_ID="plugin:slack-channel:marveen-marketplace" ;;
    whatsapp) PLUGIN_ID="whatsapp@marveen-marketplace";      PLUGIN_PANE_ID="plugin:whatsapp:marveen-marketplace" ;;
    teams)    PLUGIN_ID="teams@marveen-marketplace";         PLUGIN_PANE_ID="plugin:teams:marveen-marketplace" ;;
    discord)  PLUGIN_ID="discord@claude-plugins-official";   PLUGIN_PANE_ID="plugin:discord:discord" ;;
    gromzo)   PLUGIN_ID="gromzo-channel@gromzo-local";       PLUGIN_PANE_ID="plugin:gromzo-channel:gromzo" ;;
    *)        PLUGIN_ID="telegram@claude-plugins-official";  PLUGIN_PANE_ID="plugin:telegram:telegram" ;;
  esac
}
resolve_plugin_ids "$CHANNEL_PROVIDER"

# --- pure classifier for the /mcp pane ----------------------------------------
# Takes a captured pane as $1 and sets MCP_PLUGIN_STATE (failed|ok) plus the row
# it judged in MCP_PLUGIN_ROW for logging. Assigns rather than prints so the
# caller keeps the row without a subshell. Extracted so it is testable without a
# live tmux session (see scripts/__tests__/channels-mcp-unlock.test.sh) -- the
# previous inline matcher went stale against a Claude Code TUI change and no
# test could have caught it.
#
# Only the plugin's OWN row is considered, and only the status word decides:
#   - The row label is the MCP server id, not the marketplace id. Claude Code
#     2.1.159 rendered `plugin:telegram@claude-plugins-official`, 2.1.220
#     renders `plugin:telegram:telegram`. Both are accepted.
#   - The failure marker moved from `✗ Failed` (U+2717, capitalised) to
#     `✘ failed` (U+2718, lowercase), so the glyph is not matched at all. The
#     status vocabulary mirrors PLUGIN_FAILED_RX in
#     src/web/channel-health-monitor.ts.
# The status-marker pre-filter keeps a scrollback mention of the plugin id (the
# "Listening for channel messages from:" banner) from being read as the /mcp
# row; `tail -1` prefers the menu, which renders at the bottom of the pane.
MCP_PLUGIN_ROW=""
MCP_PLUGIN_STATE="ok"
classify_mcp_plugin_row() {
  MCP_PLUGIN_ROW="$(printf '%s\n' "$1" \
    | grep -F -e "$PLUGIN_PANE_ID" -e "plugin:$PLUGIN_ID" \
    | grep -iE 'failed|error|disconnected|connected|disabled' \
    | tail -1)"
  case "$(printf '%s' "$MCP_PLUGIN_ROW" | tr '[:upper:]' '[:lower:]')" in
    *failed*|*error*|*disconnected*) MCP_PLUGIN_STATE="failed" ;;
    *)                               MCP_PLUGIN_STATE="ok" ;;
  esac
}

# Test hook: classify a pane from stdin and exit before anything touches tmux,
# the store or a live session.
# Resolve the main agent's model. Precedence: MAIN_AGENT_MODEL from .env
# (per-install, gitignored) over .claude/settings.json (tracked, shipped with
# the repo). Without the .env route an install that wants a different model has
# to edit a tracked file, which then blocks the update preflight's clean-tree
# check and gets reverted by the next update.
#
# Kept as a function so `--resolve-main-model` can exercise exactly the code
# the launch path uses, with no tmux, store or network involved.
# SECSZIVEK1007: a value as ONE single-quoted shell word, the bash twin of
# shSingleQuote (src/web/agent-process.ts): a quote in the value becomes '\'',
# so nothing in it can end the word. Used for every value inlined into a
# command string that a later shell (tmux respawn) parses again. The same
# definition lives in channels.sh, channel-watchdog.sh and stuck-modal-guard.sh
# (a test keeps the three byte-identical).
sh_single_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# SECSZIVEK1007: the resolved model must have the shape of a model id (the same
# allowlist as MODEL_ID_RE in src/model-id.ts: letters, digits, . _ : / - [ ] +,
# 1-128 long). Any other value is named in the failure log (not echoed) and
# left UNSET, so the launch runs the CLI default instead of a broken command.
MODEL_ID_SHAPE='^[][A-Za-z0-9._:/+-]{1,128}$'
resolve_main_model() {
  local _m
  _m="$(_resolve_main_model_raw)"
  # C locale for the match: a bracket range like A-Z is locale-dependent in
  # some bash/libc builds; under C it is exactly the ASCII set MODEL_ID_RE means
  # (model-id-shape-parity.test.ts compares the two under C).
  local LC_ALL=C
  if [ -n "$_m" ] && ! [[ "$_m" =~ $MODEL_ID_SHAPE ]]; then
    { echo "resolve_main_model: the configured main-agent model is not a valid model id (allowed: letters, digits, . _ : / - [ ] +, 1-128); main-agent model left UNSET" >>"$INSTALL_DIR/store/channels-failures.log"; } 2>/dev/null || true
    return 0
  fi
  printf '%s' "$_m"
}

_resolve_main_model_raw() {
  if [ -n "${MAIN_AGENT_MODEL:-}" ]; then
    printf '%s' "$MAIN_AGENT_MODEL"
    return 0
  fi
  local _m=""
  if [ -f "$INSTALL_DIR/.claude/settings.json" ]; then
    # python3 fallback: jq is not guaranteed on the host (stock WSL/minimal
    # Debian images ship without it). Behind a `command -v jq` guard alone the
    # settings.json read silently resolves EMPTY on such a host: MODEL_FLAG is
    # omitted, the main agent launches on the CLI's built-in default, and every
    # status surface keeps naming the configured model -- a silent model drift
    # with no error anywhere. python3 is already a hard dependency of the hooks,
    # so it is always available as the fallback reader.
    if command -v jq >/dev/null 2>&1; then
      _m="$(jq -r '.model // empty' "$INSTALL_DIR/.claude/settings.json" 2>/dev/null)"
    else
      _m="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("model") or "")' "$INSTALL_DIR/.claude/settings.json" 2>/dev/null)"
    fi
  fi
  if [ -n "$_m" ]; then
    printf '%s' "$_m"
    return 0
  fi
  # MODELMIGRATE806: settings.json has no model -> fall back to the SHIPPED
  # distribution default (DISTRIBUTION_DEFAULT_AGENT_MODEL). This is what lets a
  # model bump reach EXISTING installs through a plain code update: their
  # settings.json (shipped before the model field existed) stays model-less, and
  # WITHOUT this fallback they would silently keep the CLI default forever. We do
  # NOT write the value into a per-install file -- that would pin an inherited
  # default and cut those machines off from the NEXT bump. The shipped TS
  # constant stays the single source of truth; node reads it (~one-time per
  # restart). The .env override above still wins, so a hand-set model is untouched.
  #
  # EVERY failure here is NAMED to store/channels-failures.log, never a silent
  # empty (Marveen review, the jq-gap's sibling): a missing node, a missing/stale
  # dist (channels can start before the update rebuilds it), or an empty read all
  # get a log line so the operator sees WHY the model is unset instead of it
  # looking like nothing was configured.
  local _fail_log="$INSTALL_DIR/store/channels-failures.log"
  # Node may not be on the (narrow launchd) PATH at this point; try the standard
  # install locations too -- the same ones line ~287 adds to PATH -- so this does
  # not depend on the launcher having widened PATH before this runs.
  local _node
  _node="$(command -v node 2>/dev/null || true)"
  if [ -z "$_node" ]; then
    for _c in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.bun/bin/node" "$HOME/.local/bin/node" /home/linuxbrew/.linuxbrew/bin/node; do
      [ -x "$_c" ] && { _node="$_c"; break; }
    done
  fi
  if [ -z "$_node" ]; then
    echo "resolve_main_model: node not found on PATH or standard locations; main-agent model left UNSET (would run the CLI default)" >>"$_fail_log" 2>/dev/null || true
    return 0
  fi
  if [ ! -f "$INSTALL_DIR/dist/config-registry.js" ]; then
    echo "resolve_main_model: dist/config-registry.js missing (build not present yet?); main-agent model left UNSET" >>"$_fail_log" 2>/dev/null || true
    return 0
  fi
  # DEFAULTCLIGUARD927: the shipped default is guarded against the INSTALLED
  # CLI, through the same table and decision the dashboard uses
  # (dist/claude-cli-support.js launchableDefaultModel; the TS twin is
  # readConfiguredMainModel, and main-model-resolution-parity.test.ts keeps the
  # two equal). An AVX-less host is pinned to CLI 2.1.112 (CLAUDE_PIN below;
  # 2.1.110 before #1494) and DISABLE_AUTOUPDATER keeps any older CLI in place, so a default that
  # CLI cannot run would bring the session up and 400 every prompt -- a silent
  # bot. On a CLI measured too old, the previous tier
  # (DISTRIBUTION_DEFAULT_FALLBACK_MODEL) launches instead, with a named line.
  # Fail-open: an unmeasurable version, or a dist without the guard, keeps the
  # default (the latter is named too). MARVEEN_CLAUDE_CLI_VERSION overrides the
  # probe exactly as on the TS side (empty = unmeasured).
  # The probe needs the SAME binary the launch runs. The watchdogs call this
  # seam under a narrow launchd PATH, so after PATH try the dirs the TS side
  # probes (platform.ts knownBinDirs(): the custom Homebrew prefix bin, from
  # scripts/lib/helper-path.sh helper_brew_prefix_bin by the rule of the block
  # below marked ISSUE1968BREWPREFIX, right after ~/.local/bin); a miss is
  # unmeasured = fail-open.
  local _claude="${CLAUDE:-}"
  [ -z "$_claude" ] && _claude="$(command -v claude 2>/dev/null || true)"
  if [ -z "$_claude" ]; then
    local _bpc
    _bpc="$(. "$INSTALL_DIR/scripts/lib/helper-path.sh" 2>/dev/null && helper_brew_prefix_bin)" || _bpc=""
    for _c in "$HOME/.local/bin/claude" ${_bpc:+"$_bpc/claude"} "$HOME/.bun/bin/claude" /opt/homebrew/bin/claude /usr/local/bin/claude /usr/bin/claude /bin/claude; do
      [ -x "$_c" ] && { _claude="$_c"; break; }
    done
  fi
  local _res _def _note=""
  _res="$("$_node" -e '
    let reg
    try { reg = require(process.argv[1]) } catch (e) { process.exit(3) }
    const def = String(reg.DISTRIBUTION_DEFAULT_AGENT_MODEL || "")
    if (!def) process.exit(0)
    let model = def, note = ""
    try {
      const sup = require(process.argv[2])
      const fallback = String(reg.DISTRIBUTION_DEFAULT_FALLBACK_MODEL || "")
      if (!fallback || typeof sup.launchableDefaultModel !== "function") throw new Error("no guard")
      let ver = null
      if (process.env.MARVEEN_CLAUDE_CLI_VERSION !== undefined) {
        ver = sup.parseClaudeVersion(process.env.MARVEEN_CLAUDE_CLI_VERSION)
      } else if (process.argv[3]) {
        try {
          ver = sup.parseClaudeVersion(require("node:child_process").execFileSync(process.argv[3], ["--version"],
            { encoding: "utf-8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }))
        } catch (e) { ver = null }
      }
      const d = sup.launchableDefaultModel(def, fallback, ver)
      model = d.model
      if (d.replaced) note = "DEFAULTCLIGUARD927: installed Claude Code " + ver + " cannot launch the distribution default " + d.replaced + " (needs >= " + d.minCli + "); main agent launches " + d.model
    } catch (e) {
      note = "DEFAULTCLIGUARD927: guard unavailable (stale dist/claude-cli-support.js or config-registry.js); distribution default " + def + " used unguarded"
    }
    process.stdout.write(model + "\n" + note)
  ' "$INSTALL_DIR/dist/config-registry.js" "$INSTALL_DIR/dist/claude-cli-support.js" "$_claude" 2>/dev/null)"
  _def="${_res%%$'\n'*}"
  case "$_res" in *$'\n'*) _note="${_res#*$'\n'}" ;; esac
  if [ -z "$_def" ]; then
    echo "resolve_main_model: read of DISTRIBUTION_DEFAULT_AGENT_MODEL was empty (stale or broken dist/config-registry.js); main-agent model left UNSET" >>"$_fail_log" 2>/dev/null || true
    return 0
  fi
  # The group's own 2>/dev/null: a >> into a missing store/ fails BEFORE an
  # inner 2>/dev/null takes effect, and would print into the caller's stderr.
  [ -n "$_note" ] && { { echo "resolve_main_model: $_note" >>"$_fail_log"; } 2>/dev/null || true; }
  printf '%s' "$_def"
}

# Test seam: print the resolved model and exit before any side effect.
if [ "${1:-}" = "--resolve-main-model" ]; then
  resolve_main_model
  echo
  exit 0
fi

# --- pane-dead detector (PANEDEAD919) -----------------------------------------
# With `remain-on-exit on` (set on the main session at launch, PR #1402) a pane
# whose claude process died is KEPT by tmux instead of closing the session, so
# `while has-session` below keeps looping and nothing restarts the channel until
# the plugin-dead grace (180s) or, on a cold-start crash, the never-started
# budget (600 -> 2400s) runs out. Before remain-on-exit the same death closed
# the session and the supervisor relaunched within seconds. This check restores
# that: a dead pane exits the loop on the SAME normal-end path (exit 0) the
# session-gone case used, so the exit ledger reads the same as before.
# Returns 0 (dead) only on a positive `1` from tmux; a failed query is NOT dead
# (fail-safe: never restart on a broken instrument).
pane_dead_detected() {
  "$TMUX" list-panes -t "=$1:" -F '#{pane_dead}' 2>/dev/null | grep -q '^1$'
}

# #1878 (3): the exit status of a dead pane (claude's own exit code), digits only
# -- never pane text. Empty when tmux cannot say.
pane_dead_exit_status() {
  _pds="$("$TMUX" list-panes -t "=$1:" -F '#{pane_dead_status}' 2>/dev/null | head -1)"
  case "$_pds" in ''|*[!0-9]*) _pds="" ;; esac
  printf '%s' "$_pds"
}

# #1878 (3): the rapid-exit line names WHY the wait loop ended (a fixed reason
# category) and, for a dead pane, its exit status. It keeps the "rapid-exit
# after" prefix the backoff counter greps for.
rapid_exit_log_line() {
  printf '%s rapid-exit after %ss reason=%s%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" "$2" "${3:+ pane_status=$3}"
}

# Test seam: `channels.sh --pane-dead-check <session>` prints dead|alive and
# exits before touching .env, the store or the real session. CHANNELS_TMUX_BIN
# lets the contract test point it at a fake tmux (and a mutant copy of this
# script at a real one) -- see scripts/__tests__/channels-pane-dead.test.sh.
if [ "${1:-}" = "--pane-dead-check" ]; then
  TMUX="${CHANNELS_TMUX_BIN:-$(command -v tmux)}"
  if pane_dead_detected "${2:-}"; then echo dead; else echo alive; fi
  exit 0
fi

# BOOTSTAGGER1007 (a): wait for the channel hosts to resolve before the main
# session starts (see scripts/lib/channel-net-wait.sh for the measured boot).
# shellcheck source=lib/channel-net-wait.sh
. "$INSTALL_DIR/scripts/lib/channel-net-wait.sh"

# Test seams, exiting before the store or a session is touched:
#   --channel-wait-hosts <primary> [extra plugin ids...]  prints the hosts the
#     launch below waits for (one per line);
#   --channel-net-wait <host...>  runs the wait itself, exit 0 = all resolved,
#     1 = gave up (CHANNEL_DNS_PROBE / CHANNEL_NET_WAIT_* steer it in tests).
# See scripts/__tests__/channels-net-wait.test.sh.
if [ "${1:-}" = "--channel-wait-hosts" ]; then
  shift
  channel_wait_hosts "$@"
  exit 0
fi
if [ "${1:-}" = "--channel-net-wait" ]; then
  shift
  wait_for_channel_hosts "$@"
  exit $?
fi

# CHANSPARE925: is the process that owns bot.pid OURS? Measured 2026-09-25: a
# Claude Code daemon background session, started from the same config dir with
# --channels, loaded the plugin, wrote ITS bun pid into bot.pid and took the
# poller ("replacing stale poller"). The owner's messages then went to a session
# with no transcript. The watchdog below only asked `kill -0 bot.pid`, and the
# thief's pid was alive -- so the plugin read as healthy the whole time, and the
# 180s dead-grace only started once the thief was killed by hand.
# Walks the parent chain of $1 (at most 12 hops) with ps (CHANNELS_PS_BIN for
# tests). Returns 0 when the chain reaches $2 (this session's pane pid) = OURS;
# 1 when it ends in a foreign tree (init, or out of hops) = hijacked; 2 when it
# cannot be measured (bad input, ps failed or printed no/non-numeric ppid, a pid
# vanished mid-walk). The caller keeps the old liveness verdict on 2: a broken
# instrument must never turn into an endless restart loop.
bot_pid_descends_from() {
  _bd_pid="$1"; _bd_root="$2"; _bd_hops=0; _bd_rc=2
  case "$_bd_pid" in (*[!0-9]*|'') unset _bd_pid _bd_root _bd_hops _bd_rc; return 2;; esac
  case "$_bd_root" in (*[!0-9]*|'') unset _bd_pid _bd_root _bd_hops _bd_rc; return 2;; esac
  while :; do
    if [ "$_bd_pid" = "$_bd_root" ]; then _bd_rc=0; break; fi
    if [ "$_bd_pid" -le 1 ] || [ "$_bd_hops" -ge 12 ]; then _bd_rc=1; break; fi
    _bd_pid="$("${CHANNELS_PS_BIN:-/bin/ps}" -o ppid= -p "$_bd_pid" 2>/dev/null | tr -d '[:space:]')"
    case "$_bd_pid" in (*[!0-9]*|'') _bd_rc=2; break;; esac
    _bd_hops=$((_bd_hops + 1))
  done
  unset _bd_pid _bd_root _bd_hops
  return "$_bd_rc"
}

# Test seam: `channels.sh --bot-owner-check <bot_pid> <pane_pid>` prints own|foreign|unknown
# and exits before touching .env, the store or a session
# (src/__tests__/channels-poller-hijack.test.ts).
if [ "${1:-}" = "--bot-owner-check" ]; then
  bot_pid_descends_from "${2:-}" "${3:-}"
  case $? in (0) echo own;; (1) echo foreign;; (*) echo unknown;; esac
  exit 0
fi

if [ "${1:-}" = "--classify-mcp-pane" ]; then
  resolve_plugin_ids "${2:-$CHANNEL_PROVIDER}"
  classify_mcp_plugin_row "$(cat)"
  echo "$MCP_PLUGIN_STATE"
  exit 0
fi

# --- input-line probe for the /mcp unlock (MCPDUP806) -------------------------
# Classifies a COLOURED capture (`tmux capture-pane -e -p`) of the main session.
# Typing "/mcp" only opens the MCP manager when the pane sits at an EMPTY idle
# prompt; into any other state the literal text lands in the input box instead.
# On a fresh 0.3.9 install two consecutive boots did exactly that: each left a
# parked "/mcp", the second appended to the first ("/mcp/mcp"), the combined
# text was submitted as a PROMPT, and while parked it also made the message
# router read the session as busy -- muting inter-agent delivery.
#
# Delegates to the compiled pane-state.js instruments (stripGhostSuggestion /
# idleConsideringDimGhost / detectPaneState / parkedInputText) -- the same code
# the dashboard recovery stack trusts -- rather than re-deriving TUI parsing in
# shell. The coloured capture matters: Claude Code renders ghost/placeholder
# hints dim (SGR 2) inside an EMPTY box, and a plain capture cannot tell them
# from genuinely parked text.
#
# stdout, exactly one line:
#   idle           -- input box live and provably empty; safe to type
#   parked:<text>  -- text parked in the box (collapsed, truncated for logs)
#   busy|unknown|… -- detectPaneState verdict; not safe to type
#   unverifiable   -- node or dist/pane-state.js unavailable; not safe to type
probe_pane_input_state() {
  local _node _pane_js
  _node="$(command -v node || true)"
  # Test seam: the suite points this at a real build outside the checkout
  # (dist/ is a build product, absent from a fresh clone). Runtime installs
  # always carry dist/ -- the dashboard itself runs from it.
  _pane_js="${CHANNELS_PANE_STATE_JS:-$INSTALL_DIR/dist/pane-state.js}"
  if [ -z "$_node" ] || [ ! -f "$_pane_js" ]; then
    echo "unverifiable"
    return 0
  fi
  "$_node" -e '
    const ps = require(process.argv[1])
    let raw = ""
    process.stdin.on("data", (d) => { raw += d })
    process.stdin.on("end", () => {
      const plain = ps.stripAllAnsi(raw)
      const view = ps.stripGhostSuggestion(raw)
      if (ps.idleConsideringDimGhost(plain, view)) { console.log("idle"); return }
      const state = ps.detectPaneState(plain)
      if (state === "typing") {
        const parked = ps.parkedInputText(view) || ps.parkedInputText(plain) || ""
        console.log("parked:" + parked.replace(/\s+/g, " ").slice(0, 120))
        return
      }
      console.log(state)
    })
  ' "$_pane_js" 2>/dev/null || echo "unverifiable"
}

# True (exit 0) when $1 is nothing but our own unlock-probe residue -- one or
# more "/mcp" fragments and whitespace. The post-unlock cleanup may only ever
# clear text WE parked; anything else (a human draft, a delivered channel
# message) is left alone for the stuck-input recovery stack.
is_own_probe_residue() {
  printf '%s' "$1" | grep -Eq '^[[:space:]]*(/mcp[[:space:]]*)+$'
}

# Test seams: drive the two helpers from stdin with no tmux / store / session.
if [ "${1:-}" = "--probe-input-state" ]; then
  probe_pane_input_state
  exit 0
fi

if [ "${1:-}" = "--classify-unlock-residue" ]; then
  if is_own_probe_residue "$(cat)"; then echo "own"; else echo "foreign"; fi
  exit 0
fi

# CHEXIT910: EVERY exit of the real run leaves a row -- exit 0 included.
#
# Why: this script has SEVEN `exit 0` paths and channels-failures.log, true to
# its name, records only failures -- so a clean self-exit leaves NO trace
# anywhere (measured on hermes 2026-09-09 20:25:03: the service's main process
# exited 0, systemd's Restart=on-failure did not restart it, and the box lost
# its supervisor with nothing to read afterwards; journald had no line either,
# because leftover cgroup processes suppressed the usual "Deactivated" record).
# Marveen's ordering decision (msg 23453): exit LOGGING lands first; only then
# is a Restart-policy change even discussable, because until the exit is
# measured, `on-failure` is the last remaining signal.
#
# Scope, stated: an EXIT trap covers every code-path exit (explicit `exit N`,
# end-of-script, `set -e`-style aborts) but NOT an untrapped fatal signal --
# systemd/launchd already record "code=killed, signal=..." in that case, so
# the invisible class was precisely the clean self-exit this closes.
#
# Placed AFTER the test seams above (their contract is "no tmux / store /
# session" -- a trap before them would make every seam invocation write into
# the repo's store/). Growth is bounded by service lifecycle frequency (the
# chronic hermes churn is ~36 exits/day, a few KB); no rotation needed.
# The log target is env-overridable so the positive-control test can point it
# at a fixture file instead of a live store/.
CHANNELS_EXITS_LOG="${CHANNELS_EXITS_LOG:-$INSTALL_DIR/store/channels-exits.log}"
record_channels_exit() {
  _rc="$1"
  # LAUNCHGATE1008: a gate refusal from a checkout that is not an install (no store/)
  # has already said why on stderr; the exit row would only add two failure lines.
  # Every other exit keeps the loud "exit-log write FAILED" below.
  if [ -n "${LAUNCHGATE_REFUSED:-}" ] && [ ! -d "$(dirname "$CHANNELS_EXITS_LOG")" ]; then
    return 0
  fi
  echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh exit code=${_rc} line=${CHEXIT_LAST_LINE:-?} cmd=[${CHEXIT_LAST_CMD:-?}] pid=$$" >> "$CHANNELS_EXITS_LOG" 2>/dev/null \
    || echo "channels.sh: exit-log write FAILED (code=${_rc} line=${CHEXIT_LAST_LINE:-?} target=$CHANNELS_EXITS_LOG)" >&2
}
# CHEXITLINE910: `$LINENO` inside a trap string is 1 on bash >= 5 (measured on
# hermes bash 5.2.37: every exit logged line=1, so the row could not say WHICH
# of the seven exit paths ran -- the whole point of the line field; mac bash
# 3.2 happened to report the real line, which is why the original review saw
# 311). The line therefore comes from a DEBUG-trap tracker that records each
# command's site as it executes; at exit time the last recorded site IS the
# exit. Three guards, each measured:
#   - the two `case` filters keep the EXIT handler's own commands from
#     clobbering the tracked values on bash 3.2 (where BASH_COMMAND names them);
#   - the same-command latch keeps them on bash 5.x, where the EXIT handler's
#     commands fire DEBUG with BASH_COMMAND frozen as the exiting command and
#     BASH_LINENO already reset to 1. Cost of the latch: an identical command
#     text re-executed consecutively on a DIFFERENT line keeps the first
#     line's attribution -- acceptable for exit attribution, stated here.
# `$?` is preserved across the DEBUG trap (measured both platforms: a `false`
# followed by `echo $?` still prints 1 with the tracker armed).
set -o functrace
chexit_track() {
  case "$BASH_COMMAND" in record_channels_exit*) return 0;; esac
  case " ${FUNCNAME[*]} " in *" record_channels_exit "*) return 0;; esac
  [ "$BASH_COMMAND" = "${CHEXIT_LAST_CMD:-}" ] && return 0
  CHEXIT_LAST_LINE="${BASH_LINENO[0]}"
  CHEXIT_LAST_CMD="$BASH_COMMAND"
  return 0
}
trap chexit_track DEBUG
trap 'record_channels_exit "$?"' EXIT

# Positive-control seam for the trap itself (Marveen's stipulation, msg 23453):
# a deliberate exit through the test path MUST write a row, otherwise a silent
# log is indistinguishable from "no exit happened". Sits AFTER the trap so the
# exit exercises the real handler; touches nothing else.
if [ "${1:-}" = "--exit-probe" ]; then
  exit "${2:-0}"
fi

# LAUNCHGATE1008: the launch boundary. Every seam above exits before it gets here,
# and nothing above starts tmux, claude or a kill. From the next line on, this
# script LAUNCHES the main channel session. Two shapes used to fall through to a
# real launch:
#   - an argument this version does not know (a test calling a seam that only a
#     newer channels.sh has): it launched a second session on the live tmux
#     server, i.e. a second getUpdates poller on the owner's bot -> 409, the live
#     channel deaf until a restart;
#   - a checkout without .env (a worktree, a fixture): it launched under the
#     guessed name "marveen-channels" with the shared channel state.
# Both stop here, loudly, with nothing started. No argument and a lone `restart`
# (the documented manual restart in the installers' hint) launch as before; any
# extra argument is refused too ($# is checked, not only $1). A .env without
# MAIN_AGENT_ID keeps the old "marveen" default (older installs).
# Behaviour changes, on purpose:
#   - an env-only setup (MAIN_AGENT_ID exported, no .env file) no longer launches;
#   - an install whose .env is missing now exits 3 on every start, so a supervisor
#     restarts it at its own cadence (systemd up to its start limit, launchd about
#     every 30 s) instead of running a guessed session.
# A new test seam must be added ABOVE this gate: below it, it gets exit 2.
case "$#:${1:-}" in
  "0:"|"1:restart") : ;;
  *) printf 'channels.sh: unknown argument(s) %q -- nothing started (LAUNCHGATE1008)\n' "$*" >&2
     LAUNCHGATE_REFUSED=1
     exit 2 ;;
esac
if [ ! -f "$INSTALL_DIR/.env" ]; then
  echo "channels.sh: no $INSTALL_DIR/.env -- this checkout is not an install, nothing started (LAUNCHGATE1008)" >&2
  LAUNCHGATE_REFUSED=1
  exit 3
fi
# LAUNCHGATE1008-END: everything below launches.

# INSTALLDIRTYTREE1103: the primary channel plugin is enabled through the same
# launch-time --settings file as the co-listen extras (main_extra_settings_flag
# below), NOT by writing the TRACKED .claude/settings.json. The self-healing
# guard that used to live here rewrote that file with json.dump(indent=2) --
# ~500 lines of reformatting on every Slack install -- so every customer tree
# came up dirty and every update went down the stash path (marveen2, 11-03:
# the stash pop conflicted inside settings.json). A --settings file outranks the
# project scope (measured, SLACKDMVESZT1006) and only this session reads it, so
# the review-reset / branch-switch case the guard covered is covered too: the
# flag file is rewritten on every launch.

# Build the extra --channels args from CHANNEL_PLUGINS_EXTRA (space-separated
# plugin IDs). Each becomes an additional `plugin:<id>` token appended to the
# --channels list. `claude --channels` accepts a space-separated plugin list,
# so one session can co-listen on several providers (e.g. Telegram + Discord).
# NOTE: co-listen also requires each extra plugin to be ENABLED --
# CHANNEL_PLUGINS_EXTRA alone is not enough; Claude Code only starts plugins
# marked true. The --settings file below carries that true for the primary and
# every extra.
# GROMZOMAINAGENT1106: the gromzo-channel id stays only when mxd's agent.sock is usable and the main id is a
# valid mxd slug (scripts/main-gromzo-launch.sh); its MXD_AGENT/MXD_SCOPE go in as exports of THIS launch.
GROMZO_ENV=""
# shellcheck source=scripts/main-gromzo-launch.sh
if . "$INSTALL_DIR/scripts/main-gromzo-launch.sh" 2>/dev/null; then
  # GROMZOBOOTWAIT1224: right after a machine boot mxd may still be starting; wait for its socket (at most 20 s).
  # shellcheck disable=SC2086 # word-split on purpose: space-separated plugin ids
  main_gromzo_boot_wait "$MAIN_AGENT_ID" $CHANNEL_PLUGINS_EXTRA
  # shellcheck disable=SC2086
  CHANNEL_PLUGINS_EXTRA="$(main_gromzo_filter_ids "$MAIN_AGENT_ID" $CHANNEL_PLUGINS_EXTRA)"
  # shellcheck disable=SC2086
  GROMZO_ENV="$(main_gromzo_env "$MAIN_AGENT_ID" $CHANNEL_PLUGINS_EXTRA)"
else
  # No helper (a half-updated tree): every other extra (Slack co-listen) stays; only the gromzo id goes, since
  # it must never start without its exports (Dani 71308 (2)).
  # shellcheck disable=SC2086
  CHANNEL_PLUGINS_EXTRA="$(printf '%s\n' $CHANNEL_PLUGINS_EXTRA | grep -vxF 'gromzo-channel@gromzo-local' | tr '\n' ' ')"
  CHANNEL_PLUGINS_EXTRA="${CHANNEL_PLUGINS_EXTRA% }"
fi
# GROMZONOPROVIDER1108: CHANNEL_PROVIDER=gromzo makes the Gromzo plugin the PRIMARY channel (never also an extra).
# It starts only when mxd's socket is usable AND the main agent is enrolled (main_gromzo_primary_ready); otherwise the
# session is "gromzo pending": it starts WITHOUT the Gromzo channel (the dashboard still has its session, scheduled tasks
# still run), the watchdog below does not count it against the never-started budget, and a 60 s poll restarts it once
# the condition holds. One launch path: the same main_gromzo_env helper as the extras.
GROMZO_PENDING=0
GROMZO_LAST_POLL=0
if [ "$CHANNEL_PROVIDER" = "gromzo" ]; then
  # shellcheck disable=SC2086
  CHANNEL_PLUGINS_EXTRA="$(printf '%s\n' $CHANNEL_PLUGINS_EXTRA | grep -vxF 'gromzo-channel@gromzo-local' | tr '\n' ' ')"
  CHANNEL_PLUGINS_EXTRA="${CHANNEL_PLUGINS_EXTRA% }"
  if command -v main_gromzo_primary_ready >/dev/null 2>&1 && main_gromzo_primary_ready "$MAIN_AGENT_ID"; then
    GROMZO_ENV="$(main_gromzo_env "$MAIN_AGENT_ID" "$PLUGIN_ID")"
  else
    GROMZO_PENDING=1
    GROMZO_ENV=""
    PLUGIN_ID=""
    # GROMZOPLUGREG1109: the reason, one word (main_gromzo_pending_reason), so the owner's install says WHY it waits.
    GROMZO_LAST_REASON=""
    command -v main_gromzo_pending_reason >/dev/null 2>&1 && GROMZO_LAST_REASON="$(main_gromzo_pending_reason "$MAIN_AGENT_ID")"
    echo "channels.sh: gromzo pending (${GROMZO_LAST_REASON:-unknown}) -- the session starts without the Gromzo channel and is restarted when it is ready (mxd_socket: mxd's agent socket is not usable; not_enrolled: the main agent is not approved yet; plugin_not_registered: the Gromzo plugin is not registered for Claude Code)" >&2
  fi
fi
# CHANNELUNCONF1110 (Samu 75584): a token provider (telegram, discord, slack, teams) with no token is "unconfigured":
# the session starts WITHOUT its primary channel (the plugin would exit at once and the never-started guard would
# restart the session forever), the marker tells the dashboard and the other launchers, the watchdog below spends no
# never-started budget and polls for the token every 60 s, and one restart follows when it appears. A configured
# channel and every other provider keep the launch they had. See scripts/main-channel-configured.sh.
CHANNEL_UNCONFIGURED=0
CHANNEL_UNCONF_LAST_POLL=0
# shellcheck source=scripts/main-channel-configured.sh
if . "$INSTALL_DIR/scripts/main-channel-configured.sh" 2>/dev/null; then
  CHANNEL_UNCONF_MARKER="$(main_channel_unconfigured_marker "$INSTALL_DIR")"
  if main_channel_unconfigured "$CHANNEL_PROVIDER" "$INSTALL_DIR" "$HOME"; then
    CHANNEL_UNCONFIGURED=1
    PLUGIN_ID=""
    printf '%s\n' "$CHANNEL_PROVIDER" > "$CHANNEL_UNCONF_MARKER" 2>/dev/null || true
    echo "channels.sh: no $CHANNEL_PROVIDER channel configured (no $(main_channel_token_key "$CHANNEL_PROVIDER") in its .env) -- the session starts without it and is restarted once the token is set" >&2
  else
    rm -f "$CHANNEL_UNCONF_MARKER" 2>/dev/null || true
  fi
fi
EXTRA_CHANNELS=""
for _p in $CHANNEL_PLUGINS_EXTRA; do
  [ -n "$_p" ] && EXTRA_CHANNELS="$EXTRA_CHANNELS plugin:$_p"
done
unset _p
# The --channels argument: the primary and the extras; a gromzo-pending session with no extra gets none at all.
if [ -n "$PLUGIN_ID" ]; then
  CHANNELS_ARG="--channels plugin:${PLUGIN_ID}${EXTRA_CHANNELS}"
elif [ -n "$EXTRA_CHANNELS" ]; then
  CHANNELS_ARG="--channels${EXTRA_CHANNELS}"
else
  CHANNELS_ARG=""
fi
# SLACKDMVESZT1006: enable the primary and the extras for THIS session only,
# via a --settings file (see the helper's header for why not a settings layer).
. "$INSTALL_DIR/scripts/main-extra-plugins-settings.sh"
# shellcheck disable=SC2086 # word-split on purpose: space-separated plugin ids
EXTRA_SETTINGS_FLAG="$(main_extra_settings_flag "$INSTALL_DIR" "$PLUGIN_ID" $CHANNEL_PLUGINS_EXTRA)"
EXTRA_SETTINGS_FLAG="${EXTRA_SETTINGS_FLAG}$(main_disallowed_tools_flag "$INSTALL_DIR")"

# ROOT-CAUSE NOTE (kali-linux WSL, claude-code 2.1.152, 2026-05-27):
# Inbound MCP notifications from the `--channels` plugin go through a SECOND
# gate beyond --dangerously-skip-permissions / --dangerously-load-development-
# channels: claude-code checks `/etc/claude-code/managed-settings.json`
# allowedChannelPlugins and SILENTLY DROPS notifications from any plugin not
# in that list. The plugin still sends the MCP notification successfully
# (confirmed by debug-logging the plugin), but the session never ingests it.
# Symptom: bot online, plugin debug shows "MCP notification SENT successfully",
# but claude pane shows no <channel source="..."> inbound and the bot never
# replies. Fix is to add the plugin to managed-settings.json (requires sudo).
# Once that's done, the dev-channels flag is unnecessary -- this is why
# the earlier DEVCHANNELS_FLAG block was removed.
#
# CHANALLOWGUARD1209: say it at launch when the list exists and leaves the primary plugin out (a set-up step for
# another channel wrote such a list on 2026-12-09, and the next restart was deaf). A warning only: a session that
# can still answer is better than none, and the dashboard's channel drop guard alerts the owner.
if [ -n "$PLUGIN_ID" ] && . "$INSTALL_DIR/scripts/channel-allowlist-warn.sh" 2>/dev/null; then
  channel_allowlist_warning "$INSTALL_DIR" "$PLUGIN_ID" >&2 || true
fi

# Extra safety net for existing installs whose tmux server already has a
# polluted global env -- scrub channel tokens so new child sessions don't
# inherit them. The main agent's plugin will still load its token from the
# install-scoped state dir (see the #915 migration below) via the exported
# *_STATE_DIR, falling back to ~/.claude/channels/<provider>/.env only on an
# unmigrated install.
command -v tmux >/dev/null 2>&1 && tmux set-environment -g -u TELEGRAM_BOT_TOKEN 2>/dev/null || true
command -v tmux >/dev/null 2>&1 && tmux set-environment -g -u SLACK_BOT_TOKEN 2>/dev/null || true
command -v tmux >/dev/null 2>&1 && tmux set-environment -g -u DISCORD_BOT_TOKEN 2>/dev/null || true
unset TELEGRAM_BOT_TOKEN SLACK_BOT_TOKEN SLACK_APP_TOKEN DISCORD_BOT_TOKEN

# Issue #189: when this script runs from inside an existing tmux session (the
# user's own work session, for example), the inherited TMUX env var points at
# the parent client's socket. Any `tmux new-session` we spawn then tries to
# attach to that socket and fails with "Permission denied" (different uid,
# different socket dir, or just the new-session-from-inside-tmux block). The
# child marveen-channels session must live on a fresh tmux client context, so
# scrub the env var before any tmux command runs.
unset TMUX

# NATIVECLAUDEFIRST1011 (#1896): $HOME/.local/bin leads, so `command -v claude`
# below picks the install user's native launcher (~/.local/bin/claude) over a
# Homebrew/npm copy in /opt/homebrew/bin -- the order the dashboard's launchd
# PATH and platform.ts knownBinDirs() already use. With /opt/homebrew/bin first,
# a Mac that also had an older shared claude there ran the main session on that
# one while the sub-agents ran the native build, and claude_is_native looked at
# the wrong binary. Every other directory keeps its relative order.
# ISSUE1968BREWPREFIX (#1968): a Homebrew in a custom prefix (~/homebrew, say) keeps tmux, the claude cask and npm
# in <prefix>/bin, which the fixed list below does not have: channels crash-looped on "claude not found". The prefix
# is not stored anywhere, but every launchd PATH the installer ever wrote starts with node@22's keg,
# <prefix>/opt/node@22/bin (NODE_BIN_DIR), and update.sh never rewrites that plist. So <prefix>/bin is derived from
# the inherited PATH: the first keg entry whose <prefix>/bin exists and is not one the list already has. It goes
# right after ~/.local/bin (the native claude still wins). No keg entry = the list exactly as before.
# src/platform.ts knownBinDirs() applies the same rule for the dashboard.
BREW_PREFIX_BIN=""
while IFS= read -r -d : _bp_dir; do
  case "$_bp_dir" in
    /?*/opt/node@[0-9]/bin|/?*/opt/node@[0-9][0-9]/bin) ;;
    *) continue ;;
  esac
  _bp_bin="${_bp_dir%/opt/node@*/bin}/bin"
  case "$_bp_bin" in
    /opt/homebrew/bin|/usr/local/bin|/usr/bin|/bin) continue ;;
  esac
  if [ -d "$_bp_bin" ]; then
    BREW_PREFIX_BIN="$_bp_bin:"
    break
  fi
done <<< "${PATH:-}:"
unset _bp_dir _bp_bin
export PATH="$HOME/.local/bin:${BREW_PREFIX_BIN}/opt/homebrew/bin:$HOME/.bun/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin"
# /ISSUE1968BREWPREFIX

# FLEETVENV923: the fleet Python venv's bin/ goes FIRST, when it is set and
# exists, so the main session's `python3` (and markitdown & co.) come from the
# venv -- parity with startAgentProcess (sub-agents) and the channel-monitor
# recovery relaunch. Resolved by scripts/fleet-venv-prefix.mjs through the SAME
# functions those launchers use (dist/fleet-venv.js: Settings-page override >
# .env > off). A grep/cut parse here disagreed with them on a quoted value, an
# empty value and a Settings-page override (#1626 review). No node or no dist
# yet = no prefix, and the reason is named in channels-failures.log.
mkdir -p "$INSTALL_DIR/store" 2>/dev/null || true
. "$INSTALL_DIR/scripts/fleet-venv-prefix.sh" 2>/dev/null || fleet_venv_prefix() { :; }
FLEET_VENV_PREFIX="$(fleet_venv_prefix "$INSTALL_DIR" "$INSTALL_DIR/store/channels-failures.log")"
[ -n "$FLEET_VENV_PREFIX" ] && export PATH="$FLEET_VENV_PREFIX$PATH"
# /FLEETVENV923

# Root VPS / container: Claude Code refuses --dangerously-skip-permissions when
# running as uid 0 ("cannot be used with root/sudo privileges"), so the tmux
# claude session below dies instantly and the bot never comes online. On a
# root-only host there is no non-root user to drop to, so opt into the
# documented sandbox escape hatch. Harmless for non-root (guarded by uid check).
[ "$(id -u)" = "0" ] && export IS_SANDBOX=1

# AVX-less x86 host: the install pinned a Node-based claude (cli.js entrypoint,
# see install-linux.sh CLAUDE_PIN) because the Bun standalone binary SIGILLs
# without AVX. The auto-updater would swap the pin for the latest Bun binary on
# first run, killing every session. Recorded here because it also decides WHICH
# package spec the self-heal below reinstalls: on such a host "latest" is the
# one thing we must never install.
CLAUDE_PIN="2.1.112"   # keep in sync with install-linux.sh / scripts/fix-avx.sh
CLAUDE_PKG="@anthropic-ai/claude-code"
AVX_LESS=0
if grep -qE '^flags[[:space:]]*:' /proc/cpuinfo 2>/dev/null && ! grep -qiw avx /proc/cpuinfo 2>/dev/null; then
  AVX_LESS=1
  CLAUDE_PKG="@anthropic-ai/claude-code@${CLAUDE_PIN}"
fi

# Per-session auto-updater OFF on every host, not just the AVX-less one.
#
# Each agent session (channels + every worker + every sub-agent) runs its own
# auto-updater against ONE shared global npm prefix. When two of them decide to
# update in the same second they race, and npm has no lock across processes:
# install A rm -rf's .../node_modules/@anthropic-ai/claude-code while install
# B's postinstall (`node install.cjs`) is cwd'd inside it -> "Error: ENOENT ...
# uv_cwd", and B then dies on "EEXIST: symlink ... /opt/homebrew/bin/claude".
# Both abort, and what is left behind is no package dir AND no claude binary.
#
# Observed 2026-08-23 10:20:35 on the Mac mini: two concurrent installs 7ms
# apart wiped claude entirely. The machine was powered off five minutes later,
# so nothing re-ran the updater, and at the next boot channels.sh could only
# log "ERROR: claude not found on PATH" into a 30-second KeepAlive loop. The
# bot was silently, permanently down until a manual `npm install -g` cleared
# it -- the operator noticed only because the morning messages went nowhere.
#
# Updating now happens in exactly ONE place: claude_ensure() below. That is
# serialized by construction (channels.sh is the single boot entry point, and
# it runs before the tmux server exists), so the race cannot re-form.
export DISABLE_AUTOUPDATER=1

# Disable Claude Code's "Prompt Suggestions" (the grayed-out/DIM suggested command
# shown in the input box, picked from git history / conversation). For headless
# agent sessions it is pure noise AND it caused a false-positive incident: the
# stuck-input recovery read the dim suggestion as a "parked input" and escalated a
# phantom to the operator (2026-06-30, "Köszi a halakat."). Killing it at the
# source removes the phantom entirely. Inherited by every sub-agent via the tmux
# global env set below.
export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false

# Same class, second source: the optional session-feedback survey ("How is Claude
# doing this session?  1: Bad  2: Fine  3: Good  0: Dismiss") blocks on a keypress,
# and an unattended agent never gets one -- the session takes no further turn.
# Measured 2026-09-11: FOUR agents frozen on it at once, one for 23 HOURS, while
# every external indicator read healthy (running=true, messages 'delivered' --
# which only means the text reached the PANE, not that it was processed --,
# pending=0, no error). Three restarts did not clear it; one keypress did.
# Verified present in the shipped binary's CLAUDE_CODE_DISABLE_* table (2.1.205).
export CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1

# CHANSPARE925: no Agent view in fleet sessions. Its "← for agents" key moves the
# running session into the Claude Code daemon as a background worker, and the daemon
# then keeps it (and a prewarmed spare) alive with the same --channels flag -- a
# second copy of the channel plugin that takes the bot poller from the pane.
# Measured 2026-09-25: one Left keypress into the main pane did exactly that; with
# this variable the key does nothing and no daemon starts, while run_in_background,
# Monitor and the Agent tool (foreground and background subagents) keep working.
export CLAUDE_CODE_DISABLE_AGENT_VIEW=1

# The single, serialized Claude Code install/update point (see the
# DISABLE_AUTOUPDATER block above).
#
# Two jobs, deliberately asymmetric:
#   * claude MISSING -> reinstall synchronously and block on it. There is
#     nothing to run otherwise, so waiting costs nothing and this is the
#     self-heal for an update a power-off or a race left half-finished.
#   * claude PRESENT -> at most one update per 24h (stamp file), in the
#     BACKGROUND. A foreground `npm install -g` would hold the Telegram
#     channel offline for the 20-40s it takes, on every boot. And only once
#     the main session is up (claude_daily_check_start, DAILYRACE1024): the
#     install swaps the very binary the session launches from.
# Failures are logged, never fatal: a stale claude still works, and a missing
# one is retried by the next KeepAlive restart 30 seconds later.
CLAUDE_UPDATE_STAMP="$INSTALL_DIR/store/.claude-update-stamp"
claude_install() {
  local why="$1"
  if ! command -v npm >/dev/null 2>&1; then
    echo "$(date '+%F %T') claude install SKIPPED ($why): npm not on PATH" >&2
    return 1
  fi
  echo "$(date '+%F %T') claude install START ($why): $CLAUDE_PKG" >&2
  claude_npm_stale_cleanup "$why"
  if npm install -g "$CLAUDE_PKG" >/dev/null 2>&1; then
    : > "$CLAUDE_UPDATE_STAMP"
    echo "$(date '+%F %T') claude install OK ($why)" >&2
  else
    echo "$(date '+%F %T') claude install FAILED ($why)" >&2
  fi
}

# NPMSTALETMP1124: an interrupted `npm install -g` (host sleep, power-off, a kill
# mid-reify) leaves npm's own rename target behind:
#   <npm root -g>/@anthropic-ai/.claude-code-<random>
# and every later install of the package then dies at once on
#   ENOTEMPTY: directory not empty, rename '.../claude-code' -> '.../.claude-code-<random>'
# Measured 2026-11-24 18:13-21:33: 25 restarts in a row, each daily check FAILED in
# 1 s with that error, the main session down 3 h 20 min until a manual install.
# The dot-dirs are npm's private scratch for this package, never a live install,
# so removing them is safe -- but only when no other npm process is running, or we
# could pull the scratch dir out from under a concurrent install.
claude_npm_stale_cleanup() {
  local why="$1" root d n=0
  root="$(npm root -g 2>/dev/null)" || return 0
  [ -n "$root" ] && [ -d "$root/@anthropic-ai" ] || return 0
  if pgrep -f "npm (install|i|update|uninstall)( |$)" >/dev/null 2>&1; then
    echo "$(date '+%F %T') claude install: another npm process is running, stale-scratch cleanup skipped ($why)" >&2
    return 0
  fi
  for d in "$root"/@anthropic-ai/.claude-code-*; do
    [ -d "$d" ] || continue
    rm -rf "$d" && n=$((n + 1))
  done
  if [ "$n" -gt 0 ]; then
    echo "$(date '+%F %T') claude install: removed $n stale npm scratch dir(s) under $root/@anthropic-ai ($why)" >&2
    { echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: removed $n stale npm scratch dir(s) (.claude-code-*) before install ($why) -- an earlier install was interrupted" >> "$INSTALL_DIR/store/channels-failures.log"; } 2>/dev/null
  fi
  return 0
}

# BROKENBIN1124: "present" is not "runnable". The self-heal below used to fire
# only when `command -v claude` found nothing; a half-replaced package leaves the
# launcher in place but not executable, the pane dies with status 126 five
# seconds after every launch, and the missing-binary branch never runs.
# A version probe catches every flavour of that (126 not executable, 127 a
# dangling interpreter, a truncated binary that crashes). Bounded by a perl
# alarm because macOS ships no `timeout`, and a hung probe must not hang boot.
claude_runnable() {
  local b
  b="$(command -v claude 2>/dev/null)" || return 1
  [ -n "$b" ] || return 1
  # `or exit 126`: a failed exec in perl otherwise falls off the end with rc 0,
  # so a non-executable launcher would probe as healthy.
  perl -e 'alarm shift; exec @ARGV or exit 126' 30 "$b" --version >/dev/null 2>&1
}

# NATIVE-INSTALL HOSTS: never touch npm.
#
# A host that moved to Anthropic's native installer runs
# ~/.local/bin/claude -> ~/.local/share/claude/versions/<v>. The daily check
# below used to run `npm install -g` unconditionally, which RE-CREATES a
# second, independent claude under the npm global prefix on a host that had
# already migrated away from it. Measured 2026-09-17: the daily check
# reinstalled the npm copy (2.1.274) while the fleet ran native 2.1.265, and
# the main session then came up on the npm copy -- two versions of claude on
# one machine, the same second-install vector that broke the install four
# times in one day in July.
#
# The native install is updated by `claude update`, never by npm, and only
# behind the guard in claude_native_update below (NATIVEAUTOUPD1642).
CLAUDE_NATIVE_ROOT="$HOME/.local/share/claude/versions"
claude_realpath() {
  python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$1" 2>/dev/null \
    || readlink -f "$1" 2>/dev/null
}
claude_is_native() {
  local b t root
  b="$(command -v claude 2>/dev/null)" || return 1
  [ -n "$b" ] || return 1
  t="$(claude_realpath "$b")" || return 1
  # Resolve the root too: HOME itself may sit behind a symlink (macOS /var ->
  # /private/var), and a resolved target never matches an unresolved prefix.
  root="$(claude_realpath "$CLAUDE_NATIVE_ROOT")" || return 1
  [ -n "$t" ] && [ -n "$root" ] || return 1
  case "$t" in
    "$root"/*) return 0 ;;
    *) return 1 ;;
  esac
}

# Self-heal for a native host whose LAUNCHER broke while the versioned
# binaries are still on disk: re-link to the newest one instead of falling
# back to npm, which would reintroduce the second install.
#
# A versions dir alone is NOT proof that the host is native today: a host that
# tried the native installer once and went back to npm keeps a stale
# versions/<old> behind. Relinking that would pin the host to an old CLI and,
# because claude_is_native is then true, skip every later update. So relink
# only on evidence that the host is native NOW:
#   - the launcher is still there as a symlink into the versions dir, and only
#     its target is gone (dangling), or
#   - there is no launcher, AND no npm global package for
#     @anthropic-ai/claude-code either, so npm is not the install this host was
#     running. (The package NAME, not $CLAUDE_PKG: that may carry an @<pin>.)
#     EXCEPT when the npm update stamp is newer than the newest native build:
#     claude_install writes $CLAUDE_UPDATE_STAMP only after a successful
#     `npm install -g`, so a newer stamp proves npm was the live install after
#     that build. That is the documented npm race aftermath ("no package dir AND
#     no claude binary"), where a missing package is evidence of the crash, not
#     of a native host (review #1613, round 2).
#     Trade-off: a native host whose stamp was refreshed by the pre-fix daily
#     check AND whose launcher is gone entirely (not dangling) falls through to
#     npm. A dangling launcher still wins, and after this change a native host
#     no longer refreshes the stamp, so the window only covers hosts hit before.
# Anything else falls through to the npm self-heal, exactly as before.
claude_host_is_native_now() {
  local launcher="$HOME/.local/bin/claude" target root npm_root newest
  if [ -L "$launcher" ]; then
    target="$(readlink "$launcher" 2>/dev/null)"
    # The target may be written with the resolved HOME (/private/var/...) or
    # the literal one; accept either spelling of the versions root.
    root="$(claude_realpath "$CLAUDE_NATIVE_ROOT")"
    case "$target" in
      "$CLAUDE_NATIVE_ROOT"/*) return 0 ;;
    esac
    [ -n "$root" ] && case "$target" in "$root"/*) return 0 ;; esac
    return 1
  fi
  # `-nt` compares whole seconds on macOS bash 3.2; a stamp and a build written
  # in the same second count as "not newer", which keeps the native reading.
  newest="$(ls -1 "$CLAUDE_NATIVE_ROOT" 2>/dev/null | sort -V | tail -1)"
  if [ -e "$CLAUDE_UPDATE_STAMP" ] && [ -n "$newest" ] \
     && [ "$CLAUDE_UPDATE_STAMP" -nt "$CLAUDE_NATIVE_ROOT/$newest" ]; then
    return 1
  fi
  if command -v npm >/dev/null 2>&1; then
    npm_root="$(npm root -g 2>/dev/null)"
    [ -n "$npm_root" ] && [ -d "$npm_root/@anthropic-ai/claude-code" ] && return 1
  fi
  return 0
}
claude_relink_native() {
  local newest
  claude_host_is_native_now || return 1
  newest="$(ls -1 "$CLAUDE_NATIVE_ROOT" 2>/dev/null | sort -V | tail -1)"
  [ -n "$newest" ] || return 1
  [ -x "$CLAUDE_NATIVE_ROOT/$newest" ] || return 1
  mkdir -p "$HOME/.local/bin" || return 1
  # macOS: an operator may have locked the symlink with `chflags -h uchg`.
  command -v chflags >/dev/null 2>&1 && chflags -h nouchg "$HOME/.local/bin/claude" 2>/dev/null
  ln -sfn "$CLAUDE_NATIVE_ROOT/$newest" "$HOME/.local/bin/claude" || return 1
  echo "$(date '+%F %T') claude relinked to native $newest" >&2
  command -v claude >/dev/null 2>&1
}

# NATIVEBEHIND1011 (#1901 review): a host that once ran the native installer and
# then went back to npm keeps an intact ~/.local/bin/claude -> versions/<old>.
# With ~/.local/bin first on the PATH, that older build now wins, and because
# claude_is_native is true the update path is skipped. The #1613 evidence that
# npm was the live install -- the update stamp newer than the build -- is
# named here with both versions, so the owner sees that the CLI went backwards
# and why. Only a log line: the session still starts. The npm version is read
# from package.json, never by running a second binary at boot.
# Once per build (#1901 re-review): the line is written once for a given native
# build and npm copy, not on every start; a new native build or a new npm copy
# names it again. Without npm on the PATH the npm half of the advice is moot, so
# only `claude install stable` is suggested.
claude_native_behind_npm_note() {
  local b t ver npm_root npm_ver="" npm_state fix key
  local seen="$INSTALL_DIR/store/.claude-native-behind-warned"
  b="$(command -v claude 2>/dev/null)" || return 0
  t="$(claude_realpath "$b")" || return 0
  [ -n "$t" ] && [ -e "$CLAUDE_UPDATE_STAMP" ] && [ "$CLAUDE_UPDATE_STAMP" -nt "$t" ] || return 0
  ver="$(basename "$t")"
  if command -v npm >/dev/null 2>&1; then
    npm_root="$(npm root -g 2>/dev/null)"
    if [ -n "$npm_root" ] && [ -f "$npm_root/@anthropic-ai/claude-code/package.json" ]; then
      npm_ver="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
        "$npm_root/@anthropic-ai/claude-code/package.json" | head -1)"
    fi
    npm_state="${npm_ver:-unknown}"
    fix="\`claude install stable\` to bring the native build forward, or remove ~/.local/bin/claude to stay on npm"
  else
    npm_state="unknown (npm not found)"
    fix="\`claude install stable\` to bring the native build forward"
  fi
  key="$t $npm_state"
  [ "$(cat "$seen" 2>/dev/null)" = "$key" ] && return 0
  if { echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: WARN the native claude launcher wins and runs build ${ver} ($t), but the npm update stamp is newer than that build -- npm was the live install (npm copy: ${npm_state}). The main session now runs the OLDER native build and the update path is skipped. Fix: ${fix}." >> "$INSTALL_DIR/store/channels-failures.log"; } 2>/dev/null; then
    { printf '%s\n' "$key" > "$seen"; } 2>/dev/null || true
  fi
}

# DAILYRACE1024: the daily update is decided here but STARTED only once the
# main session is up (claude_daily_check_start, after START_TS below). Started
# here, in the background, it raced the launch a few lines down: `npm install
# -g` replaces bin/claude.exe in place, and a launch that lands in that window
# dies at once -- before remain-on-exit is set, so the whole tmux session goes
# with it. Measured on a live install, three of five daily checks: install OK
# 3 s after START, then "rapid-exit after 0s reason=session-gone", exit 1, the
# OnFailure crash alert, and a systemd restart 10 s later (2026-10-14 20:09,
# 2026-10-16 07:37, 2026-10-21 04:37). The two checks that did not crash took
# 73-75 s (a new version to download): the swap came after the session was up,
# and replacing the file under a running claude is harmless. So the update now
# always runs under a running session, never under a launch; a new version
# takes effect on the next restart, as before.
DAILY_CLAUDE_CHECK=0
claude_daily_check_start() {
  case "$DAILY_CLAUDE_CHECK" in
    1) DAILY_CLAUDE_CHECK=0; claude_install "daily check" & ;;
    native) DAILY_CLAUDE_CHECK=0; claude_native_update "daily check" & ;;
  esac
}

# NATIVEAUTOUPD1642 (#1642): a native host is updated once a day with
# `claude update`, behind a guard. Until this, a native host never updated at
# all (the reporter's sat on 2.1.284 from late September).
#
# The earlier worry was that `claude update` on a native install misdetects
# itself as npm-global and installs a second, npm copy. Measured 2026-10-29 on
# an isolated native 2.1.169 (macOS arm64, npm on the PATH, with and without
# DISABLE_AUTOUPDATER=1): it moved ~/.local/bin/claude to versions/2.1.312,
# kept the old version dir, created no npm copy, and its only npm call was a
# read-only `npm --global config get prefix`; a second run said "up to date",
# rc 0. The reporter measured the same on Ubuntu (2.1.284 -> 2.1.296). The
# guard keeps that a checked fact on every run rather than an assumption:
#   - the launcher still points into the versions dir and its build runs
#     `--version`;
#   - no npm-global claude appeared that was not there before;
#   - `claude` on the PATH is still the launcher.
# Any miss puts the launcher back on the build it pointed at before and is
# logged as FAILED in channels-failures.log. The swap is a symlink re-point,
# not a file replaced in place, and it runs after the launch like the npm path
# (DAILYRACE1024), so the new build takes effect on the next restart.
#
# It has its own stamp on purpose: $CLAUDE_UPDATE_STAMP means "npm installed
# after this build" to claude_host_is_native_now and
# claude_native_behind_npm_note, and a native update writing it would read as
# a host that went back to npm.
#
# `claude update` and `--version` run with an empty CLAUDE_CONFIG_DIR and
# TELEGRAM_STATE_DIR: a child claude that loads the channel plugin takes the
# bot poller from the running session (docs/mcp-list-channel-plugin.md). The
# update itself works from $HOME, not the config dir (measured above).
#
# On by default: the owner's decision (#1642, 2026-10-30, option A); it is made HERE and
# nowhere else. CLAUDE_NATIVE_AUTOUPDATE=1 / =0 in .env overrides it per host.
CLAUDE_NATIVE_AUTOUPDATE_DEFAULT=1
CLAUDE_NATIVE_UPDATE_STAMP="$INSTALL_DIR/store/.claude-native-update-stamp"
claude_native_autoupdate_on() {
  local v=""
  [ -f "$INSTALL_DIR/.env" ] && v="$(grep -E '^CLAUDE_NATIVE_AUTOUPDATE=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  case "$v" in
    1|0) ;;
    *) v="$CLAUDE_NATIVE_AUTOUPDATE_DEFAULT" ;;
  esac
  [ "$v" = "1" ]
}
claude_under_native_root() {  # claude_under_native_root <resolved path>
  local root
  root="$(claude_realpath "$CLAUDE_NATIVE_ROOT")"
  [ -n "$1" ] && [ -n "$root" ] || return 1
  case "$1" in
    "$root"/*) return 0 ;;
    *) return 1 ;;
  esac
}
claude_npm_copy_state() {
  local npm_root
  command -v npm >/dev/null 2>&1 || { echo "no-npm"; return 0; }
  npm_root="$(npm root -g 2>/dev/null)"
  if [ -n "$npm_root" ] && [ -d "$npm_root/@anthropic-ai/claude-code" ]; then echo "present"; else echo "absent"; fi
}
# claude_native_runs <path>: the build is there and answers --version, in the
# same plugin-free environment as the update.
claude_native_runs() {
  local iso="$INSTALL_DIR/store/.claude-native-update-env"
  [ -n "$1" ] && [ -x "$1" ] || return 1
  CLAUDE_CONFIG_DIR="$iso/config" TELEGRAM_STATE_DIR="$iso/telegram" "$1" --version </dev/null >/dev/null 2>&1
}
claude_native_update() {
  local why="$1" launcher="$HOME/.local/bin/claude" iso="$INSTALL_DIR/store/.claude-native-update-env"
  local l0 l1 t1 n0 n1 out rc reason="" tmo="" target how v
  l0="$(readlink "$launcher" 2>/dev/null)"
  n0="$(claude_npm_copy_state)"
  mkdir -p "$iso/config" "$iso/telegram" 2>/dev/null
  # One attempt a day, success or not: a failing update is retried tomorrow,
  # not on every restart.
  : > "$CLAUDE_NATIVE_UPDATE_STAMP" 2>/dev/null
  command -v timeout >/dev/null 2>&1 && tmo="timeout 900"
  echo "$(date '+%F %T') claude update START (native, $why): ${l0##*/}" >&2
  out="$(CLAUDE_CONFIG_DIR="$iso/config" TELEGRAM_STATE_DIR="$iso/telegram" $tmo "$launcher" update </dev/null 2>&1)"
  rc=$?
  l1="$(readlink "$launcher" 2>/dev/null)"
  t1="$(claude_realpath "$launcher")"
  n1="$(claude_npm_copy_state)"
  if [ "$rc" != "0" ]; then
    reason="claude update exited $rc: $(printf '%s' "$out" | tail -1)"
  elif ! claude_under_native_root "$t1"; then
    reason="the launcher no longer points into $CLAUDE_NATIVE_ROOT (${t1:-<nothing>})"
  elif ! claude_native_runs "$t1"; then
    reason="the new build does not run --version ($t1)"
  elif [ "$n1" != "$n0" ]; then
    reason="an npm-global claude appeared (npm copy: $n0 -> $n1)"
  elif [ "$(command -v claude 2>/dev/null)" != "$launcher" ]; then
    reason="claude on the PATH is no longer $launcher ($(command -v claude 2>/dev/null))"
  fi
  if [ -z "$reason" ]; then
    echo "$(date '+%F %T') claude update OK (native, $why): ${l0##*/} -> ${l1##*/}" >&2
    return 0
  fi
  if [ -n "$l0" ] && [ "$l1" != "$l0" ]; then
    # Back to the previous build only if it is still there and runs: an update
    # that pruned it would otherwise leave a dangling launcher, and the next
    # start's relink would pick the newest dir -- the broken one (review #2339).
    # Failing that, the newest build that runs; failing that, say so and leave
    # the launcher alone rather than claim a restore.
    target=""
    if claude_native_runs "$l0"; then
      target="$l0"; how="launcher restored to ${l0##*/}"
    else
      for v in $(ls -1 "$CLAUDE_NATIVE_ROOT" 2>/dev/null | sort -V -r); do
        if claude_native_runs "$CLAUDE_NATIVE_ROOT/$v"; then target="$CLAUDE_NATIVE_ROOT/$v"; break; fi
      done
      if [ -n "$target" ]; then
        how="the previous build ${l0##*/} is gone or does not run; launcher set to the newest build that runs, ${target##*/}"
      else
        how="the previous build ${l0##*/} is gone or does not run, and NO native build runs; launcher left on ${l1##*/}, claude will not start until a working build is installed (claude install stable)"
      fi
    fi
    if [ -n "$target" ] && [ "$target" != "$l1" ]; then
      command -v chflags >/dev/null 2>&1 && chflags -h nouchg "$launcher" 2>/dev/null
      ln -sfn "$target" "$launcher" 2>/dev/null || how="moving the launcher to $target FAILED"
    fi
    reason="$reason; $how"
  fi
  if [ "$n1" = "present" ] && [ "$n0" != "present" ]; then
    reason="$reason; the npm copy is still installed at $(npm root -g 2>/dev/null)/@anthropic-ai/claude-code (npm uninstall -g @anthropic-ai/claude-code removes it)"
  fi
  echo "$(date '+%F %T') claude update FAILED (native, $why): $reason" >&2
  { echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: claude update FAILED (native, $why): $reason" >> "$INSTALL_DIR/store/channels-failures.log"; } 2>/dev/null
  return 1
}

# HOSTINGERDOCKER1107: in the container the image owns the claude version (Dockerfile CLAUDE_CODE_VERSION, npm-global
# in /usr/local, outside the volumes): no self-heal install and no daily update here. A newer claude is a newer image.
marveen_in_docker() {
  [ -f "$INSTALL_DIR/.env" ] && grep -qx 'MARVEEN_DEPLOYMENT=docker' "$INSTALL_DIR/.env"
}
if marveen_in_docker; then
  command -v claude >/dev/null 2>&1 \
    || echo "$(date '+%F %T') claude MISSING in the container: the image is broken (no self-heal install in Docker mode)" >&2
  echo "$(date '+%F %T') claude update SKIPPED: Docker mode, the image owns the version" >&2
elif ! command -v claude >/dev/null 2>&1; then
  if ! claude_relink_native; then
    claude_install "binary missing -- self-heal"
  fi
elif ! claude_runnable; then
  # BROKENBIN1124: present but does not start. Synchronous, like the missing
  # case: there is nothing to launch otherwise.
  echo "$(date '+%F %T') claude PRESENT BUT NOT RUNNABLE ($(command -v claude)) -- self-heal" >&2
  { echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: claude present but not runnable ($(command -v claude)) -- self-heal reinstall" >> "$INSTALL_DIR/store/channels-failures.log"; } 2>/dev/null
  if claude_is_native; then
    claude_relink_native || claude_native_update "binary broken -- self-heal"
  else
    claude_install "binary broken -- self-heal"
  fi
  claude_runnable \
    || echo "$(date '+%F %T') claude STILL NOT RUNNABLE after self-heal -- needs a manual look (npm install -g $CLAUDE_PKG)" >&2
elif claude_is_native; then
  claude_native_behind_npm_note
  if [ "$AVX_LESS" = "0" ] && claude_native_autoupdate_on \
     && [ -z "$(find "$CLAUDE_NATIVE_UPDATE_STAMP" -mtime -1 2>/dev/null)" ]; then
    # Due, not started: see DAILYRACE1024 above.
    DAILY_CLAUDE_CHECK=native
  elif ! claude_native_autoupdate_on; then
    echo "$(date '+%F %T') claude update SKIPPED: native install, auto-update off (CLAUDE_NATIVE_AUTOUPDATE)" >&2
  fi
elif [ "$AVX_LESS" = "0" ] && [ -z "$(find "$CLAUDE_UPDATE_STAMP" -mtime -1 2>/dev/null)" ]; then
  # AVX-less hosts are excluded on purpose: their claude is pinned, and
  # "keep it current" is exactly what breaks them.
  # Due, not started: see DAILYRACE1024 above.
  DAILY_CLAUDE_CHECK=1
fi

CLAUDE="$(command -v claude)"
TMUX="$(command -v tmux)"
[ -z "$CLAUDE" ] && echo "ERROR: claude not found on PATH" >&2 && exit 1
[ -z "$TMUX" ]   && echo "ERROR: tmux not found on PATH" >&2 && exit 1

# MCP startup-batch tuning for the MAIN session (2026-06-26).
#
# The --channels telegram plugin registers as a stdio MCP server. Claude Code
# connects stdio MCP servers in batches of MCP_SERVER_CONNECTION_BATCH_SIZE
# (default 3) and, by default, blocks on each connection. The main session runs
# the MOST MCP servers of any agent (filesystem + playwright + chrome + the
# claude.ai Gmail/Calendar/Drive connectors + the channel plugin), so the slow
# remote connectors starve the telegram plugin out of the startup batch / push
# it past MCP_TIMEOUT -- it never registers, no poller spawns, and the main bot
# goes silent (observed 2026-06-26: ~2h outage, auto-recovery exhausted).
#
# startAgentProcess already sets these for every sub-agent (which is why their
# channels come up); channels.sh did NOT, so the main session never got the
# mitigation. Set them inline on the launch command -- the tmux SERVER predates
# this script and does not inherit its environment, so exporting here alone
# would not reach the new claude. Mirrors the sub-agent launch.
#
# CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false also added here: the sub-agent spawn
# (startAgentProcess) sets it to suppress the DIM ghost-text autocomplete, but
# the MAIN channels session never got it -- so a dim ghost in the main box was
# the one place the pane-scrape recovery could still misread it (the v1.15.0
# dim-strip catches it on the recovery side, but killing it at the SOURCE on MAIN
# too closes the gap end-to-end). Parity with the sub-agent launch.
MCP_BATCH_ENV="export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1 CLAUDE_CODE_DISABLE_AGENT_VIEW=1 MCP_SERVER_CONNECTION_BATCH_SIZE=10 MCP_CONNECTION_NONBLOCKING=1 MCP_TIMEOUT=60000 && { [ \"\$(id -u)\" != 0 ] || export IS_SANDBOX=1; } && "

# Resolve the main agent's model so we can pass --model explicitly. Without
# --model claude-code falls back to its built-in default, which can drift
# across versions. Passing the flag makes the choice deterministic and visible
# in `ps`.
#
# Precedence: MAIN_AGENT_MODEL from .env (per-install, gitignored) wins over
# .claude/settings.json (tracked, shipped with the repo). Without the .env
# route an install that wants a different model has to edit a tracked file,
# which then blocks the update preflight and gets reverted by the next update.
MAIN_MODEL="$(resolve_main_model)"
MODEL_FLAG=""
# Single-quote the model id so values like `claude-opus-4-8[1m]` survive the
# tmux command-string round-trip without the inner shell glob-expanding `[1m]`.
[ -n "$MAIN_MODEL" ] && MODEL_FLAG="--model $(sh_single_quote "$MAIN_MODEL") "

# Main-agent config isolation (OPT-IN, default OFF).
#
# By default the main channels agent keeps the shared ~/.claude and
# authenticates from whatever on-process credential refreshes that shared root
# -- the ROTATING macOS Keychain OAuth session, or (Linux) the shared
# ~/.claude/.credentials.json -- both periodically expire and 401 the main bot
# ("Please run /login"), while the isolated sub-agents (long-lived fleet
# setup-token) never do (confirmed root cause of the 2026-07-23 marveen-channels
# silent outage). The helper provisions an isolated CLAUDE_CONFIG_DIR (same code
# path as the sub-agents, via dist/web/agent-process.js) and authenticates the
# main agent from the fleet setup-token instead.
#
# The decision lives ENTIRELY in the helper, which prints "<mode>\t<path>" (or
# nothing) and covers the two mutually exclusive ways the main agent can get its
# own CLAUDE_CONFIG_DIR:
#
#   explicit -- MAIN_AGENT_CONFIG_DIR points at an EXISTING dir the operator has
#     already logged into (the bot has its OWN Claude account, separate from the
#     fleet's). That dir carries its own .credentials.json, so we must NOT inject
#     the fleet token: doing so would authenticate the bot as the fleet. Works on
#     every platform.
#   isolated -- MAIN_AGENT_ISOLATED_CONFIG=1 (any platform) with a fleet
#     setup-token: the helper provisions a credential-less dir and we export the
#     fleet token (same code path as the sub-agents), so the bot stops depending
#     on the rotating/shared on-disk credential.
#
# Both settings resolve through the settings-store (dashboard toggle in
# store/config-overrides.json OR a hand-set .env key -- resolution override>.env>
# default), and explicit wins over isolated. When neither applies the helper
# prints nothing, CFG_ENV stays EMPTY and the agent keeps the shared ~/.claude --
# strict no-op for existing installs (no setting, no fleet token, no dist build).
CFG_ENV=""
CUSTOM_PROVIDER_ENV=""
mkdir -p "$INSTALL_DIR/store" 2>/dev/null || true
_node_bin="$(command -v node || true)"
# MAINAUTH1107: set only by the main-auth contract line below, never inherited from the environment.
MAIN_AUTH_APPLIED=""; MAIN_AUTH_CONFIGURED=""; MAIN_AUTH_EFFECTIVE=""; MAIN_AUTH_CONFLICT=""; MAIN_AUTH_FAILED=""
if [ -n "$_node_bin" ] && [ -f "$INSTALL_DIR/dist/web/agent-process.js" ]; then
  # The helper's stdout is a CONTRACT ("<mode>\t<path>", or nothing), but it
  # imports a dist module that logs through pino -- whose default destination is
  # fd 1 (from a worker thread, so the script cannot intercept it). On 2026-09-12 one such line ("kept target-only settings keys", newly
  # firing because #1218 added `permissions` to the isolated settings.json only)
  # rode along on stdout, `_cfg_dir` became a multi-line value, `[ -d ]` failed,
  # and the main agent silently dropped to the shared ~/.claude -- losing both the
  # fleet-token auth and its own Bash egress deny. The contract now rides fd 3
  # (`3>&1 2>>log 1>&2` below, so the module's own stdout AND stderr both land in
  # the failures log); this filter is the fail-safe that does not depend on that,
  # for ANY future writer to the contract descriptor. Anything that is not the contract line is ignored,
  # and a non-empty output with no contract line in it is reported LOUDLY, because
  # that is the shape that silently disables isolation.
  _cfg_raw="$(MARVEEN_CONTRACT_FD=3 "$_node_bin" "$INSTALL_DIR/scripts/main-agent-isolated-config.mjs" "$CHANNEL_PROVIDER" 3>&1 2>>"$INSTALL_DIR/store/channels-failures.log" 1>&2 || true)"
  _cfg_line="$(printf '%s\n' "$_cfg_raw" | grep -m1 -E '^(explicit|rotated|isolated|token)	/' || true)"
  if [ -n "$_cfg_raw" ] && [ -z "$_cfg_line" ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: WARN main-agent-isolated-config.mjs printed output with NO contract line -- isolation skipped. Raw first line: $(printf '%s\n' "$_cfg_raw" | head -1)" >> "$INSTALL_DIR/store/channels-failures.log"
  fi
  _cfg_mode="${_cfg_line%%	*}"
  _cfg_rest="${_cfg_line#*	}"
  # `token` mode carries a THIRD field (the vault secret id) after the dir;
  # every other mode's rest IS the dir.
  if [ "$_cfg_mode" = "token" ]; then
    _cfg_dir="${_cfg_rest%%	*}"
    _cfg_token_secret="${_cfg_rest#*	}"
  else
    _cfg_dir="$_cfg_rest"
    _cfg_token_secret=""
  fi
  if [ -n "$_cfg_line" ] && [ -d "$_cfg_dir" ]; then
    if [ "$_cfg_mode" = "explicit" ] || [ "$_cfg_mode" = "rotated" ]; then
      # Both carry their OWN .credentials.json (an operator-logged-in dir for
      # `explicit`, a registered plan's dir for `rotated` -- design 6.5/4) --
      # neither wants the fleet token injected below.
      # Not injecting is not enough: AUTH_PANE_ENV (sourced BEFORE CFG_ENV in
      # the pane command) and the tmux global env already carry the fleet
      # token, and an env CLAUDE_CODE_OAUTH_TOKEN wins over the dir's own
      # login. The setup-token is inference-only, so the claude.ai connectors
      # (user:mcp_servers) never loaded (measured 2026-10-16). Unset it here.
      # The same two places carry ANTHROPIC_API_KEY when .env has one (the
      # auth file and `set-environment -g` below), and it ranks above both the
      # OAuth token and a /login credential (Claude Code docs, "Authentication
      # precedence"); with it active the claude.ai connectors do not load either,
      # and an interactive session first asks to approve the key. This dir
      # authenticates with its own login only, so the key goes as well.
      # A custom provider still gets its key: CUSTOM_PROVIDER_ENV comes after.
      CFG_ENV="export CLAUDE_CONFIG_DIR=$(sh_single_quote "$_cfg_dir") && unset CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY && "
    elif [ "$_cfg_mode" = "token" ]; then
      # Token-mode rotated plan: same credential-less dir as `isolated`, but
      # export THAT plan's vault-stored token instead of the flotta's.
      # resolve-plan-token-env.mjs is evaluated in the launched shell (same
      # "never lands in argv/ps" property as the $(cat) below); the secret id
      # itself is not secret, only its resolved value is. It falls back to
      # the fleet token when the plan's own secret is missing, and exits
      # nonzero (nothing on stdout) when NEITHER is available -- the bare
      # `_plan_token=$(...)` assignment propagates that exit status, so the
      # `&&` chain stops here rather than launching unauthenticated (PR #1304
      # review (c)).
      CFG_ENV="export CLAUDE_CONFIG_DIR=$(sh_single_quote "$_cfg_dir") && _plan_token=\"\$($(sh_single_quote "$_node_bin") $(sh_single_quote "$INSTALL_DIR/scripts/resolve-plan-token-env.mjs") $(sh_single_quote "$_cfg_token_secret") $(sh_single_quote "$INSTALL_DIR/store/.claude-oauth-token") $(sh_single_quote "$INSTALL_DIR/store/channels-failures.log"))\" && export CLAUDE_CODE_OAUTH_TOKEN=\"\$_plan_token\" && "
    else
      # Seed the token from the SAME 0600 file the isolated dir is gated on, so
      # the config dir and the active token always match (the isolated dir carries
      # no .credentials.json). $(cat) is evaluated in the launched shell so the
      # secret never lands in the argv/`ps` command string.
      CFG_ENV="export CLAUDE_CONFIG_DIR=$(sh_single_quote "$_cfg_dir") && export CLAUDE_CODE_OAUTH_TOKEN=\"\$(cat $(sh_single_quote "$INSTALL_DIR/store/.claude-oauth-token"))\" && "
    fi
    echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: main-agent $_cfg_mode CLAUDE_CONFIG_DIR=$_cfg_dir" >> "$INSTALL_DIR/store/channels-failures.log"
    # MAINCFGDIRUNSET1107: the plugin patchers further down run with the dir THIS session launches from; the
    # _cfg_* names are unset at the end of this block, so they used to get an empty CLAUDE_CONFIG_DIR.
    _MAIN_CFG_DIR="$_cfg_dir"
  fi
  # MAINAUTH1107 (APIKULCSINDITAS1004 A): which credential the main pane runs on, decided and applied in ONE place
  # (src/web/main-auth.ts) by every launch path: this boot, the dashboard's respawns and the two watchdogs. It writes
  # the pane-auth file, the post-file (sourced right after CFG_ENV) and the key approval. Only the config-dir mode
  # the launch REALLY uses counts (CFG_ENV set), so a mode line whose dir is missing is the shared root here too.
  # No contract line (no node / stale dist) = the bash fallback below (B's rule), never a guess.
  _ma_mode=""; _ma_dir=""
  if [ -n "$CFG_ENV" ]; then _ma_mode="$_cfg_mode"; _ma_dir="$_cfg_dir"; fi
  _ma_line="$(MARVEEN_CONTRACT_FD=3 "$_node_bin" "$INSTALL_DIR/scripts/main-agent-auth.mjs" "$_ma_mode" "$_ma_dir" 3>&1 2>>"$INSTALL_DIR/store/channels-failures.log" 1>&2 || true)"
  _ma_line="$(printf '%s\n' "$_ma_line" | grep -m1 -E '^main-auth	' || true)"
  if [ -n "$_ma_line" ]; then
    IFS='	' read -r _ma_tag MAIN_AUTH_CONFIGURED MAIN_AUTH_EFFECTIVE MAIN_AUTH_CONFLICT MAIN_AUTH_FAILED <<EOF_MA
$_ma_line
EOF_MA
    MAIN_AUTH_APPLIED=1
    # A credential file that could not be written was removed by main-auth: then the bash writer below is the one
    # that hands the pane its credential (B's rule), as when node is missing.
    case ",$MAIN_AUTH_FAILED," in *,pane-auth,*|*,post,*) MAIN_AUTH_APPLIED="" ;; esac
    # VAULTUNREAD1107 (Dani 72334, Samu 72337): api mode, but the vault could not be read, so nothing was decided or
    # written. Documented fallback, not fail-closed (that would take the owner's channel down): the previous launch's
    # files stay (its decision, its key reference), and with none yet, B's rule below (the subscription). Loud: a
    # WARN line here and one owner notice further down (MAIN_AUTH_CONFIGURED=api, conflict vault-unreadable).
    if [ "$MAIN_AUTH_EFFECTIVE" = kept ]; then
      if [ -f "$INSTALL_DIR/store/.channels-pane-auth" ]; then
        MAIN_AUTH_EFFECTIVE="$(sed -n 's/.*"effective": *"\([a-z]*\)".*/\1/p' "$INSTALL_DIR/store/.main-auth-launched" 2>/dev/null | head -1)"
      else
        MAIN_AUTH_APPLIED=""; MAIN_AUTH_EFFECTIVE=""
      fi
      echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: WARN main-auth: the vault is unreadable in api mode -- $( [ "${MAIN_AUTH_APPLIED:-}" = 1 ] && echo "keeping the previous launch's credential files (effective=${MAIN_AUTH_EFFECTIVE:-unknown})" || echo "no previous files, falling back to the subscription rule")" >> "$INSTALL_DIR/store/channels-failures.log"
    fi
    echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: main-auth configured=$MAIN_AUTH_CONFIGURED effective=$MAIN_AUTH_EFFECTIVE conflict=$MAIN_AUTH_CONFLICT failed=$MAIN_AUTH_FAILED applied=${MAIN_AUTH_APPLIED:-0}" >> "$INSTALL_DIR/store/channels-failures.log"
    unset _ma_tag
  fi
  unset _ma_line _ma_mode _ma_dir
  # LOUD REGRESSION GUARD, in two triggers. Both mean the same thing: this boot
  # resolved to the shared ~/.claude, so the main agent shares its settings and
  # plugins with this machine's own Claude Code. Without a setup-token it also
  # rides the rotating shared login, which can 401 into a silent channel. With
  # one, the token won over that login (measured on 2.1.356 with `claude -p` and
  # a fake Keychain command, AUTHEXPIREDSTART1223). Both
  # surface it at START time: a failures-log line plus a best-effort inter-agent
  # message. Measured, not assumed: the only combination silent on BOTH is an
  # install that never ran isolated AND carries no fleet setup-token -- which is
  # the plain default setup, so that one still sees no new noise. Note trigger 2
  # does fire without a token when the .channels-config dir is there, which is
  # correct: that dir means isolation once worked here.
  #
  # Trigger 1 (below): a FRESH install. A fleet setup-token exists while the
  # resolution came back empty. The token is the thing isolation is gated on, so
  # carrying one and still landing on the shared root means the setting is
  # missing, not that isolation was declined. This is the shape issue #835 is
  # about, and trigger 2 is structurally blind to it.
  # MAINAUTH1107: neither trigger fires for a main agent on an API key: it does not ride the shared login at all.
  if [ -z "$CFG_ENV" ] && [ "${MAIN_AUTH_EFFECTIVE:-}" != api ] && [ ! -d "$INSTALL_DIR/.channels-config" ] && [ -s "$INSTALL_DIR/store/.claude-oauth-token" ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: WARN main-agent starting on SHARED ~/.claude although a fleet setup-token exists (store/.claude-oauth-token) -- MAIN_AGENT_ISOLATED_CONFIG is unset, so the main bot shares its settings and plugins with this machine's own Claude Code. It signs in with the setup-token." >> "$INSTALL_DIR/store/channels-failures.log"
    # VOICETOKENLEAK1101 round 3: both guard alerts hand curl the token from a process substitution (printf is a
    # builtin: nothing on any argv, which ps shows to the same user; nothing on disk), never as -H "...Bearer <token>".
    if [ -f "$INSTALL_DIR/store/.dashboard-token" ]; then
      _guard_port="$(grep -E '^WEB_PORT=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
      curl -s --max-time 5 -X POST "http://localhost:${_guard_port:-3420}/api/messages" \
        -H "Content-Type: application/json" \
        -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$INSTALL_DIR/store/.dashboard-token")") \
        -d "{\"from\":\"$(_guard_sender)\",\"to\":\"${MAIN_AGENT_ID:-marveen}\",\"content\":\"[GUARD] A fo agens a KOZOS ~/.claude alol indult, pedig van flotta setup-token (store/.claude-oauth-token). A MAIN_AGENT_ISOLATED_CONFIG nincs beallitva, ezert a beallitasai es a pluginjei kozosek a gep sajat Claude Code-javal. A belepest a setup-token adja. Teendo: MAIN_AGENT_ISOLATED_CONFIG=1 beallitasa, majd channels session restart.\"}" \
        -o /dev/null -w '%{http_code}' 2>>"$INSTALL_DIR/store/channels-failures.log" > "$INSTALL_DIR/store/.channels-guard-http.$$" || true
      # Honest delivery (NOTIFYVAKSWEEP826 zaro kor): a fenti WARN csak a helyi
      # logban el -- ha a koordinatornak szolo POST elbukik, az is a logba
      # kerul, kulonben a riasztas-vesztes lathatatlan.
      _guard_http="$(cat "$INSTALL_DIR/store/.channels-guard-http.$$" 2>/dev/null || echo 000)"
      rm -f "$INSTALL_DIR/store/.channels-guard-http.$$"
      case "$_guard_http" in
        2*) : ;;
        *) echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: WARN guard alert POST failed (HTTP ${_guard_http:-000}) -- a fenti WARN nem erte el a koordinatort" >> "$INSTALL_DIR/store/channels-failures.log" ;;
      esac
      unset _guard_port _guard_http
    fi
  fi
  # Trigger 2 (below): an install that HAS run isolated before. Its
  # .channels-config dir is still on disk, yet this boot resolved to the shared
  # root -- so the isolation setting was LOST, e.g. store/config-overrides.json
  # deleted with no .env key backing it. Needing that dir is what makes this
  # trigger blind on a fresh install, hence trigger 1.
  if [ -z "$CFG_ENV" ] && [ "${MAIN_AUTH_EFFECTIVE:-}" != api ] && [ -d "$INSTALL_DIR/.channels-config" ]; then
    # Only a launch without a token depends on the shared login (AUTHEXPIREDSTART1223).
    if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
      _guard_auth="It signs in with the setup-token."; _guard_auth_hu="A belepest a setup-token adja."
    else
      _guard_auth="Auth rides the rotating shared session and can 401."; _guard_auth_hu="Az auth a rotalodo shared sessionbol megy, 401-veszely."
    fi
    echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: WARN main-agent starting on SHARED ~/.claude although isolated dir $INSTALL_DIR/.channels-config exists -- MAIN_AGENT_ISOLATED_CONFIG resolution came back empty (overrides/.env key lost?). $_guard_auth" >> "$INSTALL_DIR/store/channels-failures.log"
    if [ -f "$INSTALL_DIR/store/.dashboard-token" ]; then
      _guard_port="$(grep -E '^WEB_PORT=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
      curl -s --max-time 5 -X POST "http://localhost:${_guard_port:-3420}/api/messages" \
        -H "Content-Type: application/json" \
        -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$INSTALL_DIR/store/.dashboard-token")") \
        -d "{\"from\":\"$(_guard_sender)\",\"to\":\"${MAIN_AGENT_ID:-marveen}\",\"content\":\"[GUARD] A channels session most a KOZOS ~/.claude alol indult, pedig letezik izolalt config dir (.channels-config). A MAIN_AGENT_ISOLATED_CONFIG beallitas valoszinuleg elveszett (store/config-overrides.json torlodott es nincs .env kulcs). $_guard_auth_hu Teendo: MAIN_AGENT_ISOLATED_CONFIG=1 visszaallitasa, majd channels session restart.\"}" \
        -o /dev/null -w '%{http_code}' 2>>"$INSTALL_DIR/store/channels-failures.log" > "$INSTALL_DIR/store/.channels-guard-http.$$" || true
      # Honest delivery (NOTIFYVAKSWEEP826 zaro kor): a fenti WARN csak a helyi
      # logban el -- ha a koordinatornak szolo POST elbukik, az is a logba
      # kerul, kulonben a riasztas-vesztes lathatatlan.
      _guard_http="$(cat "$INSTALL_DIR/store/.channels-guard-http.$$" 2>/dev/null || echo 000)"
      rm -f "$INSTALL_DIR/store/.channels-guard-http.$$"
      case "$_guard_http" in
        2*) : ;;
        *) echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: WARN guard alert POST failed (HTTP ${_guard_http:-000}) -- a fenti WARN nem erte el a koordinatort" >> "$INSTALL_DIR/store/channels-failures.log" ;;
      esac
      unset _guard_port _guard_http
    fi
    unset _guard_auth _guard_auth_hu
  fi
  # Custom provider env for the main agent (e.g. LiteLLM/OpenCode endpoint).
  # The helper reads the main agent's customProvider from agent-config.json,
  # resolves the vault key, pre-stamps the x-api-key approval into .claude.json
  # so the TUI gate never fires, then prints the shell export prefix to inject
  # into the tmux launch command.
  #
  # Gate on dist/web/custom-providers.js (the key file the helper imports), NOT
  # on dist/web/agent-process.js (the outer gate covers the CFG_ENV block above).
  # If only agent-process.js is present but custom-providers.js is missing (e.g.
  # a stale dist from a partially-applied update), the helper would hit a
  # top-level import error and exit 1, causing an unconditional channel abort even
  # when no customProvider is configured. Inner gate prevents that.
  #
  # Exit-code contract: exit 0 + empty = no customProvider (legitimate, carry on).
  # exit 0 + non-empty = provider resolved, inject. exit 1 = customProvider IS
  # configured but cannot be used (missing def/key/baseUrl). On exit 1 we ABORT
  # rather than silently launching on the wrong (standard Claude/OAuth) backend.
  if [ -f "$INSTALL_DIR/dist/web/custom-providers.js" ]; then
    # Pass the isolated config dir only when it actually exists on disk, so the
    # helper can stamp x-api-key approval into the right .claude.json. An empty
    # arg makes it fall back to ~/.claude.json (the standard path).
    _cp_cfg_dir=""
    [ -d "${_cfg_dir:-}" ] && _cp_cfg_dir="${_cfg_dir:-}"
    # CUSTPROVFD3-1125: the prefix on fd 3, the helper's stdout and stderr to the failures log (the isolated-config
    # contract above): a line a dist module logs to fd 1 can never become part of the launch command.
    _cp_env="$(MARVEEN_CONTRACT_FD=3 "$_node_bin" "$INSTALL_DIR/scripts/main-agent-custom-provider.mjs" "$_cp_cfg_dir" 3>&1 2>>"$INSTALL_DIR/store/channels-failures.log" 1>&2)"
    _cp_rc=$?
    if [ "$_cp_rc" -ne 0 ]; then
      echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: main-agent-custom-provider exited $_cp_rc -- customProvider configured but broken; aborting to avoid silent wrong-backend launch (see channels-failures.log)" >> "$INSTALL_DIR/store/channels-failures.log"
      exit "$_cp_rc"
    fi
    if [ -n "$_cp_env" ]; then
      CUSTOM_PROVIDER_ENV="$_cp_env"
      # HOSTINGERROUTER1122: the provider's model comes as ANTHROPIC_MODEL in the env above. A --model flag (from
      # MAIN_AGENT_MODEL, .claude/settings.json or the shipped default) would override it and send the provider a model
      # it may not serve, so with a custom provider the flag is dropped.
      MODEL_FLAG=""
      echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: main-agent custom-provider env injected" >> "$INSTALL_DIR/store/channels-failures.log"
    fi
    unset _cp_env _cp_rc _cp_cfg_dir
  fi

  unset _cfg_raw _cfg_line _cfg_mode _cfg_dir
fi
unset _node_bin

# Re-seed hasCompletedOnboarding in the SHARED ~/.claude.json BEFORE launching
# the main claude. If the key was lost (2026-07-15 bootcamp incident), the
# fresh TUI parks on the first-run "Select login method" picker -- and the
# first-run guard below would blindly Enter it into a browser sign-in screen
# no headless box can complete. Atomic tmp+rename; an unparseable file is left
# for Claude Code to recover. Mirrors ensureSharedClaudeOnboarded() (the
# in-process respawn paths); this covers the channels.sh cold-boot path.
if command -v node >/dev/null 2>&1; then
  node -e '
    const fs = require("fs")
    const p = require("path").join(require("os").homedir(), ".claude.json")
    try {
      let j = {}
      if (fs.existsSync(p)) j = JSON.parse(fs.readFileSync(p, "utf-8"))
      if (j.hasCompletedOnboarding !== true) {
        j.hasCompletedOnboarding = true
        const t = p + ".tmp-" + process.pid
        fs.writeFileSync(t, JSON.stringify(j, null, 2) + "\n", { mode: 0o600 })
        fs.renameSync(t, p)
      }
    } catch (e) { /* unparseable/unwritable: leave for Claude Code */ }
  ' 2>/dev/null || true
fi

# Régi session takarítás
$TMUX kill-session -t "=$SESSION:" 2>/dev/null

# Reap orphan main-agent channel pollers (bun/node grandchildren of the
# previous tmux server). A tmux kill-session does not always tear them down,
# they keep polling getUpdates with the same bot token, and the fresh poller
# we spawn below 409-Conflicts on every cycle until the old one exits. The
# poller env contains *_STATE_DIR=<this main agent's channel dir>; argv does
# not, so `pkill -f` against the env var never matches. We grep `ps eww -e`
# instead, which surfaces each process environment on macOS BSD ps.
MAIN_CHAN_DIR="$INSTALL_DIR/.claude/channels/$CHANNEL_PROVIDER"
case "$CHANNEL_PROVIDER" in
  slack)    STATE_ENV_VAR="SLACK_STATE_DIR" ;;
  whatsapp) STATE_ENV_VAR="WHATSAPP_STATE_DIR" ;;
  teams)    STATE_ENV_VAR="TEAMS_STATE_DIR" ;;
  discord)  STATE_ENV_VAR="DISCORD_STATE_DIR" ;;
  gromzo)   STATE_ENV_VAR="GROMZO_STATE_DIR" ;;
  *)        STATE_ENV_VAR="TELEGRAM_STATE_DIR" ;;
esac
ORPHAN_PIDS="$(/bin/ps eww -e 2>/dev/null | awk -v needle="${STATE_ENV_VAR}=${MAIN_CHAN_DIR}" '$0 ~ needle { print $1 }')"
if [ -n "$ORPHAN_PIDS" ]; then
  # shellcheck disable=SC2086
  /bin/kill -TERM $ORPHAN_PIDS 2>/dev/null || true
  /bin/sleep 0.3
  # shellcheck disable=SC2086
  /bin/kill -KILL $ORPHAN_PIDS 2>/dev/null || true
fi

# Second reap pass for plugin builds that DON'T set *_STATE_DIR in the poller
# env (e.g. telegram@0.0.1). Those pollers carry CLAUDE_PLUGIN_ROOT=.../<provider>
# instead, so the STATE_DIR grep above never matches and orphans accumulate
# across restarts -> multiple getUpdates long-polls -> 409 Conflict -> the bot
# goes silent/flaky.
#
# Scope to THIS (main) agent only. The tmux server is SHARED across the fleet,
# and every sub-agent runs its OWN provider poller out of
# $INSTALL_DIR/agents/<name>/. Those processes carry that agent dir in their
# environment; the main agent's pollers do not. CLAUDE_PLUGIN_ROOT points at the
# shared user-level plugin cache for every agent, so it cannot tell main from
# sub on its own -- without the agents/ exclusion this pass SIGKILLs every live
# sub-agent poller on a main restart (they would only recover on each
# sub-agent's own next restart). A main orphan from an old build has no agent
# dir, so it is still reaped. index() is a literal (non-regex) substring test so
# an install path with regex metacharacters can't break the exclusion. The var
# is named `subdir` (not `sub`) because `sub` is a reserved awk function name and
# BSD/macOS awk syntax-errors on it.
# `ps axeww`, not `ps eww -e`: on macOS the latter drops every process without
# a controlling terminal, and an orphan whose tmux pane is gone is exactly that
# (card PSEWWMACOSBLIND1007). The first pass above is fixed in its own PR (#1738).
# The provider segment is matched INSIDE the CLAUDE_PLUGIN_ROOT value and must end
# on a path/version/space boundary (same rule as PLUGIN_ROOT_NEEDLE in
# src/web/channel-poller-reap.ts): a bare `$0 ~ "/telegram"` also hit a
# `/telegram-coordinator` plugin, or any process whose argv merely mentioned both
# strings. The slack plugin's cache dir is `slack-channel`.
case "$CHANNEL_PROVIDER" in
  slack) PLUGIN_SEG="/slack-channel" ;;
  # GROMZONOPROVIDER1108: the plugin cache dir is gromzo-channel; a left-over main Gromzo plugin goes like any other.
  gromzo) PLUGIN_SEG="/gromzo-channel" ;;
  *)     PLUGIN_SEG="/${CHANNEL_PROVIDER}" ;;
esac
ORPHAN_PIDS2="$(/bin/ps axeww 2>/dev/null | awk -v needle="CLAUDE_PLUGIN_ROOT=" -v prov="$PLUGIN_SEG" -v subdir="${INSTALL_DIR}/agents/" '$0 ~ (needle "[^ ]*" prov "([/@ ]|$)") && index($0, subdir) == 0 { print $1 }')"
if [ -n "$ORPHAN_PIDS2" ]; then
  # shellcheck disable=SC2086
  /bin/kill -TERM $ORPHAN_PIDS2 2>/dev/null || true
  /bin/sleep 0.3
  # shellcheck disable=SC2086
  /bin/kill -KILL $ORPHAN_PIDS2 2>/dev/null || true
fi

# #915: install-scoped main-agent channel state. The shared
# ~/.claude/channels/<provider>/ default meant any OTHER Claude Code session on
# this host (CLI, desktop app) loaded the same bot token, SIGTERMed the pid in
# bot.pid and took the bot over -- silently: no reply, empty transcript, no log
# line anywhere. Sub-agents were never affected because their launcher exports
# *_STATE_DIR; the main agent gets the same treatment now.
#
# One-time migration: MOVE (never copy) the legacy state into $MAIN_CHAN_DIR.
# A token left behind in the shared path keeps the hijack window open, so the
# legacy dir must end up with no live .env. The whole directory moves --
# access.json (pairing allowlist), inbox/, progress/, invites.json -- because
# a fresh-born state dir would silently drop the allowlist and delivery state.
# Runs AFTER the session kill + orphan reaps above, so nothing is polling out
# of the legacy dir while it moves. Idempotent: a migrated install skips both
# branches.
LEGACY_CHAN_DIR="$HOME/.claude/channels/$CHANNEL_PROVIDER"
if [ "$LEGACY_CHAN_DIR" != "$MAIN_CHAN_DIR" ] && [ -f "$LEGACY_CHAN_DIR/.env" ]; then
  if [ ! -f "$MAIN_CHAN_DIR/.env" ]; then
    mkdir -p "$(dirname "$MAIN_CHAN_DIR")"
    if [ ! -e "$MAIN_CHAN_DIR" ] && mv "$LEGACY_CHAN_DIR" "$MAIN_CHAN_DIR" 2>/dev/null; then
      echo "[channels] #915: migrated $LEGACY_CHAN_DIR -> $MAIN_CHAN_DIR"
    else
      # Target already exists (partial earlier run): move entry by entry.
      mkdir -p "$MAIN_CHAN_DIR"
      for _entry in "$LEGACY_CHAN_DIR"/.[!.]* "$LEGACY_CHAN_DIR"/*; do
        [ -e "$_entry" ] || continue
        mv "$_entry" "$MAIN_CHAN_DIR/" 2>/dev/null || true
      done
      echo "[channels] #915: merged $LEGACY_CHAN_DIR into $MAIN_CHAN_DIR"
    fi
  else
    # Both hold a .env (e.g. a fresh onboarding already wrote install-scoped):
    # the shared-path token must not stay live -- park it next to the new one,
    # keeping the file instead of deleting history.
    mv "$LEGACY_CHAN_DIR/.env" "$MAIN_CHAN_DIR/.env.legacy-$(date +%s)" 2>/dev/null || true
    echo "[channels] #915: parked stale legacy .env from $LEGACY_CHAN_DIR"
  fi
fi
# Export for this script AND build the launch-command prefix for the spawned
# session: the plugin honours *_STATE_DIR, and with it exported the main
# session's poller does carry it (measured in #915) -- the old comment claiming
# otherwise described the unexported state.
export "$STATE_ENV_VAR"="$MAIN_CHAN_DIR"
STATE_DIR_ENV="export ${STATE_ENV_VAR}=$(sh_single_quote "$MAIN_CHAN_DIR") && "
# gromzo has no channel state dir (no token, no access.json): nothing to export (GROMZONOPROVIDER1108).
[ "$CHANNEL_PROVIDER" = "gromzo" ] && STATE_DIR_ENV=""
# GCALMAINAGENTID1219: the main session always carries its own agent id in MARVEEN_MAIN_SESSION_ID, so a hook can tell
# it from a sub-agent (a sub-agent launch unsets it: CHANNEL_SCRUB_VARS, watchdog.sh). Its own name, not
# MARVEEN_AGENT_ID: that one is read by the vault client as the claimed agent (vault-dashboard-client.mjs), and the
# main session does not set it. The raw .env value, as channel-watchdog.sh, stuck-modal-guard.sh and
# buildMainSessionRespawnCmd export it; unset or empty is marveen.
STATE_DIR_ENV="${STATE_DIR_ENV}export MARVEEN_MAIN_SESSION_ID=$(sh_single_quote "${MAIN_AGENT_ID:-marveen}") && "
# TEAMSAPPROVECARD1118: the main agent's Teams plugin (0.3.3+) forwards a click on the dashboard's email approval card
# to this URL and never hands it to the session (claude-channel-teams docs/approval-cards.md). The plugin accepts only a
# loopback URL (127.0.0.1, [::1], localhost), so the URL names the loopback address the dashboard listens on for its
# WEB_HOST. Measured with node 22 on macOS: an unset/empty WEB_HOST, 127.0.0.1, 0.0.0.0 and :: all answer on 127.0.0.1;
# ::1 answers only on [::1]; localhost binds whichever address the resolver gives first (::1 on macOS), so it stays
# localhost and the plugin's fetch resolves it the same way (Bun tried both addresses). A dashboard bound to one
# non-loopback address is not reachable on loopback: nothing is exported, and the plugin answers such a click with its
# fixed "decide on the dashboard" card.
if [ "$CHANNEL_PROVIDER" = "teams" ]; then
  _approval_port="$(grep -E '^WEB_PORT=' "$INSTALL_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r"'"'"' ')"
  case "$_approval_port" in ''|*[!0-9]*) _approval_port=3420 ;; esac
  _approval_host="$(grep -E '^WEB_HOST=' "$INSTALL_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r"'"'"' ')"
  case "$_approval_host" in
    ''|127.0.0.1|0.0.0.0|::) _approval_origin="127.0.0.1" ;;
    ::1|'[::1]') _approval_origin="[::1]" ;;
    localhost) _approval_origin="localhost" ;;
    *) _approval_origin="" ;;
  esac
  if [ -n "$_approval_origin" ]; then
    STATE_DIR_ENV="${STATE_DIR_ENV}export MARVEEN_APPROVAL_URL=$(sh_single_quote "http://${_approval_origin}:${_approval_port}/api/approvals/teams-card-action") && "
  else
    echo "[channels] TEAMSAPPROVECARD1118: WEB_HOST=$_approval_host is not loopback; Teams approval-card clicks are not forwarded"
  fi
fi
# TEAMSAPPROVECARD1118 end

# MAINSTATEOBS1212: the agent-state-observer mod for the main session, so the dashboard's quota reading has a
# mod-state file from the agent that spends the quota. Opt-in: MAIN_AGENT_STATE_OBSERVER=1 in .env (default OFF).
# The prefix is the very text sub-agents get (stateObserverLaunchEnv, via scripts/main-agent-state-observer.mjs):
# CLAUDE_CODE_PLUGIN_DIRS + MARVEEN_AGENT_ID + MARVEEN_STATE_OBSERVER_DIR. No other mod uses CLAUDE_CODE_PLUGIN_DIRS
# in this command (measured by grep 2026-12-12), so there is nothing to append to. Flag off, CLI below 2.1.287 or
# unmeasurable, no node/dist, or any helper failure: the prefix stays empty and the session starts as before. The
# contract rides fd 3 (see main-agent-isolated-config.mjs). Accepted: ONE line that starts `export CLAUDE_CODE_PLUGIN_DIRS=`,
# ends ` && ` and carries no `;`, `&`, `|` or backtick between the two (the helper quotes its own output, so a
# legitimate value never has them). A flag that is set but is not the literal 1 (e.g. a CRLF-saved `1`) logs one line.
STATE_OBSERVER_ENV=""
# _node_bin is unset above (line ~1523); resolve it again for this block.
_node_bin="${_node_bin-$(command -v node || true)}"
if [ -n "$MAIN_AGENT_STATE_OBSERVER" ] && [ "$MAIN_AGENT_STATE_OBSERVER" != "1" ]; then
  echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: MAIN_AGENT_STATE_OBSERVER is set but is not the literal 1 (a CRLF-saved .env line?) -- observer off." >> "$INSTALL_DIR/store/channels-failures.log"
fi
if [ "$MAIN_AGENT_STATE_OBSERVER" = "1" ]; then
  if [ -n "$_node_bin" ] && [ -f "$INSTALL_DIR/dist/web/state-observer.js" ] && [ -f "$INSTALL_DIR/scripts/main-agent-state-observer.mjs" ]; then
    _so_raw="$(MARVEEN_CONTRACT_FD=3 "$_node_bin" "$INSTALL_DIR/scripts/main-agent-state-observer.mjs" "$MAIN_AGENT_STATE_OBSERVER" "${MAIN_AGENT_ID:-marveen}" "$CLAUDE" 3>&1 2>>"$INSTALL_DIR/store/channels-failures.log" 1>&2 || true)"
    case "$_so_raw" in
      "export CLAUDE_CODE_PLUGIN_DIRS="*" && ")
        _so_core="${_so_raw#export CLAUDE_CODE_PLUGIN_DIRS=}"
        _so_core="${_so_core% && }"
        if [ "$(printf '%s\n' "$_so_raw" | wc -l | tr -d ' ')" = "1" ] && ! printf '%s' "$_so_core" | grep -q '[;&|`]'; then
          STATE_OBSERVER_ENV="$_so_raw"
        else
          echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: WARN main-agent-state-observer.mjs printed a multi-line or command-separator value -- observer skipped." >> "$INSTALL_DIR/store/channels-failures.log"
        fi
        ;;
      "") ;;
      *) echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: WARN main-agent-state-observer.mjs printed an unexpected value -- observer skipped." >> "$INSTALL_DIR/store/channels-failures.log" ;;
    esac
    unset _so_raw _so_core
    # Fold the prefix into STATE_DIR_ENV (the main session's env-export prefix, which the Teams block above already
    # extends the same way): both launch commands and every source pin on them stay byte-identical.
    STATE_DIR_ENV="${STATE_DIR_ENV}${STATE_OBSERVER_ENV}"
  else
    echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh: MAIN_AGENT_STATE_OBSERVER=1 but node or the dist build is missing -- observer skipped." >> "$INSTALL_DIR/store/channels-failures.log"
  fi
fi

# P1 FIX: put the Claude auth token into the tmux SERVER global env BEFORE
# new-session. A new session inherits the tmux SERVER's global environment, not
# this shell's. The tmux server is SHARED across every agent, so if a sub-agent
# created the server first, this shell's `export CLAUDE_CODE_OAUTH_TOKEN` (above)
# never reaches the channels claude -> "Not logged in" until the hourly restart.
# Setting it -g makes the launch order irrelevant. Safe to share globally: every
# agent uses the same Claude login (unlike the channel tokens scrubbed above,
# which DO conflict and are -u'd).
#
# `start-server` first, because the "no server yet -> new-session inherits this
# shell's env" assumption below is only safe when NOTHING ELSE creates the
# server in between. At boot it does: systemd starts marveen-channels and
# marveen-dashboard in the same second, and the dashboard's worker sessions win
# the race about half the time. Then `set-environment -g` silently no-ops (no
# server), the dashboard creates the server WITHOUT the token, and our
# new-session inherits that empty global env instead of this shell's -- the
# channels claude comes up "Not logged in - Please run /login" and the Telegram
# plugin dies in a restart loop, on a headless box where /login is impossible.
# Creating the server ourselves makes set-environment -g always land, which is
# what the fix intended. start-server is idempotent and cheap.
#
# CHANNELSAUTHRACE923 (measured 2026-09-23, tmux 3.3a): `start-server` does
# NOT keep a server alive -- with no session it exits at once (exit-empty),
# so the set-environment -g calls below answered "no server running" and were
# lost. When the dashboard's worker session then created the server, our
# new-session inherited its token-less global env: the channels claude came up
# "Not logged in", --channels ignored, Telegram dead, silently. Two layers now:
#   1. OUR pane sources the token from a 0600 file before anything else runs
#      (TOKENARGV929; it used to ride on new-session `-e`, which left it in the
#      tmux server's command line), so this session has it whoever created
#      the server;
#   2. the globals are set again right AFTER new-session, when a server
#      certainly exists, so a later pane relaunch (auto-restart runner) and
#      every sub-agent session inherit them too.
_tmux_set_auth_globals() {
  if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
    $TMUX set-environment -g CLAUDE_CODE_OAUTH_TOKEN "$CLAUDE_CODE_OAUTH_TOKEN" 2>/dev/null || true
  fi
  # APIKEYSCOPE1107: the key goes into the SERVER global env (and with it into every new pane) only on a key-only
  # install. Otherwise it is removed from there, so a server that still carries it from an older version is cleaned
  # on this start (panes already running keep their copy until they restart). The main session itself gets its key
  # from the pane-auth file below, and the respawn paths source that file too.
  if [ "$KEY_MODE" = keyonly ] && [ -n "${ANTHROPIC_API_KEY:-}" ]; then
    $TMUX set-environment -g ANTHROPIC_API_KEY "$ANTHROPIC_API_KEY" 2>/dev/null || true
  else
    $TMUX set-environment -g -u ANTHROPIC_API_KEY 2>/dev/null || true
  fi
  # Propagate the prompt-suggestion disable to every sub-agent tmux session.
  $TMUX set-environment -g CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION false 2>/dev/null || true
  # CHANSPARE925: and the Agent-view kill switch (see the export above).
  $TMUX set-environment -g CLAUDE_CODE_DISABLE_AGENT_VIEW 1 2>/dev/null || true
  # ROOTRESPAWN1001: a pane gets the tmux SERVER's environment, so the IS_SANDBOX
  # export above reaches it only when this script created the server. Put it in
  # the server's global env on a root host, so a later respawn of any pane (the
  # dashboard's recovery, a manual respawn of the dead pane) inherits it too.
  if [ "$(id -u)" = "0" ]; then $TMUX set-environment -g IS_SANDBOX 1 2>/dev/null || true; fi
  # Same for the auto-updater kill switch. A plain `export` above only reaches
  # sessions that inherit THIS shell, i.e. only when channels.sh happened to
  # create the tmux server first; the dashboard's worker sessions often win that
  # race. -g covers every session created AFTER this line, which matters here
  # because it takes exactly two self-updating sessions to wipe the shared
  # global install. It does NOT reach a session that already exists: after a
  # reboot the worker sessions usually predate it, so agent-worker.ts sets the
  # variable in its own launch line (WORKERAUTOUPDATE1011) instead of relying
  # on this.
  $TMUX set-environment -g DISABLE_AUTOUPDATER 1 2>/dev/null || true
}
# start-server, too, runs without the state-dir var exported above (same rule
# as TMUXSERVERREAP929 for new-session). With exit-empty on (the default) the
# server it forks exits at once, but under `set -g exit-empty off` (a user
# tmux.conf) it LIVES, carrying <PROVIDER>_STATE_DIR in its own environ and
# global env: every session created before the -g -u below inherits the main
# session's channel dir, and the server process itself matches the reap's env
# needle for its whole life (measured with tmux 3.4 on an isolated socket).
env -u "$STATE_ENV_VAR" $TMUX start-server 2>/dev/null || true
# APIKEYSCOPE1107 (Samu 72223): ONCE after the update, when .env holds an API key, the owner hears what changed and
# what to do, through the usual alert path. The stamp is written only after notify.sh succeeded (a failed send is
# tried again on the next start). In the background: a slow channel must not hold the launch. The key's value is
# never in the text (the sentence names the variable), never in argv, never in a log.
# MAINAUTHSWITCH1107: a new stamp name. Develop installs already sent B's text (without the switch) under the old
# name; the release text names the switch, and each install hears it once.
_notice_stamp="$INSTALL_DIR/store/.notice-apikey-scope-switch-1107"
if [ ! -e "$_notice_stamp" ] && grep -qE '^ANTHROPIC_API_KEY=.' "$INSTALL_DIR/.env" 2>/dev/null \
   && declare -F auth_key_mode_notice >/dev/null; then
  _notice_text="$(auth_key_mode_notice "$KEY_MODE" "$(cat "$INSTALL_DIR/.lang" 2>/dev/null || echo hu)")"
  if [ -n "$_notice_text" ]; then
    ( bash "$INSTALL_DIR/scripts/notify.sh" "$_notice_text" >/dev/null 2>&1 && : > "$_notice_stamp" ) &
  fi
  unset _notice_text
fi
unset _notice_stamp
# MAINAUTH1107: the owner chose the API key for the main agent and this start does not honour it (a conflict, or the
# key approval could not be written): tell them once per distinct cause, through the usual alert path (notify.sh, not
# the main agent: it may be the broken one). The marker is written only after a successful send; a resolved problem
# removes it, so the same cause coming back later is told again.
_ma_alert="$INSTALL_DIR/store/.main-auth-alerted"
if [ "${MAIN_AUTH_CONFIGURED:-}" = api ] && declare -F main_auth_problem_notice >/dev/null; then
  # (MAIN_AUTH_CONFIGURED is set by the contract line only; a write failure that sent the pane to the bash fallback
  # keeps it, so the owner hears about that too.)
  _ma_cause="${MAIN_AUTH_CONFLICT:--}|${MAIN_AUTH_FAILED:--}"
  _ma_text="$(main_auth_problem_notice "${MAIN_AUTH_CONFLICT:--}" "${MAIN_AUTH_FAILED:--}" "$(cat "$INSTALL_DIR/.lang" 2>/dev/null || echo hu)")"
  if [ -n "$_ma_text" ]; then
    if [ "$(cat "$_ma_alert" 2>/dev/null)" != "$_ma_cause" ]; then
      ( bash "$INSTALL_DIR/scripts/notify.sh" "$_ma_text" >/dev/null 2>&1 && printf '%s' "$_ma_cause" > "$_ma_alert" ) &
    fi
  else
    rm -f "$_ma_alert" 2>/dev/null || true
  fi
  unset _ma_cause _ma_text
elif [ "${MAIN_AUTH_APPLIED:-}" = 1 ]; then
  rm -f "$_ma_alert" 2>/dev/null || true
fi
unset _ma_alert
_tmux_set_auth_globals

# Layer 1 of CHANNELSAUTHRACE923, WITHOUT the secret in any argv (TOKENARGV929).
# It used to be `new-session -e CLAUDE_CODE_OAUTH_TOKEN=<value>`: when that
# new-session is what creates the tmux server (after a reboot it usually is),
# the server process KEEPS that command line for its whole life, so the fleet
# token sat in plain `ps -axo command` output for every local process to read
# (measured 2026-09-29 on the main host). Now the values go into a 0600 file
# and the pane's own shell sources it before anything else runs, the same
# "evaluated in the launched shell, never in argv" rule as the $(cat) in
# CFG_ENV above. CFG_ENV still comes AFTER it in the pane command, so a mode
# that exports its own token keeps overriding this one, as it did with -e.
# Scope: this removes the secret from the tmux SERVER's command line (it lives
# as long as the server). Layer 2's `set-environment -g NAME value` still puts it
# on a short-lived tmux CLIENT argv, which exits at once and is not the server.
# The file is rewritten on every launch; store/ is gitignored.
AUTH_PANE_ENV=""
_auth_file="$INSTALL_DIR/store/.channels-pane-auth"
# MAINAUTH1107: the post-file is sourced right after CFG_ENV in both new-session lines below (and in every respawn).
AUTH_POST_ENV="{ [ ! -f $(sh_single_quote "$INSTALL_DIR/store/.channels-pane-auth-post") ] || . $(sh_single_quote "$INSTALL_DIR/store/.channels-pane-auth-post"); } && "
# The fallback writer below hands the main pane the key only on a key-only install (B's rule): on a subscription
# install an unapproved key would stop the pane at "Detected a custom API key".
_auth_key_for_pane=""
[ "$KEY_MODE" = keyonly ] && _auth_key_for_pane="${ANTHROPIC_API_KEY:-}"
if [ "${MAIN_AUTH_APPLIED:-}" = 1 ]; then
  # main-auth wrote the file for this mode (and removed it when the mode needs none).
  [ -f "$_auth_file" ] && AUTH_PANE_ENV=". $(sh_single_quote "$_auth_file") && "
elif [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] || [ -n "$_auth_key_for_pane" ]; then
  # Fallback (no main-auth): a post-file from an earlier main-auth run would follow a mode this boot did not decide,
  # and its launch record would tell the reauth-healer the pane runs on a key.
  rm -f "$INSTALL_DIR/store/.channels-pane-auth-post" "$INSTALL_DIR/store/.main-auth-launched" 2>/dev/null || true
  _q() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
  # Written to a NEW file (mktemp: 0600, O_EXCL, never follows a symlink) and
  # renamed over the final name, so the value never lands in a pre-existing
  # wider-mode file or through a symlink planted at that path (Geri, #1647
  # review: `umask 077; : >` only applies to a file it CREATES, and `>` follows
  # a symlink). mv replaces the name itself, not a symlink's target.
  # Every failure below is NAMED (store/channels-failures.log + stderr), never
  # silent: without the file the pane starts with no token whenever the dashboard
  # worker created the tmux server first, and the old `-e` path had no such
  # failure mode. A failed or empty write is never renamed over the final name.
  # The launch still proceeds: layer 2 (set-environment -g) is the fallback.
  _auth_fail() {
    local _m
    _m="$(date '+%Y-%m-%d %H:%M:%S') channels.sh: WARN pane auth file NOT written ($1): the channels pane gets the token only through the tmux server global env"
    echo "$_m" >> "$INSTALL_DIR/store/channels-failures.log" 2>/dev/null || true
    echo "$_m" >&2
  }
  # A launch killed between mktemp and mv leaves a 0600 temp file that holds the
  # token: sweep those before writing a new one. Only STALE ones (older than a
  # minute): a concurrent launch may be between its own mktemp and mv right now,
  # and sweeping its live temp file would make its next write create a fresh
  # file (see the umask below) or rename nothing.
  find "$(dirname "$_auth_file")" -maxdepth 1 -type f -name "$(basename "$_auth_file").??????" -mmin +1 -exec rm -f {} + 2>/dev/null || true
  _auth_tmp="$(mktemp "$_auth_file.XXXXXX" 2>/dev/null)" || _auth_tmp=""
  if [ -z "$_auth_tmp" ]; then
    _auth_fail "mktemp failed"
  else
    # The writes run under umask 077: should the temp file vanish between mktemp
    # and here, `>>` creates a new one, and that one must be 0600 too.
    if (
      umask 077
      if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
        printf 'export CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$(_q "$CLAUDE_CODE_OAUTH_TOKEN")" >> "$_auth_tmp" || exit 1
      fi
      if [ -n "$_auth_key_for_pane" ]; then
        printf 'export ANTHROPIC_API_KEY=%s\n' "$(_q "$_auth_key_for_pane")" >> "$_auth_tmp" || exit 1
      fi
    ) 2>/dev/null; then _auth_ok=1; else _auth_ok=0; fi
    if [ "$_auth_ok" != 1 ] || [ ! -s "$_auth_tmp" ]; then
      _auth_fail "write failed"
      rm -f "$_auth_tmp" 2>/dev/null || true
    elif mv -f "$_auth_tmp" "$_auth_file"; then
      AUTH_PANE_ENV=". $(sh_single_quote "$_auth_file") && "
    else
      _auth_fail "rename failed"
      rm -f "$_auth_tmp" 2>/dev/null || true
    fi
  fi
  unset -f _auth_fail
  unset _auth_ok
  unset -f _q
  unset _auth_tmp
else
  [ "${MAIN_AUTH_APPLIED:-}" = 1 ] || rm -f "$INSTALL_DIR/store/.main-auth-launched" 2>/dev/null || true
  rm -f "$_auth_file" "$INSTALL_DIR/store/.channels-pane-auth-post" 2>/dev/null || true
fi
unset _auth_file _auth_key_for_pane

# Owner commands (ELSOKOR922 spec D-4): the Telegram plugin answers /status
# and /help itself, so those two never reach the session's command hook. Take
# them out of every cached plugin version BEFORE the plugin is spawned.
# Idempotent; a missing anchor (plugin update) leaves the file unchanged and
# logs one loud line; never fails the start. A plugin version downloaded
# during this start is patched at the next one. Only the cache THIS session
# launches from is written (its own CLAUDE_CONFIG_DIR when CFG_ENV set one
# above, else the inherited one / ~/.claude), never the user-level cache on
# top. The outcome lands in store/telegram-plugin-patch.json for /status.
if [ "$CHANNEL_PROVIDER" = "telegram" ]; then
  if [ -n "$CFG_ENV" ]; then
    CLAUDE_CONFIG_DIR="$_MAIN_CFG_DIR" python3 "$INSTALL_DIR/scripts/patch-telegram-plugin.py" --state "$INSTALL_DIR/store/telegram-plugin-patch.json" 2>> "$INSTALL_DIR/store/channels-failures.log" || true
  else
    python3 "$INSTALL_DIR/scripts/patch-telegram-plugin.py" --state "$INSTALL_DIR/store/telegram-plugin-patch.json" 2>> "$INSTALL_DIR/store/channels-failures.log" || true
  fi
fi

# Discord answer buttons (DCBTN1023): the plugin's reply tool gets an optional
# `buttons` list. Same rules as the Telegram patch above: before the plugin is
# spawned, only the cache this session launches from, idempotent, a missing
# anchor leaves the file unchanged with one loud line, never fails the start.
# Also when Discord is only co-listened (CHANNEL_PLUGINS_EXTRA).
case " $CHANNEL_PROVIDER $CHANNEL_PLUGINS_EXTRA " in
  *" discord "*|*" discord@"*)
    if [ -n "$CFG_ENV" ]; then
      CLAUDE_CONFIG_DIR="$_MAIN_CFG_DIR" python3 "$INSTALL_DIR/scripts/patch-discord-plugin.py" --state "$INSTALL_DIR/store/discord-plugin-patch.json" 2>> "$INSTALL_DIR/store/channels-failures.log" || true
    else
      python3 "$INSTALL_DIR/scripts/patch-discord-plugin.py" --state "$INSTALL_DIR/store/discord-plugin-patch.json" 2>> "$INSTALL_DIR/store/channels-failures.log" || true
    fi
    ;;
esac

# Hybrid channel-coordinator model: the native plugin stays the PRIMARY inbound
# path (it always polls getUpdates here -- never outbound-only). The standalone
# marveen-channel-coordinator only BACKFILLS while this session's plugin is
# down, so there is never a second concurrent poller in steady state. Nothing to
# set here: the coordinator gates itself on native liveness.

# Tmux session indítás
#
# Always start a fresh conversation. --continue is intentionally omitted:
# the cwd-based project dir may contain the user's own CLI sessions, and
# resuming one of those loses the --channels activation state, causing
# "Channel notifications skipped: server not in --channels list" errors.
#
# Idempotent launch: the service runs KillMode=process so a `systemctl stop`
# no longer cgroup-kills the SHARED tmux server (which would tear down every
# sibling agent session on this host -- the 2026-06-26 fleet-wide outage). The
# trade-off is that a prior "$SESSION" can survive into this relaunch, so kill
# just THIS session first -- never the server, never another agent's session --
# otherwise new-session below fails with "duplicate session".
#
# BOOTSTAGGER1007 (a): first, wait (bounded) until the primary and every
# co-listen provider's host resolves. After a power cut the main session was
# started before DNS was up, the Slack plugin's MCP connect failed for good
# ("getaddrinfo ENOTFOUND slack.com"), and the owner's main channel stayed deaf
# for 30 minutes. With the network up this is one lookup per host.
# shellcheck disable=SC2046,SC2086
wait_for_channel_hosts $(channel_wait_hosts "$CHANNEL_PROVIDER" $CHANNEL_PLUGINS_EXTRA) || true
$TMUX kill-session -t "=$SESSION:" 2>/dev/null || true
# GROMZONEEDSAUTH1109 (Samu 74033): a launch that carries the Gromzo channel first takes the Gromzo server's cached
# needs-auth entry out of the config dir it launches with. Measured on the QA VPS 11-09 (V30, V31): a gromzo-pending
# session's failed plugin start left "plugin:gromzo-channel:gromzo" in <config dir>/mcp-needs-auth-cache.json, and the
# next session skipped that server at start and stayed deaf until a /mcp reconnect. Only that key goes, the rest of the
# file stays byte for byte; anything unexpected is a no-op with its reason (src/web/gromzo-needs-auth.ts). The line goes
# to this script's stderr (channels.error.log), and a failure never blocks the start. The config dir is the one this
# session launches with: its own CLAUDE_CONFIG_DIR when CFG_ENV set one, else the inherited one / ~/.claude.
case " $CHANNELS_ARG " in
  *" plugin:gromzo-channel@gromzo-local "*)
    if [ -n "$CFG_ENV" ]; then _gz_na_dir="$_MAIN_CFG_DIR"; else _gz_na_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; fi
    if command -v node >/dev/null 2>&1 && [ -f "$INSTALL_DIR/scripts/gromzo-needs-auth-clear.mjs" ]; then
      node "$INSTALL_DIR/scripts/gromzo-needs-auth-clear.mjs" "$_gz_na_dir" || true
    else
      echo "gromzo-needs-auth: no-op: node or scripts/gromzo-needs-auth-clear.mjs missing: $_gz_na_dir" >&2
    fi
    unset _gz_na_dir
    ;;
esac
# TMUXSERVERREAP929: create the session WITHOUT this shell's state-dir var in
# the tmux client's environment. The export above is meant for THIS session's
# claude/poller, and the command below re-exports it for the pane anyway. But
# when this new-session is what creates the shared tmux server (after a host
# reboot it usually is -- `start-server` alone does not keep a server alive,
# see CHANNELSAUTHRACE923), the server inherits the client's environment:
# (1) the pre-respawn poller reap's env scan then matched the tmux server
# process itself and killed it, taking every agent session on the host with it
# (measured on a live host three times in 17 hours), and (2) the var landed in
# the server's global environment, so every sub-agent session inherited the
# MAIN session's channel state dir. The -g -u after the launch cleans a server
# polluted earlier.
env -u "$STATE_ENV_VAR" $_AKM_ENV_UNSET $TMUX new-session -d -s "$SESSION" -c "$INSTALL_DIR" \
  "${AUTH_PANE_ENV}${STATE_DIR_ENV}${MCP_BATCH_ENV}${CFG_ENV}${AUTH_POST_ENV}${CUSTOM_PROVIDER_ENV}${GROMZO_ENV}$CLAUDE --dangerously-skip-permissions${EXTRA_SETTINGS_FLAG} ${MODEL_FLAG}${CHANNELS_ARG}"
# The server certainly exists now: see CHANNELSAUTHRACE923 above.
_tmux_set_auth_globals
# remain-on-exit: without this, if the pane's claude process dies for ANY
# reason (crashed plugin, OOM, a reap step killing its poller out from under
# it) while it is the session's only window, tmux auto-closes the pane AND
# the session with it. The auto-restart runner's forced pane relaunch
# (auto-restart-runner.ts's restartMainChannelsSession, see channel-monitor.ts)
# then fails with "can't find pane: $SESSION" because there is nothing left to
# relaunch into -- root-caused 2026-09-19 (card 08a02137): the pre-relaunch
# poller reap was killing the LIVE main session's poller (channels.sh now
# exports STATE_DIR_ENV for main too, so the reap's env-var match hits the
# current poller, not just stale ones), crashing claude's channel MCP
# connection and collapsing the pane before the relaunch could run. With
# remain-on-exit on, the pane survives as "dead" and the relaunch can always
# find and reuse it. (Also fixed at the reap itself, see channel-poller-reap.ts;
# this is the defense-in-depth layer, not the only fix.)
$TMUX set-option -t "=$SESSION:" remain-on-exit on 2>/dev/null || true
$TMUX set-environment -g -u "$STATE_ENV_VAR" 2>/dev/null || true

# Session startup guard: a Claude Code first-run dialogusait auto-accept-eljuk
# kulonben a headless session orokre parkolna a prompton es a Telegram plugin
# soha nem toltodne be. Tobb fajta dialog elofordulhat:
#  - "Bypass Permissions mode" (--dangerously-skip-permissions confirmation,
#    valasz: 2 Enter = "Yes, I accept")
#  - a folder-trust dialogus (valasz: 1 Enter). KET szoveget kell nezni, mert
#    a Claude Code 2.1.246 atirta a panelt: a regi kerdes ("Do you trust the
#    files in this folder?") ELTUNT, az uj panel a "Quick safety check: ..."
#    mondattal kezdodik es az opcio szovege "Yes, I trust this folder".
#    A HORGONY az OPCIO-SZOVEG, mert az a funkcionalis elem; a folotte levo
#    mondat az, amit a szallito atir (epp most tette). A regi kerdes marad a
#    regebbi CLI-verziok miatt -- a regi panel opcioja "Yes, proceed" volt,
#    tehat egyik string sem fedi le onmagaban mindket verziot. (TRUSTGATE901)
#    FIGYELEM: az uj panel NEM tartalmazza a "Welcome to Claude Code" bannert,
#    tehat a lenti welcome-ag sem kapta el -- a session csendben parkolt.
#  - "Welcome to Claude Code" / kezdo vezetes (Enter a folytatashoz)
# 12 sec timeout ket retry-jal, mert WSL/tmux paint slow lehet first-run-on.
#
# EPERM fallback (Claude Code 2.1.183+ regression): launching --channels in a
# trusted project directory throws EPERM before any dialog appears. Detected
# below; one auto-restart from /tmp where the trust dialog fires instead.
# TRUSTGATE901: NEM szamra es NEM alapertelmezesre. A 2.1.252 eldobta az
# "1."/"2." szamozast (a "1" igy semmit nem valaszt) ES a "No, exit" lett
# az elso, kijelolt opcio -- a regi "1" + Enter tehat AKTIVAN a kilepest
# valasztotta egy friss telepitesen. A valaszt a pane-bol olvassuk ki:
# ha a kurzor sora maga a "yes", eleg a megerosites; ha a KOZVETLENUL
# alatta levo sor az, egyet lepunk le. Barmi mas alaknal NEM nyomunk
# semmit -- se Entert, se Escape-et: ezen a panelen egyik sem semleges
# (az Escape maga a "No, exit"), tehat a nem-cselekves a helyes.
# Ugyanez a kockazat all a bypass-panelre: ott is a "No, exit" az elso opcio.
_answer_accept_dialog() {
  _cur=$(printf '%s\n' "$1" | grep -n "❯" | head -1 | cut -d: -f1)
  _yes=$(printf '%s\n' "$1" | grep -n "Yes" | grep -v "No, exit" | head -1 | cut -d: -f1)
  if [ -n "$_cur" ] && [ -n "$_yes" ] && [ "$_yes" = "$_cur" ]; then
    $TMUX send-keys -t "=$SESSION:" Enter
  elif [ -n "$_cur" ] && [ -n "$_yes" ] && [ "$_yes" = "$((_cur + 1))" ]; then
    $TMUX send-keys -t "=$SESSION:" Down
    sleep 1
    $TMUX send-keys -t "=$SESSION:" Enter
  else
    echo "channels.sh: elfogado dialogus ismeretlen alakban -- nem kuldok billentyut (TRUSTGATE901)" >&2
  fi
  unset _cur _yes
}

_eperm_restarted=0
# #2389: the guard watches the pane for CHANNELS_BOOT_GUARD_S seconds (default
# 90, was a fixed 12). REPORTED (2026-10-31, Linux/Discord): on a lagging boot
# the trust dialog was drawn after the 12 s window, nobody answered it, and the
# session sat on it until the /rename step. The loop still leaves at once on the
# ready banner, so a normal boot does not wait longer. Not a positive integer ->
# the default.
_boot_guard_s="${CHANNELS_BOOT_GUARD_S:-90}"
case "$_boot_guard_s" in ''|*[!0-9]*|0) _boot_guard_s=90 ;; esac
i=0
while [ "$i" -lt "$_boot_guard_s" ]; do
  i=$((i + 1))
  sleep 1
  pane=$($TMUX capture-pane -t "=$SESSION:" -p 2>/dev/null || true)
  case "$pane" in
    *"EPERM"*|*"Operation not permitted"*|*"operation not permitted"*)
      if [ "$_eperm_restarted" = "0" ]; then
        _eperm_restarted=1
        $TMUX kill-session -t "=$SESSION:" 2>/dev/null
        _CHANNELS_STARTDIR="$(mktemp -d /tmp/marveen-channels-XXXXXX)"
        # Carry the project CLAUDE.md into the fallback cwd so the session keeps
        # Marveen's instructions/personality instead of running as a generic,
        # context-less assistant (the biggest degradation of the /tmp fallback).
        # Best-effort: a symlink failure degrades to the prior behaviour and
        # never blocks startup. The trust dialog for the fresh /tmp path still
        # fires and is handled by the guard below; EPERM is keyed on the
        # registered project path, not on file presence, so seeding CLAUDE.md
        # does not re-trigger it.
        #
        # NOTE: the project-scoped MCP servers (gmail/calendar) are NOT restored
        # here. Claude Code keys those by project PATH in ~/.claude.json, not in
        # the project .mcp.json, so a random /tmp path has no entry and symlinking
        # files cannot bring them back. Restoring them needs a separate, more
        # invasive change (a stable fallback dir + a seeded ~/.claude.json project
        # entry); see the PR description / card 7EB18437.
        [ -e "$INSTALL_DIR/CLAUDE.md" ] && ln -sf "$INSTALL_DIR/CLAUDE.md" "$_CHANNELS_STARTDIR/CLAUDE.md" 2>/dev/null || true
        env -u "$STATE_ENV_VAR" $_AKM_ENV_UNSET $TMUX new-session -d -s "$SESSION" -c "$_CHANNELS_STARTDIR" \
          "${AUTH_PANE_ENV}${STATE_DIR_ENV}${MCP_BATCH_ENV}${CFG_ENV}${AUTH_POST_ENV}${CUSTOM_PROVIDER_ENV}${GROMZO_ENV}$CLAUDE --dangerously-skip-permissions${EXTRA_SETTINGS_FLAG} ${MODEL_FLAG}${CHANNELS_ARG}"
        # See the primary new-session above: remain-on-exit keeps the pane
        # (and session) alive if claude dies early, so the scheduled relaunch
        # can always find it. This is the /tmp-fallback launch path, same fix.
        $TMUX set-option -t "=$SESSION:" remain-on-exit on 2>/dev/null || true
        unset _CHANNELS_STARTDIR
      fi
      continue
      ;;
    *"Bypass Permissions mode"*"Yes, I accept"*)
      _answer_accept_dialog "$pane"
      sleep 1
      continue
      ;;
    *"Do you trust the files in this folder?"*|*"Yes, I trust this folder"*)
      _answer_accept_dialog "$pane"
      sleep 1
      continue
      ;;
    # 2.1.296 dropped "channel" and the colon from the ready banner
    # ("Listening for messages from <x>"); match both wordings.
    # Before the welcome branch (Dani 63870, #2389): a pane that shows the ready
    # banner is never answered with the welcome's blind Enter, which would land
    # in the live input box.
    *"Listening for channel messages"*|*"Listening for messages from"*)
      break
      ;;
    *"Welcome to Claude Code"*)
      $TMUX send-keys -t "=$SESSION:" Enter
      sleep 1
      continue
      ;;
  esac
done
unset _eperm_restarted _boot_guard_s

# Set agent name once the session is ready. (/remote-control dropped: the operator no
# longer uses Remote Control.)
_bot_name="${BOT_NAME:-${MAIN_AGENT_ID:-marveen}}"
sleep 1
# #1954: text and Enter go separately, and the Enter is repeated (bounded) while
# the input box still holds the command -- a one-shot send whose Enter was lost
# parked `/rename` in the box for an hour after a reboot. See the library.
# If the library cannot be loaded, NOTHING is typed (TYPINGPATHS1114): the old
# one-shot send typed the name without `-l` and looked only for an at-sign, so
# it was the one place where a name reached the pane unchecked. The session
# then keeps its default name, and this line says why.
# shellcheck source=lib/main-rename.sh
if . "$INSTALL_DIR/scripts/lib/main-rename.sh"; then
  main_rename_send "$TMUX" "=$SESSION:" "$_bot_name" || true
else
  echo "$(date '+%F %T') channels.sh: scripts/lib/main-rename.sh could not be loaded -- boot /rename NOT typed, the session keeps its default name (TYPINGPATHS1114)" >&2
fi
unset _bot_name

# Reset the keep-alive watchdog baseline so a session that was just restarted
# is not immediately judged stale by the dashboard's checkMainKeepaliveStaleness
# (channel-monitor.ts, ~18min threshold). The dashboard's hardRestartMarveenChannels
# path writes both files when it triggers the restart, but a manual
# `launchctl kickstart -k com.marveen.channels` (or the launchd KeepAlive's own
# restart after a crash) bypasses the dashboard - those code paths never touched
# the watchdog baseline, and the old mtimes survived into the fresh session,
# triggering a false-positive respawn loop within minutes (2026-06-01 18:26).
#
# touch + epoch-write happens unconditionally here so every channels.sh launch
# (manual or dashboard-driven) leaves a consistent baseline. The scheduled
# edit_message keep-alive (every ~6min) takes over from there.
mkdir -p "$INSTALL_DIR/store"
touch "$INSTALL_DIR/store/.channel-keepalive"
date +%s > "$INSTALL_DIR/store/.channel-last-respawn"

# POST-INIT PLUGIN UNLOCK (2026-06-01 Szabi 15:24 incident workaround):
# Claude Code 2.1.159 + telegram-plugin 0.0.6: the `--channels` parameter
# announces "Listening for channel messages from: plugin:telegram@..." in the
# TUI, but the plugin server itself is NOT always spawned on fresh-session
# init - it lands in /mcp's Failed state with no bun-poller child. Manually
# opening /mcp, moving the cursor up to the failed plugin row, and pressing
# Enter twice (enter submenu, press Reconnect) brings the plugin live -
# Szabi's empirical sequence that fixed the 16:31 hard-restart aftermath.
#
# Two-stage detection, both must indicate "no plugin" before we fire keystrokes:
#
#   1. pgrep -P claude_pid bun   -- looks for a bun child of the marveen-channels
#      claude process. This catches the case the env-var grep misses: Claude Code
#      does NOT inherit TELEGRAM_STATE_DIR into the spawned poller on the main
#      session (only on sub-agents), so an env-var-needle scan reports "no
#      poller" even when one is running. A direct child-of-claude pgrep is the
#      authoritative signal.
#
#   2. capture-pane after `/mcp` shows the plugin's own row in a failed state.
#      Connected/Enabled rows must NOT trigger the keystroke sequence, because
#      then `Up`+`Enter`+`Enter` would land on "Disable" in the submenu and
#      disable the plugin instead of reconnecting it (Szabi msg 427).
#
# We sequence the checks, log the decision, and fire only when all agree.
# The subshell is detached so the main script keeps moving to the wait-loop.
#
# MCPDUP806 hardening (2026-08-06, fresh-0.3.9 incident): the round is
# bracketed by input-line proofs.
#   - PRE-FLIGHT: "/mcp" is only typed into a PROVABLY empty idle prompt.
#     Into any other pane state the literal text parks in the input box, the
#     next boot's probe appends to it ("/mcp/mcp"), the combined text gets
#     submitted as a prompt, and while parked it reads as busy to the message
#     router -- muting inter-agent delivery to the main session.
#   - END-OF-ROUND: Escape-until-idle (a single Escape from the per-plugin
#     submenu only pops one level -- the list stays open), then, if our own
#     "/mcp" residue is still parked, one Ctrl-C (the measured clear for a
#     parked line; C-u and Escape verifiably do not empty it) and a final
#     probe. The log records the PROVEN end state, never the intent.
#   - EFFECT: after a fired unlock the bun-poller check re-runs and the log
#     records whether the plugin actually came up -- a green "firing unlock"
#     line alone said nothing about whether the fix landed.
# SLACKWATCHDOGNODE1113: the plugin poller under a claude pid. The Telegram plugin is a bun child; the Slack plugin
# is a Node (tsx) child whose argv names its slack-channel plugin root, and a bun-only check never finds it.
plugin_child_pid() {
  [ -n "$1" ] || return 0
  case "$CHANNEL_PROVIDER" in
    slack) /usr/bin/pgrep -P "$1" -f '/slack-channel/' 2>/dev/null | head -1 ;;
    *)     /usr/bin/pgrep -P "$1" bun 2>/dev/null | head -1 ;;
  esac
}
(
  # GROMZONOPROVIDER1108: the Gromzo plugin runs on Node and is never in a "failed" /mcp row this unlock handles.
  [ "$CHANNEL_PROVIDER" = "gromzo" ] && exit 0
  # CHANNELUNCONF1110: no primary channel was launched, so there is no plugin row to unlock and nothing to type.
  [ "$CHANNEL_UNCONFIGURED" = "1" ] && exit 0
  sleep 15
  CLAUDE_PID="$($TMUX list-panes -t "=$SESSION:" -F '#{pane_pid}' 2>/dev/null | head -1)"
  # Check 1: bun grandchild of the marveen-channels claude
  BUN_CHILD=""
  if [ -n "$CLAUDE_PID" ]; then
    BUN_CHILD="$(plugin_child_pid "$CLAUDE_PID")"
  fi
  if [ -n "$BUN_CHILD" ]; then
    # Plugin is alive via the authoritative process-tree check. Don't probe the
    # /mcp menu - any keystroke sequence from idle would risk a stray Enter
    # disabling a healthy plugin.
    exit 0
  fi

  # Check 2 (MCPDUP806 pre-flight): the input line must be PROVABLY empty
  # before we type. Retried because a slow cold-start may not have rendered
  # the idle footer yet at +15s; when the pane never confirms idle (busy turn,
  # parked text, dialog, or no node/dist to measure with) we do NOT type --
  # the dashboard channel-monitor's recovery ladder owns the pane from there.
  PROBE_STATE="unverifiable"
  for _try in 1 2 3; do
    PROBE_STATE="$($TMUX capture-pane -t "=$SESSION:" -e -p 2>/dev/null | probe_pane_input_state)"
    [ "$PROBE_STATE" = "idle" ] && break
    case "$PROBE_STATE" in
      parked:*)
        # Residue of OUR OWN earlier probe (a previous boot's round left "/mcp"
        # parked -- the incident state). It is ours, so clear it with the
        # measured keystroke and let the retry re-prove emptiness. Any other
        # parked text is never touched here; the stuck-input recovery stack
        # owns it.
        if is_own_probe_residue "${PROBE_STATE#parked:}"; then
          $TMUX send-keys -t "=$SESSION:" C-c
          sleep 1
        fi
        ;;
    esac
    sleep 10
  done
  if [ "$PROBE_STATE" != "idle" ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh post-init: unlock probe SKIPPED -- input line not confirmed empty (state: $PROBE_STATE); typing /mcp would park in the box (MCPDUP806), deferring to the dashboard channel-monitor" >> "$INSTALL_DIR/store/channels-failures.log"
    exit 0
  fi

  # Check 3: TUI confirmation that the plugin's row is in a failed state. The
  # /mcp view also shows "(disabled)" markers; we only fire on failed, never on
  # disabled (Enable-only submenu has no Reconnect, the Up+Enter+Enter sequence
  # would land somewhere unsafe). See classify_mcp_plugin_row above for why the
  # matching is row-scoped and glyph-agnostic.
  $TMUX send-keys -t "=$SESSION:" Escape
  sleep 1
  $TMUX send-keys -t "=$SESSION:" "/mcp" Enter
  sleep 3
  PANE="$($TMUX capture-pane -t "=$SESSION:" -p 2>/dev/null || true)"

  classify_mcp_plugin_row "$PANE"
  UNLOCK_FIRED=0
  case "$MCP_PLUGIN_STATE" in
    failed)
      echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh post-init: $CHANNEL_PROVIDER plugin row failed, firing /mcp Up+Enter+Enter unlock -- row: $MCP_PLUGIN_ROW" >> "$INSTALL_DIR/store/channels-failures.log"
      $TMUX send-keys -t "=$SESSION:" Up
      sleep 1
      $TMUX send-keys -t "=$SESSION:" Enter
      sleep 2
      $TMUX send-keys -t "=$SESSION:" Enter
      sleep 4
      UNLOCK_FIRED=1
      ;;
    *)
      # Plugin is connected/enabled/not-listed, or we couldn't capture. Bail
      # out safely. If the plugin row literally doesn't appear in the /mcp
      # listing (truly unreachable), the dashboard's channel-monitor will
      # detect down and run its own recovery ladder; we don't second-guess.
      # Log the row we DID see -- a stale matcher is invisible without it.
      echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh post-init: no failed plugin row in /mcp pane, skipping unlock (bun child absent but plugin not failed - check manually) -- looked for '$PLUGIN_PANE_ID', row: ${MCP_PLUGIN_ROW:-<none>}" >> "$INSTALL_DIR/store/channels-failures.log"
      ;;
  esac

  # End-of-round (MCPDUP806): leave the input line PROVABLY empty. Escape
  # dismisses the /mcp modal levels but never clears parked text, so after the
  # bounded Escape loop any leftover of OUR OWN probe ("/mcp" fragments only --
  # never anything else, a human draft or a delivered message belongs to the
  # stuck-input recovery stack) is cleared with a single Ctrl-C and re-proven.
  END_STATE="unknown"
  for _i in 1 2 3 4 5; do
    $TMUX send-keys -t "=$SESSION:" Escape
    sleep 1
    END_STATE="$($TMUX capture-pane -t "=$SESSION:" -e -p 2>/dev/null | probe_pane_input_state)"
    [ "$END_STATE" = "idle" ] && break
  done
  case "$END_STATE" in
    parked:*)
      if is_own_probe_residue "${END_STATE#parked:}"; then
        $TMUX send-keys -t "=$SESSION:" C-c
        sleep 1
        END_STATE="$($TMUX capture-pane -t "=$SESSION:" -e -p 2>/dev/null | probe_pane_input_state)"
      fi
      ;;
  esac
  if [ "$END_STATE" = "idle" ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh post-init: unlock round finished, input line verified empty" >> "$INSTALL_DIR/store/channels-failures.log"
  else
    echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh post-init: input line NOT verified empty after unlock round (state: $END_STATE) -- not retrying (MCPDUP806), check manually: tmux attach -t $SESSION" >> "$INSTALL_DIR/store/channels-failures.log"
  fi

  # Effect (MCPDUP806): a fired unlock is only a keystroke sequence; whether it
  # WORKED shows up as the plugin's bun poller appearing under the claude
  # process. Poll for up to ~60s (a reconnect can take tens of seconds to
  # spawn the poller -- an instant read would log a false STILL ABSENT), then
  # record the measured outcome so the failure log carries the effect, not
  # just the attempt.
  if [ "$UNLOCK_FIRED" = "1" ]; then
    BUN_AFTER=""
    for _w in 1 2 3 4 5 6 7 8 9 10 11 12; do
      sleep 5
      if [ -n "$CLAUDE_PID" ]; then
        BUN_AFTER="$(plugin_child_pid "$CLAUDE_PID")"
      fi
      [ -n "$BUN_AFTER" ] && break
    done
    if [ -n "$BUN_AFTER" ]; then
      echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh post-init: unlock effect: plugin bun poller RUNNING (pid $BUN_AFTER)" >> "$INSTALL_DIR/store/channels-failures.log"
    else
      echo "$(date '+%Y-%m-%d %H:%M:%S') channels.sh post-init: unlock effect: plugin bun poller STILL ABSENT 60s after the Up+Enter+Enter unlock -- the unlock did not take effect" >> "$INSTALL_DIR/store/channels-failures.log"
    fi
  fi
) &

# Bot menu setup (Telegram only; Slack uses App Manifest)
if [ "$CHANNEL_PROVIDER" = "telegram" ]; then
  "$INSTALL_DIR/scripts/set-bot-menu.sh" &
fi

# Rapid-failure detection: if claude exits within 30s of startup, this is
# likely a config error (bad token, missing plugin, auth issue). We log the
# failure and exit non-zero so the service manager's own back-off kicks in
# instead of tight-looping and burning API tokens.
START_TS=$(date +%s)

# DAILYRACE1024: the session is launched and past its dialogs; only now may the
# daily update swap the binary under it. A session that is already gone does
# not get it: this start exits as a rapid failure, and the next start, under a
# session that came up, runs the check instead.
if $TMUX has-session -t "=$SESSION:" 2>/dev/null; then
  claude_daily_check_start
fi

# Plugin liveness watchdog (main channels session only) -- a last-resort
# backstop UNDER the dashboard channel-monitor, not a replacement. The monitor
# is the primary recovery, but its down-state lives in dashboard process
# memory: a plugin that dies WHILE THE DASHBOARD ITSELF IS RESTARTING is missed
# (the in-memory state machine resets and never re-detects it). This in-session
# shell watchdog is independent of the dashboard. If the channel bot process
# (tracked via the plugin's bot.pid) never comes up, OR comes up and then stays
# dead, we exit so the service manager (launchd/systemd) restarts us with a
# fresh Claude + plugin.
#
# Thresholds are deliberately COARSER than the dashboard monitor's (~60-120s)
# so in normal operation the dashboard acts FIRST and this only fires when the
# dashboard couldn't -- avoids double-restart races. bot.pid lives in the
# main-agent state dir -- install-scoped since the #915 migration above, which
# has already run by the time this executes (see src/channel-provider.ts
# channelStateDir() for the matching server-side resolution).
MAIN_BOT_PID_FILE="$MAIN_CHAN_DIR/bot.pid"
# Never-started budget: generous so a slow cold-start (WSL first-run, MCP
# handshake + /mcp unlock retries) is never killed prematurely. The plugin
# normally writes bot.pid within ~1-2 min; 10 min is a safe ceiling.
#
# The budget GROWS across consecutive restarts, and that is the point. On a host
# where the plugin cannot start at all -- AVX-less box, broken plugin cache,
# Claude auth deferred at install -- a fixed 10-minute budget becomes a
# ten-minute restart cycle that never ends. Each restart kill-sessions and
# recreates the agent's tmux session, so on a machine where Claude itself works
# and only the plugin is dead, the main agent loses its context every ten
# minutes. Measured on a live host on 2026-08-04: exit 1 at 08:23:52, systemd
# restart at 08:24:03, fresh session at 08:24:04, and the same again one budget
# later. Before the watchdog exited non-zero that host simply kept a working
# agent with a dead channel -- so an unbounded cycle would be a regression for
# that population, not an improvement.
#
# What is deliberately NOT damped: the signal. The warning still goes to the log
# and the exit is still non-zero, so the service manager still restarts the unit
# and OnFailure= still fires. We slow the churn down; we do not silence the
# symptom. A host that recovers resets the streak, so a healthy machine keeps
# the original fast watchdog.
NEVER_STARTED_BASE=600
NEVER_STARTED_CAP=2400
NEVER_STARTED_STREAK_FILE="$INSTALL_DIR/store/.channel-neverstart-streak"

# Budget for the Nth consecutive never-started exit: 600 -> 1200 -> 2400, capped.
never_started_budget() {
  _streak="${1:-0}"
  case "$_streak" in ''|*[!0-9]*) _streak=0 ;; esac
  _budget=$NEVER_STARTED_BASE
  _i=0
  while [ "$_i" -lt "$_streak" ]; do
    _budget=$((_budget * 2))
    if [ "$_budget" -ge "$NEVER_STARTED_CAP" ]; then
      _budget=$NEVER_STARTED_CAP
      break
    fi
    _i=$((_i + 1))
  done
  echo "$_budget"
}

NEVER_STARTED_STREAK="$(cat "$NEVER_STARTED_STREAK_FILE" 2>/dev/null | tr -d '[:space:]')"
case "$NEVER_STARTED_STREAK" in ''|*[!0-9]*) NEVER_STARTED_STREAK=0 ;; esac
PLUGIN_NEVER_STARTED_BUDGET="$(never_started_budget "$NEVER_STARTED_STREAK")"
PLUGIN_NEVER_STARTED_DEADLINE=$((START_TS + PLUGIN_NEVER_STARTED_BUDGET))
# Died-after-up budget: once we have seen the plugin alive, a continuous
# disappearance this long means it crashed and is not self-recovering.
PLUGIN_DEAD_GRACE=180
# RELOADDEADGRACE1040: how long to wait inside the dead-grace window before
# trying one in-place /reload-plugins. Half the grace leaves the other half
# for the reload to actually take effect (bun poller respawn + reconnect)
# before we give up and sacrifice the whole session.
PLUGIN_RELOAD_AFTER=90
# RESTARTCOALESCE1103: how long after store/.channel-last-respawn (epoch
# seconds) a plugin disappearance is still the doing of the restart that wrote
# the stamp, not a genuine unexplained crash. Compared against the FIXED stamp
# (NOW - stamp), never against PLUGIN_DEAD_SINCE: the suppression branch below
# leaves PLUGIN_DEAD_SINCE alone so it keeps the real death time, and a window
# measured from it would slide.
#
# The value mirrors RESUME_GRACE_MS in src/web/channel-monitor.ts, which reads
# this exact stamp file for the same question ("how long can a full resume
# legitimately take", tuned 90s -> 150s -> 240s there). Two readers of one fact
# should agree on it.
#
# Two writers, both covered ON PURPOSE:
# - channel-monitor.ts writeRespawnStamp() on an in-process hard restart
#   (e.g. a context-guard handoff restart). That restart tears the MCP server
#   down just like a crash would, already has a fresh claude process and its
#   own plugin-unlock probe scheduled, so exiting here as well would only
#   sacrifice the conversation a second time.
# - this script itself, on every start (the `date +%s >` line near the top).
#   So the suppression also holds for the first $RESPAWN_SETTLE_BUDGET seconds
#   after the watchdog's own start. That is intended: a plugin that came up
#   and dropped again inside the cold-start window is still settling (the
#   plugin-unlock probe and the /mcp handshake run in that window), and a
#   restart there would cut the very startup it is waiting for. The delay is
#   bounded: PLUGIN_DEAD_SINCE is not reset while suppressed, so once the
#   budget runs out a plugin dead for $PLUGIN_DEAD_GRACE or longer exits on
#   the next tick. Worst case: exit at start + RESPAWN_SETTLE_BUDGET instead of
#   death + PLUGIN_DEAD_GRACE.
RESPAWN_SETTLE_BUDGET=240

# Pure verdict for one died-after-up watchdog tick, so the branch order is
# testable without tmux (src/__tests__/channels-dead-after-up-verdict.test.ts).
# Args: NOW DEAD_SINCE RESPAWN_STAMP RELOAD_ATTEMPTED(true|false)
# stdout, exactly one word:
#   suppress -- the respawn stamp is within $RESPAWN_SETTLE_BUDGET: keep watching
#   exit     -- dead for $PLUGIN_DEAD_GRACE or longer: exit for a restart
#   reload   -- dead for $PLUGIN_RELOAD_AFTER or longer, no reload tried yet
#   wait     -- none of the above yet
# A non-numeric or missing stamp counts as 0 (no stamp: nothing explains it).
dead_after_up_verdict() {
  _dv_now="$1"; _dv_since="$2"; _dv_stamp="$3"; _dv_tried="$4"
  case "$_dv_stamp" in (*[!0-9]*|'') _dv_stamp=0 ;; esac
  if [ "$_dv_stamp" -gt 0 ] && [ "$((_dv_now - _dv_stamp))" -le "$RESPAWN_SETTLE_BUDGET" ]; then
    echo suppress
  elif [ "$((_dv_now - _dv_since))" -ge "$PLUGIN_DEAD_GRACE" ]; then
    echo exit
  elif [ "$_dv_tried" != "true" ] && [ "$((_dv_now - _dv_since))" -ge "$PLUGIN_RELOAD_AFTER" ]; then
    echo reload
  else
    echo wait
  fi
}
PLUGIN_SEEN_ONCE=false
PLUGIN_DEAD_SINCE=0
PLUGIN_RELOAD_ATTEMPTED=false
# Set to 1 when the watchdog below breaks out ON PURPOSE to be restarted. The
# exit status has to carry that intent: a watchdog exit is not a normal one, and
# a unit still carrying the old Restart=on-failure would read exit 0 as "this
# service is done" and never bring the channel back. Measured on a live install
# 2026-08-04: channels.sh logged "exiting for service-manager restart", exited 0,
# and the unit stayed inactive/dead for the next ten minutes.
RESTART_REQUESTED=0
# Why the wait loop below ended (#1878 item 3): session-gone (the loop condition),
# pane-dead, plugin-died or plugin-never-started.
EXIT_REASON="session-gone"
PANE_EXIT_STATUS=""

# Producer-side respawn breadcrumb (SOAKRESPAWN819). The watchdog WARNs below
# go to stderr, which under systemd lands ONLY in journald -- invisible to
# every store/-file reader (dashboard log tails, soak checks, support
# bundles). Measured on a live soak box 2026-08-19: 210 service restarts at a
# ~40min cadence with zero trace outside the journal. This mirror gives the
# store a copy of WHY the process exited; the dashboard's external-respawn
# detector (channel-monitor.ts) says THAT a respawn happened, this file says
# WHY. Best-effort by design: a failed write must never break the watchdog.
CHANNELS_RESPAWN_LOG="$INSTALL_DIR/store/channels-respawn.log"
# Best-effort capture of the plugin's OWN exit reason (SIGINT/SIGTERM/"exited
# cleanly"/"connection closed after Xs"), from Claude Code's per-MCP-server
# debug log. The watchdog below only ever sees bot.pid disappear -- it never
# learns WHY, so every crash-loop entry up to now read "dead for 182s" and
# nothing else. Added 2026-09-17 after a 7x crash-loop (03:00-03:12) that left
# no usable trace. The log path is deterministic from Claude Code's own
# cache-key scheme (cwd with "/" -> "-", server id with ":" -> "-");
# best-effort by design, a missing/unreadable log must never block a restart.
MCP_LOG_DIR="$HOME/.cache/claude-cli-nodejs/$(printf '%s' "$INSTALL_DIR" | tr '/' '-')/mcp-logs-$(printf '%s' "$PLUGIN_PANE_ID" | tr ':' '-')"
mcp_plugin_log_tail() {
  _f="$(ls -t "$MCP_LOG_DIR"/*.jsonl 2>/dev/null | head -1)"
  [ -n "$_f" ] && tail -n 6 "$_f" 2>/dev/null | tr '\n' ' '
  return 0
}
respawn_log() {
  echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$CHANNELS_RESPAWN_LOG" 2>/dev/null || true
  # Chronic-churn cap (the 40-min cycle writes ~36 lines/day forever): trim to
  # the newest 500 once past 1000. mv-free rewrite keeps the inode stable for
  # anything tailing the file.
  # tr strip is mandatory: BSD wc pads the count with leading spaces, which
  # the non-numeric guard below would otherwise zero out (trim never firing
  # on macOS -- caught by the runnable probe in external-respawn-detect).
  _lines=$(wc -l < "$CHANNELS_RESPAWN_LOG" 2>/dev/null | tr -d '[:space:]')
  case "$_lines" in (*[!0-9]*|'') _lines=0;; esac
  if [ "$_lines" -gt 1000 ]; then
    _trimmed=$(tail -n 500 "$CHANNELS_RESPAWN_LOG" 2>/dev/null)
    [ -n "$_trimmed" ] && printf '%s\n' "$_trimmed" > "$CHANNELS_RESPAWN_LOG" 2>/dev/null || true
  fi
  unset _lines _trimmed
}

# Watchdog-sajat pane_pid, egyszer felderitve a session eletciklusara (a
# tmux pane pid-je nem valtozik amig a pane el, es a `while has-session` fent
# amugy is kileptet ha a session eltunik). A ${SESSION}-hoz tartozo claude
# process pid-je -- ugyanaz a lekerdezes mint a post-init unlock Check 1-e
# feljebb.
_watchdog_claude_pid="$($TMUX list-panes -t "=$SESSION:" -F '#{pane_pid}' 2>/dev/null | head -1)"

# Várakozás amíg a session él
while $TMUX has-session -t "=$SESSION:" 2>/dev/null; do
  sleep 5

  # PANEDEAD919: claude itself exited but remain-on-exit kept the pane (and so
  # the session) alive -- leave on the normal-end path right away instead of
  # waiting out the plugin-dead grace / never-started budget. RESTART_REQUESTED
  # stays 0 on purpose: this is the pre-remain-on-exit "session gone" outcome.
  if pane_dead_detected "$SESSION"; then
    echo "WARN: $SESSION pane is dead (claude exited, pane kept by remain-on-exit) -- exiting for service-manager restart" >&2
    respawn_log "pane-dead: claude process of $SESSION exited, pane kept by remain-on-exit -- exiting for service-manager restart"
    EXIT_REASON="pane-dead"
    PANE_EXIT_STATUS="$(pane_dead_exit_status "$SESSION")"
    break
  fi

  NOW=$(date +%s)
  # CHANSPARE925 review: channel-watchdog.sh and stuck-modal-guard.sh use
  # a pane respawn (-k), which gives the pane a NEW pid while this session and loop
  # live on. Re-read it every tick, or our own fresh plugin reads as foreign.
  _pane_pid_now="$($TMUX list-panes -t "=$SESSION:" -F '#{pane_pid}' 2>/dev/null | head -1)"
  [ -n "$_pane_pid_now" ] && _watchdog_claude_pid="$_pane_pid_now"
  unset _pane_pid_now
  # GROMZONOPROVIDER1108: a gromzo-pending session is not a plugin that failed to start: no never-started budget,
  # a readiness poll every 60 s, and one restart when the main agent can take its Gromzo channel.
  if [ "$CHANNEL_PROVIDER" = "gromzo" ] && [ "$GROMZO_PENDING" = "1" ]; then
    if [ "$((NOW - GROMZO_LAST_POLL))" -ge 60 ]; then
      GROMZO_LAST_POLL=$NOW
      # GROMZOPLUGREG1109: a changed reason is said once (e.g. not_enrolled -> plugin_not_registered), never per poll.
      if command -v main_gromzo_pending_reason >/dev/null 2>&1; then
        _gz_reason="$(main_gromzo_pending_reason "$MAIN_AGENT_ID")"
        if [ -n "$_gz_reason" ] && [ "$_gz_reason" != "${GROMZO_LAST_REASON:-}" ]; then
          echo "channels.sh: gromzo pending ($_gz_reason) -- still without the Gromzo channel" >&2
          GROMZO_LAST_REASON="$_gz_reason"
        fi
        unset _gz_reason
      fi
      if command -v main_gromzo_primary_ready >/dev/null 2>&1 && main_gromzo_primary_ready "$MAIN_AGENT_ID"; then
        echo "channels.sh: gromzo ready -- restarting the session with the Gromzo channel" >&2
        respawn_log "gromzo-ready: the main agent can take its Gromzo channel now -- restarting $SESSION with it"
        RESTART_REQUESTED=1
        EXIT_REASON="gromzo-ready"
        break
      fi
    fi
    continue
  fi
  # CHANNELUNCONF1110: an unconfigured session has no primary plugin on purpose: no never-started budget, a token poll
  # every 60 s, and one restart when the token is set (the same rule as at the launch, main-channel-configured.sh).
  if [ "$CHANNEL_UNCONFIGURED" = "1" ]; then
    if [ "$((NOW - CHANNEL_UNCONF_LAST_POLL))" -ge 60 ]; then
      CHANNEL_UNCONF_LAST_POLL=$NOW
      if ! main_channel_unconfigured "$CHANNEL_PROVIDER" "$INSTALL_DIR" "$HOME"; then
        echo "channels.sh: $CHANNEL_PROVIDER channel configured -- restarting the session with it" >&2
        respawn_log "channel-configured: the $CHANNEL_PROVIDER token is set now -- restarting $SESSION with its channel"
        RESTART_REQUESTED=1
        EXIT_REASON="channel-configured"
        break
      fi
    fi
    continue
  fi
  _plugin_alive=false
  _bot_hijacked=false
  if [ -f "$MAIN_BOT_PID_FILE" ]; then
    _bot_pid=$(cat "$MAIN_BOT_PID_FILE" 2>/dev/null | tr -d '[:space:]')
    if [ -n "$_bot_pid" ] && [ "$_bot_pid" -gt 1 ] 2>/dev/null && kill -0 "$_bot_pid" 2>/dev/null; then
      # CHANSPARE925: a live bot.pid is only OUR plugin when it hangs under this
      # session's pane. A live foreign owner is a hijacked poller: alarm once per
      # pid, and count the plugin as NOT alive, so the dead-grace below restarts
      # the session and its fresh plugin takes the poller back. Unmeasurable
      # (ps failed) keeps the old verdict -- alive -- and says so once.
      _bd_verdict=0
      if [ -n "$_watchdog_claude_pid" ]; then
        bot_pid_descends_from "$_bot_pid" "$_watchdog_claude_pid"; _bd_verdict=$?
      fi
      if [ "$_bd_verdict" = "1" ]; then
        _bot_hijacked=true
        if [ "${_bot_hijack_seen:-}" != "$_bot_pid" ]; then
          _bot_hijack_seen="$_bot_pid"
          echo "WARN: $CHANNEL_PROVIDER poller hijacked -- bot.pid $_bot_pid is not under this session's pane ($_watchdog_claude_pid)" >&2
          respawn_log "poller-hijack: bot.pid=$_bot_pid is not under $SESSION pane pid $_watchdog_claude_pid -- owner chain: $(/bin/ps -o pid=,ppid=,command= -p "$_bot_pid" 2>/dev/null | cut -c1-160)"
        fi
      else
        _plugin_alive=true
        if [ "$_bd_verdict" = "2" ] && [ "${_bot_owner_unknown_logged:-}" != "$_bot_pid" ]; then
          _bot_owner_unknown_logged="$_bot_pid"
          echo "WARN: $CHANNEL_PROVIDER bot.pid owner check could not measure pid $_bot_pid -- keeping the liveness-only verdict" >&2
          respawn_log "poller-owner-unmeasurable: bot.pid=$_bot_pid pane pid=${_watchdog_claude_pid:-?} -- liveness-only verdict kept"
        fi
      fi
      unset _bd_verdict
    fi
  fi
  unset _bot_pid
  # Fallback for plugin builds that never write bot.pid (e.g. telegram@0.0.1):
  # treat a running plugin poller as alive. The poller is a bun process, and
  # we check it as a CHILD OF THIS SESSION'S OWN claude pane_pid (same
  # process-tree check as the post-init unlock Check 1 above), NOT a
  # host-wide scan.
  #
  # FIXED 2026-08-19 (kanban c0390130, found by pedro during a kanban-audit
  # after his own channel sat silently dead from 07:40 to 08:30): the
  # previous fallback used a host-global `ps eww -e | grep CLAUDE_PLUGIN_ROOT`,
  # which matches ANY agent's telegram plugin process anywhere on the machine.
  # On a multi-agent fleet host (14 telegram plugin processes running under
  # other agents at the time) that grep ALWAYS found a hit, so _plugin_alive
  # was always true even though THIS agent's own plugin was dead -- the exact
  # failure the watchdog exists to catch, silently defeated. Single-agent
  # installs never saw this because there was only ever one plugin process to
  # find, and it happened to be the right one.
  if [ "$CHANNEL_PROVIDER" = "slack" ]; then
    # SLACKWATCHDOGNODE1113: the Slack plugin is a Node (tsx) child of THIS session's claude, never a bun process,
    # so the bun check below can never see it: measured 2026-11-13 on a Slack main agent, the live plugin was missed
    # and the never-started budget restarted the healthy session at 600, 1200 and 2400 s (exit 1, OnFailure alert).
    if [ "$_plugin_alive" != "true" ] && [ "$_bot_hijacked" != "true" ] \
      && [ -n "$_watchdog_claude_pid" ] && /usr/bin/pgrep -P "$_watchdog_claude_pid" -f '/slack-channel/' >/dev/null 2>&1; then
      _plugin_alive=true
    fi
  elif [ "$CHANNEL_PROVIDER" = "gromzo" ]; then
    # The Gromzo plugin: a Node child of THIS session's claude whose command names the gromzo-channel plugin root
    # (no bot.pid, no Bun; GROMZO_ROOT_RE / SLUG_RX gromzo in the TS probes).
    if [ -n "$_watchdog_claude_pid" ] && /usr/bin/pgrep -P "$_watchdog_claude_pid" -f '/gromzo-channel/' >/dev/null 2>&1; then
      _plugin_alive=true
    fi
  elif [ "$_plugin_alive" != "true" ] && [ "$_bot_hijacked" != "true" ]; then
    if [ -n "$_watchdog_claude_pid" ] && /usr/bin/pgrep -P "$_watchdog_claude_pid" bun >/dev/null 2>&1; then
      _plugin_alive=true
    fi
  fi

  if [ "$_plugin_alive" = "true" ]; then
    PLUGIN_SEEN_ONCE=true
    PLUGIN_DEAD_SINCE=0
    PLUGIN_RELOAD_ATTEMPTED=false
    # The plugin came up, so this host is not in the never-starting state:
    # drop the streak so the next cold start gets the fast 10-minute watchdog
    # again instead of inheriting a 40-minute budget from an old outage.
    if [ "$NEVER_STARTED_STREAK" != "0" ]; then
      rm -f "$NEVER_STARTED_STREAK_FILE" 2>/dev/null || true
      NEVER_STARTED_STREAK=0
    fi
  elif [ "$PLUGIN_SEEN_ONCE" = "true" ]; then
    # Was up, now gone -- start/continue the dead-grace timer (a transient
    # gap that recovers resets it, so only a sustained death triggers exit).
    if [ "$PLUGIN_DEAD_SINCE" -eq 0 ]; then
      PLUGIN_DEAD_SINCE=$NOW
      echo "WARN: $CHANNEL_PROVIDER plugin (bot.pid) disappeared -- ${PLUGIN_DEAD_GRACE}s grace before restart" >&2
    fi
    # RESTARTCOALESCE1103: before counting this disappearance towards a
    # systemd-level restart, check whether it is already explained. A
    # channel-monitor.ts hard restart (e.g. a context-guard handoff restart,
    # which tears down the MCP server with SIGINT/SIGTERM just like a crash
    # would -- confirmed 2026-11-03 against
    # ~/.cache/claude-cli-nodejs/.../mcp-logs-plugin-telegram-telegram/*.jsonl
    # and store/dashboard.log "context-guard: acting" entries) writes
    # store/.channel-last-respawn at the moment it respawns the pane. While
    # we are still within $RESPAWN_SETTLE_BUDGET of THAT FIXED stamp (never
    # compared against the sliding PLUGIN_DEAD_SINCE -- see the budget's own
    # comment above for why), the disappearance is that restart's own doing:
    # it already has a fresh claude process and its own plugin-unlock probe
    # scheduled, so exiting here too would only sacrifice the conversation a
    # second time for nothing. Keep watching instead of counting towards
    # exit; PLUGIN_DEAD_SINCE is left untouched so it keeps tracking the real
    # death time for whoever reads it once the settle budget runs out.
    _respawn_stamp="$(cat "$INSTALL_DIR/store/.channel-last-respawn" 2>/dev/null | tr -d '[:space:]')"
    case "$_respawn_stamp" in (*[!0-9]*|'') _respawn_stamp=0 ;; esac
    _dead_verdict="$(dead_after_up_verdict "$NOW" "$PLUGIN_DEAD_SINCE" "$_respawn_stamp" "$PLUGIN_RELOAD_ATTEMPTED")"
    if [ "$_dead_verdict" = "suppress" ]; then
      respawn_log "died-after-up-suppressed: $CHANNEL_PROVIDER plugin gone, but store/.channel-last-respawn ($_respawn_stamp) explains it (within ${RESPAWN_SETTLE_BUDGET}s settle budget, $((NOW - _respawn_stamp))s elapsed) -- the restart that wrote the stamp (an in-process hard restart, or this watchdog's own start) is still settling, not restarting again"
    elif [ "$_dead_verdict" = "exit" ]; then
      echo "WARN: $CHANNEL_PROVIDER plugin dead for $((NOW - PLUGIN_DEAD_SINCE))s -- exiting for service-manager restart" >&2
      respawn_log "died-after-up: $CHANNEL_PROVIDER plugin dead for $((NOW - PLUGIN_DEAD_SINCE))s (RESTARTCOALESCE1103 saw respawn_stamp=$_respawn_stamp, settle_budget=${RESPAWN_SETTLE_BUDGET}s -- did not explain the gap) -- exiting for service-manager restart -- mcp-log tail: $(mcp_plugin_log_tail)"
      RESTART_REQUESTED=1
      EXIT_REASON="plugin-died"
      break
    elif [ "$_dead_verdict" = "reload" ]; then
      # RELOADDEADGRACE1040: the only thing measured to reliably revive a
      # dead/absent plugin (RELOADPLUGINSABSENT1032, measured 2026-10-31 on
      # the never-started path) is /reload-plugins. Until now this
      # died-after-up path never tried it -- it went straight from "plugin
      # gone" to "kill the whole session and lose the conversation", even
      # though $PLUGIN_DEAD_GRACE leaves time for an in-place revival first.
      # One shot, only into a provably idle pane (MCPDUP806 discipline -- never
      # type over a live turn or someone else's parked draft; an unverifiable
      # or busy pane just retries next tick), with the rest of the grace
      # window left afterwards for the plugin to actually come back before we
      # give up and restart.
      _reload_probe="$($TMUX capture-pane -t "=$SESSION:" -e -p 2>/dev/null | probe_pane_input_state)"
      if [ "$_reload_probe" = "idle" ]; then
        $TMUX send-keys -t "=$SESSION:" '/reload-plugins' Enter
        PLUGIN_RELOAD_ATTEMPTED=true
        echo "WARN: $CHANNEL_PROVIDER plugin dead for $((NOW - PLUGIN_DEAD_SINCE))s -- sent /reload-plugins, waiting out the rest of the ${PLUGIN_DEAD_GRACE}s grace before restart" >&2
        respawn_log "died-after-up-reload-attempt: $CHANNEL_PROVIDER plugin dead for $((NOW - PLUGIN_DEAD_SINCE))s -- sent /reload-plugins"
      fi
      unset _reload_probe
    fi
    unset _respawn_stamp _dead_verdict
  else
    # Never came up at all (e.g. a Claude Code build that silently disables
    # --channels). Give it the full cold-start budget, then restart.
    if [ "$NOW" -ge "$PLUGIN_NEVER_STARTED_DEADLINE" ]; then
      # Persist the streak BEFORE exiting: the next process start reads it and
      # waits longer. Written first so a kill between the write and the exit
      # still leaves the counter advanced rather than stuck at the fast budget.
      _next_streak=$((NEVER_STARTED_STREAK + 1))
      echo "$_next_streak" > "$NEVER_STARTED_STREAK_FILE" 2>/dev/null || true
      echo "WARN: $CHANNEL_PROVIDER plugin never started within ${PLUGIN_NEVER_STARTED_BUDGET}s -- exiting for service-manager restart (consecutive: $_next_streak, next budget: $(never_started_budget "$_next_streak")s)" >&2
      respawn_log "never-started: $CHANNEL_PROVIDER plugin never started within ${PLUGIN_NEVER_STARTED_BUDGET}s (consecutive: $_next_streak, next budget: $(never_started_budget "$_next_streak")s)"
      RESTART_REQUESTED=1
      EXIT_REASON="plugin-never-started"
      break
    fi
  fi
done

ELAPSED=$(( $(date +%s) - START_TS ))
# GROMZORAPIDREADY1109 (Samu 73998): a "gromzo ready" exit is a PLANNED restart, not a failed start. START_TS is set
# only after the launch and its dialogs, and the pending poll's first check runs at once (GROMZO_LAST_POLL=0), so
# that exit always came "after 5s": measured on the QA VPS 11-09, every ready exit counted as a rapid failure, the
# 3rd and 4th waited 60 s, the 5th 300 s and ended as exit 1 FAILURE. It is never counted here.
# CHANNELUNCONF1110: "channel-configured" is the same kind of planned restart (the token poll also runs at once).
if [ "$ELAPSED" -lt 30 ] && [ "$EXIT_REASON" != "gromzo-ready" ] && [ "$EXIT_REASON" != "channel-configured" ]; then
  echo "WARN: channels session exited after ${ELAPSED}s (likely config error). Check logs." >&2
  rapid_exit_log_line "$ELAPSED" "$EXIT_REASON" "$PANE_EXIT_STATUS" >> "$INSTALL_DIR/store/channels-failures.log"
  # c5296a52: count the RAPID-EXIT lines, not every line in the file. The same log carries
  # WARN lines from a normal startup (isolated-config notes, failed guard POSTs): on
  # 2026-09-18 the file held 2 lines, BOTH warnings and zero rapid-exits, so the first real
  # rapid-exit would already have counted as 3 (60s backoff) and two more warnings as 5
  # (300s). A backoff that grows from warnings punishes a healthy start.
  FAIL_COUNT=$(grep -c "rapid-exit after" "$INSTALL_DIR/store/channels-failures.log" 2>/dev/null || echo 0)
  FAIL_COUNT=$((FAIL_COUNT))
  if [ "$FAIL_COUNT" -ge 5 ]; then
    echo "ERROR: ${FAIL_COUNT} rapid failures detected. Waiting 300s before next attempt." >&2
    sleep 300
  elif [ "$FAIL_COUNT" -ge 3 ]; then
    echo "WARN: ${FAIL_COUNT} rapid failures. Waiting 60s." >&2
    sleep 60
  fi
  exit 1
fi

# Normal exit: clear failure log
rm -f "$INSTALL_DIR/store/channels-failures.log"

# A watchdog exit asked for a restart, so it must NOT look like a clean finish.
# Written as an if (not `[ ] && exit 1`) so a future `set -e` cannot turn the
# false branch into an accidental non-zero exit of the whole script.
# GROMZORAPIDREADY1109: except the "gromzo ready" exit: a planned restart, so it ends 0 (no FAILURE, no OnFailure=).
# The restart still comes: the Linux unit is Restart=always (update.sh migrate_channels_restart moves an old
# on-failure unit to always in the same update that brings this script) and launchd's KeepAlive=true restarts on any
# exit.
# CHANNELUNCONF1110: the "channel configured" exit too.
if [ "$RESTART_REQUESTED" = "1" ] && [ "$EXIT_REASON" != "gromzo-ready" ] && [ "$EXIT_REASON" != "channel-configured" ]; then
  exit 1
fi
exit 0
