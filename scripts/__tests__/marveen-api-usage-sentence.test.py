#!/usr/bin/env python3
"""marveen-api.sh: a usage error of a content-file verb still prints the closing "never put the text on the command line" sentence.

#3111 trimmed a failed call to the failing verb's own usage lines, which dropped that closing sentence. It is the one rule
a caller who typed the text onto the command line needs to see. A verb with no <content-file> must not carry it.

A wrong argument count fails before any request, so no stub server is needed; the token file is a dummy.

Run:  python3 scripts/__tests__/marveen-api-usage-sentence.test.py
"""
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.path.join(os.path.dirname(os.path.dirname(HERE)), 'scripts', 'marveen-api.sh')
SENTENCE = 'never put the text on the command line'
FAILS = []


def ok(cond, name, detail=''):
    print(('PASS  ' if cond else 'FAIL  ') + name + ('' if cond else '  -- ' + detail))
    if not cond:
        FAILS.append(name)


def run(*args):
    with tempfile.TemporaryDirectory() as d:
        tok = os.path.join(d, '.dashboard-token')
        with open(tok, 'w') as f:
            f.write('tok' + 'e' * 40 + '5678')
        env = dict(os.environ, MARVEEN_API_BASE='http://127.0.0.1:9', MARVEEN_TOKEN_FILE=tok)
        return subprocess.run(['bash', HELPER, *args], capture_output=True, text=True, env=env, timeout=30)


for verb, args in (('kanban-comment', ['a']), ('daily-log', [])):
    p = run(verb, *args)
    ok(p.returncode == 2, f'{verb}: a bad call is a usage error (exit 2)', f'rc={p.returncode} {p.stderr[:200]}')
    ok(SENTENCE in p.stderr, f'{verb}: the usage error carries the closing sentence', p.stderr[:300])

p = run('memory-get')
ok(p.returncode == 2, 'memory-get: a bad call is a usage error (exit 2)', f'rc={p.returncode}')
ok(SENTENCE not in p.stderr, 'memory-get: no content-file, no closing sentence', p.stderr[:300])

if FAILS:
    print(f'\n{len(FAILS)} failed')
    sys.exit(1)
print('marveen-api-usage-sentence tests passed')
