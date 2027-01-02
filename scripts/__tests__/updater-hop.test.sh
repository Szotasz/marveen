#!/usr/bin/env bash
# The updater hop (scripts/lib/updater-hop.sh, the guarded block at the top of scripts/lib/seed-lang.sh, and its
# takeover in update.sh). A running update.sh executes its own old text to the end; the hop continues the update in
# the update.sh the pull brought. These checks run the real files against stubs:
#   1. seed-lang.sh sourced by anything that is not an older update.sh does nothing: no function, no variable, no
#      process, the shell goes on (the file is a language helper first);
#   2. sourced by an update.sh that knows the hop (MARVEEN_UPDATER_HOP), or during a rebase: nothing either;
#   3. sourced by an OLDER update.sh: the same process (exec) continues in "$INSTALL_DIR/update.sh", with the start
#      commit, the auto-stash flag and the original arguments;
#   4. a pulled update.sh that does not parse is never run: the tree goes back to the start commit, the stash is
#      restored, and the run fails with phase updater-hop;
#   5. update.sh: the marker is set before anything sources seed-lang.sh, the received hop is unset at once, and the
#      general hop never runs twice.
# The full updates (old releases -> this one, with and without auto-stash, a HUP inside the verdict write, the two
# negative controls) are measured in a container; see the PR description.
#
# Run:  bash scripts/__tests__/updater-hop.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
FAILS=0; N=0
check() { N=$((N+1)); if [ "$2" = "0" ]; then echo "PASS  $1"; else echo "FAIL  $1${3:+  -- $3}"; FAILS=$((FAILS+1)); fi; }
T="$(mktemp -d "${TMPDIR:-/tmp}/updhop.XXXXXX")"
trap 'rm -rf "$T"' EXIT

# An install whose scripts/lib is the real one and whose update.sh is a stub that records how it was reached.
INST="$T/inst"; mkdir -p "$INST/scripts/lib"
cp "$ROOT/scripts/lib/seed-lang.sh" "$ROOT/scripts/lib/updater-hop.sh" "$ROOT/scripts/lib/persona-template.sh" "$INST/scripts/lib/"
cat > "$INST/update.sh" <<'STUB'
#!/bin/bash
{ echo "pid=$$"; echo "from=${MARVEEN_UPDATE_HOP_FROM:-}"; echo "stashed=${MARVEEN_UPDATE_HOP_STASHED:-}"; echo "hop-pid=${MARVEEN_UPDATE_HOP_PID:-}"; echo "args=$*"; } > "$HOP_RECORD"
STUB

# A caller: the file name decides whether seed-lang.sh sees an update.sh. It prints its own pid, sources seed-lang.sh
# with the given environment, and reports what is left behind.
mkcaller() { # mkcaller <dir> <name>
  mkdir -p "$1"
  cat > "$1/$2" <<'CALLER'
#!/bin/bash
echo "caller-pid=$$"
INSTALL_DIR="$CALLER_INSTALL_DIR"
[ -n "${CALLER_MARKER:-}" ] && MARVEEN_UPDATER_HOP=1
[ -n "${CALLER_REBASE:-}" ] && REBASE_OUTCOME=rebased
OLD_VERSION_FULL="${CALLER_OLD:-}"
STASHED_AUTO="${CALLER_STASHED:-0}"
RESULT_STATUS=failed; RESULT_PHASE=init; RESULT_MSG=""
restore_stash_before_exit() { echo "restore-stash-called"; }
trap 'echo "exit rc=$? status=$RESULT_STATUS phase=$RESULT_PHASE"' EXIT
before_fns="$(declare -F | wc -l)"
. "$INSTALL_DIR/scripts/lib/seed-lang.sh"
echo "returned"
echo "hop-fn=$(declare -F marveen_updater_hop >/dev/null && echo yes || echo no)"
echo "hop-env=$(env | grep -c '^MARVEEN_UPDATE_HOP_')"
echo "seed_lang-fn=$(declare -F seed_lang >/dev/null && echo yes || echo no)"
CALLER
  chmod +x "$1/$2"
}
mkcaller "$T/other" install-linux.sh
mkcaller "$T/old" update.sh
run() { # run <caller> [VAR=value...]: the caller's output; the stub's record in $T/rec
  local c=$1; shift; rm -f "$T/rec"
  env -i PATH="$PATH" HOME="$T" HOP_RECORD="$T/rec" CALLER_INSTALL_DIR="$INST" "$@" bash "$c" --rebuild 2>&1
}

# 1. not an update.sh: nothing happens, even with every other condition met
out="$(run "$T/other/install-linux.sh" CALLER_OLD=0123456789abcdef0123456789abcdef01234567)"
check "1 a non-update.sh caller: the source returns" "$(grep -q '^returned$' <<<"$out" && echo 0 || echo 1)" "$out"
check "1 ... no hop function, no hop variable, the stub never ran" \
  "$(grep -q '^hop-fn=no$' <<<"$out" && grep -q '^hop-env=0$' <<<"$out" && [ ! -e "$T/rec" ] && echo 0 || echo 1)" "$out"
check "1 ... the language helpers are there as before" "$(grep -q '^seed_lang-fn=yes$' <<<"$out" && echo 0 || echo 1)"

# 2. an update.sh that knows the hop, a rebase in progress, no start commit: nothing happens
for case in "CALLER_MARKER=1" "CALLER_REBASE=1" "CALLER_OLD="; do
  out="$(run "$T/old/update.sh" CALLER_OLD=0123456789abcdef0123456789abcdef01234567 $case)"
  check "2 update.sh caller with $case: no hop" \
    "$(grep -q '^returned$' <<<"$out" && grep -q '^hop-fn=no$' <<<"$out" && [ ! -e "$T/rec" ] && echo 0 || echo 1)" "$out"
done

# 3. an older update.sh: the same process continues in the pulled update.sh, with the facts it needs
out="$(run "$T/old/update.sh" CALLER_OLD=0123456789abcdef0123456789abcdef01234567 CALLER_STASHED=1)"
cpid="$(sed -n 's/^caller-pid=//p' <<<"$out")"
check "3 an older update.sh: the source does not return (exec)" "$(grep -q '^returned$' <<<"$out" && echo 1 || echo 0)" "$out"
check "3 ... the pulled update.sh ran in the SAME process" "$(grep -qx "pid=$cpid" "$T/rec" 2>/dev/null && echo 0 || echo 1)" "$(cat "$T/rec" 2>/dev/null)"
check "3 ... and it is told that pid, so a stray variable in another shell is not a hop" "$(grep -qx "hop-pid=$cpid" "$T/rec" 2>/dev/null && echo 0 || echo 1)" "$(cat "$T/rec" 2>/dev/null)"
check "3 ... with the start commit, the stash flag and the arguments" \
  "$(grep -qx 'from=0123456789abcdef0123456789abcdef01234567' "$T/rec" && grep -qx 'stashed=1' "$T/rec" && grep -qx 'args=--rebuild' "$T/rec" && echo 0 || echo 1)" "$(cat "$T/rec" 2>/dev/null)"

# 4. the pulled update.sh does not parse: never run; the tree back on the start commit; the stash restored; a failure
( cd "$INST" && git init -q . && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m start ) >/dev/null
START="$(git -C "$INST" rev-parse HEAD)"
( cd "$INST" && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m pulled ) >/dev/null
printf '\nif then fi\n' >> "$INST/update.sh"
out="$(run "$T/old/update.sh" CALLER_OLD="$START" CALLER_STASHED=1)"
check "4 a pulled update.sh that does not parse is never run" "$([ ! -e "$T/rec" ] && echo 0 || echo 1)" "$(cat "$T/rec" 2>/dev/null)"
check "4 ... the tree is back on the start commit" "$([ "$(git -C "$INST" rev-parse HEAD)" = "$START" ] && echo 0 || echo 1)"
check "4 ... the stash restore ran, and the run fails with phase updater-hop" \
  "$(grep -q '^restore-stash-called$' <<<"$out" && grep -q '^exit rc=1 status=failed phase=updater-hop$' <<<"$out" && echo 0 || echo 1)" "$out"

# 5. update.sh's side (read): the marker before any seed-lang.sh, the received hop unset at once, no second hop
U="$ROOT/update.sh"
marker="$(grep -n '^MARVEEN_UPDATER_HOP=1$' "$U" | head -1 | cut -d: -f1)"
first_seed="$(grep -n 'scripts/lib/seed-lang.sh"' "$U" | head -1 | cut -d: -f1)"
check "5 update.sh sets MARVEEN_UPDATER_HOP before it sources seed-lang.sh" \
  "$([ -n "$marker" ] && [ -n "$first_seed" ] && [ "$marker" -lt "$first_seed" ] && echo 0 || echo 1)" "marker=$marker seed-lang=$first_seed"
check "5 the received hop variables are unset right after they are read" \
  "$(grep -q '^unset MARVEEN_UPDATE_HOP_FROM MARVEEN_UPDATE_HOP_STASHED MARVEEN_UPDATE_HOP_PID$' "$U" && echo 0 || echo 1)"
check "5 a received hop counts only when its pid is this process's" \
  "$(grep -q 'if \[ -n "\$UPDATE_HOPPED_FROM" \] && \[ "\${MARVEEN_UPDATE_HOP_PID:-}" != "\$\$" \]; then' "$U" && echo 0 || echo 1)"
check "5 the general hop runs only when this run did not come in by a hop" \
  "$(grep -q '^if \[ -z "\$UPDATE_HOPPED_FROM" \] && \[ "\$OLD_VERSION_FULL" != "\$NEW_VERSION_FULL" \]' "$U" && echo 0 || echo 1)"

# 6. updater_hop_failed_restore (a hopped run that fails): the function sliced out of update.sh, run on a toy repo with
#    two commits (OLD = the start commit, NEW = the pulled one). The dist marker says how far the run got:
#    - marker OLD or none: the failure came before the build: the tree goes back to OLD;
#    - marker NEW (and HEAD on NEW): the failure came after the build: tree and dist stay on NEW together, the marker
#      goes, so the next plain run takes the stale-dist branch and rebuilds and restarts;
#    and the auto-stash comes back exactly once on both branches (never when the run had already put it back).
FN="$(sed -n '/^updater_hop_failed_restore() {$/,/^}$/p' "$U")"
check "6 updater_hop_failed_restore is in update.sh" "$([ -n "$FN" ] && echo 0 || echo 1)"
restore_case() { # restore_case <marker: old|new|none> <stash: none|stashed|popped> -> "head=.. marker=.. mods=.. stashes=.. phase=.."
  local d="$T/rr-$1-$2" OLD NEW S=""
  rm -rf "$d"; mkdir -p "$d/dist"
  git -C "$d" init -q; git -C "$d" config user.email t@t; git -C "$d" config user.name t
  echo dist/ > "$d/.gitignore"; echo v1 > "$d/a.txt"; echo keep > "$d/local.txt"; git -C "$d" add -A; git -C "$d" commit -qm old
  OLD="$(git -C "$d" rev-parse HEAD)"; echo v2 > "$d/a.txt"; git -C "$d" commit -qam new; NEW="$(git -C "$d" rev-parse HEAD)"
  case "$2" in
    stashed) git -C "$d" checkout -q "$OLD"; echo mine >> "$d/local.txt"; git -C "$d" stash -q; git -C "$d" checkout -q "$NEW"; S=1 ;;
    popped) echo mine >> "$d/local.txt"; S=0 ;;
  esac
  case "$1" in old) echo "$OLD" > "$d/dist/.built-commit" ;; new) echo "$NEW" > "$d/dist/.built-commit" ;; esac
  ( INSTALL_DIR="$d"; UPDATE_HOPPED_FROM="$OLD"; UPDATE_HOP_STASHED=0; [ "$2" = none ] || UPDATE_HOP_STASHED=1
    [ -n "$S" ] && STASHED_AUTO="$S"; RESULT_MSG=""; RESULT_PHASE=init
    eval "$FN"; updater_hop_failed_restore >/dev/null 2>&1
    local h m
    h="$(git -C "$d" rev-parse HEAD)"; [ "$h" = "$OLD" ] && h=OLD || { [ "$h" = "$NEW" ] && h=NEW; }
    if [ -f "$d/dist/.built-commit" ]; then m="$(cat "$d/dist/.built-commit")"; [ "$m" = "$OLD" ] && m=OLD || { [ "$m" = "$NEW" ] && m=NEW; }; else m=gone; fi
    echo "head=$h marker=$m mods=$(grep -c mine "$d/local.txt") stashes=$(git -C "$d" stash list | wc -l | tr -d ' ') phase=$RESULT_PHASE" )
}
r="$(restore_case old none)";    check "6A before the build, no stash: back to OLD, marker kept" "$([ "$r" = "head=OLD marker=OLD mods=0 stashes=0 phase=updater-hop" ] && echo 0 || echo 1)" "$r"
r="$(restore_case old stashed)"; check "6B before the build, stash pending: back to OLD, the stash back once" "$([ "$r" = "head=OLD marker=OLD mods=1 stashes=0 phase=updater-hop" ] && echo 0 || echo 1)" "$r"
r="$(restore_case new none)";    check "6C after the build, no stash: tree stays on NEW, the marker goes" "$([ "$r" = "head=NEW marker=gone mods=0 stashes=0 phase=updater-hop" ] && echo 0 || echo 1)" "$r"
r="$(restore_case new stashed)"; check "6D after the build, stash pending: NEW, marker gone, the stash back once" "$([ "$r" = "head=NEW marker=gone mods=1 stashes=0 phase=updater-hop" ] && echo 0 || echo 1)" "$r"
r="$(restore_case new popped)";  check "6E after the build, stash already back: NEW, marker gone, nothing popped twice" "$([ "$r" = "head=NEW marker=gone mods=1 stashes=0 phase=updater-hop" ] && echo 0 || echo 1)" "$r"
r="$(restore_case none stashed)"; check "6F no marker at all, stash pending: back to OLD, the stash back once" "$([ "$r" = "head=OLD marker=gone mods=1 stashes=0 phase=updater-hop" ] && echo 0 || echo 1)" "$r"

echo
if [ "$FAILS" -gt 0 ]; then echo "$FAILS FAILED of $N" >&2; exit 1; fi
echo "OK: $N checks passed."
