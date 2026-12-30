#!/bin/bash
# Claude usage-limit monitor (token-free, systemd --user timer).
#
# WHY bash and not a Claude scheduled-task: a Claude agent invocation itself
# consumes the very quota we're guarding. This runs as a plain shell script,
# greps for limit signals, and alerts the owner via the Telegram Bot API.
# Zero Claude tokens. Without a Telegram bot token (a Discord/Slack install), and
# only while the dashboard's QUOTA_NOTICE setting is on, the alert goes to
# store/owner-alert-outbox/ and the dashboard delivers it through the install's
# own owner route (QUOTANOTICE1126, see outbox_enabled / queue_owner_alert below).
#
# Signals: rate-limit / usage-limit / 429 / "resets at" in the channels+dashboard
# logs AND in the live tmux panes of the WHOLE fleet (where Claude Code prints
# the limit banner). Dedupes via a state hash so the same event isn't re-alerted.
#
# Two things measured on 2026-08-18 shaped this:
#   - The plan quota is shared by every agent on the subscription, but the
#     banner is printed in whichever pane made the request that hit it. Watching
#     only the main channels pane means a sub-agent can hit the wall silently.
#   - The wordings closest to what the owner actually asks about ("5-hour limit
#     reached", "Approaching Opus weekly limit", "Session limit reached") did
#     NOT match the old pattern. A missed limit is silent; that is the failure
#     that matters here, so the pattern errs wide and the pane match is confined
#     to the bottom region instead.

set -u
INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
STORE="$INSTALL_DIR/store"
STATE="$STORE/.limit-monitor-state"
LOG="$STORE/limit-monitor.log"

log(){ echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"; }

# Install-specific values come from .env, never hardcoded: a renamed install
# (BOT_NAME/MAIN_AGENT_ID) has a differently named tmux session, and every
# install has its own owner chat. Resolved the same way as
# channel-keepalive-probe.sh so a rename moves both together.
env_val() { grep -E "^$1=" "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"'"'"' '; }

MAIN_AGENT_ID="$(env_val MAIN_AGENT_ID)"
MAIN_AGENT_ID="${MAIN_AGENT_ID:-marveen}"
MAIN_AGENT_ID="${MAIN_AGENT_ID//[^a-zA-Z0-9_-]/}"
SESSION="${MAIN_AGENT_ID}-channels"

BOT_NAME="$(env_val BOT_NAME)"
BOT_NAME="${BOT_NAME:-$MAIN_AGENT_ID}"

. "$(cd "$(dirname "$0")" && pwd)/lib/owner-chat.sh"
# CHATID0: resolve_owner_chat_id, not a raw ALLOWED_CHAT_ID read -- the old
# read let the installer's "0" placeholder through unnoticed, and never fell
# back to a paired channel's access.json.
# The Telegram bot token, if this install has a Telegram channel (#915:
# install-scoped state dir once migrated, legacy shared otherwise). Empty on a
# Discord/Slack install.
telegram_bot_token() {
  local chan_dir="${TELEGRAM_STATE_DIR:-}"
  if [ -z "$chan_dir" ]; then
    chan_dir="$INSTALL_DIR/.claude/channels/telegram"
    [ -f "$chan_dir/.env" ] || chan_dir="$HOME/.claude/channels/telegram"
  fi
  grep -oE '[0-9]+:[A-Za-z0-9_-]+' "$chan_dir/.env" 2>/dev/null | head -1
}

# QUOTANOTICE1126: the dashboard owner-alert outbox is opt-in. Its switch is the
# dashboard setting QUOTA_NOTICE (config-overrides.json over .env), which this
# script cannot resolve the same way, so the dashboard hands it over as a
# marker: store/owner-alert-outbox/.enabled exists only while QUOTA_NOTICE is on
# (src/web/quota-notice.ts syncOutboxMarker). Without the marker everything
# below behaves as it did before the outbox existed.
OUTBOX_DIR="$STORE/owner-alert-outbox"
outbox_enabled() { [ -f "$OUTBOX_DIR/.enabled" ]; }

if ! CHAT_ID="$(resolve_alert_chat_id "$INSTALL_DIR/.env" 2>>"$LOG")"; then
  if [ -n "$(telegram_bot_token)" ] || ! outbox_enabled; then
    # No owner chat configured: there is nobody to alert, and guessing one would
    # send a quota warning to a stranger. Stay silent rather than misdeliver.
    log "no ALLOWED_CHAT_ID in .env, monitor cannot alert -- exiting"
    exit 0
  fi
  # QUOTANOTICE1126: no Telegram bot at all (a Discord/Slack install, where
  # ALLOWED_CHAT_ID is a Telegram setting and stays empty) and the dashboard's
  # outbox is switched on. The alerts go to that outbox, which delivers them on
  # the install's own owner route, so no chat id is needed here.
  CHAT_ID=""
  log "no Telegram owner chat and no bot token -- alerts go to the dashboard outbox"
fi

# ---------------------------------------------------------------------------
# Owner alert, Bot API only. No Claude invocation anywhere in this path -- the
# whole point is that it still works when the quota is gone.
# ---------------------------------------------------------------------------
# Both alert paths go through this, and it returns the TRUE outcome: the shared
# contract (curl exit 0 AND "ok":true), never a bare curl exit. The old body
# ignored the response entirely and logged "ALERT sent" unconditionally -- an
# HTTP 200 carrying {"ok":false} (bad chat_id, blocked bot, mangled .env) was
# indistinguishable from a delivered alert. That is the failure mode this whole
# script exists to avoid: the one alert that matters is the one nobody gets.
# Callers MUST stamp their dedupe state only when this returns 0.
. "$INSTALL_DIR/scripts/lib/send-telegram.sh"

# The outbox file: plain text, at most 4000 bytes, mode 600, written to a temp name and renamed so the dashboard never
# reads a half-written file (it skips dot-files). The name carries the epoch (the dashboard drops a file older than
# 24 hours) and the tag, reduced to [A-Za-z0-9_-].
queue_owner_alert() {
  local msg="$1" tag="$2" dir="$OUTBOX_DIR" safe tmp
  safe="$(printf '%s' "$tag" | tr -c 'A-Za-z0-9_-' '_' | cut -c1-60)"
  mkdir -p "$dir" 2>>"$LOG" && chmod 700 "$dir" 2>>"$LOG" || return 1
  tmp="$dir/.tmp.$$"
  ( umask 077; printf '%s' "$msg" | head -c 4000 > "$tmp" ) 2>>"$LOG" || { rm -f "$tmp"; return 1; }
  mv -f "$tmp" "$dir/$(date +%s)-$$-${safe:-alert}.txt" 2>>"$LOG" || { rm -f "$tmp"; return 1; }
}

send_alert() {
  local msg="$1" tag="$2" token
  token="$(telegram_bot_token)"
  if [ -z "$token" ]; then
    # No Telegram bot token = a Discord/Slack/other install. Without the outbox marker the alert is logged and
    # dropped, as it always was here.
    if ! outbox_enabled; then
      log "ALERT wanted but no bot token found: $tag"
      return 1
    fi
    # QUOTANOTICE1126: with the marker (QUOTA_NOTICE on) it goes into the dashboard's owner-alert outbox instead
    # (src/web/quota-notice.ts delivers it through notifyOwner, the install's own owner route, and deletes it only
    # after a confirmed delivery). A queued alert counts as handled, so the caller stamps its dedupe state and the
    # dashboard's own quota notice for the default plan sees the stamp and stays quiet (docs/quota-notice.md).
    if queue_owner_alert "$msg" "$tag"; then
      log "ALERT wanted but no bot token found: $tag -- queued for the dashboard (store/owner-alert-outbox)"
      return 0
    fi
    log "ALERT wanted but no bot token found: $tag -- and the dashboard outbox could not be written"
    return 1
  fi
  if send_telegram_message "$token" "$CHAT_ID" "$msg" \
       --data-urlencode "disable_web_page_preview=true" 2>>"$LOG"; then
    log "ALERT sent to $CHAT_ID: $tag"
    return 0
  fi
  log "ALERT send FAILED (nothing was delivered): $tag"
  return 1
}

# ---------------------------------------------------------------------------
# (1) The measured path: the quota numbers Claude Code itself hands out.
# ---------------------------------------------------------------------------
# scripts/statusline-ratelimit.sh stores rate_limits.{five_hour,seven_day} on
# every status-line render (see that file for why). Percentages and reset
# timestamps beat guessing at banner wording, so this runs first and the text
# scan below stays only as a fallback for installs without the status line.
QUOTA_FILE="$STORE/.claude-rate-limits.json"
QUOTA_WARN_PCT="${QUOTA_WARN_PCT:-90}"
# Older than this and the numbers describe a window that may have reset since;
# alerting on them would cry wolf, so they are logged and skipped instead.
# QUOTAFELSOHATAR910: the default and the accepted RANGE both live in
# quota-check.py now, and this line no longer carries a second copy of the
# number. An unset value reaches the checker empty and it applies its own
# default; an out-of-range or non-numeric one is rejected THERE, out loud.

if [ -s "$QUOTA_FILE" ] && command -v python3 >/dev/null 2>&1; then
  QUOTA_CHECK="$INSTALL_DIR/scripts/lib/quota-check.py"
  if [ ! -f "$QUOTA_CHECK" ]; then
    # Fail-open on purpose (the text-scan fallback below still runs), but NEVER
    # silent: an empty quota reading and a healthy one are byte-identical from
    # the outside, and a wordless skip would read as "nothing to alert about".
    log "quota-check.py hianyzik ($QUOTA_CHECK), a mert quota-ut EZEN A KORON KIMARAD -- a text-fallback fut tovabb"
    QUOTA_OUT=""
  else
    # stderr is CAPTURED, not discarded. It used to go to /dev/null, which made
    # two very different things look identical from here: a healthy run with
    # nothing to report, and a checker that died on the first line (a
    # non-numeric QUOTA_MAX_AGE_SEC raised a traceback). Both left QUOTA_OUT
    # empty, and the `case` below has no empty branch -- so the measured quota
    # path could drop out of a round without a single word in the log.
    QUOTA_ERR="$STORE/.quota-check.stderr"
    QUOTA_OUT="$(QUOTA_FILE="$QUOTA_FILE" QUOTA_WARN_PCT="$QUOTA_WARN_PCT" QUOTA_MAX_AGE_SEC="${QUOTA_MAX_AGE_SEC:-}" python3 "$QUOTA_CHECK" 2>"$QUOTA_ERR")"
    if [ -s "$QUOTA_ERR" ]; then
      log "quota-check.py uzenete: $(tr '\n' ' ' < "$QUOTA_ERR")"
    fi
    rm -f "$QUOTA_ERR"
  fi
  case "$QUOTA_OUT" in
    STALE*)
      # A reading with no usable written_at is not "old", it is unstamped, and
      # the fix is in the writer, not in the clock -- so it gets its own words
      # instead of an age counted from 1970.
      if [ "$(printf '%s' "$QUOTA_OUT" | cut -f2)" = "nostamp" ]; then
        log "quota file has no usable written_at ($(printf '%s' "$QUOTA_OUT" | cut -f3)), skipping the measured path"
      else
        log "quota file stale ($(printf '%s' "$QUOTA_OUT" | cut -f2)s), skipping the measured path"
      fi
      ;;
    EXPIRED*)
      # Said out loud on purpose: an alert withheld must not look the same as a
      # quiet, healthy reading.
      log "window(s) already past their reset, not alerting: $(printf '%s' "$QUOTA_OUT" | cut -f2)"
      ;;
    HIT*)
      QKEY="$(printf '%s' "$QUOTA_OUT" | cut -f2)"
      QTEXT="$(printf '%s' "$QUOTA_OUT" | cut -f3)"
      QSTATE="$STORE/.limit-monitor-quota-state"
      if [ "$QKEY" = "$(cat "$QSTATE" 2>/dev/null)" ]; then
        log "quota signal unchanged, already alerted"
      else
        # The stamp is written AFTER a confirmed delivery, never before: a failed
        # alert buried by its own suppression stamp is lost forever, and the next
        # tick would report "quota signal unchanged, already alerted".
        if send_alert "‼️ CLAUDE KERET ($BOT_NAME monitor)

$QTEXT

Ezt Claude nelkul mertem, a status line altal kiadott szamokbol. Ha elfogy, az agensek nem tudnak valaszolni a keret nullazodasaig." "quota:$QKEY"; then
          printf '%s' "$QKEY" > "$QSTATE"
        else
          log "quota alert NOT delivered, stamp withheld -- the next tick retries: $QKEY"
        fi
      fi
      ;;
  esac
fi

# Only the bottom of a pane is inspected. The banner is printed there, while an
# ordinary conversation ABOUT limits (this monitor does get discussed in chat)
# scrolls up -- so quoted text cannot raise a false alarm.
PANE_TAIL=15

# Every fleet session, plus the main channels one explicitly so a rename is
# still followed even when tmux cannot be listed.
pane_text() {
  tmux capture-pane -t "=$SESSION:" -p 2>/dev/null | tail -n "$PANE_TAIL"
  tmux list-sessions -F '#{session_name}' 2>/dev/null | while read -r s; do
    [ "$s" = "$SESSION" ] && continue
    tmux capture-pane -t "=$s:" -p 2>/dev/null | tail -n "$PANE_TAIL"
  done
}

# Collect candidate text: recent log lines + the fleet's live tmux panes
# A pane that merely SHOWS a command ("$ ..." or "⎿  $ ..." echo lines, a grep -E pattern, this script's
# own name) is not a limit: measured 2026-12-02 17:05, an agent's grep for the pattern itself alerted the owner.
CANDIDATE="$(
  { tail -n 200 "$STORE/channels.log" "$STORE/channels.error.log" "$STORE/dashboard.log" 2>/dev/null;
    pane_text;
  } | grep -iE "usage limit reached|reached your (usage|plan|weekly) limit|your limit will reset|approaching your usage limit|approaching[^|]*(weekly|usage) limit|[0-9]+-hour limit reached|(weekly|session) limit reached|rate_limit_error|429 too many requests|quota exceeded|out of (usage|credits)|hit your [a-z0-9. -]+ limit" \
    | grep -viE "rate.?limit.?error class|no rate|within limit|limit-monitor|LIMIT-FIGYELMEZT|email/nap|req/nap|/nap free|kérés/hó|/hó\b|approaching\.\*limit|^[[:space:]]*(⎿[[:space:]]*)?[$] |grep -[a-zA-Z]*E |limit-monitor[.]sh"
)"

if [ -z "$CANDIDATE" ]; then
  # healthy: no signal. Touch a heartbeat so we know the monitor ran.
  echo "ok $(date +%s)" > "$STORE/.limit-monitor-heartbeat"
  exit 0
fi

# Dedupe: hash the signal; only alert if new. The stamp is written ONLY after
# a confirmed send (below): stamping up front buried every failed alert under
# its own dedupe -- the send failed, the hash said "already alerted", and the
# warning was lost forever, precisely during quota/network degradation
# (NOTIFYVAKSWEEP826, the worst row of the sweep).
#
# The hash comes from the shared existence-checked helper (MD5SUMHIANY826):
# the old bare `md5sum` pipeline yielded an EMPTY hash on macOS (no md5sum),
# empty == empty compared "unchanged", and every alert was silently swallowed
# on the flagship host. If NO hashing tool exists at all, this path fails
# OPEN: a duplicate alert on every tick is recoverable, a swallowed limit
# warning is not.
. "$INSTALL_DIR/scripts/lib/content-hash.sh"
HASH="$(printf '%s' "$CANDIDATE" | dedupe_check "$STATE")"
case $? in
  0) : ;; # new signal -> alert below
  1)
    log "signal unchanged, already alerted ($HASH)"
    exit 0
    ;;
  *)
    HASH=""
    log "content_hash UNAVAILABLE -- dedupe disabled for this tick, alerting anyway (fail-open)"
    ;;
esac

# (2) Fallback path: text signals in the logs and the live panes.
SNIP="$(printf '%s' "$CANDIDATE" | head -3)"
MSG="⚠️ LIMIT-FIGYELMEZTETÉS ($BOT_NAME monitor)
A logokban/sessionben limit-jel jelent meg:

$SNIP

Lehet hogy közeledünk vagy elértük a Claude előfizetés keretét. Ha kell, ritkítom a heartbeatet vagy szünetet tartok. Nézd meg a sessiont ha tudod."
# Both alert paths now share ONE contract via send_alert(): honest send, and the
# dedupe stamp written ONLY after a confirmed delivery, so a failed alert retries
# on the next timer tick instead of vanishing behind its own suppression stamp.
if send_alert "$MSG" "${HASH:-nohash}"; then
  # No stamp on an empty hash (fail-open tick): an empty state file is the exact
  # shape the MD5SUMHIANY826 bug hid behind.
  [ -n "$HASH" ] && echo "$HASH" > "$STATE"
else
  log "ALERT send FAILED (will retry next tick, stamp NOT written): ${HASH:-nohash}"
fi
