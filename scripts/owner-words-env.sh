# Sourced only inside the main agent's new pane, after its config is selected.
_ow_install=${OW_INSTALL_ROOT:-${1:-}} _ow_session=${OW_SESSION_NAME:-${2:-}} _ow_rest=${CLAUDE_CODE_PLUGIN_DIRS:-} _ow_clean=
while [ -n "$_ow_rest" ]; do
  _ow_part=${_ow_rest%%:*}
  if [ -n "$_ow_part" ]; then
    _ow_clean="${_ow_clean:+$_ow_clean:}$_ow_part"
  fi
  [ "$_ow_part" != "$_ow_rest" ] || break
  _ow_rest=${_ow_rest#*:}
done
CLAUDE_CODE_PLUGIN_DIRS=$_ow_clean
export CLAUDE_CODE_PLUGIN_DIRS
if _ow_result=$(timeout 5 node "$_ow_install/scripts/owner-words-launch.mjs" "$_ow_install" "$_ow_session") && [ -n "$_ow_result" ]; then
  CLAUDE_CODE_PLUGIN_DIRS=$_ow_result
  export CLAUDE_CODE_PLUGIN_DIRS
fi
unset _ow_install _ow_session _ow_rest _ow_clean _ow_part _ow_result
