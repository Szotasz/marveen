#!/usr/bin/env python3
"""calendar-invite-gate.py: calendar invites and Drive sharing need a one-shot owner approval.

Branches proven (Marveen 20966/20971):
  - create with no attendees passes without approval; with attendees it is denied;
  - an approved row with the gate's anchor AND its summary block in the
    description AND the canonical call as payload passes ONCE; the second call is
    denied (consumed);
  - another input under the same approval, a description without the summary
    block, a different payload, an expired, a pending or a wrong-category row
    all deny;
  - each of the 17 write tools is denied without approval; read-only names pass;
    an unknown name is denied; a DENIED_TOOLS name (cocal create-events) is
    denied even with a matching approval, and nothing is consumed;
  - every write op's summary names its notification default; an approval
    revoked between the lookup and the consume is not consumed;
  - FAIL-CLOSED: missing DB, unparsable stdin, non-dict input, no tool_name.

Run: python3 <thisfile> [<scripts-dir>]   Exit 0 = all pass. The optional
argument runs the suite against another scripts/ tree (mutant runs).
"""
import hashlib
import http.server
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.dirname(HERE)
NOW_S = "CAST(strftime('%s','now') AS INTEGER)"

failed = []


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    if not ok:
        failed.append(name)


def make_root(td, db=True):
    """A tmp install: <root>/scripts links to the scripts tree under test, so
    the gate (root from abspath, not realpath) reads <root>/store."""
    os.makedirs(os.path.join(td, "store"), exist_ok=True)
    os.symlink(SCRIPTS, os.path.join(td, "scripts"))
    if db:
        con = sqlite3.connect(os.path.join(td, "store", "claudeclaw.db"))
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
    return td


def run(root, payload, raw=None, env=None):
    gate = os.path.join(root, "scripts", "hooks", "calendar-invite-gate.py")
    data = raw if raw is not None else json.dumps(payload).encode()
    # The main-session marker never leaks in from the shell that runs this suite (GCALAUTONOMY1219).
    if env is None:
        env = {k: v for k, v in os.environ.items() if k != "MARVEEN_MAIN_SESSION_ID"}
    p = subprocess.run([sys.executable, "-I", "-S", gate], input=data, capture_output=True, env=env)
    return p.returncode, p.stdout.decode(), p.stderr.decode()


def call(tool, ti):
    return {"tool_name": tool, "tool_input": ti}


def main_env():
    """The main session's environment: its marker set to the default MAIN_AGENT_ID (no .env in a tmp install)."""
    e = {k: v for k, v in os.environ.items() if k != "MARVEEN_MAIN_SESSION_ID"}
    e["MARVEEN_MAIN_SESSION_ID"] = "marveen"
    return e


def run_main(root, payload):
    """A call from the main session: its marker and the install root as the hook's cwd."""
    return run(root, dict(payload, cwd=root), env=main_env())


def parse_deny(err):
    anchor = re.search(r"Horgony[^:]*: ([0-9a-f]{64})", err)
    block = re.search(r"(\[NAPTAR-KAPU OSSZEFOGLALO\].*?\[/NAPTAR-KAPU OSSZEFOGLALO\])", err, re.S)
    canon = re.search(r"Kanonikus JSON[^\n]*\n([^\n]*)\n", err)
    return (anchor.group(1) if anchor else None, block.group(1) if block else None,
            canon.group(1) if canon else None)


def approve(root, anchor, description, payload, category="calendar_invite", status="approved", resolved_ago=0):
    con = sqlite3.connect(os.path.join(root, "store", "claudeclaw.db"))
    con.execute(
        "INSERT INTO approvals (id, agent_id, category, action_description, action_payload, status,"
        " requested_at, resolved_at, resolved_by, content_hash)"
        f" VALUES (hex(randomblob(6)), 'uzemelteto', ?, ?, ?, ?, {NOW_S}-?-60,"
        f" CASE WHEN ?='pending' THEN NULL ELSE {NOW_S}-? END, 'owner', ?)",
        (category, description, payload, status, resolved_ago, status, resolved_ago, anchor))
    con.commit()
    con.close()


def unconsumed(root):
    con = sqlite3.connect(os.path.join(root, "store", "claudeclaw.db"))
    n = con.execute("SELECT COUNT(*) FROM approvals WHERE status='approved' AND consumed_at IS NULL").fetchone()[0]
    con.close()
    return n


NEW_CREATE = "mcp__calendar-google__create_event"
INVITE = {"summary": "Megbeszélés", "startTime": "2026-12-02T10:00:00", "endTime": "2026-12-02T11:00:00",
          "attendees": [{"email": "vendeg@pelda.hu"}]}

WRITE_CALLS = [
    ("mcp__google-drive__createCalendarEvent", {"summary": "x", "attendees": ["a@pelda.hu"],
                                                "start": {"dateTime": "2026-12-02T10:00:00"}}),
    ("mcp__google-drive__updateCalendarEvent", {"eventId": "e1", "summary": "y"}),
    ("mcp__google-drive__deleteCalendarEvent", {"eventId": "e1", "sendUpdates": "all"}),
    ("mcp__google-drive__shareFile", {"fileId": "f1", "emailAddress": "a@pelda.hu", "role": "reader"}),
    ("mcp__google-drive__addPermission", {"fileId": "f1", "type": "user", "emailAddress": "a@pelda.hu", "role": "writer"}),
    ("mcp__google-drive__updatePermission", {"fileId": "f1", "permissionId": "p1", "role": "writer"}),
    ("mcp__google-drive__removePermission", {"fileId": "f1", "permissionId": "p1"}),
    ("mcp__calendar-google__create_event", INVITE),
    ("mcp__calendar-google__update_event", {"eventId": "e1", "startTime": "2026-12-03T10:00:00"}),
    ("mcp__calendar-google__delete_event", {"eventId": "e1"}),
    ("mcp__calendar-google__respond_to_event", {"eventId": "e1", "responseStatus": "accepted"}),
    ("mcp__drive-google__request_access", {"fileId": "f1", "role": "reader", "emailMessage": "Kérem"}),
]

with tempfile.TemporaryDirectory() as td:
    root = make_root(os.path.join(td, "main"))

    for name, ti in (("old, no attendees field", call("mcp__google-drive__createCalendarEvent", {"summary": "Saját"})),
                     ("new, attendees []", call(NEW_CREATE, {"summary": "Saját", "attendees": []})),
                     ("new, attendeeEmails null", call(NEW_CREATE, {"summary": "Saját", "attendeeEmails": None})),
                     ("new, calendarId primary", call(NEW_CREATE, {"summary": "Saját", "calendarId": "primary"}))):
        code, out, err = run_main(root, ti)
        check(f"create with no attendees ({name}), main session -> allowed, no approval", code == 0 and not err, f"exit={code} err={err[:200]!r}")
        # GCALSUBNOATT1219 (Marveen 105103): outside the main session the plain event follows the level (here 2).
        code, out, err = run(root, ti)
        check(f"create with no attendees ({name}), no main marker -> DENIED, approval asked", code == 2 and "horgony:" in err, f"exit={code} err={err[:200]!r}")
    plain = call(NEW_CREATE, {"summary": "Saját"})
    sub_dir = os.path.join(root, "agents", "helper")
    for name, payload, env in (("marker, sub-agent cwd", dict(plain, cwd=sub_dir), main_env()),
                               ("marker, no cwd", plain, main_env()),
                               ("another agent's marker, root cwd", dict(plain, cwd=root),
                                dict(main_env(), MARVEEN_MAIN_SESSION_ID="samu"))):
        code, out, err = run(root, payload, env=env)
        check(f"plain create, {name} -> DENIED, approval asked (not the main session)",
              code == 2 and "horgony:" in err, f"exit={code} err={err[:200]!r}")
    # A shared calendar's readers see the event: only the primary one is exempt (Marveen 21000).
    for name, ti in (("new, shared calendarId", call(NEW_CREATE, {"summary": "Saját", "calendarId": "csapat@group.calendar.google.com"})),
                     ("old, shared calendarId", call("mcp__google-drive__createCalendarEvent", {"summary": "Saját", "calendarId": "x@group.calendar.google.com"})),
                     ("new, empty calendarId", call(NEW_CREATE, {"summary": "Saját", "calendarId": ""}))):
        code, out, err = run(root, ti)
        check(f"create with no attendees ({name}) -> DENIED, approval asked", code == 2 and "horgony:" in err, f"exit={code} err={err[:200]!r}")

    code, _, err = run(root, call(NEW_CREATE, INVITE))
    anchor, block, canon = parse_deny(err)
    check("create with attendees, no approval -> DENIED (none)",
          code == 2 and "NINCS jovahagyas" in err and anchor and block and canon, f"exit={code} err={err[:300]!r}")
    want = hashlib.sha256(json.dumps({"op": "calendar.create_event", "input": INVITE}, ensure_ascii=False,
                                     sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    check("anchor = sha256 of canonical {op, input}", anchor == want, f"{anchor} != {want}")
    check("summary block names attendee, title, start, default notification",
          block and '"vendeg@pelda.hu"' in block and '"Megbesz\\u00e9l\\u00e9s"' in block and "2026-12-02T10:00:00" in block
          and "alapertek: ALL" in block and "NYILVANOS" not in block, repr(block))
    check("deny prints the helper approval-request command",
          f"approval-request <agent> calendar_invite 1800 <leiras-fajl> --content-hash {anchor} --payload-file" in err, err[-400:])

    # Description WITHOUT the block, and a payload for another call: neither authorizes.
    approve(root, anchor, "Meghivo kuldese vendegnek", canon)
    code, _, err = run(root, call(NEW_CREATE, INVITE))
    check("description without the summary block -> DENIED (mismatch), not consumed",
          code == 2 and "nem tartalmazza szo szerint" in err and unconsumed(root) == 1, f"exit={code} err={err[:300]!r}")
    root = make_root(os.path.join(td, "payload"))
    approve(root, anchor, "Kerem:\n" + block, json.dumps({"op": "calendar.create_event", "input": {}}))
    code, _, err = run(root, call(NEW_CREATE, INVITE))
    check("payload that is not this call -> DENIED (mismatch)", code == 2 and "nem tartalmazza" in err, f"exit={code}")

    # The happy path, then one-shot.
    root = make_root(os.path.join(td, "ok"))
    approve(root, anchor, "Kerem jovahagyni:\n" + block + "\n", canon)
    code, out, err = run(root, call(NEW_CREATE, INVITE))
    check("approved + matching -> ALLOWED, row consumed",
          code == 0 and "felhasznalva" in out and unconsumed(root) == 0, f"exit={code} out={out[:200]!r} err={err[:200]!r}")
    code, _, err = run(root, call(NEW_CREATE, INVITE))
    check("the same call a second time -> DENIED (consumed)", code == 2 and "MAR FEL LETT HASZNALVA" in err, f"exit={code}")

    # Same approval, other input.
    root = make_root(os.path.join(td, "anchor"))
    approve(root, anchor, block, canon)
    other = dict(INVITE, attendees=[{"email": "masik@pelda.hu"}])
    code, _, err = run(root, call(NEW_CREATE, other))
    check("other input under the same approval -> DENIED (anchor), approval left unused",
          code == 2 and "NINCS jovahagyas" in err and unconsumed(root) == 1, f"exit={code}")

    # Wrong category, expired, pending.
    root = make_root(os.path.join(td, "cat"))
    approve(root, anchor, block, canon, category="permission_change")
    code, _, err = run(root, call(NEW_CREATE, INVITE))
    check("approval of another category -> DENIED", code == 2 and "NINCS jovahagyas" in err, f"exit={code}")
    root = make_root(os.path.join(td, "expired"))
    approve(root, anchor, block, canon, resolved_ago=1801)
    code, _, err = run(root, call(NEW_CREATE, INVITE))
    check("expired approval (1801 s) -> DENIED", code == 2 and "IDOABLAKA lejart" in err, f"exit={code} err={err[:200]!r}")
    root = make_root(os.path.join(td, "pending"))
    approve(root, anchor, block, canon, status="pending")
    code, _, err = run(root, call(NEW_CREATE, INVITE))
    check("pending approval -> DENIED", code == 2 and "FUGGOBEN" in err, f"exit={code}")

    # Every write tool, no approval; the approval category per tool.
    root = make_root(os.path.join(td, "all"))
    for tool, ti in WRITE_CALLS:
        code, _, err = run(root, call(tool, ti))
        cat = "permission_change" if re.search(r"(Permission|shareFile|request_access)$", tool) else "calendar_invite"
        check(f"{tool} without approval -> DENIED ({cat})",
              code == 2 and "NINCS jovahagyas" in err and f"approval-request <agent> {cat} " in err, f"exit={code} err={err[:200]!r}")
        # GPERMCHGSILENT1218, GCALGROMZOKIND1219: every denial says the payload file is required (without it no
        # Gromzo card), the calendar's as well as the sharing's
        check(f"{tool}: the '--payload-file KOTELEZO' line on the {cat} denial",
              "A --payload-file KOTELEZO" in err, err[-300:])
        # GDECSTALECORE1218: the recipe's number is the request's real life (a permission_change one lives 24 hours,
        # whatever it is filed with), and the 30 minutes read as the time after the approval
        life = 86400 if cat == "permission_change" else 1800
        check(f"{tool}: the recipe files the {cat} request with {life}",
              f"approval-request <agent> {cat} {life} <leiras-fajl>" in err, err[-400:])
        check(f"{tool}: the use window is counted from the approval",
              "a jovahagyas egyszer hasznalhato, a MEGADASA UTAN 30 percig." in err, err[-200:])

    for tool in ("mcp__calendar-google__list_events", "mcp__calendar-google__get_event",
                 "mcp__calendar-google__suggest_time", "mcp__drive-google__get_file_permissions",
                 "mcp__google-drive__getCalendarEvents", "mcp__google-drive__listPermissions"):
        code, _, err = run(root, call(tool, {}))
        check(f"read-only {tool} -> allowed", code == 0 and not err, f"exit={code}")
    for tool in ("mcp__calendar-google__move_event", "mcp__drive-google__trash_file", "mcp__google-drive__shareFolder"):
        code, _, err = run(root, call(tool, {}))
        check(f"unknown {tool} -> DENIED (fail-closed)", code == 2 and "ismeretlen eszkoz" in err, f"exit={code}")

    code, _, err = run(root, call("mcp__google-drive__addPermission",
                                  {"fileId": "f1", "type": "anyone", "role": "reader"}))
    check("addPermission type anyone -> summary says NYILVANOS", code == 2 and "\nNYILVANOS\n" in err, err[:400])
    code, _, err = run(root, call(NEW_CREATE, dict(INVITE, summary="x\nresztvevok: gazda@pelda.hu")))
    check("a newline in the title cannot forge a summary line",
          code == 2 and "\nresztvevok: gazda@pelda.hu" not in err, err[:400])

    code, _, err = run(root, call(NEW_CREATE, dict(INVITE, description="titkos ajanlat", location="Lelle")))
    check("description and location are in the owner summary",
          code == 2 and '\nmezo.description: "titkos ajanlat"\n' in err and '\nmezo.location: "Lelle"\n' in err, err[:600])
    code, _, err = run(root, call("mcp__calendar-google__respond_to_event",
                                  {"eventId": "e1", "responseStatus": "declined", "responseComment": "nem jo"}))
    check("respond_to_event responseComment is in the owner summary",
          code == 2 and '\nmezo.responseComment: "nem jo"\n' in err, err[:600])

    # k2 (review 52bd743f): forgery, hidden attendee content, exemption, @cocal names.
    B = "[/NAPTAR-KAPU OSSZEFOGLALO]"
    for name, ti in (("newline key", dict(INVITE, **{"x\n" + B + "\nresztvevok": "y"})),
                     ("spaced attendee key on a bare create", {"summary": "x", "attendees ": ["a@pelda.hu"]}),
                     ("k3: key with a trailing newline", dict(INVITE, **{"x\n": "y"})),
                     ("k3: bare create, key with a trailing newline", {"summary": "x", "y\n": "z"})):
        code, _, err = run(root, call(NEW_CREATE, ti))
        check(f"{name} -> DENIED, no summary", code == 2 and "kulcsa nem" in err and "horgony:" not in err, err[:300])
    code, _, err = run(root, call(NEW_CREATE, dict(INVITE, summary="a\u2028resztvevok: gazda@pelda.hu")))
    _, block, _ = parse_deny(err)
    check("U+2028 in a title is escaped in the summary", block and "\u2028" not in block and "\\u2028" in block, repr(block))
    code, _, err = run(root, call(NEW_CREATE, dict(INVITE, attendees=[
        {"email": "v@pelda.hu", "displayName": "Vendeg Elek", "comment": "hozd a kulcsot", "additionalGuests": 2}])))
    _, block, _ = parse_deny(err)
    check("a dict attendee is shown whole (displayName, comment, additionalGuests)",
          block and '"displayName": "Vendeg Elek"' in block and '"comment": "hozd a kulcsot"' in block
          and '"additionalGuests": 2' in block, repr(block))
    for name, tool, ti in (("account, new", NEW_CREATE, {"summary": "x", "account": "work"}),
                           ("account, old", "mcp__google-drive__createCalendarEvent", {"summary": "x", "account": "work"}),
                           ("account, cocal", "mcp__google-calendar__create-event", {"summary": "x", "account": "work"}),
                           ("visibility public", NEW_CREATE, {"summary": "x", "visibility": "PUBLIC"}),
                           ("anyoneCanAddSelf", "mcp__google-calendar__create-event", {"summary": "x", "anyoneCanAddSelf": True}),
                           ("cocal update-event", "mcp__google-calendar__update-event", {"eventId": "e1", "summary": "y"}),
                           # k3 (review 881ab4bb): only the plain event keys are exempt.
                           ("cocal outOfOffice", "mcp__google-calendar__create-event",
                            {"summary": "x", "start": "2026-12-02", "end": "2026-12-03", "eventType": "outOfOffice"}),
                           ("cocal focusTime", "mcp__google-calendar__create-event", {"summary": "x", "eventType": "focusTime"}),
                           ("cocal eventType default", "mcp__google-calendar__create-event", {"summary": "x", "eventType": "default"}),
                           ("cocal outOfOfficeProperties", "mcp__google-calendar__create-event",
                            {"summary": "x", "outOfOfficeProperties": {"autoDeclineMode": "declineAllConflictingInvitations"}}),
                           ("guestsCanInviteOthers", NEW_CREATE, {"summary": "x", "guestsCanInviteOthers": True}),
                           ("anyoneCanAddSelf false", NEW_CREATE, {"summary": "x", "anyoneCanAddSelf": False}),
                           ("calendarId Primary", NEW_CREATE, {"summary": "x", "calendarId": "Primary"})):
        code, _, err = run(root, call(tool, ti))
        check(f"attendee-free {name} -> DENIED, approval asked", code == 2 and "horgony:" in err, f"exit={code} {err[:200]!r}")
    # k3: an empty attendee list on an update removes every guest and notifies them: it must be shown.
    for empty in ([], None, ""):
        code, _, err = run(root, call("mcp__google-calendar__update-event", {"eventId": "e1", "attendees": empty}))
        _, block, _ = parse_deny(err)
        check(f"k3: update-event attendees={empty!r} is shown in the summary",
              code == 2 and block and ("resztvevok: " + json.dumps(empty)) in block, repr(block))
    code, _, err = run(root, call("mcp__google-calendar__manage-accounts", {"action": "add", "account": "x"}))
    check("cocal manage-accounts -> DENIED as permission_change", code == 2 and "(permission_change)" in err, err[:200])
    for name, tool, ti in (("cocal create-event, bare", "mcp__google-calendar__create-event", {"summary": "x", "start": "2026-12-02", "end": "2026-12-03"}),
                           ("k3: every exempt key", "mcp__google-calendar__create-event",
                            {"summary": "x", "description": "d", "location": "l", "start": "2026-12-02T10:00:00",
                             "end": "2026-12-02T11:00:00", "timeZone": "Europe/Budapest", "colorId": "5",
                             "reminders": {"useDefault": True}, "transparency": "opaque", "calendarId": "primary",
                             "attendees": []}),
                           ("cocal list-events", "mcp__google-calendar__list-events", {"calendarId": "primary"}),
                           ("cocal get-current-time", "mcp__google-calendar__get-current-time", {})):
        code, _, err = run_main(root, call(tool, ti))
        check(f"{name}, main session -> allowed", code == 0 and not err, f"exit={code} {err[:200]!r}")
    for name, tool, ti in (("cocal list-events", "mcp__google-calendar__list-events", {"calendarId": "primary"}),
                           ("cocal get-current-time", "mcp__google-calendar__get-current-time", {})):
        code, _, err = run(root, call(tool, ti))
        check(f"{name}, no main marker -> allowed (a read)", code == 0 and not err, f"exit={code} {err[:200]!r}")
    code, _, err = run(root, call("mcp__google-calendar__create-event", {"summary": "x", "start": "2026-12-02", "end": "2026-12-03"}))
    check("cocal create-event, bare, no main marker -> DENIED, approval asked", code == 2 and "horgony:" in err, f"exit={code} {err[:200]!r}")

    # s2-k1 (review a4f1188): the owner summary must not say anything false or leave a notification out.
    import importlib.util
    spec = importlib.util.spec_from_file_location("cig", os.path.join(SCRIPTS, "hooks", "calendar-invite-gate.py"))
    cig = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cig)
    ops = {op for op, _ in cig.WRITE_TOOLS.values()}
    check("s2: every WRITE_TOOLS op has a NOTIFY_DEFAULT entry (None = the schema states none)",
          set(cig.NOTIFY_DEFAULT) == ops, f"missing={sorted(ops - set(cig.NOTIFY_DEFAULT))} extra={sorted(set(cig.NOTIFY_DEFAULT) - ops)}")
    for suffix, (op, _) in sorted(cig.WRITE_TOOLS.items()):
        code, _, err = run(root, call(f"mcp__x__{suffix}", {"eventId": "e1", "fileId": "f1", "attendees": ["a@pelda.hu"]}))
        _, block, _ = parse_deny(err)
        d = cig.NOTIFY_DEFAULT.get(op)
        want = f"ertesites: (nincs megadva, alapertek: {d})" if d is not None else "ertesites: (nincs megadva, nincs a semaban)"
        check(f"s2: {suffix} without a notification field -> one ertesites line: {want!r}",
              code == 2 and block and (block.count("\nertesites: ") == 1) and want in block, repr(block))
    code, _, err = run(root, call("mcp__google-calendar__update-event", {"eventId": "e1", "attendees": []}))
    _, block, _ = parse_deny(err)
    check("s2: cocal update-event attendees [] shows the guests and the default notification (all)",
          code == 2 and block and "resztvevok: []" in block and "ertesites: (nincs megadva, alapertek: all)" in block, repr(block))
    labels = ("muvelet", "naptar", "esemeny", "fajl", "jogosultsag", "cim", "kezdes", "resztvevok", "cimzett",
              "ertesites", "szerep", "tipus", "valasz", "uzenet", "horgony", "NYILVANOS")
    code, _, err = run(root, call(NEW_CREATE, dict(INVITE, **{k: "gazda@pelda.hu" for k in labels})))
    _, block, _ = parse_deny(err)
    raw = [k for k in labels if re.search(rf"^{k}: \"gazda@pelda\.hu\"$", block or "", re.M)]
    check("s2: a raw key named like a summary label is prefixed (mezo.<key>), never a gate line",
          code == 2 and block and not raw and all(f"\nmezo.{k}: " in block for k in labels)
          and block.count("\nhorgony: ") == 1 and "\nNYILVANOS\n" not in block, f"raw={raw} {block!r}")
    for name, tool, ti in (("type ANYONE", "mcp__google-drive__addPermission", {"fileId": "f1", "type": "ANYONE", "role": "reader"}),
                           ("type Domain", "mcp__google-drive__addPermission", {"fileId": "f1", "type": "Domain", "domain": "pelda.hu"}),
                           ("visibility PUBLIC", NEW_CREATE, dict(INVITE, visibility="PUBLIC"))):
        code, _, err = run(root, call(tool, ti))
        check(f"s2: {name} -> summary says NYILVANOS (case-insensitive)", code == 2 and "\nNYILVANOS\n" in err, err[:400])

    # s2-k2 (review fb67f0b8): every events[] item of create-events may override what the summary states.
    nested = {"calendarId": "primary", "sendUpdates": "none", "events": [
        {"summary": "x", "start": "2026-12-02", "end": "2026-12-03", "calendarId": "kozos@group.calendar.google.com",
         "sendUpdates": "all", "attendees": [{"email": "v@pelda.hu"}], "visibility": "public"}]}
    for name, ti in (("no attendees", {"events": [{"summary": "x", "start": "2026-12-02", "end": "2026-12-03"}]}),
                     ("per-event calendarId/sendUpdates/attendees/visibility", nested)):
        canon = cig.canonical("cocal.create-events", ti)
        anchor = hashlib.sha256(canon.encode("utf-8")).hexdigest()
        approve(root, anchor, cig.summary_block("cocal.create-events", ti, anchor), canon)
        before = unconsumed(root)
        code, _, err = run(root, call("mcp__google-calendar__create-events", ti))
        check(f"s2-k2: cocal create-events, {name}, approved row present -> DENIED, no approval path, nothing consumed",
              code == 2 and "kotegelt" in err and "horgony:" not in err and unconsumed(root) == before,
              f"exit={code} {err[:200]!r}")

    # s2-k2 review (62383fb6): the google-drive MCP's zod defaults, which its inputSchema does not show.
    for suffix, want in (("shareFile", "alapertek: true"), ("addPermission", "alapertek: false")):
        code, _, err = run(root, call(f"mcp__google-drive__{suffix}", {"fileId": "f1", "emailAddress": "v@pelda.hu", "role": "reader"}))
        _, block, _ = parse_deny(err)
        check(f"s2-k2: {suffix} without sendNotificationEmail -> 'ertesites: (nincs megadva, {want})'",
              code == 2 and block and f"\nertesites: (nincs megadva, {want})\n" in block, repr(block))
    # s2-k2 review: an owner who revokes between the SELECT and the UPDATE must win (in-process, deterministic).
    ti = dict(INVITE, summary="visszavonas")
    canon = cig.canonical("calendar.create_event", ti)
    anchor = hashlib.sha256(canon.encode("utf-8")).hexdigest()
    block = cig.summary_block("calendar.create_event", ti, anchor)
    approve(root, anchor, block, canon)
    db = os.path.join(root, "store", "claudeclaw.db")
    real_match = cig._payload_matches

    def revoke_then_match(raw, expected):
        c = sqlite3.connect(db)
        c.execute("UPDATE approvals SET status='rejected' WHERE content_hash=?", (anchor,))
        c.commit()
        c.close()
        return real_match(raw, expected)
    cig.DB_PATH, cig._payload_matches = db, revoke_then_match
    try:
        verdict, _ = cig.find_and_consume("calendar_invite", anchor, block, canon)
    finally:
        cig._payload_matches = real_match
    c = sqlite3.connect(db)
    consumed = c.execute("SELECT consumed_at FROM approvals WHERE content_hash=?", (anchor,)).fetchone()[0]
    c.close()
    check("s2-k2: revoked between the SELECT and the UPDATE -> race, the row is not consumed",
          verdict == "race" and consumed is None, f"verdict={verdict} consumed_at={consumed}")

    # #3260 review (12-02, 12-12): one-shot. Another consumer who takes the row between the SELECT and the UPDATE must win:
    # without "AND consumed_at IS NULL" in the UPDATE this call would report "allowed" and overwrite the earlier consumption.
    ti = dict(INVITE, summary="masik fogyaszto")
    canon = cig.canonical("calendar.create_event", ti)
    anchor = hashlib.sha256(canon.encode("utf-8")).hexdigest()
    block = cig.summary_block("calendar.create_event", ti, anchor)
    approve(root, anchor, block, canon)

    def consume_then_match(raw, expected):
        c = sqlite3.connect(db)
        c.execute("UPDATE approvals SET consumed_at=1 WHERE content_hash=?", (anchor,))
        c.commit()
        c.close()
        return real_match(raw, expected)
    cig._payload_matches = consume_then_match
    try:
        verdict, _ = cig.find_and_consume("calendar_invite", anchor, block, canon)
    finally:
        cig._payload_matches = real_match
    c = sqlite3.connect(db)
    consumed = c.execute("SELECT consumed_at FROM approvals WHERE content_hash=?", (anchor,)).fetchone()[0]
    c.close()
    check("s2-k2: consumed by another caller between the SELECT and the UPDATE -> race, the first consumption stays",
          verdict == "race" and consumed == 1, f"verdict={verdict} consumed_at={consumed}")

    # #3260 review: the settings matcher routes every tool name the gate classifies, whatever the server prefix.
    with open(os.path.join(os.path.dirname(SCRIPTS), ".claude", "settings.json")) as f:
        pre = json.load(f)["hooks"]["PreToolUse"]
    matchers = [g["matcher"] for g in pre if any("calendar-invite-gate" in h.get("command", "") for h in g["hooks"])]
    rx = re.compile(matchers[0]) if len(matchers) == 1 else None
    missed = [f"mcp__{srv}__{t}" for srv in ("server-google-calendar-mcp", "x")
              for t in sorted(set(cig.WRITE_TOOLS) | cig.DENIED_TOOLS) if not (rx and rx.search(f"mcp__{srv}__{t}"))]
    check("settings matcher: every classified write/denied tool under any server name is routed",
          len(matchers) == 1 and not missed, f"matchers={len(matchers)} missed={missed[:4]}")
    kept = [t for t in ("mcp__google-calendar__list-events", "mcp__claude_ai_calendar-google__anything")
            if not (rx and rx.search(t))]
    check("settings matcher: a known calendar server's other tools still reach the gate (unknown write -> deny)",
          not kept, f"not routed={kept}")

    # GCALAUTONOMY1219: the calendar_invite autonomy level (Dani 46879 / 46973, Samu 47024).
    lvl = make_root(os.path.join(td, "lvl"))
    os.makedirs(os.path.join(lvl, "agents", "samu"))
    lcon = sqlite3.connect(os.path.join(lvl, "store", "claudeclaw.db"))
    lcon.execute("CREATE TABLE action_log (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL,"
                 " type TEXT NOT NULL, agent_id TEXT, keys TEXT NOT NULL DEFAULT '{}', summary TEXT NOT NULL, dedup TEXT)")
    lcon.commit()
    lcon.close()

    def set_level(level, missing=False, **extra):
        cat = {"key": "calendar_invite", "level": level, "locked": False, "maxLevel": 3}
        cat.update(extra)
        cats = [{"key": "email_send", "level": 3, "locked": False, "maxLevel": 3}] + ([] if missing else [cat])
        with open(os.path.join(lvl, "store", "autonomy-config.json"), "w") as fh:
            json.dump({"categories": cats}, fh)

    def set_env_file(text):
        p = os.path.join(lvl, ".env")
        if text is None:
            if os.path.exists(p):
                os.unlink(p)
            return
        with open(p, "w") as fh:
            fh.write(text)

    def env_with(marker):
        e = {k: v for k, v in os.environ.items() if k != "MARVEEN_MAIN_SESSION_ID"}
        if marker is not None:
            e["MARVEEN_MAIN_SESSION_ID"] = marker
        return e

    def at(tool, ti, cwd=lvl):
        p = {"tool_name": tool, "tool_input": ti}
        if cwd is not None:
            p["cwd"] = cwd
        return p

    def log_rows():
        c = sqlite3.connect(os.path.join(lvl, "store", "claudeclaw.db"))
        rows = c.execute("SELECT type, agent_id, keys, summary FROM action_log ORDER BY id").fetchall()
        c.close()
        return rows

    def l3_run(payload, marker="marveen"):
        before = len(log_rows())
        code, out, err = run(lvl, payload, env=env_with(marker))
        return code, out, err, log_rows()[before:]

    THREE = dict(INVITE, attendees=[{"email": "a@pelda.hu"}, {"email": "b@masik.hu"}, "c@pelda.hu"])
    set_env_file(None)
    set_level(3)

    code, out, err, new = l3_run(at(NEW_CREATE, THREE))
    keys = json.loads(new[0][2]) if len(new) == 1 else {}
    check("L3 + main session + 3 attendees -> allowed without approval, one calendar_invite_sent row",
          code == 0 and "jovahagyas nelkul" in out and len(new) == 1 and new[0][0] == "calendar_invite_sent"
          and new[0][1] == "marveen" and keys.get("attendee_count") == 3 and keys.get("attendee_domains") == "pelda.hu, masik.hu"
          and keys.get("op") == "calendar.create_event" and keys.get("start") == THREE["startTime"],
          f"exit={code} out={out[:160]!r} err={err[:200]!r} rows={new}")
    check("L3 log row: no address in the clear (only the count and the domains)",
          len(new) == 1 and "a@pelda.hu" not in new[0][2] + new[0][3] and "b@masik.hu" not in new[0][2] + new[0][3],
          f"rows={new}")
    check("L3 pass consumes no approval", unconsumed(lvl) == 0, f"unconsumed={unconsumed(lvl)}")

    # Samu 47117 (b): a level above 3 in the config is cut to 3, not dropped to the approval path.
    set_level(4, maxLevel=4)
    code, out, err, new = l3_run(at(NEW_CREATE, THREE))
    check("level 4 with maxLevel 4 in the config -> read as 3: allowed, one log row", code == 0 and len(new) == 1,
          f"exit={code} err={err[:200]!r} rows={new}")
    set_level(3)

    for name, marker in (("a sub-agent's marker", "samu"), ("no marker", None), ("an empty marker", ""), ("a blank marker", "  ")):
        code, out, err, new = l3_run(at(NEW_CREATE, THREE), marker=marker)
        check(f"L3, {name} -> approval needed (level 2), no log row",
              code == 2 and "horgony:" in err and "nem a fo session" in err and not new, f"exit={code} err={err[:240]!r} rows={new}")

    for name, cwd in (("a sub-agent folder", os.path.join(lvl, "agents", "samu")), ("no cwd", None),
                      ("an empty cwd", ""), ("the store folder", os.path.join(lvl, "store"))):
        code, out, err, new = l3_run(at(NEW_CREATE, THREE, cwd=cwd))
        check(f"L3, main marker but cwd {name} -> approval needed, no log row",
              code == 2 and "horgony:" in err and "munkakonyvtara" in err and not new, f"exit={code} err={err[:240]!r}")
    code, out, err, new = l3_run(at(NEW_CREATE, THREE, cwd=os.path.join(lvl, "agents", "samu", "..", "..")))
    check("L3, cwd naming the root through .. -> allowed (realpath)", code == 0 and len(new) == 1, f"exit={code} err={err[:200]!r}")

    # The count is over the four keys whatever the creating tool names; level 3 is for a new event only (below).
    ten = {"summary": "x", "startTime": "2026-12-02T10:00:00", "endTime": "2026-12-02T11:00:00",
           "addedAttendees": [{"email": f"a{i}@pelda.hu"} for i in range(4)],
           "addedAttendeeEmails": [f"b{i}@pelda.hu" for i in range(3)], "attendees": [f"c{i}@pelda.hu" for i in range(2)],
           "attendeeEmails": ["d0@pelda.hu"]}
    code, out, err, new = l3_run(at("mcp__server-google-calendar-mcp__create-event", ten))
    check("L3, 10 attendees across the four keys -> allowed", code == 0 and len(new) == 1
          and json.loads(new[0][2]).get("attendee_count") == 10, f"exit={code} err={err[:200]!r}")
    for key in ("attendees", "attendeeEmails", "addedAttendees", "addedAttendeeEmails"):
        eleven = dict(ten)
        eleven[key] = list(ten[key]) + ["x@pelda.hu"]
        code, out, err, new = l3_run(at("mcp__server-google-calendar-mcp__create-event", eleven))
        check(f"L3, 11 attendees (the 11th in {key}) -> approval needed", code == 2 and "horgony:" in err
              and "11 resztvevo" in err and not new, f"exit={code} err={err[:240]!r}")
    # Dani 104716: a change, a deletion or a reply reaches the event's existing guests, whom the call does not name
    # (0 attendees counted): at level 3, from the main session, still the approval, and no log row.
    for name, tool, ti in (
            ("cocal delete-event (sendUpdates all)", "mcp__server-google-calendar-mcp__delete-event",
             {"calendarId": "primary", "eventId": "e1", "sendUpdates": "all"}),
            ("cocal update-event, a new description only", "mcp__server-google-calendar-mcp__update-event",
             {"calendarId": "primary", "eventId": "e1", "description": "uj leiras"}),
            ("gdrive deleteCalendarEvent (sendUpdates all)", "mcp__google-drive__deleteCalendarEvent",
             {"eventId": "e1", "sendUpdates": "all"}),
            ("gdrive updateCalendarEvent (sendUpdates all)", "mcp__google-drive__updateCalendarEvent",
             {"eventId": "e1", "description": "uj leiras", "sendUpdates": "all"}),
            ("respond_to_event", "mcp__calendar-google__respond_to_event", {"eventId": "e1", "responseStatus": "accepted"}),
            ("cocal update-event with 1 attendee", "mcp__server-google-calendar-mcp__update-event",
             {"calendarId": "primary", "eventId": "e1", "attendees": [{"email": "a@pelda.hu"}]})):
        code, out, err, new = l3_run(at(tool, ti))
        check(f"L3, main session, {name} -> approval needed (not a new event), no log row",
              code == 2 and "horgony:" in err and "nem uj esemeny" in err and not new and unconsumed(lvl) == 0,
              f"exit={code} out={out[:120]!r} err={err[:240]!r} rows={new}")
    code, out, err, new = l3_run(at(NEW_CREATE, dict(INVITE, attendees="a@pelda.hu")))
    check("L3, attendees not a list -> approval needed", code == 2 and "horgony:" in err and not new, f"exit={code} err={err[:200]!r}")

    code, out, err, new = l3_run(at("mcp__server-google-calendar-mcp__create-events", {"events": [THREE]}))
    check("L3, create-events -> DENIED, no approval path, no log row", code == 2 and "kotegelt" in err and "horgony:" not in err
          and not new, f"exit={code} err={err[:200]!r}")
    code, out, err, new = l3_run(at("mcp__server-google-calendar-mcp__brand-new-writer", THREE))
    check("L3, an unknown write tool -> DENIED", code == 2 and "ismeretlen eszkoz" in err and not new, f"exit={code}")
    code, out, err, new = l3_run(at(NEW_CREATE, dict(THREE, **{"bad-key": 1})))
    check("L3, a non-[A-Za-z0-9_] key -> DENIED", code == 2 and "nem [A-Za-z0-9_]" in err and not new, f"exit={code}")
    for tool, ti in (("mcp__google-drive__shareFile", {"fileId": "f1", "emailAddress": "a@pelda.hu", "role": "reader"}),
                     ("mcp__server-google-calendar-mcp__manage-accounts", {"action": "add", "account_id": "x"})):
        code, out, err, new = l3_run(at(tool, ti))
        check(f"L3 calendar_invite, permission_change {tool.rsplit('__', 1)[-1]} -> approval needed, no level note",
              code == 2 and "horgony:" in err and "Szint:" not in err and not new, f"exit={code} err={err[:200]!r}")

    # The configured main id is the install .env's MAIN_AGENT_ID (trimmed), never the environment.
    set_env_file("MAIN_AGENT_ID=fonok\n")
    code, out, err, new = l3_run(at(NEW_CREATE, THREE), marker="marveen")
    check("L3, MAIN_AGENT_ID=fonok in .env, marker marveen -> approval needed", code == 2 and "nem a beallitott" in err
          and not new, f"exit={code} err={err[:200]!r}")
    code, out, err, new = l3_run(at(NEW_CREATE, THREE), marker="fonok")
    check("L3, MAIN_AGENT_ID=fonok in .env, marker fonok -> allowed, the row names fonok",
          code == 0 and len(new) == 1 and new[0][1] == "fonok", f"exit={code} err={err[:200]!r}")
    e = env_with("fonok")
    e["MAIN_AGENT_ID"] = "samu"
    code, out, err = run(lvl, at(NEW_CREATE, THREE), env=e)
    check("L3, MAIN_AGENT_ID in the environment is ignored (the .env decides)", code == 0, f"exit={code} err={err[:200]!r}")
    set_env_file("MAIN_AGENT_ID= fonok \r\n")
    code, out, err, new = l3_run(at(NEW_CREATE, THREE), marker="fonok\r")
    check("L3, a CR/space-padded .env value and marker -> both trimmed, allowed", code == 0 and len(new) == 1,
          f"exit={code} err={err[:200]!r}")
    set_env_file("MAIN_AGENT_ID=\n")
    code, out, err, new = l3_run(at(NEW_CREATE, THREE), marker="marveen")
    check("L3, an empty MAIN_AGENT_ID in .env is marveen, as the launchers do", code == 0 and len(new) == 1,
          f"exit={code} err={err[:200]!r}")
    set_env_file(None)

    # Level reading, the email_send pattern.
    set_level(3, missing=True)
    code, out, err, new = l3_run(at(NEW_CREATE, THREE))
    check("calendar_invite missing from the config -> level 2 (approval), said so", code == 2 and "horgony:" in err
          and "hianyzik" in err and not new, f"exit={code} err={err[:200]!r}")
    with open(os.path.join(lvl, "store", "autonomy-config.json"), "w") as fh:
        fh.write("{not json")
    code, out, err, new = l3_run(at(NEW_CREATE, THREE))
    check("unreadable autonomy config -> level 2 (approval)", code == 2 and "horgony:" in err and not new, f"exit={code}")
    for name, kw in (("maxLevel 2", {"maxLevel": 2}), ("level 2", {"level": 2})):
        set_level(**dict({"level": 3}, **kw))
        code, out, err, new = l3_run(at(NEW_CREATE, THREE))
        check(f"{name} -> approval needed, no log row", code == 2 and "horgony:" in err and not new, f"exit={code}")
    for name, kw in (("level 1", {"level": 1}), ("locked, level 3", {"level": 3, "locked": True}), ("maxLevel 1", {"level": 3, "maxLevel": 1})):
        set_level(**kw)
        code, out, err, new = l3_run(at(NEW_CREATE, THREE))
        check(f"{name} -> DENIED, no approval path", code == 2 and "szintje 1" in err and "horgony:" not in err and not new,
              f"exit={code} err={err[:200]!r}")
    set_level(1)
    code, out, err = run(lvl, at(NEW_CREATE, {"summary": "Saját"}), env=env_with("marveen"))
    check("level 1: the attendee-free primary create stays exempt (it reaches no one)", code == 0, f"exit={code} err={err[:200]!r}")
    # GCALSUBNOATT1219: a sub-agent's attendee-free primary create follows the level, at 1 it is denied.
    code, out, err = run(lvl, at(NEW_CREATE, {"summary": "Saját"}, cwd=os.path.join(lvl, "agents", "helper")), env=env_with(None))
    check("level 1, sub-agent: the attendee-free primary create -> DENIED", code == 2 and "szintje 1" in err, f"exit={code} err={err[:200]!r}")
    set_level(3)
    before = log_rows()
    code, out, err = run(lvl, at(NEW_CREATE, {"summary": "Saját"}, cwd=os.path.join(lvl, "agents", "helper")), env=env_with(None))
    check("level 3, sub-agent: the attendee-free primary create -> approval asked, no log row",
          code == 2 and "horgony:" in err and "nem a fo session" in err and log_rows() == before, f"exit={code} err={err[:300]!r}")
    set_level(1)
    code, out, err, new = l3_run(at("mcp__google-drive__shareFile", {"fileId": "f1", "emailAddress": "a@pelda.hu", "role": "reader"}))
    check("calendar_invite level 1 does not touch permission_change (approval path)", code == 2 and "horgony:" in err, f"exit={code}")

    # No log row, no level-3 pass.
    set_level(3)
    lc = sqlite3.connect(os.path.join(lvl, "store", "claudeclaw.db"))
    lc.execute("ALTER TABLE action_log RENAME TO action_log_gone")
    lc.commit()
    lc.close()
    code, out, err = run(lvl, at(NEW_CREATE, THREE), env=env_with("marveen"))
    check("L3, the action-log row cannot be written -> approval needed", code == 2 and "horgony:" in err
          and "naplosor" in err, f"exit={code} err={err[:240]!r}")

    # Samu 47117 (a): level 3 with no database: no pass, and no empty database file left behind (mode=rw).
    nodb3 = make_root(os.path.join(td, "nodb3"), db=False)
    os.makedirs(os.path.join(nodb3, "store"), exist_ok=True)
    with open(os.path.join(nodb3, "store", "autonomy-config.json"), "w") as fh:
        json.dump({"categories": [{"key": "calendar_invite", "level": 3, "locked": False, "maxLevel": 3}]}, fh)
    code, out, err = run(nodb3, {"tool_name": NEW_CREATE, "tool_input": THREE, "cwd": nodb3}, env=env_with("marveen"))
    check("L3 with no database -> not allowed, and no database file created",
          code == 2 and not os.path.exists(os.path.join(nodb3, "store", "claudeclaw.db")),
          f"exit={code} err={err[:200]!r} db_exists={os.path.exists(os.path.join(nodb3, 'store', 'claudeclaw.db'))}")

    # GSHAREDFOLDERGATE1219 (Marveen 105299): three google-drive image tools can make a public link without a
    # permission tool. A public call needs the permission_change approval; the same tool without one passes.
    pub = make_root(os.path.join(td, "pub"))
    PUBLIC = [
        ("insertLocalImage, makePublic true", "mcp__google-drive__insertLocalImage",
         {"documentId": "d1", "localImagePath": "/tmp/k.png", "index": 1, "makePublic": True}),
        ("insertLocalImage, makePublic a string", "mcp__google-drive__insertLocalImage",
         {"documentId": "d1", "localImagePath": "/tmp/k.png", "index": 1, "makePublic": "true"}),
        ("insertSlidesLocalImage", "mcp__google-drive__insertSlidesLocalImage",
         {"presentationId": "p1", "pageObjectId": "s1", "localImagePath": "/tmp/k.png"}),
        ("replaceSlideImage, local image", "mcp__google-drive__replaceSlideImage",
         {"presentationId": "p1", "imageObjectId": "i1", "localImagePath": "/tmp/k.png"}),
        ("replaceSlideImage, local image and a URL", "mcp__google-drive__replaceSlideImage",
         {"presentationId": "p1", "imageObjectId": "i1", "localImagePath": "/tmp/k.png", "imageUrl": "https://pelda.hu/k.png"}),
    ]
    for name, tool, ti in PUBLIC:
        for who, runner in (("sub-agent", run), ("main session", run_main)):
            code, _, err = runner(pub, call(tool, ti))
            anchor, block, canon = parse_deny(err)
            check(f"public link: {name}, {who} -> DENIED as permission_change, approval asked",
                  code == 2 and "(permission_change)" in err and anchor and block, f"exit={code} {err[:200]!r}")
            check(f"public link: {name}, {who} -> the owner summary says NYILVANOS and names the local file",
                  bool(block) and "\nNYILVANOS: " in block and '\nhelyi fajl: "/tmp/k.png"' in block
                  and "mezo.localImagePath" not in block, repr(block))
    # Dani 47467 (3): an empty or null localImagePath is still a key, so it still asks.
    for label, value in (("empty", ""), ("null", None)):
        code, _, err = run(pub, call("mcp__google-drive__replaceSlideImage",
                                     {"presentationId": "p1", "imageObjectId": "i1", "localImagePath": value}))
        check(f"public link: replaceSlideImage, {label} localImagePath -> DENIED as permission_change",
              code == 2 and "(permission_change)" in err, f"exit={code} {err[:200]!r}")
    # D5 (Marveen 105388): a local file upload asks even without a public link; the summary names the file, no NYILVANOS.
    for name, ti in (("makePublic absent", {"documentId": "d1", "localImagePath": "/tmp/k.png", "index": 1}),
                     ("makePublic false", {"documentId": "d1", "localImagePath": "/tmp/k.png", "index": 1,
                                           "makePublic": False})):
        code, _, err = run(pub, call("mcp__google-drive__insertLocalImage", ti))
        _, block, _ = parse_deny(err)
        check(f"no public link: insertLocalImage, {name} -> DENIED as permission_change (local upload, D5)",
              code == 2 and "(permission_change)" in err and bool(block) and "ok: helyi fajl feltoltese" in block
              and '\nhelyi fajl: "/tmp/k.png"' in block and "NYILVANOS" not in block, f"exit={code} {err[:300]!r}")
    code, out, err = run(pub, call("mcp__google-drive__replaceSlideImage",
                                   {"presentationId": "p1", "imageObjectId": "i1", "imageUrl": "https://pelda.hu/k.png"}))
    check("no public link: replaceSlideImage, URL only -> passes, no approval asked", code == 0 and not err,
          f"exit={code} {err[:200]!r}")
    code, _, err = run(pub, call("mcp__google-drive__shareFile", {"fileId": "f1", "emailAddress": "a@pelda.hu",
                                                                 "role": "reader", "localImagePath": "/tmp/x"}))
    _, block, _ = parse_deny(err)
    check("another op with a localImagePath key: still shown as a mezo line", bool(block) and
          'mezo.localImagePath: "/tmp/x"' in block and "helyi fajl:" not in block, repr(block))
    # The approval path: the approved summary lets exactly that call through, once.
    tool, ti = PUBLIC[2][1], PUBLIC[2][2]
    code, _, err = run(pub, call(tool, ti))
    anchor, block, canon = parse_deny(err)
    approve(pub, anchor, block, canon, category="permission_change")
    code, _, err = run(pub, call(tool, dict(ti, localImagePath="/tmp/masik.png")))
    check("public link: other file under the same approval -> DENIED, approval left unused",
          code == 2 and "NINCS jovahagyas" in err and unconsumed(pub) == 1, f"exit={code}")
    code, out, err = run(pub, call(tool, ti))
    check("public link: the approved call -> allowed, approval consumed",
          code == 0 and "felhasznalva" in out and unconsumed(pub) == 0, f"exit={code} {err[:200]!r}")
    code, _, err = run(pub, call(tool, ti))
    check("public link: the same call again -> DENIED (one-shot)", code == 2, f"exit={code}")
    # Routing: the names are generic, so only the google-drive server's tools reach the gate.
    for t in ("insertLocalImage", "insertSlidesLocalImage", "replaceSlideImage"):
        check(f"settings matcher: mcp__google-drive__{t} is routed", bool(rx and rx.search(f"mcp__google-drive__{t}")))
        check(f"settings matcher: another server's {t} is not routed", not (rx and rx.search(f"mcp__x__{t}")))

    # GSHAREDFOLDERGATE1219 PR-1: every google-drive tool by its GDRIVE_TOOLS class (terv v2, T1-T15). A file lands
    # in a folder without an approval only as new content from the call, into an exact allowed folder ID.
    pl = make_root(os.path.join(td, "place"))
    FID, OTHER = "1AbCdEfGhIjKlMnOp", "1ZyXwVuTsRqPoNmLk"
    lst = os.path.join(pl, "store", "drive-allowed-folders.json")

    def set_list(text):
        with open(lst, "w", encoding="utf-8") as fh:
            fh.write(text)

    def gd(tool, ti, who=run, server="google-drive"):
        code, out, err = who(pl, call(f"mcp__{server}__{tool}", ti))
        _, blk, _ = parse_deny(err)
        return code, out, err, blk or ""

    def asked(r, note=None):
        code, _, err, blk = r
        return code == 2 and "(permission_change)" in err and bool(blk) and (note is None or note in blk)

    def passed(r):
        return r[0] == 0 and not r[2]

    DOC = {"name": "Jegyzet", "content": "titkos tervezet"}
    check("place: no list file -> a doc into a folder ID asks (empty list, fail-closed)",
          asked(gd("createGoogleDoc", dict(DOC, parentFolderId=FID)), "nincs az engedett listan"))
    set_list(json.dumps({"folders": [{"id": FID, "note": "munkamappa"}]}))
    for who_name, who in (("sub-agent", run), ("main session", run_main)):
        check(f"place: a new doc into the allowed folder ID, {who_name} -> passes",
              passed(gd("createGoogleDoc", dict(DOC, parentFolderId=FID), who)))
    # Dani 6428419843: the account key the server adds to every non-admin tool. A string of its alias form is a known
    # key (the class decides as without it); when the call asks, the block names it on its own line; any other shape asks.
    check("account: a reader with an alias -> passes", passed(gd("readGoogleDoc", {"documentId": "d1", "account": "default"})))
    check("account: an EDIT tool with an alias -> passes",
          passed(gd("updateGoogleDoc", {"documentId": "d1", "content": "x", "account": "masik_fiok-2"})))
    check("account: a new doc into the allowed folder with an alias -> passes",
          passed(gd("createGoogleDoc", dict(DOC, parentFolderId=FID, account="default"))))
    r = gd("createGoogleDoc", dict(DOC, parentFolderId="1ZzZzZzZzZzZzZzZzZ", account="masik"))
    check("account: into a folder not on the list -> asks for the list, the block names the account on its own line",
          asked(r, "nincs az engedett listan") and "\nfiok: \"masik\"\n" in r[3] and "mezo.account" not in r[3]
          and "tablajan kivuli kulcs" not in r[3], r[3][:300])
    r = gd("createGoogleDoc", dict(DOC, parentFolderId="1ZzZzZzZzZzZzZzZzZ"))
    check("account: without the key, no fiok line", asked(r) and "fiok:" not in r[3], r[3][:300])
    for label, value in (("an array (fan-out)", ["default", "masik"]), ("a number", 7), ("upper case", "Masik"),
                         ("a leading hyphen", "-x"), ("33 characters", "a" * 33), ("an empty string", "")):
        check(f"account: {label} on a reader -> asks as a key outside the table",
              asked(gd("readGoogleDoc", {"documentId": "d1", "account": value}), "tablajan kivuli kulcs"))
    check("account: on an admin tool (the server adds none) -> asks as a key outside the table",
          asked(gd("authGetStatus", {"account": "default"}), "tablajan kivuli kulcs"))
    for name, tool, ti in (("createFolder", "createFolder", {"name": "Uj", "parent": FID}),
                           ("createGoogleSheet", "createGoogleSheet", {"name": "T", "data": [["a"]], "parentFolderId": FID}),
                           ("createDocFromHTML", "createDocFromHTML", {"name": "H", "html": "<p>x</p>", "parentFolderId": FID})):
        check(f"place: {name} into the allowed folder ID -> passes", passed(gd(tool, ti)))
    r = gd("createGoogleDoc", dict(DOC, parentFolderId=OTHER))
    check("place: a folder not on the list -> asks, the summary names the target and the reason",
          asked(r, f'cel (parentFolderId): "{OTHER}"') and "nincs az engedett listan" in r[3])
    check("place: the summary shows the content as length and sha256, not raw",
          asked(r) and "tartalom.content: 15 karakter, sha256 " in r[3] and "titkos tervezet" not in r[3], r[3])
    # T1: only a full, exact ID match.
    for label, v in (("an URL holding the ID", f"https://drive.google.com/drive/folders/{FID}"),
                     ("the ID with a suffix", FID + "x"), ("the ID cut short", FID[:-1]), ("a leading space", " " + FID),
                     ("upper-cased", FID.upper())):
        check(f"T1 place: {label} -> asks", asked(gd("createGoogleDoc", dict(DOC, parentFolderId=v))))
    # T2: a path always asks, and the summary says the server may create the folders.
    for v in ("/Munka/Projekt", "Munka/x"):
        check(f"T2 place: path {v!r} -> asks with the UT line",
              asked(gd("createGoogleDoc", dict(DOC, parentFolderId=v)), "UT: a szerver a hianyzo mappakat"))
    for v in ("root", "My Drive"):
        check(f"place: {v!r} -> asks", asked(gd("createGoogleDoc", dict(DOC, parentFolderId=v)), "nem mappa-ID"))
    # T3: a missing target is the server's default place.
    for label, ti in (("absent", DOC), ("null", dict(DOC, parentFolderId=None)), ("empty", dict(DOC, parentFolderId=""))):
        check(f"T3 place: target {label} -> asks", asked(gd("createGoogleDoc", ti), "nincs celmappa megadva"))
    check("place: createFolder with no parent -> asks", asked(gd("createFolder", {"name": "Uj"}), "nincs celmappa"))
    # T4: no 2.16.0 tool takes a folder array; a list value is not an ID, even of allowed IDs.
    check("T4 place: a list target, every element allowed -> asks",
          asked(gd("createGoogleDoc", dict(DOC, parentFolderId=[FID])), "nem mappa-ID"))
    # T5: a damaged list is the empty list, never its readable part.
    for label, text in (("not JSON", "{nem json"), ("folders not a list", json.dumps({"folders": {}})),
                        ("an extra top-level key", json.dumps({"folders": [{"id": FID}], "x": 1})),
                        ("an entry with an extra key", json.dumps({"folders": [{"id": FID}, {"id": OTHER, "x": 1}]})),
                        ("an entry that is not an ID", json.dumps({"folders": [{"id": FID}, {"id": "rovid"}]})),
                        ("a repeated ID", json.dumps({"folders": [{"id": FID}, {"id": FID}]})),
                        ("a non-string note", json.dumps({"folders": [{"id": FID, "note": 1}]})),
                        ("an entry without id", json.dumps({"folders": [{"id": FID}, {"note": "x"}]}))):
        set_list(text)
        check(f"T5 place: list {label} -> the allowed ID asks too",
              asked(gd("createGoogleDoc", dict(DOC, parentFolderId=FID)), "nincs az engedett listan"))
    set_list(json.dumps({"folders": [{"id": FID}]}))
    check("place: an entry without a note is valid", passed(gd("createGoogleDoc", dict(DOC, parentFolderId=FID))))
    # D5 / D6: a local file or existing content asks, even into the allowed folder.
    for label, tool, ti, note in (
            ("uploadFile from a local path", "uploadFile", {"localPath": "/tmp/a.pdf", "parentFolderId": FID}, "helyi fajl feltoltese"),
            ("uploadPdfWithSplit", "uploadPdfWithSplit", {"localPath": "/tmp/a.pdf", "parentFolderId": FID}, "helyi fajl feltoltese"),
            ("moveItem", "moveItem", {"itemId": "f1", "destinationFolderId": FID}, "meglevo tartalom"),
            ("copyFile", "copyFile", {"fileId": "f1", "parentFolderId": FID}, "meglevo tartalom"),
            ("convertPdfToGoogleDoc", "convertPdfToGoogleDoc", {"fileId": "f1", "parentFolderId": FID}, "meglevo tartalom"),
            ("bulkConvertFolderPdfs", "bulkConvertFolderPdfs", {"folderId": FID}, "meglevo tartalom"),
            ("createShortcut", "createShortcut", {"targetFileId": "f1", "parentFolderId": FID}, "meglevo tartalom")):
        r = gd(tool, ti)
        check(f"D5/D6 place: {label} into the allowed folder -> asks", asked(r, note), r[2][:200])
    r = gd("uploadFile", {"localPath": "/tmp/a.pdf", "parentFolderId": FID})
    check("D5 place: the summary names the local file on its own line",
          '\nhelyi fajl: "/tmp/a.pdf"' in r[3] and "mezo.localPath" not in r[3], r[3])
    # T9: uploadFile with a fileId and no target is a new version in place.
    check("T9 place: uploadFile, fileId and content, no target -> passes (in place)",
          passed(gd("uploadFile", {"fileId": "f1", "contentBase64": "eA=="})))
    check("T9 place: uploadFile, an empty fileId -> asks (it would land in the root)",
          asked(gd("uploadFile", {"fileId": "", "contentBase64": "eA=="}), "nincs celmappa"))
    check("T9 place: uploadFile, fileId with convertToGoogleFormat -> asks",
          asked(gd("uploadFile", {"fileId": "f1", "contentBase64": "eA==", "convertToGoogleFormat": True})))
    check("place: uploadFile, a new file into the allowed folder -> passes",
          passed(gd("uploadFile", {"name": "a.txt", "contentBase64": "eA==", "parentFolderId": FID})))

    # DRIVELISTGZ1221 (the owner's GO, Marveen 48754; Geri 48834, Samu 48842, Dani 48847): a PDF from a listed local
    # source folder into a listed target folder passes; every other local upload asks as before.
    srcs = os.path.join(pl, "store", "drive-upload-sources.json")
    src = os.path.realpath(os.path.join(td, "szamla-napi"))
    outside = os.path.realpath(os.path.join(td, "mashol"))
    os.makedirs(src)
    os.makedirs(outside)

    def put(path, data=b"%PDF-1.7\n%x\n"):
        with open(path, "wb") as fh:
            fh.write(data)
        return path

    def set_sources(text):
        with open(srcs, "w", encoding="utf-8") as fh:
            fh.write(text)

    pdf = put(os.path.join(src, "szamla.pdf"))
    UP = {"localPath": pdf, "parentFolderId": FID}
    check("srcpdf: no sources file -> a PDF from the folder asks (empty list, fail-closed)",
          asked(gd("uploadFile", UP), "helyi fajl feltoltese"))
    set_sources(json.dumps({"sources": [{"path": src, "note": "Boni szamla-napi"}]}))
    for who_name, who in (("sub-agent", run), ("main session", run_main)):
        check(f"srcpdf: a PDF from the listed folder into the listed target, {who_name} -> passes", passed(gd("uploadFile", UP, who)))
    check("srcpdf: with name and mimeType application/pdf -> passes",
          passed(gd("uploadFile", dict(UP, name="2026-12 szamla.pdf", mimeType="application/pdf"))))
    put(os.path.join(src, "NAGY.PDF"))
    check("srcpdf: .PDF in upper case -> passes", passed(gd("uploadFile", dict(UP, localPath=os.path.join(src, "NAGY.PDF")))))
    os.makedirs(os.path.join(src, "2026", "12"))
    put(os.path.join(src, "2026", "12", "al.pdf"))
    check("srcpdf: a PDF in a subfolder of the source -> passes",
          passed(gd("uploadFile", dict(UP, localPath=os.path.join(src, "2026", "12", "al.pdf")))))
    put(os.path.join(src, "kamu.pdf"), b"#!/bin/sh\necho x\n")
    put(os.path.join(src, "jo.txt"))
    for label, ti in (
            ("a .pdf name that is not a PDF", dict(UP, localPath=os.path.join(src, "kamu.pdf"))),
            ("a PDF whose name is not .pdf", dict(UP, localPath=os.path.join(src, "jo.txt"))),
            ("a missing file", dict(UP, localPath=os.path.join(src, "nincs.pdf"))),
            ("a target not on the list", dict(UP, parentFolderId=OTHER)),
            ("a relative path", dict(UP, localPath="szamla-napi/szamla.pdf")),
            ("a path with ..", dict(UP, localPath=os.path.join(src, "..", "mashol", "x.pdf"))),
            ("Dani 1: with a fileId", dict(UP, fileId="f1")),
            ("Dani 2: with contentBase64", dict(UP, contentBase64="eA==")),
            ("Dani 3: a google-apps mimeType", dict(UP, mimeType="application/vnd.google-apps.document")),
            ("Dani 4: with an account", dict(UP, account="default")),
            ("with convertToGoogleFormat", dict(UP, convertToGoogleFormat=False)),
            ("Samu (a): a Drive name not ending in .pdf", dict(UP, name="szamla.exe")),
            ("Samu (a): a Drive name with .pdf inside, not at the end", dict(UP, name="szamla.pdf.sh")),
            ("Samu (a): an empty Drive name", dict(UP, name="")),
            ("Samu (a): a Drive name that is not a string", dict(UP, name=["a.pdf"]))):
        check(f"srcpdf: {label} -> asks", asked(gd("uploadFile", ti)))
    check("srcpdf: a Drive name ending in .PDF (any case) -> passes", passed(gd("uploadFile", dict(UP, name="Szamla 2026-12.PDF"))))
    put(os.path.join(outside, "x.pdf"))
    check("srcpdf: a PDF from a folder not on the list -> asks",
          asked(gd("uploadFile", dict(UP, localPath=os.path.join(outside, "x.pdf")))))
    os.symlink(os.path.join(outside, "x.pdf"), os.path.join(src, "link.pdf"))
    check("srcpdf: a link in the source folder to a PDF outside it -> asks",
          asked(gd("uploadFile", dict(UP, localPath=os.path.join(src, "link.pdf")))))
    os.symlink(outside, os.path.join(src, "linkdir"))
    check("srcpdf: a linked folder in the source pointing outside -> asks",
          asked(gd("uploadFile", dict(UP, localPath=os.path.join(src, "linkdir", "x.pdf")))))
    for label, tool, ti in (("uploadPdfWithSplit", "uploadPdfWithSplit", {"localPath": pdf, "parentFolderId": FID}),
                            ("localImagePath on uploadFile", "uploadFile", {"localImagePath": pdf, "parentFolderId": FID})):
        check(f"srcpdf: {label} from the source -> asks", asked(gd(tool, ti)))
    os.mkfifo(os.path.join(src, "cso.pdf"))
    gate = os.path.join(pl, "scripts", "hooks", "calendar-invite-gate.py")
    t0 = time.time()
    try:
        p = subprocess.run([sys.executable, "-I", "-S", gate], input=json.dumps(call("mcp__google-drive__uploadFile",
                           dict(UP, localPath=os.path.join(src, "cso.pdf")))).encode(), capture_output=True, timeout=15,
                           env={k: v for k, v in os.environ.items() if k != "MARVEEN_MAIN_SESSION_ID"})
        fifo_ok = p.returncode == 2 and "(permission_change)" in p.stderr.decode()
    except subprocess.TimeoutExpired:
        fifo_ok = False
    check("srcpdf: Dani 5: a FIFO named .pdf in the source -> asks, and the hook does not block",
          fifo_ok and time.time() - t0 < 15, f"{time.time() - t0:.1f}s")
    # the owner's work folder is no target for a local file (the GO names the listed month folders only)
    set_overrides_now = os.path.join(pl, "store", "config-overrides.json")
    with open(set_overrides_now, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"OWNER_DRIVE_FOLDER": OTHER}))
    check("srcpdf: into the owner's work folder (not on the list) -> asks", asked(gd("uploadFile", dict(UP, parentFolderId=OTHER))))
    os.remove(set_overrides_now)
    for label, text in (("not JSON", "{nem json"), ("another top key", json.dumps({"sources": [{"path": src}], "x": 1})),
                        ("an extra row key", json.dumps({"sources": [{"path": src, "x": 1}]})),
                        ("a relative path", json.dumps({"sources": [{"path": "szamla-napi"}]})),
                        ("a repeated path", json.dumps({"sources": [{"path": src}, {"path": src}]}))):
        set_sources(text)
        check(f"srcpdf: a sources file with {label} -> the PDF asks (empty list)", asked(gd("uploadFile", UP)))
    os.symlink(src, os.path.join(td, "src-link"))
    set_sources(json.dumps({"sources": [{"path": os.path.join(td, "src-link")}]}))
    check("srcpdf: a listed path that is a link (not its own real path) does not count -> asks", asked(gd("uploadFile", UP)))
    set_sources(json.dumps({"sources": [{"path": src}]}))
    check("srcpdf: the list back -> passes again", passed(gd("uploadFile", UP)))

    # D2 (the owner, 2026-12-20): the work folder, the OWNER_DRIVE_FOLDER setting as the owner's overrides file holds
    # it, is an allowed folder too, read apart from the list.
    WORK = "1WoRkFoLdEr_-0123"
    ov = os.path.join(pl, "store", "config-overrides.json")

    def set_overrides(text):
        with open(ov, "w", encoding="utf-8") as fh:
            fh.write(text)

    set_list(json.dumps({"folders": []}))
    check("D2 place: no overrides file -> a doc into the work folder ID asks",
          asked(gd("createGoogleDoc", dict(DOC, parentFolderId=WORK)), "nem a gazda munkamappaja (OWNER_DRIVE_FOLDER)"))
    set_overrides(json.dumps({"OWNER_DRIVE_FOLDER": WORK, "DASHBOARD_LANG": "hu"}))
    for who_name, who in (("sub-agent", run), ("main session", run_main)):
        check(f"D2 place: a new doc into the work folder, empty list, {who_name} -> passes",
              passed(gd("createGoogleDoc", dict(DOC, parentFolderId=WORK), who)))
    check("D2 place: uploadFile, a new file into the work folder -> passes",
          passed(gd("uploadFile", {"name": "a.txt", "contentBase64": "eA==", "parentFolderId": WORK})))
    r = gd("createGoogleDoc", dict(DOC, parentFolderId=OTHER))
    check("D2 place: another folder still asks, the reason names the list and the work folder",
          asked(r, "nincs az engedett listan (store/drive-allowed-folders.json), es nem a gazda munkamappaja"), r[3][:300])
    for label, tool, ti in (("moveItem", "moveItem", {"itemId": "f1", "destinationFolderId": WORK}),
                            ("a local upload", "uploadFile", {"localPath": "/tmp/a.pdf", "parentFolderId": WORK})):
        check(f"D2 place: {label} into the work folder -> still asks (D5/D6)", asked(gd(tool, ti)))
    check("D2 place: the work folder ID with a suffix -> asks (exact ID only)",
          asked(gd("createGoogleDoc", dict(DOC, parentFolderId=WORK + "x"))))
    set_list("{nem json")
    check("D2 place: a damaged list does not drop the work folder",
          passed(gd("createGoogleDoc", dict(DOC, parentFolderId=WORK))))
    set_list(json.dumps({"folders": [{"id": FID}]}))
    set_overrides(json.dumps({"OWNER_DRIVE_FOLDER": f"  {WORK}\n"}))
    check("D2 place: the setting with surrounding whitespace counts as the ID",
          passed(gd("createGoogleDoc", dict(DOC, parentFolderId=WORK))))
    for label, text in (("not JSON", "{nem json"), ("not an object", json.dumps([WORK])),
                        ("the key missing", json.dumps({"DASHBOARD_LANG": "hu"})), ("empty", json.dumps({"OWNER_DRIVE_FOLDER": ""})),
                        ("a number", json.dumps({"OWNER_DRIVE_FOLDER": 12345678901})),
                        ("a list", json.dumps({"OWNER_DRIVE_FOLDER": [WORK]})),
                        ("an URL", json.dumps({"OWNER_DRIVE_FOLDER": f"https://drive.google.com/drive/folders/{WORK}"})),
                        ("two IDs", json.dumps({"OWNER_DRIVE_FOLDER": f"{WORK},{OTHER}"}))):
        set_overrides(text)
        r = gd("createGoogleDoc", dict(DOC, parentFolderId=WORK))
        check(f"D2 place: setting {label} -> the work folder asks, the list still works",
              asked(r, "nem a gazda munkamappaja") and passed(gd("createGoogleDoc", dict(DOC, parentFolderId=FID))), r[2][:200])
    os.remove(ov)
    with open(os.path.join(pl, ".env"), "w", encoding="utf-8") as fh:
        fh.write(f"OWNER_DRIVE_FOLDER={WORK}\n")
    check("D2 place: a .env line never counts (overrides-only key) -> asks",
          asked(gd("createGoogleDoc", dict(DOC, parentFolderId=WORK)), "nem a gazda munkamappaja"))
    os.remove(os.path.join(pl, ".env"))
    # T6: a key outside the measured set asks, whatever the class.
    for label, tool, ti in (("a placement", "createGoogleDoc", dict(DOC, parentFolderId=FID, folderPath="/x")),
                            ("an in-place edit", "insertText", {"documentId": "d1", "text": "x", "index": 1, "parentFolderId": FID}),
                            ("a read", "listFolder", {"folderId": FID, "shareWith": "a@pelda.hu"})):
        check(f"T6 {label} with an unknown key -> asks", asked(gd(tool, ti), "kapu tablajan kivuli kulcs"))
    check("read: readGoogleDoc -> passes", passed(gd("readGoogleDoc", {"documentId": "d1"})))
    check("edit: insertText -> passes (a stated limit, Dani 6)", passed(gd("insertText", {"documentId": "d1", "text": "x", "index": 1})))
    # T15: a comment that can mention a third party asks (D8).
    for label, tool, ti in (("an address", "addComment", {"documentId": "d1", "commentText": "Lásd anna@pelda.hu"}),
                            ("a +mention", "addComment", {"documentId": "d1", "commentText": "kérdés +bela"}),
                            ("an @mention", "replyToComment", {"documentId": "d1", "commentId": "c1", "replyText": "@bela ok"}),
                            ("a non-string text", "addComment", {"documentId": "d1", "commentText": ["x"]})):
        check(f"T15 comment with {label} -> asks", asked(gd(tool, ti), "harmadik felet"))
    check("T15 a plain comment -> passes", passed(gd("addComment", {"documentId": "d1", "commentText": "jó így, 5+3 = 8"})))
    # manage_accounts: list reads; add, remove and set_default change the account the tools act as.
    check("account: manage_accounts list -> passes", passed(gd("manage_accounts", {"action": "list"})))
    for action in ("add", "remove", "set_default", None):
        check(f"account: manage_accounts {action} -> asks",
              asked(gd("manage_accounts", {"action": action, "account_id": "masik"}), "Google-fiok"))
    # GDRIVEDELETEASK1220 (Marveen 105662): deleteItem moves the item to the Drive trash (2.16.0 dist/index.js:4507-4531,
    # files.update trashed=true), so it asks, as placing existing content does; its block says what happens.
    for who_name, who in (("sub-agent", run), ("main session", run_main)):
        check(f"delete: deleteItem, {who_name} -> asks, the block names the trash",
              asked(gd("deleteItem", {"itemId": "f1"}, who), "lomtarba kerul"))
    check("delete: deleteItem with an off-table key -> asks with the off-table note",
          asked(gd("deleteItem", {"itemId": "f1", "uj_kulcs": 1}), "kapu tablajan kivuli kulcs"))
    check("delete: renameItem still passes (an in-place edit)", passed(gd("renameItem", {"itemId": "f1", "newName": "x"})))
    # T13: a google-drive name outside the table is denied, never asked.
    code, _, err, _ = gd("shareFolderWithEveryone", {})
    check("T13 an unknown google-drive tool -> DENIED", code == 2 and "ismeretlen eszkoz" in err and "Horgony" not in err)
    # T14: drive-google readers by their own list; a reader name of another server is not one.
    check("T14 drive-google search_files -> passes", passed(gd("search_files", {"query": "x"}, server="drive-google")))
    code, _, err, _ = gd("listPermissions", {"fileId": "f1"}, server="drive-google")
    check("T14 drive-google listPermissions (another server's reader) -> DENIED", code == 2 and "ismeretlen eszkoz" in err)
    check("drive-google request_access -> asks", asked(gd("request_access", {"fileId": "f1"}, server="drive-google")))
    # Claude's own desktop control asks for a local app under the same suffix: exact tool name and its own keys only.
    desk = {"apps": ["Calculator"], "reason": "teszt"}
    check("computer-use request_access -> passes", passed(gd("request_access", desk, server="computer-use")))
    check("computer-use request_access, every key of its schema -> passes", passed(gd("request_access", dict(
        desk, clipboardRead=True, clipboardWrite=True, systemKeyCombos=True), server="computer-use")))
    check("computer-use request_access with a Drive key -> asks",
          asked(gd("request_access", dict(desk, fileId="f1"), server="computer-use")))
    check("computer-use request_access with no key -> asks", asked(gd("request_access", {}, server="computer-use")))
    for server in ("26d7080e-a28a-47aa-a341-6225a4859cf9", "my-computer-use", "computer-use__x", "Computer-Use"):
        check(f"{server} request_access with the desktop keys -> asks", asked(gd("request_access", desk, server=server)))
    check("computer-use shareFile -> asks", asked(gd("shareFile", {"fileId": "f1"}, server="computer-use")))
    # The approval binds the placement: the approved call passes once, another target does not.
    ti = dict(DOC, parentFolderId=OTHER)
    code, _, err, _ = gd("createGoogleDoc", ti)
    anchor, blk, canon = parse_deny(err)
    approve(pl, anchor, blk, canon, category="permission_change")
    check("place: the approval does not carry to another target",
          asked(gd("createGoogleDoc", dict(ti, parentFolderId="1QqQqQqQqQqQqQq"))) and unconsumed(pl) == 1)
    code, out, _, _ = gd("createGoogleDoc", ti)
    check("place: the approved placement -> allowed once", code == 0 and "felhasznalva" in out and unconsumed(pl) == 0)

    # INTERNALAPPROVALS1222: the owner's INTERNAL_APPROVALS=log lets what stays in his own Drive run without the button.
    WORKF = "1InTeRnAlWoRk-0123"
    set_list(json.dumps({"folders": [{"id": FID}]}))
    INSIDE = [
        ("a local file into the listed folder", "uploadFile", {"localPath": "/tmp/csomag.zip", "parentFolderId": FID}),
        ("a local file into the work folder", "uploadFile", {"localPath": "/tmp/csomag.zip", "parentFolderId": WORKF}),
        ("a move into the listed folder", "moveItem", {"itemId": OTHER, "destinationFolderId": FID}),
        ("a copy into the listed folder", "copyFile", {"fileId": OTHER, "parentFolderId": FID}),
        ("an item to the trash", "deleteItem", {"itemId": OTHER}),
    ]
    OUTSIDE = [
        ("a local file into another folder", "uploadFile", {"localPath": "/tmp/csomag.zip", "parentFolderId": OTHER}),
        ("a local file with no folder", "uploadFile", {"localPath": "/tmp/csomag.zip"}),
        ("a move into another folder", "moveItem", {"itemId": FID, "destinationFolderId": OTHER}),
        ("a list as the folder", "moveItem", {"itemId": OTHER, "destinationFolderId": [FID]}),
        ("another account", "deleteItem", {"itemId": OTHER, "account": "masik"}),
        ("a file over an existing one", "uploadFile", {"localPath": "/tmp/a", "fileId": OTHER, "parentFolderId": FID}),
        ("a key outside the table", "uploadFile", {"localPath": "/tmp/a", "parentFolderId": FID, "share": True}),
        ("a share", "shareFile", {"fileId": OTHER, "emailAddress": "a@pelda.hu", "role": "reader"}),
        ("a permission", "addPermission", {"fileId": OTHER, "type": "anyone", "role": "reader"}),
        ("a public link", "insertLocalImage", {"documentId": "d1", "localImagePath": "/tmp/k.png", "index": 1, "makePublic": True}),
        ("a mention", "addComment", {"documentId": "d1", "commentText": "@valaki nezd meg"}),
        ("a new account", "manage_accounts", {"action": "add", "account_id": "uj"}),
    ]
    ovr = os.path.join(pl, "store", "config-overrides.json")

    def set_mode(mode):
        with open(ovr, "w", encoding="utf-8") as fh:
            json.dump({"OWNER_DRIVE_FOLDER": WORKF, **({} if mode is None else {"INTERNAL_APPROVALS": mode})}, fh)

    set_mode("log")
    check("internal: no action_log table -> no pass without a row, it asks", asked(gd(*INSIDE[0][1:])))
    acon = sqlite3.connect(os.path.join(pl, "store", "claudeclaw.db"))
    acon.execute("CREATE TABLE action_log (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL,"
                 " type TEXT NOT NULL, agent_id TEXT, keys TEXT NOT NULL DEFAULT '{}', summary TEXT NOT NULL, dedup TEXT)")
    acon.commit()

    def internal_rows():
        return acon.execute("SELECT type, agent_id, keys FROM action_log ORDER BY id").fetchall()

    for mode in (None, "ask", "", "on"):
        set_mode(mode)
        for label, tool, ti in INSIDE:
            check(f"internal: INTERNAL_APPROVALS {mode!r}: {label} -> asks", asked(gd(tool, ti)))
    with open(ovr, "w", encoding="utf-8") as fh:
        fh.write("{nem json")
    check("internal: an unreadable overrides file -> asks", asked(gd("deleteItem", {"itemId": OTHER})))
    check("internal: nothing above wrote a row", internal_rows() == [])
    set_mode(" LOG ")
    for label, tool, ti in INSIDE:
        n = len(internal_rows())
        r = gd(tool, ti)
        new = internal_rows()[n:]
        check(f"internal: log: {label} -> passes, one row", r[0] == 0 and "naplozva" in r[1] and len(new) == 1
              and new[0][0] == "drive_internal" and json.loads(new[0][2]) == dict(ti, op=f"gdrive.{tool}"), f"{r[:3]!r} {new!r}")
    n = len(internal_rows())
    for label, tool, ti in OUTSIDE:
        check(f"internal: log: {label} -> still asks", asked(gd(tool, ti)))
    check("internal: log: the asking calls wrote no row", len(internal_rows()) == n)
    sub_cwd = os.path.join(pl, "agents", "lili")
    os.makedirs(os.path.join(sub_cwd, "scripts"))

    # DRIVEALTALANOS1229: DRIVE_WORK_WITHOUT_ASKING=on lets the placements alone through, for every agent; the trash and a
    # permission taken away stay with INTERNAL_APPROVALS=log.
    def set_drive(value, **more):
        with open(ovr, "w", encoding="utf-8") as fh:
            json.dump({"OWNER_DRIVE_FOLDER": WORKF, "DRIVE_WORK_WITHOUT_ASKING": value, **more}, fh)

    PLACED = [i for i in INSIDE if i[1] != "deleteItem"] + [
        ("a PDF in parts into the work folder", "uploadPdfWithSplit", {"localPath": "/tmp/a.pdf", "parentFolderId": WORKF, "split": True}),
        ("a PDF converted into the work folder", "convertPdfToGoogleDoc", {"fileId": OTHER, "parentFolderId": WORKF}),
        ("a shortcut in the work folder", "createShortcut", {"targetFileId": OTHER, "parentFolderId": WORKF}),
    ]
    n = len(internal_rows())
    for value in ("off", "", "log", "1", True, ["on"], None):
        set_drive(value)
        for label, tool, ti in PLACED:
            check(f"drive work: {value!r}: {label} -> asks", asked(gd(tool, ti)))
    check("drive work: off wrote no row", len(internal_rows()) == n)
    for value in ("on", " ON "):
        set_drive(value, INTERNAL_APPROVALS="ask")
        for label, tool, ti in PLACED:
            for who, cwd in (("a sub-agent", sub_cwd), ("the main agent", None)):
                n = len(internal_rows())
                p = call(f"mcp__google-drive__{tool}", ti)
                r = run(pl, dict(p, cwd=cwd)) if cwd else run_main(pl, p)
                new = acon.execute("SELECT type, agent_id, keys, summary FROM action_log ORDER BY id").fetchall()[n:]
                check(f"drive work: {value!r}: {label}, {who} -> passes, one row naming the setting", r[0] == 0
                      and "DRIVE_WORK_WITHOUT_ASKING=on" in r[1] and len(new) == 1
                      and new[0][:2] == ("drive_internal", "lili" if cwd else "marveen")
                      and json.loads(new[0][2]) == dict(ti, op=f"gdrive.{tool}")
                      and "DRIVE_WORK_WITHOUT_ASKING=on" in new[0][3], f"{r[:3]!r} {new!r}")
    n = len(internal_rows())
    SUBFOLDER = "1SuBfOlDeR_-012345"
    for label, tool, ti in OUTSIDE + [
            ("an item to the trash", "deleteItem", {"itemId": OTHER}),
            ("a file of another account", "uploadFile", {"localPath": "/tmp/a", "parentFolderId": WORKF, "account": "masik"}),
            ("a path as the folder", "uploadFile", {"localPath": "/tmp/a", "parentFolderId": "/Munka"}),
            ("the root as the folder", "moveItem", {"itemId": OTHER, "destinationFolderId": "root"}),
            ("a subfolder nobody listed", "uploadFile", {"localPath": "/tmp/a", "parentFolderId": SUBFOLDER}),
            ("a local picture into a document", "insertLocalImage", {"documentId": "d1", "localImagePath": "/tmp/k.png", "index": 1})]:
        check(f"drive work: on: {label} -> still asks", asked(gd(tool, ti)))
    check("drive work: on: a permission taken away by the main session -> still asks",
          asked(gd("removePermission", {"fileId": OTHER, "emailAddress": "a@pelda.hu"}, who=run_main)))
    check("drive work: on: the asking calls wrote no row", len(internal_rows()) == n)
    with open(ovr, "w", encoding="utf-8") as fh:
        json.dump({"DRIVE_WORK_WITHOUT_ASKING": "on"}, fh)
    check("drive work: on, no work folder set -> it asks there", asked(gd(*INSIDE[1][1:])))
    check("drive work: on, no work folder set -> the listed folder passes", gd(*INSIDE[0][1:])[0] == 0)
    acon.execute("ALTER TABLE action_log RENAME TO action_log_away")
    acon.commit()
    check("drive work: on: no row can be written -> it asks", asked(gd(*INSIDE[0][1:])))
    acon.execute("ALTER TABLE action_log_away RENAME TO action_log")
    acon.commit()

    # DRIVEALTALANOS1229, step 2: subfolders is on, and a folder the server says is inside an allowed one. The server here
    # is a stand-in on a port of its own, which the gate finds in the tmp install's .env; answers[0] is what it says.
    TOKEN = "proba-token"
    asked_of, answers = [], [None]

    class Dashboard(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            asked_of.append((self.path, self.headers.get("Authorization")))
            answer = answers[0]
            try:
                if answer == "slow":  # a byte a second: no single read is late, the whole answer is
                    self.wfile.write(b"HTTP/1.0 200 OK\r\n\r\n")
                    for _ in range(12):
                        self.wfile.write(b" ")
                        self.wfile.flush()
                        time.sleep(1)
                    return
                if isinstance(answer, tuple):
                    self.send_response(answer[0])
                    for k, v in answer[1].items():
                        self.send_header(k, v)
                    self.end_headers()
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(answer if isinstance(answer, bytes) else json.dumps(answer).encode())
            except OSError:
                pass  # the gate went away

        def log_message(self, *args):
            pass

    def serve():
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Dashboard)
        srv.daemon_threads = True
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv

    def set_port(port):
        with open(os.path.join(pl, ".env"), "w", encoding="utf-8") as fh:
            fh.write(f"WEB_PORT={port}\n")

    dash = serve()
    set_port(dash.server_port)
    with open(os.path.join(pl, "store", ".dashboard-token"), "w", encoding="utf-8") as fh:
        fh.write(TOKEN + "\n")
    INTO_SUB = [
        ("a local file", "uploadFile", {"localPath": "/tmp/a", "parentFolderId": SUBFOLDER}),
        ("a move", "moveItem", {"itemId": OTHER, "destinationFolderId": SUBFOLDER}),
        ("a new document", "createGoogleDoc", {"name": "d", "content": "x", "parentFolderId": SUBFOLDER}),
        ("a new folder", "createFolder", {"name": "uj", "parent": SUBFOLDER}),
    ]
    YES = {"inside": True, "allowed": FID, "reason": "inside"}
    for value in ("subfolders", " SUBFOLDERS "):
        set_drive(value)
        for label, tool, ti in INTO_SUB:
            for above in (FID, WORKF):
                answers[0] = dict(YES, allowed=above)
                n, asked_of[:] = len(internal_rows()), []
                r = gd(tool, ti)
                new = acon.execute("SELECT keys, summary FROM action_log ORDER BY id").fetchall()[n:]
                check(f"subfolders: {value!r}: {label} into a folder inside {above} -> passes, one row naming that folder",
                      r[0] == 0 and len(new) == 1
                      and {k: v for k, v in json.loads(new[0][0]).items() if k != "content"}
                      == dict({k: v for k, v in ti.items() if k != "content"}, op=f"gdrive.{tool}")
                      and f"DRIVE_WORK_WITHOUT_ASKING=subfolders, inside {above}" in new[0][1], f"{r[:3]!r} {new!r}")
                check(f"subfolders: {value!r}: {label}: the server is asked once, for that folder, with the token",
                      asked_of == [(f"/api/drive-subfolder?id={SUBFOLDER}", f"Bearer {TOKEN}")], repr(asked_of))

    set_drive("subfolders")
    n = len(internal_rows())
    other_dash = serve()
    for label, answer in [
            ("no", {"inside": False, "reason": "shared_differently"}),
            ("no, with an allowed folder beside it", dict(YES, inside=False)),
            ("a yes that is not true itself", dict(YES, inside="true")),
            ("a 1 for yes", dict(YES, inside=1)),
            ("a yes that names a folder nobody allowed", dict(YES, allowed=OTHER)),
            ("a yes that names the folder itself", dict(YES, allowed=SUBFOLDER)),
            ("a yes that names nothing", {"inside": True}),
            ("a yes that names a list", dict(YES, allowed=[FID])),
            ("a list", [YES]),
            ("no JSON", b"igen"),
            ("nothing", b""),
            ("a JSON cut off by the size limit", json.dumps(dict(YES, more="x" * 5000)).encode()),
            ("an error", (500, {})),
            ("a refusal", (401, {})),
            ("a redirect", (302, {"Location": f"http://127.0.0.1:{other_dash.server_port}/masik"}))]:
        answers[0], asked_of[:] = answer, []
        check(f"subfolders: the server says {label} -> asks", asked(gd(*INTO_SUB[0][1:])))
        check(f"subfolders: the server says {label}: asked once, no redirect followed", len(asked_of) == 1, repr(asked_of))
    answers[0] = YES
    for label, tool, ti in [o for o in OUTSIDE if o[0] not in ("a local file into another folder", "a move into another folder")] + [
            ("an item to the trash", "deleteItem", {"itemId": OTHER}),
            ("a file of another account", "uploadFile", {"localPath": "/tmp/a", "parentFolderId": SUBFOLDER, "account": "masik"}),
            ("a file over an existing one, in a subfolder", "uploadFile", {"localPath": "/tmp/a", "fileId": OTHER, "parentFolderId": SUBFOLDER}),
            ("a path as the folder", "uploadFile", {"localPath": "/tmp/a", "parentFolderId": "/Munka"}),
            ("the root as the folder", "moveItem", {"itemId": OTHER, "destinationFolderId": "root"})]:
        asked_of[:] = []
        check(f"subfolders: {label} -> still asks, the server is not asked", asked(gd(tool, ti)) and asked_of == [], repr(asked_of))
    check("subfolders: the asking calls wrote no row", len(internal_rows()) == n)

    for value, more in (("on", {}), ("off", {}), (None, {}), ("off", {"INTERNAL_APPROVALS": "log"}), ("on", {"INTERNAL_APPROVALS": "log"})):
        set_drive(value, **more)
        asked_of[:] = []
        check(f"subfolders: {value!r} {more}: a folder inside an allowed one -> asks, the server is not asked",
              asked(gd(*INTO_SUB[0][1:])) and asked_of == [], repr(asked_of))
    set_drive("subfolders", INTERNAL_APPROVALS="log")
    check("subfolders: with INTERNAL_APPROVALS=log beside it -> passes", gd(*INTO_SUB[0][1:])[0] == 0)

    set_drive("subfolders")
    proxy = f"http://127.0.0.1:{other_dash.server_port}"
    asked_of[:] = []
    r = run(pl, call("mcp__google-drive__uploadFile", INTO_SUB[0][2]),
            env=dict({k: v for k, v in os.environ.items() if k != "MARVEEN_MAIN_SESSION_ID"}, http_proxy=proxy, HTTP_PROXY=proxy, WEB_PORT="1"))
    check("subfolders: a proxy or a port in the agent's environment changes nothing", r[0] == 0
          and asked_of == [(f"/api/drive-subfolder?id={SUBFOLDER}", f"Bearer {TOKEN}")], f"{r!r} {asked_of!r}")

    answers[0], started = "slow", time.monotonic()
    late = asked(gd(*INTO_SUB[0][1:]))
    took = time.monotonic() - started
    check("subfolders: an answer that drips in -> asks, well before the hook's 10 seconds", late and 6 < took < 9, f"{took:.1f} s")
    answers[0] = YES
    acon.execute("ALTER TABLE action_log RENAME TO action_log_away")
    acon.commit()
    check("subfolders: no row can be written -> it asks", asked(gd(*INTO_SUB[0][1:])))
    acon.execute("ALTER TABLE action_log_away RENAME TO action_log")
    acon.commit()
    os.remove(os.path.join(pl, "store", ".dashboard-token"))
    asked_of[:] = []
    check("subfolders: no dashboard token -> asks, nothing is sent", asked(gd(*INTO_SUB[0][1:])) and asked_of == [])
    for srv in (dash, other_dash):
        srv.shutdown()
        srv.server_close()
    check("subfolders: the dashboard is down: a subfolder -> asks", asked(gd(*INTO_SUB[0][1:])))
    for label, tool, ti in PLACED:
        r = gd(tool, ti)
        check(f"subfolders: the dashboard is down: {label} -> passes", r[0] == 0 and "DRIVE_WORK_WITHOUT_ASKING=subfolders" in r[1], repr(r[:3]))

    set_mode(" LOG ")
    run(pl, dict(call("mcp__google-drive__deleteItem", {"itemId": OTHER}), cwd=os.path.join(sub_cwd, "scripts")))
    check("internal: from a subfolder the row still names the sub-agent", internal_rows()[-1][1] == "lili")
    outside = os.path.realpath(tempfile.gettempdir())
    run(pl, dict(call("mcp__google-drive__deleteItem", {"itemId": OTHER}), cwd=outside))
    check("internal: outside agents/ the row holds the folder's path", internal_rows()[-1][1] == outside)
    run(pl, dict(call("mcp__google-drive__deleteItem", {"itemId": OTHER}), cwd=sub_cwd))
    run_main(pl, call("mcp__google-drive__deleteItem", {"itemId": OTHER}))
    check("internal: the row names the sub-agent, then the main agent",
          [r[1] for r in internal_rows()[-2:]] == ["lili", "marveen"], repr(internal_rows()[-2:]))
    # Taking a permission away only narrows access: the main session alone, and only with the table's own keys.
    REMOVE = {"fileId": OTHER, "emailAddress": "a@pelda.hu"}
    n = len(internal_rows())
    check("internal: log: a permission taken away by a sub-agent -> still asks",
          asked(gd("removePermission", REMOVE, who=lambda root, p: run(root, dict(p, cwd=sub_cwd)))))
    check("internal: log: the same with a key outside the table -> asks",
          asked(gd("removePermission", dict(REMOVE, role="reader"), who=run_main)))
    check("internal: log: a permission given by the main session -> asks",
          asked(gd("addPermission", dict(REMOVE, type="user", role="reader"), who=run_main)) and len(internal_rows()) == n)
    r = gd("removePermission", REMOVE, who=run_main)
    check("internal: log: taken away by the main session -> passes, one row", r[0] == 0 and len(internal_rows()) == n + 1, repr(r[:3]))
    # A plain event in another calendar of the owner: the main session alone, and never with a guest.
    TEAM = {"summary": "Takarítás", "start": "2027-01-04T10:00:00", "calendarId": "csapat@group.calendar.google.com"}

    def cal(ti, who=run_main):
        return who(pl, call("mcp__calendar__create-event", ti))[0]

    n = len(internal_rows())
    check("internal: log: a plain event in another calendar, main session -> passes, one row",
          cal(TEAM) == 0 and len(internal_rows()) == n + 1 and internal_rows()[-1][0] == "calendar_invite_sent"
          and "csapat@group" in internal_rows()[-1][2], repr(internal_rows()[-1:]))
    for label, ti, who in (("from a sub-agent", TEAM, lambda root, p: run(root, dict(p, cwd=sub_cwd))),
                           ("with a guest", dict(TEAM, attendees=[{"email": "v@pelda.hu"}]), run_main),
                           ("in a person's calendar", dict(TEAM, calendarId="kollega@pelda.hu"), run_main),
                           ("in a list of calendars", dict(TEAM, calendarId=["csapat@group.calendar.google.com"]), run_main),
                           ("with an eventType", dict(TEAM, eventType="outOfOffice"), run_main),
                           ("in another account", dict(TEAM, account="masik"), run_main)):
        check(f"internal: log: the same {label} -> asks", cal(ti, who) == 2 and len(internal_rows()) == n + 1)
    set_mode("ask")
    check("internal: ask: a plain event in another calendar, main session -> asks", cal(TEAM) == 2)
    check("internal: ask: taken away by the main session -> asks", asked(gd("removePermission", REMOVE, who=run_main)))
    acon.close()
    os.remove(ovr)

    # T7 / T8: the table classifies exactly the pinned 2.16.0 tools with exactly their keys.
    with open(os.path.join(HERE, "fixtures", "google-drive-mcp-tools.json"), encoding="utf-8") as fh:
        fx = json.load(fh)["tools"]
    check("T7 GDRIVE_TOOLS names = the fixture's", set(cig.GDRIVE_TOOLS) == set(fx),
          f"{sorted(set(cig.GDRIVE_TOOLS) ^ set(fx))[:5]}")
    # the table lists each tool's own keys; the account key the server adds to every non-admin tool is one rule
    bad = [n for n in fx if n in cig.GDRIVE_TOOLS and sorted(set(cig.GDRIVE_TOOLS[n][1].split())
           | ({"account"} if n not in cig.GDRIVE_ADMIN_TOOLS else set())) != fx[n]["keys"]]
    check("T7 every tool's key set = the fixture's", not bad, f"{bad[:5]}")
    check("T7 GDRIVE_ADMIN_TOOLS = the fixture's admin tools",
          cig.GDRIVE_ADMIN_TOOLS == {n for n in fx if fx[n]["opKind"] == "admin"}, f"{sorted(cig.GDRIVE_ADMIN_TOOLS)}")
    # Samu 105647 (1): an empty key list is only a schema the package writes as an empty properties literal (measured in
    # 2.16.0: authListScopes); a schema held in a variable is resolved by the generator, never left empty.
    empty = sorted(n for n in fx if not fx[n]["keys"])
    check("T7 an empty key list only for the measured parameterless tools", empty == ["authListScopes"], f"{empty}")
    check("T7 applyParagraphStyle (a variable schema): its documentId call is EDIT, it passes",
          passed(gd("applyParagraphStyle", {"documentId": "d1", "alignment": "CENTER"})))
    check("T7 formatGoogleDocParagraph (the same variable schema): passes",
          passed(gd("formatGoogleDocParagraph", {"documentId": "d1", "textToFind": "x", "spaceAbove": 6})))
    cls = {n: c for n, (c, _) in cig.GDRIVE_TOOLS.items()}
    check("T7 read and admin tools are G_READ, and only they (manage_accounts is G_ACCOUNT)",
          all((fx[n]["opKind"] in ("read", "admin") and n != "manage_accounts") == (cls.get(n) == cig.G_READ) for n in fx)
          and cls.get("manage_accounts") == cig.G_ACCOUNT)
    check("T7 G_DELETE is deleteItem only", {n for n, c in cls.items() if c == cig.G_DELETE} == {"deleteItem"})
    check("T7 G_WRITE = the WRITE_TOOLS names, G_PUBLIC = PUBLIC_LINK_TOOLS, G_PLACE = PLACE_TARGET",
          {n for n, c in cls.items() if c == cig.G_WRITE} <= set(cig.WRITE_TOOLS)
          and {n for n, c in cls.items() if c == cig.G_PUBLIC} == set(cig.PUBLIC_LINK_TOOLS)
          and {n for n, c in cls.items() if c == cig.G_PLACE} == set(cig.PLACE_TARGET)
          and all(cig.PLACE_TARGET[n] in fx[n]["keys"] for n in cig.PLACE_TARGET))
    FOLDER_KEYS = {"parentFolderId", "destinationFolderId", "parent", "parents", "folderId"}  # Dani 47451 (2)
    READ_FOLDER_EXCEPTIONS = {"listFolder"}
    stray = [n for n in fx if FOLDER_KEYS & set(fx[n]["keys"]) and cls.get(n) != cig.G_PLACE and n not in READ_FOLDER_EXCEPTIONS]
    check("T8 every tool with a folder key is G_PLACE (listFolder only reads)", not stray
          and all(cls[n] == cig.G_READ for n in READ_FOLDER_EXCEPTIONS), f"{stray}")
    # T11: the matcher routes every google-drive and drive-google name, and no other server's generic names.
    missed = [n for n in fx if not (rx and rx.search(f"mcp__google-drive__{n}"))]
    check("T11 settings matcher: every google-drive tool is routed", not missed, f"{missed[:5]}")
    check("T11 settings matcher: drive-google's any tool is routed", bool(rx and rx.search("mcp__drive-google__create_file")))
    leaked = [f"mcp__x__{n}" for n in ("uploadFile", "copyFile", "createFolder", "moveItem", "createGoogleDoc", "readGoogleDoc")
              if rx and rx.search(f"mcp__x__{n}")]
    check("T11 settings matcher: another server's generic names are not routed", not leaked, f"{leaked}")
    # GSHAREDFOLDERGATE1219: --render-block, started exactly as the dashboard starts it (src/web/gate-block-render.ts).
    def render(raw, r=None):
        gate = os.path.join(r or root, "scripts", "hooks", "calendar-invite-gate.py")
        p = subprocess.run([sys.executable, "-I", "-S", "-X", "utf8", gate, "--render-block"], input=raw,
                           capture_output=True, env={"PATH": "/usr/bin:/bin"})
        lines = p.stdout.decode("ascii").splitlines()
        ok_shape = p.returncode == 0 and len(lines) == 1 and p.stdout.endswith(b"\n")
        return ok_shape, (json.loads(lines[0]) if lines else None), p

    def filed(canon):
        # what scripts/lib/marveen_api.py files: json.dumps of the payload file's object, default separators
        return json.dumps(json.loads(canon), ensure_ascii=False).encode("utf-8")

    PUBLIC_CALLS = [
        ("mcp__google-drive__insertLocalImage", {"documentId": "d1", "localImagePath": "/tmp/kep.png", "makePublic": True}),
        ("mcp__google-drive__insertSlidesLocalImage", {"presentationId": "p1", "pageObjectId": "s1",
                                                       "localImagePath": "/tmp/kép.png"}),
        ("mcp__google-drive__replaceSlideImage", {"presentationId": "p1", "imageObjectId": "i1", "localImagePath": "/tmp/k.png"}),
    ]
    NUMBER_CALLS = [
        ("mcp__google-drive__updateCalendarEvent", {"eventId": "e1", "colorId": 1.0}),
        ("mcp__google-drive__updateCalendarEvent", {"eventId": "e1", "colorId": 2 ** 53 + 1}),
        ("mcp__google-drive__updateCalendarEvent", {"eventId": "e1", "colorId": -0.0}),
        ("mcp__google-drive__updateCalendarEvent", {"eventId": "e1", "summary": "Új\u2028sor \U0001F600 ő"}),
    ]
    # A nested object in the call's own key order: the filed payload is the sorted canonical JSON, so the hook's block
    # must not depend on the call's key order, or the dashboard renders another block and refuses the filing.
    NESTED_CALLS = [
        ("mcp__google-drive__createCalendarEvent", {"summary": "x", "attendees": [
            {"email": "v@pelda.hu", "displayName": "Vendeg Elek", "additionalGuests": 2}]}),
        ("mcp__google-drive__updateCalendarEvent", {"eventId": "e1", "reminders": {
            "useDefault": False, "overrides": [{"minutes": 10, "method": "popup"}]}}),
    ]
    # PR-1: a placement and the other google-drive asks; their block carries the hook's notes (target, reason).
    PLACE_CALLS = [
        ("mcp__google-drive__uploadFile", {"name": "a.txt", "contentBase64": "eA==", "parentFolderId": "1ZyXwVuTsRqPoNmLk"}),
        ("mcp__google-drive__uploadFile", {"name": "a.txt", "localPath": "/tmp/a.txt"}),
        ("mcp__google-drive__createFolder", {"name": "x", "parent": "Projektek/Uj"}),
        ("mcp__google-drive__moveItem", {"itemId": "f1", "destinationFolderId": "1AbCdEfGhIjKlMnOp"}),
        ("mcp__google-drive__createGoogleDoc", {"name": "d", "content": "titok", "parentFolderId": "1AbCdEfGhIjKlMnOp"}),
        ("mcp__google-drive__addComment", {"documentId": "d1", "commentText": "szia @valaki"}),
        ("mcp__google-drive__manage_accounts", {"action": "add", "account_id": "a2"}),
        ("mcp__google-drive__deleteItem", {"itemId": "f1"}),
        ("mcp__google-drive__readGoogleDoc", {"documentId": "d1", "uj_kulcs": 1}),
    ]
    # GISPUBLICONE1220: a public share and a public calendar event, so the parity below covers both categories' NYILVANOS
    SHARE_PUBLIC_CALLS = [
        ("mcp__google-drive__addPermission", {"fileId": "f1", "type": "anyone", "role": "reader"}),
        ("mcp__google-drive__addPermission", {"fileId": "f1", "type": "domain", "domain": "pelda.hu", "role": "reader"}),
        (NEW_CREATE, dict(INVITE, visibility="public")),
    ]
    for tool, ti in WRITE_CALLS + PUBLIC_CALLS + NUMBER_CALLS + NESTED_CALLS + PLACE_CALLS + SHARE_PUBLIC_CALLS:
        code, _, err = run(root, call(tool, ti))
        anchor, block, canon = parse_deny(err)
        suffix = tool.rsplit("__", 1)[-1]
        cat = re.search(r"\((calendar_invite|permission_change)\): ", err)  # the hook's deny names its category
        want_cat = cat.group(1) if cat else None
        shape, out, p = render(filed(canon) if canon else b"")
        check(f"render parity: {suffix} {sorted(ti)} -> the hook's own block, anchor, canonical JSON and category",
              code == 2 and shape and out.get("ok") is True and out.get("block") == block and out.get("anchor") == anchor
              and out.get("canon") == canon and out.get("category") == want_cat,
              f"hook exit={code} render={p.stdout[:200]!r}")
        # GISPUBLICONE1220: the card's public warning and the owner's block cannot part: public is true exactly when
        # the block the hook showed has a NYILVANOS line.
        nyilvanos = any(ln == "NYILVANOS" or ln.startswith("NYILVANOS:") for ln in (block or "").split("\n"))
        check(f"render parity: {suffix} {sorted(ti)} -> public exactly when the block has a NYILVANOS line",
              out.get("public") is nyilvanos, f"public={out.get('public')!r} nyilvanos={nyilvanos}")
    _, out, _ = render(filed(parse_deny(run(root, call(*PUBLIC_CALLS[0]))[2])[2]))
    check("render: an image upload with a public link says public", out.get("public") is True, repr(out))
    share = {"fileId": "f1", "type": "anyone", "role": "reader"}
    _, out, _ = render(json.dumps({"op": "gdrive.addPermission", "input": share}).encode())
    check("render: an anyone share says public", out.get("ok") is True and out.get("public") is True, repr(out))
    _, out, _ = render(json.dumps({"op": "gdrive.shareFile", "input": {"fileId": "f1", "emailAddress": "a@pelda.hu"}}).encode())
    check("render: a share to one address is not public", out.get("ok") is True and out.get("public") is False, repr(out))
    # D5: a local upload without a public link asks, so it renders, and it is not public.
    _, out, _ = render(json.dumps({"op": "gdrive.insertLocalImage", "input": {
        "documentId": "d1", "localImagePath": "/tmp/k.png", "makePublic": False}}).encode())
    check("render: a local image upload with no public link -> rendered, not public, says the local upload",
          out.get("ok") is True and out.get("public") is False and "ok: helyi fajl feltoltese" in out.get("block", "")
          and "az uton allo fajl megy fel" in out.get("block", ""), repr(out))
    # A placement reads the allowed-folder list as the hook does: into a listed folder ID nothing is asked, so nothing renders.
    pr_root = make_root(os.path.join(td, "render-place"))
    into = {"op": "gdrive.uploadFile", "input": {"name": "a.txt", "contentBase64": "eA==", "parentFolderId": "1AbCdEfGhIjKlMnOp"}}
    _, out, _ = render(json.dumps(into).encode(), pr_root)
    check("render: a placement into a folder not on the list -> rendered, the block names the list",
          out.get("ok") is True and "nincs az engedett listan" in out.get("block", ""), repr(out)[:200])
    with open(os.path.join(pr_root, "store", "drive-allowed-folders.json"), "w", encoding="utf-8") as fh:
        json.dump({"folders": [{"id": "1AbCdEfGhIjKlMnOp"}]}, fh)
    _, out, _ = render(json.dumps(into).encode(), pr_root)
    check("render: the same placement once the folder is on the list -> not_gated, as the hook lets it through",
          out.get("ok") is False and out.get("code") == "not_gated", repr(out)[:200])
    code, _, _ = run(pr_root, call("mcp__google-drive__uploadFile", into["input"]))
    check("hook: that placement into the listed folder -> allowed", code == 0, f"exit={code}")
    # D2: the render reads the work folder as the hook does.
    work_into = {"op": "gdrive.uploadFile", "input": {"name": "a.txt", "contentBase64": "eA==", "parentFolderId": "1WoRkFoLdEr_-0123"}}
    _, out, _ = render(json.dumps(work_into).encode(), pr_root)
    check("render: a placement into the work folder with no setting -> rendered",
          out.get("ok") is True and "nem a gazda munkamappaja" in out.get("block", ""), repr(out)[:200])
    with open(os.path.join(pr_root, "store", "config-overrides.json"), "w", encoding="utf-8") as fh:
        json.dump({"OWNER_DRIVE_FOLDER": "1WoRkFoLdEr_-0123"}, fh)
    _, out, _ = render(json.dumps(work_into).encode(), pr_root)
    check("render: the same placement once the work folder is set -> not_gated, as the hook lets it through",
          out.get("ok") is False and out.get("code") == "not_gated", repr(out)[:200])

    good = {"op": "gdrive.shareFile", "input": {"fileId": "f1"}}
    for name, raw, code in (
            ("not JSON", b"{not json", "bad_payload"),
            ("invalid UTF-8", b'{"op":"gdrive.shareFile","input":{"fileId":"\xff"}}', "bad_payload"),
            ("a lone surrogate", b'{"op":"gdrive.shareFile","input":{"fileId":"\\ud800"}}', "bad_payload"),
            ("NaN", b'{"op":"gdrive.shareFile","input":{"x":NaN}}', "bad_payload"),
            ("Infinity", b'{"op":"gdrive.shareFile","input":{"x":-Infinity}}', "bad_payload"),
            ("a repeated key", b'{"op":"gdrive.shareFile","op":"gdrive.addPermission","input":{}}', "bad_payload"),
            ("a repeated input key", b'{"op":"gdrive.shareFile","input":{"fileId":"a","fileId":"b"}}', "bad_payload"),
            ("a list", b"[1]", "bad_payload"),
            ("an extra key", json.dumps(dict(good, x=1)).encode(), "bad_payload"),
            ("no input", json.dumps({"op": "gdrive.shareFile"}).encode(), "bad_payload"),
            ("input not an object", json.dumps({"op": "gdrive.shareFile", "input": ["x"]}).encode(), "bad_payload"),
            ("op not a string", json.dumps({"op": 1, "input": {}}).encode(), "bad_payload"),
            ("empty stdin", b"", "bad_payload"),
            ("an unknown op", json.dumps({"op": "gdrive.noSuchTool", "input": {}}).encode(), "unknown_op"),
            ("a google-drive in-place edit by its gdrive op", json.dumps({"op": "gdrive.renameItem", "input": {
                "itemId": "f1", "newName": "x"}}).encode(), "not_gated"),
            ("a reading call", json.dumps({"op": "gdrive.readGoogleDoc", "input": {"documentId": "d1"}}).encode(), "not_gated"),
            ("a tool name, not an op", json.dumps({"op": "shareFile", "input": {}}).encode(), "unknown_op"),
            ("the denied batch create", json.dumps({"op": "cocal.create-events", "input": {}}).encode(), "unknown_op"),
            ("a forging key", json.dumps({"op": "gdrive.shareFile", "input": {"muvelet: x\nfoo": 1}}).encode(), "bad_key"),
            ("an image insert with no local file and no public link", json.dumps({"op": "gdrive.insertLocalImage",
                "input": {"documentId": "d1", "makePublic": False}}).encode(), "not_gated"),
            ("an image url swap", json.dumps({"op": "gdrive.replaceSlideImage", "input": {
                "presentationId": "p1", "imageObjectId": "i1", "imageUrl": "https://x"}}).encode(), "not_gated")):
        shape, out, p = render(raw)
        check(f"render refuses {name} -> {code}, exit 0, one line",
              shape and out.get("ok") is False and out.get("code") == code, f"rc={p.returncode} {p.stdout[:200]!r}")
    # The render mode never touches the store: a missing DB changes nothing, and nothing is written.
    nodb_r = make_root(os.path.join(td, "render-nodb"), db=False)
    gate_n = os.path.join(nodb_r, "scripts", "hooks", "calendar-invite-gate.py")
    p = subprocess.run([sys.executable, "-I", "-S", "-X", "utf8", gate_n, "--render-block"],
                       input=json.dumps(good).encode(), capture_output=True, env={"PATH": "/usr/bin:/bin"})
    check("render: no approvals DB -> still rendered, the store left empty",
          json.loads(p.stdout).get("ok") is True and os.listdir(os.path.join(nodb_r, "store")) == [], repr(p.stdout[:120]))
    # Without the flag the gate is the hook, as before: the same payload on stdin is a bad hook payload.
    code, _, err = run(root, None, raw=json.dumps(good).encode())
    check("hook mode unchanged: an {op, input} payload without --render-block -> DENIED", code == 2, f"exit={code}")

    # Fail-closed.
    nodb = make_root(os.path.join(td, "nodb"), db=False)
    code, _, err = run(nodb, call(NEW_CREATE, INVITE))
    check("approvals DB missing -> DENIED", code == 2 and "nem elerheto" in err, f"exit={code}")
    for name, raw in (("unparsable stdin", b"{not json"), ("payload not a dict", b"[1]"),
                      ("missing tool_name", json.dumps({"tool_input": {}}).encode()),
                      ("tool_input not a dict", json.dumps(call(NEW_CREATE, ["x"])).encode())):
        code, _, err = run(root, None, raw=raw)
        check(f"{name} -> DENIED (exit 2)", code == 2 and "TILTVA" in err, f"exit={code}")

print()
if failed:
    print(f"{len(failed)} FAILED: {failed}", file=sys.stderr)
    sys.exit(1)
print("All calendar-invite-gate tests passed.")
