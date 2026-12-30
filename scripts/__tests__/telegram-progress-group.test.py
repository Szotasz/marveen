#!/usr/bin/env python3
"""A Telegram group message owes no reply, so the progress hooks leave the group alone.

Pinned, for telegram_progress.py (submit), telegram_progress_clear.py (Stop) and telegram_progress_watchdog.py:
  1. a group message gets no placeholder and no pending entry; both Stops pass, nothing is sent
  2. a pending group entry that is already there (written before the update, or by the reaction plugin, which records
     no message_id) is dropped by the Stop hook: no block, no send, its placeholder deleted
  3. group and private entries together: the private one is handled as ever, the group gets nothing
  4. the watchdog never writes into a group either: no answer, no error text, no outage text
  5. a private chat on its own: placeholder, one block, one fallback send (unchanged)
  6. the three hooks' group rule is ledger_lib.GROUP_CHAT_SQL

Run: python3 scripts/__tests__/telegram-progress-group.test.py
HOOKS_UNDER_TEST points the suite at another copy of the three hooks (the old ones have to fail).
Hermetic: a local Bot API stub, a state dir of its own for each case, no ledger, no tmux.
"""
import importlib.util
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

REPO_HOOKS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "hooks")
HOOKS = os.environ.get("HOOKS_UNDER_TEST") or REPO_HOOKS
# Run from a copy with no ledger_lib and no store beside it: a fallback send must not reach the ledger of the install
# this suite runs in.
TMP = tempfile.mkdtemp()
SUBMIT, STOP, WATCHDOG = (shutil.copy(os.path.join(HOOKS, n), TMP) for n in (
    "telegram_progress.py", "telegram_progress_clear.py", "telegram_progress_watchdog.py"))
SUPERGROUP, GROUP, PRIVATE = "-1001654782309", "-4123", "8695313113"
SID = "sess-group"
ANSWER = "The agent's last text."
WALL = "You've hit your session limit · resets 12am (UTC)"

CALLS = []
FAILS = []


class Stub(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
        CALLS.append((self.path.rsplit("/", 1)[-1], json.loads(body.decode())))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "result": {"message_id": 9000 + len(CALLS)}}).encode())

    def log_message(self, *a):
        pass


def check(name, got, want):
    ok = got == want
    print(f"  {'PASS' if ok else 'FAIL'}: {name}" + ("" if ok else f"  [got {got!r}, want {want!r}]"))
    if not ok:
        FAILS.append(name)


class Case:
    """One state dir: a token, a transcript ending in `answer`, and the pending entries, if any."""

    def __init__(self, root, name, pending=None, answer=ANSWER):
        self.dir = os.path.join(root, name)
        self.sd = os.path.join(self.dir, "telegram")
        self.progress = os.path.join(self.sd, "progress")
        os.makedirs(self.progress)
        with open(os.path.join(self.sd, ".env"), "w") as f:
            f.write("TELEGRAM_BOT_TOKEN=TESTTOKEN\n")
        self.transcript = os.path.join(self.dir, "transcript.jsonl")
        with open(self.transcript, "w", encoding="utf-8") as f:
            if answer:
                f.write(json.dumps({"type": "assistant", "message": {
                    "role": "assistant", "content": [{"type": "text", "text": answer}]}}) + "\n")
        self.path = os.path.join(self.progress, f"{SID}.json")
        if pending is not None:
            with open(self.path, "w") as f:
                json.dump([{**p, "transcript_path": self.transcript} for p in pending], f)
        self.env = dict(os.environ, TELEGRAM_STATE_DIR=self.sd, TELEGRAM_API_BASE=BASE, HOME=self.dir,
                        MARVEEN_ROOT=self.dir, TELEGRAM_WATCHDOG_FORCE_AGENT_UP="1")
        self.env.pop("CLAUDE_PROJECT_DIR", None)
        CALLS.clear()

    def run(self, hook, event):
        p = subprocess.run([sys.executable, "-B", hook], input=json.dumps(event), env=self.env,
                           capture_output=True, text=True, timeout=30)
        if p.returncode != 0:
            FAILS.append(f"{os.path.basename(hook)} exit {p.returncode}")
            print(p.stderr)
        return p.stdout.strip()

    def submit(self, *chats):
        prompt = "\n".join(
            f'<channel source="plugin:telegram:telegram" chat_id="{c}" message_id="{100 + i}" user="x">hello</channel>'
            for i, c in enumerate(chats))
        return self.run(SUBMIT, {"session_id": SID, "transcript_path": self.transcript, "prompt": prompt})

    def stop(self, again=False):
        return self.run(STOP, {"session_id": SID, "transcript_path": self.transcript, "stop_hook_active": again})

    def watchdog(self):
        """The marker is 20 minutes old, so the backstop fires."""
        old = time.time() - 20 * 60
        os.utime(self.path, (old, old))
        code = ("import importlib.util, sys\n"
                "s = importlib.util.spec_from_file_location('wd', sys.argv[1])\n"
                "m = importlib.util.module_from_spec(s); s.loader.exec_module(m); m.handle_dir(sys.argv[2])\n")
        p = subprocess.run([sys.executable, "-B", "-c", code, WATCHDOG, self.progress], env=self.env,
                           capture_output=True, text=True, timeout=30)
        if p.returncode != 0:
            FAILS.append(f"watchdog exit {p.returncode}")
            print(p.stderr)

    def pending(self):
        try:
            with open(self.path) as f:
                return [p["chat_id"] for p in json.load(f)]
        except FileNotFoundError:
            return []


def calls(method, chat=None):
    return [b for m, b in CALLS if m == method and (chat is None or str(b.get("chat_id")) == chat)]


def written(chat):
    """What appeared or changed in the chat: a message or an edit."""
    return calls("sendMessage", chat) + calls("editMessageText", chat)


def entry(chat, mid=None):
    return {"chat_id": chat, "src_mid": "100", **({"message_id": mid} if mid else {})}


def blocked(out):
    return json.loads(out).get("reason", "") if out else ""


def main(root):
    for chat in (SUPERGROUP, GROUP):
        print(f"\n(1) a message from the group {chat}")
        c = Case(root, f"submit{chat}")
        check("nothing on stdout", c.submit(chat), "")
        check("no placeholder", written(chat), [])
        check("no pending entry", c.pending(), [])
        check("the first Stop passes", c.stop(), "")
        check("the second Stop passes", c.stop(again=True), "")
        check("no call to the group at all", CALLS, [])

        print(f"\n(2) an entry of the group {chat} that is already there")
        for again in (False, True):
            c = Case(root, f"stop{chat}{again}", [entry(chat, 4242)])
            label = "a Stop after a block" if again else "the first Stop"
            check(f"{label}: no block", c.stop(again), "")
            check(f"{label}: nothing written", written(chat), [])
            check(f"{label}: the placeholder is deleted", [b["message_id"] for b in calls("deleteMessage", chat)], [4242])
            check(f"{label}: the entry is gone", c.pending(), [])
        c = Case(root, f"mod{chat}", [entry(chat)])
        check("an entry with no message_id: no block", c.stop(), "")
        check("an entry with no message_id: no call", CALLS, [])
        check("an entry with no message_id: gone", c.pending(), [])

        print(f"\n(4) the watchdog and the group {chat}")
        for name, answer in (("an answer", ANSWER), ("no answer", ""), ("a limit line", WALL)):
            c = Case(root, f"wd{chat}{name}", [entry(chat, 4242)], answer)
            c.watchdog()
            check(f"{name}: nothing written", written(chat), [])
            check(f"{name}: the placeholder is deleted", [b["message_id"] for b in calls("deleteMessage", chat)], [4242])
            check(f"{name}: the entry is gone", c.pending(), [])
        c = Case(root, f"wdmod{chat}", [entry(chat)])
        c.watchdog()
        check("an entry with no message_id: no call", CALLS, [])

    print("\n(3) a group and a private message in one turn")
    c = Case(root, "both-submit")
    c.submit(SUPERGROUP, PRIVATE)
    check("the private chat gets its placeholder", len(calls("sendMessage", PRIVATE)), 1)
    check("the group gets none", written(SUPERGROUP), [])
    check("only the private entry is pending", c.pending(), [PRIVATE])

    c = Case(root, "both-stop", [entry(SUPERGROUP, 1), entry(PRIVATE, 2)])
    reason = blocked(c.stop())
    check("the first Stop blocks for the private chat only", (PRIVATE in reason, SUPERGROUP in reason), (True, False))
    check("only the private entry stays", c.pending(), [PRIVATE])
    c.stop(again=True)
    check("the private chat gets the answer once", [b["text"] for b in calls("sendMessage", PRIVATE)], [ANSWER])
    check("the group gets nothing", written(SUPERGROUP), [])
    check("both placeholders are deleted, once each", sorted(b["message_id"] for b in calls("deleteMessage")), [1, 2])

    c = Case(root, "both-wd", [entry(SUPERGROUP, 1), entry(PRIVATE, 2)])
    c.watchdog()
    check("watchdog: the private chat gets the answer", [b["text"] for b in calls("sendMessage", PRIVATE)], [ANSWER])
    check("watchdog: the group gets nothing", written(SUPERGROUP), [])

    print("\n(5) a private chat on its own")
    c = Case(root, "private")
    c.submit(PRIVATE)
    check("a placeholder", len(calls("sendMessage", PRIVATE)), 1)
    check("a pending entry", c.pending(), [PRIVATE])
    check("the first Stop blocks", PRIVATE in blocked(c.stop()), True)
    CALLS.clear()
    check("the second Stop passes", c.stop(again=True), "")
    check("the answer goes out once", [b["text"] for b in calls("sendMessage", PRIVATE)], [ANSWER])
    c = Case(root, "private-wd", [entry(PRIVATE, 2)], "")
    c.watchdog()
    check("watchdog, no answer: the error text", len(calls("editMessageText", PRIVATE)), 1)

    print("\n(6) the rule")

    def load(path, name):
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    sql = load(os.path.join(REPO_HOOKS, "ledger_lib.py"), "ledger_lib").GROUP_CHAT_SQL
    con = sqlite3.connect(":memory:")
    for path in (SUBMIT, STOP, WATCHDOG):
        is_group = getattr(load(path, "hook"), "is_group", None)
        differ = [i for i in (SUPERGROUP, GROUP, PRIVATE, "42", "", "-", "-12a", "-1-2", "--12", " -12 ", "-12\n", "C0123ABC", "gz1")
                  if not is_group or is_group(i) != bool(con.execute(f"SELECT {sql} FROM (SELECT ? AS chat_id)", (i,)).fetchone()[0])]
        check(f"{os.path.basename(path)}: as GROUP_CHAT_SQL", differ, [])
        check(f"{os.path.basename(path)}: a number is read too, a missing id is no group",
              is_group and (is_group(-4123), is_group(42), is_group(None)), (True, False, False))


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    srv = HTTPServer(("127.0.0.1", 0), Stub)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    BASE = f"http://127.0.0.1:{srv.server_address[1]}"
    try:
        main(TMP)
    finally:
        srv.shutdown()
        shutil.rmtree(TMP, ignore_errors=True)
    if FAILS:
        print(f"\n{len(FAILS)} FAILED", file=sys.stderr)
        sys.exit(1)
    print("\nAll telegram-progress-group tests passed.")
