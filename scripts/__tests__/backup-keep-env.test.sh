#!/usr/bin/env bash
# BACKUP_KEEP sets how many archives the retention sweep keeps (default 14), and
# a bad value stops the run before anything is built or pruned. Synthetic install.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/../backup.sh"
T="$(mktemp -d "${TMPDIR:-/tmp}/bk-keep.XXXXXX")"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/scripts/lib" "$T/store" "$T/home/.claude/skills/x" "$T/home/.claude/scheduled-tasks/y" "$T/bk"
echo s > "$T/home/.claude/skills/x/SKILL.md"; echo s > "$T/home/.claude/scheduled-tasks/y/SKILL.md"
echo db > "$T/store/claudeclaw.db"
cp "$SRC" "$T/scripts/backup.sh"; cp "$HERE/../lib/archive-list-has.sh" "$T/scripts/lib/"
git -C "$T" init -q && git -C "$T" add -A && git -C "$T" -c user.name=t -c user.email=t@t commit -qm init
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1 -- got '$2', want '$3'"; fail=$((fail+1)); fi; }
seed() { rm -f "$T"/bk/claudeclaw-*.tar.gz; for i in 1 2 3 4 5; do touch -t "2020010${i}0000" "$T/bk/claudeclaw-2020010$i-000000.tar.gz"; done; }
run() { ( cd "$T" && HOME="$T/home" BACKUP_DIR="$T/bk" "$@" bash scripts/backup.sh >"$T/out.log" 2>&1 ); echo $?; }
count() { ls "$T"/bk/claudeclaw-*.tar.gz | wc -l | tr -d ' '; }

seed; check "BACKUP_KEEP=2 exits 0" "$(run env BACKUP_KEEP=2)" "0"
check "BACKUP_KEEP=2 leaves 2 archives" "$(count)" "2"
seed; check "default run exits 0" "$(run env)" "0"
check "default keeps all 6 (below 14)" "$(count)" "6"
for bad in 0 abc -1 10000 18446744073709551615 18446744073709551616; do
  seed; check "BACKUP_KEEP='$bad' exits 2" "$(run env "BACKUP_KEEP=$bad")" "2"
  check "  ... and prunes nothing" "$(count)" "5"
done
echo "PASS=$pass FAIL=$fail"; [ "$fail" -eq 0 ]
