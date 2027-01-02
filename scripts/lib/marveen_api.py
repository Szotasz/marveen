#!/usr/bin/env python3
"""marveen_api.py -- the dashboard-API calls an agent's CLAUDE.md prescribes, without `$(cat token)`.

WHY (#2232): every recipe in a sub-agent's CLAUDE.md was a `curl ... -H "Authorization: Bearer
$(cat <token file>)"` line. A strict-profile agent runs under `defaultMode: dontAsk`, where a
command substitution never matches the allow-list, so each of those calls was auto-denied: the
agent could not save or search memory, write the daily log, verify a system directive, close a
message or ask for an approval. This helper reads the token itself, so the allow-listed command
line carries no substitution, and every payload comes from a FILE, never from shell
interpolation of the agent's text.

The token never appears in an argv: it is read here and sent in a request header by urllib, so
`ps` (which shows other users' argv on this host) cannot see it.

Entry point: scripts/marveen-api.sh (the allow-listed command), which runs this file. The
`message` verb is handled there, by the existing scripts/agent-msg.sh.

Exit codes: 0 = HTTP 2xx; 1 = the server answered with a non-2xx status (the body is printed to
stderr); 2 = usage error or no token, nothing was sent; 3 = the dashboard could not be reached or did not answer;
4 = schedule-propose and schedule-propose-batch only: the caller's open-proposal slots are full (HTTP 429), wait for the owner's decision.
"""
import datetime
import json
import os
import posixpath
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CATEGORIES = ('hot', 'warm', 'cold', 'shared')
NAME_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,63}$')
ID_RE = re.compile(r'^[0-9]{1,18}$')
SESSION_ID_RE = re.compile(r'^[A-Za-z0-9_-]{8,128}\Z')
# TASKRUNSWINDOW1214: an epoch in SECONDS, as the /api/task-runs route takes it (12 digits at most: a millisecond
# value by mistake is refused here, before anything is sent).
EPOCH_S_RE = re.compile(r'^[0-9]{1,12}$')
TASK_RUNS_MAX_LIMIT = 5000  # src/web/routes/schedules.ts TASK_RUNS_MAX_LIMIT
# DASHUSERGATE1123: a dashboard login name (routes/auth.ts USERNAME_RE).
DASH_USER_RE = re.compile(r'^[A-Za-z0-9._-]{1,64}$')
APPROVAL_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
CATEGORY_KEY_RE = re.compile(r'^[a-z][a-z0-9_]{1,63}$')
SETTING_KEY_RE = re.compile(r'^[A-Z][A-Z0-9_]{1,63}$')
# a vault secret's id on an agent's list (src/web/vault-readers-change.ts SECRET_RX)
SECRET_ID_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')
# SKILLAPPROVEGZ1221: a quarantined skill's id (src/web/skill-quarantine.ts ID_RE)
PENDING_SKILL_ID_RE = re.compile(r'^[a-z0-9-]{1,80}--[0-9a-f]{12}$')
# GSETTINGGROMZO1220: the gate's FOLDER_ID_RX (scripts/hooks/calendar-invite-gate.py) and config-registry.ts DRIVE_FOLDER_ID_RX
DRIVE_FOLDER_ID_RE = re.compile(r'^[A-Za-z0-9_-]{10,100}$')
HASH_RE = re.compile(r'^[A-Za-z0-9:_-]{8,128}$')
MAX_AGE_RE = re.compile(r'^[1-9][0-9]{0,5}$')
# kanban-stuck --planned-days / --active-days: a positive whole number of days (the route takes any positive number)
DAYS_RE = re.compile(r'^[1-9][0-9]{0,4}$')
CONSUME_MAX_WINDOW_S = 24 * 3600   # src/db.ts CATEGORY_CONSUME_MAX_WINDOW_S
# SKILLSPLIT1101: the server's rule (skill-quarantine.ts PROPOSED_FILE_RE) for the file name part.
REF_FILE_RE = re.compile(r'^[a-z0-9][a-z0-9._-]{0,99}\.md$')
# a card id is one path segment: no '/', '.', '?' or '#', so it cannot leave /api/kanban/<id>/
CARD_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
# A scheduled task's name, as GET /api/task-runs accepts it (TASKRUNSWINDOW1214).
TASK_NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$')
# the status set belongs to the server; this only keeps the value one plain token
STATUS_RE = re.compile(r'^[a-z][a-z_]{1,31}$')
PRIORITIES = ('low', 'normal', 'high', 'urgent')
# tts (COMTEXHELPER1205): a chat id as POST /api/voice/tts takes it (digits only: a private Telegram chat), and a
# voice model name (hu_HU-imre-medium). The wait is above the route's own 90 s synthesis limit (routes/voice.ts).
CHAT_ID_RE = re.compile(r'^[0-9]{1,20}$')
VOICE_MODEL_RE = re.compile(r'^[A-Za-z0-9_.-]{1,64}$')
TTS_TIMEOUT_S = 100
PROGRAM_LOGIN_TIMEOUT_S = 200
# memory-save --supersedes: the server's MAX_SUPERSEDES (src/web/routes/memories.ts); one replacing save names a
# handful of older rows, not a sweep.
MAX_SUPERSEDES = 50
DATE_RE = re.compile(r'^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
# a card's assignee: an agent name, or the owner's name as the board holds it ("Szabolcs"); letters (any script),
# digits, space, '.', '-', '_'; a JSON value in the body, never a path or a shell word
ASSIGNEE_RE = re.compile(r'^[^\W_][\w .-]{0,63}$')
# Promise log v1 (src/web/routes/promises.ts). A promise id is eight lowercase hex characters; the agent argument
# is NAME_RE and the loose card reference is CARD_ID_RE, both the server's own rules.
PROMISE_ID_RE = re.compile(r'^[0-9a-f]{8}$')
# the statuses of the server's list filter; a promise is closed as one of the two after 'open'
PROMISE_STATUSES = ('open', 'done', 'withdrawn')
PROMISE_CLOSE_STATUSES = PROMISE_STATUSES[1:]
# <due> is decimal epoch SECONDS only: 1-12 digits, leading zeroes allowed, no sign, decimal point, exponent,
# whitespace or date text. PROMISE_MAX_DUE_AT is the server's MAX_DUE_AT (9999-12-31T23:59:59Z).
PROMISE_DUE_RE = re.compile(r'^[0-9]{1,12}$')
PROMISE_MAX_DUE_AT = 253402300799
# Text limits after the trim, in UTF-8 bytes: the server's MAX_TO_WHOM_BYTES, MAX_WHAT_BYTES, MAX_CLOSE_REASON_BYTES.
PROMISE_TO_WHOM_BYTES = 256
# <to-whom> is a command-line argument, so the helper takes a narrower set than the server: word characters (\w:
# letters, digits, _ and other number signs of any script; no combining marks), spaces and . - @, on one line. No quote, $, backtick or newline can ride in from a copied name.
PROMISE_TO_WHOM_RE = re.compile(r'[\w .@-]+')
PROMISE_WHAT_BYTES = 8192
PROMISE_CLOSE_REASON_BYTES = 2000
# JavaScript's String.prototype.trim set exactly (the server trims with it): U+0009..U+000D, U+0020, U+00A0, U+1680,
# U+2000..U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF. Python's own str.strip() knows another set (it keeps
# U+FEFF and strips U+0085), so a promise text is never measured with it.
PROMISE_TRIM_CHARS = (
    '\t\n\x0b\x0c\r \xa0\u1680'
    '\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a'
    '\u2028\u2029\u202f\u205f\u3000\ufeff'
)

USAGE = """usage: bash scripts/marveen-api.sh <verb> [args]
  message <from> <to> <content-file> [--priority high|normal]
  message-close <id> [<id> ...] [--result-file <file>] [--no-notify] [--failed]
                (several ids: one close each, no --result-file; exit 0 only if every id succeeded, else the first failure's code)
  directive-verify <msg-id> [<msg-id> ...] [--json]
                (prints id, from_agent, to_agent, status, sig_ok and the whole content; --json the whole row)
  memory-search <agent> <query> [--category hot|warm|cold|shared] [--strict | --hybrid] [--date <expr>] [--since <day>] [--until <day>] [--limit <n>] [--json]
                (--hybrid: keyword + vector (meaning) search; the first line is then the hybrid label
                 'fts=<n>; vector=<n>; relaxed=..; vector-only=..; vector-dropped=<n>', each row says match=lexical|vector|lexical+vector;
                 vector-only=true means NO keyword matched: a meaning-based guess, not evidence; relaxed=true: the keyword rows are OR near-misses too.
                 Without --limit it asks for 10 rows.
                 --strict is keyword-only and cannot be combined with --hybrid)
  memory-save <agent> <hot|warm|cold|shared> {<keywords> | --keywords-file <file>} <content-file> [--supersedes <id>[,<id>...]]
                (--keywords-file: the keywords from a file, one line or one keyword per line, in place of <keywords>)
                (--supersedes: your own older memories this one replaces; the server retracts them)
  memory-retract <memory-id> <agent>
                (takes back your own memory: it leaves the lists and the search, it is not deleted)
  memory-list <agent> <hot|warm|cold|shared> [--limit <n>] [--offset <n>] [--json]
                (search and list print one row per memory, the content whole; --json prints the raw answer)
                (a page holds at most 200 rows, the most recently read first; --offset skips that many to read the next)
                (without --limit it asks for 40 rows; a full page is said on stderr, with the --offset of the next one)
  memory-by-source <agent> <source> [--limit <n>] [--json]
                (read only: the memories whose writer had read this external source before; a host or part of one, or
                 web-search, mcp:<server>, bash:<program>, file. Search, list and this verb show it as read=<sources>,
                 read=(none) when no external read is recorded, read=(unknown) when nobody can tell; a last (more) = the
                 list is not complete. The first line counts the other rows this verb cannot answer for: incomplete= and unknown=)
  memory-get <memory-id>
                (read only: one memory by its id, the full text)
  memory-move <memory-id> <hot|warm|cold|shared> <updated-by>
  memory-update <memory-id> <updated-by> <content-file>
  daily-log <agent> <content-file>
  taskstate-save <agent> <json-file>
  approval-request <agent> <category-key> <timeout-seconds> <description-file> [--content-hash <h>] [--payload-file <json-file>]
  approval-status <approval-id>
  approval-consume <approval-id> <category-key> <consumer> [--content-hash <h>] [--max-age-seconds <n>]
                (--max-age-seconds: accept an approval decided at most n seconds ago, 1..86400;
                 without it the server's default window applies)
  skill-propose <skill-name> <skill-md-file> [--reason-file <file>] [--ref-file <name.md> ...]
                (each --ref-file goes as references/<its file name>, markdown only)
  skill-approval-request <agent> <pending-skill-id>
                (POST /api/skills/pending/<id>/request-approval, the main agent only: the owner approves the quarantined
                 skill on a Gromzo card; the server reads the skill itself. One skill, one card. <agent>: the requester,
                 a registered agent name, shown on the card as not verified)
  kanban-list [--json]
                (one card per row: id status assignee priority title; --json the whole board, description included)
  schedules-list
  schedule-propose <agent> <task> <changes-json-file> [--summary-file <file>]
                (POST /api/schedule-proposals with the caller's own token and X-Agent-Id: <agent>; the file is the {field: value} object
                 of the changes. The owner's approval applies it, or his INTERNAL_APPROVALS=log setting at once (then the answer
                 has `outcome`; a command, a preCheck and a receiver still wait for him, and a sub-agent's command, preCheck,
                 pane, receiver or new agent is a 403 there: the main agent files it). Exit 4 when the caller's
                 open-proposal slots are full (HTTP 429): wait for the owner's decision, do not retry)
  schedule-propose-batch <agent> <changes-TASK.json> [<changes-TASK.json> ...]
                (several tasks behind ONE owner decision, 1..40; each file is named changes-<task>.json and holds that task's
                 {field: value} changes. If any of the tasks changed since the filing, none is written. Exit 4 as above)
  setting-propose <agent> <setting-key> (<folder-id> | --clear | --add <name> | --remove <name> | off | fallback | on | gromzo | restore |
                   on <web-login-id> <program-json-file> | off <web-login-id> | unlock <web-login-id> |
                   <agent-name> (<secret-id> ... | --none) | (on | off) <agent-name> ...)
                (POST /api/setting-proposals, the main agent only. OWNER_DRIVE_FOLDER takes a Drive folder ID, or --clear to
                 remove the setting; AGENT_TOKENS_FOR takes --add or --remove with ONE agent's name, in effect at that agent's
                 next start; NOTIFY_GROMZO takes off, fallback or on; DRIVE_WORK_WITHOUT_ASKING takes off or on (on: uploads and
                 moves into the work folder and the listed Drive folders run without the owner's button per file);
                 SCHEDULED_DELIVERY_CHANNEL takes gromzo (the main agent's
                 scheduled results go to the owner's Gromzo DM) or restore (back to where they went before);
                 VAULT_PROGRAM_LOGIN takes on <web-login-id> <program-json-file>, off <web-login-id> or unlock <web-login-id>,
                 the file being {"path", "sha256", "args", "wrongCode", "notSentCode"};
                 VAULT_ACL takes ONE agent's name and EVERY secret it may read with its own token (one left out is taken off
                 it), or --none; AGENT_MEMORY_ISOLATION takes on or off and the names of the agents whose memoryIsolation field
                 changes, in effect at each agent's next start.
                 Nothing is written here: only the owner's Gromzo approval writes it)
  drive-folder-allow <agent> <request-json-file>
                (POST /api/drive-folder-allow, the main agent only; the file is {"list": "target", "folders": [{"id": "<folder
                 id>", "name": "<name>"}, ...]} (1..12 IDs), {"list": "source", "path": "<absolute local folder>", "name":
                 "<name>"}, or {"list": "secret", "folders": [{"path": "<absolute local folder>", "name": "<name>"}, ...]}
                 (1..12 folders outside the install no upload may come from). To take rows off: {"op": "remove", "list": "target",
                 "folders": [{"id": "<folder id>"}, ...]} or {"op": "remove", "list": "source", "path": "<as on the list>"}; the
                 secret list has no removal, and the request falls if the list file changes before the approval. Nothing is
                 written here: only the owner's Gromzo approval changes the gates' lists)
  messages-list <agent> [--status pending|done] [--limit <n>] [--before <msg-id>]
                (read only: the agent's message queue, newest first; --status done filters the last <n> on this side;
                 --before <msg-id>: the page of older messages, the route returns at most 200 per call)
  kanban-create <assignee> <low|normal|high|urgent> <title-file>
  kanban-move <card-id> <status> [--expected-status <s>] [--evidence-file <file>] [--actor <name>]
  kanban-claim <card-id> <agent> [--ttl <seconds>]
  kanban-release <card-id> <agent>
  kanban-comment <card-id> <author> <content-file> [--json] [--automated]
                (prints the answer without the echoed content; --json prints it whole)
                (--automated: a machine-written comment (a scheduled round's note); kanban-stuck does not count it as work)
  kanban-comments <card-id> [--since <comment-id>] [--limit <n>] [--json]
                (read only: the card's comments, oldest first, one per row '#id author time' then the whole text; --since keeps the ids after it, --limit the first <n> of those)
  kanban-archive <card-id> [--actor <name>]
  kanban-stuck [--planned-days <n>] [--active-days <n>] [--json]
                (read only: the cards started and then left idle, the server's JSON answer as it came; --json: the same)
                (<n> is a positive whole number of days; without the option the server's default, 7 planned / 3 active)
  vault-login <agent> <web-login-id>   (logs in, in the agent's own browser; prints the outcome only)
  program-login <agent> <web-login-id>   (the entry's own program logs in; needs the agent's own token; prints the outcome only)
  vault-logins <agent>
                (a sub-agent: the web logins it may use; the main agent: every entry with its allowed agents, to
                 delegate; never a username or a password)
  kanban-assign <card-id> <assignee> [--actor <name>]
  kanban-project <card-id> <project>
  kanban-due <card-id> <YYYY-MM-DD|none> [--actor <name>]
                (sets the card's due date, a calendar day; none clears it)
  note-add <author> <assignee> <content-file> [--due YYYY-MM-DD]
  note-list [--assignee <name>]
  note-done <note-id> <by> [--reason-file <file>]
                (the note leaves the list; the server keeps it, soft-deleted, with who and why)
  kanban-done-since <epoch> [--assignee-team <leader>]
                (read only: the cards now done whose last status change came at or after <epoch>; JSON with count and ids)
  agents-list
  agent-restart <agent> [--fresh]
                (sub-agents only: the main agent is refused; no force)
  federation-directory
  daily-log-read <agent> [--date YYYY-MM-DD]
                (without --date: today on this machine's clock; the server's own default is the UTC day)
  memory-backfill
  task-runs --since <epoch-seconds> [--until <epoch-seconds>] [--name <task>] [--limit <n>]
                (read only: every scheduled task's runs in the window, oldest first, ts in MILLISECONDS as stored;
                 JSON {since, until, name, limit, truncated, runs}; limit 1..5000, default 1000)
  promise-add <agent> <to-whom> <due> <what-file> [--card <id>]
                (the promise log: records that the agent promised the file's text to <to-whom> by <due>, decimal epoch SECONDS only; API requires due >= server now - 60)
  promise-close <id> <agent> done|withdrawn <reason-file>
                (closes one of the agent's own promises with the reason from the file; prints the row as JSON)
  promise-list <agent> [--status open|done|withdrawn]
                (the agent's promises as the server's raw JSON answer; without --status the open ones)
  password-reset-request [<dashboard-username>]
                (a forgotten dashboard password, when the owner asked: the server sends a one-time code to the owner's
                 private chat, and the answer never carries it. Without a name: the only dashboard user)
  tts <agent> <chat-id> <text-file> [--voice-model <model>]
                (a voice reply: the file's text, spoken, to the chat through the agent's own channel; exit 0 only when
                 the server confirms the send, and a failed send keeps the file)
  broadcast <from> <content-file> [--priority high|normal] [--include-stopped] [--dry-run]
                (the same text to every running agent of the dashboard's list, the sender excluded; the stopped ones are
                 listed, not sent to, unless --include-stopped. Exit 0 only if every send was accepted; the failed ones
                 are named: retry them one by one with message, never rerun broadcast)
A <content-file> is a path, or - for stdin. Write it with your file tool first: never put the text on the command line.
The keywords are text too: prefer --keywords-file over <keywords> on the command line."""


class UsageError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    # urllib forwards every request header, Authorization included, to a redirect target on any
    # host. The dashboard never redirects an API call, so a 3xx is answered as a failure instead.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def fail_usage(msg):
    raise UsageError(msg)


LOOPBACK_HOSTS = ('localhost', '127.0.0.1', '::1')
TOKEN_FILE_NAME = '.dashboard-token'


def env_file_values(*keys):
    """The install's own .env values for these keys (an agent's environment cannot change them)."""
    out = {}
    try:
        with open(os.path.join(BASE, '.env'), encoding='utf-8') as f:
            for line in f:
                k, sep, v = line.partition('=')
                if sep and k.strip() in keys and k.strip() not in out:
                    out[k.strip()] = v.strip().strip('"\'')
    except OSError:
        pass
    return out


def check_env():
    """Refuses an environment that would send the token elsewhere; None when it is fine.

    The token goes to MARVEEN_API_BASE and comes from MARVEEN_TOKEN_FILE, and both are plain
    environment. A base is accepted only on loopback, or when it is exactly this install's own
    AGENT_API_ORIGIN or DASHBOARD_PUBLIC_URL from its .env (a remote agent's route). The token file
    must be a .dashboard-token, so the helper cannot send another file's first line as a header."""
    base = os.environ.get('MARVEEN_API_BASE')
    if base:
        b = base.strip().rstrip('/')
        u = urllib.parse.urlsplit(b)
        on_loopback = u.scheme in ('http', 'https') and u.hostname in LOOPBACK_HOSTS
        configured = {v.rstrip('/') for v in env_file_values('AGENT_API_ORIGIN', 'DASHBOARD_PUBLIC_URL').values() if v}
        if not on_loopback and b not in configured:
            return (f'MARVEEN_API_BASE={b} is neither loopback nor this install\'s AGENT_API_ORIGIN or '
                    'DASHBOARD_PUBLIC_URL (.env); nothing was sent.')
        # VOICETOKENLEAK1101 PR-B (Dani 65495): an ORIGIN only. A base carrying a path, a query or a fragment
        # (http://127.0.0.1:3420/api/schedules?x=) would turn every verb's own path into a query or a fragment, so the
        # request would go to that path instead: the schedule-write guard and the agent's own scope would look at the
        # wrong path.
        if u.path not in ('', '/') or u.query or u.fragment or '?' in b or '#' in b or not u.netloc:
            return (f'MARVEEN_API_BASE={b} must be an origin only (scheme://host[:port]), with no path, query or '
                    'fragment; nothing was sent.')
    token_file = os.environ.get('MARVEEN_TOKEN_FILE')
    if token_file and os.path.basename(token_file) != TOKEN_FILE_NAME:
        return f'MARVEEN_TOKEN_FILE must name a {TOKEN_FILE_NAME} file; nothing was sent.'
    return None


def main_agent_ids():
    """The main agent's id(s): the install's .env MAIN_AGENT_ID (default 'marveen', as src/config.ts), plus the
    process environment's value if it names another one. Both are refused by agent-restart."""
    ids = {env_file_values('MAIN_AGENT_ID').get('MAIN_AGENT_ID') or 'marveen'}
    if os.environ.get('MAIN_AGENT_ID'):
        ids.add(os.environ['MAIN_AGENT_ID'].strip())
    return ids


def api_base():
    base = os.environ.get('MARVEEN_API_BASE')
    if base:
        return base.strip().rstrip('/')
    port = os.environ.get('MARVEEN_WEB_PORT') or os.environ.get('WEB_PORT') or env_file_values('WEB_PORT').get('WEB_PORT')
    # A literal loopback address, not "localhost": where localhost resolves to ::1 first and the dashboard
    # listens on IPv4 only (WEB_HOST defaults to 127.0.0.1, src/config.ts), urllib has no fallback to the next
    # address in time and every call waits for its 30 s timeout. Only an install that binds ::1 gets [::1].
    host = '[::1]' if env_file_values('WEB_HOST').get('WEB_HOST') == '::1' else '127.0.0.1'
    return f'http://{host}:{port or 3420}'


def read_token():
    path = os.environ.get('MARVEEN_TOKEN_FILE') or os.path.join(BASE, 'store', '.dashboard-token')
    try:
        with open(path, encoding='utf-8') as f:
            token = f.read().strip()
    except OSError as e:
        print(f'FAIL: no readable token file at {path} ({e.strerror}); nothing was sent.', file=sys.stderr)
        sys.exit(2)
    if not token:
        print(f'FAIL: the token file at {path} is empty; nothing was sent.', file=sys.stderr)
        sys.exit(2)
    return token


# VOICETOKENLEAK1101 PR-A1 (Dani 65157/1, Samu 65160): the generated recipes name ONE fixed payload file per kind
# (api-uzenet.txt, api-memoria.txt, ...). Two texts prepared in one round would both send the second. So a file with
# that name is emptied after a successful send, and an empty one stops the call: an old text is never sent again.
PAYLOAD_NAME_RE = re.compile(r'^api-[a-z]+\.txt$')
SENT_PAYLOADS = []


def is_recipe_payload(path):
    return path != '-' and PAYLOAD_NAME_RE.fullmatch(os.path.basename(path)) is not None


def read_text(path):
    if path == '-':
        return sys.stdin.read()
    try:
        with open(path, encoding='utf-8') as f:
            text = f.read()
    except OSError as e:
        fail_usage(f'cannot read {path}: {e.strerror}')
    if is_recipe_payload(path):
        if not text.strip():
            fail_usage(f'{path} is empty: a recipe payload file is emptied after each send, write the new text first')
        SENT_PAYLOADS.append(path)
    return text


def empty_sent_payloads():
    for p in SENT_PAYLOADS:
        try:
            with open(p, 'w', encoding='utf-8'):
                pass
        except OSError as e:
            print(f'WARN: sent, but could not empty {p} ({e.strerror}); empty it before the next use.', file=sys.stderr)


def take_flag(args, flag):
    if flag in args:
        args.remove(flag)
        return True
    return False


def take_opt(args, opt):
    if opt in args:
        i = args.index(opt)
        if i + 1 >= len(args):
            fail_usage(f'{opt} needs a value')
        value = args[i + 1]
        del args[i:i + 2]
        return value
    return None


def check(value, rx, what):
    if not rx.fullmatch(value or ''):
        fail_usage(f'invalid {what}: {value!r}')
    return value


def parse_id_list(value, what):
    """'12,34' -> [12, 34]: positive memory ids, comma-separated, no repeats, at most MAX_SUPERSEDES (the server's
    own limit, src/web/routes/memories.ts)."""
    parts = value.split(',')
    if any(not ID_RE.fullmatch(p) for p in parts):
        fail_usage(f'{what}: expected memory ids separated by commas, got {value!r}')
    ids = [int(p) for p in parts]
    if any(i < 1 for i in ids):
        fail_usage(f'{what}: a memory id is a positive number, got {value!r}')
    if len(set(ids)) != len(ids):
        fail_usage(f'{what}: an id is given twice in {value!r}')
    if len(ids) > MAX_SUPERSEDES:
        fail_usage(f'{what}: at most {MAX_SUPERSEDES} ids in one save, got {len(ids)}')
    return ids


def keywords_from_file(path):
    """memory-save --keywords-file: the keywords as one string, the file's non-empty lines joined with ', '."""
    lines = [line.strip() for line in read_text(path).splitlines() if line.strip()]
    if not lines:
        fail_usage(f'memory-save: the keywords file {path} is empty')
    return ', '.join(lines)


def check_category(value):
    if value not in CATEGORIES:
        fail_usage(f'invalid category: {value!r} (one of {", ".join(CATEGORIES)})')
    return value


def positional(args, n, verb):
    extra = [a for a in args if a.startswith('--')]
    if extra:
        fail_usage(f'{verb}: unknown option(s): {" ".join(extra)}')
    if len(args) != n:
        fail_usage(f'{verb}: expected {n} argument(s), got {len(args)}')
    return args


def check_promise_text(value, max_bytes, field):
    """A promise text as the server accepts it (routes/promises.ts textField): not empty once trimmed, no NUL, and
    at most max_bytes of UTF-8 once trimmed. The ORIGINAL string is returned for the body: the server trims."""
    try:
        trimmed = value.strip(PROMISE_TRIM_CHARS)
        size = len(trimmed.encode('utf-8'))
    except UnicodeError as e:
        fail_usage(f'invalid {field}: the text is not valid Unicode ({e.__class__.__name__})')
    if '\x00' in value:
        fail_usage(f'invalid {field}: the text contains a NUL character')
    if not trimmed:
        fail_usage(f'invalid {field}: the text is empty')
    if size > max_bytes:
        fail_usage(f'invalid {field}: the text is longer than {max_bytes} bytes once trimmed (the server refuses it)')
    return value


def read_promise_text(path, max_bytes, field):
    """read_text for a promise verb. A file (or stdin) that is not valid UTF-8 is a usage error here too, like any
    text the server would refuse: exit 2, nothing is sent. The other verbs' reader is unchanged."""
    try:
        return check_promise_text(read_text(path), max_bytes, field)
    except UnicodeError as e:
        fail_usage(f'invalid {field}: {path} is not valid UTF-8 text ({e.__class__.__name__})')


def take_promise_opt(args, opt, verb):
    """The one value of --card / --status for a promise verb. Given twice it is a usage error, and so is a missing
    value: take_opt alone would take a following '--status' as the card id, which CARD_ID_RE happens to allow."""
    if args.count(opt) > 1:
        fail_usage(f'{verb}: {opt} is given twice')
    value = take_opt(args, opt)
    if value is not None and value.startswith('--'):
        fail_usage(f'{opt} needs a value')
    return value


SCHEDULE_ROUTE = '/api/schedules'


def schedule_write_refused(method, path):
    """VOICETOKENLEAK1101 PR-B (Dani 65425): the helper never writes a schedule. The self-pace gate reads the COMMAND
    text, and a helper call names no route, so the gate cannot see what a verb sends: this is the one place where the
    path is put together, so the guard sits here, for every verb, before anything is sent. Any method but GET under
    the schedule route (after normalising the path) is refused."""
    # The path the request will really go to (Dani 65495): the final URL's, not the verb's alone. Unquoted, leading
    # slashes collapsed (POSIX normpath keeps a leading //), then normalised.
    sent = urllib.parse.urlsplit(api_base() + path).path
    route = posixpath.normpath('/' + urllib.parse.unquote(sent).lstrip('/'))
    if (route == SCHEDULE_ROUTE or route.startswith(SCHEDULE_ROUTE + '/')) and method.upper() != 'GET':
        return f'{method} {route}: the helper only reads schedules (writes are the main agent\'s); nothing was sent.'
    return None


def session_header():
    """The Claude Code session this call runs in (MEMSOURCE1223): the server labels the memory with the external content
    that session had read. Taken from the environment, so the model neither types nor sees it; absent = unknown."""
    session = os.environ.get('CLAUDE_CODE_SESSION_ID', '')
    return {'X-Session-Id': session} if SESSION_ID_RE.match(session) else {}


def build_request(verb, args):
    """(method, path, body or None, extra headers, flags) for one verb. Pure: no IO except reading files."""
    args = list(args)
    headers = {}
    if verb == 'message-close':
        result_file = take_opt(args, '--result-file')
        no_notify = take_flag(args, '--no-notify')
        failed = take_flag(args, '--failed')
        if result_file is not None and len([a for a in args if not a.startswith('--')]) > 1:
            fail_usage('--result-file takes one id: one file, one send; close the others with their own call')
        (msg_id,) = positional(args, 1, verb)
        check(msg_id, ID_RE, 'message id')
        body = {'status': 'failed' if failed else 'done'}
        if no_notify:
            body['notify'] = False
        if result_file is not None:
            body['result'] = read_text(result_file)
        return 'PUT', f'/api/messages/{msg_id}', body, headers, {}
    if verb == 'directive-verify':
        as_json = take_flag(args, '--json')
        (msg_id,) = positional(args, 1, verb)
        check(msg_id, ID_RE, 'message id')
        # HMACINBOUND1125: a directive row counts only when the server signed it (sig_ok), see main().
        # By default only what the acceptance check reads is printed; the content whole.
        keep = None if as_json else ('id', 'from_agent', 'to_agent', 'status', 'sig_ok', 'content')
        return 'GET', f'/api/messages/{msg_id}', None, headers, {'require_sig_ok': True, 'keep': keep}
    if verb == 'memory-search':
        as_json = take_flag(args, '--json')
        category = take_opt(args, '--category')
        strict = take_flag(args, '--strict')
        hybrid = take_flag(args, '--hybrid')
        date = take_opt(args, '--date')
        since = take_opt(args, '--since')
        until = take_opt(args, '--until')
        limit = take_opt(args, '--limit')
        if strict and hybrid:
            # The server's hybrid branch has no strict mode: it always relaxes its keyword half and adds vector rows.
            # Sending both would answer a looser question than --strict asked, under a label without strict=.
            fail_usage('memory-search: --strict and --hybrid cannot be combined: --strict is keyword-only (an empty answer '
                       'means no match), --hybrid adds meaning-based rows; choose one. Nothing was sent.')
        agent, query = positional(args, 2, verb)
        check(agent, NAME_RE, 'agent name')
        q = {'agent': agent, 'q': query}
        if hybrid:
            # GET /api/memories?mode=hybrid: the same route, agent, category and date window go into both branches
            # (src/web/routes/memories.ts); its X-Memory-Search label has its own fields (fts=, vector=, vector-only=).
            q['mode'] = 'hybrid'
        if category is not None:
            q['category'] = check_category(category)
        if strict:
            q['strict'] = '1'
        if date is not None:
            q['date'] = date
        if since is not None:
            q['since'] = since
        if until is not None:
            q['until'] = until
        if limit is not None:
            q['limit'] = check(limit, ID_RE, 'limit')
        elif hybrid:
            # Measured 2026-12-10 (bge-m3, 2685 rows, 20 paraphrased queries, vector margin 0.10): with the server default of 50 the keyword
            # half fetches 100 relaxed OR-matches and their ranks crowd out the vector hits in the fusion; recall@5 was
            # 14/20 at limit 50 and 17/20 at limit 10. An explicit --limit still wins.
            q['limit'] = str(HYBRID_DEFAULT_LIMIT)
        # The server logs a matched search as a use of the top rows (memory_uses, #573), attributed to
        # X-Agent-Id. <agent> is the filter's name, not a proven caller: self-reported, as on memory-save.
        headers['X-Agent-Id'] = agent
        return 'GET', '/api/memories?' + urllib.parse.urlencode(q), None, headers, {'search_header': True, 'rows': not as_json, 'match_kind': hybrid}
    if verb == 'memory-save':
        supersedes = take_opt(args, '--supersedes')
        # MEMKWFILE1202: the keywords are the agent's own text, as the content is, but only the content came from a
        # file. A check that reads a call's file arguments before it runs (a hook, a homoglyph or secret scan) saw the
        # content and never the keywords, and a keyword that is off by one look-alike letter is invisible to the
        # search that should find it. --keywords-file brings the keywords from a file too; <keywords> is then left out.
        keywords_file = take_opt(args, '--keywords-file')
        if keywords_file is None:
            agent, category, keywords, content_file = positional(args, 4, verb)
        else:
            if len([a for a in args if not a.startswith('--')]) == 4:
                fail_usage('memory-save: --keywords-file takes the place of <keywords>, give one of the two')
            agent, category, content_file = positional(args, 3, verb)
            if keywords_file == '-' and content_file == '-':
                fail_usage('memory-save: the keywords and the content cannot both come from stdin')
        check(agent, NAME_RE, 'agent name')
        replaced = parse_id_list(supersedes, '--supersedes') if supersedes is not None else None
        if keywords_file is not None:
            keywords = keywords_from_file(keywords_file)
        body = {'agent_id': agent, 'content': read_text(content_file), 'category': check_category(category), 'keywords': keywords}
        if not body['content'].strip():
            fail_usage('memory-save: the content is empty')
        if replaced is not None:
            # The server retracts these rows in the same transaction as the insert, and only the author's own.
            body['supersedes'] = replaced
        headers['X-Agent-Id'] = agent
        headers.update(session_header())
        return 'POST', '/api/memories', body, headers, {}
    if verb == 'memory-retract':
        mem_id, agent = positional(args, 2, verb)
        check(mem_id, ID_RE, 'memory id')
        check(agent, NAME_RE, 'agent name')
        if int(mem_id) < 1:
            fail_usage(f'invalid memory id: {mem_id!r}')
        # A retraction, not a delete: the row stays readable (GET /api/memories/<id>), it only leaves the lists
        # and the search. Only the author can retract (the server answers 403 otherwise).
        headers['X-Agent-Id'] = agent
        return 'POST', f'/api/memories/{mem_id}/retract', {'agent_id': agent}, headers, {}
    if verb == 'memory-list':
        as_json = take_flag(args, '--json')
        limit = take_opt(args, '--limit')
        offset = take_opt(args, '--offset')
        agent, category = positional(args, 2, verb)
        check(agent, NAME_RE, 'agent name')
        q = {'agent': agent, 'category': check_category(category), 'limit': check(limit or '40', ID_RE, 'limit')}
        # DREAMLISTCAP1217: the route caps a page at 200 rows; --offset lets a caller read the rest, page by page
        if offset is not None:
            q['offset'] = check(offset, ID_RE, 'offset')
        full_page = (int(q['limit']), int(q.get('offset', 0)))
        return 'GET', '/api/memories?' + urllib.parse.urlencode(q), None, headers, {'rows': not as_json, 'full_page': full_page}
    if verb == 'memory-by-source':
        # MEMSOURCE1223: one bad source, every memory saved after it was read.
        as_json = take_flag(args, '--json')
        limit = take_opt(args, '--limit')
        agent, source = positional(args, 2, verb)
        q = {'agent': check(agent, NAME_RE, 'agent name'), 'source': source}
        if limit is not None:
            q['limit'] = check(limit, ID_RE, 'limit')
        return 'GET', '/api/memories/by-source?' + urllib.parse.urlencode(q), None, headers, {'search_header': True, 'rows': not as_json}
    if verb == 'memory-get':
        # APIVERBS1123: follow a memory pointer by id (GET /api/memories/:id), read only.
        (mem_id,) = positional(args, 1, verb)
        check(mem_id, ID_RE, 'memory id')
        return 'GET', f'/api/memories/{mem_id}', None, headers, {}
    if verb == 'memory-move':
        mem_id, category, updated_by = positional(args, 3, verb)
        check(mem_id, ID_RE, 'memory id')
        check(updated_by, NAME_RE, 'updated-by name')
        headers['X-Agent-Id'] = updated_by
        # category-only PATCH: no agent_id, which would hand the row to another agent
        return 'PATCH', f'/api/memories/{mem_id}', {'category': check_category(category), 'updated_by': updated_by}, headers, {}
    if verb == 'memory-update':
        mem_id, updated_by, content_file = positional(args, 3, verb)
        check(mem_id, ID_RE, 'memory id')
        check(updated_by, NAME_RE, 'updated-by name')
        content = read_text(content_file)
        if not content.strip():
            fail_usage('memory-update: the content is empty')
        headers['X-Agent-Id'] = updated_by
        headers.update(session_header())
        return 'PUT', f'/api/memories/{mem_id}', {'content': content, 'updated_by': updated_by}, headers, {}
    if verb == 'daily-log':
        agent, content_file = positional(args, 2, verb)
        check(agent, NAME_RE, 'agent name')
        content = read_text(content_file)
        if not content.strip():
            fail_usage('daily-log: the content is empty')
        return 'POST', '/api/daily-log', {'agent_id': agent, 'content': content}, headers, {}
    if verb == 'taskstate-save':
        # #2338: the PreCompact hook's task-state save, the last raw-curl recipe. The record is a
        # JSON object (summary, doneSteps, alreadyDelegated, nextAction, pendingDecision); it is
        # parsed here so a broken file fails loudly before anything is sent.
        agent, json_file = positional(args, 2, verb)
        check(agent, NAME_RE, 'agent name')
        try:
            record = json.loads(read_text(json_file))
        except ValueError as e:
            fail_usage(f'taskstate-save: {json_file} is not valid JSON ({e})')
        if not isinstance(record, dict) or not record:
            fail_usage('taskstate-save: the file must hold a non-empty JSON object')
        headers['X-Agent-Id'] = agent
        return 'POST', f'/api/agent-taskstate/{agent}', record, headers, {}
    if verb == 'approval-request':
        content_hash = take_opt(args, '--content-hash')
        payload_file = take_opt(args, '--payload-file')
        agent, category, timeout, description_file = positional(args, 4, verb)
        check(agent, NAME_RE, 'agent name')
        check(category, CATEGORY_KEY_RE, 'category key')
        check(timeout, ID_RE, 'timeout seconds')
        body = {'agent_id': agent, 'category': category, 'action_description': read_text(description_file), 'timeout_seconds': int(timeout)}
        if content_hash is not None:
            body['content_hash'] = check(content_hash, HASH_RE, 'content hash')
        # APPROVALSLACK1030 (2): the letter itself ({"envelope": {...}}), so the server can recompute the anchor and
        # show the owner what the approval is for; without it the decision stays on the dashboard.
        if payload_file is not None:
            try:
                payload = json.loads(read_text(payload_file))
            except ValueError as e:
                fail_usage(f'approval-request: {payload_file} is not valid JSON ({e})')
            if not isinstance(payload, dict) or not payload:
                fail_usage('approval-request: the payload file must hold a non-empty JSON object')
            body['action_payload'] = json.dumps(payload, ensure_ascii=False)
        # GSHAREDFOLDERGATE1219: a gate-shaped request the dashboard refuses (422/503) is printed in full, recipe included
        return 'POST', '/api/approvals', body, headers, {'gate_refusal': True, 'gromzo_note': True}
    if verb == 'approval-status':
        (approval_id,) = positional(args, 1, verb)
        check(approval_id, APPROVAL_ID_RE, 'approval id')
        return 'GET', f'/api/approvals/{approval_id}', None, headers, {}
    if verb == 'approval-consume':
        content_hash = take_opt(args, '--content-hash')
        max_age = take_opt(args, '--max-age-seconds')
        approval_id, category, consumer = positional(args, 3, verb)
        check(approval_id, APPROVAL_ID_RE, 'approval id')
        check(category, CATEGORY_KEY_RE, 'category key')
        check(consumer, NAME_RE, 'consumer name')
        body = {'category': category, 'consumer': consumer}
        if content_hash is not None:
            body['content_hash'] = check(content_hash, HASH_RE, 'content hash')
        if max_age is not None:
            # the server's consume window (CATEGORY_CONSUME_MAX_WINDOW_S): a whole number of seconds, 1..86400
            check(max_age, MAX_AGE_RE, 'max age seconds')
            if int(max_age) > CONSUME_MAX_WINDOW_S:
                fail_usage(f'invalid max age seconds: {max_age!r} (at most {CONSUME_MAX_WINDOW_S})')
            body['max_age_seconds'] = int(max_age)
        return 'POST', f'/api/approvals/{approval_id}/consume', body, headers, {}
    if verb == 'schedule-propose':
        # SCHEDPROPOSAL1126: the route takes a sub-agent's own token (it files an owner approval, writes nothing). The
        # caller's token and name go as for every verb, so the proposal counts against the CALLER's open slots.
        summary_file = take_opt(args, '--summary-file')
        agent, task, changes_file = positional(args, 3, verb)
        check(agent, NAME_RE, 'agent name')
        check(task, NAME_RE, 'task name')
        try:
            changes = json.loads(read_text(changes_file))
        except ValueError as e:
            fail_usage(f'schedule-propose: {changes_file} is not valid JSON ({e})')
        if not isinstance(changes, dict) or not changes:
            fail_usage('schedule-propose: the file must hold a non-empty JSON object of the changes')
        headers['X-Agent-Id'] = agent
        body = {'task': task, 'changes': changes}
        if summary_file is not None:
            body['summary'] = read_text(summary_file).strip()
        return 'POST', '/api/schedule-proposals', body, headers, {'exit4_on': 429}
    if verb == 'schedule-propose-batch':
        # SCHEDBATCH1222: several tasks under one owner decision; each file is named changes-<task>.json
        if len(args) < 2:
            fail_usage('schedule-propose-batch needs <agent> <changes-TASK.json> [<changes-TASK.json> ...]')
        agent, batch = args[0], []
        check(agent, NAME_RE, 'agent name')
        for path in args[1:]:
            m = re.match(r'^changes-(.+)\.json$', os.path.basename(path))
            if not m:
                fail_usage(f'schedule-propose-batch: {path} is not named changes-<task>.json')
            check(m.group(1), NAME_RE, 'task name')
            try:
                changes = json.loads(read_text(path))
            except ValueError as e:
                fail_usage(f'schedule-propose-batch: {path} is not valid JSON ({e})')
            if not isinstance(changes, dict) or not changes:
                fail_usage(f'schedule-propose-batch: {path} must hold a non-empty JSON object of the changes')
            batch.append({'task': m.group(1), 'changes': changes})
        headers['X-Agent-Id'] = agent
        return 'POST', '/api/schedule-proposals', {'batch': batch}, headers, {'exit4_on': 429}
    if verb == 'setting-propose':
        # GSETTINGGROMZO1220: the server checks the key and the value's shape; the owner approves in the Gromzo app
        add, remove = take_opt(args, '--add'), take_opt(args, '--remove')
        if add is not None or remove is not None:
            # AGENTTOKENS1104: one agent put on the list or taken off it, never a whole list
            if add is not None and remove is not None:
                fail_usage('setting-propose: one of --add and --remove')
            agent, key = positional(args, 2, verb)
            name = add if add is not None else remove
            check(agent, NAME_RE, 'agent name')
            check(key, SETTING_KEY_RE, 'setting key')
            check(name, NAME_RE, 'agent name (--add / --remove)')
            headers['X-Agent-Id'] = agent
            return 'POST', '/api/setting-proposals', {'key': key, 'op': 'add' if add is not None else 'remove', 'agent': name, 'requested_by': agent}, headers, {}
        if len(args) > 1 and args[1] == 'VAULT_PROGRAM_LOGIN':
            # one web login: the server reads the site, the agents and the last result itself
            on = len(args) > 2 and args[2] == 'on'
            agent, key, op, entry, *program_file = positional(args, 5 if on else 4, verb)
            check(agent, NAME_RE, 'agent name')
            if op not in ('on', 'off', 'unlock'):
                fail_usage('setting-propose: this key takes on, off or unlock')
            check(entry, NAME_RE, 'web login id')
            body = {'key': key, 'op': op, 'entry': entry, 'requested_by': agent}
            if on:
                try:
                    body['program'] = json.loads(read_text(program_file[0]))
                except ValueError as e:
                    fail_usage(f'setting-propose: {program_file[0]} is not valid JSON ({e})')
            headers['X-Agent-Id'] = agent
            return 'POST', '/api/setting-proposals', body, headers, {}
        if len(args) > 1 and args[1] == 'VAULT_ACL':
            # one agent's whole new list, names only: the server reads what it has now
            none = take_flag(args, '--none')
            if len(args) < 3 or none != (len(args) == 3):
                fail_usage('setting-propose: this key takes an agent name, then its secret ids or --none')
            agent, key, reader, *secrets = args
            check(agent, NAME_RE, 'agent name')
            check(reader, NAME_RE, 'agent name')
            for secret in secrets:
                check(secret, SECRET_ID_RE, 'secret id')
            headers['X-Agent-Id'] = agent
            return 'POST', '/api/setting-proposals', {'key': key, 'agent': reader, 'secrets': secrets, 'requested_by': agent}, headers, {}
        if len(args) > 1 and args[1] == 'AGENT_MEMORY_ISOLATION':
            # MEMSHARED1104: named agents, all to the same value; the server reads what each has now
            if len(args) < 4 or args[2] not in ('on', 'off'):
                fail_usage('setting-propose: this key takes on or off, then one or more agent names')
            agent, key, op, *names = args
            for name in (agent, *names):
                check(name, NAME_RE, 'agent name')
            headers['X-Agent-Id'] = agent
            return 'POST', '/api/setting-proposals', {'key': key, 'op': op, 'agents': names, 'requested_by': agent}, headers, {}
        if len(args) == 3 and args[1] == 'SCHEDULED_DELIVERY_CHANNEL':
            # SCHEDGROMZO1224: the requester names the step, the server the value
            agent, key, op = positional(args, 3, verb)
            check(agent, NAME_RE, 'agent name')
            if op not in ('gromzo', 'restore'):
                fail_usage('setting-propose: this key takes gromzo or restore')
            headers['X-Agent-Id'] = agent
            return 'POST', '/api/setting-proposals', {'key': key, 'op': op, 'requested_by': agent}, headers, {}
        if take_flag(args, '--clear'):
            agent, key = positional(args, 2, verb)
            value = ''
        else:
            agent, key, value = positional(args, 3, verb)
            if key == 'NOTIFY_GROMZO':
                if value not in ('off', 'fallback', 'on'):
                    fail_usage('setting-propose: NOTIFY_GROMZO takes off, fallback or on')
            elif key == 'DRIVE_WORK_WITHOUT_ASKING':
                if value not in ('off', 'on'):
                    fail_usage('setting-propose: DRIVE_WORK_WITHOUT_ASKING takes off or on')
            else:
                check(value, DRIVE_FOLDER_ID_RE, 'Drive folder ID (or --clear)')
        check(agent, NAME_RE, 'agent name')
        check(key, SETTING_KEY_RE, 'setting key')
        headers['X-Agent-Id'] = agent
        return 'POST', '/api/setting-proposals', {'key': key, 'value': value, 'requested_by': agent}, headers, {}
    if verb == 'drive-folder-allow':
        # DRIVELISTGZ1221: the server checks every ID and the folder; the owner approves in the Gromzo app
        agent, request_file = positional(args, 2, verb)
        check(agent, NAME_RE, 'agent name')
        try:
            request = json.loads(read_text(request_file))
        except ValueError as e:
            fail_usage(f'drive-folder-allow: {request_file} is not valid JSON ({e})')
        if not isinstance(request, dict) or request.get('list') not in ('target', 'source', 'secret') or 'requested_by' in request:
            fail_usage('drive-folder-allow: the file must hold {"list": "target" or "secret", "folders": [...]} or {"list": "source", "path": ..., "name": ...}')
        headers['X-Agent-Id'] = agent
        return 'POST', '/api/drive-folder-allow', dict(request, requested_by=agent), headers, {}
    if verb == 'skill-approval-request':
        # SKILLAPPROVEGZ1221: the body names only the requester (setting-propose's pattern); the server reads the
        # quarantined skill and its hash itself
        agent, pending_id = positional(args, 2, verb)
        check(agent, NAME_RE, 'agent name')
        check(pending_id, PENDING_SKILL_ID_RE, 'pending skill id')
        headers['X-Agent-Id'] = agent
        return 'POST', f'/api/skills/pending/{pending_id}/request-approval', {'requested_by': agent}, headers, {}
    if verb == 'skill-propose':
        reason_file = take_opt(args, '--reason-file')
        # SKILLSPLIT1101: a long skill split into SKILL.md + references/*.md; each file under its own name.
        ref_files = []
        while True:
            ref = take_opt(args, '--ref-file')
            if ref is None:
                break
            ref_files.append(ref)
        name, skill_md_file = positional(args, 2, verb)
        check(name, NAME_RE, 'skill name')
        body = {'name': name, 'skill_md': read_text(skill_md_file)}
        if not body['skill_md'].strip():
            fail_usage('skill-propose: the SKILL.md is empty')
        if reason_file is not None:
            body['reason'] = read_text(reason_file)
        if ref_files:
            files = {}
            for ref in ref_files:
                base = os.path.basename(ref)
                check(base, REF_FILE_RE, 'reference file name (lowercase letters, digits, . _ -, ending in .md)')
                key = f'references/{base}'
                if key in files:
                    fail_usage(f'skill-propose: {base} is given twice')
                files[key] = read_text(ref)
            body['files'] = files
        return 'POST', '/api/skills/propose', body, headers, {}
    if verb == 'kanban-list':
        as_json = take_flag(args, '--json')
        positional(args, 0, verb)
        return 'GET', '/api/kanban', None, headers, {'card_rows': not as_json}
    if verb == 'schedules-list':
        # VOICETOKENLEAK1101 PR-B: the schedule list, read only (the self-pace gate keeps every schedule WRITE to the main
        # agent; schedule_write_refused stops any non-GET under the schedule route before it is sent).
        positional(args, 0, verb)
        return 'GET', '/api/schedules', None, headers, {}
    if verb == 'messages-list':
        # APIVERBS1123: an agent's own queue, read only. The route filters pending itself; done is filtered here, over
        # the last <limit> messages the route returns (it has no done filter).
        status = take_opt(args, '--status')
        limit = take_opt(args, '--limit')
        before = take_opt(args, '--before')
        (agent,) = positional(args, 1, verb)
        check(agent, NAME_RE, 'agent name')
        if status is not None and status not in ('pending', 'done'):
            fail_usage(f'{verb}: --status is pending or done, not {status!r}')
        q = {'agent': agent, 'limit': check(limit or '50', ID_RE, 'limit')}
        if status == 'pending':
            q['status'] = 'pending'
        if before is not None:
            # TASKRUNSWINDOW1214: the page before message <id> (the route's cursor). The route reads it only for an
            # agent's conversation; the pending queue has no pages, so the pair is refused here rather than ignored.
            check(before, ID_RE, 'message id')
            if status == 'pending':
                fail_usage(f'{verb}: --before pages the conversation; the pending queue is not paged')
            q['before'] = before
        flags = {'status_filter': 'done'} if status == 'done' else {}
        return 'GET', '/api/messages?' + urllib.parse.urlencode(q), None, headers, flags
    if verb == 'task-runs':
        # TASKRUNSWINDOW1214: every task's runs in a time window, read only, oldest first; the answer says
        # `truncated` when the window held more than --limit rows.
        since = take_opt(args, '--since')
        until = take_opt(args, '--until')
        name = take_opt(args, '--name')
        limit = take_opt(args, '--limit')
        positional(args, 0, verb)
        if since is None:
            fail_usage(f'{verb}: --since <epoch seconds> is required')
        check(since, EPOCH_S_RE, 'epoch (seconds, at most 12 digits)')
        q = {'since': since}
        if until is not None:
            check(until, EPOCH_S_RE, 'epoch (seconds, at most 12 digits)')
            if int(until) <= int(since):
                fail_usage(f'{verb}: --until must be after --since')
            q['until'] = until
        if name is not None:
            check(name, TASK_NAME_RE, 'task name')
            q['name'] = name
        if limit is not None:
            check(limit, ID_RE, 'limit')
            if not 1 <= int(limit) <= TASK_RUNS_MAX_LIMIT:
                fail_usage(f'{verb}: --limit must be 1..{TASK_RUNS_MAX_LIMIT}')
            q['limit'] = limit
        return 'GET', '/api/task-runs?' + urllib.parse.urlencode(q), None, headers, {}
    if verb == 'agents-list':
        positional(args, 0, verb)
        return 'GET', '/api/agents', None, headers, {}
    if verb == 'agent-restart':
        # The main agent's restart of a sub-agent (e.g. after an update). There is deliberately no --force: the
        # route's pane gate for a busy main agent stays in place, and a forced restart remains a dashboard action.
        fresh = take_flag(args, '--fresh')
        (agent,) = positional(args, 1, verb)
        check(agent, NAME_RE, 'agent name')
        # The verb is for restarting a SUB-agent. The main agent's restart restarts the owner's chat channel session,
        # so a sub-agent must not get a ready-made one-word way to do it (review of #2720). The raw API route is unchanged.
        if agent in main_agent_ids():
            fail_usage(f'agent-restart: {agent!r} is the main agent; this verb only restarts sub-agents '
                       '(restart the main agent from the dashboard)')
        # A JSON body always goes, {} when there is no option: the route refuses a body that did not arrive in full.
        return 'POST', f'/api/agents/{agent}/restart', {'fresh': True} if fresh else {}, headers, {}
    if verb == 'password-reset-request':
        # DASHUSERGATE1123: the answer says only whether the code went out; the code itself goes to the owner alone.
        if len(args) > 1:
            fail_usage(f'{verb}: expected at most 1 argument, got {len(args)}')
        rest = positional(args, len(args), verb)
        body = {}
        if rest:
            check(rest[0], DASH_USER_RE, 'dashboard username')
            body['username'] = rest[0]
        return 'POST', '/api/auth/password-reset/request', body, headers, {}
    if verb == 'federation-directory':
        # The catalog the federation block tells the agent to read before any substantive request.
        positional(args, 0, verb)
        return 'GET', '/api/federation/directory', None, headers, {}
    if verb == 'daily-log-read':
        date = take_opt(args, '--date')
        (agent,) = positional(args, 1, verb)
        check(agent, NAME_RE, 'agent name')
        if date is None:
            # The route defaults to the UTC day, which between local midnight and the UTC offset is the wrong day
            # (a 22:00-24:00 run in Europe/Budapest would read tomorrow). The helper sends the local day instead.
            date = datetime.date.today().isoformat()
        check(date, DATE_RE, 'date (YYYY-MM-DD)')
        return 'GET', '/api/daily-log?' + urllib.parse.urlencode({'agent': agent, 'date': date}), None, headers, {}
    if verb == 'memory-backfill':
        # Embeds the memories that have no vector yet. The route answers 502 when rows were pending and none could be
        # embedded (the embedding backend is down), so that case exits 1 here instead of looking like an empty backlog.
        positional(args, 0, verb)
        return 'POST', '/api/memories/backfill', {}, headers, {}
    if verb == 'kanban-create':
        assignee, priority, title_file = positional(args, 3, verb)
        check(assignee, NAME_RE, 'agent name')
        if priority not in PRIORITIES:
            fail_usage(f'invalid priority: {priority!r} (one of {", ".join(PRIORITIES)})')
        title = read_text(title_file).strip()
        if not title:
            fail_usage('kanban-create: the title is empty')
        if len(title) > 300:
            fail_usage('kanban-create: the title is longer than 300 characters (the board would cut it)')
        return 'POST', '/api/kanban', {'title': title, 'status': 'planned', 'assignee': assignee, 'priority': priority}, headers, {}
    if verb == 'kanban-move':
        expected = take_opt(args, '--expected-status')
        evidence_file = take_opt(args, '--evidence-file')
        actor = take_opt(args, '--actor')
        card, status = positional(args, 2, verb)
        check(card, CARD_ID_RE, 'card id')
        body = {'status': check(status, STATUS_RE, 'status')}
        if expected is not None:
            body['expected_status'] = check(expected, STATUS_RE, 'status')
        if evidence_file is not None:
            body['evidence'] = read_text(evidence_file)
            if not body['evidence'].strip():
                fail_usage('kanban-move: the evidence is empty')
        if actor is not None:
            body['actor'] = check(actor, NAME_RE, 'agent name')
        return 'POST', f'/api/kanban/{card}/move', body, headers, {}
    if verb in ('kanban-claim', 'kanban-release'):
        ttl = take_opt(args, '--ttl') if verb == 'kanban-claim' else None
        card, agent = positional(args, 2, verb)
        check(card, CARD_ID_RE, 'card id')
        body = {'agent': check(agent, NAME_RE, 'agent name')}
        if ttl is not None:
            body['ttl_seconds'] = int(check(ttl, ID_RE, 'ttl'))
        return 'POST', f'/api/kanban/{card}/{verb.split("-")[1]}', body, headers, {}
    if verb == 'kanban-assign':
        # VOICETOKENLEAK1101 round 2: the kanban dispatch's hand-back step (PUT /api/kanban/<id> {assignee}).
        actor = take_opt(args, '--actor')
        card, assignee = positional(args, 2, verb)
        check(card, CARD_ID_RE, 'card id')
        body = {'assignee': check(assignee, ASSIGNEE_RE, 'assignee')}
        if actor is not None:
            body['actor'] = check(actor, NAME_RE, 'agent name')
        return 'PUT', f'/api/kanban/{card}', body, headers, {}
    if verb == 'kanban-done-since':
        team = take_opt(args, '--assignee-team')
        (since,) = positional(args, 1, verb)
        check(since, ID_RE, 'epoch')
        if int(since) > int(time.time()) + 60:
            fail_usage('kanban-done-since: the epoch is in the future')
        if team is not None:
            check(team, NAME_RE, 'team leader')
        return 'GET', '/api/kanban?' + urllib.parse.urlencode({
            'status': 'done', 'includeArchived': '1', 'fields': 'status,assignee,last_status_at'
        }), None, headers, {'done_since': {'since': int(since), 'team': team}}
    if verb == 'kanban-comment':
        as_json = take_flag(args, '--json')
        automated = take_flag(args, '--automated')
        card, author, content_file = positional(args, 3, verb)
        check(card, CARD_ID_RE, 'card id')
        check(author, NAME_RE, 'agent name')
        content = read_text(content_file)
        if not content.strip():
            fail_usage('kanban-comment: the content is empty')
        body = {'author': author, 'content': content}
        if automated:
            # KANBANSTUCKURES916: the route marks the comment automated only for a strict JSON true, and the stuck
            # detector then does not read it as a work-trace. Without the flag the body stays exactly as before.
            body['automated'] = True
        # The answer echoes the whole comment back; the caller wrote it from its own file.
        return 'POST', f'/api/kanban/{card}/comments', body, headers, {} if as_json else {'drop_echo': 'content'}
    if verb == 'kanban-stuck':
        # The board's stuck measurement (GET /api/kanban/stuck), read only. The route takes planned_days and
        # active_days (positive numbers, its defaults 7 and 3); an option left out is left to that default.
        take_flag(args, '--json')  # the answer is printed raw either way
        q = {}
        for opt, key in (('--planned-days', 'planned_days'), ('--active-days', 'active_days')):
            value = take_opt(args, opt)
            if value is not None:
                q[key] = check(value, DAYS_RE, f'{opt} (a positive whole number of days)')
        positional(args, 0, verb)
        return 'GET', '/api/kanban/stuck' + ('?' + urllib.parse.urlencode(q) if q else ''), None, headers, {}
    if verb == 'kanban-comments':
        # The comment list had no verb: a card's discussion could not be read without sqlite3 or a token curl.
        as_json = take_flag(args, '--json')
        since = take_opt(args, '--since')
        limit = take_opt(args, '--limit')
        (card,) = positional(args, 1, verb)
        check(card, CARD_ID_RE, 'card id')
        if since is not None:
            check(since, ID_RE, 'comment id')
        if limit is not None:
            check(limit, ID_RE, 'limit')
        return 'GET', f'/api/kanban/{card}/comments', None, headers, {'comment_rows': {
            'since': int(since) if since else 0, 'limit': int(limit) if limit else None, 'json': as_json}}
    if verb == 'kanban-project':
        # The dashboard's Projects page groups cards by this field; PUT /api/kanban/<id> already accepts it.
        card, project = positional(args, 2, verb)
        check(card, CARD_ID_RE, 'card id')
        project = project.strip()
        if not project or len(project) > 100 or any(ord(c) < 32 for c in project):
            fail_usage('kanban-project: the project name must be 1-100 characters on one line')
        return 'PUT', f'/api/kanban/{card}', {'project': project}, headers, {}
    if verb == 'kanban-due':
        # KANBANDUEVERB1226: PUT /api/kanban/<id> {due_date}. The route stores a date it cannot read (2026-02-30, an
        # epoch in milliseconds) as NULL and still answers 200, so a typo would silently CLEAR the due date: the day
        # is checked against the calendar here, and clearing takes the explicit word none.
        actor = take_opt(args, '--actor')
        card, due = positional(args, 2, verb)
        check(card, CARD_ID_RE, 'card id')
        if due == 'none':
            body = {'due_date': None}
        else:
            check(due, DATE_RE, 'date (YYYY-MM-DD, or none to clear it)')
            try:
                datetime.date.fromisoformat(due)
            except ValueError:
                fail_usage(f'kanban-due: {due} is not a day on the calendar')
            body = {'due_date': due}
        if actor is not None:
            body['actor'] = check(actor, NAME_RE, 'agent name')
        return 'PUT', f'/api/kanban/{card}', body, headers, {}
    if verb == 'note-add':
        # POST /api/notes: a token caller names itself in created_by (the route takes no X-Agent-Id).
        due = take_opt(args, '--due')
        author, assignee, content_file = positional(args, 3, verb)
        body = {'created_by': check(author, NAME_RE, 'agent name'),
                'assignee': check(assignee, ASSIGNEE_RE, 'assignee'), 'content': read_text(content_file).strip()}
        if not body['content']:
            fail_usage('note-add: the content is empty')
        if len(body['content']) > 2000:
            fail_usage('note-add: the content is longer than 2000 characters (the server refuses it)')
        if due is not None:
            body['due_date'] = check(due, DATE_RE, 'date (YYYY-MM-DD)')
        return 'POST', '/api/notes', body, headers, {}
    if verb == 'note-list':
        assignee = take_opt(args, '--assignee')
        positional(args, 0, verb)
        q = '?' + urllib.parse.urlencode({'assignee': check(assignee, ASSIGNEE_RE, 'assignee')}) if assignee is not None else ''
        return 'GET', '/api/notes' + q, None, headers, {}
    if verb == 'note-done':
        reason_file = take_opt(args, '--reason-file')
        note, by = positional(args, 2, verb)
        body = {'by': check(by, NAME_RE, 'agent name')}
        check(note, CARD_ID_RE, 'note id')
        if reason_file is not None:
            body['reason'] = read_text(reason_file).strip()
        return 'DELETE', f'/api/notes/{note}', body, headers, {}
    if verb == 'kanban-archive':
        # KANBANARCHIVEVERB1122: the audit's archive step (POST /api/kanban/<id>/archive, empty body).
        # Without a verb the level-3 archive could only go through a raw token curl, so it did not run.
        # KANBANARCHIVEACTOR1122: --actor names who archived, so the card's field-event row is not anonymous.
        actor = take_opt(args, '--actor')
        (card,) = positional(args, 1, verb)
        check(card, CARD_ID_RE, 'card id')
        body = {}
        if actor is not None:
            body['actor'] = check(actor, NAME_RE, 'agent name')
        return 'POST', f'/api/kanban/{card}/archive', body, headers, {}
    if verb == 'vault-login':
        # VAULTLOGIN1112: the dashboard types the vault password into the agent's own browser; only the entry id goes
        # out and only the outcome comes back (success, 2fa, wrong, unknown, origin-mismatch, no-form, no-user-field, ...).
        agent, entry = positional(args, 2, verb)
        check(agent, NAME_RE, 'agent name')
        check(entry, NAME_RE, 'web login id')
        return 'POST', f'/api/vault/web-logins/{entry}/login', {}, {'X-Agent-Id': agent}, {}
    if verb == 'program-login':
        # The entry's own program logs in on the server. Only the agent's own token counts there, the name does not; the
        # program may run for 180 s, so this call waits longer than the rest.
        agent, entry = positional(args, 2, verb)
        check(agent, NAME_RE, 'agent name')
        check(entry, NAME_RE, 'web login id')
        return 'POST', f'/api/vault/web-logins/{entry}/program-login', {}, {'X-Agent-Id': agent}, {'timeout': PROGRAM_LOGIN_TIMEOUT_S}
    if verb == 'tts':
        # COMTEXHELPER1205: the voice reply the voice directive prescribes. It was a curl with the token file named on
        # the command line ($(cat <token file>)), which a sub-agent's gate refuses, so a sub-agent could not answer in
        # voice. The text comes from a file (never a shell word), the token stays here, and the agent goes in the body
        # and in X-Agent-Id: the server binds it to the caller (TTSBIND1125) and sends only to a chat that agent's
        # channel lets in. The synthesis may take up to 90 s on the server, so this call waits longer than the rest.
        voice_model = take_opt(args, '--voice-model')
        agent, chat, text_file = positional(args, 3, verb)
        check(agent, NAME_RE, 'agent name')
        check(chat, CHAT_ID_RE, 'chat id')
        body = {'chat_id': chat, 'agent': agent}
        if voice_model is not None:
            body['voice_model'] = check(voice_model, VOICE_MODEL_RE, 'voice model')
        text = read_text(text_file).strip()
        if not text:
            fail_usage('tts: the text file is empty')
        body['text'] = text
        return 'POST', '/api/voice/tts', body, {'X-Agent-Id': agent}, {'timeout': TTS_TIMEOUT_S, 'require_ok': True}
    if verb == 'vault-logins':
        # COMTEXHELPER1205: the caller names itself in X-Agent-Id (as vault-login does). Without it the shared token
        # names no agent, and the server answers such a caller with an empty list: every agent saw no entries.
        (agent,) = positional(args, 1, verb)
        check(agent, NAME_RE, 'agent name')
        return 'GET', '/api/vault/web-logins', None, {**headers, 'X-Agent-Id': agent}, {}
    if verb == 'promise-add':
        # Promise log v1: POST /api/promises. The promiser is the credential itself, so the body carries no identity
        # (the server ignores a spoofed one); <agent> only goes in X-Agent-Id. The promised work comes from a file,
        # <to-whom> is a short label, and <due> is decimal epoch seconds: an int in the JSON, never a date text.
        card = take_promise_opt(args, '--card', verb)
        agent, to_whom, due, what_file = positional(args, 4, verb)
        check(agent, NAME_RE, 'agent name')
        check(due, PROMISE_DUE_RE, 'due (epoch seconds)')
        if int(due) > PROMISE_MAX_DUE_AT:
            fail_usage(f'invalid due (epoch seconds): {due!r} is past {PROMISE_MAX_DUE_AT}')
        if card is not None:
            check(card, CARD_ID_RE, 'card id')
        to_whom = check_promise_text(to_whom, PROMISE_TO_WHOM_BYTES, 'to whom')
        check(to_whom, PROMISE_TO_WHOM_RE, 'to whom (letters, digits, spaces and . - _ @ only)')
        body = {'to_whom': to_whom, 'what': read_promise_text(what_file, PROMISE_WHAT_BYTES, 'what'), 'due_at': int(due)}
        if card is not None:
            body['card_id'] = card
        headers['X-Agent-Id'] = agent
        return 'POST', '/api/promises', body, headers, {}
    if verb == 'promise-close':
        # Promise log v1: PUT /api/promises/<id>. Only the agent that made a promise closes it (the server answers
        # 403 for another agent's, 404 for an unknown id); the reason is required and comes from a file.
        promise_id, agent, status, reason_file = positional(args, 4, verb)
        check(promise_id, PROMISE_ID_RE, 'promise id')
        check(agent, NAME_RE, 'agent name')
        if status not in PROMISE_CLOSE_STATUSES:
            fail_usage(f'invalid status: {status!r} (one of {", ".join(PROMISE_CLOSE_STATUSES)})')
        headers['X-Agent-Id'] = agent
        body = {'status': status, 'close_reason': read_promise_text(reason_file, PROMISE_CLOSE_REASON_BYTES, 'close reason')}
        return 'PUT', f'/api/promises/{promise_id}', body, headers, {}
    if verb == 'promise-list':
        # Promise log v1: GET /api/promises. The status always goes (open without --status), like the agent, so a
        # per-agent credential lists its own promises; the raw JSON answer is printed as it came.
        status = take_promise_opt(args, '--status', verb)
        (agent,) = positional(args, 1, verb)
        check(agent, NAME_RE, 'agent name')
        if status is None:
            status = 'open'
        elif status not in PROMISE_STATUSES:
            fail_usage(f'invalid status: {status!r} (one of {", ".join(PROMISE_STATUSES)})')
        headers['X-Agent-Id'] = agent
        return 'GET', '/api/promises?' + urllib.parse.urlencode({'agent': agent, 'status': status}), None, headers, {}
    fail_usage(f'unknown verb: {verb!r}')


# The server's own prefix for the receipt a close sends back (src/db.ts COMPLETION_REPORT_PREFIX).
COMPLETION_REPORT_PREFIX = '[Eredmény]'


def completion_close_refused(path, token):
    """A reason to refuse a --result-file close of a receipt, else None. Closing an `[Eredmény]` receipt sends
    nothing back (the server's ping-pong guard), so a result written there never reaches anyone: a task answered
    inside a receipt was lost this way twice on 2026-11-10. An unreadable row is not refused: the close then fails
    or succeeds on its own."""
    req = urllib.request.Request(api_base() + path, method='GET')
    req.add_header('Authorization', f'Bearer {token}')
    try:
        with OPENER.open(req, timeout=30) as resp:
            row = json.loads(resp.read().decode('utf-8', 'replace'))
    except (urllib.error.URLError, OSError, ValueError):
        return None
    content = row.get('content') if isinstance(row, dict) else None
    if isinstance(content, str) and content.startswith(COMPLETION_REPORT_PREFIX):
        return ('this message is an [Eredmény] receipt: closing it sends nothing back, so the result would reach '
                'no one. Send the result as a new message to the sender (message verb), then close this one with '
                '--no-notify. Nothing was sent.')
    return None


def get_json(path, token):
    req = urllib.request.Request(api_base() + path, method='GET')
    req.add_header('Authorization', f'Bearer {token}')
    try:
        with OPENER.open(req, timeout=30) as resp:
            status, text = resp.status, resp.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        status, text = e.code, e.read().decode('utf-8', 'replace')
    except (urllib.error.URLError, OSError) as e:
        if isinstance(e, TimeoutError) or isinstance(getattr(e, 'reason', None), TimeoutError):
            print(f'FAIL: the dashboard at {api_base()} did not answer in 30 s; read back before you retry a write.', file=sys.stderr)
            sys.exit(3)
        print(f'FAIL: the dashboard at {api_base()} could not be reached ({getattr(e, "reason", e)}).', file=sys.stderr)
        sys.exit(3)
    if not 200 <= status < 300:
        print(f'FAIL: HTTP {status}: {text[:500]}', file=sys.stderr)
        sys.exit(1)
    try:
        return json.loads(text)
    except ValueError:
        print(f'FAIL: kanban-done-since: unexpected JSON from {path}: {text[:200]!r}', file=sys.stderr)
        sys.exit(1)


# DONESINCE1123: last_status_at is the last status event; a comment does not move it (updated_at would).
# A card created already done counts with its creation time.
# Archived done cards are included via includeArchived=1.
# Without a team every assignee counts, including the owner's cards.
def done_since_report(spec, text, token):
    try:
        rows = json.loads(text)
    except ValueError:
        print(f'FAIL: kanban-done-since: unexpected card row from /api/kanban: {repr(text)[:200]}', file=sys.stderr)
        return 1
    if not isinstance(rows, list):
        print(f'FAIL: kanban-done-since: unexpected card row from /api/kanban: {repr(rows)[:200]}', file=sys.stderr)
        return 1
    kept = []
    for row in rows:
        if (not isinstance(row, dict) or not isinstance(row.get('id'), str)
                or type(row.get('last_status_at')) is not int):
            print(f'FAIL: kanban-done-since: unexpected card row from /api/kanban: {repr(row)[:200]}', file=sys.stderr)
            return 1
        if row.get('status') == 'done' and row['last_status_at'] >= spec['since']:
            kept.append(row)
    members = None
    if spec['team'] is not None:
        agents = get_json('/api/agents', token)
        if not isinstance(agents, list):
            print(f'FAIL: kanban-done-since: unexpected agents body from /api/agents: {repr(agents)[:200]}', file=sys.stderr)
            return 1
        leader = spec['team'].strip().lower()
        by_name = {agent['name'].strip().lower(): agent for agent in agents}
        if leader not in by_name:
            reported_to = {agent['team']['reportsTo'].strip().lower() for agent in agents
                           if agent['team'].get('reportsTo')}
            known = {name for name, agent in by_name.items()
                     if agent['team'].get('role') == 'leader' or name in reported_to}
            print(f"FAIL: kanban-done-since: unknown team leader '{spec['team']}'; known leaders: {', '.join(sorted(known))}", file=sys.stderr)
            return 2
        members = {leader}
        members.update(agent['name'].strip().lower() for agent in agents
                       if (agent['team'].get('reportsTo') or '').strip().lower() == leader)
        members.update(name.strip().lower() for name in by_name[leader]['team'].get('delegatesTo', []))
        kept = [row for row in kept if isinstance(row.get('assignee'), str)
                and any(name.strip().lower() in members for name in row['assignee'].split(','))]
    kept.sort(key=lambda row: (row['last_status_at'], row['id']))
    empty_sent_payloads()
    print(json.dumps({'since': spec['since'], 'team': spec['team'],
                      'members': sorted(members) if members is not None else None,
                      'count': len(kept), 'ids': [row['id'] for row in kept]}, ensure_ascii=False))
    return 0


def verb_usage(verb):
    # A failed call prints this verb's usage lines only (its line and its indented notes), not the whole list:
    # measured on one fleet, 132 failed calls in 3 days printed the ~2.7k-character USAGE each.
    lines = USAGE.split('\n')
    for i, line in enumerate(lines):
        if line == f'  {verb}' or line.startswith(f'  {verb} '):
            j = i + 1
            while j < len(lines) and lines[j].startswith('                ('):
                j += 1
            block = '\n'.join(lines[i:j])
            # The closing sentence is the one rule a content-file verb's caller must see on a usage error.
            note = next(l for l in lines if l.startswith('A <content-file>'))
            return block + '\n' + note if '<content-file>' in block else block
    return 'verbs: ' + ', '.join(re.findall(r'^ {2}([a-z-]+)(?= |$)', USAGE, re.M))


def gate_refusal_report(status, text):
    """GSHAREDFOLDERGATE1219: a 422/503 of POST /api/approvals that the sharing gate's check gave, in full (the
    recipe's block is longer than the usual 500-character cut, and the agent files again from it). False when the body
    is not that answer: the caller then prints it as any other failure."""
    try:
        answer = json.loads(text)
    except ValueError:
        return False
    if not isinstance(answer, dict) or not isinstance(answer.get('code'), str):
        return False
    lines = [f'FAIL: HTTP {status}: {answer["code"]} (retry: {"yes" if answer.get("retry") is True else "no"})']
    if isinstance(answer.get('message'), str):
        lines.append(answer['message'])
    recipe = answer.get('recipe')
    if isinstance(recipe, dict):
        if isinstance(recipe.get('anchor'), str):
            lines.append(f'Anchor (--content-hash): {recipe["anchor"]}')
        if isinstance(recipe.get('block'), str):
            lines.append('Owner summary block (into the description VERBATIM):')
            lines.append(recipe['block'])
        if isinstance(recipe.get('canon'), str):
            lines.append('Canonical JSON (the --payload-file content):')
            lines.append(recipe['canon'])
    lines.append('Nothing was filed; the description and payload files were kept.')
    print('\n'.join(lines), file=sys.stderr)
    return True


def card_rows(text):
    """One card per row: 'id status assignee priority title' (title whole); anything but a JSON list as it came."""
    try:
        cards = json.loads(text)
    except ValueError:
        return text
    if not isinstance(cards, list):
        return text
    if not cards:
        return '(0 cards)'
    return '\n'.join(f"{c.get('id')} {c.get('status')} {c.get('assignee')} {c.get('priority')} {c.get('title')}" for c in cards)

def comment_rows(spec, text):
    """The card's comments after spec['since'], the first spec['limit'] of them, oldest first: '#id author time' and the
    WHOLE text per comment (--json: the filtered list). Anything but a JSON list as it came."""
    try:
        rows = json.loads(text)
    except ValueError:
        return text
    if not isinstance(rows, list):
        return text
    rows = [r for r in rows if isinstance(r, dict) and (r.get('id') or 0) > spec['since']][:spec['limit']]
    if spec['json']:
        return json.dumps(rows, ensure_ascii=False)
    if not rows:
        return '(0 comments)'
    when = lambda t: datetime.datetime.fromtimestamp(t).strftime('%Y-%m-%d %H:%M')
    return '\n'.join(f"#{r.get('id')} {r.get('author')} {when(r.get('created_at') or 0)}\n{r.get('content')}" for r in rows)

HYBRID_DEFAULT_LIMIT = 10


def memory_rows(text, match_kind=False):
    """One memory per row: '#id tier created [upd ...] owner [keywords]' then the WHOLE content (no cut).
    match_kind (hybrid search): 'match=<lexical|vector|lexical+vector>' after the owner, with the cosine similarity when
    the vector branch scored the row, so a row that only the vector branch vouched for is visible as such."""
    try:
        rows = json.loads(text)
    except ValueError:
        return text
    if not isinstance(rows, list):
        return text
    if not rows:
        return '(0 rows)'
    when = lambda t: datetime.datetime.fromtimestamp(t).strftime('%Y-%m-%d %H:%M')
    out = []
    for r in rows:
        upd = f" upd {when(r['updated_at'])}" + (f" by {r['updated_by']}" if r.get('updated_by') else '') if r.get('updated_at') else ''
        kind = ''
        if match_kind:
            sim = r.get('similarity')
            kind = f" match={r.get('match_kind') or '?'}" + (f' sim={sim:.3f}' if isinstance(sim, (int, float)) else '')
        if 'external_sources' in r:
            read = r['external_sources']
            kind += ' read=' + ('(unknown)' if read is None else ','.join(read) or '(none)')
        out.append(f"#{r.get('id')} {r.get('category')} {when(r.get('created_at') or 0)}{upd} {r.get('agent_id')}{kind} "
                   f"[{r.get('keywords') or ''}] {r.get('content')}")
    return '\n'.join(out)


def full_page_note(text, label, limit, offset):
    """MEMLISTFULL1229: the note for a memory list that reached its limit, else None. A cut list looks exactly like a
    whole one: four hot rows stayed unseen behind the default 40 (kanban addff4b8). The server's label knows the cap of
    its own (--limit 500 comes back with 200 rows); the count covers a dashboard that sends no label. An empty page
    (--limit 0) gets no note: its "next rows" would be the same offset again."""
    try:
        n = len(json.loads(text))
    except (ValueError, TypeError):
        return None
    if n == 0 or (n < limit and 'truncated=true' not in (label or '')):
        return None
    larger = ' (or a larger page: --limit 200)' if limit < 200 else ''
    return f'NOTE: memory-list: the page is full ({n} rows), there may be more. The next rows: --offset {offset + n}{larger}'


# MULTIID1130: a batch close or verify in one call, so no shell loop passes a loop variable to this script (the
# egress gate denies that shape: 58 of 236 replayed denials, 2026-11-26).
MULTI_ID_VERBS = ('message-close', 'directive-verify')


def run_each_id(verb, ids, opts):
    """One call per id, every id tried; one line per id, then 'rc: <id>=<code> ...'. Exit: 0 when all succeeded,
    else the first failure's code. All ids are checked before anything is sent."""
    bad = [i for i in ids if not ID_RE.fullmatch(i)]
    if bad:
        print(f'FAIL: {verb}: invalid message id(s): {" ".join(bad)}; nothing was sent.\n{verb_usage(verb)}', file=sys.stderr)
        return 2
    codes = []
    for i in ids:
        print(f'{i}:', end=' ', flush=True)
        rc = main([verb, i, *opts])
        sys.stdout.flush()
        codes.append(rc)
    print('rc: ' + ' '.join(f'{i}={c}' for i, c in zip(ids, codes)))
    return next((c for c in codes if c), 0)


def main(argv):
    if not argv or argv[0] in ('-h', '--help'):
        print(USAGE)
        return 0 if argv else 2
    refused = check_env()
    if refused:
        print(f'FAIL: {refused}', file=sys.stderr)
        return 2
    if argv[0] == '--check-env':
        # marveen-api.sh asks this before it hands the message verb to agent-msg.sh, which reads
        # the same two variables.
        return 0
    if argv[0] == '--check-token':
        # ...and this one too: the token file the way the other verbs read it (missing, unreadable
        # or empty -> exit 2, nothing sent). agent-msg.sh alone would send an empty Bearer for an
        # empty file (VOICETOKENLEAK1101 PR-A0).
        read_token()
        return 0
    verb, rest = argv[0], argv[1:]
    ids = [a for a in rest if not a.startswith('--')] if verb in MULTI_ID_VERBS and '--result-file' not in rest else []
    if len(ids) > 1:
        return run_each_id(verb, ids, [a for a in rest if a.startswith('--')])
    try:
        method, path, body, headers, flags = build_request(verb, rest)
    except UsageError as e:
        print(f'FAIL: {e}\n{verb_usage(verb)}\n(every verb: bash scripts/marveen-api.sh --help)', file=sys.stderr)
        return 2
    refused = schedule_write_refused(method, path)
    if refused:
        print(f'FAIL: {refused}', file=sys.stderr)
        return 2
    token = read_token()
    if verb == 'message-close' and body is not None and 'result' in body:
        refused = completion_close_refused(path, token)
        if refused and body.get('notify') is False:
            # --no-notify is the close the refusal itself asks for: it wins, and the unread result is dropped,
            # but its file is kept (not emptied) so the result can still go out as a new message.
            del body['result']
            SENT_PAYLOADS.clear()
            print('NOTE: this message is an [Eredmény] receipt: with --no-notify the --result-file is '
                  'ignored (a receipt close sends nothing back). Send the result as a new message.', file=sys.stderr)
        elif refused:
            print(f'FAIL: {refused}', file=sys.stderr)
            return 2
    data = json.dumps(body).encode('utf-8') if body is not None else None
    req = urllib.request.Request(api_base() + path, data=data, method=method)
    req.add_header('Authorization', f'Bearer {token}')
    if data is not None:
        req.add_header('Content-Type', 'application/json')
    for k, v in headers.items():
        req.add_header(k, v)
    wait_s = flags.get('timeout', 30)
    try:
        with OPENER.open(req, timeout=wait_s) as resp:
            status, text, resp_headers = resp.status, resp.read().decode('utf-8', 'replace'), resp.headers
    except urllib.error.HTTPError as e:
        status, text, resp_headers = e.code, e.read().decode('utf-8', 'replace'), e.headers
    except (urllib.error.URLError, OSError) as e:
        if isinstance(e, TimeoutError) or isinstance(getattr(e, 'reason', None), TimeoutError):
            # The request may have been sent and processed; only the answer is missing.
            print(f'FAIL: the dashboard at {api_base()} did not answer in {wait_s} s; read back before you retry a write.', file=sys.stderr)
            return 3
        print(f'FAIL: the dashboard at {api_base()} could not be reached ({getattr(e, "reason", e)}).', file=sys.stderr)
        return 3
    if flags.get('require_ok') and 200 <= status < 300:
        # tts: the route answers 200 with "ok": false when the voice did not go out (sendVoice refused it). That is a
        # failure to the agent, and the text file is kept for a retry.
        try:
            sent_ok = json.loads(text).get('ok') is True
        except (ValueError, AttributeError):
            sent_ok = False
        if not sent_ok:
            print(f'FAIL: the server did not confirm the send: {text[:300]}', file=sys.stderr)
            return 1
    if flags.get('search_header'):
        # The search answers leniently; the label travels only in this header (#1374). Its ABSENCE
        # is printed too: a missing header is a request that failed, not an empty result.
        label = resp_headers.get('X-Memory-Search') if resp_headers else None
        print(f'X-Memory-Search: {label}' if label else 'X-Memory-Search: MISSING (the search did not run as asked)')
    if 200 <= status < 300:
        if flags.get('done_since'):
            return done_since_report(flags['done_since'], text, token)
        if flags.get('status_filter'):
            # APIVERBS1123: messages-list --status done, filtered on this side.
            try:
                rows = json.loads(text)
            except ValueError:
                rows = None
            if not isinstance(rows, list):
                print(f'FAIL: messages-list: unexpected body from /api/messages: {text[:200]!r}', file=sys.stderr)
                return 1
            empty_sent_payloads()
            print(json.dumps([r for r in rows if isinstance(r, dict) and r.get('status') == flags['status_filter']], ensure_ascii=False))
            return 0
        empty_sent_payloads()
        if flags.get('drop_echo'):
            try:
                answer = json.loads(text)
                answer.pop(flags['drop_echo'], None)
                text = json.dumps(answer, ensure_ascii=False)
            except (ValueError, AttributeError):
                pass  # not the JSON object we expected: print it as it came
        out = card_rows(text) if flags.get('card_rows') else memory_rows(text, flags.get('match_kind', False)) if flags.get('rows') else text
        if flags.get('comment_rows'):
            out = comment_rows(flags['comment_rows'], text)
        if flags.get('keep'):
            try:
                answer = json.loads(text)
                out = json.dumps({k: answer.get(k) for k in flags['keep']}, ensure_ascii=False, separators=(',', ':'))
            except (ValueError, AttributeError):
                pass  # not the JSON object we expected: print it as it came
        print(out)
        if flags.get('gromzo_note'):
            # GROMZOPERMCHG1217: the request was filed, but its category has no Gromzo card: said on stderr too, so it is
            # not lost in the row. The exit code stays 0 and stdout stays the server's JSON.
            try:
                answer = json.loads(text)
            except ValueError:
                answer = None
            if isinstance(answer, dict) and answer.get('gromzo_card') == 'not_supported' and isinstance(answer.get('gromzo_note'), str):
                print(f'NOTE: {answer["gromzo_note"]}', file=sys.stderr)
        if flags.get('full_page'):
            # stderr in both modes: --json has to stay one JSON value on stdout
            note = full_page_note(text, resp_headers.get('X-Memory-Search'), *flags['full_page'])
            if note:
                print(note, file=sys.stderr)
        if flags.get('require_sig_ok'):
            # HMACINBOUND1125 (Dani 85038, 3): from_agent='system' alone can be written by a raw INSERT; only a row the
            # server signed is a directive. An older dashboard sends no sig_ok: that is a refusal too, not a pass.
            try:
                sig_ok = json.loads(text).get('sig_ok') is True
            except (ValueError, AttributeError):
                sig_ok = False
            if not sig_ok:
                print('FAIL: sig_ok is not true: the dashboard did not sign this row, so it is not a verified directive.', file=sys.stderr)
                return 1
        return 0
    if flags.get('gate_refusal') and status in (422, 503) and gate_refusal_report(status, text):
        return 1
    print(f'FAIL: HTTP {status}: {text[:500]}', file=sys.stderr)
    return 4 if status == flags.get('exit4_on') else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
