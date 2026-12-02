#!/usr/bin/env python3
"""PreToolUse gate on outgoing channel replies (Telegram, Slack, Discord): a message to the owner must not hand over a
step the agent could take itself (OWNERSTEP1202).

Why: the owner asked for this rule to hold in every session, at hook level. Messages kept asking the owner to "click",
"open", "log in", "turn on", "type in" or "paste" things the agent could do itself through an open browser tab, a vault
login, an API or a file. The owner should only get what is really theirs: a password, a two-step code, a payment, a
legal statement or a click that really needs a person. Each such request comes with a proposal for the permission that
would let the agent do it next time.

What it blocks: a reply whose text gives the owner a UI step, phrased as an imperative (Hungarian or English verb list
below), unless the text carries BOTH markers:
  CSAK NÁLAD: <why only the owner can do it>        (English: ONLY YOU: <reason>)
  ENGEDÉLY-JAVASLAT: <what permission would let the agent do it next time>, on its own line
                                                    (English: PERMISSION PROPOSAL: <proposal>)

What it does not block (false-positive guards, each covered by a test):
  - a question ("Megnyissam?", "Should I click it?"): the sentence ends in a question mark;
  - a report or a description: the verbs are matched only in their imperative (or "kell" + second person) forms, so
    "megnyitottam", "rákattintott", "I clicked" never count;
  - a quotation: text in a code block, an inline code span, a "> " quote line, or inside quotation marks is dropped
    before the check; so are URLs;
  - decisions and information requests: "döntsd el", "válaszd ki", "add meg", "hagyd jóvá", "approve", "choose" are not
    on the list. They are the owner's by nature, and the approval flows ask for them.

Failure direction: a FOUND instruction blocks (exit 2, the reason on stderr). An internal error lets the reply through
(exit 0) and writes one line to store/hook-errors.log. The owner channel is the owner's only view of the fleet, and a
crashed style gate must not silence it.

Input: the PreToolUse JSON on stdin (tool_name, tool_input). The text fields are text, caption and message. Answer
buttons are not read: a button label is the owner's answer, not a step.
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
# An install may run a copy of this gate from <install>/local-hooks/ (store/extra-hooks.json, docs/config-reference.md)
# until the shipped one arrives; from there the shared helper sits in ../scripts/hooks (review 6390, J2).
sys.path.insert(1, os.path.join(HERE, "..", "scripts", "hooks"))
try:
    import hook_errlog  # noqa: E402
except Exception:  # pragma: no cover - the helper is optional, the gate must still run
    hook_errlog = None

HOOK = "owner-action-gate"
REPLY_TOOL = re.compile(r"^mcp__plugin_[^_]+_[^_]+__(reply|edit_message)$")
MDV2_ESCAPE = re.compile(r"\\([_*\[\]()~`>#+\-=|{}.!\\])")

# --- what is dropped before the check (quotations, code, links) ---
FENCE = re.compile(r"```.*?(?:```|\Z)", re.S)
INLINE_CODE = re.compile(r"`[^`\n]*`")
QUOTE_LINE = re.compile(r"(?m)^\s*>.*$")
QUOTED = re.compile(r"\u201e[^\u201d\u201c\n]{0,400}[\u201d\u201c]"      # „...”  „...“
                    r"|\u201c[^\u201d\n]{0,400}\u201d"                    # “...”
                    r"|\"[^\"\n]{0,400}\""                                # "..."
                    r"|\u00bb[^\u00ab\n]{0,400}\u00ab|\u00ab[^\u00bb\n]{0,400}\u00bb")  # »...«  «...»
URL = re.compile(r"(?:https?://|www\.)\S+", re.I)

# --- the markers ---
# One character class on each side of the colon, not several optional runs in a row: a long run of spaces must not
# make the search backtrack (review 6390 measured 8.7 s on 60 000 spaces with the earlier form).
MARK_ONLY = re.compile(r"(?i)\b(?:csak\s+n[aá]lad|only\s+you)[ \t*_]*:[ \t*_]*([^\s*_][^\n]{2,})")
MARK_PROPOSAL = re.compile(r"(?im)^[^\w\n]*(?:enged[eé]ly-javaslat|permission\s+proposal)[ \t*_]*:[ \t*_]*([^\s*_][^\n]{2,})")

# --- Hungarian: imperative (informal and formal) of UI-step verbs ---
_HU = [
    r"kattints(?:on|atok)?", r"klikkelj(?:en|etek)?", r"koppints(?:on|atok)?",
    r"(?:nyisd|nyissa|nyissátok)\s+(?:meg|ki)", r"nyiss(?:on|atok)?\s+meg",
    r"lépj(?:en|etek)?\s+(?:be|ki|a|az|rá)", r"jelentkezz(?:en|etek)?\s+(?:be|ki)",
    r"(?:kapcsold|kapcsolja|kapcsolj|kapcsoljon)\s+(?:be|ki|át)",
    r"(?:írd|írja)\s+(?:be|ide)", r"(?:gépeld|gépelje)\s+be",
    r"(?:másold|másolja)\s+(?:be|ki|át|ide)", r"(?:illeszd|illessze)\s+be",
    r"(?:töltsd|töltse)\s+(?:le|fel)", r"telepítsd|telepítse", r"futtasd|futtassa",
    r"(?:nyomd|nyomja)\s+(?:meg|le)", r"nyomj(?:on)?\s+rá",
    r"engedélyezd|engedélyezze", r"(?:állítsd|állítsa)\s+(?:be|át)", r"frissítsd|frissítse",
    r"(?:indítsd|indítsa)\s+(?:újra|el)", r"pipáld\s+be",
    r"(?:jelöld|jelölje)\s+(?:be|ki|meg|[^\s?!.]{0,40}?r[ae])",       # "jelöld be", "jelöld Yes-re" (review 6390)
    r"(?:kösd|kösse)\s+(?:össze|be)", r"csatlakoztasd|csatlakoztassa", r"(?:add|adja)\s+hozzá",
    r"menj(?:en)?\s+(?:a|az|be|rá|fel|át)",
]
# "be kell lépned", "rá kell kattintanod", "meg kellene nyitnod": kell + second-person infinitive of the same verbs
_HU_KELL = (r"kell(?:ene)?\s+(?:majd\s+|még\s+)?(?:(?:be|ki|meg|rá|le|fel|át|el|újra|össze|hozzá)\s*)?"
            r"(?:kattinta|klikkel|koppinta|nyit|lép|jelentkez|kapcsol|ír|gépel|másol|illeszte|tölte|telepíte|futtat|"
            r"nyom|engedélyez|állíta|frissíte|indíta|jelöl|köt|csatlakoztat)\w{0,3}(?:nod|ned|nöd)")
HU_STEP = re.compile(r"(?i)\b(?:" + "|".join(_HU) + r"|" + _HU_KELL + r")\b")

# --- English: an imperative at the start of a sentence, or "you need to / please" + the verb anywhere ---
_EN_VERB = (r"(?:click|tap|press|open\s+(?:the|a|an|your|this|that|it|up)|log\s*(?:in|out)|sign\s+(?:in|out)|"
            r"enable|disable|turn\s+(?:on|off)|switch\s+(?:on|off)|toggle|type|enter|paste|copy|download|upload|"
            r"install|run\s+(?:the|this|that|it|a|an)|set\s+up|configure|go\s+to|navigate\s+to|visit|refresh|reload|restart|check\s+the\s+box|"
            r"tick|grant|authori[sz]e|connect)")
_LEAD = r"^(?:\s*(?:[-*\u2022\u00b7]|\d+[.)]))?\s*(?:(?:please|then|now|first|next|finally|just|simply)\b[,:]?\s+)*"
EN_START = re.compile(r"(?i)" + _LEAD + _EN_VERB + r"\b(?=\s+[\w\"'\u201e\u201c])")
EN_ANY = re.compile(r"(?i)\b(?:you(?:'ll| will)?\s+(?:need|have)\s+to|you\s+must|you\s+should|please)\s+" + _EN_VERB + r"\b")

SENTENCE_SPLIT = re.compile(r"(?<=[.!?;])\s+|\n+")
_TRAILING_CHARS = set(")]}\"'*_~\u201d\u00bb")


def _strip_trailing(s):
    """Drop closing marks, spaces and emoji at the end. A loop, not a "+$" regex: that one backtracks on long runs."""
    i = len(s)
    while i and (s[i - 1].isspace() or s[i - 1] in _TRAILING_CHARS
                 or 0x1F300 <= ord(s[i - 1]) <= 0x1FAFF or 0x2600 <= ord(s[i - 1]) <= 0x27BF):
        i -= 1
    return s[:i]

TEXTS = {
    "hu": ("GAZDA-LÉPÉS KAPU ({label}): TILTVA. Az üzenet olyan lépést ad a gazdának, amit lehet, hogy te is meg tudsz "
           "csinálni:\n{found}\n\nElőbb próbáld meg magad: a nyitott böngészőlap, a vault-belépés, az API vagy a fájlok.\n"
           "Ha a lépés tényleg csak a gazdánál van (jelszó, kétlépcsős kód, fizetés, jogi nyilatkozat, valódi kattintást "
           "kérő gomb), jelöld meg az üzenetben mindkét sorral:\n"
           "  CSAK NÁLAD: <miért csak ő tudja>\n"
           "  ENGEDÉLY-JAVASLAT: <milyen engedéllyel tudnád legközelebb te>   (külön sorban)\n"
           "Kérdés, tájékoztatás és idézet nem tilt: kérdőjeles mondat, idézőjel, kódblokk, \"> \" idézetsor.\n"),
    "en": ("OWNER-STEP GATE ({label}): BLOCKED. The message hands the owner a step you may be able to take yourself:\n"
           "{found}\n\nTry it yourself first: the open browser tab, the vault login, the API or the files.\n"
           "If the step really is the owner's alone (password, two-step code, payment, legal statement, a button that "
           "needs a real click), mark the message with both lines:\n"
           "  ONLY YOU: <why only the owner can do it>\n"
           "  PERMISSION PROPOSAL: <what permission would let you do it next time>   (on its own line)\n"
           "Questions, reports and quotations do not block: a sentence ending in '?', quotation marks, a code block, "
           "a \"> \" quote line.\n"),
}


def lang():
    """MARVEEN_LANG, else the install's .lang file, else hu (the rule of slack_progress.py)."""
    v = (os.environ.get("MARVEEN_LANG") or "").strip().lower()
    if v in TEXTS:
        return v
    # scripts/hooks/ -> the install root is two levels up; a local-hooks/ copy -> one level up (review 6390, J3).
    for root in (os.path.join(HERE, "..", ".."), os.path.join(HERE, "..")):
        try:
            with open(os.path.join(root, ".lang"), encoding="utf-8") as fh:
                v = fh.read().strip().lower()
            if v in TEXTS:
                return v
        except OSError:
            pass
    return "hu"


def channel_label(tool):
    t = tool.lower()
    return "Telegram" if "telegram" in t else "Discord" if "discord" in t else "Slack" if "slack" in t else "csatorna"


def body_text(tool_input, telegram):
    got = [str(tool_input[f]) for f in ("text", "caption", "message") if tool_input.get(f)]
    text = "\n".join(got)
    return MDV2_ESCAPE.sub(r"\1", text) if telegram else text


def neutralize(text):
    """Drop what is not the agent's own instruction: code, quotes, links."""
    for rx in (FENCE, INLINE_CODE, QUOTE_LINE, QUOTED, URL):
        text = rx.sub(" ", text)
    return text


# A verb form right after one of these words (at most two words back, in the same clause) is not an instruction to the
# owner: "ne kapcsold ki" forbids, "nem kell kimásolnod" says the opposite, "ki kapcsolja be" asks who, "hova
# kattints" / "mit kattints" describe, "ő írja be" / "maga írja be" name someone else.
HU_NOT_OWNER = {"ne", "se", "sose", "soha", "nem", "sem", "nincs", "ő", "ők", "maga", "ki", "aki", "akik", "ami",
                "amely", "amelyik", "mi", "mit", "mire", "hova", "hová", "hol", "hogyan", "melyik", "melyikre"}
EN_NOT_OWNER = re.compile(r"(?i)\b(?:don'?t|do\s+not|never|no\s+need\s+to)\s+(?:\w+\s+)?$")
WORD = re.compile(r"[^\W\d_]+", re.U)
# The formal imperative ("kattintson", "írja be", "lépjen be") is also the third person and the subjunctive after
# "hogy": "továbbadom, hogy a határidőt írja be" or "Anna írja be" is about someone else. A formal form therefore
# counts only when no "hogy" precedes it in the sentence and the word before it is not a capitalised name.
FORMAL = re.compile(r"(?i)^\w*(?:[aeáéoő]|on|en|ön)$")
LEAD_WORDS = {"kérem", "kérjük", "kérlek", "most", "aztán", "majd", "utána", "ezután", "végül", "először", "előbb", "ott",
              "itt", "ezt", "azt", "ide", "oda", "akkor"}


def _hu_owner_step(sentence):
    """True when a Hungarian step verb in the sentence is addressed to the owner."""
    for m in HU_STEP.finditer(sentence):
        before = re.split(r"[,;:(]", sentence[:m.start()])[-1]
        words = WORD.findall(before)
        if any(w.lower() in HU_NOT_OWNER for w in words[-2:]):
            continue
        first = WORD.findall(m.group(0))
        if first and first[0].lower() not in ("kell", "kellene") and FORMAL.match(first[0]):
            all_before = WORD.findall(sentence[:m.start()])
            if any(w.lower() == "hogy" for w in all_before):
                continue
            if all_before and all_before[-1][:1].isupper() and all_before[-1].lower() not in LEAD_WORDS:
                continue
        return True
    return False


def _en_owner_step(sentence):
    if EN_START.search(sentence):
        return True
    for m in EN_ANY.finditer(sentence):
        if not EN_NOT_OWNER.search(sentence[:m.start()]):
            return True
    return False


def instructions(text):
    """The sentences that give the owner a UI step (imperative, not a question)."""
    found = []
    for raw in SENTENCE_SPLIT.split(neutralize(text)):
        s = raw.strip()
        if not s:
            continue
        if _strip_trailing(s).endswith("?"):
            continue
        if _hu_owner_step(s) or _en_owner_step(s):
            found.append(s)
    return found


def marked(text):
    return bool(MARK_ONLY.search(text)) and bool(MARK_PROPOSAL.search(text))


def decide(tool, tool_input):
    """None = allow; else the block message."""
    if not REPLY_TOOL.match(tool or "") or not isinstance(tool_input, dict):
        return None
    text = body_text(tool_input, telegram="telegram" in tool.lower())
    if not text.strip():
        return None
    found = instructions(text)
    if not found or marked(text):
        return None
    shown = "\n".join("  - " + (s if len(s) <= 160 else s[:157] + "...") for s in found[:5])
    return TEXTS[lang()].format(label=channel_label(tool), found=shown)


def main():
    try:
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace") or "{}")
        msg = decide(payload.get("tool_name", ""), payload.get("tool_input") or {})
    except Exception as exc:  # fail open: never silence the owner channel on a gate bug
        if hook_errlog:
            hook_errlog.report(HOOK, "internal error, reply let through", exc)
        sys.exit(0)
    if msg:
        sys.stderr.buffer.write(msg.encode("utf-8"))
        sys.stderr.flush()
        sys.exit(2)
    sys.exit(0)


if __name__ == "__main__":
    main()
