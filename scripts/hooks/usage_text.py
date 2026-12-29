#!/usr/bin/env python3
"""The Claude and Codex quota text of /usage, for every channel (GSLASHCMD1222).

Imported by marveen-commands.py (Telegram, Discord) and run by the dashboard for
a command from Gromzo (src/web/gromzo-commands-live.ts), which has no hook:

    python3 -I -S scripts/hooks/usage_text.py

prints the text. The numbers come from scripts/usage-collect.py. Standard library
only: both callers run it isolated (-I -S).
"""
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone

WINDOW_LABELS = [
    ("five_hour", "5 órás"),
    ("seven_day", "heti"),
    ("seven_day_opus", "Fable/Opus heti"),
    ("seven_day_sonnet", "Sonnet heti"),
]

USAGE_ERROR_REPLY = "Nem sikerült lekérdezni a keret-állapotot (a lekérdező script hibára futott). Nézd meg a naplót: progress/commands-hook.log"
USAGE_MISSING_REPLY = "Nem sikerült lekérdezni a keret-állapotot: a lekérdező script nincs meg ezen a telepítésen (scripts/usage-collect.py)."


def fmt_reset(ts):
    if not ts:
        return "ismeretlen"
    try:
        return time.strftime("%Y-%m-%d %H:%M", time.localtime(float(ts)))
    except Exception:
        return "ismeretlen"


def format_usage(snapshot, now=None):
    # The Claude part is unchanged; the Codex block always follows it, so a
    # missing or failed Codex reading is stated, never silently dropped.
    return f"{format_claude_usage(snapshot)}\n\n{format_codex_usage(snapshot, now)}"


def format_claude_usage(snapshot):
    # ELSOKOR922 D-4 fix-forward: a 403/hianyzo-token eset (a konteneres
    # telepitesen mert eset: "HTTP 403 (env_file token)") korabban csendben
    # esett vissza becslesre, es ha a becsleshez sem volt adat, a valasz
    # nemtmondo "(nincs elerheto adat)" lett -- az auth_error mezo megvolt a
    # snapshotban, csak sosem olvastuk ki. A kvota-sor most VAGY a tenyleges
    # ablak-adatot mutatja, VAGY a konkret okot -- ures valasz sosem.
    c = snapshot.get("claude") or {}
    if not c.get("ok"):
        reason = c.get("error") or c.get("auth_error") or c.get("source") or "ismeretlen hiba"
        return f"Kvóta: nem mérhető ({reason})."
    w = c.get("windows") or {}
    lines = ["Claude keret-állapot:"]
    for key, label in WINDOW_LABELS:
        win = w.get(key)
        if not win or win.get("used_percent") is None:
            continue
        used = win["used_percent"]
        lines.append(
            f"- {label}: {100 - used:.0f}% van hátra ({used:.0f}% elhasználva), "
            f"megújul: {fmt_reset(win.get('resets_at'))}"
        )
    if len(lines) == 1:
        reason = c.get("auth_error") or "nincs autoritatív adat, csak becslés lenne, de az sem elérhető"
        return f"Kvóta: nem mérhető ({reason})."
    unseen = [label for key, label in WINDOW_LABELS if key in (c.get("windows_not_seen") or [])]
    if unseen:
        lines.append(f"- Ebből a forrásból nem látszik: {', '.join(unseen)}")
    return "\n".join(lines)


CODEX_WINDOW_LABELS = [
    ("five_hour", "5 órás"),
    ("weekly", "heti"),
]

CODEX_PLAN_NAMES = {"plus": "ChatGPT Plus", "pro": "ChatGPT Pro", "team": "ChatGPT Team",
                    "business": "ChatGPT Business", "enterprise": "ChatGPT Enterprise",
                    "edu": "ChatGPT Edu", "free": "ChatGPT Free"}


def parse_iso_epoch(value):
    # Codex rollout events carry e.g. "2026-10-14T18:58:10.669Z"; Python < 3.11
    # fromisoformat rejects the trailing Z.
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except Exception:
        return None


def fmt_age(seconds):
    minutes = max(0, int(seconds // 60))
    if minutes < 60:
        return f"{minutes} perce"
    hours = minutes // 60
    if hours < 48:
        return f"{hours} órája"
    return f"{hours // 24} napja"


def format_codex_usage(snapshot, now=None):
    # The Codex numbers are NOT a live query: usage-collect.py reads the last
    # rate_limits event of the newest Codex rollout file (the last Codex
    # run). So the reading's time is always shown, and a window whose reset
    # time has already passed gets no percentage at all: that number belongs
    # to a window that no longer exists.
    now = time.time() if now is None else now
    if "codex" not in snapshot:
        return "Codex: nem mérhető (a lekérdezés nem adott Codex-adatot)."
    cx = snapshot.get("codex") or {}
    # Codex never ran on this host: not an error, so not "nem mérhető". Keyed
    # on the collector's reason field, never on its (English) error text.
    if cx.get("reason") == "no_sessions":
        return "Codex: ezen a gépen még nem futott, nincs mért adat."
    if not cx.get("ok"):
        reason = cx.get("error") or cx.get("source") or "ismeretlen hiba"
        return f"Codex: nem mérhető ({reason})."
    plan = cx.get("plan_type")
    title = f"Codex ({CODEX_PLAN_NAMES.get(plan, f'ChatGPT {plan}')}) keret-állapot" if plan else "Codex keret-állapot"
    taken = parse_iso_epoch(cx.get("snapshot_at")) if cx.get("snapshot_at") else None
    if taken is None and cx.get("source_file"):
        try:
            taken = os.path.getmtime(cx["source_file"])
        except OSError:
            taken = None
    if taken is None:
        when = "az adat ideje ismeretlen"
    else:
        when = f"adat: {fmt_reset(taken)}, {fmt_age(now - taken)}"
    lines = [f"{title} ({when}, a legutóbbi Codex-futásból, nem élő lekérdezés):"]
    windows = cx.get("windows") or {}
    for key, label in CODEX_WINDOW_LABELS:
        win = windows.get(key)
        if not win or win.get("used_percent") is None:
            continue
        resets = win.get("resets_at")
        try:
            expired = resets is not None and float(resets) <= now
        except (TypeError, ValueError):
            expired = False
        if expired:
            lines.append(f"- {label}: nincs friss adat (az ablak lejárt {fmt_reset(resets)}-kor)")
            continue
        used = win["used_percent"]
        lines.append(
            f"- {label}: {100 - used:.0f}% van hátra ({used:.0f}% elhasználva), "
            f"megújul: {fmt_reset(resets)}"
        )
    if len(lines) == 1:
        return "Codex: nem mérhető (a naplóban nincs 5 órás vagy heti ablak-adat)."
    return "\n".join(lines)


def quota(script, timeout):
    """(the text, a log line or None). `timeout` is called for the seconds left:
    whatever it raises is a failed query, as an error of the script is."""
    if not os.path.isfile(script):
        return USAGE_MISSING_REPLY, f"usage-collect.py not found at {script}"
    try:
        # SITEPKGPLANT1104 (Bence 69833): the child python is isolated like the hook (usage-collect.py imports the
        # standard library only)
        out = subprocess.run(["python3", "-I", "-S", script, "--json"], capture_output=True, text=True, timeout=timeout()).stdout
        return format_usage(json.loads(out)), None
    except Exception as e:
        return USAGE_ERROR_REPLY, f"usage-collect failed: {type(e).__name__}"


if __name__ == "__main__":
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    text, why = quota(os.path.join(root, "scripts", "usage-collect.py"), lambda: 20)
    if why:
        print(why, file=sys.stderr)
    print(text)
