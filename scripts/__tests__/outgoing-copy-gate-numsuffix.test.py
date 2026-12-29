"""Test the NUMSUFFIX check of scripts/hooks/outgoing-copy-gate.py: a suffix after a number that does not exist
without its accent (`5-tol`, `10-bol`) blocks; the suffixes that ARE correct without one (`2-es`, `3-at`, `10-ig`)
pass; a code span, a URL and a path are not judged.

CONTROL: the blocking cases are re-run against a copy of the hook with the new check cut out (same temporary-directory
mirror as outgoing-copy-gate-ekezet1018.test.py, so the copy's imports resolve); the copy must let them through,
otherwise the test would pass for another reason.
Run: python3 scripts/__tests__/outgoing-copy-gate-numsuffix.test.py   (exit 0 = all pass)
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
HOOK = os.path.join(SCRIPTS, "hooks", "outgoing-copy-gate.py")
START = "    # NUMSUFFIX: not behind the Hungarian detector"
END = "    # EKEZETMASZK1018: the accent check runs on the text"
FAILS = []
COUNT = 0


def run(hook, text):
    p = subprocess.run([sys.executable, hook], input=json.dumps(
        {"tool_name": "mcp__plugin_telegram_telegram__reply", "tool_input": {"text": text}}),
        capture_output=True, text=True, timeout=30)
    return p.returncode, p.stdout + p.stderr


def passed(code, out):
    return code == 0 and "FAIL-OPEN" not in out and "belso hiba" not in out


def check(name, cond, info=""):
    global COUNT
    COUNT += 1
    if not cond:
        FAILS.append(name)
        print(f"FAIL: {name} {info[:300]}")


BLOCK = [
    "A határidő 5-tol 7 napig tart, kérlek nézd meg.",
    "A számok 10-bol indulnak, és a jelentés holnap jön.",
    "A 3-rol szóló döntést a csapat hétfőn hozza meg.",
    "A 20-nal nagyobb értékeket külön kezeljük, köszönöm.",
    "Az 5-nel kisebb értékek kimaradnak.",
    "A 4-ert felelős kolléga holnap visszaír.",
    "A 2026-12-28-tol érvényes árlista elkészült.",
]
PASS = [
    # 40, 50, 60, 70, 80, 90: the instrumental suffix is a correct -nal / -nel (ötvennel, hatvannal)
    "Az árat 50-nel szoroztuk, a 90-nel osztható számokat pedig kihagytuk.",
    "Az autó 60-nal ment a városban, a létszám 40-nel nőtt, majd 80-nal csökkent.",
    "A 70-nel és a 150-nel számolt változat is elkészült.",
    # part numbers, names, identifiers
    "The 3-Nel release and the 747-NAL part number, reagent 4-Tol was used.",
    "A feature-10-bol és a retry-5-tol ág neve marad.",
    "A 2-es pont kész, a 3-at holnap nézem, és 10-ig minden megvan.",
    "A 429-es vagy 403-as válasz mindkettő hiba, 5-kor újra próbálom.",
    "Az 5-től 7-ig tartó időszakot a 100-tól kezdődő listával vetem össze.",
    "Nézd meg a `retry 5-tol` sort a kódban, az csak egy azonosító.",
    "A naplóban a https://pelda.hu/lista/5-tol oldal szerepel, kérlek nézd meg.",
]

for t in BLOCK:
    code, out = run(HOOK, t)
    check(f"blocks: {t[:30]}", code == 2 and "SZAM UTANI EKEZETLEN TOLDALEK" in out, out)
for t in PASS:
    code, out = run(HOOK, t)
    check(f"passes: {t[:30]}", passed(code, out), out)
code, out = run(HOOK, BLOCK[0])
check("both forms are offered where two exist", "-tól / -től" in out, out)

src = open(HOOK, encoding="utf-8").read()
if src.count(START) != 1 or src.count(END) != 1:
    check("CONTROL: the check is found in the hook", False, "markers not found")
else:
    mutant = src[:src.index(START)] + src[src.index(END):]
    tmp = tempfile.mkdtemp(prefix="numsuffix-")
    try:
        os.makedirs(os.path.join(tmp, "hooks"))
        for name in os.listdir(os.path.join(SCRIPTS, "hooks")):
            if name != "outgoing-copy-gate.py":
                os.symlink(os.path.join(SCRIPTS, "hooks", name), os.path.join(tmp, "hooks", name))
        for name in os.listdir(SCRIPTS):
            if name not in ("hooks", "__tests__"):
                os.symlink(os.path.join(SCRIPTS, name), os.path.join(tmp, name))
        mhook = os.path.join(tmp, "hooks", "outgoing-copy-gate.py")
        with open(mhook, "w", encoding="utf-8") as fh:
            fh.write(mutant)
        for t in BLOCK:
            code, out = run(mhook, t)
            check(f"CONTROL without the check it goes out: {t[:30]}", passed(code, out), out)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

print(f"{'OK' if not FAILS else 'FAIL'}: {COUNT - len(FAILS)}/{COUNT}")
sys.exit(1 if FAILS else 0)
