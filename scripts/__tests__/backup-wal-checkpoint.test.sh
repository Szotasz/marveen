#!/usr/bin/env bash
# backup.sh must fold the DB's -wal into the main file before archiving, also on
# a host without the sqlite3 CLI (python3's stdlib does it). Synthetic install.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/../backup.sh"
command -v python3 >/dev/null 2>&1 || { echo "SKIP no python3"; exit 0; }
T="$(mktemp -d "${TMPDIR:-/tmp}/bk-wal.XXXXXX")"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/scripts/lib" "$T/store" "$T/home/.claude/skills/x" "$T/home/.claude/scheduled-tasks/y"
echo s > "$T/home/.claude/skills/x/SKILL.md"; echo s > "$T/home/.claude/scheduled-tasks/y/SKILL.md"
cp "$SRC" "$T/scripts/backup.sh"; cp "$HERE/../lib/archive-list-has.sh" "$T/scripts/lib/"
git -C "$T" init -q && git -C "$T" add -A && git -C "$T" -c user.name=t -c user.email=t@t commit -qm init
# Leave the data only in the -wal: no autocheckpoint, and _exit skips the close-time checkpoint.
python3 -I -c 'import sqlite3, os, sys
c = sqlite3.connect(sys.argv[1]); c.execute("PRAGMA journal_mode=WAL"); c.execute("PRAGMA wal_autocheckpoint=0")
c.execute("CREATE TABLE t(x)"); c.execute("INSERT INTO t VALUES (1)"); c.commit(); os._exit(0)' "$T/store/claudeclaw.db"
size() { stat -c %s "$1" 2>/dev/null || stat -f %z "$1" 2>/dev/null || echo 0; }
before="$(size "$T/store/claudeclaw.db-wal")"
( cd "$T" && HOME="$T/home" BACKUP_DIR="$T/bk" bash scripts/backup.sh >"$T/out.log" 2>&1 ); rc=$?
after="$(size "$T/store/claudeclaw.db-wal")"
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1 -- got '$2', want '$3'"; fail=$((fail+1)); fi; }
check "setup: data sits in the -wal" "$([ "$before" -gt 0 ] && echo yes || echo no)" "yes"
check "backup exits 0" "$rc" "0"
check "-wal is truncated after the backup" "$after" "0"
echo "PASS=$pass FAIL=$fail"; [ "$fail" -eq 0 ]
