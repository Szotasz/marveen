#!/usr/bin/env python3
"""sender_check: a reply's subject inherited word for word from the thread is not copy-audited.

A reply keeps the customer's own subject ("Re: Request for quotation – ..."),
and the en dash in it made the sender refuse the letter (measured 2026-12-11 on
two real replies). The sender now passes `inherited_subjects` (the subjects of
the messages already in the thread, read from the mail server), and the copy
check lifts only the dash rules for the inherited part of such a subject (names and accents still apply). A subject of our
own, a changed inherited subject, and the body are audited as before. A refusal
says where the problem is: [TARGY], [TORZS].

Every case runs the SHIPPED sender_check.py as a CLI (JSON letter on stdin) from
a disposable copy of scripts/hooks + scripts/lib with its own store/ at
email_send level 3, so only the copy check decides.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
failed = []
EN = "–"


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    if not ok:
        failed.append(name)


def make_project(td, rules=None):
    root = os.path.realpath(os.path.join(td, "proj"))
    skip = shutil.ignore_patterns("__pycache__")
    for d in ("hooks", "lib"):
        shutil.copytree(os.path.join(SCRIPTS, d), os.path.join(root, "scripts", d), ignore=skip)
    os.makedirs(os.path.join(root, "store"))
    with open(os.path.join(root, "store", "autonomy-config.json"), "w", encoding="utf-8") as fh:
        json.dump({"version": 1, "categories": [{"key": "email_send", "level": 3}]}, fh)
    with open(os.path.join(root, "store", "outgoing-copy-gate-rules.json"), "w", encoding="utf-8") as fh:
        json.dump(rules or {"names": []}, fh)
    return root


def run(root, subject, body="Hello Lars,\n\nthank you for your request. The kit fits the Valtra T193.\n\nBest regards,\nAron",
        inherited=None):
    letter = {"to": ["lars@example.org"], "cc": [], "text": subject + "\n" + body, "render": "",
              "raw_to": "lars@example.org", "raw_cc": None, "explicit_to": ["lars@example.org"], "explicit_cc": [],
              "default_cc": []}
    if inherited is not None:
        letter["inherited_subjects"] = inherited
    p = subprocess.run([sys.executable, os.path.join(root, "scripts", "hooks", "sender_check.py")],
                       input=json.dumps(letter), capture_output=True, text=True, timeout=60, cwd=root)
    return p.returncode, p.stderr


def main():
    td = tempfile.mkdtemp(prefix="sc-inherited-")
    try:
        root = make_project(td)
        orig = f"Request for quotation {EN} AgOpenGPS system for Valtra T193"

        rc, err = run(root, f"Re: {orig}", inherited=[orig])
        check("inherited: 'Re: ' + the customer's subject with an en dash passes", rc == 0, err[-300:])
        rc, err = run(root, f"RE: {orig}", inherited=[orig])
        check("inherited: 'RE: ' prefix passes", rc == 0, err[-300:])
        rc, err = run(root, f"AW: {orig}", inherited=[orig])
        check("inherited: 'AW: ' prefix passes", rc == 0, err[-300:])
        rc, err = run(root, f"Re: {orig}", inherited=["Something else", f"Re: {orig}", orig])
        check("inherited: the matching subject is found among several", rc == 0, err[-300:])
        rc, err = run(root, f"Re: {orig}", inherited=[f"Re: {orig}"])
        check("inherited: the thread's own 'Re: ...' subject kept as is passes", rc == 0, err[-300:])

        rc, err = run(root, f"Re: {orig}")
        check("no inherited_subjects (an old caller): refused as before", rc == 3 and "GONDOLATJEL" in err, err[-300:])
        rc, err = run(root, f"Offer {EN} Valtra T193", inherited=[orig])
        check("our own new subject with an en dash: refused, located [TARGY]",
              rc == 3 and "[TARGY]" in err and "GONDOLATJEL" in err, err[-300:])
        rc, err = run(root, f"Re: {orig} (updated)", inherited=[orig])
        check("a changed inherited subject: refused", rc == 3 and "[TARGY]" in err, err[-300:])
        rc, err = run(root, f"Re: New {EN} {orig}", inherited=[orig])
        check("words of ours before the inherited subject: refused", rc == 3 and "[TARGY]" in err, err[-300:])
        rc, err = run(root, orig, inherited=[orig])
        check("the inherited subject without a reply prefix: audited (refused)", rc == 3, err[-300:])
        rc, err = run(root, f"Re: {orig}", body=f"Hello Lars,\n\nthe kit {EN} as discussed {EN} fits.\n\nAron",
                      inherited=[orig])
        check("an en dash in the body: refused, located [TORZS], the exemption named",
              rc == 3 and "[TORZS]" in err and "[TARGY" not in err and "orokolt" in err, err[-400:])
        rc, err = run(root, f"Re: {orig}", body="Hello Lars,\n\nthe kit — fits.\n\nAron", inherited=[orig])
        check("an em dash in the body: still refused", rc == 3 and "[TORZS]" in err, err[-300:])

        # security review: the field must be a list of strings (a string would exempt every single character)
        rc, err = run(root, "Re: —", inherited="—")
        check("inherited_subjects as a string: refused (fail-closed)", rc == 3 and "szoveg-lista" in err, err[-300:])
        rc, err = run(root, "Re: —", inherited={"—": 1})
        check("inherited_subjects as a dict: refused", rc == 3 and "szoveg-lista" in err, err[-300:])
        rc, err = run(root, f"Re: {orig}", inherited=[orig, 5])
        check("inherited_subjects with a non-string element: refused", rc == 3 and "szoveg-lista" in err, err[-300:])
        em = "Kit — Valtra T193"
        rc, err = run(root, f"Re: {em}", inherited=[em])
        check("an em dash inherited verbatim: the dash rule is lifted, passes", rc == 0, err[-300:])
        rc, err = run(root, f"Re: Kit -- Valtra", inherited=["Kit -- Valtra"])
        check("' -- ' inherited verbatim: passes", rc == 0, err[-300:])

        # only the dash rules are lifted: a name rule still applies to the inherited subject
        root2 = make_project(os.path.join(td, "nevek"), rules={"bad_name_patterns": ["Agopengps"],
                                                                "correction": "AgOpenGPS"})
        bad = f"Agopengps kit {EN} Valtra"
        rc, err = run(root2, f"Re: {bad}", inherited=[bad])
        check("a wrong name in the inherited subject: still refused ([TARGY], HELYTELEN NEV)",
              rc == 3 and "HELYTELEN NEV" in err and "[TARGY]" in err, err[-300:])
        rc, err = run(root2, f"Re: {orig}", inherited=[orig])
        check("the same project, a clean inherited subject: passes", rc == 0, err[-300:])
    finally:
        shutil.rmtree(td, ignore_errors=True)
    print("ALL PASS" if not failed else f"FAILED: {len(failed)}")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
