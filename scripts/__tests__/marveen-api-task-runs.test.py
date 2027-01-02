#!/usr/bin/env python3
"""marveen-api.sh: task-runs, messages-list --before, kanban-comments --json (TASKRUNSWINDOW1214).

task-runs reads GET /api/task-runs (every scheduled task's runs in a time window); messages-list --before pages the
conversation. This suite pins the exact method and path each one sends (query decoded), the bearer header, and that a
bad call exits 2 with zero requests sent. For kanban-comments it pins only what the shipped recipes read from
`--json` (the route's list unchanged, an unknown card a failure); the verb itself is tested in
marveen-api-kanban.test.py.

The helper runs against a local stub API on 127.0.0.1 (MARVEEN_API_BASE) with a dummy token file
(MARVEEN_TOKEN_FILE), so nothing reaches a real dashboard.

Run:  python3 scripts/__tests__/marveen-api-task-runs.test.py
"""
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
HELPER = os.path.join(ROOT, 'scripts', 'marveen-api.sh')
TOKEN = 'tok' + 'e' * 40 + '1214'
SEEN = []
REPLY = {'status': 200, 'body': '{"ok":true}'}
FAILS = []


def ok(cond, name, detail=''):
    print(('PASS  ' if cond else 'FAIL  ') + name + ('' if cond else '  -- ' + detail))
    if not cond:
        FAILS.append(name)


class Stub(http.server.BaseHTTPRequestHandler):
    def _any(self):
        n = int(self.headers.get('Content-Length', '0') or 0)
        raw = self.rfile.read(n) if n else b''
        SEEN.append({'method': self.command, 'path': self.path, 'headers': dict(self.headers),
                     'body': json.loads(raw) if raw else None})
        out = REPLY['body'].encode()
        self.send_response(REPLY['status'])
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _any

    def log_message(self, *a):
        return


SRV = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Stub)
threading.Thread(target=SRV.serve_forever, daemon=True).start()
TMP = tempfile.mkdtemp(prefix='mapi-taskruns-')
TOKFILE = os.path.join(TMP, '.dashboard-token')
with open(TOKFILE, 'w') as f:
    f.write(TOKEN + '\n')


def run(*args, status=200, body='{"ok":true}', extra_env=None):
    SEEN.clear()
    REPLY['status'], REPLY['body'] = status, body
    env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'MARVEEN_TOKEN_FILE': TOKFILE,
           'MARVEEN_API_BASE': 'http://127.0.0.1:%d' % SRV.server_address[1]}
    env.update(extra_env or {})
    p = subprocess.run(['bash', HELPER, *args], env=env, capture_output=True, text=True, timeout=60)
    return p.returncode, p.stdout, p.stderr, list(SEEN)


def split(seen):
    """(method, raw path, decoded query as {key: [values]}, auth ok) of the one request, or None."""
    if len(seen) != 1:
        return None
    s = seen[0]
    u = urllib.parse.urlsplit(s['path'])
    q = urllib.parse.parse_qs(u.query, keep_blank_values=True)
    return s['method'], u.path, q, s['headers'].get('Authorization') == 'Bearer ' + TOKEN, s['body']


def no_request(cases):
    res = [(a, run(*a)) for a in cases]
    return [(' '.join(a), rc, len(seen)) for a, (rc, _, _, seen) in res if rc != 2 or seen]


RUNS = '{"since":1700000000,"until":null,"name":null,"limit":1000,"truncated":false,"runs":[]}'

# --- T1-T4: task-runs ------------------------------------------------------------------------------------------
rc, out, err, seen = run('task-runs', '--since', '1700000000', body=RUNS)
s = split(seen)
ok(rc == 0 and s is not None and s[:3] == ('GET', '/api/task-runs', {'since': ['1700000000']}) and s[3] and s[4] is None,
   'T1 task-runs --since: GET /api/task-runs?since=<s>, bearer token, no body, nothing else in the query',
   'rc=%d req=%r err=%s' % (rc, s, err[:160]))
ok('"truncated":false' in out, 'T1b task-runs prints the answer on stdout', 'out=%s' % out[:160])

rc, out, err, seen = run('task-runs', '--since', '1700000000', '--until', '1700086400', '--name', 'napi.kor_1-x',
                         '--limit', '5000', body=RUNS)
s = split(seen)
ok(rc == 0 and s is not None and s[:2] == ('GET', '/api/task-runs')
   and s[2] == {'since': ['1700000000'], 'until': ['1700086400'], 'name': ['napi.kor_1-x'], 'limit': ['5000']} and s[3],
   'T2 task-runs --until --name --limit: each one goes as its own query parameter, unchanged',
   'rc=%d req=%r err=%s' % (rc, s, err[:160]))

rc, out, err, seen = run('task-runs', '--name', 'a', '--since', '1700000000', body=RUNS)
s = split(seen)
ok(rc == 0 and s is not None and s[2] == {'since': ['1700000000'], 'name': ['a']},
   'T3 task-runs: the option order does not matter', 'rc=%d req=%r err=%s' % (rc, s, err[:160]))

bad = no_request([
    ('task-runs',),
    ('task-runs', '--until', '1700086400'),
    ('task-runs', '--since'),
    ('task-runs', '--since', 'abc'),
    ('task-runs', '--since', '-1'),
    ('task-runs', '--since', '1.5'),
    ('task-runs', '--since', ''),
    ('task-runs', '--since', '1700000000', '--until', '1700000000'),
    ('task-runs', '--since', '1700000000', '--until', '1699999999'),
    ('task-runs', '--since', '1700000000', '--until', 'x'),
    ('task-runs', '--since', '1700000000', '--name', 'a/b'),
    ('task-runs', '--since', '1700000000', '--name', '.hidden'),
    ('task-runs', '--since', '1700000000', '--name', 'a&limit=1'),
    ('task-runs', '--since', '1700000000', '--name', 'a' * 101),
    ('task-runs', '--since', '1700000000', '--limit', 'ten'),
    ('task-runs', '--since', '1700000000', '--limit', '-1'),
    ('task-runs', '--since', '1700000000', 'extra'),
    ('task-runs', 'extra', '--since', '1700000000'),
    ('task-runs', '--since', '1700000000', '--agent', 'dani'),
    # the route's own range, refused before anything is sent: a millisecond epoch by mistake, limit 0 / 5001
    ('task-runs', '--since', '1765000000000'),
    ('task-runs', '--since', '1700000000', '--until', '1765000000000'),
    ('task-runs', '--since', '1700000000', '--limit', '0'),
    ('task-runs', '--since', '1700000000', '--limit', '5001'),
])
ok(not bad, 'T4 task-runs: no --since, a bad number, until <= since, a bad name, a bad limit, an extra positional or an '
            'unknown option exits 2 and sends nothing', str(bad))

rc, out, err, seen = run('task-runs', '--since', '1700000000', status=400, body='{"error":"limit: 1..5000"}')
ok(rc == 1 and len(seen) == 1 and 'HTTP 400' in err, 'T5 task-runs: a 400 from the route exits 1, the reason on stderr',
   'rc=%d n=%d err=%s' % (rc, len(seen), err[:200]))

rc, out, err, seen = run('task-runs', '--since', '1700000000', '--name', 'a' * 100, body=RUNS)
s = split(seen)
ok(rc == 0 and s is not None and s[2].get('name') == ['a' * 100], 'T6 task-runs: a 100-character name still goes (upper bound)',
   'rc=%d n=%d err=%s' % (rc, len(seen), err[:160]))

# --- K1-K3: kanban-comments --json, the contract the recipes read ---------------------------------------------------
# The verb itself (rows, --since, --limit, bad ids) is pinned in marveen-api-kanban.test.py. The kanban-audit recipes
# json.load the --json answer and rely on three things: it is the route's whole list, in the route's order (oldest
# first), and an unknown card is a failure with nothing on stdout, not an empty list.
CM = ('[{"id":3,"card_id":"c-1","author":"dani","content":"első\\nmásodik sor","created_at":1700000000},'
      '{"id":7,"card_id":"c-1","author":"system","content":"x","created_at":1700000000},'
      '{"id":5,"card_id":"c-1","author":"elvis","content":"y","created_at":1700000100}]')
rc, out, err, seen = run('kanban-comments', 'c-1', '--json', body=CM)
s = split(seen)
try:
    got = json.loads(out)
except ValueError:
    got = None
ok(rc == 0 and s is not None and s[:3] == ('GET', '/api/kanban/c-1/comments', {}) and s[3] and s[4] is None
   and got == json.loads(CM),
   'K1 kanban-comments --json: GET /api/kanban/<id>/comments, and stdout is the route\'s list unchanged '
   '(every field, the route\'s order, accents kept)', 'rc=%d req=%r out=%s err=%s' % (rc, s, out[:200], err[:160]))

rc, out, err, seen = run('kanban-comments', 'c-1', '--json', body='[]')
ok(rc == 0 and json.loads(out or 'null') == [], 'K2 kanban-comments --json: a card with no comments prints []',
   'rc=%d out=%r' % (rc, out[:80]))

rc, out, err, seen = run('kanban-comments', 'c-1', '--json', status=404, body='{"error":"Card not found"}')
ok(rc == 1 and len(seen) == 1 and 'HTTP 404' in err and out.strip() == '',
   'K3 kanban-comments --json: an unknown card (404) exits 1 with nothing on stdout, not an empty list',
   'rc=%d n=%d out=%r err=%s' % (rc, len(seen), out[:80], err[:200]))

# --- M1-M4: messages-list --before ----------------------------------------------------------------------------
rc, out, err, seen = run('messages-list', 'dani', '--before', '4321', body='[]')
s = split(seen)
ok(rc == 0 and s is not None and s[:3] == ('GET', '/api/messages', {'agent': ['dani'], 'limit': ['50'], 'before': ['4321']}) and s[3],
   'M1 messages-list --before: the before parameter goes with agent and the default limit', 'rc=%d req=%r err=%s' % (rc, s, err[:160]))

rows = '[{"id":1,"status":"pending"},{"id":2,"status":"done"}]'
rc, out, err, seen = run('messages-list', 'dani', '--status', 'done', '--limit', '7', '--before', '99', body=rows)
s = split(seen)
ok(rc == 0 and s is not None and s[2] == {'agent': ['dani'], 'limit': ['7'], 'before': ['99']}
   and [r['id'] for r in json.loads(out)] == [2],
   'M2 messages-list --status done --before: before goes, the done filter still runs on this side',
   'rc=%d req=%r out=%s err=%s' % (rc, s, out[:120], err[:160]))

bad = no_request([
    ('messages-list', 'dani', '--status', 'pending', '--before', '4321'),
    ('messages-list', 'dani', '--before', '4321', '--status', 'pending'),
    ('messages-list', 'dani', '--before', 'abc'),
    ('messages-list', 'dani', '--before', '-1'),
    ('messages-list', 'dani', '--before', '12&agent=x'),
    ('messages-list', 'dani', '--before', ''),
    ('messages-list', 'dani', '--before'),
])
ok(not bad, 'M3 messages-list --before: with --status pending, or a non-numeric id, exits 2 and sends nothing', str(bad))

rc, out, err, seen = run('messages-list', 'dani', '--status', 'pending', '--before', '4321')
ok(rc == 2 and not seen and 'pending' in err, 'M3b messages-list: the pending + --before refusal names the reason',
   'rc=%d n=%d err=%s' % (rc, len(seen), err[:200]))

rc, out, err, seen = run('messages-list', 'dani', '--status', 'pending', body='[]')
s = split(seen)
ok(rc == 0 and s is not None and 'before' not in s[2], 'M4 messages-list without --before sends no before parameter',
   'rc=%d req=%r' % (rc, s))

# --- H1: --help lists the new verb and the new option -------------------------------------------------------------
rc, out, err, _ = run('--help')
missing = [v for v in ('task-runs',) if '\n  %s' % v not in out]
ok(rc == 0 and not missing and '--before <msg-id>' in out and out.count('\n  kanban-comments ') == 1,
   'H1 --help lists task-runs and --before, and kanban-comments exactly once', 'missing=%s' % missing)

SRV.shutdown()
shutil.rmtree(TMP, ignore_errors=True)
print('\n%d failed' % len(FAILS) if FAILS else '\nall passed')
sys.exit(1 if FAILS else 0)
