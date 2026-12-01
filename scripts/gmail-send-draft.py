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
  2. the letter is read from THOSE bytes: To, Cc, Bcc, the account (the Gmail
     profile; the From must be it), the subject, the one text/plain body, the
     HTML body's sha256 plus the text and link targets it shows, the name and
     sha256 of every other part (attachments, inline images), and for a reply
     the thread and its reply headers; any top-level header outside a closed
     list is refused;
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
anything was sent, or messages.send answered with an error; 5 sent, but a
follow-up step failed (said on stderr); 6 messages.send got no HTTP answer, so
the outcome is unknown (the approval is used; check the Sent folder first).

Review 6311 (Revizor) fixed here: a closed list of top-level headers (J1, M1,
M5), the HTML body's visible text and link targets in the approved text (J2),
the account is the Gmail profile (M2), a reply binds its reply headers and
only a reply carries a thread (M3), no HTTP answer is handled (M4).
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
from html.parser import HTMLParser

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


class NetError(Exception):
    """The request got no HTTP answer (timeout, a dropped connection, DNS): whether it took effect is unknown."""


def http(method, url, body=None, headers=None):
    """One HTTPS/loopback request: (status, bytes). No proxy, no redirect. Tests replace this.
    No HTTP answer at all raises NetError (review 6311, M4)."""
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with _OPENER.open(req, timeout=60) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read() or b""
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise NetError(e.__class__.__name__)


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


# Review 6311, J1: the anchor covers the recipients, the subject, the bodies, the From and the thread, so a header
# outside that set must not change where the letter or its answers go. A CLOSED list of top-level headers: anything
# else is refused, whatever it holds (Reply-To, Sender, Return-Path, Disposition-Notification-To, Return-Receipt-To,
# Resent-*, Mail-Followup-To, Errors-To, ...). An X- header is allowed only without an address in it: mail software
# does not route on X- headers, but an address in one is still refused. A header that may appear once appears once
# (M1: two Subject headers). The header block itself must be well-formed (M5: "Bcc :" with a space is a line the
# Python parser ends the headers at, while another reader may take it as a recipient).
_LIST_HEADERS = frozenset({"to", "cc", "bcc"})
_SINGLE_HEADERS = frozenset({"from", "subject", "date", "message-id", "in-reply-to", "references", "mime-version",
                             "content-type", "content-transfer-encoding", "content-language"})
_HEADER_LINE = re.compile(rb"[!-9;-~]+:")


def check_headers(raw, msg):
    head = re.split(rb"\r?\n\r?\n", raw, maxsplit=1)[0]
    for line in re.split(rb"\r?\n", head):
        if line and not line[:1] in (b" ", b"\t") and not _HEADER_LINE.match(line):
            raise Refusal(f"a piszkozat fejlec-resze szabalytalan sort tartalmaz ({line[:40]!r}); fail-closed")
    seen = {}
    for name, value in msg.items():
        key = name.lower()
        seen[key] = seen.get(key, 0) + 1
        if key in _LIST_HEADERS or key in _SINGLE_HEADERS:
            continue
        if key.startswith("x-") and "@" not in str(value):
            continue
        raise Refusal(f"a piszkozatban {name} fejlec all, amit a jovahagyas nem fed; ilyen levelet ez a kuldo nem "
                      "kuld el (fail-closed)")
    twice = sorted(k for k, n in seen.items() if n > 1 and k in _SINGLE_HEADERS)
    if twice:
        raise Refusal(f"a piszkozatban tobbszor all a(z) {', '.join(twice)} fejlec; fail-closed")


class _VisibleText(HTMLParser):
    """The text an HTML body shows, plus every target it can open or load (review 6311 J2, 6315 J2-b).

    Not shown, so not extracted: the content of script, style, title and template. Everything else is kept, text
    hidden by CSS too, so the owner sees it. A stray <head> no longer hides what follows it (6315, 1). Every image
    is listed with its source, with or without alt (6315, 3); every link, area, form, frame or other target is in the
    link list, and a form field's value is in the text (6315, 4). What cannot be extracted is refused by the
    caller: CSS that writes text (content:), loads more (@import, url( in a style attribute is allowed only as an
    image), or runs (expression, -moz-binding, behavior), and a meta refresh (6315, 2)."""
    _SKIP = {"script", "style", "title", "template"}
    _BREAK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "table", "blockquote", "hr", "ul", "ol"}
    _TARGET_ATTRS = ("href", "xlink:href", "action", "formaction", "src", "srcset", "background", "poster", "data",
                     "cite", "longdesc", "ping")

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.links, self.skip, self.css, self.refused = [], [], [], [], []

    def _link(self, v):
        if v and v not in self.links:
            self.links.append(v)

    def handle_starttag(self, tag, attrs):
        a = {k: (v or "") for k, v in attrs}
        if tag in self._SKIP:
            self.skip.append(tag)
        if tag in self._BREAK:
            self.parts.append("\n")
        if a.get("style"):
            self.css.append(a["style"])
        if tag == "meta" and a.get("http-equiv", "").strip().lower() == "refresh":
            self.refused.append("meta refresh")
        if tag == "img":
            self.parts.append(f"[kép: {a.get('alt', '')} | {a.get('src', '')}]")
        for k in self._TARGET_ATTRS:
            if k in a and not (tag == "img" and k == "src"):
                self._link(a[k])
        if tag in ("input", "button", "textarea", "select", "option") and (a.get("value") or a.get("placeholder")):
            self.parts.append(f"[mező: {a.get('value') or a.get('placeholder')}]")

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag in self._SKIP and self.skip and self.skip[-1] == tag:
            self.skip.pop()

    def handle_endtag(self, tag):
        if tag in self._SKIP and tag in self.skip:
            while self.skip:
                if self.skip.pop() == tag:
                    break
        if tag in self._BREAK:
            self.parts.append("\n")

    def handle_data(self, data):
        if self.skip and self.skip[-1] == "style":
            self.css.append(data)
        elif not self.skip:
            self.parts.append(data)


_CSS_REFUSED = re.compile(r"(?i)(?<![-\w])content\s*:|@import|expression\s*\(|-moz-binding|(?<![-\w])behavior\s*:")
_CSS_URL = re.compile(r"(?i)url\(\s*['\"]?([^'\")]+)")


def html_shown(html_text):
    p = _VisibleText()
    p.feed(html_text)
    p.close()
    if p.skip:
        raise Refusal(f"a HTML torzsben lezaratlan <{p.skip[-1]}> elem van; a lathato szoveg nem dontheto el, fail-closed")
    if p.refused or any(_CSS_REFUSED.search(c) for c in p.css):
        raise Refusal("a HTML torzs CSS-sel szoveget ir ki, mast tolt be vagy futtat (content:, @import, expression, "
                      "-moz-binding, behavior), vagy meta refresh-t tartalmaz: a cimzett altal latott szoveg nem "
                      "vonhato ki, fail-closed")
    for c in p.css:  # a CSS image (background: url(...)) is a load the owner sees in the link list
        for u in _CSS_URL.findall(c):
            if u.strip() not in p.links:
                p.links.append(u.strip())
    lines = [" ".join(line.split()) for line in "".join(p.parts).split("\n")]
    return "\n".join(line for line in lines if line), p.links


def _same_words(a, b):
    return a.split() == b.split()


def letter_of(raw, thread_id, profile_address):
    """The letter as sender_check checks it and the owner approves it, read from the draft's own bytes."""
    msg = BytesParser(policy=policy.default).parsebytes(raw)
    check_headers(raw, msg)
    to, cc, bcc = _addresses(msg, "To"), _addresses(msg, "Cc"), _addresses(msg, "Bcc")
    if not to:
        raise Refusal("a piszkozatnak nincs cimzettje (To); fail-closed")
    # Review 6311, M2: the account is the mailbox the token sends from (its Gmail profile), never only the From
    # header; a From that names another address is refused (a send-as alias is not supported).
    if not profile_address:
        raise Refusal("a kuldo postafiok cime (Gmail-profil) nem olvashato; fail-closed")
    froms = msg.get_all("From") or []
    if froms:
        from_addr = parseaddr(str(froms[0]))[1]
        if len(froms) != 1 or len(getaddresses([str(froms[0])])) != 1 or from_addr.lower() != profile_address.lower():
            raise Refusal(f"a piszkozat From mezoje ({str(froms[0])!r}) nem a kuldo postafiok ({profile_address}); "
                          "fail-closed")
    account = profile_address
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
            html.append(part.get_content())
        else:
            others.append({"name": part.get_filename() or f"({ctype})", "sha256": hashlib.sha256(payload).hexdigest()})
    if len(plain) != 1:
        raise Refusal(f"a piszkozatban {len(plain)} szoveges (text/plain) torzs van, nem pontosan egy: a jovahagyas "
                      "nem tudna egyertelmuen egy szoveget mutatni; fail-closed")
    if len(html) > 1:
        raise Refusal(f"a piszkozatban {len(html)} HTML torzs van, nem legfeljebb egy; fail-closed")
    text = f"{subject}\n{plain[0]}"
    if html:
        # Review 6311, J2: the owner approves what the recipient's client shows, so the HTML body's visible text
        # and its link targets join the approved text. The same words as the plain body: one line says so.
        shown, links = html_shown(html[0])
        text += "\n\n--- HTML: " + ("a látható szöveg megegyezik a fenti szöveggel ---" if _same_words(shown, plain[0])
                                    else "a címzett ezt a szöveget látja ---\n" + shown)
        if links:
            text += "\n--- HTML-linkek ---\n" + "\n".join(links)
    joined = lambda h: ", ".join(str(v) for v in msg.get_all(h) or []) or None  # noqa: E731
    letter = {"to": to, "cc": cc, "text": text, "account": account,
              "raw_to": joined("To"), "raw_cc": joined("Cc"), "raw_bcc": joined("Bcc"),
              "explicit_to": to if len(to) == 1 else [], "explicit_cc": cc}
    if bcc:
        letter["bcc"] = bcc
    if html:
        letter["html_sha256"] = hashlib.sha256(html[0].encode("utf-8")).hexdigest()
    if others:
        letter["attachments"] = sorted(others, key=lambda a: (a["name"], a["sha256"]))
    # Review 6311, M3: a reply binds its thread AND its reply headers; a letter that is not a reply is sent without
    # a threadId (run() reads letter["thread_id"]), so an unbound thread never goes out.
    in_reply_to, references = str(msg.get("In-Reply-To") or ""), str(msg.get("References") or "")
    if thread_id and (in_reply_to or references):
        letter["reply_to"] = ["gmail-thread", thread_id, "in-reply-to:" + in_reply_to, "references:" + references]
        letter["thread_id"] = thread_id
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
    status, data = call(ctx, "GET", f"{GMAIL}/profile", headers=auth)
    try:
        profile_address = json.loads(data).get("emailAddress", "") if status == 200 else ""
    except ValueError:
        profile_address = ""
    letter = letter_of(raw, thread_id, profile_address)
    checked(letter, "pre")
    checked(letter, "full")
    body = {"raw": base64.urlsafe_b64encode(raw).decode("ascii")}
    if letter.get("thread_id"):
        body["threadId"] = letter["thread_id"]
    try:
        status, data = call(ctx, "POST", f"{GMAIL}/messages/send", json.dumps(body).encode(),
                            {**auth, "Content-Type": "application/json"})
    except NetError as exc:
        print(f"HIBA: a kuldes kimenetele ISMERETLEN ({exc}): a Gmail nem valaszolt. A jovahagyas fel lett "
              "hasznalva. Nezd meg az Elkuldott mappat, mielott barmit ujra kuldenel.", file=sys.stderr)
        return 6
    if status != 200:
        print(f"HIBA: a Gmail nem kuldte el a levelet (HTTP {status}). A jovahagyas fel lett hasznalva; "
              "uj jovahagyas kell.", file=sys.stderr)
        return 4
    try:
        sent_id = json.loads(data).get("id", "")
    except ValueError:
        sent_id = ""
    print(f"SENT draft {a.draft_id} as message {sent_id} from {letter['account']} to {', '.join(letter['to'])}")
    try:
        status, _ = call(ctx, "DELETE", f"{GMAIL}/drafts/{a.draft_id}", headers=auth)
    except NetError:
        status = 0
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
    except NetError as exc:
        # Before messages.send (run() handles that one itself): nothing was sent.
        print(f"HIBA: a halozati keres nem kapott valaszt ({exc}); semmi nem ment ki.", file=sys.stderr)
        sys.exit(4)


if __name__ == "__main__":
    main()
