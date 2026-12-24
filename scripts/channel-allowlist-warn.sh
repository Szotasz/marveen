# shellcheck shell=bash
# channel_allowlist_leaves_out <plugin_id> [managed_settings_file]
# channel_allowlist_warning    <install_dir> <plugin_id> [managed_settings_file]
#
# CHANALLOWGUARD1209: Claude Code's machine-wide managed-settings.json can carry an allowedChannelPlugins list.
# Such a list REPLACES the default one, so a channel plugin that is not on it has every inbound notification dropped
# from the session's next start on, while the bot keeps polling and the replies keep going out. Claude Code says so
# in one line of the session's MCP log and nowhere else. Measured 2026-12-09: a set-up step created the file with one
# other plugin on the list, and the main Telegram session went deaf at its next restart.
#
# channel_allowlist_leaves_out returns 0 when the file has a list and <plugin_id> (name@marketplace) is not on it;
# 1 in every other case (no file, not JSON, no list, listed, no python3): it never claims what it did not read.
# The rule is the shell twin of localAllowlistLeavesOut in src/web/org-managed-settings.ts (orgChannelVerdict's
# 'not-listed'); the test runs both on the same fixtures.
#
# channel_allowlist_warning prints the launcher's warning line (stdout; the caller sends it to stderr), or nothing.

channel_allowlist_default_file() {
  case "$(uname -s 2>/dev/null)" in
    Darwin) printf '%s\n' "/Library/Application Support/ClaudeCode/managed-settings.json" ;;
    *)      printf '%s\n' "/etc/claude-code/managed-settings.json" ;;
  esac
}

channel_allowlist_leaves_out() {
  local plugin_id="$1" file="${2:-}"
  [ -n "$file" ] || file="$(channel_allowlist_default_file)"
  [ -n "$plugin_id" ] && [ -f "$file" ] || return 1
  command -v python3 >/dev/null 2>&1 || return 1
  python3 -I -c '
import json, os, sys
path, plugin_id = sys.argv[1], sys.argv[2]
try:
    if os.path.getsize(path) > 256 * 1024:
        sys.exit(1)
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
except Exception:
    sys.exit(1)
if not isinstance(data, dict):
    sys.exit(1)
allowed = data.get("allowedChannelPlugins")
if not isinstance(allowed, list):
    sys.exit(1)
at = plugin_id.rfind("@")
plugin, market = (plugin_id[:at], plugin_id[at + 1:]) if at > 0 else (plugin_id, "")
listed = any(
    isinstance(e, dict) and isinstance(e.get("plugin"), str) and isinstance(e.get("marketplace"), str)
    and e["plugin"] == plugin and e["marketplace"] == market
    for e in allowed
)
sys.exit(1 if listed else 0)
' "$file" "$plugin_id" 2>/dev/null
}

channel_allowlist_warning() {
  local install_dir="$1" plugin_id="$2" file="${3:-}"
  [ -n "$file" ] || file="$(channel_allowlist_default_file)"
  channel_allowlist_leaves_out "$plugin_id" "$file" || return 0
  printf '%s\n' "channels.sh: WARNING: $file has an allowedChannelPlugins list WITHOUT the primary channel plugin ($plugin_id) -- Claude Code will DROP every inbound channel message of this session, while its replies still go out (CHANALLOWGUARD1209). Fix as root: sudo python3 -I \"$install_dir/scripts/lib/managed-settings-write.py\" \"$file\" --add-plugin $plugin_id , then restart the session."
}
