#!/bin/bash
# Contract test for scripts/channel-log-permanent.py.
# Run: bash scripts/__tests__/channel-log-permanent.test.sh

set -u

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$INSTALL_DIR/scripts/channel-log-permanent.py"

echo "channel-log-permanent tests"
echo "============================"

OUT="$(python3 "$SCRIPT" --self-test 2>&1)"
STATUS=$?
if [ "$STATUS" -eq 0 ]; then
  pass "self-test exits 0"
else
  fail "self-test exits $STATUS: $OUT"
fi

case "$OUT" in
  *"channel-log-permanent self-test passed"*) pass "self-test reports success" ;;
  *) fail "self-test did not report success: $OUT" ;;
esac

OUT2="$(python3 "$SCRIPT" 2>&1)"
STATUS2=$?
if [ "$STATUS2" -eq 2 ]; then
  pass "no --agent/--all/--forget exits 2 (usage error)"
else
  fail "no --agent/--all/--forget exited $STATUS2, expected 2: $OUT2"
fi

echo ""
echo "============================"
TOTAL=$((PASS + FAIL))
echo "Results: $PASS/$TOTAL passed"
if [ "$FAIL" -gt 0 ]; then echo "FAILED: $FAIL tests"; exit 1; fi
echo "All tests passed."
