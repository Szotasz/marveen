#!/usr/bin/env python3
"""Calendar-invite and Drive-sharing approval gate (PreToolUse, fail-closed).

An event with attendees, a change to an existing event, an RSVP, a share or
permission change and a Drive access request all reach other people (an
invitation, a notification email, a new reader). Owner decision (Marveen
20966/20971): every such call needs a live, one-shot owner approval. Since
GCALAUTONOMY1219 a calendar call (category calendar_invite) follows that
category's autonomy level, read like email_send's (missing category or an
unreadable config: level 2; maxLevel caps it, locked keeps it at 1): level 1
denies, level 2 is the one-shot approval above, level 3 lets the call through
and writes one calendar_invite_sent action-log row, but ONLY when all hold:
the call creates a new event (CREATE_TOOLS: a change, a deletion or a reply
also notifies the event's existing guests, whom the call does not name), the
session is the main session (MARVEEN_MAIN_SESSION_ID, which only the main
launchers export, equals the install's MAIN_AGENT_ID, both trimmed; it is an
environment variable, so it marks the main session's process tree, and a
sub-agent launch unsets it), the hook payload's cwd resolves to the install
root, the call names at most 10 attendees across attendees, attendeeEmails,
addedAttendees and addedAttendeeEmails, and the row is written. Anything else
at level 3 falls back to level 2. A Drive share or permission change
(permission_change) always needs the approval, and DENIED_TOOLS, an unknown
tool and a non-[A-Za-z0-9_] key are denied at every level. The one exemption: creating an event with NO
attendees on the primary calendar (calendarId absent or exactly "primary"),
carrying only the plain event keys of EXEMPT_KEYS (no account alias, visibility,
guest flags or eventType: an outOfOffice/focusTime event auto-declines other
people's invites), from the main session only (its marker and the install-root
cwd, as for level 3), which only writes the owner's own calendar; a shared
calendar's readers would see it. A sub-agent's plain event follows the level
(GCALSUBNOATT1219). With several cocal accounts "primary" is the
FIRST account's primary calendar (cocal 2.8.1 build/index.js:2163-2168).

Scope is the tool name's suffix after the last `__`, so any server prefix is in
scope (mcp__google-drive__shareFile, mcp__calendar-google__create_event).
A name in neither table below is denied: a new write tool must be classified
here before it can run, never pass by default.

Three google-drive image tools upload a local image and can grant "anyone with
the link" read on it without a permission tool (PUBLIC_LINK_TOOLS,
GSHAREDFOLDERGATE1219, Marveen 105299): a call that makes the link public needs
the permission_change approval; the same tool without one is not this gate's.
Their names are generic, so the matcher routes them under google-drive__ only.

The approval binds the exact call: anchor = sha256 of the canonical JSON
{"op": <op>, "input": tool_input}. The owner's channel shows the approval's
DESCRIPTION, not its payload (src/web/routes/approvals.ts buildOwnerApprovalText),
so the gate generates an owner summary from the call and accepts only an
approval whose description holds that summary verbatim, and whose payload (if
the column exists) is the same canonical call. Consumption is atomic
(UPDATE ... WHERE consumed_at IS NULL, rowcount), like email-approval-gate.py.
Any input or DB problem is a deny (exit 2), never a pass.
"""
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
import urllib.parse

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
# The install's own store, never one named by the environment (ENVRELAXGATE1104).
STORE_DIR = os.path.join(_ROOT, "store")
DB_PATH = os.path.join(STORE_DIR, "claudeclaw.db")
HELPER = os.path.join(_ROOT, "scripts", "marveen-api.sh")
CONFIG_PATH = os.path.join(STORE_DIR, "autonomy-config.json")
# Level 3 (GCALAUTONOMY1219): the most addresses one call may name without an approval.
MAX_ATTENDEES_L3 = 10
COUNTED_ATTENDEE_KEYS = ("attendees", "attendeeEmails", "addedAttendees", "addedAttendeeEmails")
# Same fixed window as the email gate and the dashboard (APPROVAL_WINDOW_S).
WINDOW_S = 1800
# GDECSTALECORE1218: a permission_change request lives 24 hours whatever number it is filed with (the dashboard's
# PERMISSION_CHANGE_TIMEOUT_S); the recipe prints that number so it does not read as 30 minutes. A calendar_invite
# request lives as long as the number says.
PERM_REQUEST_S = 24 * 3600
CAL_REQUEST_S = 1800
# strftime, not unixepoch(): the host python's SQLite can predate 3.38.
NOW_S = "CAST(strftime('%s','now') AS INTEGER)"

CAL = "calendar_invite"
PERM = "permission_change"
# suffix -> (op, category). camelCase = the old google-drive MCP; snake_case =
# the Google calendar / Drive MCPs.
WRITE_TOOLS = {
    "createCalendarEvent": ("gdrive.createCalendarEvent", CAL),
    "updateCalendarEvent": ("gdrive.updateCalendarEvent", CAL),
    "deleteCalendarEvent": ("gdrive.deleteCalendarEvent", CAL),
    "shareFile": ("gdrive.shareFile", PERM),
    "addPermission": ("gdrive.addPermission", PERM),
    "updatePermission": ("gdrive.updatePermission", PERM),
    "removePermission": ("gdrive.removePermission", PERM),
    "create_event": ("calendar.create_event", CAL),
    "update_event": ("calendar.update_event", CAL),
    "delete_event": ("calendar.delete_event", CAL),
    "respond_to_event": ("calendar.respond_to_event", CAL),
    "request_access": ("drive.request_access", PERM),
    # kebab-case = the catalog's @cocal/google-calendar-mcp (2.8.1); create-events is DENIED_TOOLS.
    "create-event": ("cocal.create-event", CAL),
    "update-event": ("cocal.update-event", CAL),
    "delete-event": ("cocal.delete-event", CAL),
    "respond-to-event": ("cocal.respond-to-event", CAL),
    "manage-accounts": ("cocal.manage-accounts", PERM),
}
# Denied even with an approval: every events[] item of cocal create-events may override
# calendarId, account, attendees, visibility and sendUpdates (build/index.js:5677-5720), so a
# one-level owner summary would state them falsely. One create-event per event instead.
DENIED_TOOLS = frozenset({"create-events"})
CREATE_TOOLS = frozenset({"createCalendarEvent", "create_event", "create-event"})
# suffix -> (op, whether the call makes a public link). @piotr-agier/google-drive-mcp 2.16.0 dist/index.js:
# uploadImageToDrive grants role reader, type anyone when makePublic (:5758-5762); insertLocalImage takes makePublic,
# default false (:7772); insertSlidesLocalImage always passes makePublic true (:15056-15057); replaceSlideImage does
# with a localImagePath (:15135-15137), and with an imageUrl alone uploads nothing. Anything but an absent or false
# makePublic, or any localImagePath key, counts as public: a value the server would reject still asks.
PUBLIC_LINK_TOOLS = {
    "insertLocalImage": ("gdrive.insertLocalImage", lambda ti: ti.get("makePublic", False) is not False),
    "insertSlidesLocalImage": ("gdrive.insertSlidesLocalImage", lambda ti: True),
    "replaceSlideImage": ("gdrive.replaceSlideImage", lambda ti: "localImagePath" in ti),
}
PUBLIC_LINK_OPS = frozenset(op for op, _ in PUBLIC_LINK_TOOLS.values())
# GSHAREDFOLDERGATE1219: op -> (category, whether the call makes a public link; None = asks whatever the input), the
# two tables above turned around, for --render-block: the dashboard files an {op, input} payload, not a tool name.
GATE_OPS = {**{op: (cat, None) for op, cat in WRITE_TOOLS.values()},
            **{op: (PERM, makes_public) for op, makes_public in PUBLIC_LINK_TOOLS.values()}}
# readOnlyHint tools of the measured schemas, plus the old MCP's calendar/permission reads.
READ_ONLY = frozenset({
    "list_events", "get_event", "list_calendars", "suggest_time", "search_events",
    "download_file_content", "get_file_metadata", "get_file_permissions",
    "get_shared_drive_metadata", "list_file_revisions", "list_recent_files",
    "list_shared_drives", "read_file_content", "search_files",
    "getCalendarEvent", "getCalendarEvents", "listCalendars", "listPermissions",
    "list-events", "get-event", "search-events", "get-freebusy", "list-calendars", "list-colors",
    "get-current-time",
})
# A top-level key is printed raw as a summary label: anything else could forge a line.
KEY_RE = re.compile(r"[A-Za-z0-9_]+")  # used with fullmatch: `$` also matches before a final \n
ATTENDEE_KEYS = ("attendees", "attendeeEmails")
# The only keys an approval-free create may carry: anything else (eventType outOfOffice/focusTime
# auto-declines other people's invites, conferenceData, guest flags...) can reach a third party.
EXEMPT_KEYS = frozenset(ATTENDEE_KEYS) | {"summary", "description", "location", "start", "end", "startTime",
                                           "endTime", "timeZone", "colorId", "reminders", "transparency",
                                           "calendarId"}
# Notification default of EVERY write op, from the schema the server really parses, shown when
# the call omits the field; None = no default there (or no notification field). The test requires
# one entry per WRITE_TOOLS op. Sources: google-drive MCP tool schemas (sendUpdates "default:
# none"); the Google calendar MCP schema (notificationLevel "Default: ALL" / "EXTERNAL_ONLY");
# @cocal/google-calendar-mcp 2.8.1 build/index.js (update-event :5759 and delete-event :5839
# .default("all"), respond-to-event :5884 "Default is 'none'", create-event optional, no default);
# google-drive 2.13.0 dist/index.js zod schemas, which the advertised inputSchema does not show:
# ShareFileSchema :3228 sendNotificationEmail .default(true), AddPermissionSchema :3191 .default(false).
NOTIFY_DEFAULT = {
    "gdrive.createCalendarEvent": "none", "gdrive.updateCalendarEvent": "none",
    "gdrive.deleteCalendarEvent": "none", "gdrive.shareFile": "true", "gdrive.addPermission": "false",
    "gdrive.updatePermission": None, "gdrive.removePermission": None,
    "calendar.create_event": "ALL", "calendar.update_event": "ALL", "calendar.delete_event": "ALL",
    "calendar.respond_to_event": "EXTERNAL_ONLY", "drive.request_access": None,
    "cocal.create-event": None, "cocal.update-event": "all",
    "cocal.delete-event": "all", "cocal.respond-to-event": "none", "cocal.manage-accounts": None,
}

# Keys summary_block prints under their own label (start/startTime aside).
SHOWN_KEYS = ("calendarId", "eventId", "fileId", "permissionId", "summary", "attendees",
              "attendeeEmails", "addedAttendees", "addedAttendeeEmails", "removedAttendeeEmails",
              "emailAddress", "domain", "sendUpdates", "notificationLevel", "sendNotificationEmail",
              "role", "type", "responseStatus", "emailMessage")

BLOCK_START = "[NAPTAR-KAPU OSSZEFOGLALO]"
BLOCK_END = "[/NAPTAR-KAPU OSSZEFOGLALO]"


def deny(msg):
    sys.stderr.write(f"NAPTAR/MEGOSZTAS JOVAHAGYASI KAPU: TILTVA.\n{msg}\n")
    sys.exit(2)


def _empty(v):
    return v is None or (isinstance(v, (list, str, dict)) and len(v) == 0)


def canonical(op, tool_input):
    return json.dumps({"op": op, "input": tool_input}, ensure_ascii=False,
                      sort_keys=True, separators=(",", ":"))


def _show(v):
    # JSON-quoted and ASCII-escaped, so no newline or U+2028/U+2029/U+0085 in a
    # value can forge a summary line; the anchor (canonical) is not affected.
    # Sorted keys: the dashboard renders the filed (sorted canonical) payload, so a nested object must read the same
    # whatever key order the call used (GSHAREDFOLDERGATE1219).
    return json.dumps(v, ensure_ascii=True, sort_keys=True)


def _addresses(v):
    # The whole attendee object: displayName, comment, additionalGuests reach the invitee too.
    if not isinstance(v, list) or not v:
        return _show(v)  # an empty list stays visible as []
    return ", ".join(_show(a) for a in v)


def summary_block(op, ti, anchor):
    lines = [BLOCK_START, f"muvelet: {op}"]
    for key, label in (("calendarId", "naptar"), ("eventId", "esemeny"), ("fileId", "fajl"),
                       ("permissionId", "jogosultsag"), ("summary", "cim")):
        if key in ti:
            lines.append(f"{label}: {_show(ti[key])}")
    start = ti.get("startTime", ti.get("start"))
    if start is not None:
        lines.append(f"kezdes: {_show(start)}")
    for key, label in (("attendees", "resztvevok"), ("attendeeEmails", "resztvevok"),
                       ("addedAttendees", "uj resztvevok"), ("addedAttendeeEmails", "uj resztvevok"),
                       ("removedAttendeeEmails", "eltavolitott resztvevok"),
                       ("emailAddress", "cimzett"), ("domain", "domain")):
        if key in ti:  # an empty list on an update removes every guest and notifies them
            lines.append(f"{label}: {_addresses(ti[key])}")
    notify = [k for k in ("sendUpdates", "notificationLevel", "sendNotificationEmail") if k in ti]
    if notify:
        lines.append("ertesites: " + ", ".join(f"{k}={_show(ti[k])}" for k in notify))
    elif NOTIFY_DEFAULT.get(op) is not None:
        lines.append(f"ertesites: (nincs megadva, alapertek: {NOTIFY_DEFAULT[op]})")
    else:
        lines.append("ertesites: (nincs megadva, nincs a semaban)")
    for key, label in (("role", "szerep"), ("type", "tipus"), ("responseStatus", "valasz"),
                       ("emailMessage", "uzenet")):
        if key in ti:
            lines.append(f"{label}: {_show(ti[key])}")
    if str(ti.get("type", "")).lower() in ("anyone", "domain") or str(ti.get("visibility", "")).lower() == "public":
        lines.append("NYILVANOS")
    if op in PUBLIC_LINK_OPS:
        lines.append("NYILVANOS: a feltoltott kep \"barki, akinek megvan a link\" olvasasi jogot kap")
        if "localImagePath" in ti:
            lines.append(f"helyi fajl: {_show(ti['localImagePath'])}")
    # Every other field (description, responseComment, location, endTime...) is
    # outgoing content the anchor binds, so the owner must see it too.
    shown = set(SHOWN_KEYS) | {"startTime" if "startTime" in ti else "start"}
    if op in PUBLIC_LINK_OPS:
        shown.add("localImagePath")  # its own line above; on any other op it stays a mezo line
    for key in sorted(k for k in ti if k not in shown):
        lines.append(f"mezo.{key}: {_show(ti[key])}")  # prefixed: a key named like a label is not a gate line
    lines += [f"horgony: {anchor}", BLOCK_END]
    return "\n".join(lines)


def recipe(op, ti):
    """(canonical JSON, anchor, owner summary block) of one call. The hook's deny recipe and --render-block both take
    it from here, so the dashboard checks a filed request against the very block this gate will look for."""
    canon = canonical(op, ti)
    anchor = hashlib.sha256(canon.encode("utf-8")).hexdigest()
    return canon, anchor, summary_block(op, ti, anchor)


def is_public(op, ti):
    """The block's NYILVANOS lines: an anyone/domain share, a public visibility, or an image upload with a public link."""
    return (str(ti.get("type", "")).lower() in ("anyone", "domain") or str(ti.get("visibility", "")).lower() == "public"
            or op in PUBLIC_LINK_OPS)


def _no_constant(name):
    raise ValueError(f"non-finite number literal {name}")


def _unique_pairs(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError(f"duplicate key {k!r}")
        out[k] = v
    return out


def render_block(raw):
    """--render-block (GSHAREDFOLDERGATE1219): the dashboard's check of a filed request. `raw` is the request's stored
    action_payload, byte for byte. Returns {"ok": true, category, anchor, block, canon, public} or {"ok": false, code,
    detail}; code is one of bad_payload, unknown_op, bad_key, not_gated, internal. Reads no file, no DB, no level."""
    def no(code, detail):
        return {"ok": False, "code": code, "detail": detail}
    try:
        # NaN/Infinity and a repeated key are refused, so the JS and the python reading cannot part (Dani 47607 K2).
        p = json.loads(raw.decode("utf-8"), parse_constant=_no_constant, object_pairs_hook=_unique_pairs)
    except (UnicodeDecodeError, ValueError) as exc:
        return no("bad_payload", f"not a JSON object: {exc}")
    if not isinstance(p, dict) or set(p) != {"op", "input"}:
        return no("bad_payload", "the payload is not exactly {op, input}")
    op, ti = p["op"], p["input"]
    if not isinstance(op, str) or not isinstance(ti, dict):
        return no("bad_payload", "op is not a string or input is not an object")
    if op not in GATE_OPS:
        return no("unknown_op", f"not an op of this gate: {_show(op)}")
    bad_keys = [k for k in ti if not KEY_RE.fullmatch(k)]
    if bad_keys:
        return no("bad_key", f"an input key is not [A-Za-z0-9_]: {_show(bad_keys[:3])}")
    category, makes_public = GATE_OPS[op]
    if makes_public is not None and not makes_public(ti):
        return no("not_gated", "this call makes no public link: the gate lets it through without an approval")
    try:
        canon, anchor, block = recipe(op, ti)
    except UnicodeEncodeError as exc:  # a lone surrogate: the hook could never hash this call either
        return no("bad_payload", f"not encodable as UTF-8: {exc.reason}")
    return {"ok": True, "category": category, "anchor": anchor, "block": block, "canon": canon,
            "public": is_public(op, ti)}


def render_main():
    """Exactly one ASCII JSON line on stdout and exit 0, whatever happens: the dashboard reads anything else as a
    broken renderer."""
    try:
        out = render_block(sys.stdin.buffer.read())
    except Exception as exc:  # noqa: BLE001
        out = {"ok": False, "code": "internal", "detail": repr(exc)[:200]}
    sys.stdout.write(json.dumps(out, ensure_ascii=True) + "\n")
    sys.stdout.flush()
    return 0


def _payload_matches(raw, expected):
    try:
        p = json.loads(raw)
    except (TypeError, ValueError):
        return False
    return isinstance(p, dict) and json.dumps(p, ensure_ascii=False, sort_keys=True,
                                              separators=(",", ":")) == expected


def find_and_consume(category, anchor, block, canon):
    """(verdict, detail): allowed | mismatch | race | pending | consumed |
    expired | none. Raises on any DB problem (the caller denies)."""
    if not os.path.exists(DB_PATH):
        raise OSError(f"approvals DB hianyzik ({DB_PATH})")
    con = sqlite3.connect(DB_PATH, timeout=5)
    try:
        con.execute("PRAGMA busy_timeout=5000")
        cols = {r[1] for r in con.execute("PRAGMA table_info(approvals)")}
        payload_col = "action_payload" if "action_payload" in cols else "NULL"
        rows = con.execute(
            f"SELECT id, action_description, {payload_col} FROM approvals"
            " WHERE category=? AND status='approved' AND content_hash=? AND consumed_at IS NULL"
            f" AND resolved_at >= {NOW_S}-? ORDER BY resolved_at DESC",
            (category, anchor, WINDOW_S)).fetchall()
        for rid, desc, payload in rows:
            if block not in (desc or ""):
                continue
            if payload_col != "NULL" and not _payload_matches(payload, canon):
                continue
            # status again: an owner who revokes between the SELECT and here must win
            cur = con.execute(f"UPDATE approvals SET consumed_at={NOW_S}"
                              " WHERE id=? AND status='approved' AND consumed_at IS NULL", (rid,))
            con.commit()
            return ("allowed", rid) if cur.rowcount > 0 else ("race", rid)
        if rows:
            return ("mismatch", rows[0][0])
        for verdict, cond in (
            ("pending", "status='pending'"),
            ("consumed", "status='approved' AND consumed_at IS NOT NULL"),
            ("expired", f"status='approved' AND consumed_at IS NULL AND resolved_at < {NOW_S}-{int(WINDOW_S)}"),
        ):
            hit = con.execute(f"SELECT id FROM approvals WHERE category=? AND content_hash=? AND {cond} LIMIT 1",
                              (category, anchor)).fetchone()
            if hit:
                return (verdict, hit[0])
        return ("none", None)
    finally:
        con.close()


def read_calendar_level():
    """(level, note), like email-approval-gate.py read_email_level. Missing category or an
    unreadable config: level 2 (today's approval, fail-closed but recoverable). maxLevel caps
    the level; locked keeps it at 1 (the dashboard's rule, src/web/routes/autonomy.ts)."""
    try:
        with open(CONFIG_PATH, encoding="utf-8") as fh:
            cfg = json.load(fh)
        for cat in cfg.get("categories") or []:
            if cat.get("key") == CAL:
                level = int(cat.get("level"))
                mx = cat.get("maxLevel")
                if isinstance(mx, int):
                    level = min(level, mx)
                if cat.get("locked") is True:
                    level = min(level, 1)
                return max(1, min(3, level)), None
        return 2, "a calendar_invite kategoria hianyzik az autonomy-configbol -> 2-es szint"
    except Exception as exc:  # noqa: BLE001 -- unreadable config is a fail-closed input
        return 2, f"az autonomy-config nem olvashato ({exc!r}) -> 2-es szint"


def configured_main_id():
    """The install's MAIN_AGENT_ID from <root>/.env, trimmed; unset or empty is marveen, as the
    launchers do. Never os.environ: a sub-agent's environment must not name the main agent."""
    try:
        with open(os.path.join(_ROOT, ".env"), encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("MAIN_AGENT_ID="):
                    val = line.split("=", 1)[1].strip()
                    return val or "marveen"
    except OSError:
        pass
    return "marveen"


def _attendee_count(ti):
    """Addresses across COUNTED_ATTENDEE_KEYS; None when a present value is not a list (not countable)."""
    n = 0
    for key in COUNTED_ATTENDEE_KEYS:
        v = ti.get(key)
        if v is None:
            continue
        if not isinstance(v, list):
            return None
        n += len(v)
    return n


def main_session_refusal(payload):
    """None when the call comes from the main session (its marker and the install-root cwd), else why not."""
    marker = (os.environ.get("MARVEEN_MAIN_SESSION_ID") or "").strip()
    if not marker:
        return "nem a fo session (MARVEEN_MAIN_SESSION_ID hianyzik vagy ures)"
    if marker != configured_main_id():
        return "nem a fo session (MARVEEN_MAIN_SESSION_ID nem a beallitott fo azonosito)"
    cwd = payload.get("cwd")
    if not isinstance(cwd, str) or not cwd or os.path.realpath(cwd) != os.path.realpath(_ROOT):
        return "a hivas munkakonyvtara nem a telepites gyokere"
    return None


def level3_refusal(payload, ti):
    """None when level 3 may let this calendar call through, else why it falls back to level 2."""
    refusal = main_session_refusal(payload)
    if refusal is not None:
        return refusal
    n = _attendee_count(ti)
    if n is None:
        return "a resztvevo-mezo nem lista, nem megszamolhato"
    if n > MAX_ATTENDEES_L3:
        return f"{n} resztvevo, a 3-as szint legfeljebb {MAX_ATTENDEES_L3}-et enged"
    return None


def _address_of(a):
    if isinstance(a, dict):
        a = a.get("email")
    return a if isinstance(a, str) else ""


def record_invite(op, ti, agent):
    """One calendar_invite_sent action-log row, the mail_sent pattern (sender_check.py record_sent):
    no address in the clear, only the count and the domains. Returns whether the row was written."""
    try:
        domains = []
        for key in COUNTED_ATTENDEE_KEYS:
            for a in ti.get(key) or []:
                addr = _address_of(a).strip().lower()
                d = addr.rpartition("@")[2] if "@" in addr else "?"
                if d not in domains:
                    domains.append(d)
        start = ti.get("startTime", ti.get("start"))
        keys = {"op": op, "attendee_count": _attendee_count(ti), "attendee_domains": ", ".join(domains),
                "start": start if isinstance(start, (str, dict)) else None}
        # mode=rw: a missing database is an error here, never created
        con = sqlite3.connect("file:" + urllib.parse.quote(DB_PATH) + "?mode=rw", uri=True, timeout=5)
        try:
            with con:
                con.execute("INSERT INTO action_log (created_at, type, agent_id, keys, summary)"
                            " VALUES (?, 'calendar_invite_sent', ?, ?, ?)",
                            (int(time.time()), agent, json.dumps(keys, ensure_ascii=False),
                             f"calendar {op} to {keys['attendee_domains'] or 'no attendee'}"))
        finally:
            con.close()
        return True
    except Exception as exc:  # noqa: BLE001 -- no row, no level-3 pass: the caller falls back to level 2
        sys.stderr.write(f"action-log: calendar_invite_sent row not written ({exc!r})\n")
        return False


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        deny("A hook-payload nem ertelmezheto (nem-JSON stdin) -- fail-closed, mert ez a kapu ENGEDELYEZ.")
    if not isinstance(payload, dict):
        deny("A hook-payload nem objektum -- fail-closed.")
    tool = payload.get("tool_name")
    if not isinstance(tool, str) or not tool:
        deny("Hianyzik a tool_name -- fail-closed.")
    tool_input = payload.get("tool_input")
    if not isinstance(tool_input, dict):
        deny(f"{tool}: a tool_input nem objektum -- fail-closed.")
    suffix = tool.rsplit("__", 1)[-1]
    if suffix in READ_ONLY:
        sys.exit(0)
    if suffix in DENIED_TOOLS:
        deny(f"{tool}: a kotegelt letrehozas jovahagyassal sem mehet: az events[] elemei felulirhatjak a "
             "naptarat, a fiokot, a resztvevoket, a lathatosagot es az ertesitest, amit a gazda-osszefoglalo "
             "nem mutatna. Esemenyenkent a create-event eszkozt hasznald.")
    if suffix in PUBLIC_LINK_TOOLS:
        op, makes_public = PUBLIC_LINK_TOOLS[suffix]
        if not makes_public(tool_input):
            sys.exit(0)  # no public link: placing the image is GSHAREDFOLDERGATE1219's, not this gate's
        category = PERM
    elif suffix not in WRITE_TOOLS:
        deny(f"{tool}: ismeretlen eszkoz a naptar/megosztas kapu hatokoreben. Fail-closed: "
             "uj iro eszkozt elobb a kapuba (scripts/hooks/calendar-invite-gate.py) kell besorolni.")
    else:
        op, category = WRITE_TOOLS[suffix]
    bad_keys = [k for k in tool_input if not KEY_RE.fullmatch(k)]
    if bad_keys:
        deny(f"{tool}: a tool_input kulcsa nem [A-Za-z0-9_] ({_show(bad_keys[:3])}) -- "
             "egy ilyen kulcs hamis sort irhatna a gazda-osszefoglaloba, fail-closed.")
    if (suffix in CREATE_TOOLS and set(tool_input) <= EXEMPT_KEYS  # no account, visibility, eventType...
            and all(_empty(tool_input.get(k)) for k in ATTENDEE_KEYS)
            and tool_input.get("calendarId", "primary") == "primary"
            and main_session_refusal(payload) is None):
        # Plain event, no attendee, primary calendar of the default account, from the main session: only the owner's
        # calendar. A sub-agent's plain event follows the calendar_invite level like any other write (GCALSUBNOATT1219,
        # Marveen 105103): a sub-agent's test event landed in the owner's calendar unasked on 2026-12-19.
        sys.exit(0)

    level_note = None
    if category == CAL:  # permission_change never follows a level: always the approval below
        level, level_note = read_calendar_level()
        if level == 1:
            deny(f"{tool} ({category}): a calendar_invite autonomia-szintje 1 (csak jelez), a hivas nem mehet. "
                 "Jelezd a fo ugynoknek, mit akartal kuldeni.")
        if level == 3:
            # Only a new event: a change, a deletion or a reply also notifies the event's existing guests,
            # whom the call does not name, so neither the limit nor the log row would count them.
            level_note = (level3_refusal(payload, tool_input) if suffix in CREATE_TOOLS
                          else "nem uj esemeny (modositas, torles vagy valasz a meglevo vendegeket is ertesiti)")
            if level_note is None:
                if record_invite(op, tool_input, configured_main_id()):
                    msg = (f"calendar-invite-gate: calendar_invite 3-as szint, a fo session hivasa "
                           f"({_attendee_count(tool_input)} resztvevo) jovahagyas nelkul mehet, naplozva.")
                    print(json.dumps({"systemMessage": msg, "hookSpecificOutput": {
                        "hookEventName": "PreToolUse", "additionalContext": msg}}))
                    sys.exit(0)
                level_note = "a naplosor nem irodott ki"
            level_note = "3-as szint, de " + level_note + " -> 2-es szint (jovahagyas)"
    canon, anchor, block = recipe(op, tool_input)
    try:
        verdict, detail = find_and_consume(category, anchor, block, canon)
    except Exception as exc:  # noqa: BLE001 -- DB unreachable is fail-closed
        deny(f"A jovahagyasok nem elerheto(k) ({exc!r}) -- nem-eldontheto, ezert fail-closed TILTVA.")
    if verdict == "allowed":
        msg = f"calendar-invite-gate: jovahagyas {detail} felhasznalva (egyszer-hasznalatos), a hivas mehet."
        print(json.dumps({"systemMessage": msg, "hookSpecificOutput": {
            "hookEventName": "PreToolUse", "additionalContext": msg}}))
        sys.exit(0)
    reasons = {
        "pending": f"A(z) {detail} jovahagyas meg FUGGOBEN van -- varj a gazda donteseig, aztan kuldd ujra.",
        "consumed": f"A(z) {detail} jovahagyas MAR FEL LETT HASZNALVA (egyszer-hasznalatos) -- uj jovahagyas kell.",
        "expired": f"A(z) {detail} jovahagyas IDOABLAKA lejart ({WINDOW_S // 60} perc) -- uj jovahagyas kell.",
        "race": "A jovahagyast kozben egy parhuzamos hivas felhasznalta, vagy a gazda visszavonta -- uj jovahagyas kell.",
        "mismatch": (f"A(z) {detail} jovahagyas leirasa nem tartalmazza szo szerint az alabbi osszefoglalot, "
                     "vagy a payloadja nem ez a hivas -- a gazda nem azt latta, amit a horgony kot. Uj jovahagyas kell."),
        "none": "Ehhez a hivashoz NINCS jovahagyas.",
    }
    deny(f"{tool} ({category}): {reasons[verdict]}\n"
         + (f"Szint: {level_note}\n" if level_note else "")
         + f"Horgony (sha256 a kanonikus {{op, input}} JSON-ra): {anchor}\n"
         f"Gazda-osszefoglalo (a leirasba SZO SZERINT, valtoztatas nelkul):\n{block}\n"
         f"Kanonikus JSON (a payload-fajlba pontosan ez):\n{canon}\n"
         "Jovahagyas kerese:\n"
         f"  bash {HELPER} approval-request <agent> {category} {PERM_REQUEST_S if category == PERM else CAL_REQUEST_S} <leiras-fajl> "
         f"--content-hash {anchor} --payload-file <payload-fajl>\n"
         + "A --payload-file KOTELEZO: nelkule a keres nem jelenik meg a gazda Gromzo-appjaban "
         "(GPERMCHGSILENT1218, GCALGROMZOKIND1219).\n"
         + "Jovahagyas UTAN PONTOSAN ugyanezt a hivast kuldd ujra: a horgony csak azonos bemenetre egyezik, "
         f"a jovahagyas egyszer hasznalhato, a MEGADASA UTAN {WINDOW_S // 60} percig.")


if __name__ == "__main__":
    # --render-block is the dashboard's check, not a hook run through the launcher: it leaves no verdict mark
    if sys.argv[1:] == ["--render-block"]:
        sys.exit(render_main())
    # HOOKVERDICT1202 (GCALGATEVERDICT1220): the main branch ran. The launcher lets an exit 0 through only with this
    # mark. The own (protected) hooks dir goes to the END of sys.path, so it shadows nothing the gate imports.
    # A missing helper leaves no mark (the launcher then denies); it never breaks the gate itself.
    sys.path.append(os.path.dirname(os.path.realpath(__file__)))
    try:
        import gate_verdict
        gate_verdict.mark_entered()
    except Exception:  # noqa: BLE001
        pass
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 -- exit 1 would be non-blocking
        sys.stderr.write(f"NAPTAR/MEGOSZTAS JOVAHAGYASI KAPU: TILTVA, belso hiba ({exc!r}). Fail-closed.\n")
        sys.exit(2)
