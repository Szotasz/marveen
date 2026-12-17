#!/usr/bin/env python3
"""SENDEREXEMPT1118: the owner-pinned sender exception of email-approval-gate.py.

Proven:
  - no exception configured: a level-2 Bash send without an approval is DENIED (unchanged);
  - a valid exception: the literal call of THAT script passes WITHOUT consuming anything, and the gate first
    writes one trace line (agent, script, from, to, cc, anchor, start of the text) and the owner's daily-log entry;
  - the trace's anchor is the anchor the per-letter path would have asked an approval for;
  - an edited pinned file, another script, a symlinked script, and every non-literal shape (a second command, a
    variable, cd, a wrapper, `<interpreter> -I`, a pipe to anything but tail/head, --bcc, an unknown flag) take
    the per-letter approval path, i.e. are DENIED here;
  - SENDERINTERP1217: every entry names its interpreter (an absolute path) and every exempted call has the one
    shape `<interpreter> -E -s <script> ...`; the interpreter here is a plain 0755 file in the test's temp root
    (the gate checks it, never runs it), trusted through the same WRAPPER as the sender folder;
  - level 1 denies even the exempted sender; an unwritable trace log DENIES (fail-closed);
  - malformed entries grant nothing and are named in the note; a daily-log failure is reported, not hidden.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
HOOKS = os.path.join(os.path.dirname(HERE), "hooks")
failed = []

# SENDERTRUST1211 harness. The gate trusts a sender folder only when root owns it and everything in it. A test
# cannot make root-owned files, so the gate runs through WRAPPER, which names the test's own uid as trusted
# (test-only, like script_path_writable in the named-script tests; production has no switch), and make_sender
# takes group/other write off the folder and its files. The temp dir must not sit under a directory that group or
# others can write (a sticky /tmp is fine). GATE_UNDER_TEST=<file> runs another copy of the gate (the unfixed gate
# as a negative control, or a patched copy of an install).
GATE = os.environ.get("GATE_UNDER_TEST") or os.path.join(HOOKS, "email-approval-gate.py")
WRAPPER = ("import importlib.util, os, sys\n"
           "sys.dont_write_bytecode = True\n"
           "spec = importlib.util.spec_from_file_location('gate', sys.argv[1])\n"
           "gate = importlib.util.module_from_spec(spec)\n"
           "spec.loader.exec_module(gate)\n"
           "if hasattr(gate, '_SENDER_TRUSTED_UIDS'):\n"
           "    gate._SENDER_TRUSTED_UIDS = frozenset({0, os.getuid()})\n"
           "gate.main()\n")


def link_scripts(root):
    """<root>/scripts: a symlink to the repo's scripts dir, or, with GATE_UNDER_TEST, a real tree of symlinks in
    which that file is the gate."""
    import shutil
    link = os.path.join(root, "scripts")
    if os.path.lexists(link):
        return
    scripts = os.path.dirname(HOOKS)
    if GATE == os.path.join(HOOKS, "email-approval-gate.py"):
        os.symlink(scripts, link)
        return
    os.makedirs(os.path.join(link, "hooks"))
    for n in os.listdir(scripts):
        if n != "hooks":
            os.symlink(os.path.join(scripts, n), os.path.join(link, n))
    for n in os.listdir(HOOKS):
        if n not in ("email-approval-gate.py", "__pycache__"):
            os.symlink(os.path.join(HOOKS, n), os.path.join(link, "hooks", n))
    shutil.copyfile(GATE, os.path.join(link, "hooks", "email-approval-gate.py"))


def gate_argv(root):
    return [sys.executable, "-B", "-c", WRAPPER, os.path.join(root, "scripts", "hooks", "email-approval-gate.py")]


def trusted_tree(folder):
    """Take group/other write off a sender folder and everything in it (the umask of the run must not decide)."""
    os.chmod(folder, 0o755)
    for base, dirs, files in os.walk(folder):
        for n in dirs:
            os.chmod(os.path.join(base, n), 0o755)
        for n in files:
            if not os.path.islink(os.path.join(base, n)):
                os.chmod(os.path.join(base, n), 0o644)


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    if not ok:
        failed.append(name)


def make_root(td, level=2, exceptions=None):
    root = os.path.join(td, "root")
    store = os.path.join(root, "store")
    os.makedirs(store, exist_ok=True)
    link_scripts(root)
    cat = {"key": "email_send", "label": "Email", "level": level, "locked": False}
    if exceptions is not None:
        cat["sender_exceptions"] = exceptions
    with open(os.path.join(store, "autonomy-config.json"), "w", encoding="utf-8") as fh:
        json.dump({"version": 1, "categories": [cat]}, fh)
    if not os.path.exists(os.path.join(store, "claudeclaw.db")):
        con = sqlite3.connect(os.path.join(store, "claudeclaw.db"))
        con.execute("""CREATE TABLE approvals (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, category TEXT NOT NULL,
            action_description TEXT NOT NULL, action_payload TEXT, status TEXT NOT NULL DEFAULT 'pending',
            timeout_at INTEGER, telegram_message_id INTEGER,
            requested_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
            resolved_at INTEGER, resolved_by TEXT, content_hash TEXT, consumed_at INTEGER)""")
        con.commit()
        con.close()
    with open(os.path.join(store, ".dashboard-token"), "w") as fh:
        fh.write("test-token")
    return root, store


def make_sender(td, name="mbox_send.py"):
    folder = os.path.join(td, "tool")
    os.makedirs(folder, exist_ok=True)
    files = {name: "import mbox_core\nprint('never run in this test')\n", "mbox_core.py": "X = 1\n"}
    for n, body in files.items():
        with open(os.path.join(folder, n), "w", encoding="utf-8") as fh:
            fh.write(body)
    pins = {n: hashlib.sha256(open(os.path.join(folder, n), "rb").read()).hexdigest() for n in files}
    trusted_tree(folder)
    return os.path.join(folder, name), pins


def make_interp(td):
    """SENDERINTERP1217: <td>/bin/python3, a regular 0755 file of the test's uid (trusted through WRAPPER) in a
    0755 folder. The gate checks it and never runs it, so its content does not matter."""
    folder = os.path.join(os.path.realpath(td), "bin")
    os.makedirs(folder, exist_ok=True)
    os.chmod(folder, 0o755)
    path = os.path.join(folder, "python3")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("#!/bin/sh\nexit 99\n")
    os.chmod(path, 0o755)
    return path


INTERP = None   # set to make_interp(td) once the temp root exists


def entry(script, pins, frm="mbox@example.com"):
    return {"script": script, "from": frm, "interpreter": INTERP, "sha256": dict(pins),
            "decided": "owner, chat 1, test"}


received = []


class DailyLog(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802
        n = int(self.headers.get("Content-Length") or 0)
        received.append(json.loads(self.rfile.read(n).decode("utf-8")))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def log_message(self, *a):
        pass


srv = HTTPServer(("127.0.0.1", 0), DailyLog)
threading.Thread(target=srv.serve_forever, daemon=True).start()


def run_gate(root, command, port=None):
    env = dict(os.environ, MAIN_AGENT_ID="main-teszt", WEB_PORT=str(port or srv.server_address[1]),
               MAIN_AGENT_RECIPIENT_LEDGER="0")
    payload = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": root}
    p = subprocess.run(gate_argv(root),
                       input=json.dumps(payload).encode(), capture_output=True, env=env, timeout=60)
    return p.returncode, p.stdout.decode(), p.stderr.decode()


def log_lines(store):
    p = os.path.join(store, "email-sender-exception-sends.log")
    return open(p, encoding="utf-8").read().splitlines() if os.path.exists(p) else []


def anchor_of(err):
    m = re.search(r"\b([0-9a-f]{64})\b", err)
    return m.group(1) if m else None


def cmd_for(script, extra=""):
    return f"{INTERP} -E -s {script} --to ugyfel@example.hu --cc masolat@example.hu --subject 'Interju' --body 'Kedden 10-kor.'{extra}"


with tempfile.TemporaryDirectory() as td_raw:
    td = os.path.realpath(td_raw)   # macOS: /var is a symlink, and the gate wants the sender folder's realpath
    INTERP = make_interp(td)
    script, pins = make_sender(td)
    good = cmd_for(script)

    # --- no exception: unchanged --------------------------------------------------------------------------
    root, store = make_root(os.path.join(td, "a"))
    code, _, err = run_gate(root, good)
    plain_anchor = anchor_of(err)
    check("no exception configured: level-2 send without approval DENIED", code == 2 and "NINCS jovahagyas" in err,
          f"exit={code}")

    # --- a valid exception --------------------------------------------------------------------------------
    root, store = make_root(os.path.join(td, "a"), exceptions=[entry(script, pins)])
    con = sqlite3.connect(os.path.join(store, "claudeclaw.db"))
    con.execute("INSERT INTO approvals (id, agent_id, category, action_description, status, resolved_at, content_hash)"
                " VALUES ('ap-unused', 'marveen', 'email_send', 'x', 'approved', CAST(strftime('%s','now') AS INTEGER), ?)",
                (plain_anchor,))
    con.commit()
    con.close()
    received.clear()
    code, out, err = run_gate(root, good)
    check("exempted sender, literal call: PASSES at level 2", code == 0, f"exit={code} err={err[:200]!r}")
    check("the pass says it is the owner's exception", "kuldo-kivetele" in out and "mbox@example.com" in out, out[:200])
    lines = log_lines(store)
    check("exactly one trace line", len(lines) == 1, f"{len(lines)}")
    ln = lines[0] if lines else ""
    for part in ("ugynok=main-teszt", f"kuldo={script}", "felado=mbox@example.com", "cimzett=ugyfel@example.hu",
                 "cc=masolat@example.hu", f"horgony={plain_anchor}", "level-eleje='Interju Kedden 10-kor.'",
                 "gazda-ertesites=ok"):
        check(f"trace line carries {part.split('=')[0]}", part in ln, ln[:300])
    check("the trace is timestamped with an offset", bool(re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d{4} ", ln)), ln[:40])
    check("the owner's daily log got the entry", len(received) == 1 and "ugyfel@example.hu" in received[0]["content"]
          and received[0]["agent_id"] == "main-teszt", str(received)[:200])
    dl_entry = received[0]["content"] if received else ""
    check("KAPU2-1127: the entry says the send starts now, not that it went out",
          "a kuldes most indul" in dl_entry and "Level ment ki" not in dl_entry, dl_entry[:300])
    check("KAPU2-1127: the entry carries the anchor prefix the sender's result line repeats",
          f"Horgony: {plain_anchor[:16]}" in dl_entry, dl_entry[:400])
    con = sqlite3.connect(os.path.join(store, "claudeclaw.db"))
    consumed = con.execute("SELECT consumed_at FROM approvals WHERE id='ap-unused'").fetchone()[0]
    con.close()
    check("nothing is consumed on the exception path", consumed is None, f"{consumed}")
    # From here on no approval may exist: the not-exempt shapes below carry the SAME envelope, and an open approval
    # would (correctly) let them through on the per-letter path.
    con = sqlite3.connect(os.path.join(store, "claudeclaw.db"))
    con.execute("UPDATE approvals SET status='rejected' WHERE id='ap-unused'")
    con.commit()
    con.close()
    heredoc = f"{INTERP} -E -s {script} --to ugyfel@example.hu --subject 'Interju' <<'EOF'\nKedves Ugyfel!\nKedden.\nEOF"
    check("heredoc body: passes too", run_gate(root, heredoc)[0] == 0)
    check("| tail -5 after the call: passes (the project senders' shape)", run_gate(root, good + " 2>&1 | tail -5")[0] == 0)

    # --- not the exempted letter: the per-letter path -----------------------------------------------------
    for name, command in (
            ("a second command", good + "; echo x"),
            ("an && chain", good + " && echo x"),
            ("a variable in the body", f"{INTERP} -E -s {script} --to a@example.hu --subject x --body \"$X\""),
            ("cd first", f"cd /tmp && {good}"),
            ("<interpreter> -I (instead of -E -s)", good.replace(f"{INTERP} -E -s ", f"{INTERP} -I ", 1)),
            ("bash -c wrapper", f"bash -c \"{good}\""),
            ("env prefix", f"env A=1 {good}"),
            ("pipe to cat", good + " | cat"),
            ("--bcc", good + " --bcc titok@example.hu"),
            ("unknown flag", good + " --from x@example.hu"),
            ("a relative script path", f"cd {os.path.dirname(script)}; {INTERP} -E -s mbox_send.py --to a@example.hu --subject x --body y"),
            ("another script in the same folder", cmd_for(os.path.join(os.path.dirname(script), "mbox_core.py")))):
        before = len(log_lines(store))
        code, out, err = run_gate(root, command)
        check(f"not exempt: {name} -> DENIED, no trace", code == 2 and len(log_lines(store)) == before,
              f"exit={code} out={out[:300]!r} err={err[:160]!r} trace {before}->{len(log_lines(store))}")

    # --- an edited pinned file ----------------------------------------------------------------------------
    core = os.path.join(os.path.dirname(script), "mbox_core.py")
    with open(core, "a", encoding="utf-8") as fh:
        fh.write("Y = 2\n")
    before = len(log_lines(store))
    code, _, err = run_gate(root, good)
    check("edited imported module: DENIED, per-letter path, says why",
          code == 2 and "megvaltozott" in err and "NINCS jovahagyas" in err and len(log_lines(store)) == before,
          f"exit={code} err={err[:200]!r}")
    with open(core, "w", encoding="utf-8") as fh:
        fh.write("X = 1\n")
    check("restored module: passes again", run_gate(root, good)[0] == 0)

    # --- level 1 ------------------------------------------------------------------------------------------
    root1, store1 = make_root(os.path.join(td, "l1"), level=1, exceptions=[entry(script, pins)])
    code, _, err = run_gate(root1, good)
    check("level 1: the exempted sender is DENIED too", code == 2 and "szint 1" in err and not log_lines(store1), f"exit={code}")

    # --- unwritable trace log -----------------------------------------------------------------------------
    rootw, storew = make_root(os.path.join(td, "w"), exceptions=[entry(script, pins)])
    os.makedirs(os.path.join(storew, "email-sender-exception-sends.log"))
    code, _, err = run_gate(rootw, good)
    check("unwritable trace log: DENIED (fail-closed)", code == 2 and "nem rogzitheto" in err, f"exit={code} {err[:160]!r}")

    # --- daily log down -----------------------------------------------------------------------------------
    rootd, stored = make_root(os.path.join(td, "d"), exceptions=[entry(script, pins)])
    code, out, _ = run_gate(rootd, good, port=1)
    ln = (log_lines(stored) or [""])[0]
    check("daily log down: passes, but says so in the pass and the trace",
          code == 0 and "NEM sikerult" in out and "gazda-ertesites=NEM MENT KI" in ln, f"exit={code}")

    # --- malformed entries --------------------------------------------------------------------------------
    link = os.path.join(td, "tool", "link_send.py")
    os.symlink(script, link)
    bad_entries = [
        dict(entry(script, pins), script="tool/mbox_send.py"),                            # relative
        dict(entry(script, pins), sha256={"mbox_send.py": "abc"}),                          # bad digest
        dict(entry(script, pins), sha256={"mbox_core.py": pins["mbox_core.py"]}),            # script not pinned
        dict(entry(script, pins), sha256=dict(pins, **{"../x.py": pins["mbox_core.py"]})),   # path in a pin name
        dict(entry(script, pins), **{"from": "nem-cim"}),                                    # bad from
        "string entry",
    ]
    rootm, storem = make_root(os.path.join(td, "m"), exceptions=bad_entries)
    code, _, err = run_gate(rootm, good)
    check("malformed entries grant nothing and are counted", code == 2 and "6 hibas sender_exceptions" in err,
          f"exit={code} {err[:200]!r}")
    rootl, storel = make_root(os.path.join(td, "lk"), exceptions=[dict(entry(link, dict(pins, **{"link_send.py": pins["mbox_send.py"]})))])
    code, _, err = run_gate(rootl, cmd_for(link))
    check("a symlinked script is not exempt", code == 2 and "szimlink" in err, f"exit={code} {err[:200]!r}")
    rootn, storen = make_root(os.path.join(td, "n"), exceptions={"script": script})
    code, _, err = run_gate(rootn, good)
    check("sender_exceptions not a list: nothing granted", code == 2 and "nem lista" in err, f"exit={code}")

srv.shutdown()
if failed:
    print(f"\n{len(failed)} FAILED: {failed}")
    sys.exit(1)
print("\nAll sender-exception tests passed.")
