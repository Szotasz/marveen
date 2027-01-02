#!/usr/bin/env python3
"""GDRIVELOCALPATHSECRET1219 (Dani 47488 (c)): a secret's path as a mail attachment
is denied EVEN WITH a valid approval for that very letter.

Claude Code runs every PreToolUse hook on a call and one deny blocks it. So the
test runs the two hooks a main-session send_email meets, on the same payload:
  - email-approval-gate.py at level 2, with an approved, matching, in-window
    approval: it ALLOWS (and consumes the approval);
  - db-write-gate.mjs: it DENIES, with the secret-upload reason, for the main
    session and for a sub-agent alike, and the same letter with a free
    attachment passes it.
The email gate reads the attachments into its anchor (a letter with another
attachment gets another anchor), so the files are real: a .env (a secret by
name, anywhere) and a plain PDF, both in the test's tmp dir.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
REPO = os.path.dirname(SCRIPTS)
EMAIL_GATE = os.path.join(SCRIPTS, "hooks", "email-approval-gate.py")
DB_GATE = os.path.join(SCRIPTS, "hooks", "db-write-gate.mjs")
NOW_S = "CAST(strftime('%s','now') AS INTEGER)"

failed = []


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    if not ok:
        failed.append(name)


def make_store(root, level):
    store = os.path.join(root, "store")
    os.makedirs(store, exist_ok=True)
    with open(os.path.join(store, "autonomy-config.json"), "w", encoding="utf-8") as fh:
        json.dump({"version": 1, "categories": [{"key": "email_send", "label": "Email", "level": level, "locked": False}]}, fh)
    con = sqlite3.connect(os.path.join(store, "claudeclaw.db"))
    con.execute("""
      CREATE TABLE approvals (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, category TEXT NOT NULL,
        action_description TEXT NOT NULL, action_payload TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        timeout_at INTEGER, telegram_message_id INTEGER,
        requested_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
        resolved_at INTEGER, resolved_by TEXT,
        content_hash TEXT, consumed_at INTEGER)""")
    con.commit()
    con.close()
    # the email gate reads only <its own install>/store: run it from this root, scripts/ linked to the repo's
    os.symlink(SCRIPTS, os.path.join(root, "scripts"))
    return store


def approve(store, anchor):
    con = sqlite3.connect(os.path.join(store, "claudeclaw.db"))
    con.execute(
        "INSERT INTO approvals (id, agent_id, category, action_description, status,"
        " requested_at, resolved_at, resolved_by, content_hash, consumed_at)"
        f" VALUES (hex(randomblob(6)), 'marveen', 'email_send', 'Email teszt', 'approved', {NOW_S}-60, {NOW_S}, 'szabi', ?, NULL)",
        (anchor,))
    con.commit()
    con.close()


def run_email_gate(root, payload):
    gate = os.path.join(root, "scripts", "hooks", "email-approval-gate.py")
    p = subprocess.run([sys.executable, gate], input=json.dumps(payload).encode(), capture_output=True)
    return p.returncode, p.stdout.decode(), p.stderr.decode()


def run_db_gate(payload, project_dir):
    env = dict(os.environ, CLAUDE_PROJECT_DIR=project_dir)
    env.pop("CLAUDE_CONFIG_DIR", None)
    p = subprocess.run(["node", DB_GATE], input=json.dumps(payload).encode(), capture_output=True, env=env)
    out = p.stdout.decode()
    try:
        hso = json.loads(out).get("hookSpecificOutput") or {}
    except ValueError:
        hso = {}
    return p.returncode, hso


def letter(attachments):
    ti = {"to": ["a@b.hu"], "subject": "Teszt tárgy", "body": "Kedves Ügyfelünk! Törzs."}
    if attachments is not None:
        ti["attachments"] = attachments
    return {"tool_name": "mcp__server-gmail-autoauth-mcp__send_email", "cwd": REPO, "tool_input": ti}


def anchor_of(err):
    m = re.search(r"\b([0-9a-f]{64})\b", err)
    return m.group(1) if m else None


with tempfile.TemporaryDirectory() as td:
    root = os.path.realpath(td)
    store = make_store(root, level=2)
    work = os.path.join(root, "work")
    os.makedirs(work)
    secret, free = os.path.join(work, ".env"), os.path.join(work, "a.pdf")
    for f in (secret, free):
        with open(f, "w", encoding="utf-8") as fh:
            fh.write("x\n")
    payload = letter([secret])

    code, _, err = run_email_gate(root, payload)
    anchor = anchor_of(err)
    check("level 2, no approval yet: the approval gate denies and prints the anchor", code == 2 and anchor is not None,
          f"exit={code} err={err[:200]!r}")

    _, _, err_free = run_email_gate(root, letter([free]))
    check("the anchor binds the attachment: the same letter with another file has another anchor",
          anchor is not None and anchor_of(err_free) not in (None, anchor), f"{anchor} / {anchor_of(err_free)}")

    approve(store, anchor)
    code, out, err = run_email_gate(root, payload)
    check("with an approved, matching, in-window approval the approval gate ALLOWS the letter", code == 0,
          f"exit={code} out={out[:160]!r} err={err[:160]!r}")

    for who, project_dir in (("main session", REPO), ("sub-agent", os.path.join(REPO, "agents", "probe"))):
        code, hso = run_db_gate(payload, project_dir)
        check(f"{who}: db-write-gate still DENIES the secret attachment (the approval does not release it)",
              code == 0 and hso.get("permissionDecision") == "deny"
              and "GDRIVELOCALPATHSECRET1219" in str(hso.get("permissionDecisionReason", "")), f"exit={code} out={hso!r}")
        code, hso = run_db_gate(letter([free]), project_dir)
        check(f"{who}: the same letter with a free attachment passes db-write-gate", code == 0 and hso == {},
              f"exit={code} out={hso!r}")
        # a bare name gives no path-looking leaf: the hook's no-path fast exit must not let it through
        bare = dict(letter([".env"]), cwd=work)
        code, hso = run_db_gate(bare, project_dir)
        check(f"{who}: a bare '.env' attachment is denied by the hook process too (no fast exit)",
              code == 0 and hso.get("permissionDecision") == "deny", f"exit={code} out={hso!r}")

print()
if failed:
    print(f"FAILED: {len(failed)}")
    sys.exit(1)
print("all pass")
