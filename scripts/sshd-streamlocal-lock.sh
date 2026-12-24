#!/usr/bin/env bash
# BRIDGESSHDSTREAMLOCAL1207: the installer user may not open a unix-socket listener on this machine through sshd
# (a remote "ssh -R /path:..." forward). This writes one drop-in that sets AllowStreamLocalForwarding to "local" for
# the installer user only, no other user is touched:
#
#   Match User <user>
#       AllowStreamLocalForwarding local
#   Match all
#
# Run as root. Idempotent: a second run changes nothing and says so. The same discipline as docker/host-hardening.sh:
#   1. the main config must really read sshd_config.d (an Include line before any Match block); else it stops and
#      writes nothing anywhere;
#   2. after the write, sshd -t; a rejected config takes the drop-in back (the old file, or none) and stops;
#   3. the effective value, as sshd itself sees it (sshd -T -C for the user): sshd takes the FIRST value it reads, so an
#      earlier file or Match block can win over ours. Anything but local/no takes the drop-in back and says so;
#   4. a reload of the running sshd, then a live check that the daemon read it (its pidfile is rewritten on a reload,
#      so it must change after the signal). No running listener: the next start reads it, and it says so.
#
# macOS (BRIDGESSHDSTREAMLOCALMAC1207, measured in a 15.7.7 VM): launchd starts a fresh sshd for every connection, there
# is no listener process and no pidfile, so nothing is reloaded and the next connection reads the drop-in. A connection
# that is already open keeps the old setting until it ends. A Mac whose Remote Login was never used has no host keys
# yet, and sshd -t and -T refuse to answer without one: a throwaway key is used for the questions only.
# On macOS the block is "Match Group _marveen_sl_<uid>": a hidden local group, made here, whose only member is the user.
# It has no password and grants nothing. A group of that name that this script did not make, or that has any other
# member, is left alone and the step stops. A failed check takes back what this run made, the group included.
# Taking it all back by hand on macOS:
#   sudo rm /etc/ssh/sshd_config.d/00-marveen-streamlocal-<user>.conf
#   sudo /usr/sbin/dseditgroup -o delete -n . _marveen_sl_<uid>
#
# Usage: sudo bash sshd-streamlocal-lock.sh --user <name>      (default: the sudo caller)
#        bash sshd-streamlocal-lock.sh --check --user <name>   (macOS, no root: exit 0 when all of it is in place and
#        sshd answers local or no, else not 0; writes nothing)
# Exit: 0 done (or nothing to do), 1 a step failed (said which; the old state stays), 2 it could not start (not root,
# no or bad user, sshd_config does not read sshd_config.d); nothing was changed.
# SL_ROOT is a path prefix for the tests (scripts/__tests__/sshd-streamlocal-lock.test.sh); empty on a real host.
# install-macos.sh carries this file embedded, byte for byte (a test holds the two equal): change both together.
set -euo pipefail
set -f

R="${SL_ROOT:-}"
SSHD="${SL_SSHD:-/usr/sbin/sshd}"
OS="${SL_OS:-$(uname -s)}"
MAIN="$R/etc/ssh/sshd_config"
DIR="$R/etc/ssh/sshd_config.d"
say() { printf '%s\n' "$*"; }
fail() { printf 'sshd-streamlocal-lock: %s\n' "$*" >&2; exit 1; }
stop() { printf 'sshd-streamlocal-lock: %s\n' "$*" >&2; exit 2; }

U=""; CHECK=0
while [ $# -gt 0 ]; do
  case "$1" in
    --user) [ $# -ge 2 ] || stop "--user needs a name"; U="$2"; shift 2 ;;
    --check) CHECK=1; shift ;;
    -h|--help) sed -n '2,37p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) stop "unknown option: $1" ;;
  esac
done
[ -n "$U" ] || U="${SUDO_USER:-}"
[ -n "$U" ] || stop "no user: run it with --user <name> (the user the Marveen installer runs as)"
if [ "$CHECK" = 1 ] && [ "$OS" != Darwin ]; then stop "--check is for macOS"; fi
if [ -z "$R" ] && [ "$CHECK" = 0 ] && [ "$(id -u)" != 0 ]; then
  stop "run it as root (sudo bash sshd-streamlocal-lock.sh --user $U)"
fi
# The name goes into sshd's Match line, where * ? ! , and white space are pattern syntax: only a plain login name is
# written, and it must be a real user of this machine.
plain() { [[ "$U" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$ ]] || stop "not a plain user name, nothing was written: $(printf '%q' "$U")"; }
plain
id -u -- "$U" >/dev/null 2>&1 || stop "no such user on this machine: $U"
WHO="User $U"; GRP=""
if [ "$OS" = Darwin ]; then
  U="$(id -un -- "$U")"; plain   # the account's own short name, however it was given
  GRP="_marveen_sl_$(id -u -- "$U")"; WHO="Group $GRP"
fi

if [ ! -x "$SSHD" ]; then
  say "sshd-streamlocal-lock: no SSH server on this machine ($SSHD); nothing to do."
  exit 0
fi

# --- 1. does sshd read the drop-in folder? ------------------------------------------------------------------------
# An Include of sshd_config.d before the first Match line (inside a Match block it would only count for that block).
[ -f "$MAIN" ] || stop "$MAIN is missing; nothing was written"
if ! awk '
  { sub(/^[ \t]+/, "") }
  tolower($1) == "match" { exit 1 }
  tolower($1) == "include" { for (i = 2; i <= NF; i++) if ($i ~ /^(\/etc\/ssh\/)?sshd_config\.d\/\*(\.conf)?$/) { found = 1; exit 0 } }
  END { exit found ? 0 : 1 }' "$MAIN"; then
  stop "/etc/ssh/sshd_config does not read /etc/ssh/sshd_config.d/ (no Include line before the first Match block); nothing was written. Add this line near the top of /etc/ssh/sshd_config, then run this again:
    Include /etc/ssh/sshd_config.d/*.conf"
fi

# --- the questions to sshd ----------------------------------------------------------------------------------------
# One way out for everything: take back the drop-in and the group if they are not proven yet, and remove the throwaway
# key. gundo: "group" when this run made the group, "member" when it only added the user to a group of ours.
undo=0; had=0; old=""; KEYDIR=""; gundo=""
cleanup() {
  if [ "$undo" = 1 ]; then
    if [ "$had" = 1 ]; then printf '%s\n' "$old" > "$FILE"; else rm -f "$FILE"; fi
  fi
  case "$gundo" in
    group) "$DSEDIT" -o delete -n . "$GRP" >/dev/null 2>&1 || true
      [ "$(grp_state)" = absent ] || printf 'sshd-streamlocal-lock: the group %s could not be taken back\n' "$GRP" >&2 ;;
    member) "$DSEDIT" -o edit -n . -d "$U" -t user "$GRP" >/dev/null 2>&1 || true
      [ "$(grp_state)" = empty ] || printf 'sshd-streamlocal-lock: %s could not be taken out of the group %s again\n' "$U" "$GRP" >&2 ;;
  esac
  if [ -n "$KEYDIR" ]; then rm -rf "$KEYDIR"; fi
}
trap cleanup EXIT
HK=""
ask() { "$SSHD" "$@" ${HK:+-h "$HK"}; }
if [ "$OS" = Darwin ]; then
  first="$("$SSHD" -t 2>&1)" || case "$first" in
    *"no hostkeys available"*)
      # /private/tmp is sticky: nobody but root can swap a directory root made there.
      KEYDIR="$(mktemp -d "${SL_KEYTMP:-/private/tmp}/marveen-sshd-key.XXXXXX")"
      "${SL_KEYGEN:-/usr/bin/ssh-keygen}" -q -t ed25519 -N '' -f "$KEYDIR/key" </dev/null >/dev/null 2>&1 \
        || fail "this Mac has no SSH host keys yet, and a throwaway one for the check could not be made; nothing was written"
      HK="$KEYDIR/key" ;;
  esac
fi

# --- the macOS group and the names of the account -------------------------------------------------------------------
DSCL="${SL_DSCL:-/usr/bin/dscl}"; DSEDIT="${SL_DSEDIT:-/usr/sbin/dseditgroup}"; DSMEMBER="${SL_DSMEMBER:-/usr/bin/dsmemberutil}"
GMARK=Marveen-sshd-streamlocal
grp_get() { "$DSCL" . -read "/Groups/$GRP" "$1" 2>/dev/null || true; }
# absent; ok (ours, the user is its only member); empty (ours, no member); others (ours, but not only the user);
# foreign (not made here); unreadable
grp_state() {
  local list guid m g
  list="$("$DSCL" . -list /Groups 2>/dev/null)" && [ -n "$list" ] || { echo unreadable; return 0; }
  if ! grep -qixF -- "$GRP" <<<"$list"; then
    if "$DSCL" /Search -read "/Groups/$GRP" RecordName >/dev/null 2>&1; then echo foreign; else echo absent; fi
    return 0
  fi
  [ "$(grp_get RealName)" = "RealName: $GMARK" ] || { echo foreign; return 0; }
  case "$(grp_get NestedGroups)" in NestedGroups:*) echo others; return 0 ;; esac
  guid="$("$DSMEMBER" getuuid -U "$U" 2>/dev/null)" && [ -n "$guid" ] || { echo unreadable; return 0; }
  m="$(grp_get GroupMembership)"; g="$(grp_get GroupMembers)"
  case "$m" in GroupMembership:*) ;; *) m="" ;; esac
  case "$g" in GroupMembers:*) ;; *) g="" ;; esac
  if [ -z "$m$g" ]; then echo empty
  elif [ "$m" = "GroupMembership: $U" ] && [ "$g" = "GroupMembers: $guid" ]; then echo ok
  else echo others; fi
}
# A number no group has and no user has as the main group, in any directory: a used one would open that group's files.
free_gid() {
  local i k hit
  for i in $(seq 58200 58299); do
    for k in Groups Users; do
      hit="$("$DSCL" /Search -search "/$k" PrimaryGroupID "$i" 2>/dev/null)" || return 1
      [ -z "$hit" ] || continue 2
    done
    printf '%s\n' "$i"; return 0
  done
  return 1
}
# Every name macOS knows the account by, one per line: the short name and its upper case always, the others when they
# lead to this account (sshd answers with the open default for a name it does not know). dscl prints one value on the
# key's line, and values with a space in them on lines of their own.
mac_names() {
  local raw uid n
  uid="$(id -u -- "$U")"
  raw="$("$DSCL" /Search -read "/Users/$U" RecordName RealName 2>/dev/null)" && [ -n "$raw" ] || return 1
  { printf '%s\n' "$U"; printf '%s\n' "$U" | tr '[:lower:]' '[:upper:]'
    printf '%s\n' "$raw" | awk '
      /^RecordName:/ { on = 1; for (i = 2; i <= NF; i++) print $i; next }
      /^RealName:/ { on = 1; sub(/^RealName: ?/, ""); if ($0 != "") print; next }
      /^ / { if (on) { sub(/^ /, ""); if ($0 != "") print }; next }
      { on = 0 }' | while IFS= read -r n; do
        if [ "$(id -u -- "$n" 2>/dev/null)" = "$uid" ]; then printf '%s\n' "$n"; fi
      done
  } | awk '!seen[$0]++'
}
NAMES=("$U")
if [ "$OS" = Darwin ]; then
  list="$(mac_names)" || fail "the names of the account $U could not be read; nothing was written"
  NAMES=()
  while IFS= read -r n; do NAMES+=("$n"); done <<<"$list"
fi

# --- 2. the drop-in -----------------------------------------------------------------------------------------------
# 00-: read before the distribution's own files (50-cloud-init.conf and the like); sshd takes the first value.
FILE="$DIR/00-marveen-streamlocal-$U.conf"
text="# Marveen installer (scripts/sshd-streamlocal-lock.sh, BRIDGESSHDSTREAMLOCAL1207): the installer user may not
# open a unix-socket listener here through sshd. Remove only together with the Marveen install.
Match $WHO
    AllowStreamLocalForwarding local
Match all"
# sshd's output is taken whole first: an awk that stops at the first match closes the pipe, sshd gets SIGPIPE, and
# under pipefail that ended the whole run right after the write (measured on 8.9, exit 141).
key_of() { awk -v k="$1" '$1 == k && !seen { print $2; seen = 1 }'; }
eff() { local out; out="$(ask -T -C "user=$1,host=$3,addr=$2" 2>/dev/null)" || out=""; printf '%s\n' "$out" | key_of allowstreamlocalforwarding; }
# Is it local or no for every name, from a local and an outside address? An earlier Match Address block could open it for
# some addresses (an address list cannot be asked in full; stated in the card). sshd -C splits at commas, so a name with
# one cannot be asked about. The first open answer stays in BAD_N, BAD_A and BAD_V.
all_closed() {
  local n a
  for n in "${NAMES[@]}"; do
    case "$n" in *,*) continue ;; esac
    for a in "127.0.0.1 localhost" "198.51.100.7 outside"; do
      BAD_V="$(eff "$n" ${a})"
      case "$BAD_V" in local|no) ;; *) BAD_N="$n"; BAD_A="${a%% *}"; return 1 ;; esac
    done
  done
}

gchanged=0
if [ "$OS" = Darwin ]; then
  state="$(grp_state)"
  if [ "$CHECK" = 1 ]; then
    if [ "$state" = ok ] && [ -f "$FILE" ] && [ "$(cat "$FILE")" = "$text" ] && all_closed; then exit 0; fi
    exit 3
  fi
  case "$state" in
    ok) say "= the group is in place: $GRP" ;;
    absent|empty)
      gchanged=1
      if [ "$state" = absent ]; then
        gid="$(free_gid)" || fail "no free group number was found; nothing was changed"
        gundo=group
        "$DSEDIT" -o create -n . -i "$gid" -r "$GMARK" "$GRP" >/dev/null 2>&1 && "$DSCL" . -create "/Groups/$GRP" IsHidden 1 >/dev/null 2>&1 \
          || fail "the group $GRP could not be made; nothing was changed"
      else
        gundo=member
      fi
      "$DSEDIT" -o edit -n . -a "$U" -t user "$GRP" >/dev/null 2>&1 || fail "$U could not be put into the group $GRP; nothing was changed"
      [ "$(grp_state)" = ok ] || fail "the group $GRP does not have $U as its only member; nothing was changed" ;;
    foreign) fail "there is a group $GRP that this script did not make; nothing was changed" ;;
    others) fail "the group $GRP has another member than $U; nothing was changed" ;;
    *) fail "the groups of this Mac could not be read; nothing was changed" ;;
  esac
fi

changed=0
if [ -f "$FILE" ] && [ "$(cat "$FILE")" = "$text" ]; then
  say "= the drop-in is in place: ${FILE#"$R"}"
else
  if [ -f "$FILE" ]; then had=1; old="$(cat "$FILE")"; fi
  mkdir -p "$DIR"
  tmp="$(mktemp "$DIR/.marveen-streamlocal.XXXXXX")"
  printf '%s\n' "$text" > "$tmp"
  chmod 644 "$tmp"
  # Until the checks below pass, any way out (a failed check, an unexpected error) takes the drop-in back.
  undo=1
  mv -f "$tmp" "$FILE"
  if ! ask -t >/dev/null 2>&1; then
    err="$(ask -t 2>&1 | head -3 || true)"
    fail "sshd -t rejected the config; the drop-in was taken back, sshd is unchanged. sshd said: $err"
  fi
  changed=1
fi

# --- 3. the effective value, as sshd sees it ------------------------------------------------------------------------
if ! all_closed; then
  took=""
  if [ "$gchanged" = 1 ]; then took=" The group was taken back."; fi
  if [ "$changed" = 1 ]; then took="$took The drop-in was taken back."; fi
  fail "for $BAD_N (from $BAD_A) sshd's effective AllowStreamLocalForwarding is '${BAD_V:-unknown}', not local: an earlier line of sshd_config or an earlier sshd_config.d file (or Match block) sets it, and sshd takes the first value.${took} See: sshd -T -C user=$BAD_N,host=x,addr=$BAD_A"
fi
undo=0; gundo=""
say "= sshd's effective value for $U: $(eff "$U" 127.0.0.1 localhost)"

# --- 4. reload and live check -------------------------------------------------------------------------------------
all="$(ask -T 2>/dev/null)" || all=""
pidfile="$R$(printf '%s\n' "$all" | key_of pidfile)"
running_pid=""
if [ -n "$pidfile" ] && [ -f "$pidfile" ]; then
  p="$(head -1 "$pidfile" 2>/dev/null || true)"
  if [[ "$p" =~ ^[0-9]+$ ]] && kill -0 "$p" 2>/dev/null; then running_pid="$p"; fi
fi
unit=""
if [ -d "$R/run/systemd/system" ] && command -v systemctl >/dev/null 2>&1; then
  for u in ssh sshd; do systemctl is-active --quiet "$u" 2>/dev/null && { unit="$u"; break; }; done
fi
if [ -z "$running_pid" ] && [ -n "$unit" ]; then
  # A listener writes its pidfile (sshd -D too); a running unit without one cannot be confirmed either way.
  fail "the drop-in is valid and in place, but $unit.service runs without the pidfile ${pidfile#"$R"}, so the reload cannot be confirmed; reload it by hand: systemctl reload $unit"
fi
if [ -z "$running_pid" ]; then
  if [ "$OS" = Darwin ]; then
    say "= macOS starts a fresh sshd for every connection: the next one reads the drop-in, an open one keeps its old setting until it ends."
  else
    say "= no running sshd listener (pidfile ${pidfile#"$R"}); the next start of sshd reads the drop-in."
  fi
  [ "$changed$gchanged" != 00 ] && say "sshd-streamlocal-lock: drop-in written." || say "sshd-streamlocal-lock: nothing to change."
  exit 0
fi
# find -newer compares the full timestamps (bash 3/4 -nt compares whole seconds and reloaded again in the same second).
if [ "$changed" = 0 ] && [ -n "$(find "$pidfile" -newer "$FILE" 2>/dev/null)" ]; then
  say "= the running sshd (pid $running_pid) was reloaded after the drop-in was written"
  say "sshd-streamlocal-lock: nothing to change."
  exit 0
fi
# A reload rewrites the pidfile (the PID stays, measured on 8.9 and 9.6): a pidfile rewritten after the signal means the
# daemon read the configuration again, drop-in included. Compared as stat's full time, not with -nt: two writes inside
# one clock tick have the same time, and bash 4 compares whole seconds.
mtime() { stat -c %y "$1" 2>/dev/null || stat -f %Fm "$1" 2>/dev/null; }
before="$(mtime "$pidfile")"
if [ -n "$unit" ]; then
  systemctl reload "$unit" 2>/dev/null \
    || fail "the drop-in is valid and in place, but the sshd reload failed; reload it by hand: systemctl reload $unit"
else
  kill -HUP "$running_pid" 2>/dev/null || fail "the drop-in is valid and in place, but sshd (pid $running_pid) could not be signalled; reload it by hand"
fi
for _ in $(seq 1 "${SL_RELOAD_WAIT:-20}"); do
  if [ -f "$pidfile" ] && [ "$(mtime "$pidfile")" != "$before" ]; then
    say "+ sshd reloaded (pid $(head -1 "$pidfile")), it reads the drop-in now"
    say "sshd-streamlocal-lock: done."
    exit 0
  fi
  sleep 0.5
done
fail "the drop-in is valid and in place, but the running sshd did not confirm the reload (its pidfile ${pidfile#"$R"} was not rewritten); reload it by hand: systemctl reload ${unit:-ssh}"
