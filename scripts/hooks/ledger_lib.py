"""Shared helpers for the deterministic conversation-continuity ledger.

The ledger (store/claudeclaw.db -> conversation_log) is a rolling TRANSCRIPT of
every channel turn -- inbound user messages AND outbound replies -- per
agent_id + chat_id. On a respawn (a fresh --channels session with no memory of
the live conversation) the SessionStart hook injects the last ~20 turns of
context PLUS the open question, so the fresh session continues where the
connection dropped -- with ZERO agent discretion.

Generic across all three channel agents (marveen / dia / erno-ba): agent_id is
derived from the running session's cwd so each session only ever sees its OWN
chat. Pure stdlib (sqlite3) -- no node startup, no jq.
"""
import json
import os
import re
import sqlite3
import calendar
import time

# Canonical schema. MUST stay identical to the db.ts initDatabase() migration
# (asserted by a contract test). Created defensively so a hook that runs before
# the dashboard migration (fresh boot / respawn) still works.
SCHEMA = """
CREATE TABLE IF NOT EXISTS conversation_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  message_id TEXT,
  text TEXT,
  ts TEXT,
  created_at INTEGER NOT NULL,
  attachment_kind TEXT,
  attachment_file_id TEXT,
  reply_to_message_id TEXT,
  UNIQUE(agent_id, chat_id, direction, message_id)
)
"""
INDEX = "CREATE INDEX IF NOT EXISTS idx_convlog_agent ON conversation_log(agent_id, created_at)"

# Columns added after the initial schema shipped. connect() retrofits them onto
# existing DBs with idempotent ALTERs (CREATE TABLE IF NOT EXISTS is a no-op on
# an already-created table, so the SCHEMA text alone never upgrades old DBs).
_MIGRATION_COLUMNS = (
    ("attachment_kind", "TEXT"),
    ("attachment_file_id", "TEXT"),
    ("reply_to_message_id", "TEXT"),
    # PROVIDERVAK908: the ledger used to record WHAT arrived but not WHERE FROM.
    # The reply guard therefore named the Telegram reply tool for a Discord
    # inbound (measured 2026-09-07, the owner's Discord
    # DM). Stores the full envelope source, e.g. "plugin:discord:discord", so the
    # reply tool name is derivable without a per-provider table. NULL for every
    # row written before this column existed -- consumers must fall back.
    ("source", "TEXT"),
    # LEDGERROLELABEL1104 (b): who sent an inbound row and in what role. The replay
    # used to hand every inbound row back as the owner's words; it now labels by
    # sender_role ('owner' | 'paired'). sender_id is the envelope's own sender
    # attribute (user_id; aad_object_id for Teams; NULL for Gromzo, which carries
    # none), sender_name its display name (cleaned). NULL in all three for every
    # row written before these columns existed -- consumers must treat that as
    # "sender unknown", never as the owner.
    ("sender_id", "TEXT"),
    ("sender_name", "TEXT"),
    ("sender_role", "TEXT"),
    # PROMPTATTACH1221: the images and documents sent WITH the prompt, from the
    # UserPromptSubmit hook input's `attachments` (Claude Code 2.1.348+), as a JSON
    # list of {"type": "image"|"document", "media_type"?, "file_path"?} (a saved
    # image has a file_path; clean_attachments() keeps only these keys). The same
    # list goes on every inbound row of that prompt. NULL when the prompt had none,
    # on an older Claude Code, and for every row written before this column existed.
    ("attachments", "TEXT"),
)

# PROMPTATTACH1221: bounds for what one prompt can put into the ledger.
ATTACHMENT_TYPES = ("image", "document")
ATTACHMENTS_MAX = 20
ATTACHMENT_FIELD_MAX = 4096

RECENT_LIMIT = 20


def db_path():
    # Hooks live in <install>/scripts/hooks/; the ledger is <install>/store/.
    # Resolve from THIS file's location so it is correct regardless of the
    # session's cwd. No environment override (ENVRELAXGATE1104): the replay
    # puts these rows into the agent's context with their sender roles, so the
    # agent's own environment must not choose the DB. A test runs the hooks from
    # a tmp install (<tmp>/scripts linked to the repo's; abspath keeps <tmp>).
    here = os.path.dirname(os.path.abspath(__file__))
    install = os.path.dirname(os.path.dirname(here))
    return os.path.join(install, "store", "claudeclaw.db")


def _install_dir():
    here = os.path.dirname(os.path.abspath(__file__))
    return os.path.dirname(os.path.dirname(here))


def _install_dirs():
    """The install dir as this file was reached AND with symlinks resolved
    (#1878 item 11). When the install is reached through a symlink, the hook
    command names one form and Claude Code may report cwd / transcript_path in
    the other; comparing against a single form missed every rule and fell back
    to the main agent. The PAYLOAD path is deliberately NOT resolved: on a fleet
    host agents/<id>/.claude-config/projects is itself a symlink into
    ~/.claude/projects, so resolving it would replace the authoritative
    config-owner rule with the cwd-segment rule (wrong for a session started
    outside its agent dir)."""
    out = []
    for d in (_install_dir(), os.path.realpath(_install_dir())):
        d = d.rstrip("/")
        if d not in out:
            out.append(d)
    return out


def main_agent_id():
    v = os.environ.get("MAIN_AGENT_ID")
    if v:
        return v.strip()
    try:
        with open(os.path.join(_install_dir(), ".env")) as f:
            for line in f:
                if line.startswith("MAIN_AGENT_ID="):
                    return line.split("=", 1)[1].strip()
    except Exception:
        pass
    return "marveen"


def owner_name():
    """The human owner's display name, used to label inbound turns in the
    replayed conversation context. Same resolution order as main_agent_id():
    OWNER_NAME env var first, then the install-dir .env (channels.sh does NOT
    export OWNER_NAME into the hook environment, so the .env file is the path
    that actually fires at runtime), finally a neutral default. Never hardcode
    a specific person -- every install configures its own OWNER_NAME, so a
    baked-in name (e.g. "Gyula") leaks the wrong name into every user's agent."""
    v = os.environ.get("OWNER_NAME")
    if v and v.strip():
        return v.strip()
    try:
        with open(os.path.join(_install_dir(), ".env")) as f:
            for line in f:
                if line.startswith("OWNER_NAME="):
                    name = line.split("=", 1)[1].strip()
                    if name:
                        return name
    except Exception:
        pass
    return "A felhasználó"


def agent_id_from_payload(payload):
    """Session-stable agent identity from a hook payload (LEDGERCWD828).

    The shell cwd is MUTABLE within a session: when the main agent stepped into
    agents/iris/... for a measurement, its OWN replies to the owner ledgered
    under iris, the reply guard then found no outbound under the real id and
    triple-sent an already-answered link. Measured blast radius on the owner
    chat: 51 outbound rows under 7 names, several of them plain directory
    names, not agents.

    The session's transcript_path is derived from the agent's own config dir
    (CLAUDE_CONFIG_DIR), which never changes within a session -- that is the
    identity anchor. Resolution order:
      1. transcript_path  (immutable per session)
      2. MARVEEN_AGENT_ID (explicit launcher override)
      3. cwd              (last resort, for callers that have nothing else)
    """
    payload = payload or {}
    agent = _agent_id_from_config_path(payload.get("transcript_path"))
    if agent:
        return agent
    env_id = os.environ.get("MARVEEN_AGENT_ID", "").strip()
    if env_id:
        return env_id
    return agent_id_from_cwd(payload.get("cwd"))


def _agent_id_from_config_path(path):
    """Map a transcript/config path to an agent id, or None when the path says
    nothing (caller falls through to the env/cwd chain).

      <install>/agents/<id>/...  -> <id>            (a sub-agent's config dir)
      anywhere else in the tree  -> MAIN_AGENT_ID   (.channels-config etc.)
      under ~/.claude            -> MAIN_AGENT_ID   (non-isolated main session)
      anything else / empty      -> None
    """
    if not path or not isinstance(path, str):
        return None
    path = os.path.abspath(path.strip())
    installs = _install_dirs()
    # 1. The CONFIG OWNER is authoritative: a transcript under
    #    <install>/agents/<id>/... is that agent's isolated config dir, no
    #    matter where the session's cwd wandered.
    for install in installs:
        agents_root = os.path.join(install, "agents")
        if path.startswith(agents_root + os.sep):
            rel = path[len(agents_root) + 1:]
            head = rel.split(os.sep)[0]
            return head or None
    # 2. Non-isolated config roots (~/.claude and friends) key the project dir
    #    by the session's STARTING cwd, flattened: /a/b -> "-a-b". Every fleet
    #    agent's tmux session runs this way (measured 2026-08-28: the live
    #    samu session's transcript sits under
    #    ~/.claude/projects/-Users-marvin-ClaudeClaw-agents-samu/), so the
    #    agent id is IN the path -- mapping the whole family to the main agent
    #    would be the original bug mirrored. Parse the segment instead.
    for install in installs:
        seg_agent = _agent_id_from_project_segment(path, install)
        if seg_agent is not None:
            return seg_agent
    for install in installs:
        if path == install or path.startswith(install + os.sep):
            return main_agent_id()
    home_claude = os.path.join(os.path.expanduser("~"), ".claude")
    if path == home_claude or path.startswith(home_claude + os.sep):
        return main_agent_id()
    return None


def _agent_id_from_project_segment(path, install):
    """Read the agent id out of a flattened projects/<segment>/ component.

      .../projects/-Users-...-ClaudeClaw-agents-<id>[-...]/x.jsonl -> <id>
      .../projects/-Users-...-ClaudeClaw[-...]/x.jsonl             -> MAIN
      no /projects/ component, or a foreign segment                -> None

    Agent ids may in principle contain hyphens, which the flattening makes
    ambiguous; when <install>/agents exists its entries disambiguate (longest
    match wins), otherwise the first hyphen-delimited hunk is taken -- correct
    for every current fleet name.
    """
    marker = os.sep + "projects" + os.sep
    i = path.find(marker)
    if i < 0:
        return None
    seg = path[i + len(marker):].split(os.sep)[0]
    flat_install = install.replace(os.sep, "-")
    agents_prefix = flat_install + "-agents-"
    if seg.startswith(agents_prefix):
        rest = seg[len(agents_prefix):]
        try:
            names = sorted(os.listdir(os.path.join(install, "agents")), key=len, reverse=True)
        except OSError:
            names = []
        for name in names:
            if rest == name or rest.startswith(name + "-"):
                return name
        head = rest.split("-")[0]
        return head or None
    if seg == flat_install or seg.startswith(flat_install + "-"):
        return main_agent_id()
    return None


def agent_id_from_cwd(cwd):
    """Which channel agent is this session? Derived from cwd. LAST-RESORT ONLY:
    the cwd changes within a session (a `cd` into agents/<x>/ re-attributes
    every later row), so payload-carrying hooks must call agent_id_from_payload
    instead -- its docstring carries the measured incident (LEDGERCWD828).
      <install>/agents/<id>[/...]  -> <id>           (a sub-agent)
      anywhere else in the tree    -> MAIN_AGENT_ID   (the main channels agent)
    """
    cwd = (cwd or "").rstrip("/")
    installs = _install_dirs()
    for install in installs:
        agents_root = os.path.join(install, "agents")
        if cwd.startswith(agents_root + os.sep):
            rel = cwd[len(agents_root) + 1:]
            return rel.split(os.sep)[0] or main_agent_id()
    if any(cwd == install or cwd.startswith(install + os.sep) for install in installs):
        # Anywhere else INSIDE the install tree is still the main agent. Without
        # this, a session whose cwd happens to be a subdirectory (a scratch dir,
        # a build folder, ...) logs its messages under an agent id invented from
        # the directory name. That splits the conversation ledger across two
        # identities and makes the reply guard block on a question it has
        # already answered, because it finds no outbound under the real id.
        return main_agent_id()
    # Outside the install tree: never invent an agent id from the directory name.
    # The launcher can name the session explicitly via MARVEEN_AGENT_ID; failing
    # that, attribute to the main agent rather than a bogus basename.
    env_id = os.environ.get("MARVEEN_AGENT_ID", "").strip()
    if env_id:
        return env_id
    return main_agent_id()


def connect():
    con = sqlite3.connect(db_path(), timeout=10)
    con.execute("PRAGMA busy_timeout=10000")
    con.execute(SCHEMA)
    con.execute(INDEX)
    existing = {row[1] for row in con.execute("PRAGMA table_info(conversation_log)")}
    for col, coltype in _MIGRATION_COLUMNS:
        if col not in existing:
            con.execute(f"ALTER TABLE conversation_log ADD COLUMN {col} {coltype}")
    return con


def clean_attachments(raw):
    """The hook input's `attachments` as the ledger stores it, or None.

    Documented shape (hooks reference, UserPromptSubmit input, v2.1.348+): a list
    whose entries have a `type` of "image" or "document", and can have a
    `media_type` and a saved image's `file_path`. Anything else is dropped rather
    than stored: a non-list, a non-dict entry, an unknown type, a non-string or
    over-long value, a NUL byte, keys beyond these three, entries past
    ATTACHMENTS_MAX. An empty result is None, so "no attachments" stays NULL."""
    if not isinstance(raw, list):
        return None
    out = []
    for entry in raw[:ATTACHMENTS_MAX]:
        if not isinstance(entry, dict) or entry.get("type") not in ATTACHMENT_TYPES:
            continue
        item = {"type": entry["type"]}
        for key in ("media_type", "file_path"):
            value = entry.get(key)
            if isinstance(value, str) and value and len(value) <= ATTACHMENT_FIELD_MAX and "\x00" not in value:
                item[key] = value
        out.append(item)
    return out or None


def log_inbound(agent_id, chat_id, message_id, text, ts,
                attachment_kind=None, attachment_file_id=None,
                reply_to_message_id=None, source=None,
                sender_id=None, sender_name=None, sender_role=None,
                attachments=None):
    """Record an inbound user message. Idempotent on (agent_id, chat_id, in, message_id).

    attachment_kind/file_id: set for voice / video_note messages that arrived
    WITHOUT a transcript, so a respawned session can still download and
    transcribe the audio instead of losing the message content forever.

    reply_to_message_id: the message_id this inbound quoted (Telegram
    ctx.message.reply_to_message), when the sender replied to a specific
    earlier message instead of writing standalone. Only the id is kept, not an
    excerpt -- the quoted text is a copy of that other row's own `text` and is
    already recoverable via a lookup on message_id (df3b48a7).

    source: the channel envelope's source attribute ("plugin:<provider>:<server>"),
    or None when the caller does not know it. Used to name the RIGHT reply tool
    in the reply guard's directive (PROVIDERVAK908).

    attachments: the prompt's `attachments` hook input (PROMPTATTACH1221), passed
    through clean_attachments() here, so no caller can store an unchecked shape."""
    cleaned = clean_attachments(attachments)
    con = connect()
    try:
        con.execute(
            "INSERT OR IGNORE INTO conversation_log"
            " (agent_id, chat_id, direction, message_id, text, ts, created_at,"
            "  attachment_kind, attachment_file_id, reply_to_message_id, source,"
            "  sender_id, sender_name, sender_role, attachments)"
            " VALUES (?, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (str(agent_id), str(chat_id), str(message_id), text, ts, int(time.time()),
             attachment_kind, attachment_file_id, reply_to_message_id, source,
             sender_id, clean_sender_name(sender_name),
             sender_role if sender_role in SENDER_ROLES else None,
             json.dumps(cleaned, ensure_ascii=False) if cleaned else None),
        )
        con.commit()
    finally:
        con.close()


def log_outbound(agent_id, chat_id, text, message_id=None):
    """Record an outbound reply.

    message_id: the Telegram message_id returned by the reply tool, or None.
    When provided, INSERT OR IGNORE deduplicates on the UNIQUE constraint so
    a double-fire of the hook does not produce a duplicate row. When None the
    constraint does not trigger (NULL != NULL in SQL), preserving the existing
    behaviour for callers that do not supply a message_id.
    Note: INSERT OR IGNORE silently swallows ALL constraint violations, not
    only UNIQUE conflicts. This is intentional: a duplicate outbound row is
    harmless, and we never want the ledger write to raise an exception.
    """
    con = connect()
    try:
        now = int(time.time())
        mid = str(message_id) if message_id is not None else None
        con.execute(
            "INSERT OR IGNORE INTO conversation_log"
            " (agent_id, chat_id, direction, message_id, text, ts, created_at)"
            " VALUES (?, ?, 'out', ?, ?, ?, ?)",
            (str(agent_id), str(chat_id), mid, text,
             time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)), now),
        )
        con.commit()
    finally:
        con.close()


def recent(agent_id, limit=RECENT_LIMIT):
    """The last `limit` turns for this agent, oldest-first.
    Rows: (direction, chat_id, text, ts, attachment_kind, attachment_file_id,
    sender_role, sender_name). The two sender fields are LAST so a caller that
    prefix-slices [:6] keeps working (HOOKARITAS821)."""
    con = connect()
    try:
        rows = con.execute(
            "SELECT direction, chat_id, text, ts, attachment_kind, attachment_file_id,"
            " sender_role, sender_name"
            " FROM conversation_log"
            " WHERE agent_id=? ORDER BY created_at DESC, id DESC LIMIT ?",
            (str(agent_id), int(limit)),
        ).fetchall()
        return list(reversed(rows))
    finally:
        con.close()


# How much earlier than its ledger write an inbound may count as having
# arrived. It covers the processing lag between a message arriving and the model
# logging it (59 s in the 2026-09-11 case), and nothing more.
MAX_PROCESSING_LAG = 15 * 60


# LEDGERSLACKTS1218: the Slack plugin's ts is Slack's own message timestamp ("1797407594.332289", epoch seconds and a
# fraction), stored as written (it is also the row's message_id, the plugin's contract). Only this exact shape counts:
# ASCII digits, an optional dot and fraction, nothing around it, inside a plausible range.
_EPOCH_TS_RX = re.compile(r"([0-9]{9,11})(?:\.[0-9]{1,9})?")
_EPOCH_TS_MIN = 946684800    # 2000-01-01T00:00:00Z
_EPOCH_TS_MAX = 4102444800   # 2100-01-01T00:00:00Z


def epoch_ts(ts):
    """Whole epoch seconds of a channel ts in the Slack form, or None for anything else (an ISO ts, garbage, a
    non-string). Never raises."""
    if not isinstance(ts, str):
        return None
    m = _EPOCH_TS_RX.fullmatch(ts)
    if not m:
        return None
    sec = int(m.group(1))
    return sec if _EPOCH_TS_MIN <= sec < _EPOCH_TS_MAX else None


def display_ts(ts):
    """A row's ts as the replay shows it: a Slack-form ts in the outbound rows' ISO form (log_outbound), anything
    else unchanged. Display only: the stored value is never rewritten."""
    sec = epoch_ts(ts)
    return ts if sec is None else time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(sec))


def _arrival_epoch(ts, logged_at):
    """Unix epoch of an inbound's channel timestamp ("2026-09-11T08:40:21.000Z",
    always UTC, or a Slack-form "1797407594.332289", epoch_ts), clamped into
    [logged_at - MAX_PROCESSING_LAG, logged_at].
    Falls back to the ledger write time when ts is missing or does not parse.

    Both bounds matter. A ts skewed into the FUTURE is cut at logged_at (a
    message cannot arrive after it was logged), which is the old behaviour. A ts
    skewed into the PAST would otherwise widen the answered-window by the whole
    skew: an outbound sent a month before the inbound was logged would count as
    answering it. The lower bound limits that widening to the processing lag."""
    logged_at = int(logged_at)
    parsed = epoch_ts(ts)
    if parsed is None:
        try:
            base = str(ts).strip().rstrip("Z").split(".")[0]
            parsed = calendar.timegm(time.strptime(base, "%Y-%m-%dT%H:%M:%S"))
        except Exception:
            return logged_at
    return max(min(parsed, logged_at), logged_at - MAX_PROCESSING_LAG)


# --- the sender's role (LEDGERROLELABEL1104 b) ------------------------------
#
# 'owner': the install's owner, decided by the capture (ledger-capture.py
# _prompt_role). 'paired': let in by the channel's DM allowlist but not proven
# the owner. NULL: a row from before the column, sender unknown -- never read as
# the owner.
SENDER_ROLES = ("owner", "paired")
_NAME_RX = re.compile(r"[^\w .,'()_-]", re.UNICODE)


def clean_sender_name(raw):
    """A display name as the replay may show it: letters, digits, space and
    . , ' ( ) _ - only, at most 64 characters; None when nothing is left. The
    name comes from the envelope's `user` attribute, i.e. from the sender."""
    if not isinstance(raw, str):
        return None
    c = re.sub(r"\s+", " ", _NAME_RX.sub("", raw)).strip()[:64]
    return c or None


def escape_untrusted(text):
    """Text that cannot close a tag or a quote: & < > " become entities."""
    return (str(text or "").replace("&", "&amp;").replace("<", "&lt;")
            .replace(">", "&gt;").replace('"', "&quot;"))


def sender_label(role, name, owner):
    """Who a replayed inbound line is from, as the fresh session reads it."""
    if role == "owner":
        return owner
    if role == "paired":
        return "%s (nem a tulaj)" % (clean_sender_name(name) or "ismeretlen")
    return "korábbi sor, a feladó ismeretlen"


def untrusted_block(text, nonce):
    """A non-owner's text as data: a per-call nonce and every tag/quote
    character escaped, so the text can neither close the block nor fake a line."""
    return '<untrusted source="ledger" nonce="%s">%s</untrusted>' % (nonce, escape_untrusted(text))


def inbound_sender(agent_id, chat_id, message_id):
    """(sender_role, sender_name) of one inbound row, or (None, None). A
    separate lookup on purpose, like source_for(): the open-question tuple is
    not widened (HOOKARITAS821)."""
    con = connect()
    try:
        row = con.execute(
            "SELECT sender_role, sender_name FROM conversation_log"
            " WHERE agent_id=? AND chat_id=? AND direction='in' AND message_id=?"
            " ORDER BY id DESC LIMIT 1",
            (str(agent_id), str(chat_id), str(message_id)),
        ).fetchone()
        return (row[0], row[1]) if row else (None, None)
    finally:
        con.close()


# FORCEDREPLY1209: a Telegram group or supergroup chat. The Telegram plugin's envelope names no chat type (its meta
# carries chat_id, user and user_id only), and chat_id is String(ctx.chat.id): in a private chat that is the sender's
# own, positive id, while a group or supergroup id is negative (supergroups with the -100 prefix, per the plugin's
# ACCESS.md). No other channel keys a chat with a negative integer (Slack C.../D..., Discord snowflakes, Gromzo gz...),
# so this matches Telegram groups only. A group message owes no reply: an agent that only records there must be able
# to stay silent, so it is never the open question (open_question_with_age skip_groups). The dashboard's twins in
# src/db.ts (openInboundQuestionMessageId, hasOpenInboundQuestion) carry this exact string, and
# telegram-reply-directive.py the same rule as a regex (^-[0-9]+$); tests pin all three.
GROUP_CHAT_SQL = "(chat_id GLOB '-[0-9]*' AND substr(chat_id, 2) NOT GLOB '*[^0-9]*')"


def source_for(agent_id, chat_id):
    """The channel envelope source ("plugin:<provider>:<server>") most recently
    recorded for this agent+chat, or None if unknown (PROVIDERVAK908).

    Deliberately a SEPARATE lookup rather than a widened open_question_with_age()
    tuple: every consumer of that tuple prefix-slices it (HOOKARITAS821), and a
    new trailing element is exactly the kind of change that keeps working in the
    tests while silently shifting a field for a caller that unpacks positionally.
    A miss returns None, and every caller must degrade to provider-agnostic
    wording -- rows written before the column existed have source NULL.
    """
    con = connect()
    try:
        row = con.execute(
            "SELECT source FROM conversation_log"
            " WHERE agent_id=? AND chat_id=? AND source IS NOT NULL"
            " ORDER BY created_at DESC, id DESC LIMIT 1",
            (str(agent_id), str(chat_id)),
        ).fetchone()
        return row[0] if row else None
    finally:
        con.close()


def open_question_with_age(agent_id, skip_groups=False):
    """Like open_question() but also returns the open inbound's created_at (unix
    epoch). Returns (chat_id, message_id, text, ts, created_at, attachment_kind,
    attachment_file_id) or None. Used by the live-drain hook, which needs the
    age for its grace window.

    skip_groups (FORCEDREPLY1209): the question is the most recent inbound that
    is NOT a Telegram group message (GROUP_CHAT_SQL). A group message owes no
    reply, and it must not hide an earlier private question either: the reply
    guard, the live drain and the replay pass True. The later-outbound check
    below is the same either way."""
    con = connect()
    try:
        row = con.execute(
            "SELECT chat_id, message_id, text, ts, created_at, id,"
            "       attachment_kind, attachment_file_id"
            " FROM conversation_log"
            " WHERE agent_id=? AND direction='in'"
            + (f" AND NOT {GROUP_CHAT_SQL}" if skip_groups else "")
            + " ORDER BY created_at DESC, id DESC LIMIT 1",
            (str(agent_id),),
        ).fetchone()
        if not row:
            return None
        chat_id, message_id, text, ts, created_at, rid, att_kind, att_file_id = row
        # An inbound row is written when the model PROCESSES the message, not when
        # it arrives, so a reply sent in between lands in the ledger BEFORE the
        # message it answered. Measured 2026-09-11: "hahó" arrived 08:40:21Z, the
        # reply went out 08:41:19Z, the inbound row was written 08:41:20Z -- and
        # the reply guard blocked on a message that had already been answered.
        # So a reply also counts when it was SENT after the inbound ARRIVED (ts).
        # Trade-off: a new question landing while an unrelated reply is being
        # written reads as answered; the model still has it in context, and a
        # missed nudge is cheaper than a duplicate message to the owner.
        arrived = _arrival_epoch(ts, created_at)
        later_out = con.execute(
            "SELECT 1 FROM conversation_log"
            " WHERE agent_id=? AND direction='out'"
            "   AND (created_at > ? OR (created_at = ? AND id > ?) OR created_at > ?)"
            " LIMIT 1",
            (str(agent_id), created_at, created_at, rid, arrived),
        ).fetchone()
        if later_out:
            return None  # the last inbound has already been answered
        return (chat_id, message_id, text, ts, created_at, att_kind, att_file_id)
    finally:
        con.close()


def open_question(agent_id, skip_groups=False):
    """The most recent inbound with NO later outbound (the unanswered question),
    or None. Returns (chat_id, message_id, text, ts, attachment_kind,
    attachment_file_id). skip_groups: as in open_question_with_age()."""
    # The default keeps the one-argument call, so a caller (or a test stub) of the old signature is unchanged.
    oq = open_question_with_age(agent_id, skip_groups=True) if skip_groups else open_question_with_age(agent_id)
    if not oq:
        return None
    # Prefix-slice on purpose (HOOKARITAS821): if open_question_with_age()
    # ever widens again, this unpack would ValueError INSIDE ledger_lib, and
    # every caller that wraps only the open_question() call in try/except
    # would read the failure as "ledger unavailable" -- fail-open, silently.
    chat_id, message_id, text, ts, _created_at, att_kind, att_file_id = oq[:7]
    return (chat_id, message_id, text, ts, att_kind, att_file_id)
