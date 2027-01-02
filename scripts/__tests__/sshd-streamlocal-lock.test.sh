#!/usr/bin/env bash
# BRIDGESSHDSTREAMLOCAL1207: scripts/sshd-streamlocal-lock.sh on a throwaway root (SL_ROOT) with a stub sshd and a fake
# listener (a process that rewrites its pidfile on SIGHUP, as sshd does). Pins the exact drop-in, the idempotence of a
# second run, every path that takes the drop-in back, the stops that write nothing, and the reload check. The real sshd
# (8.9 and 9.6, a live unix-socket forward, the dashboard tunnel) is measured in a throwaway container (the card); this
# test never touches the machine it runs on.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../sshd-streamlocal-lock.sh"
T="$(mktemp -d)"
LISTENER=""
stop_listener() { if [ -n "$LISTENER" ]; then kill "$LISTENER" 2>/dev/null; wait "$LISTENER" 2>/dev/null; fi; LISTENER=""; }
cleanup() { stop_listener; rm -rf "$T"; }
trap cleanup EXIT
pass=0; failn=0
ok() { pass=$((pass+1)); printf 'ok   %s\n' "$1"; }
bad() { failn=$((failn+1)); printf 'FAIL %s\n' "$1"; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi }

ME="$(id -un)"
BIN="$T/bin"; mkdir -p "$BIN"
cat > "$BIN/sshd" <<'EOF'
#!/usr/bin/env bash
# -t: rc STUB_T_RC. -T: the pidfile, plus for -C user=U,..,addr=A the effective AllowStreamLocalForwarding:
# STUB_NOKEYS=1: without -h, -t and -T refuse as a Mac's sshd does before its first login (no host keys).
# STUB_EARLY (an earlier Match block's value, any address), STUB_OUTSIDE (only for 198.51.100.7), else local when our
# drop-in for U is in place and the main file reads the folder, else yes. STUB_T_FAIL=1: -T exits 255.
echo "sshd $*" >> "$SL_ROOT/../calls.log"
if [ "${STUB_NOKEYS:-0}" = 1 ]; then
  case " $* " in *" -h "*) ;; *) echo "sshd: no hostkeys available -- exiting." >&2; exit 1 ;; esac
fi
case "$1" in
  -t) [ -z "${STUB_T_SAY:-}" ] || echo "$STUB_T_SAY" >&2; exit "${STUB_T_RC:-0}" ;;
  -T)
    [ "${STUB_T_FAIL:-0}" = 1 ] && exit 255
    echo "port 22"
    if [ "${2:-}" = -C ]; then
      u="$(printf '%s' "$3" | sed -n 's/.*user=\([^,]*\).*/\1/p')"; a="$(printf '%s' "$3" | sed -n 's/.*addr=\([^,]*\).*/\1/p')"
      v=yes
      # as sshd does: "Match User" compares the name as it was typed, "Match Group" asks for the account's groups
      for f in "$SL_ROOT"/etc/ssh/sshd_config.d/00-marveen-streamlocal-*.conf; do
        [ -f "$f" ] || continue
        grep -qxF "Match User $u" "$f" && v=local
        g="$(sed -n 's/^Match Group //p' "$f")"
        [ -n "$g" ] && [ "$(cat "$SL_ROOT/../groups/$g/GroupMembership" 2>/dev/null)" = "$STUB_ME" ] && v=local
      done
      [ -n "${STUB_OPEN_NAME:-}" ] && [ "$u" = "$STUB_OPEN_NAME" ] && v=yes
      [ "$a" = 198.51.100.7 ] && [ -n "${STUB_OUTSIDE:-}" ] && v="$STUB_OUTSIDE"
      [ -n "${STUB_EARLY:-}" ] && v="$STUB_EARLY"
      echo "allowstreamlocalforwarding $v"
    fi
    # many lines after, as the real -T prints: a reader that stops early must not break the run (SIGPIPE, exit 141)
    for i in $(seq 1 3000); do echo "acceptenv LC_$i"; done
    echo "pidfile /run/sshd.pid" ;;
esac
EOF
cat > "$BIN/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >> "$SL_ROOT/../calls.log"
case "$1" in
  is-active) [ "$3" = "${STUB_UNIT:-none}" ] ;;
  reload) [ "$2" = "${STUB_UNIT:-none}" ] && [ -n "$LISTENER_PID" ] && kill -HUP "$LISTENER_PID" ;;
esac
EOF
cat > "$BIN/keygen" <<'EOF'
#!/usr/bin/env bash
echo "keygen $*" >> "$SL_ROOT/../calls.log"
[ "${STUB_KEYGEN_RC:-0}" = 0 ] || exit "$STUB_KEYGEN_RC"
while [ $# -gt 0 ]; do if [ "$1" = -f ]; then echo key > "$2"; fi; shift; done
EOF
# macOS' directory tools on a folder of groups: groups/<name>/<key>. Writes are logged, so "nothing was changed" is seen.
cat > "$BIN/dscl" <<'EOF'
#!/usr/bin/env bash
G="$SL_ROOT/../groups"
[ "${STUB_DSCL_FAIL:-0}" = 0 ] || exit 1
case "$2 $3" in
  "-search /Groups"|"-search /Users")
    [ "${STUB_SEARCH_RC:-0}" = 0 ] || exit 1
    case " ${STUB_USED:-} " in *" ${3#/}:$5 "*) printf 'x\t\tPrimaryGroupID = (\n    %s\n)\n' "$5" ;; esac ;;
  "-list /Groups") echo wheel; echo staff; ls "$G" ;;
  "-read /Users/"*) [ -z "${STUB_NONAMES:-}" ] || exit 1; printf '%s\n' "$STUB_ACCOUNT" ;;
  "-read /Groups/"*)
    n="${3#/Groups/}"
    if [ "$1" = /Search ] && [ "$n" = "${STUB_NETGROUP:-}" ]; then echo "RecordName: $n"; exit 0; fi
    [ -d "$G/$n" ] || exit 56
    if [ -f "$G/$n/$4" ]; then echo "$4: $(cat "$G/$n/$4")"; else echo "No such key: $4"; fi ;;
  "-create /Groups/"*) echo "dscl $*" >> "$SL_ROOT/../dir.log"; echo "$5" > "$G/${3#/Groups/}/$4" ;;
esac
EOF
cat > "$BIN/dseditgroup" <<'EOF'
#!/usr/bin/env bash
echo "dseditgroup $*" >> "$SL_ROOT/../dir.log"
G="$SL_ROOT/../groups"
for n in "$@"; do :; done
case "$2 $5" in
  "create -i") [ "${STUB_CREATE_RC:-0}" = 0 ] || exit 1; mkdir -p "$G/$n"; echo "$6" > "$G/$n/PrimaryGroupID"; echo "$8" > "$G/$n/RealName" ;;
  "edit -a") [ "${STUB_ADD_RC:-0}" = 0 ] || exit 1; echo "$6" > "$G/$n/GroupMembership"; echo "GUID-$6${STUB_ADD_MORE:-}" > "$G/$n/GroupMembers" ;;
  "edit -d") rm -f "$G/$n/GroupMembership" "$G/$n/GroupMembers" ;;
  "delete $n") [ "${STUB_DELETE_RC:-0}" = 0 ] || exit 1; rm -rf "${G:?}/$n" ;;
  *) exit 64 ;;
esac
EOF
cat > "$BIN/dsmemberutil" <<'EOF'
#!/usr/bin/env bash
echo "GUID-$3"
EOF
# id, for the names of the account: alias.example and Full Name are this account's, anything else is asked for real.
cat > "$BIN/id" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  "-u -- ${STUB_STRANGER:-/}") exit 1 ;;
  "-u -- alias.example"|"-u -- Full Name"|"-u -- Solo,Jr") exec /usr/bin/id -u ;;
esac
exec /usr/bin/id "$@"
EOF
chmod +x "$BIN"/*
export SL_DSCL="$BIN/dscl" SL_DSEDIT="$BIN/dseditgroup" SL_DSMEMBER="$BIN/dsmemberutil" STUB_ME="$ME"
mkdir -p "$T/keytmp"
# SL_OS: the cases below are the same on a Mac and on Linux; the macOS ones set Darwin themselves.
export PATH="$BIN:$PATH" SL_SSHD="$BIN/sshd" SL_RELOAD_WAIT=6 SL_OS=Linux SL_KEYGEN="$BIN/keygen" SL_KEYTMP="$T/keytmp"

fresh() { # a new throwaway root with the stock Ubuntu shape: Include at the top, settings after it
  rm -rf "$T/r" "$T/calls.log" "$T/dir.log" "$T/groups"; mkdir "$T/groups"; R="$T/r"; export SL_ROOT="$R"
  mkdir -p "$R/etc/ssh/sshd_config.d" "$R/run"
  printf 'Include /etc/ssh/sshd_config.d/*.conf\nKbdInteractiveAuthentication no\nUsePAM yes\n' > "$R/etc/ssh/sshd_config"
  export SL_OS=Linux
  unset STUB_NOKEYS STUB_KEYGEN_RC STUB_T_SAY STUB_T_RC STUB_EARLY STUB_OUTSIDE STUB_T_FAIL STUB_UNIT
  unset STUB_OPEN_NAME STUB_DSCL_FAIL STUB_NONAMES STUB_NETGROUP STUB_CREATE_RC STUB_ADD_RC STUB_ADD_MORE STUB_DELETE_RC STUB_STRANGER STUB_USED STUB_SEARCH_RC
  export STUB_ACCOUNT="RecordName: $ME alias.example
RealName:
 Full Name"
}
listener() { # $1: rewrite the pidfile on HUP (1) or ignore it (0)
  stop_listener
  if [ "$1" = 1 ]; then
    bash -c 'trap "sleep 0.05; echo \$\$ > \"$0\"" HUP; echo $$ > "$0"; while :; do sleep 0.1; done' "$R/run/sshd.pid" &
  else
    bash -c 'trap "" HUP; echo $$ > "$0"; while :; do sleep 0.1; done' "$R/run/sshd.pid" &
  fi
  LISTENER=$!; export LISTENER_PID=$LISTENER
  for _ in $(seq 1 50); do [ -s "$R/run/sshd.pid" ] && break; sleep 0.05; done
  sleep 0.05
}
run() { out="$(bash "$SCRIPT" "$@" 2>&1)"; rc=$?; }
F() { printf '%s' "$R/etc/ssh/sshd_config.d/00-marveen-streamlocal-$ME.conf"; }
WANT="# Marveen installer (scripts/sshd-streamlocal-lock.sh, BRIDGESSHDSTREAMLOCAL1207): the installer user may not
# open a unix-socket listener here through sshd. Remove only together with the Marveen install.
Match User $ME
    AllowStreamLocalForwarding local
Match all"
mt() { stat -c %y "$1" 2>/dev/null || stat -f %Fm "$1"; }

# --- first run, then a second -------------------------------------------------------------------------------------
fresh; listener 1
run --user "$ME"
check "first run: exit 0" '[ "$rc" = 0 ]'
check "first run: the exact drop-in" '[ "$(cat "$(F)")" = "$WANT" ]'
check "first run: mode 644" '[ "$(stat -c %a "$(F)" 2>/dev/null || stat -f %Lp "$(F)")" = 644 ]'
check "first run: sshd -t ran" 'grep -q "^sshd -t" "$T/calls.log"'
check "first run: asked for a local and an outside address" 'grep -q "addr=127.0.0.1" "$T/calls.log" && grep -q "addr=198.51.100.7" "$T/calls.log"'
check "first run: reload confirmed" 'printf "%s" "$out" | grep -q "sshd reloaded"'
check "first run: no temp file left" '[ -z "$(ls -A "$R/etc/ssh/sshd_config.d" | grep -v "^00-marveen-streamlocal-$ME.conf$")" ]'
p1="$(mt "$R/run/sshd.pid")"; h1="$(cat "$(F)")"
sleep 0.1
run --user "$ME"
check "second run: exit 0, nothing to change" '[ "$rc" = 0 ] && printf "%s" "$out" | grep -q "nothing to change"'
check "second run: drop-in unchanged" '[ "$(cat "$(F)")" = "$h1" ]'
check "second run: no reload" '[ "$(mt "$R/run/sshd.pid")" = "$p1" ]'

# --- sudo caller as the default user ------------------------------------------------------------------------------
fresh; listener 1
out="$(SUDO_USER="$ME" bash "$SCRIPT" 2>&1)"; rc=$?
check "no --user: the sudo caller" '[ "$rc" = 0 ] && [ -f "$(F)" ]'
out="$(SUDO_USER= bash "$SCRIPT" 2>&1)"; rc=$?
check "no --user, no sudo caller: exit 2" '[ "$rc" = 2 ]'

# --- sshd -t rejects: taken back ----------------------------------------------------------------------------------
fresh; listener 1; export STUB_T_RC=1
run --user "$ME"
check "sshd -t rejects: exit 1" '[ "$rc" = 1 ] && printf "%s" "$out" | grep -q "taken back"'
check "sshd -t rejects: no drop-in (none before)" '[ ! -e "$(F)" ]'
printf '# an older one\n' > "$(F)"
run --user "$ME"
check "sshd -t rejects: the older drop-in is back" '[ "$rc" = 1 ] && [ "$(cat "$(F)")" = "# an older one" ]'
check "sshd -t rejects: no reload" '! grep -q "^systemctl reload" "$T/calls.log"'

# --- the effective value is not ours ------------------------------------------------------------------------------
fresh; listener 1; export STUB_EARLY=yes
run --user "$ME"
check "an earlier Match block wins: exit 1, says so" '[ "$rc" = 1 ] && printf "%s" "$out" | grep -q "not local" && printf "%s" "$out" | grep -q "taken back"'
check "an earlier Match block wins: drop-in taken back" '[ ! -e "$(F)" ]'
fresh; listener 1; export STUB_OUTSIDE=all
run --user "$ME"
check "open from an outside address only: exit 1" '[ "$rc" = 1 ] && printf "%s" "$out" | grep -q "198.51.100.7" && [ ! -e "$(F)" ]'
fresh; listener 1; export STUB_T_FAIL=1
run --user "$ME"
check "sshd -T fails (value unknown): exit 1, taken back" '[ "$rc" = 1 ] && [ ! -e "$(F)" ]'
fresh; listener 1; export STUB_EARLY=no
run --user "$ME"
check "a stricter earlier value (no) is accepted" '[ "$rc" = 0 ] && [ -f "$(F)" ]'
fresh; listener 1; printf '# kept\n' > "$(F)"; export STUB_EARLY=yes
run --user "$ME"
check "open with a differing older drop-in: the older one is back" '[ "$rc" = 1 ] && [ "$(cat "$(F)")" = "# kept" ]'

# --- stops that write nothing -------------------------------------------------------------------------------------
fresh; printf 'KbdInteractiveAuthentication no\n' > "$R/etc/ssh/sshd_config"
run --user "$ME"
check "no Include: exit 2, nothing written" '[ "$rc" = 2 ] && [ -z "$(ls -A "$R/etc/ssh/sshd_config.d")" ]'
fresh; printf 'Match User nobody\n  X11Forwarding no\nInclude /etc/ssh/sshd_config.d/*.conf\n' > "$R/etc/ssh/sshd_config"
run --user "$ME"
check "Include only inside a Match block: exit 2" '[ "$rc" = 2 ] && [ -z "$(ls -A "$R/etc/ssh/sshd_config.d")" ]'
fresh; printf '  include   sshd_config.d/*\n' > "$R/etc/ssh/sshd_config"; listener 1
run --user "$ME"
check "a relative, indented, lower-case Include counts" '[ "$rc" = 0 ]'
for n in 'a*' 'a,b' '!root' 'a b' '-x' 'x$(id)' "$(printf 'a\nb')" 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; do
  fresh; run --user "$n"
  check "user name refused: $(printf '%q' "$n")" '[ "$rc" = 2 ] && [ -z "$(ls -A "$R/etc/ssh/sshd_config.d")" ]'
done
fresh; run --user marveen-no-such-user-1207
check "unknown user: exit 2" '[ "$rc" = 2 ] && printf "%s" "$out" | grep -q "no such user"'
fresh; out="$(SL_SSHD="$T/none/sshd" bash "$SCRIPT" --user "$ME" 2>&1)"; rc=$?
check "no sshd on the machine: exit 0, nothing written" '[ "$rc" = 0 ] && printf "%s" "$out" | grep -q "no SSH server" && [ -z "$(ls -A "$R/etc/ssh/sshd_config.d")" ]'

# --- reload paths ---------------------------------------------------------------------------------------------------
fresh; stop_listener
run --user "$ME"
check "no running listener: exit 0, the next start reads it" '[ "$rc" = 0 ] && printf "%s" "$out" | grep -q "next start" && [ -f "$(F)" ]'
fresh; mkdir -p "$R/run/systemd/system"; export STUB_UNIT=ssh
run --user "$ME"
check "a running unit without a pidfile: exit 1, not confirmed" '[ "$rc" = 1 ] && printf "%s" "$out" | grep -q "cannot be confirmed"'
fresh; mkdir -p "$R/run/systemd/system"; listener 1; export STUB_UNIT=sshd
run --user "$ME"
check "systemd: reloaded through the unit, confirmed" '[ "$rc" = 0 ] && grep -q "^systemctl reload sshd" "$T/calls.log" && printf "%s" "$out" | grep -q "sshd reloaded"'
fresh; listener 0
run --user "$ME"
check "the daemon does not rewrite its pidfile: exit 1, drop-in stays (valid)" '[ "$rc" = 1 ] && printf "%s" "$out" | grep -q "did not confirm" && [ -f "$(F)" ]'

# --- macOS (BRIDGESSHDSTREAMLOCALMAC1207) ----------------------------------------------------------------------------
mac() { fresh; stop_listener; export SL_OS=Darwin; printf 'Include /etc/ssh/sshd_config.d/*\n' > "$R/etc/ssh/sshd_config"; }
GRP="_marveen_sl_$(id -u)"
MACWANT="${WANT/Match User $ME/Match Group $GRP}"
groups_now() { ls -A "$T/groups"; }
no_dir_write() { [ ! -e "$T/dir.log" ]; }
keys_left() { ls -A "$T/keytmp"; }
mac
run --user "$ME"
check "macOS: exit 0, the exact drop-in, the next connection reads it" '[ "$rc" = 0 ] && [ "$(cat "$(F)")" = "$MACWANT" ] && printf "%s" "$out" | grep -q "a fresh sshd for every connection"'
check "macOS: host keys are there, no throwaway key" '! grep -q "^keygen" "$T/calls.log" && ! grep -q -- " -h " "$T/calls.log"'
run --user "$ME"
check "macOS: a second run changes nothing" '[ "$rc" = 0 ] && printf "%s" "$out" | grep -q "nothing to change"'

# the group
mac
run --user "$ME"
check "macOS: the group is ours, hidden, and the user is its only member" '[ "$(groups_now)" = "$GRP" ] && [ "$(cat "$T/groups/$GRP/RealName")" = Marveen-sshd-streamlocal ] && [ "$(cat "$T/groups/$GRP/IsHidden")" = 1 ] && [ "$(cat "$T/groups/$GRP/GroupMembership")" = "$ME" ]'
for n in "$ME" "$(printf %s "$ME" | tr "[:lower:]" "[:upper:]")" alias.example "Full Name"; do
  check "macOS: asked for the name $n, both addresses" 'grep -qF "user=$n,host=localhost,addr=127.0.0.1" "$T/calls.log" && grep -qF "user=$n,host=outside,addr=198.51.100.7" "$T/calls.log"'
done
rm -f "$T/dir.log"
run --user "$ME"
check "macOS: a second run does not touch the group" '[ "$rc" = 0 ] && no_dir_write'
for n in "$(printf %s "$ME" | tr "[:lower:]" "[:upper:]")" alias.example "Full Name"; do
  mac; export STUB_OPEN_NAME="$n"
  run --user "$ME"
  check "macOS: open for the name $n only: exit 1, drop-in and group taken back" '[ "$rc" = 1 ] && printf "%s" "$out" | grep -qF "for $n (from" && [ ! -e "$(F)" ] && [ -z "$(groups_now)" ]'
done
mac; export STUB_ACCOUNT="RecordName: $ME
RealName: Solo,Jr"
run --user "$ME"
check "macOS: a name with a comma is not asked about, the rest is" '[ "$rc" = 0 ] && ! grep -q "Solo" "$T/calls.log"'
mac; export STUB_STRANGER=alias.example STUB_OPEN_NAME=alias.example
run --user "$ME"
check "macOS: a name that leads to no account is not asked about" '[ "$rc" = 0 ] && ! grep -q "user=alias.example" "$T/calls.log"'
mac
run --user "$ME"
check "macOS: the group has a number of its own" '[ "$(cat "$T/groups/$GRP/PrimaryGroupID")" = 58200 ]'
mac; export STUB_USED="Groups:58200 Users:58201"
run --user "$ME"
check "macOS: a number a group or a user has is left out" '[ "$rc" = 0 ] && [ "$(cat "$T/groups/$GRP/PrimaryGroupID")" = 58202 ]'
mac; export STUB_SEARCH_RC=1
run --user "$ME"
check "macOS: used numbers cannot be read: exit 1, nothing made" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && no_dir_write'
mac; export STUB_NONAMES=1
run --user "$ME"
check "macOS: the names cannot be read: exit 1, nothing made" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && no_dir_write'
mac; export STUB_T_RC=1
run --user "$ME"
check "macOS: sshd -t rejects: the group is gone too" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && [ -z "$(groups_now)" ]'
mac; export STUB_T_RC=1 STUB_DELETE_RC=1
run --user "$ME"
check "macOS: the group cannot be taken back: said" '[ "$rc" = 1 ] && printf "%s" "$out" | grep -q "group $GRP could not be taken back"'
mac; export STUB_CREATE_RC=1
run --user "$ME"
check "macOS: the group cannot be made: exit 1, no drop-in" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && [ -z "$(groups_now)" ]'
mac; export STUB_ADD_RC=1
run --user "$ME"
check "macOS: the user cannot be added: exit 1, no drop-in, no group" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && [ -z "$(groups_now)" ]'
mac; export STUB_ADD_MORE=" GUID-x"
run --user "$ME"
check "macOS: the record is not what was asked for: exit 1, no drop-in, no group" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && [ -z "$(groups_now)" ]'
grp() { mkdir "$T/groups/$GRP"; while [ $# -gt 0 ]; do printf '%s\n' "$2" > "$T/groups/$GRP/$1"; shift 2; done; }
kept() { [ "$rc" = 1 ] && [ ! -e "$(F)" ] && no_dir_write && [ "$(groups_now)" = "$GRP" ]; }
mac; grp RealName x GroupMembership "$ME" GroupMembers "GUID-$ME"
run --user "$ME"
check "macOS: a group of that name made by someone else: exit 1, not touched" 'kept && printf "%s" "$out" | grep -q "did not make"'
mac; export STUB_NETGROUP="$GRP"
run --user "$ME"
check "macOS: a group of that name in another directory: exit 1, nothing made" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && no_dir_write'
mac; grp RealName Marveen-sshd-streamlocal GroupMembership "$ME other" GroupMembers "GUID-$ME GUID-other"
run --user "$ME"
check "macOS: our group with another member: exit 1, not touched" 'kept && printf "%s" "$out" | grep -q "another member"'
mac; grp RealName Marveen-sshd-streamlocal GroupMembership "$ME" GroupMembers "GUID-$ME" NestedGroups GUID-g
run --user "$ME"
check "macOS: our group with a group in it: exit 1, not touched" 'kept'
mac; export STUB_DSCL_FAIL=1
run --user "$ME"
check "macOS: the directory gives no answer: exit 1, nothing made" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && no_dir_write'
mac; grp RealName Marveen-sshd-streamlocal
run --user "$ME"
check "macOS: our group without a member: the user is put in, the group is not made again" '[ "$rc" = 0 ] && [ "$(cat "$T/groups/$GRP/GroupMembership")" = "$ME" ] && ! grep -q "create" "$T/dir.log"'
mac; grp RealName Marveen-sshd-streamlocal; export STUB_EARLY=yes
run --user "$ME"
check "macOS: the same, then an open answer: only the member is taken out" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && [ "$(groups_now)" = "$GRP" ] && [ ! -e "$T/groups/$GRP/GroupMembership" ]'

# --check: a question, never a write
mac
run --check --user "$ME"
check "--check: nothing there yet: not 0, nothing written" '[ "$rc" = 3 ] && [ ! -e "$(F)" ] && no_dir_write'
run --user "$ME"; rm -f "$T/dir.log"; h1="$(mt "$(F)")"
run --check --user "$ME"
check "--check: all in place: 0, nothing written" '[ "$rc" = 0 ] && no_dir_write && [ "$(mt "$(F)")" = "$h1" ]'
export STUB_NOKEYS=1
run --check --user "$ME"
check "--check: host keys it cannot read: a throwaway key, gone afterwards" '[ "$rc" = 0 ] && [ -z "$(keys_left)" ]'
export STUB_OPEN_NAME="Full Name"
run --check --user "$ME"
check "--check: open for one name: not 0" '[ "$rc" = 3 ]'
unset STUB_OPEN_NAME; export STUB_OUTSIDE=yes
run --check --user "$ME"
check "--check: open from outside only: not 0" '[ "$rc" = 3 ]'
unset STUB_OUTSIDE; export STUB_T_FAIL=1
run --check --user "$ME"
check "--check: sshd gives no answer: not 0" '[ "$rc" = 3 ]'
unset STUB_T_FAIL; echo "$ME other" > "$T/groups/$GRP/GroupMembership"
export STUB_EARLY=local
run --check --user "$ME"
check "--check: another member in the group: not 0" '[ "$rc" = 3 ]'
echo "$ME" > "$T/groups/$GRP/GroupMembership"; echo '# more' >> "$(F)"
run --check --user "$ME"
check "--check: the drop-in is not letter for letter ours: not 0" '[ "$rc" = 3 ]'
fresh
run --check --user "$ME"
check "--check on Linux: refused, exit 2" '[ "$rc" = 2 ]'
fresh; listener 1
run --user "$ME"
check "Linux: no group is made or asked about" '[ "$rc" = 0 ] && no_dir_write && [ "$(cat "$(F)")" = "$WANT" ]'
mac; export STUB_NOKEYS=1
run --user "$ME"
check "macOS, no host keys yet: exit 0, the exact drop-in" '[ "$rc" = 0 ] && [ "$(cat "$(F)")" = "$MACWANT" ]'
check "macOS, no host keys yet: a throwaway key, gone afterwards" 'grep -q "^keygen .*$T/keytmp/" "$T/calls.log" && [ -z "$(keys_left)" ]'
check "macOS, no host keys yet: none was put into /etc/ssh" '[ "$(ls -A "$R/etc/ssh" | tr "\n" " ")" = "sshd_config sshd_config.d " ]'
mac; export STUB_NOKEYS=1 STUB_KEYGEN_RC=1
run --user "$ME"
check "macOS, the throwaway key cannot be made: exit 1, nothing written, no key left" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && [ -z "$(keys_left)" ]'
mac; export STUB_NOKEYS=1 STUB_EARLY=yes
run --user "$ME"
check "macOS, no host keys, an earlier block wins: taken back, no key left" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && [ -z "$(keys_left)" ]'
mac; export STUB_T_RC=1 STUB_T_SAY="Bad configuration option: x"
run --user "$ME"
check "macOS, sshd -t rejects for another reason: taken back, no throwaway key" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && ! grep -q "^keygen" "$T/calls.log" && printf "%s" "$out" | grep -q "Bad configuration option"'
mac; listener 1
run --user "$ME"
check "macOS with an sshd of its own (a pidfile): reloaded and confirmed" '[ "$rc" = 0 ] && printf "%s" "$out" | grep -q "sshd reloaded"'
fresh; stop_listener; export STUB_NOKEYS=1
run --user "$ME"
check "Linux without host keys: still refused, no throwaway key" '[ "$rc" = 1 ] && [ ! -e "$(F)" ] && ! grep -q "^keygen" "$T/calls.log"'

printf '\n%d passed, %d failed\n' "$pass" "$failn"
[ "$failn" = 0 ]
