"""Gate and output-policy controls at run level: what may leave, what the agent may change,
what is recorded when execution misbehaves, and the single-continuation admission rules."""
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / 'tests'))
import worker_run  # noqa: E402
from _worker_fixtures import TASK, ScriptedWorker, make_repo, start  # noqa: E402
from worker_errors import AlreadyDecided, Busy, GateRefused, InvalidRequest, NotFound, WorkerError  # noqa: E402
from worker_gate import FAMILIES, PROSE, BrokenGate, Gate, GateBroken  # noqa: E402

OK = {'rc': 0, 'is_error': False, 'summary': 'synthetic edit'}
BEARER = 'Bea' + 'rer ' + 'q7' * 16  # assembled at runtime like the gate's own probes


def editing(*writes, result=OK):
    """An agent that writes (relative path, bytes or text) entries, then answers `result`."""
    def edit(work, request):
        for rel, data in writes:
            path = work / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data if isinstance(data, bytes) else data.encode())
        return result
    return edit


class CountingWorker(ScriptedWorker):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.test_calls = 0

    def _tests(self, run_dir, request):
        self.test_calls += 1
        return super()._tests(run_dir, request)


class GateControls(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo, self.base = make_repo(self.root)
        self.worker = CountingWorker(self.root / 'runtime', 'writer')

    def test_gate_proves_itself_and_refuses_each_family_without_naming_the_match(self):
        gate = Gate()
        self.assertEqual(gate.self_control(), [])
        for name, _, _, probe in FAMILIES:
            findings = gate.text('token ' + probe + '\n', 'task')
            self.assertEqual([f.split(': ')[1].split(' ')[0] for f in findings], [name], name)
            self.assertTrue(all(f.startswith('task: ') for f in findings) and probe not in ' '.join(findings))
        for sample in PROSE:
            self.assertEqual(gate.text(sample, 'task'), [], 'ordinary prose and code pass')
        self.assertIn('x: binary content', gate.blob(b'a\x00b', 'x'))
        self.assertTrue(any('not UTF-8 text' in f for f in gate.blob(b'\xff\xfe', 'x')))
        self.assertEqual(gate.blob(b'abc', 'x', cap=2), ['x: over the size cap'])
        self.assertEqual(BrokenGate('why').text('anything', 'x'), ['x: outgoing gate unavailable: why'])
        with mock.patch.object(Gate, 'self_control', return_value=['family: control failed']):
            with self.assertRaises(GateBroken):
                Gate()

    def test_broken_gate_refuses_everything_before_a_run_exists(self):
        with mock.patch.object(worker_run, 'Gate', side_effect=GateBroken('synthetic self-control failure')):
            with self.assertRaises(GateRefused) as caught:
                start(self.worker, self.repo, self.base)
        self.assertIn('outgoing gate unavailable', str(caught.exception))
        self.assertEqual((self.worker.calls, self.worker.test_calls), ([], 0))
        self.assertEqual(sorted((self.root / 'runtime' / 'runs').iterdir()), [], 'a refusing gate clears no content and creates no run')

    def test_secret_shape_or_local_path_in_the_request_is_refused_before_a_run_exists(self):
        for change in ({'task': 'use ' + BEARER}, {'task': f'look at {self.repo}/calc.py'}, {'task': f'data lives in {self.root}/runtime'},
                       {'base': 'abc123'}, {'task': '   '}, {'protect': ['../x']}, {'include': 'calc.py'}, {'reason': 'x' * 501}):
            with self.subTest(change=list(change)):
                change = dict(change)
                with self.assertRaises(WorkerError):
                    start(self.worker, self.repo, change.pop('base', self.base), **change)
        self.assertEqual(sorted((self.root / 'runtime' / 'runs').iterdir()), [])
        self.assertEqual(self.worker.calls, [])

    def test_missing_test_command_is_a_recorded_setup_error(self):
        result = start(self.worker, self.repo, self.base, test_cmd=None)
        self.assertEqual((result['exit'], result['outcome']), (2, 'setup-error'))
        self.assertIn('test command is required', result['why'])
        self.assertEqual(self.worker.calls, [], 'the agent never starts without checks')
        self.assertEqual(self.worker.status(result['run_id'])['exit'], 2)


class OutputPolicyControls(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo, self.base = make_repo(self.root)
        self.worker = CountingWorker(self.root / 'runtime', 'writer')

    def run_dir(self, result) -> Path:
        return self.root / 'runtime' / 'runs' / result['run_id']

    def test_interpreter_caches_are_counted_as_transients_and_never_exported(self):
        cache = b'\x00\x00\xffcached bytecode'
        self.worker.edit = editing(('calc.py', 'early = 1\nlater = 2\n'), ('__pycache__/calc.cpython-314.pyc', cache),
                                   ('checks/__pycache__/test_calc.cpython-314.pyc', cache))
        result = start(self.worker, self.repo, self.base)
        self.assertEqual(result['exit'], 0, result)
        self.assertEqual(result['changed'], ['calc.py'])
        self.assertNotIn('.pyc', (self.run_dir(result) / 'patch.diff').read_text())
        self.assertFalse((self.run_dir(result) / 'eval' / '__pycache__').exists())

    def test_cache_directories_may_hold_nothing_but_bytecode(self):
        self.worker.edit = editing(('calc.py', 'early = 1\nlater = 2\n'), ('__pycache__/notes.txt', 'ordinary text\n'))
        self.assertEqual(start(self.worker, self.repo, self.base)['exit'], 3)

    def test_secret_output_is_a_gate_refusal_and_policy_breaks_are_rejections(self):
        cases = {
            'secret': (editing(('calc.py', 'early = 1\nlater = 2\n'), ('tok.py', BEARER + '\n')), 4),
            'protected': (editing(('checks/test_calc.py', 'pass\n')), 3),
            'outside': (editing(('notes.txt', 'scratch\n')), 3),
            'env': (editing(('.env.local', 'A=1\n')), 3),
            'key-name': (editing(('id_ed25519', 'not really a key\n')), 3),
            'symlink': (lambda work, request: ((work / 'link.py').symlink_to(work / 'calc.py'), OK)[1], 3),
            'binary': (editing(('blob.bin', b'\x00\xff')), 3),
        }
        for name, (edit, expected) in cases.items():
            with self.subTest(case=name):
                self.worker.edit, self.worker.test_calls = edit, 0
                result = start(self.worker, self.repo, self.base)
                self.assertEqual((result['exit'], result['outcome']), (expected, 'gate-refused' if expected == 4 else 'rejected'))
                self.assertFalse((self.run_dir(result) / 'patch.diff').exists())
                self.assertEqual(self.worker.test_calls, 0, 'refused output is never evaluated')

    def test_unchanged_or_malformed_agent_results_are_the_native_error_and_never_skip_the_checks(self):
        cases = [editing(result=None), editing(result={}), editing(result={'rc': 0, 'is_error': False}),
                 editing(result={'rc': True, 'is_error': False, 'summary': 'x'}), editing(result={'rc': 0, 'is_error': 0, 'summary': 'x'}),
                 editing(result={'rc': 'timeout', 'is_error': True, 'summary': 'x'}), editing(result=[1, 2])]
        for index, edit in enumerate(cases):
            with self.subTest(case=index):
                self.worker.edit, self.worker.test_calls = edit, 0
                result = start(self.worker, self.repo, self.base)
                self.assertEqual((result['exit'], result['outcome']), (6, 'stopped'))
                self.assertEqual(self.worker.test_calls, 0)

    def test_no_change_is_exit_six_and_a_failing_check_is_exit_five(self):
        self.worker.edit = editing()
        unchanged = start(self.worker, self.repo, self.base)
        self.assertEqual((unchanged['exit'], unchanged['why']), (6, 'the agent changed nothing'))
        self.worker.edit = editing(('calc.py', 'early = 1\nlater = 0\n'))
        failed = start(self.worker, self.repo, self.base)
        self.assertEqual((failed['exit'], failed['tests']['rc']), (5, 1))
        self.assertTrue((self.run_dir(failed) / 'patch.diff').is_file(), 'a failed run keeps its patch for review or continuation')

    def test_malformed_evaluator_results_are_not_green(self):
        for answer in ({'green': True}, {'rc': 0}, {'rc': 0, 'green': 1}, {'rc': 1, 'green': True}, None):
            with self.subTest(answer=answer):
                with mock.patch.object(self.worker, '_tests', return_value=answer):
                    result = start(self.worker, self.repo, self.base)
                self.assertEqual((result['exit'], result['tests']['green']), (5, False))

    def test_unexpected_exception_text_never_reaches_a_record(self):
        def broken(work, request):
            raise RuntimeError('the token is ' + BEARER)
        self.worker.edit = broken
        result = start(self.worker, self.repo, self.base)
        self.assertEqual((result['exit'], result['outcome']), (2, 'setup-error'))
        self.assertIn('RuntimeError', result['why'])
        for path in self.run_dir(result).rglob('*'):
            if path.is_file():
                self.assertNotIn(BEARER.encode(), path.read_bytes(), path.name)
        self.worker.edit = None
        self.assertEqual(start(self.worker, self.repo, self.base)['exit'], 0, 'slots are released by the failure')

    def test_summary_is_bounded_and_withheld_when_it_fails_the_gate(self):
        for summary, expected in ((BEARER, worker_run.WITHHELD), (f'see {self.root}/runtime for details', worker_run.WITHHELD),
                                  ('x' * 5000, 'x' * 2000), ('\x1b[31mred\x1b[0m and\ttab', '[31mred[0m and\ttab')):
            with self.subTest(summary=summary[:12]):
                self.worker.edit = editing(('calc.py', 'early = 1\nlater = 2\n'), result={**OK, 'summary': summary})
                self.assertEqual(start(self.worker, self.repo, self.base)['summary'], expected)

    def test_prompt_holds_task_policy_and_checks_but_no_local_path(self):
        start(self.worker, self.repo, self.base)
        prompt = self.worker.calls[0]
        self.assertIn(TASK, prompt)
        self.assertIn('calc.py, checks', prompt)
        self.assertIn('checks/test_calc.py', prompt)
        self.assertIn('`python3 checks/test_calc.py`', prompt)
        self.assertNotIn(str(self.root), prompt)
        self.assertNotIn('unrelated.txt', prompt)

    def test_private_test_commands_are_not_repeated_to_the_model(self):
        result = start(self.worker, self.repo, self.base, test_cmd='python3 /home/someone/checks/test.py')
        self.assertEqual(result['exit'], 0, 'the request itself is valid')
        self.assertNotIn('/home/someone', self.worker.calls[0])
        self.assertIn('The operator runs the checks after you finish', self.worker.calls[0])


class AdmissionControls(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo, self.base = make_repo(self.root)
        self.worker = ScriptedWorker(self.root / 'runtime', 'writer')
        self.worker.edit = lambda work, request: ((work / 'calc.py').write_text('early = 1\nlater = 0\n'), OK)[1]
        self.parent = start(self.worker, self.repo, self.base)['run_id']
        self.worker.edit = None

    def test_busy_does_not_consume_the_single_continuation(self):
        with mock.patch.object(self.worker.slots, 'hold', side_effect=Busy('held')):
            for _ in range(2):
                with self.assertRaises(Busy):
                    self.worker.continue_run(self.parent, 'again')
        self.assertEqual(self.worker.continue_run(self.parent, 'now')['exit'], 0)

    def test_accept_is_final_append_only_and_leaves_the_request_untouched(self):
        run_dir = self.root / 'runtime' / 'runs' / self.parent
        before = (run_dir / 'request.json').read_bytes()
        self.assertEqual(self.worker.accept(self.parent, 'Y', 'reviewed the patch')['decision'], 'y')
        self.assertEqual((run_dir / 'request.json').read_bytes(), before)
        self.assertEqual(len((run_dir / 'decisions.jsonl').read_text().splitlines()), 1)
        with self.assertRaises(AlreadyDecided):
            self.worker.accept(self.parent, 'n', 'changed my mind')
        with self.assertRaises(InvalidRequest):
            self.worker.accept(self.parent, 'maybe', '')
        with self.assertRaises(InvalidRequest):
            self.worker.accept(self.parent, 'n', 'x' * 4001)
        with self.assertRaises(AlreadyDecided):
            self.worker.continue_run(self.parent, 'late')
        self.assertEqual(len((run_dir / 'decisions.jsonl').read_text().splitlines()), 1, 'the decision record is append-only')
        self.assertEqual(self.worker.status(self.parent)['decided']['decision'], 'y')

    def test_accept_needs_a_terminal_same_owner_run_and_a_patch_to_say_yes(self):
        self.worker.edit = editing()
        empty = start(self.worker, self.repo, self.base)['run_id']
        with self.assertRaises(InvalidRequest):
            self.worker.accept(empty, 'y', '')
        self.assertEqual(self.worker.accept(empty, 'n', 'nothing to take')['decision'], 'n')
        other = ScriptedWorker(self.root / 'runtime', 'other')
        with self.assertRaises(NotFound):
            other.accept(self.parent, 'y', '')
        with self.assertRaises(NotFound):
            other.status(self.parent)
        with self.assertRaises(InvalidRequest):
            self.worker.status('../' + self.parent)

    def test_status_shows_state_decision_and_continuation(self):
        first = self.worker.status(self.parent)
        self.assertEqual((first['state'], first['exit'], first['decided'], first['continued_by']), ('done', 5, None, None))
        child = self.worker.continue_run(self.parent, 'finish it')['run_id']
        second = self.worker.status(self.parent)
        self.assertEqual((second['continued_by'], second['decided']), (child, None))
        self.assertEqual(self.worker.status(child)['parent_id'], self.parent)
        request = json.loads((self.root / 'runtime' / 'runs' / child / 'request.json').read_text())
        self.assertEqual((request['parent_id'], request['base_sha']), (self.parent, self.base))
        self.assertEqual(request['resumed']['calc.py'][2], hashlib.sha256(b'early = 1\nlater = 0\n').hexdigest(), 'the resumed manifest is the retained work')
        self.assertEqual(request['continued_from'], {'run_id': self.parent, 'exit': 5})

    def test_continuation_prompt_is_the_original_prompt_plus_codes_and_counts(self):
        child_prompt_count = len(self.worker.calls)
        self.worker.continue_run(self.parent, 'finish it')
        parent_prompt, child_prompt = self.worker.calls[child_prompt_count - 1], self.worker.calls[-1]
        self.assertTrue(child_prompt.startswith(parent_prompt + '\n'))
        earlier = child_prompt[len(parent_prompt) + 1:]
        self.assertIn('Its checks exited with code 1.', earlier)
        self.assertIn('Files it changed: 1.', earlier)
        for forbidden in (str(self.root), 'calc.py', 'Traceback', 'AssertionError', 'test.log', 'synthetic'):
            self.assertNotIn(forbidden, earlier)
        self.assertEqual(earlier, worker_run.EARLIER_FAILED + '- Its checks exited with code 1.\n- Files it changed: 1.\n')

    def test_stopped_run_gets_the_constant_explanation(self):
        self.worker.edit = lambda work, request: ((work / 'calc.py').write_text('early = 1\nlater = 0\n'),
                                                  {'rc': 'timeout', 'is_error': True, 'summary': 'x'})[1]
        stopped = start(self.worker, self.repo, self.base)['run_id']
        self.worker.edit = None
        self.worker.continue_run(stopped, 'resume')
        self.assertTrue(self.worker.calls[-1].endswith('\n' + worker_run.EARLIER_STOPPED))


if __name__ == '__main__':
    unittest.main()
