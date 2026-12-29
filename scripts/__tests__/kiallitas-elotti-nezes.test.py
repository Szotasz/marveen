#!/usr/bin/env python3
"""BILLORSZEMREFUND1223: the last look before the arrears round issues a document.

An issued document goes to NAV and cannot be taken back, so the script must stop
on a refund, on an existing document and on anything it could not read. Runs it
the way the scheduled round does (`python3 -I`).

Cases:
  1. --self-test exits 0 and prints the "SELF-TEST OK" line
  2. a bad argument is a usage error (2), never 0
  3. a source that cannot be started, fails, or answers with an error body is
     NEM MERT, not an empty result
  4. a cut-off Billingo page count is NEM MERT
  5. a missing, unreadable or incomplete settings file is NEM MERT, and no source
     is called; a complete one reaches the sources with the names it holds
Hermetic: no network, no database, no vault.
"""
import copy
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
NAME = 'kiallitas-elotti-nezes.py'
SCRIPT = next(p for p in (os.path.join(HERE, '..', 'billingo', NAME), os.path.join(HERE, NAME)) if os.path.exists(p))
spec = importlib.util.spec_from_file_location('nezes', SCRIPT)
nezes = importlib.util.module_from_spec(spec)
spec.loader.exec_module(nezes)


def run(*args):
    return subprocess.run([sys.executable, '-I', SCRIPT, *args], capture_output=True, text=True, timeout=60)


class LastLook(unittest.TestCase):
    def test_self_test_passes(self):
        p = run('--self-test')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn('SELF-TEST OK', p.stdout.splitlines())

    def test_bad_arguments_are_a_usage_error(self):
        for args in ([], ['--beallitas', '/x'], ['--projekt', 'aiam'], ['--projekt', 'mas', '--id', nezes.RID],
                     ['--projekt', 'aiam', '--id', "x' OR '1'='1"], ['--proba', 'aiam', 'ch_123456']):
            p = run(*args)
            self.assertEqual(p.returncode, 2, p.stdout)
            self.assertNotIn('KIALLITHATO {"', p.stdout)

    def test_unreadable_source_is_not_empty(self):
        py = [sys.executable, '-c']
        for argv in (['/nincs/ilyen'], py + ['raise SystemExit(3)'], py + ['print("nem json")'],
                     py + ['print("[]")'], py + ["print('{\"error\": {\"code\": \"x\"}}')"]):
            with self.assertRaises(nezes.Unmeasured):
                nezes.run_json('proba', argv)
        self.assertEqual(nezes.run_json('proba', py + ["print('{\"data\": []}')"]), {'data': []})

    def test_every_billingo_page_is_read(self):
        class Pages:
            def __init__(self, total):
                self.total = total

            def billingo(self, *args):
                n = int(args[args.index('--page') + 1])
                return {'data': [nezes.Fake.doc(n)], 'total': self.total, 'last_page': 3}
        self.assertEqual([d['id'] for d in nezes.all_documents(Pages(3))], [1, 2, 3])
        with self.assertRaises(nezes.Unmeasured):
            nezes.all_documents(Pages(4))

    def test_settings_file(self):
        row = ['--projekt', 'aiam', '--id', nezes.RID]
        with tempfile.TemporaryDirectory() as d:
            called = os.path.join(d, 'hivasok.txt')
            reader = os.path.join(d, 'olvaso.sh')
            with open(reader, 'w', encoding='utf-8') as fh:
                fh.write('echo "$1" >> "$(dirname "$0")/hivasok.txt"\nexit 3\n')
            good = {'stripe_olvaso': reader, 'billingo_olvaso': reader, 'supabase_olvaso': reader,
                    'nyom': os.path.join(d, 'nyom.json'),
                    'projektek': {'aiam': {'supabase_ref': 'pelda-ref-1', 'stripe_kulcsnev': 'PELDA-KULCS-1'},
                                  'mio': {'supabase_ref': 'pelda-ref-2', 'stripe_kulcsnev': 'PELDA-KULCS-2'}}}

            def broken(change):
                c = copy.deepcopy(good)
                change(c)
                return json.dumps(c)
            texts = ['', 'nem json', '[]', '{}',
                     *(broken(lambda c, k=k: c.pop(k)) for k in good),
                     broken(lambda c: c.update(nyom='relativ.json')),
                     broken(lambda c: c.update(supabase_olvaso=os.path.join(d, 'nincs.sh'))),
                     broken(lambda c: c['projektek'].pop('mio')),
                     broken(lambda c: c['projektek']['mio'].pop('supabase_ref')),
                     broken(lambda c: c['projektek']['mio'].update(stripe_kulcsnev=' ')),
                     broken(lambda c: c['projektek']['mio'].update(supabase_ref='pelda-ref-1'))]
            f = os.path.join(d, 'beallitas.json')
            runs = [run(*row), run('--beallitas', os.path.join(d, 'nincs.json'), *row)]
            for t in texts:
                with open(f, 'w', encoding='utf-8') as fh:
                    fh.write(t)
                runs.append(run('--beallitas', f, *row))
            for p in runs:
                self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
                self.assertTrue(p.stdout.startswith('NEM MERT {'), p.stdout)
                self.assertIn('NEM_MERT_beallitas', p.stdout)
                self.assertIn('JELENTENDO', p.stdout)
            self.assertFalse(os.path.exists(called), 'a source was called without settings')

            with open(f, 'w', encoding='utf-8') as fh:
                json.dump(good, fh)
            p = run('--beallitas', f, *row)
            self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
            self.assertIn('NEM_MERT_supabase-aiam', p.stdout)
            p = run('--beallitas', f, '--proba', 'mio', 'pi_pelda01')
            self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
            self.assertIn('NEM_MERT_stripe', p.stdout)
            with open(called, encoding='utf-8') as fh:
                self.assertEqual(set(fh.read().split()), {'pelda-ref-1', 'PELDA-KULCS-2'})

            key = 'NEM_MERT_supabase-aiam'
            self.assertEqual(run('--beallitas', f, '--jelentve', 'aiam', nezes.RID, key).returncode, 0)
            self.assertIn('MAR JELENTVE', run('--beallitas', f, *row).stdout)


if __name__ == '__main__':
    unittest.main()
