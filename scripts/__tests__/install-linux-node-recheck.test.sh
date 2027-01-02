#!/bin/bash
# LINUXINSTPREREQ1104: install-linux.sh never goes on with a Node.js older than v20.
# The block under test is cut from the REAL script (from "# Node.js v20+ ellenorzes" up to
# the ffmpeg version line) and run with stubs: node/npm appear on PATH only when a stubbed
# package step installs them, at the major version the case asks for.
# Hermetic: throwaway dirs, no sudo, no network, nothing installed.
set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail_t() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail_t "$1 (expected '$2', got '$3')"; fi; }
assert_contains() { case "$2" in *"$3"*) pass "$1" ;; *) fail_t "$1 (missing '$3')" ;; esac; }
assert_not_contains() { case "$2" in *"$3"*) fail_t "$1 (unexpected '$3')" ;; *) pass "$1" ;; esac; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
awk '/^# Node.js v20\+ ellenorzes$/{on=1} /^ok "ffmpeg /{on=0} on' "$REPO/install-linux.sh" > "$TMP/block.sh"
assert_contains "the block was cut from the real script" "$(cat "$TMP/block.sh")" 'NODE_VER=$(node_major)'
assert_contains "the post-check is in the block" "$(cat "$TMP/block.sh")" 'the rule again, after the package step'

# A stub node/npm pair of a given major version, put into $1.
put_node() {
  printf '#!/bin/bash\n[ "$1" = "-e" ] && printf %%s %s && exit 0\necho v%s.0.0\n' "$2" "$2" > "$1/node"
  printf '#!/bin/bash\necho 10.0.0\n' > "$1/npm"
  chmod +x "$1/node" "$1/npm"
}

declare -f put_node > "$TMP/helpers.sh"
_tt() { /bin/bash -c ". '$REPO/install-lang.sh'; _t $1"; }

# ADMINPREREQNODEIMPL1218: two throwaway signing keys (A is the "pinned" one in the cases that pin a key), made with a
# short gpg home (an agent socket path must stay short on macOS). Hermetic: no network, no keyserver.
G="$(mktemp -d /tmp/nrkg.XXXXXX)"
trap 'gpgconf --homedir "$G" --kill gpg-agent >/dev/null 2>&1; rm -rf "$TMP" "$G"' EXIT
for u in a b; do
  gpg --homedir "$G" --batch --passphrase '' --quick-gen-key "node-recheck-$u <$u@example.invalid>" ed25519 sign never >/dev/null 2>&1
done
key_fpr() { gpg --homedir "$G" --batch --with-colons --fingerprint "$1" 2>/dev/null | awk -F: '/^fpr:/ {print $10; exit}'; }
FPR_A="$(key_fpr a@example.invalid)"; FPR_B="$(key_fpr b@example.invalid)"
gpg --homedir "$G" --batch --armor --export a@example.invalid > "$TMP/key-a.asc"
gpg --homedir "$G" --batch --armor --export b@example.invalid > "$TMP/key-b.asc"
cat "$TMP/key-a.asc" "$TMP/key-b.asc" > "$TMP/key-ab.asc"
# A foreign key B in an armor block whose header is not a key block's, before the pinned key A: --show-keys reads A
# only, while a --dearmor of the same file carries B too (Dani, 46224). Three headers: SIGNATURE, MESSAGE, a broken key block.
sed -e 's/PUBLIC KEY BLOCK/SIGNATURE/' "$TMP/key-b.asc" | cat - "$TMP/key-a.asc" > "$TMP/key-smuggle.asc"
sed -e 's/PUBLIC KEY BLOCK/MESSAGE/' "$TMP/key-b.asc" | cat - "$TMP/key-a.asc" > "$TMP/key-smugglemsg.asc"
sed -e 's/PUBLIC KEY BLOCK/PUBLIC KEY BLOCKX/' "$TMP/key-b.asc" | cat - "$TMP/key-a.asc" > "$TMP/key-smugglex.asc"
# Key B binary: a gpg whose export carries more than the pinned key appends it (case 4d).
gpg --homedir "$G" --batch --export b@example.invalid > "$TMP/key-b.gpg"
REAL_GPG="$(command -v gpg)"
# Key C has an encryption subkey, like NodeSource's real key: the pin is the PRIMARY key's fingerprint, never a subkey's.
gpg --homedir "$G" --batch --passphrase '' --quick-gen-key "node-recheck-c <c@example.invalid>" ed25519 sign never >/dev/null 2>&1
FPR_C="$(key_fpr c@example.invalid)"
gpg --homedir "$G" --batch --passphrase '' --quick-add-key "$FPR_C" cv25519 encr never >/dev/null 2>&1
FPR_C_SUB="$(gpg --homedir "$G" --batch --with-colons --fingerprint --fingerprint c@example.invalid 2>/dev/null | awk -F: '/^sub:/ {s = 1; next} s && /^fpr:/ {print $10; exit}')"
gpg --homedir "$G" --batch --armor --export c@example.invalid > "$TMP/key-c.asc"
assert_eq "two distinct test keys" 1 "$( [ ${#FPR_A} = 40 ] && [ ${#FPR_B} = 40 ] && [ "$FPR_A" != "$FPR_B" ] && echo 1 || echo 0)"
assert_eq "key C has a subkey with its own fingerprint" 1 "$( [ ${#FPR_C} = 40 ] && [ ${#FPR_C_SUB} = 40 ] && [ "$FPR_C" != "$FPR_C_SUB" ] && echo 1 || echo 0)"

# NODERECHECKFLAKE1218: each case gets its own dir by a counter. A random name repeated in a CI run, and the
# second case inherited the first one's files; a dir that already exists now stops the run instead.
CASE_N=0
# run_case <pkg manager> <node major already on PATH or 0>
#          <key served: good|other|empty|multi|withsub|smuggle|smugglemsg|smugglex|fail; exportplus: key A served, and the
#          gpg on PATH appends key B to what it exports>
#          <apt candidate major> <major a package install yields> [arch, default amd64]
#          [pin: test|shipped|placeholder|empty|fpr:<value>, default test] [rerun: our sources file already on disk]
# The NodeSource paths are moved under the case dir. The fingerprint constant: pin=test sets it to key A, pin=shipped
# keeps the real one (no test key matches it), pin=placeholder a non-hex value, pin=empty "". sudo runs its command as
# the test user (logged), nothing as root.
run_case() {
  CASE_N=$((CASE_N + 1)); local d="$TMP/c$CASE_N"
  mkdir "$d" || { echo "FATAL: the case dir $d already exists" >&2; exit 1; }
  mkdir -p "$d/bin" "$d/root"
  if [ "${8:-}" = rerun ]; then
    mkdir -p "$d/root/etc/apt/sources.list.d"; echo "Types: deb (from the first run)" > "$d/root/etc/apt/sources.list.d/nodesource.sources"
  fi
  [ "$2" != 0 ] && put_node "$d/bin" "$2"
  local src=""
  case "$3" in good) src="$TMP/key-a.asc" ;; other) src="$TMP/key-b.asc" ;; multi) src="$TMP/key-ab.asc" ;; withsub) src="$TMP/key-c.asc" ;;
    smuggle) src="$TMP/key-smuggle.asc" ;; smugglemsg) src="$TMP/key-smugglemsg.asc" ;; smugglex) src="$TMP/key-smugglex.asc" ;; exportplus) src="$TMP/key-a.asc" ;; esac
  printf '#!/bin/bash\necho "curl $*" >> "%s/log"\n[ "%s" = fail ] && exit 22\nout=""\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\nif [ -n "%s" ]; then cat "%s" > "$out"; else : > "$out"; fi\n' \
    "$d" "$3" "$src" "$src" > "$d/bin/curl"
  printf '#!/bin/bash\nprintf "nodejs:\\n  Installed: (none)\\n  Candidate: %s\\n"\n' "$( [ "$4" = 0 ] && echo '(none)' || echo "1:$4.19.1+dfsg-6ubuntu5" )" > "$d/bin/apt-cache"
  printf '#!/bin/bash\n[ "$1" = --print-architecture ] && echo %s\n' "${6:-amd64}" > "$d/bin/dpkg"
  printf '#!/bin/bash\necho "sudo $*" >> "%s/log"\nexec "$@"\n' "$d" > "$d/bin/sudo"
  for t in awk grep cat chmod sed mkdir rm rmdir mv cmp date install mktemp dirname gpg gpgconf; do ln -s "$(command -v $t)" "$d/bin/$t" 2>/dev/null; done
  if [ "$3" = exportplus ]; then
    rm -f "$d/bin/gpg"
    printf '#!/bin/bash\ncase " $* " in *" --export "*) ;; *) exec "%s" "$@" ;; esac\n"%s" "$@"; rc=$?\nout=""; prev=""\nfor a in "$@"; do [ "$prev" = -o ] && out="$a"; prev="$a"; done\n[ -n "$out" ] && cat "%s" >> "$out"\nexit $rc\n' \
      "$REAL_GPG" "$REAL_GPG" "$TMP/key-b.gpg" > "$d/bin/gpg"
  fi
  chmod +x "$d/bin/"*
  local fpr_line="$(grep '^NODESOURCE_KEY_FPR=' "$TMP/block.sh")"
  [ "${7:-test}" = test ] && fpr_line="NODESOURCE_KEY_FPR=\"$FPR_A\""
  [ "${7:-test}" = placeholder ] && fpr_line='NODESOURCE_KEY_FPR="PLACEHOLDER-NOT-MEASURED"'
  [ "${7:-test}" = empty ] && fpr_line='NODESOURCE_KEY_FPR=""'
  case "${7:-test}" in fpr:*) fpr_line="NODESOURCE_KEY_FPR=\"${7#fpr:}\"" ;; esac
  sed -e "s|^NODESOURCE_KEY_FPR=.*|$fpr_line|" \
    -e "s|^NODESOURCE_KEYRING=.*|NODESOURCE_KEYRING=\"$d/root/usr/share/keyrings/nodesource.gpg\"|" \
    -e "s|^NODESOURCE_APT_SOURCES=.*|NODESOURCE_APT_SOURCES=\"$d/root/etc/apt/sources.list.d\"|" \
    -e "s|^NODESOURCE_APT_PIN=.*|NODESOURCE_APT_PIN=\"$d/root/etc/apt/preferences.d/nodejs\"|" \
    -e "s|^NODESOURCE_BACKUPS=.*|NODESOURCE_BACKUPS=\"$d/root/var/backups\"|" "$TMP/block.sh" > "$d/block.sh"
  # never the real paths: every path constant must have been moved
  [ "$(grep -c "^NODESOURCE_[A-Z_]*=\"$d/root/" "$d/block.sh")" = 4 ] || { fail_t "the path constants were not moved"; return; }
  cat > "$d/run.sh" <<EOF
set -e
RED= GREEN= ORANGE= NC= DIM= BOLD=
. "$REPO/install-lang.sh"
warn() { echo "WARN \$*"; }
ok() { echo "OK \$*"; }
fail() { echo "FAIL \$*"; exit 1; }
wait_for_apt_lock() { :; }
. "$TMP/helpers.sh"
installs() { echo "\$*" | grep -qw nodejs && put_node "$d/bin" "$5"; return 0; }
apt_run() { echo "apt_run \$*" >> "$d/log"; installs "\$@"; }
pkg_install_noninteractive() { echo "pkg \$*" >> "$d/log"; installs "\$@"; }
PKG_MANAGER=$1
NONINTERACTIVE_ENV=
MISSING_PKGS=" ffmpeg"
. "$d/block.sh"
echo "REACHED-END node=\$(node_major)"
EOF
  OUT="$(PATH="$d/bin" /bin/bash "$d/run.sh" 2>&1)"; RC=$?
  LOG="$(cat "$d/log" 2>/dev/null)"
  ROOT="$d/root"
}
written() { find "$ROOT" -type f 2>/dev/null | sed "s|^$ROOT||" | sort | tr '\n' ' '; }
# "<number of primary keys> <their fingerprints>" in the keyring written: every key apt would trust, not the first one.
keyring_keys() {
  gpg --homedir "$G" --batch --with-colons --show-keys "$ROOT/usr/share/keyrings/nodesource.gpg" 2>/dev/null \
    | awk -F: '/^pub:/ {n++; p = 1; next} p && /^fpr:/ {f = f $10 " "; p = 0} END {print n + 0 " " f}'
}

echo "1. Ubuntu 24.04 shape: distro candidate 18, the pinned key served -> NodeSource repo by our own steps, v22, goes on"
run_case apt 0 good 18 22
assert_eq "rc" 0 "$RC"
assert_contains "reached the end with 22" "$OUT" "REACHED-END node=22"
assert_contains "prerequisites first" "$LOG" "apt_run install -y ca-certificates curl gnupg -qq"
assert_contains "the key from its fixed URL" "$LOG" "curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o"
assert_not_contains "no setup script fetched" "$LOG" "setup_22"
assert_eq "the files written" "/etc/apt/preferences.d/nodejs /etc/apt/sources.list.d/nodesource.sources /usr/share/keyrings/nodesource.gpg " "$(written)"
assert_eq "the sources file, six lines" "Types: deb
URIs: https://deb.nodesource.com/node_22.x
Suites: nodistro
Components: main
Architectures: amd64
Signed-By: $ROOT/usr/share/keyrings/nodesource.gpg" "$(cat "$ROOT/etc/apt/sources.list.d/nodesource.sources")"
assert_eq "the pin file" "Package: nodejs
Pin: origin deb.nodesource.com
Pin-Priority: 600" "$(cat "$ROOT/etc/apt/preferences.d/nodejs")"
assert_eq "the keyring is mode 644" 644 "$(stat -c %a "$ROOT/usr/share/keyrings/nodesource.gpg" 2>/dev/null || stat -f %Lp "$ROOT/usr/share/keyrings/nodesource.gpg")"
assert_eq "the keyring holds key A and no other key" "1 $FPR_A " "$(keyring_keys)"
assert_contains "apt update after the repo" "$(printf '%s\n' "$LOG" | sed -n '/nodesource.sources/,$p')" "apt_run update -qq"

echo "1b. arm64 -> the same, Architectures: arm64"
run_case apt 0 good 18 22 arm64
assert_eq "rc" 0 "$RC"
assert_contains "arm64 in the sources file" "$(cat "$ROOT/etc/apt/sources.list.d/nodesource.sources" 2>/dev/null)" "Architectures: arm64"
assert_eq "the keyring holds key A and no other key" "1 $FPR_A " "$(keyring_keys)"

echo "1c. a key with a subkey, the pin is its PRIMARY fingerprint -> accepted"
run_case apt 0 withsub 18 22 amd64 "fpr:$FPR_C"
assert_eq "rc" 0 "$RC"
assert_contains "reached the end with 22" "$OUT" "REACHED-END node=22"
assert_eq "the keyring holds key C and no other key" "1 $FPR_C " "$(keyring_keys)"

echo "1d. the same key, the pin is its SUBKEY fingerprint -> stop, nothing written"
run_case apt 0 withsub 18 22 amd64 "fpr:$FPR_C_SUB"
assert_eq "rc" 1 "$RC"
assert_contains "the key message" "$OUT" "$(_tt linux.nodesource_key)"
assert_contains "names the primary fingerprint" "$OUT" "$FPR_C"
assert_eq "nothing written" "" "$(written)"

echo "2. a key with another fingerprint -> stop, nothing written, nodejs not installed"
run_case apt 0 other 18 22
assert_eq "rc" 1 "$RC"
assert_contains "the key message" "$OUT" "$(_tt linux.nodesource_key)"
assert_contains "names the served fingerprint" "$OUT" "$FPR_B"
assert_eq "nothing written" "" "$(written)"
assert_not_contains "nodejs not installed" "$LOG" "nodejs"
assert_not_contains "never reached the end" "$OUT" "REACHED-END"

echo "3. an empty key file -> stop, nothing written"
run_case apt 0 empty 18 22
assert_eq "rc" 1 "$RC"
assert_contains "the key message" "$OUT" "$(_tt linux.nodesource_key)"
assert_eq "nothing written" "" "$(written)"

echo "4. two keys in the file, the pinned one among them -> stop, nothing written"
run_case apt 0 multi 18 22
assert_eq "rc" 1 "$RC"
assert_contains "the key message" "$OUT" "$(_tt linux.nodesource_key)"
assert_eq "nothing written" "" "$(written)"

echo "4b. a foreign key in a SIGNATURE-armored block before the pinned key -> the keyring holds the pinned key only"
run_case apt 0 smuggle 18 22
assert_eq "rc" 0 "$RC"
assert_eq "the keyring holds key A and no other key" "1 $FPR_A " "$(keyring_keys)"
assert_contains "reached the end with 22" "$OUT" "REACHED-END node=22"

echo "4c. the same in a MESSAGE-armored block -> the keyring holds the pinned key only"
run_case apt 0 smugglemsg 18 22
assert_eq "rc" 0 "$RC"
assert_eq "the keyring holds key A and no other key" "1 $FPR_A " "$(keyring_keys)"

echo "4c2. the same in a block with a broken key-block header -> the keyring holds the pinned key only"
run_case apt 0 smugglex 18 22
assert_eq "rc" 0 "$RC"
assert_eq "the keyring holds key A and no other key" "1 $FPR_A " "$(keyring_keys)"

echo "4d. the file to be written is checked again: a gpg whose export carries another key too -> stop, nothing written"
run_case apt 0 exportplus 18 22
assert_eq "rc" 1 "$RC"
assert_contains "the step message" "$OUT" "$(_tt linux.nodesource_step) gpg --export"
assert_eq "nothing written" "" "$(written)"
assert_not_contains "nodejs not installed" "$LOG" "nodejs"

echo "5. the shipped constant: a full 40-digit fingerprint; a valid key that is not that one -> stop, nothing written"
assert_eq "the shipped constant is 40 hex digits" 1 "$(grep -cxE 'NODESOURCE_KEY_FPR="[0-9A-F]{40}"' "$REPO/install-linux.sh")"
run_case apt 0 good 18 22 amd64 shipped
assert_eq "rc" 1 "$RC"
assert_contains "the key message" "$OUT" "$(_tt linux.nodesource_key)"
assert_contains "says a newer installer is needed" "$OUT" "újabb verziója kell"
assert_eq "nothing written" "" "$(written)"

echo "5a. a non-hex constant (a placeholder) with a valid key -> stop, nothing written"
run_case apt 0 good 18 22 amd64 placeholder
assert_eq "rc" 1 "$RC"
assert_contains "the key message" "$OUT" "$(_tt linux.nodesource_key)"
assert_eq "nothing written" "" "$(written)"

echo "5b. an EMPTY fingerprint constant and two keys served (no single fingerprint) -> stop, nothing written"
run_case apt 0 multi 18 22 amd64 empty
assert_eq "rc" 1 "$RC"
assert_contains "the key message" "$OUT" "$(_tt linux.nodesource_key)"
assert_eq "nothing written" "" "$(written)"

echo "6. an architecture NodeSource does not serve (armhf) -> stop before any download"
run_case apt 0 good 18 22 armhf
assert_eq "rc" 1 "$RC"
assert_contains "the arch message" "$OUT" "$(_tt linux.nodesource_arch) armhf"
assert_not_contains "no download" "$LOG" "curl"
assert_eq "nothing written" "" "$(written)"

echo "7. the key download fails -> stop naming the step, nothing written"
run_case apt 0 fail 18 22
assert_eq "rc" 1 "$RC"
assert_contains "the step message" "$OUT" "$(_tt linux.nodesource_step) https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key"
assert_eq "nothing written" "" "$(written)"

echo "8. Debian 13 shape: distro candidate 20 -> the distro's nodejs + npm, no NodeSource step"
run_case apt 0 good 20 20
assert_eq "rc" 0 "$RC"
assert_contains "npm added for the distro package" "$LOG" "npm"
assert_not_contains "no download" "$LOG" "curl"
assert_eq "nothing written" "" "$(written)"
assert_contains "reached the end with 20" "$OUT" "REACHED-END node=20"

echo "8b. a re-run after a partial first run: our sources file is there, the candidate is the repo's 22, no Node yet"
echo "    -> the repository step again (idempotent), and nodejs without the distro's npm"
run_case apt 0 good 22 22 amd64 test rerun
assert_eq "rc" 0 "$RC"
assert_contains "the key fetched again" "$LOG" "curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o"
assert_contains "the sources file rewritten" "$(cat "$ROOT/etc/apt/sources.list.d/nodesource.sources")" "URIs: https://deb.nodesource.com/node_22.x"
assert_eq "the keyring holds key A and no other key" "1 $FPR_A " "$(keyring_keys)"
assert_eq "the final install has nodejs and no npm" "apt_run install -y ffmpeg nodejs -qq" "$(printf '%s\n' "$LOG" | grep -E '^apt_run install -y .*nodejs' | tail -1 | tr -s ' ')"
assert_contains "reached the end with 22" "$OUT" "REACHED-END node=22"

echo "9. dnf gives 18 -> the post-check stops it, with the rpm hint"
run_case dnf 0 fail 0 18
assert_eq "rc" 1 "$RC"
assert_contains "rpm hint" "$OUT" "nodejs.org"
assert_not_contains "never reached the end" "$OUT" "REACHED-END"

echo "10. node 22 already there -> nodejs not touched"
run_case apt 22 fail 0 0
assert_eq "rc" 0 "$RC"
assert_not_contains "no nodejs install" "$LOG" "nodejs"
assert_contains "reached the end" "$OUT" "REACHED-END node=22"

echo "11. the repo went in but the install still yields 18 -> the post-check stops it, no setup-script advice"
run_case apt 0 good 18 18
assert_eq "rc" 1 "$RC"
assert_contains "names the installed major" "$OUT" "18."
assert_contains "the apt fix text" "$OUT" "$(_tt linux.node_fix_apt)"
assert_not_contains "never advises the setup script" "$OUT" "setup_22"
assert_not_contains "never reached the end" "$OUT" "REACHED-END"

echo "12. English text"
OUT="$(MARVEEN_LANG=en /bin/bash -c ". '$REPO/install-lang.sh'; for k in node_too_old node_fix_apt node_fix_rpm nodesource_arch nodesource_key nodesource_step; do _t linux.\$k; done")"
assert_not_contains "every key resolves (no raw key)" "$OUT" "linux.node"
assert_not_contains "no fix text pipes a script into bash" "$OUT" "| sudo bash"

echo ""
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
