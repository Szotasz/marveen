#!/bin/bash
# Test: scripts/backup.sh records a backup folder outside the install's own backups/ in store/backup-dirs.txt
# (RELAYBACKUPS0102), before anything is copied there, and never fails because of it.
# Run: bash scripts/__tests__/backup-dirs-recorded.test.sh
#
# Hermetic: throwaway repos and HOMEs under one temp dir. The cases do not depend on each other and run side by side.

set -u

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(cd "$(mktemp -d)" && pwd -P)"
trap 'chmod -R u+w "$TMP" 2>/dev/null; rm -rf "$TMP"' EXIT

pass() { echo "  PASS: $1"; }
fail() { echo "  FAIL: $1"; }
check() { local what="$1"; shift; if "$@"; then pass "$what"; else fail "$what"; fi; }
has() { case "$1" in *"$2"*) return 0 ;; *) return 1 ;; esac; }
hasnt() { ! has "$1" "$2"; }

# A throwaway install in $C/repo with a home in $C/home; the list is $LIST.
new_install() {
  C="$TMP/$1"; R="$C/repo"; H="$C/home"; LIST="$R/store/backup-dirs.txt"
  mkdir -p "$R/scripts/lib" "$R/store" "$H/.claude/skills/demo" "$H/.claude/scheduled-tasks/demo" "$C/tmp"
  cp "$REPO/scripts/backup.sh" "$REPO/scripts/backup-nightly.sh" "$R/scripts/"
  cp "$REPO/scripts/lib/archive-list-has.sh" "$R/scripts/lib/"
  sqlite3 "$R/store/claudeclaw.db" 'CREATE TABLE t(x);' 2>/dev/null || printf 'db' > "$R/store/claudeclaw.db"
  printf 'x' > "$H/.claude/skills/demo/SKILL.md"; printf 'x' > "$H/.claude/scheduled-tasks/demo/SKILL.md"
}
# run <script> [VAR=value ...]  -- OUT and RC
run() { local script="$1"; shift; OUT="$(cd "$R" && env HOME="$H" TMPDIR="$C/tmp" "$@" bash "scripts/$script" 2>&1)"; RC=$?; }
listed() { [ "$(cat "$LIST" 2>/dev/null)" = "$1" ]; }

case_default() {
  new_install default
  run backup.sh
  check "default: the backup succeeds" [ "$RC" -eq 0 ]
  check "default: nothing is recorded" [ ! -e "$LIST" ]
  run backup.sh BACKUP_DIR="$R/store/../backups/."
  check "default, written another way: nothing is recorded" [ ! -e "$LIST" ]
}
case_custom() {
  new_install custom
  local dir="$C/my mentés"
  # The moment the staging folder is made: the record has to be there already.
  mkdir "$C/bin"
  printf '#!/bin/bash\ncase "$*" in *.stage.*) cp "%s" "%s/at-stage" 2>/dev/null ;; esac\nexec /usr/bin/mktemp "$@"\n' "$LIST" "$C" > "$C/bin/mktemp"
  chmod +x "$C/bin/mktemp"
  run backup.sh BACKUP_DIR="$dir" PATH="$C/bin:$PATH"
  check "custom: the backup succeeds" [ "$RC" -eq 0 ]
  check "custom: recorded" listed "$dir"
  check "custom: recorded before the staging folder is made" cmp -s "$LIST" "$C/at-stage"
  check "custom: only its owner can read the list" [ -n "$(find "$LIST" -perm 600)" ]
  check "custom: says that a running agent has to be restarted" has "$OUT" "has to be restarted"
  check "custom: no warning about a folder the agents need" hasnt "$OUT" "is or holds a folder"
  check "custom: the list is in the archive" has "$(tar -tzf "$dir"/claudeclaw-*.tar.gz)" "repo/store/backup-dirs.txt"
  ln -s "$dir" "$C/link"
  run backup.sh BACKUP_DIR="$C/link"
  check "the same folder through a link: still one line" listed "$dir"
  check "the same folder again: nothing is said" hasnt "$OUT" "is recorded"
}
case_linked() {
  new_install linked
  mkdir "$C/disk"; ln -s "$C/disk" "$R/backups"
  run backup.sh
  check "backups/ is a link: the backup succeeds" [ "$RC" -eq 0 ]
  check "backups/ is a link: its target is recorded" listed "$C/disk"
}
case_second() {
  new_install second
  mkdir "$C/copy"
  printf '/written/by/hand' > "$LIST"; chmod 644 "$LIST"
  run backup-nightly.sh MARVEEN_BACKUP_COPY_DIR="$C/copy"
  check "second copy: succeeds" [ "$RC" -eq 0 ]
  check "second copy: recorded on a line of its own" listed "$(printf '/written/by/hand\n%s' "$C/copy")"
  check "a list others could read is closed to them" [ -n "$(find "$LIST" -perm 600)" ]
}
case_unwritable() {
  new_install unwritable
  mkdir "$LIST"
  run backup.sh BACKUP_DIR="$C/out"
  check "the list cannot be written: the backup succeeds" [ "$RC" -eq 0 ]
  check "the list cannot be written: it is said" has "$OUT" "could not be recorded"
}
case_names() {
  new_install names
  local nl=$'\n' bad n=0
  printf '\n' > "$LIST"
  for bad in "new${nl}line" "end${nl}" 'quo"te' 'back\slash' 'st*r' 'wh?t' 'op[en' 'clo]se'; do
    n=$((n + 1))
    run backup.sh BACKUP_DIR="$C/$bad"
    check "odd name $n: the backup succeeds" [ "$RC" -eq 0 ]
    check "odd name $n: it is said" has "$OUT" "could not be recorded"
  done
  check "odd names: none is recorded" [ "$(wc -c < "$LIST" | tr -d ' ')" = 1 ]
}
case_wide() {
  new_install wide
  # Codex behind a whole link in tools/, behind a relative one in rel/.
  local dir
  for dir in tools rel; do
    mkdir -p "$C/$dir/real" "$C/$dir/bin"
    printf '#!/bin/bash\n' > "$C/$dir/real/codex"; chmod +x "$C/$dir/real/codex"
  done
  ln -s "$C/tools/real/codex" "$C/tools/bin/codex"
  ln -s ../real/codex "$C/rel/bin/codex"
  for dir in "$R" "$H" "$C" "$C/tmp" "$C/tools/real" "$C/tools/bin" "$C/rel/real"; do
    local bin="$C/tools/bin"; [ "$dir" = "$C/rel/real" ] && bin="$C/rel/bin"
    run backup.sh BACKUP_DIR="$dir" PATH="$bin:$PATH"
    check "${dir#"$TMP/"}: the backup succeeds" [ "$RC" -eq 0 ]
    check "${dir#"$TMP/"}: says that the agents can read it" has "$OUT" "is or holds a folder"
    check "${dir#"$TMP/"}: does not promise that a restart hides it" hasnt "$OUT" "has to be restarted"
  done
  run backup.sh BACKUP_DIR="$H/backups" PATH="$C/tools/bin:$PATH"
  check "a folder of its own in the home: no warning" hasnt "$OUT" "is or holds a folder"
}

CASES="default custom linked second unwritable names wide"
for c in $CASES; do ( "case_$c"; echo "  END: $c" ) > "$TMP/$c.log" 2>&1 & done
wait
echo "backup.sh: store/backup-dirs.txt"
echo "================================"
for c in $CASES; do
  cat "$TMP/$c.log"
  grep -q "^  END: $c\$" "$TMP/$c.log" || echo "  FAIL: $c did not run to its end"
done | tee "$TMP/all.log"
PASS="$(grep -c '^  PASS: ' "$TMP/all.log")"; FAIL="$(grep -c '^  FAIL: ' "$TMP/all.log")"
echo
echo "Result: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] && [ "$PASS" -gt 0 ]
