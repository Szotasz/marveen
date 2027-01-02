#!/usr/bin/env python3
"""MCPSENDGRANT3581: an IMAP-connector send_email (reply_to_uid + reply_to_folder) joins the email_send anchor.

Without it, an approval for a new letter also covered the same text sent as a reply to any message, and a reply to
one message also answered another. The field joins the canon only when present, so every other anchor is unchanged.
The approval gate's content_anchor is loaded from the gate itself, so this measures the hash the gate compares.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
HOOKS = os.path.join(os.path.dirname(HERE), "hooks")
sys.path.insert(0, HOOKS)


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


ext = load(os.path.join(HOOKS, "email_extract.py"), "email_extract")
gate = load(os.path.join(HOOKS, "email-approval-gate.py"), "email_approval_gate")

TOOL = "mcp__posta-info__send_email"
BASE = {"to": "anna@example.hu", "subject": "Szia", "body": "Szoveg"}
failures = []


def check(name, cond):
    if not cond:
        failures.append(name)
        print("FAIL", name)


def anchor(ti, tool=TOOL):
    env = ext.collect_email_envelope(tool, ti)
    check(f"readable {ti}", not env.get("unreadable_reason"))
    return env, gate.content_anchor(env)


plain_env, plain = anchor(BASE)
check("a plain letter has no reply_to", "reply_to" not in plain_env)
r42_env, r42 = anchor({**BASE, "reply_to_uid": 42, "reply_to_folder": "INBOX"})
check("reply_to is [folder, uid] as strings", r42_env.get("reply_to") == ["INBOX", "42"])
check("a reply has another anchor than the new letter", r42 != plain)
_, r43 = anchor({**BASE, "reply_to_uid": 43, "reply_to_folder": "INBOX"})
check("another original, another anchor", r43 != r42)
_, r42s = anchor({**BASE, "reply_to_uid": 42, "reply_to_folder": "Sent"})
check("another folder, another anchor", r42s != r42)
_, r42n = anchor({**BASE, "reply_to_uid": 42})
check("no folder reads as an empty folder", r42n != r42)
_, empty = anchor({**BASE, "reply_to_uid": "", "reply_to_folder": ""})
check("empty reply fields keep the plain anchor byte-identical", empty == plain)

# A tool on another flat path (the Gmail MCP send_email) without the field keeps its anchor too.
_, gmail = anchor(BASE, "mcp__gmail__send_email")
check("the Gmail MCP anchor is unchanged", gmail == plain)

# The harder-mail server keeps its own reading (reply_folder), the result is the same shape.
hm = ext.collect_email_envelope("mcp__harder-mail__send_mail", {**BASE, "account": "a", "reply_to_uid": 7, "reply_folder": "INBOX"})
check("harder-mail reply_to unchanged", hm.get("reply_to") == ["INBOX", "7"])

if failures:
    print(f"{len(failures)} FAILED")
    sys.exit(1)
print("OK")
