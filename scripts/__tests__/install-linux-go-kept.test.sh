#!/bin/bash
# INSTGODELETE1230: install-linux.sh used to delete /usr/local/go before it unpacked its own Go there. A Go already on
# the machine can be the customer's: it must be renamed, its new name printed, and stay untouched when anything fails.
# The Go step is cut from the REAL script and runs with stubs. Every /usr/local and /tmp in it is rewritten into a
# throwaway dir, and the sudo stub refuses any absolute path outside that dir: the real /usr/local/go is never touched.
# Hermetic: no root, no network, nothing installed.
set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail_t() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail_t "$1 (expected '$2', got '$3')"; fi; }
assert_contains() { case "$2" in *"$3"*) pass "$1" ;; *) fail_t "$1 (missing '$3')" ;; esac; }
assert_lacks() { case "$2" in *"$3"*) fail_t "$1 (has '$3')" ;; *) pass "$1" ;; esac; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/go-kept.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
awk '/^_go_version_ok\(\) \{$/{on=1} /^BUMBLEBEE_BIN=/{on=0} on{print}' "$REPO/install-linux.sh" > "$TMP/go-step.sh"
assert_contains "the Go step was cut from the real script" "$(cat "$TMP/go-step.sh")" 'https://go.dev/dl/${_GOTAR}'

NEW=go1.25.7
# A Go tree at $1 that answers with version $2; $3 is the text of a file of its own.
make_go() {
  mkdir -p "$1/bin"
  printf '#!/bin/bash\necho "go version %s linux/amd64"\n' "$2" > "$1/bin/go"
  chmod +x "$1/bin/go"
  echo "$3" > "$1/own.txt"
}
make_go "$TMP/good/go" "$NEW" new
make_go "$TMP/other/go" go1.25.1 new
tar -C "$TMP/good" -czf "$TMP/good.tar.gz" go
tar -C "$TMP/other" -czf "$TMP/other.tar.gz" go
head -c 100 "$TMP/good.tar.gz" > "$TMP/cut.tar.gz"

# Only these tools are on PATH, so a go or a snap of the machine running the test is not seen.
mkdir "$TMP/sysbin"
for t in bash env awk grep head cut tar gzip mv rm mkdir mktemp chmod date cat cp; do
  f="$(PATH=/usr/bin:/bin command -v "$t")" || { echo "FATAL: no $t in /usr/bin or /bin" >&2; exit 1; }
  ln -s "$f" "$TMP/sysbin/$t"
done
printf '#!/bin/bash\nexec "%s" "$@"\n' "$(command -v python3)" > "$TMP/sysbin/python3"
chmod +x "$TMP/sysbin/python3"

CASE_N=0
# new_case: D = a fresh machine, with an empty $D/local for /usr/local
new_case() {
  CASE_N=$((CASE_N + 1)); D="$TMP/c$CASE_N"
  mkdir "$D" || { echo "FATAL: the case dir $D already exists" >&2; exit 1; }
  mkdir "$D/local" "$D/tmp" "$D/bin" "$D/home"
  : > "$D/home/.bashrc"; : > "$D/calls"
}
# run_step <package> [failing mv]: OUT, RC. The second word picks the renames the sudo stub refuses.
run_step() {
  local pkg="$1" mvfail="${2:-none}"
  cat > "$D/bin/curl" <<EOF
#!/bin/bash
echo "curl \$*" >> "$D/calls"
case " \$* " in
  *mode=json*) echo '[{"version":"$NEW"}]'; exit 0 ;;
esac
[ "$pkg" != none ] || exit 22
while [ \$# -gt 0 ]; do [ "\$1" = -o ] && { cp "$TMP/$pkg.tar.gz" "\$2"; exit \$?; }; shift; done
exit 2
EOF
  printf '#!/bin/bash\necho x86_64\n' > "$D/bin/uname"
  cat > "$D/bin/sudo" <<EOF
#!/bin/bash
echo "sudo \$*" >> "$D/calls"
for a in "\$@"; do case "\$a" in "$D"/*) ;; /*) echo "REFUSED \$a" >> "$D/calls"; exit 99 ;; esac; done
if [ "\$1" = mv ]; then
  case "$mvfail:\$2" in
    aside:"$D/local/go") exit 1 ;;
    place:*/.marveen-go.*) exit 1 ;;
    both:*/.marveen-go.*|both:*/go.before-*) exit 1 ;;
  esac
fi
exec "\$@"
EOF
  chmod +x "$D/bin/"*
  {
    printf 'set -e\ntrap '\''echo "ERR-TRAP line $LINENO"'\'' ERR\n'
    printf 'RED= GREEN= ORANGE= NC= DIM= BOLD=\n'
    printf 'ok() { echo "OK $*"; }\nwarn() { echo "WARN $*"; }\n'
    printf 'ensure_in_rc() { echo "$2" >> "$HOME/.bashrc"; }\n'
    printf 'source "%s"\n' "$REPO/install-lang.sh"
    # /tmp/ first: $D itself can be under /tmp/, and a path already rewritten must not be rewritten again.
    sed -e "s#/tmp/#$D/tmp/#g" -e "s#/usr/local#$D/local#g" "$TMP/go-step.sh"
    printf 'echo "STEP-END $(command -v go || echo no-go)"\n'
  } > "$D/step.sh"
  OUT="$(HOME="$D/home" TMPDIR="${CASE_TMPDIR:-$D/tmp}" MARVEEN_LANG="${CASE_LANG:-hu}" PATH="${CASE_PATH:+$CASE_PATH:}$D/bin:$TMP/sysbin" "$TMP/sysbin/bash" "$D/step.sh" 2>&1)"; RC=$?
}
names() { (cd "$D/local" && ls -A | sed -E 's/before-[0-9]{8}-[0-9]{6}-[0-9]+$/before-STAMP/' | LC_ALL=C sort | tr '\n' ' '); }
kept_dir() { ls -d "$D/local/go.before-"* 2>/dev/null | head -1; }
# What is true after every case: the step ended, and nothing was left behind.
common() {
  assert_eq "the installer goes on" 0 "$RC"
  assert_contains "to the end of the step" "$OUT" "STEP-END"
  assert_lacks "without the error trap" "$OUT" "ERR-TRAP"
  assert_lacks "sudo stayed in the throwaway dir" "$(cat "$D/calls")" "REFUSED"
  assert_eq "no package left in the temp dir" "" "$(ls -A "$D/tmp")"
}

echo "1. no Go on the machine: the new one is installed, nothing is renamed"
new_case; run_step good; common
assert_eq "only the new Go is there" "go " "$(names)"
assert_eq "it is the new one" new "$(cat "$D/local/go/own.txt")"
assert_contains "the script says so" "$OUT" "OK Go telepitve ($D/local/go): $NEW"
assert_contains "and it is on PATH" "$OUT" "STEP-END $D/local/go/bin/go"
assert_lacks "no word of an old one" "$OUT" "átneveztem"
assert_contains "the package went into a folder of its own" "$(cat "$D/calls")" "-o $D/tmp/marveen-go."

echo "2. an older Go of the customer's: renamed whole, its name printed"
new_case; make_go "$D/local/go" go1.22.3 mine; CASE_PATH="$D/local/go/bin"; run_step good; CASE_PATH=; common
assert_eq "both are there" "go go.before-STAMP " "$(names)"
assert_eq "the old one is whole" mine "$(cat "$(kept_dir)/own.txt")"
assert_contains "and still runs" "$("$(kept_dir)/bin/go" version)" go1.22.3
assert_eq "the new one is in place" new "$(cat "$D/local/go/own.txt")"
assert_contains "the new name is printed" "$OUT" "Nem töröltem, csak átneveztem. Itt találod: $(kept_dir)"

echo "3. the same, in English"
new_case; make_go "$D/local/go" go1.22.3 mine; CASE_LANG=en; run_step good; CASE_LANG=; common
assert_contains "the new name is printed" "$OUT" "It was not deleted, only renamed. You find it here: $(kept_dir)"

echo "4. the package is cut short: the old Go is not touched"
new_case; make_go "$D/local/go" go1.22.3 mine; run_step cut; common
assert_eq "nothing else is there" "go " "$(names)"
assert_eq "the old one stands" mine "$(cat "$D/local/go/own.txt")"
assert_lacks "it was never renamed" "$(cat "$D/calls")" "sudo mv"
assert_contains "the script says so" "$OUT" "nem sikerült kibontani, vagy nem indult el. A gépen lévő Go-hoz nem nyúltam."
assert_contains "and that Go is missing" "$OUT" "bumblebee kihagyva"

echo "5. the package holds another version than asked for: the old Go is not touched"
new_case; make_go "$D/local/go" go1.22.3 mine; run_step other; common
assert_eq "nothing else is there" "go " "$(names)"
assert_eq "the old one stands" mine "$(cat "$D/local/go/own.txt")"
assert_lacks "it was never renamed" "$(cat "$D/calls")" "sudo mv"

echo "6. the download fails: the old Go is not touched"
new_case; make_go "$D/local/go" go1.22.3 mine; run_step none; common
assert_eq "nothing else is there" "go " "$(names)"
assert_eq "the old one stands" mine "$(cat "$D/local/go/own.txt")"
assert_lacks "sudo was not called" "$(cat "$D/calls")" "sudo"

echo "7. the old Go cannot be renamed: it stays, the new one is not installed"
new_case; make_go "$D/local/go" go1.22.3 mine; run_step good aside; common
assert_eq "nothing else is there" "go " "$(names)"
assert_eq "the old one stands" mine "$(cat "$D/local/go/own.txt")"
assert_contains "the script says so" "$OUT" "A régi a helyén maradt: $D/local/go"
assert_lacks "and does not claim a new Go" "$OUT" "OK Go telepitve"

echo "8. the new Go cannot be put in place: the old one is put back"
new_case; make_go "$D/local/go" go1.22.3 mine; run_step good place; common
assert_eq "nothing else is there" "go " "$(names)"
assert_eq "the old one is back" mine "$(cat "$D/local/go/own.txt")"
assert_contains "the script says so" "$OUT" "A régi Go visszakerült a helyére: $D/local/go"
assert_lacks "and does not claim a new Go" "$OUT" "OK Go telepitve"

echo "9. and it cannot be put back either: the script names where it is"
new_case; make_go "$D/local/go" go1.22.3 mine; run_step good both; common
assert_eq "the old one is under its new name" "go.before-STAMP " "$(names)"
assert_eq "whole" mine "$(cat "$(kept_dir)/own.txt")"
assert_contains "the place is printed" "$OUT" "Most itt van: $(kept_dir)"

echo "10. /usr/local/go is a link to the customer's own folder: the link is renamed, the folder is not touched"
new_case; make_go "$D/home/mygo" go1.22.3 mine; ln -s "$D/home/mygo" "$D/local/go"; run_step good; common
assert_eq "both are there" "go go.before-STAMP " "$(names)"
assert_eq "the old name is a link to the same place" "$D/home/mygo" "$(readlink "$(kept_dir)")"
assert_eq "the folder is whole" mine "$(cat "$D/home/mygo/own.txt")"
assert_eq "the new one is a folder of its own" new "$(cat "$D/local/go/own.txt")"

echo "11. a good Go at /usr/local/go that is not on PATH: used as it is, no second copy"
new_case; make_go "$D/local/go" go1.26.0 mine; run_step good; common
assert_eq "nothing else is there" "go " "$(names)"
assert_eq "it is the same one" mine "$(cat "$D/local/go/own.txt")"
assert_eq "nothing was downloaded, sudo was not called" "" "$(cat "$D/calls")"
assert_contains "it is on PATH for the next step" "$OUT" "STEP-END $D/local/go/bin/go"

echo "12. an older Go elsewhere, first on PATH: the next step gets the new one, the rc file keeps the user's order"
new_case; make_go "$D/usrbin" go1.22.3 mine; CASE_PATH="$D/usrbin/bin"; run_step good; CASE_PATH=; common
assert_contains "the new Go answers in the next step" "$OUT" "STEP-END $D/local/go/bin/go"
assert_eq "the rc line puts it last" "export PATH=\"\$PATH:$D/local/go/bin\"" "$(cat "$D/home/.bashrc")"
assert_contains "the older one still runs" "$("$D/usrbin/bin/go" version)" go1.22.3
assert_eq "nothing was renamed" "go " "$(names)"

echo "13. no temporary folder can be created: Go is left out, the old one is not touched"
new_case; make_go "$D/local/go" go1.22.3 mine; CASE_TMPDIR="$D/missing"; run_step good; CASE_TMPDIR=; common
assert_eq "nothing else is there" "go " "$(names)"
assert_eq "the old one stands" mine "$(cat "$D/local/go/own.txt")"
assert_lacks "the package was not downloaded" "$(cat "$D/calls")" "curl -fsSL https://go.dev/dl/$NEW"
assert_lacks "sudo was not called" "$(cat "$D/calls")" "sudo"
assert_contains "the script says so" "$OUT" "Nem sikerült ideiglenes mappát létrehozni a Go csomagnak"
assert_contains "and that Go is missing" "$OUT" "bumblebee kihagyva"

echo ""
echo "Results: $PASS/$((PASS + FAIL)) passed"
[ "$FAIL" -eq 0 ] || { echo "FAILED: $FAIL tests"; exit 1; }
