#!/usr/bin/env bash
# The never-signal set of the channels.sh reap passes (scripts/lib/channel-reap-protect.sh).
#
# Both reap passes select by environment, which a child inherits, so the script
# that reaps and everything that started it can be in the selection. These
# checks pin the helper on a REAL process chain, and the wiring in channels.sh:
#   1. the protected set holds the calling shell and its ancestors, never pid 1;
#   2. the filter drops exactly that chain from a candidate list and keeps a
#      process that is not an ancestor (the stand-in for a real orphan);
#   3. a pid is compared as a whole word;
#   4. in both passes the selection ends in the filter, before any signal is sent.
# The kill itself, on a real process tree, is in channels-reap-own-ancestors.test.sh.
#
# Run:  bash scripts/__tests__/channel-reap-protect.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
LIB="$ROOT/scripts/lib/channel-reap-protect.sh"
CHANNELS="$ROOT/scripts/channels.sh"
FAILS=0
N=0

check() { N=$((N+1)); if [ "$2" = "0" ]; then echo "PASS  $1"; else echo "FAIL  $1${3:+  -- $3}"; FAILS=$((FAILS+1)); fi; }
has_word() { case " $1 " in *" $2 "*) return 0 ;; *) return 1 ;; esac; }

# A process that is NOT an ancestor of the shells below: a child of this test.
/bin/sleep 300 &
BYSTANDER=$!
trap 'kill "$BYSTANDER" 2>/dev/null' EXIT

# ---- 1. the protected set, measured from a grandchild shell -----------------
# test shell -> bash (outer) -> bash (inner): the inner one asks for its set.
OUT="$(bash -c 'echo "outer=$$"; bash -c ". \"\$1\"; echo \"inner=\$\$\"; echo \"set=\$(channel_reap_protected_pids | tr \"\\n\" \" \")\"" _ "$1"' _ "$LIB")"
OUTER="$(printf '%s\n' "$OUT" | sed -n 's/^outer=//p')"
INNER="$(printf '%s\n' "$OUT" | sed -n 's/^inner=//p')"
SET="$(printf '%s\n' "$OUT" | sed -n 's/^set=//p')"

has_word "$SET" "$INNER"; check "1a the calling shell is protected" "$?" "set: $SET"
has_word "$SET" "$OUTER"; check "1b its parent is protected" "$?" "set: $SET"
has_word "$SET" "$$";     check "1c a further ancestor (this test) is protected" "$?" "set: $SET"
has_word "$SET" "1";      [ "$?" = "1" ]; check "1d pid 1 is never in the set" "$?" "set: $SET"
has_word "$SET" "$BYSTANDER"; [ "$?" = "1" ]; check "1e a process that is not an ancestor is not in the set" "$?" "set: $SET"
[ "$(printf '%s\n' "$SET" | awk '{ print $1 }')" = "$INNER" ]; check "1f the chain starts at the calling shell" "$?" "set: $SET"

# An explicit start pid: the chain of the bystander is itself, then this test.
# shellcheck source=../lib/channel-reap-protect.sh
. "$LIB"
SET2="$(channel_reap_protected_pids "$BYSTANDER" | tr '\n' ' ')"
[ "$(printf '%s\n' "$SET2" | awk '{ print $1, $2 }')" = "$BYSTANDER $$" ]
check "1g an explicit pid walks that pid's own chain" "$?" "set: $SET2"

[ -z "$(channel_reap_protected_pids "not-a-pid")" ]; check "1h a non-numeric pid gives an empty set" "$?"
[ -z "$(channel_reap_protected_pids 1)" ];           check "1i pid 1 gives an empty set" "$?"

# ---- 2. the filter ----------------------------------------------------------
# Candidates as `ps | awk` hands them over: one per line.
KEPT="$(printf '%s\n' "$$" "$BYSTANDER" "$PPID" | channel_reap_drop_protected)"
[ "$(printf '%s' "$KEPT" | tr -d ' ')" = "$BYSTANDER" ]
check "2a the own chain is dropped, the non-ancestor is kept" "$?" "kept: '$KEPT'"

KEPT="$(printf '%s %s\t%s\n' "$BYSTANDER" "$$" "$BYSTANDER" | channel_reap_drop_protected | tr -s ' ' '\n' | sort -u | tr '\n' ' ')"
[ "$(printf '%s' "$KEPT" | tr -d ' ')" = "$BYSTANDER" ]
check "2b space and tab separated input works too" "$?" "kept: '$KEPT'"

[ -z "$(printf '' | channel_reap_drop_protected)" ];        check "2c no candidates in, nothing out" "$?"
[ -z "$(printf '\n\n' | channel_reap_drop_protected)" ];    check "2d blank lines in, nothing out" "$?"
[ -z "$(printf '%s\n' "$$" "$PPID" | channel_reap_drop_protected)" ]
check "2e only protected candidates in, nothing out (the kill is then skipped)" "$?"

# ---- 3. whole-word comparison ----------------------------------------------
# A candidate that merely CONTAINS a protected pid, or is contained in one,
# is a different process and must stay in the list.
LONGER="${$}7"
KEPT="$(printf '%s\n' "$LONGER" "$$" | channel_reap_drop_protected | tr -d ' ')"
[ "$KEPT" = "$LONGER" ]; check "3a a longer pid that starts with a protected one is kept" "$?" "kept: '$KEPT'"
if [ "${#BYSTANDER}" -gt 1 ]; then
  SHORTER="${BYSTANDER%?}"
  KEPT="$(printf '%s\n' "$SHORTER" | channel_reap_drop_protected "$BYSTANDER" | tr -d ' ')"
  # $SHORTER may by chance be a real ancestor of the bystander; only then is dropping it right.
  if has_word "$(channel_reap_protected_pids "$BYSTANDER" | tr '\n' ' ')" "$SHORTER"; then
    echo "NOTE  3b not measurable in this run: $SHORTER is a real ancestor"
  else
    [ "$KEPT" = "$SHORTER" ]; check "3b a shorter pid that is a prefix of a protected one is kept" "$?" "kept: '$KEPT'"
  fi
fi

# ---- 4. the wiring in channels.sh ------------------------------------------
line_of() { grep -n -- "$1" "$CHANNELS" | head -n 1 | cut -d: -f1; }
SRC_LINE="$(line_of '^\. "\$INSTALL_DIR/scripts/lib/channel-reap-protect.sh"$')"
for V in ORPHAN_PIDS ORPHAN_PIDS2; do
  # The filter is the last stage of the selection itself, so the variable never
  # holds an unfiltered list.
  SEL="$(grep -n -- "^${V}=\"\\\$(/bin/ps " "$CHANNELS" | grep -- ' | channel_reap_drop_protected)"$' | head -n 1 | cut -d: -f1)"
  KIL="$(line_of "/bin/kill -[A-Z]* \\\$${V} ")"
  [ -n "$SEL" ] && [ -n "$KIL" ] && [ -n "$SRC_LINE" ] && [ "$SRC_LINE" -lt "$SEL" ] && [ "$SEL" -lt "$KIL" ]
  check "4 $V: the helper is sourced, the selection ends in the filter, and only then is anything signalled" "$?" "source=$SRC_LINE select+filter=$SEL first-kill=$KIL"
  [ "$(grep -c -- "^${V}=" "$CHANNELS")" = "1" ]
  check "4 $V: assigned once, so nothing can put an unfiltered list back" "$?"
done
# The two passes above are the only selections made from an environment scan.
# A third one needs the same filter, and this count makes its author look here.
SCANS="$(grep -cE '^[A-Za-z_0-9]+="\$\(/bin/ps (eww -e|axeww) ' "$CHANNELS" || true)"
[ "$SCANS" = "2" ]; check "4c exactly two selections come from an environment scan" "$?" "found $SCANS"

echo
echo "channel-reap-protect: $((N-FAILS))/$N passed"
[ "$FAILS" = "0" ]
