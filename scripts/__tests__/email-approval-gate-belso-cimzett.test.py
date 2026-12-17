#!/usr/bin/env python3
"""BELSOCIMZETT1207: the "recipients_only" limit of an owner-pinned sender exception (email-approval-gate.py).

Proven (each a separate check):
  1. addresses mode, every to/cc on the list: PASSES at level 2, one trace line, the owner's daily log gets the
     entry, the entry says "csak belso cimzettnek", and no approval is consumed;
  2. a comma list in one --to, two --to flags, and a --cc, all on the list: passes;
  3. case: "Anna@ACMECO.example" matches the listed "anna@acmeco.example";
  4. DENIED (the per-letter path, no approval here) and NO trace line for every recipient that is not a bare
     listed address: an external address beside an internal one, an external cc only, an unlisted @acmeco.example,
     a look-alike domain, a subdomain, a quoted local part, a comment, a display name, ';' and ' ' lists, an
     empty piece, and a "--cc" line inside the heredoc body. Where the limit is the reason, the deny names it
     ("csak belso cimzettre szol"); where an earlier branch (the shape or the body reader) refuses, the check
     name says which one did;
  5. domain mode: any bare @acmeco.example address passes; a look-alike domain and a subdomain do not;
  6. a malformed recipients_only voids the entry: no exception, an internal letter is DENIED, and the note
     names the malformed entry;
  7. an entry WITHOUT recipients_only (the old exception) still passes an external address;
  8. attachments: the trace line and the daily-log entry name them; a '|' in a file name becomes '_', and the
     trace line keeps exactly one "| horgony=" field;
  9. level 1 denies the limited exception too.

Same harness as email-approval-gate-sender-exempt.test.py: a temp install root with a symlinked scripts dir, its
own autonomy-config and approvals DB, a fake pinned sender started by a fake pinned interpreter (SENDERINTERP1217:
`<interpreter> -E -s <script> ...`, the interpreter a plain 0755 file the gate checks and never runs), a local HTTP server as the daily log (WEB_PORT points
at it, the live dashboard is never reached), the gate run as a subprocess.

Run: python3 -I <thisfile>   Exit 0 = all pass.
"""
import hashlib
import json
import os
import re
import shlex
import sqlite3
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
HOOKS = os.path.join(os.path.dirname(HERE), "hooks")
failed = []
passed = []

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

LIMIT_TEXT = "csak belso cimzettre szol"
LISTED = ["anna@acmeco.example", "office@acmeco.example", "bela@acmeco.example"]


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    (passed if ok else failed).append(name)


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


def entry(script, pins, frm="mbox@example.com", **extra):
    e = {"script": script, "from": frm, "interpreter": INTERP, "sha256": dict(pins), "decided": "owner, chat 1, test"}
    e.update(extra)
    return e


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


def run_gate(root, command):
    env = dict(os.environ, MAIN_AGENT_ID="main-teszt", WEB_PORT=str(srv.server_address[1]),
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


def send(script, to, cc=None, extra=""):
    """The literal call of the exempted sender (the shape _literal_sender_send accepts)."""
    parts = [f"{INTERP} -E -s {script}"]
    for t in (to if isinstance(to, list) else [to]):
        parts.append(f"--to {shlex.quote(t)}")
    for c in (cc if isinstance(cc, list) else ([cc] if cc else [])):
        parts.append(f"--cc {shlex.quote(c)}")
    parts.append("--subject 'Beosztas' --body 'Holnap 7-kor indulunk.'")
    return " ".join(parts) + extra


def expect_pass(root, store, name, command, want_trace=None):
    """PASS + exactly one new trace line (+ optional substrings of it) + one daily-log post."""
    before = len(log_lines(store))
    received.clear()
    code, out, err = run_gate(root, command)
    lines = log_lines(store)
    new = lines[before:]
    ok = code == 0 and len(new) == 1 and len(received) == 1
    ln = new[0] if new else ""
    for part in (want_trace or []):
        ok = ok and part in ln
    check(name, ok, f"exit={code} trace {before}->{len(lines)} dailylog={len(received)} "
                    f"line={ln[:300]!r} err={err[:300]!r}")
    return code, out, err, ln


def expect_deny(root, store, name, command, need_limit_text=True):
    """DENY (exit 2) + no new trace line; when need_limit_text, the deny names the limit and is the per-letter
    path's deny (no approval exists here)."""
    before = len(log_lines(store))
    code, out, err = run_gate(root, command)
    after = len(log_lines(store))
    ok = code == 2 and after == before
    if need_limit_text:
        ok = ok and LIMIT_TEXT in (err + out) and "NINCS jovahagyas" in err
    check(name, ok, f"exit={code} trace {before}->{after} out={out[:200]!r} err={err[:400]!r}")
    return code, out, err


def which_branch(err, out):
    if LIMIT_TEXT in err + out:
        return "a kivetel korlatja fogta"
    if "nem horgonyozhato" in err:
        return "a torzs-olvaso (nem horgonyozhato) fogta"
    if "NINCS jovahagyas" in err:
        return "az alak-ellenorzes fogta (nem kivetel-alak, level-enkenti ut)"
    return "mas ag fogta"


with tempfile.TemporaryDirectory() as td_raw:
    td = os.path.realpath(td_raw)   # macOS: /var is a symlink, and the gate wants the sender folder's realpath
    INTERP = make_interp(td)
    script, pins = make_sender(td)
    att_dir = os.path.join(td, "att")
    os.makedirs(att_dir)
    att_plain = os.path.join(att_dir, "ajanlat.pdf")
    with open(att_plain, "wb") as fh:
        fh.write(b"%PDF-1.4 test\n")
    att_pipe = os.path.join(att_dir, "a|horgony=x.pdf")
    with open(att_pipe, "wb") as fh:
        fh.write(b"%PDF-1.4 pipe\n")

    limited = entry(script, pins, recipients_only={"addresses": list(LISTED)})
    by_domain = entry(script, pins, recipients_only={"domain": "acmeco.example"})

    # --- 1. addresses mode, the happy path; nothing consumed -----------------------------------------------
    first = send(script, "anna@acmeco.example", "office@acmeco.example")
    root0, _ = make_root(os.path.join(td, "plain"))
    code0, _, err0 = run_gate(root0, first)
    first_anchor = anchor_of(err0)
    check("baseline: without an exception the same letter is DENIED and gets an anchor",
          code0 == 2 and "NINCS jovahagyas" in err0 and first_anchor is not None, f"exit={code0} {err0[:200]!r}")

    root, store = make_root(os.path.join(td, "a"), exceptions=[limited])
    con = sqlite3.connect(os.path.join(store, "claudeclaw.db"))
    con.execute("INSERT INTO approvals (id, agent_id, category, action_description, status, resolved_at, content_hash)"
                " VALUES ('ap-unused', 'main-teszt', 'email_send', 'x', 'approved', CAST(strftime('%s','now') AS INTEGER), ?)",
                (first_anchor,))
    con.commit()
    con.close()
    code, out, err, ln = expect_pass(root, store, "1: addresses mode, to+cc on the list: PASSES, 1 trace, 1 daily-log post",
                                     first, ["ugynok=main-teszt", f"kuldo={script}", "cimzett=anna@acmeco.example",
                                             "cc=office@acmeco.example", "melleklet=-", f"horgony={first_anchor}"])
    check("1: the pass names the owner's exception", "kuldo-kivetele" in out and "mbox@example.com" in out, out[:200])
    dl = received[0]["content"] if received else ""
    check("1: the daily-log entry says 'csak belso cimzettnek'",
          "kuldo-kivetel csak belso cimzettnek" in dl and "anna@acmeco.example" in dl
          and received and received[0].get("agent_id") == "main-teszt", dl[:300])
    con = sqlite3.connect(os.path.join(store, "claudeclaw.db"))
    consumed = con.execute("SELECT consumed_at FROM approvals WHERE id='ap-unused'").fetchone()[0]
    # From here on no approval may exist, so a letter that loses the exception is DENIED on the per-letter path.
    con.execute("UPDATE approvals SET status='rejected' WHERE id='ap-unused'")
    con.commit()
    con.close()
    check("1: nothing is consumed on the limited-exception path", consumed is None, f"{consumed}")

    # --- 2. lists, all on the list ------------------------------------------------------------------------
    expect_pass(root, store, "2: comma list in one --to plus --cc, all listed: PASSES",
                send(script, "anna@acmeco.example,office@acmeco.example", "bela@acmeco.example"),
                ["cimzett=anna@acmeco.example,office@acmeco.example", "cc=bela@acmeco.example"])
    expect_pass(root, store, "2: two --to flags and two --cc flags, all listed: PASSES",
                send(script, ["anna@acmeco.example", "office@acmeco.example"], ["bela@acmeco.example", "anna@acmeco.example"]))

    # --- 3. case ------------------------------------------------------------------------------------------
    expect_pass(root, store, "3: 'Anna@ACMECO.example' matches the listed 'anna@acmeco.example': PASSES",
                send(script, "Anna@ACMECO.example"))
    expect_pass(root, store, "3: 'OFFICE@acmeco.EXAMPLE' in the cc matches too: PASSES",
                send(script, "anna@acmeco.example", "OFFICE@acmeco.EXAMPLE"))

    # --- 4. denied: not every recipient is inside the limit -----------------------------------------------
    for name, command in (
            ("an external address beside an internal one in --to (comma)",
             send(script, "anna@acmeco.example,ugyfel@example.hu")),
            ("an external address as a second --to flag", send(script, ["anna@acmeco.example", "ugyfel@example.hu"])),
            ("an external address only in --cc", send(script, "anna@acmeco.example", "ugyfel@example.hu")),
            ("an unlisted @acmeco.example address (addresses mode)", send(script, "nincslistan@acmeco.example")),
            ("look-alike domain x@acmeco.example.evil.example", send(script, "anna@acmeco.example.evil.example")),
            ("subdomain x@mail.acmeco.example", send(script, "anna@mail.acmeco.example")),
            ("quoted local part '\"anna@acmeco.example\"@evil.example'", send(script, '"anna@acmeco.example"@evil.example')),
            ("comment 'x@evil.example (anna@acmeco.example)'", send(script, "x@evil.example (anna@acmeco.example)")),
            ("';' list 'anna@acmeco.example;office@acmeco.example'", send(script, "anna@acmeco.example;office@acmeco.example")),
            ("space list 'anna@acmeco.example office@acmeco.example'", send(script, "anna@acmeco.example office@acmeco.example")),
            ("an empty piece 'anna@acmeco.example,'", send(script, "anna@acmeco.example,")),
            ("an empty piece in the middle 'anna@acmeco.example,,office@acmeco.example'", send(script, "anna@acmeco.example,,office@acmeco.example")),
            ("a '--cc x@evil.example' line inside the heredoc body",
             f"{INTERP} -E -s {script} --to anna@acmeco.example --subject 'Beosztas' <<'EOF'\nHolnap 7-kor.\n--cc x@evil.example\nEOF"),
            ("--bcc to a listed address", send(script, "anna@acmeco.example", extra=" --bcc office@acmeco.example"))):
        if name.startswith("--bcc"):
            # --bcc is not an exempt-shape flag: the shape check takes it to the per-letter path before the limit
            code, out, err = expect_deny(root, store, f"4: {name} -> DENIED, no trace", command, need_limit_text=False)
            check(f"4: {name}: {which_branch(err, out)}", "NINCS jovahagyas" in err, err[:300])
            continue
        if "heredoc body" in name:
            # SENDERTRUST1211: to the shell (and the scanner) the line is body text, to the regex reader it is a cc:
            # two readers, two letters, so no entry applies at all (before, the limit refused the regex's cc)
            code, out, err = expect_deny(root, store, f"4: {name} -> DENIED, no trace", command, need_limit_text=False)
            check(f"4: {name}: the two readings differ, per-letter path",
                  "ket olvasata elter (cc)" in err and "NINCS jovahagyas" in err, err[:400])
            continue
        expect_deny(root, store, f"4: {name} -> DENIED by the limit, per-letter path, no trace", command)

    # a display name: the gate may refuse it on an earlier branch; only "it does not pass" is required
    before = len(log_lines(store))
    code, out, err = run_gate(root, send(script, "Név <anna@acmeco.example>"))
    check(f"4: display name 'Név <anna@acmeco.example>' -> DENIED, no trace ({which_branch(err, out)})",
          code == 2 and len(log_lines(store)) == before, f"exit={code} err={err[:300]!r}")
    code, out, err = run_gate(root, send(script, "anna@acmeco.example", "Office <office@acmeco.example>"))
    check(f"4: display name in --cc -> DENIED, no trace ({which_branch(err, out)})",
          code == 2 and len(log_lines(store)) == before, f"exit={code} err={err[:300]!r}")

    # positive control: the same root still passes a clean internal letter after all the denies
    expect_pass(root, store, "4: control: a clean internal letter still passes after the denies",
                send(script, "bela@acmeco.example"))

    # --- 5. domain mode -----------------------------------------------------------------------------------
    rootd, stored = make_root(os.path.join(td, "dom"), exceptions=[by_domain])
    expect_pass(rootd, stored, "5: domain mode: an address on no list (@acmeco.example) PASSES",
                send(script, "barki@acmeco.example", "masik.nev@acmeco.example"))
    expect_pass(rootd, stored, "5: domain mode: upper-case 'Uj@ACMECO.EXAMPLE' PASSES", send(script, "Uj@ACMECO.EXAMPLE"))
    received.clear()
    run_gate(rootd, send(script, "barki@acmeco.example"))
    dl = received[0]["content"] if received else ""
    check("5: domain mode: the daily-log entry says 'csak belso cimzettnek'", "csak belso cimzettnek" in dl, dl[:200])
    expect_deny(rootd, stored, "5: domain mode: x@acmeco.example.evil.example -> DENIED by the limit, no trace",
                send(script, "x@acmeco.example.evil.example"))
    expect_deny(rootd, stored, "5: domain mode: x@mail.acmeco.example -> DENIED by the limit, no trace",
                send(script, "x@mail.acmeco.example"))
    expect_deny(rootd, stored, "5: domain mode: x@notacmeco.example -> DENIED by the limit, no trace",
                send(script, "x@notacmeco.example"))
    expect_deny(rootd, stored, "5: domain mode: external cc -> DENIED by the limit, no trace",
                send(script, "x@acmeco.example", "ugyfel@example.hu"))

    # --- 6. a malformed recipients_only voids the entry ---------------------------------------------------
    bad_limits = (
        ("empty addresses list", {"addresses": []}),
        ("addresses not a list", {"addresses": "anna@acmeco.example"}),
        ("two keys at once", {"addresses": ["anna@acmeco.example"], "domain": "acmeco.example"}),
        ("upper-case domain 'ACMECO.example'", {"domain": "ACMECO.example"}),
        ("a list element with a display name", {"addresses": ["Anna <anna@acmeco.example>"]}),
        ("not a dict (a list)", ["anna@acmeco.example"]),
        ("not a dict (a string)", "acmeco.example"),
        ("an empty dict", {}),
        ("an unknown key", {"cimek": ["anna@acmeco.example"]}),
        ("an upper-case list element", {"addresses": ["Anna@acmeco.example"]}),
        ("null", None),
    )
    for i, (name, lim) in enumerate(bad_limits):
        rootb, storeb = make_root(os.path.join(td, f"bad{i}"), exceptions=[entry(script, pins, recipients_only=lim)])
        code, out, err = run_gate(rootb, send(script, "anna@acmeco.example"))
        check(f"6: malformed recipients_only ({name}): entry void, internal letter DENIED, note names it",
              code == 2 and "1 hibas sender_exceptions bejegyzes" in err and not log_lines(storeb)
              and "NINCS jovahagyas" in err,
              f"exit={code} trace={len(log_lines(storeb))} err={err[:300]!r}")

    # --- 7. the old exception (no recipients_only) did not narrow -----------------------------------------
    rooto, storeo = make_root(os.path.join(td, "old"), exceptions=[entry(script, pins)])
    code, out, err, ln = expect_pass(rooto, storeo, "7: entry without recipients_only: an external address PASSES",
                                     send(script, "ugyfel@example.hu", "masolat@example.hu"),
                                     ["cimzett=ugyfel@example.hu", "cc=masolat@example.hu"])
    dl = received[0]["content"] if received else ""
    check("7: the old exception's daily-log entry does NOT say 'csak belso'",
          "kuldo-kivetel: mbox@example.com" in dl and "csak belso" not in dl, dl[:200])
    expect_pass(rooto, storeo, "7: entry without recipients_only: a look-alike domain passes too (unlimited)",
                send(script, "x@acmeco.example.evil.example"))

    # --- 8. attachments -----------------------------------------------------------------------------------
    _, _, _, ln = expect_pass(root, store, "8: internal letter with --attach: PASSES, the trace names the file",
                              send(script, "anna@acmeco.example", extra=f" --attach {shlex.quote(att_plain)}"),
                              ["melleklet=ajanlat.pdf"])
    dl = received[0]["content"] if received else ""
    check("8: the daily-log entry carries 'Melleklet: ajanlat.pdf'", "Melleklet: ajanlat.pdf" in dl, dl[:300])
    _, _, _, ln = expect_pass(root, store, "8: a '|' in the attachment name: PASSES, written as '_'",
                              send(script, "anna@acmeco.example", extra=f" --attach {shlex.quote(att_pipe)}"),
                              ["melleklet=a_horgony=x.pdf"])
    check("8: the trace line has exactly one '| horgony=' field, and it is a 64-hex anchor",
          ln.count("| horgony=") == 1 and re.search(r"\| horgony=[0-9a-f]{64} \|", ln) is not None
          and "a|horgony" not in ln, ln[:400])
    dl = received[0]["content"] if received else ""
    check("8: the daily-log entry names the '|' file safely", "Melleklet: a_horgony=x.pdf" in dl, dl[:300])
    _, _, _, ln = expect_pass(root, store, "8: two attachments: both named in the trace",
                              send(script, "anna@acmeco.example",
                                   extra=f" --attach {shlex.quote(att_plain)} --attach {shlex.quote(att_pipe)}"))
    # the extractor sorts by the RAW name: 'ajanlat.pdf' < 'a|horgony=x.pdf' ('j' < '|')
    check("8: two attachments: 'melleklet=ajanlat.pdf, a_horgony=x.pdf' and one '| horgony='",
          "melleklet=ajanlat.pdf, a_horgony=x.pdf |" in ln and ln.count("| horgony=") == 1, ln[:400])

    # --- 9. level 1 ---------------------------------------------------------------------------------------
    root1, store1 = make_root(os.path.join(td, "l1"), level=1, exceptions=[limited])
    code, _, err = run_gate(root1, send(script, "anna@acmeco.example"))
    check("9: level 1: the limited exception is DENIED too", code == 2 and "szint 1" in err and not log_lines(store1),
          f"exit={code} err={err[:200]!r}")
    root1d, store1d = make_root(os.path.join(td, "l1d"), level=1, exceptions=[by_domain])
    code, _, err = run_gate(root1d, send(script, "anna@acmeco.example"))
    check("9: level 1: the domain-limited exception is DENIED too",
          code == 2 and "szint 1" in err and not log_lines(store1d), f"exit={code} err={err[:200]!r}")

srv.shutdown()
print(f"\n{len(passed)} passed, {len(failed)} failed")
if failed:
    print(f"FAILED: {failed}")
    sys.exit(1)
print("All internal-recipient (BELSOCIMZETT1207) tests passed.")
