#!/usr/bin/env python3
"""Send ONE existing Gmail draft, after the sender-side checks on the exact letter (GMAILSENDDRAFT1201).

    python3 scripts/gmail-send-draft.py --draft-id <id>

Why a sender of its own: a draft-send call carries only a draft id, so the main
agent's mail gate (scripts/hooks/email-approval-gate.py) sees no recipient and
no text, and refuses it fail-closed ("no letter text can be read from the
call"). The owner then had to send the draft himself in the Gmail app, even
after saying "send it" about that exact draft. This sender reads the draft
itself and checks what it will deliver, like the project's other senders
(scripts/support-mail/send.py, scripts/graph-mail.ts):

  1. drafts.get (format=raw): the draft's RFC 822 bytes, exactly;
  2. the letter is read from THOSE bytes: To, Cc, Bcc, From (the account), the
     subject, the one text/plain body, the sha256 of the HTML body, the name and
     sha256 of every other part (attachments, inline images), and the thread
     when the draft is a reply;
  3. scripts/hooks/sender_check.py checks that letter (the copy audit, the
     recipient ledger when it is on, the email_send level; at level 2 the
     owner's approval whose content_hash is the anchor of this envelope, used
     once, within its window). The pre phase runs before anything else can
     fail, the full phase right before the send;
  4. messages.send with THE SAME raw bytes (and the thread). Not drafts.send:
     that sends the draft as it is when Gmail gets the call, and a draft can be
     edited between the read and the send. The bytes that were checked are the
     bytes that go out. The draft is deleted afterwards (best effort: the letter
     is already sent; a left-over draft is said, never retried).

On a level-2 refusal the sender prints the anchor and the envelope as
`action_payload` JSON ({"envelope": {...}}): a request filed with both lets the
server show the owner the letter itself (src/approval-envelope.ts
verifiedEnvelope), on the dashboard and on a channel that decides with buttons.

Configuration, ONLY from the project .env (never os.environ: whichever account
sends is part of the letter, and an environment value can be set by any shell
spelling in front of the call, which no gate reads):
  GMAIL_SEND_DRAFT_CLIENT_VAULT_KEY   vault id of the OAuth client JSON
                                       ({"client_id","client_secret"}, or the
                                       Google download with "installed"/"web")
  GMAIL_SEND_DRAFT_REFRESH_VAULT_KEY  vault id of a refresh token with the
                                       gmail.compose scope
  WEB_PORT                            the dashboard port (default 3420)
The vault is read through the dashboard API with store/.dashboard-token, as
scripts/support-mail/lib.py reads the support mailbox password.

Network: a closed list of requests (ALLOWED below), no proxy from the
environment, no redirect. Exit codes: 0 sent; 2 usage; 3 refused (the reason
on stderr, starting with "KULDES MEGTAGADVA"); 4 the Gmail call failed before
anything was sent; 5 sent, but a follow-up step failed (said on stderr).
"""
import argparse
import base64
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from email import policy
from email.parser import BytesParser
from email.utils import getaddresses, parseaddr

_HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(_HERE)
GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me"
TOKEN_URL = "https://oauth2.googleapis.com/token"
DRAFT_ID_RX = re.compile(r"[A-Za-z0-9_-]{1,256}")
REFUSED = "KULDES MEGTAGADVA"

sys.path.insert(0, os.path.join(_HERE, "hooks"))
try:
    import sender_check
except BaseException as _check_exc:  # noqa: BLE001 -- deliberate fail-closed net
    print(f"{REFUSED}: a kuldo-oldali ellenorzes (scripts/hooks/sender_check.py) nem toltheto be "
          f"({_check_exc!r}); fail-closed, ellenorizetlen level nem mehet ki.", file=sys.stderr)
    sys.exit(3)


class Refusal(Exception):
    """Nothing was sent; the message says why."""


def env_file_value(key, default=""):
    """The project .env value of `key`, else default -- NEVER os.environ."""
    path = os.path.join(ROOT, ".env")
    try:
        with open(path, encoding="utf-8") as fh:
            for line in fh.read().splitlines():
                line = line.strip()
                if line.startswith(key + "="):
                    return line[len(key) + 1:].strip().strip('"').strip("'")
    except FileNotFoundError:
        pass
    return default


def allowed(method, url, draft_id, port):
    """The closed list of requests this sender makes."""
    dash = f"http://localhost:{port}/api/vault/"
    return ((method == "POST" and url == TOKEN_URL)
            or (method == "GET" and url == f"{GMAIL}/drafts/{draft_id}?format=raw")
            or (method == "GET" and url == f"{GMAIL}/profile")
            or (method == "POST" and url == f"{GMAIL}/messages/send")
            or (method == "DELETE" and url == f"{GMAIL}/drafts/{draft_id}")
            or (method == "GET" and url.startswith(dash)
                and re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", url[len(dash):]) is not None))


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # noqa: D401 -- refuse every redirect
        return None


_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def http(method, url, body=None, headers=None):
    """One HTTPS/loopback request: (status, bytes). No proxy, no redirect. Tests replace this."""
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with _OPENER.open(req, timeout=60) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read() or b""


def call(ctx, method, url, body=None, headers=None):
    if not allowed(method, url, ctx["draft_id"], ctx["port"]):
        raise Refusal(f"nem engedelyezett keres ({method} {url.split('?')[0]}); fail-closed")
    return ctx["http"](method, url, body, headers)


def vault_get(ctx, key):
    try:
        with open(os.path.join(ROOT, "store", ".dashboard-token"), encoding="utf-8") as fh:
            tok = fh.read().strip()
    except OSError as exc:
        raise Refusal(f"a dashboard-token nem olvashato ({exc.__class__.__name__}); a vault nem erheto el")
    status, data = call(ctx, "GET", f"http://localhost:{ctx['port']}/api/vault/{key}",
                        headers={"Authorization": "Bearer " + tok})
    if status != 200:
        raise Refusal(f"a vault nem adta ki a(z) {key} bejegyzest (HTTP {status})")
    try:
        value = json.loads(data).get("value", "")
    except ValueError:
        value = ""
    if not value:
        raise Refusal(f"a vault {key} bejegyzese ures")
    return value


def access_token(ctx):
    client_key = env_file_value("GMAIL_SEND_DRAFT_CLIENT_VAULT_KEY")
    refresh_key = env_file_value("GMAIL_SEND_DRAFT_REFRESH_VAULT_KEY")
    if not client_key or not refresh_key:
        raise Refusal("a piszkozat-kuldo nincs beallitva: a .env-ben kell a GMAIL_SEND_DRAFT_CLIENT_VAULT_KEY es a "
                      "GMAIL_SEND_DRAFT_REFRESH_VAULT_KEY (a vault-bejegyzesek azonositoja)")
    try:
        c = json.loads(vault_get(ctx, client_key))
        c = c.get("installed") or c.get("web") or c
        cid, secret = c["client_id"], c["client_secret"]
    except (ValueError, KeyError, TypeError, AttributeError):
        raise Refusal(f"a(z) {client_key} vault-bejegyzes nem OAuth kliens JSON")
    form = urllib.parse.urlencode({"client_id": cid, "client_secret": secret, "grant_type": "refresh_token",
                                   "refresh_token": vault_get(ctx, refresh_key)}).encode()
    status, data = call(ctx, "POST", TOKEN_URL, form, {"Content-Type": "application/x-www-form-urlencoded"})
    try:
        tok = json.loads(data).get("access_token") if status == 200 else None
    except ValueError:
        tok = None
    if not tok:
        raise Refusal(f"a Google nem adott hozzaferesi tokent (HTTP {status})")
    return tok


def _addresses(msg, header):
    values = msg.get_all(header) or []
    pairs = getaddresses([str(v) for v in values])
    out = []
    for name, addr in pairs:
        if not addr and not name:
            continue
        if not re.fullmatch(r"[^\s@<>,;\"]+@[^\s@<>,;\"]+\.[^\s@<>,;\"]+", addr or ""):
            raise Refusal(f"a piszkozat {header} mezoje nem olvashato egyertelmuen cimkent ({addr or name!r}); fail-closed")
        out.append(addr)
    return out


def letter_of(raw, thread_id, profile_address=""):
    """The letter as sender_check checks it and the owner approves it, read from the draft's own bytes."""
    msg = BytesParser(policy=policy.default).parsebytes(raw)
    for h in ("Resent-To", "Resent-Cc", "Resent-Bcc"):
        if msg.get_all(h):
            raise Refusal(f"a piszkozatban {h} fejlec all; ilyet ez a kuldo nem kuld el")
    to, cc, bcc = _addresses(msg, "To"), _addresses(msg, "Cc"), _addresses(msg, "Bcc")
    if not to:
        raise Refusal("a piszkozatnak nincs cimzettje (To); fail-closed")
    froms = msg.get_all("From") or []
    # No From in the draft: Gmail sends it from the account itself (its profile address).
    account = parseaddr(str(froms[0]))[1] if len(froms) == 1 else (profile_address if not froms else "")
    if not account:
        raise Refusal("a piszkozat From mezoje nem egyetlen cim; fail-closed")
    subject = str(msg.get("Subject") or "")
    plain, html, others = [], [], []
    for part in msg.walk():
        if part.is_multipart():
            continue
        ctype = part.get_content_type()
        is_attachment = part.get_content_disposition() == "attachment" or bool(part.get_filename())
        payload = part.get_payload(decode=True) or b""
        if not is_attachment and ctype == "text/plain":
            plain.append(part.get_content())
        elif not is_attachment and ctype == "text/html":
            html.append(hashlib.sha256(part.get_content().encode("utf-8")).hexdigest())
        else:
            others.append({"name": part.get_filename() or f"({ctype})", "sha256": hashlib.sha256(payload).hexdigest()})
    if len(plain) != 1:
        raise Refusal(f"a piszkozatban {len(plain)} szoveges (text/plain) torzs van, nem pontosan egy: a jovahagyas "
                      "nem tudna egyertelmuen egy szoveget mutatni; fail-closed")
    joined = lambda h: ", ".join(str(v) for v in msg.get_all(h) or []) or None  # noqa: E731
    letter = {"to": to, "cc": cc, "text": f"{subject}\n{plain[0]}", "account": account,
              "raw_to": joined("To"), "raw_cc": joined("Cc"), "raw_bcc": joined("Bcc"),
              "explicit_to": to if len(to) == 1 else [], "explicit_cc": cc}
    if bcc:
        letter["bcc"] = bcc
    if html:
        letter["html_sha256"] = html[0] if len(html) == 1 else hashlib.sha256("\n".join(html).encode()).hexdigest()
    if others:
        letter["attachments"] = sorted(others, key=lambda a: (a["name"], a["sha256"]))
    if thread_id and (msg.get("In-Reply-To") or msg.get("References")):
        letter["reply_to"] = ["gmail-thread", thread_id]
    return letter


def envelope_of(letter):
    """The envelope sender_check anchors (content_anchor), for action_payload: only the anchored fields."""
    env = {"to": letter["to"], "cc": letter["cc"], "text": letter["text"]}
    for key in ("bcc", "html_sha256", "attachments", "account", "reply_to"):
        if letter.get(key):
            env[key] = letter[key]
    return env


def checked(letter, phase):
    try:
        notes = sender_check.check(letter, phase=phase)
    except Exception as exc:  # noqa: BLE001 -- sender_check.Refused, or anything: refuse
        payload = json.dumps({"envelope": envelope_of(letter)}, ensure_ascii=False, sort_keys=True)
        raise Refusal(f"{exc}\nBoritek a jovahagyas kerelmehez (action_payload, pl. "
                      f"marveen-api.sh approval-request ... --payload-file <ez a JSON fajlban>):\n{payload}")
    for line in notes:
        print(line, file=sys.stderr)


def run(argv, http_fn=None):
    ap = argparse.ArgumentParser(prog="gmail-send-draft.py", allow_abbrev=False)
    ap.add_argument("--draft-id", required=True)
    a = ap.parse_args(argv)
    if not DRAFT_ID_RX.fullmatch(a.draft_id):
        raise Refusal("a --draft-id csak betut, szamot, '-' es '_' jelet tartalmazhat")
    port = env_file_value("WEB_PORT", "3420")
    if not re.fullmatch(r"[0-9]{1,5}", port):
        raise Refusal("a .env WEB_PORT erteke nem port")
    ctx = {"draft_id": a.draft_id, "port": port, "http": http_fn or http}
    token = access_token(ctx)
    auth = {"Authorization": "Bearer " + token}
    status, data = call(ctx, "GET", f"{GMAIL}/drafts/{a.draft_id}?format=raw", headers=auth)
    if status != 200:
        print(f"HIBA: a piszkozat nem olvashato (HTTP {status}); semmi nem ment ki.", file=sys.stderr)
        return 4
    try:
        d = json.loads(data)
        message = d["message"]
        raw_b64 = message["raw"]
        thread_id = message.get("threadId") or ""
        raw = base64.urlsafe_b64decode(raw_b64 + "=" * (-len(raw_b64) % 4))
    except (ValueError, KeyError, TypeError):
        raise Refusal("a Gmail valasza nem tartalmazza a piszkozat nyers levelet; fail-closed")
    profile_address = ""
    if not BytesParser(policy=policy.default).parsebytes(raw, headersonly=True).get_all("From"):
        status, data = call(ctx, "GET", f"{GMAIL}/profile", headers=auth)
        try:
            profile_address = json.loads(data).get("emailAddress", "") if status == 200 else ""
        except ValueError:
            profile_address = ""
    letter = letter_of(raw, thread_id, profile_address)
    checked(letter, "pre")
    checked(letter, "full")
    body = {"raw": base64.urlsafe_b64encode(raw).decode("ascii")}
    if thread_id:
        body["threadId"] = thread_id
    status, data = call(ctx, "POST", f"{GMAIL}/messages/send", json.dumps(body).encode(),
                        {**auth, "Content-Type": "application/json"})
    if status != 200:
        print(f"HIBA: a Gmail nem kuldte el a levelet (HTTP {status}). A jovahagyas fel lett hasznalva; "
              "uj jovahagyas kell.", file=sys.stderr)
        return 4
    try:
        sent_id = json.loads(data).get("id", "")
    except ValueError:
        sent_id = ""
    print(f"SENT draft {a.draft_id} as message {sent_id} from {letter['account']} to {', '.join(letter['to'])}")
    status, _ = call(ctx, "DELETE", f"{GMAIL}/drafts/{a.draft_id}", headers=auth)
    if status not in (200, 204):
        print(f"FIGYELEM: a level elment, de a piszkozat torlese nem sikerult (HTTP {status}); a piszkozat "
              "megmaradt, ne kuldd el ujra.", file=sys.stderr)
        return 5
    return 0


def main():
    try:
        sys.exit(run(sys.argv[1:]))
    except Refusal as exc:
        print(f"{REFUSED}: {exc}", file=sys.stderr)
        sys.exit(3)


if __name__ == "__main__":
    main()
