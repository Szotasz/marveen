#!/usr/bin/env python3
"""HUMARKWORD1215: a Hungarian marker counts only at the start of a word in scripts/hooks/outgoing-copy-gate.py.

Live case (2026-12-15): a German customer reply was blocked as Hungarian text with missing accents. Substring matching
found "nem" in "meinem", "ami" and "amit" in "damit" (3 markers), the accent audit started, and the German "es" was
reported as an accentless "és".
  G1  the German text passes (exit 0).
  G2  a Hungarian text whose markers appear only as inflected forms ("vannak", "kellene", "amitol") with an
      accentless "kerlek" is still blocked: word-start matching keeps suffixed Hungarian words.
  G3  the G1 text with Hungarian accentless words appended is blocked (the audit itself still runs).
KONTROLL: G1 is re-run on a copy of the hook whose is_hungarian() uses plain substring matching again; the copy must
block it naming 'es', otherwise G1 does not show that the word-start rule is what lets it through.
Run: python3 scripts/__tests__/outgoing-copy-gate-humarkword1215.test.py   (exit 0 = all pass, 1 = a failure)
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
HOOKS = os.path.join(os.path.dirname(HERE), "hooks")
HOOK = os.path.join(HOOKS, "outgoing-copy-gate.py")
G1 = ("Hallo Jürgen, ich habe in meinem Archiv nachgeschaut. Damit es wirklich genau passt, "
      "schick mir bitte ein Foto von oben. Viele Grüße")
G2 = "Szia, vannak még kérdéseim, kellene egy kis segítség, amitől jobb lesz, kerlek irj."
G3 = G1 + " Szia, nem tudom, hogy mar kesz van-e, kerlek irj."
WORD_START = "return sum(1 for r in _HU_MARKER_RES if r.search(low)) >= 3"
SUBSTRING = "return sum(1 for m in HU_MARKERS if m in low) >= 3"
FAILS = []


def check(name, ok, detail=""):
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name, "" if ok or not detail else " (%s)" % detail[:300]))
    if not ok:
        FAILS.append(name)


def run(hook, text):
    p = subprocess.run([sys.executable, hook], input=json.dumps(
        {"tool_name": "mcp__plugin_telegram_telegram__reply", "tool_input": {"text": text}}),
        capture_output=True, text=True, timeout=30, env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"))
    return p.returncode, p.stdout + p.stderr


def fail_open(out):
    return "FAIL-OPEN" in out or "belso hiba" in out


def passed(code, out):
    return code == 0 and not fail_open(out)


def accent_block(code, out):
    return code == 2 and "HIANYZO EKEZETEK" in out


def main():
    src = open(HOOK, encoding="utf-8").read()
    code, out = run(HOOK, G1)
    check("G1 German text with meinem/damit/es passes (0)", passed(code, out), out)
    code, out = run(HOOK, G2)
    check("G2 Hungarian with only inflected markers and 'kerlek' is blocked", accent_block(code, out), out)
    code, out = run(HOOK, G3)
    check("G3 G1 plus accentless Hungarian is blocked", accent_block(code, out), out)

    if src.count(WORD_START) != 1:
        print("  [FAIL] KONTROLL NOT MEASURABLE: the word-start line of is_hungarian() is not found exactly once")
        FAILS.append("kontroll-unmeasurable")
    else:
        tmp = tempfile.mkdtemp(prefix="humarkword1215-")
        try:
            hooks = os.path.join(tmp, "scripts", "hooks")
            os.makedirs(hooks)
            os.symlink(os.path.join(os.path.dirname(HOOKS), "lib"), os.path.join(tmp, "scripts", "lib"))
            os.symlink(os.path.join(HOOKS, "email_extract.py"), os.path.join(hooks, "email_extract.py"))
            mutant = os.path.join(hooks, "outgoing-copy-gate.py")
            with open(mutant, "w", encoding="utf-8") as fh:
                fh.write(src.replace(WORD_START, SUBSTRING))
            code, out = run(mutant, G1)
            if "Traceback" in out or code not in (0, 2) or fail_open(out):
                print("  [FAIL] KONTROLL NOT MEASURABLE: the mutant gate did not run cleanly (exit %d)" % code)
                FAILS.append("kontroll-unmeasurable")
            elif accent_block(code, out) and re.search(r"(?:: |, )es -> ", out):
                print("  [PASS] KONTROLL: with substring matching G1 is blocked naming 'es'")
            else:
                print("  [FAIL] KONTROLL: substring matching did not block G1, so G1 does not test the fix")
                FAILS.append("kontroll")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            if os.path.exists(tmp):
                FAILS.append("tmp-left")

    print("FAILS:", len(FAILS))
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
