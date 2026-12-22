#!/usr/bin/env python3
"""SENDERTRUST1211: a review's findings on the owner-pinned sender exception of email-approval-gate.py
(SENDEREXEMPT1118 / BELSOCIMZETT1207 / DEVPACK1209). Every finding is a line that the gate let through WITHOUT an
approval before the fix; each must now take the per-letter approval path (DENIED here, no trace, no owner entry).

Proven:
  L1  one reader: a flag split by quotes (`--t''o`, `--c''c`, `--att''ach`, `--attach""`, `-'-attach'`) is a flag
      to the shell and to the sender; the exception's envelope is now built from the scanner's own words, a flag
      word must be bare, a value one piece, and the regex reader must agree. The plainly written letter still
      passes, with the very anchor the per-letter path asks an approval for;
  L2  the sender's folder: with the production constant (root only) a folder the gate's own user owns grants
      nothing, whatever the pins say -- with or without an unpinned argparse.py or a forged __pycache__ in it; and
      (the test's uid named trusted through the wrapper) a folder, a file, a __pycache__ or an ancestor that group
      or others can write, a symlink and a fifo in the folder each void the exception;
  L3  KELVIN SIGN (U+212A) in an address is not the listed ASCII address;
  L5  the trace log must be a plain file with one name: a symlink, a fifo, a hard link in its place refuse the
      send, and the owner gets no "let through" entry for it;
  clash  a command the named-script exception recognised never takes the approval-free path.
  L6  SENDERINTERP1217, the interpreter: an entry pins an absolute interpreter, and the only exempted shape is
      `<that interpreter> -E -s <script> ...`. The bare `python3` word (with or without -E -s), any other option
      order or set, a quoted option, an env prefix, and another (even trusted) interpreter take the per-letter
      path; an interpreter that group or others can write, a symlink (the file or a folder above it), no execute
      bit, a group-writable parent, a missing file, a directory in its place, and (production constant) a file the
      gate's own user owns void the entry ("az interpreter nem megbizhato"); an entry without an absolute
      python3[.N] interpreter is void.
The commands carry the pinned interpreter: a plain 0755 file in the test's temp root (the gate checks it and never
runs it), trusted through WRAPPER like the sender folder. The production-constant cases of L2 measure the FOLDER,
so they pin a real root-owned python3 binary of this host (found and checked by the test itself); without one they
are reported as SKIP, not as a pass.
Not a DENY, on purpose: an unpinned file that a TRUSTED owner put into the folder (not writable by anyone else).
The folder rule is about who can write there; what the owner agreed to is the pins' business.

Run: python3 <thisfile>   Exit 0 = all pass.   GATE_UNDER_TEST=<file> runs another copy of the gate.
"""
import hashlib
import importlib.util
import json
import marshal
import os
import re
import shutil
import sqlite3
import stat
import struct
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
skipped = []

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
# SENDERINTERP1217: the same wrapper with the gate process reporting darwin (the macOS stub rule, off a Mac).
DARWIN_WRAPPER = WRAPPER.replace("gate.main()\n", "sys.platform = 'darwin'\ngate.main()\n")
# The clash: the same wrapper, and the named-script exception "recognises" the command (in the real code no single
# line fits both shapes today; the guard must hold the day one does).
CLASH_WRAPPER = WRAPPER.replace(
    "gate.main()\n",
    "env = json.loads(os.environ['CLASH_ENV'])\n"
    "gate.read_agent_send_exceptions = lambda: {'agents': {'clash-teszt': {}}}\n"
    "gate.agent_script_exception = lambda cmd, name, config, **kw: {'mode': 'send', 'to': env['to'][0], 'cc': ''}\n"
    "gate.script_exception_envelope = lambda ex: dict(env)\n"
    "gate.main()\n").replace("import importlib.util, os, sys\n", "import importlib.util, json, os, sys\n")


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


def gate_argv(root, wrapper=WRAPPER):
    gate = os.path.join(root, "scripts", "hooks", "email-approval-gate.py")
    if wrapper is None:   # production: the gate as the hook runs it, no test switch at all
        return [sys.executable, "-B", gate]
    return [sys.executable, "-B", "-c", wrapper, gate]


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
    (passed if ok else failed).append(name)


def skip(name, why):
    """A case this host cannot measure: said out loud and counted, never a PASS."""
    print(f"  [SKIP] {name} -- {why}")
    skipped.append(name)


INSIDE = "a" + "@" + "example.hu"
OUTSIDE = "other" + "@" + "example.net"
LISTED = "mark" + "@" + "example.com"
KELVIN = "marK" + "@" + "example.com"     # U+212A KELVIN SIGN: .lower() gives an ASCII k
FROM = "mbox" + "@" + "example.com"
TERM = "zorglub"                                # a neutral, made-up deny term
LOG_NAME = "email-sender-exception-sends.log"


def make_root(td, exceptions=None, level=2):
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
        fh.write("test-" + "token")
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


def make_interp(td, sub="bin", name="python3"):
    """SENDERINTERP1217: <td>/<sub>/<name>, a regular 0755 file of the test's uid (trusted through WRAPPER) in a
    0755 folder. The gate checks it and never runs it, so its content does not matter."""
    folder = os.path.join(os.path.realpath(td), sub)
    os.makedirs(folder, exist_ok=True)
    os.chmod(folder, 0o755)
    path = os.path.join(folder, name)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("#!/bin/sh\nexit 99\n")
    os.chmod(path, 0o755)
    return path


def root_owned_python():
    """SENDERINTERP1217: a real python3 binary of this host that only root can change -- its own realpath, a
    regular executable file of uid 0 that group and others cannot write, every folder above it a root directory
    nobody else can write -- for the production-constant cases that must get PAST the interpreter check; else None.
    Checked here on its own, not with the gate's interpreter_trusted (a broken gate must not pick the test's input)."""
    cands = []
    for c in (shutil.which("python3"), sys.executable, f"/usr/bin/python3.{sys.version_info.minor}"):
        if c and os.path.realpath(c) not in cands:
            cands.append(os.path.realpath(c))
    for c in cands:
        if not re.fullmatch(r"python3(\.[0-9]{1,2})?", os.path.basename(c)):
            continue
        try:
            st = os.lstat(c)
            if not (stat.S_ISREG(st.st_mode) and st.st_uid == 0 and st.st_mode & 0o111 and not st.st_mode & 0o022):
                continue
            d, ok = os.path.dirname(c), True
            while ok:
                dst = os.lstat(d)
                ok = stat.S_ISDIR(dst.st_mode) and dst.st_uid == 0 and not dst.st_mode & 0o022
                if os.path.dirname(d) == d:
                    break
                d = os.path.dirname(d)
            if ok:
                return c
        except OSError:
            continue
    return None


INTERP = None   # set to make_interp(td) once the temp root exists


def entry(script, pins, **extra):
    e = {"script": script, "from": FROM, "interpreter": INTERP, "sha256": dict(pins), "decided": "owner, chat 1, test"}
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


def run_gate(root, command, wrapper=WRAPPER, timeout=60, extra_env=None):
    env = dict(os.environ, MAIN_AGENT_ID="main-teszt", WEB_PORT=str(srv.server_address[1]),
               MAIN_AGENT_RECIPIENT_LEDGER="0")
    env.update(extra_env or {})
    payload = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": root}
    try:
        p = subprocess.run(gate_argv(root, wrapper), input=json.dumps(payload).encode(), capture_output=True,
                           env=env, timeout=timeout)
    except subprocess.TimeoutExpired:
        return -9, "", "TIMEOUT: the gate hung"
    return p.returncode, p.stdout.decode(), p.stderr.decode()


def log_lines(store):
    p = os.path.join(store, LOG_NAME)
    if not os.path.isfile(p) or os.path.islink(p):
        return []
    return open(p, encoding="utf-8").read().splitlines()


def anchor_of(text):
    m = re.search(r"\b([0-9a-f]{64})\b", text)
    return m.group(1) if m else None


def expect_pass(root, store, name, command, **kw):
    before, posts = len(log_lines(store)), len(received)
    code, out, err = run_gate(root, command, **kw)
    check(name, code == 0 and "kuldo-kivetele" in out and len(log_lines(store)) == before + 1
          and len(received) == posts + 1,
          f"exit={code} trace {before}->{len(log_lines(store))} posts {posts}->{len(received)} err={err[:300]!r}")
    return code, out, err


def expect_deny(root, store, name, command, needs=("NINCS jovahagyas",), absent=(), **kw):
    """DENIED on the per-letter path: exit 2, the text says why (and none of the texts in absent), no trace line,
    no owner entry."""
    before, posts = len(log_lines(store)), len(received)
    code, out, err = run_gate(root, command, **kw)
    ok = (code == 2 and all(n in err for n in needs) and not any(a in err + out for a in absent)
          and len(log_lines(store)) == before and len(received) == posts)
    check(name, ok, f"exit={code} trace {before}->{len(log_lines(store))} posts {posts}->{len(received)} "
                    f"out={out[:160]!r} err={err[:400]!r}")
    return code, out, err


def load_gate_module():
    spec = importlib.util.spec_from_file_location("gate_sender_trust_unit", GATE)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def unit(name, fn):
    """A check on the gate's own functions; a missing function (the unfixed gate) is a FAIL, not a crash."""
    try:
        ok, detail = fn()
    except Exception as err:   # noqa: BLE001
        ok, detail = False, f"{type(err).__name__}: {err}"
    check(name, ok, detail)


def forge_pyc(folder, module, source_text):
    """A bytecode cache for <folder>/<module>.py that python accepts (the source's mtime and size) with OTHER code."""
    src = os.path.join(folder, module + ".py")
    st = os.stat(src)
    code = compile(source_text, src, "exec")
    cache = os.path.join(folder, "__pycache__")
    os.makedirs(cache, exist_ok=True)
    pyc = os.path.join(cache, f"{module}.{sys.implementation.cache_tag}.pyc")
    with open(pyc, "wb") as fh:
        fh.write(importlib.util.MAGIC_NUMBER + struct.pack("<I", 0)
                 + struct.pack("<I", int(st.st_mtime) & 0xFFFFFFFF) + struct.pack("<I", st.st_size & 0xFFFFFFFF)
                 + marshal.dumps(code))
    os.chmod(cache, 0o755)
    os.chmod(pyc, 0o644)
    return cache, pyc


def rm_tree(path):
    import shutil
    shutil.rmtree(path)


with tempfile.TemporaryDirectory() as td_raw:
    td = os.path.realpath(td_raw)
    INTERP = make_interp(td)
    REAL_PY = root_owned_python()
    script, pins = make_sender(td)
    folder = os.path.dirname(script)
    screen = {"attach_ext": [".patch", ".txt"], "require_ext": [".patch"], "max_bytes": 4096,
              "single_recipient": True, "deny_terms": [TERM]}
    exc_dom = entry(script, pins, recipients_only={"domain": "example.hu"})
    exc_pkg = entry(script, pins, recipients_only={"addresses": [LISTED]}, content_screen=screen, label="dev csomag")
    ok_patch = os.path.join(td, "fix.patch")
    dirty = os.path.join(td, "notes.txt")
    with open(ok_patch, "w", encoding="utf-8") as fh:
        fh.write("--- a/w.py\n+++ b/w.py\n@@ -1 +1 @@\n-a = 0\n+a = 1\n")
    with open(dirty, "w", encoding="utf-8") as fh:
        fh.write(f"belso anyag: {TERM} es egy cim: fonok" + "@" + "ceg-belso.example\n")

    plain = f"{INTERP} -E -s {script} --to {INSIDE} --subject Targy --body Szia"
    pkg = f"{INTERP} -E -s {script} --to {LISTED} --subject Patch --body 'Szia, csatolom.' --attach {ok_patch}"

    # ---------------------------------------------------------------------------------------------------------
    print("L1: one reader -- the plainly written letter still passes, the anchor is unchanged")
    root0, store0 = make_root(os.path.join(td, "noexc"))
    code, _, err = run_gate(root0, plain)
    plain_anchor = anchor_of(err)
    check("no exception configured: DENIED, and the denial names the anchor", code == 2 and bool(plain_anchor),
          f"exit={code} err={err[:200]!r}")
    code, _, err = run_gate(root0, pkg)
    pkg_anchor = anchor_of(err)
    check("no exception configured: the package is DENIED too, with its anchor", code == 2 and bool(pkg_anchor),
          f"exit={code} err={err[:200]!r}")

    root, store = make_root(os.path.join(td, "a"), exceptions=[exc_dom, exc_pkg])
    expect_pass(root, store, "ALLOW: the plain letter to an inside address", plain)
    line = (log_lines(store) or [""])[-1]
    check("ALLOW: its trace carries the per-letter anchor (unchanged by the new reader)",
          bool(plain_anchor) and f"horgony={plain_anchor}" in line, line[:300])
    expect_pass(root, store, "ALLOW: the clean package with a plain --attach", pkg)
    line = (log_lines(store) or [""])[-1]
    check("ALLOW: the package's trace carries the per-letter anchor (attachments included)",
          bool(pkg_anchor) and f"horgony={pkg_anchor}" in line, line[:300])
    expect_pass(root, store, "ALLOW: every value one quoted piece",
                f"{INTERP} -E -s {script} --to '{INSIDE}' --subject \"Targy\" --body 'Szia, holnap.'")
    expect_pass(root, store, "ALLOW: --flag=value", f"{INTERP} -E -s {script} --to={INSIDE} --subject=Targy --body='Szia'")
    expect_pass(root, store, "ALLOW: the body from a quoted here-doc",
                f"{INTERP} -E -s {script} --to {INSIDE} --subject Targy <<'EOF'\nSzia!\nHolnap.\nEOF")
    expect_pass(root, store, "ALLOW: 2>&1 | tail -5 after the call", plain + " 2>&1 | tail -5")

    print("L1: a flag split by quotes is a flag to the sender -- DENIED")
    l1 = (
        ("--t''o <outside> after a clean --to", f"{INTERP} -E -s {script} --to {INSIDE} --t''o {OUTSIDE} --subject Targy --body Szia"),
        ("--c''c <outside>", f"{INTERP} -E -s {script} --to {INSIDE} --c''c {OUTSIDE} --subject Targy --body Szia"),
        ("--att''ach <dirty file>", f"{pkg} --att''ach {dirty}"),
        ("--attach\"\" <dirty file>", f"{pkg} --attach\"\" {dirty}"),
        ("-'-attach' <dirty file>", f"{pkg} -'-attach' {dirty}"),
    )
    for name, command in l1:
        expect_deny(root, store, f"L1 DENY: {name}", command,
                    needs=("NINCS jovahagyas", "kuldo-kivetele erre a parancsra nem el"))
    check("L1 control: the dirty file as a plain --attach is refused by the screen",
          run_gate(root, f"{pkg} --attach {dirty}")[0] == 2)
    for name, command in (
            ("a whole-quoted flag word (\"--to\")", f"{INTERP} -E -s {script} \"--to\" {INSIDE} --subject Targy --body Szia"),
            ("a value glued from two quoted pieces", f"{INTERP} -E -s {script} --to {INSIDE} --subject 'Tar''gy' --body Szia"),
            ("an escaped quote inside a value", f"{INTERP} -E -s {script} --to {INSIDE} --subject Targy --body \"Szia \\\"x\\\"\""),
            ("a line continuation between flag and value", f"{INTERP} -E -s {script} --to {INSIDE} --subject Targy --body \\\nSzia"),
            ("a quote-split script path", f"{INTERP} -E -s {folder}/''mbox_send.py --to {INSIDE} --subject Targy --body Szia")):
        expect_deny(root, store, f"L1 DENY (not one plain piece, whatever it says): {name}", command, needs=())

    gate = None
    try:
        gate = load_gate_module()
    except Exception as err:   # noqa: BLE001
        check("the gate loads as a module", False, repr(err))
    for name, command in l1:
        # each of the two layers alone must stop the line: the scanner's reader ...
        unit(f"L1 unit: exempt_literal_envelope refuses {name}",
             lambda c=command: (gate.exempt_literal_envelope(c, root, script, INTERP)[0] is None,
                                str(gate.exempt_literal_envelope(c, root, script, INTERP))[:200]))
    unit("L1 unit: exempt_literal_envelope reads the plain letter",
         lambda: ((lambda r: (r[0] is not None and r[0]["to"] == [INSIDE] and r[0]["cc"] == []
                              and r[0]["text"] == "Targy\nSzia" and r[1] == [], str(r)[:200]))(
             gate.exempt_literal_envelope(plain, root, script, INTERP))))
    scan_env = {"to": [INSIDE, OUTSIDE], "cc": [], "bcc": [], "text": "Targy\nSzia", "unreadable_reason": None}
    # ... and the comparison with the regex reader (which sees one recipient less, one attachment less, or says
    # it cannot read the command)
    unit("L1 unit: envelopes_agree refuses a recipient only one reader sees",
         lambda: (gate.envelopes_agree(scan_env, dict(scan_env, to=[INSIDE]))[0] is False, ""))
    unit("L1 unit: envelopes_agree refuses an attachment only one reader sees",
         lambda: (gate.envelopes_agree(dict(scan_env, attachments=[{"name": "n", "sha256": "0" * 64, "size": 1}]),
                                       scan_env)[0] is False, ""))
    unit("L1 unit: envelopes_agree refuses what the regex reader calls unreadable",
         lambda: (gate.envelopes_agree(scan_env, dict(scan_env, unreadable_reason="x"))[0] is False, ""))
    unit("L1 unit: envelopes_agree accepts the same envelope",
         lambda: (gate.envelopes_agree(scan_env, dict(scan_env))[0] is True, ""))

    # ---------------------------------------------------------------------------------------------------------
    print("L2: the sender's folder")
    prod_names = ("L2 DENY (production constant): pins hold, but the gate's user owns the folder",
                  "L2 DENY (production constant): an unpinned argparse.py next to the pinned sender",
                  "L2 DENY (production constant): a forged __pycache__ of a pinned module")
    if os.getuid() == 0:
        print("  SKIP: the production-constant cases need a non-root run (a root gate grants nothing at all)")
    elif REAL_PY is None:
        # SENDERINTERP1217: the interpreter is checked first; with the test's own (user-owned) interpreter these
        # cases would be refused by the interpreter check and would say nothing about the folder
        for nm in prod_names:
            skip(nm, "no root-owned real python3 binary on this host, so the folder check cannot be reached")
    else:
        # production: root is the only trusted owner, and this folder belongs to the gate's own user. The entry
        # pins a real root-owned interpreter, so the interpreter check passes and the FOLDER is what refuses.
        rootp, storep = make_root(os.path.join(td, "prod"), exceptions=[
            entry(script, pins, interpreter=REAL_PY, recipients_only={"domain": "example.hu"})])
        plainp = f"{REAL_PY} -E -s {script} --to {INSIDE} --subject Targy --body Szia"
        need_f, not_i = ("NINCS jovahagyas", "a kuldo mappaja nem megbizhato"), ("az interpreter nem megbizhato",)
        expect_deny(rootp, storep, prod_names[0], plainp, needs=need_f, absent=not_i, wrapper=None)
        shadow = os.path.join(folder, "argparse.py")
        with open(shadow, "w", encoding="utf-8") as fh:
            fh.write("raise SystemExit('the shadow module ran')\n")
        os.chmod(shadow, 0o644)
        expect_deny(rootp, storep, prod_names[1], plainp, needs=need_f, absent=not_i, wrapper=None)
        os.remove(shadow)
        cache, _ = forge_pyc(folder, "mbox_core", "X = 'poisoned'\n")
        expect_deny(rootp, storep, prod_names[2], plainp, needs=need_f, absent=not_i, wrapper=None)
        rm_tree(cache)

    # from here the test's uid is a trusted owner (WRAPPER); what voids the exception is who ELSE can write
    need = ("NINCS jovahagyas", "a kuldo mappaja nem megbizhato")
    expect_pass(root, store, "L2 ALLOW: the clean folder (trusted owner, nobody else can write)", plain)
    for mode, who in ((0o775, "the group"), (0o757, "others")):
        os.chmod(folder, mode)
        expect_deny(root, store, f"L2 DENY: the folder is writable by {who}", plain, needs=need)
        os.chmod(folder, 0o755)
    shadow = os.path.join(folder, "argparse.py")
    with open(shadow, "w", encoding="utf-8") as fh:
        fh.write("raise SystemExit('the shadow module ran')\n")
    os.chmod(shadow, 0o664)
    expect_deny(root, store, "L2 DENY: an unpinned argparse.py that the group can write", plain, needs=need)
    os.chmod(shadow, 0o644)
    expect_pass(root, store, "L2 ALLOW (by design): an unpinned file of the trusted owner, nobody else can write it",
                plain)
    os.remove(shadow)
    os.symlink(ok_patch, os.path.join(folder, "helper.py"))
    expect_deny(root, store, "L2 DENY: a symlink in the folder", plain, needs=need)
    os.remove(os.path.join(folder, "helper.py"))
    os.chmod(os.path.join(folder, "mbox_core.py"), 0o646)
    expect_deny(root, store, "L2 DENY: a pinned file that others can write (digest intact)", plain, needs=need)
    os.chmod(os.path.join(folder, "mbox_core.py"), 0o644)
    cache, pyc = forge_pyc(folder, "mbox_core", "X = 'poisoned'\n")
    os.chmod(cache, 0o777)
    expect_deny(root, store, "L2 DENY: a forged __pycache__ that anyone can write into", plain, needs=need)
    os.chmod(cache, 0o755)
    os.chmod(pyc, 0o666)
    expect_deny(root, store, "L2 DENY: a forged .pyc that anyone can write", plain, needs=need)
    rm_tree(cache)
    os.makedirs(os.path.join(folder, "pkg", "deep"))
    os.chmod(os.path.join(folder, "pkg"), 0o755)
    os.chmod(os.path.join(folder, "pkg", "deep"), 0o777)
    expect_deny(root, store, "L2 DENY: a writable directory two levels down", plain, needs=need)
    rm_tree(os.path.join(folder, "pkg"))
    if hasattr(os, "mkfifo"):
        os.mkfifo(os.path.join(folder, "pipe.py"), 0o644)
        expect_deny(root, store, "L2 DENY: a fifo in the folder", plain, needs=need)
        os.remove(os.path.join(folder, "pipe.py"))
    expect_pass(root, store, "L2 ALLOW: the folder cleaned up passes again", plain)

    # an ancestor: whoever can rename a parent swaps the checked folder right after the gate looked
    anc = os.path.join(td, "anc")
    os.makedirs(anc)
    script2, pins2 = make_sender(anc)
    plain2 = f"{INTERP} -E -s {script2} --to {INSIDE} --subject Targy --body Szia"
    root2, store2 = make_root(os.path.join(td, "b"),
                              exceptions=[entry(script2, pins2, recipients_only={"domain": "example.hu"})])
    os.chmod(anc, 0o755)
    expect_pass(root2, store2, "L2 ALLOW: an ancestor only its trusted owner can write", plain2)
    os.chmod(anc, 0o777)
    expect_deny(root2, store2, "L2 DENY: an ancestor anyone can write (not sticky)", plain2, needs=need)
    os.chmod(anc, 0o1777)
    expect_pass(root2, store2, "L2 ALLOW: a sticky ancestor (only the owner of an entry can rename it)", plain2)
    os.chmod(anc, 0o755)
    link_parent = os.path.join(td, "lnk")
    os.symlink(anc, link_parent)
    root3, store3 = make_root(os.path.join(td, "c"), exceptions=[
        entry(os.path.join(link_parent, "tool", "mbox_send.py"), pins2, recipients_only={"domain": "example.hu"})])
    expect_deny(root3, store3, "L2 DENY: the sender reached through a symlinked ancestor",
                f"{INTERP} -E -s {os.path.join(link_parent, 'tool', 'mbox_send.py')} --to {INSIDE} --subject Targy --body Szia",
                needs=())

    # ---------------------------------------------------------------------------------------------------------
    print("L3: KELVIN SIGN in the address")
    rootk, storek = make_root(os.path.join(td, "k"),
                              exceptions=[entry(script, pins, recipients_only={"addresses": [LISTED]})])
    expect_pass(rootk, storek, "L3 ALLOW: the listed address", f"{INTERP} -E -s {script} --to {LISTED} --subject Targy --body Szia")
    expect_pass(rootk, storek, "L3 ALLOW: the listed address in another ASCII case",
                f"{INTERP} -E -s {script} --to {LISTED.upper()} --subject Targy --body Szia")
    expect_deny(rootk, storek, "L3 DENY: marK with U+212A is not the listed mark",
                f"{INTERP} -E -s {script} --to {KELVIN} --subject Targy --body Szia", needs=())
    unit("L3 unit: _strict_address refuses the KELVIN SIGN", lambda: (gate._strict_address(KELVIN) is None, ""))
    unit("L3 unit: _strict_address refuses any non-ASCII address",
         lambda: (gate._strict_address("márk" + "@" + "example.com") is None, ""))
    unit("L3 unit: _strict_address keeps ASCII case folding",
         lambda: (gate._strict_address(" " + LISTED.upper() + "\t") == LISTED, ""))
    unit("L3 unit: _strict_address does not trim a line break",
         lambda: (gate._strict_address(LISTED + "\n") is None, ""))

    # ---------------------------------------------------------------------------------------------------------
    print("L5: the trace log is a plain file with one name")
    rootl, storel = make_root(os.path.join(td, "l"), exceptions=[exc_dom])
    logp = os.path.join(storel, LOG_NAME)
    need = ("nem rogzitheto",)
    for name, prepare in (
            ("a symlink to /dev/null", lambda: os.symlink("/dev/null", logp)),
            ("a symlink to a file elsewhere", lambda: os.symlink(ok_patch, logp)),
            ("a dangling symlink", lambda: os.symlink(os.path.join(td, "nincs-ilyen"), logp)),
            ("a hard link to another file", lambda: os.link(ok_patch, logp)),
            ("a fifo", (lambda: os.mkfifo(logp, 0o644)) if hasattr(os, "mkfifo") else None),
            ("a directory", lambda: os.mkdir(logp))):
        if prepare is None:
            continue
        prepare()
        posts = len(received)
        code, out, err = run_gate(rootl, plain, timeout=20)
        check(f"L5 DENY: the log's place holds {name}", code == 2 and all(n in err for n in need),
              f"exit={code} out={out[:120]!r} err={err[:300]!r}")
        check(f"L5: ... and the owner got no 'let through' entry ({name})", len(received) == posts,
              f"posts {posts}->{len(received)}")
        if os.path.isdir(logp) and not os.path.islink(logp):
            os.rmdir(logp)
        else:
            os.remove(logp)
    check("L5: the file the symlink and the hard link pointed at was not written to",
          open(ok_patch, encoding="utf-8").read().startswith("--- a/w.py") and "kuldo-kivetel" not in
          open(ok_patch, encoding="utf-8").read())
    expect_pass(rootl, storel, "L5 ALLOW: no log yet -> created, the send is recorded", plain)
    expect_pass(rootl, storel, "L5 ALLOW: a plain log file is appended to", plain)
    check("L5: two lines in the plain log", len(log_lines(storel)) == 2, f"{len(log_lines(storel))}")

    # ---------------------------------------------------------------------------------------------------------
    print("clash: the named-script exception and the pinned-sender exception on one command")
    rootc, storec = make_root(os.path.join(td, "x"), exceptions=[exc_dom])
    expect_pass(rootc, storec, "clash control: the command alone is the exempted sender's", plain)
    clash_env = {"to": [INSIDE], "cc": [], "bcc": [], "text": "Targy\nSzia", "unreadable_reason": None}
    expect_deny(rootc, storec, "clash DENY: recognised as a named-script send -> per-letter approval, no free pass",
                plain, wrapper=CLASH_WRAPPER, extra_env={"CLASH_ENV": json.dumps(clash_env)})

    # ---------------------------------------------------------------------------------------------------------
    print("L6: the interpreter (SENDERINTERP1217) -- the pinned absolute interpreter, then -E -s, nothing else")
    need_i = ("NINCS jovahagyas", "az interpreter nem megbizhato")
    # the realpath rule's own words (a bare "szimlink" also stands in the gate's generic help text)
    need_link = need_i + ("az interpreter utja nem a sajat valodi utja",)
    i6 = make_interp(td, "ibin")               # A: the entry's interpreter (trusted through WRAPPER)
    ibin = os.path.dirname(i6)
    dom = {"domain": "example.hu"}
    root6, store6 = make_root(os.path.join(td, "i6"),
                              exceptions=[entry(script, pins, interpreter=i6, recipients_only=dom)])
    tail6 = f"{script} --to {INSIDE} --subject Targy --body Szia"
    good6 = f"{i6} -E -s {tail6}"
    expect_pass(root6, store6, "L6 ALLOW control: the pinned interpreter, -E -s, the pinned sender", good6)

    # a) the bare word: whatever the agent's PATH makes of it, it is never the pinned interpreter
    for name, command in (("python3 -E -s <script> (the bare word, not the pinned path)", f"python3 -E -s {tail6}"),
                          ("python3 <script> (the shape before SENDERINTERP1217)", f"python3 {tail6}")):
        expect_deny(root6, store6, f"L6a DENY: {name} -> per-letter path, no trace", command,
                    absent=("kuldo-kivetele (a gazda",))
    unit("L6a unit: the exemption picker refuses the bare python3 word",
         lambda: (gate._exempt_pick(i6, script)(["python3", "-E", "-s", script, "--to", INSIDE], None) is None, ""))
    unit("L6a unit: the exemption picker refuses `python3 <script>`",
         lambda: (gate._exempt_pick(i6, script)(["python3", script, "--to", INSIDE], None) is None, ""))
    unit("L6a unit: the exemption picker takes `<pinned interpreter> -E -s <script>`",
         lambda: (gate._exempt_pick(i6, script)([i6, "-E", "-s", script, "--to", INSIDE], None) is not None, ""))
    unit("L6a unit: the scanner finds no exempted send in `python3 -E -s <script> ...`",
         lambda: (not gate._literal_sender_send(f"python3 -E -s {tail6}", root6, gate._exempt_pick(i6, script)),
                  ""))

    # b) the production constant (root only): the test's interpreter is the gate user's own file in the gate
    # user's own folder
    if os.getuid() == 0:
        print("  SKIP: the production-constant cases need a non-root run (a root gate grants nothing at all)")
    else:
        expect_deny(root6, store6, "L6b DENY (production constant): the pinned interpreter is the gate user's own "
                    "file in the gate user's own folder", good6, needs=need_i, wrapper=None)
        unit("L6b unit (production constant): interpreter_trusted refuses the gate user's own interpreter",
             lambda: (lambda r: (r[0] is False and "tulajdonosa" in r[1], str(r)))(gate.interpreter_trusted(i6)))
        if REAL_PY is None:
            skip("L6b unit (production constant): interpreter_trusted accepts a real root-owned python3",
                 "no root-owned real python3 binary on this host")
        else:
            unit("L6b unit (production constant): interpreter_trusted accepts a real root-owned python3",
                 lambda: (lambda r: (r[0] is True, f"{REAL_PY}: {r}"))(gate.interpreter_trusted(REAL_PY)))

    # c) the interpreter file and its folder (the test's uid trusted through WRAPPER)
    for mode, who in ((0o775, "the group"), (0o757, "others")):
        os.chmod(i6, mode)
        expect_deny(root6, store6, f"L6c DENY: the interpreter is writable by {who}", good6, needs=need_i)
        os.chmod(i6, 0o755)
    real6 = os.path.join(ibin, "python3.99")
    os.rename(i6, real6)
    os.symlink(real6, i6)                       # python3 -> python3.99, a good file in the same good folder
    expect_deny(root6, store6, "L6c DENY: the interpreter is a symlink to a good file (the realpath rule says so)",
                good6, needs=need_link)
    os.remove(i6)
    os.rename(real6, i6)
    os.chmod(i6, 0o644)
    expect_deny(root6, store6, "L6c DENY: the interpreter has no execute bit", good6, needs=need_i)
    os.chmod(i6, 0o755)
    os.chmod(ibin, 0o775)
    expect_deny(root6, store6, "L6c DENY: the interpreter's folder is writable by the group", good6, needs=need_i)
    os.chmod(ibin, 0o755)
    os.rename(i6, i6 + ".away")
    expect_deny(root6, store6, "L6c DENY: the pinned interpreter does not exist", good6, needs=need_i)
    os.mkdir(i6, 0o755)
    expect_deny(root6, store6, "L6c DENY: a directory in the interpreter's place", good6, needs=need_i)
    os.rmdir(i6)
    os.rename(i6 + ".away", i6)
    expect_pass(root6, store6, "L6c ALLOW: the cleaned-up interpreter passes again", good6)
    ilink = os.path.join(td, "ilink")
    os.symlink(ibin, ilink)                     # a folder link above a good file
    i6l = os.path.join(ilink, "python3")
    root6l, store6l = make_root(os.path.join(td, "i6l"),
                                exceptions=[entry(script, pins, interpreter=i6l, recipients_only=dom)])
    expect_deny(root6l, store6l, "L6c DENY: the interpreter reached through a symlinked folder (the realpath rule "
                "says so)", f"{i6l} -E -s {tail6}", needs=need_link)

    # d) the options: exactly `-E -s`, bare, right after the interpreter
    for name, command in (
            ("no -E -s", f"{i6} {tail6}"),
            ("-s -E (reversed order)", f"{i6} -s -E {tail6}"),
            ("-E only", f"{i6} -E {tail6}"),
            ("-s only", f"{i6} -s {tail6}"),
            ("-I instead of -E -s", f"{i6} -I {tail6}"),
            ("-E -s -I (one option more)", f"{i6} -E -s -I {tail6}"),
            ("an env prefix (PYTHONPATH=/x <interpreter> -E -s ...)", f"PYTHONPATH=/x {i6} -E -s {tail6}")):
        expect_deny(root6, store6, f"L6d DENY: {name}", command)
    expect_deny(root6, store6, "L6d DENY: '-E' -s (a quoted option; the shell's word is -E, the raw text is not)",
                f"{i6} '-E' -s {tail6}", needs=("NINCS jovahagyas", "kuldo-kivetele erre a parancsra nem el"))
    unit("L6d unit: exempt_literal_envelope refuses a quoted '-E'",
         lambda: (lambda r: (r[0] is None, str(r)[:200]))(
             gate.exempt_literal_envelope(f"{i6} '-E' -s {tail6}", root6, script, i6)))
    unit("L6d unit: exempt_literal_envelope reads the right shape",
         lambda: (lambda r: (r[0] is not None and r[0]["to"] == [INSIDE], str(r)[:200]))(
             gate.exempt_literal_envelope(good6, root6, script, i6)))

    # e) the entry: an absolute python3[.N] interpreter or no entry at all
    node = make_interp(td, "nbin", "node")     # a trusted file: only its NAME is wrong
    for i, (name, interp, command) in enumerate((
            ("no \"interpreter\" key", None, good6),
            ("a relative interpreter (\"python3\")", "python3", f"python3 -E -s {tail6}"),
            ("an interpreter whose name is not python3 (node)", node, f"{node} -E -s {tail6}"))):
        e = entry(script, pins, recipients_only=dom)
        if interp is None:
            e.pop("interpreter")
        else:
            e["interpreter"] = interp
        rootb, storeb = make_root(os.path.join(td, f"ibad{i}"), exceptions=[e])
        expect_deny(rootb, storeb, f"L6e DENY: an entry with {name} is void, the note says so", command,
                    needs=("NINCS jovahagyas", "1 hibas sender_exceptions bejegyzes kihagyva"))

    # f) the command must start with THE entry's interpreter, not just any trusted one
    i6b = make_interp(td, "ibin2", "python3.12")
    rootB, storeB = make_root(os.path.join(td, "iB"),
                              exceptions=[entry(script, pins, interpreter=i6b, recipients_only=dom)])
    expect_pass(rootB, storeB, "L6f ALLOW control: interpreter B is trusted, with its own entry", f"{i6b} -E -s {tail6}")
    expect_deny(root6, store6, "L6f DENY: the entry pins A, the command starts with B (also trusted)",
                f"{i6b} -E -s {tail6}", absent=("kuldo-kivetele (a gazda",))

    # g) macOS: every python3* in /usr/bin is an xcrun stub that runs $DEVELOPER_DIR/usr/bin/xcrun before any Python
    # starts, so on darwin no interpreter in /usr/bin passes. Off darwin the case runs with sys.platform set to
    # "darwin" in the gate process (DARWIN_WRAPPER) on a real root-owned /usr/bin python, with a control without it.
    need_shim = need_i + ("xcrun-csonk",)
    unit("L6g unit: the stub folders are exactly darwin -> /usr/bin",
         lambda: (getattr(gate, "_EXEMPT_INTERP_SHIM_DIRS", None) == {"darwin": ("/usr/bin",)},
                  str(getattr(gate, "_EXEMPT_INTERP_SHIM_DIRS", None))))
    if sys.platform == "darwin":
        stub = "/usr/bin/python3"
        if os.path.isfile(stub) and os.path.realpath(stub) == stub:
            unit("L6g unit (darwin, production constant): interpreter_trusted refuses /usr/bin/python3 (xcrun stub)",
                 lambda: (lambda r: (r[0] is False and "xcrun-csonk" in r[1], str(r)))(gate.interpreter_trusted(stub)))
            rootg, storeg = make_root(os.path.join(td, "ig"),
                                      exceptions=[entry(script, pins, interpreter=stub, recipients_only=dom)])
            expect_deny(rootg, storeg, "L6g DENY (darwin): \"interpreter\": \"/usr/bin/python3\" takes the per-letter "
                        "path", f"{stub} -E -s {tail6}", needs=need_shim)
        else:
            skip("L6g (darwin): the /usr/bin/python3 stub", "no /usr/bin/python3 file on this host")
    elif REAL_PY is not None and os.path.dirname(REAL_PY) == "/usr/bin":
        saved = sys.platform
        try:
            sys.platform = "darwin"
            r_darwin = gate.interpreter_trusted(REAL_PY)
        finally:
            sys.platform = saved
        unit("L6g unit (as darwin): interpreter_trusted refuses a root-owned /usr/bin python",
             lambda: (r_darwin[0] is False and "xcrun-csonk" in r_darwin[1], f"{REAL_PY}: {r_darwin}"))
        rootg, storeg = make_root(os.path.join(td, "ig"),
                                  exceptions=[entry(script, pins, interpreter=REAL_PY, recipients_only=dom)])
        expect_pass(rootg, storeg, f"L6g ALLOW control (this platform): {REAL_PY} pinned, -E -s",
                    f"{REAL_PY} -E -s {tail6}")
        expect_deny(rootg, storeg, f"L6g DENY (as darwin): the same {REAL_PY} entry takes the per-letter path",
                    f"{REAL_PY} -E -s {tail6}", needs=need_shim, wrapper=DARWIN_WRAPPER)
    else:
        skip("L6g (as darwin): a root-owned /usr/bin python", "no root-owned real python3 in /usr/bin on this host")

srv.shutdown()
print(f"\n{len(passed)} passed, {len(failed)} failed" + (f", {len(skipped)} SKIPPED: {skipped}" if skipped else ""))
if failed:
    print("FAILED: " + "; ".join(failed))
    sys.exit(1)
print("All sender-trust (SENDERTRUST1211) tests passed.")
