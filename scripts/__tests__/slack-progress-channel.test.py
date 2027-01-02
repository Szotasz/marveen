#!/usr/bin/env python3
"""The agent's unsent text goes only where a Slack reply is surely due: a direct message, or a channel that delivers on
mention only (access.json, requireMention: true). Anywhere else slack_progress_clear.py (Stop) and
slack_progress_watchdog.py withhold it.

Pinned:
  1. a direct message and a mention-only channel: placeholder, one block, one fallback send, watchdog delivery (unchanged)
  2. any other channel (reads everything, not listed, no or odd requireMention, no or broken access.json): the placeholder
     and the block stay, the text is never sent; the Stop hook deletes the placeholder, the watchdog writes the error text
  3. both kinds in one turn: only the first kind gets the text
  4. the decision is made when sending, so an access.json changed after the message counts
  5. the log says the text was withheld, and does not hold the text
  6. the rule is the same in the two hooks

Run: python3 scripts/__tests__/slack-progress-channel.test.py
HOOKS_UNDER_TEST points the suite at another copy of the hooks (the old ones have to fail, in 2 to 6 only).
Hermetic: a local Slack API stub, a state dir and HOME of its own for each case, no tmux.
"""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

HOOKS = os.environ.get("HOOKS_UNDER_TEST") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "hooks")
SUBMIT, STOP, WATCHDOG = (os.path.join(HOOKS, n) for n in (
    "slack_progress.py", "slack_progress_clear.py", "slack_progress_watchdog.py"))
DM, MENTION, READS_ALL = "D0AAAAAAA", "C0MENTION", "C0READSALL"
SID = "sess-channel"
ANSWER = "The agent's last text."
CHANNELS = {MENTION: {"requireMention": True, "allowFrom": []}, READS_ALL: {"requireMention": False, "allowFrom": []}}

CALLS = []
FAILS = []


class Stub(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
        CALLS.append((self.path.rsplit("/", 1)[-1], json.loads(body.decode())))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "ts": f"9000.{len(CALLS)}"}).encode())

    def log_message(self, *a):
        pass


def check(name, got, want):
    ok = got == want
    print(f"  {'PASS' if ok else 'FAIL'}: {name}" + ("" if ok else f"  [got {got!r}, want {want!r}]"))
    if not ok:
        FAILS.append(name)


class Case:
    """One state dir: a token, an access.json (`access` is its raw text, None for no file) and a transcript."""

    def __init__(self, root, name, access=json.dumps({"channels": CHANNELS})):
        self.dir = os.path.join(root, name)
        self.sd = os.path.join(self.dir, "slack")
        self.progress = os.path.join(self.sd, "progress")
        os.makedirs(self.progress)
        with open(os.path.join(self.sd, ".env"), "w") as f:
            f.write("SLACK_BOT_TOKEN=TESTTOKEN\n")
        self.access(access)
        self.transcript = os.path.join(self.dir, "transcript.jsonl")
        with open(self.transcript, "w", encoding="utf-8") as f:
            f.write(json.dumps({"type": "assistant", "message": {
                "role": "assistant", "content": [{"type": "text", "text": ANSWER}]}}) + "\n")
        self.env = dict(os.environ, SLACK_STATE_DIR=self.sd, SLACK_API_BASE=BASE, HOME=self.dir, MARVEEN_ROOT=self.dir,
                        MARVEEN_LANG="en", SLACK_WATCHDOG_FORCE_AGENT_UP="1")
        CALLS.clear()

    def access(self, text):
        if text is not None:
            with open(os.path.join(self.sd, "access.json"), "w") as f:
                f.write(text)

    def run(self, argv, event):
        p = subprocess.run([sys.executable, "-B", *argv], input=json.dumps(event), env=self.env,
                           capture_output=True, text=True, timeout=30)
        if p.returncode != 0:
            FAILS.append(f"{argv[0]} exit {p.returncode}")
            print(p.stderr)
        return p.stdout.strip()

    def submit(self, *chats):
        prompt = "\n".join(
            f'<channel source="plugin:slack-channel:slack" chat_id="{c}" user="x" ts="100.{i}">hello</channel>'
            for i, c in enumerate(chats))
        self.run([SUBMIT], {"session_id": SID, "transcript_path": self.transcript, "prompt": prompt})
        return self

    def stop(self, again=False):
        return self.run([STOP], {"session_id": SID, "transcript_path": self.transcript, "stop_hook_active": again})

    def watchdog(self):
        """The marker is 20 minutes old, so the backstop fires."""
        path = os.path.join(self.progress, f"{SID}.json")
        old = time.time() - 20 * 60
        os.utime(path, (old, old))
        code = ("import importlib.util, sys\n"
                "s = importlib.util.spec_from_file_location('wd', sys.argv[1])\n"
                "m = importlib.util.module_from_spec(s); s.loader.exec_module(m); m.handle_dir(sys.argv[2])\n")
        self.run(["-c", code, WATCHDOG, self.progress], {})

    def log(self):
        with open(os.path.join(self.progress, "debug.log"), encoding="utf-8") as f:
            return f.read()


def texts(method, chat):
    return [b.get("text") for m, b in CALLS if m == method and b["channel"] == chat]


def main(root):
    for chat in (DM, MENTION):
        print(f"\n(1) a reply is due: {chat}")
        c = Case(root, f"due-{chat}").submit(chat)
        check("a placeholder", len(texts("chat.postMessage", chat)), 1)
        check("the first Stop blocks", chat in c.stop(), True)
        CALLS.clear()
        check("the second Stop passes", c.stop(again=True), "")
        check("the text goes out once", texts("chat.postMessage", chat), [ANSWER])
        check("the placeholder is deleted", len(texts("chat.delete", chat)), 1)
        c = Case(root, f"due-wd-{chat}").submit(chat)
        CALLS.clear()
        c.watchdog()
        check("watchdog: the text goes out once", texts("chat.postMessage", chat), [ANSWER])

    not_due = {
        "reads everything": json.dumps({"channels": CHANNELS}),
        "not listed": json.dumps({"channels": {}}),
        "no requireMention": json.dumps({"channels": {READS_ALL: {"allowFrom": []}}}),
        "requireMention is a string": json.dumps({"channels": {READS_ALL: {"requireMention": "true"}}}),
        "requireMention is 1": json.dumps({"channels": {READS_ALL: {"requireMention": 1}}}),
        "broken access.json": "{half",
        "no access.json": None,
    }
    for number, (name, access) in enumerate(not_due.items()):
        print(f"\n(2) not surely due: {name}")
        c = Case(root, f"not-{number}", access).submit(READS_ALL)
        check("a placeholder, as before", len(texts("chat.postMessage", READS_ALL)), 1)
        check("the first Stop blocks, as before", READS_ALL in c.stop(), True)
        CALLS.clear()
        check("the second Stop passes", c.stop(again=True), "")
        check("nothing is posted", texts("chat.postMessage", READS_ALL), [])
        check("the placeholder is deleted", len(texts("chat.delete", READS_ALL)), 1)
        check("(5) the log says so, without the text", ("withheld" in c.log(), ANSWER in c.log()), (True, False))
        c = Case(root, f"not-wd-{number}", access).submit(READS_ALL)
        CALLS.clear()
        c.watchdog()
        check("watchdog: nothing is posted", texts("chat.postMessage", READS_ALL), [])
        check("watchdog: the error text", ["got stuck" in t for t in texts("chat.update", READS_ALL)], [True])
        check("(5) watchdog: the log says so, without the text", ("withheld" in c.log(), ANSWER in c.log()), (True, False))

    print("\n(3) a direct message and a channel that reads everything, in one turn")
    for name, step in (("Stop", lambda c: c.stop(again=True)), ("watchdog", lambda c: c.watchdog())):
        c = Case(root, f"both-{name}").submit(DM, READS_ALL)
        CALLS.clear()
        step(c)
        check(f"{name}: the direct message gets the text", texts("chat.postMessage", DM), [ANSWER])
        check(f"{name}: the channel does not", texts("chat.postMessage", READS_ALL), [])

    print("\n(4) access.json changes after the message")
    for name, step in (("Stop", lambda c: c.stop(again=True)), ("watchdog", lambda c: c.watchdog())):
        c = Case(root, f"late-{name}").submit(MENTION)
        c.access(json.dumps({"channels": {MENTION: {"requireMention": False}}}))
        CALLS.clear()
        step(c)
        check(f"{name}: nothing is posted", texts("chat.postMessage", MENTION), [])

    print("\n(6) one rule in the two hooks")
    c = Case(root, "rule")

    def rule(path):
        spec = importlib.util.spec_from_file_location("hook", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return getattr(mod, "reply_is_due", None)

    want = {DM: True, MENTION: True, READS_ALL: False, "C0OTHER": False, "G0GROUP": False, "": False, None: False}
    for path in (STOP, WATCHDOG):
        due = rule(path)
        check(os.path.basename(path), due and {chat: due(c.sd, chat) for chat in want}, want)


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    srv = HTTPServer(("127.0.0.1", 0), Stub)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    BASE = f"http://127.0.0.1:{srv.server_address[1]}"
    TMP = tempfile.mkdtemp()
    try:
        main(TMP)
    finally:
        srv.shutdown()
        shutil.rmtree(TMP, ignore_errors=True)
    if FAILS:
        print(f"\n{len(FAILS)} FAILED", file=sys.stderr)
        sys.exit(1)
    print("\nAll slack-progress-channel tests passed.")
