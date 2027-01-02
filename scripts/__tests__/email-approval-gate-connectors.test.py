"""CONNMAILGATE1224: the connectors.hu letter senders and the `raw` field at the main agent's two mail gates.

  - icloud_mail_send_message and send_outlook_message (any server, any prefix) and a send_message on a server
    with "mail" in its name are letters: denied at level 1, the approval loop at level 2, a pass at level 3.
  - the anchor and the owner's summary cover what the flat fields do not: attach_from, bodyType,
    saveToSentItems, the sending tool. A field outside the tool's schema is refused.
  - no recipient: denied at level 3 too, for these tools only.
  - a `raw` field (any case, empty too) on a send or a draft is denied at every level, by both gates, with
    readable fields beside it as well; without it every verdict stays.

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
NOW_S = "CAST(strftime('%s','now') AS INTEGER)"

failed = []


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    if not ok:
        failed.append(name)


def make_root(root, level, owner_cc=None):
    """A tmp install: the gate takes its store from its own path (ENVRELAXGATE1104)."""
    store = os.path.join(root, "store")
    os.makedirs(store)
    os.symlink(SCRIPTS, os.path.join(root, "scripts"))
    with open(os.path.join(store, "autonomy-config.json"), "w", encoding="utf-8") as fh:
        json.dump({"version": 1, "categories": [
            {"key": "email_send", "label": "Email", "level": level, "locked": False}]}, fh)
    if owner_cc:
        with open(os.path.join(root, ".env"), "w", encoding="utf-8") as fh:
            fh.write(f"MAIL_OWNER_CC={owner_cc}\n")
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
    return root


def gate(root, tool, tool_input, script="email-approval-gate.py"):
    proc = subprocess.run([sys.executable, os.path.join(root, "scripts", "hooks", script)],
                          input=json.dumps({"tool_name": tool, "tool_input": tool_input}).encode(),
                          capture_output=True)
    return proc.returncode, proc.stdout.decode(), proc.stderr.decode()


def copy_gate(root, tool, tool_input):
    return gate(root, tool, tool_input, "outgoing-copy-gate.py")


def anchor_of(err):
    m = re.search(r"\b([0-9a-f]{64})\b", err)
    return m.group(1) if m else None


def approve(root, anchor):
    con = sqlite3.connect(os.path.join(root, "store", "claudeclaw.db"))
    con.execute(
        "INSERT INTO approvals (id, agent_id, category, action_description, status,"
        " requested_at, resolved_at, resolved_by, content_hash, consumed_at)"
        " VALUES (hex(randomblob(6)), 'main', 'email_send', 'Email teszt', 'approved',"
        f" {NOW_S}-60, {NOW_S}, 'owner', ?, NULL)", (anchor,))
    con.commit()
    con.close()


ICLOUD = "mcp__connectors__icloud_mail_send_message"
OUTLOOK = "mcp__connectors__microsoft_send_outlook_message"
BARE = "mcp__icloud-mail__send_message"
GMAIL_RAW = "mcp__connectors__google_workspace_send_gmail_message"
FLAT = "mcp__gmail__send_email"
SENDERS = (ICLOUD, OUTLOOK, BARE, "mcp__irodai__send_outlook_message", "mcp__plugin_mail_x__send_message")


def letter(**extra):
    return {"to": ["a@example.com"], "subject": "Teszt tárgy", "body": "Kedves Ügyfelünk! Ez a levél törzse.", **extra}


with tempfile.TemporaryDirectory() as td:
    L1, L2, L3 = (make_root(os.path.join(td, f"l{n}"), n) for n in (1, 2, 3))

    # --- the levels -----------------------------------------------------------
    for tool in SENDERS:
        code, _, err = gate(L1, tool, letter())
        check(f"level 1: {tool} denied", code == 2 and "szint 1" in err, f"exit={code} {err[:160]!r}")
        code, _, err = gate(L3, tool, letter())
        check(f"level 3: {tool} passes", code == 0, f"exit={code} {err[:160]!r}")
        code, _, err = gate(L2, tool, letter())
        anchor = anchor_of(err)
        check(f"level 2: {tool} denied with an anchor, naming the tool and the recipient",
              code == 2 and "NINCS jovahagyas" in err and anchor and tool in err and "a@example.com" in err,
              f"exit={code} {err[:240]!r}")
        approve(L2, anchor)
        code, out, err = gate(L2, tool, letter())
        check(f"level 2: {tool} passes with its approval", code == 0 and "felhasznalva" in out, f"exit={code} {err[:160]!r}")
    for tool in ("mcp__slack__send_message", "mcp__connectors__send_message", "mcp__icloud-mail__search_messages"):
        code, _, err = gate(L1, tool, letter())
        check(f"level 1: {tool} is no letter", code == 0, f"exit={code} {err[:160]!r}")

    # --- the anchor covers what changes the letter ------------------------------
    FRESH = make_root(os.path.join(td, "fresh"), 2)  # no approval here, so every letter gets its anchor

    def anchor_for(tool, tool_input):
        code, _, err = gate(FRESH, tool, tool_input)
        return anchor_of(err) if code == 2 and "NINCS jovahagyas" in err else None

    ATTACH = {"folder": "INBOX", "uid": 12, "parts": ["2"]}
    variants = {
        "icloud plain": (ICLOUD, letter()),
        "icloud attach": (ICLOUD, letter(attach_from=ATTACH)),
        "icloud attach, other uid": (ICLOUD, letter(attach_from={**ATTACH, "uid": 13})),
        "icloud attach, other folder": (ICLOUD, letter(attach_from={**ATTACH, "folder": "Archive"})),
        "icloud attach, other part": (ICLOUD, letter(attach_from={**ATTACH, "parts": ["3"]})),
        "icloud attach, every part": (ICLOUD, letter(attach_from={"folder": "INBOX", "uid": 12})),
        "icloud attach, no part": (ICLOUD, letter(attach_from={**ATTACH, "parts": []})),
        "the same letter by the bare tool": (BARE, letter()),
        "outlook plain": (OUTLOOK, letter()),
        "outlook html": (OUTLOOK, letter(bodyType="HTML")),
        "outlook not saved": (OUTLOOK, letter(saveToSentItems=False)),
        "outlook with bcc": (OUTLOOK, letter(bcc=["b@example.com"])),
    }
    anchors = {name: anchor_for(*call) for name, call in variants.items()}
    check("every variant is anchorable", all(anchors.values()), str([k for k, v in anchors.items() if not v]))
    check("no two variants share an anchor", len(set(anchors.values())) == len(anchors), str(anchors))
    check("a server default spelled out is the same letter",
          anchor_for(OUTLOOK, letter(bodyType="Text", saveToSentItems=True)) == anchors["outlook plain"]
          and anchor_for(ICLOUD, letter(attach_from={"uid": 12})) == anchors["icloud attach, every part"])

    _, _, err = gate(L2, ICLOUD, letter(attach_from=ATTACH))
    check("the owner's text says an existing letter's attachment goes on, unseen by the gate",
          "MEGLEVO level melleklete megy tovabb" in err and "a kapu NEM latta" in err
          and '"uid": "12"' in err, f"{err[:600]!r}")
    _, _, err = gate(L2, OUTLOOK, letter(bodyType="HTML", saveToSentItems=False))
    check("the owner's text shows bodyType and saveToSentItems",
          "Formatum: HTML" in err and "NEM kerul az elkuldott elemek koze" in err, f"{err[:600]!r}")

    # --- refused fields: at level 2 no anchor is given, level 3 does not send either --------------
    REFUSED = {
        "an unknown field": (ICLOUD, letter(headers={"X": "1"}), "nem ismert mezo"),
        "bcc, which the iCloud sender does not have": (ICLOUD, letter(bcc=["b@example.com"]), "nem ismert mezo"),
        "attach_from on the Outlook sender": (OUTLOOK, letter(attach_from=ATTACH), "nem ismert mezo"),
        "another server's recipient field": (BARE, {"recipients": ["a@example.com"], "body": "Szöveg."}, "nincs cimzett"),
        "a key in another case": (ICLOUD, letter(CC=["b@example.com"]), "nem ismert mezo"),
        "no recipient": (ICLOUD, {"subject": "T", "body": "Szöveg."}, "nincs cimzett"),
        "an empty recipient list": (OUTLOOK, letter(to=[]), "nincs cimzett"),
        "a blank recipient": (OUTLOOK, letter(to=[" "]), "nincs cimzett"),
        "attach_from as text": (ICLOUD, letter(attach_from="12"), "attach_from"),
        "attach_from with an unknown key": (ICLOUD, letter(attach_from={**ATTACH, "url": "x"}), "attach_from"),
        "attach_from without uid": (ICLOUD, letter(attach_from={"folder": "INBOX"}), "attach_from uid"),
        "attach_from with a true uid": (ICLOUD, letter(attach_from={"uid": True}), "attach_from uid"),
        "attach_from with parts as text": (ICLOUD, letter(attach_from={"uid": 1, "parts": "2"}), "attach_from parts"),
        "attach_from with a list folder": (ICLOUD, letter(attach_from={"uid": 1, "folder": ["x"]}), "attach_from folder"),
        "an unknown bodyType": (OUTLOOK, letter(bodyType="html"), "bodyType"),
        "saveToSentItems as text": (OUTLOOK, letter(saveToSentItems="false"), "saveToSentItems"),
    }
    for name, (tool, tool_input, word) in REFUSED.items():
        for root, level in ((L2, 2), (L3, 3)):
            code, _, err = gate(root, tool, tool_input)
            check(f"level {level}: {name} is refused",
                  code == 2 and word in err and "NINCS jovahagyas" not in err, f"exit={code} {err[:240]!r}")
    code, _, err = gate(L3, FLAT, {"subject": "T", "body": "Szöveg.", "headers": "x"})
    check("level 3: today's senders keep their pass without a recipient check", code == 0, f"exit={code} {err[:160]!r}")

    # --- MAIL_OWNER_CC covers the new senders --------------------------------------
    OWN = make_root(os.path.join(td, "own"), 3, owner_cc="owner@example.com")
    code, _, err = gate(OWN, OUTLOOK, letter())
    check("the owner's missing copy denies", code == 2 and "gazda masolata" in err, f"exit={code} {err[:160]!r}")
    code, _, err = gate(OWN, OUTLOOK, letter(cc=["owner@example.com"]))
    check("the owner in cc passes", code == 0, f"exit={code} {err[:160]!r}")

    # --- the raw field ---------------------------------------------------------------
    RAW = "VGVzenQ="
    raw_inputs = {
        "raw alone": {"raw": RAW},
        "raw beside readable fields": letter(raw=RAW),
        "an empty raw": letter(raw=""),
        "a null raw": letter(raw=None),
        "RAW": letter(RAW=RAW),
    }
    raw_tools = (GMAIL_RAW, FLAT, ICLOUD, OUTLOOK, "mcp__gmail__draft_email", "mcp__gmail__update_draft",
                 "mcp__claude_ai_Gmail__reply", "mcp__gmail__send_draft")
    for tool in raw_tools:
        for name, tool_input in raw_inputs.items():
            verdicts = [gate(root, tool, tool_input) for root in (L1, L2, L3)]
            # send_draft has no text of ours: the copy gate never audited it, the approval gate does the denying.
            if not tool.endswith("send_draft"):
                verdicts.append(copy_gate(L3, tool, tool_input))
            check(f"{tool}, {name}: denied at every level and by the copy gate",
                  all(c == 2 and "raw mezo" in e for c, _, e in verdicts), str([(c, e[:90]) for c, _, e in verdicts]))
    # an approval for the visible fields does not carry the raw one
    code, _, err = gate(L2, FLAT, letter())
    approve(L2, anchor_of(err))
    code, _, err = gate(L2, FLAT, letter(raw=RAW))
    check("an approved letter with raw added is still denied", code == 2 and "raw mezo" in err, f"exit={code} {err[:160]!r}")
    code, out, err = gate(L2, FLAT, letter())
    check("...and its approval is unused", code == 0 and "felhasznalva" in out, f"exit={code} {err[:160]!r}")

    MUX, EMAIL = "mcp__google-workspace__manage_email", "mcp__email__messages"
    for tool, op, denied in ((MUX, {"operation": "send"}, True), (MUX, {"operation": "send", "draft": True}, True),
                             (MUX, {"operation": "draft"}, True), (MUX, {}, True), (MUX, {"operation": "search"}, False),
                             (EMAIL, {"action": "new"}, True), (EMAIL, {"action": "compose"}, True),
                             (EMAIL, {"action": "read"}, False)):
        for which in (gate, copy_gate):
            code, _, err = which(L3, tool, letter(raw=RAW, **op))
            ok = (code == 2 and "raw mezo" in err) if denied else code == 0
            check(f"{which.__name__}: {tool.split('__')[-1]} {op} with raw {'denied' if denied else 'passes (a read)'}",
                  ok, f"exit={code} {err[:160]!r}")

    # --- without raw every verdict stays ------------------------------------------------
    for tool in (FLAT, "mcp__gmail__draft_email", "mcp__claude_ai_Gmail__send_message", ICLOUD, OUTLOOK, BARE):
        for which in (gate, copy_gate):
            code, _, err = which(L3, tool, letter())
            check(f"{which.__name__}: {tool} without raw passes at level 3", code == 0, f"exit={code} {err[:200]!r}")
    code, _, err = gate(L3, "mcp__slack__send_message", {"text": "x", "raw": RAW})
    check("raw on a tool that is no letter is none of this gate's business", code == 0, f"exit={code} {err[:160]!r}")

    # --- the copy gate audits the new senders' text ----------------------------------------
    for tool in (ICLOUD, OUTLOOK, BARE):
        code, _, err = copy_gate(L3, tool, letter(body="Kedves Ügyfelünk! Ez egy mondat \u2014 gondolatjellel."))
        check(f"copy gate: {tool} text is audited", code == 2, f"exit={code} {err[:160]!r}")

print(f"\n{'FAILED: ' + str(len(failed)) if failed else 'All tests passed.'}")
sys.exit(1 if failed else 0)
