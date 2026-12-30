#!/bin/bash
# Marveen - Ertesites kuldes Telegram-ra
# Hasznalat: ./scripts/notify.sh "Uzenet szovege"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$PROJECT_DIR/.env"

if [ ! -f "$ENV_FILE" ]; then
  echo "Hiba: .env fajl nem talalhato: $ENV_FILE"
  exit 1
fi

TOKEN=$(grep '^TELEGRAM_BOT_TOKEN=' "$ENV_FILE" | cut -d= -f2-)
MAIN_AGENT_ID=$(grep '^MAIN_AGENT_ID=' "$ENV_FILE" | head -1 | cut -d= -f2-)
MAIN_AGENT_ID="${MAIN_AGENT_ID:-marveen}"

# A missing Telegram token or owner chat is NOT fatal here any more: on a
# Slack-only install (no TELEGRAM_BOT_TOKEN) the Slack branch below is the
# only channel, and an early exit would drop every notification before it
# was ever tried. The Telegram prerequisites are checked where Telegram is
# actually used, after the Slack attempt.
# CHATID0: resolve_owner_chat_id, not a raw ALLOWED_CHAT_ID read -- "0" is the
# installer placeholder, not a chat, and neither empty nor falsy. Without this
# the FALLBACK channel fails exactly where it is needed most -- it fires when
# the plugin is down, and on a placeholder install it would post to chat_id=0.
# The access.json fallback still applies here: a paired channel survives even
# while the plugin process itself is down, because it reads the same file the
# plugin wrote, not the plugin's live state. It is the MAIN install's file
# even when a sub-agent runs this script with its own TELEGRAM_STATE_DIR
# (the lib ignores that variable), and only a single paired DM entry counts.
. "$SCRIPT_DIR/lib/owner-chat.sh"
# BOTTOKEN1124: the bot token comes from THIS install's channel state dir
# (<install>/.claude/channels/telegram/.env), exactly like channel-outage-alarm.sh
# -- the file the running plugin itself reads, so it is the token that works.
# Measured 2026-11-24: the install .env held the installer placeholder
# ("your_..._here"), every send got "404 Not Found" and the fallback channel was
# silent. The install .env counts ONLY as a fallback, and only when its value is
# token-shaped (<digits>:<secret>); a placeholder is never sent. The token value
# is never printed. No token anywhere = the Slack-only path below, unchanged.
# Deliberately NOT the legacy shared ~/.claude/channels/telegram (another
# install's bot on the same user), and only when the install's channel provider
# is Telegram (a Slack install's leftover Telegram dir is not revived).
_tg_token_shaped() { printf '%s' "$1" | grep -Eq '^[0-9]+:[A-Za-z0-9_-]+$'; }
_tg_provider="$(grep -E '^CHANNEL_PROVIDER=' "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- | tr -d "\"' \r")"
_tg_chan_env="$PROJECT_DIR/.claude/channels/telegram/.env"
_tg_chan_tok=""
if { [ -z "$_tg_provider" ] || [ "$_tg_provider" = "telegram" ]; } && [ -f "$_tg_chan_env" ]; then
  _tg_chan_tok="$(grep -E '^[[:space:]]*TELEGRAM_BOT_TOKEN=' "$_tg_chan_env" | tail -1 | cut -d= -f2- | tr -d "\"' \r")"
fi
TOKEN="$(printf '%s' "$TOKEN" | head -1 | tr -d "\"' \r")"
if _tg_token_shaped "$_tg_chan_tok"; then
  TOKEN="$_tg_chan_tok"
elif ! _tg_token_shaped "$TOKEN"; then
  [ -n "$TOKEN" ] && echo "Figyelem: a .env TELEGRAM_BOT_TOKEN nem token alaku (a telepito helyorzoje?), es a csatorna-mappaban sincs token: Telegram nem megy." >&2
  TOKEN=""
fi
unset _tg_chan_env _tg_chan_tok _tg_provider
# The resolver's reason line goes to stderr as is (not captured: any stderr
# noise on the success path would otherwise become part of the chat id).
CHAT_OK=1
if [ -n "$TOKEN" ]; then
  CHAT_ID="$(resolve_alert_chat_id "$ENV_FILE")" || CHAT_OK=0
else
  CHAT_ID=""
fi

HTML_MODE=0
if [ "$1" = "--html" ]; then
  HTML_MODE=1
  shift
fi
MESSAGE="$1"
if [ -z "$MESSAGE" ]; then
  echo "Hasznalat: $0 [--html] \"uzenet\""
  exit 1
fi

# Sender attribution: notify.sh always uses the main bot token, so without this
# every notification reads as the main bot. Detect the calling agent from the
# tmux session name and prefix the message when it is NOT the main agent, so the
# reader can see who it came from. Distribution-safe: the main agent id is read
# from .env (default marveen), no hardcoded names.
SENDER=""
# Only ask tmux who we are when we are actually INSIDE a tmux pane. Detached
# callers -- cron, systemd, a plain ssh shell -- have no session, but
# `tmux display-message -p '#S'` still answers happily with whatever session the
# server most recently touched. That mislabels a cron- or systemd-fired system
# alert as coming from an arbitrary agent, which is worse than no attribution: it
# points the reader at an uninvolved agent while a system alert is in flight.
# No pane -> no claim about the sender; the message goes out as the main agent.
SESS=""
if [ -n "${TMUX:-}" ]; then
  SESS=$(tmux display-message -p '#S' 2>/dev/null)
fi
case "$SESS" in
  agent-*)
    SENDER="${SESS#agent-}"
    ;;
  "${MAIN_AGENT_ID}-channels"|"${MAIN_AGENT_ID}-worker")
    SENDER="$MAIN_AGENT_ID"
    ;;
  *)
    SENDER=""
    ;;
esac

# SLACKATALLAS1006: Slack first, when NOTIFY_SLACK_TARGET is set (the Settings
# page; a .env line no longer counts, ENVRELAXGATE1104: the helper reads it
# through the settings store). The sender's own Slack bot posts; the helper falls back to the main
# bot with the sender's name. Telegram still goes out unless NOTIFY_TELEGRAM=0
# AND the Slack send succeeded -- a Slack failure never loses the message.
# No target configured -> exit 2 from the helper, Telegram exactly as before.
SEND_TELEGRAM=1
SLACK_RC=2
SLACK_OUT=""
# NOTIFY_TELEGRAM_FALLBACK, read HERE too (Dani's #1854 review): the helper's
# verdict carries it, but when the helper does not run (no node, no dist) or
# dies without a JSON verdict, there is no verdict to obey -- and the default
# would reach Telegram. Same layering as getEffectiveSettingValue:
# store/config-overrides.json (what the dashboard writes) over .env.
setting_value() {
  _key="$1"; _v=""
  _ov="$PROJECT_DIR/store/config-overrides.json"
  if [ -f "$_ov" ]; then
    _v="$(grep -oE "\"$_key\"[[:space:]]*:[[:space:]]*\"?[^\",}]*" "$_ov" | head -1 | sed -E 's/^[^:]*:[[:space:]]*"?//')"
  fi
  if [ -z "$_v" ]; then
    # Parity with src/env-parse.ts: the LAST occurrence wins, CR and surrounding
    # whitespace are dropped, one pair of surrounding quotes is removed.
    _v="$(grep -E "^[[:space:]]*$_key=" "$ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '\r' \
      | sed -E -e 's/^[[:space:]]+//' -e 's/[[:space:]]+$//' -e 's/^"(.*)"$/\1/' -e "s/^'(.*)'\$/\1/")"
  fi
  printf '%s' "$_v"
}
TELEGRAM_FALLBACK_OFF=0
[ "$(setting_value NOTIFY_TELEGRAM_FALLBACK)" = "0" ] && TELEGRAM_FALLBACK_OFF=1

# SLACKNOTIFYGROMZO1218: NOTIFY_GROMZO (off by default). "on" = the main agent's Gromzo channel first; "fallback" =
# only where every other route failed. The line is KEPT for the main agent (store/, the format of
# dist/gromzo-pending-line.js) and the dashboard sweep hands it over, as data with its origin, once the Gromzo channel
# is seen alive: handed over, not delivered, so the success line never says "elkuldve". Only when the main agent has a
# Gromzo channel (main_gromzo_primary_ready, the twin of the dashboard's check). SLACKNOTIFYON1228: with "on" a channel
# that is down (or whose gateway is away) keeps the line too: the owner no longer reads the old chain, which runs only
# when the line could not be kept.
# Exit 0 from gromzo_keep = kept and reported; 1 = not kept, the caller goes on.
# The switch is overrides-only (any change re-routes owner notifications): a .env line that loosens it never counts,
# so it is read through the settings store, like slack-notify.mjs reads the Slack targets, never with setting_value
# (that one falls back to .env). No node or no dist: off.
GROMZO_MODE=""
if command -v node >/dev/null 2>&1 && [ -f "$PROJECT_DIR/dist/settings-store.js" ]; then
  GROMZO_MODE="$(node -e '
    import(process.argv[1]).then((m) => {
      try { process.stdout.write(String(m.getEffectiveSettingValue("NOTIFY_GROMZO") ?? "").trim()) } catch {}
    }).catch(() => {})
  ' "$PROJECT_DIR/dist/settings-store.js" 2>/dev/null)"
fi
GROMZO_TEXT="$MESSAGE"
gromzo_keep() {
  _gnote="$1"; _gfirst="$2"
  command -v node >/dev/null 2>&1 && [ -f "$PROJECT_DIR/dist/gromzo-pending-line.js" ] || return 1
  . "$SCRIPT_DIR/main-gromzo-launch.sh"
  main_gromzo_primary_ready "$MAIN_AGENT_ID" || { [ -n "$_gfirst" ] && main_gromzo_gateway_down "$MAIN_AGENT_ID"; } || return 1
  _gdown=""
  if [ -n "$_gfirst" ]; then node "$SCRIPT_DIR/gromzo-pending-append.mjs" --check-live >/dev/null 2>&1 || _gdown=1; fi
  # The text as given: the sender is the line's origin, and the test marker goes in front once (MESSAGE may have both).
  _gtext="$GROMZO_TEXT"
  [ -n "$_gnote" ] && _gtext="($_gnote) $_gtext"
  _gtest=""
  if [ -n "${VITEST:-}" ] || [ "${NODE_ENV:-}" = "test" ]; then _gtest="[TESZT] "; fi
  _gagent=""
  [ -n "$SENDER" ] && [ "$SENDER" != "$MAIN_AGENT_ID" ] && _gagent="$SENDER"
  # NOTIFYGROMZOFOLLOW1218 (Samu 103864): from an agent's pane the line goes to the main agent as that agent's own
  # inter-agent message (agent-msg.sh), not into the scripts' file: the router frames it under the sender's name,
  # nothing is joined into a shared "(i/n)" message, and the pair budget counts it. Not accepted (failed, held, the
  # homoglyph gate) = not kept with "fallback": the caller goes on. With "on" it goes to the file, like notify.ts: a held
  # message is never delivered. The main agent's own call keeps the file route, and so does every "on" line while the
  # channel is down: a message would reach a main agent that cannot send it.
  if [ -z "$_gdown" ] && [ -n "$_gagent" ]; then
    if [ "$(setting_value AGENT_TEXT_LANG)" = "en" ]; then
      _gmsg="[notify.sh] A notification for the owner. Send it to them over Gromzo (the owner DM), and do not answer it here: $_gtest$_gtext"
    else
      _gmsg="[notify.sh] Értesítés a tulajdonosnak. Küldd el neki a Gromzón (a tulajdonosi DM-be), és ne válaszolj rá itt: $_gtest$_gtext"
    fi
    _gout="$(printf '%s' "$_gmsg" | bash "$SCRIPT_DIR/agent-msg.sh" "$SENDER" "$MAIN_AGENT_ID" - 2>/dev/null)"
    _grc=$?
    if [ "$_grc" -eq 0 ]; then
      echo "Ertesites atadva (Gromzo, a fo ugynoknek $SENDER uzenetekent; $_gout)."
      return 0
    fi
    if [ -z "$_gfirst" ]; then
      echo "Figyelem: a Gromzo-ut sem vette at (uzenet a fo ugynoknek, rc=$_grc): $_gout" >&2
      return 1
    fi
    echo "Figyelem: a fo ugynok nem vette at az uzenetet (rc=$_grc), a sor a varakozok koze kerul: $_gout" >&2
  fi
  # The file route says no sender, so an agent's line names it in the text.
  _gtext="$_gtest${_gagent:+$_gagent: }$_gtext"
  _gout="$(node "$SCRIPT_DIR/gromzo-pending-append.mjs" --origin "notify.sh (${SENDER:-szkript})" -- "$_gtext" 2>/dev/null)"
  _grc=$?
  if [ "$_grc" -ne 0 ]; then
    echo "Figyelem: a Gromzo-ut sem vette at: $_gout" >&2
    return 1
  fi
  case "$_gdown$_gout" in
    1*) echo "Ertesites atadva (Gromzo, a fo ugynokon at); a Gromzo-csatorna most nem el, a sor addig var, es akkor megy ki, amikor el." ;;
    *'"dashboard":"up"'*) echo "Ertesites atadva (Gromzo, a fo ugynokon at; a kovetkezo sweepben megy ki)." ;;
    *) echo "Ertesites atadva (Gromzo, a fo ugynokon at); a dashboard most nem fut, a sor addig var, es a kovetkezo sweepben megy ki, amikor fut." ;;
  esac
  return 0
}
# "fallback": called right before a run would fail; exits 0 when the Gromzo route kept the message.
gromzo_fallback() {
  [ "$GROMZO_MODE" = "fallback" ] || return 1
  if gromzo_keep "$1"; then
    echo "Figyelem: $1 Az ertesites a Gromzo-uton ment tovabb." >&2
    exit 0
  fi
  return 1
}
if [ "$GROMZO_MODE" = "on" ] && gromzo_keep "" first; then
  exit 0
fi

if command -v node >/dev/null 2>&1 && [ -f "$PROJECT_DIR/dist/slack-notify.js" ]; then
  SLACK_OUT="$(node "$SCRIPT_DIR/slack-notify.mjs" --kind owner ${SENDER:+--as "$SENDER"} -- "$MESSAGE" 2>/dev/null)"
  SLACK_RC=$?
  # "skip" with rc 0: Slack delivered and Telegram is not wanted beside it.
  # "skip" with rc != 0: NOTIFY_TELEGRAM_FALLBACK=0, Telegram is never the
  # fallback, so the run fails below instead of reaching the channel the owner left.
  case "$SLACK_OUT" in *'"telegram":"skip"'*) SEND_TELEGRAM=0 ;; esac
  [ "$SLACK_RC" -eq 1 ] && [ "$SEND_TELEGRAM" -eq 1 ] && [ "$TELEGRAM_FALLBACK_OFF" -eq 0 ] && echo "Figyelem: a Slack-ertesites nem ment ki, Telegram tartalek: $SLACK_OUT" >&2
fi
# No verdict at all (the helper did not run, or died without JSON) while the
# Telegram fallback is off: that is a Slack miss, never a Telegram send.
case "$SLACK_OUT" in
  *'"telegram":'*) ;;
  *) if [ "$TELEGRAM_FALLBACK_OFF" -eq 1 ]; then
       SEND_TELEGRAM=0
       [ "$SLACK_RC" -eq 0 ] && SLACK_RC=3
       [ -n "$SLACK_OUT" ] || SLACK_OUT="(a Slack-segedfolyamat nem futott, vagy nem adott valaszt)"
     fi ;;
esac

if [ -n "$SENDER" ] && [ "$SENDER" != "$MAIN_AGENT_ID" ]; then
  # Capitalize the first letter (bash 3.2 portable -- no ${var^}).
  _first=$(printf '%s' "${SENDER%"${SENDER#?}"}" | tr '[:lower:]' '[:upper:]')
  SENDER_CAP="${_first}${SENDER#?}"
  MESSAGE="🤖 ${SENDER_CAP}:
${MESSAGE}"
fi

# Test-run marker: a test runner (vitest exports VITEST to every child
# process; NODE_ENV=test for other runners) that reaches this script sends a
# REAL message with the production token read from .env -- so it must be
# labelled, not suppressed (the owner wants proof the alert path works).
# Mirrors src/test-run-marker.ts.
if [ -n "${VITEST:-}" ] || [ "${NODE_ENV:-}" = "test" ]; then
  MESSAGE="[TESZT] ${MESSAGE}"
fi

# Delivery must be HONEST (NOTIFYVAK826): this script is the fleet's FALLBACK
# channel, used exactly when the primary Telegram plugin is already down. The
# success contract (curl exit 0 AND Bot API "ok":true, loud stderr otherwise,
# token redacted) lives in the shared library so every sender speaks the same
# truth (NOTIFYVAKSWEEP826) -- this script consumes it, it no longer inlines it.
. "$SCRIPT_DIR/lib/send-telegram.sh"

if [ "$SEND_TELEGRAM" -eq 0 ]; then
  if [ "$SLACK_RC" -ne 0 ]; then
    gromzo_fallback "A Slack-értesítés nem ment ki, a Telegram-tartalék ki van kapcsolva."
    echo "Hiba: a Slack-ertesites nem ment ki, es a Telegram-tartalek ki van kapcsolva (NOTIFY_TELEGRAM_FALLBACK=0). Szolj a fo agensnek inter-agent uzenetben. Reszletek: $SLACK_OUT" >&2
    exit 1
  fi
  echo "Ertesites elkuldve (Slack)."
elif [ -z "$TOKEN" ] || [ "$CHAT_OK" -eq 0 ]; then
  # Telegram is not usable on this install. Success only if Slack delivered.
  if [ "$SLACK_RC" -eq 0 ]; then
    echo "Ertesites elkuldve (Slack; Telegram nincs beallitva)."
  elif [ -z "$TOKEN" ]; then
    gromzo_fallback "Sem a Slack, sem a Telegram nem vitte ki (Telegram nincs beállítva)."
    echo "Hiba: TELEGRAM_BOT_TOKEN nincs beallitva, es Slack-ertesites sem ment ki"
    exit 1
  else
    gromzo_fallback "Sem a Slack, sem a Telegram nem vitte ki (Telegram nincs beállítva)."
    echo "Hiba: ALLOWED_CHAT_ID nincs beallitva (az ok a fenti sorban), es Slack-ertesites sem ment ki"
    exit 1
  fi
elif
  _TG_MSG="$MESSAGE"
  if [ "$HTML_MODE" -eq 0 ]; then
    _TG_MSG="$(printf '%s' "$MESSAGE" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g')"
  fi
  send_telegram_message "$TOKEN" "$CHAT_ID" "$_TG_MSG" --data-urlencode "parse_mode=HTML"; then
  echo "Ertesites elkuldve."
else
  # Slack delivered and only the Telegram copy beside it failed: the owner has it, no Gromzo copy (as before: rc 1).
  [ "$SLACK_RC" -ne 0 ] && gromzo_fallback "Sem a Slack, sem a Telegram nem vitte ki."
  echo "Hiba: ertesites kuldese sikertelen (reszletek fent)." >&2
  exit 1
fi
