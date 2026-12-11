#!/bin/bash
# Contract tests for the NODEPATH1204 block of scripts/lib/owner-chat.sh.
# Run: bash scripts/__tests__/owner-chat-nodepath.test.sh
#
# launchd and cron start jobs with PATH=/usr/bin:/bin:/usr/sbin:/sbin; on a Homebrew Mac node is not there, every
# `node -e` of the lib fails and notify.sh exits without sending (measured 2026-12-04). The lib appends a node
# directory to PATH when node is missing. Hermetic: the candidate directories come from OWNER_CHAT_NODE_DIRS and
# point at a fake node in a temp dir, so the result does not depend on the machine's own node.

set -u

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$2', got '$3')"; fi; }

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$REPO/scripts/lib/owner-chat.sh"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/nonode" "$TMP/fake1" "$TMP/fake2" "$TMP/empty"
printf '#!/bin/sh\necho fake-node\n' > "$TMP/fake1/node"; chmod 755 "$TMP/fake1/node"
printf '#!/bin/sh\necho fake-node-2\n' > "$TMP/fake2/node"; chmod 755 "$TMP/fake2/node"

# Every clean-shell call below reads </dev/null: when stdin is a socket (a Node spawn with stdio pipe) and SHLVL
# is unset (env -i), bash sources /etc/bash.bashrc, which on some hosts prepends entries to PATH.
# source the lib in a clean shell with the given PATH and candidate dirs; print the PATH it leaves behind
path_after() {  # $1 PATH, $2 OWNER_CHAT_NODE_DIRS
  env -i PATH="$1" OWNER_CHAT_NODE_DIRS="$2" /bin/bash -c '. "$0"; printf "%s" "$PATH"' "$LIB" </dev/null
}

echo "owner-chat.sh NODEPATH1204"

assert_eq "node missing: the first existing candidate is APPENDED (the caller's order is kept)" \
  "$TMP/nonode:$TMP/fake1" "$(path_after "$TMP/nonode" "$TMP/empty $TMP/fake1 $TMP/fake2")"

assert_eq "node missing, no candidate has node: PATH unchanged" \
  "$TMP/nonode" "$(path_after "$TMP/nonode" "$TMP/empty")"

assert_eq "node already on PATH: PATH unchanged (no candidate added)" \
  "$TMP/fake2:$TMP/nonode" "$(path_after "$TMP/fake2:$TMP/nonode" "$TMP/fake1")"

out="$(env -i PATH="$TMP/nonode" OWNER_CHAT_NODE_DIRS="$TMP/fake1" /bin/bash -c '. "$0"; node' "$LIB" </dev/null)"
assert_eq "after sourcing, node is callable by the lib's callers" "fake-node" "$out"

out="$(env -i PATH="$TMP/nonode" OWNER_CHAT_NODE_DIRS="$TMP/fake1" /bin/bash -c '. "$0"; printf "%s" "${_oc_d-unset}"' "$LIB" </dev/null)"
assert_eq "the loop variable does not leak into the caller" "unset" "$out"

if env -i PATH="$TMP/nonode" /bin/bash -c '. "$0"' "$LIB" </dev/null; then pass "sourcing never fails (default candidate list)"; else fail "sourcing never fails (default candidate list)"; fi

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
