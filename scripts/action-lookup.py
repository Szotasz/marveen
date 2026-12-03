#!/usr/bin/env python3
"""action-lookup: read-only search for one key across the durable records (#2838).

Before an agent claims "this is already deployed / merged / sent" or "not yet",
it looks the key up here instead of answering from its context.

Usage:
  python3 scripts/action-lookup.py <key> [--days N] [--until "YYYY-MM-DD HH:MM"] [--max 60]
                                   [--root DIR] [--projects DIR]

Sources (all opened read-only):
  - store/claudeclaw.db (sqlite, mode=ro): agent_messages (content, result),
    approvals (action_description), kanban_comments (content),
    kanban_cards (title), daily_logs (content), memories (content),
    action_log (summary, keys) when the table exists
  - git log --all + reflog of the install root and, with --projects, of every
    git repo directly under that dir

Matching is case-insensitive and accent-insensitive (NFKD, combining marks
stripped, casefold) on both the key and the text.

Time window: [end - N days, end], where end is --until (install-local time:
MARVEEN_TZ when set, else the host zone) or now. Output is sorted by time
ascending, one line per hit:
  YYYY-MM-DD HH:MM | source | id | excerpt
A leading '*' marks hits whose record text contains a done-word (live, done,
merge(d), deploy(ed), or the Hungarian eles, elesben, kesz; whole word,
accent-insensitive).

Exit code: 0 = at least one hit, 1 = no hit, 2 = error. A source that cannot
be read (missing or unreadable database, git missing, failing or timing out on
a repo) is an error, never an empty result; only an absent table is skipped.

Secrets: the vault tables are never read, token/.env files are never opened,
and token-like strings are redacted where recognised (a list of known shapes,
hygiene rather than a boundary).
"""
import argparse
import datetime as dt
import glob
import os
import re
import sqlite3
import subprocess
import sys
import time
import unicodedata

try:
    from zoneinfo import ZoneInfo
    _ZONE_NAME = (os.environ.get("MARVEEN_TZ") or "").strip()
    TZ = ZoneInfo(_ZONE_NAME) if _ZONE_NAME else None
except Exception:  # tzdata missing or a bad name: fall back to the system local zone
    TZ = None

DEFAULT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

EXCERPT_LEN = 160
MARK_RE = re.compile(r"\b(live|done|merge|merged|deploy|deployed|eles|elesben|kesz)\b")

# Token-like shapes redacted where recognised.
SECRET_RES = [
    re.compile(r"sk-[A-Za-z0-9_\-]{16,}"),
    re.compile(r"sk_(?:live|test)_[A-Za-z0-9]{16,}"),  # stripe
    re.compile(r"whsec_[A-Za-z0-9]{16,}"),  # stripe webhook secret
    re.compile(r"eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]*"),  # JWT
    re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"xox[abprs]-[A-Za-z0-9\-]{10,}"),
    re.compile(r"AIza[A-Za-z0-9_\-]{30,}"),
    re.compile(r"ya29\.[A-Za-z0-9_\-]{20,}"),
    re.compile(r"\b\d{8,10}:[A-Za-z0-9_\-]{30,}\b"),  # telegram bot token
    re.compile(r"(?i)bearer\s+[A-Za-z0-9._\-]{16,}"),
    re.compile(r"(?i)(token|secret|password|passwd|api[_-]?key)(\"?\s*[:=]\s*\"?)[^\s\",]{8,}"),
]


def fold(s):
    """Accent- and case-insensitive form of a string."""
    return "".join(c for c in unicodedata.normalize("NFKD", s)
                   if not unicodedata.combining(c)).casefold()


def fold_with_map(s):
    """Folded string plus, for each folded char, the index of its source char."""
    out, idx = [], []
    for i, ch in enumerate(s):
        f = fold(ch)
        out.append(f)
        idx.extend([i] * len(f))
    return "".join(out), idx


def redact(s):
    for rx in SECRET_RES:
        if rx.groups >= 2:
            s = rx.sub(lambda m: m.group(1) + m.group(2) + "[REDACTED]", s)
        else:
            s = rx.sub("[REDACTED]", s)
    return s


def excerpt(text, key_f):
    """Return the excerpt around the first accent-insensitive match, or None."""
    folded, idx = fold_with_map(text)
    pos = folded.find(key_f)
    if pos < 0:
        return None
    start_o = idx[pos]
    end_o = idx[min(pos + len(key_f), len(idx)) - 1] + 1
    ctx = max(0, (EXCERPT_LEN - (end_o - start_o)) // 2)
    a = max(0, start_o - ctx)
    b = min(len(text), end_o + ctx)
    snippet = " ".join(text[a:b].split())
    if len(snippet) > EXCERPT_LEN + 20:
        snippet = snippet[:EXCERPT_LEN + 20]
    return ("..." if a > 0 else "") + snippet + ("..." if b < len(text) else "")


def fmt_time(ts):
    d = dt.datetime.fromtimestamp(ts, TZ) if TZ else dt.datetime.fromtimestamp(ts)
    return d.strftime("%Y-%m-%d %H:%M")


def parse_local(s):
    d = dt.datetime.strptime(s.strip(), "%Y-%m-%d %H:%M")
    if TZ:
        return d.replace(tzinfo=TZ).timestamp()
    return time.mktime(d.timetuple())


class Hits:
    def __init__(self, key_f, since, until):
        self.key_f = key_f
        self.since = since
        self.until = until
        self.items = []

    def add(self, ts, source, ident, text):
        if ts is None or not text:
            return
        try:
            ts = float(ts)
        except (TypeError, ValueError):
            return
        if ts < self.since or ts > self.until:
            return
        if self.key_f not in fold(text):
            return
        # Redact the whole record before cutting, so a token cut by the window is still caught;
        # if the key sat inside a redacted token, show the record head rather than drop the hit.
        red = redact(text)
        ex = excerpt(red, self.key_f) or excerpt(red, "")
        marked = bool(MARK_RE.search(fold(text)))
        self.items.append((ts, marked, source, str(ident), ex))


# ---------------------------------------------------------------- sqlite

def table_cols(con, table):
    # An absent table gives an empty set (skipped); an unreadable DB raises.
    return {r[1] for r in con.execute("PRAGMA table_info(%s)" % table)}


def search_db(db_path, hits):
    if not os.path.isfile(db_path):
        raise FileNotFoundError("no database at %s" % db_path)
    con = sqlite3.connect("file:%s?mode=ro" % db_path, uri=True)
    con.create_function("fold", 1, lambda s: fold(s) if isinstance(s, str) else s,
                        deterministic=True)
    like = "%" + hits.key_f + "%"
    lo, hi = int(hits.since), int(hits.until) + 1

    # (table, id col, time col candidates, text cols, label cols)
    specs = [
        ("agent_messages", "id", ["created_at"], ["content", "result"], ["from_agent", "to_agent"]),
        ("approvals", "id", ["requested_at", "created_at"], ["action_description"], ["agent_id", "category"]),
        ("kanban_comments", "id", ["created_at"], ["content"], ["card_id", "author"]),
        ("kanban_cards", "id", ["created_at", "updated_at"], ["title"], ["status", "assignee"]),
        ("daily_logs", "id", ["created_at"], ["content"], ["agent_id"]),
        ("memories", "id", ["created_at"], ["content"], ["agent_id", "category"]),
        ("action_log", "id", ["created_at"], ["summary", "keys"], ["type", "agent_id"]),
    ]
    try:
        for table, idcol, tcands, tcols, lcols in specs:
            cols = table_cols(con, table)
            if not cols or idcol not in cols:
                continue
            tcol = next((c for c in tcands if c in cols), None)
            tcols = [c for c in tcols if c in cols]
            lcols = [c for c in lcols if c in cols]
            if not tcol or not tcols:
                continue
            where = " OR ".join("fold(%s) LIKE ?" % c for c in tcols)
            sql = "SELECT %s, %s, %s%s FROM %s WHERE %s >= ? AND %s <= ? AND (%s)" % (
                idcol, tcol, ", ".join(tcols), "".join(", " + c for c in lcols),
                table, tcol, tcol, where)
            for row in con.execute(sql, [lo, hi] + [like] * len(tcols)):
                rid, ts = row[0], row[1]
                texts = row[2:2 + len(tcols)]
                labels = row[2 + len(tcols):]
                for col, text in zip(tcols, texts):
                    if not isinstance(text, str) or hits.key_f not in fold(text):
                        continue
                    src = table if col == tcols[0] else "%s.%s" % (table, col)
                    if table == "agent_messages":
                        ident = "#%s %s->%s" % (rid, labels[0], labels[1])
                    else:
                        ident = "#%s %s" % (rid, " ".join(str(x) for x in labels if x))
                    hits.add(ts, src, ident.strip(), text)
                    break  # one hit per row
    finally:
        con.close()


# ---------------------------------------------------------------- git

def git(repo, args):
    try:
        p = subprocess.run(["git", "-C", repo] + args, capture_output=True,
                           text=True, errors="replace", timeout=30)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise RuntimeError("git %s on %s: %s" % (args[0], repo, e)) from e
    if p.returncode != 0:
        raise RuntimeError("git %s on %s: exit %d: %s" % (args[0], repo, p.returncode,
                                                          p.stderr.strip()[:200]))
    return p.stdout


def search_git(repo, hits):
    name = os.path.basename(os.path.normpath(repo))
    since_iso = dt.datetime.fromtimestamp(hits.since, dt.timezone.utc).strftime(
        "%Y-%m-%d %H:%M:%S +0000")
    out = git(repo, ["log", "--all", "--since=" + since_iso,
                     "--format=%x1e%ct%x1f%H%x1f%h%x1f%an%x1f%B"])
    for rec in out.split("\x1e"):
        parts = rec.split("\x1f")
        if len(parts) < 5:
            continue
        ts, full, short, author, body = parts[0], parts[1], parts[2], parts[3], parts[4]
        if hits.key_f not in fold("%s %s %s" % (full, author, body.strip())):
            continue
        # Show the body in the excerpt; if only the sha matched, show the subject.
        shown = body.strip() if hits.key_f in fold(body) else "%s %s" % (short, body.strip())
        hits.add(ts, "git", "%s@%s %s" % (name, short, author), shown)

    out = git(repo, ["reflog", "show", "--all", "--date=unix",
                     "--format=%x1e%gd%x1f%H%x1f%h%x1f%gs"])
    for rec in out.split("\x1e"):
        parts = rec.split("\x1f")
        if len(parts) < 4:
            continue
        m = re.match(r"(.*)@\{(\d+)\}$", parts[0].strip())
        if not m:
            continue
        ref, ts = m.group(1), m.group(2)
        full, short, subj = parts[1], parts[2], parts[3].strip()
        if hits.key_f not in fold("%s %s %s" % (full, ref, subj)):
            continue
        hits.add(ts, "reflog", "%s:%s %s" % (name, ref, short), "%s %s" % (short, subj))


def git_repos(root, projects):
    repos = [root] if os.path.exists(os.path.join(root, ".git")) else []
    if projects:
        for d in sorted(glob.glob(os.path.join(projects, "*"))):
            if os.path.isdir(d) and os.path.exists(os.path.join(d, ".git")):
                repos.append(d)
    return repos


# ---------------------------------------------------------------- main

def main(argv=None):
    ap = argparse.ArgumentParser(description="Read-only search for a key across the durable records.")
    ap.add_argument("key")
    ap.add_argument("--days", type=float, default=3, help="window length in days (default 3)")
    ap.add_argument("--until", help='end of window, local time "YYYY-MM-DD HH:MM" (default now)')
    ap.add_argument("--max", type=int, default=60, help="max lines printed (newest kept, default 60)")
    ap.add_argument("--root", default=os.environ.get("ACTION_LOOKUP_ROOT", DEFAULT_ROOT))
    ap.add_argument("--projects", default=os.environ.get("ACTION_LOOKUP_PROJECTS"),
                    help="a dir whose git repos are searched too (default: none)")
    args = ap.parse_args(argv)

    key_f = fold(args.key).strip()
    if not key_f:
        print("action-lookup: empty key", file=sys.stderr)
        return 2
    try:
        until = parse_local(args.until) if args.until else time.time()
    except ValueError:
        print('action-lookup: --until must be "YYYY-MM-DD HH:MM"', file=sys.stderr)
        return 2
    since = until - args.days * 86400
    root = os.path.abspath(args.root)
    projects = os.path.abspath(args.projects) if args.projects else None

    hits = Hits(key_f, since, until)
    try:
        search_db(os.path.join(root, "store", "claudeclaw.db"), hits)
        for repo in git_repos(root, projects):
            search_git(repo, hits)
    except Exception as e:  # any read failure is an error, not an empty result
        print("action-lookup: error: %s: %s" % (type(e).__name__, e), file=sys.stderr)
        return 2

    items = sorted(hits.items, key=lambda h: (h[0], h[2], h[3]))
    if not items:
        return 1
    if args.max > 0 and len(items) > args.max:
        print("action-lookup: %d older hits omitted (--max %d)" % (len(items) - args.max, args.max),
              file=sys.stderr)
        items = items[-args.max:]
    for ts, marked, src, ident, ex in items:
        print("%s%s | %s | %s | %s" % ("*" if marked else "", fmt_time(ts), src, ident, ex))
    return 0


if __name__ == "__main__":
    sys.exit(main())
