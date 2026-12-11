#!/usr/bin/env python3
"""marveen-api.sh approval-consume --max-age-seconds: the consume window a tool may ask for.

The consume route takes max_age_seconds (1..86400, CATEGORY_CONSUME_MAX_WINDOW_S); without it the server's default
window applies. Before this option the helper could not pass it, so a tool that acts on an approval later than the
default window (a timed run the next day) had no sanctioned way to say so. This suite pins:
  * without the option the body is exactly what it was (no max_age_seconds key);
  * with it the body carries the number as an integer;
  * a bad value (0, above 86400, not a whole number, leading zero, sign, missing value) exits 2 and sends nothing;
  * a refusal from the route (409, e.g. hash_mismatch) still comes back as a failure.

The helper runs against a local stub API on 127.0.0.1 (MARVEEN_API_BASE) with a dummy token file
(MARVEEN_TOKEN_FILE), so nothing reaches a real dashboard.

Run:  python3 scripts/__tests__/marveen-api-consume-max-age.test.py
"""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
HELPER = os.path.join(ROOT, 'scripts', 'marveen-api.sh')
TOKEN = 'tok' + 'e' * 40 + '5678'
SEEN = []
REPLY = {'status': 200, 'body': '{"ok":true}'}
FAILS = []
AID = 'a1b2c3d4-0000-4000-8000-000000000001'
FP = 'f' * 64
PATH = '/api/approvals/%s/consume' % AID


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
TMP = tempfile.mkdtemp(prefix='mapi-consume-')
TOKFILE = os.path.join(TMP, '.dashboard-token')
with open(TOKFILE, 'w') as f:
    f.write(TOKEN + '\n')


def run(*args, status=200, body='{"ok":true}'):
    SEEN.clear()
    REPLY['status'], REPLY['body'] = status, body
    env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'MARVEEN_TOKEN_FILE': TOKFILE,
           'MARVEEN_API_BASE': 'http://127.0.0.1:%d' % SRV.server_address[1]}
    p = subprocess.run(['bash', HELPER, *args], env=env, capture_output=True, text=True, timeout=60)
    return p.returncode, p.stdout, p.stderr, list(SEEN)


def one(seen, body):
    if len(seen) != 1:
        return False, 'requests=%d' % len(seen)
    s = seen[0]
    auth = s['headers'].get('Authorization')
    good = s['method'] == 'POST' and s['path'] == PATH and s['body'] == body and auth == 'Bearer ' + TOKEN
    return good, '%s %s %r auth_ok=%s' % (s['method'], s['path'], s['body'], auth == 'Bearer ' + TOKEN)


BASE = ('approval-consume', AID, 'publish_content', 'poster')

# --- C1: without the option the body is unchanged ----------------------------------------------------------
rc, out, err, seen = run(*BASE, '--content-hash', FP)
g, d = one(seen, {'category': 'publish_content', 'consumer': 'poster', 'content_hash': FP})
ok(rc == 0 and g, 'C1 no --max-age-seconds: the body has no max_age_seconds (the server default applies)',
   'rc=%d %s %s' % (rc, d, err[:160]))
rc, out, err, seen = run(*BASE)
g, d = one(seen, {'category': 'publish_content', 'consumer': 'poster'})
ok(rc == 0 and g, 'C1b no option at all: category and consumer only, as before', 'rc=%d %s %s' % (rc, d, err[:160]))

# --- C2: with the option the number goes as an integer --------------------------------------------------------
for val, want in (('86400', 86400), ('1', 1), ('3600', 3600)):
    rc, out, err, seen = run(*BASE, '--content-hash', FP, '--max-age-seconds', val)
    g, d = one(seen, {'category': 'publish_content', 'consumer': 'poster', 'content_hash': FP, 'max_age_seconds': want})
    ok(rc == 0 and g, 'C2 --max-age-seconds %s: max_age_seconds=%d (an integer) in the body' % (val, want),
       'rc=%d %s %s' % (rc, d, err[:160]))

# --- C3: the option may stand before the positional arguments --------------------------------------------------
rc, out, err, seen = run('approval-consume', '--max-age-seconds', '7200', AID, 'publish_content', 'poster')
g, d = one(seen, {'category': 'publish_content', 'consumer': 'poster', 'max_age_seconds': 7200})
ok(rc == 0 and g, 'C3 the option before the positionals is taken the same way', 'rc=%d %s %s' % (rc, d, err[:160]))

# --- C4: a bad value exits 2 and sends nothing ------------------------------------------------------------------
bad_values = ('0', '86401', '100000', '999999', '1000000', 'abc', '1.5', '-5', '+5', '007', ' 60', '60 ', '1e3', '')
res = [(v, run(*BASE, '--content-hash', FP, '--max-age-seconds', v)) for v in bad_values]
wrong = [repr(v) for v, (rc, _, _, seen) in res if rc != 2 or seen]
ok(not wrong, 'C4 a bad value (0, above 86400, not a whole number, sign, leading zero, space, empty) exits 2 and sends nothing',
   str(wrong))
rc, out, err, seen = run(*BASE, '--max-age-seconds')
ok(rc == 2 and not seen and 'needs a value' in err, 'C4b the option without a value exits 2 and sends nothing',
   'rc=%d n=%d err=%s' % (rc, len(seen), err[:160]))
rc, out, err, seen = run(*BASE, '--max-age-seconds', '86401')
ok('86400' in err, 'C4c the refusal names the ceiling', err[:200])

# --- C5: a refusal from the route is still a failure (the option does not soften it) ---------------------------
rc, out, err, seen = run(*BASE, '--content-hash', 'e' * 64, '--max-age-seconds', '86400', status=409,
                         body='{"ok":false,"reason":"hash_mismatch"}')
ok(rc == 1 and len(seen) == 1 and 'HTTP 409' in err and 'hash_mismatch' in err,
   'C5 a 409 hash_mismatch with the option set: exit 1, the reason on stderr',
   'rc=%d n=%d err=%s' % (rc, len(seen), err[:200]))
rc, out, err, seen = run(*BASE, '--content-hash', FP, '--max-age-seconds', '60', status=409,
                         body='{"ok":false,"reason":"expired"}')
ok(rc == 1 and 'expired' in err, 'C5b a 409 expired (window too short): exit 1', 'rc=%d err=%s' % (rc, err[:200]))

# --- C6: the helper's ceiling equals the server's -----------------------------------------------------------------
src = open(os.path.join(ROOT, 'src', 'db.ts'), encoding='utf-8').read()
ok('export const CATEGORY_CONSUME_MAX_WINDOW_S = 24 * 3600' in src,
   'C6 the server ceiling is still 24 * 3600 (the helper checks the same number)')

SRV.shutdown()
print('\n%d failed' % len(FAILS) if FAILS else '\nall passed')
sys.exit(1 if FAILS else 0)
