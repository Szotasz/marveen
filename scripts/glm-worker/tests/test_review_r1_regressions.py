"""Synthetic controls for the three independently reproduced R1 defects."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(HERE), str(HERE / 'tests')]
from _worker_fixtures import ScriptedWorker, make_repo, start
from worker_errors import Rejected, SetupError, WorkerError
from worker_gate import Gate, GateBroken
import worker_exec


class GateAlternatives(unittest.TestCase):
    def test_public_gate_rejects_all_alternatives_and_embedded_forms(self):
        probes = ('gh' + 'p_' + 'Z9' * 20, 'github_' + 'pat_' + 'A1' * 15,
                  'AK' + 'IA' + 'Q2' * 8, 'AS' + 'IA' + 'Q2' * 8)
        gate = Gate()
        for index, probe in enumerate(probes):
            for prefix in ('', 'backup_', 'value-', 'key='):
                with self.subTest(alternative=index, prefix=prefix):
                    self.assertTrue(gate.text(prefix + probe, 'synthetic input'))
                    self.assertTrue(gate.blob((prefix + probe).encode(), 'synthetic input'))
        self.assertEqual(gate.text('ordinary implementation note', 'positive input'), [])
        self.assertEqual(gate.self_control(), [])

    def test_startup_control_detects_a_broken_public_text_gate(self):
        with mock.patch.object(Gate, 'text', return_value=[]):
            with self.assertRaises(GateBroken):
                Gate()


class AcceptanceEligibility(unittest.TestCase):
    def test_unreproduced_or_unevaluated_patch_cannot_be_accepted(self):
        for point, error, expected in (('_reproduce', Rejected('synthetic reproduction failure'), 3),
                                       ('_tests', SetupError('synthetic unavailable evaluator'), 2)):
            with self.subTest(point=point), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                repo, base = make_repo(root)
                worker = ScriptedWorker(root / 'runtime', 'tester')
                with mock.patch.object(worker, point, side_effect=error):
                    result = start(worker, repo, base)
                self.assertEqual(result['exit'], expected)
                self.assertIsNone(result['patch'])
                with self.assertRaises(WorkerError):
                    worker.accept(result['run_id'], 'y', 'must refuse')
                self.assertEqual(worker.accept(result['run_id'], 'n', 'rejected')['decision'], 'n')

    def test_verified_zero_and_five_still_allow_a_final_yes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo, base = make_repo(root)
            worker = ScriptedWorker(root / 'runtime', 'tester')
            for failed in (False, True):
                if failed:
                    worker.edit = lambda work, request: ((work / 'calc.py').write_text('early = 1\nlater = 0\n'),
                                                         {'rc': 0, 'is_error': False})[1]
                result = start(worker, repo, base)
                self.assertEqual(result['exit'], 5 if failed else 0)
                self.assertEqual(worker.accept(result['run_id'], 'y', 'verified patch')['decision'], 'y')


def open_fds():
    result = set()
    for path in Path('/proc/self/fd').iterdir():
        try:
            os.fstat(int(path.name))
        except OSError:
            continue
        result.add(int(path.name))
    return result


class ExecutorFailureCleanup(unittest.TestCase):
    def test_evaluator_and_preflight_release_logs_on_setup_failure(self):
        for operation in ('_tests', '_preflight'):
            for fault in ('second_log', 'popen'):
                with self.subTest(operation=operation, fault=fault), tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    run = root / 'run'
                    (run / 'eval').mkdir(parents=True)
                    # The concrete Worker uses the actual preflight; the test
                    # injects failure before any program starts.
                    from worker_run import Worker
                    worker = Worker(root / 'runtime', 'tester')
                    before = open_fds()
                    real_log = worker_exec._CappedLog
                    calls = 0

                    def logs(*args, **kwargs):
                        nonlocal calls
                        calls += 1
                        if calls == 2:
                            raise OSError('synthetic second log failure')
                        return real_log(*args, **kwargs)

                    target, attr = ((worker_exec, '_CappedLog') if fault == 'second_log'
                                    else (worker_exec.subprocess, 'Popen'))
                    try:
                        with mock.patch.object(target, attr, side_effect=logs if fault == 'second_log' else OSError('synthetic spawn failure')):
                            with self.assertRaises(SetupError):
                                if operation == '_tests':
                                    worker._tests(run, {'test_cmd': 'true', 'test_timeout_min': 1})
                                else:
                                    worker._preflight()
                        self.assertEqual(len(open_fds() - before), 0)
                    finally:
                        for fd in open_fds() - before:
                            os.close(fd)

    def test_agent_setup_failures_release_every_acquired_descriptor(self):
        for fault in ('second_log', 'pipe', 'write', 'temporary_file', 'popen'):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                run = root / 'run'
                (run / 'work').mkdir(parents=True)
                worker = ScriptedWorker(root / 'runtime', 'tester')
                key = 'synthetic-' + 'Q7' * 24
                before = open_fds()
                real_log = worker_exec._CappedLog
                log_count = 0

                def logs(*args, **kwargs):
                    nonlocal log_count
                    log_count += 1
                    if log_count == 2:
                        raise OSError('synthetic second log failure')
                    return real_log(*args, **kwargs)

                target, replacement = {
                    'second_log': (worker_exec, '_CappedLog'),
                    'pipe': (worker_exec.os, 'pipe'),
                    'write': (worker_exec.os, 'write'),
                    'temporary_file': (worker_exec.tempfile, 'TemporaryFile'),
                    'popen': (worker_exec.subprocess, 'Popen'),
                }[fault]
                containment_fd_counts = []
                real_contain = worker_exec.core.contain

                def contain(*args):
                    containment_fd_counts.append(len(open_fds() - before))
                    return real_contain(*args)

                try:
                    with mock.patch.object(worker_exec.core, 'contain', side_effect=contain), \
                         mock.patch.object(target, replacement, side_effect=logs if fault == 'second_log' else OSError('synthetic setup failure')):
                        with self.assertRaises(SetupError):
                            worker._agent_process(run, run / 'work', 'glm-5.4', 5, None,
                                                  'ordinary task', key, '/tmp/synthetic-proxy')
                    leaked = open_fds() - before
                    self.assertEqual(len(leaked), 0, 'setup failure left acquired descriptors open')
                    self.assertEqual(containment_fd_counts, [0], 'containment follows resource cleanup even on setup failure')
                finally:
                    # The red baseline may leak: close only descriptors created
                    # during this invocation so no synthetic key survives it.
                    for fd in open_fds() - before:
                        os.close(fd)
