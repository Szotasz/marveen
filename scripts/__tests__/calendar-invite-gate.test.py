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
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile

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


def run(root, payload, raw=None):
    gate = os.path.join(root, "scripts", "hooks", "calendar-invite-gate.py")
    data = raw if raw is not None else json.dumps(payload).encode()
    p = subprocess.run([sys.executable, "-I", "-S", gate], input=data, capture_output=True)
    return p.returncode, p.stdout.decode(), p.stderr.decode()


def call(tool, ti):
    return {"tool_name": tool, "tool_input": ti}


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
        code, out, err = run(root, ti)
        check(f"create with no attendees ({name}) -> allowed, no approval", code == 0 and not err, f"exit={code} err={err[:200]!r}")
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
        # GPERMCHGSILENT1218: the sharing denial says the payload file is required (without it no Gromzo card)
        check(f"{tool}: the '--payload-file KOTELEZO' line only on a permission_change denial",
              ("A --payload-file KOTELEZO" in err) == (cat == "permission_change"), err[-300:])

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
        code, _, err = run(root, call(tool, ti))
        check(f"{name} -> allowed", code == 0 and not err, f"exit={code} {err[:200]!r}")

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
