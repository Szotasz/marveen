#!/usr/bin/env python3
"""LATEREJECT1224: the two readers of a standing permission, email-approval-gate.py
standing_authorized and credential-gate.py alias_authorized, take the owner's last
decision in the same order: the later second first, within one second a rejection,
then the later row. A request that closed unanswered decides nothing.

Both readers get the same rows and must give the same, expected answer. Hermetic: a
temp database, nothing else is read or written.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import importlib.util
import os
import shutil
import sqlite3
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
HOOKS = os.path.join(os.path.dirname(HERE), "hooks")
sys.path.insert(0, HOOKS)

ADDR = "cimzett@example.invalid"
T = 1_798_000_000
A, R, X, P = "approved", "rejected", "timeout", "pending"

# rows in insertion order: (status, resolved_at), and whether the permission is live
CASES = (
    ((), False),
    (((A, T),), True),
    (((R, T),), False),
    (((X, T),), False),
    # one second: the rejection wins, whichever row came first
    (((A, T), (R, T)), False),
    (((R, T), (A, T)), False),
    (((A, T), (R, T), (X, T)), False),
    (((X, T), (R, T), (A, T)), False),
    (((A, T), (X, T)), True),
    (((X, T), (A, T)), True),
    # different seconds: the later decision wins, whichever row came first
    (((R, T), (A, T + 1)), True),
    (((A, T + 1), (R, T)), True),
    (((A, T), (R, T + 1)), False),
    (((R, T + 1), (A, T)), False),
    # a rejection recorded on a request that had closed: its row is older, its second is the later one
    (((R, T + 5), (A, T + 3)), False),
    # asked again after it, and approved: live again
    (((R, T + 5), (A, T + 9)), True),
    (((A, T), (X, T + 1), (P, None)), True),
    (((R, T), (X, T + 1), (P, None)), False),
)

failed = []


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    if not ok:
        failed.append(name)


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HOOKS, filename))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main():
    mail = load("mail_gate", "email-approval-gate.py")
    cred = load("cred_gate", "credential-gate.py")
    anchor = mail.standing_anchor(ADDR)
    store = tempfile.mkdtemp(prefix="standing-order-")
    try:
        db = os.path.join(store, "claudeclaw.db")
        mail.DB_PATH = db
        os.environ["CREDENTIAL_GATE_STORE"] = store
        con = sqlite3.connect(db)
        con.execute("CREATE TABLE approvals (id TEXT PRIMARY KEY, category TEXT NOT NULL, status TEXT NOT NULL,"
                    " resolved_at INTEGER, content_hash TEXT)")
        for rows, live in CASES:
            con.execute("DELETE FROM approvals")
            for category in (mail.STANDING_CATEGORY, cred.ALIAS_CATEGORY):
                for n, (status, at) in enumerate(rows):
                    con.execute("INSERT INTO approvals VALUES (?, ?, ?, ?, ?)", (f"{category}-{n}", category, status, at, anchor))
            con.commit()
            got = (mail.standing_authorized(ADDR)[0], cred.alias_authorized(anchor)[0])
            name = ", ".join(f"{s}@{'-' if at is None else at - T}" for s, at in rows) or "no row"
            check(f"{name}: {'live' if live else 'not live'} for both readers", got == (live, live), f"(mail, alias)={got}")
        con.close()
    finally:
        shutil.rmtree(store, ignore_errors=True)
    print(f"\n{'ALL PASS' if not failed else f'{len(failed)} FAIL'}")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
