#!/usr/bin/env python3
"""DEVPACK1209: the "content_screen" of an owner-pinned sender exception (email-approval-gate.py).

A screened entry lets a letter go without a per-letter approval only when it is a clean package: exactly one
listed to-address (no cc, no bcc), absolute non-symlinked UTF-8 attachments of allowed types (at least one of a
required type) under max_bytes, the screened bytes are the anchored bytes, and the subject/body, every attachment
and every attachment name pass the fixed shapes plus the owner's deny_terms / deny_regex. One miss and the letter
takes the per-letter approval path.

Proven (each a separate check):
  1. a clean package (.patch + .txt, one recipient) PASSES: one trace line, one daily-log post, the label in both;
  2. two recipients, a cc, a bcc, an unlisted recipient: DENIED, no trace;
  3. attachment rules: only .txt, a .pdf beside the .patch, a relative path, a symlinked file, too big, not UTF-8:
     DENIED, the deny names the rule;
  4. every fixed shape, one case each, inside an attachment: DENIED, the deny names the rule, and the matched
     value itself is NOT in the gate's output;
  5. deny_terms in the subject/body, in an attachment, in an attachment name, in other letter case: DENIED;
     the term inside a longer word: PASSES; deny_regex: DENIED;
  6. version numbers (three parts), 127.0.0.1 and 0.0.0.0: PASS; allow_email_domains widens the example domains;
  7. a malformed content_screen voids the entry: the letter is DENIED and the note names the void entry;
  8. two entries for one sender (a domain-limited internal one and a screened one): each letter is covered by the
     entry that fits, and a letter neither fits is DENIED with both reasons named;
  9. content_screen_ok called directly: the anchored-bytes (sha256) rule, and a comma list counts as two.

The test source itself must pass the same screen (it travels in such a package): every forbidden value below is
assembled at run time, the deny term is a neutral made-up word, and every address uses an example domain.

Harness: a temp install root with a symlinked scripts dir, its own autonomy-config and approvals DB, a fake pinned
sender started by a fake pinned interpreter (SENDERINTERP1217: `<interpreter> -E -s <script> ...`, the interpreter
a plain 0755 file the gate checks and never runs), a local HTTP server as the daily log (WEB_PORT points at it), the gate run as a subprocess.

Run: python3 -I -B <thisfile>   Exit 0 = all pass.
"""
import hashlib
import importlib.util
import json
import os
import shlex
import sqlite3
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.dont_write_bytecode = True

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

LABEL = "fejlesztoi csomag"
TERM = "zorglub"                                   # a neutral, made-up deny term
DEV = "dev" + "@" + "example.com"
DEV2 = "dev2" + "@" + "example.com"
OTHER_EXAMPLE = "other" + "@" + "example.net"      # an example domain, but not on the address list
MISS_TEXT = f"{LABEL} kivetele nem fedi"
LIMIT_TEXT = "csak belso cimzettre szol"

PATCH = ("From: Dev Example <" + DEV + ">\n"
         "Subject: [PATCH] widget: count from one\n\n"
         "--- a/widget.py\n+++ b/widget.py\n@@ -1,2 +1,2 @@\n-start = 0\n+start = 1\n")
NOTES = "Rovid leiras: a widget mostantol egytol szamol.\n"


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    (passed if ok else failed).append(name)


def screen(**over):
    s = {"attach_ext": [".patch", ".diff", ".txt"], "require_ext": [".patch", ".diff"], "max_bytes": 4096,
         "single_recipient": True, "deny_terms": [TERM], "deny_regex": [r"PROJ-[0-9]{4}"]}
    s.update(over)
    return s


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
    with open(os.path.join(store, ".dashboard-" + "token"), "w") as fh:
        fh.write("dummy")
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


def entry(script, pins, frm="mbox" + "@" + "example.com", **extra):
    e = {"script": script, "from": frm, "interpreter": INTERP, "sha256": dict(pins), "decided": "owner, chat 1, test"}
    e.update(extra)
    return e


def screened(script, pins, scr=None, addresses=None, label=LABEL, **extra):
    e = entry(script, pins, recipients_only={"addresses": list(addresses or [DEV, DEV2])},
              content_screen=scr if scr is not None else screen(), **extra)
    if label is not None:
        e["label"] = label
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


def run_gate(root, command, cwd=None):
    env = dict(os.environ, MAIN_AGENT_ID="main-teszt", WEB_PORT=str(srv.server_address[1]),
               MAIN_AGENT_RECIPIENT_LEDGER="0")
    payload = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": cwd or root}
    p = subprocess.run(gate_argv(root),
                       input=json.dumps(payload).encode(), capture_output=True, env=env, timeout=60,
                       cwd=cwd)
    return p.returncode, p.stdout.decode(), p.stderr.decode()


def log_lines(store):
    p = os.path.join(store, "email-sender-exception-sends.log")
    return open(p, encoding="utf-8").read().splitlines() if os.path.exists(p) else []


def send(script, to, cc=None, attach=(), subject="Javitasok", body="Szia, csatolom a javitasokat.", extra=""):
    parts = [f"{INTERP} -E -s {script}"]
    for t in (to if isinstance(to, list) else [to]):
        parts.append(f"--to {shlex.quote(t)}")
    for c in (cc if isinstance(cc, list) else ([cc] if cc else [])):
        parts.append(f"--cc {shlex.quote(c)}")
    parts.append(f"--subject {shlex.quote(subject)} --body {shlex.quote(body)}")
    for a in attach:
        parts.append(f"--attach {shlex.quote(a)}")
    return " ".join(parts) + extra


def expect_pass(root, store, name, command, want_trace=(), want_daily=()):
    before = len(log_lines(store))
    received.clear()
    code, out, err = run_gate(root, command)
    new = log_lines(store)[before:]
    ln = new[0] if new else ""
    dl = received[0]["content"] if received else ""
    ok = code == 0 and len(new) == 1 and len(received) == 1
    ok = ok and all(p in ln for p in want_trace) and all(p in dl for p in want_daily)
    check(name, ok, f"exit={code} new_trace={len(new)} dailylog={len(received)} line={ln[:300]!r} "
                    f"daily={dl[:200]!r} err={err[:400]!r}")
    return code, out, err, ln, dl


def expect_deny(root, store, name, command, need=(), cwd=None, absent=()):
    """DENY (exit 2), no new trace line, the per-letter path (no approval exists here); every `need` string in
    the gate's output, no `absent` string in it."""
    before = len(log_lines(store))
    code, out, err = run_gate(root, command, cwd=cwd)
    after = len(log_lines(store))
    both = out + err
    ok = code == 2 and after == before and "NINCS jovahagyas" in err
    ok = ok and all(n in both for n in need) and not any(a in both for a in absent)
    leaked = [a for a in absent if a in both]
    check(name, ok, f"exit={code} trace {before}->{after} leaked={leaked!r} out={out[:200]!r} err={err[:500]!r}")
    return code, out, err


def write(path, data):
    with open(path, "wb") as fh:
        fh.write(data if isinstance(data, bytes) else data.encode("utf-8"))
    return path


def load_gate_module():
    spec = importlib.util.spec_from_file_location("gate_devpack_unit", GATE)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


with tempfile.TemporaryDirectory() as td_raw:
    td = os.path.realpath(td_raw)          # the gate wants each attachment to be its own realpath
    INTERP = make_interp(td)
    script, pins = make_sender(td)
    att = os.path.join(td, "att")
    os.makedirs(att)
    patch = write(os.path.join(att, "fix.patch"), PATCH)
    notes = write(os.path.join(att, "notes.txt"), NOTES)
    seq = [0]

    def att_file(name, data):
        """A fresh folder per case, so one name can be reused and every case is independent."""
        seq[0] += 1
        d = os.path.join(att, f"c{seq[0]}")
        os.makedirs(d)
        return write(os.path.join(d, name), data)

    root, store = make_root(os.path.join(td, "main"), exceptions=[screened(script, pins)])

    # --- 1. the clean package ---------------------------------------------------------------------------
    code0, _, err0 = run_gate(make_root(os.path.join(td, "plain"))[0], send(script, DEV, attach=[patch, notes]))
    check("baseline: without an exception the same package is DENIED on the per-letter path",
          code0 == 2 and "NINCS jovahagyas" in err0, f"exit={code0} {err0[:200]!r}")
    code, out, err, ln, dl = expect_pass(
        root, store, "1: clean package (.patch + .txt, one listed recipient): PASSES, 1 trace, 1 daily-log post",
        send(script, DEV, attach=[patch, notes]),
        want_trace=[f"kuldo-kivetel ({LABEL}), jovahagyas nelkuli kuldes", f"kuldo={script}",
                    f"cimzett={DEV}", "cc=-", "melleklet=fix.patch, notes.txt", "| horgony="],
        want_daily=[f"kuldo-kivetel {LABEL}: mbox", "Melleklet: fix.patch, notes.txt"])
    check("1: the daily-log entry does NOT say 'csak belso' for a screened entry", "csak belso" not in dl, dl[:300])
    check("1: the pass names the owner's exception", "kuldo-kivetele" in out, out[:200])
    expect_pass(root, store, "1: a .diff alone (also a required type) PASSES", send(script, DEV2, attach=[
        att_file("change.diff", PATCH)]), want_trace=["melleklet=change.diff"])

    # --- 2. recipients ----------------------------------------------------------------------------------
    expect_deny(root, store, "2: two recipients (two --to, both listed): DENIED", send(script, [DEV, DEV2],
                attach=[patch]), need=[MISS_TEXT, "nem egyetlen cimzett"])
    expect_deny(root, store, "2: two recipients in one comma list (both listed): DENIED",
                send(script, f"{DEV},{DEV2}", attach=[patch]), need=[MISS_TEXT, "nem egyetlen cimzett"])
    expect_deny(root, store, "2: a cc (listed): DENIED", send(script, DEV, cc=DEV2, attach=[patch]),
                need=[MISS_TEXT, "nem egyetlen cimzett"])
    code, out, err = expect_deny(root, store, "2: a bcc: DENIED (bcc is not an exempt-shape flag)",
                                 send(script, DEV, attach=[patch], extra=f" --bcc {DEV2}"))
    expect_deny(root, store, "2: a recipient not on the address list: DENIED",
                send(script, OTHER_EXAMPLE, attach=[patch]), need=[MISS_TEXT, "nem belso cim"])

    # --- 3. attachment rules ----------------------------------------------------------------------------
    expect_deny(root, store, "3: only a .txt (no required type): DENIED",
                send(script, DEV, attach=[notes]), need=[MISS_TEXT, "nincs kotelezo tipusu melleklet"])
    expect_deny(root, store, "3: no attachment at all: DENIED", send(script, DEV), need=[MISS_TEXT])
    pdf = att_file("doc.pdf", "Ez egy tiszta szoveg, de pdf a neve.\n")
    expect_deny(root, store, "3: a clean UTF-8 .pdf beside the .patch: DENIED (type not allowed)",
                send(script, DEV, attach=[patch, pdf]), need=[MISS_TEXT, "nem engedett melleklet-tipus: doc.pdf"])
    upper = att_file("FIX.PATCH", PATCH)
    expect_pass(root, store, "3: an upper-case extension .PATCH counts as .patch: PASSES",
                send(script, DEV, attach=[upper]))
    rel_dir = os.path.dirname(att_file("rel.patch", PATCH))
    expect_deny(root, store, "3: a relative path (the file exists in the cwd): DENIED",
                send(script, DEV, attach=["rel.patch"]), need=[MISS_TEXT, "nem abszolut, valodi fajl"], cwd=rel_dir)
    target = att_file("real.patch", PATCH)
    link = os.path.join(os.path.dirname(target), "link.patch")
    os.symlink(target, link)
    expect_deny(root, store, "3: a symlinked attachment: DENIED", send(script, DEV, attach=[link]),
                need=[MISS_TEXT, "nem abszolut, valodi fajl"])
    linkdir = os.path.join(td, "linkdir")
    os.symlink(os.path.dirname(target), linkdir)
    expect_deny(root, store, "3: an attachment under a symlinked folder: DENIED",
                send(script, DEV, attach=[os.path.join(linkdir, "real.patch")]),
                need=[MISS_TEXT, "nem abszolut, valodi fajl"])
    big = att_file("big.patch", PATCH + "+" + "x" * 4096 + "\n")
    expect_deny(root, store, "3: an attachment over max_bytes: DENIED", send(script, DEV, attach=[big]),
                need=[MISS_TEXT, "tul nagy melleklet: big.patch"])
    exact = att_file("exact.patch", (PATCH + "+" + "y" * 4096)[:4096])
    expect_pass(root, store, "3: an attachment of exactly max_bytes: PASSES", send(script, DEV, attach=[exact]))
    latin = att_file("latin.patch", PATCH.encode("utf-8") + bytes([0xE9, 0xFF, 0x0A]))
    expect_deny(root, store, "3: a non-UTF-8 attachment: DENIED", send(script, DEV, attach=[latin]),
                need=[MISS_TEXT, "nem UTF-8 szoveg: latin.patch"])
    expect_deny(root, store, "3: --html in the letter: DENIED", send(script, DEV, attach=[patch],
                extra=" --html " + shlex.quote(notes)))

    # --- 4. every fixed shape, one case each, in an attachment; the value never in the output -------------
    ip_a = ".".join(["10", "0", "0", "5"])
    ip_b = ".".join(["192", "168", "1", "20"])
    ip_c = ".".join(["127", "0", "0", "2"])
    alnum = "aB3dE5gH7jK9mN1pQ3sT5vW7"
    shapes = (
        ("titkos kulcs blokk", "RSA key block", "-----BEGIN " + "RSA PRIVATE KEY-----"),
        ("titkos kulcs blokk", "plain key block", "-----BEGIN " + "PRIVATE KEY-----"),
        ("token-minta", "ghp_ token", "gh" + "p_" + alnum),
        ("token-minta", "github_pat_ token", "github" + "_pat_" + alnum),
        ("token-minta", "sk- token", "s" + "k-" + alnum),
        ("token-minta", "xoxb- token", "xo" + "xb-" + "1234567890ab"),
        ("token-minta", "AKIA key id", "AK" + "IA" + "ABCDEFGHIJKLMNOP"),
        ("token-minta", "AIza key", "AI" + "za" + ("A1b2C3d4E5" * 4)[:35]),
        ("token-minta", "bot token", "12345" + "6789:" + ("A1b2C3d4E5" * 4)[:35]),
        ("jelszo/kulcs ertekadas", "password assignment", "pass" + "word = \"" + "Abcdefgh1234" + "\""),
        ("jelszo/kulcs ertekadas", "jelszo assignment", "jel" + "szo: '" + "Qwertzuiop12" + "'"),
        ("telefonszam", "mobile number", "+36 30 " + "123 4567"),
        ("telefonszam", "landline 06-1", "06-1-" + "234-5678"),
        ("telefonszam", "international number", "+49" + "15112345678"),
        ("adoszam/cegjegyzekszam/szamlaszam", "tax number", "12345678" + "-1-12"),
        ("adoszam/cegjegyzekszam/szamlaszam", "company register number", "01-09" + "-123456"),
        ("adoszam/cegjegyzekszam/szamlaszam", "bank account (2 parts)", "11111111" + "-22222222"),
        ("adoszam/cegjegyzekszam/szamlaszam", "bank account (3 parts)", "11111111-2222" + "2222-33333333"),
        ("belso utvonal", "home path", "/" + "home" + "/someone/x.txt"),
        ("belso utvonal", "srv path", "/" + "srv" + "/share/x"),
        ("belso utvonal", "mnt path", "/" + "mnt" + "/disk/x"),
        ("IP-cim", "private IPv4 10.x", ip_a),
        ("IP-cim", "private IPv4 192.168.x", ip_b),
        ("IP-cim", "loopback other than the excepted one", ip_c),
        ("e-mail-cim nem pelda-domainnel", "address on a non-example domain (notexample.com)", "someone" + "@" + "notexample.com"),
        ("e-mail-cim nem pelda-domainnel", "address on a sub-domain of an example domain",
         "someone" + "@" + "mail.example.com"),
    )
    for rule, name, value in shapes:
        f = att_file("case.patch", PATCH + "+note = " + value + "\n")
        expect_deny(root, store, f"4: {name} in an attachment: DENIED by '{rule}', the value not in the output",
                    send(script, DEV, attach=[f]), need=[MISS_TEXT, f"melleklet case.patch: {rule}"], absent=[value])
    # the second attachment is screened too (not just the first)
    dirty2 = att_file("zz.txt", "Ide kerult egy szam: " + "+36 30 " + "765 4321" + "\n")
    expect_deny(root, store, "4: a forbidden shape only in the SECOND attachment: DENIED",
                send(script, DEV, attach=[patch, dirty2]), need=[MISS_TEXT, "melleklet zz.txt: telefonszam"])
    expect_deny(root, store, "4: a forbidden shape in the subject: DENIED",
                send(script, DEV, attach=[patch], subject="Csomag " + ip_a), need=[MISS_TEXT, "targy/szoveg: IP-cim"])

    # --- 5. deny_terms and deny_regex -------------------------------------------------------------------
    expect_deny(root, store, "5: the deny term in the body: DENIED",
                send(script, DEV, attach=[patch], body=f"A {TERM} projekthez."),
                need=[MISS_TEXT, "targy/szoveg: tiltott szo (deny_terms #1)"])
    expect_deny(root, store, "5: the deny term in the subject: DENIED",
                send(script, DEV, attach=[patch], subject=f"{TERM} csomag"),
                need=[MISS_TEXT, "targy/szoveg: tiltott szo (deny_terms #1)"])
    f = att_file("term.patch", PATCH + f"+# for {TERM} only\n")
    expect_deny(root, store, "5: the deny term in an attachment: DENIED, the term not in the output",
                send(script, DEV, attach=[f]), need=[MISS_TEXT, "melleklet term.patch: tiltott szo (deny_terms #1)"],
                absent=[TERM])
    f = att_file("case2.patch", PATCH + f"+# for {TERM.capitalize()[:3] + TERM[3:].upper()} only\n")
    expect_deny(root, store, "5: the deny term in other letter case: DENIED", send(script, DEV, attach=[f]),
                need=[MISS_TEXT, "tiltott szo (deny_terms #1)"])
    f = att_file(f"{TERM}-notes.txt", NOTES)
    expect_deny(root, store, "5: the deny term in an attachment NAME (clean content): DENIED",
                send(script, DEV, attach=[patch, f]), need=[MISS_TEXT, "melleklet neve", "tiltott szo (deny_terms #1)"])
    f = att_file("word.patch", PATCH + f"+# {TERM}x and x{TERM} and {TERM}_y are other words\n")
    expect_pass(root, store, "5: the deny term inside a longer word ('<term>x', 'x<term>', '<term>_y'): PASSES",
                send(script, DEV, attach=[f]))
    f = att_file("rx.patch", PATCH + "+# see PROJ-" + "1234\n")
    expect_deny(root, store, "5: a deny_regex match in an attachment: DENIED, the match not in the output",
                send(script, DEV, attach=[f]), need=[MISS_TEXT, "tiltott minta (deny_regex #1)"],
                absent=["PROJ-" + "1234"])
    f = att_file("rx2.patch", PATCH + "+# see PROJ-" + "12 (too short for the rule)\n")
    expect_pass(root, store, "5: a near miss of the deny_regex: PASSES", send(script, DEV, attach=[f]))

    # --- 6. allowed look-alikes -------------------------------------------------------------------------
    loop_ok = ".".join(["127", "0", "0", "1"])
    any_ok = ".".join(["0", "0", "0", "0"])
    f = att_file("ver.patch", PATCH + "+# needs 1.55.0 or 2.1.337, binds " + loop_ok + " and " + any_ok + "\n")
    expect_pass(root, store, "6: version numbers 1.55.0 / 2.1.337 and the two excepted addresses: PASS",
                send(script, DEV, attach=[f]))
    f = att_file("ex.patch", PATCH + "+# contact: " + "a" + "@" + "example.org, b" + "@" + "pelda.hu, c" + "@"
                 + "EXAMPLE.NET, d" + "@" + "example.hu\n")
    expect_pass(root, store, "6: addresses on the example domains (any case): PASS", send(script, DEV, attach=[f]))
    f = att_file("tld.patch", PATCH + "+# hosts: " + "x" + "@" + "evil.example, y" + "@" + "host.test, z" + "@"
                 + "a.invalid, w" + "@" + "box.localhost, v" + "@" + "Deep.Sub.TEST\n")
    expect_pass(root, store, "6: RFC 2606 reserved TLDs (.example .test .invalid .localhost, any case): PASS",
                send(script, DEV, attach=[f]))
    for name, value in (("'notexample.com' (example only inside the name)", "x" + "@" + "notexample.com"),
                        ("'example.com.evil.com' (example as a prefix)", "x" + "@" + "example.com.evil.com"),
                        ("'host.attest' (.test without its dot)", "x" + "@" + "host.attest"),
                        ("'test.com' (test as the first label)", "x" + "@" + "test.com")):
        f = att_file("tld2.patch", PATCH + "+# contact " + value + "\n")
        expect_deny(root, store, f"6: {name}: DENIED, the address not in the output", send(script, DEV, attach=[f]),
                    need=[MISS_TEXT, "e-mail-cim nem pelda-domainnel"], absent=[value])
    partner = "x" + "@" + "qqpartner.com"
    pf = att_file("partner.patch", PATCH + "+# reviewed by " + partner + "\n")
    expect_deny(root, store, "6: control: a qqpartner.com address without allow_email_domains: DENIED",
                send(script, DEV, attach=[pf]), need=[MISS_TEXT, "e-mail-cim nem pelda-domainnel"])
    roota, storea = make_root(os.path.join(td, "allow"), exceptions=[
        screened(script, pins, scr=screen(allow_email_domains=["qqpartner.com"]))])
    expect_pass(roota, storea, "6: allow_email_domains ['qqpartner.com'] lets the same package PASS",
                send(script, DEV, attach=[pf]))

    # --- 7. a malformed content_screen voids the entry ----------------------------------------------------
    def without(key):
        s = screen()
        del s[key]
        return s

    bad = (
        ("missing require_ext", dict(scr=without("require_ext"))),
        ("require_ext not part of attach_ext", dict(scr=screen(require_ext=[".zip"]))),
        ("single_recipient false", dict(scr=screen(single_recipient=False))),
        ("single_recipient missing", dict(scr=without("single_recipient"))),
        ("single_recipient the string 'true'", dict(scr=screen(single_recipient="true"))),
        ("an unknown key", dict(scr=screen(extra_rule=True))),
        ("a broken deny_regex", dict(scr=screen(deny_regex=["(unclosed"]))),
        ("a deny term shorter than 3", dict(scr=screen(deny_terms=["ab"]))),
        ("max_bytes zero", dict(scr=screen(max_bytes=0))),
        ("max_bytes true (a bool)", dict(scr=screen(max_bytes=True))),
        ("an extension without the dot", dict(scr=screen(attach_ext=["patch"], require_ext=["patch"]))),
        ("allow_email_domains upper case", dict(scr=screen(allow_email_domains=["Qqpartner.com"]))),
        ("the screen is a list", dict(scr=[".patch"])),
        ("missing label", dict(label=None)),
        ("label with upper case", dict(label="Fejlesztoi csomag")),
        ("label too short", dict(label="ab")),
    )
    for i, (name, kw) in enumerate(bad):
        rootb, storeb = make_root(os.path.join(td, f"bad{i}"), exceptions=[screened(script, pins, **kw)])
        code, out, err = run_gate(rootb, send(script, DEV, attach=[patch]))
        check(f"7: malformed screen ({name}): entry void, the clean package DENIED, the note names it",
              code == 2 and "1 hibas sender_exceptions bejegyzes" in err and "NINCS jovahagyas" in err
              and not log_lines(storeb), f"exit={code} trace={len(log_lines(storeb))} err={err[:300]!r}")
    dom_screen = entry(script, pins, recipients_only={"domain": "example.com"}, content_screen=screen(), label=LABEL)
    rootb, storeb = make_root(os.path.join(td, "baddom"), exceptions=[dom_screen])
    code, out, err = run_gate(rootb, send(script, DEV, attach=[patch]))
    check("7: content_screen beside a 'domain' recipients_only: entry void, DENIED, the note names it",
          code == 2 and "1 hibas sender_exceptions bejegyzes" in err and not log_lines(storeb),
          f"exit={code} err={err[:300]!r}")
    no_limit = entry(script, pins, content_screen=screen(), label=LABEL)
    rootb, storeb = make_root(os.path.join(td, "badnolimit"), exceptions=[no_limit])
    code, out, err = run_gate(rootb, send(script, DEV, attach=[patch]))
    check("7: content_screen without any recipients_only: entry void, DENIED, the note names it",
          code == 2 and "1 hibas sender_exceptions bejegyzes" in err and not log_lines(storeb),
          f"exit={code} err={err[:300]!r}")
    rootb, storeb = make_root(os.path.join(td, "goodctl"), exceptions=[screened(script, pins)])
    code, out, err = run_gate(rootb, send(script, DEV, attach=[patch]))
    check("7: control: the well-formed entry on a fresh root passes the same package, no void note",
          code == 0 and "hibas sender_exceptions" not in err and len(log_lines(storeb)) == 1,
          f"exit={code} err={err[:300]!r}")

    # --- 8. two entries for one sender ------------------------------------------------------------------
    internal = entry(script, pins, recipients_only={"domain": "example.org"})
    team = "team" + "@" + "example.org"
    for order, excs in (("internal first", [internal, screened(script, pins)]),
                        ("screened first", [screened(script, pins), internal])):
        root2, store2 = make_root(os.path.join(td, "two-" + order.split()[0]), exceptions=excs)
        expect_pass(root2, store2, f"8 ({order}): an internal letter goes by the internal entry ('csak belso')",
                    send(script, team, body="Holnap 8-kor."),
                    want_trace=["kuldo-kivetel (csak belso cimzett)", f"cimzett={team}"],
                    want_daily=["kuldo-kivetel csak belso cimzettnek"])
        _, _, _, ln2, dl2 = expect_pass(
            root2, store2, f"8 ({order}): the package goes by the screened entry (label)",
            send(script, DEV, attach=[patch, notes]),
            want_trace=[f"kuldo-kivetel ({LABEL})", f"cimzett={DEV}"], want_daily=[f"kuldo-kivetel {LABEL}:"])
        check(f"8 ({order}): the package's trace and daily log do not say 'csak belso'",
              "csak belso" not in ln2 and "csak belso" not in dl2, ln2[:200])
        expect_deny(root2, store2, f"8 ({order}): a letter neither entry covers: DENIED, both reasons named",
                    send(script, OTHER_EXAMPLE, attach=[patch]), need=[MISS_TEXT, LIMIT_TEXT])
        expect_deny(root2, store2, f"8 ({order}): an internal recipient plus the dev as cc: DENIED by both",
                    send(script, team, cc=DEV, attach=[patch]), need=[MISS_TEXT, LIMIT_TEXT])

    # --- 9. content_screen_ok called directly -------------------------------------------------------------
    gate = load_gate_module()
    pb = PATCH.encode("utf-8")
    env1 = {"to": [DEV], "cc": [], "text": "Javitasok\nSzia.",
            "attachments": [{"name": "fix.patch", "sha256": hashlib.sha256(pb).hexdigest(), "size": len(pb)}]}
    ok, why = gate.content_screen_ok(screen(), env1, [("fix.patch", pb)])
    check("9: direct: the anchored bytes pass", ok and why == "", why)
    ok, why = gate.content_screen_ok(screen(), env1, [("fix.patch", pb + b"+extra\n")])
    check("9: direct: other bytes than the anchored ones: refused (sha256 rule)",
          not ok and "nem a level mellekletei" in why, why)
    ok, why = gate.content_screen_ok(screen(), env1, [("fix.patch", pb), ("notes.txt", NOTES.encode())])
    check("9: direct: an extra screened file the envelope does not carry: refused", not ok, why)
    ok, why = gate.content_screen_ok(screen(), dict(env1, to=[f"{DEV},{DEV2}"]), [("fix.patch", pb)])
    check("9: direct: a comma list in one to value counts as two recipients", not ok and "egyetlen" in why, why)
    ok, why = gate.content_screen_ok(screen(), dict(env1, bcc=[DEV2]), [("fix.patch", pb)])
    check("9: direct: a bcc refuses", not ok and "egyetlen" in why, why)
    ok, why = gate.screen_text(screen(), "x", "token: '" + "s" + "k-" + alnum + "'")
    check("9: direct: the reason names rule and place, never the value", not ok and alnum not in why, why)
    check("9: direct: _valid_content_screen accepts the test's screen", gate._valid_content_screen(screen()))

srv.shutdown()
print(f"\n{len(passed)} passed, {len(failed)} failed")
if failed:
    print(f"FAILED: {failed}")
    sys.exit(1)
print("All dev-package screen (DEVPACK1209) tests passed.")
