#!/usr/bin/env python3
"""calendar-invite-gate.py, the connectors.hu tools (GCALCONNGATE1224).

Proven: every writer of the table is denied without an approval and passes ONCE with one, also under a server name of any
kind; the readers pass; an unknown name, an unknown key, a malformed identifier, a permanent delete, an unknown role or
share type and content that cannot be decoded are denied also with an approval; none of the approval-free branches of the
other calendar tools opens; the owner's summary says the account, the target, the recipient and who is notified; and the
dashboard's --render-block gives the very block and anchor the hook looks for.

Run: python3 <thisfile> [<scripts-dir>]   Exit 0 = all pass.
"""
import base64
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
SHARED, OWN = "mcp__iroda__", "mcp__sajat-drive__"  # the shared endpoint and the endpoint of one connector
GW, IC = SHARED + "google_workspace_", SHARED + "icloud_calendar_"
FILE, FOLDER, LISTED = "1AbCdEfGhIjK_-", "0FolderFolder", "0ListedFolder"
failed = []


def check(name, ok, detail=""):
    if not ok:
        print(f"  [FAIL] {name} -- {detail}")
        failed.append(name)


def make_root(td, level=None, internal=False):
    os.makedirs(os.path.join(td, "store"))
    os.symlink(SCRIPTS, os.path.join(td, "scripts"))
    con = sqlite3.connect(os.path.join(td, "store", "claudeclaw.db"))
    con.execute("CREATE TABLE approvals (id TEXT PRIMARY KEY, agent_id TEXT, category TEXT, action_description TEXT, action_payload TEXT,"
                " status TEXT, timeout_at INTEGER, telegram_message_id INTEGER, requested_at INTEGER, resolved_at INTEGER,"
                " resolved_by TEXT, content_hash TEXT, consumed_at INTEGER)")
    con.execute("CREATE TABLE action_log (id INTEGER PRIMARY KEY, created_at INTEGER, type TEXT, agent_id TEXT, keys TEXT, summary TEXT)")
    con.commit()
    con.close()

    def put(name, data):
        with open(os.path.join(td, "store", name), "w", encoding="utf-8") as fh:
            json.dump(data, fh)
    put("drive-allowed-folders.json", {"folders": [{"id": LISTED, "note": "x"}]})
    if level:
        put("autonomy-config.json", {"categories": [{"key": "calendar_invite", "level": level}]})
    if internal:
        put("config-overrides.json", {"INTERNAL_APPROVALS": "log"})
    return td


def gate(root, args, data, main=False):
    env = {k: v for k, v in os.environ.items() if k != "MARVEEN_MAIN_SESSION_ID"}
    if main:
        env["MARVEEN_MAIN_SESSION_ID"] = "marveen"
    p = subprocess.run([sys.executable, "-I", "-S", os.path.join(root, "scripts", "hooks", "calendar-invite-gate.py"), *args],
                       input=json.dumps(data).encode(), capture_output=True, env=env)
    return p.returncode, p.stdout.decode(), p.stderr.decode()


def hook(root, tool, ti, main=False):
    return gate(root, [], {"tool_name": tool, "tool_input": ti, **({"cwd": root} if main else {})}, main)


def parts(err):
    anchor = re.search(r"Horgony[^:]*: ([0-9a-f]{64})", err)
    block = re.search(r"\[NAPTAR-KAPU OSSZEFOGLALO\].*?\[/NAPTAR-KAPU OSSZEFOGLALO\]", err, re.S)
    canon = re.search(r"Kanonikus JSON[^\n]*\n([^\n]*)\n", err)
    cat = re.search(r"approval-request <agent> (\w+) ", err)
    return tuple(m and (m.group(m.lastindex or 0)) for m in (anchor, block, canon, cat))


def approve(root, anchor, block, canon, cat):
    con = sqlite3.connect(os.path.join(root, "store", "claudeclaw.db"))
    now = "CAST(strftime('%s','now') AS INTEGER)"
    con.execute("INSERT INTO approvals (id, agent_id, category, action_description, action_payload, status, requested_at, resolved_at,"
                f" resolved_by, content_hash) VALUES (hex(randomblob(6)), 'x', ?, ?, ?, 'approved', {now}-60, {now}, 'owner', ?)",
                (cat, block, canon, anchor))
    con.commit()
    con.close()


TIMES = {"start": {"dateTime": "2030-01-01T10:00:00Z"}, "end": {"dateTime": "2030-01-01T11:00:00Z"}}
B64 = base64.b64encode(b"\x00\xff titok").decode()
GOOGLE = "a Google alapertelme: nem kuld, de nehany level igy is kimehet"
# tool, input, category, lines the owner must see
ASKS = [
    ("create_calendar_event", {"summary": "s", **TIMES, "attendees": [{"email": "a@pelda.hu"}]}, "calendar_invite",
     ["a@pelda.hu", GOOGLE, "fiok-valasztas: (nincs megadva", "naptar: (nincs megadva, alapertek: primary)"]),
    ("create_calendar_event", {"summary": "s", **TIMES, "account": "b@pelda.hu", "calendarId": "c@pelda.hu"}, "calendar_invite",
     ['fiok: "b@pelda.hu"', 'naptar: "c@pelda.hu"', "resztvevok: (nincs)"]),
    ("update_calendar_event", {"eventId": "ev_1", "summary": "uj"}, "calendar_invite", ['esemeny: "ev_1"', GOOGLE]),
    ("delete_calendar_event", {"eventId": "ev_1"}, "calendar_invite", ['esemeny: "ev_1"', GOOGLE]),
    ("share_drive_file", {"fileId": FILE, "email": "a@pelda.hu", "role": "writer"}, "permission_change",
     ['megosztas: tipus user, szerep writer, cimzett "a@pelda.hu"', "a Google ertesito levelet kuld a cimzettnek"]),
    ("share_drive_file", {"fileId": FILE, "email": "a@pelda.hu", "role": "owner"}, "permission_change", ["TULAJDONJOG: "]),
    ("share_drive_file", {"fileId": FILE}, "permission_change", ["megosztas: tipus anyone, szerep reader, cimzett (barki)", "\nNYILVANOS: barki"]),
    ("share_drive_file", {"fileId": FILE, "email": ""}, "permission_change", ["\nNYILVANOS: barki"]),
    ("share_drive_file", {"fileId": FILE, "email": None, "type": None}, "permission_change", ["\nNYILVANOS: barki"]),
    ("share_drive_file", {"fileId": FILE, "domain": "pelda.hu"}, "permission_change", ["\nNYILVANOS: barki"]),
    ("share_drive_file", {"fileId": FILE, "type": "domain", "domain": "pelda.hu"}, "permission_change", ['cimzett "pelda.hu"', "\nNYILVANOS: az egesz domain"]),
    ("create_drive_folder", {"name": "n"}, "permission_change", ["cel (parentId): (nincs megadva, a Drive gyokere)"]),
    ("create_drive_folder", {"name": "n", "parentId": FOLDER}, "permission_change", [f'cel (parentId): "{FOLDER}"', "nincs az engedett listan"]),
    ("upload_drive_file", {"name": "n.txt", "mimeType": "text/plain", "content": "árvíz", "parentId": LISTED}, "permission_change",
     [f"feltoltott tartalom: 7 bajt, sha256 {hashlib.sha256('árvíz'.encode()).hexdigest()}", "NEM VIZSGALTA", "a feltoltes mindig kerdez", 'mezo.name: "n.txt"', 'mezo.mimeType: "text/plain"']),
    ("upload_drive_file", {"name": "n.bin", "mimeType": "a/b", "content": B64[:4] + "\n" + B64[4:].rstrip("="), "contentEncoding": "base64"}, "permission_change",
     [f"feltoltott tartalom: 8 bajt, sha256 {hashlib.sha256(bytes([0, 255]) + b' titok').hexdigest()}"]),
    ("update_drive_file_content", {"fileId": FILE, "mimeType": "a/b", "content": "x"}, "permission_change",
     ["feltoltott tartalom: 1 bajt", "NEM VIZSGALTA", "FELULIRAS: ", "kivel van megosztva"]),
    ("move_drive_file", {"fileId": FILE, "newParentId": LISTED}, "permission_change", [f'cel (newParentId): "{LISTED}"', "meglevo tartalom"]),
    ("delete_drive_file", {"fileId": FILE}, "permission_change", ["lomtarba"]),
    ("delete_drive_file", {"fileId": FILE, "permanent": False}, "permission_change", ["lomtarba"]),
]
IC_EVENT = {"calendar_href": "https://caldav.icloud.com/1/cal/", "summary": "s", "start": "2030-01-01T10:00:00Z", "end": "2030-01-01T11:00:00Z"}
READS = ([GW + n for n in ("list_accounts", "list_drive_files", "get_drive_file_content", "list_calendar_events", "get_calendar_freebusy",
                           "get_gmail_message", "send_gmail_message")]
         + [IC + n for n in ("list_calendars", "list_events", "get_event", "get_free_slots")])
# denied also with an approval: (tool, input, a word of the reason)
NEVER = [
    (GW + "delete_gmail_message", {}, "ismeretlen"), (GW + "empty_trash", {}, "ismeretlen"), (IC + "delete_event", {}, "ismeretlen"),
    (GW + "create_calendar_event", {"summary": "s", **TIMES, "sendUpdates": "all"}, "kulcs"),
    (GW + "create_calendar_event", {"summary": "s", **TIMES, "visibility": "public"}, "kulcs"),
    (GW + "rename_drive_file", {"fileId": FILE, "newName": "n", "x": 1}, "kulcs"),
    (IC + "create_event", {**IC_EVENT, "attendees": []}, "kulcs"),
    *[(GW + "delete_drive_file", {"fileId": FILE, "permanent": v}, "vegleges") for v in (True, "true", 1, 0, None, "")],
    *[(GW + t, {**ti, k: bad}, k) for t, ti, k in (
        ("delete_drive_file", {"fileId": FILE}, "fileId"), ("rename_drive_file", {"fileId": FILE, "newName": "n"}, "fileId"),
        ("share_drive_file", {"fileId": FILE}, "fileId"), ("move_drive_file", {"fileId": FILE, "newParentId": FOLDER}, "newParentId"),
        ("update_calendar_event", {"eventId": "e"}, "eventId"), ("delete_calendar_event", {"eventId": "e"}, "eventId"))
      for bad in (FILE + ".", FILE + " x", FILE + "/x", FILE + "\n", "", None, [FILE])],
    (GW + "delete_calendar_event", {}, "eventId"),
    *[(GW + "share_drive_file", {"fileId": FILE, "email": "a@pelda.hu", "role": r}, "szerepkor") for r in ("organizer", "Owner", "", 1)],
    *[(GW + "share_drive_file", {"fileId": FILE, "email": "a@pelda.hu", "type": t}, "tipus") for t in ("group", "", "User")],
    (GW + "share_drive_file", {"fileId": FILE, "type": "user"}, "cimzett"), (GW + "share_drive_file", {"fileId": FILE, "type": "domain"}, "cimzett"),
    (GW + "share_drive_file", {"fileId": FILE, "email": ["a@pelda.hu"]}, "nem szoveg"),
    *[(GW + t, {**ti, **c}, "content") for t, ti in (("upload_drive_file", {"name": "n", "mimeType": "a/b"}), ("update_drive_file_content", {"fileId": FILE, "mimeType": "a/b"}))
      for c in ({}, {"content": 5}, {"content": "x", "contentEncoding": "hex"}, {"content": "@@@@", "contentEncoding": "base64"}, {"content": "abcde", "contentEncoding": "base64"})],
    (GW + "upload_drive_file", {"name": "n", "mimeType": "a/b", "content": "x", "parentId": "root/uj"}, "parentId"),
]

with tempfile.TemporaryDirectory() as td:
    root = make_root(os.path.join(td, "r"))
    for i, (name, ti, cat, lines) in enumerate(ASKS + [("create_event", IC_EVENT, "calendar_invite", ['naptar: "https://caldav.icloud.com/1/cal/"', "nincs resztvevo- es ertesites-mezoje"])]):
        icloud = name == "create_event"
        tool = (IC if icloud else GW) + name
        code, _, err = hook(root, tool, ti)
        anchor, block, canon, category = parts(err)
        check(f"{i} {name}: denied without an approval, as {cat}", code == 2 and category == cat, f"exit={code} {err[:300]}")
        missing = [x for x in lines if x not in (block or "")]
        check(f"{i} {name}: the summary's lines", not missing, f"missing {missing} in {block}")
        rc, out, _ = gate(root, ["--render-block"], {"op": json.loads(canon or '{"op":""}')["op"], "input": ti})
        r = json.loads(out)
        check(f"{i} {name}: --render-block is the hook's own block",
              rc == 0 and (r.get("block"), r.get("anchor"), r.get("category"), r.get("canon")) == (block, anchor, cat, canon), out[:300])
        check(f"{i} {name}: public as the block says", r.get("public") is ("NYILVANOS" in (block or "")), out[:200])
        if not icloud:  # the same tool under its own name gives the same call
            check(f"{i} {name}: own name, same anchor", parts(hook(root, OWN + name, ti)[2])[0] == anchor)
        approve(root, anchor, block, canon, cat)
        check(f"{i} {name}: another input does not pass", hook(root, tool, {**ti, ("summary" if cat == "calendar_invite" else "account"): "mas"})[0] == 2)
        check(f"{i} {name}: passes once", [hook(root, tool, ti)[0], hook(root, tool, ti)[0]] == [0, 2])
    for tool in READS:
        check(f"{tool} passes", hook(root, tool, {"q": "x"})[0] == 0)
    for tool in (GW, OWN):
        check("rename passes, as renameItem", hook(root, tool + "rename_drive_file", {"fileId": FILE, "newName": "n"})[0] == 0)
        check("a folder in a listed folder passes, as createFolder", hook(root, tool + "create_drive_folder", {"name": "n", "parentId": LISTED})[0] == 0)
    for i, (tool, ti, why) in enumerate(NEVER):
        code, _, err = hook(root, tool, ti)
        check(f"never {i} {tool}", code == 2 and "jovahagyassal sem mehet" in err and why in err and "Horgony" not in err, f"exit={code} {err[:300]}")
        op = "connectors." + tool[len(SHARED):]
        check(f"never {i}: not rendered either", json.loads(gate(root, ["--render-block"], {"op": op, "input": ti})[1]).get("ok") is False)

    # the approval-free branches of the other tools stay shut, for the main session too
    plain = {"summary": "s", **TIMES}
    l3, l1 = make_root(os.path.join(td, "l3"), level=3, internal=True), make_root(os.path.join(td, "l1"), level=1)
    check("control: the exemption works for another server's create", hook(l3, "mcp__calendar-google__create_event", plain, main=True)[0] == 0)
    for tool, ti in ((GW + "create_calendar_event", plain), (GW + "create_calendar_event", {**plain, "calendarId": "x@group.calendar.google.com"}),
                     (IC + "create_event", {"summary": "s", "start": "a", "end": "b"}), (GW + "delete_drive_file", {"fileId": FILE}),
                     (GW + "upload_drive_file", {"name": "n", "mimeType": "a/b", "content": "x", "parentId": LISTED})):
        code, _, err = hook(l3, tool, ti, main=True)
        check(f"level 3, main session, log mode: {tool} asks", code == 2 and "Horgony" in err, f"exit={code} {err[:200]}")
    check("an iCloud event without a calendar says so", "\nnaptar: null\n" in (parts(hook(root, IC + "create_event", {"summary": "s"})[2])[1] or ""))
    code, _, err = hook(l1, GW + "create_calendar_event", plain)
    check("level 1 denies, no approval offered", code == 2 and "szintje 1" in err and "Horgony" not in err, err[:200])

    # an approval request holds at most the dashboard's cap: a larger call is told so, instead of a recipe it would refuse
    with open(os.path.join(SCRIPTS, "..", "src", "web", "gate-block-render.ts"), encoding="utf-8") as fh:
        cap = int(re.search(r"GATE_PAYLOAD_MAX_BYTES = (\d+) \* 1024$", fh.read(), re.M).group(1)) * 1024
    for tool, ti, field in ((GW + "upload_drive_file", {"name": "á.txt", "mimeType": "text/plain"}, "content"),
                            (GW + "update_drive_file_content", {"fileId": FILE, "mimeType": "text/plain"}, "content"),
                            (GW + "create_calendar_event", plain, "description")):
        # the bytes marveen-api.sh files (scripts/lib/marveen_api.py, approval-request)
        used = len(json.dumps({"op": "connectors." + tool[len(SHARED):], "input": {**ti, field: ""}}, ensure_ascii=False).encode())
        code, _, err = hook(root, tool, {**ti, field: "x" * (cap - used)})
        check(f"{tool}: at the cap it asks", code == 2 and "Horgony" in err, err[:200])
        code, _, err = hook(root, tool, {**ti, field: "x" * (cap - used + 1)})
        check(f"{tool}: a byte over the cap is told so", code == 2 and "a merete miatt nem hagyhato jova" in err and str(cap + 1) in err and "Horgony" not in err, err[:200])

    # the servers judged before keep their verdicts
    for tool in ("mcp__google-drive__share_drive_file", "mcp__drive-google__upload_drive_file"):
        code, _, err = hook(root, tool, {"fileId": FILE})
        check(f"{tool}: unknown there, as before", code == 2 and "ismeretlen eszkoz" in err and "Horgony" not in err, err[:200])

if failed:
    print(f"{len(failed)} FAILED", file=sys.stderr)
    sys.exit(1)
print("All connectors.hu calendar-invite-gate tests passed.")
