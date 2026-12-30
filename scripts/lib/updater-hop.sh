#!/bin/bash
# The updater hop: continue an update in the update.sh the pull just brought, not in the one that is running.
#
# WHY. bash reads a running script from its open file, so the update.sh that pulls a new version keeps executing its
# OWN (old) text to the end, and it writes the detached finalizer from that old text too. A fix in update.sh or in the
# finalizer therefore reached an install only on the update AFTER the one that brought it. When the old finalizer is
# the very thing that breaks (a stray signal at write-verdict made it roll the update back, every time, on one
# install), that next update never comes: each run brings the fix, rolls it back, and starts over from the old text.
#
# HOW. The running update.sh hands over to the pulled one with `exec` (same process, same pid, so the update.pid lock
# and the log pipe stay valid), passing what the new script cannot see from the tree:
#   MARVEEN_UPDATE_HOP_FROM     the commit this update started from (the rollback target, the npm-ci diff base)
#   MARVEEN_UPDATE_HOP_STASHED  1 when the running update.sh auto-stashed local changes before the pull
#   MARVEEN_UPDATE_HOP_PID      this process's pid: exec keeps it, so the new script can tell a real hop from a stray
#                               variable in a manual shell
# The new update.sh takes them over at its top, unsets them, and runs the whole update from there; it never hops
# again (its own MARVEEN_UPDATER_HOP marks it, and a received hop disables the general one).
#
# Two callers:
#   - update.sh itself, right after the pull, when update.sh changed (this release and every later one);
#   - scripts/lib/seed-lang.sh, when an OLDER update.sh (one without MARVEEN_UPDATER_HOP) sources it after its pull:
#     the only point where a release can reach an update.sh that is already running on an install.
#
# A pulled update.sh that does not even parse is never exec'd: the caller restores the old tree and fails the update.

# marveen_updater_hop <from-commit> <stashed 0|1> [update.sh args...]
# Returns 2 (and does not exec) when the pulled update.sh fails `bash -n`; never returns otherwise.
marveen_updater_hop() {
  local from="$1" stashed="$2" new="${INSTALL_DIR:?}/update.sh"
  shift 2
  if ! bash -n "$new" 2>/dev/null; then
    return 2
  fi
  echo "  Updater hop: the pulled update.sh continues this update (from ${from:0:8})"
  export MARVEEN_UPDATE_HOP_FROM="$from" MARVEEN_UPDATE_HOP_STASHED="$stashed" MARVEEN_UPDATE_HOP_PID="$$"
  exec bash "$new" "$@"
}

# marveen_updater_hop_refuse <from-commit>: the pulled update.sh does not parse. Put the tree back on the commit the
# update started from, so the install keeps the updater that works; the caller restores its stash and fails.
marveen_updater_hop_refuse() {
  echo "  HIBA: a letoltott update.sh nem ertelmezheto (bash -n); a frissites nem megy tovabb, a korabbi verzio marad."
  git -C "${INSTALL_DIR:?}" reset -q --hard "$1" 2>/dev/null || true
}
