"""Protected controls for the leader-approved second R1 correction phase."""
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
from worker_errors import WorkerError
from worker_run import Worker
import worker_exec


def git(repo, *args):
    env = {k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
    return subprocess.check_output(['git', '-C', str(repo), *args], env=env,
                                   stderr=subprocess.DEVNULL, text=True).strip()


class FixedBaseExport(unittest.TestCase):
    def test_commit_and_blob_replacement_refs_do_not_substitute_the_original(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo, base = make_repo(root)
            original = (repo / 'checks/test_calc.py').read_bytes()
            original_blob = git(repo, 'rev-parse', base + ':checks/test_calc.py')
            worker = ScriptedWorker(root / 'runtime', 'tester')

            def assert_original():
                result = start(worker, repo, base)
                self.assertEqual(result['exit'], 0)
                path = worker.store.root / 'runs' / result['run_id'] / 'outgoing/tree/checks/test_calc.py'
                self.assertEqual(path.read_bytes(), original)
                self.assertEqual(result['base_sha'], base)

            assert_original()  # positive instrument control, before replacement
            altered = b'pass\n#' + b'x' * (len(original)-6)
            self.assertEqual(len(altered), len(original))
            (repo / 'checks/test_calc.py').write_bytes(altered)
            git(repo, 'add', '.')
            git(repo, '-c', 'user.name=worker-test', '-c', 'user.email=worker-test@localhost',
                'commit', '-qm', 'synthetic replacement')
            replacement = git(repo, 'rev-parse', 'HEAD')
            replacement_blob = git(repo, 'rev-parse', 'HEAD:checks/test_calc.py')
            git(repo, 'replace', base, replacement)
            assert_original()
            git(repo, 'replace', '-d', base)
            git(repo, 'replace', original_blob, replacement_blob)
            assert_original()


class SafeDiagnostics(unittest.TestCase):
    def test_exported_credential_names_are_not_echoed_in_results_or_status(self):
        key = '0f' * 16 + '.' + 'aB' * 8
        for kind in ('regular', 'symlink', 'denied_suffix'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                repo, _ = make_repo(root)
                (repo / 'src').mkdir()
                path = repo / 'src' / (key + ('.key' if kind == 'denied_suffix' else '.txt'))
                if kind == 'symlink':
                    path.symlink_to('../calc.py')
                else:
                    path.write_text('ordinary text\n')
                git(repo, 'add', '.')
                git(repo, '-c', 'user.name=worker-test', '-c', 'user.email=worker-test@localhost',
                    'commit', '-qm', 'synthetic name')
                worker = ScriptedWorker(root / 'runtime', 'tester')
                result = start(worker, repo, git(repo, 'rev-parse', 'HEAD'), include=['src'], protect=[])
                self.assertNotEqual(result['exit'], 0)
                self.assertEqual(worker.calls, [])
                status = worker.status(result['run_id'])
                self.assertNotIn(key, json.dumps(result))
                self.assertNotIn(key, json.dumps(status))
                self.assertNotIn(str(repo), json.dumps(result))

    def test_retained_tree_refusal_does_not_echo_the_credential_name(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo, base = make_repo(root)
            worker = ScriptedWorker(root / 'runtime', 'tester')
            worker.edit = lambda work, request: ((work / 'calc.py').write_text('early = 1\nlater = 0\n'),
                                                 {'rc':0, 'is_error':False})[1]
            parent = start(worker, repo, base)
            self.assertEqual(parent['exit'], 5)
            key = '0f' * 16 + '.' + 'aB' * 8
            path = worker.store.root / 'runs' / parent['run_id'] / 'work' / (key + '.txt')
            path.write_text('ordinary text')
            before = len(worker.calls)
            with self.assertRaises(WorkerError) as refusal:
                worker.continue_run(parent['run_id'], reason='manual invalid-input control')
            self.assertNotIn(key, str(refusal.exception))
            self.assertEqual(len(worker.calls), before)


class DependencyMountRefusal(unittest.TestCase):
    def test_public_run_refuses_external_dependencies_before_any_invocation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo, base = make_repo(root)
            deps = root / 'dependencies'
            deps.mkdir()
            worker = ScriptedWorker(root / 'runtime', 'tester')
            with self.assertRaises(WorkerError):
                start(worker, repo, base, node_modules=str(deps))
            self.assertEqual(worker.calls, [])
            self.assertEqual(start(worker, repo, base)['exit'], 0)  # allowed no-mount case

    def test_direct_executor_paths_refuse_mount_before_launch_or_key_read(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = root / 'run'
            (run / 'eval').mkdir(parents=True)
            (run / 'work').mkdir()
            deps = root / 'dependencies'
            deps.mkdir()
            worker = Worker(root / 'runtime', 'tester')
            with mock.patch.object(worker_exec, '_run_bounded', return_value=(0, False, True)) as launch, \
                 mock.patch.object(worker_exec.ZaiProvider, 'key', side_effect=AssertionError('must not read key')) as load:
                for point in ('agent', 'agent_process', 'tests'):
                    with self.subTest(point=point), self.assertRaises(WorkerError):
                        if point == 'agent':
                            worker._agent(run, {'model':'glm-5.4', 'budget_min':1, 'node_modules':str(deps)}, 'ordinary task')
                        elif point == 'agent_process':
                            worker._agent_process(run, run / 'work', 'glm-5.4', 5, str(deps),
                                                  'ordinary task', 'synthetic-' + 'Q7' * 24, '/tmp/synthetic-proxy')
                        else:
                            worker._tests(run, {'test_cmd':'true', 'test_timeout_min':1, 'node_modules':str(deps)})
                launch.assert_not_called()
                load.assert_not_called()
