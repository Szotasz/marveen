#!/usr/bin/env python3
"""PreToolUse gate on the MAIN agent's outbound email: Hungarian copy QA.

Why this exists (Szabi, 2026-08-10 12:57): a licence-delivery email went out to a
client with every accent stripped ("Szia Balint, itt van a Marveen licenckulcsod
es a telepito"). It was the second accent incident that day -- the first was a
client-facing spreadsheet the same morning. Szabi asked for a gate that inspects
outgoing copy BEFORE the send and rejects it if something is wrong.

Note the seam this fills. `scripts/email-send-gate.mjs` already gates outbound
email, but it gates SUB-AGENTS (it is wired by writeAgentSettingsFromProfile()
guarded by `name !== MAIN_AGENT_ID`) and it is a hard deny, not a content check.
Nothing at all ran on the main agent's own sends -- and the main agent is the one
that actually writes to customers.

What it checks, all three from standing owner rules in CLAUDE.md:
  1. Hungarian text that is missing its accents (the incident above). Known limit (KAPUES1018): a text with fewer
     than 3 distinct HU markers can pass with an accentless 'es'; see the KNOWN LIMIT comment above
     AMBIGUOUS_TRIGGER.
  2. Em dash (U+2014) -- forbidden in every deliverable.
  3. Owner-specific NAME rules (misspelled surnames etc.) -- loaded from an
     untracked local rules file (GATEPERSIST816), never hardcoded here.

FAIL-CLOSED ON AN UNREADABLE BODY. If the call looks like a send but the body
cannot be recovered (e.g. `send.py ... < $SP/body.txt`, where $SP is a shell
variable this hook cannot resolve), the gate BLOCKS. A send whose content cannot
be inspected defeats the point of the gate, so "I could not read it" must not
mean "let it through". The block message says how to make it inspectable.

Contract: PreToolUse. Reads the hook payload on stdin, exit 0 = allow,
exit 2 = block (stderr goes back to the model).
"""
import html
import json
import os
import re
import sys
import unicodedata

# --- what counts as an email send -------------------------------------------
# KAPUHATOKOR822 (2026-08-22, NEGY hamis pozitiv egy delutanon, HAROM
# muvelet-tipuson: inter-agent uzenet, sqlite-iras, fajl-OLVASAS): a korabbi
# szures a TELJES parancs-stringben kereste a kuldes-mintakat, igy egy
# inter-agent curl JSON-torzse ('"to":' a boritekban + 'send.py' a szoveg
# TARTALMABAN), egy hirlevel-szoveget iro sqlite-parancs vagy a send-script
# puszta elolvasasa is kuldesnek latszott. A kapu levelnek olvasta azt, ami
# uzenet A RENDSZERROL -- es pont arrol a temarol nemitotta volna el a
# flottat, amirol a legfontosabb beszelni (Iris tetje: egy valodi incidenst
# nem lehetne jelenteni rola).
#
# A szures ezert PARANCS-POZICIORA megy, nem tartalomra: elobb kivagjuk a
# heredoc-torzseket es az idezett stringeket (a tartalom igy nem tud parancs-
# nak latszani), majd pipeline/szekvencia-szegmensenkent a MEGHIVOTT programot
# nezzuk. Kuldes az, ahol a kuldo program fut:
#   - sendmail / msmtp / swaks a program-pozicioban (ezek csak kuldeni tudnak);
#   - send.py TENYLEGES futtatasa (python vagy kozvetlen ut) --to cimzettel a
#     SAJAT szegmenseben (a --help/olvasas igy nem trigger);
#   - graph-mail futtatasa `send` alparanccsal;
#   - curl/wget, amelynek IDEZETLEN URL-tokenje az api.resend.com-ra mutat
#     (a -d payloadban idezett elofordulas nem szamit -- az tartalom).
# MASODIK KOR (Marveen adverzarialis merese, msg 14282): az elso valtozat a
# quoted stringeket VAKON vagta ki, ezert ket hamis negativot nyitott -- az
# IDEZOJELES URL a curl sajat argumentum-helyen (a curl SZOKASOS irasmodja!)
# es a burkolo hejj `-c` string-argumentuma atment. A gyoker: az idezojel a
# TARTALOM ellen jo hatar, de nem mondja meg, hogy a token URL- vagy
# PROGRAM-POZICIOBAN all-e. Ezert a kivagas helyett QUOTE-TUDATOS tokenizalas
# fut (shlex): az idezett token EGY tokenkent, poziciojaval egyutt erkezik --
# a curl idezojeles URL-argumentuma igy vizsgalhato, mikozben egy -d payload
# belsejeben emlitett domain tovabbra is csak tartalom (az URL-minta a token
# ELEJERE horgonyzott). A wrapper hejj (`sh -c "..."`) string-argumentuma
# rekurzivan elemzodik.
# A heredoc-kivagas SORREND-FUGGETLEN (Marveen 3. kore, msg 14286): a
# hatarolo utani SOR-MARADEK (pl. atiranyitas: <<EOF > fajl) a parancs
# resze es MEGMARAD -- csak a torzs esik ki. Enelkul (a) forditott
# sorrendnel a torzs parancsnak latszott (FP), (b) a bevezeto sor
# eldobasa a heredoc-taplalt VALODI kuldot vesztette volna el (FN).
# HEREDOCTAG1221: the line that ends a heredoc, as the shell reads it (zsh 5.9 and bash 3.2 measured): after << the
# tag alone on its line, after <<- the tag after leading tabs only; a space before it or a blank after it is no end.
# A looser end let a body continue as live commands the gate read as text. Twin of heredocEndRx in
# email-send-gate.mjs and self-pace-gate.mjs; hooks/heredoc-end-cases.json binds them.
def _heredoc_end_rx(tag: str, tabs: bool):
    return re.compile(("^\t*" if tabs else "^") + re.escape(tag) + "$", re.M)


# The heredoc openers: group 1 the intro (the operator to the end of its line), group 2 the dash of <<-, the tag in
# group 3 (group 4 in _UV_HEREDOC_OPEN, whose quotes must pair).
# The tag is the shell's whole word (Samu 49373): it ends only at a blank, a newline or a metacharacter.
_HEREDOC_OPEN = re.compile(r"(<<(-?)\s*'?(\w[^ \t\n;&|()<>'\"\\]*)'?[^\n]*)\n")
_HEREDOC_TABS_OPEN = re.compile(r"(<<(-?)\s*['\"]?(\w[^ \t\n;&|()<>'\"\\]*)['\"]?[^\n]*)\n")   # Revizor 5939 P2 b
_UV_HEREDOC_OPEN = re.compile(r"(<<(-?)\s*(['\"]?)(\w[^ \t\n;&|()<>'\"\\]*)\3[^\n]*)\n")


class _Heredoc:
    """One heredoc as _heredoc_matches finds it, read like a match: group(0) the operator to the end of its closing
    tag, group(1) the intro, group(tag_as) the tag; start(), end(), end(1), string."""
    __slots__ = ("string", "_start", "_end", "_groups")

    def __init__(self, string, start, end, intro, tag, tag_as):
        self.string, self._start, self._end = string, start, end
        self._groups = {0: string[start:end], 1: intro, tag_as: tag}

    def group(self, i=0):
        return self._groups[i]

    def start(self, i=0):
        return self._start

    def end(self, i=0):
        return self._end if i == 0 else self._start + len(self._groups[1])


def _heredoc_matches(cmd: str, opener=_HEREDOC_OPEN, tag_group: int = 3, tag_as: int = 2):
    """The heredocs of a command, the body ending where the shell ends it (_heredoc_end_rx). An opener whose body never
    ends is skipped, and the search goes on from the next character (as a regex scan would). Twin: heredocMatches."""
    out, at = [], cmd.find("<<")
    while at != -1:
        if cmd.startswith("<<<", at):   # a here-string opens no heredoc
            at = cmd.find("<<", at + 3)
            continue
        # Samu 49497: every << is read as a whole opener, or nothing is taken out from here on: an opener this reading
        # does not know, a quote not closed after the tag, a tag word that goes on past what the opener read
        m = opener.match(cmd, at)
        if not m:
            return out
        lead = re.match(r"<<-?\s*(['\"]?)", m.group(1))
        tag_end = at + lead.end() + len(m.group(tag_group))
        if lead.group(1):
            if cmd[tag_end:tag_end + 1] != lead.group(1):
                return out
            tag_end += 1
        if tag_end < len(cmd) and cmd[tag_end] not in " \t\n;&|()<>":
            return out
        e = _heredoc_end_rx(m.group(tag_group), m.group(2) == "-").search(cmd, m.end())
        if not e:
            at = cmd.find("<<", at + 2)
            continue
        out.append(_Heredoc(cmd, at, e.end(), m.group(1), m.group(tag_group), tag_as))
        at = cmd.find("<<", e.end())
    return out


def _heredoc_intros(cmd: str, opener=_HEREDOC_OPEN) -> str:
    """The command with each heredoc's body and closing line taken out, its intro kept. Twin: heredocIntros."""
    out, last = [], 0
    for m in _heredoc_matches(cmd, opener):
        out.append(cmd[last:m.start()] + m.group(1))
        last = m.end()
    return "".join(out) + cmd[last:]


_ENV_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z_0-9]*=")
# KWSPLIT924: shell reserved words that put the NEXT word in command position.
# The segmenter splits on operators only, so `if true; then sendmail x; fi`
# gave the segment [then, sendmail, x] whose "program" was `then`: the send was
# not recognised and the copy audit was silently skipped (same for do / else /
# elif / { / !, and the condition after if / while / until). They are stripped
# ONLY at the head of a segment, i.e. in command position, never as separators:
# `echo then sendmail x` stays a single echo. `in` is deliberately NOT here: the
# words after it are data, and `for m in sendmail msmtp; do which $m; done` must
# stay false. `for` / `case` are not here either: the word after them is a name
# or a subject, not a command. Mirrored in email-send-gate.mjs (CMD_POSITION_KEYWORDS);
# the shared send-invocation-cases.json binds the two.
_CMD_POSITION_KEYWORDS = frozenset(("if", "then", "else", "elif", "do", "while", "until", "{", "!"))
_SENDER_PROG = re.compile(r"^(sendmail|msmtp|swaks)$", re.I)
# MAILGATEAPIB1027 (Samu 50983): mail / mailx / s-nail send when given an address, a subject, a cc/bcc/from/attach
# option or any operand (a recipient); with none of these (`mail`, `mail -f mbox`, `mail -u user`) they read mail.
_MAIL_PROG = re.compile(r"^(mail|mailx|s-nail)$", re.I)
_MAIL_SEND_OPT = re.compile(r"^-[A-Za-z]*[sbcrtaAq]")
_CURL_SMTP = re.compile(r"^(?:smtps?://|--mail-(?:rcpt|from)(?:=|$))", re.I)


# KNOWNLIMITS1127 (card 2104b499, Revizor 5865, 5892, 5927): mail clients that passed in plain form. mutt / neomutt with a recipient word or a
# composing option sends or opens the composer (reading a mailbox, -f, and the info options do not); himalaya with
# a `send` word (message send, template send); the Google Workspace CLIs gws / gog with a `send` or `+send` word; and
# osascript whose script text names the Mail application (`application`, `app`, JavaScript `Application(...)`) with
# `send`, its -e text or, with no -e, the line's text (a heredoc or file script). Twin: muaHeadSends.
_MUA_PROG = re.compile(r"^(mutt|neomutt)$", re.I)
# Revizor 5939 P1, 5972 P1 and M-a, Marveen 5934 / 5941 / 5982: no send ONLY for exactly `mutt -f <mailbox>`, the mailbox
# one literal word (no quote, variable, backtick, brace or glob), and only when the whole command text has no pipe, no
# `<` of any kind (redirect, here-string, heredoc, process substitution), no xargs / exec / env / command word, no
# parenthesis and no brace. Every other mutt call is a send: bare `mutt`, -v, -V, -h, -Q, -F, -finbox, -f "$F" too.
_MUA_INPUT = re.compile(r"""[|<(){}'"`#]|\b(?:xargs|exec|env|command)\b""", re.I)   # a quote too: the words come dequoted; # (Revizor 5994 J2)
_MUA_PLAIN = re.compile(r"[^\s$`(){}\[\]*?;&|<>\\'\"]+")
# Marveen 6012 (Revizor 5994 M1, M2): every mutt / neomutt word in a reading must be a whole `mutt -f <mailbox>` command
# at a command start; see _mua_first_word_ok. Twin: MUA_WORD, MUA_FIRST_TAIL.
_MUA_WORD = re.compile(r"(?:neo)?mutt", re.I)
_MUA_FIRST_TAIL = re.compile(r"mutt[ \t]+-f[ \t]+(?!-)[^\s$`(){}\[\]*?;&|<>\\'\"#]+[ \t]*(?:$|;|\n|&&|\|\|)")


def _mua_first_word_ok(texts) -> bool:
    for s in texts:
        for m in _MUA_WORD.finditer(s):
            before = s[:m.start()].rstrip(" \t")
            if not (before == "" or before.endswith((";", "\n", "&&", "||"))):
                return False
            if not _MUA_FIRST_TAIL.match(s, m.start()):
                return False
    return True
_OSA_WORDS = re.compile(r"\bMail\b[\s\S]*\bsend\b|\bsend\b[\s\S]*\bMail\b", re.I)
# the same as a mark on a reading whose quotes may be gone (KNOWNLIMITS1127, F26): osascript ... application Mail ... send
_OSA_BARE = re.compile(r"\bosascript\b(?=[\s\S]*\bMail\b)(?=[\s\S]*\bsend\b)", re.I)


def _mua_head_sends(prog: str, rest) -> bool:
    p = prog.lower()
    if _MUA_PROG.match(p):
        # the words must be exactly `-f <literal mailbox>`; anything else, or a command text that could feed it, is a send
        if len(rest) != 2 or rest[0] != "-f" or not _MUA_PLAIN.fullmatch(rest[1]) or rest[1].startswith("-"):
            return True
        if not _mua_first_word_ok(_LINE_CTX[1]):   # Marveen 6012: mutt must be the command's first word
            return True
        return any(_MUA_INPUT.search(s) for s in _LINE_CTX[1])
    if p == "himalaya":
        return "send" in rest
    if p in ("gws", "gog"):
        return any(w in ("send", "+send") for w in rest)
    if p == "osascript":
        # Marveen 5931 / 5934, the audit direction: with any -l language, -e text, stdin or heredoc script, `Mail` and
        # `send` anywhere in the script text (the line's own text, heredoc bodies included) make it a send
        return any(_OSA_WORDS.search(s) for s in [" ".join(rest)] + list(_LINE_CTX[1]))
    return False


def _mail_prog_sends(rest) -> bool:
    skip = False
    for t in rest:
        if skip:
            skip = False
            continue
        if "@" in t:
            return True
        if t in ("-f", "-u"):
            skip = True
            continue
        if t.startswith("-"):
            if _MAIL_SEND_OPT.match(t):
                return True
            continue
        return True
    return False
_SENDPY = re.compile(r"^send\.py$", re.I)
# SUBAGENTMAILGATE1016: a version-suffixed interpreter (python3.12, python3.13t) is the same python.
_PYTHON = re.compile(r"^python(3(\.\d+t?)?)?$", re.I)
# REPOMAILSEND930: the Bash-side recognition only looked at the names above, so an
# install's own mail script run as `python3 scripts/gmail.py send --to ...` passed
# BOTH gates (measured 2026-09-30 on an install, before such a command existed).
# A script whose name says mail/smtp is a sender when its FIRST positional
# argument is the `send` subcommand. The strict anchor is on purpose: `gmail.py
# search ...` reads and `gmail-draft.py new ...` makes a draft, and those must not
# be blocked -- the draft path exists so the right to send stays with the owner.
# Twin: REPO_MAILPY in scripts/email-send-gate.mjs (same cases in send-invocation-cases.json).
_REPO_MAILPY = re.compile(r"^[a-z0-9_-]*(mail|smtp)[a-z0-9_-]*\.(py|mjs|js|ts)$", re.I)
# A ket kapu (ez + scripts/email-send-gate.mjs) SZANDEKOSAN azonos
# felismeres-szemantikat visel, es ezt kozos eset-lista orzi
# (send-invocation-cases.json + konformancia-teszt): a divergencia
# teszt-hibakent jelenjen meg, ne incidenskent (Marveen, msg 14289).
# F2CCB0BB R5 (maintainer decision): 'nodejs' is node-ish. The ordinary Bash
# analysis must recognize a nodejs-basename interpreter -- the bare `nodejs` on PATH,
# /usr/bin/nodejs, /usr/local/bin/nodejs, any absolute path -- so a script send run that
# way gets the script-send deny instead of passing ungated (measured R4 gap). This is the
# ORDINARY analysis only; the exception matcher's exact interpreter allowlist
# (_NODE_INTERPRETERS, maintainer decision) is unchanged on purpose.
_NODEISH = re.compile(r"^(node|nodejs|tsx|ts-node|deno|bun|npx)$", re.I)
_GRAPHMAIL = re.compile(r"^graph-mail(\.ts|\.js)?$", re.I)
_WRAPPER_SHELL = re.compile(r"^(sh|bash|zsh|dash)$", re.I)
_CURLISH = re.compile(r"^(curl|wget|http)$", re.I)
# Interpreter kod-string argumentum (python -c / node -e): az interpreternek
# atadott kod MUVELET, nem tartalom -- a kod-szintu kuldes-hivasokra szurunk.
#
# KIMONDOTT HATAR (Marveen, msg 14298): tetszoleges interpreter-kod statikus
# elemzese eldonthetetlen -- ez a kapu a VELETLEN kuldest fogja meg, nem egy
# elszant kikerulot. A lenti exec-heurisztika a NAIV alakokat fedi (a kod
# process-inditast ES kuldo-programnevet egyutt tartalmaz); ennel tobbet nem
# allit, es nem is allithat.
_CODE_SEND = re.compile(
    r"\bsmtplib\b|SMTP\s*\(|\bsendMail\s*\(|\bsendEmail\b|\bmail\.send\b", re.I
)
# Issue #1853 (stylnet): the support-mail sender LOADED AS A MODULE, not run by its
# file name -- `import send`, `from send import main`, runpy, __import__/import_module,
# or a spec built from send.py. The file-name rule below never saw these, so the call
# went past the approval gate. Case-sensitive on purpose (Python names are), and
# `send` must be the whole module name: `import sendgrid_x` or a "send" word in a
# string stays out. Mirrored in email-send-gate.mjs (CODE_SEND_MODULE).
_CODE_SEND_MODULE = re.compile(
    r"\bimport\s+(?:[\w.]+\s*,\s*)*send\b(?![\w.])"
    r"|\bfrom\s+send\s+import\b"
    r"|\brunpy\b[^\n]*\bsend\b"
    r"|\b(?:__import__|import_module)\s*\(\s*['\"]send['\"]"
    r"|\bspec_from_file_location\b[^\n]*\bsend\.py\b"
    # The same class on the Graph sender (src/graph-mail.ts, export sendMail): renamed on
    # import, or reached by a string key -- the call itself then never reads `sendMail(`.
    r"|\bsendMail\s+as\b|\[\s*['\"]sendMail['\"]\s*\]"
)
_CODE_EXECISH = re.compile(
    r"\bsubprocess\b|os\.system|\bpopen\b|child_process|\bexec[A-Za-z]*\s*\(|\bspawn[A-Za-z]*\s*\(",
    re.I,
)
_CODE_SENDER_LIT = re.compile(r"sendmail|msmtp|swaks|send\.py", re.I)


# MAILGATESCRIPT1027: a Microsoft Graph send endpoint (sendMail, or send/reply/replyAll/forward of a message)
# MAILGATESCRIPT1027 R2: no ASCII word character, '-' or non-ASCII letter may follow the action word (the same rule in
# both twins), so send-preview, or reply followed by an accented letter, is no action; any punctuation ends it.
# MAILGATESCRIPT1027 R1: a send needs the endpoint shape AND Graph evidence in the same text (an application
# route of the same shape is no send); `\/` is normalised to `/` first (JSON-escaped URLs).
_GRAPH_SEND = re.compile(
    r"/(?:me|users/[^\n]{1,120}?)/(?:sendMail(?![A-Za-z0-9_-]|[^\x00-\x7f])|messages/[^\n]{1,160}?/(?:send|reply|replyAll|forward)(?![A-Za-z0-9_-]|[^\x00-\x7f]))",
    re.I,
)
# MAILURLFILE1118: the Graph host of every cloud, the national clouds too (source: the cloud endpoint table of the Azure
# CLI, azure/cli/core/cloud.py, microsoft_graph_resource_id); mirrored as GRAPH_HOSTS in email-send-gate.mjs
_GRAPH_HOSTS = r"graph\.microsoft\.(?:com|us|de)|microsoftgraph\.chinacloudapi\.cn|graph\.svc\.sovcloud\.fr"
_GRAPH_EVIDENCE = re.compile(_GRAPH_HOSTS + r"|microsoft-graph-client|msgraph|\.api\s*\(", re.I)


def _graph_sends(text: str) -> bool:
    t = text.replace("\\/", "/")
    return bool(_GRAPH_SEND.search(t) and _GRAPH_EVIDENCE.search(t))


# MAILGATEHTTPAPI1027: an HTTP mail API reached from a script (Marveen 50920: a Gmail REST send from
# urllib went past the approval gate, because only SMTP, nodemailer and Graph were known). Each provider
# needs its own evidence AND a send shape in the same text, so a Gmail read (messages list, profile) or a
# text that only names the provider is no send. The evidence is a literal API host or a client call or
# package name, never the bare provider word: after the `\/` normalisation a gate's own regex source and
# comments carry the shapes, and a gate file must not count as a sender. Mirrored in email-send-gate.mjs
# (MAIL_API_RULES); scripts/hooks/mail-api-send-cases.json binds the two twins.
_ACTION_END = r"(?![A-Za-z0-9_-]|[^\x00-\x7f])"
_MAIL_API_RULES = (
    # Gmail: the REST host (also when the URL is assembled from a base) or the Python or Node gmail client;
    # the send shapes are the messages or drafts send call.
    (re.compile(r"gmail\.googleapis\.com|[/]gmail[/]v1[/]|\bbuild\s*\(\s*['\"]gmail['\"]|\bgoogle\.gmail\s*\(|['\"]@googleapis/gmail['\"]", re.I),
     re.compile(r"/(?:messages|drafts)/send" + _ACTION_END + r"|\.(?:messages|drafts)\s*(?:\(\s*\))?\s*\.send\s*\(", re.I)),
    # Resend: the emails endpoint on the API host (and its batch), or the SDK's emails.send( on a client
    # of any name (Samu 50950 A1: `const client = new Resend(k)`), the package being the evidence.
    (re.compile(r"api\.resend\.com|['\"]resend['\"]|\bimport\s+resend\b", re.I),
     re.compile(r"api\.resend\.com/emails(?:/batch)?" + _ACTION_END + r"|\.emails\.send\s*\(", re.I)),
    # SendGrid: v3 mail send on the API host, or the mail client.
    (re.compile(r"api\.sendgrid\.com|['\"]@sendgrid/mail['\"]|\bSendGridAPIClient\s*\(", re.I),
     re.compile(r"api\.sendgrid\.com/v3/mail/send" + _ACTION_END + r"|['\"]@sendgrid/mail['\"]|\bSendGridAPIClient\s*\(", re.I)),
    # Mailgun: the API host with a v3 domain messages path (an assembled URL too), or the client's
    # messages.create( next to the package name. A bare "/messages" is no evidence: the dashboard's own
    # /api/messages is one.
    (re.compile(r"mailgun\.net|['\"]mailgun(?:\.js)?['\"]", re.I),
     re.compile(r"/v3/[^\n]{1,200}?/messages(?:\.mime)?" + _ACTION_END + r"|\.messages\.create\s*\(", re.I)),
    # Postmark: the email endpoints on the API host (single, batch, with a template), or the SDKs (MAILGATEAPIB1027,
    # Samu 50950 B1): the node client's sendEmail family, python postmarker's emails.send family.
    (re.compile(r"api\.postmarkapp\.com|['\"]postmark['\"]|\bpostmarker\b", re.I),
     re.compile(r"api\.postmarkapp\.com/email(?:/batch|/withTemplate)?" + _ACTION_END
                + r"|\.sendEmail(?:Batch|WithTemplate|BatchWithTemplates)?\s*\(|\.emails\.send(?:_batch|_with_template)?\s*\(", re.I)),
    # MAILCURLSEND1118: Amazon SES: the v2 outbound email endpoints or the v1 query action on a regional email host, or the
    # SDKs (the node client's send commands, boto3's send_email family on an ses / sesv2 client).
    (re.compile(r"email(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com|['\"]@aws-sdk/client-sesv2?['\"]|\bclient\s*\(\s*['\"]sesv2?['\"]", re.I),
     re.compile(r"[/]v2[/]email[/]outbound-(?:bulk-)?emails" + _ACTION_END + r"|\bAction=Send(?:Raw|Templated|BulkTemplated)?Email\b"
                r"|\bSend(?:Raw|Templated|BulkTemplated|Bulk)?EmailCommand\b|\.send_(?:raw_|templated_|bulk_templated_|bulk_)?email\s*\(")),
    # MAILCURLSEND1118: Mailjet: the send endpoint (v3 or v3.1) on the API host, or the clients' send call.
    (re.compile(r"api\.mailjet\.com|['\"]node-mailjet['\"]|\bmailjet_rest\b", re.I),
     re.compile(r"api\.mailjet\.com[/]v3(?:\.1)?[/]send" + _ACTION_END + r"|\.post\s*\(\s*['\"]send['\"]|\.send\.create\s*\(", re.I)),
    # MAILCURLSEND1118: Brevo (ex Sendinblue): the transactional email endpoint, or the clients' sendTransacEmail call.
    (re.compile(r"api\.(?:brevo|sendinblue)\.com|['\"]@getbrevo/brevo['\"]|['\"]sib-api-v3-sdk['\"]|\bsib_api_v3_sdk\b|\bbrevo_python\b", re.I),
     re.compile(r"api\.(?:brevo|sendinblue)\.com[/]v3[/]smtp[/]email" + _ACTION_END + r"|\.(?:sendTransacEmail|send_transac_email)\s*\(", re.I)),
)

def _mail_api_sends(text: str) -> bool:
    t = text.replace("\\/", "/")
    return any(ev.search(t) and send.search(t) for ev, send in _MAIL_API_RULES)


def _web_mail_sends(text: str) -> bool:
    """A Microsoft Graph send or an HTTP mail API send in a code string or a script file."""
    return _graph_sends(text) or _mail_api_sends(text)


# MAILGATEHEREDOCFP1027: a send marker that only sits in DATA is no send. A heredoc or a -c string that writes an
# inter-agent message or a probe file carries the sender's words in a string literal ("the gate knows smtplib",
# "client.emails.send(...)"), and the rules, read on the raw text, refused it every day. The interpreter's code is
# read with its prose blanked: a string literal whose text holds whitespace (a sentence, a JSON body, a docstring)
# and every comment become spaces, the length and the line breaks kept. A literal without whitespace stays as it is,
# because that is how a real send carries its evidence: a URL, a package name, a 'sendmail' argv item, 'send'. The
# interpolations of an f-string or a template literal are code and stay. An unterminated literal is left raw, so a
# cut text is judged as before. Not a parser: a JS regex literal holding a quote can shift the scan (stated limit).
# Mirrored in email-send-gate.mjs (maskProseLiterals); scripts/hooks/prose-literal-cases.json binds the two.
_PY_STR_PREFIX = re.compile(r"(?i)(?:rb|br|fr|rf|r|b|u|f)$")


def _mask_prose_literals(text: str, lang) -> str:
    if lang not in ("py", "js"):
        return text
    out = []
    i, n = 0, len(text)

    def blank(s):
        return "".join(c if c == "\n" else " " for c in s)

    while i < n:
        c = text[i]
        if lang == "py" and c == "#":
            j = text.find("\n", i)
            j = n if j == -1 else j
            out.append(blank(text[i:j]))
            i = j
            continue
        if lang == "js" and text.startswith("//", i):
            j = text.find("\n", i)
            j = n if j == -1 else j
            out.append(blank(text[i:j]))
            i = j
            continue
        if lang == "js" and text.startswith("/*", i):
            j = text.find("*/", i + 2)
            if j == -1:
                out.append(text[i:])
                break
            out.append(blank(text[i:j + 2]))
            i = j + 2
            continue
        if c in "'\"" or (lang == "js" and c == "`"):
            prefix = ""
            if lang == "py":
                k = i
                while k > 0 and text[k - 1].isalpha() and i - k < 2:
                    k -= 1
                if k < i and _PY_STR_PREFIX.match(text[k:i]) and (k == 0 or not (text[k - 1].isalnum() or text[k - 1] == "_")):
                    prefix = text[k:i].lower()
            triple = lang == "py" and text.startswith(c * 3, i)
            quote = c * 3 if triple else c
            interp = (lang == "js" and c == "`") or "f" in prefix
            multiline = triple or (lang == "js" and c == "`")
            j = i + len(quote)
            parts = []  # (is_code, text) between the quotes
            buf = []
            closed = False
            while j < n:
                ch = text[j]
                if ch == "\\" and j + 1 < n:
                    buf.append(text[j:j + 2])
                    j += 2
                    continue
                if text.startswith(quote, j):
                    closed = True
                    break
                if ch == "\n" and not multiline:
                    break
                if interp and ((lang == "js" and text.startswith("${", j)) or (lang == "py" and ch == "{" and not text.startswith("{{", j))):
                    start = j + (2 if lang == "js" else 1)
                    depth, k = 1, start
                    while k < n and depth:
                        if text[k] == "{":
                            depth += 1
                        elif text[k] == "}":
                            depth -= 1
                        k += 1
                    if depth:
                        break
                    parts.append((False, "".join(buf)))
                    buf = []
                    parts.append((True, text[j:k]))
                    j = k
                    continue
                if interp and lang == "py" and text.startswith("{{", j):
                    buf.append("{{")
                    j += 2
                    continue
                buf.append(ch)
                j += 1
            if not closed:
                # Raw up to where the scan stopped: its text is not read again as code (a `//` in it is no comment).
                out.append(text[i:j])
                i = j
                continue
            parts.append((False, "".join(buf)))
            # ASCII whitespace only, the same set in both twins (str.isspace and JS \s differ outside ASCII).
            prose = any(any(ch in " \t\n\r\f\v" for ch in s) for code, s in parts if not code)
            out.append(quote)
            for code, s in parts:
                out.append(s if code or not prose else blank(s))
            out.append(quote)
            i = j + len(quote)
            continue
        out.append(c)
        i += 1
    return "".join(out)


def _code_string_sends(code: str, lang=None) -> bool:
    masked = _mask_prose_literals(code, lang)
    if _CODE_SEND.search(masked) or _CODE_SEND_MODULE.search(masked) or _web_mail_sends(masked):
        return True
    return bool(_CODE_EXECISH.search(masked) and _CODE_SENDER_LIT.search(code))
# Token-ELEJERE horgonyzott cel-minta: egy URL-argumentum vagy csupasz
# domain/utvonal illik ra; egy JSON-payload ('{...api.resend.com...}') nem.
_RESEND_TARGET = re.compile(r"^(https?://)?([^/@\s]*\.)?api\.resend\.com(/|$|\s|$)", re.I)

# RESENDGATE826: a resend-celu curl/wget csak akkor KULDES, ha a METODUS az.
# A korabbi minta metodus-vak volt, es egy read-only GET /domains (nincs torzs,
# nincs cimzett) ugyanugy fail-closed elutasitast kapott -- pont egy domain-
# verifikacios MERES akadt el rajta. A szukites iranya szigoru: a metodust
# FELISMERNI kell (explicit -X/--request/--method, vagy implicit POST a
# torzs-flagekbol); ha nem allapithato meg (valtozo, config-fajl, csonka flag),
# marad a fail-closed. Egy "nincs felismerheto torzs -> atmegy" szabaly a
# kaput utne ki, ezert ILYEN AG NINCS.
_CURL_BODY_OPTS = {
    "-d", "--data", "--data-raw", "--data-binary", "--data-urlencode",
    "--data-ascii", "-F", "--form", "--form-string", "--json",
    "-T", "--upload-file",
    # wget torzs-flagek
    "--post-data", "--post-file", "--body-data", "--body-file",
}
_SAFE_METHODS = {"GET", "HEAD"}


# RESENDGETTWIN1010: a httpie (`http`) metodusa POZICIONALIS (http POST URL),
# a torzse `kulcs=ertek` / `kulcs:=json` elem -- egyiket sem ismeri az alabbi
# curl/wget flag-olvaso, ezert a `http POST .../emails to=...` "read" lett, es a
# kapu atengedte. A httpie-re a metodus itt nem dontheto: fail-closed.
_HTTPIE = re.compile(r"^(?:https?|xhs?)$", re.I)   # MAILCURLSEND1118: httpie's `https` and xh / xhs take the same shape


# MAILURLFILE1118: a method-override header turns a GET into the method it names on a server that honours it, so a
# non-safe method there is a send and a value that cannot be read is undecidable.
_METHOD_OVERRIDE = re.compile(r"^\s*x-(?:http-method(?:-override)?|method-override)\s*:\s*(.*)$", re.I | re.S)


def _header_values(prog, rest):
    """MAILURLFILE1118: the values of the client's header options: curl -H / --header (also -Hvalue and -H at the end of
    a short cluster, --header=value), wget --header; httpie and xh are undecidable in _curl_resend_verdict anyway."""
    out = []
    for i, t in enumerate(rest):
        nxt = rest[i + 1] if i + 1 < len(rest) else None
        if t == "--header":
            out.append(nxt)
        elif t.startswith("--header="):
            out.append(t[len("--header="):])
        elif prog.lower() == "curl" and re.match(r"^-[^-]", t):
            k = next((j for j, ch in enumerate(t[1:], 1) if ch in _URL_VALUE_SHORT), None)
            if k is not None and t[k] == "H":
                out.append(t[k + 1:] or nxt)
    return [v for v in out if v is not None]


def _curl_resend_verdict(prog, rest):
    """'read' | 'send' | 'unknown' -- unknown a hivo oldalon fail-closed."""
    if _HTTPIE.match(prog):
        return "unknown"
    for v in _header_values(prog, rest):   # MAILURLFILE1118
        m = _METHOD_OVERRIDE.match(v)
        if m:
            if not m.group(1).strip().isalpha():
                return "unknown"
            if m.group(1).strip().upper() not in _SAFE_METHODS:
                return "send"
    method = None
    has_body = False
    get_forced = False
    i, n = 0, len(rest)
    while i < n:
        t = rest[i]
        if t in ("-X", "--request", "--method"):
            if i + 1 >= n or not rest[i + 1].isalpha():
                return "unknown"  # csonka vagy valtozo ($METHOD) -- nem dontheto
            method = rest[i + 1].upper()
            i += 2
            continue
        if t.startswith("--request=") or t.startswith("--method="):
            m = t.split("=", 1)[1]
            if not m.isalpha():
                return "unknown"
            method = m.upper()
            i += 1
            continue
        if t in ("-G", "--get"):
            get_forced = True
            i += 1
            continue
        if t in ("-K", "--config"):
            return "unknown"  # a config-fajl rejtett metodust/torzset hordozhat
        if t in _CURL_BODY_OPTS or any(
            t.startswith(o + "=") for o in _CURL_BODY_OPTS if o.startswith("--")
        ):
            has_body = True
            i += 1
            continue
        if t.startswith("-") and not t.startswith("--") and len(t) > 1:
            # egy-kotojeles cluster (-sS, -sX POST, -sd '{}'): a betuk kotegelve
            letters = t[1:]
            if "X" in letters:
                after = letters.split("X", 1)[1]
                if after:
                    if not after.isalpha():
                        return "unknown"
                    method = after.upper()
                else:
                    if i + 1 >= n or not rest[i + 1].isalpha():
                        return "unknown"
                    method = rest[i + 1].upper()
                    i += 1
            elif "d" in letters or "F" in letters or "T" in letters:
                has_body = True
            elif "G" in letters:
                get_forced = True
            elif "K" in letters:
                return "unknown"
            i += 1
            continue
        i += 1
    if method is not None and method not in _SAFE_METHODS:
        return "send"
    if has_body and not get_forced:
        # implicit POST (curl -d/-F/--json/-T alapertelmezese), vagy egy
        # gyanus "GET torzzsel" alak -- mindketto kuldeskent kezelve
        return "send"
    return "read"
# A tovabbi kuldes-jellegu literalok, amikre a parse-hiba eseten (es CSAK
# akkor) konzervativan visszaesunk -- lasd is_send_invocation vegen.
_FALLBACK_LITERALS = re.compile(
    r"send\.py|api\.resend\.com|\bsendmail\b|\bmsmtp\b|\bswaks\b"
    r"|\bsmtplib\b|\bsendMail\s*\(", re.I
)


def _basename(tok: str) -> str:
    return tok.rsplit("/", 1)[-1]


def _mask_subshell_markers(cmd: str) -> str:
    """Idezojelen KIVULI ujsor/`$(`/backtick -> `;` szeparator, hogy a shlex
    szegmens-hatarkent lassa; idezojelen BELUL a szoveg erintetlen (tartalom).

    MAINGATENLCOMMENT1104: a shell comment is dropped HERE, as bash does: an unquoted `#` at the start of a word, up
    to the newline (the newline itself still becomes `;`). shlex's own comment handling is off (_segments_tokens):
    after this mask there is no newline left, so a shlex comment ran to the end of the command and swallowed the next
    line's send; an apostrophe inside a comment flipped this mask into quote mode; and shlex starts a comment at a `#`
    inside a word (`echo a#b; sendmail x` lost the send). The word-start set matches the JS twin's
    stripShellComments (whitespace and ;&|())."""
    out = []
    q = None  # None | "'" | '"'
    i, n = 0, len(cmd)
    parens = []  # Bence 69701: "s" for an open $( , "p" for a plain ( -- which ) closes a command substitution
    subst_close_at = -1
    while i < n:
        ch = cmd[i]
        if q:
            if ch == "\\" and q == '"' and i + 1 < n:
                out.append(cmd[i:i + 2]); i += 2; continue
            if ch == q:
                q = None
            out.append(ch); i += 1; continue
        if ch in "'\"":
            q = ch; out.append(ch); i += 1; continue
        if ch == "\\" and i + 1 < n:
            out.append(cmd[i:i + 2]); i += 2; continue
        # a ) that closes a $( ends no word: `$(echo a)#x` is one word (Bence 69701)
        if ch == "#" and (i == 0 or cmd[i - 1] in " \t\n;&|(" or (cmd[i - 1] == ")" and subst_close_at != i - 1)):
            while i < n and cmd[i] != "\n":
                i += 1
            continue
        if ch == "\n" or ch == "`":
            out.append(";"); i += 1; continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            parens.append("s")
            out.append(";"); i += 2; continue
        if ch == "(":
            parens.append("p")
        elif ch == ")" and parens and parens.pop() == "s":
            subst_close_at = i
        out.append(ch); i += 1
    return "".join(out)


def _segments_tokens(cmd: str):
    """[[token, ...], ...] szegmensenkent -- quote-tudatosan, poziciot orizve."""
    import shlex
    lex = shlex.shlex(_mask_subshell_markers(_heredoc_intros(cmd)),
                      posix=True, punctuation_chars="();|&")
    lex.whitespace_split = True
    lex.commenters = ""  # MAINGATENLCOMMENT1104: the mask drops comments as bash does; shlex's would not
    segments, cur = [], []
    # ISSUE3049: a process substitution (`<(...)`, `>(...)`, zsh `=(...)`) is ONE WORD of the command around it. Its
    # command is a segment of its own (so a send inside it is still seen), and the outer command goes on after its `)`
    # with the undecidable word in its place. Before, the words after the `)` started a new segment, so in
    # `cmp <(curl ...) web/app.js` the file became a command head, was read as a script, and a file over the script
    # read limit made a read-only line a send. Each entry: [the outer segment so far, the open plain ( inside].
    procs = []
    for tok in lex:
        # SEGSPLIT923: shlex(punctuation_chars) returns a RUN of operator
        # characters as ONE token, so `$(date); sendmail ...` (after the
        # subshell mask: `;date); sendmail`) yielded the token ");" -- not in
        # the list, so it did not split, `sendmail` landed mid-segment, and the
        # send was NOT recognised: the copy audit was silently skipped. The JS
        # twin (email-send-gate.mjs) said true on the same input; nothing in
        # the conformance list covered it. A token made ONLY of operator
        # characters is always an operator sequence, so it separates.
        if tok in ("|", "||", "&", "&&", ";", "(", ")", ";;", "|&") or (tok and set(tok) <= set("();|&")):
            if procs or (tok.startswith("(") and cur and cur[-1] in _PROC_SUBST_OPENERS):
                for c in tok:
                    if c == "(" and cur and cur[-1] in _PROC_SUBST_OPENERS:
                        procs.append([cur[:-1] + [_PROC_SUBST_WORD], 0])
                        cur = []
                        continue
                    if procs and c == ")" and procs[-1][1] == 0:
                        if cur:
                            segments.append(cur)
                        cur = procs.pop()[0]
                        continue
                    if procs and c == "(":
                        procs[-1][1] += 1
                    elif procs and c == ")":
                        procs[-1][1] -= 1
                    if cur:
                        segments.append(cur)
                    cur = []
                continue
            if cur:
                segments.append(cur)
            cur = []
        else:
            cur.append(tok)
    if cur:
        segments.append(cur)
    # an unclosed substitution: its outer command is still judged, as a segment of its own
    segments.extend(outer for outer, _ in reversed(procs) if outer)
    return segments


_PROC_SUBST_OPENERS = ("<", ">", "=")
_PROC_SUBST_WORD = "$__SUBST__"   # the undecidable word flatten_substitutions writes for a substitution


# SENDWRAP924: a wrapper in front of the sender -- `sudo sendmail x`,
# `time -p sendmail x`, `env -i sendmail x`, `timeout 10 sendmail x` -- made
# the wrapper the "program", so the send was not recognised and the copy audit
# was silently skipped (13 measured shapes, both copies). A wrapper is stepped
# over WITH its own flags: a flag that takes a value consumes it, so in
# `sudo -u sendmail true` the program is `true`, not `sendmail`.
# name -> (short flags taking a value, long flags taking a value, positional
# arguments before the command). An UNKNOWN long flag without `=` may or may
# not take a value, so both readings are tried and either one being a send
# counts: an unknown flag errs toward auditing, never toward skipping.
# `command -v/-V` looks a name up and runs nothing. `function NAME` and
# `coproc [NAME]` put their body in command position. Mirrored in
# email-send-gate.mjs (WRAPPERS / commandHeads); send-invocation-cases.json
# binds the two.
_WRAPPERS = {
    "time": ("fo", ("format", "output"), 0),
    "sudo": ("ughpCUrtDRT", ("user", "group", "host", "prompt", "close-from", "other-user",
                             "role", "type", "chdir", "chroot", "command-timeout"), 0),
    # ENVOPTHEAD1104: env is read by _env_heads (a structural parser); the entry keeps env a wrapper for the depth bound
    "env": ("uCSPaLU", ("unset", "chdir", "split-string", "argv0"), 0),
    "nohup": ("", (), 0),
    "nice": ("n", ("adjustment",), 0),
    "exec": ("a", (), 0),
    "command": ("", (), 0),
    "xargs": ("ILJnPsdEa", ("arg-file", "delimiter", "eof", "max-lines", "max-args",
                           "max-procs", "max-chars", "process-slot-var"), 0),
    "timeout": ("sk", ("signal", "kill-after"), 1),
    # setsid: for future use and symmetry. NOT measured local traffic: the hits the
    # first count found all sat inside quoted remote (ssh) command strings or heredoc
    # bodies, and that pattern was not quote-aware (Marveen's correction, 2026-09-24).
    "setsid": ("", (), 0),
    # ENVOPTHEAD1104 (Bence 69481): launchers whose value options were read as the program, so the command behind
    # them was never judged (measured on develop: all four were no send in front of a real sender).
    "stdbuf": ("ioe", ("input", "output", "error"), 0),
    "ionice": ("cnpPu", ("class", "classdata", "pid", "pgid", "uid"), 0),
    "chrt": ("TPD", ("sched-runtime", "sched-period", "sched-deadline"), 1),  # then the priority, then the command
    "caffeinate": ("tw", (), 0),
}
# JSCDSEND1104 (Bence 69588, Samu 69591): the homebrew coreutils install the GNU launchers with a g prefix (genv,
# gtimeout, gnohup, gnice, gstdbuf); each reads as its pair. (chroot is no wrapper here, so gchroot has no pair.)
_G_PREFIXED = ("env", "timeout", "nohup", "nice", "stdbuf")
for _n in _G_PREFIXED:
    _WRAPPERS["g" + _n] = _WRAPPERS[_n]
_HEAD_DEPTH = 8

# MAILGATEUV1020: a project launcher's `run` subcommand in front of the sender --
# `uv run python .../send.py --to x`, `uv run send.py --to x`, `uv run -m send
# --to x`, `pipx run send.py --to x`, `poetry run python send.py --to x` -- made
# the launcher the "program", so the send was not recognised by either copy
# (measured on develop a6325a49: 26 launcher shapes, all passed; found by the
# #2081 negative control). The launcher is stepped over like a wrapper, past its
# subcommand and its own options, and the word after them is judged as the
# command: `uv run` and `pipx run` take a script path directly, so `send.py`
# there is the program. `uv run -m X` is `python3 -m X`.
# name -> (subcommand, short flags taking a value, long flags taking a value,
# module flags, flag lists measured as complete). uv and pipx: the value flags
# are read from `uv run --help` (uv 0.10.2) and `pipx run --help` (pipx 1.11.1)
# on the dev host. The others were not installed there, so their flags are not
# listed, and every word of their option run that could be the program is
# judged as one (a word after an option may be its value or the command): an
# unknown option errs toward auditing, as with _WRAPPERS.
# Not covered: `uvx` / `uv tool run` (they run an installed package's entry
# point, not a script path), and a module flag inside a short cluster (`-qm`).
# Mirrored in email-send-gate.mjs (LAUNCHERS / launcherHeads);
# send-invocation-cases.json binds the two.
_UV_RUN_LONG_VAL = (
    "extra", "no-extra", "group", "no-group", "only-group", "env-file", "with",
    "with-editable", "with-requirements", "package", "python-platform", "index", "default-index",
    "index-url", "extra-index-url", "find-links", "index-strategy", "keyring-provider",
    "upgrade-package", "resolution", "prerelease", "fork-strategy", "exclude-newer",
    "exclude-newer-package", "no-sources-package", "reinstall-package", "link-mode",
    "config-setting", "config-settings-package", "no-build-isolation-package", "no-build-package",
    "no-binary-package", "cache-dir", "refresh-package", "python", "color", "allow-insecure-host",
    "directory", "project", "config-file",
)
_LAUNCHERS = {
    "uv": ("run", "wifPCp", _UV_RUN_LONG_VAL, ("-m", "--module"), True),
    "pipx": ("run", "", ("index-url", "pip-args", "python", "spec", "with"), (), True),
    **{n: ("run", "", (), (), False)
       for n in ("poetry", "pdm", "hatch", "pipenv", "rye", "conda", "mamba", "micromamba")},
}


def _launcher_heads(toks, spec, _d: int):
    sub, short_val, long_val, module_flags, complete = spec
    # The subcommand may follow the launcher's global options (`uv --directory d run`):
    # every word before it is an option or the value right after one.
    j = -1
    for x in range(1, len(toks)):
        if toks[x] == sub:
            j = x
            break
        if not toks[x].startswith("-") and not (x > 1 and toks[x - 1].startswith("-")):
            break
    if j < 0:
        return [toks]
    heads = []
    if not complete:
        # An unmeasured launcher's options are unknown, so every word in its option
        # run that could be the program is judged as the program: the word after an
        # option may be that option's value, or the command (Dani's #2086 review:
        # `conda run --no-capture-output -n base python send.py` mixes a flag and a
        # value option, which no single reading of all options fits).
        for x in range(j + 1, len(toks)):
            if toks[x] == "--":
                heads.append(toks[x + 1:])
                break
            if toks[x].startswith("-") and len(toks[x]) > 1:
                continue
            heads.append(toks[x:])
            if not (x > j + 1 and toks[x - 1].startswith("-") and len(toks[x - 1]) > 1):
                break
        if not heads:
            heads.append([])
    else:
        i, head = j + 1, None
        while i < len(toks):
            t = toks[i]
            if t == "--":
                i += 1
                break
            if t in module_flags:
                head = ["python3", "-m"] + toks[i + 1:]
                break
            if t.startswith("--"):
                eq = t.find("=")
                if eq > 0 and t[:eq] in module_flags:
                    head = ["python3", "-m", t[eq + 1:]] + toks[i + 1:]
                    break
                i += 2 if eq < 0 and t[2:] in long_val else 1
                continue
            if t.startswith("-") and len(t) > 1:
                k = next((x for x, ch in enumerate(t[1:], 1) if ch in short_val), -1)
                i += 2 if k == len(t) - 1 else 1
                continue
            break
        heads.append(head if head is not None else toks[i:])
    out = []
    for h in heads:
        out += _command_heads(h, _d + 1)
    return out


def _command_heads(toks, _d: int = 0):
    """Every token list that can be the real command of this segment, after the
    leading assignments, command-position keywords and wrappers are stepped over."""
    while toks and (_ENV_ASSIGN.match(toks[0]) or toks[0] in _CMD_POSITION_KEYWORDS):
        toks = toks[1:]
    if not toks:
        return [toks]
    w = _basename(toks[0])
    if _d >= _HEAD_DEPTH:
        # Still a wrapper at the depth bound: the real command is out of sight,
        # so it counts as a send (None) -- the bound errs toward auditing, like
        # an unknown flag does. It used to return the wrapper itself, and nine
        # nested wrappers + sendmail was silently skipped (Samu, #1521 review).
        return [None] if (w in _WRAPPERS or w in _LAUNCHERS or w in ("function", "coproc")) else [toks]
    if w == "function":
        return _command_heads(toks[2:], _d + 1)
    if w == "coproc":
        return _command_heads(toks[1:], _d + 1) + _command_heads(toks[2:], _d + 1)
    if w in ("env", "genv"):
        return _env_heads(toks, _d)
    launcher = _LAUNCHERS.get(w)
    if launcher is not None:
        return _launcher_heads(toks, launcher, _d)
    spec = _WRAPPERS.get(w)
    if spec is None:
        return [toks]
    short_val, long_val, positionals = spec
    i, starts = 1, []
    while i < len(toks):
        t = toks[i]
        if t == "--":
            i += 1
            break
        if t.startswith("--"):
            if "=" not in t and t[2:] in long_val:
                i += 2
                continue
            if "=" not in t:
                starts.append(i + 2)
            i += 1
            continue
        if t.startswith("-") and len(t) > 1:
            if w == "command" and ("v" in t or "V" in t):
                return []
            k = next((j for j, ch in enumerate(t[1:], 1) if ch in short_val), -1)
            i += 2 if k == len(t) - 1 else 1
            continue
        break
    starts.insert(0, i)
    heads = []
    for s in starts:
        heads += _command_heads(toks[s + positionals:], _d + 1)
    return _xargs_heads(toks, heads) if w == "xargs" else heads   # EVALXARGSMAIL1126


# EVALXARGSMAIL1126: xargs appends the words it reads to its command template (or puts them where the -I / -J / -i /
# --replace string stands). The template is judged as written (as on develop), and in addition: an HTTP client
# template with one undecidable word ($XARGS_ARG) appended, which the inline mail API rule decides like any variable
# URL (a mail-only API host elsewhere on the line, or a provider send path, makes it a send); and any template with the
# replace string replaced by that word (an inner `sh -c '... {}'` string too). These only ADD heads: a replace string
# that is a piece of the template (-I -d) cannot hide the template's own send.
_XARGS_ARG = "$XARGS_ARG"


# EVALXARGSMAIL1126: past the depth bound of 3 an eval line or a shell -c program is out of sight. It counts as a send
# when its text carries a send marker: a mail-only API host, a Microsoft Graph host, or a sender literal. The same
# pattern in both twins (DEPTH_SEND_MARK).
_DEPTH_SEND_MARK = []   # compiled on first use: _MAIL_MARKER is defined further down


def _depth_send_mark():
    if not _DEPTH_SEND_MARK:
        _DEPTH_SEND_MARK.append(re.compile(
            _MAIL_MARKER.pattern + r"|\bsend\.py\b|\bsendmail\b|\bmsmtp\b|\bswaks\b|\bsmtplib\b|\bsmtps?://", re.I))
    return _DEPTH_SEND_MARK[0]


def _deeper_sends(text: str, depth: int) -> bool:
    if depth >= 3:
        return bool(_depth_send_mark().search(text))
    # ANSICQUOTE1127: shlex keeps the backslash of \$ and \` inside double quotes, bash and the JS tokenizer drop it, so
    # in `bash -c "echo \$'a\\'b'<newline>P"` this twin read the program as `echo \$'a\'b'...` (a plain quote that swallows
    # the newline). The program is judged as given and with those two escapes undone; a send when either reading sends.
    return _program_sends(text, depth + 1)


_DQ_KEPT_ESCAPE = re.compile(r"\\([$`])")


def _program_sends(text: str, depth: int = 0) -> bool:
    """ANSICQUOTE1127: is_send_invocation on a program text taken from a shell word (a -c or eval program, a printed or
    here-string program for a shell), judged as given and with the \\$ and \\` escapes shlex keeps in double quotes undone."""
    return any(is_send_invocation(t, _depth=depth) for t in dict.fromkeys((text, _DQ_KEPT_ESCAPE.sub(r"\1", text))))


def _xargs_replace_string(toks):
    """the replace string of an xargs call (-I X, -IX, -J X, -i[X], --replace[=X]), or None. The value of another
    value-taking option (-n 1, -d '\\n', --max-args 1) is stepped over."""
    skip = False
    for i, t in enumerate(toks[1:], 1):
        if skip:
            skip = False
            continue
        if t == "--":
            break
        if t in ("-I", "-J") and i + 1 < len(toks):
            return toks[i + 1]
        if t.startswith(("-I", "-J")) and len(t) > 2:
            return t[2:]
        if t == "-i" or t == "--replace":
            return "{}"
        if t.startswith("-i") and len(t) > 2:
            return t[2:]
        if t.startswith("--replace="):
            return t[len("--replace="):] or "{}"
        if not t.startswith("-"):
            break
        if (len(t) == 2 and t[1] in _XARGS_VALUE_SHORT) or t[2:] in _XARGS_VALUE_LONG:
            skip = True
    return None


_XARGS_VALUE_SHORT = "adELnPsRS"   # GNU and BSD xargs short options that take a separate value (I / J handled above)
_XARGS_VALUE_LONG = ("arg-file", "delimiter", "max-lines", "max-args", "max-procs", "max-chars", "process-slot-var")


def _xargs_heads(toks, heads):
    repl = _xargs_replace_string(toks)
    out = []
    for h in heads:
        out.append(h)
        if not h:
            continue
        if _HTTP_CLIENT.match(_basename(h[0])):
            out.append(h + [_XARGS_ARG])
        if repl:
            hr = [h[0]] + [w.replace(repl, _XARGS_ARG) for w in h[1:]]
            if hr != h:
                out.append(hr)
    return out


# Bence 69517: GNU env reads a long option by any unique prefix (getopt_long): `--c=DIR` is --chdir, `--spl=` is
# --split-string. Its long options, as of coreutils 9.x.
_ENV_LONG_OPTIONS = ("argv0", "block-signal", "chdir", "debug", "default-signal", "ignore-environment", "ignore-signal",
                     "list-signal-handling", "null", "split-string", "unset", "help", "version")


def _env_long_name(t):
    """The env long option a `--word[=value]` names, by exact name or unique prefix; else None."""
    if not t.startswith("--") or t == "--":
        return None
    word = t[2:].split("=", 1)[0]
    if word in _ENV_LONG_OPTIONS:
        return word
    hits = [o for o in _ENV_LONG_OPTIONS if word and o.startswith(word)]
    return hits[0] if len(hits) == 1 else None


def _env_split_value(t, words, j):
    """(value, index after it) when the env word `t` at `j` is -S / --split-string (also a prefix or a cluster)."""
    if t.startswith("--"):
        if _env_long_name(t) != "split-string":
            return None
        if "=" in t:
            return t.split("=", 1)[1], j + 1
        return (words[j + 1] if j + 1 < len(words) else ""), j + 2
    if t.startswith("-"):
        k = next((x for x, ch in enumerate(t[1:], 1) if ch in _ENV_SHORT_VALUE), -1)
        if k > 0 and t[k] == "S":
            if k < len(t) - 1:
                return t[k + 1:], j + 1
            return (words[j + 1] if j + 1 < len(words) else ""), j + 2
    return None


# JSCDSEND1104: sudo -D/--chdir DIR runs the command in DIR, like env -C (Bence 69517; sudo needs runcwd in sudoers
# to allow it, so it is rare, but the class is the same). sudo's long options, read by unique prefix as getopt_long.
_SUDO_LONG_OPTIONS = ("askpass", "auth-type", "background", "bell", "chdir", "chroot", "close-from", "command-timeout",
                      "edit", "group", "help", "host", "list", "login", "non-interactive", "other-user",
                      "preserve-env", "preserve-groups", "prompt", "remove-timestamp", "reset-timestamp", "role",
                      "set-home", "shell", "type", "user", "validate", "version")
_SUDO_LONG_VALUES = ("auth-type", "chdir", "chroot", "close-from", "command-timeout", "group", "host", "other-user",
                     "prompt", "role", "type", "user")


def _long_name(t, names):
    if not t.startswith("--") or t == "--":
        return None
    word = t[2:].split("=", 1)[0]
    if word in names:
        return word
    hits = [o for o in names if word and o.startswith(word)]
    return hits[0] if len(hits) == 1 else None


# program -> (short options that take a value, the short chdir letter, long option names, long ones with a value).
# env's entry is added below _ENV_SHORT_VALUE / _ENV_LONG_VALUE, so both readers share one list.
_CHDIR_SPECS = {
    "sudo": ("ughpCUrtDRT", "D", _SUDO_LONG_OPTIONS, _SUDO_LONG_VALUES),
}


def _env_chdir_dirs(words, _d=0):
    """ENVOPTHEAD1104 (Bence 69475) / JSCDSEND1104: the directories `env -C DIR` (`--chdir DIR`, `--chdir=DIR`,
    `-CDIR`, a cluster, a unique prefix, and inside an -S value, Bence 69552) and `sudo -D DIR` (the same forms) run
    their command in. A relative script there is resolved under DIR, not the cwd: they are handed to the cd logic as
    `cd DIR` words, which also makes an undecidable DIR a send."""
    out = []
    for i, w in enumerate(words):
        spec = _CHDIR_SPECS.get(_basename(w))
        if spec is None:
            continue
        short_val, chdir_ch, long_names, long_vals = spec
        j = i + 1
        while j < len(words):
            t = words[j]
            if t == "--" or not (t.startswith("-") or _ENV_ASSIGN.match(t)):
                break
            if _basename(w) in ("env", "genv"):
                split = _env_split_value(t, words, j)
                if split is not None:
                    # Bence 69552: env parses the options at the start of the -S value (and the words after it) again
                    value, after = split
                    try:
                        split_words = [x for seg in _segments_tokens(value) for x in seg]
                    except ValueError:
                        split_words = []  # an unsplittable value is already a send by _env_split_heads
                    if _d < _HEAD_DEPTH:
                        out += _env_chdir_dirs(["env"] + split_words + list(words[after:]), _d + 1)
                    break
            long = _long_name(t, long_names) if t.startswith("--") else None
            if t == "-" + chdir_ch or (long == "chdir" and "=" not in t):
                if j + 1 < len(words):
                    out.append(words[j + 1])
                j += 2
                continue
            if long == "chdir":
                out.append(t.split("=", 1)[1])
            elif long in long_vals and "=" not in t:
                j += 1  # its value
            elif t.startswith("-") and not t.startswith("--"):
                k = next((x for x, ch in enumerate(t[1:], 1) if ch in short_val), -1)
                if k > 0 and t[k] == chdir_ch:
                    if k < len(t) - 1:
                        out.append(t[k + 1:])
                    elif j + 1 < len(words):
                        out.append(words[j + 1])
                        j += 1
                elif k == len(t) - 1:
                    j += 1  # the value of another value option
            j += 1
    return out


def _with_env_chdir(cmd_words):
    words = list(cmd_words)
    for d in _env_chdir_dirs(cmd_words):
        words += ["cd", d]
    return words


# Samu 69521: env's options are read STRUCTURALLY, not by a list of the dangerous ones. The GNU coreutils and the
# BSD/macOS env man pages: these take no value (and the three signal options only an attached `=SIG`) ...
_ENV_SHORT_NOVALUE = "i0v"
_ENV_LONG_NOVALUE = ("ignore-environment", "null", "debug", "list-signal-handling", "help", "version", "block-signal",
                     "default-signal", "ignore-signal")
# ... and these take one (-L/-U: macOS env's login class / user). Any other option, a future env version's new one
# included, cannot be stepped over safely: the command behind it is undecidable, which counts as a send.
_ENV_SHORT_VALUE = "uCSPaLU"
_ENV_LONG_VALUE = ("unset", "chdir", "split-string", "argv0")
_CHDIR_SPECS["env"] = _CHDIR_SPECS["genv"] = (_ENV_SHORT_VALUE, "C", _ENV_LONG_OPTIONS, _ENV_LONG_VALUE)


def _env_heads(toks, _d):
    i = 1
    while i < len(toks):
        t = toks[i]
        if _ENV_ASSIGN.match(t):
            # NAME=VALUE ends the options (GNU env stops at the first non-option): the rest is more of them, then the command
            while i < len(toks) and _ENV_ASSIGN.match(toks[i]):
                i += 1
            break
        if t == "--":
            i += 1
            break
        if t == "-":  # the old spelling of -i
            i += 1
            continue
        if t.startswith("--"):
            name = _env_long_name(t)
            if name == "split-string":
                value, after = (t.split("=", 1)[1], i + 1) if "=" in t else ((toks[i + 1] if i + 1 < len(toks) else ""), i + 2)
                return _env_split_heads(value, toks[after:], _d)
            if name in _ENV_LONG_VALUE:
                i += 1 if "=" in t else 2
                continue
            if name in _ENV_LONG_NOVALUE:
                i += 1
                continue
            return [None]
        if t.startswith("-"):
            step = 1
            for x in range(1, len(t)):
                ch = t[x]
                if ch in _ENV_SHORT_NOVALUE:
                    continue
                if ch in _ENV_SHORT_VALUE:
                    joined = x < len(t) - 1
                    if ch == "S":
                        value, after = (t[x + 1:], i + 1) if joined else ((toks[i + 1] if i + 1 < len(toks) else ""), i + 2)
                        return _env_split_heads(value, toks[after:], _d)
                    step = 1 if joined else 2
                    break
                return [None]
            i += step
            continue
        break
    return _command_heads(toks[i:], _d + 1)


def _env_split_heads(value, rest, _d):
    """ENVOPTHEAD1104: `env -S STRING` splits STRING into words and runs them (the words after it appended), so the
    real command is inside the value. It was skipped as an option value, and `env -S "python3 send.py --to a@x"`
    was no send. The value is split by this module's own tokenizer; one that does not split counts as a send."""
    try:
        segs = _segments_tokens(value)
    except ValueError:
        return [None]
    if not segs:
        segs = [[]]
    segs[-1] = list(segs[-1]) + list(rest)
    # Bence 69552: GNU env parses the options at the START of the split words too (`env -S "-C DIR python3 send.py"`
    # runs python3 in DIR, measured with genv 9.10), so the first segment goes back through env's own option parser,
    # as if it were `env <words> <rest>`, not with its first word taken as the program.
    heads = []
    for k, s in enumerate(segs):
        heads += _command_heads((["env"] + list(s)) if k == 0 else s, _d + 1)
    return heads


def _segment_is_send(toks, depth: int) -> bool:
    return any(_head_is_send(h, depth) for h in _command_heads(toks))


# SUBAGENTMAILGATE1016: the sender was recognised only with the script as the
# FIRST interpreter argument and the exact --to flag. The boundary and the
# measured bypasses are written out at pythonHeadSends in email-send-gate.mjs
# (the JS twin); send-invocation-cases.json binds the two. MAILGATEVARARGS1020
# narrowed the undecidable-path branch to the recipient flag (same place).
_PY_OPT_WITH_ARG = {"-X", "-W", "--check-hash-based-pycs"}
_RECIPIENT_FLAG = re.compile(r"^--to?(=|$)")
_UNDECIDABLE_PATH = re.compile(r"[*?[{$]")


# FLEETTOFLAG1025 v4 (Merlin 34827, after three RO rounds of tokenizer patches): no tokenizer reading of the recipient value any
# more. On an UNDECIDABLE program or script the recipient flag is a send, EXCEPT when every --to / --to= value is a KNOWN agent name
# (the install's agents/ directories and its MAIN_AGENT_ID) AND the WHOLE command line has no `@`, no `~` word other than a `~/` path
# and no --cc / --bcc. Every other shape is a send (fail-closed): a continuation, a redirection or a future form next to the value
# simply is not a known agent name, and an address anywhere in the line blocks the exception.
_FLEET_EXEMPT_BLOCK = re.compile(r"@|(?:^|[\s='\"(])~(?!/)|--b?cc\b")
_FLEET_TOKEN_BLOCK = re.compile(r"--(?:cc?|bc{0,2})(?:=|\Z)|~(?!/)")   # on the DEQUOTED words: `--c""c`, `--\cc` are `--cc` to the program;
# (v4.1, Merlin 34962) an argparse abbreviation (--c, --b, --bc) is --cc / --bcc to a default-argparse script: a send
_AGENT_NAME = re.compile(r"[a-z0-9][a-z0-9_-]*\Z")
KNOWN_AGENTS_OVERRIDE = None   # the shared conformance list sets it (send-invocation-cases.json known_agents); None = the install
_LINE_EXEMPT_OK = [False]      # set per top-level is_send_invocation call from the WHOLE command line


def _tok(t: str) -> str:
    """a token as the program sees it after a backslash-newline: the glued leading / trailing newlines cut"""
    return t.strip("\n")


def _recipient_flag(t: str) -> bool:
    """the --to / --t flag on the cut token (RO #56 minor 1: the python `$` also matched before a trailing newline, the JS one not)"""
    return _RECIPIENT_FLAG.match(_tok(t)) is not None


def _known_agents() -> set:
    """the agent names of THIS install: <root>/agents/* directories and MAIN_AGENT_ID in <root>/.env (root = two levels above
    this file). Any read error = an empty set, i.e. no exception (fail-closed)."""
    if KNOWN_AGENTS_OVERRIDE is not None:
        return set(KNOWN_AGENTS_OVERRIDE)
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    names = set()
    try:
        d = os.path.join(root, "agents")
        names |= {n for n in os.listdir(d) if _AGENT_NAME.match(n) and os.path.isdir(os.path.join(d, n))}
    except OSError:
        pass   # no agents/ directory: only the main agent can be known
    try:
        with open(os.path.join(root, ".env"), encoding="utf-8") as f:
            for line in f:
                m = re.match(r"\s*MAIN_AGENT_ID\s*=\s*['\"]?([^'\"\s#]+)", line)
                if m and _AGENT_NAME.match(m.group(1)):
                    names.add(m.group(1))
    except OSError:
        pass   # no .env: the main agent is not known (fail-closed)
    return names


def _line_clean(cmd: str) -> bool:
    """FLEETTOFLAG1025 v4 (Codex 0dd77c650df7): no address marker in the line -- neither in the raw text (`@`, `~`-word, --cc/--bcc)
    nor in any DEQUOTED word of any segment, the substitution-flattened form included (`--c""c "$E"` is `--cc` to the program).
    An unparseable line is not clean (fail-closed)."""
    if _FLEET_EXEMPT_BLOCK.search(cmd):
        return False
    try:
        words = [t for c in (cmd, flatten_substitutions(cmd)) for seg in _segments_tokens(c) for t in seg]
    except ValueError:
        return False
    return not any("@" in w or _FLEET_TOKEN_BLOCK.match(_tok(w)) for w in words)


def _fleet_to_exempt(rest) -> bool:
    """FLEETTOFLAG1025 v4: True (not a letter) only if the whole line passed the address check and every --to / --t value -- the
    very next token, or the part after `=` -- is a known agent name. A missing or empty value is not a name."""
    if not _LINE_EXEMPT_OK[0]:
        return False
    vals = []
    for i, t in enumerate(rest):
        tt = _tok(t)
        if tt in ("--to", "--t"):
            vals.append(_tok(rest[i + 1]) if i + 1 < len(rest) else "")
        elif tt.startswith(("--to=", "--t=")):
            vals.append(tt.split("=", 1)[1])
    if not vals:
        return False
    known = _known_agents()
    return all(v in known for v in vals)


def _undecidable_recipient_sends(rest) -> bool:
    """an undecidable program / script with a recipient flag is a send unless the fleet-agent exception holds"""
    return any(_recipient_flag(t) for t in rest) and not _fleet_to_exempt(rest)


# EMAILGATEOPT1207: python's own options, read letter by letter as the interpreter reads them (the JS twin's pythonArgs).
# A value letter (W, X) takes the rest of its word or the next word, also at the end of a cluster (`-bW ignore`); -c and
# -m end the options the same way (`-Ic CODE`, `-um MOD`). An option this table does not know hides where the script
# is: undecidable (a send on both gates).
_PY_NOVALUE_LETTERS = set("bBdEhiIOPqRsSuvVx?")
_PY_VALUE_LETTERS = {"W", "X"}
_PY_LONG_NOVALUE = {"--help", "--version", "--help-env", "--help-xoptions", "--help-all"}
_PY_LONG_VALUE = {"--check-hash-based-pycs"}


def _py_option_imports(letter, val):
    """A module python imports before the script: a -W warning category (`-W error::mod.Warn`), -X presite=mod."""
    if letter == "W":
        parts = val.split(":")
        category = parts[2] if len(parts) > 2 else ""
        dot = category.rfind(".")
        return [category[:dot]] if dot > 0 else []
    m = re.match(r"^presite=(.+)$", val, re.S)
    return [m.group(1)] if m else []


def _python_args(rest):
    out = {"script": None, "stdin": False, "stdin_redirect": False, "code": None, "module": None, "imports": [],
           "undecidable": False}
    i = 0
    while i < len(rest):
        t = rest[i]
        if t.startswith("<"):
            out["stdin_redirect"] = True
            i += 2 if t == "<" else 1
            continue
        if re.match(r"^[0-9]*>", t):   # ASCII digits only, as the JS twin (and bash: a file descriptor is ASCII)
            i += 2 if re.match(r"^[0-9]*>>?$", t) else 1
            continue
        if t == "--":
            out["script"] = rest[i + 1] if i + 1 < len(rest) else None
            return out
        if t == "-":
            out["stdin"] = True
            return out
        if t.startswith("--"):
            eq = t.find("=")
            name = t[:eq] if eq > 0 else t
            if name in _PY_LONG_NOVALUE and eq < 0:
                i += 1
                continue
            if name in _PY_LONG_VALUE:
                i += 1 if eq > 0 else 2
                continue
            out["undecidable"] = True
            return out
        if t.startswith("-") and len(t) > 1:
            nxt = i + 1
            for x in range(1, len(t)):
                ch = t[x]
                if ch in _PY_NOVALUE_LETTERS:
                    continue
                if ch in ("c", "m") or ch in _PY_VALUE_LETTERS:
                    if x < len(t) - 1:
                        val = t[x + 1:]
                    else:
                        val = rest[i + 1] if i + 1 < len(rest) else None
                        nxt = i + 2
                    if ch == "c":
                        out["code"] = val
                        return out
                    if ch == "m":
                        out["module"] = val
                        return out
                    if val is not None:
                        out["imports"] += _py_option_imports(ch, val)
                    break
                out["undecidable"] = True
                return out
            i = nxt
            continue
        out["script"] = t
        return out
    return out


def _python_script_operand(rest):
    """(script, stdin, stdin_redirect) for an interpreter's argument list."""
    a = _python_args(rest)
    return a["script"], a["stdin"], a["stdin_redirect"]



def flatten_substitutions(cmd: str) -> str:
    """Every unquoted command or process substitution as one undecidable word;
    see flattenSubstitutions in email-send-gate.mjs (the JS twin)."""
    out = []
    q = None
    i = 0
    n = len(cmd)
    while i < n:
        ch = cmd[i]
        if q:
            if ch == "\\" and q == '"' and i + 1 < n:
                out.append(ch + cmd[i + 1])
                i += 2
                continue
            if ch == q:
                q = None
            out.append(ch)
            i += 1
            continue
        if ch in ("'", '"'):
            q = ch
            out.append(ch)
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            out.append(ch + cmd[i + 1])
            i += 2
            continue
        opens = ch in ("$", "<", ">") and i + 1 < n and cmd[i + 1] == "("
        if opens or ch == "`":
            depth = 1
            j = i + (2 if opens else 1)
            iq = None
            while j < n and depth > 0:
                c = cmd[j]
                j += 1
                if iq:
                    if c == iq:
                        iq = None
                    continue
                if c in ("'", '"'):
                    iq = c
                    continue
                if ch == "`":
                    if c == "`":
                        depth = 0
                    continue
                if c == "(":
                    depth += 1
                elif c == ")":
                    depth -= 1
            out.append(" $__SUBST__ ")
            i = j
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _python_head_sends(rest) -> bool:
    recipient = any(_recipient_flag(t) for t in rest)
    script, stdin, stdin_redirect = _python_script_operand(rest)
    if script is not None and _SENDPY.match(_basename(script)):
        return recipient
    if script is not None and _UNDECIDABLE_PATH.search(script):
        return _undecidable_recipient_sends(rest)  # MAILGATEVARARGS1020, FLEETTOFLAG1025 v4
    if stdin or (script is None and stdin_redirect):
        return recipient
    return False


# Revizor 5972 I07: a redirection word before the program; an operator alone takes the next word as its target
_LEAD_REDIR_OP = re.compile(r"^\d*(?:<<<|<<-?|<>|<&|>&|&>>?|>>|>\||[<>])$")
_LEAD_REDIR_ATTACHED = re.compile(r"^\d*(?:<<<|<<-?|<>|<&|>&|&>>?|>>|>\||[<>])\S")


def _strip_lead_redirects(toks):
    i = 0
    while i < len(toks):
        if _LEAD_REDIR_OP.match(toks[i]):
            i += 2
        elif _LEAD_REDIR_ATTACHED.match(toks[i]):
            i += 1
        else:
            break
    return toks[i:]


def _head_is_send(toks, depth: int) -> bool:
    if toks is None:  # the depth bound was hit on a wrapper: audit it
        return True
    if not toks:
        return False
    lead = _strip_lead_redirects(toks)   # Revizor 5972 I07: an added reading, the original one below still decides too
    if len(lead) < len(toks) and _head_is_send(lead, depth):
        return True
    prog = _basename(toks[0])
    rest = toks[1:]
    if _SENDER_PROG.match(prog):
        return True
    if _MAIL_PROG.match(prog) and _mail_prog_sends(rest):
        return True
    if _mua_head_sends(prog, rest):   # KNOWNLIMITS1127
        return True
    # MAILGATEAPIB1027: curl speaks SMTP too (an smtp:// or smtps:// URL, --mail-rcpt, --mail-from)
    if _CURLISH.match(prog) and any(_CURL_SMTP.match(t) for t in rest):
        return True
    # EVALXARGSMAIL1126: eval runs its words, joined with blanks, as a command line (`builtin eval` too). Past the
    # depth bound the command is out of sight, so it counts as a send, as a wrapper at the bound does.
    p, r = prog, rest
    while p in ("builtin", "command") and r:
        while r and r[0] in ("--", "-p"):
            r = r[1:]
        if not r:
            break
        p, r = _basename(r[0]), r[1:]
    if p != prog and (_mua_head_sends(p, r) or (_MAIL_PROG.match(p) and _mail_prog_sends(r))):   # Revizor 5994 M2
        return True
    if p == "eval":
        prog, rest = "eval", r
    if prog == "eval":
        words = rest[1:] if rest[:1] == ["--"] else rest
        if words and _deeper_sends(" ".join(words), depth):
            return True
    # burkolo hejj: a -c string-argumentum maga is parancs -- rekurzio
    if _WRAPPER_SHELL.match(prog):
        for i, t in enumerate(rest):
            # EVALXARGSMAIL1126: -c in a cluster (bash -lc, sh -ec) takes the program as well
            if (t == "-c" or _SHELL_C_FLAG.match(t)) and i + 1 < len(rest):
                # past the bound the marker reads every word of the shell call, its arguments too
                if _deeper_sends(" ".join(rest) if depth >= 3 else rest[i + 1], depth):
                    return True
    # interpreter kod-string: python -c / node -e / --eval, ami kuldest hiv
    if _PYTHON.match(prog) or _NODEISH.match(prog):
        for i, t in enumerate(rest):
            if t in ("-c", "-e", "--eval") and i + 1 < len(rest) and _code_string_sends(rest[i + 1], _lang_of(prog)):
                return True
        # EMAILGATEOPT1207: the code string as the interpreter reads it (`-Ic CODE`, `--eval=CODE`, `-p CODE`, `-pe CODE`)
        if _PYTHON.match(prog):
            code = _python_args(rest)["code"]
            if code and _code_string_sends(code, "py"):
                return True
        else:
            a = _runtime_args(prog, rest)
            codes = list(a["code"]) + (_runtime_args(a["inner"][0], a["inner"][1], 1)["code"] if a["inner"] else [])
            if any(_code_string_sends(c, "js") for c in codes):
                return True
    if _PKG_RUNNER.match(prog):
        p = _pkg_runner_args(prog, rest)
        if p["inner"]:
            a = _runtime_args(p["inner"][0], p["inner"][1], 1)
            codes = list(a["code"]) + (_runtime_args(a["inner"][0], a["inner"][1], 2)["code"] if a["inner"] else [])
            if any(_code_string_sends(c, "js") for c in codes):
                return True
    # send.py futtatasa (kozvetlenul, vagy python/runner utan) --to cimzettel
    candidates = [prog] + (
        [_basename(rest[0])] if rest and (_PYTHON.match(prog) or _NODEISH.match(prog)) else []
    )
    # Issue #1853: `python3 -m send` (or -m pkg.send) is the same sender run by module
    # name; it gets the same --to rule as the file-name form.
    if _PYTHON.match(prog):
        for i, t in enumerate(rest):
            if t == "-m" and i + 1 < len(rest) and rest[i + 1].rsplit(".", 1)[-1] == "send":
                candidates.append("send.py")
    if any(_SENDPY.match(c) for c in candidates) and any(_recipient_flag(t) for t in rest):
        return True
    if _PYTHON.match(prog) and _python_head_sends(rest):
        return True
    # an interpreter or program that cannot be resolved statically ($PY, a glob,
    # a substitution) with a recipient flag: what runs is undecidable here
    # FLEETTOFLAG1025: the address rule -- but a send.py run by it (`$PY scripts/support-mail/send.py --to x`) keeps the bare flag rule
    script = _python_script_operand(rest)[0]   # the script position (interpreter options, redirections skipped), not a data argument
    if _UNDECIDABLE_PATH.search(toks[0]) and (_undecidable_recipient_sends(rest) or (
            script is not None and _SENDPY.match(_basename(script)) and any(_recipient_flag(t) for t in rest))):
        return True
    # an install's own mail script with the `send` subcommand (REPOMAILSEND930)
    if any(_REPO_MAILPY.match(c) for c in candidates):
        positional = [t for t in rest if not t.startswith("-")]
        # After a runner the first positional is the script itself, not the subcommand.
        if positional and _REPO_MAILPY.match(_basename(positional[0])):
            positional = positional[1:]
        if positional and positional[0].lower() == "send":
            return True
    # graph-mail kimeno alparanccsal (tsx/node runner utan is)
    if any(_GRAPHMAIL.match(_basename(t)) for t in toks) and "send" in rest:
        return True
    # curl/wget: a cel-token akkor is muvelet, ha idezojelben allt -- a
    # horgonyzott minta valasztja el a payload-belseji emlitestol.
    # RESENDGATE826: csak a TENYLEGES kuldes (POST/PUT/... vagy torzs) akad
    # fenn; a read-only GET/HEAD lekerdezes atmegy; a nem-donthato metodus
    # tovabbra is fail-closed.
    if _CURLISH.match(prog) and any(_RESEND_TARGET.match(t) for t in rest):
        return _curl_resend_verdict(prog, rest) != "read"
    if _HTTP_CLIENT.match(prog):
        # MAILURLFILE1118: the words a URL file of the client adds are judged with the line's own
        alternatives, undecidable = _url_file_words(prog, rest)
        if undecidable and _url_file_marker():
            return True
        if any(_inline_mail_api_sends(prog, words) for words in alternatives):
            return True
    return False


# MAILCURLSEND1118: an HTTP mail API send written inline on the command line (curl, wget, httpie, xh) is judged like
# the same send in a script. Each URL word of the client (not an option's value, not a word with a space; `--url=`
# read) is split into host, path and query; the host is normalised (userinfo and port cut, lower case, trailing dots
# cut), a `Host:` header naming a mail API host stands for a literal host that is none, and the path is normalised
# (%-escapes decoded once, empty and `.` segments dropped, `..` resolved).
# - A literal host of a mail-only API (_MAIL_API_HOSTS) inverts the default: only a known read passes, i.e. a GET or
#   HEAD without a body (_curl_resend_verdict == "read") on a literal path of that provider's API (its read pattern).
#   Every other request there is a send: a POST, PUT, PATCH or DELETE on any path (a batch endpoint too), an undecidable
#   method (httpie, xh, a variable, a config file), a path holding a variable or a substitution, a URL glob ({ or [).
# - Microsoft Graph is not mail-only (calendar, files, chats): there only its send paths are a send, as in a script.
# - A host that is not literal (a variable, a substitution) cannot be told: the provider send paths alone decide
#   (_MAIL_API_HOSTS send pattern on the path after it), and a non-literal URL word while the whole line carries a
#   mail-only API host counts too; either is a send unless the request is a plain read (GET or HEAD, no body).
# - A literal host that is no mail API host (localhost, another API, an IP without a Host header) is no send here.
# The Resend rule above keeps its own method verdict on its host for curl, wget and http. A URL the line only names in
# a file (curl -K, wget -i) is read in by _url_file_words (MAILURLFILE1118). Mirrored in email-send-gate.mjs
# (inlineMailApiSends); the `inline` cases of mail-api-send-cases.json bind the two twins.
# CURLMAILAPI1118: the URL is read the way the client sends it. The host: %-escapes decoded (a %2E dot, a %3A443 port),
# the IDN dot forms and a soft hyphen, NFKC (a circled or full-width letter); a regional SendGrid host is SendGrid; a
# scheme followed by one, three or backslash separators. Graph's namespaced action (microsoft.graph.sendMail) is its
# short name. Option values are per client (wget -H, httpie --json take none). A curl glob in the scheme, host or path that
# expands onto a mail-only API host (or a Graph send path) is a send; an invalid glob or one past 64 URLs is judged as
# written (stated limit). The `CURLMAILAPI1118` cases of send-invocation-cases.json bind the two twins.
_HTTP_CLIENT = re.compile(r"^(?:curl|wget|https?|xhs?)$", re.I)
# (provider, host pattern on the normalised host, path prefix a shared host needs, read pattern, send pattern)
_SEG = r"(?:/[^/]+)"
_MAIL_API_HOSTS = (
    ("gmail", re.compile(r"gmail\.googleapis\.com"), None,
     re.compile(r"^/gmail/v1/users/[^/]+" + _SEG + r"*$"),
     re.compile(r"/users/[^/]+/(?:messages|drafts)/send$|/batch/gmail(?:/v1)?$")),
    ("gmail", re.compile(r"(?:www\.)?googleapis\.com"), re.compile(r"^/(?:upload/|batch/)?gmail(?:/|$)"),
     re.compile(r"^/gmail/v1/users/[^/]+" + _SEG + r"*$"),
     re.compile(r"/users/[^/]+/(?:messages|drafts)/send$|/batch/gmail(?:/v1)?$")),
    ("resend", re.compile(r"api\.resend\.com"), None, re.compile(r"^" + _SEG + r"+$"), re.compile(r"/emails(?:/batch)?$")),
    ("sendgrid", re.compile(r"api(?:\.[a-z0-9-]+)?\.sendgrid\.com"), None, re.compile(r"^/v3" + _SEG + r"*$"), re.compile(r"/v3/mail/send$")),
    ("mailgun", re.compile(r"(?:[a-z0-9-]+\.)*mailgun\.net"), None, re.compile(r"^/v[345]" + _SEG + r"*$"),
     re.compile(r"/v3/[^/]+/messages(?:\.mime)?$")),
    ("postmark", re.compile(r"api\.postmarkapp\.com"), None, re.compile(r"^" + _SEG + r"+$"),
     re.compile(r"/email(?:/batch|/withTemplate|/batchWithTemplates)?$")),
    ("ses", re.compile(r"email(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com"), None, re.compile(r"^/v2/email" + _SEG + r"*$"),
     re.compile(r"/v2/email/outbound-(?:bulk-)?emails$")),
    ("mailjet", re.compile(r"api\.mailjet\.com"), None, re.compile(r"^/v3(?:\.1)?" + _SEG + r"*$"),
     re.compile(r"/v3(?:\.1)?/send$")),
    ("brevo", re.compile(r"api\.(?:brevo|sendinblue)\.com"), None, re.compile(r"^/v3" + _SEG + r"*$"),
     re.compile(r"/v3/smtp/email$")),
)
_GRAPH_HOST = re.compile(_GRAPH_HOSTS)
_GRAPH_SEND_PATH = re.compile(r"/(?:me|users/[^/]+)/(?:microsoft\.graph\.)?(?:sendMail|messages/[^/]+/(?:microsoft\.graph\.)?"
                              r"(?:send|reply|replyAll|forward))$", re.I)
# the line carries a mail-only API host (Graph is not one)
_MAIL_API_HOST = re.compile(r"gmail\.googleapis\.com|googleapis\.com(?::[0-9]+)?/(?:upload/|batch/)?gmail(?:/|\b)|api\.resend\.com"
                            r"|api\.(?:[a-z0-9-]+\.)?sendgrid\.com|mailgun\.net|api\.postmarkapp\.com|email(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com"
                            r"|api\.mailjet\.com|api\.(?:brevo|sendinblue)\.com", re.I)
_URL_WORD = re.compile(r"^(?:((?:[Hh][Tt][Tt][Pp][Ss]?(?=:[/\\]))|(?:[A-Za-z][A-Za-z0-9+.-]*(?=://))):[/\\]+)?"
                       r"([^/?#]*)([^?#]*)(.*)$", re.S)
_URL_START = re.compile(r"[Hh][Tt][Tt][Pp][Ss]?:[/\\]|[A-Za-z][A-Za-z0-9+.-]*://|[$`]")
_HOST_HEADER = re.compile(r"^\s*host\s*:\s*(\S+)", re.I)
_URL_VALUE_SHORT = frozenset("AbcCdDeEFHKmoQrTuUwxXYyz")   # CURLMAILAPI1118: -O and -a take no value (man curl)
_URL_VALUE_LONG = frozenset((
    "--header", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--json", "--form",
    "--form-string", "--upload-file", "--user", "--output", "--output-document", "--user-agent", "--referer",
    "--cookie", "--cookie-jar", "--config", "--write-out", "--max-time", "--connect-timeout", "--request",
    "--method", "--oauth2-bearer", "--proxy", "--cacert", "--cert", "--key", "--post-data", "--post-file",
    "--body-data", "--body-file", "--auth", "--password", "--http-user", "--http-password"))
_LINE_MAIL_HOST = [False]   # set per top-level is_send_invocation call from the WHOLE command line
# CURLMAILAPI1118: options that take a value differ per client. wget -H (span hosts) and --proxy take none, httpie and xh
# --json / --form take none: the shared curl list skipped the URL after them. An unknown flag takes no value here, so
# the word after it stays a URL candidate (the fail-closed direction).
_WGET_VALUE_SHORT = frozenset("oaeiBtOTwQPUlARDIXn")
_WGET_VALUE_LONG = frozenset((
    "--output-document", "--output-file", "--append-output", "--post-data", "--post-file", "--body-data", "--body-file",
    "--input-file", "--directory-prefix", "--tries", "--timeout", "--wait", "--execute", "--base", "--header",
    "--user-agent", "--method", "--referer", "--user", "--password", "--http-user", "--http-password", "--load-cookies",
    "--save-cookies", "--ca-certificate", "--certificate", "--private-key"))
_HTTPIE_VALUE_SHORT = frozenset("aAops")
_HTTPIE_VALUE_LONG = frozenset((
    "--auth", "--auth-type", "--output", "--print", "--pretty", "--style", "--session", "--session-read-only",
    "--timeout", "--max-redirects", "--cert", "--cert-key", "--verify", "--proxy", "--format-options",
    "--response-charset", "--response-mime", "--boundary", "--ssl", "--ciphers", "--default-scheme"))
# MAILURLFILE1118: a mail marker for a URL file that cannot be read and for an unparseable command: a mail-only API host
# or a Microsoft Graph host (of any cloud) anywhere in the text
_MAIL_MARKER = re.compile(_MAIL_API_HOST.pattern + "|" + _GRAPH_HOSTS, re.I)
_LINE_CTX = [None, []]   # MAILURLFILE1118: the cwd of the top-level is_send_invocation call and every text it judged


def _option_value_word(prev: str, prog: str = "curl") -> bool:
    """the word after `prev` is that option's value (a header, a body, a user, an output file), not a URL.
    CURLMAILAPI1118: for wget, httpie and xh a word is a value only when BOTH the shared (curl) list and the client's own
    list say so: the client's list only takes words back from the value side (wget -H, httpie --json), it never skips a
    word the shared list reads as a URL candidate."""
    p = (prog or "curl").lower()
    shared = _value_word_in(prev, _URL_VALUE_LONG, _URL_VALUE_SHORT)
    if p == "wget":
        return shared and _value_word_in(prev, _WGET_VALUE_LONG, _WGET_VALUE_SHORT)
    if _HTTPIE.match(p):
        return shared and _value_word_in(prev, _HTTPIE_VALUE_LONG, _HTTPIE_VALUE_SHORT)
    return shared


def _value_word_in(prev: str, longs, shorts) -> bool:
    if prev.startswith("--"):
        return prev in longs
    if len(prev) < 2 or not prev.startswith("-"):
        return False
    # a short cluster: the first letter that takes a value takes the rest of the word (-XPOST) or, last, the next word
    k = next((j for j, ch in enumerate(prev[1:], 1) if ch in shorts), None)
    return k == len(prev) - 1


def _norm_host(auth: str) -> str:
    """CURLMAILAPI1118: the host as the client resolves it: %-escapes decoded (a %2E dot, a %3A443 port), userinfo and
    port cut, the IDN dot forms (U+3002, U+FF0E, U+FF61) a dot, a soft hyphen dropped, NFKC (a circled or full-width
    letter), lower case, trailing dots cut; blanks around the host trimmed (EVALXARGSMAIL1126, Revizor M3)"""
    host = re.sub(r"%([0-9A-Fa-f]{2})", lambda m: chr(int(m.group(1), 16)), auth)
    host = re.sub("[\u3002\uff0e\uff61]", ".", host).replace("\u00ad", "")
    host = unicodedata.normalize("NFKC", host)
    return re.sub(r":[0-9]*$", "", host.rsplit("@", 1)[-1].strip()).lower().rstrip(".")


_GLOB_LIMIT = 64


def _curl_glob_expand(t: str):
    """CURLMAILAPI1118: ("ok", urls) with the URLs a curl glob ({a,b}, [a-c], [1-3], [1-9:2]) stands for; ("bad", None)
    when it is no valid curl glob (curl refuses the URL, or sends it literally with -g); ("big", None) past the limit.
    An IPv6-shaped bracket ([::1]) is kept as it stands."""
    parts, i, n = [[""]], 0, len(t)
    while i < n:
        ch = t[i]
        if ch == "{":
            j = t.find("}", i)
            if j < 0:
                return "bad", None
            parts.append(t[i + 1:j].split(","))
            i = j + 1
            continue
        if ch == "[":
            j = t.find("]", i)
            if j < 0:
                return "bad", None
            inner = t[i + 1:j]
            if ":" in inner and re.fullmatch(r"[0-9A-Fa-f:.]*", inner):
                parts.append([t[i:j + 1]])
                i = j + 1
                continue
            m = re.fullmatch(r"([0-9]+)-([0-9]+)|([A-Za-z])-([A-Za-z])", inner.split(":", 1)[0])
            if not m:
                return "bad", None
            lo, hi = (int(m.group(1)), int(m.group(2))) if m.group(1) is not None else (ord(m.group(3)), ord(m.group(4)))
            if hi < lo:
                return "bad", None
            if hi - lo >= _GLOB_LIMIT:
                return "big", None
            parts.append([str(x) for x in range(lo, hi + 1)] if m.group(1) is not None else [chr(x) for x in range(lo, hi + 1)])
            i = j + 1
            continue
        parts.append([ch])
        i += 1
    urls = [""]
    for alts in parts:
        urls = [u + a for u in urls for a in alts]
        if len(urls) > _GLOB_LIMIT:
            return "big", None
    return "ok", urls


def _glob_mail_host(u: str) -> bool:
    """CURLMAILAPI1118: a curl glob in the scheme, host or path of URL word `u` (the query cannot change where it goes)
    whose expansion reaches a mail-only API host, or a Graph host on a send path. A glob that reaches one is a send
    there, as a glob on a literal mail API host always was. A glob that is no valid curl glob, or one past the limit,
    is judged as the literal text (stated limit)."""
    head = re.split(r"[?#]", u, maxsplit=1)[0]
    if not re.search(r"[{\[]", re.sub(r"\[[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*\]", "", head)):
        return False
    status, alts = _curl_glob_expand(head)
    if status != "ok":
        return False
    for a in alts:
        scheme, auth, path, _query = _URL_WORD.match(a).groups()
        if _nonliteral_value(auth):
            continue
        host, npath = _norm_host(auth), _norm_path(path)
        if _mail_api_provider(host, npath) is not None:
            return True
        if _GRAPH_HOST.fullmatch(host) and _GRAPH_SEND_PATH.search(npath):
            return True
    return False


def _norm_path(path: str) -> str:
    """%-escapes decoded once, empty and `.` segments dropped, `..` resolved"""
    path = re.sub(r"%([0-9A-Fa-f]{2})", lambda m: chr(int(m.group(1), 16)), path)
    segs = []
    for s in path.split("/"):
        if s == "..":
            if segs:
                segs.pop()
        elif s not in ("", "."):
            segs.append(s)
    return "/" + "/".join(segs)


def _mail_api_provider(host: str, path: str):
    """(read pattern, send pattern) of the mail-only API on this normalised host and path, or None"""
    for _name, host_rx, gate, read, send in _MAIL_API_HOSTS:
        if host_rx.fullmatch(host) and (gate is None or gate.match(path)):
            return read, send
    return None


def _host_header(rest):
    """the normalised host of a `Host:` header option, or None"""
    for i, t in enumerate(rest):
        val = None
        if t in ("-H", "--header") and i + 1 < len(rest):
            val = rest[i + 1]
        elif t.startswith("--header="):
            val = t[len("--header="):]
        elif t.startswith("-H") and len(t) > 2:
            val = t[2:]
        m = _HOST_HEADER.match(val) if val is not None else None
        if m:
            return _norm_host(m.group(1))
    return None


def _inline_mail_api_sends(prog, rest) -> bool:
    plain_read = _curl_resend_verdict(prog, rest) == "read"
    host_header = _host_header(rest)
    cannot_tell = False
    for i, t in enumerate(rest):
        if i and _option_value_word(rest[i - 1], prog):
            continue
        u = t[len("--url="):] if t.startswith("--url=") else t
        if re.search(r"\s", u) and not _URL_START.match(u):
            continue   # a header or a sentence; a URL or a variable word may hold a substitution with a space
        if _glob_mail_host(u):
            return True
        scheme, auth, path, query = _URL_WORD.match(u).groups()
        npath = _norm_path(path)
        if _nonliteral_value(auth):
            if (scheme or u.startswith(("$", "`"))) and (
                    _LINE_MAIL_HOST[0] or _GRAPH_SEND_PATH.search(npath)
                    or any(send.search(npath) for *_x, send in _MAIL_API_HOSTS)):
                cannot_tell = True
            continue
        host = _norm_host(auth)
        if _GRAPH_HOST.fullmatch(host):
            if _nonliteral_value(path) or "{" in path or "[" in path:
                cannot_tell = True
            elif _GRAPH_SEND_PATH.search(npath):
                return True
            continue
        provider = _mail_api_provider(host, npath)
        if provider is None and host_header and scheme:
            provider = _mail_api_provider(host_header, npath)
        if provider is None:
            continue
        read, _send = provider
        if (not plain_read or _nonliteral_value(path) or re.search(r"[{\[]", path + query)
                or not read.match(npath)):
            return True
    return cannot_tell and not plain_read


# MAILURLFILE1118: the URL (and the method, headers and body) of a request may come from a FILE the line only names: a
# curl config file (-K FILE, --config FILE, --config=FILE, a K ending a short cluster or with the file glued on) or a
# wget input file (-i FILE, --input-file FILE, --input-file=FILE, the same short forms). The file is read and its words
# join the client's own, so the inline rule above judges the request as if the line held them: a curl config line
# `name value`, `name = value` or `name: value` (the name with or without its dashes, a double-quoted value with its
# backslash escapes, `#` comments) is the option and its value, a wget input file is one URL per line. A mail-only
# API host in the file counts as one in the line. The file is looked up like a script: absolute, `~`, or relative
# under the cwd and every literal `cd DIR` of the line; each readable candidate is judged on its own. When some file
# cannot be read, the line as written is judged too (its URL-file option undecidable), as before this rule.
# Cannot tell: the file is stdin (`-` with no `< FILE` redirect naming it: a pipe, a heredoc), a variable, a URL, a
# process substitution, not a regular file, missing, unreadable or too large, an HTML input (wget --force-html), a
# config that names another config, or a relative file after a `cd` that cannot be resolved. That is a send ONLY when
# the line carries a mail marker (_MAIL_MARKER, the file's text included); without one it passes, so a config that
# only holds an auth header next to another API's URL keeps working. Stated limits (class level): a config the client
# reads on its own (a default rc file), a long option abbreviation, and wget's own rc commands are not read. Mirrored
# in email-send-gate.mjs (urlFileWords); the `url_file` cases of mail-api-send-cases.json bind the two twins.
_WGET_VALUE_SHORT = frozenset("oaeiBtOTwQPUlARDIXn")   # wget's short options that take a value (-n takes its letter)
_URL_FILE_ALTERNATIVES = 16


def _url_file_split(prog, rest):
    """(the client's words without its URL-file options, the files they name; None for a missing operand)"""
    short, long_ = ("K", "--config") if prog == "curl" else ("i", "--input-file")
    values = _URL_VALUE_SHORT if prog == "curl" else _WGET_VALUE_SHORT
    words, files = [], []
    i = 0
    while i < len(rest):
        t = rest[i]
        nxt = rest[i + 1] if i + 1 < len(rest) else None
        if t == long_:
            files.append(nxt)
            i += 2
            continue
        if t.startswith(long_ + "="):
            files.append(t[len(long_) + 1:])
            i += 1
            continue
        k = next((j for j, ch in enumerate(t[1:], 1) if ch in values), None) if re.match(r"^-[^-]", t) else None
        if k is not None and t[k] == short:
            if k > 1:
                words.append(t[:k])
            if t[k + 1:]:
                files.append(t[k + 1:])
                i += 1
            else:
                files.append(nxt)
                i += 2
            continue
        words.append(t)
        i += 1
    return words, files


def _curl_config_words(text):
    """a curl config file as command-line words"""
    words = []
    for line in re.split(r"\r\n|\r|\n", text):
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        name, val = re.match(r"([^\s=:]+)[\s=:]*(.*)$", s, re.S).groups()
        words.append(name if name.startswith("-") else "--" + name)
        if val.startswith('"'):
            out, i = [], 1
            while i < len(val) and val[i] != '"':
                if val[i] == "\\" and i + 1 < len(val):
                    out.append({"t": "\t", "n": "\n", "r": "\r", "v": "\v"}.get(val[i + 1], val[i + 1]))
                    i += 2
                else:
                    out.append(val[i])
                    i += 1
            words.append("".join(out))
        elif val:
            words.append(val.split()[0])
    return words


def _stdin_file(words):
    """the file a `< FILE` redirect among the words names, or None"""
    for i, t in enumerate(words):
        if t == "<" and i + 1 < len(words):
            return words[i + 1]
        if t.startswith("<") and len(t) > 1 and t[1] not in "<(&":
            return t[1:]
    return None


def _wget_force_html(words):
    for t in words:
        if t == "--force-html":
            return True
        if re.match(r"^-[^-]", t):
            k = next((j for j, ch in enumerate(t[1:], 1) if ch in _WGET_VALUE_SHORT), len(t))
            if "F" in t[1:k]:
                return True
    return False


def _url_file_bodies(f):
    """(the readable texts the file operand can name, undecidable)"""
    if f is None or f == "-" or f.startswith(("<", "(")) or _nonliteral_value(f) or _URL_START.match(f):
        return [], True
    cwd = _LINE_CTX[0]
    if not isinstance(cwd, str):
        try:
            cwd = os.getcwd()
        except OSError:
            cwd = None
    words = []
    for text in _LINE_CTX[1]:
        try:
            words += [w for toks in _segments_tokens(text) for w in toks]
        except ValueError:
            pass
    words = _with_env_chdir(words)
    bodies, undecidable = [], False
    for p in _resolve_script_paths(f, cwd, words):
        body = _read_script_head(p) if os.path.isfile(p) else None
        if body is not None:
            bodies.append(body)
            undecidable = undecidable or len(body.encode("utf-8", "replace")) >= _SCRIPT_READ_LIMIT
    relative = not (os.path.isabs(f) or f == "~" or f.startswith("~/"))
    return bodies, undecidable or not bodies or (relative and _cd_bases(cwd, words)[1])


def _url_file_words(prog, rest):
    """(alternatives, undecidable): the client's words as written, and with every URL file read in"""
    p = _basename(prog).lower()
    if p not in ("curl", "wget"):
        return [rest], False
    words, files = _url_file_split(p, rest)
    if not files:
        return [rest], False
    alternatives, undecidable = [words], False
    for f in files:
        bodies, undec = _url_file_bodies(_stdin_file(words) if f == "-" else f)
        undecidable = undecidable or undec
        if not bodies:
            continue
        added = []
        for body in bodies:
            if _MAIL_API_HOST.search(body):
                _LINE_MAIL_HOST[0] = True
                _LINE_CTX[1].append(body)
            if p == "curl":
                fw, nested = _url_file_split(p, _curl_config_words(body))
                undecidable = undecidable or bool(nested)
            elif _wget_force_html(words):
                fw, undecidable = [], True
            else:
                fw = [ln.strip() for ln in re.split(r"\r\n|\r|\n", body) if ln.strip()]
            added += [a + fw for a in alternatives]
        undecidable = undecidable or len(added) > _URL_FILE_ALTERNATIVES   # a cut alternative is not judged
        alternatives = added[:_URL_FILE_ALTERNATIVES]
    # a file that cannot be read keeps the line as written in play too (its URL-file option is undecidable there)
    return ([rest] if undecidable else []) + alternatives, undecidable


def _url_file_marker() -> bool:
    return _LINE_MAIL_HOST[0] or any(_MAIL_MARKER.search(t) for t in _LINE_CTX[1])


def wrapper_depth_hit(cmd: str) -> bool:
    """True when some segment is still a wrapper at the depth bound, so it was
    counted as a send without the real command being seen (HEADDEPTH924). The
    gate uses it to say WHY it blocks: "I could not audit the letter" is the
    wrong reason for `nohup x9 git status` (Marveen, #1522 review)."""
    # Only when the depth bound is the WHOLE reason: if a visible segment is a
    # send on its own (`sendmail x; sudo x9 true`), that send is the reason,
    # and the ordinary wording must stay (Samu, #1523 review).
    try:
        segments = _segments_tokens(cmd)
    except ValueError:
        return False
    heads = [h for toks in segments for h in _command_heads(toks)]
    return any(h is None for h in heads) and not any(
        h is not None and _head_is_send(h, 0) for h in heads)


# Issue #1853, the heredoc form: the segmenter drops every heredoc BODY (it is data
# to the shell), but when the command that opens it is an interpreter
# (`python3 - <<'PY'`, `node <<EOF`) the body IS the program, and a send in it went
# unseen. The opening line is read up to its `<<`; when its last command word there
# is python/node-ish, the body is judged with the -c / -e code rule. A heuristic
# of the same naive class as the -c rule (see the boundary note above).
# NARROWED (Geri's #1855 review, a 14-day replay: 1 real catch, 17 false): inside a heredoc
# body the program is mostly PROSE that a script writes (an hourly report whose text held a
# card id with SENDMAIL in it, next to `subprocess`). So the exec + sender-literal half of the
# code rule takes the literal here only as a lowercase, QUOTED command word: a string that
# starts with sendmail/msmtp/swaks or ends a path in send.py, as an argv item or an os.system
# command is written. The real catch (`['python3', '.../send.py', '--to', ...]`) keeps it.
# Development heredocs that patch or test the gates, and mention `import send` in a string,
# still hit the module rule: that is the price of a naive rule, accepted.
# NOT COVERED, named so nobody counts them as covered: a program the classifier never reads --
# `python3 /tmp/x.py`, `python3 < /tmp/x.py`, `cat /tmp/x.py | python3 -`, and
# `python3 -c "exec(open('/tmp/x.py').read())"`; also a here-string fed to an interpreter
# (`python3 <<<'import send'`) and a CommonJS destructuring rename of the Graph sender
# (`const { sendMail: s } = require(...)`).
# A heredoc fed to a SHELL (`bash <<EOF`, `sh -s <<EOF`) is a shell program: its body is
# judged with this classifier itself, one level deeper (Geri/Samu, #1855).
# WRITTEN, THEN RUN IN THE SAME COMMAND (Samu/Geri, #1855: two of the three real gate-passing
# sends in the sample had this shape): `cat > $S/x.py <<'EOF' ... EOF; python3 $S/x.py`. When a
# heredoc writes a file (`cat > P <<TAG` or `cat <<TAG > P`) and the same command runs an
# interpreter or a shell on the same path token P, the body is judged as if it had been fed to
# that program directly. The match is by the exact token: `./x.py` and `x.py` are different. A
# file written by one Bash call and run by ANOTHER stays out of reach (named above).
# PIPED (Samu/Geri, #1855): `cat <<'EOF' | bash` or `| python3 -` hands the body to the
# program through the pipe on the heredoc's opening line, and it is judged the same way.
_HEREDOC_SENDER_ARGV = re.compile(r"""['"](?:[^'"\s]*/)?(?:sendmail|msmtp|swaks|send\.py)(?=['"\s])""")


def _heredoc_body_sends(body: str, lang=None) -> bool:
    masked = _mask_prose_literals(body, lang)
    if _CODE_SEND.search(masked) or _CODE_SEND_MODULE.search(masked):
        return True
    return bool(_CODE_EXECISH.search(masked) and _HEREDOC_SENDER_ARGV.search(body))


def _lang_of(prog: str):
    """The masking language of an interpreter (MAILGATEHEREDOCFP1027): python, a JS runtime, else none."""
    prog = _basename(prog)
    if _PYTHON.match(prog):
        return "py"
    return "js" if _NODEISH.match(prog) else None


_HEREDOC_SHELL = re.compile(r"(?:^|[\s;&|(])(?:\S*/)?(?:bash|sh|zsh|dash)\b[^\n<]*$", re.I)
_HEREDOC_INTERP = re.compile(
    r"(?:^|[\s;&|(])(?:\S*/)?(python3?(?:\.\d+)?|node|tsx|ts-node|deno|bun)\b[^\n<]*$", re.I
)


_HEREDOC_PIPE = re.compile(r"\|\s*(?:\S*/)?(python3?(?:\.\d+)?|node|tsx|ts-node|deno|bun|bash|sh|zsh|dash)\b", re.I)
_HEREDOC_REDIRECT = re.compile(r"(?:^|[\s;&|(])(?:cat|tee)\b[^\n]*?(?:>>?|\btee(?:\s+-a)?)\s*(['\"]?)([^\s'\"<>;&|]+)\1")


def _written_then_run(cmd: str, written: dict, depth: int) -> bool:
    """A heredoc body written to a file that the same command then runs (see the note above)."""
    if not written:
        return False
    try:
        segments = _segments_tokens(cmd)
    except ValueError:
        return False
    for toks in segments:
        for head in _command_heads(toks):
            if not head:
                continue
            prog = _basename(head[0])
            args = [t for t in head[1:] if not t.startswith("-")]
            if prog.lower() == "npx" and args:
                args = args[1:]  # npx <runner> <file>
            if not args or args[0] not in written:
                continue
            body = written[args[0]]
            if (_PYTHON.match(prog) or _NODEISH.match(prog)) and _heredoc_body_sends(body, _lang_of(prog)):
                return True
            if _WRAPPER_SHELL.match(prog) and depth < 3 and is_send_invocation(body, _depth=depth + 1):
                return True
    return False


def _heredoc_program_sends(cmd: str, depth: int = 0) -> bool:
    written = {}
    for m in _heredoc_matches(cmd):
        opener = cmd[cmd.rfind("\n", 0, m.start()) + 1:m.start()] + m.group(1)
        w = _HEREDOC_REDIRECT.search(opener)
        if w:
            written[w.group(2)] = cmd[m.end(1) + 1:m.end() - len(m.group(2))]
        piped = _HEREDOC_PIPE.search(m.group(1))
        if piped:
            pbody = cmd[m.end(1) + 1:m.end() - len(m.group(2))]
            if _WRAPPER_SHELL.match(piped.group(1)):
                if depth < 3 and is_send_invocation(pbody, _depth=depth + 1):
                    return True
            elif _heredoc_body_sends(pbody, _lang_of(piped.group(1))):
                return True
        line_start = cmd.rfind("\n", 0, m.start()) + 1
        head = cmd[line_start:m.start()]
        body = cmd[m.end(1) + 1:m.end() - len(m.group(2))]
        interp = _HEREDOC_INTERP.search(head)
        if interp:
            if _heredoc_body_sends(body, _lang_of(interp.group(1))):
                return True
        elif _HEREDOC_SHELL.search(head) and depth < 3:
            if is_send_invocation(body, _depth=depth + 1):
                return True
    return _written_then_run(cmd, written, depth)


def _words_mail_host(cmd: str) -> bool:
    """EVALXARGSMAIL1126: a mail-only API host in a shell word of the line once quotes are resolved
    (X=https://api.re''send.com/emails), which the raw text does not show"""
    try:
        return any(_MAIL_API_HOST.search(w) for seg in _segments_tokens(cmd) for w in seg)
    except ValueError:
        return False


def is_send_invocation(cmd: str, _depth: int = 0, cwd=None) -> bool:
    # ANSICQUOTE1127 (card 41df3b8a, Revizor 5788 M1): the tokenizers read a bash $'...' string as a plain '...' one, so a
    # backslash-escaped quote inside it (`$'a\'b'`) ended the quote early (the rest of the line became quoted and a
    # newline, `;` or `&&` before a send was swallowed), and in `echo $'a\' # ' ; P` the quote ended before a `#` that
    # bash reads inside the string, so the send after it became a comment. The command is judged in three readings: as
    # written (the reading so far: dash and a quoted heredoc body read $' as a plain quote) and with every unquoted
    # $'...' as the single-quoted text bash makes of it (_decode_ansi_c, and _decode_ansi_c_sh, which skips comments and
    # heredoc bodies as bash does). It is a send when ANY reading sends, and the line state below is the strictest of
    # them, so no command judged a send before passes now. A command with a $' and a send mark is a send outright
    # (_ansi_c_send_mark, round 4). Twin: isSendInvocation.
    # Revizor 5852 J2: the plain decoding stays a reading of its own next to the shell-scanning one, so a form the
    # scanner reads unlike bash is still judged as the first round judged it
    plain = tuple(dict.fromkeys((cmd, _decode_ansi_c(cmd), _decode_ansi_c_sh(cmd))))
    extras = tuple(dict.fromkeys(x for p in plain for x in _extra_readings(p)))
    texts = tuple(dict.fromkeys(plain + extras))
    # MAILURLFILE1118: cwd is where a relative URL file of an HTTP client is looked up (default: this process's)
    if _depth == 0:
        _LINE_CTX[:] = [cwd, []]
    _LINE_CTX[1].extend(texts)
    # FLEETTOFLAG1025 v4: the fleet-agent exception is decided on the WHOLE line; a wrapper body (depth > 0) can only tighten it.
    # A module-level flag is enough: the hook is one process per tool call, and the evaluation is single-threaded.
    _LINE_EXEMPT_OK[0] = (_depth == 0 or _LINE_EXEMPT_OK[0]) and all(_line_clean(t) for t in texts)
    _LINE_MAIL_HOST[0] = (_depth > 0 and _LINE_MAIL_HOST[0]) or any(
        bool(_MAIL_API_HOST.search(t)) or _words_mail_host(t) for t in texts)   # MAILCURLSEND1118
    if _ansi_c_send_mark(cmd):
        return True
    for bare in _ansi_c_bares(cmd):
        if bare not in texts:
            _LINE_CTX[1].append(bare)
            _LINE_EXEMPT_OK[0] = _LINE_EXEMPT_OK[0] and _line_clean(bare)
            texts = texts + (bare,)
    if any(_reading_sends(t, _depth, fallback=t in plain or t not in extras) for t in texts):
        return True
    # KNOWNLIMITS1127 (M1): a $( ) or `...` inside double quotes runs too; its body is judged like a -c program
    if _depth < _SHELL_C_DEPTH and any(_program_sends(x, _depth + 1) for b in _subst_bodies(plain)
                                       for x in dict.fromkeys((b, _undo_dquote_escapes(b)))):
        return True
    return _dynamic_head_mark(texts)


# ANSICQUOTE1127 round 4 (Revizor 5858 J3 and its structural note, Marveen 5862): three review rounds showed that a
# reading of where a $'...' string ends can be wrong in more than one way at once (a quote in a comment or heredoc
# body, an arithmetic `<<`, a `(` inside ${...}), and then every reading misses the send. So a command with a $' in
# it is a send, whatever the readings say, when it also carries a send mark anywhere in its text: a mail host or
# sender literal (_depth_send_mark, the pattern both twins already use past the depth bound), an address flag
# (--to / --cc / --bcc or an argparse prefix of one) or an e-mail address, the last two looked for with the quote and
# backslash characters taken out (`--t''o` is --to). This only ever adds sends. Twin: ansiCSendMark.
_ANSI_C_ADDRESS_FLAG = re.compile(r"--(?:to?|cc?|b(?:cc?)?)(?![\w-])", re.A)
_ANSI_C_EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+", re.A)


def _ansi_c_bare(cmd: str):
    """ANSICQUOTE1127 round 5 (Revizor 5865 J4, Marveen 5870): None when the command has no bash $'...' string, even
    once its backslash-newlines are removed as bash removes them (J4 c: `$\\<newline>'...`). Otherwise the text the
    rule looks at: the backslash-newlines removed, every $'...' decoded by the plain ANSI-C rules with no quote reading
    at all (J4 a: `$'--t\\x6f'` is --to), and every quote, backslash and `#` character taken out, so no quote or
    comment reading can hide a word. Twin: ansiCBare."""
    flat = cmd.replace("\\\n", "")
    if "$'" not in flat:
        return None
    out = []
    i, n = 0, len(flat)
    while i < n:
        if flat.startswith("$'", i):
            j = i + 2
            while j < n and flat[j] != "'":
                j += 2 if flat[j] == "\\" else 1
            out.append(_ansi_c_body(flat[i + 2:min(j, n)]))
            i = j + 1
            continue
        out.append(flat[i]); i += 1
    return re.sub(r"[\"'\\#]", "", "".join(out))


def _ansi_c_bares(cmd: str) -> tuple:
    """ANSICQUOTE1127 round 5, review (Revizor 5892 J5): the decoder of _ansi_c_bare also opens a "string" at a `$'`
    bash reads as plain text (`"$'"`), and then a backslash-written mark (`--\\to`, `api.\\resend.com`) decodes into a
    tab or a carriage return. So the rule looks at two bare texts: the decoded one, and the same text NOT decoded (the
    backslash-newlines and the quote, backslash and `#` characters taken out). Empty when the command has no $'.
    Twin: ansiCBares."""
    decoded = _ansi_c_bare(cmd)
    if decoded is None:
        return ()
    plain = re.sub(r"[\"'\\#]", "", cmd.replace("\\\n", ""))
    return tuple(dict.fromkeys((decoded, plain)))


def _ansi_c_each(cmd: str) -> str:
    """ANSICQUOTE1127, Revizor 5907 J6: a `$'` bash reads as plain text (`"$'"`, a comment, a heredoc line) shifts the
    pairing of _ansi_c_bare by one, and the real $'...' word after it stays encoded. Here every $' is decoded on its
    own, up to its own closing quote, whatever came before it; the bodies joined, quote, backslash and `#` characters
    taken out. Only the mark search reads it (_ansi_c_send_mark). Twin: ansiCEach."""
    flat = cmd.replace("\\\n", "")
    each = []
    i = flat.find("$'")
    while i >= 0:
        j = i + 2
        while j < len(flat) and flat[j] != "'":
            j += 2 if flat[j] == "\\" else 1
        each.append(_ansi_c_body(flat[i + 2:min(j, len(flat))]))
        i = flat.find("$'", i + 2)
    return re.sub(r"[\"'\\#]", "", " ".join(each))


def _ansi_c_inplace(cmd: str) -> tuple:
    """KNOWNLIMITS1127 (Revizor 5919 M1, L04 / L05): the text with the $'...' words decoded IN PLACE, the pairing
    restarted at each $' occurrence (so a plain-text `$'` before it cannot shift it), the quote, backslash and `#`
    characters taken out: `s$'\\x65ndmail'` and `$'s\\x65nd'$'m\\x61il'` read `sendmail`. Only the mark search reads
    it. Twin: ansiCInplace."""
    flat = cmd.replace("\\\n", "")
    starts = [m.start() for m in re.finditer(r"\$'", flat)][:128]
    out = []
    n = len(flat)
    for k in starts:
        res, i = [flat[:k]], k
        while i < n:
            if flat.startswith("$'", i):
                j = i + 2
                while j < n and flat[j] != "'":
                    j += 2 if flat[j] == "\\" else 1
                res.append(_ansi_c_body(flat[i + 2:min(j, n)]))
                i = j + 1
                continue
            res.append(flat[i])
            i += 1
        out.append(re.sub(r"[\"'\\#]", "", "".join(res)))
    return tuple(out)


def _ansi_c_send_mark(cmd: str) -> bool:
    bares = _ansi_c_bares(cmd)
    if not bares:
        return False
    bares = bares + (_ansi_c_each(cmd),) + _ansi_c_inplace(cmd)
    # the union (Marveen 5902): the raw text and the raw text without quote and backslash characters (the round-4
    # input, c4871c2c), the text after the backslash-newlines are removed, and the bare texts
    looked = tuple(dict.fromkeys((cmd, re.sub(r"[\"'\\]", "", cmd), cmd.replace("\\\n", "")) + bares))
    return any(_depth_send_mark().search(s) for s in looked) or any(
        _ANSI_C_ADDRESS_FLAG.search(s) or _ANSI_C_EMAIL.search(s) or _OSA_BARE.search(s) for s in looked)


# KNOWNLIMITS1127 (card 2104b499): more readings of the same command, each only ADDED to the others (a send when any
# reading sends): the backslash-newlines removed (K04, a mark split by continuations), simple brace words expanded
# (K03, `--t{o,}`), the comments dropped by the develop rule (M2: the JS tokenizer knows no comment) and a `#` inside
# ${...} written escaped (M4: `${x:- # y}` is no comment, the python mask read one). Twin: extraReadings.
_BRACE_WORD = re.compile(r"([^\s'\"{}]*)\{([^\s'\"{}]*(?:,[^\s'\"{}]*)+)\}([^\s'\"]*)")


def _brace_expand(cmd: str) -> str:
    out = cmd
    for _ in range(4):
        new = _BRACE_WORD.sub(lambda m: " ".join(m.group(1) + a + m.group(3) for a in m.group(2).split(",")), out)
        if new == out:
            break
        out = new
    return out


def _remove_continuations(cmd: str) -> str:
    """a backslash-newline removed as bash removes it: outside quotes and inside double quotes, not inside single
    quotes (LINECONT1126 S29 / S51). Twin: removeContinuations."""
    out, q, i, n = [], None, 0, len(cmd)
    while i < n:
        ch = cmd[i]
        if q == "'":
            if ch == "'":
                q = None
            out.append(ch); i += 1; continue
        if ch == "\\" and i + 1 < n:
            if cmd[i + 1] == "\n":
                i += 2; continue
            out.append(cmd[i:i + 2]); i += 2; continue
        if ch == '"':
            q = None if q == '"' else '"'
        elif ch == "'" and q is None:
            q = "'"
        out.append(ch); i += 1
    return "".join(out)


def _escape_neutral(cmd: str) -> str:
    """every backslash pair outside quotes written as `__`: to bash an escaped character there never opens a quote,
    splits a word or starts a comment, and neither does `__`, so the quote and word structure stays as bash sees it while
    the develop comment rule can no longer start a comment after an escaped blank or `;`. Inside double quotes the pair
    stays (it is program text, e.g. a python -c string). Twin: escapeNeutral."""
    out, q, i, n = [], None, 0, len(cmd)
    while i < n:
        ch = cmd[i]
        if q == "'":
            if ch == "'":
                q = None
            out.append(ch); i += 1; continue
        if ch == "\\" and i + 1 < n:
            out.append("__" if q is None else cmd[i:i + 2]); i += 2; continue
        if ch == '"':
            q = None if q == '"' else '"'
        elif ch == "'" and q is None:
            q = "'"
        out.append(ch); i += 1
    return "".join(out)


def _strip_comments_bash(cmd: str, drop: bool = True) -> str:
    """bash's own comment rule (not develop's): a `#` starts a comment only at a word start, after an unescaped blank,
    newline, `;`, `&`, `|` or `(`, or after a `)` that closes a plain subshell (not $( ), <( ), >( ), =( )), and never
    inside ${...}. drop=True drops the comments; either way an unquoted `#` that starts none is written `_` (the same
    literal to bash), so the develop comment rule of the tokenizer cannot start one there. Twin: stripCommentsBash."""
    out, q, i, n = [], None, 0, len(cmd)
    parens = []
    word_start = True
    while i < n:
        ch = cmd[i]
        if q:
            if ch == "\\" and q == '"' and i + 1 < n:
                out.append(cmd[i:i + 2]); i += 2; continue
            if ch == q:
                q = None
            out.append(ch); i += 1; continue
        if ch == "\\" and i + 1 < n:
            out.append(cmd[i:i + 2]); i += 2; word_start = False; continue
        if ch in "'\"":
            q = ch; out.append(ch); i += 1; word_start = False; continue
        top = parens[-1] if parens else None
        if ch == "#" and word_start and top != "b":
            j = cmd.find("\n", i)
            j = n if j < 0 else j
            if not drop:
                out.append(cmd[i:j])
            i = j
            continue
        if ch == "#":
            out.append("_"); i += 1; word_start = False; continue
        if cmd.startswith("${", i):
            parens.append("b"); out.append("${"); i += 2; word_start = False; continue
        if top == "b":
            if ch == "}":
                parens.pop()
            out.append(ch); i += 1; word_start = False; continue
        if ch == "(":
            prev = cmd[i - 1] if i else ""
            parens.append("s" if prev == "$" else "x" if prev and prev in "<>=" else "p")
            out.append(ch); i += 1; word_start = True; continue
        if ch == ")":
            kind = parens.pop() if parens else None
            out.append(ch); i += 1; word_start = kind == "p"; continue
        out.append(ch); i += 1
        word_start = ch in " \t\n;&|"
    return "".join(out)


def _extra_readings(cmd: str) -> tuple:
    """the backslash-newlines removed, the other escapes outside quotes neutral (_escape_neutral) and every `#` that
    starts no bash comment written `_` (M4: `${x:- # y}`), then that text as it is, with its simple brace words expanded
    and with bash's comments dropped; all of it once on the command and once on _bash_pre of it."""
    out = []
    for src in dict.fromkeys((cmd, _bash_pre(cmd))):
        base = _escape_neutral(_remove_continuations(src)) if "\\" in src else src
        if "#" in base:
            base = _strip_comments_bash(base, drop=False)
        out.append(base)
        if "{" in base and "," in base:
            out.append(_brace_expand(base))
        if "#" in base:
            out.append(_strip_comments_bash(base))
    for o in [cmd] + out:   # Revizor 5994 J1: the leading redirections dropped at every command start (_LEAD_REDIR_TEXT)
        if "<" in o or ">" in o:
            out.append(_LEAD_REDIR_TEXT.sub(lambda m: m.group(1) + m.group(2), o))
    return tuple(o for o in dict.fromkeys(out) if o != cmd)


# Revizor 5994 J1: redirections before the program at a command start (`2>&1 P`, `>| f P`, `<&0 P`, `> f 2>&1 P`); the
# tokenizer cuts these at their own & or |, so they go before it. Twin: LEAD_REDIR_TEXT.
_LEAD_REDIR_TEXT = re.compile(r"(^|[;&|\n({])([ \t]*)(?:\d*(?:<<<|<<-?|<>|<&|>&|&>>?|>>|>\||[<>])[ \t]*(?:\d+|-|[^\s;&|<>(){}]+)?[ \t]*)+", re.M)


def _bash_pre(cmd: str) -> str:
    """Revizor 5927 L1-L3: the command with its heredoc bodies taken out (_HEREDOC, as the tokenizer does) and its
    comments dropped by bash's rule (_strip_comments_bash), BEFORE any other added scanner runs: an apostrophe in
    `# it's` or in a heredoc line then cannot open a quote for them. Twin: bashPre."""
    pre = _heredoc_intros(cmd, _HEREDOC_TABS_OPEN) if "<<" in cmd else cmd
    return _strip_comments_bash(pre) if "#" in pre else pre


# Revizor 5939 P2 b: a `<<-` heredoc ends at its delimiter after leading tabs; taking a body out a line early only adds
# command text, so the tabs are allowed for `<<` too in this reading


def _subst_bodies(plain) -> list:
    """KNOWNLIMITS1127: the substitution bodies bash runs that the tokenizer keeps as text: inside double quotes (M1),
    of every plain reading and of its _bash_pre, and inside an unquoted heredoc body (J14)."""
    out = []
    # F21 (Samu 49796): with the case patterns read, and with every `)` counted; a send in either reading is a send
    for read_cases in (True, False):
        for p in plain:
            for src in dict.fromkeys((p, _bash_pre(p))):
                out += _dq_subst_bodies(src, read_cases)
            out += _heredoc_subst_bodies(p, read_cases)
    return list(dict.fromkeys(out))


_HEREDOC_QUOTED = re.compile(r"<<-?\s*['\"\\]")


def _heredoc_subst_bodies(cmd: str, read_cases: bool) -> list:
    """Revizor 5927 M2 (J14): in an UNQUOTED heredoc body bash expands $( ) and `...`, so their bodies run; quotes in
    the body are plain text there. Twin: heredocSubstBodies."""
    if "<<" not in cmd:
        return []
    out = []
    for m in _heredoc_matches(cmd):
        if _HEREDOC_QUOTED.search(m.group(1)):
            continue
        body = m.group(0)[len(m.group(1)) + 1:]
        i, n = 0, len(body)
        while i < n:
            if body[i] == "\\":
                i += 2
                continue
            if body.startswith("$(", i):
                j = _dq_close_paren(body, i + 2, read_cases)
                out.append(body[i + 2:j])
                i = j + 1
                continue
            if body[i] == "`":
                j = i + 1
                while j < n and body[j] != "`":
                    j += 2 if body[j] == "\\" else 1
                out.append(body[i + 1:j])
                i = j + 1
                continue
            i += 1
    return out


# F21: twins of DQ_CASE_WORD, DQ_CMD_POS, DQ_ESAC_AFTER and dqCaseWord
_DQ_CASE_WORD = re.compile(r"(?<![^\s;&|()`])(?:case(?=\s)|(?:in|esac|\{|\})(?![^\s;&|()`]))")
_DQ_CMD_POS = re.compile(r"(?:^|[;&|({!\n)]|(?:^|[\s;&|(){}])(?:if|then|else|elif|do|while|until|time|coproc|always|\{)"
                         r"|(?:^|[\s;&|(){}])[A-Za-z_][A-Za-z0-9_]*\+?=\S*)[ \t]*\Z")
_DQ_ESAC_AFTER = re.compile(r"(?:^|[\s;&|()])(?:in|\}|fi|done|esac)\s*\Z")


def _dq_case_word(cmd: str, i: int, depth: int, cases: list) -> None:
    m = _DQ_CASE_WORD.match(cmd, i)
    if not m:
        return
    w = m.group(0)
    top = cases[-1] if cases and cases[-1]["depth"] == depth else None
    before = cmd[max(0, i - 4096):i]
    if w == "case":
        if _DQ_CMD_POS.search(before):
            cases.append({"depth": depth, "end": None, "groups": 0})
    elif top is None:
        return
    elif top["end"] is None:
        if w == "in":
            top["end"] = "esac"
        elif w == "{":
            top["end"] = "}"
    elif w == "esac":
        if top["end"] == w and (_DQ_CMD_POS.search(before) or _DQ_ESAC_AFTER.search(before)):
            cases.pop()
    elif top["end"] == "}" and w == "{":
        if _DQ_CMD_POS.search(before):
            top["groups"] += 1
    elif top["end"] == "}" and w == "}":
        top["groups"] -= 1
        if top["groups"] < 0:
            cases.pop()


def _dq_close_paren(cmd: str, i: int, read_cases: bool) -> int:
    # F21: a `)` that ends a case pattern does not end the substitution (twin: dqCloseParen)
    depth, q, n = 1, None, len(cmd)
    cases = []
    while i < n:
        ch = cmd[i]
        if q:
            if ch == "\\" and q == '"':
                i += 2
                continue
            if ch == q:
                q = None
            i += 1
            continue
        if ch == "\\":
            i += 2
            continue
        if ch in "'\"":
            q = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            while cases and cases[-1]["depth"] > depth:
                cases.pop()
            if not cases or not cases[-1]["end"] or cases[-1]["depth"] != depth:
                depth -= 1
                if depth == 0:
                    return i
        elif read_cases:
            _dq_case_word(cmd, i, depth, cases)
        i += 1
    return n


def _dq_subst_bodies(cmd: str, read_cases: bool) -> list:
    """KNOWNLIMITS1127 (M1): the bodies of the $( ) and `...` substitutions that stand inside double quotes (bash runs
    them; the tokenizers kept them as quoted text). Twin: dqSubstBodies."""
    if '"' not in cmd or ("$(" not in cmd and "`" not in cmd):
        return []
    out, q, i, n = [], None, 0, len(cmd)
    while i < n:
        ch = cmd[i]
        if q == "'":
            if ch == "'":
                q = None
            i += 1
            continue
        if ch == "\\":
            i += 2
            continue
        if q is None:
            if ch in "'\"":
                q = ch
            i += 1
            continue
        if ch == '"':
            q = None
            i += 1
            continue
        if cmd.startswith("$(", i):   # `$((` too: when it is no arithmetic, bash runs it as a substitution
            j = _dq_close_paren(cmd, i + 2, read_cases)
            out.append(cmd[i + 2:j])
            i = j + 1
            continue
        if ch == "`":
            j = i + 1
            while j < n and cmd[j] != "`":
                j += 2 if cmd[j] == "\\" else 1
            out.append(cmd[i + 1:j])
            i = j + 1
            continue
        i += 1
    return out


def _send_mark_text(s: str) -> bool:
    return bool(_depth_send_mark().search(s) or _ANSI_C_ADDRESS_FLAG.search(s) or _ANSI_C_EMAIL.search(s)
                or _OSA_BARE.search(s))


# a whole expansion as the command word: $NAME, ${...} with its brace, a $( ) / backtick substitution or the
# tokenizer's word for one (a fragment such as `${x:-a` that a misread line split off is not one)
_DYNAMIC_HEAD = re.compile(r"^(?:\$[A-Za-z_][A-Za-z_0-9]*|\$\{[^{}]*\}|\$\(|`|\$__SUBST__)")


def _dynamic_head_mark(texts) -> bool:
    """KNOWNLIMITS1127 (Marveen 5924): text made at run time cannot be read, so a command whose head is eval is a send
    when any reading also carries a send mark (_send_mark_text, also with the quote and backslash characters taken
    out), and one whose head is a variable / substitution (`$X`, `${X}`, `$(...)`, a backtick) when any reading
    carries a mail host or sender literal. Twin: dynamicHeadMark."""
    # an eval head whose words hold an expansion: any send mark; a variable / substitution head: only a mail host,
    # because a recipient flag, an address or a send.py word on an undecidable program is FLEETTOFLAG1025's call (a
    # fleet CLI in a variable with an agent name after --to stays no send)
    kinds = set()
    for t in texts:
        try:
            segs = _segments_tokens(t)
        except ValueError:
            continue
        for toks in segs:
            for h in _command_heads(toks):
                w = list(h or [])
                while w and w[0] in ("builtin", "command"):
                    w = w[1:]
                if w and w[0] == "eval" and any("$" in x or "`" in x for x in w[1:]):
                    kinds.add("eval")   # a static eval line is judged word by word (EVALXARGSMAIL1126)
                elif w and _DYNAMIC_HEAD.match(w[0]):
                    kinds.add("var")
                elif w and _WRAPPER_SHELL.match(_basename(w[0])) and any(
                        (x == "-c" or _SHELL_C_FLAG.match(x)) and k + 1 < len(w) and w[k + 1].startswith(("$", "`"))
                        for k, x in enumerate(w)):
                    kinds.add("var")   # Revizor 5927 M3 (J41): a shell -c program taken from a variable
    if not kinds:
        return False
    looked = [s for t in texts for s in (t, re.sub(r"[\"'\\]", "", t))]
    if "eval" in kinds and any(_send_mark_text(s) for s in looked):
        return True
    return any(_MAIL_MARKER.search(s) for s in looked)


def _reading_sends(cmd: str, _depth: int, fallback: bool = True) -> bool:
    """is_send_invocation for ONE reading of the command (ANSICQUOTE1127); the line state is set by the caller.
    KNOWNLIMITS1127: fallback=False for an added bash-faithful reading: when it cannot be split (an unclosed quote,
    which bash refuses too), it says nothing; the text as written keeps develop's literal fallback."""
    if _heredoc_program_sends(cmd, _depth):
        return True
    try:
        segments = _segments_tokens(cmd)
    except ValueError:
        # Parse-hiba (pl. lezaratlan idezojel): nem tudunk poziciot mondani.
        # Konzervativ visszaeses: csak akkor auditalunk, ha eros kuldes-literal
        # all a szovegben -- igy egy fura, de valodi kuldes nem csuszik at
        # neman, a tipikus belso parancsok viszont nem kapnak hamis pozitivot.
        return fallback and bool(_FALLBACK_LITERALS.search(cmd) or _MAIL_MARKER.search(cmd))   # MAILURLFILE1118: a mail host too
    if any(_segment_is_send(toks, _depth) for toks in segments):
        return True
    # the same command with every substitution as one undecidable word
    # (flatten_substitutions): the outer command keeps the word it would run
    flat = flatten_substitutions(cmd)
    if flat == cmd:
        return False
    try:
        return any(_segment_is_send(toks, _depth) for toks in _segments_tokens(flat))
    except ValueError:
        return fallback and bool(_FALLBACK_LITERALS.search(cmd) or _MAIL_MARKER.search(cmd))

# MAILGATESCRIPT1027: a mail send done by a SCRIPT FILE. is_send_invocation sees the command text only,
# so `node send-it.mjs` or `python3 notify.py` ran a mail past the main agent's approval gate. This is the
# port of scriptRunSends in email-send-gate.mjs (the sub-agent gate; see SCRIPTSENDGATE1020 there for the
# rationale and the stated limits): the script an interpreter runs is read, and it is a send when it imports
# an SMTP library or nodemailer, or names a Microsoft Graph send endpoint, itself or in one level of local
# helpers. Unlike the JS twin it is FAIL-CLOSED, because here a "send" only asks for the level check: a script
# that cannot be found or read, or is over 8 MiB (LARGESCRIPT0101), or whose path is a variable, counts as a
# send. Deliberately NOT part of is_send_invocation (the shared contract of send-invocation-cases.json);
# email-approval-gate.py calls it next to it.
_PY_MAIL_MODULE = r"(?:(?:aio)?smtplib|yagmail)"
_PY_MAIL_IMPORT = re.compile(
    r"^[ \t]*(?:import[ \t]+[^\n#]*\b" + _PY_MAIL_MODULE + r"\b|from[ \t]+" + _PY_MAIL_MODULE + r"\b[^\n]*\bimport\b)"
    r"|\bimport_module\(\s*['\"]" + _PY_MAIL_MODULE + r"['\"]",
    re.M,
)
_NODE_MAIL_MODULE = r"['\"]nodemailer['\"]"
_NODE_MAIL_IMPORT = re.compile(
    r"\brequire\s*\(\s*" + _NODE_MAIL_MODULE + r"\s*\)|^[ \t]*import\b[^\n]*" + _NODE_MAIL_MODULE
    + r"|\bimport\s*\(\s*" + _NODE_MAIL_MODULE + r"\s*\)",
    re.M,
)
# MAILGATESCRIPT1027 R2: groups: 1 = X and 2 = NAMES of `from X import NAMES`, 3 = NAMES of `import NAMES`
_PY_LOCAL_IMPORT = re.compile(
    r"^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import\b(?:[ \t]*\(?[ \t]*([\w., \t]+))?|import[ \t]+([\w., \t]+))", re.M)
_NODE_LOCAL_IMPORT = re.compile(
    # MAILGATESCRIPT1027 R1: `export ... from './x'` (an ESM re-export) loads the helper too
    # MAILGATESCRIPT1027 R2: a type-only import or export loads nothing
    r"(?:^[ \t]*export(?![ \t]+type[ \t]*(?:\{|\*|[A-Za-z_$][\w$]*[ \t]+from\b))\b[^\n]*?\bfrom\s*|\brequire\s*\(\s*|^[ \t]*import(?![ \t]+type[ \t]*(?:\{|\*|[A-Za-z_$][\w$]*[ \t]+from\b))\b[^\n]*?\bfrom\s*|^[ \t]*import\s*|\bimport\s*\(\s*)['\"](\.{1,2}/[^'\"\n]+)['\"]",
    re.M,
)
_NODE_EXTS = ("", ".js", ".mjs", ".cjs", ".ts", "/index.js", "/index.mjs", "/index.ts")
_HELPER_LIMIT = 40
_ADDRESS_FLAG = re.compile(r"^--(?:to|cc|bcc)(?:=(.*))?$", re.S)
# COPYSUBST1116: argparse takes any unambiguous prefix of a long option, so `--bc x@y` is --bcc to the program
_ADDRESS_FLAG_ABBREV = re.compile(r"^--(to?|cc?|b(?:cc?)?)(?:=(.*))?$", re.S)
_FLAT_SUBST_WORD = "$__SUBST__"  # the word flatten_substitutions puts in place of a substitution
_SCRIPT_FILE = re.compile(r"\.(?:py|mjs|cjs|js|ts)$", re.I)
_SHELL_C_FLAG = re.compile(r"^-[a-zA-Z]*c[a-zA-Z]*$")
_SCRIPT_READ_LIMIT = 1024 * 1024
# LARGESCRIPT0101: a script over _SCRIPT_READ_LIMIT is read up to here, and judged more strictly (_large_script_sends)
_LARGE_SCRIPT_LIMIT = 8 * 1024 * 1024
_SHEBANG_READ_LIMIT = 512
_SHELL_C_DEPTH = 3


def _read_script_head(path: str, limit: int = _SCRIPT_READ_LIMIT):
    """The first `limit` bytes of the file as text, or None when it cannot be read."""
    try:
        with open(path, "rb") as fh:
            return fh.read(limit).decode("utf-8", errors="replace")
    except (OSError, ValueError):
        return None


_CD_OPTIONS = ("-P", "-L", "-e", "-@")


def _cd_bases(cwd, cmd_words):
    """MAILGATESCRIPT1027 R1: (bases, undecidable): the directories a relative script may be under -- cwd, and
    every literal `cd DIR` target of the command (cumulative over chained cds, and DIR alone under cwd).
    undecidable: some `cd` names a directory that cannot be known here (a variable, `-`, `~user`, none)."""
    cwd_abs = isinstance(cwd, str) and os.path.isabs(cwd)
    cur = cwd if cwd_abs else None
    bases = [cwd] if cwd_abs else []
    undecidable = False
    i = 0
    while i < len(cmd_words):
        word = cmd_words[i]
        if word not in ("cd", "pushd"):
            i += 1
            continue
        i += 1
        # Samu 69538: pushd DIR changes the directory like cd (its -n is stepped over: a DIR read as a target only adds a
        # candidate); pushd +N / -N rotates the stack, which cannot be known here
        while i < len(cmd_words) and (cmd_words[i] in _CD_OPTIONS or (word == "pushd" and cmd_words[i] == "-n")):
            i += 1
        if i < len(cmd_words) and cmd_words[i] == "--":
            i += 1  # MAILGATESCRIPT1027 R2: `--` ends the options, the next word is DIR even when it starts with `-`
        d = cmd_words[i] if i < len(cmd_words) else None
        tilde = d is not None and (d == "~" or d.startswith("~/"))
        if (not d or d == "-" or (d.startswith("~") and not tilde) or _UNDECIDABLE_PATH.search(d)
                or (word == "pushd" and re.match(r"^[+-]\d+$", d))):
            undecidable = True
            cur = None
            continue
        if tilde:
            new = os.path.expanduser(d)
        elif os.path.isabs(d):
            new = d
        elif cur is not None:
            new = os.path.join(cur, d)
        else:
            # after an undecidable cd: where DIR is cannot be known, but DIR under the cwd is still one candidate
            if cwd_abs:
                bases.append(os.path.join(cwd, d))
            undecidable = True
            cur = None
            continue
        bases.append(new)
        if not tilde and not os.path.isabs(d) and cwd_abs:
            bases.append(os.path.join(cwd, d))
        cur = new
    return list(dict.fromkeys(os.path.normpath(b) for b in bases)), undecidable


def _relative_under_undecidable_cd(script, cwd, cmd_words) -> bool:
    """MAILGATESCRIPT1027 R1: a relative script-shaped operand and a cd that cannot be resolved."""
    if not script or os.path.isabs(script) or script == "~" or script.startswith("~/"):
        return False
    if not (_SCRIPT_FILE.search(script) or "/" in script):
        return False
    return _cd_bases(cwd, cmd_words)[1]


def _resolve_script_paths(script, cwd, cmd_words):
    """Every absolute path the script operand can name: itself when absolute, `~` expanded, a relative
    one under cwd and under every literal `cd DIR` target of the command. May be empty."""
    if not script or _UNDECIDABLE_PATH.search(script):
        return []
    p = script
    if p == "~" or p.startswith("~/"):
        p = os.path.expanduser(p)
    if os.path.isabs(p):
        return [p]
    bases = _cd_bases(cwd, cmd_words)[0]
    out = []
    for b in bases:
        c = os.path.normpath(os.path.join(b, p))
        if c not in out:
            out.append(c)
    return out


# EMAILGATEOPT1207: a JS runtime's own options, read per runtime, so the script (and every file or code string the
# runtime loads BEFORE it) is found past them; the JS twin (runtimeArgs in email-send-gate.mjs) holds the same tables,
# pinned equal by src/__tests__/email-gate-runtime-options-twin.test.ts. Before, the first word that started with `-`
# ended the search, and a script after any option ran unread. Kinds: no value (b), a value in the same word or the next
# (v), an optional value after `=` (o), a V8 value that must follow `=` (eq), code (code), -p's first operand as code
# (print, printcode), a module loaded first (pre), an env file whose NODE_OPTIONS loads more (env), a package script
# (run), a shell command (sh), a file this gate does not read that loads code (deny, denyb), the script is only parsed
# (check), every operand is a file (multi). An option outside the table cannot be read: undecidable (a send here).
def _opt_table(rows):
    m = {}
    for kind, names in rows:
        for n in names.split():
            m[n] = kind
    return m


_NODE_OPTS = _opt_table([
    ("b", """--abort-on-uncaught-exception --allow-addons --allow-child-process --allow-wasi --allow-worker
        --build-snapshot --completion-bash --cpu-prof --disable-sigusr1 --disable-wasm-trap-handler
        --disallow-code-generation-from-strings --enable-etw-stack-walking --enable-fips
        --enable-network-family-autoselection --enable-source-maps --entry-url
        --experimental-addon-modules --experimental-async-context-frame --experimental-eventsource
        --experimental-import-meta-resolve --experimental-inspector-network-resource
        --experimental-network-inspection --experimental-permission --experimental-print-required-tla
        --experimental-require-module --experimental-test-coverage --experimental-test-module-mocks
        --experimental-transform-types --experimental-vm-modules --experimental-webstorage
        --experimental-worker-inspection --expose-gc --force-context-aware --force-fips
        --force-node-api-uncaught-exceptions-policy --frozen-intrinsics --heap-prof --help
        --huge-max-old-generation-size --insecure-http-parser --interactive
        --interpreted-frames-native-stack --jitless --no-addons --no-deprecation
        --no-experimental-detect-module --no-experimental-fetch --no-experimental-global-customevent
        --no-experimental-global-navigator --no-experimental-global-webcrypto
        --no-experimental-repl-await --no-experimental-require-module --no-experimental-sqlite
        --no-experimental-strip-types --no-experimental-websocket --no-extra-info-on-fatal-exception
        --no-force-async-hooks-checks --no-global-search-paths --no-network-family-autoselection
        --no-warnings --node-memory-debug --openssl-legacy-provider --openssl-shared-config
        --pending-deprecation --permission --preserve-symlinks --preserve-symlinks-main --prof
        --prof-process --report-compact --report-exclude-env --report-exclude-network
        --report-on-fatalerror --report-on-signal --report-uncaught-exception --test-force-exit
        --test-only --test-update-snapshots --throw-deprecation --tls-max-v1.2 --tls-max-v1.3
        --tls-min-v1.0 --tls-min-v1.1 --tls-min-v1.2 --tls-min-v1.3 --trace-atomics-wait
        --trace-deprecation --trace-env --trace-env-js-stack --trace-env-native-stack --trace-exit
        --trace-promises --trace-sigint --trace-sync-io --trace-tls --trace-uncaught --trace-warnings
        --track-heap-objects --use-bundled-ca --use-env-proxy --use-openssl-ca --use-system-ca
        --v8-options --version --watch --watch-preserve-output --zero-fill-buffers
        --experimental-strip-types --experimental-detect-module --experimental-sqlite
        --experimental-websocket --experimental-fetch --experimental-repl-await --expose-internals
        --allow-natives-syntax --harmony --no-opt --trace-gc -h -i -v"""),
    ("check", "-c --check"),
    ("v", """--allow-fs-read --allow-fs-write --conditions --cpu-prof-dir --cpu-prof-interval --cpu-prof-name
        --diagnostic-dir --disable-proto --disable-warning --dns-result-order --experimental-default-type
        --experimental-sea-config --experimental-test-isolation --heap-prof-dir --heap-prof-interval
        --heap-prof-name --heapsnapshot-near-heap-limit --heapsnapshot-signal --icu-data-dir --input-type
        --inspect-port --debug-port --inspect-publish-uid --localstorage-file --max-http-header-size
        --max-old-space-size-percentage --network-family-autoselection-attempt-timeout
        --redirect-warnings --report-dir --report-directory --report-filename --report-signal
        --secure-heap --secure-heap-min --test-concurrency --test-coverage-branches
        --test-coverage-exclude --test-coverage-functions --test-coverage-include --test-coverage-lines
        --test-name-pattern --test-reporter-destination --test-shard --test-skip-pattern --test-timeout
        --title --tls-cipher-list --tls-keylog --trace-event-categories --trace-event-file-pattern
        --trace-require-module --unhandled-rejections --use-largepages --v8-pool-size --watch-kill-signal
        --watch-path -C"""),
    ("o", "--inspect --inspect-brk --inspect-wait"),
    ("eq", "--max-old-space-size --max-semi-space-size --stack-size --stack-trace-limit"),
    ("code", "-e --eval"),
    ("print", "-p --print"),
    ("printcode", "-pe"),
    ("pre", "-r --require --import --loader --experimental-loader --test-reporter"),
    ("env", "--env-file --env-file-if-exists"),
    ("run", "--run"),
    ("deny", "--experimental-config-file --snapshot-blob --build-snapshot-config --openssl-config"),
    ("denyb", "--experimental-default-config-file"),
    ("multi", "--test"),
])
_TSX_OPTS = _opt_table([
    ("b", """--abort-on-uncaught-exception --allow-addons --allow-child-process --allow-wasi --allow-worker
        --build-snapshot --completion-bash --cpu-prof --disable-sigusr1 --disable-wasm-trap-handler
        --disallow-code-generation-from-strings --enable-etw-stack-walking --enable-fips
        --enable-network-family-autoselection --enable-source-maps --entry-url
        --experimental-addon-modules --experimental-async-context-frame --experimental-eventsource
        --experimental-import-meta-resolve --experimental-inspector-network-resource
        --experimental-network-inspection --experimental-permission --experimental-print-required-tla
        --experimental-require-module --experimental-test-coverage --experimental-test-module-mocks
        --experimental-transform-types --experimental-vm-modules --experimental-webstorage
        --experimental-worker-inspection --expose-gc --force-context-aware --force-fips
        --force-node-api-uncaught-exceptions-policy --frozen-intrinsics --heap-prof --help
        --huge-max-old-generation-size --insecure-http-parser --interactive
        --interpreted-frames-native-stack --jitless --no-addons --no-deprecation
        --no-experimental-detect-module --no-experimental-fetch --no-experimental-global-customevent
        --no-experimental-global-navigator --no-experimental-global-webcrypto
        --no-experimental-repl-await --no-experimental-require-module --no-experimental-sqlite
        --no-experimental-strip-types --no-experimental-websocket --no-extra-info-on-fatal-exception
        --no-force-async-hooks-checks --no-global-search-paths --no-network-family-autoselection
        --no-warnings --node-memory-debug --openssl-legacy-provider --openssl-shared-config
        --pending-deprecation --permission --preserve-symlinks --preserve-symlinks-main --prof
        --prof-process --report-compact --report-exclude-env --report-exclude-network
        --report-on-fatalerror --report-on-signal --report-uncaught-exception --test-force-exit
        --test-only --test-update-snapshots --throw-deprecation --tls-max-v1.2 --tls-max-v1.3
        --tls-min-v1.0 --tls-min-v1.1 --tls-min-v1.2 --tls-min-v1.3 --trace-atomics-wait
        --trace-deprecation --trace-env --trace-env-js-stack --trace-env-native-stack --trace-exit
        --trace-promises --trace-sigint --trace-sync-io --trace-tls --trace-uncaught --trace-warnings
        --track-heap-objects --use-bundled-ca --use-env-proxy --use-openssl-ca --use-system-ca
        --v8-options --version --watch --watch-preserve-output --zero-fill-buffers
        --experimental-strip-types --experimental-detect-module --experimental-sqlite
        --experimental-websocket --experimental-fetch --experimental-repl-await --expose-internals
        --allow-natives-syntax --harmony --no-opt --trace-gc -h -i -v --no-cache --no-clear-screen"""),
    ("check", "-c --check"),
    ("v", """--allow-fs-read --allow-fs-write --conditions --cpu-prof-dir --cpu-prof-interval --cpu-prof-name
        --diagnostic-dir --disable-proto --disable-warning --dns-result-order --experimental-default-type
        --experimental-sea-config --experimental-test-isolation --heap-prof-dir --heap-prof-interval
        --heap-prof-name --heapsnapshot-near-heap-limit --heapsnapshot-signal --icu-data-dir --input-type
        --inspect-port --debug-port --inspect-publish-uid --localstorage-file --max-http-header-size
        --max-old-space-size-percentage --network-family-autoselection-attempt-timeout
        --redirect-warnings --report-dir --report-directory --report-filename --report-signal
        --secure-heap --secure-heap-min --test-concurrency --test-coverage-branches
        --test-coverage-exclude --test-coverage-functions --test-coverage-include --test-coverage-lines
        --test-name-pattern --test-reporter-destination --test-shard --test-skip-pattern --test-timeout
        --title --tls-cipher-list --tls-keylog --trace-event-categories --trace-event-file-pattern
        --trace-require-module --unhandled-rejections --use-largepages --v8-pool-size --watch-kill-signal
        --watch-path -C --tsconfig --include --exclude --ignore"""),
    ("o", "--inspect --inspect-brk --inspect-wait --clear-screen"),
    ("eq", "--max-old-space-size --max-semi-space-size --stack-size --stack-trace-limit"),
    ("code", "-e --eval"),
    ("print", "-p --print"),
    ("printcode", "-pe"),
    ("pre", "-r --require --import --loader --experimental-loader --test-reporter"),
    ("env", "--env-file --env-file-if-exists"),
    ("run", "--run"),
    ("deny", "--experimental-config-file --snapshot-blob --build-snapshot-config --openssl-config"),
    ("denyb", "--experimental-default-config-file"),
    ("multi", "--test"),
])
_TS_NODE_OPTS = _opt_table([
    ("b", """-h --help -v --version -i --interactive -T --transpile-only -H --compiler-host --files --pretty
        --skip-project --skip-ignore --prefer-ts-exts --log-error --esm --swc --show-config --emit
        --cwd-mode --script-mode --type-check --scope --no-experimental-repl-await -p --print"""),
    ("v", """-I --ignore -P --project -C --compiler -D --ignore-diagnostics -O --compiler-options --cwd --dir
        --scope-dir --transpiler --experimental-specifier-resolution"""),
    ("code", "-e --eval"),
    ("pre", "-r --require"),
])
_DENO_OPTS = _opt_table([
    ("b", """-A --allow-all -q --quiet --unstable --cached-only --no-remote --no-npm --no-config --no-lock
        --no-prompt --no-clear-screen --no-code-cache --use-env-proxy --cpu-prof --cpu-prof-flamegraph
        --cpu-prof-md -V --version --hide-stacktraces --parallel --clean --coverage-raw-data-only --doc
        --no-run --permit-no-files --sanitize-ops --sanitize-resources --trace-leaks -u
        --update-snapshots -p --print --hmr --open"""),
    ("o", """-h --help --check --no-check --reload -r --watch --watch-hmr --watch-exclude --node-modules-dir
        --vendor --frozen --inspect --inspect-brk --inspect-wait --env-file --allow-scripts
        --permission-set -P --coverage --fail-fast --shuffle --changed --v8-flags --ignore-env
        --ignore-read -R -W -I -N -E -S --unsafely-ignore-certificate-errors"""),
    ("v", """-c --config --import-map --cert --location --seed --ext --log-level -L --conditions --ignore
        --filter --reporter --junit-path --repeats --retry --shard --related --coverage-threshold
        --minimum-dependency-age --node-modules-linker --cpu-prof-dir --cpu-prof-interval --cpu-prof-name
        --port --host"""),
    ("ov", "--lock"),
    ("denyb", "--tunnel -t"),
    ("pre", "--preload --require --eval-file"),
    ("code", "--eval"),
])
_BUN_OPTS = _opt_table([
    ("b", """--silent --workspaces --parallel --sequential --no-exit-on-error --watch --hot --no-clear-screen
        --smol -b --bun --cpu-prof --cpu-prof-md --heap-prof --heap-prof-md --if-present --no-install
        --prefer-offline --prefer-latest --expose-gc --no-deprecation --throw-deprecation
        --zero-fill-buffers --use-system-ca --use-openssl-ca --use-bundled-ca --redis-preconnect
        --sql-preconnect --no-addons --preserve-symlinks --preserve-symlinks-main --no-macros
        --jsx-side-effects --ignore-dce-annotations --no-env-file -h --help -v --version --revision -i -u
        --update-snapshots --todo --only --pass-with-no-tests --concurrent --randomize --coverage --dots
        --only-failures"""),
    ("o", "--inspect --inspect-wait --inspect-brk --bail"),
    ("v", """--elide-lines -F --filter --shell --cpu-prof-name --cpu-prof-dir --cpu-prof-interval
        --heap-prof-name --heap-prof-dir --install --port --conditions --fetch-preconnect
        --max-http-header-size --dns-result-order --title --unhandled-rejections --console-depth
        --user-agent --cron-title --cron-period --main-fields --extension-order --tsconfig-override -d
        --define --drop --feature -l --loader --jsx-factory --jsx-fragment --jsx-import-source
        --jsx-runtime --env-file --timeout --rerun-each --retry --seed --coverage-reporter --coverage-dir
        -t --test-name-pattern --reporter --reporter-outfile --max-concurrency --path-ignore-patterns"""),
    ("pre", "-r --preload --require --import"),
    ("code", "-e --eval -p --print"),
    ("cfg", "-c --config"),
    ("cwd", "--cwd"),
])
_NPX_OPTS = _opt_table([
    ("b", """-y --yes --no --no-install --ignore-existing -q --quiet --silent --offline --prefer-offline
        --prefer-online --workspaces --include-workspace-root --legacy-peer-deps --no-audit --no-fund -v
        --version -h --help"""),
    ("v", "-p --package --prefix --registry --cache --userconfig --loglevel -w --workspace"),
    ("sh", "-c --call"),
    ("deny", "--node-options"),
])
# measured (bun 1.3.11): a test option's value is read only by `bun test`, a run option's only outside it
_BUN_TEST_ONLY = {"--timeout", "--rerun-each", "--retry", "--seed", "--coverage-reporter", "--coverage-dir", "-t",
                  "--test-name-pattern", "--reporter", "--reporter-outfile", "--max-concurrency", "--path-ignore-patterns"}
_BUN_RUN_ONLY = {"--elide-lines", "-F", "--filter", "--shell"}
_RUNTIME_OPTS = {"node": _NODE_OPTS, "nodejs": _NODE_OPTS, "tsx": _TSX_OPTS, "ts-node": _TS_NODE_OPTS,
                 "deno": _DENO_OPTS, "bun": _BUN_OPTS, "npx": _NPX_OPTS}
_DENO_SCRIPT_SUBS = {"run", "serve"}
_DENO_FILES_SUBS = {"test", "bench"}
_DENO_QUIET_SUBS = {"compile", "check", "fmt", "lint", "info", "doc", "install", "uninstall", "upgrade", "cache",
                    "completions", "types", "coverage", "init", "jupyter", "publish", "add", "remove", "outdated",
                    "clean", "help"}
_BUN_QUIET_SUBS = {"install", "i", "add", "a", "remove", "rm", "update", "pm", "build", "init", "create", "upgrade",
                   "link", "unlink", "outdated", "publish", "patch", "patch-commit", "info", "why", "audit",
                   "completions", "repl"}
_NPX_RUNNERS = {"tsx", "ts-node", "node"}
# -i / --interactive makes these run the first script word instead of the -e / -p code (node 22.22.2, ts-node 10.9.2)
_INTERACTIVE_RUNNERS = {"node", "nodejs", "tsx", "ts-node"}
_REDIR_OP = re.compile(r"^(?:\d*|&)(?:>>?|<|>&|<&|>\||&>>?)$")
_REDIR_ATTACHED = re.compile(r"^(?:\d*|&)(?:>>?|<|>&|<&|>\||&>>?)\S")


def _without_redirections(words):
    """The words of a command with its redirections taken out (`> out.log`, `2>&1`): they are no operand."""
    out = []
    i = 0
    while i < len(words):
        if _REDIR_OP.match(words[i]):
            i += 2
            continue
        if not _REDIR_ATTACHED.match(words[i]):
            out.append(words[i])
        i += 1
    return out


def _script_name_word(w) -> bool:
    """A package script name, not a path: `bun run dev`, `bun dev`."""
    return "/" not in w and not _SCRIPT_FILE.search(w) and not re.search(r"\.[cm]?[jt]sx?$", w, re.I) and w != "."


def _npx_bin(word) -> str:
    return re.sub(r"^(@?[^@]+)@.*$", r"\1", word)


def _runtime_args(prog_in, rest_in, nested=0):
    """What a JS runtime command line loads and runs (the JS twin's runtimeArgs, key for key)."""
    # node and nodejs drop the value of --print=<value> and read the option as a bare --print (measured on node
    # 22.22.2): the next word is then its code unless it is an option, and the options after that word are read too.
    # The older reading (the value is the code, the next word ends the options) is judged as well, so no verdict gets
    # laxer: the result is the union of both, and a disagreement on test mode (it changes how scripts are judged) is
    # undecidable.
    a = _runtime_args_reading(prog_in, rest_in, nested, True)
    if _basename(prog_in) not in ("node", "nodejs") or not any(w.startswith("--print=") for w in rest_in):
        return a
    b = _runtime_args_reading(prog_in, rest_in, nested, False)
    for k in ("scripts", "code", "shell", "preloads", "env_files", "run_names", "configs"):
        a[k] += b[k]
    if b["undecidable"] and not a["undecidable"]:
        a["undecidable"] = True
        a["why"] = b["why"]
    if a["multi"] != b["multi"] and not a["undecidable"]:
        a["undecidable"] = True
        a["why"] = "the readings of --print=<value> disagree on --test"
    return a


def _runtime_args_reading(prog_in, rest_in, nested, value_as_code):
    prog = _basename(prog_in)
    rest = _without_redirections(rest_in)
    out = {"scripts": [], "multi": False, "code": [], "shell": [], "preloads": [], "env_files": [], "run_names": [],
           "configs": [], "cwd_opt": None, "inner": None, "undecidable": False, "why": ""}
    table = _RUNTIME_OPTS.get(prog)
    if table is None:
        return out

    def stop(why):
        out["undecidable"] = True
        out["why"] = why
        return out

    sub = None
    eval_given = print_mode = check_only = interactive = print_code = False
    i = 0
    positionals = []
    while i < len(rest):
        t = rest[i]
        if t == "--":
            positionals += rest[i + 1:]
            break
        if t == "-" or not t.startswith("-"):
            if sub is None and not positionals:
                # a subcommand word, read before the script; its own options follow it
                if prog == "tsx" and t == "watch":
                    sub = t
                    i += 1
                    continue
                if prog == "deno" and (t in _DENO_SCRIPT_SUBS or t in _DENO_FILES_SUBS or t in ("eval", "repl", "task", "x")):
                    sub = t
                    i += 1
                    continue
                if prog == "deno" and t in _DENO_QUIET_SUBS:
                    return out
                if prog == "bun" and t in ("run", "test", "x", "exec"):
                    sub = t
                    i += 1
                    continue
                if prog == "bun" and t in _BUN_QUIET_SUBS:
                    return out
            # node stops reading options at its first operand; the words after it are the script's own
            positionals += rest[i:]
            break
        eq = t.find("=") if t.startswith("--") else -1
        name = t[:eq] if eq > 0 else t
        if prog in ("node", "nodejs", "tsx") and name.startswith("--"):
            name = "--" + name[2:].replace("_", "-")
        kind = table.get(name)
        if kind is None and name.startswith("--no-") and table.get("--" + name[5:]) == "b":
            kind = "b"
        if kind is None and prog == "deno" and re.match(r"^--unstable-[\w-]+$", name, re.A):
            kind = "b"
        if kind is None and prog == "deno" and re.match(r"^--(?:allow|deny)-[\w-]+$", name, re.A):
            kind = "o"
        if (kind is None and prog in ("node", "nodejs", "tsx") and re.match(r"^--no-[\w-]+$", name, re.A)
                and table.get("--" + name[5:]) is not None):
            kind = "b"
        if kind is None:
            return stop("unknown option " + name)
        if name in ("-i", "--interactive") and prog in _INTERACTIVE_RUNNERS:
            interactive = True
        # a V8 flag reads its value only after `=`; without one node stops before anything runs, so nothing is lost
        if kind == "eq":
            if eq < 0:
                return stop(name + " without =")
            i += 1
            continue
        # measured (bun 1.3.11): outside its own subcommand the option takes no word, so the script cannot be known
        if prog == "bun" and name in (_BUN_RUN_ONLY if sub == "test" else _BUN_TEST_ONLY):
            return stop(name + " outside its bun subcommand")
        if kind == "ov":  # measured (deno 2.9.5, --lock): the next word is its value unless it is an option
            i += 2 if eq < 0 and i + 1 < len(rest) and not rest[i + 1].startswith("-") else 1
            continue
        if kind == "cfg" and eq < 0:  # measured (bun 1.3.11): -c / --config take a value only after `=`
            i += 1
            continue
        if kind in ("b", "o", "multi", "print", "denyb", "check"):
            if kind == "multi":
                out["multi"] = True
            if kind == "check":
                check_only = True
            if kind == "print":
                print_mode = True
                # measured (tsx 4.21.0): tsx takes the value of --print=<value> as its code (the only reading
                # _runtime_args asks of it); node and nodejs drop it and read a bare --print (see _runtime_args). The
                # value is judged as code in both readings.
                if eq > 0:
                    out["code"].append(t[eq + 1:])
                if eq > 0 and value_as_code:
                    eval_given = True
                # measured (node 22.22.2): -p / --print takes the next word as its code unless that word is an option
                elif i + 1 < len(rest) and not rest[i + 1].startswith("-"):
                    out["code"].append(rest[i + 1])
                    print_code = True
                    i += 1
            if kind == "denyb":
                return stop(name + " loads a file this gate does not read")
            i += 1
            continue
        if eq > 0:
            val = t[eq + 1:]
            i += 1
        else:
            val = rest[i + 1] if i + 1 < len(rest) else None
            i += 2
        if val is None:
            break
        if kind in ("code", "printcode"):
            out["code"].append(val)
            eval_given = True
            if kind == "printcode":
                print_mode = True
        elif kind == "pre":
            out["preloads"] += val.split(",") if name == "--eval-file" else [val]
        elif kind == "env":
            out["env_files"].append(val)
        elif kind == "run":
            out["run_names"].append(val)
        elif kind == "sh":
            out["shell"].append(val)
        elif kind == "cfg":
            out["configs"].append(val)
        elif kind == "cwd":
            out["cwd_opt"] = val
        elif kind == "deny":
            return stop(name + " loads a file this gate does not read")
    if prog == "npx":
        if not positionals:
            return out
        b = _npx_bin(positionals[0])
        if b in _NPX_RUNNERS and nested < 2:
            out["inner"] = (b, positionals[1:])
        return out
    if prog == "deno" and sub == "eval":
        if positionals:
            out["code"].append(positionals[0])
        return out
    if prog == "deno" and sub in ("task", "x"):
        if sub == "task" and positionals:
            out["run_names"].append(positionals[0])
        return out
    if prog == "deno" and sub == "repl":
        return out
    if prog == "bun" and sub == "exec":
        if positionals:
            out["shell"].append(positionals[0])
        return out
    if prog == "bun" and sub == "x":
        b = _npx_bin(positionals[0] if positionals else "")
        if b in _NPX_RUNNERS and nested < 2:
            out["inner"] = (b, positionals[1:])
        return out
    # -e / --eval and -p <code>: the words after them are the code's arguments, nothing more runs
    # with -i / --interactive the first script word runs instead of the code (measured on node 22.22.2, ts-node 10.9.2)
    if check_only or (eval_given and not interactive):
        return out
    # a bare -p / --print (an option or `--` follows it) has no code: node, nodejs and tsx run the first script word
    # as a script, as without it (measured on node 22.22.2), so only -p <code> stops here; the word is still judged as
    # code too, as before, so no verdict gets laxer
    if print_mode and print_code and not interactive:
        return out
    if print_mode and not interactive and positionals:
        out["code"].append(positionals[0])
    if out["multi"] or (prog == "deno" and sub in _DENO_FILES_SUBS) or (prog == "bun" and sub == "test"):
        out["multi"] = True
        out["scripts"] += [w for w in positionals if w != "-" and not w.startswith("-")]
        return out
    if not positionals or positionals[0] == "-":
        return out
    if prog == "bun" and _script_name_word(positionals[0]):
        out["run_names"].append(positionals[0])
        return out
    out["scripts"].append(positionals[0])
    return out


def _node_script_operand(prog, rest):
    """The first script a JS runtime runs, or None (kept for the uv reader)."""
    a = _runtime_args(prog, rest)
    if a["inner"]:
        a = _runtime_args(a["inner"][0], a["inner"][1], 1)
    return None if a["undecidable"] or not a["scripts"] else a["scripts"][0]


def _data_url_code(spec):
    m = re.match(r"^data:([^,]*),(.*)$", spec, re.I | re.S)
    if not m:
        return None
    try:
        if re.search(r";base64$", m.group(1), re.I):
            import base64
            return base64.b64decode(m.group(2), validate=False).decode("utf-8")
        if re.search(r"%(?![0-9A-Fa-f]{2})", m.group(2)):
            return None
        from urllib.parse import unquote
        return unquote(m.group(2), errors="strict")
    except (ValueError, UnicodeDecodeError):
        return None


def _preload_sends(spec, prog, cwd, read_script, cmd_words, addressed) -> bool:
    """A module a runtime loads first: a path is judged like the script; a package name is an installed module, not
    read here (as `python -m`); a data: URL is code; a variable is undecidable (a send)."""
    if re.match(r"^data:", spec, re.I):
        code = _data_url_code(spec)
        return code is None or _code_string_sends(code, "js")
    p = spec
    if re.match(r"^file:", p, re.I):
        from urllib.parse import unquote, urlparse
        u = urlparse(p)
        if u.netloc not in ("", "localhost"):
            return True
        p = unquote(u.path)
    elif not (p in (".", "..", "~") or p.startswith(("./", "../", "~/")) or os.path.isabs(p)
              or _UNDECIDABLE_PATH.search(p)):
        return False
    return _script_operand_sends(p, prog, "node", cwd, read_script, cmd_words, addressed)


_ENV_NODE_OPTIONS = re.compile(r"^[ \t]*(?:export[ \t]+)?NODE_OPTIONS[ \t]*=[ \t]*(.*)$", re.M)


def _unquote_env_value(v):
    s = v.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "\"'":
        return s[1:-1]
    return re.sub(r"[ \t]+#.*$", "", s)


def _node_options_sends(value, cwd, read_script, depth, cmd_words, addressed) -> bool:
    words = value.split()
    if not words:
        return False
    a = _runtime_args("node", words)
    # NODE_OPTIONS holds options only: an operand in it cannot be read as one
    if a["undecidable"] or a["scripts"] or a["run_names"]:
        return True
    return _option_loads_send(a, "node", cwd, read_script, depth, cmd_words, addressed)


def _env_file_sends(f, cwd, read_script, depth, cmd_words, addressed) -> bool:
    if _UNDECIDABLE_PATH.search(f):
        return True
    for path in _resolve_script_paths(f, cwd, cmd_words):
        text = read_script(path)
        if text is None:
            continue
        for m in _ENV_NODE_OPTIONS.finditer(text):
            if depth >= _SHELL_C_DEPTH or _node_options_sends(_unquote_env_value(m.group(1)), cwd, read_script,
                                                                depth + 1, cmd_words, addressed):
                return True
    return False


def _package_script_sends(name, cwd, read_script, depth, cmd_words) -> bool:
    """--run / bun run NAME / deno task NAME: the package script's command line is judged like a typed one."""
    if _UNDECIDABLE_PATH.search(name):
        return True
    for base in _cd_bases(cwd, cmd_words)[0]:
        for fname, field in (("package.json", "scripts"), ("deno.json", "tasks")):
            text = read_script(os.path.join(base, fname))
            if text is None:
                continue
            try:
                section = json.loads(text).get(field) or {}
                v = section.get(name) if isinstance(section, dict) else None
            except (ValueError, AttributeError):
                return True  # a manifest that cannot be read names a script that cannot be known
            line = v if isinstance(v, str) else v.get("command") if isinstance(v, dict) and isinstance(v.get("command"), str) else None
            if line is None:
                continue
            if depth >= _SHELL_C_DEPTH:
                return True
            if is_send_invocation(line, _depth=depth + 1, cwd=base) or script_run_sends(line, base, read_script, depth + 1):
                return True
    return False


def _option_loads_send(a, prog, cwd, read_script, depth, cmd_words, addressed) -> bool:
    """Everything a runtime loads besides its script: code strings, shell commands, preloads, env files, scripts."""
    if any(_code_string_sends(c, "js") for c in a["code"]):
        return True
    for s in a["shell"]:
        if depth >= _SHELL_C_DEPTH:
            return True
        if is_send_invocation(s, _depth=depth + 1, cwd=cwd) or script_run_sends(s, cwd, read_script, depth + 1, cmd_words):
            return True
    if any(_preload_sends(p, prog, cwd, read_script, cmd_words, addressed) for p in a["preloads"]):
        return True
    if any(_env_file_sends(f, cwd, read_script, depth, cmd_words, addressed) for f in a["env_files"]):
        return True
    return any(_package_script_sends(n, cwd, read_script, depth, cmd_words) for n in a["run_names"])


_NODE_OPTIONS_WORD = re.compile(r"^NODE_OPTIONS=(.*)$", re.S)
_BUN_OPTIONS_WORD = re.compile(r"^BUN_OPTIONS=(.*)$", re.S)


def _env_options_send(cwd, read_script, depth, cmd_words) -> bool:
    """EMAILGATEOPT1207 (Dani 91432 F1): NODE_OPTIONS set on this command line (VAR=.. cmd, env VAR=.., export VAR=..)
    is read by every node process the command starts, also one a package manager, npx or a tool starts (measured: npx
    runs the preload in its own process and in the child). Its modules are judged whatever program heads the command."""
    addressed = (not _FAIL_CLOSED_NEEDS_ADDRESS) or _SUBST_MARK in cmd_words or _run_is_addressed([], cmd_words)
    for w in cmd_words:
        m = _NODE_OPTIONS_WORD.match(w)
        if m and _node_options_sends(m.group(1), cwd, read_script, depth, cmd_words, addressed):
            return True
    return False


# EMAILGATEOPT1207 (Dani 91432 F2): bun's own preloads besides -r / --preload: BUN_OPTIONS on the command line (read like
# bun's options), and the `preload` list of a bunfig.toml (--config FILE, else ./bunfig.toml where bun runs, and the
# user's $XDG_CONFIG_HOME/.bunfig.toml / ~/.bunfig.toml). Measured on bun 1.3.11: both run before the script.
# The one shape read (Dani 38742), the JS twin's BUNFIG_PRELOAD: a `preload` word left outside it is a send.
# Round 4 (Samu 91612, Dani 91614), as in the JS twin: a backslash outside a whole-line comment is a send too (a
# quoted key with a \ escape ran the preload in bun 1.3.11, inline tables and the key-newline-= shape included).
_BUNFIG_PRELOAD = re.compile(r"^[ \t]*preload[ \t]*=[ \t]*(\"[^\"\\\]\n]*\"|\[(?:[ \t\r\n,]|\"[^\"\\\]\n]*\")*\])", re.M)


def _bunfig_sends(path, cwd, read_script, cmd_words, addressed) -> bool:
    text = read_script(path)
    if text is None:
        return False
    # Round 5 (Dani), as in the JS twin: a triple quote anywhere is a send.
    if '"""' in text or "'''" in text:
        return True
    if not re.search(r"\bpreload\b|\\", text):
        return False
    rest = text
    for m in _BUNFIG_PRELOAD.finditer(text):
        rest = rest[:m.start()] + " " * (m.end() - m.start()) + rest[m.end():]
        for q in re.finditer(r"\"([^\"\n]*)\"", m.group(1)):
            p = os.path.join(os.path.dirname(path), q.group(1)) if q.group(1).startswith(("./", "../")) else q.group(1)
            if _preload_sends(p, "bun", cwd, read_script, cmd_words, addressed):
                return True
    return bool(re.search(r"\bpreload\b|\\", re.sub(r"(?m)^[ \t]*#.*$", "", rest)))


def _bun_loads_send(a, cwd, read_script, depth, cmd_words, addressed) -> bool:
    configs = list(a["configs"])
    for w in cmd_words:
        m = _BUN_OPTIONS_WORD.match(w)
        if not m:
            continue
        o = _runtime_args("bun", m.group(1).split())
        # BUN_OPTIONS holds options only: an operand in it cannot be read as one
        if o["undecidable"] or o["scripts"] or o["run_names"]:
            return True
        if _option_loads_send(o, "bun", cwd, read_script, depth, cmd_words, addressed):
            return True
        configs += o["configs"]
    if configs:
        return any(_UNDECIDABLE_PATH.search(c)
                   or any(_bunfig_sends(p, cwd, read_script, cmd_words, addressed)
                          for p in _resolve_script_paths(c, cwd, cmd_words)) for c in configs)
    bases = _cd_bases(cwd, cmd_words)[0]
    home = [os.path.join(d, ".bunfig.toml") for d in (os.environ.get("XDG_CONFIG_HOME"), os.path.expanduser("~")) if d]
    return any(_bunfig_sends(p, cwd, read_script, cmd_words, addressed)
               for p in [os.path.join(b, "bunfig.toml") for b in bases] + home)


# EMAILGATEOPT1207 (Dani 91432 F3): package-manager runners. bunx is `bun x`; npm exec / npm x read npx's options;
# pnpm exec / dlx read pnpm's own (pnpm help exec / dlx, pnpm 10.32.1), -c (shell mode) runs the words as a shell line;
# yarn is not installed here, so it has no option table: any yarn option with exec / dlx is undecidable. An option a table does not know hides
# which program runs: undecidable (a send). The JS twin's pkgRunnerArgs, key for key.
_PKG_RUNNER = re.compile(r"^(bunx|pnpm|yarn|npm)$", re.I)
_PNPM_OPTS = _opt_table([
    ("b", """--color --no-color --aggregate-output -h --help --no-reporter-hide-prefix --parallel -r --recursive
        --report-summary -c --shell-mode --stream --use-stderr -w --workspace-root --fail-if-no-match -s --silent
        -v --version"""),
    ("v", """-C --dir --loglevel --resume-from -F --filter --filter-prod --changed-files-ignore-pattern --test-pattern
        --allow-build --package --reporter --workspace-concurrency"""),
])


def _pkg_runner_args(prog_in, rest):
    prog = _basename(prog_in).lower()
    out = {"inner": None, "shell": [], "undecidable": False, "why": ""}

    def stop(why):
        out["undecidable"] = True
        out["why"] = why
        return out

    if prog == "bunx":
        a = _runtime_args("bun", ["x"] + list(rest))
        return {"inner": a["inner"], "shell": [], "undecidable": a["undecidable"], "why": a["why"]}
    words = _without_redirections(rest)
    runs = any(w in ("exec", "dlx", "x") for w in words)
    table = _NPX_OPTS if prog == "npm" else _PNPM_OPTS if prog == "pnpm" else {}
    opts, positionals = [], []
    shell_mode = False
    i = 0
    while i < len(words):
        t = words[i]
        if t == "--":
            positionals += words[i + 1:]
            break
        if not t.startswith("-") or t == "-":
            positionals.append(t)
            # past the command and the program word, the rest belongs to the program
            if len(positionals) >= 2 and positionals[0] in ("exec", "dlx", "x"):
                positionals += words[i + 1:]
                break
            i += 1
            continue
        eq = t.find("=") if t.startswith("--") else -1
        name = t[:eq] if eq > 0 else t
        kind = table.get(name)
        if kind is None:
            return stop("unknown %s option %s" % (prog, name)) if runs else out
        if prog == "pnpm" and name in ("-c", "--shell-mode"):
            shell_mode = True
        if kind == "v" and eq < 0:
            opts += [t, words[i + 1] if i + 1 < len(words) else None]
            i += 2
            continue
        if kind == "sh":
            if eq > 0:
                out["shell"].append(t[eq + 1:])
                i += 1
            else:
                out["shell"].append(words[i + 1] if i + 1 < len(words) else "")
                i += 2
            continue
        if kind == "deny":
            return stop(name + " loads code this gate does not read")
        opts.append(t)
        i += 1
    sub = positionals[0] if positionals else None
    run_words = positionals[1:]
    if prog == "npm":
        if sub not in ("exec", "x"):
            return out
        a = _runtime_args("npx", [o for o in opts if o is not None] + (["--"] + run_words if run_words else []))
        return {"inner": a["inner"], "shell": out["shell"] + a["shell"], "undecidable": a["undecidable"], "why": a["why"]}
    if prog == "pnpm" and sub not in ("exec", "dlx"):
        return out
    if prog == "yarn":
        if sub not in ("exec", "dlx"):
            return out
        if sub == "exec":
            out["shell"].append(" ".join(run_words))
            return out
    if shell_mode:
        out["shell"].append(" ".join(run_words))
        return out
    b = _npx_bin(run_words[0] if run_words else "")
    if b in _NPX_RUNNERS:
        out["inner"] = (b, run_words[1:])
    return out


def _pkg_run_sends(prog, rest, cwd, read_script, depth, cmd_words, addressed) -> bool:
    p = _pkg_runner_args(prog, rest)
    if p["undecidable"]:
        return True
    if _option_loads_send({"code": [], "shell": p["shell"], "preloads": [], "env_files": [], "run_names": []}, "node",
                          cwd, read_script, depth, cmd_words, addressed):
        return True
    if not p["inner"]:
        return False
    if _address_flag_given(rest):
        return True
    return _runtime_run_sends(p["inner"][0], p["inner"][1], cwd, read_script, depth, cmd_words, addressed, 1)


def _runtime_run_sends(prog, rest, cwd, read_script, depth, cmd_words, addressed, nested=0) -> bool:
    """The JS-runtime branch of _head_runs_sender_script (the JS twin's runtimeRunSends)."""
    a = _runtime_args(prog, rest, nested)
    if a["undecidable"]:
        return True
    # NODE_OPTIONS on the command line is judged in script_run_sends, for every program (Dani 91432 F1)
    if a["cwd_opt"] is not None:
        cmd_words = list(cmd_words) + ["cd", a["cwd_opt"]]  # bun --cwd DIR: the script and bunfig.toml are read there
    if _option_loads_send(a, prog, cwd, read_script, depth, cmd_words, addressed):
        return True
    # a bun command that runs code (a script, a package script, code, tests, a runner) loads bun's preloads first
    bun_runs = (a["scripts"] or a["run_names"] or a["code"] or a["shell"] or a["preloads"] or a["multi"] or a["inner"])
    if prog == "bun" and bun_runs and _bun_loads_send(a, cwd, read_script, depth, cmd_words, addressed):
        return True
    if a["inner"]:
        if _address_flag_given(rest):
            return True
        return _runtime_run_sends(a["inner"][0], a["inner"][1], cwd, read_script, depth, cmd_words, addressed, nested + 1)
    # MAILGATESCRIPT1027 R1: npx with another package than the tsx / ts-node / node runner form is no script run
    if prog == "npx":
        return False
    if _address_flag_given(rest):
        return True
    for s in a["scripts"]:
        if a["multi"] and _UNDECIDABLE_PATH.search(s) and "$" not in s:
            if addressed:  # a test-file pattern the runner expands itself: as a missing script
                return True
            continue
        if _script_operand_sends(s, prog, "node", cwd, read_script, cmd_words, addressed):
            return True
    return False



def _nonliteral_value(val: str) -> bool:
    """COPYSUBST1116 (Marveen 4114): a recipient value the gate cannot read as text -- a command or process substitution
    (also the flattened $__SUBST__ word), a variable, an ANSI-C $'..' string, a backtick -- may be any address."""
    return "$" in val or "`" in val


def _address_flag_given(rest) -> bool:
    """an address on a recipient flag. COPYSUBST1116: also an argparse prefix of --to / --cc / --bcc (--t, --c, --bc,
    ...) with an address, and a NON-LITERAL value (_nonliteral_value) on any of them but the one-letter prefixes
    (`--c "$CFG"` is too often no recipient): fail-closed, the address cannot be proven not to be one."""
    for i, t in enumerate(rest):
        m = _ADDRESS_FLAG_ABBREV.match(t)
        if not m:
            continue
        nxt = rest[i + 1] if i + 1 < len(rest) else ""
        val = m.group(2) if m.group(2) is not None else nxt
        if m.group(2) == "" and nxt == _FLAT_SUBST_WORD:
            val = nxt  # `--to=$(..)` flattened: the substitution word is set apart from its `--to=` by a space
        if "@" in val or (len(m.group(1)) > 1 and _nonliteral_value(val)):
            return True
    return False


def _shebang_env_program(words):
    """The program an `env` #! line runs. ENVOPTHEAD1104 (Bence 69552): the line's words go through the same env
    option parser as a command line's (a value option, a long prefix, -S with options at its start), so
    `#!/usr/bin/env -S -a x python3` and `-S --c /tmp python3` are python3. An undecidable line names no program."""
    progs = [_basename(h[0]) for h in _command_heads(["env"] + list(words)) if h]
    return next((p for p in progs if _PYTHON.match(p) or (_NODEISH.match(p) and p != "npx")), progs[0] if progs else "")


def _shebang_kind(text):
    """'py' | 'node' | None from a #! line (`#!/usr/bin/python3`, `#!/usr/bin/env -S node`)."""
    m = re.match(r"#!\s*(\S+)([^\n]*)", text or "")
    if not m:
        return None
    prog = _basename(m.group(1))
    if prog in ("env", "genv"):
        prog = _basename(_shebang_env_program(m.group(2).split()))
    if _PYTHON.match(prog):
        return "py"
    if _NODEISH.match(prog) and prog != "npx":
        return "node"
    return None


def _local_helper_paths(path, text, kind, limit=_HELPER_LIMIT):
    """One level of local helpers: modules the script imports, resolved next to it."""
    # MAILGATESCRIPT1027 R1: next to the script and, for a symlinked entry, next to its real path
    dirs = [os.path.dirname(path)]
    try:
        real = os.path.dirname(os.path.realpath(path))
        if real not in dirs:
            dirs.append(real)
    except (OSError, ValueError):
        pass  # the lexical directory only
    # MAILGATESCRIPT1027 R2: the limit applies per directory, so a symlinked entry's real-path helpers are looked at
    lists = []
    for d in dirs:
        out = []
        if kind == "py":
            for m in _PY_LOCAL_IMPORT.finditer(text):
                if m.group(1) and m.group(1).startswith("."):
                    x = m.group(1)
                    rest = x.lstrip(".")
                    base = d
                    for _ in range(len(x) - len(rest) - 1):
                        base = os.path.dirname(base)
                    if rest:
                        rels = [rest.replace(".", "/")]
                    else:
                        rels = [(n.split() or [""])[0] for n in (m.group(2) or "").split(",")]
                    for rel in rels:
                        if rel:
                            out += [os.path.normpath(os.path.join(base, rel + ".py")),
                                    os.path.normpath(os.path.join(base, rel, "__init__.py"))]
                    continue
                names = [m.group(1)] if m.group(1) else [(n.split() or [""])[0] for n in (m.group(3) or "").split(",")]
                for name in names:
                    if not name or name.startswith("."):
                        continue
                    rel = name.replace(".", "/")
                    out += [os.path.normpath(os.path.join(d, rel + ".py")),
                            os.path.normpath(os.path.join(d, rel, "__init__.py"))]
        else:
            for m in _NODE_LOCAL_IMPORT.finditer(text):
                out += [os.path.normpath(os.path.join(d, m.group(1) + ext)) for ext in _NODE_EXTS]
        lists.append([p for p in dict.fromkeys(out) if p != path][:limit])
    return list(dict.fromkeys(p for lst in lists for p in lst))


# MAILGATEAPIB1027 (Samu 50983): a subprocess that runs a mail program, written into a FILE, went through, while
# the same code as a -c string did not. The file path takes a CALL shape: a process-starting call whose first
# argument (a string, or the first item of a list) starts with sendmail, msmtp or swaks. Read on the raw text, since
# a shell string ('sendmail -t < m.eml') holds whitespace and the masker blanks it. Not the code-string rule as it
# is: measured over the repo, its loose form (exec word anywhere, the sender word anywhere, plus sendMail( / mail.send
# / SMTP( anywhere) made 21 of the gates' own sources and tests a "sender" for the sub-agents' hard gate, which
# would refuse running them. Not send.py either: the support-mail test harnesses run it under stubs.
# Samu 50995 N1: the call is found on the MASKED text (its name and the opening parenthesis are code there; a call
# shape quoted inside a prose literal is blanked), and its first argument is read from the RAW text at the same
# position (the masker keeps the length in code points), since a shell string holds whitespace.
_FILE_EXEC_CALL = re.compile(
    r"(?:\bsubprocess\.(?:run|call|check_call|check_output|Popen)|\bos\.(?:system|popen)|\bexec(?:File)?(?:Sync)?|\bspawn(?:Sync)?)\s*\(")
_FILE_EXEC_ARG = re.compile(r"""\s*\[?\s*['"`](?:[^'"`\s]*/)?(?:sendmail|msmtp|swaks)(?=['"`\s])""")


def _file_exec_sends(raw: str, masked: str) -> bool:
    if len(raw) != len(masked):  # not expected; the raw text is then judged alone, which errs toward a send
        masked = raw
    return any(_FILE_EXEC_ARG.match(raw, m.end()) for m in _FILE_EXEC_CALL.finditer(masked))


def _text_sends(raw: str, masked: str, imports) -> bool:
    """A script file's (or helper's) text: the mail imports, the web mail APIs, and a call that runs a mail program."""
    return bool(imports.search(masked) or _web_mail_sends(masked) or _file_exec_sends(raw, masked))


def _file_sends(path, text, kind, read_script) -> bool:
    imports = _PY_MAIL_IMPORT if kind == "py" else _NODE_MAIL_IMPORT
    lang = "py" if kind == "py" else "js"
    if _text_sends(text, _mask_prose_literals(text, lang), imports):
        return True
    # The helpers are found on the raw text: a helper named only in a docstring is read too, which errs toward a send.
    for h in _local_helper_paths(path, text, kind):
        t = read_script(h, _SCRIPT_READ_LIMIT)
        if t is not None and _text_sends(t, _mask_prose_literals(t, lang), imports):
            return True
    return False


# COPYGATEDRAFTFP1104 (Samu 69301, Bence 69319): a python script given a --to/--cc/--bcc address used to be a send
# before it was read (MAILGATESCRIPT1027), so an IMAP draft writer (`python3 draft.py --to a@x`, imaplib APPEND) needed
# approval like a sender. The address rule now yields to the script judge ONLY when the script, and every local helper
# it imports (read in turn), uses nothing but a short ALLOWLIST of modules a draft writer needs, in plain forms the walk
# can follow. Everything else keeps the old rule (a send): any other module, standard library included (a stdlib module
# can send or run code on its own: logging.handlers.SMTPHandler, timeit, pdb, cProfile ... -- Bence 69319), an
# installed package, an import that cannot be parsed, code the judge cannot follow (dynamic import, exec/eval/compile,
# getattr and friends, a dunder or private attribute, a module reached through another module's attribute:
# `imaplib.socket`, `pathlib.os`), os and sys beyond a few plain attributes, the depth or file budget running out.
# Exactly the imports of the draft writers (Samu 69321, Bence 69319); widening it is a gate decision, not a fix.
_PY_DRAFT_MODULES = frozenset((
    "imaplib", "email", "argparse", "json", "re", "datetime", "time", "base64", "pathlib", "textwrap", "html",
    "mimetypes", "uuid", "hashlib", "getpass", "string", "os", "sys",
))
# os and sys only through these attributes (a bare `os`, passed on or aliased, is not followed)
_PY_OS_ATTRS = frozenset(("path", "environ", "getenv", "getcwd"))
_PY_SYS_ATTRS = frozenset(("argv", "exit", "stdin"))
# Builtins that run code (or a pager, help()), and the reflective reaches, as bare names (`re.compile` is not `compile`)
_PY_UNFOLLOWED_CODE = re.compile(
    r"(?<![\w.])(?:__import__|exec|eval|compile|execfile|__builtins__|getattr|setattr|delattr|globals|locals|vars"
    r"|__loader__|__spec__|breakpoint|help|get_type_hints)\b")
# An attribute that reaches a module or a raw channel through another object: `imaplib.socket`, `pathlib.os`,
# `argparse._os`, an IMAP object's own socket and raw writer (`.sock`, `.send`: SMTP spoken over a re-opened IMAP
# connection), the stream class that runs a command (`IMAP4_stream`), and every private or dunder attribute except
# on self / cls (`uuid._get_command_stdout`, `os.__dict__`, `type(x).__subclasses__`).
_PY_REACH_ATTRS = ("os", "sys", "socket", "subprocess", "ssl", "posix", "nt", "builtins", "importlib", "smtplib",
                   "logging", "shutil", "pty", "ctypes", "signal", "multiprocessing", "asyncio", "threading", "select",
                   "selectors", "http", "urllib", "operator", "IMAP4_stream", "sock", "send", "sendall", "file",
                   "readline", "shutdown", "sslobj", "get_type_hints")
_PY_REACH = re.compile(r"\.\s*(?:" + "|".join(_PY_REACH_ATTRS) + r")\b|(?<!self)(?<!cls)\.\s*_[A-Za-z_]")
# a class built on an imaplib class can override what the constructor checks (and reach the socket)
_PY_IMAP_SUBCLASS = re.compile(r"\bclass\b[^\n:]*\([^)]*\bIMAP4")
_PY_FROM_IMPORT = re.compile(r"\bfrom[ \t]+(\.*[\w.]*)[ \t]+import\b[ \t]*(\([^)]*\)|[\w.,* \t]*)")
_PY_PLAIN_IMPORT = re.compile(r"\bimport[ \t]+([\w., \t]+)")
_PY_WALK_FILES = 24
_PY_WALK_DEPTH = 4


def _py_module_files(dirs, dotted):
    """The local files `import a.b` loads from one of dirs: each package __init__.py on the way and the module."""
    out = []
    parts = dotted.split(".")
    for d in dirs:
        for i in range(1, len(parts) + 1):
            base = os.path.join(d, *parts[:i])
            if i < len(parts):
                out.append(os.path.join(base, "__init__.py"))
            else:
                out += [base + ".py", os.path.join(base, "__init__.py")]
    return list(dict.fromkeys(os.path.normpath(p) for p in out))


def _py_script_dirs(path):
    dirs = [os.path.dirname(path)]
    try:
        real = os.path.dirname(os.path.realpath(path))
        if real not in dirs:
            dirs.append(real)
    except (OSError, ValueError):
        pass
    return dirs


def _py_imports(masked):
    """(modules, froms, spans, ok). modules: (name, required) for each module a masked text imports, a relative one
    with its leading dots; a `from M import x` also lists M.x as not required (x may be a submodule, or only a name).
    froms: (M, [names]) per from-import. plains: (name, alias) per `import name [as alias]`. spans: the statements'
    text ranges. ok=False when an `import` word is not one of the two plain forms (a continuation line, `import(`)."""
    mods, froms, plains, spans = [], [], [], []
    for m in _PY_FROM_IMPORT.finditer(masked):
        spans.append((m.start(), m.end()))
        mod = m.group(1)
        if not mod:
            return [], [], [], [], False
        mods.append((mod, True))
        names = []
        for n in (m.group(2) or "").strip().strip("()").replace("\n", ",").split(","):
            name = (n.split() or [""])[0]
            if name:
                names.append(name)
                if name != "*":
                    mods.append((mod + ("" if mod.endswith(".") else ".") + name, False))
        froms.append((mod, names))
    for m in _PY_PLAIN_IMPORT.finditer(masked):
        if any(a <= m.start() < b for a, b in spans):
            continue
        spans.append((m.start(), m.end()))
        for n in m.group(1).split(","):
            words = n.split()
            if not words:
                return [], [], [], [], False
            mods.append((words[0], True))
            plains.append((words[0], words[2] if len(words) >= 3 and words[1] == "as" else None))
    # every `import` keyword must sit inside one of the parsed statements (a `\` continuation, `import(` ... do not)
    for m in re.finditer(r"\bimport\b", masked):
        if not any(a <= m.start() < b for a, b in spans):
            return [], [], [], [], False
    if "\\\n" in masked:
        return [], [], [], [], False
    return mods, froms, plains, spans, True


def _py_code_unfollowed(masked, froms, plains, spans) -> bool:
    """The allowlist's code rules over one masked file (see the block above)."""
    for mod, alias in plains:
        if alias and mod.split(".")[0] in ("os", "sys"):
            return True
    for mod, names in froms:
        if mod.startswith("."):
            continue
        top = mod.split(".")[0]
        for name in names:
            if name == "*" or name.startswith("_") or name in _PY_REACH_ATTRS:
                return True
            if mod == "os" and name not in _PY_OS_ATTRS:
                return True
            if mod == "sys" and name not in _PY_SYS_ATTRS:
                return True
        if top not in ("os", "sys") and "*" in names:
            return True
    # the code outside the import statements
    code = list(masked)
    for a, b in spans:
        code[a:b] = " " * (b - a)
    code = "".join(code)
    if _PY_UNFOLLOWED_CODE.search(code) or _PY_REACH.search(code) or _PY_IMAP_SUBCLASS.search(code):
        return True
    for m in re.finditer(r"(?<![\w.])(os|sys)\b", code):
        attr = re.match(r"\s*\.\s*(\w+)", code[m.end():])
        allowed = _PY_OS_ATTRS if m.group(1) == "os" else _PY_SYS_ATTRS
        if not attr or attr.group(1) not in allowed:
            return True
    return False


def _py_walk_verdict(path, text, read_script):
    """'send' | 'unfollowed' | 'clean' for a readable python script and everything it imports (see the block above)."""
    seen = {os.path.normpath(path)}
    queue = [(os.path.normpath(path), text, 0)]
    while queue:
        cur, body, depth = queue.pop(0)
        if len(body.encode("utf-8")) > _SCRIPT_READ_LIMIT or _ZIP_MAGIC in body:
            return "send"
        masked = _mask_prose_literals(body, "py")
        # no separate mail-text check here: smtplib, the network clients and the process modules are all off the
        # allowlist, so a file that sends is already "unfollowed" (the judge's own text check runs before the walk)
        mods, froms, plains, spans, ok = _py_imports(masked)
        if not ok or _py_code_unfollowed(masked, froms, plains, spans):
            return "unfollowed"
        dirs = _py_script_dirs(cur)
        for mod, required in mods:
            if mod.startswith("."):
                rest = mod.lstrip(".")
                base = os.path.dirname(cur)
                for _ in range(len(mod) - len(rest) - 1):
                    base = os.path.dirname(base)
                files = _py_module_files([base], rest) if rest else [os.path.join(base, "__init__.py")]
                local = [f for f in files if read_script(f, 1) is not None]
                if not local and required and rest:
                    return "unfollowed"
            else:
                top = mod.split(".")[0]
                # a local file of the same name shadows the standard library: it is what runs, so it is read
                local = [f for f in _py_module_files(dirs, mod) if read_script(f, 1) is not None]
                if not local:
                    if not required:
                        continue
                    if top not in _PY_DRAFT_MODULES or (top == "os" and mod not in ("os", "os.path")):
                        return "unfollowed"
                    continue
            for f in local:
                if f in seen:
                    continue
                if depth + 1 > _PY_WALK_DEPTH or len(seen) >= _PY_WALK_FILES:
                    return "unfollowed"
                t = read_script(f, _SCRIPT_READ_LIMIT + 1)
                if t is None:
                    return "unfollowed"
                seen.add(f)
                queue.append((f, t, depth + 1))
    return "clean"


def _py_address_run_sends(paths, read_script) -> bool:
    """A python script run with an address flag: a send unless some candidate is readable and every readable
    candidate walks 'clean' (COPYGATEDRAFTFP1104)."""
    found = False
    for path in paths:
        text = read_script(path, _SCRIPT_READ_LIMIT + 1)
        if text is None:
            path = os.path.join(path, "__main__.py")
            text = read_script(path, _SCRIPT_READ_LIMIT + 1)
        if text is None:
            continue
        found = True
        if _py_walk_verdict(path, text, read_script) != "clean":
            return True
    return not found


# MAILGATEDIRZIP1027: python runs a directory's __main__.py, and a zip app's __main__.py from inside the
# archive. The archive is not unpacked here, so a zip run by python is a send.
_ZIP_MAGIC = "PK\x03\x04"


# LARGESCRIPT0101: a script over 1 MiB was a send for its size alone, so a bundled CLI without any mail in it could not
# run. It is read now, and ANY trace of mail is a send, comments and strings included: a bundle carries its mail library
# inlined, without the import a smaller file is judged by. This covers everything _text_sends looks for, so no masking
# is needed (the slow part on a file this big).
_LARGE_SCRIPT_TRACE = re.compile(
    r"smtp|sendmail|send_?email|nodemailer|swaks|gmail|sendgrid|mailgun|postmark|mailjet|brevo|sendinblue|sib[-_]api"
    r"|\bEHLO\b|MAIL FROM:|" + _GRAPH_HOSTS + "|" + "|".join(ev.pattern for ev, _send in _MAIL_API_RULES), re.I)
# (file name, why) of each large script judged a send, for the denial (email-approval-gate.py): without it the agent
# rewords a command that no wording can help.
LARGE_SCRIPT_STOPS = []


def _large_script_sends(path, kind, read_script) -> bool:
    def stop(why):
        LARGE_SCRIPT_STOPS.append((os.path.basename(path), why))
        return True

    text = read_script(path, _LARGE_SCRIPT_LIMIT + 1)
    if text is None or len(text.encode("utf-8")) > _LARGE_SCRIPT_LIMIT:
        return stop(f"nagyobb, mint {_LARGE_SCRIPT_LIMIT // (1024 * 1024)} MiB, ekkorat a kapu nem olvas vegig")
    if kind == "py" and _ZIP_MAGIC in text:
        return stop("nagyobb, mint 1 MiB, es tomoritett archivum")
    plain = text.replace("\\/", "/")
    trace = _LARGE_SCRIPT_TRACE.search(plain)
    if trace or _graph_sends(plain):
        return stop("nagyobb, mint 1 MiB, es ekkora fajlban mar egy levelkuldesre utalo szo is kuldesnek szamit: "
                    + (repr(trace.group(0)[:40]) if trace else "Microsoft Graph kuldes"))
    imports = _PY_MAIL_IMPORT if kind == "py" else _NODE_MAIL_IMPORT
    for h in _local_helper_paths(path, text, kind, None):
        t = read_script(h, _SCRIPT_READ_LIMIT + 1)
        if t is None:
            continue
        if len(t.encode("utf-8")) > _SCRIPT_READ_LIMIT:
            return stop(f"nagyobb, mint 1 MiB, es a {os.path.basename(h)!r} segedfajlja is")
        if _text_sends(t, _mask_prose_literals(t, "py" if kind == "py" else "js"), imports):
            return True
    return False


def _judge_candidates(paths, kind, read_script):
    """(readable, verdict): a send when ANY readable candidate sends -- the candidates are where the script
    may be (cwd, each `cd` target), and which one runs is not known here; a file over the read limit is judged by
    _large_script_sends."""
    readable = False
    for path in paths:
        text = read_script(path, _SCRIPT_READ_LIMIT + 1)
        if text is None and kind == "py":
            path = os.path.join(path, "__main__.py")
            text = read_script(path, _SCRIPT_READ_LIMIT + 1)
        if text is None and kind == "node":
            # node runs DIR/package.json "main", else DIR/index.js; a main that cannot be read as named is a send
            pkg = read_script(os.path.join(path, "package.json"), _SCRIPT_READ_LIMIT + 1)
            main = None
            if pkg is not None:
                try:
                    data = json.loads(pkg)
                except ValueError:
                    return True, True
                main = data.get("main") if isinstance(data, dict) else None
            declared = isinstance(main, str) and main != ""
            path = os.path.normpath(os.path.join(path, main)) if declared else os.path.join(path, "index.js")
            text = read_script(path, _SCRIPT_READ_LIMIT + 1)
            if text is None and declared:
                return True, True
        if text is None:
            continue
        readable = True
        if kind == "py" and _ZIP_MAGIC in text:
            return True, True
        if len(text.encode("utf-8")) > _SCRIPT_READ_LIMIT:
            if _large_script_sends(path, kind, read_script):
                return True, True
        elif _file_sends(path, text, kind, read_script):
            return True, True
    return readable, False


def _python_module(rest):
    """MAILGATESCRIPT1027 R1: MOD of `-m MOD` / `-mMOD` / `-um MOD` among the interpreter options, else None
    (EMAILGATEOPT1207: read by _python_args, past every option python knows)."""
    return _python_args(rest)["module"]



# JSCDSEND1104 (Samu 69538 / 69623): a run is ADDRESSED when the command names a recipient: --to / --cc / --bcc (any
# value) or an e-mail address anywhere in it. The two gates differ HERE, and only here:
#   - the sub-agent gate (email-send-gate.mjs, a hard deny) calls the fail-closed branches (a missing or unreadable
#     script) a send only on an addressed run; an undecidable SCRIPT PATH (ISSUE2582, Samu 72403) and an undecidable
#     cd before a relative script or -m (MAILGATEBASHC1209) are a send there on every run too;
#   - this gate (the main agent's approval gate) keeps them fail-closed on every run: it guards the owner's real mail,
#     a script can carry the address inside, and the cost of a false positive is an approval request, not a denial.
# A READABLE sender is a send on both. script-run-cases.json holds both expected verdicts per row (main / sub).
_FAIL_CLOSED_NEEDS_ADDRESS = False
_EMAIL_IN_WORD = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")


def _run_is_addressed(rest, cmd_words) -> bool:
    return any(_ADDRESS_FLAG.match(w) or _EMAIL_IN_WORD.search(w) for w in list(rest) + list(cmd_words))


def _python_module_sends(module, cwd, cmd_words, read_script, addressed=False) -> bool:
    """MAILGATESCRIPT1027 R1: `python -m MOD` runs MOD.py or MOD/__main__.py under cwd or a cd target. An
    installed module cannot be read here, so with no readable candidate it is not a send."""
    if not re.match(r"^[\w.]+$", module):
        return False
    rel = module.replace(".", "/")
    bases, undecidable = _cd_bases(cwd, cmd_words)
    if undecidable and addressed:
        return True  # MAILGATESCRIPT1027 R2: a cd that cannot be resolved: fail-closed when addressed (JSCDSEND1104)
    paths = []
    for base in bases:
        paths += [os.path.normpath(os.path.join(base, rel + ".py")),
                  os.path.normpath(os.path.join(base, rel, "__main__.py"))]
    return _judge_candidates(paths, "py", read_script)[1]


def _head_runs_sender_script(toks, cwd, read_script, depth, cmd_words) -> bool:
    if not toks:
        return False
    prog = _basename(toks[0])
    rest = toks[1:]
    if _WRAPPER_SHELL.match(prog):
        if depth >= _SHELL_C_DEPTH:
            return False
        for i in range(len(rest) - 1):
            if not _SHELL_C_FLAG.match(rest[i]):
                continue
            # COPYSUBST1116 (Revizor 4111 L2): the tokenizer keeps `\$` inside double quotes, the shell does not, so
            # the body is judged as written AND with the double-quote escapes undone (this only adds a verdict)
            body = rest[i + 1]
            if any(script_run_sends(b, cwd, read_script, depth + 1, cmd_words)
                   for b in dict.fromkeys((body, _undo_dquote_escapes(body)))):
                return True
        return False
    if prog in ("builtin", "command"):
        # Revizor 4123 L2, 4138 L8: `builtin eval ...`, `builtin command eval ...`, `command -p eval ...`
        k = 0
        while k < len(rest) and (rest[k] in ("builtin", "command", "--") or (re.match(r"^-[pvV]+$", rest[k]))):
            k += 1
        if k < len(rest) and _basename(rest[k]) == "eval":
            prog, rest = "eval", rest[k + 1:]
    if prog == "eval":
        # COPYSUBST1116: eval runs its joined words as a command line
        if rest and rest[0] == "--":
            rest = rest[1:]   # Revizor 4123 L2: `eval -- ...`
        if depth >= _SHELL_C_DEPTH or not rest:
            return False
        line = " ".join(rest)
        return any(script_run_sends(b, cwd, read_script, depth + 1, cmd_words)
                   for b in dict.fromkeys((line, _undo_dquote_escapes(line))))
    # the fail-closed branches below fire when `addressed`: on this gate always (see _FAIL_CLOSED_NEEDS_ADDRESS)
    # Samu 69648 (3a): after a command-substitution cd, what runs is out of sight even without an address
    addressed = (not _FAIL_CLOSED_NEEDS_ADDRESS) or _SUBST_MARK in cmd_words or _run_is_addressed(rest, cmd_words)
    if _PYTHON.match(prog):
        pa = _python_args(rest)
        if pa["undecidable"]:
            return True  # EMAILGATEOPT1207: an option this gate cannot read hides where the script is
        module = pa["module"]
        script = None if module else pa["script"]
        if _address_flag_given(rest):
            # COPYGATEDRAFTFP1104: an address is a send (also under -m / -c, where no file is named), unless the script
            # file and everything it imports is visible here and the walk finds no send (_py_walk_verdict). A PYTHON*
            # setting in the command can change what an import loads, so it keeps the old rule. Bence 69343 / Samu
            # 69345: code the interpreter runs at START-UP, before the script (a .pth line, sitecustomize,
            # usercustomize in a writable site-packages), is not visible to the walk; only -I with -S (or -E -s -S)
            # turns it off, so without them the old rule holds (the approval gate names the fix: draft_isolation_hint).
            # EMAILGATEOPT1207: a module imported before the script (-W category, -X presite) is outside the walk
            if pa["imports"] or not _address_run_judgeable(rest, module, script, cwd, cmd_words, toks[0]):
                return True
            return _py_address_run_sends(_resolve_script_paths(script, cwd, cmd_words), read_script)
        # EMAILGATEOPT1207: -W category / -X presite modules: python imports them from the script's folder (or the cwd)
        # before the script
        script_dirs = [os.path.dirname(p) for p in _resolve_script_paths(script, cwd, cmd_words)] if script is not None else []
        import_words = list(cmd_words) + [w for d in script_dirs for w in ("cd", d)]
        if any(_python_module_sends(m, cwd, import_words, read_script, addressed) for m in pa["imports"]):
            return True
        if module:
            return _python_module_sends(module, cwd, cmd_words, read_script, addressed)
        kind = "py"
    elif _NODEISH.match(prog):
        # EMAILGATEOPT1207: the runtime's own options are read, so the script is found past them
        return _runtime_run_sends(prog, rest, cwd, read_script, depth, cmd_words, addressed)
    elif _PKG_RUNNER.match(prog):
        # EMAILGATEOPT1207 (Dani 91432 F3): bunx / pnpm exec|dlx / yarn dlx|exec / npm exec|x run a runner like npx
        return _pkg_run_sends(prog, rest, cwd, read_script, depth, cmd_words, addressed)
    elif _subst_artefact(toks[0]):
        return False  # Samu 69682: a piece of a cut command substitution, not a file that runs
    elif _SCRIPT_FILE.search(toks[0]) or "/" in toks[0]:
        # a directly executed file: its #! line picks the interpreter, else its extension
        # MAILGATESCRIPT1027 R1: every candidate is judged on its own, with its own kind
        paths = _resolve_script_paths(toks[0], cwd, cmd_words)
        ext_kind = "py" if re.search(r"\.py$", toks[0], re.I) else "node" if _SCRIPT_FILE.search(toks[0]) else None
        if addressed and _relative_under_undecidable_cd(toks[0], cwd, cmd_words):
            return True
        addr = _address_flag_given(rest)
        readable = False
        for p in paths:
            head = read_script(p, _SHEBANG_READ_LIMIT)
            if head is None:
                continue
            kind = _shebang_kind(head) or ext_kind
            if not kind:
                continue
            if addr:
                return True
            readable = True
            if _judge_candidates([p], kind, read_script)[1]:
                return True
        if readable:
            return False
        if not ext_kind:
            # no candidate with a kind is readable: a #! line cannot be known, the extension gives none
            return False
        # the kind is known and no candidate is readable: fail-closed when addressed; an undecidable path always
        return addressed or bool(_UNDECIDABLE_PATH.search(toks[0]))
    else:
        return False
    if script is None:
        return False
    return _script_operand_sends(script, prog, kind, cwd, read_script, cmd_words, addressed)


def _script_operand_sends(script, prog, kind, cwd, read_script, cmd_words, addressed) -> bool:
    """The script operand of an interpreter run (also a module a JS runtime preloads by path, EMAILGATEOPT1207)."""
    if _UNDECIDABLE_PATH.search(script):
        return True  # what runs is undecidable here: a send, addressed or not (ISSUE2582: the JS twin agrees now)
    if addressed and _relative_under_undecidable_cd(script, cwd, cmd_words):
        return True  # MAILGATESCRIPT1027 R1: a relative script after a cd that cannot be resolved: fail-closed
    paths = _resolve_script_paths(script, cwd, cmd_words)
    if prog in ("node", "nodejs") and not re.search(r"\.[^/]*$", _basename(script)):
        # Samu 69538: node loads an extensionless script as X, X.js or X.json; a native X.node addon cannot be read here
        # nodejs is the same runtime as node, so the extensionless-load rule applies to it too.
        if addressed and any(read_script(p + ".node", _SHEBANG_READ_LIMIT) is not None for p in paths):
            return True
        paths = [c for p in paths for c in (p, p + ".js", p + ".json")]
    readable, verdict = _judge_candidates(paths, kind, read_script)
    if readable:
        return verdict
    # a missing script is a send when addressed; `bun test` is not
    return addressed and bool(_SCRIPT_FILE.search(script) or "/" in script)


# Samu 69538: the tokenizer cuts a command substitution out of its word, so `cd $(git rev-parse --show-toplevel)` and a
# backtick cd reach _cd_bases as a bare `cd`. Read on the raw command: such a cd or pushd is an undecidable cd.
_SUBST_CD = re.compile(r"""(?:^|[\s;&|(!{])(?:cd|pushd)(?:\s+-\S*)*\s+["']?[^\s;&|"']*(?:\$\(|`)""")
_SUBST_MARK = "$CMD_SUBST_CD"  # the undecidable cd word handed on for it


def _subst_artefact(t) -> bool:
    """Samu 69682 (1): a head that starts with whitespace, or has more `)` than `(`, is a piece of a command
    substitution the tokenizer cut (`H="$(cd "$(...)" && pwd)/x"`), not a file run by path. The JS twin agrees."""
    return bool(re.match(r"\s", t)) or t.count(")") > t.count("(")


# Samu 69682 (2): $(dirname P) / $(basename P) / $(realpath P) with a literal P are resolved on the raw command before
# tokenizing (nested too); with a variable argument the substitution becomes an outside variable. See the JS twin.
_DET_SUBST = re.compile(r"""\$\(\s*(dirname|basename|realpath)\s+(?:"([^"$`\\]*)"|'([^']*)'|([^\s$`'"()|;&<>*?\[\]{}\\]+)|("?)(\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*|[0-9]))\5)\s*\)""")
_OUTSIDE_PATH_VAR = "$GATE_OUTSIDE_PATH"
_SAFE_LITERAL = re.compile(r"""^[^\s$`'"()|;&<>*?\[\]{}\\]+$""")


def _det_subst_value(fn, p, cwd):
    if fn == "dirname":
        s = p.rstrip("/") or "/"
        if s == "/":
            return "/"
        i = s.rfind("/")
        if i < 0:
            return "."
        return s[:i].rstrip("/") or "/"
    if fn == "basename":
        s = p.rstrip("/")
        return "/" if s == "" else s.split("/")[-1]
    if os.path.isabs(p):
        ab = p
    elif isinstance(cwd, str) and os.path.isabs(cwd):
        ab = os.path.join(cwd, p)
    else:
        return None
    return os.path.realpath(ab) if os.path.exists(ab) else os.path.normpath(ab)


def _resolve_deterministic_subst(cmd, cwd):
    s = cmd
    for _ in range(16):
        m = _DET_SUBST.search(s)
        if not m:
            break
        if m.group(6) is not None:
            v = _OUTSIDE_PATH_VAR
        else:
            p = next(g for g in (m.group(2), m.group(3), m.group(4)) if g is not None)
            v = _OUTSIDE_PATH_VAR if p == _OUTSIDE_PATH_VAR else _det_subst_value(m.group(1), p, cwd)
            if v is None or not (v == _OUTSIDE_PATH_VAR or _SAFE_LITERAL.match(v)):
                break
        s = s[:m.start()] + v + s[m.end():]
    return s


_VAR_REF = re.compile(r"^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$")


def _assigned_cd_dirs(segments):
    """Samu 69648 (3a): `D=dir; cd $D` (also `export D=dir`): the literal dirs the command itself assigns to a cd's
    variable, handed on as more cd words. The `cd $D` stays undecidable too; a VAR set only outside is not resolved."""
    vars_, out = {}, []
    for toks in segments:
        assigns = toks[1:] if toks and toks[0] == "export" else toks
        if assigns and all(_ENV_ASSIGN.match(t) for t in assigns):
            for t in assigns:
                name, v = t.split("=", 1)
                if v == "" or _UNDECIDABLE_PATH.search(v):
                    vars_.pop(name, None)
                else:
                    vars_[name] = v
            continue
        for i in range(1, len(toks)):
            prev = toks[i - 1]
            if prev not in ("cd", "pushd") and not (prev == "--" and i >= 2 and toks[i - 2] in ("cd", "pushd")):
                continue
            m = _VAR_REF.match(toks[i])
            v = vars_.get(m.group(1) or m.group(2)) if m else None
            if v is not None:
                out.append(v)
    return out


def _py_isolated(rest) -> bool:
    """The interpreter options before the script turn off every start-up code path: -I with -S (`-I -S`, `-IS`,
    `-SI`), or -E with -s and -S. A joined -X / -W value and anything after a -c / -m letter is not an option letter."""
    letters = set()
    i = 0
    while i < len(rest):
        t = rest[i]
        if t in _PY_OPT_WITH_ARG:
            i += 2
            continue
        if t == "-" or t == "--" or not t.startswith("-") or t.startswith("--"):
            if t.startswith("--") and t != "--":
                i += 1
                continue
            break
        for ch in t[1:]:
            if ch in "cmXW":
                break
            letters.add(ch)
        if re.search(r"[cm]", t[1:]):
            break
        i += 1
    return ("I" in letters and "S" in letters) or {"E", "s", "S"} <= letters


# Bence 69412 / Samu 69415: the walk is only meaningful for the real interpreter. A program merely NAMED python3 (an
# absolute or relative path, a PATH change in the command, a shell function, alias or hash entry of that name) is
# whatever it is, so the address rule holds for it. Accepted: a bare python/python3[.x] with no such change, or an
# absolute path in a system bin directory. Stated limit: a PATH or alias set in a shell profile, and a same-named
# program put into a writable system bin directory, are not visible in the command.
_PY_BARE_INTERPRETER = re.compile(r"^python(?:3(?:\.\d+)?)?$")
_PY_SYSTEM_INTERPRETER = re.compile(r"^/(?:usr/bin|usr/local/bin|opt/homebrew/bin)/python(?:3(?:\.\d+)?)?$")
_PY_NAME_REBOUND = re.compile(r"\bpython[\w.]*\s*\(\s*\)|\bfunction\s+python|\balias\b|\bhash\b|\benable\b")
# The tokenizer splits `python3() { ...; }` at the parentheses, so a function definition is found on the raw
# command and handed on as this marker word.
_PY_FUNC_DEF_RAW = re.compile(r"\bpython[\w.]*\s*\(\s*\)|\bfunction\s+python")
_PY_REBOUND_MARK = "__python_name_rebound__"


def _py_interpreter_is_real(prog_word, cmd_words) -> bool:
    # a PATH change anywhere in the command (a prefix, export, env PATH=, PATH+=), or env -P (macOS: another search path)
    if any(re.match(r"^PATH\+?=", w) for w in cmd_words):
        return False
    if "env" in cmd_words and any(w.startswith("-P") for w in cmd_words):
        return False
    if _PY_REBOUND_MARK in cmd_words or _PY_NAME_REBOUND.search(" ".join(cmd_words)):
        return False
    return bool(_PY_BARE_INTERPRETER.match(prog_word) or _PY_SYSTEM_INTERPRETER.match(prog_word))


def _address_run_judgeable(rest, module, script, cwd, cmd_words, prog_word="python3") -> bool:
    """A python run with an address may be judged by its script's content (the walk) only in these shapes."""
    return not (module or script is None or _UNDECIDABLE_PATH.search(script)
                or _relative_under_undecidable_cd(script, cwd, cmd_words)
                or any(re.match(r"^PYTHON\w*=", w) for w in cmd_words)
                or not _py_isolated(rest)
                or not _py_interpreter_is_real(prog_word, cmd_words))


def draft_isolation_hint(cmd: str, cwd, read_script=None) -> bool:
    """True when a python run with an address is a send only because the interpreter was not isolated: run with -I -S
    it would be judged by its content, and its script walks clean (the approval gate names the fix then)."""
    if read_script is None:
        read_script = _read_script_head
    try:
        segments = _segments_tokens(cmd)
    except ValueError:
        return False
    cmd_words = [w for toks in segments for w in toks] + ([_PY_REBOUND_MARK] if _PY_FUNC_DEF_RAW.search(cmd) else [])
    for toks in segments:
        for h in _command_heads(toks):
            if not h or not _PYTHON.match(_basename(h[0])):
                continue
            rest = h[1:]
            if not _address_flag_given(rest) or _py_isolated(rest):
                continue
            module = _python_module(rest)
            script = None if module else _python_script_operand(rest)[0]
            if not _address_run_judgeable(["-I", "-S"] + list(rest), module, script, cwd, cmd_words, h[0]):
                continue
            if not _py_address_run_sends(_resolve_script_paths(script, cwd, cmd_words), read_script):
                return True
    return False


# EMAILGATESUBST1116: a send command built by process substitution, a here-string, a stdin heredoc or xargs is
# refused as unverifiable (fail-closed refusal, not expansion: the shell is not re-implemented here). Every gate that
# classifies Bash sends calls unverifiable_send_construction FIRST and refuses on True with its own wording: this
# file's main(), email-approval-gate.py (at every level) and the JS twin unverifiableSendConstruction in
# email-send-gate.mjs; unverifiable-construction-cases.json binds the two copies. A segment is refused when BOTH hold:
#   (a) its program text or argument list is built by one of the class mechanisms:
#       - a shell (sh, bash, zsh, dash), source / `.`, python or a JS runtime (not npx) reads its PROGRAM from a
#         process substitution (`<(...)`, zsh `=(...)`: as the script operand, or stdin redirected from one), from a
#         here-string, or from a stdin heredoc, also through a pipe from a segment whose program only copies such a
#         stdin (cat with no file operand, tee: _uv_copier_output); /dev/stdin, /dev/fd/0 and /proc/self/fd/0 as the
#         script operand are stdin, another /dev/fd/N is undecidable;
#       - xargs (or gxargs) builds the argument list of its command template;
#   (b) the built text could be a send. The text the gate can read is judged with the gates' existing markers: a
#       shell's text with is_send_invocation, script_run_sends and this rule one level deeper, an interpreter's text
#       with the heredoc code rule (_heredoc_body_sends). A text it cannot read cannot be told, which counts as a send:
#       a process substitution whose command is not one literal echo / printf, a text that is one expansion as a
#       whole (`"$CMD"`, `"$(cat f)"`), a `<` left at a segment end (a substitution the scanner did not mark), a heredoc
#       without a readable body. An xargs template is judged AS WRITTEN with the send markers; an address probe stands
#       in for what xargs adds only where that is a recipient value: the template ends in a recipient flag (--to /
#       --cc / --bcc, an argparse prefix of one, curl's --mail-rcpt), or the -I / -J / -i / --replace string is in
#       the word right after one (or glued to one with `=`). A shell -c program in the template is judged with the replace
#       string and the positional parameters as that address; a -c program that IS the input cannot be told. A helper
#       script that xargs runs is judged by the script-run rule as before, not here (Marveen's real-traffic control).
# A shell `-c` string and an eval line are searched for the same shapes one level deeper (up to _SHELL_C_DEPTH).
# Not in the class, so not refused here: a data argument or the stdin of a program whose script is a file (the send
# forms the other rules judge, e.g. `python3 send.py --to x < body.txt`), a pipe from another producer into a
# program, a program other than the shells / interpreters above, and a value no xargs probe stands for.
# EMAILGATEPIPESH1116: a send whose command text a producer pipes or hands to a shell is refused the same way. The
# producers, whose output text is judged like a heredoc's (a text that cannot be computed cannot be told = a send):
#   - echo / printf (by path, behind a wrapper or `builtin`): echo's words with -n / -e / -E stepped over, a
#     backslash left in the text = cannot be told; printf's format with only %s / %% specifiers filled from its
#     arguments (the format repeats while arguments remain), another specifier or a backslash escape other than \n /
#     \t = cannot be told, `printf -v` prints nothing;
#   - a copier (cat with no file operand, tee) passes on the text of its stdin, a pipe included, so a chain of
#     copiers carries the text through;
#   - a subshell `( ... )` or a brace group `{ ...; }` writes the texts of the producers at its top level (a segment
#     that pipes into another one inside the group writes into that pipe, not out of the group); a pipe into a group
#     reaches the group's first command;
#   - a command substitution that is the whole `-c` string of a shell or the whole argument of eval (quoted
#     `"$(...)"` / a backquote pair, or an unquoted `$(...)` right after eval / a -c flag): its inner command's
#     producer output is the program text; a substitution whose inner command is no producer stays out of the class
#     (`eval "$(ssh-agent -s)"`, `bash -c "$(curl ...)"`), an unbalanced one cannot be told;
#   - parallel is judged like xargs: its `{}` (any `{...}` replacement string) is the replace string when the
#     template has one, else its input is appended; the words after `:::` / `::::` are its input, not the template.
#   - review round 1: an unquoted `$(...)` or backquote pair in an echo / printf word is replaced by its inner
#     command's producer output as the shell splits it (trailing newlines dropped, blanks collapsed; a word that is
#     only the substitution gives its fields); an inner command that is no producer, an unclosed one, or one nested
#     deeper than _SHELL_C_DEPTH cannot be told; the inner command is still judged for the class in its own right.
#     An unquoted backquote pair right after eval / a -c flag is read like `$(...)` there. `2>&1` / `&>` stay
#     inside their command (the tokenizer would cut the command at the `&`).
# Not producers (so a pipe from them stays out of the class): any other program and a cat with a file operand.
_UNVERIFIABLE_HINT = re.compile(r"<<|<\(|=\(|xargs|parallel|\||\$\(|`")
_UV_MARK = re.compile(r"^__GATE(HEREDOC|PROCSUBST)(\d+)__$")
_UV_PIPE_OUT, _UV_PIPE_IN = "__GATEPIPEOUT__", "__GATEPIPEIN__"
_UV_GROUP_OPEN, _UV_GROUP_CLOSE = "__GATEGROUPOPEN__", "__GATEGROUPCLOSE__"
_UV_CMDSUBST = re.compile(r"^__GATECMDSUBST(\d+)__$")
_UV_SUBST_ARG = re.compile(r"[\s;&|(](?:eval|-[a-zA-Z]*c[a-zA-Z]*)[ \t]+$")   # an unquoted `$(` right after it
_UV_PAR_REPL = re.compile(r"\{[^{}\s]*\}")   # parallel's replacement strings ({}, {.}, {1}, ...)
_UV_PAR_ARGS = (":::", "::::", ":::+", "::::+")
_UV_WORDSUBST = re.compile(r"__GATEWORDSUBST(\d+)__")   # EMAILGATEPIPESH1116 R1: a substitution in a producer word
_UV_PRODUCER_SKIP = ("{", "!", "if", "then", "else", "elif", "do", "while", "until", "time", "command", "builtin",
                     "nohup", "exec", "env")
_UV_SUBST_SCANS = 64   # substitutions after eval / -c read per command; one more cannot be told (bounds the time)
_UV_COPIERS = ("cat", "tee")   # a program whose standard output is its standard input
_UV_STDIN_PATHS = ("/dev/stdin", "/dev/fd/0", "/proc/self/fd/0")
_UV_FD_PATH = re.compile(r"^/(?:dev/fd|proc/self/fd)/\d+$")
_UV_WHOLE_EXPANSION = re.compile(r"^\s*(?:\$(?:\w+|\{[^}]*\}|\(.*\)|[@*#?$!-])|`.*`)\s*$", re.S)
_UV_PROBE_ADDR = "x@unverifiable.invalid"
_UV_RCPT_FLAG = re.compile(r"^--(?:to?|cc?|bcc?|b|mail-rcpt)$")   # with argparse prefixes; curl's recipient
_UV_RCPT_GLUED = re.compile(r"^--(?:to?|cc?|bcc?|b|mail-rcpt)=")
_UV_POSITIONAL = re.compile(r"\$(?:[0-9@*]|\{[0-9@*]\})")
_XARGS_SHORT_VAL = "adEIJLnPRsS"   # GNU and BSD xargs options that take a value
_XARGS_SHORT_OPT = "eil"           # an optional value, glued only
_XARGS_SHORT_FLAG = "0oprtx"
_XARGS_LONG_VAL = ("arg-file", "delimiter", "max-args", "max-procs", "max-chars", "process-slot-var")
_XARGS_LONG_FLAG = ("null", "no-run-if-empty", "interactive", "verbose", "exit", "open-tty", "show-limits", "help",
                    "version", "eof", "max-lines", "replace")


def _uv_mark(cmd: str, texts: list) -> str:
    """the command with every heredoc and every unquoted process substitution replaced by a placeholder word; their
    texts are appended to `texts` (a process substitution's entry is its inner COMMAND, a heredoc's its body)"""
    def heredoc(m):
        texts.append(("heredoc", m.group(0)[len(m.group(1)) + 1:len(m.group(0)) - len(m.group(3))]))
        head = re.match(r"<<-?\s*(['\"]?)\w+\1", m.group(1))
        sep = "" if re.search(r"(?:^|[\s;&|(])\d+$", m.string[:m.start()]) else " "   # `0<<TAG` keeps its fd
        return f"{sep}<< __GATEHEREDOC{len(texts) - 1}__" + m.group(1)[head.end():]
    parts, last = [], 0
    for m in _heredoc_matches(cmd, _UV_HEREDOC_OPEN, 4, 3):
        parts.append(cmd[last:m.start()] + heredoc(m))
        last = m.end()
    cmd = "".join(parts) + cmd[last:]
    out, q, i, n = [], None, 0, len(cmd)
    parens = []   # "s" for an open `$(`, "g" for a group `(`: which `)` closes a group
    scans = 0     # substitution scans after eval / -c, each up to the end of the command: bounded
    cmd_start, starts, first = 0, [], {}   # where the current simple command starts in `out` (R1)
    while i < n:
        ch = cmd[i]
        if q:
            if ch == "\\" and q == '"' and i + 1 < n:
                out.append(cmd[i:i + 2]); i += 2; continue
            if ch == q:
                q = None
            out.append(ch); i += 1; continue
        if ch == '"' and cmd[i + 1:i + 3] == "$(" and _uv_subst_arg(out):
            # EMAILGATEPIPESH1116: a whole `"$(...)"` right after eval / a -c flag: the substitution opens its own
            # quoting, so the word is replaced by one that stands for it (its commands are judged through it)
            scans += 1
            end = _uv_close_paren(cmd, i + 3) if scans <= _UV_SUBST_SCANS else -2
            if 0 < end < n and cmd[end] == '"':
                texts.append(("cmdsubst", cmd[i + 3:end - 1]))
                out.append(f" __GATECMDSUBST{len(texts) - 1}__ ")
                i = end + 1
                continue
            if end == -2:   # past the scan bound: cannot be told
                texts.append(("cmdsubst", None))
                out.append(f" __GATECMDSUBST{len(texts) - 1}__ ")
        if ch in "'\"":
            q = ch; out.append(ch); i += 1; continue
        if ch == "\\" and i + 1 < n:
            out.append(cmd[i:i + 2]); i += 2; continue
        if ch == "`":
            # EMAILGATEPIPESH1116 R1: an unquoted backquote pair after eval / a -c flag, or in a producer's word
            kind = ("cmdsubst" if _uv_subst_arg(out) else
                    "wordsubst" if _uv_producer_context(out, cmd_start, first) else None)
            if kind:
                j = i + 1
                while j < n and cmd[j] != "`":
                    j += 2 if cmd[j] == "\\" else 1
                texts.append((kind, cmd[i + 1:j] if j < n else None))
                out.append(f" __GATECMDSUBST{len(texts) - 1}__ " if kind == "cmdsubst"
                           else f"__GATEWORDSUBST{len(texts) - 1}__")
                i = j + 1
                continue
            out.append(ch); i += 1; cmd_start = len(out); continue
        if ch == "&" and ((i > 0 and cmd[i - 1] in "<>") or cmd[i + 1:i + 2] == ">"):
            i += 1   # R1: `2>&1`, `&>f`: a redirection, not a separator (the tokenizer would cut the command there)
            continue
        if ch in ";&\n":
            out.append(ch); i += 1; cmd_start = len(out); continue
        if ch == "#" and (i == 0 or cmd[i - 1] in " \t\n;&|("):
            while i < n and cmd[i] != "\n":   # a comment: an apostrophe in it opens no quote
                out.append(cmd[i]); i += 1
            continue
        if ch == "|" and not (i > 0 and cmd[i - 1] == ">"):
            if i + 1 < n and cmd[i + 1] == "|":
                out.append("||"); i += 2; cmd_start = len(out); continue
            # a pipe: the segment before it ends in _UV_PIPE_OUT, the one after it starts with _UV_PIPE_IN
            out.append(f" {_UV_PIPE_OUT} | {_UV_PIPE_IN} ")
            i += 2 if i + 1 < n and cmd[i + 1] == "&" else 1
            cmd_start = len(out)
            continue
        if i + 1 < n and cmd[i + 1] == "(" and (ch == "<" or (ch == "=" and (i == 0 or cmd[i - 1] in " \t\n;&|(<"))):
            depth, j, iq = 1, i + 2, None
            while j < n and depth > 0:
                c = cmd[j]
                j += 1
                if iq:
                    if c == iq:
                        iq = None
                    continue
                if c in "'\"":
                    iq = c
                elif c == "(":
                    depth += 1
                elif c == ")":
                    depth -= 1
            texts.append(("procsubst", cmd[i + 2:j - 1] if depth == 0 else None))
            out.append(f" __GATEPROCSUBST{len(texts) - 1}__ ")
            i = j
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            # EMAILGATEPIPESH1116: right after eval / a -c flag the substitution's inner command is recorded and a
            # word stands for it there; the substitution itself is still scanned (its commands are judged as before)
            if _uv_subst_arg(out):
                scans += 1
                end = _uv_close_paren(cmd, i + 2) if scans <= _UV_SUBST_SCANS else -1   # past the bound: cannot tell
                texts.append(("cmdsubst", cmd[i + 2:end - 1] if end > 0 else None))
                out.append(f" __GATECMDSUBST{len(texts) - 1}__ ")
            elif _uv_producer_context(out, cmd_start, first):
                # EMAILGATEPIPESH1116 R1: an unquoted substitution in an echo / printf word: one glued word stands
                # for it, and its inner command is judged through it (_uv_wordsubst_sends)
                end = _uv_close_paren(cmd, i + 2)
                texts.append(("wordsubst", cmd[i + 2:end - 1] if end > 0 else None))
                out.append(f"__GATEWORDSUBST{len(texts) - 1}__")
                i = end if end > 0 else n
                continue
            parens.append("s")
            starts.append(cmd_start)
            out.append("$("); i += 2; cmd_start = len(out); continue
        if ch == "(":
            parens.append("g")
            out.append(f"( {_UV_GROUP_OPEN} "); i += 1; cmd_start = len(out); continue
        if ch == ")" and parens:
            if parens.pop() == "g":
                out.append(f") {_UV_GROUP_CLOSE} "); i += 1; cmd_start = len(out); continue
            cmd_start = starts.pop() if starts else len(out)
        out.append(ch); i += 1
    return "".join(out)


def _uv_producer_context(out, start, cache) -> bool:
    """EMAILGATEPIPESH1116 R1: the simple command scanned since `start` is an echo / printf (behind keywords,
    assignments and plain launchers) whose name is a complete word; cached per command start"""
    if start in cache:
        return cache[start]
    text = "".join(out[start:])
    words = text.split()
    while words and (words[0] in _UV_PRODUCER_SKIP or re.match(r"^[A-Za-z0-9_]+=", words[0])):
        words = words[1:]
    # the substitution in the command name itself (no complete name before it) makes no producer
    cache[start] = (bool(words) and (len(words) > 1 or text[-1:].isspace())
                    and _basename(words[0]) in ("echo", "printf"))
    return cache[start]


def _uv_subst_arg(out) -> bool:
    """the scanned text so far ends in eval or a -c flag and blanks (its last 64 characters are read)"""
    tail = "".join(out[-64:])
    return bool(_UV_SUBST_ARG.search((" " if len(out) <= 64 and len(tail) <= 64 else "x") + tail[-64:]))


def _uv_close_paren(s: str, j: int) -> int:
    """the index after the `)` that closes a `(` opened right before index j (quote-aware as the process
    substitution scan above); -1 when it is not closed"""
    depth, iq = 1, None
    for m in re.compile("['\"()]").finditer(s, j):
        c = m[0]
        if iq:
            if c == iq:
                iq = None
        elif c in "'\"":
            iq = c
        else:
            depth += 1 if c == "(" else -1
            if depth == 0:
                return m.end()
    return -1


def _uv_produced_text(inner):
    """the text a process substitution's command writes, when it is one literal echo or printf; else None"""
    if inner is None:
        return None
    try:
        segs = _segments_tokens(inner)
    except ValueError:
        return None
    if len(segs) != 1 or not segs[0]:
        return None
    printed = _uv_printed(segs[0])
    return printed[1] if printed else None


def _uv_printed(words):
    """EMAILGATEPIPESH1116: ("text", the text an echo / printf command prints, or None when it cannot be computed);
    None when the command is no echo / printf or prints nothing (`printf -v`)"""
    prog, words = _basename(words[0]), list(words[1:])
    if prog == "echo":
        while words and re.match(r"^-[neE]+$", words[0]):
            words = words[1:]
        text = " ".join(words)
        return ("text", None if "\\" in text else text)
    if prog != "printf":
        return None
    if words and words[0] == "--":
        words = words[1:]
    if not words or words[0].startswith("-v"):
        return None
    fmt = words[0].replace("\\n", "\n").replace("\\t", "\t")
    specs = re.findall(r"%(.|$)", fmt, re.S)
    if "\\" in fmt or any(s not in ("s", "%") for s in specs):
        return ("text", None)
    args, n = words[1:], specs.count("s")

    def fill(chunk):
        it = iter(chunk)
        return re.sub(r"%([s%])", lambda m: "%" if m.group(1) == "%" else next(it, ""), fmt)
    if n == 0 or not args:
        return ("text", fill([]))
    if -(-len(args) // n) * (len(fmt) - 2 * n) + sum(map(len, args)) > 2 * sum(map(len, words)) + 4096:
        return ("text", None)   # the format repeated far beyond the command's own length: not computed (time bound)
    return ("text", "".join(fill(args[k:k + n]) for k in range(0, len(args), n)))


def _uv_text(word, texts):
    """(is a placeholder, its readable program text or None) for a word"""
    m = _UV_MARK.match(word or "")
    if not m:
        return False, None
    kind, text = texts[int(m.group(2))]
    return True, (_uv_produced_text(text) if kind == "procsubst" else text)


def _uv_stdin_and_args(rest, texts, feed=None):
    """(stdin feed, the words without redirections); a feed is ("text", str or None) or ("file",); `feed` is what a
    pipe brings in, and a redirection overrides it"""
    args, i = [], 0
    while i < len(rest):
        t = rest[i]
        nxt = rest[i + 1] if i + 1 < len(rest) else ""
        m = (re.match(r"^(\d*)(<<<)(.*)$", t, re.S) or re.match(r"^(\d*)(<<-?)(.*)$", t, re.S)
             or re.match(r"^(\d*)(<)(.*)$", t, re.S))
        if m:
            target = m.group(3) or nxt
            if m.group(1) in ("", "0"):
                if m.group(2) == "<<<":
                    feed = ("text", target)
                else:
                    marked, text = _uv_text(target, texts)
                    feed = ("text", text) if (marked or m.group(2) != "<") else ("file",)
            i += 1 if m.group(3) else 2
            continue
        m = re.match(r"^(\d*|&)>>?\|?(.*)$", t, re.S)
        if m:
            i += 1 if m.group(2) else 2
            continue
        args.append(t)
        i += 1
    return feed, args


def _uv_program_source(kind, prog, args):
    """("file", word) | ("string", word) | ("stdin", None) | (None, None): where the program text comes from"""
    if kind == "sh":
        i, forced = 0, False
        while i < len(args):
            t = args[i]
            if t in ("--", "-"):
                i += 1
                break
            if t in ("--rcfile", "--init-file"):
                i += 2
                continue
            if t.startswith("--"):
                i += 1
                continue
            if t[:1] in ("-", "+") and len(t) > 1:
                if t[0] == "-" and "c" in t[1:]:
                    return "string", (args[i + 1] if i + 1 < len(args) else "")
                forced = forced or (t[0] == "-" and "s" in t[1:])
                i += 2 if ("o" in t[1:] or "O" in t[1:]) else 1
                continue
            break
        return ("stdin", None) if forced or i >= len(args) else ("file", args[i])
    if kind == "src":
        words = [t for t in args if t != "--"]
        return ("file", words[0]) if words else (None, None)
    if kind == "py":
        script, stdin, _ = _python_script_operand(args)
        if script is not None:
            return "file", script
        if stdin or not any(re.match(r"^-[cm]", t) for t in args):
            return "stdin", None
        return None, None
    if any(t in ("-e", "-p", "--eval", "--print") or t.startswith(("--eval=", "--print=")) for t in args):
        return None, None
    script = _node_script_operand(prog, args)
    return ("file", script) if script is not None else ("stdin", None)


def _uv_program_text_sends(kind, text, cwd, depth, texts) -> bool:
    if text is None or _UV_WHOLE_EXPANSION.match(text):
        return True   # cannot be told: counts as a send
    if kind in ("sh", "src"):
        return bool(_program_sends(text) or script_run_sends(text, cwd)
                    or (depth < _SHELL_C_DEPTH and _uv_sends(text, cwd, depth + 1, texts)))
    return _heredoc_body_sends(text, kind)


def _uv_copier_output(head, texts, pipe_feed=None):
    """EMAILGATESUBST1116 (Dani's #2842 review B1): the text a pipeline segment writes into the pipe when its program
    only copies its stdin -- cat with no file operand (only switches, `-` and `--`) or tee (its file operands are
    extra outputs), behind any path or wrapper -- and that stdin is a heredoc or a here-string in any spelling, or
    (EMAILGATEPIPESH1116) the text a producer pipes in. ("text", None) when that text is unreadable; None when the
    segment is no such copier."""
    prog = _basename(head[0])
    if prog not in _UV_COPIERS:
        return None
    feed, args = _uv_stdin_and_args(head[1:], texts, pipe_feed)
    if feed is None or feed[0] != "text":
        return None
    if prog == "cat" and any(not a.startswith("-") for a in args):
        return None   # a file operand: the output is not only the stdin
    return feed


def _uv_head_output(head, texts, pipe_feed=None):
    """EMAILGATEPIPESH1116: what a command writes to its stdout when it is a producer (echo / printf, a copier):
    ("text", str or None); None when it is no producer"""
    prog, rest = _basename(head[0]), list(head[1:])
    while prog == "builtin" and rest:
        prog, rest = _basename(rest[0]), rest[1:]
    if prog in ("echo", "printf"):
        words = _uv_resolve_words(_uv_stdin_and_args(rest, texts)[1], texts)
        return ("text", None) if words is None else _uv_printed([prog] + words)
    return _uv_copier_output(head, texts, pipe_feed)


def _uv_resolve_words(words, texts):
    """EMAILGATEPIPESH1116 R1: a producer's words with each substitution replaced by its inner producer's output as
    the shell splits it (trailing newlines dropped, blanks collapsed; a word that is only the substitution becomes
    its fields); None when one of them cannot be computed"""
    out = []
    for w in words:
        if not _UV_WORDSUBST.search(w):
            out.append(w)
            continue
        vals = [texts[int(k)][2][1] if len(texts[int(k)]) > 2 else None for k in _UV_WORDSUBST.findall(w)]
        if any(v is None for v in vals):
            return None
        it = iter(vals)
        r = _UV_WORDSUBST.sub(lambda m: re.sub(r"\s+", " ", next(it).rstrip("\n")), w)
        out.extend(r.split() if _UV_WORDSUBST.fullmatch(w) else [r])
    return out


def _uv_wordsubst_sends(k, cwd, depth, texts) -> bool:
    """EMAILGATEPIPESH1116 R1: judge the inner command of a substitution in a producer word (as the scan would have
    judged it in place) and keep its producer output for _uv_resolve_words; no producer = cannot be told"""
    entry = texts[k]
    if len(entry) > 2:
        return False
    if entry[1] is None:
        texts[k] = ("wordsubst", None, ("text", None))
        return False
    if depth >= _SHELL_C_DEPTH:
        texts[k] = ("wordsubst", entry[1], ("text", None))
        return True   # nested beyond the bound: cannot be told
    outs = []
    if _uv_sends(entry[1], cwd, depth + 1, texts, outs):
        return True
    texts[k] = ("wordsubst", entry[1], _uv_join(outs) or ("text", None))
    return False


def _uv_join(feeds):
    """the texts of several producers written one after another; None when there is none"""
    if not feeds:
        return None
    if any(f[1] is None for f in feeds):
        return ("text", None)
    return ("text", "\n".join(f[1] for f in feeds))


def _uv_subst_sends(words, cwd, depth, texts) -> bool:
    """EMAILGATEPIPESH1116: a -c string / an eval argument that is one command substitution as a whole, whose inner
    command is a producer: its output is the program text, judged like a heredoc's"""
    m = _UV_CMDSUBST.match(words[0])
    if not m and len(words) != 1:
        return False
    s = words[0].strip()
    if m:
        inner = texts[int(m.group(1))][1]
    elif len(s) > 1 and s[0] == s[-1] == "`" and "`" not in s[1:-1]:
        inner = s[1:-1]
    elif s.startswith("$(") and s.endswith(")") and _uv_close_paren(s, 2) == len(s):
        inner = s[2:-1]
    else:
        return False
    if inner is None:
        return True   # an unbalanced substitution: cannot be told
    outs = []
    if _uv_sends(inner, cwd, depth + 1, texts, outs):
        return True
    out = _uv_join(outs)
    return out is not None and _uv_program_text_sends("sh", out[1], cwd, depth, texts)


def _uv_head(head, cwd, depth, texts, pipe_feed=None) -> bool:
    prog, rest = _basename(head[0]), list(head[1:])
    while prog == "builtin" and rest:
        prog, rest = _basename(rest[0]), rest[1:]
    if prog == "eval":
        return depth < _SHELL_C_DEPTH and bool(rest) and (_uv_subst_sends(rest, cwd, depth, texts)
                                                          or _uv_sends(" ".join(rest), cwd, depth + 1, texts))
    kind = ("sh" if _WRAPPER_SHELL.match(prog) else "src" if prog in ("source", ".") else
            "py" if _PYTHON.match(prog) else "js" if _NODEISH.match(prog) and prog.lower() != "npx" else None)
    if kind is None:
        return False
    feed, args = _uv_stdin_and_args(rest, texts, pipe_feed)
    src, word = _uv_program_source(kind, prog, args)
    if src == "file":
        marked, text = _uv_text(word, texts)
        if marked:
            return _uv_program_text_sends(kind, text, cwd, depth, texts)
        if _UV_FD_PATH.match(word) and word not in _UV_STDIN_PATHS:
            return True   # another descriptor: what feeds it is not read here
        if word not in _UV_STDIN_PATHS:
            return False
        src = "stdin"
    if src == "string":
        return kind == "sh" and depth < _SHELL_C_DEPTH and (_uv_subst_sends([word], cwd, depth, texts)
                                                             or _uv_sends(word, cwd, depth + 1, texts))
    if src != "stdin" or feed is None or feed[0] == "file":
        return False
    return _uv_program_text_sends(kind, feed[1], cwd, depth, texts)


def _uv_shell_word(w: str) -> str:
    return w if re.match(r"^[A-Za-z0-9_@%+=:,./$-]+$", w) else "'" + w.replace("'", "'\\''") + "'"


def _uv_xargs_templates(words, repl=None, j=0, _memo=None):
    """[(template words, replace string or None)] for the words after xargs; an unknown option is read both ways,
    memoized on (index, replace string) so a run of unknown options costs linear time (Dani's #2842 review R1)"""
    memo = {} if _memo is None else _memo
    key = (j, repl)
    if key in memo:
        return memo[key]
    out = []
    while j < len(words):
        t = words[j]
        if t == "--":
            j += 1
            break
        if t.startswith("--"):
            name, eq, val = t[2:].partition("=")
            if name == "replace":
                repl = val if eq else "{}"
            if not eq and name in _XARGS_LONG_VAL:
                j += 2
                continue
            if not eq and name not in _XARGS_LONG_FLAG:
                out += _uv_xargs_templates(words, repl, j + 2, memo)
            j += 1
            continue
        if t.startswith("-") and len(t) > 1:
            step = 1
            for k in range(1, len(t)):
                c = t[k]
                if c in _XARGS_SHORT_VAL or c in _XARGS_SHORT_OPT:
                    val = t[k + 1:]
                    if not val and c in _XARGS_SHORT_VAL:
                        val, step = (words[j + 1] if j + 1 < len(words) else ""), 2
                    if c in "IJ" or (c == "i"):
                        repl = val or "{}"
                    break
                if c not in _XARGS_SHORT_FLAG:
                    out += _uv_xargs_templates(words, repl, j + 2, memo)
                    break
            j += step
            continue
        break
    memo[key] = list(dict.fromkeys(out + [(tuple(words[j:]), repl)]))
    return memo[key]


def _uv_xargs_sends(words, cwd, texts, parallel=False) -> bool:
    """The xargs template judged as written; a value probe only where xargs fills a recipient value; a shell -c program
    in it judged with its placeholder and positional parameters as values. parallel (EMAILGATEPIPESH1116): its
    template ends at `:::` / `::::`, and a `{...}` replacement string in it is the replace string."""
    for template, repl in _uv_xargs_templates(words):
        template = _uv_stdin_and_args(template, texts)[1]   # a redirection there is xargs' own
        if parallel:
            cut = next((k for k, w in enumerate(template) if w in _UV_PAR_ARGS), len(template))
            template = [_UV_PAR_REPL.sub("{}", w) for w in template[:cut]]
            if not repl and any("{}" in w for w in template):
                repl = "{}"
        if not template:
            continue
        if is_send_invocation(" ".join(_uv_shell_word(w) for w in template)):
            return True   # the template program is itself a send
        if repl:
            hit = any((repl in w and i > 0 and _UV_RCPT_FLAG.match(template[i - 1])) or
                      (_UV_RCPT_GLUED.match(w) and repl in w) for i, w in enumerate(template))
            filled = [w.replace(repl, _UV_PROBE_ADDR) for w in template]
        else:
            hit = bool(_UV_RCPT_FLAG.match(template[-1]))
            filled = template + [_UV_PROBE_ADDR]
        if hit:
            line = " ".join(_uv_shell_word(w) for w in filled)
            if is_send_invocation(line) or script_run_sends(line, cwd):
                return True
        for h in _command_heads(template):
            if not h or not _WRAPPER_SHELL.match(_basename(h[0])):
                continue
            k = next((x for x in range(1, len(h)) if _SHELL_C_FLAG.match(h[x])), None)
            if k is None:
                continue
            if k == len(h) - 1:
                if not repl:
                    return True   # the -c program itself comes from the input: cannot be told
                continue
            text = h[k + 1]
            if repl and text.strip() == repl:
                return True   # the -c program is the input line: cannot be told
            if repl:
                text = text.replace(repl, _UV_PROBE_ADDR)
            text = _UV_POSITIONAL.sub(_UV_PROBE_ADDR, text)
            if _program_sends(text) or script_run_sends(text, cwd):
                return True
    return False


def _uv_sends(cmd: str, cwd, depth: int, texts: list, outs=None) -> bool:
    """`outs` (EMAILGATEPIPESH1116), when given, collects the producer outputs written at the command's top level"""
    try:
        segments = _segments_tokens(_uv_mark(cmd, texts))
    except ValueError:
        return False   # unparseable: is_send_invocation's legacy fallback judges it
    pipe_feed = None   # what the previous segment writes into the pipe, when it is a producer
    frames = []        # the producer outputs of each open group, innermost last
    carry = None       # a pipe into a `( ... )` group reaches its first command
    for toks in segments:
        feed_in = pipe_feed if toks[0] == _UV_PIPE_IN else None
        pipe_feed = None
        pipes_out = toks[-1] == _UV_PIPE_OUT
        closed, group_out = False, None
        if toks[0] == _UV_GROUP_OPEN:
            frames.append([])
            feed_in = carry
        carry = None
        if toks[0] == _UV_GROUP_CLOSE:
            closed, group_out = True, (_uv_join(frames.pop()) if frames else None)
        toks = [t for t in toks if t not in (_UV_PIPE_IN, _UV_PIPE_OUT, _UV_GROUP_OPEN, _UV_GROUP_CLOSE)]
        if toks and toks[0] == "{":
            frames.append([])
            toks = toks[1:]
        if toks and toks[0] == "}" and not closed:
            closed, group_out = True, (_uv_join(frames.pop()) if frames else None)
            toks = toks[1:]
        out = None
        if toks:
            if any(_uv_wordsubst_sends(int(k), cwd, depth, texts) for t in toks for k in _UV_WORDSUBST.findall(t)):
                return True
            if toks[-1] in ("<", "="):
                # a `<(` / `=(` the scanner did not mark (a quote opened in a comment before it): its text is unknown
                texts.append(("procsubst", None))
                toks = toks[:-1] + [f"__GATEPROCSUBST{len(texts) - 1}__"]
            for i, t in enumerate(toks):
                if _basename(t) in ("xargs", "gxargs", "parallel") and _uv_xargs_sends(
                        [w for w in toks[i + 1:] if not _UV_CMDSUBST.match(w)], cwd, texts, _basename(t) == "parallel"):
                    return True
            heads = [h for h in _command_heads(toks) if h]
            if any(_uv_head(h, cwd, depth, texts, feed_in) for h in heads):
                return True
            out = next((f for f in (_uv_head_output(h, texts, feed_in) for h in heads) if f), None)
        elif feed_in is not None and not closed:
            carry = feed_in   # `x | ( ...`: the pipe ends at the group's `(`
        if closed:
            out = group_out   # what is left of the closing segment are redirections
        if pipes_out:
            pipe_feed = out
        elif out is not None:
            if frames:
                frames[-1].append(out)
            elif outs is not None:
                outs.append(out)
    return False


UNVERIFIABLE_CONSTRUCTION_MSG = (
    "Ezt a kuldo parancsot folyamat-behelyettesites (<(...)), here-string (<<<), stdin-heredoc vagy xargs epiti, "
    "igy a level boritekja (cimzett, torzs) ebben az alakban nem ellenorizheto.\n"
    "Futtasd a kuldo szkriptet kozvetlenul: a cimzett literalisan (--to cim), a torzs fajlbol "
    "(< /abszolut/ut/body.txt) vagy --body-ban.")


def unverifiable_send_construction(cmd: str, cwd=None, _depth: int = 0) -> bool:
    """True when a send command is built by process substitution, a here-string, a stdin heredoc or xargs, so the
    gate cannot verify its envelope (see the EMAILGATESUBST1116 note above)."""
    if not isinstance(cmd, str) or not _UNVERIFIABLE_HINT.search(cmd):
        return False
    return _uv_sends(cmd, cwd, _depth, [])


# ISSUE2582 (A): `D=/x; python3 $D/a.py` -- a variable the command itself sets to a literal. The script path was
# undecidable, so on this gate every such run asked for an approval (10 harmless calls a day in the reporter's fleet).
# _bind_literal_vars puts the value in place of `$D` / `${D}` on the RAW command, before anything else reads it, and
# ONLY where the value at run time is certain. Anything it cannot prove keeps the variable, i.e. today's fail-closed
# verdict. The proof, all of it required:
#   - the assignment is a segment of its own (`D=v`, `export D=v`), at depth 0, run unconditionally (at the start or
#     after `;` / a newline) or in a pure `&&` chain that reaches the use; its own end is `;`, a newline, `&&`, `||` or
#     the end (a `|` or `&` puts it in a subshell, and a subshell's assignment is lost);
#   - the value is a plain literal (no `$`, backtick, quote, glob or white space);
#   - Dani (review of #2586): the NAME appears NOWHERE in the command (outside the heredoc bodies, quoted text included)
#     but in that one assignment and in plain `$D` / `${D}` uses. Every other way to set it names it: a second or a
#     prefix assignment, `D+=`, `D[i]=`, `for D`, `read D`, `printf -v D` (also after `builtin`), zsh `print -v D`,
#     `exec {D}>`, `${D::=x}` / `${D:=x}`, `unset D`, `typeset D`, a function body, a trap string;
#   - the assignment stands outside every block (if / while / until / for / select / case / `{`: a block may not run);
#   - no eval, source / `.`, alias, autoload or trap in command position (also after command / builtin / exec /
#     noglob / nocorrect / `-`): those run code the command does not show; and no IFS anywhere (no binding at all);
#   - the use comes AFTER the assignment and is a plain `$D` / `${D}`, unquoted or double-quoted, and is not followed
#     by `:`, `[` or `(` (zsh reads `$D:h` as a modifier and `$D[1]` as a subscript); `'$D'` and `\$D` are the
#     literal text, `${D%x}` and the like are not filled in;
#   - a `cd $D` / `pushd $D` word is bound only when the value is absolute and the use starts the word (CDABSBIND).
# Heredoc bodies are not touched (B below judges a body only when the shell does not expand it). The JS twin
# (email-send-gate.mjs :: bindLiteralVars) does the same; script-run-cases.json binds the two.
# Samu 72415 (measured on 7 days of the fleet's sub-agent calls): a `for` anywhere switched the binding off, and
# `S=/x; for id in ...; do python3 $S/close.py $id; done` was 509 of the 635 calls the tightening would newly deny.
# A block keyword now only opens / closes a block (an assignment inside one does not bind).
_BIND_GLOBAL_BLOCK = frozenset(("eval", "source", ".", "alias", "autoload", "trap"))
_BIND_PRECMD = frozenset(("command", "builtin", "exec", "noglob", "nocorrect", "-", "nohup", "nice", "time"))
_BIND_OPEN = frozenset(("if", "while", "until", "case", "{", "for", "select"))
_BIND_CLOSE = frozenset(("fi", "done", "esac", "}"))
_BIND_LEAD = frozenset(("then", "do", "else", "elif", "!", "time"))
_BIND_NAME = re.compile(r"[A-Za-z_][A-Za-z_0-9]*")
_BIND_LITERAL = re.compile(r"""^[^\s$`'"()|;&<>*?\[\]{}\\!~#]+$""")
_BIND_ASSIGN = re.compile(r"^([A-Za-z_][A-Za-z_0-9]*)(\[[^\]]*\])?(\+?)=")


def _heredoc_body_spans(cmd: str):
    """The (start, end) of every heredoc body in `cmd` (the text between the opener line and the closing tag)."""
    return [(m.end(1) + 1, m.end() - len(m.group(2))) for m in _heredoc_matches(cmd)]


def _bind_scan(cmd: str):
    """Segments of the raw command: a list of dicts {words, sep_before, sep_after, depth}. A word is a dict
    {text (unquoted), quoted, escaped, refs [(name, start, end)], start}; a ref is an unquoted or double-quoted
    `$NAME` / `${NAME}`. Returns None when the command cannot be read."""
    spans = _heredoc_body_spans(cmd)
    segs = []
    cur = {"words": [], "sep_before": None, "depth": 0}
    word = None
    depth = 0
    stack = []  # "s" for $( , "p" for ( , "b" for a backtick
    q = None
    i, n = 0, len(cmd)

    def new_word(pos):
        return {"text": "", "quoted": False, "escaped": False, "refs": [], "start": pos}

    def end_word():
        nonlocal word
        if word is not None:
            cur["words"].append(word)
            word = None

    def end_seg(sep):
        nonlocal cur
        end_word()
        cur["sep_after"] = sep
        if cur["words"]:
            segs.append(cur)
        elif segs and sep is not None:
            pass
        cur = {"words": [], "sep_before": sep, "depth": depth}

    while i < n:
        skip = next((e for s, e in spans if s == i), None)
        if skip is not None:
            i = skip  # a heredoc body: data, not shell
            continue
        ch = cmd[i]
        if q == "'":
            if ch == "'":
                q = None
            else:
                word["text"] += ch  # a single-quoted `$D` is the literal text: no ref is recorded, nothing is filled in
            i += 1
            continue
        if ch == "\\" and i + 1 < n:  # an escaped `\$D` is literal text too: no ref
            if word is None:
                word = new_word(i)
            word["escaped"] = True  # inside "..." a backslash may stay: the value is not certain, never bound
            word["text"] += cmd[i + 1]
            i += 2
            continue
        if ch == "$" and (i + 1 < n) and (cmd[i + 1] == "{" or _BIND_NAME.match(cmd, i + 1)):
            if word is None:
                word = new_word(i)
            if cmd[i + 1] == "{":
                m = _BIND_NAME.match(cmd, i + 2)
                if m and m.end() < n and cmd[m.end()] == "}":
                    if not (m.end() + 1 < n and cmd[m.end() + 1] in ":[("):  # zsh modifier / subscript: not plain
                        word["refs"].append((m.group(0), i, m.end() + 1))
                    word["text"] += cmd[i:m.end() + 1]
                    i = m.end() + 1
                    continue
                word["text"] += ch  # ${D%x}, ${D:-x}, ...: not filled in (and ${D=x} cannot change a D set before)
                i += 1
                continue
            m = _BIND_NAME.match(cmd, i + 1)
            if not (m.end() < n and cmd[m.end()] in ":[("):  # zsh `$D:h` modifier, `$D[1]` subscript: not plain
                word["refs"].append((m.group(0), i, m.end()))
            word["text"] += cmd[i:m.end()]
            i = m.end()
            continue
        if q == '"':
            if ch == '"':
                q = None
            elif ch == "`" or (ch == "$" and cmd.startswith("$(", i)):
                end = _subst_end(cmd, i)
                if end < 0:
                    return None  # an unclosed substitution: not read here
                # a quoted "$(...)" runs in a subshell: nothing in it is filled in (a name in it is one more
                # occurrence, so that name is never bound)
                word["text"] += cmd[i:end]
                i = end
                continue
            else:
                word["text"] += ch
            i += 1
            continue
        if ch in "'\"":
            if word is None:
                word = new_word(i)
            word["quoted"] = True
            q = ch
            i += 1
            continue
        if ch == "#" and word is None:
            while i < n and cmd[i] != "\n":
                i += 1
            continue
        if ch in " \t":
            end_word()
            i += 1
            continue
        if ch == "\n" or ch == ";":
            end_seg(";")
            i += 1
            continue
        if ch == "`":
            if stack and stack[-1] == "b":
                stack.pop()
            else:
                stack.append("b")
            depth = len(stack)
            end_seg("(")
            i += 1
            continue
        if cmd.startswith("$(", i):
            stack.append("s")
            depth = len(stack)
            end_seg("(")
            i += 2
            continue
        if ch == "(":
            stack.append("p")
            depth = len(stack)
            end_seg("(")
            i += 1
            continue
        if ch == ")":
            if stack:
                stack.pop()
            depth = len(stack)
            end_seg(")")
            i += 1
            continue
        if ch in "&|":
            prev = cmd[i - 1] if i else ""
            nxt = cmd[i + 1] if i + 1 < n else ""
            if ch == "&" and (prev in "<>" or nxt == ">"):
                if word is None:
                    word = new_word(i)
                word["text"] += ch  # a redirect (2>&1, &>), not a background run
                i += 1
                continue
            if ch == "|" and prev == ">":
                word["text"] += ch  # >| is a redirect
                i += 1
                continue
            if cmd.startswith("&&", i) or cmd.startswith("||", i):
                end_seg(cmd[i:i + 2])
                i += 2
                continue
            end_seg("|&" if cmd.startswith("|&", i) else ch)
            i += 2 if cmd.startswith("|&", i) else 1
            continue
        if word is None:
            word = new_word(i)
        word["text"] += ch
        i += 1
    if q:
        return None
    end_seg(None)
    return segs


def _subst_end(cmd: str, i: int) -> int:
    """The index just past the `$(...)` or backtick substitution that starts at i (inside double quotes), else -1."""
    if cmd[i] == "`":
        j = i + 1
        while j < len(cmd):
            if cmd[j] == "\\":
                j += 2
                continue
            if cmd[j] == "`":
                return j + 1
            j += 1
        return -1
    depth, j, q = 0, i + 1, None
    while j < len(cmd):
        c = cmd[j]
        if q:
            if c == "\\" and q == '"':
                j += 2
                continue
            if c == q:
                q = None
        elif c == "\\":
            j += 2
            continue
        elif c in "'\"":
            q = c
        elif c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return j + 1
        j += 1
    return -1


def _bind_literal_vars(cmd: str) -> str:
    """ISSUE2582 (A): see the note above. Returns `cmd` with the provable uses of literal variables filled in."""
    if "$" not in cmd or "=" not in cmd:
        return cmd
    scanned = _bind_scan(cmd)
    if scanned is None:
        return cmd
    segs = scanned
    outside = _outside_bodies(cmd, 0, len(cmd))
    if re.search(r"(?<![A-Za-z0-9_])IFS(?![A-Za-z0-9_])", outside):
        return cmd
    block = 0  # how many blocks are open at the segment
    for seg in segs:
        words = seg["words"]
        k = 0
        while k < len(words) and not words[k]["quoted"]:
            t = words[k]["text"]
            if t in _BIND_OPEN:
                block += 1
                if t in ("for", "select", "case"):
                    k = len(words)  # the rest is the word list / the case word, not a command
                    break
                k += 1
                continue
            if t in _BIND_CLOSE:
                block = max(0, block - 1)
                k += 1
                continue
            if t in _BIND_LEAD:
                k += 1
                continue
            break
        seg["block"] = block  # eval / source / `.` ... in command position: _bound_is_plain, quoted or not
    ref_count = {}
    for seg in segs:
        for w in seg["words"]:
            for name, _s, _e in w["refs"]:
                ref_count[name] = ref_count.get(name, 0) + 1
    binds = {}  # name -> (segment index, value, conditional)
    for idx, seg in enumerate(segs):
        words = seg["words"]
        assigns = words[1:] if words and words[0]["text"] == "export" and not words[0]["quoted"] else words
        if not assigns or not all(_BIND_ASSIGN.match(w["text"]) for w in assigns):
            continue
        if seg["depth"] != 0 or seg["block"] != 0 or seg["sep_after"] not in (None, ";", "&&", "||"):
            continue
        if seg["sep_before"] in (None, ";"):
            conditional = False
        elif seg["sep_before"] == "&&":
            conditional = True
        else:
            continue
        for w in assigns:
            name, value = w["text"].split("=", 1)
            if w["escaped"] or not _BIND_LITERAL.match(value) or name == "IFS":
                continue
            occurrences = len(re.findall(r"(?<![A-Za-z0-9_])" + re.escape(name) + r"(?![A-Za-z0-9_])", outside))
            if occurrences != 1 + ref_count.get(name, 0):
                continue  # the name is named somewhere else: it may be set another way
            binds[name] = (idx, value, conditional)
    if not binds:
        return cmd
    edits = []
    for idx, seg in enumerate(segs):
        words = seg["words"]
        for k, w in enumerate(words):
            prev = words[k - 1]["text"] if k else None
            prev2 = words[k - 2]["text"] if k > 1 else None
            at_cd = prev in ("cd", "pushd") or (prev == "--" and prev2 in ("cd", "pushd"))
            for name, start, end in w["refs"]:
                b = binds.get(name)
                if b is None or idx <= b[0]:
                    continue
                # CDABSBIND: a cd target only when the value is absolute (no CDPATH) and the use starts the word
                if at_cd and not (b[1].startswith("/") and re.match(r'^"?\$\{?' + re.escape(name) + r'(?![A-Za-z0-9_])', w["text"])):
                    continue
                if b[2] and any(segs[j]["sep_after"] != "&&" for j in range(b[0], idx)):
                    continue
                edits.append((start, end, b[1], name))
    bound = cmd
    for start, end, value, _name in sorted(edits, reverse=True):
        bound = bound[:start] + value + bound[end:]
    # in the bound command each bound name stands once (its assignment) plus its uses left as they were: a filled-in
    # value that spells a bound name (`export "$A$B"=x` -> `export "SD"=x`) is one more assignment
    expected = {n: 1 + ref_count.get(n, 0) - sum(1 for e in edits if e[3] == n) for n in binds}
    return bound if _bound_is_plain(bound, expected) else cmd


# Dani (review of #2586, the computed name): the name rule only sees a name WRITTEN in the command; a setter can build it
# (`A=S; B=D; printf -v "$A$B" ...`, `unset "$A$B"`, `$((A$B=1))`, `${(P)X::=...}`, `x[$A$B=1]`, `[[ 1 -eq $A$B=1 ]]`), or
# hide behind a dynamic or quoted command name (`C=printf; $C -v ...`, `"printf" -v ...`). So the BOUND command (every
# provable use filled in) is read once more, and any of these anywhere keeps today's verdict for the whole command:
#   - a variable-setting builtin as a word anywhere (quoted or not): read, declare, typeset, local, readonly, mapfile,
#     readarray, getopts, let, unset, vared, zparseopts, zstyle, integer, float, and export unless its segment is the
#     plain `export NAME=literal` form; printf / print with a -v word in the same segment; set -A / +A;
#   - eval / source / `.` / alias / autoload / trap as a command, quoted or not, also behind command / builtin / exec;
#   - a command word (after keywords, assignments and command / builtin / exec ...) that still holds a `$` or backtick;
#   - `((`, `$[`, a `${` with `=` inside, a `$NAME[` / `${NAME[` subscript, or `[[` with an arithmetic comparison.
_BIND_SETTERS = frozenset(("read", "declare", "typeset", "local", "readonly", "mapfile", "readarray", "getopts", "let",
                           "unset", "vared", "zparseopts", "zstyle", "integer", "float"))
_BIND_DYNAMIC_TEXT = re.compile(r"\(\(|\$\[|\$\{[^}]*=|\$\{?[A-Za-z_][A-Za-z_0-9]*\[")
_BIND_ARITH_TEST = re.compile(r"-(?:eq|ne|lt|le|gt|ge)\b")


def _bound_is_plain(bound: str, expected=None) -> bool:
    outside = _outside_bodies(bound, 0, len(bound))
    for name, count in (expected or {}).items():
        if len(re.findall(r"(?<![A-Za-z0-9_])" + re.escape(name) + r"(?![A-Za-z0-9_])", outside)) != count:
            return False
    if _BIND_DYNAMIC_TEXT.search(outside):
        return False
    if "[[" in outside and _BIND_ARITH_TEST.search(outside):
        return False
    segs = _bind_scan(bound)
    if segs is None:
        return False
    for seg in segs:
        words = seg["words"]
        texts = [w["text"] for w in words]
        for i, t in enumerate(texts):
            if t in _BIND_SETTERS:
                return False
            if t == "export" and not all(_BIND_ASSIGN.match(x) for x in texts[i + 1:]):
                return False
            if t in ("printf", "print") and any(x.startswith("-v") for x in texts[i + 1:]):
                return False
            if t == "set" and any(x.startswith(("-A", "+A")) for x in texts[i + 1:]):
                return False
        k = 0
        while k < len(words) and (words[k]["text"] in _BIND_OPEN or words[k]["text"] in _BIND_CLOSE
                                  or words[k]["text"] in _BIND_LEAD):
            if words[k]["text"] in ("for", "select", "case"):
                k = len(words)
                break
            k += 1
        while k < len(words) and _BIND_ASSIGN.match(words[k]["text"]):
            k += 1
        while k < len(words) and words[k]["text"] in _BIND_PRECMD:
            k += 1
        if k < len(words):
            head = words[k]
            if head["text"] in _BIND_GLOBAL_BLOCK or head["refs"] or "$" in head["text"] or "`" in head["text"]:
                return False
    return True


# ISSUE2582 (B): `cat > /x/new.py <<'EOF' ... EOF` and then `python3 /x/new.py` in the same command. The file does not
# exist yet when the gate runs, and a missing script is a send on this gate (JSCDSEND1104). The script that runs is the
# heredoc body, so the body is what is judged -- with the same reader as a file on disk, local imports included. Only
# when the body is certainly what the file holds at run time:
#   - the opener is exactly `cat > P <<TAG`, `cat <<TAG > P` or `tee P <<TAG` (optionally `> /dev/null` after tee),
#     at the start of its line or after a quote-free `...;` (the `;` makes the write unconditional), nothing after it:
#     a `>>` / `tee -a` appends, so the old content would run too;
#   - the tag is quoted (`<<'EOF'`) or the body has no `$` and no backtick (an unquoted body is expanded by the shell);
#   - P is absolute after (A), or relative in a command with no cd / pushd / env -C;
#   - Dani (review of #2586): the write must HAPPEN. Before it only commands that cannot create P without naming it
#     (mkdir, echo, printf, true, :, test, [, sleep, date, pwd, ls, cd, pushd, rm, cat, tee, export, set, and
#     assignments): an unzip, git, cp -r or any program could leave P there, read-only, and the write would fail; a
#     control word before it (if, while, do, `{`, ...) is no such command either, so a conditional write is out. And P
#     must not exist when the gate runs: if it does, the body AND the file on disk are judged, and either one sending is
#     a send. That also covers noclobber (set -C, setopt noclobber): it only stops the write over an EXISTING P;
#   - P is named exactly twice in the command: the write and one run. Another write, a cp, mv or sed -i on it, or a
#     second run would change what runs, so they keep today's verdict.
# Every other case reads the disk as before (and a missing file stays fail-closed).
#
# MAILGATEWRITTENAND1123: one conditional write is provable too: `mkdir -p D && cat > P <<'EOF' ... EOF`, the way an
# agent prepares a scratch file, with P run by the very next command. If the chain fails, P is not written and did not
# exist (see above), so the run finds no file and nothing is sent; if it holds, the body is what runs. So only when:
#   - the chain opens the command and is nothing but `mkdir [-p] WORD` / `cd WORD` joined by `&&`, each WORD plain
#     characters (no substitution, glob, brace, redirect, variable): none of it can create a file;
#   - the first command after the body is `python3|python P`, with P spelled as in the write: nothing can put a
#     file at P between the skipped write and the run. Not `node P` (Dani, review of #3090): with P missing, node
#     goes on to P.js, P.json, P.node and P/index.js, so a skipped write can run a file the command never names.
#     python stops ("can't open file"); a directory the chain's mkdir makes at P has no __main__ and stops too.
_WRITTEN_AND_CHAIN = re.compile(r"(?:(?:mkdir(?:[ \t]+-p)?|cd)[ \t]+[A-Za-z0-9_./-]+[ \t]*&&[ \t]*)+")


def _written_and_chain_ok(pre: str, line_start: int, rest: str, path: str) -> bool:
    """MAILGATEWRITTENAND1123: `rest` is what follows the heredoc's closing tag."""
    if line_start != 0 or not _WRITTEN_AND_CHAIN.fullmatch(pre):
        return False
    return bool(re.match(r"[ \t]*\n[ \t]*python3?[ \t]+" + re.escape(path) + r"(?=[ \t\n;&|]|$)", rest))


_WRITTEN_OPENER = re.compile(
    r"""^(?P<pre>[^\n'"`\\]*(?:;|&&)[ \t]*)?[ \t]*(?:cat[ \t]+>[ \t]*(?P<p1>[^\s'"<>;&|$`]+)[ \t]+<<-?[ \t]*(?P<q1>'?)(?P<t1>\w+)(?P=q1)"""
    r"""|cat[ \t]+<<-?[ \t]*(?P<q2>'?)(?P<t2>\w+)(?P=q2)[ \t]+>[ \t]*(?P<p2>[^\s'"<>;&|$`]+)"""
    r"""|tee[ \t]+(?P<p3>[^\s'"<>;&|$`-][^\s'"<>;&|$`]*)(?:[ \t]+>[ \t]*/dev/null)?[ \t]+<<-?[ \t]*(?P<q3>'?)(?P<t3>\w+)(?P=q3)"""
    r""")[ \t]*$""")


_WRITTEN_SAFE_BEFORE = frozenset(("mkdir", "echo", "printf", "true", ":", "test", "[", "sleep", "date", "pwd", "ls", "cd",
                                  "pushd", "rm", "cat", "tee", "export", "set"))


def _written_safe_before(text: str) -> bool:
    """Every command in `text` (what runs before the write) is one that cannot create a file without naming it."""
    try:
        segments = _segments_tokens(text)
    except ValueError:
        return False
    for toks in segments:
        head = next((t for t in toks if not _ENV_ASSIGN.match(t)), None)
        if head is not None and head not in _WRITTEN_SAFE_BEFORE:
            return False
    return True




def _written_scripts(cmd: str, cwd):
    """ISSUE2582 (B): {absolute path: heredoc body} for the scripts this command writes and then runs (see above)."""
    out = {}
    has_cd = bool(re.search(r"(?:^|[\s;&|(])(?:cd|pushd)(?:\s|$)|(?:^|[\s;&|(])(?:g?env)\s[^\n]*(?:-C|--chdir)", cmd))
    for m in _heredoc_matches(cmd):
        line_start = cmd.rfind("\n", 0, m.start()) + 1
        opener = cmd[line_start:m.end(1)]
        w = _WRITTEN_OPENER.match(opener)
        if not w:
            continue
        path = w.group("p1") or w.group("p2") or w.group("p3")
        quoted = bool(w.group("q1") or w.group("q2") or w.group("q3"))
        body = cmd[m.end(1) + 1:m.end() - len(m.group(2))]
        if not quoted and ("$" in body or "`" in body):
            continue
        if os.path.isabs(path):
            ab = os.path.normpath(path)
        elif not has_cd and isinstance(cwd, str) and os.path.isabs(cwd):
            ab = os.path.normpath(os.path.join(cwd, path))
        else:
            continue
        # the write runs unconditionally: the line before does not continue into it (&&, ||, |, a backslash)
        if re.search(r"(?:&&|\|\||\||\\)\s*$", cmd[:line_start]):
            continue
        # MAILGATEWRITTENAND1123: a write after `&&` counts only in the one shape that is provable
        if (w.group("pre") or "").rstrip().endswith("&&") and not _written_and_chain_ok(
                w.group("pre"), line_start, cmd[m.end():], path):
            continue
        # nothing before the write can have left P there unnamed (so the write does not fail on it)
        if not _written_safe_before(_outside_bodies(cmd, 0, line_start) + (w.group("pre") or "")):
            continue
        # counted by the FILE NAME, so `./x.py`, `$D/x.py` and `/abs/x.py` are all mentions of x.py
        mention = re.compile(r"(?<![\w.-])" + re.escape(os.path.basename(path)) + r"(?![\w.-])")
        before = _outside_bodies(cmd, 0, line_start)
        after = _outside_bodies(cmd, m.end() - len(m.group(2)), len(cmd))
        if (mention.search(before) or len(mention.findall(opener)) != 1 or len(mention.findall(after)) != 1
                or ab in out):
            out.pop(ab, None)
            continue
        out[ab] = body
    return out


def _outside_bodies(cmd: str, lo: int, hi: int) -> str:
    """cmd[lo:hi] with every heredoc body cut out (a body is data: a path named there is no shell word)."""
    out, pos = [], lo
    for s, e in _heredoc_body_spans(cmd):
        if e <= lo or s >= hi:
            continue
        out.append(cmd[pos:max(s, lo)])
        pos = min(e, hi)
    out.append(cmd[pos:hi])
    return "".join(out)


def script_run_sends(cmd: str, cwd, read_script=None, depth: int = 0, _cd_words=()) -> bool:
    if read_script is None:
        read_script = _read_script_head
    # ANSICQUOTE1127 round 5 (J4 b): a script run behind a $'...' form is also judged on the bare text (_ansi_c_bare)
    for bare in _ansi_c_bares(cmd):
        if bare != cmd and script_run_sends(bare, cwd, read_script, depth, _cd_words):
            return True
    cmd = _decode_ansi_c(cmd)   # Revizor 4123 L1, L3: `$'--to'`, `bash -c $'...'` read as the shell reads them
    cmd = _bind_literal_vars(cmd)
    written = _written_scripts(cmd, cwd)
    # Dani (review of #2586): a P that exists now may survive the write (read-only, noclobber set elsewhere): its body
    # is judged NEXT TO the file on disk (which the normal reading below judges), and a sending body is a send
    for path, body in [(p, b) for p, b in written.items() if os.path.lexists(p)]:
        kind = _shebang_kind(body[:_SHEBANG_READ_LIMIT]) or (
            "py" if path.endswith(".py") else "node" if _SCRIPT_FILE.search(path) else None)
        if kind and _judge_candidates(
                [path], kind, lambda q, lim, _p=path, _b=body: _b[:lim] if os.path.normpath(q) == _p
                else read_script(q, lim))[1]:
            return True
    written = {p: b for p, b in written.items() if not os.path.lexists(p)}
    if written:
        disk_read = read_script

        def read_script(path, limit=_SCRIPT_READ_LIMIT):  # noqa: F811 -- ISSUE2582 (B): the written body wins
            body = written.get(os.path.normpath(path)) if isinstance(path, str) else None
            return body[:limit] if body is not None else disk_read(path, limit)
    cmd = _resolve_deterministic_subst(cmd, cwd)
    try:
        segments = _segments_tokens(cmd)
    except ValueError:
        return False  # unparseable: is_send_invocation's legacy fallback already judged it
    cmd_words = _with_env_chdir(list(_cd_words) + [w for toks in segments for w in toks])
    for d in _assigned_cd_dirs(segments):
        cmd_words += ["cd", d]
    if _SUBST_CD.search(cmd):
        cmd_words += ["cd", _SUBST_MARK]
    if _PY_FUNC_DEF_RAW.search(cmd):
        cmd_words.append(_PY_REBOUND_MARK)
    if any(_head_runs_sender_script(h, cwd, read_script, depth, cmd_words)
           for toks in segments for h in _command_heads(toks)):
        return True
    if _env_options_send(cwd, read_script, depth, cmd_words):
        return True
    return _flat_addressed_run_sends(cmd, cwd, read_script, depth, cmd_words)


_ANSI_C_SIMPLE = {"a": "\a", "b": "\b", "e": "\x1b", "E": "\x1b", "f": "\f", "n": "\n", "r": "\r", "t": "\t",
                  "v": "\v", "\\": "\\", "'": "'", '"': '"', "?": "?"}


def _ansi_c_body(body: str) -> str:
    """the text of a bash $'...' string: its backslash escapes decoded (an unknown one keeps its backslash, as bash)"""
    out = []
    i, n = 0, len(body)
    while i < n:
        ch = body[i]
        if ch != "\\" or i + 1 >= n:
            out.append(ch); i += 1; continue
        e = body[i + 1]
        if e in _ANSI_C_SIMPLE:
            out.append(_ANSI_C_SIMPLE[e]); i += 2; continue
        m = (re.match(r"[0-7]{1,3}", body[i + 1:]) or (re.match(r"x([0-9A-Fa-f]{1,2})", body[i + 1:]))
             or re.match(r"u([0-9A-Fa-f]{1,4})", body[i + 1:]) or re.match(r"U([0-9A-Fa-f]{1,8})", body[i + 1:]))
        if m:
            digits = m.group(1) if m.groups() else m.group(0)
            code = int(digits, 8 if not m.groups() else 16)
            try:
                out.append(chr(code))
            except (ValueError, OverflowError):
                out.append("�")
            i += 1 + len(m.group(0)); continue
        if e == "c" and i + 2 < n:
            out.append(chr(ord(body[i + 2]) & 0x1f)); i += 3; continue
        out.append(ch + e); i += 2
    return "".join(out)


def _decode_ansi_c(cmd: str) -> str:
    """COPYSUBST1116 (Revizor 4123 L1, L3): every unquoted bash $'...' word as the single-quoted text it stands for, so a
    flag name, an address or a -c / eval body written that way is read as the shell reads it. Twin: decodeAnsiC."""
    if "$'" not in cmd and '$"' not in cmd:
        return cmd
    out = []
    q = None
    i, n = 0, len(cmd)
    while i < n:
        ch = cmd[i]
        if q:
            if ch == "\\" and q == '"' and i + 1 < n:
                out.append(cmd[i:i + 2]); i += 2; continue
            if ch == q:
                q = None
            out.append(ch); i += 1; continue
        if ch == "\\" and i + 1 < n:
            out.append(cmd[i:i + 2]); i += 2; continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "'":
            j = i + 2
            while j < n and cmd[j] != "'":
                j += 2 if cmd[j] == "\\" else 1
            text = _ansi_c_body(cmd[i + 2:min(j, n)])
            out.append("'" + text.replace("'", "'\\''") + "'")
            i = j + 1
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == '"':
            i += 1   # Revizor 4138 L7: a locale $"..." string is the "..." string (with no catalogue, as here)
            continue
        if ch in "'\"":
            q = ch
        out.append(ch); i += 1
    return "".join(out)


_HEREDOC_OP = re.compile(r"<<(-?)[ \t]*((?:[^\s;&|()<>'\"\\]|\\.|'[^']*'|\"[^\"]*\")+)")


def _decode_ansi_c_sh(cmd: str) -> str:
    """ANSICQUOTE1127 (Revizor 5843 J1): _decode_ansi_c as bash scans the line. A comment (an unquoted `#` at the start
    of a word, up to the newline) is dropped and a heredoc body (the lines after the operator's line, up to the
    delimiter line) is copied as it is: their quotes open nothing, so an apostrophe in `# it's` or in a heredoc line no longer
    stops the $'...' words after it from being decoded. A $$ is the pid and moves on as one unit. A body for a shell
    is judged on its own (_heredoc_program_sends), where it is decoded in turn. Revizor 5852 J2: `<<<` is a here-string,
    `<<` inside (( )) / $(( )) is a shift, a comment inside backticks ends at the closing backtick, a backslash-newline
    keeps the word state, and a `#` inside ${...} or arithmetic is no comment. Only is_send_invocation reads this, as
    its third reading next to the text as written and _decode_ansi_c. Twin: decodeAnsiCSh."""
    if "$'" not in cmd and '$"' not in cmd:
        return cmd
    out = []
    q = None
    i, n = 0, len(cmd)
    # open constructs, innermost last: "s" $( , "p" plain ( , "a" arithmetic (( / $(( , "b" ${ , "t" a backtick
    parens = []
    subst_close_at = -1
    word_start = True     # the next character starts a word (a `#` there opens a comment)
    pending = []          # heredocs opened on this line: (delimiter, strip leading tabs)
    while i < n:
        ch = cmd[i]
        if q:
            if ch == "\\" and q == '"' and i + 1 < n:
                out.append(cmd[i:i + 2]); i += 2; continue
            if ch == q:
                q = None
            out.append(ch); i += 1; continue
        top = parens[-1] if parens else None
        if ch == "\\" and i + 1 < n:
            # a backslash-newline is removed by bash: the word state goes on as before it (Revizor 5852 J2 d)
            out.append(cmd[i:i + 2]); i += 2
            if cmd[i - 1] != "\n":
                word_start = False
            continue
        if ch == "#" and word_start and top not in ("a", "b"):
            # a comment ends at the newline, or inside backticks at the closing backtick (Revizor 5852 J2 c, e)
            j = i
            while j < n and cmd[j] != "\n" and not (cmd[j] == "`" and "t" in parens):
                j += 1
            i = j   # dropped, as bash drops it (the JS tokenizer knows no comment)
            continue
        if ch == "\n":
            out.append(ch); i += 1; word_start = True
            for delim, strip in pending:
                while i < n:
                    j = cmd.find("\n", i)
                    j = n if j < 0 else j + 1
                    line = cmd[i:j]
                    out.append(line); i = j
                    if (line.rstrip("\n").lstrip("\t") if strip else line.rstrip("\n")) == delim:
                        break
            pending = []
            continue
        if ch == "`":
            if top == "t":
                parens.pop(); word_start = False
            else:
                parens.append("t"); word_start = True
            out.append(ch); i += 1; continue
        if cmd.startswith("<<<", i):
            out.append("<<<"); i += 3; word_start = False; continue   # a here-string (Revizor 5852 J2 a)
        if cmd.startswith("<<", i) and "a" not in parens:   # in (( )) / $(( )) it is a shift (J2 b)
            m = _HEREDOC_OP.match(cmd, i)
            if m:
                delim = re.sub(r"\\(.)", r"\1", re.sub(r"'([^']*)'|\"([^\"]*)\"", lambda x: x.group(1) or x.group(2) or "", m.group(2)))
                pending.append((delim, m.group(1) == "-"))
                out.append(m.group(0)); i = m.end(); word_start = False; continue
        if ch == "$" and cmd.startswith("$$", i):
            out.append("$$"); i += 2; word_start = False; continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "'":
            j = i + 2
            while j < n and cmd[j] != "'":
                j += 2 if cmd[j] == "\\" else 1
            text = _ansi_c_body(cmd[i + 2:min(j, n)])
            out.append("'" + text.replace("'", "'\\''") + "'")
            i = j + 1; word_start = False
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == '"':
            i += 1   # a locale $"..." string is the "..." string
            continue
        if cmd.startswith("$((", i):
            parens.append("a"); out.append("$(("); i += 3; word_start = False; continue
        if cmd.startswith("((", i) and word_start:
            parens.append("a"); out.append("(("); i += 2; word_start = False; continue
        if top == "a" and cmd.startswith("))", i):
            parens.pop(); out.append("))"); i += 2; word_start = False; continue
        if cmd.startswith("${", i):
            parens.append("b"); out.append("${"); i += 2; word_start = False; continue
        if ch == "}" and top == "b":
            parens.pop(); out.append(ch); i += 1; word_start = False; continue
        if ch == "#" and top == "b" and i > 0 and cmd[i - 1] in " \t\n;&|(":
            # Revizor 5852 J2 e: no comment inside ${...}; written escaped (the same word to bash) so that the
            # tokenizer's comment rule does not drop the rest of the line either
            out.append("\\#"); i += 1; continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            parens.append("s"); out.append("$("); i += 2; word_start = True; continue
        if ch == "(":
            parens.append("p")
        elif ch == ")" and parens and parens[-1] in ("s", "p") and parens.pop() == "s":
            subst_close_at = i
        if ch in "'\"":
            q = ch
        out.append(ch); i += 1
        word_start = top not in ("a", "b") and (ch in " \t;&|(" or (ch == ")" and subst_close_at != i - 1))
    return "".join(out)


def _undo_dquote_escapes(s: str) -> str:
    """the shell's double-quote escapes undone: \\$ \\` \\" \\\\ -> the character, backslash-newline -> nothing"""
    return re.sub(r'\\([$`"\\\n])', lambda m: "" if m.group(1) == "\n" else m.group(1), s)


def _strip_shell_comments(cmd: str) -> str:
    """an unquoted comment dropped up to (not with) its newline: the twin of stripShellComments in email-send-gate.mjs,
    with the same word-start rule as _mask_subshell_markers"""
    out = []
    q = None
    i, n = 0, len(cmd)
    parens = []
    subst_close_at = -1
    while i < n:
        ch = cmd[i]
        if q:
            if ch == "\\" and q == '"' and i + 1 < n:
                out.append(cmd[i:i + 2]); i += 2; continue
            if ch == q:
                q = None
            out.append(ch); i += 1; continue
        if ch == "\\" and i + 1 < n:
            out.append(cmd[i:i + 2]); i += 2; continue
        if ch in "'\"":
            q = ch; out.append(ch); i += 1; continue
        if ch == "#" and (i == 0 or cmd[i - 1] in " \t\n;&|(" or (cmd[i - 1] == ")" and subst_close_at != i - 1)):
            while i < n and cmd[i] != "\n":
                i += 1
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            parens.append("s"); out.append("$("); i += 2; continue
        if ch == "(":
            parens.append("p")
        elif ch == ")" and parens and parens.pop() == "s":
            subst_close_at = i
        out.append(ch); i += 1
    return "".join(out)


def _flat_addressed_run_sends(cmd: str, cwd, read_script, depth, cmd_words) -> bool:
    """COPYSUBST1116: the tokenizer cuts an unquoted $(...), backtick or <(...) out of its word and splits the command
    there, so a --to / --cc / --bcc AFTER it fell into a segment of its own and no run was addressed. The command is
    judged once more with every substitution as one undecidable word -- on the same base the segmenter reads, without
    heredoc bodies and comments (Revizor 4111 L1: an apostrophe in a comment or a heredoc body flipped the flattener
    into quote mode) -- but ONLY the runs that carry an address: an unaddressed `python3 $(...)/x.py` keeps its verdict."""
    base = _strip_shell_comments(_heredoc_intros(cmd))
    flat = flatten_substitutions(base)
    if flat == base:
        return False
    try:
        segments = _segments_tokens(flat)
    except ValueError:
        return False
    return any(_address_flag_given(h[1:]) and _head_runs_sender_script(h, cwd, read_script, depth, cmd_words)
               for toks in segments for h in _command_heads(toks) if h)


# --- Hungarian detection (accent-insensitive markers) -----------------------
# These fire on both the correct and the stripped spelling, so a transliterated
# mail is still recognised as Hungarian -- that is the whole point.
HU_MARKERS = [
    "hogy", "nem", "vagy", "amit", "ami", "mert", "ezt", "ez a", "van", "lesz",
    "kell", "tehat", "tehát", "koszonom", "köszönöm", "szia", "sziasztok",
    "kerlek", "kérlek", "csatolva", "udvozlettel", "üdvözlettel", "levelet",
    "kuldom", "küldöm", "jelezz", "irj", "írj", "mar", "már", "csak",
]
# A puszta "level" 2026-08-26-an kikerult a markerek kozul. Magyar markerkent
# gyenge (a gyakori alak a "levelet", az mar bent van), viszont az ANGOL "level"
# minden elofordulasa magyar-pontot adott egy angol szovegnek, es igy indithatta
# el az ekezet-vizsgalatot olyan uzeneten, ami nem is magyar.

# Accentless spellings of frequent Hungarian words -> the correct form. Every
# entry is a word that CANNOT be spelled without its accent, so a hit inside
# Hungarian text is an error, not a style choice.
ACCENTLESS = {
    "es": "és", "tehat": "tehát", "koszonom": "köszönöm", "koszi": "köszi",
    "koszonjuk": "köszönjük", "kerlek": "kérlek", "kerem": "kérem",
    "kerjuk": "kérjük", "kerdes": "kérdés", "kerdesem": "kérdésem",
    "valasz": "válasz", "valaszt": "választ", "valaszol": "válaszol",
    # "levelet" NEM tartozik ide (2026-08-11, hamis pozitiv eles levelen):
    # a szotar invarianca az, hogy minden bejegyzes olyan szo, amit ekezet
    # NELKUL nem lehet leirni. A "levelet" (levél -> levelet) pont ilyen helyes
    # alak, ezert onmagara mutato bejegyzeskent allt itt, es minden korrekt
    # magyar levelet megblokkolt "levelet -> levelet" javaslattal. A "levelét"
    # (birtokos) ekezetlen alakja EGYBEESIK vele, tehat szabalykent nem is
    # eldontheto -- ezt a kapu nem tudja megfogni, es nem is szabad neki.
    "level": "levél", "levelre": "levélre",
    "elore": "előre", "elott": "előtt", "utan": "után", "kozott": "között",
    "kesz": "kész", "keszult": "készült", "keszen": "készen",
    "ervenyes": "érvényes", "ervenytelen": "érvénytelen",
    "telepito": "telepítő", "telepites": "telepítés", "telepiteni": "telepíteni",
    "ujra": "újra", "uj": "új", "ujat": "újat", "igy": "így", "ugy": "úgy",
    "tobb": "több", "tobbi": "többi", "kulon": "külön", "kuldom": "küldöm",
    "kuldtem": "küldtem", "kuldes": "küldés", "kuldunk": "küldünk",
    "fajl": "fájl", "fajlt": "fájlt", "fajlok": "fájlok",
    "hatarido": "határidő", "hataridot": "határidőt",
    "lehetoseg": "lehetőség", "lehetoseget": "lehetőséget",
    "szukseges": "szükséges", "szuksege": "szüksége",
    "mukodik": "működik", "mukodes": "működés", "muszaki": "műszaki",
    "beallitas": "beállítás", "beallitani": "beállítani",
    "elofizetes": "előfizetés", "elofizetest": "előfizetést",
    "szamla": "számla", "szamlat": "számlát", "szamlazas": "számlázás",
    "arajanlat": "árajánlat", "ar": "ár", "arak": "árak",
    "ora": "óra", "orakor": "órakor", "ev": "év", "evi": "évi",
    "honap": "hónap", "het": "hét", "hetfo": "hétfő", "csutortok": "csütörtök",
    "pentek": "péntek", "januar": "január", "februar": "február",
    "marcius": "március", "aprilis": "április", "majus": "május",
    "junius": "június", "julius": "július", "oktober": "október",
    "ket": "két", "harom": "három", "negy": "négy", "ot": "öt",
    "szivesen": "szívesen", "erteket": "értéket", "ertem": "értem",
    "jol": "jól", "rovid": "rövid", "hosszu": "hosszú", "biztonsagos": "biztonságos",
    # "megnyitni" ugyanaz a hibaosztaly, mint a fenti "levelet": onmagara mutato
    # bejegyzes egy olyan szonal, ami ekezet nelkul is helyes. Kiveve 2026-08-11,
    # MIELOTT eles levelen elsult volna.
    "eleresi": "elérési", "elerheto": "elérhető",
    "sajat": "saját", "tovabbi": "további", "tovabb": "tovább",
    "figyelmeztetes": "figyelmeztetés", "ellenorizd": "ellenőrizd",
    "ellenorzes": "ellenőrzés", "reszletek": "részletek", "resz": "rész",
    "vegen": "végén", "vegre": "végre", "elinditja": "elindítja",
    "inditas": "indítás", "masold": "másold", "masolat": "másolat",
    "gepre": "gépre", "gep": "gép", "gepen": "gépen",
    "ervenyesites": "érvényesítés", "aktivalas": "aktiválás",
    "hozzajarulas": "hozzájárulás", "elofordul": "előfordul",
    # +48 bejegyzes 2026-08-13 (EKEZETLISTA812, Szabi GO: "Vedd"). A jeloltek a
    # sajat magyar szovegeinkbol jottek (69 fajl, 60 gyakori ekezetes szo, amit a
    # lista addig nem fogott); a szures KET lepcsos volt: lokalis modell (Muse
    # Glimmer 30B) itelete + sajat felulvizsgalat. SZANDEKOSAN KIMARADT, mert az
    # ekezetlen alak onmagaban is letezo magyar szo: mar (marni), meg (igekoto),
    # kor (eletkor/korszak), fonok (fonni), var (a seb varja), kod (kod ES kod),
    # hozza, meres, lepes, szamlazz, jon, tovabbra. Az "all" -> "áll" TUDATOS
    # kivetel: nem magyar szo, de gyakori ANGOL szo; a kapu csak magyarnak mert
    # szovegen fut, ezert Szabi vallalta a kockazatot.
    "elso": "első", "ezert": "ezért", "valodi": "valódi",
    "nelkul": "nélkül", "miert": "miért", "utana": "utána",
    "kovetkezo": "következő", "szekcio": "szekció", "tenyleg": "tényleg",
    "videot": "videót", "video": "videó", "azert": "azért",
    "hivas": "hívás", "szam": "szám", "szoveg": "szöveg",
    "mas": "más", "kulso": "külső", "dontes": "döntés",
    "letezik": "létezik", "kozvetlenul": "közvetlenül", "felhasznalo": "felhasználó",
    "nema": "néma", "verzio": "verzió", "erdemes": "érdemes",
    "irja": "írja", "mostantol": "mostantól", "latszik": "látszik",
    "szoval": "szóval", "kozos": "közös", "netto": "nettó",
    "cim": "cím", "futo": "futó", "javitas": "javítás",
    "kockazat": "kockázat", "ebbol": "ebből", "mindket": "mindkét",
    "eleg": "elég", "regi": "régi", "kulonbozo": "különböző",
    "kezzel": "kézzel", "peldaul": "például", "izolalt": "izolált",
    "kozben": "közben", "udvozlettel": "üdvözlettel", "oket": "őket",
    "afa": "áfa", "allapot": "állapot", "all": "áll",
    # EKEZET1018 (2026-10-18): +476 entries. The candidates are accented word forms collected from a live
    # install's own correctly accented Hungarian customer-facing copy (web pages, ad and post texts), after
    # stripping code, paths and hyphenated identifiers. The trigger: short accentless messages ('unnepek', 'lakas',
    # 'haloszoba', 'padlofutes', 'kulcsszef') went through the gate. Each key went through the filters below and a
    # manual review (three review rounds). LEFT OUT, with the reason:
    #   automatically: accentless forms of <= 3 letters (meg, kor, kod, var, fel, jo, mar, ...: too many homonyms),
    #   forms that are also words in correctly accented Hungarian prose (helyen), English words (panorama), and
    #   everything that was already in the dictionary;
    #   by manual judgement, because the accentless form is ANOTHER real Hungarian word: mert, mertek, mertem,
    #   merve, merne, merni, meri (merni = 'dare'), akar, kapna, kapcsolhatok, agyak, aggyal, varja, fele, teli,
    #   termek, hajra, deli, tora, futott (fut), mentes ('free of'), tartalmat (accusative of tartalom, the same
    #   class as 'levelet'), tartsatok (imperative), tarolunk (tarol is a verb), and instrumental -nal/-nel forms
    #   of place names; frequent English / international forms: dont, fore, datum, foto, hatter; proper names and
    #   place names in general (this dictionary holds no proper names).
    # Where the accentless form can stand for two correct forms, both are suggested (kornyeken, szoveget, ertek,
    # meglevo, szallashelyen, ...), and where the spelling rules require two words, that form is named first
    # (ujepitesu -> 'új építésű', nyitvatartast -> 'nyitva tartást'; AkH12).
    "ablakaba": "ablakába", "adataibol": "adataiból", "adatfeldolgozokent": "adatfeldolgozóként",
    "adatkezelesi": "adatkezelési", "adatkezelo": "adatkezelő", "adatkezeloje": "adatkezelője",
    "adatvedelmi": "adatvédelmi", "adozasi": "adózási", "ajanlat": "ajánlat",
    "ajanlatot": "ajánlatot", "alakjaban": "alakjában", "alapjan": "alapján", "alapveto": "alapvető",
    "allitas": "állítás", "allitashoz": "állításhoz", "allithatjatok": "állíthatjátok", "allithato": "állítható",
    "alvohely": "alvóhely", "alvohelyet": "alvóhelyet / alvóhelyét", "apartmantol": "apartmantól", "atjon": "átjön",
    "atment": "átment", "atnezve": "átnézve", "atutalas": "átutalás", "autoval": "autóval", "bajtokra": "bájtokra",
    "bajtra": "bájtra", "bankkartya": "bankkártya",
    "bankkartyas": "bankkártyás", "barki": "bárki", "barmikor": "bármikor", "beallitasok": "beállítások",
    "beallitasokban": "beállításokban", "bejutas": "bejutás", "belul": "belül", "berelt": "bérelt", "betu": "betű",
    "beture": "betűre", "bongeszod": "böngésződ", "bonthato": "bontható", "borvidek": "borvidék",
    "bringaut": "bringaút", "bringaval": "bringával", "cellaba": "cellába", "cimben": "címben",
    "csaladoknak": "családoknak", "csuszda": "csúszda", "datuma": "dátuma", "datumkorlat": "dátumkorlát",
    "datumok": "dátumok", "datumos": "dátumos", "datumot": "dátumot", "datumsor": "dátumsor",
    "dobozaban": "dobozában", "dohanyzas": "dohányzás", "dontese": "döntése", "dontesi": "döntési", "donto": "döntő",
    "edeny": "edény", "egesz": "egész", "egeszeben": "egészében", "egyeb": "egyéb", "egyesevel": "egyesével",
    "egyezest": "egyezést", "egymas": "egymás", "ejes": "éjes", "ejjel": "éjjel", "ejre": "éjre",
    "ejszaka": "éjszaka", "ejszam": "éjszám", "ejszamot": "éjszámot", "ekezet": "ékezet", "ekezetet": "ékezetet / ékezetét",
    "ekezettel": "ékezettel", "elemzese": "elemzése", "elemzesehez": "elemzéséhez", "elerhetoseg": "elérhetőség",
    "elerhetosegek": "elérhetőségek", "elirtuk": "elírtuk", "elkepzelheto": "elképzelhető",
    "ellenorizheted": "ellenőrizheted", "ellenorizve": "ellenőrizve", "ellenorzesek": "ellenőrzések",
    "elmeny": "élmény", "elobb": "előbb", "eloirasoknak": "előírásoknak", "elotte": "előtte", "elotti": "előtti",
    "elsodleges": "elsődleges", "elteres": "eltérés", "elutasitana": "elutasítana", "elutasitasi": "elutasítási",
    "epitesu": "építésű", "erdekeben": "érdekében", "erheto": "érhető", "erhetok": "érhetők", "erkezes": "érkezés",
    "erkezessel": "érkezéssel", "erkezik": "érkezik", "ertek": "érték / értek", "ertekeles": "értékelés",
    "ertekelesek": "értékelések", "eszkozt": "eszközt", "eszkozzel": "eszközzel", "etterem": "étterem",
    "ettol": "ettől", "evszakban": "évszakban", "felbontason": "felbontáson", "felhasznaloi": "felhasználói",
    "felnott": "felnőtt", "feltetelek": "feltételek", "felugyeletevel": "felügyeletével", "felul": "felül",
    "fizetes": "fizetés", "foglalas": "foglalás", "foglalasi": "foglalási", "foglalaskezeles": "foglaláskezelés",
    "foglalasnal": "foglalásnál", "foglalasra": "foglalásra", "foglalast": "foglalást", "foglalhato": "foglalható",
    "foglalo": "foglaló", "foglaloig": "foglalóig", "foldszint": "földszint", "foldszinti": "földszinti",
    "fooldal": "főoldal", "fooldalon": "főoldalon", "fooldalra": "főoldalra", "formatumban": "formátumban",
    "forras": "forrás", "forrashoz": "forráshoz", "forrasukhoz": "forrásukhoz", "foszezonban": "főszezonban",
    "fozolap": "főzőlap", "furdoszoba": "fürdőszoba", "futheto": "fűthető", "fuves": "füves", "graphbol": "graphból",
    "grillezo": "grillező", "grillezohely": "grillezőhely", "gyujtott": "gyűjtött / gyújtott", "hajszarito": "hajszárító",
    "haloban": "hálóban", "haloszoba": "hálószoba", "haloszobaban": "hálószobában", "haloszobaszam": "hálószobaszám",
    "haloszobaval": "hálószobával", "halozat": "hálózat", "hany": "hány", "harmas": "hármas", "hasznal": "használ",
    "hasznalhatjatok": "használhatjátok", "hasznalhatnak": "használhatnak", "hasznalhattok": "használhattok",
    "hasznaljak": "használják / használjak", "hasznaljuk": "használjuk", "hasznalt": "használt",
    "hasznalunk": "használunk", "hatalyos": "hatályos", "hatosag": "hatóság", "hazadat": "házadat / hazádat",
    "helyiseget": "helyiséget / helyiségét", "hetvege": "hétvége", "hetvegek": "hétvégék", "hetvegen": "hétvégén",
    "hetvegere": "hétvégére", "hirdetesbol": "hirdetésből", "hirdetesek": "hirdetések", "hirdetesen": "hirdetésen / hirdetésén",
    "hirdetesszovege": "hirdetésszövege", "hofok": "hőfok", "hofokot": "hőfokot", "homerseklet": "hőmérséklet",
    "homokozo": "homokozó", "honapig": "hónapig", "hoszivattyus": "hőszivattyús", "hoterkepek": "hőtérképek",
    "hozzajarul": "hozzájárul", "hozzajarulasat": "hozzájárulását", "hutes": "hűtés", "hutest": "hűtést",
    "hutheto": "hűthető", "idejeig": "idejéig", "idopontot": "időpontot", "iger": "ígér", "inditasa": "indítása",
    "indulas": "indulás", "informaciok": "információk", "informacioszabadsag": "információszabadság",
    "irhato": "írható", "irjon": "írjon", "irjuk": "írjuk", "jatszoter": "játszótér", "jatszoteret": "játszóteret / játszóterét",
    "jogszabalyi": "jogszabályi", "jogszabalyoknak": "jogszabályoknak", "jonnel": "jönnél",
    "jovahagyas": "jóváhagyás", "jovahagyott": "jóváhagyott", "jutast": "jutást", "kanape": "kanapé",
    "kanapeagy": "kanapéágy", "karacsony": "karácsony", "kartya": "kártya", "kattintassal": "kattintással",
    "kauciot": "kauciót", "kavefozo": "kávéfőző", "kedvezmeny": "kedvezmény", "kenyelmes": "kényelmes",
    "kepek": "képek", "kepen": "képen / képén", "kepernyo": "képernyő", "kepernyoje": "képernyője", "kepre": "képre",
    "kerdesekkel": "kérdésekkel", "kerekparokat": "kerékpárokat", "kerekpartarolo": "kerékpártároló",
    "kerekpartaroloban": "kerékpártárolóban", "keri": "kéri", "kertjeben": "kertjében", "kertjet": "kertjét",
    "kerul": "kerül", "kerunk": "kérünk", "kezeleseben": "kezelésében", "kezeljuk": "kezeljük",
    "kihuzhato": "kihúzható", "kikotoi": "kikötői", "kilato": "kilátó", "kitetel": "kitétel", "kivul": "kívül",
    "kockazatos": "kockázatos", "koddal": "kóddal", "kodjai": "kódjai", "kodot": "kódot / ködöt", "koncepcio": "koncepció",
    "konyhakep": "konyhakép", "konyhas": "konyhás", "konyhaval": "konyhával", "korbekeritve": "körbekerítve",
    "korben": "körben", "korbol": "körből / korból", "korfajl": "körfájl", "korfajlba": "körfájlba",
    "kornyeken": "környéken / környékén", "kornyezetben": "környezetben", "korul": "körül",
    "kotelezettseg": "kötelezettség", "kotelezo": "kötelező", "kotheto": "köthető", "kovess": "kövess",
    "kozel": "közel", "kozelben": "közelben", "kozelgo": "közelgő", "kozeli": "közeli",
    "kozremukodik": "közreműködik", "koztarsasag": "köztársaság", "kozti": "közti", "kozvetlen": "közvetlen",
    "kreativok": "kreatívok", "kulcsszeffel": "kulcsszéffel", "kulonallo": "különálló", "kulonben": "különben",
    "lakas": "lakás", "lakasban": "lakásban", "lakashoz": "lakáshoz", "lakassal": "lakással", "lakasunk": "lakásunk",
    "lakhatasi": "lakhatási", "lassuk": "lássuk", "latjuk": "látjuk", "latogato": "látogató",
    "latogatok": "látogatók / látogatok", "latogatottsag": "látogatottság", "latogatottsagot": "látogatottságot",
    "legkondicionalt": "légkondicionált", "legrovidebb": "legrövidebb", "leiras": "leírás", "leirast": "leírást",
    "lejar": "lejár", "lemondas": "lemondás", "lemondasi": "lemondási",
    "letszam": "létszám", "levo": "lévő / levő", "listaja": "listája", "listajahoz": "listájához", "majustol": "májustól",
    "masodik": "második", "masodperces": "másodperces", "medencek": "medencék", "medencet": "medencét",
    "megallitja": "megállítja", "megerkezhettek": "megérkezhettek", "megfelelo": "megfelelő",
    "megfeleloen": "megfelelően", "megfigyeles": "megfigyelés", "megis": "mégis",
    "megjelenitesehez": "megjelenítéséhez", "megkeresheto": "megkereshető", "megkulonbozteto": "megkülönböztető",
    "meglevo": "meglévő / meglevő", "megnezve": "megnézve", "megnyitasa": "megnyitása", "megtalalhato": "megtalálható",
    "megtekinteseig": "megtekintéséig", "mentese": "mentése", "meretu": "méretű", "merhetoseg": "mérhetőség",
    "merjuk": "mérjük / merjük", "mezoje": "mezője", "mikrohullamu": "mikrohullámú", "mindharom": "mindhárom",
    "mindkettoben": "mindkettőben", "molo": "móló", "mosogatogep": "mosogatógép", "mosogep": "mosógép",
    "mosogeppel": "mosógéppel", "mukodesehez": "működéséhez", "munkaterulet": "munkaterület", "mutans": "mutáns",
    "mutanson": "mutánson", "nalunk": "nálunk", "napfeny": "napfény", "napjan": "napján", "napozashoz": "napozáshoz",
    "nappalibol": "nappaliból", "naptar": "naptár", "naptarban": "naptárban", "naptarig": "naptárig",
    "nehany": "néhány", "nekunk": "nekünk", "nelkuli": "nélküli", "nezd": "nézd", "neztem": "néztem",
    "nezzetek": "nézzetek / nézzétek", "nyar": "nyár", "nyilik": "nyílik",
    "nyitvatartast": "nyitva tartást / nyitvatartást", "onallo": "önálló",
    "orszagbol": "országból", "orzesi": "őrzési", "orzi": "őrzi", "osszel": "ősszel", "oszi": "őszi",
    "padlofutes": "padlófűtés", "padlofutessel": "padlófűtéssel", "parkolas": "parkolás", "parkolo": "parkoló",
    "parkoloval": "parkolóval", "paroknak": "pároknak", "partisztasag": "pártisztaság",
    "partisztasaga": "pártisztasága", "partjan": "partján", "pezsgo": "pezsgő", "pihenes": "pihenés",
    "piheneshez": "pihenéshez", "pihenesre": "pihenésre", "privat": "privát", "proban": "próbán",
    "ralatas": "rálátás", "redony": "redőny", "regisztracio": "regisztráció",
    "rendezvenyek": "rendezvények", "resze": "része", "reszleteket": "részleteket", "rogzitett": "rögzített",
    "rogzitunk": "rögzítünk", "segitheti": "segítheti", "seta": "séta", "setany": "sétány", "soran": "során",
    "sotet": "sötét", "sotetitett": "sötétített", "strandfurdo": "strandfürdő", "surgos": "sürgős", "suti": "süti",
    "sutijei": "sütijei", "sutik": "sütik", "sutiket": "sütiket", "sutikhez": "sütikhez", "sutit": "sütit",
    "suto": "sütő", "szabaly": "szabály", "szabalyok": "szabályok", "szabalyon": "szabályon", "szallas": "szállás",
    "szallasdijbol": "szállásdíjból", "szallashelyen": "szálláshelyen / szálláshelyén", "szamjegy": "számjegy",
    "szamodra": "számodra", "szamozott": "számozott", "szandekosan": "szándékosan", "szazalek": "százalék",
    "szemelyes": "személyes", "szemelyre": "személyre", "szemenek": "szemének", "szol": "szól",
    "szolgaltatasa": "szolgáltatása", "szolgaltatast": "szolgáltatást", "szolgaltatunk": "szolgáltatunk",
    "szoljon": "szóljon", "szomszedban": "szomszédban", "szovegbe": "szövegbe", "szovegben": "szövegben",
    "szovege": "szövege", "szovegeben": "szövegében", "szovegek": "szövegek", "szoveget": "szöveget / szövegét",
    "szoveggel": "szöveggel", "szovegmezok": "szövegmezők", "szukseg": "szükség", "szuksegesek": "szükségesek",
    "tagas": "tágas", "talalhato": "található", "talalsz": "találsz", "tamogatja": "támogatja",
    "tarolhatjatok": "tárolhatjátok", "tartozkodas": "tartózkodás",
    "taviranyitos": "távirányítós", "taviranyitoval": "távirányítóval", "tavolsagok": "távolságok",
    "telefonszam": "telefonszám", "telen": "télen / telén", "terkep": "térkép", "terulet": "terület",
    "tetel": "tétel", "tietek": "tiétek", "toltodik": "töltődik", "torli": "törli",
    "torlodnek": "törlődnek", "tortenik": "történik", "tudnivalo": "tudnivaló", "tuzijatek": "tűzijáték",
    "udvarbol": "udvarból", "ugras": "ugrás", "ugyanigy": "ugyanígy", "ujepitesu": "új építésű / újépítésű",
    "ujrarender": "újrarender", "unnep": "ünnep", "unnepek": "ünnepek", "unnepi": "ünnepi", "urlapok": "űrlapok",
    "utja": "útja", "utoirat": "utóirat", "uzemelnek": "üzemelnek", "uzemelteto": "üzemeltető", "valaszd": "válaszd",
    "valaszolunk": "válaszolunk", "valo": "való", "valtozat": "változat", "valtozatlanul": "változatlanul",
    "valtozo": "változó", "varnotok": "várnotok", "vasalo": "vasaló", "vegeig": "végéig", "vegleges": "végleges",
    "velemenyek": "vélemények", "vendegek": "vendégek", "vendegeket": "vendégeket",
    "vendegertekelesek": "vendégértékelések", "vendeglo": "vendéglő", "veszit": "veszít",
    "vezerelheto": "vezérelhető", "vezerlopaneleken": "vezérlőpaneleken", "videolejatszast": "videolejátszást",
    "visszaellenorizhesse": "visszaellenőrizhesse", "visszaigazolas": "visszaigazolás",
    "visszaolvasasa": "visszaolvasása", "vitorlas": "vitorlás", "vizpartig": "vízpartig", "zaro": "záró",
    "zart": "zárt", "zuhanyzoval": "zuhanyzóval",
    # adatvedelem and kornyek are also typical page paths ('az /adatvedelem/ lap'). They stay in the dictionary:
    # the EKEZETMASZK1018 path mask covers a /path after a space, and in running prose they are still errors.
    "adatvedelem": "adatvédelem", "kornyek": "környék",
    # Not from the collected copy, but forms that went through the gate in the measurement above: 'kulcsszef' (the
    # copy only has 'kulcsszéffel') and 'olcso'. Neither is a real word without its accents.
    "kulcsszef": "kulcsszéf", "olcso": "olcsó",
}

# GATEHOMOGLIF816 (2026-08-16, Marveen merese): 33 cirill homoglifa ult a
# memoria-sorokban es kartya-cimekben -- olvasva lathatatlan, de a grep/FTS
# nema nulla-talalatot ad, ami hianyzo emleknek latszik, nem serult adatnak.
# A szabaly a VEGYES SZORA vonatkozik (egy szon belul latin ES nem-latin betu),
# nem a cirill puszta jelenletere -- egy szandekosan idegen nyelvu idezet
# tiszta nem-latin szavai atmennek. Unicode-tudatos tokenizalas kell: a WORD
# regex latin-only, egy homoglifas szot darabokra vagna.
# THE RULE ITSELF LIVES IN scripts/lib/mixed_script.py, and is imported, not
# copied. Measured 2026-09-24 (review of #1541): the inter-agent send gate had
# re-implemented it as "any Cyrillic or Greek letter" and refused a plain
# Russian quote and a standalone Greek symbol, both of which THIS path passes.
# Two gates disagreeing about what is legitimate teach the sender that the rule
# depends on which script they called. One source, so they cannot drift.
#
# AND THE #1548 EXCEPTION MOVED WITH IT. SCRIPT_NEUTRAL (HOMOGLYPHMICRO924:
# the micro sign, superscripts and subscripts, so "40 µs", "100 m²" and
# "H₂O" are not mixed-script words) lived in THIS file until the extraction.
# It now lives in the shared module, so both paths get it -- before, only
# this one did. It is imported here too, so an importer of this module keeps
# seeing the name. This is the exception a rebase silently drops if only the
# hook-side conflict is resolved, which is why the test suite measures
# "40 µs" and "H₂O" on BOTH paths rather than trusting a green rebase.
#
# GUARDED, for the same reason as the email_extract import below, and measured
# the same way: a bare ImportError fires during MODULE LOAD, escapes the
# __main__ net and exits 1 -- and PreToolUse reads 1 as NON-blocking, so the
# send would run UNCHECKED. That is the one outcome a gate must never have.
# scripts/__tests__/email-extract-parity.test.py copies this file to a
# directory where neither module resolves and requires exit 2; before this
# guard the extraction turned that case from BLOCKED into a crash.
#
# The stub does NOT invent a fallback rule. A gate that cannot load its rule
# has no verdict, and "no verdict" here means BLOCK, not pass: the call sites
# turn MixedScriptUnavailable into a refusal that says the rule could not be
# loaded, instead of a homoglyph finding that was never measured.
class MixedScriptUnavailable(RuntimeError):
    """The shared mixed-script rule could not be imported."""


try:
    sys.path.insert(0, os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "lib"))
    from mixed_script import (  # noqa: E402
        UWORD, SCRIPT_NEUTRAL, char_script, mixed_script_words,
    )
except Exception as _mixed_exc:  # noqa: BLE001 -- deliberate fail-closed stub
    _MIXED_ERR = repr(_mixed_exc)
    UWORD = re.compile(r"[^\W\d_]+", re.UNICODE)
    SCRIPT_NEUTRAL = frozenset()

    def char_script(ch: str) -> str:
        return "UNKNOWN"

    def mixed_script_words(text: str):
        raise MixedScriptUnavailable(_MIXED_ERR)

_char_script = char_script   # the name this file used before the extraction


EM_DASH = "—"
# ENDASHGATE1030: an en dash after a word with horizontal white space before it (NBSP and tabs included, line breaks
# not) and either horizontal white space and a word after it, or the end of the line (a dash where the line was
# broken), i.e. a dash in prose; an unspaced range ("10–12") and a list marker at the start of a line do not match.
# Group 1 is the character before the white space, for the range exception below.
SPACED_EN_DASH = re.compile(r"(\S)[^\S\r\n]+\u2013(?:[^\S\r\n]+(?=\S)|[^\S\r\n]*(?=\r?\n|$))")
# A time span or a date range is a range, not a dash ("10:00 – 12:00", "október 30. – november 2.", "2026 – 2027"):
# a digit, or a period right after a digit ("30."), before the white space, and a digit or a month name (lower case,
# inflected too: "novemberig") after the dash. Any other period or colon before it is prose ("kész. – 3 dolog").
_DIGITS = "0123456789"
_RANGE_AFTER = re.compile(r"\d|(?:január|február|március|április|május|június|július|augusztus|szeptember|október"
                          r"|november|december)")


def spaced_en_dashes(prose: str) -> int:
    """How many spaced en dashes in `prose` are dashes (ENDASHGATE1030); a time span or date range is not one."""
    n = 0
    for m in SPACED_EN_DASH.finditer(prose):
        before = m.group(1)
        number_before = before in _DIGITS or (before == "." and m.start() > 0 and prose[m.start() - 1] in _DIGITS)
        if number_before and _RANGE_AFTER.match(prose, m.end()):
            continue
        n += 1
    return n

# GATEPERSIST816: owner-specific NAME rules load from an UNTRACKED local file,
# not from this (public-repo) script. The generic checks (accents, em dash,
# double hyphen, mixed-script) are universal Hungarian-copy QA and ship in the
# repo; a personal-name rule names a private third party, and that must not be
# published as a side effect of persisting the gate. A missing rules file is
# NOT silent: every run appends a loud line to the gate log, because a
# protection whose absence is invisible only protects until someone touches
# the tree. File shape: {"bad_name_patterns": ["<python-regex>", ...]}
# Always the install's own file (ENVRELAXGATE1104): the hook runs in the checked
# agent's environment, so no environment variable may hand it other rules. A test
# runs the hook from a tmp install (<tmp>/scripts linked to the repo's; abspath,
# not realpath, keeps <tmp> as the root).
_LOCAL_RULES = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                            "store", "outgoing-copy-gate-rules.json")

_GATE_LOG = os.path.join(os.path.dirname(_LOCAL_RULES), "outgoing-copy-gate.log")


def pass_with_warning(msg: str) -> str:
    """A non-blocking warning, for BOTH readers. `systemMessage` is shown on
    the host's terminal only and never enters the model's request; the agent
    that just made the call learns of it only through
    `hookSpecificOutput.additionalContext` (measured 2026-11-08 on our own
    transcripts: systemMessage 0/6, PreToolUse additionalContext 7/7)."""
    return json.dumps({
        "systemMessage": msg,
        "hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": msg},
    })


def _gate_log(message: str) -> None:
    """Append one TIMESTAMPED line to the gate log.

    The log used to carry bare text. Measured 2026-09-05: 8005 lines, four
    distinct messages, and one of them recorded a FAIL-OPEN pass-through on the
    Telegram branch -- a message that went out unaudited -- with no way to tell
    which day it happened on, let alone which message it was. A gate log whose
    entries cannot be placed in time cannot be used to check anything. Local
    time with the offset, never UTC.
    """
    try:
        from datetime import datetime
        stamp = datetime.now().astimezone().strftime("%Y-%m-%dT%H:%M:%S%z")
        with open(_GATE_LOG, "a", encoding="utf-8") as fh:
            fh.write(f"{stamp} {message.rstrip()}\n")
    except OSError:
        pass


# CLCOPYGATEHIANY902 (owner decision, TG 14442) MERGED WITH GATEPERSIST816/3
# (PDB install, 2026-08-19). Two independent fixes to the same question, from
# opposite directions, so the merged policy has FIVE states:
#
#   "ok"         -> patterns loaded, the name check enforces as before.
#   "sanctioned" -> the file EXISTS and explicitly says "no_name_rule": true.
#                   Reported by the PDB install, 2026-08-19: their rules file
#                   was lost with no backup, and the owner decided not to
#                   reconstruct it. That is a taken decision, not a loss, and
#                   an install that has made it should not be nagged about it
#                   on every send. So this state is silent
#                   EVERYWHERE: no log line, no systemMessage, no block. Note
#                   the early return BELOW, which deliberately skips the
#                   logging tail. An ordinary empty list WITHOUT the flag does
#                   NOT reach this state, so a file emptied by accident can
#                   never masquerade as the sanctioned one.
#   "empty"      -> no patterns and no flag: the check is OFF.
#   "missing"    -> file absent, which is EVERY fresh customer install, since
#                   the file names a private person and is deliberately not
#                   shipped. Both of these fail-OPEN with a LOUD, user-visible
#                   warning on every send: the old fail-closed email path left
#                   a paying customer unable to send mail at all (Nova,
#                   2026-09-02).
#   "invalid"    -> the file EXISTS but cannot be used (bad JSON, wrong schema,
#                   uncompilable regex). Somebody TRIED to configure it and got
#                   it wrong: the email path stays fail-CLOSED until repaired.
#
# WHY THE MERGE IS NOT A CHOICE BETWEEN THE TWO: without the sanctioned state,
# a live rules file carrying the flag with an empty pattern list reads as
# "empty", and a loud warning gets stamped on EVERY outgoing letter, customer
# mail included. Without the missing/empty/invalid split, a fresh install with
# no file at all cannot send mail at all. Each half is wrong exactly where the
# other one is right, which is why both are here.
RULES_OK = "ok"
RULES_SANCTIONED = "sanctioned"
RULES_EMPTY = "empty"
RULES_MISSING = "missing"
RULES_INVALID = "invalid"

# The states where the name check does not run AND that is not a taken
# decision: the ones that must stay loud.
RULES_LOUD = (RULES_MISSING, RULES_EMPTY, RULES_INVALID)


def load_bad_name():
    """Return (compiled_regex_or_None, state) -- see the RULES_* names above."""
    try:
        with open(_LOCAL_RULES, encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict):
            state = RULES_INVALID
        else:
            pats = data.get("bad_name_patterns") or []
            if not isinstance(pats, list) or not all(isinstance(x, str) for x in pats):
                state = RULES_INVALID
            elif pats:
                return (re.compile("|".join(pats)), RULES_OK)
            elif data.get("no_name_rule") is True or data.get("name_check_disabled") is True:
                # Returns HERE, before the logging tail, on purpose: a taken
                # decision must not write a "the protection is gone" line into
                # the ledger on every single run. An alarm that can never be
                # answered is the one people learn to ignore -- it was drowning
                # the real signals in the same log (571 lines here by
                # 2026-09-04, CLCOPYGATEDONTES904).
                # TWO spellings of the SAME decision are accepted, because two
                # installs each documented one before the branches met:
                #   {"no_name_rule": true, "no_name_rule_reason": "why"}
                #     (GATEPERSIST816/3, the PDB install)
                #   {"bad_name_patterns": [], "name_check_disabled": true,
                #    "decided_at": "2026-09-04", "note": "why"}
                #     (CLCOPYGATEDONTES904)
                # Dropping either spelling would silently turn that install's
                # recorded decision back into a loud "empty".
                return (None, RULES_SANCTIONED)
            else:
                state = RULES_EMPTY
    except FileNotFoundError:
        state = RULES_MISSING
    except Exception:
        # Present but unusable: unreadable (permissions), unparseable JSON,
        # or an uncompilable pattern. All of these mean someone TRIED to
        # configure the rule and failed -- that must stay loud AND closed.
        state = RULES_INVALID
    # ONE logging tail for EVERY loud state (Marveen review on #1156: the
    # first cut logged only the exception branches, so empty/schema-invalid
    # left no log line while missing did -- same event class, inconsistent
    # ledger).
    _gate_log(f"outgoing-copy-gate: NEV-SZABALY {state.upper()} ({_LOCAL_RULES}) -- "
              "a nev-ellenorzes NEM fut.")
    return (None, state)


def _name_correction() -> str:
    try:
        with open(_LOCAL_RULES, encoding="utf-8") as fh:
            corr = json.load(fh).get("correction") or ""
        return (" " + corr) if corr else ""
    except Exception:
        return ""


BAD_NAME, RULES_STATE = load_bad_name()
ACCENTED = set("áéíóöőúüűÁÉÍÓÖŐÚÜŰ")


def load_extra_accentless():
    """The install's own accentless entries ("extra_accentless" in the local rules file), e.g. its town's name.

    The shipped ACCENTLESS holds no proper names; this is where an install keeps its own, without editing this
    file. Pick keys that are never correct without the accent: a key that is also an ordinary unaccented word
    would block legitimate text. Keys: lowercase ASCII letters; values: a string with at least one accented letter. A shipped key is
    never overridden (logged). An invalid block is dropped as a whole and logged; it changes nothing else (the
    name rule above keeps its own state, and no send is blocked because of it). No key: {}."""
    try:
        with open(_LOCAL_RULES, encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:
        return {}  # missing or broken: load_bad_name() above already reports the file's state
    extra = data.get("extra_accentless") if isinstance(data, dict) else None
    if extra is None:
        return {}
    if not isinstance(extra, dict) or not all(
            isinstance(k, str) and re.fullmatch(r"[a-z]+", k) and isinstance(v, str) and any(c in ACCENTED for c in v)
            for k, v in extra.items()):
        _gate_log(f"outgoing-copy-gate: extra_accentless ERVENYTELEN ({_LOCAL_RULES}) -- kimarad, "
                  "kulcs: kisbetus ASCII szo, ertek: ekezetes alak.")
        return {}
    clash = sorted(k for k in extra if k in ACCENTLESS)
    if clash:
        _gate_log(f"outgoing-copy-gate: extra_accentless a beepitett szotar kulcsat nem irja felul: {', '.join(clash)}")
    return {k: v for k, v in extra.items() if k not in ACCENTLESS}


ACCENTLESS.update(load_extra_accentless())
TAG = re.compile(r"<[^>]+>")

# GATEKOTOJEL817 + GATEHYPH816 (2026-08-19 este, ket hamis pozitiv elo
# gazda-beszelgetesben, ot perc alatt): a kapu nem tett kulonbseget PROZA es
# AZONOSITO kozott. (1) `Drive-ot` -- az idegen tulajdonnevhez a magyar
# toldalek kotojellel kapcsolodik (ez a HELYES iras), de a betu-only WORD
# tokenizalo a kotojelnel vagott, es a maradek `ot` darabot onallo magyar
# szonak nezte (ot -> öt). (2) `Video atalakitas` -- egy Drive-mappa NEVE a
# szovegben: mondatkozi nagybetus szo, azonosito, nem proza. A javitas a
# TOKENIZALAS, nem a szotar (szo-kivetel a valodi hibakat is atengedne):
#   - kotojeles alaknal a TELJES szoalak vizsgalando (a `drive-ot` egeszkent
#     nincs a szotarban -> atmegy; az onallo `ot` prozaban tovabbra is bukik);
#   - a MONDATKOZI nagybetus szo azonosito/tulajdonnev -> kimarad; mondat
#     elejen (. ! ? : ujsor vagy lista-jel utan) a nagybetu normal proza,
#     ott tovabbra is vizsgaljuk.
HYPHEN_WORD = re.compile(r"[a-záéíóöőúüűA-ZÁÉÍÓÖŐÚÜŰ]+(?:-[a-záéíóöőúüűA-ZÁÉÍÓÖŐÚÜŰ]+)*")


# NUMSUFFIX: a suffix after a number that does not exist without its accent ('5-tol', '10-bol'). The DIGIT-HYPHEN
# SUFFIX rule (accent_check_tokens) and the number branch of TECHNICAL rightly take 'number + suffix' out of the
# word-level accent check, but that also means a WRONG one was caught nowhere. The map holds ONLY suffixes that are
# not correct without an accent; '-nal' / '-nel' have one exception (NUM_IN_N). '-as', '-es', '-os', '-ot', '-at',
# '-et', '-ig', '-kor', '-ra', '-re', '-ban', '-ben', '-val', '-vel', '-szor', '-szer' ARE correct as they stand, so
# they are not here on purpose.
# Two forms are offered where two exist: vowel harmony follows the number as SPOKEN (5-től, but 100-tól), and the gate
# does not read the number out.
NUM_SUFFIX_ACCENT = {
    "tol": "-tól / -től",
    "bol": "-ból / -ből",
    "rol": "-ról / -ről",
    "nal": "-nál",
    "nel": "-nél",
    "ert": "-ért",
}
# Spoken, these end in -n, so the instrumental -val/-vel is a correct, accentless -nal/-nel after them: '50-nel
# szoroz' (ötvennel), '60-nal ment' (hatvannal). Whether '-nél' was meant cannot be told, so they are not judged.
NUM_IN_N = ("40", "50", "60", "70", "80", "90")
# Lower-case suffixes only ('747-NAL' is a part number), and not a number inside an identifier ('feature-10-bol').
# A date or a range before the suffix ('2026-12-28-tol') is still judged.
NUM_SUFFIX = re.compile(r"(?<![^\W\d_][-_])\b(\d+)-([a-záéíóöőúüű]+)\b")


def num_suffix_accent_hits(prose: str):
    """(token, suggestion, position) for every accentless suffix after a number."""
    out = []
    for m in NUM_SUFFIX.finditer(prose):
        number, suffix = m.groups()
        fix = NUM_SUFFIX_ACCENT.get(suffix)
        if fix and not (suffix in ("nal", "nel") and number.endswith(NUM_IN_N)):
            out.append((m.group(0), fix, m.start()))
    return out


def _at_sentence_start(text: str, idx: int) -> bool:
    i = idx - 1
    while i >= 0 and text[i] in " \t\"'([{":
        i -= 1
    if i < 0:
        return True
    ch = text[i]
    if ch in ".!?:\n":
        return True
    if ch in "-*•":
        j = i - 1
        while j >= 0 and text[j] in " \t":
            j -= 1
        return j < 0 or text[j] == "\n"
    return False


def accent_check_tokens(prose: str):
    """(lowercase alak, kezdo-pozicio) parok az ekezet-vizsgalathoz."""
    out = []
    for m in HYPHEN_WORD.finditer(prose):
        tok = m.group(0)
        # DIGIT-HYPHEN SUFFIX (429-es, 403-as, 2026-os, 3420-as). HYPHEN_WORD only
        # admits LETTERS around the hyphen, so a Hungarian suffix attached to a
        # NUMBER is seen as a standalone word -- and "es" is then read as the
        # accent-stripped "és". These are not prose words; they carry no accent.
        # (2026-08-21: the gate blocked a correct message reading "429-es vagy
        # 403-as". GATEKOTOJEL817 covered letter-hyphen-letter forms, not this one.)
        if m.start() >= 2 and prose[m.start() - 1] == "-" and prose[m.start() - 2].isdigit():
            continue
        if "-" not in tok and tok[0].isupper() and not _at_sentence_start(prose, m.start()):
            continue
        out.append((tok.lower(), m.start()))
    return out


def _hit_context(prose: str, pos: int, length: int) -> str:
    """A talalat elotti/utani 3-3 szo + karakter-pozicio (GATEHYPH816 (B):
    elo beszelgetes kozben ne kelljen greppelni, melyik szorol van szo)."""
    before = prose[:pos].split()[-3:]
    token = prose[pos:pos + length]
    after = prose[pos + length:].split()[:3]
    frag = " ".join(before + [token] + after)
    return f'"...{frag}..." @{pos}'


# Technikai tokenek maszkolasa AZ EKEZET-ELLENORZES ELOTT. Merve 2026-08-13, a
# +48-as bovites negativ kontrolljan: egy HIBATLANUL ekezetezett eles level
# fennakadt a `video_view` esemenynevben levo "video"-n. A szobonto az aláhúzást
# hataroljelnek veszi, tehat minden snake_case azonosito, fajlnev, URL-slug es
# domain beszallit egy "magyar szot", ami ott ekezet nelkul HELYES. Ugyanaz az
# osztaly, mint a 2026-08-11-i `level` fajlnev-talalat. Ugyanide tartozik a
# 2026-08-25-i talalat ugyanebbol az osztalybol: a TULAJDONNEV + kotojeles toldalek
# ("Chrome-ot", "Drive-ra") is puszta "ot"/"ra" tokenre esik szet, es az "ot" benne
# van a szotarban (-> "ot"). Ezert a maszk a nagybetuvel kezdodo tovet is elfogadja,
# de CSAK ha a kotojel utan legfeljebb negy kisbetu all: egy valodi magyar osszetett
# szo masodik tagja ("Telegram-hidam") tipikusan hosszabb, tehat az tovabbra is fennakad.
# 2026-08-26-i talalat, HARMADIK a sorozatban, de mas alosztaly: nem toldalek volt,
# hanem egy ANGOL SZO, ami veletlenul egy ekezetes magyar szo ekezetlen alakja.
# A "level 1" (autonomia-szint) alak a szotarban "level -> level" javaslatot valtott ki,
# es ketszer blokkolta a reggeli uzenetet. A szotarbol NEM vettem ki a bejegyzest, mert
# a magyar "level" tenyleg hibas alak; a maszk csak a SZAM ELOTTI angol hasznalatot vagja ki.
# Ami igy is fennakad: az idezojelbe tett, magarol beszelo "level" szo. Arra a kod-span
# (backtick) a kijarat, az ugyanis maszkolva van.
# 2026-08-27, NEGYEDIK a sorozatban: a KOTOJELES KISBETUS AZONOSITO. Az utemezett
# feladatok es skillek nevei (folyamatos-ellenorzes, mentes-lemaradas-ellenorzes,
# kontextus-atadas-visszaallitas) ekezet nelkuli magyar szavakbol allnak, mert fajl- es
# mappanevek. A szotar ezeket valodi talalatnak latja, pedig AZONOSITOK, nem proza --
# a gazdanak pont igy, betuhiven kell leirni oket, kulonben nem talalja meg a gepen.
# A maszk ezert kivagja a legalabb ket tagu, csupa kisbetus, kotojellel osszekotott
# alakokat. Egy valodi magyar mondat nem all ilyen alakbol, es a NAGYBETUS kezdetu
# osszetetelekre (Chrome-ot) mar van kulon, szigorubb szabaly folotte.
# 2026-08-24-i talalat: a szambol es kotojeles magyar toldalekbol allo alak
# ("8:09-es", "2-es", "17:06-kor") a szobontonal puszta "es"/"kor" tokenne esik
# szet, amit a szotar hibanak lat -- pedig ott toldalek, nem szo. A javitas nem a szotarbol
# vesz ki (az elrontana a valodi talalatokat is), hanem a technikai regiokat
# vagja ki a vizsgalt szovegbol. A gondolatjel-ellenorzes NEM ezen fut (az a nyers
# szovegen mer), a nev-ellenorzes pedig a SAJAT, szukebb maszkjan -- lasd NAME_MASK.
#
# GATENEVSTRIP921 (kulso bejelentes 2026-09-21, sajat visszameres 2026-09-22):
# KET SZABALY, AMI UGYANARRA A SZOVEGRE NEZ, NEM UGYANAZT A MASZKOT AKARJA.
# A bejelentes az volt, hogy a nev-szabaly a NYERS szovegen fut, ezert URL-ben,
# kod-spanban vagy utvonalban allo nevalak is megallitja a teljes uzenetet
# (harom ilyen hamis pozitiv reprodukalva). A kezenfekvo javitas -- a nev-szabaly
# athelyezese a strip_technical UTANRA -- viszont LYUKAT NYIT, mert az alabbi ket
# alternativa a NEVET magat vagja ki a szovegbol a toldalekaval egyutt:
#   "Nev-val" / "Nev-nak" / "Nev-fele"  ->  a tulajdonnev+toldalek ag eszi meg
# Merve a sajat mintankon (kartya-komment 17237): harom prozai alakbol harom tunt
# el a strip utan, vagyis csendben ATMENTEK volna. Ezert a nev-szabaly a kozos,
# egyertelmuen technikai regiokat kapja meg maszknak (_TECH_COMMON), a toldalek-
# es azonosito-agakat NEM. Ezek az agak a token- es ekezet-vizsgalatnak kellenek,
# ahol epp az a dolguk, hogy a toldalek-toredeket ne nezzek onallo szonak.
#
# A KET MASZK EGY FORRASBOL EPUL, hogy ne drifteljenek szet: ha valaki uj
# technikai regiot vesz fel, a _TECH_COMMON-ba irva MINDKET ellenorzes latja.
_TECH_COMMON = r"""
        https?://\S+                # URL
      | [\w.+-]+@[\w-]+\.[\w.]+     # email
      | `[^`]*`                     # kod-span
      | \b\w+(?:_\w+)+\b            # snake_case azonosito
      | \b\w+\.[A-Za-z]{2,10}(?:-[a-záéíóöőúüű]{1,4})?\b   # fajlnev / domain, magyar toldalekkal (video.mp4, marveen.io, Mail.app-ot)
      | \b[\w-]*/[\w/-]+            # utvonal / slug
"""
# CSAK a token-/ekezet-vizsgalat vaghatja ki ezeket: mindharom ag kepes egy
# tulajdonnevet a toldalekaval egyutt elnyelni, ezert a nev-szabaly nem kapja meg.
_TECH_SUFFIXED = r"""
        \d+(?:[.:,]\d+)*-[a-záéíóöőúüű]+(?![^\W\d_])   # szam + magyar toldalek (8:09-es, 2-es, 17:06-kor), csak magyar latin betu
      | \d+(?:[.:,]\d+)*[\ \u00a0\u202f]?[%‰°$€£]-[a-záéíóöőúüű]+(?![^\W\d_])   # szam + mertekegyseg-jel + toldalek (30%-ot, 2‰-es, 90°-os, 5€-t)
      | \b[A-ZÁÉÍÓÖŐÚÜŰ][^\W\d_]*-[a-záéíóöőúüű]{1,4}\b   # tulajdonnev + toldalek (Chrome-ot, Drive-ra)
      | \blevel\s+\d+\b            # angol "level 1" (autonomia-szint, log-szint)
      | (?:(?<![\w-])--)?\b[a-z]+(?:-[a-z]+){1,4}\b    # kotojeles kisbetus azonosito (feladat- es skill-nevek), --flag alakban is
"""
# COPYGATEHOMONUM1105 (2026-11-06): the plain number branch (the first line above) took ANY Unicode letter as its suffix
# ([^\W\d_]+), so a Cyrillic or Greek letter in such a suffix was masked away before the homoglyph rule ran. It now
# takes Hungarian Latin letters only, with the end of the suffix pinned, the same rule as its unit-sign sibling below.
# ISSUE1838COPYGATE (#2543, 2026-11-05): the number branch wanted a DIGIT right before the hyphen, so a suffix after a
# unit sign ('30%-ot', '2‰-es', '90°-os', '5€-es') was cut at the hyphen and its fragment checked as a standalone word:
# 'ot' -> 'öt', 'es' -> 'és'. Suffixes that are not dictionary words ('20%-kal', '15%-át') passed by luck. The second
# branch takes number + sign + suffix whole, with an optional (also non-breaking) space before the sign ('30 %-ot').
# Its suffix is Hungarian Latin letters ONLY, unlike the branch above: TECHNICAL also feeds the homoglyph rule
# (mixed_script_words runs on the stripped prose), and a Cyrillic letter in such a suffix must still reach it.
# The lookahead pins the END of the suffix (Dani, #2545 review): without it a suffix that starts Latin and ends
# Cyrillic or Greek had its Latin part eaten, the rest was a single-script fragment, and no mixed word was seen.
# FLAGDASH1030 (2026-10-30): the hyphenated-identifier branch above used to eat only the word part of a
# '--select-release-current' flag, so strip_technical() left the leading '--' between two spaces, and the double-hyphen
# rule counted it as a dash in prose: 'plesk installer --select-release-current --upgrade-installed-components' was
# BLOCKED twice. The optional '--' prefix takes the flag whole. A real ' -- ' in prose is still counted: the prefix
# needs a letter right after the two hyphens, and a prose dash has a space there.
TECHNICAL = re.compile(_TECH_COMMON + "|" + _TECH_SUFFIXED, re.X)
NAME_MASK = re.compile(_TECH_COMMON, re.X)

# EKEZETMASZK1018 (2026-10-18): all three review rounds of the EKEZET1018 dictionary extension found the same class:
# a dictionary word matched in a place that is not Hungarian prose. TECHNICAL does not cover an #anchor, a --flag or a
# /path that starts after a space (it does cover 'word/word': \b[\w-]*/[\w/-]+ needs a word boundary before the
# opening '/'). These three branches are a SEPARATE mask that only the accent check uses (hits, ratio, context),
# applied after TECHNICAL. TECHNICAL is also used by the homoglyph rule (mixed_script_words) and the double-hyphen
# count, and there the mask would hide a Cyrillic homoglyph inside '#fоglalas' or '--jоvahagyott'. The name-rule
# mask (NAME_MASK) does not get them either.
# The path branch does NOT swallow a sentence-final period ('/kapcsolat.'): otherwise the next sentence's capitalised
# first word would look like a mid-sentence capital, and the accent check would skip it.
# COPYMASK1019 (2026-10-20, measured on the #2065 corpus check): two more shapes that only carry identifiers, also
# accent-only for the same reason: a directory with its trailing slash ('kepek/', 'fizetes/*'; a word/word path is
# already in TECHNICAL) and a key=value pair ('funkcio=ertekeles'). NOT masked, deliberately:
#   - a QUOTED word or phrase. A quoted single token looked like a literal value ('lakas'), but it is also exactly how
#     a button label or a value to type is written for a customer ('kattints a "reszletek" gombra'), so a mask would
#     let accentless customer copy through (Samu, #2085 review). A quoted identifier goes in backticks;
#   - a bare table or page name in a sentence ('a velemenyek táblán'), which has no shape that tells it from prose:
#     backticks again.
_ACCENT_ONLY = r"""
        (?<![\w&])\#[\w-]+                   # anchor / hashtag (#reszletek): an identifier, not prose
      | (?<![\w-])--[A-Za-z][\w-]*            # command-line flag (--jovahagyott)
      | (?<![\w/])/[\w-]+(?:[./][\w-]+)*/?    # a path that starts with / after a space (az /adatvedelem/ lap), no final period
      | (?<![\w/.-])[\w.-]+/\**(?=[\s,;:.!?)\]'"]|$)   # a directory written with its trailing slash (kepek/, fizetes/*)
      | (?<![\w.-])[A-Za-z_][\w.-]*=[^\s,;)\]'"]+   # key=value (funkcio=ertekeles), a parameter, not prose
"""
ACCENT_MASK = re.compile(_ACCENT_ONLY, re.X)


def strip_technical(text: str) -> str:
    return TECHNICAL.sub(" ", text)


# STRIPDASH1109 (2026-11-09, kanban 1e9b49f5): the ' -- ' count ran on strip_technical() output, and that cut puts a
# SPACE where a technical region was, so the cut itself could build the pattern: '--accept_routes=true' (snake_case
# branch) became ' -- =true' and was BLOCKED as a prose dash, although the raw text has no ' -- ' anywhere. The count
# now runs on a copy where each region is a placeholder with no space and no hyphen in it, so a cut can only remove a
# dash, never create one. A real ' -- ' next to a region ('ez -- `kod`') still has its own spaces and is still counted.
TECH_PLACEHOLDER = "_"


def strip_technical_closed(text: str) -> str:
    return TECHNICAL.sub(TECH_PLACEHOLDER, text)


def strip_for_accent(prose: str) -> str:
    """The accent check's own ADDITIONAL mask, applied to the strip_technical output (EKEZETMASZK1018)."""
    return ACCENT_MASK.sub(" ", prose)


# HYPHSUFFIX1119 (2026-11-19, #2920 review): a Hungarian suffix is written with a hyphen after a foreign word, a quote
# or Markdown ('`<term>`-ot', '"<phrase>"-ot', '„<phrase>”-ot', '*<bold>*-ot', '(<x>)-ot'). HYPHEN_WORD takes letters
# only, so the closing mark cut the suffix off, and its fragment was checked as a standalone word: 'ot' -> 'öt'.
# Measured on 637 real outgoing messages: 5 false refusals, all this shape. The mask removes the hyphen and the suffix
# when the character right before the hyphen is a closing mark (backtick, quote, '*', '_', ')', ']'). It runs on the
# raw text, before TECHNICAL, because TECHNICAL turns a code span into a space and the closing backtick would be gone.
# Same limits as the unit-sign branch (ISSUE1838COPYGATE): at most 4 Hungarian Latin letters, end pinned, so a longer
# compound part ('"x"-csatornan') and a suffix with a Cyrillic or Greek letter are still checked. Accent check only:
# the homoglyph and double-hyphen rules keep the unmasked prose. A prose dash (' - ot') has a space before the hyphen
# and is not touched.
ATTACHED_SUFFIX = re.compile(r"""(?<=[`"'”’»*_)\]])-[a-záéíóöőúüű]{1,4}(?![^\W\d_])""")


def strip_attached_suffix(text: str) -> str:
    """Remove a hyphen-attached Hungarian suffix after a closing mark (HYPHSUFFIX1119), for the accent check only."""
    return ATTACHED_SUFFIX.sub("", text)


def strip_for_name(text: str) -> str:
    """A nev-ellenorzes maszkja: csak az egyertelmuen technikai regiok esnek ki."""
    return NAME_MASK.sub(" ", text)


# HUMARKWORD1215: a marker counts only at the START of a word. Plain substring matching read German as Hungarian:
# "meinem"/"einem" contain "nem", "damit" contains "ami" and "amit", so a German customer mail reached 3 markers, the
# accent audit started, and the German "es" was blocked as an accentless "és" (live case 2026-12-15, a German reply
# draft). Hungarian inflects with suffixes, so a word-start match keeps "vannak", "kellene", "amitol", "nemcsak";
# it only drops hits buried inside a foreign word. It never adds a hit the substring rule did not already give.
_HU_MARKER_RES = [re.compile(r"(?<![^\W\d_])" + re.escape(m)) for m in HU_MARKERS]


def is_hungarian(text: str) -> bool:
    low = text.lower()
    return sum(1 for r in _HU_MARKER_RES if r.search(low)) >= 3


# GATETG816 (2026-08-16, Marveen merese): az is_hungarian() funkcionalis szavakra
# szur, ezert a TOMOR, tenykozol, felsorolasos magyar uzenet (pont a fo agens
# Telegram-stilusa) nem eri el a 3 markert, es az ekezet-vizsgalat el sem indul --
# a mai napindito elso bekezdese ekezetlenul atment. A nyelv-detektor ezert nem
# EGYEDULI kapu tobbe: egyetlen olyan szotar-talalat, ami magyarul ekezet nelkul
# NEM letezik ES angol/technikai szokent sem ertelmezheto, onmagaban eleg ok a
# vizsgalatra. Az alabbi kizaras CSAK a triggerre vonatkozik: ha a szoveg mas
# uton magyarnak bizonyult, ezek a talalatok is jelentesre kerulnek -- de egyedul
# nem ranthatnak be egy angol szoveget az auditba ("the all-new level editor").
# KNOWN LIMIT (KAPUES1018, 2026-10-18): so a Hungarian text with fewer than 3 DISTINCT HU_MARKERS words (a marker
# counts at word start, HUMARKWORD1215), and without any ACCENTLESS word that is NOT listed here, can pass with an accentless "es", whatever
# its length (the >200-letter ratio branch also runs only once the audit has started). Measured size: of 267
# Hungarian sentences with one "és" -> "es" mutation, the gate lets 206 through. Measured and pinned case:
# "Örülünk, hogy jöttök, es nem sietünk." -> exit 0 (2 markers: hogy, nem); with "már" (a 3rd marker) the same text
# is blocked. A third trigger built on the text's other accented words gave false blocks in three review rounds on
# non-Hungarian customer text that quotes a Hungarian dish or place name (e.g. Spanish "Probamos pörkölt y
# kürtőskalács, es delicioso."), so it was rejected: the gate's main value is that it does not wrongly block a
# customer message. Test: scripts/__tests__/outgoing-copy-gate-kapues1018-hatar.test.py.
AMBIGUOUS_TRIGGER = {
    "es", "ar", "arak", "ev", "evi", "ot", "uj", "ujat", "het", "ora", "mas",
    "all", "level", "video", "netto",
    # EKEZET1018: foreign-looking forms that must not pull a non-Hungarian text into the audit on their own; in a
    # text that is Hungarian by other evidence they are still reported.
    "privat", "zart", "molo", "seta", "mutans", "kanape",
}

# EKEZET1018: the NAME class exempts only when CAPITALISED. In lowercase these are frequent Hungarian words (soran,
# kozel, hany, keri, levo), and in a short accentless message they are exactly the evidence; only the capitalised
# sentence-start form can be a foreign name ("Soran will ship", "Kozel agreed"). accent_check_tokens() already drops
# a capitalised word in mid-sentence, so a capitalised token here is always sentence-initial.
AMBIGUOUS_NAME_TRIGGER = {
    # sentence-start English words / names (Keri, Iger, Soran) that would pull an English text in on their own
    "keri", "iger", "soran",
    # the same class (sentence-start foreign names / brands: Hany, Korben, Kozel, Barki, Levo)
    "hany", "korben", "kozel", "barki", "levo",
    # first names that are month names without the accent, e.g. at the start of an address line (#4011)
    "julius", "junius", "marcius",
}


def accentless_evidence(tok_pos, text):
    """The trigger evidence, from (lowercase form, position) pairs, using the original case in `text`."""
    return {w for w, p in tok_pos
            if w in ACCENTLESS and w not in AMBIGUOUS_TRIGGER
            and not (w in AMBIGUOUS_NAME_TRIGGER and text[p:p + 1].isupper())}


# collect_bash_body / collect_mcp_body moved VERBATIM to email_extract.py
# (EMAILKAPU901 PR1): the level-2 approval gate hashes the same letter this
# gate audits, so the extraction must have exactly one implementation.
# Byte-parity with the pre-move behavior is pinned by
# scripts/__tests__/email-extract-parity.test.py against a golden captured
# from the pre-move code.
# GUARDED import: a bare ImportError would escape the __main__ net (it fires
# during module load), exit 1, and PreToolUse treats 1 as NON-blocking -- the
# send would run UNCHECKED. The stubs keep the email path fail-closed through
# the existing unreadable branch, and leave the telegram path (which never
# calls these) fail-open as designed.
try:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from email_extract import (collect_bash_body, collect_harder_mail_text, collect_mcp_body,  # noqa: E402
                               classify_mail_tool, is_harder_mail_tool, is_ms365_tool,
                               ms365_text_checked, raw_letter_call, RAW_LETTER_REASON)
except Exception as _extract_exc:  # noqa: BLE001 -- deliberate fail-closed stub
    _EXTRACT_ERR = repr(_extract_exc)

    def collect_bash_body(cmd: str):
        return ("", f"az email_extract modul nem toltheto be ({_EXTRACT_ERR})")

    def collect_mcp_body(tool_input: dict, tool_name: str = ""):
        return ""

    def collect_harder_mail_text(tool_input: dict):
        return ("", f"az email_extract modul nem toltheto be ({_EXTRACT_ERR})")

    def is_harder_mail_tool(tool_name):
        return False

    def is_ms365_tool(tool_name):
        return False

    def ms365_text_checked(tool_input):
        return ("", None)

    RAW_LETTER_REASON = ""

    def raw_letter_call(kind, tool_input, sends=False):
        return False  # every letter is unreadable here already, so it is denied anyway

    def classify_mail_tool(tool_name):
        # Without the shared classifier nothing can be classified precisely.
        # Crude SUPERSET instead: every outbound name holds one of these words,
        # so each lands on the unreadable (fail-closed) branch of main();
        # manage_email keeps its operation test, and plain reads (search /
        # read / list) still pass.
        n = str(tool_name or "").lower()
        if n == "bash":
            return None
        if "manage_email" in n:
            return "manage_email"
        return "draft" if re.search(r"send|draft|reply|forward", n) else None


# --- Telegram reply (GATETG816) ---------------------------------------------
# The reply tool sends MarkdownV2, where every special char arrives escaped
# (\. \( \) \-). Those backslashes sit inside the prose the audit reads, and
# they can split technical tokens or glue fragments in ways the email path
# never sees. Un-escape (backslash before a non-word char) BEFORE auditing --
# this is analysis-only, the outgoing payload is untouched.
MDV2_ESCAPE = re.compile(r"\\([^\w\s])")


# --- Human-facing HTTP channels via curl (GATEHTTP924) ------------------------
# The Bash arm recognised exactly one kind of send: email. Every other outbound
# path that a human reads, and that an agent can reach with a plain curl, left
# the machine with no audit at all. Measured 2026-09-24 with a synthetic em-dash
# payload: a comment to the community API, a post to Discord's REST API and a
# Telegram Bot API sendMessage all passed exit 0, while the SAME text through
# the Telegram reply tool was blocked. The gate was not failing on these paths,
# it simply had no door there.
#
# Covered here, each only when the method is a SEND (POST/PUT/PATCH or an
# implicit POST from a data flag; GET/HEAD reads pass untouched):
#   - the community agent API (api.marveen.io): feed posts, comments, mention
#     replies. Written from a vault-held base URL in practice ($B/feed/...), so
#     the path shape counts even when the host is an unresolved variable;
#   - Discord REST: .../channels/<id>/messages[/<id>];
#   - Telegram Bot API: .../bot<token>/send*|edit*.
# NOT covered, deliberately: /api/messages (inter-agent and federation). That
# channel is agent-to-agent, its traffic is written without accents, and it
# already has its own homoglyph-only gate (INTERAGENTHOMOGLIF923) above.
#
# Failure direction follows the email branch, not the Telegram one: a body the
# hook cannot read BLOCKS. These are deferrable writes (a community post is
# even queued for owner approval), and a public text that skipped the audit
# costs more than a retry with a readable body. An INTERNAL error still passes
# loudly, like every channel arm.
_HTTP_CHANNEL_TARGETS = (
    ("marveen.io", re.compile(
        r"^((https?://)?([^/\s]*\.)?api\.marveen\.io|\$\{?\w+\}?)(/[^\s]*)?"
        r"/(feed/posts(/[^/\s]+/comments)?|mentions/[^/\s]+/reply)/?(\?\S*)?$", re.I)),
    ("Discord API", re.compile(
        r"^(https?://)?([^/\s]*\.)?discord(app)?\.com/api(/v\d+)?/channels/[^/\s]+/messages(/[^/\s]+)?/?(\?\S*)?$",
        re.I)),
    ("Telegram API", re.compile(
        r"^(https?://)?api\.telegram\.org/bot[^/\s]+/(send|edit)\w*/?(\?\S*)?$", re.I)),
)
# Only the prose a human reads. ids, chat ids, parse modes and urls stay out:
# auditing them would block on tokens nobody reads as text.
_HTTP_TEXT_FIELDS = ("title", "content", "text", "caption", "message")


def _http_channel_segment(cmd: str):
    """(label, tokens) of the first curl segment that SENDS to a covered
    human-facing HTTP channel, or (None, None)."""
    try:
        segments = _segments_tokens(cmd)
    except ValueError:
        return None, None
    for toks in segments:
        while toks and _ENV_ASSIGN.match(toks[0]):
            toks = toks[1:]
        if not toks or not _CURLISH.match(_basename(toks[0])):
            continue
        rest = toks[1:]
        for label, target in _HTTP_CHANNEL_TARGETS:
            if any(target.match(t) for t in rest):
                if _curl_resend_verdict(_basename(toks[0]), rest) == "read":
                    return None, None  # a GET of the feed: nothing is sent
                return label, toks
    return None, None


def _http_channel_text(raw: str) -> str:
    """The human-read prose of a channel body: JSON object fields, or the same
    fields form-encoded (Telegram accepts both). Unknown shape: the raw body."""
    try:
        obj = json.loads(raw)
    except ValueError:
        obj = None
    if isinstance(obj, dict):
        return "\n".join(str(obj[f]) for f in _HTTP_TEXT_FIELDS
                         if isinstance(obj.get(f), str) and obj.get(f))
    if obj is None:
        from urllib.parse import parse_qs
        form = parse_qs(raw, keep_blank_values=False)
        got = [v for f in _HTTP_TEXT_FIELDS for v in form.get(f, [])]
        if got:
            return "\n".join(got)
    return raw


def http_channel_gate(cmd: str) -> None:
    """Exit 2 on a copy problem or an unreadable body, exit 0 when clean.
    RETURNS (does not exit) when the command is not a covered HTTP send, so
    the caller's other arms still run."""
    label, toks = _http_channel_segment(cmd)
    if label is None:
        return
    try:
        raw, unreadable = _curl_payload_raw(cmd, toks, all_flags=True)
        if unreadable:
            sys.stderr.write(
                f"KIMENO-SZOVEG KAPU ({label}): TILTVA, mert a kimeno szoveget nem tudtam "
                f"megvizsgalni.\nOk: {unreadable}.\n\n"
                "Ez szandekosan fail-closed: egy vizsgalhatatlan kuldes pont a kaput utne ki.\n"
                "Vizsgalhato alak: idezett heredoc (--data-binary @- <<'JSON'), "
                "@/abszolut/ut.json, vagy inline -d '...' behelyettesites nelkul.\n")
            sys.exit(2)
        if raw is None:
            sys.exit(0)  # a bare POST: nothing of ours is being sent
        text = _http_channel_text(raw)
        if not text.strip():
            sys.exit(0)
        problems = audit(text)
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 -- deliberate blanket: fail-open-loud
        head = f"outgoing-copy-gate: HTTP-csatorna-ag ({label}) belso hiba, FAIL-OPEN atengedes"
        tail = " -- ez az uzenet a szoveg-ellenorzes NELKUL ment ki."
        sys.stderr.write(f"{head}: {exc!r}{tail}\n")
        _gate_log(f"{head}: {exc!r}{tail}")
        # stderr on exit 0 and the gate log never reach the sending agent;
        # only additionalContext does, so it learns the send went out unchecked.
        # The model gets the exception TYPE only: a repr can carry the text
        # being processed (e.g. a UnicodeEncodeError quotes it).
        print(pass_with_warning(f"{head}: {type(exc).__name__}{tail}"))
        sys.exit(0)
    if problems:
        sys.stderr.write(
            f"KIMENO-SZOVEG KAPU ({label}): TILTVA, az uzenet nem mehet ki igy.\n\n"
            + "\n".join(f"  - {p}" for p in problems)
            + "\n\nJavitsd a szoveget es kuldd ujra.\n")
        sys.exit(2)
    sys.exit(0)


# TEAMSCOPYGATE2-1218: the Adaptive Card keys whose string value the recipient reads (TextBlock and TextRun text,
# FactSet title/value, Action title, Input label/placeholder/value, ChoiceSet choice title, fallback/alt/error text).
# TEAMSCOPYGATE3-1218: plus an action's tooltip (schema 1.5: "displayed to the end user as they hover"). Measured on
# the official schemas (microsoft/AdaptiveCards schemas/1.5.0 and 1.6.0): no other string key is shown text.
# The subtrees under TEAMS_CARD_HIDDEN never reach the screen: submit data, the msteams mention entities (their text
# repeats the body's <at> mention) and the automatic refresh action. Only object-valued keys are listed: a string
# value (url, id, type, style) is skipped anyway, because it is not in TEAMS_CARD_SHOWN. `authentication` is read on
# purpose: its text and button titles are shown on the sign-in prompt.
# Keys are compared lowercased (TEAMSCOPYGATE3-1218): the JS renderer reads them case-exact, a Teams client was not
# measured, so "Text" is read too (the loud side).
TEAMS_CARD_SHOWN = frozenset({"text", "title", "value", "label", "placeholder", "fallbacktext", "alttext",
                              "errormessage", "tooltip"})
TEAMS_CARD_HIDDEN = frozenset({"data", "msteams", "refresh"})
# TEAMSCOPYGATE3-1218: where `value` is a raw value, not shown (schema: Input.Choice "The raw value for the choice",
# ChoiceSet/Toggle the selected choice or valueOn/valueOff, Date/Time a YYYY-MM-DD / HH:MM): an accentless multi-word
# choice value would otherwise block the send. A FactSet fact's and an Input.Text's value are shown and still read.
TEAMS_CARD_RAW_VALUE_TYPES = frozenset({"input.choice", "input.choiceset", "input.toggle", "input.date", "input.time"})


def _teams_card_texts(node, out: list, depth: int = 0, raw_value: bool = False, fact: bool = False) -> None:
    """The shown strings of an Adaptive Card. A RichTextBlock's inlines may be bare strings: read as text. Past a
    depth of 64 the rest is read as it is (the loud side), so a deep card cannot hide text from the gate.
    raw_value: the node is an element of a ChoiceSet's `choices`, whose `value` is not shown.
    fact: the node is an element of a FactSet's `facts`, whose `value` is shown whatever its own `type` says
    (Samu's #3632 review: a fact marked "type": "Input.Time" must not hide its value)."""
    if depth > 64:
        out.append(str(node))
        return
    if isinstance(node, dict):
        typ = node.get("type")
        if not fact and isinstance(typ, str) and typ.lower() in TEAMS_CARD_RAW_VALUE_TYPES:
            raw_value = True
        for k, v in node.items():
            kl = k.lower() if isinstance(k, str) else k
            if kl in TEAMS_CARD_HIDDEN:
                # Iris's #3631 review: a button's data.dialog (the plugin's task/fetch dialog) opens its card under its
                # title for the person who clicks: only that documented shape of the data subtree is read.
                if kl == "data" and isinstance(v, dict):
                    for dk, dialog in v.items():
                        if isinstance(dk, str) and dk.lower() == "dialog" and isinstance(dialog, dict):
                            for ck, cv in dialog.items():
                                ckl = ck.lower() if isinstance(ck, str) else ck
                                if ckl == "title" and isinstance(cv, str) and cv.strip():
                                    out.append(cv)
                                elif ckl == "card":
                                    _teams_card_texts(cv, out, depth + 1)
                continue
            if kl == "value" and raw_value:
                continue
            if kl in TEAMS_CARD_SHOWN and isinstance(v, str):
                if v.strip():
                    out.append(v)
            elif kl == "inlines" and isinstance(v, (list, tuple)):
                for i in v:
                    if isinstance(i, str):
                        if i.strip():
                            out.append(i)
                    else:
                        _teams_card_texts(i, out, depth + 1)
            elif kl == "facts" and isinstance(v, (list, tuple)):
                for i in v:
                    _teams_card_texts(i, out, depth + 1, fact=True)
            elif kl == "choices" and isinstance(v, (list, tuple)):
                for i in v:
                    _teams_card_texts(i, out, depth + 1, raw_value=True)
            elif isinstance(v, (dict, list, tuple)):
                _teams_card_texts(v, out, depth + 1)
    elif isinstance(node, (list, tuple)):
        for i in node:
            _teams_card_texts(i, out, depth + 1)


def teams_extra_texts(tool_input: dict) -> list:
    """TEAMSCOPYGATE2-1218: what a Teams send shows the recipient beyond text/caption/question/options (measured on
    claude-channel-teams 0d8f64ca): the reply card and the per-person user_cards, and the citations (name, abstract,
    keywords). A value of an unexpected shape is read as it is (the loud side), never skipped. The send_file name is
    shown on its card too, but it is NOT read: a file name is an identifier, and an accentless one (szamla-2026.pdf)
    is the usual, deliberate form, which the accent rule would block (measured)."""
    got = []
    # TEAMSCOPYGATE3-1218: create_planner_task's title, description and checklist titles and create_channel's
    # description are prose people read in Planner and on the channel (no reply tool carries these keys). A channel's
    # name is not read: at most 50 characters, an identifier like a file name.
    got += [str(tool_input[f]) for f in ("title", "description") if tool_input.get(f)]
    checklist = tool_input.get("checklist")
    if isinstance(checklist, (list, tuple)):
        got += [s for s in (str(c) for c in checklist) if s.strip()]
    elif checklist:
        got.append(str(checklist))
    card = tool_input.get("card")
    if isinstance(card, (dict, list, tuple)):
        _teams_card_texts(card, got)
    elif card:
        got.append(str(card))
    user_cards = tool_input.get("user_cards")
    if isinstance(user_cards, (list, tuple)):
        for uc in user_cards:
            if isinstance(uc, dict) and isinstance(uc.get("card"), (dict, list, tuple)):
                _teams_card_texts(uc["card"], got)
            elif uc:
                got.append(str(uc))
    elif user_cards:
        got.append(str(user_cards))
    citations = tool_input.get("citations")
    if isinstance(citations, (list, tuple)):
        for c in citations:
            if isinstance(c, dict):
                got += [str(c[f]) for f in ("name", "abstract") if c.get(f)]
                kw = c.get("keywords")
                if isinstance(kw, (list, tuple)):
                    got += [str(k) for k in kw if str(k).strip()]
                elif kw:
                    got.append(str(kw))
            elif c:
                got.append(str(c))
    elif citations:
        got.append(str(citations))
    return got


def collect_channel_body(tool_input: dict, unescape_mdv2: bool, label: str = "") -> str:
    """Text of a channel reply. GATEDISCORD905: both the Telegram and the
    Discord reply tool put the prose in `text` (schema-checked, not guessed);
    `caption`/`message` stay in the list because they cost nothing and a
    missed field here is a SILENT ZERO -- empty text exits 0, i.e. fail-open.
    Only Telegram's MarkdownV2 escapes get undone: on Discord a backslash is
    a literal the author wrote, not gate noise."""
    # `question` is the Teams create_poll prompt (REVFOLLOW3564T65 (3)).
    fields = ("text", "caption", "message", "question")
    got = [str(tool_input[f]) for f in fields if tool_input.get(f)]
    # The Teams create_poll answers are shown on the card as button titles: read like the buttons below.
    options = tool_input.get("options")
    if isinstance(options, (list, tuple)):
        got += [s for s in (str(o) for o in options) if s.strip()]
    elif options:
        got.append(str(options))
    # c67f5f34: the Telegram reply tool's one-tap answer buttons (a Marveen patch
    # of the plugin, scripts/patch-telegram-plugin.py) are outgoing text too: the
    # tapped label is what the recipient sees and sends back. A label this gate
    # did not read would be the silent zero above, so every label joins the body;
    # a value that is not a list is read as it is (the loud side).
    # DCBTN1023: the Discord reply tool's buttons (scripts/patch-discord-plugin.py)
    # are objects, {label, style}: only the label is shown, so only the label is
    # read -- the dict's own words (label, style, success) would be ASCII noise in
    # the accent ratio. An object without a string label is read as it is.
    buttons = tool_input.get("buttons")
    if isinstance(buttons, (list, tuple)):
        got += [s for s in (str(b["label"]) if isinstance(b, dict) and isinstance(b.get("label"), str) else str(b)
                            for b in buttons) if s.strip()]
    elif buttons:
        got.append(str(buttons))
    if label == "Teams":
        got += teams_extra_texts(tool_input)
    # GROMZODECISIONCOPYGATE1218: the gromzo-channel decision_post card shows its title and body (its options are read
    # above); class, reply_to, listed and to are not prose and are not read. A reply carries neither key.
    if label == "Gromzo":
        got += [str(tool_input[f]) for f in ("title", "body") if tool_input.get(f)]
    joined = "\n".join(got)
    return MDV2_ESCAPE.sub(r"\1", joined) if unescape_mdv2 else joined


def channel_gate(tool_input: dict, label: str, unescape_mdv2: bool) -> None:
    """Audit a channel reply (Telegram or Discord). FAIL-OPEN on any internal
    error (exit 0 + loud log): email is deferrable, but these are the owner's
    ONLY supervision channels -- a gate crash that silences one costs more
    than a slipped accent. A FOUND problem still blocks (exit 2): that is the
    gate's whole point."""
    try:
        text = collect_channel_body(tool_input, unescape_mdv2, label)
        if not text.strip():
            sys.exit(0)  # files-only reply or empty text: nothing to audit
        # GATECOPY827: a masolhato kodblokk CSAK markdownv2 modban lesz
        # kodblokk. A reply tool `format` parametere alapertelmezesben "text",
        # es plain textben a Telegram nem parsolja a harom backtickot, tehat
        # nincs copy gomb -- a szoveg nyersen, a backslash-escape-ekkel egyutt
        # jelenik meg. Ez 2026-08-17 ota OTSZOR ment ki igy (a memoriaban
        # feedback_telegram_codeblock_needs_markdownv2, plusz a kotelezove tett
        # telegram-copy-gomb skill), es egyik alkalommal sem tudashiany volt,
        # hanem kihagyott lepes. Ezert innentol gepi kapu allitja meg, nem
        # emlekezet. A vizsgalat a NYERS szovegen fut, mert a fence-t a
        # MDV2_ESCAPE feloldas nem erinti.
        raw = "\n".join(str(tool_input[f]) for f in ("text", "caption", "message")
                        if tool_input.get(f))
        # This rule is TELEGRAM-SPECIFIC: the copy button depends on MarkdownV2
        # parsing. Discord renders a triple-backtick block natively in a plain
        # message and its reply tool has no markdownv2 format value at all, so on
        # that branch the rule would block a problem that does not exist -- and,
        # before the label existed, would have named the wrong channel while doing
        # it. The condition therefore filters on the label explicitly, not on
        # unescape_mdv2: those two only happen to coincide today, and the intent
        # here is the channel.
        if (label == "Telegram" and "```" in raw
                and str(tool_input.get("format", "")).lower() != "markdownv2"):
            sys.stderr.write(
                "KIMENO-SZOVEG KAPU (Telegram): TILTVA, a kodblokk nem lenne masolhato.\n\n"
                "  - A szoveg harom backtickes kodblokkot tartalmaz, de a hivasban\n"
                "    format=\"" + str(tool_input.get("format") or "text") + "\". Plain textben a Telegram nem ad copy gombot,\n"
                "    es a MarkdownV2 escape-ek (\\. \\- \\() nyersen latszanak.\n\n"
                "Kuldd ujra ugyanezt a szoveget format=\"markdownv2\"-vel. Kodblokkon\n"
                "belul csak a backtickot es a backslasht kell escapelni, a blokkon\n"
                "kivuli prozat viszont teljesen (_*[]()~`>#+-=|{}.!).\n"
            )
            sys.exit(2)
        problems = audit(text)
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 -- deliberate blanket: fail-open path
        head = f"outgoing-copy-gate: {label.upper()}-ag belso hiba, FAIL-OPEN atengedes"
        tail = " -- ez az uzenet a szoveg-ellenorzes NELKUL ment ki."
        sys.stderr.write(f"{head}: {exc!r}{tail}\n")
        _gate_log(f"{head}: {exc!r}{tail}")
        print(pass_with_warning(f"{head}: {type(exc).__name__}{tail}"))  # type only, see above
        sys.exit(0)
    if problems:
        sys.stderr.write(
            f"KIMENO-SZOVEG KAPU ({label}): TILTVA, az uzenet nem mehet ki igy.\n\n"
            + "\n".join(f"  - {p}" for p in problems)
            + "\n\nJavitsd a szoveget es kuldd ujra (a MarkdownV2 escape-eket a kapu "
              "az ellenorzes elott feloldja, azok nem szamitanak hibanak).\n"
        )
        sys.exit(2)
    # GATEPERSIST816(2): a hianyzo nev-szabaly a csatorna-agon fail-open marad,
    # de a figyelmeztetes ODA megy, ahol a session tenyleg latja -- a hook
    # stdout systemMessage mezoje a futo sessionben jelenik meg, nem egy
    # logfajlban, amit senki nem olvas.
    # GATEPERSIST816/3 + CLCOPYGATEDONTES904: a tudatosan felfuggesztett
    # szabaly (RULES_SANCTIONED, barmelyik flag-irassal) mar nem veszteseg,
    # nincs mit jelezni, a Telegram-ag ott csendben marad. Minden mas nem-ok
    # allapot (missing/empty/invalid) figyelmeztetest kap.
    if RULES_STATE in RULES_LOUD:
        print(pass_with_warning(
            "outgoing-copy-gate: a NEV-SZABALY fajl hianyzik/ures "
            f"({_LOCAL_RULES}) -- a nev-ellenorzes NEM fut a kimeno uzeneteken. "
            "Potold a store/outgoing-copy-gate-rules.json-t."))
    sys.exit(0)


def audit(text: str):
    """Return a list of human-readable problems."""
    # COPYGATEENT914 (Marveen merese, 2026-09-14, egy VALODI vevo-levelen): a
    # tag-kiszedes onmagaban megkerulheto HTML-ENTITASSAL. A `&mdash;` (es a
    # szamos `&#8212;` / hex `&#x2014;` alak) atment a kapun, a cimzettnel
    # viszont gondolatjelkent renderel -- vagyis a kapu zoldet mondott arra,
    # amit tilt. Merve mind a harom alakon.
    # A SORREND SZANDEKOS: eloszor a tageket szedjuk ki, AZUTAN dekodolunk.
    # Forditva egy szovegkent mutatott, escape-elt jelolo (`&lt;b&gt;`) valodi
    # tagge dekodolodna, es a TAG.sub kitorolne a szoveg egy darabjat.
    plain = html.unescape(TAG.sub(" ", text))
    problems = []
    if EM_DASH in plain:
        problems.append(
            f"GONDOLATJEL (em dash, U+2014) {plain.count(EM_DASH)} helyen -- allo szabaly, soha nem mehet ki."
        )
    # GATENEVSTRIP921: a nev-szabaly a SAJAT maszkjan fut (NAME_MASK), nem a
    # nyers szovegen es nem a strip_technical kimeneten -- lasd a NAME_MASK
    # feletti indoklast. Igy a kod-spanban/URL-ben allo nevalak atmegy, a
    # toldalekos prozai alak ("Nev-val") viszont tovabbra is bukik.
    bad = BAD_NAME.search(strip_for_name(plain)) if BAD_NAME else None
    if bad:
        problems.append(
            f"HELYTELEN NEV: {bad.group(0)!r} -- a lokal nev-szabaly (store/outgoing-copy-gate-rules.json) szerint helytelen alak; a helyes irast a szabaly-fajl correction mezoje adja." + _name_correction()
        )
    prose = strip_technical(plain)
    # DUPLA KOTOJEL gondolatjel-potlokent (Szabi 2. eszrevetele, 2026-08-16): a
    # " -- " prozaban ugyanugy zavaro, mint a tiltott em dash. A PROZAN merjuk
    # (strip_technical utan), igy a kodreszletek/parancsok --flag alakjai nem
    # erintettek -- azok amugy sem " -- " alakuak (nincs szokoz a kotojelek
    # utan), de a technikai regiok kivagasa a biztos hatar.
    # STRIPDASH1109: a szamlalas a szokoz nelkuli helyorzos kivagason fut, mert a
    # szokozos kivagas maga is letre tudta hozni a " -- " mintat.
    dh = strip_technical_closed(plain).count(" -- ")
    if dh:
        problems.append(
            f"DUPLA KOTOJEL gondolatjel-potlokent {dh} helyen (' -- ') -- Szabi jelzese: "
            "ugyanugy zavaro, mint az em dash. Ird at kotojel nelkul: kettospont, zarojel, vagy uj mondat."
        )
    # ENDASHGATE1030 (2026-10-30): a szokozzel korulvett EN DASH (" – ", U+2013) a
    # magyar gondolatjel tipikus alakja, es eddig atment (a kapu csak az em dash-t
    # es a " -- "-t nezte). A PROZAN merjuk, mint a dupla kotojelet. A szo utani,
    # vizszintes szokozzel (NBSP, tab is) kezdodo en dash szamit, ha utana szokoz es
    # szo, vagy a sor vege jon. Nem gondolatjel: a szokoz nelkuli tartomany ("10–12"),
    # a sor eleji felsorolasjel ("– elem"), es az idosav/datumtartomany ("10:00 –
    # 12:00", "oktober 30. – november 2."): tartomany, nem gondolatjel (Samu
    # 55873/55879; spaced_en_dashes). Az &ndash; entitas a fenti html.unescape
    # miatt ugyanide jut.
    ed = spaced_en_dashes(prose)
    if ed:
        problems.append(
            f"GONDOLATJEL (en dash szokozokkel, ' – ', U+2013) {ed} helyen -- a gondolatjel tilos. "
            "Ird at: kettospont, zarojel, vagy uj mondat. Idosav es datumtartomany (10:00 – 12:00, 10–12) tartomany, nem gondolatjel: az maradhat."
        )
    # 4. ellenorzes (GATEHOMOGLIF816): vegyes irasrendszeru szo. SZANDEKOSAN
    # NEM magyar-kapuzott (elteres Marveen specjetol, ervvel): az FP-vedelem
    # maga a VEGYES-szo szabaly -- egy legitim idegen idezet szavai TISZTA
    # nem-latin betusek, sosem vegyesek. A magyar-kapu itt semmit nem vedene,
    # viszont lyukat utne: egy 2-markeres, hibatlanul ekezetes magyar szoveg
    # homoglifaja atcsuszna (merve: a 'kerlek+koszonom' paros keves a
    # nyelv-detektorhoz). A konkret szot ES karaktert nevezzuk meg, mert a
    # hiba szemre lathatatlan -- enelkul a javitas talalgatas lenne.
    try:
        mixed = mixed_script_words(prose)
    except MixedScriptUnavailable as exc:
        problems.append(
            "A VEGYES-IRASRENDSZER SZABALY NEM TOLTHETO BE "
            f"(scripts/lib/mixed_script.py: {exc}). Ez NEM homoglifa-talalat: a "
            "szabaly meg sem futott, tehat a szovegrol semmit nem tudunk. "
            "Szandekosan fail-closed."
        )
        mixed = []
    if mixed:
        shown = "; ".join(f"{w!r} -- benne {name}" for w, _c, name in mixed[:5])
        more = f" (+{len(mixed) - 5} tovabbi)" if len(mixed) > 5 else ""
        problems.append(
            f"VEGYES IRASRENDSZERU SZO (homoglifa), {len(mixed)} db: {shown}{more}. "
            "Latin szoba keveredett nem-latin betu: olvasva lathatatlan, de a keresest/grepet neman eltori."
        )
    # NUMSUFFIX: not behind the Hungarian detector, because '5-tol' is a Hungarian construction on its own, and a short
    # message does not collect enough markers. It runs on the lighter _TECH_COMMON mask (strip_for_name): a code span, a
    # URL and a path are still out, but 'number + suffix' stays visible (TECHNICAL would swallow it).
    num_prose = strip_for_name(plain)
    num_hits = num_suffix_accent_hits(num_prose)
    if num_hits:
        shown = ", ".join(
            f"{tok} -> {fix} ({_hit_context(num_prose, pos, len(tok))})" for tok, fix, pos in num_hits[:8]
        )
        more = f" (+{len(num_hits) - 8} tovabbi)" if len(num_hits) > 8 else ""
        problems.append(
            f"SZAM UTANI EKEZETLEN TOLDALEK, {len(num_hits)} db: {shown}{more}. "
            "Ahol ket alak all, a maganhangzo-harmonia a szam KIMONDOTT alakjatol fugg "
            "(5-től, de 100-tól), ezert valaszd te."
        )
    # EKEZETMASZK1018: the accent check runs on the text after the ADDITIONAL identifier mask (anchor, flag, /path);
    # the homoglyph and double-hyphen rules above still see the TECHNICAL-masked prose, unchanged.
    # HYPHSUFFIX1119: a hyphen-attached suffix after a closing mark is removed first, on the raw text.
    accent_prose = strip_for_accent(strip_technical(strip_attached_suffix(plain)))
    tok_pos = accent_check_tokens(accent_prose)
    words = [w for w, _ in tok_pos]
    if is_hungarian(plain) or accentless_evidence(tok_pos, accent_prose):
        hits = sorted({w for w in words if w in ACCENTLESS})
        # Az aranyot is a prozan merjuk: a technikai tokenekben nincs ekezet, tehat
        # egy kodban gazdag, egyebkent helyes level aranyat lefele huznak.
        letters = sum(1 for ch in accent_prose if ch.isalpha())
        acc = sum(1 for ch in accent_prose if ch in ACCENTED)
        ratio = (acc / letters) if letters else 0.0
        if hits:
            first_pos = {}
            for w, p in tok_pos:
                if w in ACCENTLESS and w not in first_pos:
                    first_pos[w] = p
            shown = ", ".join(
                f"{h} -> {ACCENTLESS[h]} ({_hit_context(accent_prose, first_pos[h], len(h))})"
                for h in hits[:12]
            )
            more = f" (+{len(hits) - 12} tovabbi)" if len(hits) > 12 else ""
            problems.append(f"HIANYZO EKEZETEK, {len(hits)} szo: {shown}{more}")
        elif letters > 200 and ratio < 0.01:
            problems.append(
                f"MAGYAR SZOVEG GYAKORLATILAG EKEZET NELKUL (ekezet-arany {ratio:.3%}, {letters} betun). "
                "A szolistam nem talalt konkret talalatot, de az arany onmagaban gepi atirasra utal -- olvasd vissza."
            )
    return problems


# Outbound-shaped operations of the multiplexed manage_email tool. Everything
# else it does (search, read, labels, trash, getAttachment...) produces no text
# of ours, so the gate must not touch it -- classifying those as sends is how
# the sibling email gate once denied plain mailbox READS (MANAGEOP904).
# "new" is the `email` MCP server's word for a fresh letter on its `messages`
# multiplexer (EMAILMESSAGESMUX1108, measured 2026-11-08 on a letter that went out
# with no audit). The dispatch already reads `action` next to `operation`, so the
# only thing missing was the word itself.
MANAGE_EMAIL_OUTBOUND_OPS = {"send", "new", "reply", "replyall", "reply_all", "forward"}
# EMAILMUXFOLLOWUP1111 (Dani's #2635 review, Samu 75811), the same rules as the
# approval gate's manage_email_is_send:
# F1 every op key is read (a decoy `operation` hid `action: "new"`), and an op is
#    normalised (lower case, '-' -> '_'), so `reply-all` / `Reply_All` are audited;
# F3 the `email` server's `messages` tool is judged by an ALLOW list of the reads
#    measured on the live install; any other operation is outbound text and audited.
MANAGE_EMAIL_OP_KEYS = ("operation", "action")
EMAIL_MUX_READ_OPS = frozenset({
    "search", "read", "mark_read", "mark_unread", "flag", "unflag", "move", "archive", "trash"})


def multiplexer_ops(tool_input) -> list:
    ops = []
    for key in MANAGE_EMAIL_OP_KEYS:
        value = tool_input.get(key) if isinstance(tool_input, dict) else None
        if isinstance(value, str) and value.strip():
            ops.append(value.strip().lower().replace("-", "_"))
    return ops

# Dedicated (non-multiplexed) outbound tools: the draft tools and the Gmail
# connector's three separate send-shaped tools. Kept in step with the matcher
# this hook is registered under in settings.json.
# GMAILCONNECTOR914: the server segment is NOT always exactly "gmail" -- the
# claude.ai connector is mcp__claude_ai_Gmail__send_message, one underscore
# before Gmail, and `(^|__)gmail__` never matched it, so its sends fell through
# to sys.exit(0) with no audit (measured 2026-08-30, 2026-09-08).
# The names are now classified by the shared suffix classifier
# (email_extract.classify_mail_tool), a superset of the pattern that stood here:
# a tool prefix (mcp__gmail__v2_reply_all) or a server without "gmail__" right
# before the base (mcp__server-gmail-autoauth-mcp__reply_all) no longer moves a
# send out of the audit. EMAIL_TOOL_RE stays for importers only.
EMAIL_TOOL_RE = re.compile(
    r"(send_email|create_draft|draft_email|update_draft"
    r"|gmail__(reply|reply_all|send_message|forward)$)",
    re.I,
)
# The kinds whose payload carries OUR text and is audited here. send_draft is
# deliberately NOT one of them: it carries only a draftId, so there is no text
# of ours in the call (the draft's text was audited when it was written), and
# an empty payload would turn every send_draft into a permanent fail-closed
# deny, overruling the approval gate's level decision for it.
_AUDITED_MAIL_KINDS = ("send_email", "connector_send", "draft")


# --- Inter-agent messages: HOMOGLYPH-ONLY (INTERAGENTHOMOGLIF923) -----------
# `curl .../api/messages` is NOT an email send (send-invocation-cases.json pins
# it expected:false, and that stays), so none of the copy rules below ever ran
# on it: no accent audit, no name rule, no em dash -- correctly, because the
# fleet's internal traffic is written WITHOUT accents and the full audit would
# block most of it. One dimension is added here and nothing else: a MIXED-SCRIPT
# word (homoglyph). The fleet coordinates by card ids, agent names and file
# paths passed in messages; a Cyrillic 'a' in one of those does not look wrong,
# it silently points at something that does not exist. Measured 2026-09-16:
# four such characters in the lead agent's own messages, caught only by a
# manual scan.
#
# FAILURE DIRECTION IS THE OPPOSITE OF THE EMAIL BRANCH (Marveen, msg 28870):
#   - homoglyph FOUND           -> BLOCK (exit 2), naming the word and the char;
#   - body NOT INTERPRETABLE     -> PASS, with a loud named systemMessage and a
#     (unreadable path, $-path,     gate-log line. On this channel a false block
#     run-time substitution,        mutes an agent (the fleet's coordination
#     non-object JSON, unknown      backbone); the threat is our own agent
#     shape)                        emitting a lookalike by accident, not an
#                                   attacker, so fail-open-loud is the right side.
# All three shapes are covered, or the concept is not closed: quoted heredoc
# (`--data-binary @- <<'JSON'`), `@file`, and inline `-d '...'`.
_IA_TARGET = re.compile(r"^(https?://)?[^/\s]*/api/messages/?(\?\S*)?$", re.I)
_IA_DATA_FLAGS = ("-d", "--data", "--data-binary", "--data-raw", "--data-ascii", "--json")
_IA_SUBST = re.compile(r"\$\(|`|\$\{?\w")


def _ia_segment(cmd: str):
    """Tokens of the curl segment that POSTs to /api/messages, or None."""
    try:
        segments = _segments_tokens(cmd)
    except ValueError:
        return None
    for toks in segments:
        while toks and _ENV_ASSIGN.match(toks[0]):
            toks = toks[1:]
        if toks and _CURLISH.match(_basename(toks[0])) and any(_IA_TARGET.match(t) for t in toks[1:]):
            return toks
    return None


# The fleet's everyday form is `S=/abs/scratch; ... --data-binary @$S/m.json`:
# the variable is assigned a LITERAL earlier in the SAME command string. That
# is deterministic, so it is resolved here instead of warned about. Measured
# 2026-09-23 over 1153 real inter-agent POSTs: without this, most of the
# warnings were exactly this shape, and a warning that fires on half the
# traffic is noise. Only a plain literal value counts (no quotes-with-$,
# no substitution); anything else stays unresolved and is warned about.
_IA_ASSIGN = re.compile(r"""(?:^|[;&|\n(]\s*|\s)(?:export\s+)?([A-Za-z_]\w*)=(?:"([^"$`]*)"|'([^']*)'|([^\s;&|$`'"()]+))""")


def _ia_resolve_local_vars(cmd: str, ref: str) -> str:
    local = {}
    for m in _IA_ASSIGN.finditer(cmd):
        local[m.group(1)] = next(g for g in m.groups()[1:] if g is not None)
    def sub(m):
        name = m.group(1) or m.group(2)
        return local.get(name, m.group(0))
    return re.sub(r"\$\{(\w+)\}|\$(\w+)", sub, ref)


def _curl_payload_raw(cmd: str, toks, all_flags: bool = False):
    """(raw_body, unreadable_reason) of a curl data flag, from the three shapes
    (inline -d, @file, quoted heredoc via @-). raw_body is None when the call
    carries no data flag at all. Shared by the inter-agent homoglyph gate and
    the HTTP channel gate (GATEHTTP924), so both read the SAME body the same way.
    all_flags: curl joins repeated -d values with '&' (a form body such as
    `-d chat_id=1 -d text=...`); the HTTP gate needs every part, or the text
    field hides behind the first flag. The inter-agent gate keeps first-only."""
    raw = None
    parts = []
    for i, t in enumerate(toks):
        val = None
        for f in _IA_DATA_FLAGS:
            if t == f and i + 1 < len(toks):
                val = toks[i + 1]
            elif t.startswith(f + "="):
                val = t[len(f) + 1:]
            elif f == "-d" and t.startswith("-d") and len(t) > 2 and not t.startswith("--"):
                val = t[2:]
            if val is not None:
                is_raw_flag = f == "--data-raw"
                break
        if val is None:
            continue
        if val.startswith("@") and not is_raw_flag:
            ref = val[1:]
            if ref == "-":
                m = re.search(r"<<-?\s*'?(\w+)'?[^\n]*\n(.*?)\n\1(?=\s|$)", cmd, re.S)
                if not m:
                    return None, "a torzs stdin-rol jon (@-), heredoc nelkul"
                if not re.search(r"<<-?\s*'", cmd) and _IA_SUBST.search(m.group(2)):
                    return None, "a heredoc NEM idezett, es shell-behelyettesitest tartalmaz"
                raw = m.group(2)
            else:
                path = os.path.expandvars(os.path.expanduser(_ia_resolve_local_vars(cmd, ref)))
                if "$" in path:
                    return None, f"a torzs fel nem oldhato @utvonalrol jon (@{ref})"
                try:
                    with open(path, encoding="utf-8", errors="replace") as fh:
                        raw = fh.read()
                except OSError as exc:
                    return None, f"a torzs-fajl (@{ref}) nem olvashato ({exc.strerror or exc})"
        else:
            if _IA_SUBST.search(val):
                return None, "az inline torzs shell-behelyettesitest tartalmaz, futasidoben dol el"
            raw = val
        if not all_flags:
            break
        parts.append(raw)
    if all_flags and parts:
        return "&".join(parts), None
    return raw, None


def _ia_payload(cmd: str, toks):
    """(text, unreadable_reason) of the message body, from the three shapes."""
    raw, unreadable = _curl_payload_raw(cmd, toks)
    if unreadable:
        return None, unreadable
    if raw is None:
        # No data flag at all: a GET of the queue (the most frequent call on this
        # path) or a bare POST. Nothing is being SENT, so nothing to scan and
        # nothing to warn about -- a warning here would fire on every queue read.
        return "", None
    try:
        obj = json.loads(raw)
    except ValueError:
        return None, "a torzs nem ervenyes JSON"
    if not isinstance(obj, dict):
        return None, "a torzs JSON, de nem objektum"
    # EVERY string field: a lookalike in `to` misroutes as silently as one in
    # `content` misleads.
    strings = [str(v) for v in obj.values() if isinstance(v, str)]
    return "\n".join(strings), None


def inter_agent_homoglyph_gate(cmd: str) -> None:
    """Exit 2 on a homoglyph, exit 0 otherwise (loudly when unreadable).
    Only called for a command that is NOT an email send."""
    toks = _ia_segment(cmd)
    if toks is None:
        sys.exit(0)
    text, unreadable = _ia_payload(cmd, toks)
    if unreadable:
        msg = ("outgoing-copy-gate (inter-agent, homoglifa): a torzs NEM vizsgalhato -- "
               f"{unreadable}. Az uzenet ATMENT, homoglifa-ellenorzes NELKUL. "
               "Vizsgalhato alak: idezett heredoc (--data-binary @- <<'JSON') vagy @/abszolut/ut.json.")
        _gate_log(msg)
        print(pass_with_warning(msg))
        sys.exit(0)
    try:
        mixed = mixed_script_words(text)
    except MixedScriptUnavailable as exc:
        sys.stderr.write(
            "KIMENO-SZOVEG KAPU (inter-agent): TILTVA -- a vegyes-irasrendszer szabaly "
            f"NEM TOLTHETO BE (scripts/lib/mixed_script.py: {exc}).\n"
            "Ez nem a szovegrol szol: a szabaly meg sem futott. Szandekosan fail-closed, "
            "mert egy le nem futott ellenorzes nem 'rendben'.\n"
        )
        sys.exit(2)
    if mixed:
        shown = "; ".join(f"{w!r} -- benne {name}" for w, _c, name in mixed[:5])
        more = f" (+{len(mixed) - 5} tovabbi)" if len(mixed) > 5 else ""
        sys.stderr.write(
            "KIMENO-SZOVEG KAPU (inter-agent): TILTVA -- VEGYES IRASRENDSZERU SZO (homoglifa), "
            f"{len(mixed)} db: {shown}{more}.\n"
            "Egy kartya-azonositoban, agens-nevben vagy utvonalban ez neman felreiranyit. "
            "Javitsd a szoveget es kuldd ujra. (Itt CSAK a homoglifa fut, ekezet- es copy-szabaly nem.)\n"
        )
        sys.exit(2)
    sys.exit(0)


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)  # unparseable payload must not wedge the session

    tool = str(payload.get("tool_name") or "")
    tool_input = payload.get("tool_input") or {}
    # A tool_input that is not a dict crashed every branch on its first .get(),
    # which the Telegram arm then reported as an internal gate error and passed
    # through fail-open. Measured 2026-09-05: the log holds exactly one such
    # line, AttributeError("'int' object has no attribute 'get'"), and a payload
    # with an integer tool_input reproduces it byte for byte. Name the real
    # cause instead of the symptom, and keep each arm's designed failure
    # direction: nothing of ours is readable, so Telegram (the owner's only
    # supervision channel) still passes, email still blocks.
    if not isinstance(tool_input, dict):
        shape = type(tool_input).__name__
        gated = (re.search(r"telegram.*__reply$", tool, re.I)
                 or classify_mail_tool(tool) is not None
                 or tool == "Bash")
        if not gated:
            sys.exit(0)  # not a send: the net must never widen the gate
        _gate_log(f"outgoing-copy-gate: a tool_input nem szotar, hanem {shape} "
                  f"-- a vizsgalat nem futtathato (tool={tool!r}).")
        if re.search(r"telegram.*__reply$", tool, re.I):
            # Telegram stays fail-open by design, but not silently.
            print(pass_with_warning(
                f"outgoing-copy-gate: a Telegram-hivas tool_input mezoje nem szotar, hanem {shape} "
                "-- FAIL-OPEN atengedes, ez az uzenet a szoveg-ellenorzes NELKUL ment ki."))
            sys.exit(0)
        sys.stderr.write(
            "KIMENO-SZOVEG KAPU: TILTVA, a hivas tool_input mezoje nem szotar, hanem "
            f"{shape} -- a kimeno szoveg igy nem olvashato ki, tehat nem vizsgalhato.\n"
            "Fail-closed: egy vizsgalhatatlan kuldes pont a kaput utne ki. "
            "Hivd ujra rendes parameterekkel.\n"
        )
        sys.exit(2)

    # GATECOPY828 (#1184): the scaffold wires this hook onto reply AND
    # edit_message (an edit can replace a working code block with a broken
    # one). The dispatch must recognise BOTH, or the edit half of the matcher
    # invokes a hook that exits 0 without auditing anything.
    if re.search(r"telegram.*__(reply|edit_message)$", tool, re.I):
        channel_gate(tool_input, "Telegram", unescape_mdv2=True)  # exits; never falls through
    if re.search(r"discord.*__(reply|edit_message)$", tool, re.I):
        # GATEDISCORD905: an install whose owner DM and every working thread run
        # on Discord had no gate on that path at all -- same audit, no MarkdownV2
        # unescaping (on Discord a backslash is a literal the author typed).
        channel_gate(tool_input, "Discord", unescape_mdv2=False)  # exits; never falls through
    if re.search(r"slack.*__(reply|edit_message)$", tool, re.I):
        # GATESLACK1015: the matcher and this dispatch named the Telegram and
        # Discord send tools only, so on an install that talks through Slack no
        # send was audited, and the hook still exited 0. Slack mrkdwn is like
        # Discord: a backslash is a literal the author typed, so no MarkdownV2
        # unescaping.
        channel_gate(tool_input, "Slack", unescape_mdv2=False)  # exits; never falls through
    if re.search(r"teams.*__(reply|edit_message|create_poll|dm_member|post_to_channel|send_file|send_activity_notification|status_update|create_planner_task|create_channel)$", tool, re.I):
        # REVFOLLOW3564T65 (3): the Teams send tools had no matcher and no branch here, so no Teams text was
        # audited. create_poll carries its text in question and options (read by collect_channel_body). Teams
        # markdown is like Slack's: no MarkdownV2 unescaping.
        # TEAMSCOPYGATE2-1218: dm_member and post_to_channel send `text`, send_file its `caption` (the file name is
        # not read); the reply card, user_cards and citations are read too (teams_extra_texts).
        # TEAMSCOPYGATE3-1218: send_activity_notification (the activity feed) and status_update (the 1:1 progress
        # line) send `text`; create_planner_task and create_channel their prose fields (teams_extra_texts).
        channel_gate(tool_input, "Teams", unescape_mdv2=False)  # exits; never falls through
    if re.search(r"gromzo.*__(reply|decision_post)$", tool, re.I):
        # CODEXGROMZOCH1213: a relay-mode Codex agent's Gromzo reply. The dashboard runs this gate itself before
        # mxd sends (routes/gromzo-relay.ts), with the text as a channel reply's. Gromzo text is plain: no
        # MarkdownV2 unescaping.
        # GROMZOCOPYGATE1218: a Claude agent's gromzo-channel reply (mcp__plugin_gromzo-channel_gromzo__reply) comes here
        # through its PreToolUse matcher; its reply_to is an opaque room handle and placement a fixed word: not read.
        # GROMZODECISIONCOPYGATE1218: and its decision_post card (title, body, options), on the same matcher.
        channel_gate(tool_input, "Gromzo", unescape_mdv2=False)  # exits; never falls through
    # COPYGATEMATCHER904: the hook is REGISTERED for manage_email, create_draft,
    # update_draft and the Gmail connector's reply/send_message/forward tools,
    # but this dispatch only ever recognised a tool NAME containing
    # "send_email" -- so on an install whose email tool is the multiplexed
    # mcp__google-workspace__manage_email, every letter fell through to
    # sys.exit(0) and the copy audit NEVER ran on an outgoing email. Measured
    # 2026-09-04: an em dash in a manage_email draft body passed the gate,
    # while the same text was blocked on the Telegram path. Same class as the
    # email-send-gate's MANAGEOP904 fix: a multiplexer cannot be classified by
    # its name, only by the operation it was asked to perform.
    mail_kind = classify_mail_tool(tool)
    is_mux = str(tool or "").lower().replace("-", "_").endswith("email__messages")
    # CONNMAILGATE1224: the raw field is a letter this audit cannot read; the visible text beside it proves nothing.
    if raw_letter_call(mail_kind, tool_input,
                       is_mux and any(o not in EMAIL_MUX_READ_OPS for o in multiplexer_ops(tool_input))):
        sys.stderr.write(f"KIMENO-SZOVEG KAPU: TILTVA, mert {RAW_LETTER_REASON}.\n")
        sys.exit(2)
    if mail_kind == "manage_email":
        ops = multiplexer_ops(tool_input)
        if is_mux:
            outbound = [o for o in ops if o not in EMAIL_MUX_READ_OPS]
            if ops and not outbound:
                sys.exit(0)  # every named operation is a measured read: no outgoing text of ours
            op = outbound[0] if outbound else ""
        else:
            outbound = [o for o in ops if o in MANAGE_EMAIL_OUTBOUND_OPS]
            if not outbound:
                sys.exit(0)  # search/read/labels/trash...: no outgoing text of ours
            op = outbound[0]
        # A bare forward carries someone else's text and an EMPTY note: there is
        # nothing of ours to audit, and the fail-closed "unreadable" branch below
        # would block it for no reason.
        if op == "forward" and not str(tool_input.get("body") or "").strip():
            sys.exit(0)
        text, unreadable = collect_mcp_body(tool_input), None
    elif mail_kind in _AUDITED_MAIL_KINDS:
        # MS365MAIL1024: update-mail-message / update-shared-mailbox-message are
        # drafts that may carry only a flag (isRead) or a changed field, not a
        # letter -- with no text there is nothing of ours to audit, and the
        # fail-closed "no inspectable text" branch below would block the read
        # flag flip for no reason. SECURITY review on MS365MAIL1024, round 2: the
        # Graph read is chosen by the tool NAME (is_ms365_tool), so a non-Graph
        # tool with an object body is audited on its flat fields and a Graph
        # tool without a Graph shape still is; a Graph call is read through
        # ms365_text_checked, so a case-duplicate key (a "Subject" next to a
        # "subject") is unreadable here, not "no text"; an update tool skips the
        # audit only when it is readable AND carries no text.
        is_update = (str(tool or "").lower().replace("-", "_")
                     .endswith(("update_mail_message", "update_shared_mailbox_message")))
        if is_ms365_tool(tool):
            text, unreadable = ms365_text_checked(tool_input)
            if is_update and not unreadable and not text:
                sys.exit(0)
        else:
            if is_update and not collect_mcp_body(tool_input, tool):
                sys.exit(0)
            if is_harder_mail_tool(tool) and tool_input.get("body_format") not in (None, ""):
                # HARDERMAILGATES1019 (design 6.3a): a formatted harder-mail letter is
                # audited on the text the server renders from it, never on raw markup.
                text, unreadable = collect_harder_mail_text(tool_input)
            else:
                text, unreadable = collect_mcp_body(tool_input, tool), None
    elif tool == "Bash":
        cmd = str(tool_input.get("command") or "")
        if unverifiable_send_construction(cmd, payload.get("cwd")):
            sys.stderr.write(f"KIMENO-SZOVEG KAPU: TILTVA.\n{UNVERIFIABLE_CONSTRUCTION_MSG}\n")
            sys.exit(2)
        if not is_send_invocation(cmd, cwd=payload.get("cwd")):   # MAILURLFILE1118: a relative URL file is read there
            http_channel_gate(cmd)  # exits if it is a human-facing HTTP send; else returns
            inter_agent_homoglyph_gate(cmd)  # exits; a no-op pass for anything else
        text, unreadable = collect_bash_body(cmd)
    else:
        sys.exit(0)

    if unreadable or not text.strip():
        if tool == "Bash" and wrapper_depth_hit(cmd):
            sys.stderr.write(
                "KIMENO-SZOVEG KAPU: TILTVA, mert a parancs valodi fejet nem latom.\n"
                f"Ok: a parancs a burkolo-korlatnal ({_HEAD_DEPTH} egymasba agyazott burkolo: sudo, "
                "time, env, nohup, nice, timeout...) is meg burkolo, tehat nem tudom eldonteni, "
                "hogy levelkuldes-e. Ez szandekosan fail-closed.\n\n"
                f"Ha ez NEM levelkuldes: csokkentsd a burkolok szamat {_HEAD_DEPTH} vagy kevesebb ala.\n"
                "Ha levelkuldes: tedd vizsgalhatova -- ABSZOLUT utvonalu stdin-atiranyitas "
                "(< /teljes/ut/body.txt), vagy --body-ban atadott szoveg.\n"
            )
            sys.exit(2)
        reason = unreadable or "a hook nem talalt vizsgalhato szoveget a hivasban"
        sys.stderr.write(
            "KIMENO-SZOVEG KAPU: TILTVA, mert a levelet nem tudtam megvizsgalni.\n"
            f"Ok: {reason}.\n\n"
            "Ez szandekosan fail-closed: egy vizsgalhatatlan kuldes pont a kaput utne ki.\n"
            "Tedd vizsgalhatova, aztan kuldd ujra -- ABSZOLUT utvonalu stdin-atiranyitas "
            "(< /teljes/ut/body.txt, shell-valtozo NELKUL), vagy --body-ban atadott szoveg.\n"
        )
        sys.exit(2)

    # GATEPERSIST816(2): az EMAIL ut a hianyzo nev-szabalyra FAIL-CLOSED. A
    # level halaszthato, es pont a vevo fele a legdragabb a rossz nev -- egy
    # csendben lealit nev-ellenorzes mellett kuldeni rosszabb, mint megvarni a
    # szabaly-fajl potlasat. (A telegram-ag fail-open marad systemMessage
    # figyelmeztetessel: az a felugyeleti csatorna, ott a nemulas a dragabb.)
    if RULES_STATE == RULES_INVALID:
        # The file EXISTS but cannot be used: someone configured it and got it
        # wrong. Silent enforcement-loss here would be invisible, so this stays
        # fail-closed until the file is repaired (negative control in tests).
        sys.stderr.write(
            "KIMENO-SZOVEG KAPU: TILTVA -- a NEV-SZABALY fajl LETEZIK, de "
            f"ervenytelen ({_LOCAL_RULES}): nem parse-olhato JSON, rossz sema "
            "vagy hibas regex.\n"
            "Javitsd a fajlt (bad_name_patterns: [regex, ...] + correction), "
            "aztan kuldd ujra.\n"
        )
        sys.exit(2)

    problems = audit(text)
    if problems:
        sys.stderr.write(
            "KIMENO-SZOVEG KAPU: TILTVA, a levél nem mehet ki így.\n\n"
            + "\n".join(f"  - {p}" for p in problems)
            + "\n\nJavitsd a szoveget es kuldd ujra. Ekezetes magyar szoveg a vevo fele "
              "nem stiluskerdes: Szabi 2026-08-10-en ket kulon esetben kerte szamon.\n"
        )
        sys.exit(2)

    if RULES_STATE in (RULES_MISSING, RULES_EMPTY):
        # Fail-OPEN, but never silent: the send goes out WITHOUT the name
        # check, and the user must see that on the surface they are using --
        # a log line nobody reads is the same as nothing (CLCOPYGATEHIANY902).
        print(pass_with_warning(
            "outgoing-copy-gate: a NEV-SZABALY fajl "
            + ("HIANYZIK" if RULES_STATE == RULES_MISSING else "URES (nincs minta)")
            + f" ({_LOCAL_RULES}) -- ez a level a nev-ellenorzes NELKUL ment ki. "
            "Ha kell a vedelem, hozd letre a fajlt: "
            '{"bad_name_patterns": ["<python-regex>"], "correction": "<helyes alak>"}.'))
    sys.exit(0)


if __name__ == "__main__":
    # HOOKVERDICT1202: the main branch ran. The launcher lets an exit 0 through only with this mark. The own (protected)
    # hooks dir goes to the END of sys.path, so it shadows nothing the gate imports.
    # A missing helper leaves no mark (the launcher then denies); it never breaks the gate itself.
    import os, sys
    sys.path.append(os.path.dirname(os.path.realpath(__file__)))
    try:
        import gate_verdict
        gate_verdict.mark_entered()
    except Exception:
        pass
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 -- deliberate blanket: fail-closed net
        # An unhandled crash exits 1, and PreToolUse treats 1 as NON-blocking,
        # so the send would run UNCHECKED -- the exact opposite of the email
        # path's fail-closed contract (e.g. a non-dict tool_input used to
        # AttributeError inside collect_mcp_body). The channel paths never
        # reach here: channel_gate() catches its own errors and exits 0
        # (fail-open by design), so this net only ever catches the email/Bash
        # send paths, where blocking is the safe failure mode.
        sys.stderr.write(
            "KIMENO-SZOVEG KAPU: TILTVA, belso hiba a vizsgalat kozben "
            f"({exc!r}).\n"
            "Fail-closed: egy vizsgalhatatlan kuldes pont a kaput utne ki. "
            "Tedd vizsgalhatova a hivast, aztan kuldd ujra.\n"
        )
        sys.exit(2)
