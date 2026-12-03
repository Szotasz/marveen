"""Synthetic continuation contracts; model execution is replaced, never contacted.

Real Linux namespace/network/environment controls are verified separately. These
tests exercise the actual run/continue policy, filesystem, patch and slot logic.
"""
import concurrent.futures
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import glm_worker as worker
import core


def manifest(root):
    result = {}
    for path in sorted(root.rglob('*')):
        rel = str(path.relative_to(root))
        if path.is_symlink():
            result[rel] = ['link', os.readlink(path)]
        elif path.is_file():
            result[rel] = ['file', path.stat().st_mode & 0o777, hashlib.sha256(path.read_bytes()).hexdigest()]
    return result


class FakeWorker(getattr(worker, 'Worker', object)):
    """Only external execution is replaced; production policy methods stay real."""
    def _preflight(self):
        return None

    def _agent(self, run_dir, request, prompt):
        self.calls.append(prompt)
        work = Path(run_dir) / 'work'
        self.seen.append(manifest(work))
        path = work / 'calc.py'
        if request.get('parent_id'):
            if self.fail_child:
                return {'rc': 1, 'is_error': True, 'summary': 'synthetic child failure'}
            text = path.read_text()
            assert 'early = 1' in text, 'the useful parent edit must survive'
            path.write_text(text.replace('later = 0', 'later = 2'))
        else:
            path.write_text('early = 1\nlater = 0\n')
            if self.timeout_parent:
                return {'rc': 'timeout', 'is_error': True, 'summary': 'synthetic stop'}
        return {'rc': 0, 'is_error': False, 'summary': 'synthetic edit'}

    def _tests(self, run_dir, request):
        # This is deliberately a unit executor; the real executor must use bwrap.
        env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'PYTHONDONTWRITEBYTECODE': '1'}
        p = subprocess.run([sys.executable, 'checks/test_calc.py'], cwd=Path(run_dir) / 'eval',
                           env=env, capture_output=True, text=True)
        (Path(run_dir) / 'test.log').write_text(p.stdout + p.stderr)
        return {'rc': p.returncode, 'green': p.returncode == 0}


class ContinuationAcceptance(unittest.TestCase):
    def setUp(self):
        if not hasattr(worker, 'Worker'):
            self.fail('The upstream Worker API has not been implemented')
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        (self.repo / 'checks').mkdir()
        (self.repo / 'calc.py').write_text('early = 0\nlater = 0\n')
        (self.repo / 'checks/test_calc.py').write_text(
            "import runpy\ns = runpy.run_path('calc.py')\nassert s['early'] == 1\nassert s['later'] == 2\n")
        (self.repo / 'unrelated.txt').write_text('This tracked file must never be exported.')
        env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
        def git(*args):
            return subprocess.check_output(['git', '-C', str(self.repo), *args], env=env, stderr=subprocess.DEVNULL, text=True).strip()
        git('init', '-q', '-b', 'main')
        git('add', '.')
        git('-c', 'user.name=worker-test', '-c', 'user.email=worker-test@localhost', 'commit', '-qm', 'synthetic base')
        self.base = git('rev-parse', 'HEAD')
        self.runtime = self.root / 'runtime'
        self.w = FakeWorker(self.runtime, 'writer')
        self.w.calls, self.w.seen = [], []
        self.w.timeout_parent = self.w.fail_child = False

    def parent(self, timeout=False):
        self.w.timeout_parent = timeout
        result = self.w.run(repo=self.repo, base=self.base, task='Set early to 1 and later to 2.',
                            include=['calc.py', 'checks'], protect=['checks/test_calc.py'],
                            test_cmd='python3 checks/test_calc.py', reason='synthetic acceptance')
        self.assertEqual(result['exit'], 6 if timeout else 5)
        self.assertEqual(len(self.w.calls), 1)
        self.assertFalse((self.run_path(result['run_id']) / 'work/unrelated.txt').exists())
        return result['run_id']

    def run_path(self, run_id):
        return self.runtime / 'runs' / run_id

    def refused(self, run_id):
        before = len(self.w.calls)
        with self.assertRaises(Exception):
            self.w.continue_run(run_id, reason='explicit synthetic continuation')
        self.assertEqual(len(self.w.calls), before, 'refusal must precede any provider invocation')

    def test_exit5_preserves_both_edits_and_original_base_patch(self):
        parent = self.parent()
        original = manifest(self.run_path(parent))
        result = self.w.continue_run(parent, reason='fix the remaining assertion')
        self.assertEqual(result['exit'], 0)
        self.assertNotEqual(parent, result['run_id'])
        child = self.run_path(result['run_id'])
        patch = (child / 'patch.diff').read_text()
        self.assertIn('+early = 1', patch)
        self.assertIn('+later = 2', patch)
        self.assertNotIn('unrelated.txt', self.w.seen[-1])
        request = json.loads((child / 'request.json').read_text())
        self.assertEqual(request['parent_id'], parent)
        self.assertEqual(request['base_sha'], self.base)
        self.assertEqual(original, manifest(self.run_path(parent)))
        self.assertNotIn(str(self.root), self.w.calls[-1], 'raw private paths must not enter the resumed prompt')

    def test_exit6_kept_partial_edit_survives(self):
        parent = self.parent(timeout=True)
        result = self.w.continue_run(parent, reason='resume the kept partial edit')
        self.assertEqual(result['exit'], 0)
        self.assertIn('+early = 1', (self.run_path(result['run_id']) / 'patch.diff').read_text())

    def test_foreign_owner_is_refused_before_invocation(self):
        parent = self.parent()
        other = FakeWorker(self.runtime, 'other')
        other.calls, other.seen = [], []
        other.timeout_parent = other.fail_child = False
        with self.assertRaises(Exception):
            other.continue_run(parent, reason='foreign request')
        self.assertEqual(other.calls, [])

    def test_active_parent_is_refused(self):
        parent = self.parent()
        p = self.run_path(parent) / 'status.json'
        status = json.loads(p.read_text())
        status.update(state='agent', pid=os.getpid())
        p.write_text(json.dumps(status))
        self.refused(parent)

    def test_accepted_parent_is_refused(self):
        parent = self.parent()
        self.w.accept(parent, 'n', 'final decision')
        self.refused(parent)

    def test_duplicate_and_child_chain_are_refused(self):
        parent = self.parent()
        child = self.w.continue_run(parent, reason='the one allowed continuation')['run_id']
        self.refused(parent)
        self.refused(child)

    def test_protected_kept_test_is_bound_to_original_base(self):
        parent = self.parent()
        p = self.run_path(parent) / 'work/checks/test_calc.py'
        p.write_text('pass\n')
        self.refused(parent)

    def test_tampered_pristine_original_is_refused(self):
        parent = self.parent()
        p = self.run_path(parent) / 'outgoing/tree/checks/test_calc.py'
        p.write_text('pass\n')
        self.refused(parent)

    def test_mutable_repo_checkout_cannot_replace_original_protected_test(self):
        parent = self.parent()
        (self.repo / 'checks/test_calc.py').write_text('raise RuntimeError("wrong working copy")\n')
        result = self.w.continue_run(parent, reason='use the fixed original commit')
        self.assertEqual(result['exit'], 0)

    def test_added_secret_symlink_and_binary_each_stop_before_invocation(self):
        for kind in ['secret', 'symlink', 'binary']:
            with self.subTest(kind=kind):
                # Each separate parent has an independent one-child claim.
                self.w.calls.clear()
                parent = self.parent()
                p = self.run_path(parent) / 'work/checks/extra.py'
                if kind == 'secret':
                    p.write_text('Bearer' + ' ' + 'AbC1234' * 4)
                elif kind == 'symlink':
                    p.symlink_to(self.repo / 'calc.py')
                else:
                    p.write_bytes(b'\x00\xff')
                self.refused(parent)

    def test_changed_include_policy_is_refused(self):
        parent = self.parent()
        p = self.run_path(parent) / 'request.json'
        request = json.loads(p.read_text())
        request['include'] = []
        p.write_text(json.dumps(request))
        self.refused(parent)

    def test_malformed_and_symlinked_run_paths_are_refused(self):
        parent = self.parent()
        for value in ['../bad', '/absolute', '', 'bad/name']:
            self.refused(value)
        original = self.run_path(parent)
        saved = self.runtime / 'saved-parent'
        original.rename(saved)
        original.symlink_to(saved, target_is_directory=True)
        self.refused(parent)

    def test_concurrent_continuations_create_at_most_one_child(self):
        parent = self.parent()
        def attempt(_):
            try:
                return self.w.continue_run(parent, reason='one concurrent request')
            except Exception:
                return None
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(attempt, range(2)))
        successful = [r for r in results if r is not None]
        self.assertEqual(len(successful), 1)
        self.assertEqual(successful[0]['exit'], 0)
        self.assertEqual(len(self.w.calls), 2)

    def test_child_failure_preserves_parent_and_releases_slots(self):
        parent = self.parent()
        original = manifest(self.run_path(parent))
        self.w.fail_child = True
        result = self.w.continue_run(parent, reason='explicit failing child')
        self.assertEqual(result['exit'], 6)
        self.assertEqual(original, manifest(self.run_path(parent)))
        self.refused(parent)
        self.refused(result['run_id'])
        # A fresh ordinary run must acquire the released slots.
        self.w.calls.clear()
        self.parent()

    def test_unsupported_isolation_stops_before_provider_invocation(self):
        self.w._preflight = lambda: worker.Worker._preflight(self.w)
        with mock.patch.object(sys, 'platform', 'unsupported-platform'):
            result = self.w.run(repo=self.repo, base=self.base, task='synthetic task',
                                include=['calc.py'], protect=[], test_cmd=None, reason='isolation negative')
        self.assertEqual(result['exit'], 2)
        self.assertEqual(self.w.calls, [])


class ContainmentAcceptance(unittest.TestCase):
    def test_redaction_does_not_follow_attacker_temporary_symlink(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = root / 'run'
            (run / 'work').mkdir(parents=True)
            key = 'synthetic' + '-' + 'k' * 40
            data = run / 'work/message.txt'
            data.write_text('before ' + key + ' after')
            outside = root / 'outside.txt'
            outside.write_text('UNCHANGED')
            (run / 'work/message.txt.redacting').symlink_to(outside)
            core.contain(str(run), key)
            self.assertEqual(outside.read_text(), 'UNCHANGED')
            self.assertNotIn(key, data.read_text())


if __name__ == '__main__':
    unittest.main()
