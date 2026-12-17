#!/bin/bash
# Independent channels watchdog (systemd --user timer, every 5 min).
#
# WHY a separate timer when the dashboard already has an in-process watchdog:
# the dashboard's watchdog dies WITH the dashboard. This timer is independent,
# so a wedged channels session is still recovered even if the dashboard process
# is down. It is the COARSE net (total-pipe-death / session-wedge); the
# dashboard's userbot inbound-probe handles the finer inbound-only deafness.
#
# Two INDEPENDENT detection signals (PLAN.md GAP 2b, 2026-07-23
# marveen-channels silent outage -- the keepalive signal alone never sees a
# dead model-API token, since the token-free keepalive probe only exercises
# the Telegram Bot API, not Claude):
#   STALE    -- store/.channel-keepalive mtime. Two token-free producers keep
#               it fresh: channel-monitor advances it on organic inbound, and
#               the idle-path channel-keepalive-probe.sh timer touches it every
#               ~3 min while the telegram poller is alive under the channels
#               session. A stale file means the session's channel pipe is
#               genuinely down (wedged / deaf), not merely quiet.
#   AUTHDEAD -- scripts/channels-auth-probe.mjs scans the live pane for the
#               same dead-token markers reauth-healer.ts already detects
#               (Please run /login, API Error: 401, OAuth token expired, ...),
#               ignoring the first-run-gate family (out of scope for this arm).
#               Requires AUTH_DEAD_THRESHOLD_TICKS consecutive dead ticks
#               (~10-15min) before acting -- deliberately coarser than
#               reauth-healer's own ~9-10min confirm cadence, so in the common
#               case (dashboard alive) reauth-healer wins the race and this
#               counter resets to 0 on the next tick without ever firing. This
#               arm only actually fires when reauth-healer couldn't (dashboard
#               down, or channels.sh itself hung) -- the designed backstop role.
#
# Either signal proceeds to the shared grace/backoff/recover step below.
#
# Recovery: `tmux respawn-pane` of ONLY the <id>-channels pane -- the precise,
# fleet-safe restart of just the main channels session. (Historically a
# `systemctl restart` was outright forbidden here: the shared tmux SERVER lives
# in the channels unit's cgroup, and under the old KillMode=control-group a
# restart SIGKILLed the server and every agent session, not just the main one --
# the 2026-06-26 fleet outage. The unit now runs KillMode=process so a restart is
# no longer catastrophic, but respawn-pane stays preferred: it recovers only the
# wedged pane without disturbing any sibling session.)
#
# Safety: a respawn-grace stamp prevents storming; a consecutive-respawn cap
# stops a useless respawn loop when the keepalive is disabled or the problem is
# systemic (it then alerts via the log and backs off instead).

set -u

INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# ISSUE3201: the unit's fixed PATH may lack the dir tmux/claude/node live in
# (Homebrew on Linux); widen it before the first lookup (scripts/lib/guard-path.sh).
. "$INSTALL_DIR/scripts/lib/guard-path.sh"
guard_path_widen
STORE="$INSTALL_DIR/store"
KEEPALIVE_FILE="$STORE/.channel-keepalive"
RESPAWN_STAMP="$STORE/.channel-last-respawn"
RESPAWN_COUNT_FILE="$STORE/.channel-watchdog-respawns"
AUTH_DEAD_COUNT_FILE="$STORE/.channel-watchdog-auth-dead-count"
LOG_TAG="channel-watchdog"

STALE_SECONDS=$(( 15 * 60 ))    # keepalive older than this => wedged/deaf
GRACE_SECONDS=$(( 15 * 60 ))    # don't respawn again within this window
MAX_CONSECUTIVE=3               # after this many respawns w/o recovery, back off + alert
AUTH_DEAD_THRESHOLD_TICKS=3     # consecutive dead-token ticks (~15min @ 5min/tick) before acting

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') [$LOG_TAG] $*"; }

# PORTSTAT912: mtime in epoch seconds, portable across BSD (macOS) and GNU
# (Linux) stat. `stat -c %Y` is GNU-only: on macOS it exits 1 with "illegal
# option -- c", the old `|| echo 0` fallback turned that into mtime=0, and a
# BRAND NEW keepalive file then measured as infinitely old. STALE was therefore
# true on every single tick, so installing this watchdog on a Mac would not have
# protected the main agent -- it would have respawned its channels pane every
# 5 minutes up to MAX_CONSECUTIVE. The same zero also defeats the respawn-grace
# gate below, which is the brake meant to stop exactly that storm, so the two
# failures compound instead of cancelling.
#
# Both guards are needed, not just the exit code: under GNU stat `-f` is a
# valid but DIFFERENT option (file-system status), so a wrong-platform call can
# print something that is not an mtime. A value is only accepted if the command
# succeeded AND the output is all digits; 0 is returned only when neither form
# yielded one, which keeps the historical "unknown means act" behaviour.
file_mtime() {
  local _f="$1" _m=""
  _m=$(stat -f %m "$_f" 2>/dev/null) || _m=""
  case "$_m" in (''|*[!0-9]*) _m="";; esac
  if [ -z "$_m" ]; then
    _m=$(stat -c %Y "$_f" 2>/dev/null) || _m=""
    case "$_m" in (''|*[!0-9]*) _m="";; esac
  fi
  printf '%s\n' "${_m:-0}"
}

# Debug entry point for the regression test: print one file's resolved mtime and
# exit before any session lookup, .env read or tmux call, so the helper can be
# measured on a host where the watchdog itself cannot run.
if [ "${1:-}" = "--file-mtime" ]; then
  file_mtime "${2:-}"
  exit 0
fi

# --- resolve the channels session + provider (launch-order / rename independent) ---
MAIN_AGENT_ID="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
MAIN_AGENT_ID="${MAIN_AGENT_ID:-marveen}"
MAIN_AGENT_ID="${MAIN_AGENT_ID//[^a-zA-Z0-9_-]/}"
SESSION="${MAIN_AGENT_ID}-channels"
# Same helper channels.sh already uses to provision the main-agent isolated
# config dir (PLAN.md GAP 1) -- needed below to give a watchdog-triggered
# respawn the same CLAUDE_CONFIG_DIR the main agent is actually running under.
CHANNEL_PROVIDER="$(grep -E '^CHANNEL_PROVIDER=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
CHANNEL_PROVIDER="${CHANNEL_PROVIDER:-telegram}"
# INSTALLDIRTYTREE1103: the primary plugin id, mapped EXACTLY as channels.sh's
# resolve_plugin_ids() does. It used to be "<provider>@claude-plugins-official"
# for every provider, which is not the Slack/WhatsApp/Teams id; it also goes into
# the --settings file below, now the only place the primary gets enabled.
case "$CHANNEL_PROVIDER" in
  slack)    PRIMARY_PLUGIN_ID="slack-channel@marveen-marketplace" ;;
  whatsapp) PRIMARY_PLUGIN_ID="whatsapp@marveen-marketplace" ;;
  teams)    PRIMARY_PLUGIN_ID="teams@marveen-marketplace" ;;
  discord)  PRIMARY_PLUGIN_ID="discord@claude-plugins-official" ;;
  gromzo)   PRIMARY_PLUGIN_ID="gromzo-channel@gromzo-local" ;;
  *)        PRIMARY_PLUGIN_ID="telegram@claude-plugins-official" ;;
esac
# Extra co-listen plugins, derived EXACTLY as channels.sh does (see the
# EXTRA_CHANNELS block there). Without this a watchdog respawn silently drops
# every secondary provider: the session comes back on the primary channel only,
# so outbound still works (the MCP tool is loaded) but inbound on the extras is
# dropped with "server not in --channels list" -- a HALF-mute that looks healthy
# to any liveness probe watching the primary. Observed in practice: a watchdog
# respawn dropped the secondary inbound for ~20 minutes while the primary kept
# working, so neither the probes nor the agent itself noticed.
CHANNEL_PLUGINS_EXTRA="$(grep -E '^CHANNEL_PLUGINS_EXTRA=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
# GROMZOMAINAGENT1106: the same gromzo filter and launch exports as channels.sh. The slug is read raw from
# .env here: MAIN_AGENT_ID above is stripped to [a-zA-Z0-9_-] for the session name, which is not mxd's rule.
_GZ_MAIN_ID="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
GROMZO_ENV=""
# shellcheck source=scripts/main-gromzo-launch.sh
if . "$INSTALL_DIR/scripts/main-gromzo-launch.sh" 2>/dev/null; then
  # shellcheck disable=SC2086 # word-split on purpose: space-separated plugin ids
  CHANNEL_PLUGINS_EXTRA="$(main_gromzo_filter_ids "$_GZ_MAIN_ID" $CHANNEL_PLUGINS_EXTRA)"
  # shellcheck disable=SC2086
  GROMZO_ENV="$(main_gromzo_env "$_GZ_MAIN_ID" $CHANNEL_PLUGINS_EXTRA)"
else
  # No helper (a half-updated tree): every other extra (Slack co-listen) stays; only the gromzo id goes, since
  # it must never start without its exports (Dani 71308 (2)).
  # shellcheck disable=SC2086
  CHANNEL_PLUGINS_EXTRA="$(printf '%s\n' $CHANNEL_PLUGINS_EXTRA | grep -vxF 'gromzo-channel@gromzo-local' | tr '\n' ' ')"
  CHANNEL_PLUGINS_EXTRA="${CHANNEL_PLUGINS_EXTRA% }"
fi
# GROMZONOPROVIDER1108: on a gromzo install the Gromzo plugin is the PRIMARY (never also an extra), exactly as in
# channels.sh: with its exports when the main agent can take it, else a gromzo-pending respawn without it.
if [ "$CHANNEL_PROVIDER" = "gromzo" ]; then
  # shellcheck disable=SC2086
  CHANNEL_PLUGINS_EXTRA="$(printf '%s\n' $CHANNEL_PLUGINS_EXTRA | grep -vxF 'gromzo-channel@gromzo-local' | tr '\n' ' ')"
  CHANNEL_PLUGINS_EXTRA="${CHANNEL_PLUGINS_EXTRA% }"
  if command -v main_gromzo_primary_ready >/dev/null 2>&1 && main_gromzo_primary_ready "$_GZ_MAIN_ID"; then
    GROMZO_ENV="$(main_gromzo_env "$_GZ_MAIN_ID" "$PRIMARY_PLUGIN_ID")"
  else
    GROMZO_ENV=""
    PRIMARY_PLUGIN_ID=""
  fi
fi
# CHANNELUNCONF1110: a token provider with no token runs WITHOUT its primary channel, exactly as channels.sh launches
# it (scripts/main-channel-configured.sh). Then the keepalive has no producer (no poller, no inbound), so STALE below
# is not a wedge and does not respawn; a dead Claude token (AUTHDEAD) still does, without the primary.
CHANNEL_UNCONFIGURED=0
# shellcheck source=scripts/main-channel-configured.sh
if . "$INSTALL_DIR/scripts/main-channel-configured.sh" 2>/dev/null \
   && main_channel_unconfigured "$CHANNEL_PROVIDER" "$INSTALL_DIR" "${HOME:-}"; then
  CHANNEL_UNCONFIGURED=1
  PRIMARY_PLUGIN_ID=""
fi
EXTRA_CHANNELS=""
for _p in $CHANNEL_PLUGINS_EXTRA; do
  [ -n "$_p" ] && EXTRA_CHANNELS="$EXTRA_CHANNELS plugin:$_p"
done
unset _p
if [ -n "$PRIMARY_PLUGIN_ID" ]; then
  CHANNELS_ARG="--channels plugin:${PRIMARY_PLUGIN_ID}${EXTRA_CHANNELS}"
elif [ -n "$EXTRA_CHANNELS" ]; then
  CHANNELS_ARG="--channels${EXTRA_CHANNELS}"
else
  CHANNELS_ARG=""
fi
# SLACKDMVESZT1006: same --settings file as channels.sh, or the respawn comes
# back with the extras disabled by the project scope.
. "$INSTALL_DIR/scripts/main-extra-plugins-settings.sh"
# shellcheck disable=SC2086 # word-split on purpose: space-separated plugin ids
EXTRA_SETTINGS_FLAG="$(main_extra_settings_flag "$INSTALL_DIR" "$PRIMARY_PLUGIN_ID" $CHANNEL_PLUGINS_EXTRA)"
EXTRA_SETTINGS_FLAG="${EXTRA_SETTINGS_FLAG}$(main_disallowed_tools_flag "$INSTALL_DIR")"

# NB: use TMUX_BIN, not TMUX -- the latter is tmux's own env var (socket,pid,
# session); assigning the binary path to it corrupts server-socket detection.
TMUX_BIN="$(command -v tmux)"
CLAUDE="$(command -v claude)"
if [ -z "$TMUX_BIN" ] || [ -z "$CLAUDE" ]; then
  # ISSUE3201: not exit 0. A watchdog that cannot act must not look like one that
  # found nothing to do: the non-zero exit marks the unit failed
  # (systemctl --user --failed), and the log line names the PATH it searched.
  log "tmux or claude not on PATH; cannot act. PATH=$PATH"
  exit 1
fi

now=$(date +%s)

# --- gate 1: the channels session must EXIST (bridge "running") ---
if ! "$TMUX_BIN" has-session -t "=$SESSION:" 2>/dev/null; then
  log "session $SESSION not present -- systemd ${MAIN_AGENT_ID}-channels.service owns (re)start; watchdog no-op"
  exit 0
fi

# --- signal 1: STALE (keepalive mtime) -- computed independently, no early exit ---
STALE=false
age=0
if [ ! -f "$KEEPALIVE_FILE" ]; then
  # keep-alive task never established -- not "stale" (that would be a config
  # matter, respawning won't help it), but AUTHDEAD below is still checked
  # independently: a genuinely dead token should still recover even when the
  # keepalive probe itself was never configured.
  log "no keepalive file yet ($KEEPALIVE_FILE) -- keep-alive task not established, STALE=false"
else
  ka_mtime=$(file_mtime "$KEEPALIVE_FILE")
  age=$(( now - ka_mtime ))
  [ "$age" -ge "$STALE_SECONDS" ] && STALE=true
fi
# CHANNELUNCONF1110: no channel configured, so nothing keeps the keepalive fresh: not a wedge.
[ "$CHANNEL_UNCONFIGURED" = "1" ] && STALE=false

# --- signal 2: AUTHDEAD (pane auth-marker scan via channels-auth-probe.mjs) ---
AUTHDEAD=false
auth_count=$(cat "$AUTH_DEAD_COUNT_FILE" 2>/dev/null || echo 0)
case "$auth_count" in (*[!0-9]*|'') auth_count=0;; esac
NODE_BIN="$(command -v node || true)"
if [ -n "$NODE_BIN" ] && [ -f "$INSTALL_DIR/dist/web/reauth-detect.js" ]; then
  probe_out="$("$TMUX_BIN" capture-pane -p -t "=$SESSION:" 2>/dev/null | "$NODE_BIN" "$INSTALL_DIR/scripts/channels-auth-probe.mjs" 2>/dev/null)"
  probe_exit=$?
  if [ "$probe_exit" -eq 1 ]; then
    auth_count=$(( auth_count + 1 ))
    echo "$auth_count" > "$AUTH_DEAD_COUNT_FILE"
    if [ "$auth_count" -ge "$AUTH_DEAD_THRESHOLD_TICKS" ]; then
      AUTHDEAD=true
      log "auth-dead ($auth_count consecutive ticks): $probe_out"
    fi
  else
    auth_count=0
    rm -f "$AUTH_DEAD_COUNT_FILE" 2>/dev/null || true
  fi
else
  # Fail-open: no node or no dist build -- treat as healthy, never as dead.
  auth_count=0
fi

# --- neither signal fired: healthy, reset the shared backoff counter, done ---
if [ "$STALE" != true ] && [ "$AUTHDEAD" != true ]; then
  rm -f "$RESPAWN_COUNT_FILE" 2>/dev/null || true
  exit 0
fi

# --- gate 4: respawn grace (shared with the dashboard watchdog) ---
if [ -f "$RESPAWN_STAMP" ]; then
  last=$(file_mtime "$RESPAWN_STAMP")
  if [ $(( now - last )) -lt "$GRACE_SECONDS" ]; then
    log "problem detected (STALE=$STALE AUTHDEAD=$AUTHDEAD) but within respawn grace -- deferring"
    exit 0
  fi
fi

# --- gate 5: consecutive-respawn backoff ---
count=$(cat "$RESPAWN_COUNT_FILE" 2>/dev/null || echo 0)
case "$count" in (*[!0-9]*|'') count=0;; esac
if [ "$count" -ge "$MAX_CONSECUTIVE" ]; then
  log "ALERT: problem detected (STALE=$STALE AUTHDEAD=$AUTHDEAD) after $count respawns without recovery -- backing off (keepalive disabled or systemic issue). Manual check needed: tmux attach -t $SESSION"
  exit 0
fi

# --- recover: respawn-pane ONLY the channels session, fresh claude ---
# RESPAWNMODEL807: this used to read ONLY .claude/settings.json with jq -- a
# second copy of the model resolution that missed BOTH the .env override (the
# documented per-install route) and the shipped distribution default. The day
# the shipped settings.json stopped pinning a model (#924), this path started
# building a flag-less respawn. One resolver exists and the launch path already
# uses it; ask IT instead of maintaining another copy.
# SECSZIVEK1007: a value as ONE single-quoted shell word, the bash twin of
# shSingleQuote (src/web/agent-process.ts): a quote in the value becomes '\'',
# so nothing in it can end the word. Used for every value inlined into a
# command string that a later shell (tmux respawn) parses again. The same
# definition lives in channels.sh, channel-watchdog.sh and stuck-modal-guard.sh
# (a test keeps the three byte-identical).
sh_single_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
MAIN_MODEL="$(bash "$INSTALL_DIR/scripts/channels.sh" --resolve-main-model 2>/dev/null | head -1)"
MODEL_FLAG=""
[ -n "$MAIN_MODEL" ] && MODEL_FLAG="--model $(sh_single_quote "$MAIN_MODEL") "

# Main-agent isolated-config parity (PLAN.md GAP 1 completeness fix): without
# this, a watchdog-triggered respawn would silently drop the main agent OUT of
# isolated-config mode and back onto the shared ~/.claude -- reintroducing GAP 1
# on exactly the recovery path meant to matter most (dashboard down). Mirrors
# channels.sh's own CFG_ENV construction (channels.sh:254-275) exactly,
# including reading the fleet token via $(cat ...) at spawn time so the secret
# never lands in the RESPAWN_CMD string passed to tmux respawn-pane (visible
# via ps/pane history otherwise).
CFG_ENV=""
CUSTOM_PROVIDER_ENV=""
_sm_eff=""; _sm_conflict=""
if [ -n "$NODE_BIN" ] && [ -f "$INSTALL_DIR/dist/web/agent-process.js" ]; then
  # Contract on fd 3, never stdout -- see scripts/main-agent-isolated-config.mjs
  # and channels.sh: the helper imports a pino-logging module that writes to fd 1
  # from a worker thread, and one such line silently dropped the main agent back
  # onto the shared ~/.claude on 2026-09-12. This caller must stay in step with
  # channels.sh, or a watchdog respawn reintroduces exactly that outage.
  _cfg_raw="$(MARVEEN_CONTRACT_FD=3 "$NODE_BIN" "$INSTALL_DIR/scripts/main-agent-isolated-config.mjs" "$CHANNEL_PROVIDER" 3>&1 2>>"$STORE/channels-failures.log" 1>&2 || true)"
  _cfg_line="$(printf '%s\n' "$_cfg_raw" | grep -m1 -E '^(explicit|rotated|isolated|token)	/' || true)"
  if [ -n "$_cfg_raw" ] && [ -z "$_cfg_line" ]; then
    log "WARN main-agent-isolated-config.mjs printed output with NO contract line -- respawn without isolation"
  fi
  _cfg_mode="${_cfg_line%%	*}"
  _cfg_rest="${_cfg_line#*	}"
  if [ "$_cfg_mode" = "token" ]; then
    _cfg_dir="${_cfg_rest%%	*}"
    _cfg_token_secret="${_cfg_rest#*	}"
  else
    _cfg_dir="$_cfg_rest"
    _cfg_token_secret=""
  fi
  if [ -n "$_cfg_line" ] && [ -d "$_cfg_dir" ]; then
    if [ "$_cfg_mode" = "explicit" ] || [ "$_cfg_mode" = "rotated" ]; then
      # APIKEYSCOPE1107: an own login unsets BOTH inherited credentials, as channels.sh and the monitor do;
      # without it the pane-auth file (sourced first) would hand this login the fleet token and the key.
      CFG_ENV="export CLAUDE_CONFIG_DIR=$(sh_single_quote "$_cfg_dir") && unset CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY && "
    elif [ "$_cfg_mode" = "token" ]; then
      # Token-mode rotated plan -- same credential-less dir as `isolated`, but
      # export THAT plan's vault-stored token. See channels.sh's identical
      # branch, including the fleet-token fallback and the loud-failure gate
      # (PR #1304 review (c)) via the bare `_plan_token=$(...)` assignment.
      CFG_ENV="export CLAUDE_CONFIG_DIR=$(sh_single_quote "$_cfg_dir") && _plan_token=\"\$($(sh_single_quote "$NODE_BIN") $(sh_single_quote "$INSTALL_DIR/scripts/resolve-plan-token-env.mjs") $(sh_single_quote "$_cfg_token_secret") $(sh_single_quote "$INSTALL_DIR/store/.claude-oauth-token") $(sh_single_quote "$INSTALL_DIR/store/channels-failures.log"))\" && export CLAUDE_CODE_OAUTH_TOKEN=\"\$_plan_token\" && "
    else
      CFG_ENV="export CLAUDE_CONFIG_DIR=$(sh_single_quote "$_cfg_dir") && export CLAUDE_CODE_OAUTH_TOKEN=\"\$(cat $(sh_single_quote "$INSTALL_DIR/store/.claude-oauth-token"))\" && "
    fi
    log "main-agent $_cfg_mode CLAUDE_CONFIG_DIR=$_cfg_dir"
  fi
  # MAINAUTH1107: the credential this respawn runs on, decided and written by the same module the boot and the
  # dashboard use (pane-auth file + post-file + key approval), right before the respawn. Only the config-dir mode
  # the respawn really uses (CFG_ENV set) counts. No contract line = the files the last launch wrote stay.
  _ma_mode=""; _ma_dir=""
  if [ -n "$CFG_ENV" ]; then _ma_mode="$_cfg_mode"; _ma_dir="$_cfg_dir"; fi
  _ma_line="$(MARVEEN_CONTRACT_FD=3 "$NODE_BIN" "$INSTALL_DIR/scripts/main-agent-auth.mjs" "$_ma_mode" "$_ma_dir" 3>&1 2>>"$STORE/channels-failures.log" 1>&2 || true)"
  _ma_line="$(printf '%s\n' "$_ma_line" | grep -m1 -E '^main-auth	' || true)"
  [ -n "$_ma_line" ] && log "main-auth $(printf '%s' "$_ma_line" | cut -f2- | tr '\t' ' ')"
  # SUBMARKER1217: the verdict for the subscription marker gate below; a marked respawn exports the config dir only.
  if [ -n "$_ma_line" ]; then
    _sm_eff="$(printf '%s' "$_ma_line" | cut -f3)"; _sm_conflict="$(printf '%s' "$_ma_line" | cut -f4)"
  fi
  if [ "$_sm_eff" = marked ] && [ -n "$CFG_ENV" ]; then
    CFG_ENV="export CLAUDE_CONFIG_DIR=$(sh_single_quote "$_cfg_dir") && "
  fi
  # SUBMARKER1217: a marked respawn runs on its token only (main-auth decided it with no custom provider), and a
  # respawn the marker gate below refuses writes nothing: with a marked verdict or the marker on disk the provider
  # is not looked up (the lookup stamps the provider key's approval, and a provider configured since main-auth
  # answered would be injected after the post-file).
  if [ "$_sm_eff" != marked ] && [ ! -e "$INSTALL_DIR/.env.sub-required" ] && [ ! -L "$INSTALL_DIR/.env.sub-required" ]; then
    # CUSTPROVWATCHDOG1125: the main agent's custom provider, decided BEFORE the respawn-pane -k below kills the pane:
    # a provider that is configured but cannot be used leaves the running session as it is (no respawn).
    . "$INSTALL_DIR/scripts/main-custom-provider-env.sh" 2>/dev/null || main_custom_provider_env() { :; }
    _cp_dir=""; [ -n "$CFG_ENV" ] && _cp_dir="$_cfg_dir"
    CUSTOM_PROVIDER_ENV="$(main_custom_provider_env "$INSTALL_DIR" "$NODE_BIN" "$_cp_dir" "$STORE/channels-failures.log")"
    _cp_rc=$?
    if [ "$_cp_rc" -ne 0 ]; then
      log "main-agent custom provider configured but broken (helper exit $_cp_rc, see channels-failures.log) -- NO respawn, the running session is left as it is"
      exit 0
    fi
    if [ -n "$CUSTOM_PROVIDER_ENV" ]; then
      # the provider's model rides ANTHROPIC_MODEL; a --model flag would override it (as in channels.sh)
      MODEL_FLAG=""
      log "main-agent custom-provider env injected"
    fi
  fi
  unset _cfg_raw _cfg_line _cfg_mode _cfg_rest _cfg_dir _cfg_token_secret _ma_mode _ma_dir _ma_line _cp_dir _cp_rc
fi
# SUBMARKER1217: a subscription marker (<install>/.env.sub-required) pins the main pane to the one token it names
# (src/web/main-auth.ts). A respawn goes ahead only when main-auth answered 'marked'; a stop, or no answer at all (no
# node, no dist, an older dist), leaves the running session as it is: no respawn, never a fallback.
if [ -e "$INSTALL_DIR/.env.sub-required" ] || [ -L "$INSTALL_DIR/.env.sub-required" ]; then
  if [ "$_sm_eff" != marked ]; then
    case "$_sm_conflict" in marker-?*) ;; *) _sm_conflict=marker-undecided ;; esac
    log "subscription marker: respawn refused ($_sm_conflict) -- NO respawn, the running session is left as it is"
    echo "$(date '+%Y-%m-%d %H:%M:%S') channel-watchdog.sh: subscription marker: respawn refused ($_sm_conflict), the running session is kept" >> "$STORE/channels-failures.log"
    exit 0
  fi
fi
unset _sm_eff _sm_conflict

# Full PATH with .bun/bin -- without it the respawned bun telegram bridge does
# not come up and the session is channel-less.
#
# #915: the respawned session must carry the same install-scoped *_STATE_DIR
# channels.sh exports at spawn, or the plugin falls back to the shared
# ~/.claude/channels/<provider>/ and the hijack window reopens on the first
# watchdog respawn. Mirror channels.sh's STATE_ENV_VAR mapping.
case "$CHANNEL_PROVIDER" in
  slack)    STATE_ENV_VAR="SLACK_STATE_DIR" ;;
  whatsapp) STATE_ENV_VAR="WHATSAPP_STATE_DIR" ;;
  teams)    STATE_ENV_VAR="TEAMS_STATE_DIR" ;;
  discord)  STATE_ENV_VAR="DISCORD_STATE_DIR" ;;
  gromzo)   STATE_ENV_VAR="GROMZO_STATE_DIR" ;;  # no state dir: STATE_DIR_ENV stays empty (no .env)
  *)        STATE_ENV_VAR="TELEGRAM_STATE_DIR" ;;
esac
MAIN_CHAN_DIR="$INSTALL_DIR/.claude/channels/$CHANNEL_PROVIDER"
STATE_DIR_ENV=""
[ -f "$MAIN_CHAN_DIR/.env" ] && STATE_DIR_ENV="export ${STATE_ENV_VAR}=$(sh_single_quote "$MAIN_CHAN_DIR") && "
# FLEETVENV923: the fleet venv's bin/ first, exactly as channels.sh boots the
# session -- a respawn must not hand it a different python3 (#1626 review).
. "$INSTALL_DIR/scripts/fleet-venv-prefix.sh" 2>/dev/null || fleet_venv_prefix() { :; }
FLEET_VENV_PREFIX="$(fleet_venv_prefix "$INSTALL_DIR" "$STORE/channels-failures.log")"
# NATIVECLAUDEFIRST1011: the same order as the channels.sh boot PATH (#1896).
# APIKEYSCOPE1107: the respawned main session sources the same 0600 pane-auth file channels.sh wrote for it
# (TOKENARGV929: the token, and the key whenever .env has one; nothing in argv). Until now a respawn got its
# credentials only from the tmux server global env, and the key no longer lives there on a subscription install.
# BEFORE CFG_ENV, so an own-login mode (explicit/rotated) unsets both again and an isolated/token mode exports
# its own token over it. A missing file is not an error (the chain goes on).
PANE_AUTH_SRC="{ [ ! -f $(sh_single_quote "$INSTALL_DIR/store/.channels-pane-auth") ] || . $(sh_single_quote "$INSTALL_DIR/store/.channels-pane-auth"); } && "
# MAINAUTH1107: the post-file right AFTER CFG_ENV (api: the token unset; subscription: the key unset), so neither the
# config branch nor the tmux global env can add the other credential back.
PANE_AUTH_POST="{ [ ! -f $(sh_single_quote "$INSTALL_DIR/store/.channels-pane-auth-post") ] || . $(sh_single_quote "$INSTALL_DIR/store/.channels-pane-auth-post"); } && "
# GROMZONEEDSAUTH1109: the Gromzo needs-auth cleanup in the pane, after the kill and the exports, right before claude
# (scripts/gromzo-needs-auth-pane.sh). No helper (a half-updated tree): no step, the respawn as before.
. "$INSTALL_DIR/scripts/gromzo-needs-auth-pane.sh" 2>/dev/null || gromzo_needs_auth_pane_step() { :; }
GROMZO_NA_STEP="$(gromzo_needs_auth_pane_step "$INSTALL_DIR" "$CHANNELS_ARG")"
RESPAWN_CMD="export PATH=\"${FLEET_VENV_PREFIX}\$HOME/.local/bin:/opt/homebrew/bin:\$HOME/.bun/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin\" && export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1 CLAUDE_CODE_DISABLE_AGENT_VIEW=1 && { [ \"\$(id -u)\" != 0 ] || export IS_SANDBOX=1; } && ${STATE_DIR_ENV}${PANE_AUTH_SRC}${CFG_ENV}${PANE_AUTH_POST}${CUSTOM_PROVIDER_ENV}${GROMZO_ENV}${GROMZO_NA_STEP}$CLAUDE --dangerously-skip-permissions${EXTRA_SETTINGS_FLAG} ${MODEL_FLAG}${CHANNELS_ARG}"

reason="keepalive stale ${age}s"
[ "$STALE" != true ] && reason=""
if [ "$AUTHDEAD" = true ]; then
  if [ -n "$reason" ]; then reason="$reason + auth-dead ($auth_count consecutive ticks)"; else reason="auth-dead ($auth_count consecutive ticks)"; fi
fi

log "$reason and session up -- respawn-pane $SESSION (respawn #$((count+1)))"
if "$TMUX_BIN" respawn-pane -k -t "=$SESSION:" "$RESPAWN_CMD" 2>/dev/null; then
  date +%s > "$RESPAWN_STAMP"
  echo $(( count + 1 )) > "$RESPAWN_COUNT_FILE"
  rm -f "$AUTH_DEAD_COUNT_FILE" 2>/dev/null || true
  log "respawn-pane issued"
else
  log "respawn-pane FAILED for $SESSION"
fi
exit 0
