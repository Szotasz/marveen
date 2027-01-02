#!/usr/bin/env python3
"""marveen-api.sh schedule-propose: a proposal goes out under the CALLER's own token and name, never the main agent's.

Why: every sub-agent's proposal went in with the main agent's token and filled its 3 open slots (12-18: 8 waiting).
The route accepts a sub-agent token and writes nothing to the task. The stub knows two tokens (caller, main); the
main one sits in the helper's default token file, so a helper that ignored MARVEEN_TOKEN_FILE would send the wrong one.

Run:  python3 scripts/__tests__/marveen-api-schedule-propose.test.py
"""
import http.server, json, os, subprocess, sys, tempfile, threading

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
HELPER = os.path.join(ROOT, 'scripts', 'marveen-api.sh')
CALLER_TOKEN, MAIN_TOKEN = 'caller' + 'a' * 40, 'main' + 'b' * 40
SEEN, REPLY, FAILS = [], {'status': 201, 'body': '{"approvalId":"ap-1"}'}, []


def ok(cond, name, detail=''):
    print(('PASS  ' if cond else 'FAIL  ') + name + ('' if cond else '  -- ' + detail))
    if not cond:
        FAILS.append(name)


class Stub(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get('Content-Length', '0') or 0))
        SEEN.append({'path': self.path, 'auth': self.headers.get('Authorization'), 'agent': self.headers.get('X-Agent-Id'),
                     'body': json.loads(raw) if raw else None})
        out = REPLY['body'].encode()
        self.send_response(REPLY['status'])
        self.send_header('Content-Length', str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        return


SRV = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Stub)
threading.Thread(target=SRV.serve_forever, daemon=True).start()
TMP = tempfile.mkdtemp(prefix='mapi-sp-')
TOK = os.path.join(TMP, '.dashboard-token')
with open(TOK, 'w') as f:
    f.write(CALLER_TOKEN + '\n')


def run(changes_text, status=201, body='{"approvalId":"ap-1"}', task='some-task', summary=None):
    SEEN.clear()
    REPLY['status'], REPLY['body'] = status, body
    changes = os.path.join(TMP, 'changes.json')
    with open(changes, 'w') as f:
        f.write(changes_text)
    env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'MARVEEN_TOKEN_FILE': TOK,
           'MARVEEN_API_BASE': 'http://127.0.0.1:%d' % SRV.server_address[1]}
    more = []
    if summary is not None:
        more = ['--summary-file', os.path.join(TMP, 'summary.txt')]
        with open(more[1], 'w') as f:
            f.write(summary)
    p = subprocess.run(['bash', HELPER, 'schedule-propose', 'spirit-kreativ', task, changes, *more], env=env,
                       capture_output=True, text=True, timeout=60)
    return p, list(SEEN)


p, seen = run('{"cron": "0 9 * * 1"}')
ok(p.returncode == 0 and 'ap-1' in p.stdout, '201: exit 0 and the approvalId is printed', f'rc={p.returncode} {p.stdout} {p.stderr}')
ok(len(seen) == 1 and seen[0]['path'] == '/api/schedule-proposals', 'one POST to /api/schedule-proposals', str(seen))
ok(seen and seen[0]['auth'] == 'Bearer ' + CALLER_TOKEN and MAIN_TOKEN not in str(seen), "sent with the caller's token, not the main one", str(seen))
ok(seen and seen[0]['agent'] == 'spirit-kreativ', 'X-Agent-Id is the caller', str(seen))
ok(seen and seen[0]['body'] == {'task': 'some-task', 'changes': {'cron': '0 9 * * 1'}}, 'body is {task, changes}', str(seen))

p, seen = run('{"cron": "0 9 * * 1"}', summary='One hour later.\n')
ok(seen and seen[0]['body'] == {'task': 'some-task', 'changes': {'cron': '0 9 * * 1'}, 'summary': 'One hour later.'}, '--summary-file: the text goes as summary, its last line break off', str(seen))

p, seen = run('{"cron": "0 9 * * 1"}', status=429, body='{"error":"Too many open schedule_change proposals"}')
ok(p.returncode == 4 and 'HTTP 429' in p.stderr, '429: exit 4 with the server text', f'rc={p.returncode} {p.stderr}')
p, seen = run('{"cron": "0 9 * * 1"}', status=404, body='{"error":"Schedule not found"}')
ok(p.returncode == 1, '404: exit 1 (only the slot limit is 4)', f'rc={p.returncode}')

for bad in ('not json', '{}', '[1]'):
    p, seen = run(bad)
    ok(p.returncode == 2 and not seen, f'bad changes file {bad!r}: exit 2, nothing sent', f'rc={p.returncode} sent={len(seen)}')
p, seen = run('{"cron": "x"}', task='Bad Task')
ok(p.returncode == 2 and not seen, 'a task name that is not a plain name: exit 2, nothing sent', f'rc={p.returncode}')

print('\nFAILED: ' + ', '.join(FAILS) if FAILS else '\nall passed')
sys.exit(1 if FAILS else 0)
