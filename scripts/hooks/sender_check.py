#!/usr/bin/env python3
"""The checks a SENDER runs on the exact letter it is about to deliver.

Used by this project's own senders, the pre phase before any vault, SMTP or
Graph call, the full phase right before delivery (see "Two phases" below):
  - scripts/support-mail/send.py imports it (check());
  - scripts/graph-mail.ts runs it as a CLI (JSON letter on stdin; exit 0 =
    send, 3 = refused, the reason on stderr; anything else is a refusal too).

Why the sender and not only the main agent's PreToolUse hook: the hook reads
the COMMAND TEXT. A glob or variable script path, an interpreter option
(python3 -u, -X utf8), or a program read from stdin is not a send for it, so
the email_send level never applied (measured: each of those exits 0 at level
1). And where the hook does anchor a letter, it anchors the flags it can read,
while the sender delivers what IT parses: an argparse abbreviation (--t / --c)
or an owner CC taken from the environment reached an address the approval
never covered. The sender sees the letter after the shell is done with it.

What is checked, in this order:
  0. the outgoing-copy CONTENT checks of the main agent's copy gate
     (outgoing-copy-gate.py, loaded by path: the same audit(), the same
     dictionary, the same name rules from this project's
     store/outgoing-copy-gate-rules.json), with the hook's
     email-path policy: a problem or an INVALID rules file refuses, a missing
     or empty rules file allows with a loud warning. The hook only audits a
     command it recognises as a send, so the spellings above skipped it too.
     First, so a refused letter never consumes its level-2 approval;
  1. the verified-recipient ledger, ONLY when the install turned it on for the
     main agent (MAIN_AGENT_RECIPIENT_LEDGER=1 in .env): every delivered
     address, the configured owner CC included, must be in
     store/verified-recipients.json, each recipient value must parse as
     single addresses (recipient_ledger.parse_addresses), and the parsed set
     must equal the set the sender is about to deliver to;
  2. the email_send level, with the main agent's approval gate's OWN reader,
     standing list and anchor (email-approval-gate.py, loaded by path the way
     credential-gate.py loads it): level 1 refuses; level 2 sends to a live
     standing recipient (one explicit `to`, no explicit cc, the trace written
     first) or consumes the one approved, unused, in-window approval whose
     content_hash is the anchor of THIS delivered envelope (atomically: one
     send per approval), else refuses and prints the anchor; level 3 sends.
     A missing or unreadable config is level 2, as in the hook.

Two phases (APPROVALPRECHECK1122). check(letter) is the full check above.
check(letter, phase="pre") runs the same checks but changes nothing: no
standing trace is written and the approval is only looked up, never consumed.
A sender runs the pre phase first, then its own fallible steps (vault, SMTP
login, Graph token), then the full check, and delivers right after it: a
failure in those steps no longer burns the owner's one-shot approval. On the
CLI the pre phase is `--precheck`.

Every path is this project's own (<root>/store/...): the hook's test-only
environment overrides (neither the store path nor the window has one since ENVRELAXGATE1104)
do not apply here, because a sender runs in the agent's own shell, where
`VAR=... python3 send.py` would otherwise point the check at a config nobody
curated. Any failure inside the check refuses (fail-closed).
"""
import hashlib
import importlib.util
import json
import os
import re
import sqlite3
import sys
import time
import urllib.parse

_HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(_HERE))
STORE = os.path.join(ROOT, "store")
DEFAULT_WINDOW_S = 1800


class Refused(Exception):
    """The sender must not deliver; the message says why."""


def _gate():
    """email-approval-gate.py as a module, pinned to THIS project's store."""
    spec = importlib.util.spec_from_file_location(
        "email_approval_gate_sender_check", os.path.join(_HERE, "email-approval-gate.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.STORE_DIR = STORE
    mod.DB_PATH = os.path.join(STORE, "claudeclaw.db")
    mod.CONFIG_PATH = os.path.join(STORE, "autonomy-config.json")
    mod.STANDING_PATH = os.path.join(STORE, "email-standing-recipients.json")
    mod.STANDING_LOG = os.path.join(STORE, "email-standing-sends.log")
    mod.WINDOW_S = DEFAULT_WINDOW_S
    # The daily-log notice of a standing send reads WEB_PORT / MAIN_AGENT_ID;
    # the hook takes them from the process environment first, where a
    # `WEB_PORT=1 python3 ...` prefix would silently send the owner's notice
    # nowhere. Here they come from the project .env only.
    mod._install_setting = lambda key, default: mod._env_file_setting(key, default)
    return mod


def _copy_gate():
    """outgoing-copy-gate.py as a module, its name rules read from THIS
    project's store (the gate has no environment override since ENVRELAXGATE1104)."""
    spec = importlib.util.spec_from_file_location(
        "outgoing_copy_gate_sender_check", os.path.join(_HERE, "outgoing-copy-gate.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


REPLY_PREFIX = re.compile(r"(?:(?:re|aw)\s*:\s*)+", re.I)
DASHES = re.compile("–|—|--")


def inherited_subject_cut(subject, inherited):
    """The part of the subject the copy check audits.

    A reply keeps the customer's own subject verbatim (Gmail threads on it, the
    customer sees their own words), and that subject may hold an en dash
    ("Re: Request for quotation – ..."). When the subject is a "Re:"/"AW:"
    prefix followed WORD FOR WORD by the subject of a message already in the
    thread (`inherited`, read by the sender from the mail server, never typed by
    an agent), ONLY the dash rules are lifted for the inherited part: its en/em
    dashes and " -- " are audited as a plain hyphen. Every other rule (names,
    accents) still runs on the whole subject. A new subject of ours, or any
    change to the inherited text, is audited as before. The approval anchor is
    not affected: it still covers the whole, unchanged text.
    `inherited` must be None or a list of strings (anything else refuses).
    Returns (audited_subject, exempted_or_None)."""
    if inherited is None:
        return subject, None
    if not isinstance(inherited, list) or not all(isinstance(x, str) for x in inherited):
        raise Refused("KIMENO-SZOVEG ELLENORZES: az inherited_subjects nem szoveg-lista; fail-closed")
    for s in sorted({x.strip() for x in inherited if x.strip()}, key=len, reverse=True):
        if not subject.endswith(s):
            continue
        head = subject[:-len(s)]
        if (head and REPLY_PREFIX.fullmatch(head)) or (not head and REPLY_PREFIX.match(s)):
            return head + DASHES.sub("-", s), s
    return subject, None


def _copy_check(text, inherited=None):
    """Return a warning line or None; raise Refused when the letter may not go."""
    exempt = None
    try:
        gate = _copy_gate()
        if gate.RULES_STATE == gate.RULES_INVALID:
            raise Refused("KIMENO-SZOVEG ELLENORZES: a NEV-SZABALY fajl LETEZIK, de ervenytelen "
                          f"({gate._LOCAL_RULES}): nem parse-olhato JSON, rossz sema vagy hibas regex. "
                          "Javitsd a fajlt, aztan kuldd ujra.")
        if not str(text or "").strip():
            raise Refused("KIMENO-SZOVEG ELLENORZES: ures level (targy + torzs), nincs mit kikuldeni.")
        subject, _, body = str(text).partition("\n")
        subject, exempt = inherited_subject_cut(subject, inherited)
        problems = gate.audit(subject + "\n" + body)
        if problems:
            # say WHERE each problem is: the subject, the body, or only the two together
            per_part = {name: [q[:24] for q in gate.audit(part)] if part.strip() else []
                        for name, part in (("TARGY", subject), ("TORZS", body))}
            problems = [f"[{'+'.join(n for n, qs in per_part.items() if p[:24] in qs) or 'TARGY+TORZS egyutt'}] {p}"
                        for p in problems]
    except Refused:
        raise
    except BaseException as exc:  # noqa: BLE001 -- deliberate fail-closed net
        raise Refused(f"KIMENO-SZOVEG ELLENORZES: belso hiba ({exc!r}); fail-closed, egy "
                      "vizsgalhatatlan level nem mehet ki.")
    if problems:
        raise Refused("KIMENO-SZOVEG ELLENORZES: a level nem mehet ki igy.\n"
                      + "\n".join(f"  - {p}" for p in problems)
                      + (f"\n  (a targyban az ugyfel szo szerint orokolt targyara a gondolatjel-szabaly nem vonatkozik: {exempt!r})"
                         if exempt else "")
                      + "\nJavitsd a szoveget es kuldd ujra.")
    if gate.RULES_STATE in (gate.RULES_MISSING, gate.RULES_EMPTY):
        return ("KIMENO-SZOVEG ELLENORZES: FIGYELEM, a NEV-SZABALY fajl "
                + ("HIANYZIK" if gate.RULES_STATE == gate.RULES_MISSING else "URES")
                + f" ({gate._LOCAL_RULES}), ez a level a nev-ellenorzes NELKUL megy.")
    return None


def _ledger_check(gate, letter):
    sys.path.insert(0, _HERE)
    import recipient_ledger as rl
    try:
        known = rl.load_ledger(os.path.join(STORE, "verified-recipients.json"))
        verified = []
        for raw in (letter.get("raw_to"), letter.get("raw_cc")):
            if raw:
                verified += rl.verified_addresses(raw, known)
    except (rl.LedgerUnreadable, rl.RecipientRefused) as exc:
        raise Refused(f"{exc}. Csak a cimzett-ledgerben (store/verified-recipients.json) levo cimre "
                      "megy level, a gazda-CC-re is; uj cimet forrassal vegyel fel: "
                      "node scripts/recipient-ledger.mjs add <cim> --source <forras>")
    delivered = {rl.normalize_address(a) for a in list(letter["to"]) + list(letter.get("cc") or [])}
    if not delivered or delivered != {a.lower() for a in verified}:
        raise Refused("a kuldo sajat cimbontasa mas cimeket adott, mint a ledger-ellenorzes "
                      f"(kuldes: {sorted(delivered)}, ellenorizve: {sorted(set(verified))}); fail-closed")


def check(letter, phase="full"):
    """Return the messages to print on success; raise Refused otherwise.

    phase "full" (default): consumes the approval / writes the standing trace.
    phase "pre": the same decision, with no write: nothing consumed, no trace.

    letter: {"to": [...], "cc": [...]   the addresses the sender delivers to,
             "text": subject + "\\n" + body,
             "render": "" | "--html" | "--html-wrap" | "--signature",
             "attachments": [{"name", "sha256", "size"}]   (optional),
             "reply_to": ["graph", <message id>]   (optional, graph-mail --reply-to),
             "signature": {"files": [{"name", "sha256"}], "old_address": str}
                (optional, graph-mail --signature: the signature bytes it sends),
             "raw_to": str, "raw_cc": str | None   the values as the sender got them,
             "explicit_to": [...], "explicit_cc": [...]   what the caller typed
                (no configured default), for the standing list,
             "default_cc": [...]   the CC the sender added from its own config
                (send.py's owner CC), if any,
             "inherited_subjects": [...]   (optional) subjects of the messages
                already in the thread, read by the sender from the mail server; a
                verbatim inherited subject is not copy-audited (inherited_subject_cut),
                the approval anchor still covers the full text}"""
    if phase not in ("full", "pre"):
        raise Refused(f"ismeretlen ellenorzesi fazis ({phase!r}); fail-closed")
    if not isinstance(letter, dict) or not isinstance(letter.get("to"), list) or not letter["to"]:
        raise Refused("a level cimzettje nem olvashato ki; fail-closed")
    notes = []
    warning = _copy_check(letter.get("text"), letter.get("inherited_subjects"))
    if warning:
        notes.append(warning)
    gate = _gate()
    if gate.ledger_enabled():
        _ledger_check(gate, letter)
    level, note = gate.read_email_level()
    if note:
        notes.append(note)
    if level >= 3:
        return notes + ["email_send level 3"]
    if level <= 1:
        raise Refused("az email_send autonomia-szint 1 (csak jelez): a kuldes tiltott; a szint "
                      "emelese a store/autonomy-config.json-ban a gazda dontese")
    env = {"to": list(letter["to"]), "cc": list(letter.get("cc") or []), "text": str(letter.get("text") or "")}
    if letter.get("render"):
        env["render"] = str(letter["render"])
    if letter.get("attachments"):
        env["attachments"] = letter["attachments"]
    # graph-mail.ts --reply-to: the threaded reply names its original
    # (["graph", <message id>]), so an approval binds to that thread too. Absent
    # for every other letter, so their anchors stay byte-identical.
    if letter.get("reply_to"):
        env["reply_to"] = [str(v) for v in letter["reply_to"]]
    # graph-mail.ts --signature: the signature HTML, the paragraph template and
    # the inline images are read from store/email-signature at send time, so the
    # approval binds their bytes, not only the flag (PR #2983, Dani B2). A
    # changed signature file is a different envelope and needs a new approval.
    if letter.get("signature"):
        sig = letter["signature"]
        if letter.get("render") != "--signature" or not isinstance(sig, dict) or not isinstance(sig.get("files"), list) \
                or not sig["files"]:
            raise Refused("az alairas-lenyomat hianyos vagy nem --signature levelhez tartozik; fail-closed")
        env["signature"] = {"files": [{"name": str(f["name"]), "sha256": str(f["sha256"])} for f in sig["files"]],
                            "old_address": str(sig.get("old_address") or "")}
    elif letter.get("render") == "--signature":
        raise Refused("--signature level alairas-lenyomat nelkul: a jovahagyas nem kotne az alairast; fail-closed")

    # The standing list, exactly as the hook applies it: the view is what the
    # caller typed (the hook never saw a sender's configured default CC).
    standing, standing_note = gate.read_standing()
    if standing_note:
        notes.append(standing_note)
    hit = gate.standing_match({"to": list(letter.get("explicit_to") or []),
                               "cc": list(letter.get("explicit_cc") or []), "bcc": []}, standing)
    if hit:
        # The hook's match reads the typed value; the sender may split it
        # differently ("evil@x, y" <standing@x> is one address for the parser
        # and two for a comma split). A standing send is only one whose
        # DELIVERED envelope is that single address, plus at most the CC the
        # sender adds from its own configuration.
        sys.path.insert(0, _HERE)
        import recipient_ledger as rl
        delivered_to = [rl.normalize_address(a) for a in letter["to"]]
        extra_cc = {rl.normalize_address(a) for a in letter.get("cc") or []}
        if delivered_to != [hit] or not extra_cc <= {rl.normalize_address(a) for a in letter.get("default_cc") or []}:
            notes.append(f"{hit}: a kezbesitett boritek nem csak ez az egy cim, igy nem allando-cimzett level")
            hit = None
    if hit:
        try:
            live, live_detail = gate.standing_authorized(hit)
        except Exception as exc:  # noqa: BLE001 -- unreachable DB is a refusal
            raise Refused(f"{hit} rajta van az allando cimzett-listan, de az elesitese nem "
                          f"ellenorizheto ({exc!r}); fail-closed")
        if not live:
            # The same decision as the hook: a listed address that the owner
            # has not made live is refused, with the address anchor to ask for.
            raise Refused(f"email_send level 2: {hit} szerepel az allando cimzett-listan, DE NINCS "
                          f"ELESITVE ({live_detail}). Cim-horgony (sha256): {gate.standing_anchor(hit)}; "
                          f"elesites kerese: POST /api/approvals, category=\"{gate.STANDING_CATEGORY}\". "
                          "A dontes a gazdae: a sajat keresedet NE hagyd jova.")
        if phase == "pre":
            return notes + [f"email_send level 2: {hit} allando cimzett (elo-ellenorzes, a nyom a kuldes elott kerul be)"]
        try:
            owner_gap = gate.standing_trace(hit, env)
        except OSError as exc:
            raise Refused(f"{hit} allando cimzett, de a kuldes nem rogzitheto ({exc!r}); "
                          "a nyoma a feltetele, fail-closed")
        return notes + [f"email_send level 2: {hit} allando cimzett, jovahagyas nelkul mehet"
                        + ("" if owner_gap is None else
                           f" (FIGYELEM: a gazdat NEM sikerult ertesiteni: {owner_gap})")]

    anchor = gate.content_anchor(env)
    try:
        verdict, detail = gate.find_and_consume(anchor, consume=(phase == "full"))
    except Exception as exc:  # noqa: BLE001 -- DB unreachable is a refusal
        raise Refused(f"a jovahagyasok nem elerhetok ({exc!r}); fail-closed")
    if verdict == "allowed" and phase == "pre":
        return notes + [f"email_send level 2: a(z) {detail} jovahagyas megvan (elo-ellenorzes, meg NINCS felhasznalva)"]
    if verdict == "allowed":
        return notes + [f"email_send level 2: a(z) {detail} jovahagyas felhasznalva (egyszer-hasznalatos)"]
    reasons = {
        "pending": f"a(z) {detail} jovahagyas meg FUGGOBEN van, varj a gazda donteseig",
        "consumed": f"a(z) {detail} jovahagyas MAR FEL LETT HASZNALVA (egyszer-hasznalatos)",
        "expired": f"a(z) {detail} jovahagyas IDOABLAKA lejart",
        "race": "a jovahagyast egy parhuzamos kuldes hasznalta fel",
        "none": "ehhez a levelhez NINCS jovahagyas",
    }
    raise Refused(
        "\n".join(notes + [
            f"email_send level 2 (CHECK-BEFORE-SEND): {reasons[verdict]}.",
            f"Tartalom-horgony (sha256; a kuldo altal kezbesitett boritek): {anchor}",
            f"{gate.summarize(env)}" + (f" | Megjelenites: {env['render']}" if env.get("render") else ""),
            # Samu #3612: the hook's recipe and payload line, so a scripted send's request reaches Gromzo too.
            gate.payload_recipe(env),
            "A jovahagyas UTAN pontosan ugyanezt a kuldest futtasd ujra (a horgony csak "
            f"byte-azonos levelre egyezik, egyszer hasznalhato, {DEFAULT_WINDOW_S // 60} percig ervenyes).",
        ]))


def record_sent(letter, sender, message_id=None):
    """#2838: one `mail_sent` row in the action log, written by the sender right AFTER a delivered send.
    Never raises and never changes the send's outcome: the mail is already out. Returns whether a row was written."""
    try:
        sys.path.insert(0, _HERE)
        import recipient_ledger as rl
        # No address or subject in the clear (the log has no erasure path): per address the sha256 of the ledger's
        # normalized form, so a lookup hashes the address the same way, and its domain.
        def who(addrs):
            norm = [rl.normalize_address(a) for a in addrs or []]
            return (", ".join(hashlib.sha256(a.encode()).hexdigest() for a in norm),
                    ", ".join(a.rpartition("@")[2] if "@" in a else "?" for a in norm))
        to_hash, to_domain = who(letter.get("to"))
        keys = {"recipient_sha256": to_hash, "recipient_domain": to_domain, "sender": sender}
        cc_hash, cc_domain = who(letter.get("cc"))
        if cc_hash:
            keys.update(cc_sha256=cc_hash, cc_domain=cc_domain)
        if message_id:
            keys["message_id"] = str(message_id)
        n = len(letter.get("attachments") or [])
        # mode=rw: a missing database is an error here, never created (an empty file would mark a live install)
        con = sqlite3.connect("file:" + urllib.parse.quote(os.path.join(STORE, "claudeclaw.db")) + "?mode=rw",
                              uri=True, timeout=5)
        try:
            with con:
                con.execute("INSERT INTO action_log (created_at, type, agent_id, keys, summary) VALUES (?, 'mail_sent', ?, ?, ?)",
                            (int(time.time()), os.environ.get("MARVEEN_AGENT_ID") or None, json.dumps(keys, ensure_ascii=False),
                             f"mail to {to_domain} ({n} attachment{'' if n == 1 else 's'})"))
        finally:
            con.close()
        return True
    except Exception as exc:  # noqa: BLE001 -- a log write must not fail a delivered send
        print(f"action-log: mail_sent row not written ({exc!r})", file=sys.stderr)
        return False


def main():
    try:
        args = sys.argv[1:]
        if args[:1] == ["--sent"] and len(args) in (2, 3):
            # graph-mail.ts after a delivered send: record it, always exit 0.
            try:
                letter = json.loads(sys.stdin.read())
            except ValueError as exc:
                print(f"action-log: mail_sent row not written ({exc!r})", file=sys.stderr)
                return
            record_sent(letter, args[1], args[2] if len(args) == 3 else None)
            return
        if args not in ([], ["--precheck"]):
            raise Refused(f"ismeretlen argumentum ({args!r}); hasznalat: sender_check.py [--precheck | --sent <sender> [<message-id>]] < letter.json")
        letter = json.loads(sys.stdin.read())
        for line in check(letter, phase="pre" if args else "full"):
            print(line, file=sys.stderr)
    except Refused as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(3)
    except BaseException as exc:  # noqa: BLE001 -- any failure refuses (fail-closed)
        if isinstance(exc, SystemExit) and exc.code in (0, None):
            raise
        print(f"a kuldo-oldali ellenorzes hibaval allt le ({exc!r}); fail-closed", file=sys.stderr)
        sys.exit(3)


if __name__ == "__main__":
    main()
