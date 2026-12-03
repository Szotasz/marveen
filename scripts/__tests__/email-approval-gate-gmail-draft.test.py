#!/usr/bin/env python3
"""scripts/gmail-send-draft.py (GMAILSENDDRAFT1201): a Gmail draft is sent only
after the sender-side checks on the letter read from the draft itself, and the
bytes that were checked are the bytes that go out.

Every case runs the SHIPPED sender from a disposable copy of the project
(scripts/gmail-send-draft.py + scripts/hooks, its own store/ and .env), never
the repo's own store, with the network replaced by a fake (the dashboard's token
endpoint and the Gmail API). Also: the main agent's gate passes ONLY the literal
canonical call through (the sender checks itself), and the sub-agent gate's
twins treat the sender as a send in every spelling.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import base64
import contextlib
import importlib.util
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from email.message import EmailMessage

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
REPO = os.path.dirname(SCRIPTS)
NOW_S = "CAST(strftime('%s','now') AS INTEGER)"
failed = []


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    if not ok:
        failed.append(name)


def make_project(td, level=2, env_lines=None):
    root = os.path.realpath(os.path.join(td, "proj"))
    skip = shutil.ignore_patterns("__pycache__")
    for d in ("hooks", "lib"):
        shutil.copytree(os.path.join(SCRIPTS, d), os.path.join(root, "scripts", d), ignore=skip)
    shutil.copy(os.path.join(SCRIPTS, "gmail-send-draft.py"), os.path.join(root, "scripts", "gmail-send-draft.py"))
    store = os.path.join(root, "store")
    os.makedirs(store)
    with open(os.path.join(store, "autonomy-config.json"), "w", encoding="utf-8") as fh:
        json.dump({"version": 1, "categories": [{"key": "email_send", "level": level}]}, fh)
    with open(os.path.join(store, ".dashboard-token"), "w", encoding="utf-8") as fh:
        fh.write("dash-token-not-real\n")
    con = sqlite3.connect(os.path.join(store, "claudeclaw.db"))
    con.execute("""CREATE TABLE approvals (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, category TEXT NOT NULL,
        action_description TEXT NOT NULL, action_payload TEXT,
        status TEXT NOT NULL DEFAULT 'pending', timeout_at INTEGER, telegram_message_id INTEGER,
        requested_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
        resolved_at INTEGER, resolved_by TEXT, content_hash TEXT, consumed_at INTEGER)""")
    con.commit()
    con.close()
    lines = env_lines if env_lines is not None else ["WEB_PORT=3999"]
    with open(os.path.join(root, ".env"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    return root


def approve(root, anchor, aid="ap-1"):
    con = sqlite3.connect(os.path.join(root, "store", "claudeclaw.db"))
    con.execute("INSERT INTO approvals (id, agent_id, category, action_description, status, resolved_at,"
                f" content_hash) VALUES (?, 'marveen', 'email_send', 'x', 'approved', {NOW_S}, ?)", (aid, anchor))
    con.commit()
    con.close()


def consumed(root, aid="ap-1"):
    con = sqlite3.connect(os.path.join(root, "store", "claudeclaw.db"))
    row = con.execute("SELECT consumed_at FROM approvals WHERE id=?", (aid,)).fetchone()
    con.close()
    return bool(row and row[0] is not None)


def draft(to="owner@example.com", cc=None, bcc=None, subject="Test", body="Hello,\nthis is a test.\n", html=None,
          attach=None, sender="owner@example.com", reply=False, extra=None):
    m = EmailMessage()
    if sender:
        m["From"] = sender
    if to:
        m["To"] = to
    if cc:
        m["Cc"] = cc
    if bcc:
        m["Bcc"] = bcc
    m["Subject"] = subject
    if reply:
        m["In-Reply-To"] = "<orig@example.com>"
    for k, v in (extra or {}).items():
        m[k] = v
    m.set_content(body)
    if html:
        m.add_alternative(html, subtype="html")
    if attach:
        m.add_attachment(attach[1], maintype="application", subtype="pdf", filename=attach[0])
    return bytes(m)


class Fake:
    def __init__(self, raw, thread="18c0ffee", send_status=200, delete_status=204, profile="owner@example.com",
                 token_status=200):
        self.raw, self.thread, self.send_status, self.delete_status, self.profile = raw, thread, send_status, delete_status, profile
        self.token_status = token_status
        self.calls = []
        self.headers = []

    def __call__(self, method, url, body=None, headers=None):
        self.calls.append((method, url, body))
        self.headers.append(dict(headers or {}))
        if url == "http://localhost:3999/api/mail/gmail-send-draft/token" and method == "POST":
            if self.token_status != 200:
                return self.token_status, json.dumps({"error": "no", "code": "forbidden"}).encode()
            return 200, json.dumps({"access_token": "ya29.not-real", "expires_in": 3599}).encode()
        if "/drafts/" in url and method == "GET":
            return 200, json.dumps({"id": "r-1", "message": {"id": "m1", "threadId": self.thread,
                                                             "raw": base64.urlsafe_b64encode(self.raw).decode()}}).encode()
        if url.endswith("/profile"):
            return 200, json.dumps({"emailAddress": self.profile}).encode()
        if url.endswith("/messages/send"):
            return self.send_status, json.dumps({"id": "sent-1"}).encode()
        if method == "DELETE":
            return self.delete_status, b""
        return 404, b""

    def sends(self):
        return [json.loads(b) for (m, u, b) in self.calls if u.endswith("/messages/send")]


def load_sender(root):
    # Each case has its own disposable project: drop the modules an earlier project's sender imported
    # (sender_check and what it loads), or the new sender would check against a deleted project's store.
    for name, mod in list(sys.modules.items()):
        f = getattr(mod, "__file__", None) or ""
        if os.sep + "proj" + os.sep + "scripts" + os.sep in f:
            del sys.modules[name]
    spec = importlib.util.spec_from_file_location(f"gsd_{abs(hash(root))}", os.path.join(root, "scripts", "gmail-send-draft.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def run(root, fake, draft_id="r-1"):
    """(exit code, stdout, stderr) of one run of the copy's sender with the fake network."""
    mod = load_sender(root)
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            code = mod.run(["--draft-id", draft_id], http_fn=fake)
        except mod.Refusal as exc:
            print(f"{mod.REFUSED}: {exc}", file=sys.stderr)
            code = 3
    return code, out.getvalue(), err.getvalue(), mod


def html_text_of(root, html):
    return load_sender(root).html_shown(html)[0]


def payload_of(err):
    for line in err.splitlines():
        if line.startswith('{"envelope"'):
            return json.loads(line)
    return None


def gate_of(root):
    spec = importlib.util.spec_from_file_location(f"eag_{abs(hash(root))}", os.path.join(root, "scripts", "hooks", "email-approval-gate.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


TS_KNOWN = {"to", "cc", "text", "bcc", "render", "html_sha256", "attachments", "account", "reply_to", "body_format"}

print("level 2: refused without an approval, with the anchor and a verifiable envelope; nothing is sent")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td)
    raw = draft(bcc="archiv@example.com", html="<p>Hello</p>", attach=("ajanlat.pdf", b"%PDF-1.4 x"), reply=True)
    fake = Fake(raw)
    code, out, err, mod = run(root, fake)
    check("exit 3 with the refusal", code == 3 and "KULDES MEGTAGADVA" in err, err[:400])
    check("no messages.send and no draft delete", fake.sends() == [] and not any(m == "DELETE" for m, _, _ in fake.calls))
    p = payload_of(err)
    check("the envelope is printed as action_payload JSON", p is not None and isinstance(p.get("envelope"), dict), err[-400:])
    env = p["envelope"] if p else {}
    gate = gate_of(root)
    anchor = gate.content_anchor(env) if env else ""
    check("the printed anchor is content_anchor of the printed envelope", bool(anchor) and anchor in err)
    check("the envelope carries bcc, account, html, the attachment and the thread",
          env.get("bcc") == ["archiv@example.com"] and env.get("account") == "owner@example.com" and len(env.get("html_sha256", "")) == 64
          and [a["name"] for a in env.get("attachments", [])] == ["ajanlat.pdf"] and env.get("reply_to") == ["gmail-thread", "18c0ffee", "in-reply-to:<orig@example.com>", "references:"])
    check("the envelope has only the fields the server verifies (src/approval-envelope.ts parseEnvelope)",
          set(env) <= TS_KNOWN and all(set(a) == {"name", "sha256"} for a in env.get("attachments", [])))
    check("the text is subject + newline + the text/plain body, then what the HTML body shows",
          env.get("text") == "Test\nHello,\nthis is a test.\n\n\n--- HTML: a címzett által látott szöveg kivonata ---\nHello\n"
          "A HTML formázása elrejthet vagy hozzátehet szöveget; a kivonat nem bizonyítja, hogy a címzett pontosan ezt látja.", repr(env.get("text")))

    print("level 2: approved -> sent once, the same bytes, the thread; the draft is deleted; a second run is refused")
    approve(root, anchor)
    fake2 = Fake(raw)
    code, out, err, _ = run(root, fake2)
    check("exit 0, SENT", code == 0 and "SENT draft r-1" in out, err[:400])
    sends = fake2.sends()
    check("messages.send got the draft's raw bytes exactly, with the thread",
          len(sends) == 1 and base64.urlsafe_b64decode(sends[0]["raw"]) == raw and sends[0].get("threadId") == "18c0ffee")
    check("never drafts.send", not any("/drafts/send" in u for _, u, _ in fake2.calls))
    check("the approval is consumed", consumed(root))
    check("the draft is deleted after the send", any(m == "DELETE" and u.endswith("/drafts/r-1") for m, u, _ in fake2.calls))
    fake3 = Fake(raw)
    code, out, err, _ = run(root, fake3)
    check("the same draft again: refused (the approval is used up)", code == 3 and fake3.sends() == [] and "FEL LETT HASZNALVA" in err, err[:400])

print("the draft changed after the approval: refused, the approval stays unused")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td)
    code, out, err, _ = run(root, Fake(draft()))
    env = payload_of(err)["envelope"]
    approve(root, gate_of(root).content_anchor(env))
    for label, changed in (("another body", draft(body="Hello,\nanother text.\n")),
                           ("an added Bcc", draft(bcc="idegen@example.com")),
                           ("another recipient", draft(to="masik@example.com")),
                           ("an added attachment", draft(attach=("x.pdf", b"%PDF y")))):
        f = Fake(changed)
        code, out, err, _ = run(root, f)
        check(f"{label}: refused, nothing sent", code == 3 and f.sends() == [], err[:400])
    check("the approval is still unused", not consumed(root))

print("level 1 refuses, level 3 sends without an approval")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=1)
    f = Fake(draft())
    code, out, err, _ = run(root, f)
    check("level 1: refused, nothing sent", code == 3 and f.sends() == [] and "szint 1" in err, err[:400])
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    f = Fake(draft())
    code, out, err, _ = run(root, f)
    check("level 3: sent", code == 0 and len(f.sends()) == 1, err[:400])

print("drafts the sender will not read as one letter: refused before any check or send")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    m = EmailMessage()
    m["From"], m["To"], m["Subject"] = "owner@example.com", "a@example.com", "x"
    m.make_mixed()
    for t in ("one", "two"):
        part = EmailMessage()
        part.set_content(t)
        m.attach(part)
    cases = (("no To", draft(to=None)), ("a Resent-To header", draft(extra={"Resent-To": "x@example.com"})),
             ("two text/plain bodies", bytes(m)), ("an unparseable Cc", draft(cc="nem cim")),
             ("two From headers", b"From: other@example.com\n" + draft()))
    for label, raw in cases:
        f = Fake(raw)
        code, out, err, _ = run(root, f)
        check(f"{label}: refused, nothing sent", code == 3 and f.sends() == [], err[:400])
    f = Fake(draft(sender=None), profile="fiok@example.com")
    code, out, err, _ = run(root, f)
    check("no From: the account is the Gmail profile address", code == 0 and "from fiok@example.com" in out, out + err[:400])

print("configuration and network: only the project .env, only the listed requests")
with tempfile.TemporaryDirectory() as td:
    # Review 6154447019, required 2 (a): the sender never reads the client secret or the refresh token; it asks the
    # dashboard for a short-lived access token, with the shared dashboard token, on the loopback port of the .env.
    root = make_project(td, level=3)
    f = Fake(draft())
    code, out, err, _ = run(root, f)
    check("the first request is the dashboard token endpoint on the .env port, with the dashboard token",
          code == 0 and f.calls[0][:2] == ("POST", "http://localhost:3999/api/mail/gmail-send-draft/token")
          and f.headers[0].get("Authorization") == "Bearer dash-token-not-real", err[:400])
    check("no request to the vault and none to Google's token endpoint",
          not any("/api/vault" in u or "oauth2.googleapis.com" in u for _, u, _ in f.calls))
    check("the Gmail requests carry the access token the dashboard gave",
          all(h.get("Authorization") == "Bearer ya29.not-real" for (_, u, _), h in zip(f.calls, f.headers) if "gmail.googleapis.com" in u))
    f = Fake(draft(), token_status=403)
    code, out, err, _ = run(root, f)
    check("the dashboard refuses the token: refused, no Gmail request", code == 3 and len(f.calls) == 1 and "HTTP 403" in err, err[:400])
    os.remove(os.path.join(root, "store", ".dashboard-token"))
    f = Fake(draft())
    code, out, err, _ = run(root, f)
    check("no dashboard token file: refused, no request at all", code == 3 and f.calls == [], err[:400])
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    mod = load_sender(root)
    a = mod.allowed
    check("drafts.send is not on the list", not a("POST", "https://gmail.googleapis.com/gmail/v1/users/me/drafts/send", "r-1", "3999"))
    check("another draft's read is not on the list", not a("GET", "https://gmail.googleapis.com/gmail/v1/users/me/drafts/r-2?format=raw", "r-1", "3999"))
    check("another host is not on the list", not a("POST", "https://evil.example.com/token", "r-1", "3999"))
    check("Google's token endpoint is not on the list", not a("POST", "https://oauth2.googleapis.com/token", "r-1", "3999"))
    check("a vault read is not on the list", not a("GET", "http://localhost:3999/api/vault/mail-send-gmail-refresh", "r-1", "3999"))
    check("the dashboard token endpoint on another port is not on the list",
          not a("POST", "http://localhost:3420/api/mail/gmail-send-draft/token", "r-1", "3999"))
    check("the dashboard token endpoint on the .env port is", a("POST", "http://localhost:3999/api/mail/gmail-send-draft/token", "r-1", "3999"))
    check("the listed send is", a("POST", "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", "r-1", "3999"))
    for bad in ("../x", "r 1", "", "r-1;x", "-r1"):
        f = Fake(draft())
        code, out, err, _ = run(root, f, draft_id=bad) if bad != "-r1" else (3, "", "", None)
        check(f"--draft-id {bad!r}: refused, no request", code in (2, 3) and f.calls == [])
    f = Fake(draft(), send_status=500)
    code, out, err, _ = run(root, f)
    check("a failed Gmail send: exit 4, said", code == 4 and "nem kuldte el" in err)
    f = Fake(draft(), delete_status=500)
    code, out, err, _ = run(root, f)
    check("sent but the draft stayed: exit 5, said", code == 5 and "SENT" in out and "torlese nem sikerult" in err)

print("the main agent's gate: only the literal canonical call is passed through")
spec = importlib.util.spec_from_file_location("eag_repo_gmail_draft", os.path.join(SCRIPTS, "hooks", "email-approval-gate.py"))
g = importlib.util.module_from_spec(spec)
spec.loader.exec_module(g)
if os.path.realpath(g._ROOT) == g._ROOT:
    base = f"python3 {g._ROOT}/scripts/gmail-send-draft.py"
    for cmd, want in ((f"{base} --draft-id r-123", True), (f"{base} --draft-id=r-123", True), (f"{base} --draft-id r-123 2>&1", True),
                      (f"{base} --draft-id r-123 --to x@example.com", False), (f"{base}", True), (f"{base} --draft-id $ID", False),
                      (f"python3 -u {g._ROOT}/scripts/gmail-send-draft.py --draft-id r-1", False),
                      (f"npx tsx {g._ROOT}/scripts/gmail-send-draft.py --draft-id r-1", False),
                      (f"{base} --draft-id r-1; echo x", False), (f"{base} --draft-id -r1", False)):
        check(f"canonical_sender_send({cmd[len(g._ROOT) + 9:] if g._ROOT in cmd else cmd}) is {want}", g.canonical_sender_send(cmd, "/") is want)
    check("a cd + relative spelling names the own sender (denied without consuming)",
          g.names_own_sender("cd scripts && python3 gmail-send-draft.py --draft-id r-1", g._ROOT))
    check("relative from the project root is canonical", g.canonical_sender_send("python3 scripts/gmail-send-draft.py --draft-id r-1", g._ROOT))
else:
    print("  [SKIP] canonical checks: the checkout path runs through a symlink")

print("the sub-agent gate's twins: the draft sender is a send in every spelling")
cop_spec = importlib.util.spec_from_file_location("ocg_gmail_draft", os.path.join(SCRIPTS, "hooks", "outgoing-copy-gate.py"))
cop = importlib.util.module_from_spec(cop_spec)
cop_spec.loader.exec_module(cop)
SPELLINGS = ("python3 scripts/gmail-send-draft.py --draft-id r-1", "python3 -u scripts/gmail-send-draft.py --draft-id r-1",
             "cd scripts && python3 gmail-send-draft.py --draft-id r-1", "/usr/bin/env python3 ./scripts/gmail-send-draft.py --draft-id r-1")
for cmd in SPELLINGS:
    check(f"python twin is_send_invocation: {cmd}", cop.is_send_invocation(cmd) is True)
for cmd in SPELLINGS:
    payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": cmd}, "cwd": REPO})
    p = subprocess.run(["node", os.path.join(SCRIPTS, "email-send-gate.mjs")], input=payload, capture_output=True, text=True, timeout=60)
    check(f"sub-agent gate denies: {cmd}", '"deny"' in p.stdout, p.stdout[:200] + p.stderr[:200])


print("review 6311 J1/M1/M5: a header the anchor does not cover is refused; a header block that is not well-formed is refused")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    for label, raw in (("Reply-To", draft(extra={"Reply-To": "other@example.com"})),
                       ("Disposition-Notification-To", draft(extra={"Disposition-Notification-To": "other@example.com"})),
                       ("Return-Receipt-To", draft(extra={"Return-Receipt-To": "other@example.com"})),
                       ("Sender", draft(extra={"Sender": "other@example.com"})),
                       ("Return-Path", draft(extra={"Return-Path": "<other@example.com>"})),
                       ("Resent-From", draft(extra={"Resent-From": "other@example.com"})),
                       ("Resent-Sender", draft(extra={"Resent-Sender": "other@example.com"})),
                       ("Mail-Followup-To", draft(extra={"Mail-Followup-To": "other@example.com"})),
                       ("an X- header with an address", draft(extra={"X-Notify": "other@example.com"})),
                       ("an unknown header without an address", draft(extra={"Importance": "high"})),
                       ("two Subject headers (M1)", b"Subject: Other subject\n" + draft()),
                       ("'Bcc :' with a space (M5)", draft().replace(b"Subject: Test", b"Bcc : other@example.com\nSubject: Test", 1))):
        f = Fake(raw)
        code, out, err, _ = run(root, f)
        check(f"{label}: refused, nothing sent", code == 3 and f.sends() == [], err[:300])
    f = Fake(draft(extra={"X-Mailer": "Gmail"}))
    code, out, err, _ = run(root, f)
    check("an X- header without an address is sent", code == 0 and len(f.sends()) == 1, err[:300])

print("review 6311 M2: the account is the Gmail profile; a From that names another address is refused")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    f = Fake(draft(sender="other@example.com"))
    code, out, err, _ = run(root, f)
    check("a From that is not the profile address: refused", code == 3 and f.sends() == [], err[:300])
    f = Fake(draft(sender="Owner <OWNER@example.com>"))
    code, out, err, _ = run(root, f)
    check("the profile address with a name and in another case: sent", code == 0 and len(f.sends()) == 1, err[:300])
    f = Fake(draft(), profile="")
    code, out, err, _ = run(root, f)
    check("no readable profile: refused", code == 3 and f.sends() == [], err[:300])

print("review 6311 J2: the HTML body's visible text and link targets are in the approved text")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td)
    same = draft(html="<p>Hello,</p><p>this is a <a href='https://example.com/a'>test</a>.</p>")
    code, out, err, _ = run(root, Fake(same))
    t = (payload_of(err) or {}).get("envelope", {}).get("text", "")
    check("the same words: no 'same' claim; the extract, the link target and the fixed warning are there (Marveen 6321)",
          "megegyezik" not in t and "--- HTML: a címzett által látott szöveg kivonata ---\nHello,\nthis is a test." in t
          and "https://example.com/a" in t and t.endswith("A HTML formázása elrejthet vagy hozzátehet szöveget; a kivonat nem bizonyítja, hogy a címzett pontosan ezt látja."), t)
    other = draft(html="<p>Hello,</p><p>pay to <b>this</b> account</p><p>more words</p>")
    code, out, err, _ = run(root, Fake(other))
    t2 = (payload_of(err) or {}).get("envelope", {}).get("text", "")
    check("other words: the recipient's text is shown",
          "a címzett által látott szöveg kivonata" in t2 and "pay to this account" in t2 and "more words" in t2, t2)
    other2 = draft(html="<p>Hello,</p><p>another account</p>")
    code, out, err, _ = run(root, Fake(other2))
    t3 = (payload_of(err) or {}).get("envelope", {}).get("text", "")
    check("the same plain text under two different HTML bodies: two different approved texts", t2 != t3 and bool(t3))
    try:
        html_text_of(root, "<style>p{x:1}</style><script>x=1</script><p>a</p>")
        refused_style = False
    except Exception:
        refused_style = True
    check("a style or script element is refused (closed vocabulary)", refused_style)
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    # The lines the sender adds go through the copy check with the letter: they must be accented Hungarian
    # (an unaccented line refused every HTML letter in an earlier head).
    for label, raw in (("same words + a link", draft(subject="Teszt", body="Kedves Ügyfelünk!\nEz egy próba levél.\n",
                                                      html="<p>Kedves Ügyfelünk!</p><p>Ez egy <a href='https://example.com/a'>próba</a> levél.</p>")),
                       ("other words + an image", draft(subject="Teszt", body="Kedves Ügyfelünk!\nEz egy próba levél.\n",
                                                         html="<p>Kedves Ügyfelünk!</p><img alt='logó' src='cid:x'>"))):
        f = Fake(raw)
        code, out, err, _ = run(root, f)
        check(f"a Hungarian HTML letter passes the copy check with the added lines ({label})", code == 0 and len(f.sends()) == 1, err[:400])

print("review 6315 J2-b: what the recipient's client shows beyond the plain text is shown or refused")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    mod = load_sender(root)

    def shown(h):
        try:
            return mod.html_shown(h)
        except mod.Refusal:
            return None
    t = shown("<p>Approved text.</p><head><p>The recipient sees this, the owner does not.</p>")
    check("a stray, unclosed <head> is refused (6324: only properly nested HTML)", t is None, str(t))
    for label, h in (("CSS content:", "<style>p::after{content:\"hidden\"}</style><p>a</p>"),
                     ("CSS content: in a style attribute", "<p style='content:\"z\"'>a</p>"),
                     ("@import", "<style>@import url(https://evil.example/x.css);</style><p>a</p>"),
                     ("meta refresh", "<meta http-equiv='refresh' content='0;url=https://evil.example'><p>a</p>"),
                     ("an unclosed <title>", "<p>a</p><title>b")):
        check(f"{label}: refused", shown(h) is None)
    t = shown("<p>a</p><img src='https://track.example/p.gif'>")
    check("an image without alt is shown with its source", t is not None and "https://track.example/p.gif" in t[0], str(t))
    check("area, form and input (outside the closed element list): refused",
          shown("<map><area href='https://evil.example/area'></map><form action='x'><input value='y'></form>") is None)

print("review 6318 J2-c: a closed vocabulary; text only where it is visible")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    mod = load_sender(root)

    def shown(h):
        try:
            return mod.html_shown(h)
        except mod.Refusal:
            return None
    for label, h in (("display:none around text", "<p><span style=\"display:none\">Nem</span> fogadjuk el.</p>"),
                     ("a class with a style block", "<style>.h{display:none}</style><p><span class='h'>Nem</span> x</p>"),
                     ("the hidden attribute", "<p><span hidden>Nem</span> x</p>"),
                     ("font-size:0 around text", "<p><span style='font-size:0'>Nem</span> x</p>"),
                     ("white text on the white page", "<p><span style='color:#fff'>Nem</span> x</p>"),
                     ("near-white text on a white background", "<div style='background-color:#ffffff'><span style='color:rgb(250,250,250)'>Nem</span></div>"),
                     ("a CSS escape in a style block", "<style>p::after{c\\6fntent:\" x\"}</style><p>a</p>"),
                     ("a CSS escape in a style attribute", "<p style='c\\6fntent:x'>a</p>"),
                     ("url() in a style attribute", "<div style=\"background:url('https://img.example/bg.png')\">a</div>"),
                     ("iframe srcdoc", "<iframe srcdoc=\"<p>Keretben</p>\"></iframe><p>a</p>"),
                     ("a property outside the list (visibility)", "<p style='visibility:hidden'>a</p>"),
                     ("an unknown colour form", "<p style='color:hsl(0,0%,100%)'>a</p>"),
                     ("a bidi control character", "<p>a\u202eb</p>"),
                     ("an Outlook conditional comment", "<!--[if mso]><p>x</p><![endif]--><p>a</p>")):
        check(f"{label}: refused", shown(h) is None)
    t = shown("<table><tr><td style='font-size:0px;line-height:0' width='3'>&nbsp;</td><td>visible</td></tr></table>")
    check("a spacer cell without text (as in a mail signature) is allowed", t is not None and t[0] == "visible", str(t))
    t = shown("<div dir='ltr'><p style='color:rgb(22,40,58);font-size:13px;line-height:20px'>Kedves Ügyfelünk!</p>"
              "<a href='https://example.com' style='color:rgb(10,109,181);text-decoration:none'>link</a></div>")
    check("ordinary formatted text is allowed and shown", t is not None and t[0] == "Kedves Ügyfelünk!\nlink" and t[1] == ["https://example.com"], str(t))
    f = Fake(draft(html="<p>Hello,</p><p>more words</p>"))
    code, out, err, _ = run(root, f)
    check("a letter whose HTML shows more is sent with that text approved", code == 0, err[:300])
    for label, h in (("V1 a table re-parented out of a hidden span", "<p><span style=\"display:none\"><table></span>Nem</table></span> x.</p>"),
                     ("V2 a hidden <b> across two paragraphs", "<p><b style=\"display:none\"></p><p>Nem</b> x.</p>"),
                     ("V4 a negative margin", "<p><span style=\"display:inline-block;margin-left:-9999px\">Nem</span> x.</p>"),
                     ("text inside a table outside a cell", "<table>Nem<tr><td>a</td></tr></table>"),
                     ("an unclosed element", "<p><span>a</p>")):
        check(f"6324 J2-d, {label}: refused", shown(h) is None)
    for label, h in (("W1 !important on a colour", "<p><span style=\"color:#fff !important;color:#000\">Nem</span> x</p>"),
                     ("W2 !important on a background", "<p><span style=\"background-color:#000 !important;background-color:#fff\">Nem</span> x</p>"),
                     ("W3 a second, invalid background", "<p><span style=\"background:#000;background:5 #fff\">Nem</span> x</p>"),
                     ("W4 a link in its default colour on that colour", "<table><tr><td bgcolor=\"#0000ee\"><a href=\"https://e.example\">Nem</a></td></tr></table>")):
        check(f"6328 J2-e, {label}: refused", shown(h) is None)
    for label, h in (("F1 a table that loses the inherited colour", "<div style=\"background-color:#000000;color:#ffffff\"><table><tr><td>Nem</td></tr></table></div>"),
                     ("F2 bgcolor on a div (ignored by the browser)", "<div bgcolor=\"#000000\" style=\"color:#ffffff\">Nem</div>"),
                     ("F2 bgcolor on a span", "<p><span bgcolor=\"#000000\" style=\"color:#ffffff\">Nem</span></p>"),
                     ("F3 a background with three lengths", "<table><tr><td bgcolor=\"#000000\" style=\"color:#ffffff\"><span style=\"color:#000000;background:#ffffff 5px 5px 5px\">Nem</span></td></tr></table>"),
                     ("F3 a background with three repeats", "<table><tr><td bgcolor=\"#000000\" style=\"color:#ffffff\"><span style=\"color:#000000;background:repeat repeat repeat #ffffff\">Nem</span></td></tr></table>"),
                     ("F3 a background with three zeros", "<table><tr><td bgcolor=\"#000000\" style=\"color:#ffffff\"><span style=\"color:#000000;background:#ffffff 0 0 0\">Nem</span></td></tr></table>")):
        check(f"6333 J2-f, {label}: refused", shown(h) is None)
    t = shown("<table><tr><td bgcolor=\"#000000\" style=\"color:#ffffff\">ok</td></tr></table>")
    check("a dark cell with its own light text colour: allowed", t is not None and t[0] == "ok", str(t))
    t = shown("<table><tr><td bgcolor=\"#0000ee\"><a href=\"https://e.example\" style=\"color:#ffffff\">link</a></td></tr></table>")
    check("a link with its own readable colour on a dark cell: allowed", t is not None and t[0] == "link", str(t))
    # Marveen 6327: real templates (a partner offer) use role="presentation" and a colour-only background shorthand.
    t = shown("<table role='presentation' style='background:0% 0% repeat rgb(11,107,95)'><tr><td style='color:#ffffff'>Ajánlat</td></tr></table>")
    check("a template table: role=presentation and a colour background shorthand, white text on it: allowed", t is not None and t[0] == "Ajánlat", str(t))
    for label, h in (("role other than presentation", "<div role='button'>a</div>"),
                     ("a gradient background", "<div style='background:linear-gradient(#fff,#000)'>a</div>"),
                     ("white text on a white background shorthand", "<div style='background:0% 0% repeat rgb(255,255,255)'><span style='color:#fff'>Nem</span></div>")):
        check(f"{label}: refused", shown(h) is None)

print("review 6311 M3: a reply binds its reply headers; a letter that is not a reply goes out without a thread")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    f = Fake(draft())
    code, out, err, _ = run(root, f)
    check("not a reply: sent without a threadId", code == 0 and "threadId" not in f.sends()[0], err[:300])
    f = Fake(draft(reply=True))
    code, out, err, _ = run(root, f)
    check("a reply: sent with its threadId", code == 0 and f.sends()[0].get("threadId") == "18c0ffee", err[:300])
with tempfile.TemporaryDirectory() as td:
    root = make_project(td)
    code, out, err, _ = run(root, Fake(draft(reply=True)))
    rt = (payload_of(err) or {}).get("envelope", {}).get("reply_to")
    check("the reply headers are in the anchor", rt == ["gmail-thread", "18c0ffee", "in-reply-to:<orig@example.com>", "references:"], str(rt))
    code, out, err, _ = run(root, Fake(draft(reply=True, extra={"References": "<x@example.com>"})))
    rt2 = (payload_of(err) or {}).get("envelope", {}).get("reply_to")
    check("another References: another anchor", rt2 != rt and rt2 is not None)

print("review 6311 M4: no HTTP answer at the send is an unknown outcome (exit 6); before it, nothing was sent (exit 4)")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    mod = load_sender(root)

    class Down(Fake):
        def __init__(self, raw, at):
            super().__init__(raw)
            self.at = at

        def __call__(self, method, url, body=None, headers=None):
            if self.at in url:
                raise mod.NetError("TimeoutError")
            return super().__call__(method, url, body, headers)
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = mod.run(["--draft-id", "r-1"], http_fn=Down(draft(), "/messages/send"))
    check("a timeout at messages.send: exit 6, said", code == 6 and "ISMERETLEN" in err.getvalue())
    p = subprocess.run([sys.executable, os.path.join(root, "scripts", "gmail-send-draft.py"), "--draft-id", "r-1"],
                       capture_output=True, text=True, timeout=60)
    check("a dashboard that does not answer (before anything is sent): exit 4", p.returncode == 4 and "semmi nem ment ki" in p.stderr, p.stderr[-300:])


print("review 6154447019: a nameless part that is not the body, a broken MIME structure, the title attribute")
with tempfile.TemporaryDirectory() as td:
    root = make_project(td, level=3)
    m = EmailMessage()
    m["From"], m["To"], m["Subject"] = "owner@example.com", "a@example.com", "x"
    m.set_content("Hello,\nthis is a test.\n")
    m.add_related(b"\x89PNG not-real", maintype="image", subtype="png", cid="<img1@example.com>")
    f = Fake(bytes(m))
    code, out, err, _ = run(root, f)
    check("a nameless image/png part: refused, nothing sent", code == 3 and f.sends() == [] and "nev nelkuli" in err, err[:400])
    m = EmailMessage()
    m["From"], m["To"], m["Subject"] = "owner@example.com", "a@example.com", "x"
    m.set_content("Hello,\nthis is a test.\n")
    m.add_attachment(b"\x89PNG not-real", maintype="image", subtype="png", filename="logo.png")
    f = Fake(bytes(m))
    code, out, err, _ = run(root, f)
    check("the same image as a named attachment: sent", code == 0 and len(f.sends()) == 1, err[:400])
    m = EmailMessage()
    m["From"], m["To"], m["Subject"] = "owner@example.com", "a@example.com", "x"
    m.set_content("Hello,\nthis is a test.\n")
    m.add_attachment(b"not-real", maintype="application", subtype="octet-stream", disposition="inline")
    f = Fake(bytes(m))
    code, out, err, _ = run(root, f)
    check("a nameless inline application/octet-stream part: refused, nothing sent", code == 3 and f.sends() == [], err[:400])
    broken = (b"From: owner@example.com\nTo: a@example.com\nSubject: x\nMIME-Version: 1.0\n"
              b'Content-Type: multipart/mixed; boundary="b1"\n\nno boundary line at all\n')
    f = Fake(broken)
    code, out, err, _ = run(root, f)
    check("a multipart without its boundary (a MIME defect): refused, nothing sent", code == 3 and f.sends() == [], err[:400])
    shown = html_text_of(root, '<p title="hidden note">Hello</p>')
    check("the title attribute joins the HTML extract", "hidden note" in shown and "Hello" in shown, repr(shown))

print(f"\n{'ALL PASS' if not failed else f'{len(failed)} FAILED: ' + '; '.join(failed)}")
sys.exit(1 if failed else 0)
