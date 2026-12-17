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

Credential (review 6154447019, required 2 (a)): the OAuth client JSON and the refresh token (gmail.compose, which can
send) are the vault entries `mail-send-gmail-client` and `mail-send-gmail-refresh`. The `mail-send-` prefix keeps them
off every generic vault path (the value route, resolve, bindings, the .mjs resolvers), like a web login password: no
holder of the shared token can read them. The dashboard does the token exchange in its own process
(POST /api/mail/gmail-send-draft/token) and hands this sender only a short-lived access token.
Configuration, ONLY from the project .env (never os.environ):
  WEB_PORT                            the dashboard port (default 3420)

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
    """The closed list of requests this sender makes. No vault read and no direct token endpoint any more: the access
    token comes from the dashboard (review 6154447019, required 2 (a))."""
    return ((method == "POST" and url == f"http://localhost:{port}{DASH_TOKEN_PATH}")
            or (method == "GET" and url == f"{GMAIL}/drafts/{draft_id}?format=raw")
            or (method == "GET" and url == f"{GMAIL}/profile")
            or (method == "POST" and url == f"{GMAIL}/messages/send")
            or (method == "DELETE" and url == f"{GMAIL}/drafts/{draft_id}"))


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


DASH_TOKEN_PATH = "/api/mail/gmail-send-draft/token"


def access_token(ctx):
    """A short-lived access token from the dashboard, which exchanges the refresh token in its own process; the client
    secret and the refresh token never reach this process (review 6154447019, required 2 (a))."""
    try:
        with open(os.path.join(ROOT, "store", ".dashboard-token"), encoding="utf-8") as fh:
            dash = fh.read().strip()
    except OSError as exc:
        raise Refusal(f"a dashboard-token nem olvashato ({exc.__class__.__name__}); a token nem kerheto")
    status, data = call(ctx, "POST", f"http://localhost:{ctx['port']}{DASH_TOKEN_PATH}", b"{}",
                        {"Authorization": "Bearer " + dash, "Content-Type": "application/json"})
    try:
        body = json.loads(data)
    except ValueError:
        body = {}
    tok = body.get("access_token") if status == 200 and isinstance(body, dict) else None
    if not tok:
        code = body.get("code") if isinstance(body, dict) else None
        raise Refusal(f"a dashboard nem adott hozzaferesi tokent (HTTP {status}{', ' + str(code) if code else ''})")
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


def _refuse_defects(msg):
    """Review 6154447019 (recommended): any defect the parser records in the MIME structure or in a header fails
    closed, so a parse disagreement between this reader and a mail client never goes out."""
    for part in msg.walk():
        if part.defects:
            raise Refusal(f"a piszkozat MIME-szerkezete hibas ({part.defects[0].__class__.__name__}); fail-closed")
        for _k, v in part.items():
            if getattr(v, "defects", None):
                raise Refusal(f"a piszkozat egy fejlece hibas ({v.defects[0].__class__.__name__}); fail-closed")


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
    """The text an HTML body shows and every target it can open or load, from a CLOSED vocabulary
    (review 6311 J2, 6315 J2-b, 6318 J2-c: a block list missed forms three times).

    Only the elements, attributes and style properties listed below are accepted; anything else makes the HTML
    undecidable and the caller refuses the letter. No style element, so no selector, ::after or generated
    content; no frame, form, object, svg or script. A style value may not hold a backslash, a comment or url().
    Text is accepted only where it is visible: inside an element that hides (display:none, a font size or line
    height near zero, a box of a few pixels, a text colour too close to its background) any non-blank text makes
    the HTML undecidable. Such elements without text stay allowed (a mail signature's spacer cells use them).
    Script, style, title and template contents are never shown and never accepted outside head (title only)."""
    _ELEMENTS = frozenset({"html", "head", "body", "meta", "title", "div", "p", "span", "a", "b", "strong", "i", "em",
                           "u", "s", "strike", "br", "hr", "img", "table", "tbody", "thead", "tfoot", "tr", "td", "th",
                           "font", "blockquote", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "center",
                           "small", "sub", "sup", "pre", "code", "wbr", "caption", "col", "colgroup"})
    _VOID = frozenset({"meta", "br", "hr", "img", "wbr", "col"})
    _ATTRS = frozenset({"style", "class", "id", "dir", "lang", "href", "target", "rel", "title", "src", "alt", "width",
                        "height", "border", "cellpadding", "cellspacing", "align", "valign", "bgcolor", "color",
                        "size", "face", "colspan", "rowspan", "charset", "content", "http-equiv", "name", "start",
                        "type", "role"})
    _PROPS = frozenset({"background", "background-color", "border", "border-top", "border-right", "border-bottom", "border-left",
                        "border-color", "border-style", "border-width", "border-collapse", "border-radius",
                        "border-spacing", "color", "display", "font-size", "font-weight", "font-style", "font-family",
                        "height", "line-height", "margin", "margin-top", "margin-right", "margin-bottom",
                        "margin-left", "max-width", "min-width", "width", "outline", "padding", "padding-top",
                        "padding-right", "padding-bottom", "padding-left", "text-decoration", "text-align",
                        "white-space", "vertical-align", "table-layout"})
    _DISPLAY = frozenset({"block", "inline", "inline-block", "table", "table-row", "table-cell", "list-item", "none"})
    _BREAK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "table", "blockquote", "hr", "ul", "ol"}
    _TABLE_PARTS = frozenset({"table", "tbody", "thead", "tfoot", "tr", "colgroup"})
    _P_CLOSERS = frozenset({"p", "div", "table", "ul", "ol", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "hr",
                            "pre", "center", "li"})

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.links, self.bad = [], [], []
        # one frame per open element: (tag, hides, colour, background)
        # the colour is a tuple of CANDIDATES: every colour the text may be drawn in must be readable (6333 J2-f)
        self.stack = [("#root", False, ((0, 0, 0),), (255, 255, 255))]
        self.skip = []

    def _fail(self, why):
        if why not in self.bad:
            self.bad.append(why)

    def _link(self, v):
        if v and v not in self.links:
            self.links.append(v)

    def _frame(self, tag, a):
        _, hides, colors, bg = self.stack[-1]
        if a.get("bgcolor"):
            # 6333 J2-f (F2): bgcolor paints only on these elements; on a div or span it is ignored by the browser
            if tag not in ("body", "table", "tr", "td", "th"):
                self._fail(f"bgcolor on <{tag}>")
            bg = _color(a["bgcolor"]) or self._fail(f"bgcolor {a['bgcolor']!r}") or bg
        own = None
        if tag == "font" and a.get("color"):
            own = _color(a["color"]) or self._fail(f"color {a['color']!r}")
        if tag == "font" and a.get("size", "").strip() in ("0", "-7", "-6", "-5", "-4", "-3"):
            hides = True
        for k in ("width", "height"):
            if k in a and _tiny(a[k] + ("" if a[k].strip().endswith("%") else "px")):
                hides = True
        decls = _declarations(a.get("style", ""), self._fail)
        link_colors = []
        if tag == "a" and not any(n == "color" for n, _ in decls):
            # 6328 J2-e (W4): a link without its own colour is drawn in the browser's link colours (unvisited
            # #0000ee, visited #551a8b), not in the inherited colour; both must be readable on the background.
            link_colors = [(0, 0, 238), (85, 26, 139)]
        for name, value in decls:
            if name not in self._PROPS:
                self._fail(f"style {name}")
            elif name == "display":
                if value not in self._DISPLAY:
                    self._fail(f"display {value}")
                hides = hides or value == "none"
            elif name in ("font-size", "line-height", "height", "width", "max-width"):
                if _tiny(value):
                    hides = True
            elif name == "color":
                own = _color(value) or self._fail(f"color {value!r}") or own
            elif name == "background-color":
                bg = _color(value) or self._fail(f"background-color {value!r}") or bg
            elif name == "background":
                bg = _background_color(value) or self._fail(f"background {value!r}") or bg
        if own is not None:
            colors = (own,)
        elif link_colors:
            colors = tuple(link_colors)
        elif tag == "table":
            # 6333 J2-f (F1): without a doctype a table does not inherit the text colour (quirks mode), with one it
            # does; the text must be readable in both
            colors = tuple(dict.fromkeys(colors + ((0, 0, 0),)))
        if any(_contrast(c, bg) < 2.0 for c in colors):
            hides = True
        return (tag, hides, colors, bg)

    def handle_starttag(self, tag, attrs):
        a = {k: (v or "") for k, v in attrs}
        if tag in ("script", "style", "template", "iframe", "object", "embed", "form", "svg", "math", "frame",
                   "frameset", "noscript", "link", "base", "input", "button", "select", "textarea", "video",
                   "audio", "canvas", "map", "area"):
            self._fail(f"<{tag}>")
        elif tag not in self._ELEMENTS:
            self._fail(f"<{tag}>")
        for k in a:
            if k not in self._ATTRS:
                self._fail(f"{k}= on <{tag}>")
        if a.get("role", "presentation").strip().lower() not in ("presentation", "none"):
            self._fail(f"role={a['role']!r}")
        for v in a.values():
            if _BIDI.search(v):
                self._fail("bidi control")
        if tag == "meta":
            if a.get("http-equiv", "").strip().lower() not in ("", "content-type"):
                self._fail("meta http-equiv")
            return
        if tag == "title":
            self.skip.append(tag)
        elif a.get("title", "").strip():
            # Review 6154447019 (recommended): the title attribute shows on hover, so its text joins the extract.
            self.parts.append(f"[cím (title): {a['title'].strip()}]")
        if tag in self._BREAK:
            self.parts.append("\n")
        if tag == "a":
            self._link(a.get("href", ""))
        if tag == "img":
            self.parts.append(f"[kép: {a.get('alt', '')} | {a.get('src', '')}]")
        # A block inside <p>, or <a> inside <a>, is closed early by a browser (6324 J2-d): refused.
        open_tags = {f[0] for f in self.stack}
        if (tag in self._P_CLOSERS and "p" in open_tags) or (tag == "a" and "a" in open_tags):
            self._fail(f"<{tag}> inside <{'p' if tag != 'a' else 'a'}>")
        if tag not in self._VOID:
            self.stack.append(self._frame(tag, a))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in self._VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if tag == "title" and self.skip:
            self.skip.pop()
        if tag in self._BREAK:
            self.parts.append("\n")
        if tag in self._VOID or tag == "meta":
            return
        # Review 6324 J2-d (V1, V2): only properly nested HTML. A browser re-parents misnested markup, so an end tag
        # must close the element opened last; otherwise the extract and the rendering may disagree.
        if len(self.stack) > 1 and self.stack[-1][0] == tag:
            self.stack.pop()
        else:
            self._fail(f"misnested </{tag}>")

    def handle_data(self, data):
        if _BIDI.search(data):
            self._fail("bidi control")
        if self.skip:
            return
        if data.strip() and self.stack[-1][1]:
            self._fail("text inside a hidden or invisible element")
        if data.strip() and self.stack[-1][0] in self._TABLE_PARTS:
            self._fail("text inside a table outside a cell")
        self.parts.append(data)

    def handle_comment(self, data):
        if "[if" in data.lower() or "<![" in data or "<" in data:
            self._fail("conditional or markup comment")

    def unknown_decl(self, data):
        self._fail("declaration")

    def handle_pi(self, data):
        self._fail("processing instruction")


_BIDI = re.compile("[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]")
_NAMED = {"black": (0, 0, 0), "white": (255, 255, 255), "red": (255, 0, 0), "green": (0, 128, 0),
          "blue": (0, 0, 255), "gray": (128, 128, 128), "grey": (128, 128, 128), "navy": (0, 0, 128),
          "maroon": (128, 0, 0), "purple": (128, 0, 128), "teal": (0, 128, 128), "olive": (128, 128, 0),
          "silver": (192, 192, 192), "yellow": (255, 255, 0), "orange": (255, 165, 0)}


def _color(v):
    v = v.strip().lower()
    if v in _NAMED:
        return _NAMED[v]
    m = re.fullmatch(r"#([0-9a-f]{3}|[0-9a-f]{6})", v)
    if m:
        h = m.group(1)
        h = "".join(c * 2 for c in h) if len(h) == 3 else h
        return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
    m = re.fullmatch(r"rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)", v)
    if m and all(int(x) <= 255 for x in m.groups()):
        return tuple(int(x) for x in m.groups())
    return None


def _background_color(v):
    """The colour of a `background` shorthand that holds only a colour, non-negative positions and repeat keywords
    (a mail template writes `0% 0% repeat rgb(11,107,95)`); anything else (an image, a gradient) is undecidable."""
    # 6333 J2-f (F3): a CLOSED form, so the browser never drops the declaration as invalid: at most one colour, at
    # most two positions, at most two repeat keywords (repeat-x / repeat-y alone), at most one attachment.
    tokens = re.findall(r"rgb\([^)]*\)|[^\s]+", v)
    color, positions, repeats, attach = None, 0, [], 0
    for t in tokens:
        c = _color(t)
        if c is not None:
            if color is not None:
                return None
            color = c
        elif t in ("repeat", "no-repeat", "repeat-x", "repeat-y", "space", "round"):
            repeats.append(t)
        elif t in ("scroll", "fixed", "local"):
            attach += 1
        elif t in ("left", "right", "top", "bottom", "center") or re.fullmatch(r"\d+(\.\d+)?(%|px)|0", t):
            positions += 1
        else:
            return None
    if positions > 2 or len(repeats) > 2 or attach > 1 or (len(repeats) == 2 and set(repeats) & {"repeat-x", "repeat-y"}):
        return None
    return color


def _contrast(c1, c2):
    def lum(c):
        def ch(x):
            x = x / 255
            return x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4
        r, g, b = (ch(x) for x in c)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    a, b = sorted((lum(c1), lum(c2)), reverse=True)
    return (a + 0.05) / (b + 0.05)


def _tiny(v):
    """A size small enough to hide text (font size, line height, a box): px < 6, pt < 5, em/rem < 0.5, % < 50, 0."""
    v = v.strip().lower()
    if v in ("auto", "normal", "none", "inherit", "initial", "medium", "small", "large", "x-small", "x-large",
             "xx-large", "smaller", "larger"):
        return False
    if v in ("xx-small",):
        return False
    m = re.fullmatch(r"(-?\d*\.?\d+)\s*(px|pt|em|rem|%|)", v)
    if not m:
        return True  # undecidable size: treated as hiding, so text inside it is refused
    n, unit = float(m.group(1)), m.group(2)
    limit = {"px": 6, "pt": 5, "em": 0.5, "rem": 0.5, "%": 50, "": 0.5}[unit]
    return n < limit


def _declarations(style, fail):
    if not style.strip():
        return []
    if "\\" in style or "/*" in style or re.search(r"(?i)url\s*\(|expression|@", style):
        fail("style value with an escape, a comment, url() or @")
        return []
    out, seen = [], set()
    for decl in style.split(";"):
        if not decl.strip():
            continue
        if ":" not in decl:
            fail("style without a colon")
            continue
        name, value = decl.split(":", 1)
        value = value.strip().lower()
        if "!" in value:
            fail("!important")  # 6328 J2-e (W1, W2): the declaration that wins is not the last one
        # 6328 J2-e (W1-W3): one declaration per property, background and background-color counted as one, so no
        # browser rule (priority, a dropped invalid value) can pick another value than the one read here
        key = "background" if name.strip().lower() in ("background", "background-color") else name.strip().lower()
        if key in seen:
            fail(f"{key} declared twice")
        seen.add(key)
        if re.search(r"(^|[\s(,])-\s*\.?\d", value):
            fail(f"negative length in {name.strip().lower()}")  # 6324 J2-d (V4): margin-left:-9999px moves text away
        out.append((name.strip().lower(), value))
    return out


def html_shown(html_text):
    p = _VisibleText()
    p.feed(html_text)
    p.close()
    if p.skip:
        p._fail("an unclosed <title>")
    if len(p.stack) > 1:
        p._fail(f"unclosed <{p.stack[-1][0]}>")
    if p.bad:
        raise Refusal("a HTML torzs nem dontheto el (" + "; ".join(p.bad[:4]) + "): csak zart elem-, attributum- es "
                      "stilus-lista mehet, lathato szoveg rejtett elemben nem allhat; fail-closed")
    lines = [" ".join(line.split()) for line in "".join(p.parts).split("\n")]
    return "\n".join(line for line in lines if line), p.links


# Marveen 6321 (review 6318/6319, way (b)): the approved text never claims the HTML says the same as the plain body;
# it always carries the extract, and this fixed line says what the extract does not prove.
HTML_EXTRACT_HEAD = "--- HTML: a címzett által látott szöveg kivonata ---"
HTML_WARNING = ("A HTML formázása elrejthet vagy hozzátehet szöveget; a kivonat nem bizonyítja, hogy a címzett "
                "pontosan ezt látja.")


def letter_of(raw, thread_id, profile_address):
    """The letter as sender_check checks it and the owner approves it, read from the draft's own bytes."""
    msg = BytesParser(policy=policy.default).parsebytes(raw)
    _refuse_defects(msg)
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
        name = part.get_filename()
        is_attachment = part.get_content_disposition() == "attachment" or bool(name)
        payload = part.get_payload(decode=True) or b""
        if not is_attachment and ctype == "text/plain":
            plain.append(part.get_content())
        elif not is_attachment and ctype == "text/html":
            html.append(part.get_content())
        elif not name:
            # Review 6154447019, required 1: a part that is neither the plain nor the HTML body must be a NAMED
            # attachment; a nameless one (a mail client may render it in place of, or next to, the body) is refused.
            raise Refusal(f"a piszkozatban {ctype} tipusu, nev nelkuli resz van, ami nem a szoveges vagy a HTML torzs: "
                          "csak nevesitett mellekletkent kuldheto; fail-closed")
        else:
            others.append({"name": name, "sha256": hashlib.sha256(payload).hexdigest()})
    if len(plain) != 1:
        raise Refusal(f"a piszkozatban {len(plain)} szoveges (text/plain) torzs van, nem pontosan egy: a jovahagyas "
                      "nem tudna egyertelmuen egy szoveget mutatni; fail-closed")
    if len(html) > 1:
        raise Refusal(f"a piszkozatban {len(html)} HTML torzs van, nem legfeljebb egy; fail-closed")
    text = f"{subject}\n{plain[0]}"
    if html:
        # Review 6311 J2, Marveen 6321: the HTML body's extract (text, images with their source), its link targets
        # and a fixed warning join the approved text, always; no "same as the plain body" line.
        shown, links = html_shown(html[0])
        text += f"\n\n{HTML_EXTRACT_HEAD}\n{shown}"
        if links:
            text += "\n--- HTML-linkek ---\n" + "\n".join(links)
        text += "\n" + HTML_WARNING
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
