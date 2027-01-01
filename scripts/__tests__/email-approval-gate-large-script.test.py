"""LARGESCRIPT0101: a script over 1 MiB is read by the main agent's approval gate, and judged more strictly.

It was a send for its size alone, so a bundled CLI (4.5 MiB, no mail in it) could not be run, and the denial did not say
why. Up to 8 MiB it is read now, and ANY trace of mail in it is a send, where a smaller file needs an import or a call.
Over 8 MiB the size alone still is one. Nothing is executed.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
HOOKS = os.path.join(SCRIPTS, "hooks")
MIB = 1024 * 1024
LARGE = MIB + 100  # just over the limit: the scan time grows with the size

spec = importlib.util.spec_from_file_location("outgoing_copy_gate", os.path.join(HOOKS, "outgoing-copy-gate.py"))
ocg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ocg)
with open(os.path.join(HOOKS, "mail-api-send-cases.json"), encoding="utf-8") as fh:
    API_CASES = json.load(fh)["cases"]

failed = []


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    if not ok:
        failed.append(name)


td = tempfile.mkdtemp(prefix="large-script-")
try:
    def put(name, body, size=0, after=""):
        """body, filled up with comment lines to size, then `after`."""
        line = "# filler\n" if name.endswith(".py") else "// filler\n"
        path = os.path.join(td, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(body + line * (max(0, size - len(body) - len(after)) // len(line) + 1 if size else 0) + after)
        return path

    def sends(cmd):
        return ocg.script_run_sends(cmd, td)

    print("== no mail in it: it runs")
    put("cli.mjs", "const schema = { email: 'ZodEmail' }\nconsole.log(schema)\n", LARGE)
    put("job.py", "print('hello')\n", LARGE)
    put("run", "#!/usr/bin/env node\nconsole.log(1)\n", LARGE)
    os.chmod(os.path.join(td, "run"), 0o755)
    for cmd in ("node cli.mjs setup x y", "python3 job.py", "./run", "cd sub; node ../cli.mjs"):
        os.makedirs(os.path.join(td, "sub"), exist_ok=True)
        check(f"{cmd} -> no send", sends(cmd) is False)

    print("== any trace of mail, wherever it is in the file: a send")
    for i, (ext, trace) in enumerate([
        ("mjs", "const t = net.connect(587, 'smtp.example.test')\n"), ("mjs", "x('EHLO me')\n"), ("mjs", "x('MAIL FROM:<a@example.test>')\n"),
        ("mjs", "var a=class{sendMail(e){}}\n"), ("mjs", "const n = req('nodemailer')\n"), ("mjs", "run('msmtp')\n"), ("mjs", "run('swaks')\n"),
        ("py", "import yagmail\n"), ("py", "import smtplib\n"), ("mjs", "fetch('https://api.resend.com/' + p)\n"), ("mjs", "load('@aws-sdk\\/client-sesv2')\n"),
        ("mjs", "c.send(new SendEmailCommand(m))\n"), ("py", "c.send_email(m)\n"),
        ("mjs", "const u = 'https://graph.microsoft.com/v1.0/'\n"), ("mjs", "c.api('/me/messages/1/reply')\n"),
    ]):
        put(f"t{i}.{ext}", "x = 1\n", LARGE, after=trace)
        check(f"{trace.strip()[:60]} in the last line", sends(f"{'python3' if ext == 'py' else 'node'} t{i}.{ext}") is True)

    print("== what is a send in a small file is one in a large file too (the shared provider cases)")
    n = 0
    ocg._SCRIPT_READ_LIMIT = 1000  # so that dozens of cases need no large file each
    for case in (c for c in API_CASES if c["expected"]):
        ext = "py" if case["file"].endswith(".py") else "mjs"
        for name, body in case.get("helpers", {}).items():
            put(name, body)
        put(f"api.{ext}", "x = 1\n", 1000 + len(case["body"]), after=case["body"])
        n += 1
        check(f"{case['name']}", sends(f"{'python3' if ext == 'py' else 'node'} api.{ext}") is True)
    ocg._SCRIPT_READ_LIMIT = MIB
    check("the shared list was really read", n > 10, f"{n} cases")

    print("== its local helpers")
    put("big-helper-send.mjs", "import './mail.mjs'\n", LARGE)
    put("mail.mjs", "import n from 'nodemailer'\n")
    check("a helper that sends", sends("node big-helper-send.mjs") is True)
    put("big-helper-big.mjs", "import './wide.mjs'\n", LARGE)
    put("wide.mjs", "export const a = 1\n", LARGE, after="import n from 'nodemailer'\n")
    check("a helper over 1 MiB, which is not read to its end", sends("node big-helper-big.mjs") is True)
    put("big-helper-many.mjs", "".join(f"import './none{i}.mjs'\n" for i in range(60)) + "import './mail.mjs'\n", LARGE)
    check("a helper that sends, after sixty others", sends("node big-helper-many.mjs") is True)
    put("big-helper-ok.mjs", "import './fine.mjs'\n", LARGE)
    put("fine.mjs", "export const a = 1\n")
    check("a harmless helper", sends("node big-helper-ok.mjs") is False)

    print("== the limits")
    put("huge.mjs", "console.log(1)\n", 8 * MIB + 10)
    check("over 8 MiB: a send for its size", sends("node huge.mjs") is True)
    with open(os.path.join(td, "edge.mjs"), "w") as fh:
        fh.write("/" * (8 * MIB))
    check("exactly 8 MiB is still read", sends("node edge.mjs") is False)
    put("wide-chars.mjs", "// " + "á" * (4 * MIB + 10) + "\n")
    check("the limit counts bytes, not letters", sends("node wide-chars.mjs") is True)
    put("zip.py", "x = 1\n", LARGE, after="PK\x03\x04")
    check("a large zip run by python", sends("python3 zip.py") is True)
    check("a large python script given an address", sends("python3 -I -S job.py --to a@example.test") is True)
    put("word.mjs", "// smtp\nconsole.log(1)\n", 1000)
    check("a small file that only names smtp is no send, as before", sends("node word.mjs") is False)

    print("== the denial says that it is the size")
    os.symlink(SCRIPTS, os.path.join(td, "scripts"))
    os.makedirs(os.path.join(td, "store"))

    def gate(command, level):
        with open(os.path.join(td, "store", "autonomy-config.json"), "w", encoding="utf-8") as fh:
            json.dump({"version": 1, "categories": [{"key": "email_send", "level": level, "locked": False, "maxLevel": 3}]}, fh)
        p = subprocess.run([sys.executable, os.path.join(td, "scripts", "hooks", "email-approval-gate.py")], cwd=td, text=True,
                           input=json.dumps({"tool_name": "Bash", "tool_input": {"command": command}, "cwd": td}), capture_output=True)
        return p.returncode, p.stderr

    for level in (1, 2):
        code, err = gate("node cli.mjs setup x y", level)
        check(f"level {level}: the large script without mail passes", code == 0, err[:300])
        code, err = gate("node huge.mjs", level)
        check(f"level {level}: over 8 MiB, the file and the limit are named", code == 2 and "huge.mjs" in err and "8 MiB" in err, err[:400])
        code, err = gate("node t0.mjs", level)
        check(f"level {level}: the trace that was found is named", code == 2 and "t0.mjs" in err and "'smtp'" in err, err[:400])
        code, err = gate("node mail.mjs", level)
        check(f"level {level}: a small sender gets no word about a size", code == 2 and "MiB" not in err, err[:400])
finally:
    shutil.rmtree(td, ignore_errors=True)

print()
if failed:
    print(f"{len(failed)} FAILED: {failed}", file=sys.stderr)
    sys.exit(1)
print("All email-approval-gate-large-script tests passed.")
