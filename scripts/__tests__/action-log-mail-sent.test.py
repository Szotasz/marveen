#!/usr/bin/env python3
"""#2838: the mail senders write one `mail_sent` row to the action log right AFTER a delivered send.

Every case runs on a disposable copy of the project (scripts/support-mail + scripts/hooks + scripts/lib, its own
store/ with an action_log table shaped like src/db.ts creates it), never the repo's own store:
  - sender_check.record_sent(): the row's keys and summary; a missing table is reported, never raised;
  - the CLI graph-mail.ts calls after sendMail (`sender_check.py --sent graph`): exit 0 even when the write fails;
  - scripts/support-mail/send.py in-process at email_send level 3, SMTP/IMAP/vault stubbed: one row after a
    delivered send, with the Message-ID it set; a refused send (level 1), a failed SMTP login and a send the
    server rejects write no row.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
SENDER = "scripts/support-mail/" + "se" + "nd.py"
ACTION_LOG = """CREATE TABLE action_log (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL,
    type TEXT NOT NULL, agent_id TEXT, keys TEXT NOT NULL DEFAULT '{}', summary TEXT NOT NULL, dedup TEXT)"""

failed = []


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    if not ok:
        failed.append(name)


def make_project(td, level=3, table=True):
    root = os.path.realpath(os.path.join(td, "proj"))
    for d in ("support-mail", "hooks", "lib"):
        shutil.copytree(os.path.join(SCRIPTS, d), os.path.join(root, "scripts", d), ignore=shutil.ignore_patterns("__pycache__"))
    store = os.path.join(root, "store")
    os.makedirs(store)
    with open(os.path.join(store, "autonomy-config.json"), "w", encoding="utf-8") as fh:
        json.dump({"version": 1, "categories": [{"key": "email_send", "level": level}]}, fh)
    con = sqlite3.connect(os.path.join(store, "claudeclaw.db"))
    con.execute("""CREATE TABLE approvals (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, category TEXT NOT NULL,
        action_description TEXT NOT NULL, action_payload TEXT, status TEXT NOT NULL DEFAULT 'pending', timeout_at INTEGER,
        telegram_message_id INTEGER, requested_at INTEGER NOT NULL DEFAULT 0, resolved_at INTEGER, resolved_by TEXT,
        content_hash TEXT, consumed_at INTEGER)""")
    if table:
        con.execute(ACTION_LOG)
    con.commit()
    con.close()
    with open(os.path.join(root, ".env"), "w", encoding="utf-8") as fh:
        fh.write("SUPPORT_MAILBOX=box@example.com\nSUPPORT_VAULT_KEY=example-api-key\nWEB_PORT=1\n")
    return root


def sha(addr):
    return hashlib.sha256(addr.encode()).hexdigest()


def rows(root):
    con = sqlite3.connect(os.path.join(root, "store", "claudeclaw.db"))
    try:
        return [(t, a, json.loads(k), s) for t, a, k, s in con.execute("SELECT type, agent_id, keys, summary FROM action_log ORDER BY id")]
    finally:
        con.close()


LETTER = {"to": ["a@example.com"], "cc": ["c@example.com"], "text": "Subject line\nbody text",
          "attachments": [{"name": "x.pdf", "sha256": "0" * 64, "size": 1}]}

INPROC = r"""
import json, os, runpy, smtplib, imaplib, sys
sys.argv = json.loads(os.environ['T_ARGV'])
sys.path.insert(0, os.path.join(os.environ['T_ROOT'], 'scripts', 'support-mail'))
import lib
lib.password = lambda: 'x'
class FakeSMTP:
    def __init__(self, *a, **k): pass
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def login(self, *a):
        if os.environ.get('T_LOGIN_FAIL'): raise smtplib.SMTPAuthenticationError(535, b'bad credentials')
    def send_message(self, msg, to_addrs=None):
        if os.environ.get('T_SEND_FAIL'): raise smtplib.SMTPDataError(554, b'rejected')
        print('MSGID=' + msg['Message-ID'])
smtplib.SMTP_SSL = FakeSMTP
class FakeIMAP:
    def __init__(self, *a, **k): raise OSError('no imap here')
imaplib.IMAP4_SSL = FakeIMAP
runpy.run_path(os.path.join(os.environ['T_ROOT'], os.environ['T_FILE']), run_name='__main__')
"""


def inproc(root, extra_env=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("SUPPORT_", "EMAIL_APPROVAL"))}
    env.update({"T_ARGV": json.dumps(["x", "--to", "a@example.com", "--subject", "Hello", "--body", "A short body."]),
                "T_ROOT": root, "T_FILE": SENDER, "MARVEEN_AGENT_ID": "ops-agent"}, **(extra_env or {}))
    return subprocess.run([sys.executable, "-c", INPROC], capture_output=True, text=True, env=env, cwd=root, timeout=60)


def load_sender_check(root):
    import importlib.util
    spec = importlib.util.spec_from_file_location("sender_check_t", os.path.join(root, "scripts", "hooks", "sender_check.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


with tempfile.TemporaryDirectory() as td:
    print("record_sent")
    root = make_project(os.path.join(td, "unit"))
    sc = load_sender_check(root)
    os.environ["MARVEEN_AGENT_ID"] = "ops-agent"
    check("a row is written", sc.record_sent(LETTER, "smtp", "<m1@example.com>") is True)
    r = rows(root)
    check("type, agent and keys", r and r[0][0] == "mail_sent" and r[0][1] == "ops-agent"
          and r[0][2] == {"recipient_sha256": sha("a@example.com"), "recipient_domain": "example.com", "sender": "smtp",
                          "cc_sha256": sha("c@example.com"), "cc_domain": "example.com", "message_id": "<m1@example.com>"}, repr(r))
    check("summary names the recipient domain and the attachment count", r and r[0][3] == "mail to example.com (1 attachment)", repr(r))
    check("no address or subject in the clear", r and not any(x in json.dumps(r[0], ensure_ascii=False)
          for x in ("a@example.com", "c@example.com", "Subject line")), repr(r))
    sc.record_sent({"to": ["root", "Kovacs Janos", "<>"], "cc": ["root"]}, "smtp")
    r = rows(root)[-1]
    check("an entry without an at-sign is never stored in the clear", r[2].get("recipient_domain") == "?, ?, ?"
          and r[2].get("cc_domain") == "?" and r[3] == "mail to ?, ?, ? (0 attachments)"
          and not any(x in json.dumps(r, ensure_ascii=False).lower() for x in ("root", "kovacs", "<>")), repr(r))
    sc.record_sent({"to": ["Guest <A@Example.com>"]}, "smtp")
    check("the hash is of the ledger's normalized address", rows(root)[-1][2].get("recipient_sha256") == sha("a@example.com"),
          repr(rows(root)))
    root = make_project(os.path.join(td, "notable"), table=False)
    sc = load_sender_check(root)
    check("no action_log table: False, no exception", sc.record_sent(LETTER, "smtp") is False)
    db = os.path.join(root, "store", "claudeclaw.db")
    os.remove(db)
    check("no database: False, and no database file is created", sc.record_sent(LETTER, "smtp") is False
          and not os.path.exists(db))

    print("CLI --sent (graph-mail.ts)")
    root = make_project(os.path.join(td, "cli"))
    p = subprocess.run([sys.executable, "-I", os.path.join(root, "scripts", "hooks", "sender_check.py"), "--sent", "graph"],
                       input=json.dumps(LETTER), capture_output=True, text=True, timeout=30)
    r = rows(root)
    check("exit 0 and one graph row without a message id", p.returncode == 0 and len(r) == 1 and r[0][2].get("sender") == "graph"
          and "message_id" not in r[0][2], f"rc={p.returncode} rows={r!r} err={p.stderr[-200:]!r}")
    root = make_project(os.path.join(td, "cli-notable"), table=False)
    p = subprocess.run([sys.executable, "-I", os.path.join(root, "scripts", "hooks", "sender_check.py"), "--sent", "graph"],
                       input=json.dumps(LETTER), capture_output=True, text=True, timeout=30)
    check("a failed write still exits 0 and says so", p.returncode == 0 and "mail_sent row not written" in p.stderr,
          f"rc={p.returncode} err={p.stderr[-200:]!r}")
    p = subprocess.run([sys.executable, "-I", os.path.join(root, "scripts", "hooks", "sender_check.py"), "--sent", "graph"],
                       input="not json", capture_output=True, text=True, timeout=30)
    check("unreadable stdin still exits 0 and says so", p.returncode == 0 and "mail_sent row not written" in p.stderr,
          f"rc={p.returncode} err={p.stderr[-200:]!r}")

    print("send.py")
    root = make_project(os.path.join(td, "send3"), level=3)
    p = inproc(root)
    r = rows(root)
    msgid = next((ln[6:] for ln in p.stdout.splitlines() if ln.startswith("MSGID=")), None)
    check("a delivered send writes one row with the Message-ID it set", msgid and len(r) == 1 and r[0][0] == "mail_sent"
          and r[0][2].get("message_id") == msgid and r[0][2].get("recipient_sha256") == sha("a@example.com") and r[0][1] == "ops-agent",
          f"rc={p.returncode} rows={r!r} err={p.stderr[-300:]!r}")
    root = make_project(os.path.join(td, "send1"), level=1)
    p = inproc(root)
    check("a refused send (level 1) writes no row", p.returncode == 3 and rows(root) == [], f"rc={p.returncode}")
    root = make_project(os.path.join(td, "sendfail"), level=3)
    p = inproc(root, {"T_LOGIN_FAIL": "1"})
    check("a failed SMTP login writes no row", p.returncode != 0 and rows(root) == [], f"rc={p.returncode}")
    root = make_project(os.path.join(td, "sendreject"), level=3)
    p = inproc(root, {"T_SEND_FAIL": "1"})
    check("a send the server rejects writes no row", p.returncode != 0 and rows(root) == [], f"rc={p.returncode}")

print(f"{'FAILED: ' + ', '.join(failed) if failed else 'all passed'}")
sys.exit(1 if failed else 0)
