#!/bin/bash
# BRIDGESSHDSTREAMLOCAL1207: how install-linux.sh runs scripts/sshd-streamlocal-lock.sh, and update.sh's hint.
#   1. sshd_lock_run / sshd_lock_cmd, cut from the REAL script: success is one ok line; a failure is a warning, the
#      script's reasons (not its progress lines) and the manual command, and the install goes on (return 0); no sshd
#      on the machine runs nothing.
#   2. the manual command fetches the official copy into a fresh temp dir and runs that one, never the checkout.
#   3. the wiring: a new install runs the checkout's copy for the installer user (directly as root, with sudo for an
#      admin, a command for an administrator otherwise); --admin-prereq runs the official copy it fetched into its
#      root-owned temp dir, for --user.
#   4. every new text exists in hu and en.
#   5. update.sh: one line, only while the answer is open or unknown, with the official copy of the installed commit.
# Hermetic: throwaway dirs, no sudo, no network, nothing installed.
set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail_t() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }
assert_contains() { case "$2" in *"$3"*) pass "$1" ;; *) fail_t "$1 (missing '$3')" ;; esac; }
assert_not_contains() { case "$2" in *"$3"*) fail_t "$1 (unexpected '$3')" ;; *) pass "$1" ;; esac; }
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

awk '/^sshd_lock_cmd\(\) \{/{on=1} /^root_only_path\(\) \{/{on=0} on' "$REPO/install-linux.sh" > "$T/fn.sh"
assert_contains "the helpers were cut from the real script" "$(cat "$T/fn.sh")" 'sshd_lock_run() {'
# The machine's sshd is replaced by a path of the test (present or not).
sed "s|/usr/sbin/sshd|$T/sshd|g" "$T/fn.sh" > "$T/fn2.sh"

cat > "$T/lock-ok.sh" <<'EOF'
echo "args: $*" > "$(dirname "$0")/ran"; echo "= the drop-in is in place"; echo "sshd-streamlocal-lock: done."; exit 0
EOF
cat > "$T/lock-bad.sh" <<'EOF'
echo "args: $*" > "$(dirname "$0")/ran"; echo "= sshd's effective value for x: local"
echo "sshd-streamlocal-lock: for x sshd's effective AllowStreamLocalForwarding is 'yes', not local" >&2; exit 1
EOF
drive() { # $1 lang, then sshd_lock_run's arguments
  local lang="$1"; shift
  MARVEEN_LANG=$lang MARVEEN_REF=v9.9.9 /bin/bash -c '
    set -e
    MARVEEN_OFFICIAL_RAW="https://raw.githubusercontent.com/Szotasz/marveen"
    . "'"$REPO"'/install-lang.sh"
    ok() { echo "OK $*"; }; warn() { echo "WARN $*"; }; DIM=""; NC=""
    . "'"$T"'/fn2.sh"
    sshd_lock_run "$@"
    echo "RC=$?"' _ "$@" 2>&1
}

: > "$T/sshd"; chmod +x "$T/sshd"
rm -f "$T/ran"; OUT="$(drive en "$T/lock-ok.sh" alice "")"
assert_contains "success: one ok line naming the user" "$OUT" "OK SSH: no unix-socket forwarding through sshd for alice"
assert_contains "success: the script got --user" "$(cat "$T/ran")" "args: --user alice"
assert_not_contains "success: no warning" "$OUT" "WARN"
assert_contains "success: returns 0" "$OUT" "RC=0"

rm -f "$T/ran"; OUT="$(drive hu "$T/lock-bad.sh" alice "")"
assert_contains "failure: a warning (hu)" "$OUT" "WARN SSH: az sshd-beállítás szigorítása nem sikerült (a telepítés folytatódik)"
assert_contains "failure: the script's reason is shown" "$OUT" "is 'yes', not local"
assert_not_contains "failure: progress lines are not" "$OUT" "= sshd's effective value"
assert_contains "failure: the manual command" "$OUT" "A fenti ok javítása után egy rendszergazda futtassa:"
assert_contains "failure: the install goes on (returns 0 under set -e)" "$OUT" "RC=0"
CMD="$(printf '%s\n' "$OUT" | grep "sudo bash -c" | sed 's/^ *//')"
assert_contains "manual command: the official copy of this ref" "$CMD" "curl -fsSL https://raw.githubusercontent.com/Szotasz/marveen/v9.9.9/scripts/sshd-streamlocal-lock.sh"
assert_contains "manual command: into a fresh temp dir" "$CMD" 'd=$(mktemp -d)'
assert_contains "manual command: runs that copy for the user" "$CMD" 'bash "$d/sshd-streamlocal-lock.sh" --user alice'
assert_not_contains "manual command: never the checkout" "$CMD" "INSTALL_DIR"

OUT="$(drive en "$T/nonexistent.sh" alice "")"
assert_contains "a missing script is a warning, not a stop" "$OUT" "WARN SSH: the sshd setting could not be tightened"
assert_contains "a missing script: returns 0" "$OUT" "RC=0"

rm -f "$T/sshd" "$T/ran"; OUT="$(drive en "$T/lock-ok.sh" alice "")"
assert_contains "no sshd: says so" "$OUT" "OK SSH: no SSH server on this machine, nothing to tighten"
[ -e "$T/ran" ] && fail_t "no sshd: the script was run" || pass "no sshd: the script is not run"

# --- 3. the wiring --------------------------------------------------------------------------------------------------
NORMAL="$(awk '/^# BRIDGESSHDSTREAMLOCAL1207: the sshd drop-in for the installer user/{on=1} on{print} on&&/^fi$/{exit}' "$REPO/install-linux.sh")"
assert_contains "new install, root: the checkout's copy, no sudo" "$NORMAL" 'sshd_lock_run "$INSTALL_DIR/scripts/sshd-streamlocal-lock.sh" "$(id -un)" ""'
assert_contains "new install, admin: with sudo" "$NORMAL" 'sshd_lock_run "$INSTALL_DIR/scripts/sshd-streamlocal-lock.sh" "$(id -un)" sudo'
assert_contains "new install, admin test is the pre-check's" "$NORMAL" 'elif admin_group_member || sudo -n true 2>/dev/null; then'
assert_contains "new install, no root at all: the command for an administrator" "$NORMAL" 'echo "    $(sshd_lock_cmd "$(id -un)")"'
# the step runs after the repo bootstrap (the checkout's copy exists), in the normal path only
L_BOOT="$(grep -n '^# Repo bootstrap' "$REPO/install-linux.sh" | cut -d: -f1)"
L_STEP="$(grep -n '^# BRIDGESSHDSTREAMLOCAL1207: the sshd drop-in for the installer user' "$REPO/install-linux.sh" | cut -d: -f1)"
[ -n "$L_BOOT" ] && [ -n "$L_STEP" ] && [ "$L_STEP" -gt "$L_BOOT" ] && pass "new install: after the repo bootstrap" || fail_t "new install: after the repo bootstrap ($L_BOOT, $L_STEP)"
ADMIN_BLOCK="$(awk '/^if \[ "\$ADMIN_PREREQ" = 1 \]; then$/{on=1} on{print} on&&/^fi$/{exit}' "$REPO/install-linux.sh")"
assert_contains "--admin-prereq: fetches the official copy into its root temp dir" "$ADMIN_BLOCK" 'curl -fsSL "$_raw/sshd-streamlocal-lock.sh" -o "$GATE_DIR/sshd-streamlocal-lock.sh"'
assert_contains "--admin-prereq: runs that copy for --user, as root" "$ADMIN_BLOCK" '[ -n "$ADMIN_USER" ] && sshd_lock_run "$GATE_DIR/sshd-streamlocal-lock.sh" "$ADMIN_USER" ""'
assert_not_contains "--admin-prereq: never the checkout's copy" "$ADMIN_BLOCK" 'INSTALL_DIR/scripts/sshd-streamlocal-lock.sh'

# --- 5. update.sh: the hint for an install made before this step (the real block, a stub node and git) -------------
UPD="$(awk '/^# BRIDGESSHDSTREAMLOCAL1207: an install made before/{on=1} on{print} /^unset _sl_cli$/{exit}' "$REPO/update.sh")"
assert_contains "update.sh: the block was cut" "$UPD" '_sl_cli="$INSTALL_DIR/dist/sshd-streamlocal-status-cli.js"'
mkdir -p "$T/inst/dist" "$T/ubin"
: > "$T/inst/dist/sshd-streamlocal-status-cli.js"
printf '#!/bin/bash\necho "$STUB_STATE"\n' > "$T/ubin/node"
printf '#!/bin/bash\necho 0123456789abcdef0123456789abcdef01234567\n' > "$T/ubin/git"
printf '#!/bin/bash\necho "${STUB_UNAME:-Linux}"\n' > "$T/ubin/uname"
chmod +x "$T/ubin/node" "$T/ubin/git" "$T/ubin/uname"
printf '%s\n' "$UPD" > "$T/upd.sh"
upd() { # $1 state, $2 lang
  STUB_STATE="$1" MARVEEN_LANG="$2" INSTALL_DIR="$T/inst" PATH="$T/ubin:$PATH" /bin/bash -c 'set -e; ORANGE=""; NC=""; DIM=""; . "$0"; echo END' "$T/upd.sh" 2>&1
}
OUT="$(upd open hu)"
assert_contains "update, open: the warning (hu)" "$OUT" "Biztonság: az sshd még engedi, hogy $(id -un) unix-socket továbbítást nyisson"
assert_contains "update, open: the official copy of the installed commit" "$OUT" "https://raw.githubusercontent.com/Szotasz/marveen/0123456789abcdef0123456789abcdef01234567/scripts/sshd-streamlocal-lock.sh"
assert_contains "update, open: into a fresh temp dir, for this user" "$OUT" "bash \"\$d/sshd-streamlocal-lock.sh\" --user $(id -un)"
assert_contains "update, open: the update goes on" "$OUT" "END"
assert_contains "update, Linux: the command as before" "$OUT" "    sudo bash -c 'd=\$(mktemp -d) && curl"
OUT="$(STUB_UNAME=Darwin upd open hu)"
assert_contains "update, macOS: root runs with a clean environment and a system PATH" "$OUT" "    sudo /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/bash -c 'd=\$(mktemp -d) && curl"
assert_contains "update, macOS: the same official copy, for this user" "$OUT" "bash \"\$d/sshd-streamlocal-lock.sh\" --user $(id -un)'"
OUT="$(upd open en)"
assert_contains "update, open: the warning (en)" "$OUT" "Security: sshd still lets the user"
OUT="$(upd unknown hu)"
assert_contains "update, unknown: the soft hint" "$OUT" "rendszergazdai jog nélkül nem ellenőrizhető"
for st in closed none placed ""; do
  OUT="$(upd "$st" hu)"
  assert_not_contains "update, ${st:-no answer}: silent" "$OUT" "sshd-streamlocal-lock.sh"
  assert_contains "update, ${st:-no answer}: goes on" "$OUT" "END"
done
rm "$T/inst/dist/sshd-streamlocal-status-cli.js"
OUT="$(upd open hu)"
assert_not_contains "update, no built CLI: silent" "$OUT" "sshd-streamlocal-lock.sh"

# --- 4. texts -------------------------------------------------------------------------------------------------------
for lang in hu en; do
  for k in sshd_lock_ok sshd_lock_none sshd_lock_fail sshd_lock_manual sshd_lock_nonadmin; do
    v="$(MARVEEN_LANG=$lang /bin/bash -c ". '$REPO/install-lang.sh'; _t linux.$k")"
    case "$v" in ""|linux.*) fail_t "text $lang:$k missing" ;; *) pass "text $lang:$k" ;; esac
  done
done

echo ""
echo "install-linux-sshd-lock: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
