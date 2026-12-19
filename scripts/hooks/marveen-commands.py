#!/usr/bin/env python3
"""
UserPromptSubmit hook -- the owner's slash commands, answered without a turn.

CMD920 / ELSOKOR922 spec D-4: one bot, commands in the main chat. The owner
types a registry command (/status, /queue, /runs, /model, /usage, ...) into
the main Telegram chat; this hook sees it BEFORE the model does, asks the
dashboard to run it (POST /api/commands/dispatch, the command registry in
src/web/commands.ts), sends the reply back with the main bot's token and
blocks the turn. The round trip costs zero model tokens.

Absorbs the old claude-usage.py: `/usage` answers with the Claude quota
(scripts/usage-collect.py) AND Marveen's own token bookkeeping (the
registry's /usage) in one reply.

Main session: every registry command, read or write. A sub-agent session
(the hook is seeded fleet-wide, like claude-usage.py was) gets every READ
command too -- 0 model tokens either way -- but a WRITE (/model, /context
clear, ...) is refused with a one-line reply instead of running: those act
on or describe the MAIN session, and running them from another agent's chat
would be a surprise. The read/write split lives server-side (the registry's
`kind`, src/web/commands.ts) -- this hook only tells the server which
session it is (`mainSession` on the dispatch call) and relays whatever
comes back.

Every other message passes through untouched: exit 0, no stdout, fast.
That includes a slash word the registry does not know (/kanban, /ujchat, ...)
-- those are the agent's own instruction-level commands and go to the model
as before.

MUST stay silent on stdout for the pass-through path -- stdout from a
UserPromptSubmit hook that exits 0 is injected into the model's context. To
BLOCK the turn this exits 2 with empty stdout/stderr: a
`{"decision": "block"}` JSON does NOT block UserPromptSubmit (verified
against live Claude Code, 2026-07-29, see the claude-usage.py history).

Only fires when the prompt carries EXACTLY ONE <channel> block whose source
is Telegram, whose chat is the owner's (ALLOWED_CHAT_ID), and whose body is
a single slash command (Discord: a slash command from the overlay; Slack:
"!word" in the main bot's DM, main session only, see run_slack). A batched
prompt (several queued messages in one turn) goes to the model as normal, so
a command sent alongside other content is never silently swallowed. Known limit (spec D-4): while the session is
busy, the command waits for the running turn to end.

When the dashboard cannot be reached, a BUILTIN command still gets a one-line
error reply and the turn is still blocked: the model cannot run it either,
and a command must not silently turn into a paid turn. An unknown slash word
(possibly an owner custom command the dashboard would know) passes through.

One overall deadline (DEADLINE_SEC, 40 s) caps the whole run, safely under
the 45 s registration timeout. The network steps run one after another
(dispatch, usage-collect.py, sendMessage, placeholder delete), and their own
limits used to add up to more than 45 s: with the dashboard, the Bot API and
the usage collector all hung, /usage measured 55.1 s (maintainer review on
#1529), Claude Code killed the hook, the kill does not block, and the command
became a paid model turn. Now every step gets at most what is left
(dispatch and usage-collect.py at most half of it, so a reply still fits),
a step with no time left is skipped and logged, and the turn is blocked
either way.

Never interpolate a raw exception into a log line or a reply: a urllib error
string can carry the request URL, and the Bot API URL contains the bot token.
Exception TYPE only.
"""
import sys
import os
import re
import json
import select
import subprocess
import time
from datetime import datetime, timezone
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ledger_lib  # noqa: E402

# The install root, from this file's own location (scripts/hooks/ -> root).
# NOT $CLAUDE_PROJECT_DIR: in a sub-agent session that is the agent's own dir,
# which holds neither the .env nor store/.dashboard-token (the old
# claude-usage.py answered "script missing" on every sub-agent for exactly
# this reason). MARVEEN_INSTALL_DIR is the test/launcher override.
REPO_ROOT = os.environ.get("MARVEEN_INSTALL_DIR") or os.path.dirname(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
)
USAGE_SCRIPT = os.path.join(REPO_ROOT, "scripts", "usage-collect.py")
TELEGRAM_API_BASE = os.environ.get("TELEGRAM_API_BASE", "https://api.telegram.org")
TELEGRAM_MAX_TEXT = 4096
SEND_ATTEMPTS = 3
SEND_RETRY_SECONDS = float(os.environ.get("MARVEEN_CMD_SEND_RETRY_SECONDS", "1.5"))
DISCORD_API_BASE = os.environ.get("DISCORD_API_BASE", "https://discord.com/api/v10")
DISCORD_MAX_TEXT = 2000
DISCORD_ID_RX = re.compile(r"[1-9][0-9]{16,19}")
SLACK_API_BASE = os.environ.get("SLACK_API_BASE", "https://slack.com/api").rstrip("/")
# Slack accepts ~40k chars, but the client cuts long posts; the dashboard's own sender stays at 3500 (SLACK_CHUNK).
SLACK_MAX_TEXT = 3500
SLACK_USER_ID_RX = re.compile(r"[UW][A-Z0-9]{6,}")
# Slack error codes that mean "try again later" (the set slack_progress_watchdog.py uses).
SLACK_RETRYABLE = frozenset({"ratelimited", "internal_error", "service_unavailable", "fatal_error", "request_timeout"})

from command_prompt import COMMAND_RX, command_block, provider, slack_attrs  # noqa: E402

# Overall deadline, see the docstring. MARVEEN_HOOK_DEADLINE_SEC is the test
# override (the real value stays 40).
START = time.monotonic()
try:
    DEADLINE_SEC = float(os.environ.get("MARVEEN_HOOK_DEADLINE_SEC") or 40)
except ValueError:
    DEADLINE_SEC = 40.0
MIN_STEP_SEC = 0.2


class DeadlineExceeded(Exception):
    pass


def budget(cap, share=1.0):
    """Timeout for the next step: its own cap, at most `share` of what is left
    of the overall deadline. Raises DeadlineExceeded when nothing is left."""
    t = min(cap, remaining() * share)
    if t < MIN_STEP_SEC:
        raise DeadlineExceeded()
    return t


def remaining():
    return DEADLINE_SEC - (time.monotonic() - START)


# The builtin registry names (src/web/builtin-commands.ts + the A2 writes).
# Only consulted when the dashboard is DOWN, to decide "ours, answer with an
# error" vs "not ours, let the model have it". Pinned against the registry by
# src/__tests__/marveen-commands-hook.test.ts.
BUILTIN_NAMES = frozenset({
    "help", "status", "queue", "runs", "jobs", "approvals", "model",
    "context", "usage", "board", "commands", "stop", "resume",
})
# Registry builtins that exist only on Discord (CommandSpec.channels): on Telegram they are not commands.
DISCORD_ONLY_NAMES = frozenset({"options"})

WINDOW_LABELS = [
    ("five_hour", "5 órás"),
    ("seven_day", "heti"),
    ("seven_day_opus", "Fable/Opus heti"),
    ("seven_day_sonnet", "Sonnet heti"),
]

# {p}{name} is the command as the owner typed it, {log} where this hook's log is: see TELEGRAM_STYLE / SLACK_STYLE.
DASHBOARD_DOWN_REPLY = "Nem futott: {p}{name}, mert a dashboard nem érhető el ({why}). A parancs nem ment tovább a modellhez. Napló: {log}"
USAGE_ERROR_REPLY = "Nem sikerült lekérdezni a keret-állapotot (a lekérdező script hibára futott). Nézd meg a naplót: {log}"
USAGE_MISSING_REPLY = "Nem sikerült lekérdezni a keret-állapotot: a lekérdező script nincs meg ezen a telepítésen (scripts/usage-collect.py)."

# How the hook's own lines name the command and the log. Telegram (and Discord, whose slash commands are typed with
# "/") as always: "/status", the log under that channel's state dir. Slack (SLACKCMD1211, the review's F4): as the
# owner typed it there, "!status", and the log named as the Slack state dir's (a path is not put into Slack: the
# dashboard-down line goes to a chat nothing has confirmed as the owner's).
TELEGRAM_STYLE = {"p": "/", "log": "progress/commands-hook.log"}
SLACK_STYLE = {"p": "!", "log": "progress/commands-hook.log (a Slack-csatorna állapotmappájában)"}


def state_dir():
    # #915: env override, then the install-scoped dir once it holds the .env,
    # then the legacy shared path (unmigrated installs only).
    d = os.environ.get("TELEGRAM_STATE_DIR")
    if d:
        return d
    inst = os.path.join(REPO_ROOT, ".claude", "channels", "telegram")
    if os.path.isfile(os.path.join(inst, ".env")):
        return inst
    return os.path.expanduser("~/.claude/channels/telegram")


def log(sd, msg):
    try:
        os.makedirs(os.path.join(sd, "progress"), exist_ok=True)
        with open(os.path.join(sd, "progress", "commands-hook.log"), "a", encoding="utf-8") as f:
            f.write(f"[{time.strftime('%Y-%m-%dT%H:%M:%S')}] {msg}\n")
    except Exception:
        pass


def env_value(path, key):
    try:
        for line in open(path, encoding="utf-8"):
            line = line.strip()
            if line.startswith(key + "="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    except Exception:
        return None
    return None


TELEGRAM_USER_ID_RX = re.compile(r"[1-9][0-9]{0,19}")


def owner_chat_id():
    """The owner, when this hook can name it; None leaves the decision to the dashboard (routes/commands.ts, the strict
    identity resolver). OWNERAUTHGUESS1106: the owner's explicit TELEGRAM_OWNER_USER_ID first (an overrides-only key:
    store/config-overrides.json only, as settings-store answers it), then a POSITIVE ALLOWED_CHAT_ID (a DM chat id is
    the user id). A negative (group) ALLOWED_CHAT_ID names no person."""
    try:
        with open(os.path.join(REPO_ROOT, "store", "config-overrides.json"), encoding="utf-8") as fh:
            data = json.load(fh)
        v = data.get("TELEGRAM_OWNER_USER_ID") if isinstance(data, dict) else None
        if isinstance(v, (str, int)) and not isinstance(v, bool) and TELEGRAM_USER_ID_RX.fullmatch(str(v).strip()):
            return str(v).strip()
    except (OSError, ValueError):
        pass
    v = (env_value(os.path.join(REPO_ROOT, ".env"), "ALLOWED_CHAT_ID") or "").strip()
    if not TELEGRAM_USER_ID_RX.fullmatch(v):
        return None  # not configured here; the dashboard's owner check decides
    return v


def web_port():
    v = os.environ.get("WEB_PORT")
    if v and v.strip().isdigit():
        return v.strip()
    v = env_value(os.path.join(REPO_ROOT, ".env"), "WEB_PORT")
    return v if v and v.isdigit() else "3420"


def api_base():
    return os.environ.get("MARVEEN_API_BASE") or f"http://127.0.0.1:{web_port()}"


def tg(tok, method, payload):
    url = f"{TELEGRAM_API_BASE}/bot{tok}/{method}"
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=budget(15)) as r:
        return json.loads(r.read().decode())


def chunks(text, limit=TELEGRAM_MAX_TEXT):
    out = []
    rest = text
    while len(rest) > limit:
        cut = rest.rfind("\n", 0, limit)
        if cut <= 0:
            cut = limit
        out.append(rest[:cut])
        rest = rest[cut:]
        if rest.startswith("\n"):
            rest = rest[1:]
    if rest:
        out.append(rest)
    return out


def send(sd, tok, chat_id, text, thread=None):
    """Returns True iff at least one chunk actually went out -- the caller
    uses this to decide whether to close the ledger's open question (a
    send that fully failed must NOT be marked answered; the live-drain
    should still pick it up). `thread`: the topic the command came from
    (TELEGRAM_TOPICS_ENABLED); the answer goes back into it."""
    topic = {"message_thread_id": int(thread)} if thread else {}
    sent_any = False
    for part in chunks(text):
        # Measured on the test bot (2026-09-23 15:00): one connect ETIMEDOUT to
        # api.telegram.org lost a whole answer. Two more tries, then give up.
        for attempt in range(1, SEND_ATTEMPTS + 1):
            try:
                tg(tok, "sendMessage", {"chat_id": chat_id, "text": part, **topic})
                sent_any = True
                break
            except DeadlineExceeded:
                log(sd, "sendMessage skipped: the hook deadline is reached")
                return sent_any
            except Exception as e:
                log(sd, f"sendMessage failed (attempt {attempt}/{SEND_ATTEMPTS}): {type(e).__name__}")
                if attempt < SEND_ATTEMPTS:
                    time.sleep(max(0.0, min(SEND_RETRY_SECONDS * attempt, remaining() - MIN_STEP_SEC)))
    return sent_any


def mark_answered(sd, payload, chat_id, text):
    """Close the conversation-continuity ledger's open question for this
    reply (fix-forward, ELSOKOR922 Phase 7 A-smoke, live-measured 2026-09-22):
    this hook answers over the raw Bot API, never through the
    mcp__plugin_telegram_telegram__reply tool -- so ledger-outbound.py (the
    PostToolUse hook that closes the open question on a REAL reply-tool call)
    never sees it. Without this, EVERY hook-answered command stays "open" in
    conversation_log forever, and ledger-live-drain.py (every ~2 min) surfaces
    it as lost and pays for a full model turn to answer it AGAIN -- measured
    live: /board and /context both re-answered by the main session, 3-20
    minutes later, doubling every reply and defeating the entire point of the
    hook (0 model tokens). Never raises: a ledger-write failure must not
    affect the reply that already went out."""
    try:
        agent_id = ledger_lib.agent_id_from_payload(payload)
        ledger_lib.log_outbound(agent_id, chat_id, text)
    except Exception as e:
        log(sd, f"ledger log_outbound failed: {type(e).__name__}")


def dispatch(text, chat_id, main_session, defer_writes=False, forwarded=False, timeout=None, message_id=None, discord_user=None,
             slack_user=None, thread_ts=None):
    """POST the command to the dashboard. Returns (result dict, None) or (None, why).

    `main_session` rides along so the server can refuse a WRITE resolved for
    a sub-agent caller (fix-forward (3): the old gate lived only here and
    skipped ALL non-/usage commands for a sub-agent, reads included, so a
    sub-agent's /status went to the model at full token cost instead of the
    free hook round trip. Reads are safe to dispatch from anywhere; only
    writes need the session check, and the server is the one place that
    actually knows each command's kind.

    `message_id` is the Telegram message this command came in: the server
    runs a WRITE only when the Telegram plugin itself recorded that message
    (src/web/write-evidence.ts), so an HTTP caller holding the dashboard
    token cannot run one by leaving the identity fields out (#1530 review)."""
    try:
        with open(os.path.join(REPO_ROOT, "store", ".dashboard-token"), encoding="utf-8") as f:
            dtok = f.read().strip()
    except Exception:
        return None, "nincs dashboard-token"
    if not dtok:
        return None, "nincs dashboard-token"
    body = {"text": text, "chatId": chat_id, "mainSession": main_session,
            "deferWrites": defer_writes, "forwarded": forwarded, "messageId": message_id}
    if discord_user is not None:
        body.update({"provider": "discord", "userId": discord_user})
    if slack_user is not None:
        # SLACKCMD1211: messageId is the Slack message ts; the server reads that message back from Slack for a write
        body.update({"provider": "slack", "userId": slack_user, "threadTs": thread_ts})
    req = urllib.request.Request(
        api_base() + "/api/commands/dispatch",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"Authorization": "Bearer " + dtok, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout or budget(20, 0.5)) as r:
            return json.loads(r.read().decode()), None
    except urllib.error.HTTPError as e:
        return None, f"HTTP {e.code}"
    except Exception as e:
        return None, type(e).__name__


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


def quota_text(sd, style=TELEGRAM_STYLE):
    if not os.path.isfile(USAGE_SCRIPT):
        log(sd, f"usage-collect.py not found at {USAGE_SCRIPT}")
        return USAGE_MISSING_REPLY
    try:
        # SITEPKGPLANT1104 (Bence 69833): the child python is isolated like the hook (usage-collect.py imports the
        # standard library only)
        out = subprocess.run(["python3", "-I", "-S", USAGE_SCRIPT, "--json"], capture_output=True, text=True, timeout=budget(20, 0.5)).stdout
        return format_usage(json.loads(out))
    except Exception as e:
        log(sd, f"usage-collect failed: {type(e).__name__}")
        return USAGE_ERROR_REPLY.format(log=style["log"])


HANDLED_MARKER_MAX_AGE = 600


def mark_handled(sd, sid, src_mid):
    """Handshake with telegram_progress.py (a parallel UserPromptSubmit hook):
    it posts the placeholder, stores it, and only THEN looks for this marker.
    Written before the clear below, so either the clear finds its stored entry
    or it finds this marker -- no order of the two hooks leaves the placeholder
    behind (ELSOKOR922 Phase 7 A-smoke: "Dolgozom rajta..." hung after /model)."""
    pdir = os.path.join(sd, "progress")
    try:
        os.makedirs(pdir, exist_ok=True)
        now = time.time()
        for name in os.listdir(pdir):
            if name.startswith("cmd-") and name.endswith(".handled"):
                p = os.path.join(pdir, name)
                if now - os.path.getmtime(p) > HANDLED_MARKER_MAX_AGE:
                    os.remove(p)
        if src_mid:
            open(os.path.join(pdir, f"cmd-{sid}-{src_mid}.handled"), "w").close()
    except Exception as e:
        log(sd, f"handled marker failed: {type(e).__name__}")


def clear_stray_placeholder(sd, tok, sid, src_mid=None):
    """telegram_progress.py may have posted a "Dolgozom rajta..." placeholder
    for this same event; its Stop-hook cleanup never fires on a blocked turn,
    so clear it here (same logic as telegram_progress_clear.py)."""
    mark_handled(sd, sid, src_mid)
    path = os.path.join(sd, "progress", f"{sid}.json")
    try:
        pending = json.load(open(path, encoding="utf-8"))
    except Exception:
        return
    for p in pending or []:
        cid, mid = p.get("chat_id"), p.get("message_id")
        if not cid or not mid:
            continue
        try:
            tg(tok, "deleteMessage", {"chat_id": cid, "message_id": mid})
        except Exception as e:
            log(sd, f"stray placeholder cleanup failed: {type(e).__name__}")
    try:
        os.remove(path)
    except Exception:
        pass


def is_main_session(payload):
    try:
        return ledger_lib.agent_id_from_payload(payload) == ledger_lib.main_agent_id()
    except Exception:
        return False  # unknown identity: treated as non-main, so writes get refused


# ---- deferred writes ----------------------------------------------------------
#
# While this hook runs, Claude Code already shows the owner's own (about to be
# blocked) turn as live -- spinner + `esc to interrupt` -- so a write's quiet
# gate, checked from inside the hook, always read its OWN turn as "pane-busy"
# (measured on the test bot, ELSOKOR922 Phase 7: every /model refused, while a
# direct API call with no hook running went through). The server therefore
# answers a write on the hook's first call `deferred`, and the hook hands the
# command to a detached watcher that wakes exactly once, when THIS process
# exits (pidfd on Linux, kqueue on macOS -- an event, not a poll), waits
# SETTLE_SECONDS for the pane to redraw idle, and re-sends it. The gate then
# runs once; a genuinely busy session still gets its one-line refusal.

DEFERRED_ENV = "MARVEEN_CMD_DEFERRED"
DEFERRED_WAIT_SECONDS = 30
SETTLE_SECONDS = 0.5
DEFERRED_DISPATCH_TIMEOUT = float(os.environ.get("MARVEEN_CMD_DEFERRED_TIMEOUT", "90"))
DEFERRED_TIMEOUT_REPLY = "{p}{name}: elküldtem, de a dashboard {secs} mp alatt sem válaszolt, lehet, hogy lefutott. Nézd meg {p}status-szal, mielőtt újra kiadod."
DEFERRED_SPAWN_FAILED_REPLY = "Nem futott: {p}{name} -- a késleltetett végrehajtás nem indult el. Napló: {log}"


def wait_for_exit(pid, timeout):
    """Block until `pid` exits, or `timeout` passes. True iff it exited."""
    try:
        fd = os.pidfd_open(pid)
    except ProcessLookupError:
        return True
    except (AttributeError, OSError):
        fd = None
    if fd is not None:
        try:
            ready, _, _ = select.select([fd], [], [], timeout)
            return bool(ready)
        finally:
            os.close(fd)
    if hasattr(select, "kqueue"):
        kq = select.kqueue()
        try:
            ev = select.kevent(pid, filter=select.KQ_FILTER_PROC,
                               flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                               fflags=select.KQ_NOTE_EXIT)
            return bool(kq.control([ev], 1, timeout))
        except ProcessLookupError:
            return True
        finally:
            kq.close()
    return False


def spawn_deferred(sd, payload, body, chat_id, main_session, message_id=None, thread=None, slack_user=None):
    job = {
        "pid": os.getpid(),
        "text": body,
        "chat_id": chat_id,
        "thread": thread,
        "main_session": main_session,
        "message_id": message_id,
        "payload": {k: payload.get(k) for k in ("transcript_path", "cwd", "session_id")},
    }
    if slack_user is not None:
        job["slack_user"] = slack_user  # SLACKCMD1211: re-sent as a Slack command, answered on Slack
    env = dict(os.environ)
    env[DEFERRED_ENV] = json.dumps(job)
    try:
        # stdio MUST NOT be inherited: Claude Code waits for the hook's pipes
        # to close, so an inherited stdout would hold the turn open for the
        # watcher's whole life -- the very busy state this is waiting out.
        # SITEPKGPLANT1104: the deferred watcher is the same hook, started again: isolated like its first run.
        subprocess.Popen(
            [sys.executable, "-I", "-S", os.path.abspath(__file__), "--deferred"],
            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True,
        )
        return True
    except Exception as e:
        log(sd, f"deferred spawn failed: {type(e).__name__}")
        return False


def run_deferred():
    # Detached from Claude Code (no 45 s kill), so the hook deadline is off.
    global DEADLINE_SEC
    DEADLINE_SEC = float("inf")
    try:
        job = json.loads(os.environ.get(DEFERRED_ENV) or "")
    except Exception:
        sys.exit(0)
    slack_user = job.get("slack_user") or None
    if slack_user:
        sd = slack_state_dir()
        tok = env_value(os.path.join(sd, ".env"), "SLACK_BOT_TOKEN")
    else:
        sd = state_dir()
        tok = env_value(os.path.join(sd, ".env"), "TELEGRAM_BOT_TOKEN")
    if not tok:
        sys.exit(0)
    text, chat_id = job.get("text") or "", job.get("chat_id") or ""
    name = (COMMAND_RX.match(text).group(1).lower() if COMMAND_RX.match(text) else "?")
    exited = wait_for_exit(int(job.get("pid") or 0), DEFERRED_WAIT_SECONDS)
    if not exited:
        log(sd, f"/{name} deferred: hook did not exit within {DEFERRED_WAIT_SECONDS}s, running anyway")
    time.sleep(SETTLE_SECONDS)
    # Detached from Claude Code, so it can wait: /new runs a soft clear that
    # waits for the session to restart and be woken -- 26 s measured on the
    # test bot (2026-09-23), past the old 20 s, and a clear that WORKED was
    # reported as "a dashboard nem érhető el".
    result, why = dispatch(text, chat_id, bool(job.get("main_session")), timeout=DEFERRED_DISPATCH_TIMEOUT,
                           message_id=job.get("message_id"), slack_user=slack_user,
                           thread_ts=job.get("thread") if slack_user else None)
    if result is None:
        style = SLACK_STYLE if slack_user else TELEGRAM_STYLE
        if why == "TimeoutError":
            reply = DEFERRED_TIMEOUT_REPLY.format(name=name, secs=int(DEFERRED_DISPATCH_TIMEOUT), **style)
        else:
            reply = DASHBOARD_DOWN_REPLY.format(name=name, why=why, **style)
        replies = [reply]
    else:
        replies = [r for r in (result.get("replies") or []) if isinstance(r, str) and r]
    sent_any = False
    for r in replies:
        if (slack_send if slack_user else send)(sd, tok, chat_id, r, job.get("thread")):
            sent_any = True
    if sent_any:
        mark_answered(sd, job.get("payload") or {}, chat_id, replies[-1])
    log(sd, f"/{name} deferred write answered ({(result or {}).get('outcome', why)}) chat={chat_id} reply={json.dumps(chr(10).join(replies)[:2000], ensure_ascii=False)}")
    sys.exit(0)


def attr(attrs, name):
    m = re.search(name + r'="([^"]*)"', attrs)
    return m.group(1) if m else None


MIDTURN_CONTEXT = (
    "Tulajdonosi parancsok kör közben: ha egy futó kör közben Telegram <channel> üzenet érkezik a "
    "tulajdonostól, ami egyetlen /szó parancs a lenti listából, arra NE válaszolj, és ne "
    "hajtsd végre: a dashboard külön, a Bot API-n válaszol rá (a kör közben érkező üzenetet a "
    "UserPromptSubmit hook nem látja, ezért a dashboard a transzkriptből olvassa ki). "
    "Folytasd a saját munkádat. A lista: {names}. A listán kívüli /szó a tiéd, a szokott módon. "
    "Egy Discord slash parancsot (slash=\"1\") kör közben a dashboard NEM kap el: arra egy "
    "sorban válaszolj a reply eszközzel, hogy a kör végén adja ki újra."
)


def command_names():
    """The registry's command names from the dashboard menu, the builtin set
    when the dashboard is down (custom commands then missing -- stated)."""
    try:
        with open(os.path.join(REPO_ROOT, "store", ".dashboard-token"), encoding="utf-8") as f:
            dtok = f.read().strip()
        req = urllib.request.Request(api_base() + "/api/commands/menu",
                                     headers={"Authorization": "Bearer " + dtok})
        with urllib.request.urlopen(req, timeout=5) as r:
            cmds = json.loads(r.read().decode()).get("commands") or []
        names = sorted({str(c.get("command")).lstrip("/") for c in cmds if isinstance(c, dict) and c.get("command")})
        if names:
            return names, None
    except Exception as e:
        return sorted(BUILTIN_NAMES), type(e).__name__
    return sorted(BUILTIN_NAMES), "ures menu"


def run_session_start():
    """SessionStart hook (startup/resume/clear/compact): tell the MAIN session
    which owner commands the dashboard answers when they arrive mid-turn
    (src/web/midturn-commands.ts), so the model does not answer them a second
    time in a paid turn. Never blocks: exit 0 on every path."""
    try:
        payload = json.load(sys.stdin)
    except Exception:
        payload = {}
    if not is_main_session(payload):
        sys.exit(0)
    names, why = command_names()
    text = MIDTURN_CONTEXT.format(names=", ".join("/" + n for n in names))
    if why:
        log(state_dir(), f"session-start: command menu unavailable ({why}), builtin names used")
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": text}}, ensure_ascii=False))
    sys.exit(0)


def run_stop():
    """Stop hook: the main session finished a turn. If a /model hold expired
    while the session was busy (the one-shot expiry timer found it busy), tell
    the dashboard, which arms ONE revert retry after the switch quiet window.
    The expiry is checked from the hold file first, so an ordinary turn end
    costs no HTTP call. Silent, never blocks (exit 0, empty stdout)."""
    try:
        payload = json.load(sys.stdin)
    except Exception:
        payload = {}
    if not is_main_session(payload):
        sys.exit(0)
    try:
        with open(os.path.join(REPO_ROOT, "store", "main-model-hold.json"), encoding="utf-8") as f:
            until = json.load(f).get("until")
        if not isinstance(until, (int, float)) or time.time() * 1000 < until:
            sys.exit(0)
    except Exception:
        sys.exit(0)
    try:
        with open(os.path.join(REPO_ROOT, "store", ".dashboard-token"), encoding="utf-8") as f:
            dtok = f.read().strip()
        req = urllib.request.Request(
            api_base() + "/api/commands/turn-ended", data=b"{}", method="POST",
            headers={"Authorization": "Bearer " + dtok, "Content-Type": "application/json"},
        )
        urllib.request.urlopen(req, timeout=5).read()
    except Exception as e:
        log(state_dir(), f"turn-ended notify failed: {type(e).__name__}")
    sys.exit(0)


# ---- Discord slash commands (DCEXT1111 F1s) ------------------------------------
#
# The Discord overlay turns the owner's slash command into the same "/word"
# text, marked slash="1" (command_prompt.discord_slash). The dispatch is the
# same call with provider "discord"; the server runs only READ commands from
# Discord (routes/commands.ts dispatchForDiscord). The answer goes back over
# the Discord REST API with this session's bot token, never pinging anyone.


def discord_state_dir():
    # as the plugin reads it: DISCORD_STATE_DIR ?? ~/.claude/channels/discord (set-but-empty is kept)
    v = os.environ.get("DISCORD_STATE_DIR")
    return v if v is not None else os.path.expanduser("~/.claude/channels/discord")


def discord_owner_id():
    """DISCORD_OWNER_USER_ID, the overrides-only key, or None. No fallback: the server decides on the same key."""
    try:
        with open(os.path.join(REPO_ROOT, "store", "config-overrides.json"), encoding="utf-8") as fh:
            data = json.load(fh)
        v = data.get("DISCORD_OWNER_USER_ID") if isinstance(data, dict) else None
        if isinstance(v, str) and DISCORD_ID_RX.fullmatch(v.strip()):
            return v.strip()
    except (OSError, ValueError):
        pass
    return None


def discord_send(sd, tok, chat_id, text):
    """True iff at least one part went out (the same contract as send())."""
    sent_any = False
    for part in chunks(text, DISCORD_MAX_TEXT):
        for attempt in range(1, SEND_ATTEMPTS + 1):
            try:
                req = urllib.request.Request(
                    f"{DISCORD_API_BASE}/channels/{chat_id}/messages",
                    data=json.dumps({"content": part, "allowed_mentions": {"parse": []}}).encode(),
                    method="POST",
                    headers={"Authorization": "Bot " + tok, "Content-Type": "application/json",
                             "User-Agent": "DiscordBot (https://marveen.io, 1)"},
                )
                with urllib.request.urlopen(req, timeout=budget(15)) as r:
                    r.read()
                sent_any = True
                break
            except DeadlineExceeded:
                log(sd, "discord send skipped: the hook deadline is reached")
                return sent_any
            except Exception as e:
                log(sd, f"discord send failed (attempt {attempt}/{SEND_ATTEMPTS}): {type(e).__name__}")
                if attempt < SEND_ATTEMPTS:
                    time.sleep(max(0.0, min(SEND_RETRY_SECONDS * attempt, remaining() - MIN_STEP_SEC)))
    return sent_any


def run_discord(payload, attrs, body, sid):
    name = COMMAND_RX.match(body).group(1).lower()
    chat_id = attr(attrs, "chat_id") or ""
    user_id = attr(attrs, "user_id") or ""
    owner = discord_owner_id()
    if owner is None or user_id != owner or not DISCORD_ID_RX.fullmatch(chat_id):
        sys.exit(0)
    sd = discord_state_dir()
    tok = os.environ.get("DISCORD_BOT_TOKEN") or env_value(os.path.join(sd, ".env"), "DISCORD_BOT_TOKEN")
    if not tok:
        log(sd, "discord: no bot token found, letting the prompt through")
        sys.exit(0)
    result, why = dispatch(body, chat_id, is_main_session(payload), forwarded=attr(attrs, "forwarded") == "1",
                           message_id=attr(attrs, "message_id"), discord_user=user_id)
    if result is None:
        if name not in BUILTIN_NAMES | DISCORD_ONLY_NAMES:
            log(sd, f"discord /{name}: dashboard unreachable ({why}), not a builtin, passed to the model")
            sys.exit(0)
        replies = [DASHBOARD_DOWN_REPLY.format(name=name, why=why, **TELEGRAM_STYLE)]
        if name == "usage":
            replies = [quota_text(sd) + "\n\n" + replies[0]]
    elif not result.get("handled"):
        log(sd, f"discord /{name}: not a registry command ({result.get('outcome')}), passed to the model chat={chat_id} sid={sid}")
        sys.exit(0)
    else:
        replies = [r for r in (result.get("replies") or []) if isinstance(r, str) and r]
        if name == "usage" and "?" not in body.split()[1:]:
            replies = [quota_text(sd) + ("\n\n" + replies[0] if replies else "")] + replies[1:]
    sent_any = False
    for r in replies:
        if discord_send(sd, tok, chat_id, r):
            sent_any = True
    if sent_any:
        mark_answered(sd, payload, chat_id, replies[-1])
    log(sd, f"discord /{name} answered ({(result or {}).get('outcome', why)}) chat={chat_id} sid={sid} reply={json.dumps(chr(10).join(replies)[:2000], ensure_ascii=False)}")
    sys.exit(2)  # block: the model never sees this turn


# ---- Slack owner commands (SLACKCMD1211) ---------------------------------------
#
# The owner types "!status" (or "!model opus 2h") into the MAIN bot's Slack DM;
# command_prompt.slack_command hands it over as "/status". Gates, in this order,
# each one a pass-through (exit 0, the model gets the message as before):
#   - the main session only (v1): a sub-agent's Slack DM is unchanged;
#   - SLACK_OWNER_USER_ID is set (the overrides-only key, no allowFrom fallback,
#     as for approvals) and the block's user_id is that id;
#   - the main bot's token is there.
# The dispatch is the Telegram call with provider "slack"; the server decides the
# rest: nothing runs unless Slack confirms the chat is the owner's IM (a forged
# block could name another user's DM, and the answer goes to that chat; the
# server answers handled false then, so nothing is posted), reads run, a write
# runs only with the owner's switch on AND after the
# dashboard itself read this exact message back from Slack (routes/commands.ts
# dispatchForSlack, src/web/slack-command-evidence.ts). The answer goes back to
# the same DM (and thread) with the main bot token, and the turn is blocked.
# Never log the token or a raw exception (exception TYPE / Slack error code only).


def slack_state_dir():
    # as slack_progress.py resolves it (the placeholder handshake needs the same dir): SLACK_STATE_DIR, then the
    # install-scoped dir once it holds the .env (#915), then the legacy shared path
    d = os.environ.get("SLACK_STATE_DIR")
    if d:
        return d
    inst = os.path.join(REPO_ROOT, ".claude", "channels", "slack")
    if os.path.isfile(os.path.join(inst, ".env")):
        return inst
    return os.path.expanduser("~/.claude/channels/slack")


def slack_owner_id():
    """SLACK_OWNER_USER_ID, the overrides-only key, or None. No fallback: the server decides on the same key."""
    try:
        with open(os.path.join(REPO_ROOT, "store", "config-overrides.json"), encoding="utf-8") as fh:
            data = json.load(fh)
        v = data.get("SLACK_OWNER_USER_ID") if isinstance(data, dict) else None
        if isinstance(v, str) and SLACK_USER_ID_RX.fullmatch(v.strip()):
            return v.strip()
    except (OSError, ValueError):
        pass
    return None


def slack_escape(text):
    # Slack's own escape (approval-slack.ts slackEscape): no mention or link can come out of a reply's text
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def slack_api(tok, method, payload):
    req = urllib.request.Request(
        f"{SLACK_API_BASE}/{method}", data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json; charset=utf-8", "Authorization": "Bearer " + tok},
    )
    with urllib.request.urlopen(req, timeout=budget(15)) as r:
        return json.loads(r.read().decode())


def slack_send(sd, tok, chat_id, text, thread_ts=None):
    """True iff at least one part went out (the same contract as send()). Plain text: no mrkdwn, no unfurl."""
    sent_any = False
    for part in chunks(text, SLACK_MAX_TEXT):
        payload = {"channel": chat_id, "text": slack_escape(part), "mrkdwn": False, "unfurl_links": False, "unfurl_media": False}
        if thread_ts:
            payload["thread_ts"] = thread_ts
        for attempt in range(1, SEND_ATTEMPTS + 1):
            try:
                resp = slack_api(tok, "chat.postMessage", payload)
                if resp.get("ok"):
                    sent_any = True
                    break
                err = str(resp.get("error") or "unknown")[:60]
                log(sd, f"slack send rejected (attempt {attempt}/{SEND_ATTEMPTS}): {err}")
                if err not in SLACK_RETRYABLE:
                    break
            except DeadlineExceeded:
                log(sd, "slack send skipped: the hook deadline is reached")
                return sent_any
            except Exception as e:
                log(sd, f"slack send failed (attempt {attempt}/{SEND_ATTEMPTS}): {type(e).__name__}")
            if attempt < SEND_ATTEMPTS:
                time.sleep(max(0.0, min(SEND_RETRY_SECONDS * attempt, remaining() - MIN_STEP_SEC)))
    return sent_any


def clear_slack_placeholder(sd, tok, sid, src_ts):
    """slack_progress.py posted a "Dolgozom rajta..." placeholder for this message; a blocked turn never runs its Stop
    clear. The same handshake as on Telegram: the marker first (slack_progress.py drop_handled looks for it after it
    stores), then the stored entry for THIS message is deleted. A delete that failed retryably stays in the file marked
    "replied" (the answer did go out): the Stop hook and the watchdog only retry its delete, never ask for a reply."""
    mark_handled(sd, sid, src_ts)
    path = os.path.join(sd, "progress", f"{sid}.json")
    try:
        with open(path, encoding="utf-8") as fh:
            pending = json.load(fh)
    except Exception:
        return
    keep = []
    for p in pending if isinstance(pending, list) else []:
        if not (isinstance(p, dict) and p.get("src_ts") == src_ts and p.get("chat_id") and p.get("ts")):
            keep.append(p)
            continue
        try:
            resp = slack_api(tok, "chat.delete", {"channel": p["chat_id"], "ts": p["ts"]})
            err = None if resp.get("ok") else str(resp.get("error") or "unknown")[:60]
        except Exception as e:
            err = type(e).__name__
            resp = None
        if err is not None:
            log(sd, f"slack placeholder cleanup failed: {err}")
        if err is not None and (resp is None or err in SLACK_RETRYABLE):
            keep.append({**p, "replied": True})
    try:
        if keep:
            with open(path, "w", encoding="utf-8") as fh:
                json.dump(keep, fh)
        else:
            os.remove(path)
    except Exception:
        pass


def run_slack(payload, attrs, body, sid):
    name = COMMAND_RX.match(body).group(1).lower()
    a = slack_attrs(attrs)
    if a is None or not is_main_session(payload):
        sys.exit(0)  # v1: the main session only; a sub-agent's Slack DM goes to its model as before
    chat_id, user_id, ts = a["chat_id"], a["user_id"], a["ts"]
    thread_ts = a.get("thread_ts") or None
    owner = slack_owner_id()
    if owner is None or user_id != owner:
        sys.exit(0)
    sd = slack_state_dir()
    tok = env_value(os.path.join(sd, ".env"), "SLACK_BOT_TOKEN")
    if not tok:
        log(sd, "slack: no bot token found, letting the prompt through")
        sys.exit(0)
    result, why = dispatch(body, chat_id, True, defer_writes=True, message_id=ts, slack_user=user_id, thread_ts=thread_ts)
    if result is not None and result.get("outcome") == "deferred":
        if not spawn_deferred(sd, payload, body, chat_id, True, ts, thread_ts, slack_user=user_id):
            reply = DEFERRED_SPAWN_FAILED_REPLY.format(name=name, **SLACK_STYLE)
            if slack_send(sd, tok, chat_id, reply, thread_ts):
                mark_answered(sd, payload, chat_id, reply)
        clear_slack_placeholder(sd, tok, sid, ts)
        log(sd, f"slack /{name} deferred until the hook exits chat={chat_id} sid={sid}")
        sys.exit(2)
    if result is None:
        if name not in BUILTIN_NAMES:
            log(sd, f"slack /{name}: dashboard unreachable ({why}), not a builtin, passed to the model")
            sys.exit(0)
        # No local quota text here (unlike Telegram and Discord): without the dashboard nothing confirmed that this
        # chat is the owner's IM (dispatchForSlack's IM check, the review's F1), so only the content-free line goes there.
        replies = [DASHBOARD_DOWN_REPLY.format(name=name, why=why, **SLACK_STYLE)]
    elif not result.get("handled"):
        log(sd, f"slack /{name}: not a registry command ({result.get('outcome')}), passed to the model chat={chat_id} sid={sid}")
        sys.exit(0)
    else:
        replies = [r for r in (result.get("replies") or []) if isinstance(r, str) and r]
        if name == "usage" and "?" not in body.split()[1:]:
            replies = [quota_text(sd, SLACK_STYLE) + ("\n\n" + replies[0] if replies else "")] + replies[1:]
    sent_any = False
    for r in replies:
        if slack_send(sd, tok, chat_id, r, thread_ts):
            sent_any = True
    if sent_any:
        mark_answered(sd, payload, chat_id, replies[-1])
    clear_slack_placeholder(sd, tok, sid, ts)
    log(sd, f"slack /{name} answered ({(result or {}).get('outcome', why)}) chat={chat_id} sid={sid} reply={json.dumps(chr(10).join(replies)[:2000], ensure_ascii=False)}")
    sys.exit(2)  # block: the model never sees this turn


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)
    prompt = payload.get("prompt") or ""
    sid = payload.get("session_id") or "unknown"

    found = command_block(prompt)
    if found is None:
        sys.exit(0)
    attrs, body = found
    if provider(attrs) == "discord":
        run_discord(payload, attrs, body, sid)
    if provider(attrs) == "slack":
        run_slack(payload, attrs, body, sid)
    cm = COMMAND_RX.match(body)
    chat_id = attr(attrs, "chat_id")
    owner = owner_chat_id()
    if owner is not None and chat_id != owner:
        sys.exit(0)
    name = cm.group(1).lower()
    main_session = is_main_session(payload)

    sd = state_dir()
    tok = env_value(os.path.join(sd, ".env"), "TELEGRAM_BOT_TOKEN")
    if not tok:
        log(sd, "no bot token found, letting the prompt through")
        sys.exit(0)

    forwarded = attr(attrs, "forwarded") == "1"
    message_id = attr(attrs, "message_id")
    # Only a topic message carries it (TELEGRAM_TOPICS_ENABLED, plugin patch).
    thread = attr(attrs, "message_thread_id")
    if not (thread and thread.isdigit()):
        thread = None
    result, why = dispatch(body, chat_id, main_session, defer_writes=True, forwarded=forwarded,
                           message_id=message_id)
    if result is not None and result.get("outcome") == "deferred":
        if not spawn_deferred(sd, payload, body, chat_id, main_session, message_id, thread):
            reply = DEFERRED_SPAWN_FAILED_REPLY.format(name=name, **TELEGRAM_STYLE)
            if send(sd, tok, chat_id, reply, thread):
                mark_answered(sd, payload, chat_id, reply)
        clear_stray_placeholder(sd, tok, sid, attr(attrs, "message_id"))
        log(sd, f"/{name} deferred until the hook exits chat={chat_id} sid={sid}")
        sys.exit(2)
    if result is None:
        if name not in BUILTIN_NAMES:
            log(sd, f"/{name}: dashboard unreachable ({why}), not a builtin, passed to the model")
            sys.exit(0)
        reply = DASHBOARD_DOWN_REPLY.format(name=name, why=why, **TELEGRAM_STYLE)
        if name == "usage":
            reply = quota_text(sd) + "\n\n" + reply
        if send(sd, tok, chat_id, reply, thread):
            mark_answered(sd, payload, chat_id, reply)
        clear_stray_placeholder(sd, tok, sid, attr(attrs, "message_id"))
        log(sd, f"/{name}: dashboard unreachable ({why}), error reply sent, turn blocked")
        sys.exit(2)

    if not result.get("handled"):
        # visible in the log: "passed to the model" is a decision, not silence
        log(sd, f"/{name}: not a registry command ({result.get('outcome')}), passed to the model chat={chat_id} sid={sid}")
        sys.exit(0)

    replies = [r for r in (result.get("replies") or []) if isinstance(r, str) and r]
    # "/usage ?" is the help: no quota line in front of it
    if name == "usage" and "?" not in body.split()[1:]:
        replies = [quota_text(sd) + ("\n\n" + replies[0] if replies else "")] + replies[1:]
    sent_any = False
    for r in replies:
        if send(sd, tok, chat_id, r, thread):
            sent_any = True
    if sent_any:
        mark_answered(sd, payload, chat_id, replies[-1])
    clear_stray_placeholder(sd, tok, sid, attr(attrs, "message_id"))
    log(sd, f"/{name} answered ({result.get('outcome')}) chat={chat_id} sid={sid} reply={json.dumps(chr(10).join(replies)[:2000], ensure_ascii=False)}")
    sys.exit(2)  # block: the model never sees this turn


if __name__ == "__main__":
    if sys.argv[1:2] == ["--deferred"]:
        run_deferred()
    if sys.argv[1:2] == ["--stop"]:
        run_stop()
    if sys.argv[1:2] == ["--session-start"]:
        run_session_start()
    main()
