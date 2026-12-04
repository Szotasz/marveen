"""Synthetic exact-key controls across path components, without provider access."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(HERE), str(HERE / 'tests')]
from _worker_fixtures import ScriptedWorker, make_repo, start
from worker_exec import Executor
from worker_provider import KeySource, load_key


class ExactKeyPaths(unittest.TestCase):
    def test_slash_key_in_content_and_name_never_reaches_egress_or_diagnostics(self):
        self._refusal(True)

    def test_slash_key_only_across_name_components_is_refused_before_egress(self):
        self._refusal(False)

    def _refusal(self, content):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            repo, _ = make_repo(root)
            key = 'Q7' * 8 + '/' + 'R8' * 8
            keyfile = root / 'key'
            keyfile.write_text(key)
            keyfile.chmod(0o600)
            source = KeySource(keyfile)
            self.assertTrue(load_key(source) == key, 'supported opaque key must load')
            path = repo / 'src' / (key + '.txt')
            path.parent.mkdir(parents=True)
            path.write_text(key if content else 'ordinary implementation note')
            env = {k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
            subprocess.run(['git', '-C', str(repo), 'add', '.'], env=env, check=True, capture_output=True)
            subprocess.run(['git', '-C', str(repo), '-c', 'user.name=worker-test', '-c',
                            'user.email=worker-test@localhost', 'commit', '-qm', 'synthetic input'],
                           env=env, check=True, capture_output=True)
            base = subprocess.check_output(['git', '-C', str(repo), 'rev-parse', 'HEAD'], env=env, text=True).strip()
            worker = ScriptedWorker(root / 'runtime', 'tester', source)
            worker._agent = Executor._agent.__get__(worker)
            with mock.patch.object(worker, '_egress', side_effect=AssertionError('unexpected egress')) as egress:
                result = start(worker, repo, base, include=['src'], protect=[])
            self.assertEqual(egress.call_count, 0)
            self.assertEqual(result['exit'], 4)
            self.assertFalse(key in json.dumps(result), 'returned metadata must withhold the exact key')
            status = (worker.store.root / 'runs' / result['run_id'] / 'status.json').read_text()
            self.assertFalse(key in status, 'persisted status must withhold the exact key')

    def test_normal_names_and_content_allow_supported_slash_key(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            repo, base = make_repo(root)
            key = 'Q7' * 8 + '/' + 'R8' * 8
            keyfile = root / 'key'
            keyfile.write_text(key)
            keyfile.chmod(0o600)
            source = KeySource(keyfile)
            self.assertTrue(load_key(source) == key)
            worker = ScriptedWorker(root / 'runtime', 'tester', source)
            worker._agent = Executor._agent.__get__(worker)

            def execute(run, work, *args):
                (work / 'calc.py').write_text('early = 1\nlater = 2\n')
                (run / 'agent.jsonl').write_text(json.dumps({'type': 'result', 'is_error': False,
                                                            'result': 'synthetic edit'}) + '\n')
                return None, 0, False, True

            with mock.patch.object(worker, '_egress') as egress, \
                 mock.patch.object(worker, '_agent_process', side_effect=execute) as process:
                egress.return_value.__enter__.return_value = (type('Egress', (), {'refused': {}})(), 'synthetic-socket')
                result = start(worker, repo, base)
            self.assertEqual(result['exit'], 0)
            self.assertEqual(egress.call_count, 1)
            self.assertEqual(process.call_count, 1)
            self.assertFalse(key in json.dumps(result))
