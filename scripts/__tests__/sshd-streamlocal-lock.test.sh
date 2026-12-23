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
      [ -f "$SL_ROOT/etc/ssh/sshd_config.d/00-marveen-streamlocal-$u.conf" ] && v=local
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
chmod +x "$BIN/sshd" "$BIN/systemctl" "$BIN/keygen"
mkdir -p "$T/keytmp"
# SL_OS: the cases below are the same on a Mac and on Linux; the macOS ones set Darwin themselves.
export PATH="$BIN:$PATH" SL_SSHD="$BIN/sshd" SL_RELOAD_WAIT=6 SL_OS=Linux SL_KEYGEN="$BIN/keygen" SL_KEYTMP="$T/keytmp"

fresh() { # a new throwaway root with the stock Ubuntu shape: Include at the top, settings after it
  rm -rf "$T/r" "$T/calls.log"; R="$T/r"; export SL_ROOT="$R"
  mkdir -p "$R/etc/ssh/sshd_config.d" "$R/run"
  printf 'Include /etc/ssh/sshd_config.d/*.conf\nKbdInteractiveAuthentication no\nUsePAM yes\n' > "$R/etc/ssh/sshd_config"
  export SL_OS=Linux
  unset STUB_NOKEYS STUB_KEYGEN_RC STUB_T_SAY STUB_T_RC STUB_EARLY STUB_OUTSIDE STUB_T_FAIL STUB_UNIT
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
keys_left() { ls -A "$T/keytmp"; }
mac
run --user "$ME"
check "macOS: exit 0, the exact drop-in, the next connection reads it" '[ "$rc" = 0 ] && [ "$(cat "$(F)")" = "$WANT" ] && printf "%s" "$out" | grep -q "a fresh sshd for every connection"'
check "macOS: host keys are there, no throwaway key" '! grep -q "^keygen" "$T/calls.log" && ! grep -q -- " -h " "$T/calls.log"'
run --user "$ME"
check "macOS: a second run changes nothing" '[ "$rc" = 0 ] && printf "%s" "$out" | grep -q "nothing to change"'
mac; export STUB_NOKEYS=1
run --user "$ME"
check "macOS, no host keys yet: exit 0, the exact drop-in" '[ "$rc" = 0 ] && [ "$(cat "$(F)")" = "$WANT" ]'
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
