#!/usr/bin/env bash
# The reap passes of channels.sh do not kill the process that started them.
#
# Both passes select by environment, and a child inherits its parent's
# environment. The update finalizer runs start.sh and writes the verdict only
# after start.sh returns; when it carried the main agent's state dir it was in
# the first pass's selection, got TERM and KILL in the middle of the restart,
# and the verdict was never written.
#
# This suite RUNS the two passes, cut out of the real scripts/channels.sh, on a
# real process tree shaped like that update:
#
#     finalizer stand-in        carries the variable, writes the "verdict" last
#       |-- decoy (sleep)       carries it too, is NOT an ancestor: a real orphan
#       `-- start.sh stand-in
#             `-- the reap passes
#
# For each pass it measures two things:
#   control  with the filter taken off that pass, the stand-in IS killed and
#            no verdict appears. This is the bug, and it proves that the pass
#            can see the stand-in on this platform at all.
#   guard    with the script as it is, the verdict is written, start.sh returns,
#            and the decoy is still reaped.
#
# The passes use /bin/ps and /bin/kill for real. Nothing outside this test can
# match: the provider name is unique to the run, so the state dir and the
# plugin root the passes look for exist nowhere else. The suite checks that
# before it starts anything, and refuses to run otherwise.
#
# Run:  bash scripts/__tests__/channels-reap-own-ancestors.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
FAILS=0
N=0

check() { N=$((N+1)); if [ "$2" = "0" ]; then echo "PASS  $1"; else echo "FAIL  $1${3:+  -- $3}"; FAILS=$((FAILS+1)); fi; }

SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/reapanc.XXXXXX")"
PROVIDER="reaptest$$"
INSTALL="$SANDBOX/install"
CHAN_DIR="$INSTALL/.claude/channels/$PROVIDER"
PLUGIN_ROOT="$SANDBOX/plugin-cache/$PROVIDER/0.0.1"
DECOYS="$SANDBOX/decoys"
: > "$DECOYS"
cleanup() {
  local p
  while read -r p; do [ -n "$p" ] && kill -KILL "$p" 2>/dev/null; done < "$DECOYS"
  rm -rf "$SANDBOX"
}
trap cleanup EXIT

mkdir -p "$INSTALL/scripts/lib"
cp "$ROOT/scripts/lib/channel-reap-protect.sh" "$INSTALL/scripts/lib/" 2>/dev/null

# The two passes, from the line that names the main channel dir to the end of
# the second pass. Three copies: as written, and with the filter taken off one
# pass or the other.
python3 - "$ROOT/scripts/channels.sh" "$SANDBOX" "$INSTALL" "$PROVIDER" <<'EXTRACT'
import shlex, sys
src = open(sys.argv[1], encoding='utf-8').read()
out, install, provider = sys.argv[2], sys.argv[3], sys.argv[4]
i = src.index('\nMAIN_CHAN_DIR="$INSTALL_DIR/.claude/channels/$CHANNEL_PROVIDER"\n') + 1
j = src.index('\n# #915: install-scoped main-agent channel state', i)
head = '#!/usr/bin/env bash\nINSTALL_DIR=%s\nCHANNEL_PROVIDER=%s\n' % (shlex.quote(install), shlex.quote(provider))
lines = src[i:j].split('\n')
FILTER = ' | channel_reap_drop_protected)"'
passes = {
    'pass1': 'ORPHAN_PIDS="$(/bin/ps ',
    'pass2': 'ORPHAN_PIDS2="$(/bin/ps ',
}
for name, prefix in passes.items():
    hits = [n for n, l in enumerate(lines) if l.startswith(prefix) and l.endswith(FILTER)]
    if len(hits) != 1:
        sys.exit('%s: no selection line in channels.sh that ends in the filter (found %d)' % (name, len(hits)))
    bare = list(lines)
    bare[hits[0]] = bare[hits[0]][:-len(FILTER)] + ')"'
    open('%s/block-no-%s.sh' % (out, name), 'w', encoding='utf-8').write(head + '\n'.join(bare) + '\n')
open('%s/block.sh' % out, 'w', encoding='utf-8').write(head + '\n'.join(lines) + '\n')
EXTRACT
if [ "$?" != "0" ]; then
  check "0 both passes filter their selection in channels.sh" 1 "the extraction above says which pass does not"
  echo; echo "channels-reap-own-ancestors: $((N-FAILS))/$N passed"; exit 1
fi

# Refuse to run if anything on this host already matches what the passes will
# look for (it cannot, the provider name is unique; this is the seat belt).
# The needle is handed to awk in two halves, so that these awk processes do not
# carry it in their own command line and match themselves.
PRE1="$(/bin/ps axeww 2>/dev/null | awk -v var="TELEGRAM_STATE_DIR=" -v dir="$CHAN_DIR" 'index($0, var dir) { print $1 }' | tr '\n' ' ')"
PRE2="$(/bin/ps axeww 2>/dev/null | awk -v seg="/${PROVIDER}" '$0 ~ ("CLAUDE_PLUGIN_ROOT=[^ ]*" seg) { print $1 }' | tr '\n' ' ')"
if [ -n "$PRE1$PRE2" ]; then
  check "0 nothing on the host matches the test's unique provider before the run" 1 "matching pids: $PRE1$PRE2"
  echo; echo "channels-reap-own-ancestors: $((N-FAILS))/$N passed"; exit 1
fi

alive() { # a zombie is not alive: it was signalled and only waits to be collected
  local st
  st="$(/bin/ps -o stat= -p "$1" 2>/dev/null | tr -d '[:space:]')"
  [ -n "$st" ] && [ "${st#Z}" = "$st" ]
}

# run_tree <block file> <state|plugin>
# Sets VERDICT, RETURNED (yes/no) and DECOY (reaped/alive/unknown).
run_tree() {
  local block="$1" kind="$2" work fpid dpid i
  work="$(mktemp -d "$SANDBOX/run.XXXXXX")"
  cat > "$work/start.sh" <<ST
#!/usr/bin/env bash
bash "$block"
echo returned > "$work/start.returned"
ST
  cat > "$work/finalizer.sh" <<FIN
#!/usr/bin/env bash
/bin/sleep 300 &
echo \$! > "$work/decoy.pid"
echo \$! >> "$DECOYS"
bash "$work/start.sh"
echo written > "$work/verdict"
FIN
  if [ "$kind" = "state" ]; then
    env TELEGRAM_STATE_DIR="$CHAN_DIR" bash "$work/finalizer.sh" >/dev/null 2>&1 &
  else
    env CLAUDE_PLUGIN_ROOT="$PLUGIN_ROOT" bash "$work/finalizer.sh" >/dev/null 2>&1 &
  fi
  fpid=$!
  wait "$fpid" 2>/dev/null
  VERDICT=no;  [ -f "$work/verdict" ] && VERDICT=yes
  RETURNED=no; [ -f "$work/start.returned" ] && RETURNED=yes
  DECOY=unknown
  dpid="$(cat "$work/decoy.pid" 2>/dev/null)"
  if [ -n "$dpid" ]; then
    DECOY=alive; i=0
    while [ "$i" -lt 30 ]; do
      if ! alive "$dpid"; then DECOY=reaped; break; fi
      /bin/sleep 0.1; i=$((i+1))
    done
    kill -KILL "$dpid" 2>/dev/null
  fi
}

# ---- controls: without the filter, the pass kills the stand-in --------------
run_tree "$SANDBOX/block-no-pass1.sh" state;  C1="$VERDICT"
run_tree "$SANDBOX/block-no-pass2.sh" plugin; C2="$VERDICT"
if [ "$C1" = "yes" ] || [ "$C2" = "yes" ]; then
  echo "SKIP (control unmet): without its filter the reap pass did not kill the stand-in here (first pass verdict=$C1, second pass verdict=$C2), so ps does not show a bash process's environment on this platform and the guard cannot be measured"
  exit 77
fi
echo "CONTROL  first pass, filter removed: the stand-in is killed, no verdict"
echo "CONTROL  second pass, filter removed: the stand-in is killed, no verdict"

# ---- the guard, first pass (the state dir in the environment) ---------------
run_tree "$SANDBOX/block.sh" state
[ "$VERDICT" = "yes" ];  check "1a first pass: the finalizer stand-in survives and writes the verdict" "$?"
[ "$RETURNED" = "yes" ]; check "1b first pass: the start.sh stand-in returns" "$?"
[ "$DECOY" = "reaped" ]; check "1c first pass: the process that is not an ancestor is still reaped" "$?" "decoy: $DECOY"

# ---- the guard, second pass (the plugin root in the environment) ------------
run_tree "$SANDBOX/block.sh" plugin
[ "$VERDICT" = "yes" ];  check "2a second pass: the finalizer stand-in survives and writes the verdict" "$?"
[ "$RETURNED" = "yes" ]; check "2b second pass: the start.sh stand-in returns" "$?"
[ "$DECOY" = "reaped" ]; check "2c second pass: the process that is not an ancestor is still reaped" "$?" "decoy: $DECOY"

# ---- each pass has its OWN filter -------------------------------------------
# The first pass's filter does not cover the second pass, and the other way round.
run_tree "$SANDBOX/block-no-pass2.sh" state
[ "$VERDICT" = "yes" ]; check "3a the first pass is guarded by its own filter" "$?"
run_tree "$SANDBOX/block-no-pass1.sh" plugin
[ "$VERDICT" = "yes" ]; check "3b the second pass is guarded by its own filter" "$?"

echo
echo "channels-reap-own-ancestors: $((N-FAILS))/$N passed"
[ "$FAILS" = "0" ]
