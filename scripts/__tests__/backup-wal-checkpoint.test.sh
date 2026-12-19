#!/usr/bin/env bash
# backup.sh must fold the DB's -wal into the main file before archiving, also on
# a host without the sqlite3 CLI (python3's stdlib does it). Synthetic install.
# The no-CLI case runs on a PATH of symlinks to the tools backup.sh needs, sqlite3 left out, so it fails on a script
# that only knows the CLI (the host's own PATH, CLI or not, decides nothing there).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/../backup.sh"
command -v python3 >/dev/null 2>&1 || { echo "SKIP no python3"; exit 0; }
T="$(mktemp -d "${TMPDIR:-/tmp}/bk-wal.XXXXXX")"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/scripts/lib" "$T/store" "$T/home/.claude/skills/x" "$T/home/.claude/scheduled-tasks/y"
echo s > "$T/home/.claude/skills/x/SKILL.md"; echo s > "$T/home/.claude/scheduled-tasks/y/SKILL.md"
cp "$SRC" "$T/scripts/backup.sh"; cp "$HERE/../lib/archive-list-has.sh" "$T/scripts/lib/"
git -C "$T" init -q && git -C "$T" add -A && git -C "$T" -c user.name=t -c user.email=t@t commit -qm init
size() { stat -c %s "$1" 2>/dev/null || stat -f %z "$1" 2>/dev/null || echo 0; }
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1 -- got '$2', want '$3'"; fail=$((fail+1)); fi; }
# $1 label, $2 PATH for the backup run.
case_run() {
  rm -rf "$T/store/claudeclaw.db"* "$T/bk"
  # Leave the data only in the -wal: no autocheckpoint, and _exit skips the close-time checkpoint.
  python3 -I -c 'import sqlite3, os, sys
c = sqlite3.connect(sys.argv[1]); c.execute("PRAGMA journal_mode=WAL"); c.execute("PRAGMA wal_autocheckpoint=0")
c.execute("CREATE TABLE t(x)"); c.execute("INSERT INTO t VALUES (1)"); c.commit(); os._exit(0)' "$T/store/claudeclaw.db"
  local before after rc
  before="$(size "$T/store/claudeclaw.db-wal")"
  ( cd "$T" && PATH="$2" HOME="$T/home" BACKUP_DIR="$T/bk" bash scripts/backup.sh >"$T/out.log" 2>&1 ); rc=$?
  after="$(size "$T/store/claudeclaw.db-wal")"
  check "$1: data sits in the -wal" "$([ "$before" -gt 0 ] && echo yes || echo no)" "yes"
  check "$1: backup exits 0" "$rc" "0"
  check "$1: -wal is truncated after the backup" "$after" "0"
}
case_run "host PATH" "$PATH"
# A PATH without sqlite3: symlinks to the tools backup.sh and archive-list-has.sh call.
mkdir -p "$T/nocli"
for t in bash awk basename cat chmod cp date dirname find git grep hostname ls mkdir mktemp python3 rm sed tail tar gzip wc tr head sort uname env stat; do
  p="$(command -v "$t" 2>/dev/null)" && [ -x "$p" ] && ln -sf "$p" "$T/nocli/$t"
done
[ -e "$T/nocli/sqlite3" ] && { echo "FAIL setup: sqlite3 is on the stripped PATH"; exit 1; }
case_run "no sqlite3 CLI" "$T/nocli"
echo "PASS=$pass FAIL=$fail"; [ "$fail" -eq 0 ]
