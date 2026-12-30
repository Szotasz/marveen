#!/bin/bash
# owner-chat.sh -- shell port of src/owner-chat.ts resolveAlertOwnerChat (CHATID0).
#
# The installer default ALLOWED_CHAT_ID=0 is not empty and not falsy, so every
# shell consumer that tested for emptiness sent straight to chat 0 and earned
# a silent Bot API 400. This is the ONE place shell scripts decide "owner chat
# or nothing" -- source it, do not execute it:
#
#   resolve_owner_chat_id ENV_FILE [PROVIDER]
#
#   stdout: the chat id, or nothing when this install has no owner chat.
#   stderr: one reason line when stdout is empty.
#   Order (mirrors resolveAlertOwnerChat): the provider's configured .env key
#   first, then the MAIN install's <state dir>/access.json -- and only when its
#   DM allowlist (allowFrom) holds exactly one usable entry. More than one
#   entry would be a guess (on a multi-person fleet, a stranger's chat), and a
#   group/channel is never the owner: groups/channels keys and "-"-prefixed
#   ids are not used. Every sender of this lib is an alert, so the digest's
#   looser first-entry rule (resolveOwnerChatId) deliberately does not apply.
#
# Bash 3.2 compatible (macOS system bash). JSON is read with `node -e`
# (spec "Nem spec-eredetű" 1.) -- no jq dependency assumed.

# NODEPATH1204: launchd and cron start jobs with PATH=/usr/bin:/bin:/usr/sbin:/sbin, where node (Homebrew:
# /opt/homebrew/bin, Intel: /usr/local/bin) is missing. Every `node -e` below then fails with "command not found",
# the owner chat resolves to nothing, and notify.sh exits without sending (measured 2026-12-04: two alerts of a
# launchd job lost, "owner-chat.sh: line 211: node: command not found"). When node is not on PATH, the usual install
# directories are appended (appended, so an explicit PATH order is never overridden). No effect when node is found.
# OWNER_CHAT_NODE_DIRS (space separated) overrides the candidate list; the test uses it to stay hermetic.
if ! command -v node >/dev/null 2>&1; then
  for _oc_d in ${OWNER_CHAT_NODE_DIRS:-/opt/homebrew/bin /usr/local/bin}; do
    if [ -x "$_oc_d/node" ]; then PATH="$PATH:$_oc_d"; export PATH; break; fi
  done
  unset _oc_d
fi

# _owner_chat_normalize VALUE -- "" (unset) or the trimmed id. "0" is the
# installer placeholder (src/owner-chat.ts normalizeChatId): neither empty
# nor falsy, so it must be refused explicitly, not just tested for emptiness.
_owner_chat_normalize() {
  local v="$1"
  v="$(printf '%s' "$v" | tr -d '\r')"
  # trim leading/trailing whitespace and surrounding quotes
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]}"}"
  v="${v%\"}"; v="${v#\"}"
  v="${v%\'}"; v="${v#\'}"
  if [ -z "$v" ] || [ "$v" = "0" ]; then
    return 1
  fi
  # BOTTOKEN1124: the installer's .env.example placeholders ("your_telegram_chat_id") are not a chat either.
  case "$v" in [Yy][Oo][Uu][Rr]_*) return 1 ;; esac
  printf '%s' "$v"
}

# _owner_chat_env_key PROVIDER -- the .env key that carries this provider's
# configured owner chat (channel-provider.ts getChannelChatId).
_owner_chat_env_key() {
  case "$1" in
    slack) echo "SLACK_CHANNEL_ID" ;;
    discord) echo "DISCORD_CHANNEL_ID" ;;
    googlechat) echo "GOOGLECHAT_SPACE_ID" ;;
    teams) echo "TEAMS_ALLOWED_CONVERSATION_ID" ;;
    *) echo "ALLOWED_CHAT_ID" ;;
  esac
}

# _owner_chat_state_dir ENV_FILE PROVIDER -- the MAIN install's channel state
# dir: install-scoped <install>/.claude/channels/<provider>, else legacy
# ~/.claude/channels/<provider> while the install-scoped one has no .env yet
# (channel-provider.ts #915).
#
# The inherited <PROVIDER>_STATE_DIR is deliberately NOT honoured, unlike
# channelStateDir on the TS side. A sub-agent with its own channel carries ITS
# state dir in that variable, and notify.sh is the progress-report path agents
# are told to use: honouring it sent the main bot's message to the sub-agent's
# paired person. The dashboard never has the variable, so the TS side is
# unaffected; here the caller's environment is not the main install's.
_owner_chat_state_dir() {
  local env_file="$1" provider="$2" install_dir subdir
  install_dir="$(cd "$(dirname "$env_file")" && pwd)"
  case "$provider" in
    slack) subdir="slack" ;;
    discord) subdir="discord" ;;
    googlechat) subdir="googlechat" ;;
    teams) subdir="teams" ;;
    *) subdir="telegram" ;;
  esac
  local installed="$install_dir/.claude/channels/$subdir"
  if [ -f "$installed/.env" ]; then
    printf '%s' "$installed"
    return 0
  fi
  local legacy="$HOME/.claude/channels/$subdir"
  if [ -f "$legacy/.env" ]; then
    printf '%s' "$legacy"
    return 0
  fi
  printf '%s' "$installed"
}

# _owner_chat_from_access ACCESS_JSON_PATH -- the single usable DM entry of
# allowFrom (soleDmOwner in owner-chat.ts). stdout: the id; exit 1 with a
# reason on stderr when the file is missing/unreadable/malformed, has no DM
# entry, or has more than one.
_owner_chat_from_access() {
  local path="$1"
  if [ ! -f "$path" ]; then
    echo "no owner chat: .env placeholder/empty and no readable access.json" >&2
    return 1
  fi
  node -e '
    const fs = require("fs")
    let raw
    try { raw = JSON.parse(fs.readFileSync(process.argv[1], "utf-8")) } catch {
      process.stderr.write("no owner chat: .env placeholder/empty and no readable access.json\n"); process.exit(1)
    }
    function norm(v) {
      const s = String(v).trim().replace(/^["\x27]|["\x27]$/g, "")
      if (!s || s === "0") return null
      if (/^your_/i.test(s)) return null  // BOTTOKEN1124: same rule as _owner_chat_normalize / normalizeChatId
      return s
    }
    const ids = new Set()
    if (raw && Array.isArray(raw.allowFrom)) {
      for (const entry of raw.allowFrom) {
        if (typeof entry !== "string" && typeof entry !== "number") continue
        const id = norm(entry)
        if (id && !id.startsWith("-")) ids.add(id)
      }
    }
    if (ids.size === 1) { process.stdout.write([...ids][0]); process.exit(0) }
    if (ids.size === 0) {
      process.stderr.write("no owner chat: .env placeholder/empty and access.json has no DM entry (groups/channels are never used)\n")
    } else {
      process.stderr.write("no owner chat: .env placeholder/empty and access.json has " + ids.size + " DM entries, refusing to guess\n")
    }
    process.exit(1)
  ' "$path"
}

# _owner_chat_from_teams_allowlist ALLOWLIST_JSON_PATH -- TEAMSAPPROVECARD1118:
# the Teams plugin writes no access.json; its paired users are in
# allowlist.json, {"version":1,"entries":[{"aad_object_id":...}]}. stdout: the
# one paired user (lowercased); exit 1 with a reason on stderr otherwise.
# Port of owner-chat.ts soleTeamsOwner/teamsAllowlistIds.
_owner_chat_from_teams_allowlist() {
  local path="$1"
  if [ ! -f "$path" ]; then
    echo "no owner chat: .env placeholder/empty and no readable Teams allowlist.json" >&2
    return 1
  fi
  node -e '
    const fs = require("fs")
    let raw
    try { raw = JSON.parse(fs.readFileSync(process.argv[1], "utf-8")) } catch {
      process.stderr.write("no owner chat: .env placeholder/empty and no readable Teams allowlist.json\n"); process.exit(1)
    }
    const ids = []
    if (raw && typeof raw === "object" && raw.version === 1 && Array.isArray(raw.entries)) {
      for (const e of raw.entries) {
        const id = e && typeof e === "object" ? e.aad_object_id : undefined
        if (typeof id !== "string") continue
        const n = id.trim().toLowerCase()
        if (n && !ids.includes(n)) ids.push(n)
      }
    }
    if (ids.length === 1) { process.stdout.write(ids[0]); process.exit(0) }
    if (ids.length === 0) {
      process.stderr.write("no owner chat: .env placeholder/empty and the Teams allowlist.json has no paired user\n")
    } else {
      process.stderr.write("no owner chat: .env placeholder/empty and the Teams allowlist.json has " + ids.length + " paired users, refusing to guess\n")
    }
    process.exit(1)
  ' "$path"
}

# resolve_owner_chat_id ENV_FILE [PROVIDER] -- see file header.
resolve_owner_chat_id() {
  local env_file="$1" provider="${2:-telegram}" key raw normalized state_dir access_id
  if [ ! -f "$env_file" ]; then
    echo "no owner chat: env file not found: $env_file" >&2
    return 1
  fi
  key="$(_owner_chat_env_key "$provider")"
  raw="$(grep -E "^${key}=" "$env_file" 2>/dev/null | head -1 | cut -d= -f2-)"
  if normalized="$(_owner_chat_normalize "$raw")"; then
    printf '%s\n' "$normalized"
    return 0
  fi
  state_dir="$(_owner_chat_state_dir "$env_file" "$provider")"
  if [ "$provider" = "teams" ]; then
    if access_id="$(_owner_chat_from_teams_allowlist "$state_dir/allowlist.json")"; then
      printf '%s\n' "$access_id"
      return 0
    fi
    return 1
  fi
  if access_id="$(_owner_chat_from_access "$state_dir/access.json")"; then
    printf '%s\n' "$access_id"
    return 0
  fi
  return 1
}


# ---------------------------------------------------------------- OWNER_ALERT_CHAT_ID (ISSUE2556X, marveen#2556)
# The owner's alert chat from the dashboard's settings page: an overrides-only registry key, read from
# <install>/store/config-overrides.json only (a .env line never counts). A DELIVERY target for the ALERT senders:
# resolve_owner_chat_id above is unchanged. It applies only when PROVIDER is the install's CHANNEL_PROVIDER. The
# patterns are src/alert-chat-format.ts's.

# owner_alert_chat_override ENV_FILE [PROVIDER] -- stdout: the chat id. Exit 1 when unset, unreadable or another
# provider; exit 2 with a reason on stderr when it is set but not a chat id of PROVIDER (never silently).
owner_alert_chat_override() {
  local env_file="$1" provider="${2:-telegram}" install_dir inst
  [ -f "$env_file" ] || return 1
  install_dir="$(cd "$(dirname "$env_file")" && pwd)"
  inst="$(grep -E '^CHANNEL_PROVIDER=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2-)"
  inst="$(_owner_chat_normalize "$inst" 2>/dev/null)" || inst=""
  case "$inst" in telegram|slack|discord|googlechat|teams) ;; *) inst="telegram" ;; esac
  [ "$provider" = "$inst" ] || return 1
  [ -f "$install_dir/store/config-overrides.json" ] || return 1
  node -e '
    const fs = require("fs")
    const FORMATS = {
      telegram: /^[1-9][0-9]{0,19}$/,
      slack: /^[DU][A-Z0-9]{6,}$/,
      discord: /^[1-9][0-9]{14,24}$/,
      googlechat: /^spaces\/[A-Za-z0-9_-]+$/,
      teams: /^[A-Za-z0-9:@._-]{3,}$/,
    }
    let data
    try { data = JSON.parse(fs.readFileSync(process.argv[1], "utf-8")) } catch { process.exit(1) }
    const raw = data && typeof data === "object" ? data.OWNER_ALERT_CHAT_ID : undefined
    if (typeof raw !== "string" && typeof raw !== "number") process.exit(1)
    const v = String(raw).trim()
    if (!v || v === "0") process.exit(1)
    if (FORMATS[process.argv[2]].test(v)) { process.stdout.write(v); process.exit(0) }
    process.stderr.write("owner-chat: OWNER_ALERT_CHAT_ID is set but is not a " + process.argv[2] + " chat id -- NOT used\n")
    process.exit(2)
  ' "$install_dir/store/config-overrides.json" "$provider"
}

# resolve_alert_chat_id ENV_FILE [PROVIDER] -- resolve_owner_chat_id with the owner's OWNER_ALERT_CHAT_ID in front:
# for an ALERT sender only. Same stdout / stderr contract as resolve_owner_chat_id.
resolve_alert_chat_id() {
  local id rc=0
  id="$(owner_alert_chat_override "$@")" || rc=$?
  if [ "$rc" -eq 0 ] && [ -n "$id" ]; then
    printf '%s\n' "$id"
    return 0
  fi
  if id="$(resolve_owner_chat_id "$@")"; then
    printf '%s\n' "$id"
    return 0
  fi
  [ "$rc" -eq 2 ] && echo "no owner chat: OWNER_ALERT_CHAT_ID is set but invalid for ${2:-telegram}" >&2
  return 1
}
