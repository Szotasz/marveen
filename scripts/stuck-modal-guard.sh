#!/bin/bash
# Mid-session stuck-modal guard for the main channels session (systemd --user
# timer, every minute).
#
# Incident it fixes (2026-06-03 dawn): a disk-full event left the main session
# wedged in a /mcp modal. A modal left open blocks the ENTIRE session -- inbound
# Telegram messages are lost while it sits there -- and nothing closed it until a
# human noticed. agent-context-guard.sh only watches the 1M-context credit wall,
# not a stuck modal. This guard closes that gap.
#
# Detection (grounded in src/pane-state.ts, the canonical classifier):
#   - IDLE  : pane shows the idle footer ("? for shortcuts" / "bypass
#             permissions on") -> healthy, never touched.
#   - BUSY  : pane shows a turn-scoped busy marker ("esc to interrupt" or the
#             "(Ns · ↓" token counter) -> legitimately working, never touched.
#   - STUCK : neither of the above. That is EXACTLY how channels.sh
#             ensure_modal_closed and channel-mcp-reconnect.ts define "modal
#             still open" -- the modal overlay hides the idle footer and there is
#             no live turn. We do NOT gate on an (unverified) modal-title string;
#             absence-of-healthy-markers is the proven contract.
#
# Safety against false positives:
#   - A STUCK pane must PERSIST for STUCK_SECONDS (the timer ticks every minute,
#     so this needs >= 2 consecutive stuck observations) before any action.
#   - 'esc to interrupt' + 'bypass permissions on' (a healthy working footer)
#     classify as BUSY/IDLE and are never disturbed.
#   - Recovery escalates gently: Escape (bounded, like ensure_modal_closed)
#     first; respawn-pane only if Escape can't reach the idle prompt.
#   - Respawn shares channel-watchdog.sh's respawn-grace stamp, so the two
#     watchdogs never double-respawn (no storm), plus its own consecutive cap.
#   - Stamp writes are best-effort (disk-full tolerance).
#
# Modes (for tests; mirror the pure functions in src/pane-state.ts):
#   stuck-modal-guard.sh classify         < pane.txt   -> prints idle|busy|stuck|empty
#   stuck-modal-guard.sh decide STATE FIRSTSEEN NOW     -> prints the action
#   stuck-modal-guard.sh                                -> run the guard live

set -u

INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# ISSUE3201: the unit's fixed PATH may lack the dir tmux/claude/node live in
# (Homebrew on Linux); widen it before the first lookup (scripts/lib/guard-path.sh).
. "$INSTALL_DIR/scripts/lib/guard-path.sh"
guard_path_widen
STORE="${STUCK_MODAL_STATE_DIR:-$INSTALL_DIR/store}"
FIRSTSEEN_STAMP="$STORE/.stuck-modal-firstseen"
RESPAWN_STAMP="$STORE/.channel-last-respawn"           # SHARED with channel-watchdog.sh
RESPAWN_COUNT_FILE="$STORE/.stuck-modal-respawns"
BACKOFF_STAMP="$STORE/.stuck-modal-backoff-alerted"
REPORTED_STAMP="$STORE/.stuck-modal-reported"         # log/alert mode: one report per episode
# #915: main channel state is install-scoped once migrated; the legacy shared
# path only serves unmigrated installs.
TG_CHAN_DIR="${TELEGRAM_STATE_DIR:-}"
if [ -z "$TG_CHAN_DIR" ]; then
  TG_CHAN_DIR="$INSTALL_DIR/.claude/channels/telegram"
  [ -f "$TG_CHAN_DIR/.env" ] || TG_CHAN_DIR="$HOME/.claude/channels/telegram"
fi
TG_ENV="$TG_CHAN_DIR/.env"
LOG_TAG="stuck-modal-guard"

. "$(cd "$(dirname "$0")" && pwd)/lib/owner-chat.sh"

STUCK_SECONDS="${STUCK_MODAL_SECONDS:-120}"   # must stay stuck this long before acting
# Validate: a non-integer override would make the `-ge` comparison error and
# short-circuit recovery. Fall back to the default.
case "$STUCK_SECONDS" in (''|*[!0-9]*) STUCK_SECONDS=120;; esac
GRACE_SECONDS=$(( 15 * 60 ))                   # shared respawn grace (matches watchdog)
MAX_CONSECUTIVE=3                              # respawns before backoff+alert
MAX_ESCAPES=4                                  # ensure_modal_closed bound
# Respawn target plugin: config-overridable so a non-default install (renamed or
# locally-built plugin) is never respawned with a WRONG plugin id -- a mismatch
# makes claude exit immediately while the alert would falsely say "respawned".
# %q-quoted at interpolation (like the model id), so a hostile value can't break
# out of the respawn shell-string.
# GROMZONOPROVIDER1108 (EGM review): the default follows the install's CHANNEL_PROVIDER, mapped EXACTLY as
# channels.sh's resolve_plugin_ids() does. It used to be telegram for every install, so a respawn on a Slack, Teams,
# Discord or Gromzo install came back on the Telegram plugin.
_smg_provider="$(grep -E '^CHANNEL_PROVIDER=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"'"'"'\r ')"
case "$_smg_provider" in
  slack)    _smg_default="plugin:slack-channel@marveen-marketplace" ;;
  whatsapp) _smg_default="plugin:whatsapp@marveen-marketplace" ;;
  teams)    _smg_default="plugin:teams@marveen-marketplace" ;;
  discord)  _smg_default="plugin:discord@claude-plugins-official" ;;
  gromzo)   _smg_default="plugin:gromzo-channel@gromzo-local" ;;
  *)        _smg_default="plugin:telegram@claude-plugins-official" ;;
esac
RESPAWN_PLUGIN="${STUCK_MODAL_PLUGIN:-$_smg_default}"
# CHANNELUNCONF1110: kept for the respawn below (the unconfigured rule is asked per provider, only for the default).
SMG_PROVIDER="${_smg_provider:-telegram}"
SMG_DEFAULT_PLUGIN="$_smg_default"
unset _smg_provider _smg_default

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') [$LOG_TAG] $*" || true; }

# A file's mtime (epoch seconds), 0 when it is missing. GNU stat first, BSD
# stat (macOS) second: the guard was systemd-only and used `stat -c %Y`, which
# BSD stat rejects -- on a Mac every stamp then read as 0, so the shared
# respawn grace and the backoff never held (MODELCONFIRM1005).
file_mtime() {
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0
}

# --- live footer line (PANEFOOTEROUTSIDE1114) -----------------------------------
# A PORT of liveFooterLine / idleFooterIndex in src/pane-state.ts, over a plain
# `capture-pane -p` text on stdin. Prints the live idle footer line, or nothing.
# The rule, the same as the TypeScript one:
#   - skip trailing blank lines; the last non-blank line is `last`;
#   - the last column-0 input-box rule (ten or more `─`) at or above `last`;
#     if there is one, the footer is the FIRST line under it, up to `last`, that
#     carries the footer words AND starts like the live footer (blanks, then the
#     mode glyph ⏵ / ⏸ once or twice and a blank, or `? for shortcuts`);
#   - with no rule on screen only `last` can be that line;
#   - otherwise `last` still counts when it is the tmux-clipped footer or the
#     bare background-count footer.
# A parity test (src/__tests__/pane-footer-port-parity.test.ts) runs this, the
# Python port and the TypeScript original over one corpus and fails on any
# difference. Portable on purpose: no interval repetition (mawk and the BSD awk
# lack it), byte semantics under LC_ALL=C, whitespace is ASCII. The guard is a
# recovery path, so it must not need node or the built tree.
live_footer_line() {
  LC_ALL=C awk '
    function strip(s) {
      gsub(/\033\[[^@-~]*[@-~]/, "", s)
      sub(/\033\[[^@-~]*$/, "", s)
      gsub(/\033/, "", s)
      return s
    }
    function words(l) {
      return l ~ /[A-Za-z][A-Za-z0-9_-]* on( \(shift\+tab to cycle\)| · .*(ctrl\+t|↓ to manage|← for agents))/ || l ~ /\? for shortcuts/
    }
    function starts(l) {
      return strip(l) ~ /^[ \t\r\f\v]*(⏵⏵ |⏵⏸ |⏸⏵ |⏸⏸ |⏵ |⏸ |\? for shortcuts)/
    }
    function clipped(l) {
      return l ~ /[A-Za-z][A-Za-z0-9_-]* on · .*·.*…[ \t\r\f\v]*$/
    }
    function shelltail(l) {
      return l ~ /^[ \t\r\f\v]*(⏵⏵|⏵⏸|⏸⏵|⏸⏸|⏵|⏸) [A-Za-z][A-Za-z0-9_-]* ([A-Za-z][A-Za-z0-9_-]* )?([A-Za-z][A-Za-z0-9_-]* )?on( \(shift\+tab to cycle\))? · [0-9]+ (shells|shell|monitors|monitor)(( ·|,) [0-9]+ (shells|shell|monitors|monitor))*[ \t\r\f\v]*$/
    }
    { L[NR] = $0 }
    END {
      last = NR
      while (last >= 1 && L[last] ~ /^[ \t\r\f\v]*$/) last--
      if (last < 1) exit
      sep = last
      while (sep >= 1 && L[sep] !~ /^──────────/) sep--
      if (sep >= 1) {
        for (i = sep + 1; i <= last; i++) if (words(L[i]) && starts(L[i])) { print L[i]; exit }
      } else if (words(L[last]) && starts(L[last])) { print L[last]; exit }
      if (clipped(L[last]) || shelltail(L[last])) print L[last]
    }
  '
}

# --- pure classifier (mirrors src/pane-state.ts detectPaneState) ---------------
# Reads a captured pane on stdin; prints one of: empty | busy | idle | stuck.
classify_pane() {
  local pane
  pane="$(cat)"
  # 1. empty / whitespace-only -> inconclusive
  if [ -z "$(printf '%s' "$pane" | tr -d '[:space:]')" ]; then
    echo empty; return
  fi
  # 2. any busy marker anywhere -> busy (turn mid-flight)
  #    'esc to interrupt' footer, or the turn-scoped "(Ns · ↓" token counter.
  #    The counter separator may render as a Unicode middle-dot (·) OR an ASCII
  #    period depending on terminal/locale -- match BOTH, else a working pane is
  #    misread as STUCK and gets respawned mid-turn (dropping the live reply).
  if printf '%s' "$pane" | grep -qE 'esc to interrupt|\([0-9]+s (·|\.)'; then
    echo busy; return
  fi
  # 3. the LIVE idle footer -> idle (healthy prompt). PANEFOOTEROUTSIDE1114:
  #    read where the UI draws it (live_footer_line, the port of pane-state's
  #    liveFooterLine), in EVERY permission mode. The old whole-pane grep for
  #    'bypass permissions on' / '? for shortcuts' read a dialog as idle when a
  #    line above or inside it quoted those words, and read the real, empty
  #    footer of the plan, auto, accept edits and don't ask modes as stuck
  #    (measured on 2.1.325 captures).
  if [ -n "$(printf '%s\n' "$pane" | live_footer_line)" ]; then
    echo idle; return
  fi
  # 4. neither -> the idle footer is hidden by a modal overlay and no live turn
  echo stuck
}

# --- mode (MODELCONFIRM1005, #1694 review) --------------------------------------
# Automatic recovery is opt-in (the maintainers' rule): by default the guard only
# DETECTS and LOGS. STUCK_MODAL_MODE (env, else .env, else "log"):
#   off   -- the guard does nothing (and update.sh does not install it on macOS)
#   log   -- default: a confirmed stuck pane is logged once per episode
#   alert -- as log, plus one owner alert per episode; no keys, no respawn
#   act   -- recover: Escape, then respawn-pane (the pre-#1694 behaviour)
# Why not act by default: on the CLI's "Switch model?" dialog Escape means
# "No, go back" (it would silently cancel the owner's switch), and the respawn
# starts a fresh session without --continue.
resolve_mode() {
  local m="${STUCK_MODAL_MODE:-}"
  if [ -z "$m" ] && [ -f "$INSTALL_DIR/.env" ]; then
    m="$(grep -E '^STUCK_MODAL_MODE=' "$INSTALL_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"'"'"'\r ')"
  fi
  m="$(printf '%s' "$m" | tr '[:upper:]' '[:lower:]')"
  case "$m" in
    off|log|alert|act) printf '%s' "$m" ;;
    '') printf 'log' ;;
    *) printf 'log' ;;   # a typo must never switch recovery ON
  esac
}

# Pure: what a confirmed stuck pane (decide_action -> act) leads to in MODE.
# REPORTED = 1 when this episode was already reported. Prints one of:
#   recover | report | skip
mode_action() {
  local mode="$1" reported="$2"
  case "$mode" in
    act) echo recover ;;
    log|alert) if [ "$reported" = 1 ]; then echo skip; else echo report; fi ;;
    *) echo skip ;;
  esac
}

# --- pure decision (testable without tmux) -------------------------------------
# Args: STATE FIRSTSEEN_EPOCH NOW_EPOCH. Prints one of:
#   clear         -> pane healthy; drop any confirm window
#   hold          -> inconclusive (empty capture); preserve the confirm window
#   start-confirm -> first stuck observation; begin the confirm window
#   wait-confirm  -> stuck but not yet persisted long enough
#   act           -> stuck and persisted >= STUCK_SECONDS; recover now
decide_action() {
  local state="$1" firstseen="$2" now="$3"
  case "$state" in
    idle|busy) echo clear; return ;;
    empty)     echo hold;  return ;;
    stuck)
      case "$firstseen" in (''|0|*[!0-9]*) echo start-confirm; return ;; esac
      if [ $(( now - firstseen )) -ge "$STUCK_SECONDS" ]; then echo act; else echo wait-confirm; fi
      return ;;
    *) echo hold; return ;;
  esac
}

# --- pure model-id sanitizer (testable) ----------------------------------------
# Keep only the model-id charset: letters, digits, . _ : - and the bracketed
# context-window suffix (e.g. "[1m]"). This strips shell metacharacters (quotes,
# $, backtick, ;, spaces) so the value is safe to interpolate into the respawn
# shell-string, while a legit "claude-opus-4-8[1m]" survives intact.
# SECSZIVEK1007: a value as ONE single-quoted shell word, the bash twin of
# shSingleQuote (src/web/agent-process.ts): a quote in the value becomes '\'',
# so nothing in it can end the word. Used for every value inlined into a
# command string that a later shell (tmux respawn) parses again. The same
# definition lives in channels.sh, channel-watchdog.sh and stuck-modal-guard.sh
# (a test keeps the three byte-identical).
sh_single_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

sanitize_model() {
  printf '%s' "${1:-}" | tr -cd 'A-Za-z0-9._:[]-'
}

# --- direct Bot API alert (mirrors channel-watchdog.sh alert_owner) -------------
alert_owner() {
  local msg="$1" token chat
  # Token from config, never hardcoded. Owner chat id via resolve_owner_chat_id
  # (CHATID0): the old direct ALLOWED_CHAT_ID/TELEGRAM_CHAT_ID reads let the
  # installer's "0" placeholder through unnoticed, and skipped the
  # access.json fallback entirely.
  # `tr -d '\r '` strips a trailing CR (CRLF-edited .env) / stray spaces.
  token="$(grep -E '^TELEGRAM_BOT_TOKEN=' "$TG_ENV" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r ')"
  # The resolver's reason line stays on stderr (the guard's log), not
  # /dev/null: a skipped alert must say why (no DM entry, several DM entries,
  # no access.json). Not captured with 2>&1 -- any stderr noise on the success
  # path would then become part of the chat id.
  chat="$(resolve_alert_chat_id "$INSTALL_DIR/.env")" || chat=""
  if [ -z "$token" ] || [ -z "$chat" ]; then
    log "ALERT (no bot token or owner chat id configured): $msg"; return 1
  fi
  # Honest send (NOTIFYVAKSWEEP826): curl exit 0 alone is not delivery -- an
  # HTTP 200 with {"ok":false} logged "owner alerted" while nothing arrived.
  # Return reflects CONFIRMED delivery so the caller's backoff stamp can
  # depend on it.
  . "$(cd "$(dirname "$0")" && pwd)/lib/send-telegram.sh"
  local send_err
  if send_err="$(send_telegram_message "$token" "$chat" "$msg" 2>&1)"; then
    log "owner alerted via direct Bot API (delivery confirmed)"
    return 0
  fi
  log "ALERT sendMessage FAILED: ${send_err}"
  return 1
}

# --- live guard ----------------------------------------------------------------
run_guard() {
  local TMUX_BIN CLAUDE MAIN_AGENT_ID SESSION pane state firstseen now action

  # NB: use TMUX_BIN, not TMUX -- the latter is tmux's own env var (socket,pid,
  # session); assigning the binary path to it corrupts server-socket detection.
  local MODE; MODE="$(resolve_mode)"
  [ "$MODE" = off ] && return 0
  # NATIVECLAUDEFIRST1011 (#1896): the native launcher first for the claude the
  # respawn runs. An already installed Mac keeps its launchd plist (update.sh
  # does not rewrite a loaded job), whose PATH puts /opt/homebrew/bin first.
  TMUX_BIN="$(command -v tmux)"
  CLAUDE="$HOME/.local/bin/claude"; [ -x "$CLAUDE" ] || CLAUDE="$(command -v claude)"
  if [ -z "$TMUX_BIN" ]; then log "tmux not on PATH; cannot act"; return 0; fi

  # Ensure the state dir exists BEFORE any stamp/lock write. Without it, a cold
  # install / post-cleanup run fails `exec 9>` on the lock file; flock then reads
  # as "respawn in progress" and the guard defers recovery FOREVER -- exactly when
  # a modal is wedged (cross-model BLOCKER). Also covers the firstseen / backoff
  # stamp writes below.
  mkdir -p "$STORE" 2>/dev/null || true

  # Session name is config-driven, NO persona default baked in (review-mandated
  # contract, commit 0b7b671): CHANNELS_SESSION override wins; else
  # "<MAIN_AGENT_ID>-channels" from .env. If neither is set, skip -- we never
  # invent a persona-named target. (The sibling channel-watchdog.sh has a
  # pre-existing main-agent-id fallback; that is intentionally NOT mirrored here
  # and is out of scope for this guard.)
  SESSION="${CHANNELS_SESSION:-}"
  if [ -z "$SESSION" ]; then
    MAIN_AGENT_ID="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
    MAIN_AGENT_ID="${MAIN_AGENT_ID//[^a-zA-Z0-9_-]/}"
    [ -n "$MAIN_AGENT_ID" ] && SESSION="${MAIN_AGENT_ID}-channels"
  fi
  if [ -z "$SESSION" ]; then
    log "no channels session configured (set CHANNELS_SESSION or MAIN_AGENT_ID in .env) -- no-op"; return 0
  fi
  "$TMUX_BIN" has-session -t "=$SESSION:" 2>/dev/null || { log "session $SESSION absent -- no-op"; return 0; }

  pane="$("$TMUX_BIN" capture-pane -t "=$SESSION:" -p 2>/dev/null || true)"
  state="$(printf '%s' "$pane" | classify_pane)"
  now="$(date +%s)"
  firstseen=0; [ -f "$FIRSTSEEN_STAMP" ] && firstseen="$(cat "$FIRSTSEEN_STAMP" 2>/dev/null || echo 0)"
  case "$firstseen" in (''|*[!0-9]*) firstseen=0;; esac

  action="$(decide_action "$state" "$firstseen" "$now")"
  case "$action" in
    clear)
      if [ "$firstseen" != 0 ]; then log "session healthy ($state) -- clearing confirm window"; fi
      rm -f "$FIRSTSEEN_STAMP" "$RESPAWN_COUNT_FILE" "$BACKOFF_STAMP" "$REPORTED_STAMP" 2>/dev/null || true
      return 0 ;;
    hold)
      return 0 ;;
    start-confirm)
      log "STUCK candidate (no idle/busy markers) -- starting ${STUCK_SECONDS}s confirm window"
      echo "$now" > "$FIRSTSEEN_STAMP" 2>/dev/null || true
      return 0 ;;
    wait-confirm)
      log "stuck $(( now - firstseen ))s (< ${STUCK_SECONDS}s) -- still confirming"
      return 0 ;;
    act)
      local reported=0
      [ "$(cat "$REPORTED_STAMP" 2>/dev/null)" = "$firstseen" ] && reported=1
      case "$(mode_action "$MODE" "$reported")" in
        skip) return 0 ;;
        report)
          log "STUCK modal confirmed ($(( now - firstseen ))s) -- mode=$MODE: no Escape, no respawn (STUCK_MODAL_MODE=act enables recovery)"
          if [ "$MODE" = alert ]; then
            # Marked as reported only once the alert is DELIVERED, so a failed
            # send is retried on the next tick instead of being lost.
            alert_owner "⚠️ The ${SESSION} session has been stuck for $(( now - firstseen ))s: a dialog is open (no idle footer, no running turn), and inbound messages queue behind it. Automatic recovery is off (STUCK_MODAL_MODE=alert). Check it: tmux attach -t ${SESSION}" \
              && echo "$firstseen" > "$REPORTED_STAMP" 2>/dev/null || true
          else
            echo "$firstseen" > "$REPORTED_STAMP" 2>/dev/null || true
          fi
          return 0 ;;
      esac
      log "STUCK modal confirmed ($(( now - firstseen ))s) -> Escape (max ${MAX_ESCAPES}x)" ;;
  esac

  # --- recovery: Escape (bounded), like ensure_modal_closed --------------------
  local i p
  for i in $(seq 1 "$MAX_ESCAPES"); do
    p="$("$TMUX_BIN" capture-pane -t "=$SESSION:" -p 2>/dev/null || true)"
    case "$(printf '%s' "$p" | classify_pane)" in
      idle|busy) log "modal closed via Escape -- session healthy"; rm -f "$FIRSTSEEN_STAMP" 2>/dev/null || true; return 0 ;;
    esac
    "$TMUX_BIN" send-keys -t "=$SESSION:" Escape 2>/dev/null || true
    sleep 0.5
  done
  p="$("$TMUX_BIN" capture-pane -t "=$SESSION:" -p 2>/dev/null || true)"
  case "$(printf '%s' "$p" | classify_pane)" in
    idle|busy) log "modal closed via Escape -- session healthy"; rm -f "$FIRSTSEEN_STAMP" 2>/dev/null || true; return 0 ;;
  esac

  # --- still stuck: respawn-pane (cross-watchdog coordination via grace stamp) --
  # NON-BLOCKING lock serialising CONCURRENT runs of THIS guard (so two ticks
  # can't both respawn). The actual cross-watchdog coordinator is the shared
  # .channel-last-respawn grace stamp checked below -- channel-watchdog.sh keys
  # off that, not this lock. If `exec 9>` fails we must NOT fall through: bash's
  # `flock -n 9` would then operate on fd 0 (stdin) and SUCCEED, silently
  # bypassing the lock -- so treat an open failure as "defer".
  exec 9>"$STORE/.channel-respawn.lock" || { log "cannot open respawn lock file -- deferring"; return 0; }
  if command -v flock >/dev/null 2>&1; then
    flock -n 9 || { log "another respawn in progress (lock held) -- deferring"; return 0; }
  fi

  if [ -f "$RESPAWN_STAMP" ]; then
    local last; last="$(file_mtime "$RESPAWN_STAMP")"
    if [ $(( now - last )) -lt "$GRACE_SECONDS" ]; then
      log "Escape failed but a respawn happened $(( now - last ))s ago (< grace) -- deferring"
      return 0
    fi
  fi
  local count; count="$(cat "$RESPAWN_COUNT_FILE" 2>/dev/null || echo 0)"
  case "$count" in (*[!0-9]*|'') count=0;; esac
  if [ "$count" -ge "$MAX_CONSECUTIVE" ]; then
    log "ALERT: stuck modal after $count respawns -- backing off, manual check needed"
    local bstamp=0; [ -f "$BACKOFF_STAMP" ] && bstamp="$(file_mtime "$BACKOFF_STAMP")"
    if [ $(( now - bstamp )) -ge 3600 ]; then
      # Backoff stamp ONLY on confirmed delivery (NOTIFYVAKSWEEP826): this is
      # the "your messages may be lost, resend" alert -- burying its own
      # failure under an hour of backoff was the worst possible combination.
      if alert_owner "🔴 The ${SESSION} session is stuck behind an open dialog (no idle footer, no running turn) and ${count} auto-respawns did not clear it. Manual check needed: tmux attach -t ${SESSION}. Messages sent during the outage may be lost -- please resend."; then
        date +%s > "$BACKOFF_STAMP" 2>/dev/null || true
      else
        log "alert not delivered -- backoff stamp NOT written, will retry next tick"
      fi
    fi
    return 0
  fi

  local MAIN_MODEL="" MODEL_FLAG="" CLAUDE_Q
  # RESPAWNMODEL807: ask the ONE resolver (all three layers: .env override >
  # settings.json > shipped distribution default) instead of keeping a fourth
  # jq-only copy that missed two of them and went flag-less the day the shipped
  # settings.json stopped pinning a model (#924).
  MAIN_MODEL="$(bash "$INSTALL_DIR/scripts/channels.sh" --resolve-main-model 2>/dev/null | head -1)"
  # W1: sanitize the model id before interpolating it into the respawn shell
  # string (defense in depth -- settings.json is local config). Preserves the
  # "[1m]" context suffix while stripping shell metacharacters.
  MAIN_MODEL="$(sanitize_model "$MAIN_MODEL")"
  # W1/I: %q-quote the (already-sanitized) model id too, so MODEL_FLAG stays safe
  # even if the sanitizer charset ever widens. Same treatment as CLAUDE_Q.
  [ -n "$MAIN_MODEL" ] && MODEL_FLAG="--model $(printf '%q' "$MAIN_MODEL") "
  # W4: %q-quote the claude path so a path with spaces/specials can't break out
  # of the respawn command string.
  CLAUDE_Q="$(printf '%q' "$CLAUDE")"
  # W2: %q-quote the (config-overridable) plugin id, same treatment as the model.
  local PLUGIN_Q; PLUGIN_Q="$(printf '%q' "$RESPAWN_PLUGIN")"
  # INSTALLDIRTYTREE1103: the primary plugin is no longer enabled in the tracked
  # project settings.json -- channels.sh passes it in a launch-time --settings
  # file instead. A respawn without that flag would come back with the Slack /
  # WhatsApp / Teams primary disabled by the shipped project false (deaf main).
  # GROMZOMAINAGENT1106: the co-listen extras, derived EXACTLY as channels.sh and channel-watchdog.sh do. This
  # respawn used to pass the primary alone, so it half-muted every extra (Slack co-listen, the main agent's
  # Gromzo channel) until the next full restart. The gromzo id passes only with a usable agent.sock and a valid
  # mxd slug, and its MXD_AGENT/MXD_SCOPE go in as exports of this command (scripts/main-gromzo-launch.sh).
  local _extra _gz_main GROMZO_ENV="" EXTRA_Q="" _p
  _extra="$(grep -E '^CHANNEL_PLUGINS_EXTRA=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
  _gz_main="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
  local CHAN_ARG=""
  if [ "$RESPAWN_PLUGIN" = "plugin:gromzo-channel@gromzo-local" ]; then
    # GROMZONOPROVIDER1108: the Gromzo plugin is the PRIMARY; as in channels.sh it is never also an extra, and it
    # comes back only when the main agent can take it (main_gromzo_primary_ready); otherwise the respawn is a
    # gromzo-pending session (no Gromzo channel), and channels.sh's poll restarts it once it is ready.
    _extra="$(printf '%s\n' $_extra | grep -vxF 'gromzo-channel@gromzo-local' | tr '\n' ' ')"
    for _p in $_extra; do
      [ -n "$_p" ] && EXTRA_Q="$EXTRA_Q $(printf '%q' "plugin:$_p")"
    done
    if . "$INSTALL_DIR/scripts/main-gromzo-launch.sh" 2>/dev/null && main_gromzo_primary_ready "$_gz_main"; then
      GROMZO_ENV="$(main_gromzo_env "$_gz_main" gromzo-channel@gromzo-local)"
      CHAN_ARG="--channels $PLUGIN_Q${EXTRA_Q}"
    elif [ -n "$EXTRA_Q" ]; then
      CHAN_ARG="--channels${EXTRA_Q}"
    fi
    EXTRA_Q=""
    _extra_done=1
  elif . "$INSTALL_DIR/scripts/main-gromzo-launch.sh" 2>/dev/null; then
    # shellcheck disable=SC2086 # word-split on purpose: space-separated plugin ids
    _extra="$(main_gromzo_filter_ids "$_gz_main" $_extra)"
    # shellcheck disable=SC2086
    GROMZO_ENV="$(main_gromzo_env "$_gz_main" $_extra)"
  else
    # No helper (a half-updated tree): never pass the gromzo id without its exports.
    _extra="$(printf '%s\n' $_extra | grep -vxF 'gromzo-channel@gromzo-local' | tr '\n' ' ')"
  fi
  # CHANNELUNCONF1110: a token provider with no token comes back WITHOUT its primary, exactly as channels.sh launched
  # it (scripts/main-channel-configured.sh); the extras stay. Only for the provider's own default plugin: an explicit
  # STUCK_MODAL_PLUGIN override keeps the old launch.
  local _primary_id="${RESPAWN_PLUGIN#plugin:}"
  if [ "${_extra_done:-0}" != 1 ]; then
    for _p in $_extra; do
      [ -n "$_p" ] && EXTRA_Q="$EXTRA_Q $(printf '%q' "plugin:$_p")"
    done
    if [ "$RESPAWN_PLUGIN" = "$SMG_DEFAULT_PLUGIN" ] \
       && . "$INSTALL_DIR/scripts/main-channel-configured.sh" 2>/dev/null \
       && main_channel_unconfigured "$SMG_PROVIDER" "$INSTALL_DIR" "${HOME:-}"; then
      _primary_id=""
      CHAN_ARG=""
      [ -n "$EXTRA_Q" ] && CHAN_ARG="--channels${EXTRA_Q}"
    else
      CHAN_ARG="--channels $PLUGIN_Q${EXTRA_Q}"
    fi
  fi
  unset _extra_done
  local SETTINGS_FLAG=""
  if . "$INSTALL_DIR/scripts/main-extra-plugins-settings.sh" 2>/dev/null; then
    # shellcheck disable=SC2086
    SETTINGS_FLAG="$(main_extra_settings_flag "$INSTALL_DIR" "$_primary_id" $_extra)"
    SETTINGS_FLAG="${SETTINGS_FLAG}$(main_disallowed_tools_flag "$INSTALL_DIR")"
  fi

  # CFGDIR686: the main-agent isolated-config decision belongs on EVERY respawn
  # path, not just the watchdog's. PR #686 fixed the 401 outage by giving
  # channel-watchdog.sh a CFG_ENV -- this script was the other respawner and was
  # missed, so a respawn from here silently dropped the main agent back onto the
  # shared ~/.claude. That is the very outage shape the channels.sh guard exists
  # to shout about, and it would fire at the worst moment: the session is
  # already stuck, and the operator simply stops getting answers.
  # Mirrors channel-watchdog.sh:186-201 exactly, including reading the fleet
  # token via $(cat ...) at spawn time so the secret never lands in the
  # RESPAWN_CMD string handed to tmux (visible via ps/pane history otherwise).
  local CFG_ENV=""
  local CUSTOM_PROVIDER_ENV=""
  local _sm_eff="" _sm_conflict=""
  local NODE_BIN; NODE_BIN="$(command -v node || true)"
  if [ -n "$NODE_BIN" ] && [ -f "$INSTALL_DIR/dist/web/agent-process.js" ]; then
    # The helper keys the isolated dir by PROVIDER; here the configured value is
    # a full plugin id (plugin:<provider>@<owner>), so take the provider out of it
    # rather than hard-coding 'telegram' -- a renamed install would otherwise get
    # a config dir that belongs to a different channel.
    local _prov="${RESPAWN_PLUGIN#plugin:}"; _prov="${_prov%%@*}"
    local _cfg_raw _cfg_line _cfg_mode _cfg_rest _cfg_dir _cfg_token_secret _ma_mode _ma_dir _ma_line
    # The contract rides fd 3 (as in channels.sh and channel-watchdog.sh): a log line the dist module prints on
    # stdout must not become the mode line (MAINAUTH1107: this caller read stdout until now).
    _cfg_raw="$(MARVEEN_CONTRACT_FD=3 "$NODE_BIN" "$INSTALL_DIR/scripts/main-agent-isolated-config.mjs" "$_prov" 3>&1 2>>"$STORE/channels-failures.log" 1>&2 || true)"
    _cfg_line="$(printf '%s\n' "$_cfg_raw" | grep -m1 -E '^(explicit|rotated|isolated|token)	/' || true)"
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
    # MAINAUTH1107: the credential this respawn runs on, from the same module the boot and the dashboard use, right
    # before the respawn (see channel-watchdog.sh). No contract line = the files the last launch wrote stay.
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
      # CUSTPROVWATCHDOG1125: the main agent's custom provider, decided BEFORE the respawn-pane -k below kills the pane
      # (see channel-watchdog.sh): a provider that cannot be used leaves the running session as it is.
      . "$INSTALL_DIR/scripts/main-custom-provider-env.sh" 2>/dev/null || main_custom_provider_env() { :; }
      local _cp_dir=""; [ -n "$CFG_ENV" ] && _cp_dir="$_cfg_dir"
      local _cp_rc
      CUSTOM_PROVIDER_ENV="$(main_custom_provider_env "$INSTALL_DIR" "$NODE_BIN" "$_cp_dir" "$STORE/channels-failures.log")"
      _cp_rc=$?
      if [ "$_cp_rc" -ne 0 ]; then
        log "main-agent custom provider configured but broken (helper exit $_cp_rc, see channels-failures.log) -- NO respawn, the running session is left as it is"
        return 0
      fi
      if [ -n "$CUSTOM_PROVIDER_ENV" ]; then
        MODEL_FLAG=""
        log "main-agent custom-provider env injected"
      fi
    fi
  fi
  # SUBMARKER1217: the subscription marker gate (see channel-watchdog.sh): a respawn goes ahead only when main-auth
  # answered 'marked'; a stop, or no answer at all, leaves the running session as it is.
  if [ -e "$INSTALL_DIR/.env.sub-required" ] || [ -L "$INSTALL_DIR/.env.sub-required" ]; then
    if [ "$_sm_eff" != marked ]; then
      case "$_sm_conflict" in marker-?*) ;; *) _sm_conflict=marker-undecided ;; esac
      log "subscription marker: respawn refused ($_sm_conflict) -- NO respawn, the running session is left as it is"
      echo "$(date '+%Y-%m-%d %H:%M:%S') stuck-modal-guard.sh: subscription marker: respawn refused ($_sm_conflict), the running session is kept" >> "$STORE/channels-failures.log"
      return 0
    fi
  fi

  # FLEETVENV923: the fleet venv's bin/ first, exactly as channels.sh boots the
  # session -- a respawn must not hand it a different python3 (#1626 review).
  . "$INSTALL_DIR/scripts/fleet-venv-prefix.sh" 2>/dev/null || fleet_venv_prefix() { :; }
  local FLEET_VENV_PREFIX; FLEET_VENV_PREFIX="$(fleet_venv_prefix "$INSTALL_DIR" "$STORE/channels-failures.log")"
  # NATIVECLAUDEFIRST1011: the same order as the channels.sh boot PATH (#1896).
  # APIKEYSCOPE1107: the respawned main session sources the same 0600 pane-auth file channels.sh wrote for it
  # (TOKENARGV929: the token, and the key whenever .env has one; nothing in argv). Until now a respawn got its
  # credentials only from the tmux server global env, and the key no longer lives there on a subscription install.
  # BEFORE CFG_ENV, so an own-login mode (explicit/rotated) unsets both again and an isolated/token mode exports
  # its own token over it. A missing file is not an error (the chain goes on).
  local PANE_AUTH_SRC="{ [ ! -f $(sh_single_quote "$INSTALL_DIR/store/.channels-pane-auth") ] || . $(sh_single_quote "$INSTALL_DIR/store/.channels-pane-auth"); } && "
  # MAINAUTH1107: the post-file right AFTER CFG_ENV (see channel-watchdog.sh).
  local PANE_AUTH_POST="{ [ ! -f $(sh_single_quote "$INSTALL_DIR/store/.channels-pane-auth-post") ] || . $(sh_single_quote "$INSTALL_DIR/store/.channels-pane-auth-post"); } && "
  # GROMZONEEDSAUTH1109: the Gromzo needs-auth cleanup in the pane, after the kill and the exports, right before claude
  # (scripts/gromzo-needs-auth-pane.sh). No helper (a half-updated tree): no step, the respawn as before.
  . "$INSTALL_DIR/scripts/gromzo-needs-auth-pane.sh" 2>/dev/null || gromzo_needs_auth_pane_step() { :; }
  local GROMZO_NA_STEP; GROMZO_NA_STEP="$(gromzo_needs_auth_pane_step "$INSTALL_DIR" "$CHAN_ARG")"
  local RESPAWN_CMD="export PATH=\"${FLEET_VENV_PREFIX}\$HOME/.local/bin:/opt/homebrew/bin:\$HOME/.bun/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin\" && export CLAUDE_CODE_DISABLE_AGENT_VIEW=1 && { [ \"\$(id -u)\" != 0 ] || export IS_SANDBOX=1; } && ${PANE_AUTH_SRC}${CFG_ENV}${PANE_AUTH_POST}${CUSTOM_PROVIDER_ENV}${GROMZO_ENV}${GROMZO_NA_STEP}$CLAUDE_Q --dangerously-skip-permissions${SETTINGS_FLAG} ${MODEL_FLAG}${CHAN_ARG}"

  log "stuck modal not cleared by Escape -- respawn-pane $SESSION (respawn #$((count+1)))"
  # G: alert ONLY after the respawn-pane actually succeeds, so a failed respawn
  # never sends the owner a false "respawned" message.
  if [ -n "$CLAUDE" ] && "$TMUX_BIN" respawn-pane -k -t "=$SESSION:" "$RESPAWN_CMD" 2>/dev/null; then
    date +%s > "$RESPAWN_STAMP" 2>/dev/null || true
    echo $(( count + 1 )) > "$RESPAWN_COUNT_FILE" 2>/dev/null || true
    rm -f "$FIRSTSEEN_STAMP" 2>/dev/null || true
    log "respawn-pane issued"
    alert_owner "⚠️ The ${SESSION} session was stuck behind an open dialog -- auto-respawn #$((count+1)) issued. If you messaged during the outage and got no reply, please resend."
  else
    log "respawn-pane FAILED (or claude not on PATH) for $SESSION"
  fi
  return 0
}

case "${1:-}" in
  classify)       classify_pane ;;
  footer-line)    live_footer_line ;;
  decide)         decide_action "${2:-}" "${3:-0}" "${4:-0}" ;;
  sanitize-model) sanitize_model "${2:-}" ;;
  mtime)          file_mtime "${2:-}" ;;
  mode)           resolve_mode ;;
  mode-action)    mode_action "${2:-}" "${3:-0}" ;;
  # Test-only seam (scripts/__tests__/stuck-modal-guard.test.sh, CHATID0): exercise
  # alert_owner's real owner-chat resolution without driving the full pane flow.
  alert-owner-test) alert_owner "${2:-probe}" ;;
  *)              run_guard ;;
esac
exit 0
