#!/usr/bin/env python3
"""marveen-api.sh message-close: a --result-file close of an `[Eredmény]` receipt is refused (unless --no-notify).

Closing a receipt sends nothing back (src/web/routes/messages.ts, the completion-report ping-pong guard), so a
result written there never reaches the sender: on 2026-11-10 two tasks answered inside a receipt were lost this
way. The helper reads the row first and refuses (exit 2, no PUT) when it is a receipt; every other close is sent
as before. The helper runs against a local stub API (MARVEEN_API_BASE) with a dummy token file.

Run:  python3 scripts/__tests__/marveen-api-message-close.test.py
"""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.path.join(os.path.dirname(HERE), 'marveen-api.sh')
TOKEN = 'tok' + 'e' * 40 + '5678'
SEEN = []
ROW = {'status': 200, 'body': '{}'}
PUT_STATUS = {}  # path -> HTTP status for a PUT (default 200)
FAILS = []


def ok(cond, name, detail=''):
    print(('PASS  ' if cond else 'FAIL  ') + name + ('' if cond else '  -- ' + detail))
    if not cond:
        FAILS.append(name)


class Stub(http.server.BaseHTTPRequestHandler):
    def _any(self):
        n = int(self.headers.get('Content-Length', '0') or 0)
        raw = self.rfile.read(n) if n else b''
        SEEN.append((self.command, self.path, json.loads(raw) if raw else None))
        status, out = (ROW['status'], ROW['body'].encode()) if self.command == 'GET' else (PUT_STATUS.get(self.path, 200), b'{"ok":true}')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    do_GET = do_PUT = _any

    def log_message(self, *a):
        return


SRV = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Stub)
threading.Thread(target=SRV.serve_forever, daemon=True).start()
TMP = tempfile.mkdtemp(prefix='mapi-close-')
TOKFILE = os.path.join(TMP, '.dashboard-token')
with open(TOKFILE, 'w') as f:
    f.write(TOKEN + '\n')
RESULT = os.path.join(TMP, 'eredmeny.txt')


def run_raw(verb, *args, row_status=200, content='[Feladat] csinald meg', row_extra=None):
    SEEN.clear()
    ROW['status'], ROW['body'] = row_status, json.dumps({'id': 42, 'content': content, **(row_extra or {})})
    with open(RESULT, 'w', encoding='utf-8') as f:
        f.write('kesz, bizonyitek: x')
    env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'MARVEEN_TOKEN_FILE': TOKFILE,
           'MARVEEN_API_BASE': 'http://127.0.0.1:%d' % SRV.server_address[1]}
    return subprocess.run(['bash', HELPER, verb, *args], env=env, capture_output=True, text=True, timeout=60)


def run(*args, **kw):
    p = run_raw('message-close', '42', *args, **kw)
    return p.returncode, p.stderr, [s for s in SEEN if s[0] == 'PUT']


rc, err, puts = run('--result-file', RESULT, content='[Eredmény] msg_id:41 status:done\n\nkesz')
ok(rc == 2 and puts == [] and 'receipt' in err, 'C1 receipt + --result-file: refused, exit 2, no PUT', 'rc=%d puts=%r %s' % (rc, puts, err[:200]))

rc, err, puts = run('--result-file', RESULT)
ok(rc == 0 and puts == [('PUT', '/api/messages/42', {'status': 'done', 'result': 'kesz, bizonyitek: x'})],
   'C2 a task + --result-file: closed with the result', 'rc=%d puts=%r %s' % (rc, puts, err[:200]))

rc, err, puts = run('--no-notify', content='[Eredmény] msg_id:41 status:done')
ok(rc == 0 and puts == [('PUT', '/api/messages/42', {'status': 'done', 'notify': False})],
   'C3 receipt + --no-notify (no result): closed as before', 'rc=%d puts=%r %s' % (rc, puts, err[:200]))

RECIPE = os.path.join(TMP, 'api-eredmeny.txt')  # a recipe payload name: emptied after a send
with open(RECIPE, 'w', encoding='utf-8') as f:
    f.write('az eredmeny')
rc, err, puts = run('--result-file', RECIPE, '--no-notify', content='[Eredmény] msg_id:41 status:done')
kept = open(RECIPE, encoding='utf-8').read()
ok(rc == 0 and puts == [('PUT', '/api/messages/42', {'status': 'done', 'notify': False})] and 'ignored' in err
   and kept == 'az eredmeny',
   'C5 receipt + --result-file + --no-notify: closed, the result ignored (stderr says so), its file kept',
   'rc=%d puts=%r kept=%r %s' % (rc, puts, kept, err[:200]))

with open(RECIPE, 'w', encoding='utf-8') as f:
    f.write('az eredmeny')
rc, err, puts = run('--result-file', RECIPE, '--no-notify')
kept = open(RECIPE, encoding='utf-8').read()
ok(rc == 0 and puts == [('PUT', '/api/messages/42', {'status': 'done', 'result': 'az eredmeny', 'notify': False})]
   and 'ignored' not in err and kept == '',
   'C6 a task + --result-file + --no-notify: closed with the result and notify:false, its recipe file emptied',
   'rc=%d puts=%r kept=%r %s' % (rc, puts, kept, err[:200]))

rc, err, puts = run('--result-file', RESULT, row_status=404, content='')
ok(rc == 0 and len(puts) == 1, 'C4 unreadable row: not refused, the close goes out', 'rc=%d puts=%r %s' % (rc, puts, err[:200]))

# MULTIID1130: several ids in one call, so a close or a verify of a batch needs no shell loop (a loop variable
# passed to a script is what the egress gate denies, 58 of 236 replayed denials on 2026-11-26).
NN = {'status': 'done', 'notify': False}
p = run_raw('message-close', '42', '43', '44', '--no-notify')
puts = [s for s in SEEN if s[0] == 'PUT']
ok(p.returncode == 0 and puts == [('PUT', '/api/messages/%d' % i, NN) for i in (42, 43, 44)]
   and [l.split(':')[0] for l in p.stdout.splitlines()[:3]] == ['42', '43', '44'] and 'rc: 42=0 43=0 44=0' in p.stdout,
   'M1 message-close 42 43 44 --no-notify: three closes, one line per id, exit 0',
   'rc=%d puts=%r out=%r err=%r' % (p.returncode, puts, p.stdout, p.stderr[:200]))

PUT_STATUS['/api/messages/43'] = 409
p = run_raw('message-close', '42', '43', '44', '--no-notify')
PUT_STATUS.clear()
puts = [s for s in SEEN if s[0] == 'PUT']
ok(p.returncode == 1 and len(puts) == 3 and 'rc: 42=0 43=1 44=0' in p.stdout,
   'M2 one id fails (409): the others still close, exit = the first failure\'s code, the line names it',
   'rc=%d puts=%r out=%r' % (p.returncode, puts, p.stdout))

p = run_raw('message-close', '42', '43', '--result-file', RESULT)
ok(p.returncode == 2 and SEEN == [] and 'one id' in p.stderr,
   'M3 --result-file with two ids: refused (one file, one send), exit 2, nothing sent',
   'rc=%d seen=%r err=%r' % (p.returncode, SEEN, p.stderr[:200]))

p = run_raw('message-close', '42', '4x3', '--no-notify')
ok(p.returncode == 2 and SEEN == [], 'M4 one invalid id: exit 2 before anything is sent',
   'rc=%d seen=%r err=%r' % (p.returncode, SEEN, p.stderr[:200]))

p = run_raw('directive-verify', '42', '43', row_extra={'from_agent': 'system', 'sig_ok': True})
gets = [s[1] for s in SEEN if s[0] == 'GET']
ok(p.returncode == 0 and gets == ['/api/messages/42', '/api/messages/43'] and 'rc: 42=0 43=0' in p.stdout,
   'M5 directive-verify 42 43: both rows read and printed, exit 0',
   'rc=%d gets=%r out=%r err=%r' % (p.returncode, gets, p.stdout, p.stderr[:200]))

p = run_raw('directive-verify', '42', '43', row_extra={'from_agent': 'system'})
ok(p.returncode == 1 and 'rc: 42=1 43=1' in p.stdout, 'M6 directive-verify without sig_ok: each id fails, exit 1',
   'rc=%d out=%r' % (p.returncode, p.stdout))

SRV.shutdown()
print('\n%d FAIL' % len(FAILS) if FAILS else '\nALL PASS')
sys.exit(1 if FAILS else 0)
