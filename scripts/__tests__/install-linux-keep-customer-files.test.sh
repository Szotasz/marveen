#!/bin/bash
# The installers used to delete or overwrite three things that can be the customer's own: the NodeSource apt files, a
# file at /swapfile, and a changed skill-factory skill. Each must be kept, its new place printed, and put back when a
# later step fails. The steps are cut from the REAL scripts and run with stubs. Every path is moved under a throwaway
# dir, and the sudo stub refuses any absolute path outside it. Hermetic: no root, no network, nothing installed.
set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail_t() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail_t "$1 (expected '$2', got '$3')"; fi; }
assert_contains() { case "$2" in *"$3"*) pass "$1" ;; *) fail_t "$1 (missing '$3')" ;; esac; }
assert_lacks() { case "$2" in *"$3"*) fail_t "$1 (has '$3')" ;; *) pass "$1" ;; esac; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/keep-files.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
awk '/^NODESOURCE_KEY_FPR=/{on=1} /^NODE_OK=false$/{on=0} on{print}' "$REPO/install-linux.sh" > "$TMP/nodesource.sh"
assert_contains "the NodeSource step was cut from the real script" "$(cat "$TMP/nodesource.sh")" 'nodesource_repo_add() {'
awk '/^# RAM check:/{on=1} on{print} on && /^fi$/{exit}' "$REPO/install-linux.sh" > "$TMP/swap.sh"
assert_contains "the swap step was cut from the real script" "$(cat "$TMP/swap.sh")" 'sudo mkswap /swapfile'
for os in linux macos; do
  awk '/^SKILLS_DIR="\$HOME\/\.claude\/skills"$/{on=1} on{print} on && /^fi$/{exit}' "$REPO/install-$os.sh" > "$TMP/skill-$os.sh"
  assert_contains "$os: the skill step was cut from the real script" "$(cat "$TMP/skill-$os.sh")" 'skills/skill-factory'
done
FPR="$(sed -n 's/^NODESOURCE_KEY_FPR="\([0-9A-F]*\)"$/\1/p' "$REPO/install-linux.sh")"

# Only these tools are on PATH, so nothing of the machine running the test is seen.
mkdir "$TMP/sysbin"
for t in bash awk grep sed cat cp mv rm rmdir mkdir mktemp chmod date dirname cmp install tee ls; do
  f="$(PATH=/usr/bin:/bin command -v "$t")" || { echo "FATAL: no $t in /usr/bin or /bin" >&2; exit 1; }
  ln -s "$f" "$TMP/sysbin/$t"
done

CASE_N=0
new_case() {
  CASE_N=$((CASE_N + 1)); D="$TMP/c$CASE_N"
  mkdir "$D" || { echo "FATAL: the case dir $D already exists" >&2; exit 1; }
  mkdir -p "$D/tmp" "$D/bin" "$D/home" "$D/root"
  : > "$D/calls"
  # macOS's mktemp without a template ignores TMPDIR.
  printf '#!/bin/bash\n[ "$*" != -d ] || set -- -d "$TMPDIR/tmp.XXXXXX"\nexec "%s/mktemp" "$@"\n' "$TMP/sysbin" > "$D/bin/mktemp"
}
# run <step file> [pattern]: OUT, RC. A sudo call whose "<command>:<last argument>" matches the pattern fails; a failing
# install or mv leaves a half-written file behind, like a full disk does.
run() {
  cat > "$D/bin/sudo" <<EOF
#!/bin/bash
echo "sudo \$*" >> "$D/calls"
for a in "\$@"; do case "\$a" in "$D"/*) ;; /*) echo "REFUSED \$a" >> "$D/calls"; exit 99 ;; esac; done
case "\$1:\${!#}" in ${2:-none}) case "\$1" in install|mv) echo HALF > "\${!#}" ;; esac; exit 1 ;; esac
case "\$1" in fallocate) echo new > "\${!#}"; exit 0 ;; mkswap|swapon) exit 0 ;; esac
exec "\$@"
EOF
  chmod +x "$D/bin/"*
  {
    printf 'set -e\ntrap '\''echo "ERR-TRAP line $LINENO"'\'' ERR\n'
    printf 'RED= GREEN= ORANGE= NC= DIM= BOLD=\n'
    printf 'ok() { echo "OK $*"; }\nwarn() { echo "WARN $*"; }\nfail() { echo "FAIL $*"; exit 1; }\nni_answer() { return 1; }\n'
    printf 'source "%s"\n' "$REPO/install-lang.sh"
    cat "$1"
    printf 'echo STEP-END\n'
  } > "$D/step.sh"
  OUT="$(printf 'i\n' | HOME="$D/home" TMPDIR="$D/tmp" MARVEEN_LANG="${CASE_LANG:-hu}" PATH="$D/bin:$TMP/sysbin" "$TMP/sysbin/bash" "$D/step.sh" 2>&1)"; RC=$?
}
# What is true after every case.
common() {
  assert_lacks "without the error trap" "$OUT" "ERR-TRAP"
  assert_lacks "sudo stayed in the throwaway dir" "$(cat "$D/calls")" "REFUSED"
  assert_eq "nothing left in the temp dir" "" "$(ls -A "$D/tmp")"
}

# ── NodeSource ──
KEYRING=usr/share/keyrings/nodesource.gpg; LIST=etc/apt/sources.list.d/nodesource.list
SOURCES=etc/apt/sources.list.d/nodesource.sources; PIN=etc/apt/preferences.d/nodejs
# run_ns [failing sudo pattern] [rc of apt-get update]
run_ns() {
  printf '#!/bin/bash\necho amd64\n' > "$D/bin/dpkg"
  printf '#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo key > "$2"; shift; done\nexit 0\n' > "$D/bin/curl"
  printf '#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo NEW-KEY > "$2"; shift; done\nexit 0\n' > "$D/bin/gpg"
  sed -e "s#^\(NODESOURCE_[A-Z_]*=\"\)/#\1$D/root/#" "$TMP/nodesource.sh" > "$D/ns.sh"
  ! grep -qE '="/(usr|etc|var/backups)' "$D/ns.sh" && grep -q "^NODESOURCE_APT_PIN=\"$D/root/" "$D/ns.sh" || { echo "FATAL: the path constants were not moved" >&2; exit 1; }
  {
    printf 'nodesource_key_fpr() { echo %s; }\n' "$FPR"
    printf 'apt_run() { echo "apt_run $*" >> "%s/calls"; [ "$1" != update ] || return %s; }\n' "$D" "${2:-0}"
    printf 'nodesource_repo_add\n'
  } >> "$D/ns.sh"
  run "$D/ns.sh" "${1:-none}"
  common
}
put() { mkdir -p "$(dirname "$D/root/$1")"; echo "$2" > "$D/root/$1"; }
put_all() { put "$KEYRING" my-key; put "$LIST" my-list; put "$SOURCES" my-sources; put "$PIN" my-pin; }
kept() { ls -d "$D/root/var/backups/"* 2>/dev/null; }
mine() { cat "$D/root/$KEYRING" "$D/root/$LIST" "$D/root/$SOURCES" "$D/root/$PIN" 2>&1 | tr '\n' ' '; }
ALL_MINE="my-key my-list my-sources my-pin "
assert_ours() {
  assert_eq "our key is in place" NEW-KEY "$(cat "$D/root/$KEYRING")"
  assert_contains "our sources file too" "$(cat "$D/root/$SOURCES")" "URIs: https://deb.nodesource.com/node_22.x"
  assert_contains "and our pin" "$(cat "$D/root/$PIN")" "Pin: origin deb.nodesource.com"
}

echo "1. NodeSource, nothing there: our three files, nothing kept, nothing said"
new_case; run_ns
assert_eq "rc" 0 "$RC"; assert_ours
assert_eq "no folder was made" "" "$(kept)"
assert_lacks "no word of old files" "$OUT" "WARN"

echo "2. NodeSource, four files of the customer's: all moved whole, each new place printed"
new_case; put_all; run_ns
assert_eq "rc" 0 "$RC"; assert_ours
assert_eq "one folder" 1 "$(kept | grep -c .)"
assert_eq "the four files are in it" "nodejs nodesource.gpg nodesource.list nodesource.sources " "$(ls "$(kept)" | tr '\n' ' ')"
assert_eq "whole" "my-pin my-key my-list my-sources " "$(cd "$(kept)" && cat nodejs nodesource.gpg nodesource.list nodesource.sources | tr '\n' ' ')"
assert_eq "the old .list no longer stands beside ours" no "$([ -e "$D/root/$LIST" ] && echo yes || echo no)"
for f in "$KEYRING" "$LIST" "$SOURCES" "$PIN"; do
  assert_contains "the move of ${f##*/} is printed" "$OUT" "WARN Ez a fájl már ott volt. Nem töröltem, csak áthelyeztem: $D/root/$f -> $(kept)/${f##*/}"
done
assert_eq "the folder can be read by the user" 755 "$(stat -c %a "$(kept)" 2>/dev/null || stat -f %Lp "$(kept)")"
assert_lacks "nothing was deleted" "$(cat "$D/calls")" "sudo rm"

echo "3. NodeSource, a second run on our own files: nothing moved, nothing written, and apt can read them"
new_case; run_ns; chmod 600 "$D/root/$KEYRING"; : > "$D/calls"; run_ns
assert_eq "rc" 0 "$RC"; assert_ours
assert_eq "no folder was made" "" "$(kept)"
assert_lacks "nothing was written again" "$(cat "$D/calls")" "sudo install"
assert_eq "the keyring is readable" 644 "$(stat -c %a "$D/root/$KEYRING" 2>/dev/null || stat -f %Lp "$D/root/$KEYRING")"

echo "4. NodeSource, only the pin is the customer's: only that one moves"
new_case; put "$PIN" my-pin; CASE_LANG=en; run_ns; CASE_LANG=
assert_eq "rc" 0 "$RC"; assert_ours
assert_eq "one file is kept" "nodejs " "$(ls "$(kept)" | tr '\n' ' ')"
assert_contains "in English" "$OUT" "WARN This file was already there. It was not deleted, only moved: $D/root/$PIN -> $(kept)/nodejs"

echo "5. NodeSource, the sources file is a link, even to the same bytes: the link moves, its target is not written"
new_case; run_ns; mv "$D/root/$SOURCES" "$D/home/own.sources"; ln -s "$D/home/own.sources" "$D/root/$SOURCES"
before="$(cat "$D/home/own.sources")"; run_ns
assert_eq "rc" 0 "$RC"; assert_ours
assert_eq "the link is kept as a link" "$D/home/own.sources" "$(readlink "$(kept)/nodesource.sources")"
assert_eq "its target is unchanged" "$before" "$(cat "$D/home/own.sources")"
assert_eq "ours is a file of its own" no "$([ -L "$D/root/$SOURCES" ] && echo yes || echo no)"

echo "6. NodeSource, a write fails half way: everything of the customer's is back"
new_case; put_all; run_ns 'install:*/nodesource.sources'
assert_eq "the installer stops" 1 "$RC"
assert_eq "all four are back" "$ALL_MINE" "$(mine)"
assert_eq "no folder is left" "" "$(kept)"
assert_contains "the script says so" "$OUT" "WARN Az áthelyezett fájlok visszakerültek a helyükre."
assert_contains "and names the step" "$OUT" "FAIL A NodeSource apt-tároló hozzáadása ennél a lépésnél elakadt: $D/root/$SOURCES"

echo "7. NodeSource, apt-get update fails after the write: the same"
new_case; put_all; run_ns none 100
assert_eq "the installer stops" 1 "$RC"
assert_eq "all four are back" "$ALL_MINE" "$(mine)"
assert_eq "no folder is left" "" "$(kept)"
assert_contains "the script says so" "$OUT" "visszakerültek a helyükre"
assert_contains "and names the step" "$OUT" "elakadt: apt-get update"

echo "8. NodeSource, apt-get update fails on a machine that had none: none of ours is left"
new_case; run_ns none 100
assert_eq "the installer stops" 1 "$RC"
assert_eq "no file is left" "" "$(find "$D/root" -type f)"
assert_lacks "no word of old files" "$OUT" "WARN"

echo "9. NodeSource, a file cannot be moved: nothing is written, the one already moved is back"
new_case; put_all; run_ns 'mv:*/nodesource.list'
assert_eq "the installer stops" 1 "$RC"
assert_lacks "nothing was written" "$(cat "$D/calls")" "sudo install"
assert_eq "all four are in place" "$ALL_MINE" "$(mine)"
assert_eq "no folder is left" "" "$(kept)"

echo "10. NodeSource, a file cannot be put back: the script names the folder, the file is in it"
new_case; put_all; run_ns "mv:$D/root/$KEYRING" 100
assert_eq "the installer stops" 1 "$RC"
assert_eq "the file is whole in the folder" my-key "$(cat "$(kept)/nodesource.gpg")"
assert_eq "the others are back" "my-list my-sources my-pin " "$(cat "$D/root/$LIST" "$D/root/$SOURCES" "$D/root/$PIN" | tr '\n' ' ')"
assert_contains "the place is printed" "$OUT" "Egyet sem töröltem, tedd vissza őket kézzel. Itt vannak: $(kept)"
assert_lacks "and it does not claim they are back" "$OUT" "visszakerültek"

echo "11. NodeSource, no backup folder can be made: nothing is touched"
new_case; put_all; run_ns 'mktemp:*'
assert_eq "the installer stops" 1 "$RC"
assert_eq "all four are in place" "$ALL_MINE" "$(mine)"
new_case; put_all; run_ns 'chmod:*/var/backups/*'
assert_eq "the folder cannot be opened up: the installer stops" 1 "$RC"
assert_eq "all four are in place" "$ALL_MINE" "$(mine)"
assert_eq "no folder is left" "" "$(kept)"
assert_lacks "nothing was moved, so nothing is said to be back" "$OUT" "visszakerültek"

# ── swap ──
# run_swap: 1 GB of memory, no swap; the answer to a question would be yes. /swapfile is moved under the case dir.
run_swap() {
  printf '#!/bin/bash\nprintf "Mem: 1024 0 0\\nSwap: 0 0 0\\n"\n' > "$D/bin/free"
  printf '#!/bin/bash\necho "%s/swapfile"\n' "$D" > "$D/bin/swapon"
  printf '%s/swapfile none swap sw 0 0\n' "$D" > "$D/fstab"
  sed -e "s#/swapfile#$D/swapfile#g" -e "s#/etc/fstab#$D/fstab#g" "$TMP/swap.sh" > "$D/swap.sh"
  run "$D/swap.sh"
  assert_eq "rc" 0 "$RC"
  assert_contains "the installer goes on" "$OUT" "STEP-END"
  common
}
assert_swap_untouched() {
  assert_eq "sudo was not called" "" "$(cat "$D/calls")"
  assert_contains "the script says what it found" "$OUT" "WARN A /swapfile helyén már van egy fájl. Nem nyúltam hozzá, és új swap fájlt nem hoztam létre. A mérete: "
  assert_contains "and the command that does not format" "$OUT" "      sudo swapon $D/swapfile"
  assert_lacks "no formatting command is offered" "$OUT" "mkswap"
}

echo "12. swap, no /swapfile: created as before"
new_case; run_swap
assert_contains "it is formatted" "$(cat "$D/calls")" "sudo mkswap $D/swapfile"
assert_contains "and switched on" "$OUT" "OK 2 GB swap aktivalva"

echo "13. swap, a file already at /swapfile: not touched, no question"
new_case; head -c 4096 /dev/zero > "$D/swapfile"; echo mine >> "$D/swapfile"; sum="$(cksum < "$D/swapfile")"; run_swap
assert_swap_untouched
assert_eq "the file is unchanged" "$sum" "$(cksum < "$D/swapfile")"
assert_lacks "the size is known" "$OUT" "A mérete: ?"

echo "14. swap, /swapfile is a link to nowhere: not touched either"
new_case; ln -s "$D/home/elsewhere" "$D/swapfile"; run_swap
assert_swap_untouched
assert_eq "nothing was created behind the link" "" "$(ls -A "$D/home")"

echo "15. swap, the same in English"
new_case; echo mine > "$D/swapfile"; CASE_LANG=en; run_swap; CASE_LANG=
assert_contains "what was found" "$OUT" "There is already a file at /swapfile. It was not touched"
assert_contains "the hint" "$OUT" "it does not format or delete anything"

# ── skill-factory, the step of both installers ──
SKILL_SRC="$REPO/skills/skill-factory/SKILL.md"
assert_eq "the skill is one file, as the step expects" "SKILL.md" "$(ls -A "$REPO/skills/skill-factory")"
# run_skill <linux|macos>; OK_TEXT is that installer's own success line
run_skill() {
  { printf 'INSTALL_DIR="%s"\n' "$REPO"; cat "$TMP/skill-$1.sh"; } > "$D/skill.sh"
  run "$D/skill.sh"
  assert_eq "$1: rc" 0 "$RC"
  assert_contains "$1: the installer goes on" "$OUT" "STEP-END"
  common
  SK="$D/home/.claude/skills/skill-factory"; BEFORE="$D/home/.claude/skills-before"
}
installed() { case "$OUT" in *"skill-factory telepitve"*|*"skill-factory telepítve"*) echo yes ;; *) echo no ;; esac; }
same() { cmp -s "$SKILL_SRC" "$1" && echo yes || echo no; }

for os in linux macos; do
  echo "16. $os, skill-factory, none there: installed, nothing kept"
  new_case; run_skill $os
  assert_eq "the skill is the repo's" yes "$(same "$SK/SKILL.md")"
  assert_eq "it says so" yes "$(installed)"
  assert_eq "no other folder" skills "$(ls -A "$D/home/.claude")"
  assert_eq "no leftover" SKILL.md "$(ls -A "$SK")"

  echo "17. $os, skill-factory, the customer changed it: the copy is outside the skills folder, its place printed"
  new_case; mkdir -p "$D/home/.claude/skills/skill-factory"; echo mine > "$D/home/.claude/skills/skill-factory/SKILL.md"
  echo own > "$D/home/.claude/skills/skill-factory/own.txt"; run_skill $os
  assert_eq "the skill is the repo's" yes "$(same "$SK/SKILL.md")"
  assert_eq "the old one is whole" mine "$(cat "$BEFORE"/*/SKILL.md)"
  assert_contains "its place is printed" "$OUT" "WARN A skill-factory skilled eltért az újtól, ezért az új került a helyére. A tiédet nem töröltem, a másolata itt van: $(ls -d "$BEFORE"/*)/SKILL.md"
  assert_eq "the customer's other file stays" own "$(cat "$SK/own.txt")"
  assert_eq "no second skill is in the skills folder" skill-factory "$(ls -A "$D/home/.claude/skills")"
  assert_eq "no leftover" "SKILL.md own.txt " "$(LC_ALL=C ls -A "$SK" | tr '\n' ' ')"

  echo "18. $os, skill-factory, the same file: no copy"
  new_case; mkdir -p "$D/home/.claude/skills/skill-factory"; cp "$SKILL_SRC" "$D/home/.claude/skills/skill-factory/SKILL.md"; run_skill $os
  assert_eq "no copy was made" skills "$(ls -A "$D/home/.claude")"
  assert_eq "it counts as installed" yes "$(installed)"
  assert_lacks "no word of a copy" "$OUT" "WARN"

  echo "19. $os, skill-factory, the folder or the file is a link: what is behind it is not touched"
  new_case; mkdir -p "$D/home/.claude/skills" "$D/home/repo"; echo mine > "$D/home/repo/SKILL.md"
  ln -s "$D/home/repo" "$D/home/.claude/skills/skill-factory"; run_skill $os
  assert_eq "folder link: the file is unchanged" mine "$(cat "$D/home/repo/SKILL.md")"
  assert_contains "folder link: the script says so" "$OUT" "WARN A skill-factory skill egy link, ezért nem nyúltam hozzá, és az újat nem telepítettem: $SK"
  assert_eq "folder link: it does not claim an install" no "$(installed)"
  new_case; mkdir -p "$D/home/.claude/skills/skill-factory"; echo mine > "$D/home/own.md"
  ln -s "$D/home/own.md" "$D/home/.claude/skills/skill-factory/SKILL.md"; run_skill $os
  assert_eq "file link: the file is unchanged" mine "$(cat "$D/home/own.md")"
  assert_eq "file link: it is still a link" "$D/home/own.md" "$(readlink "$SK/SKILL.md")"
  assert_eq "file link: it does not claim an install" no "$(installed)"
done

# fail_tool <tool> <pattern of its last argument>: that one call of the tool fails
fail_tool() {
  printf '#!/bin/bash\ncase "${!#}" in %s) exit 1 ;; esac\nexec "%s/%s" "$@"\n' "$2" "$TMP/sysbin" "$1" > "$D/bin/$1"
}
for broken in 'cp */.SKILL.md.*' 'cp */skills-before/*' 'mktemp */skills-before/*' 'mv */SKILL.md'; do
  echo "20. skill-factory, \"$broken\" fails: the customer's skill is unchanged, no copy and no leftover"
  new_case; mkdir -p "$D/home/.claude/skills/skill-factory"; echo mine > "$D/home/.claude/skills/skill-factory/SKILL.md"
  fail_tool "${broken%% *}" "${broken#* }"; run_skill linux
  assert_eq "the skill is the customer's" mine "$(cat "$SK/SKILL.md")"
  assert_eq "no leftover" SKILL.md "$(ls -A "$SK")"
  assert_eq "no copy of it anywhere" "" "$(find "$BEFORE" -type f 2>/dev/null)"
  assert_contains "the script says so" "$OUT" "WARN Az új skill-factory skillt nem sikerült telepíteni."
  assert_eq "it does not claim an install" no "$(installed)"
done

echo ""
echo "Results: $PASS/$((PASS + FAIL)) passed"
[ "$FAIL" -eq 0 ] || { echo "FAILED: $FAIL tests"; exit 1; }
