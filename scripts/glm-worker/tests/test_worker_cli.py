"""CLI controls: argument surface, key configuration, identity, data directory, exit statuses and safe errors."""
import contextlib
import io
import json
import os
import secrets
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / 'tests'))
import glm_worker  # noqa: E402
from _worker_fixtures import TASK, TEST_CMD, ScriptedWorker, make_repo  # noqa: E402
from worker_errors import Busy  # noqa: E402

KEY = 'synthetic-' + secrets.token_hex(24)
UNKNOWN = '20200101T000000Z-0123456789abcdef'


def partial(work, request):
    (work / 'calc.py').write_text('early = 1\nlater = 0\n')
    return {'rc': 0, 'is_error': False, 'summary': 'synthetic partial edit'}


class CliControls(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo, self.base = make_repo(self.root)
        self.home = self.root / 'home'
        self.home.mkdir()
        self.key_file = self.root / 'the-key'
        self.key_file.write_text(KEY + '\n')
        self.key_file.chmod(0o600)
        self.environ = {'HOME': str(self.home), 'PATH': os.environ.get('PATH', '/usr/bin:/bin')}
        self.data = self.root / 'state'
        self.edit = None
        patcher = mock.patch.object(glm_worker, 'Worker', lambda *args, **kwargs: ScriptedWorker(*args, edit=self.edit, **kwargs))
        patcher.start()
        self.addCleanup(patcher.stop)

    def invoke(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = glm_worker.main(list(argv), environ=dict(self.environ), stream=out)
            except SystemExit as done:  # argparse
                code = done.code
        self.assertNotIn(KEY, out.getvalue() + err.getvalue(), 'no output ever carries the key')
        return code, out.getvalue(), err.getvalue()

    def run_args(self, *extra, data=None):
        return ['run', '--repo', str(self.repo), '--base', self.base, '--task', TASK, '--include', 'calc.py', '--include', 'checks',
                '--protect', 'checks/test_calc.py', '--test-cmd', TEST_CMD, '--reason', 'cli control', '--agent', 'writer',
                '--data-dir', str(data or self.data), '--key-file', str(self.key_file), *extra]

    def common(self, command, *extra, data=None):
        return [command, '--agent', 'writer', '--data-dir', str(data or self.data), *extra]

    def test_run_continue_status_accept_round_trip(self):
        self.edit = partial
        code, out, err = self.invoke(*self.run_args())
        self.assertEqual((code, err), (5, ''), 'an execution answers with the exit status of its run')
        first = json.loads(out)
        self.assertEqual((first['exit'], first['parent_id']), (5, None))
        code, out, _ = self.invoke(*self.common('status', first['run_id']))
        self.assertEqual((code, json.loads(out)['exit'], json.loads(out)['decided']), (0, 5, None), 'status itself exits 0')
        self.edit = None
        code, out, _ = self.invoke(*self.common('continue', first['run_id'], '--reason', 'finish it', '--key-file', str(self.key_file)))
        self.assertEqual(code, 0, out)
        child = json.loads(out)
        self.assertEqual(child['parent_id'], first['run_id'])
        code, out, _ = self.invoke(*self.common('accept', child['run_id'], 'y', '--note', 'reviewed the patch'))
        self.assertEqual((code, json.loads(out)['decision']), (0, 'y'))
        code, out, _ = self.invoke(*self.common('status', child['run_id']))
        self.assertEqual((json.loads(out)['decided']['decision'], json.loads(out)['decided']['note']), ('y', 'reviewed the patch'))
        code, out, _ = self.invoke(*self.common('status', first['run_id']))
        self.assertEqual(json.loads(out)['continued_by'], child['run_id'])
        code, out, _ = self.invoke(*self.common('accept', child['run_id'], 'n'))
        self.assertEqual((code, out), (3, ''), 'a decision is final')

    def test_agent_is_required_outside_the_framework_and_must_agree_inside(self):
        args = self.run_args()
        del args[args.index('--agent') + 1], args[args.index('--agent')]
        code, out, err = self.invoke(*args)
        self.assertEqual((code, out), (2, ''))
        self.assertIn('--agent is required', err)
        self.assertFalse(self.data.exists(), 'nothing is created for a request without an owner')
        self.environ['MARVEEN_AGENT_ID'] = 'writer'
        self.assertEqual(self.invoke(*args)[0], 0, 'inside the framework the attributed id is enough')
        self.environ['MARVEEN_AGENT_ID'] = 'reviewer'
        code, out, err = self.invoke(*self.run_args())
        self.assertEqual((code, out), (2, ''))
        self.assertIn('does not agree', err)
        code, out, err = self.invoke(*self.common('status', UNKNOWN, '--agent', 'bad owner'))
        self.assertEqual((code, out), (2, ''))

    def test_key_location_is_explicit_for_execution_only_and_never_a_value(self):
        args = self.run_args()
        del args[args.index('--key-file') + 1], args[args.index('--key-file')]
        code, out, err = self.invoke(*args)
        self.assertEqual((code, out), (2, ''))
        self.assertIn('explicit key file', err)
        self.assertFalse(self.data.exists(), 'no run directory is created before the credential location is known')
        self.environ['GLM_WORKER_KEY_FILE'] = str(self.key_file)
        self.assertEqual(self.invoke(*args)[0], 0, 'the named environment variable is the equivalent configuration')
        self.environ.pop('GLM_WORKER_KEY_FILE')
        self.environ['GLM_WORKER_KEY_FD'] = 'not-a-number'
        self.assertIn('descriptor number', self.invoke(*args)[2])
        self.environ.pop('GLM_WORKER_KEY_FD')
        fd = os.open(self.key_file, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        self.assertEqual(self.invoke(*args, '--key-fd', str(fd))[0], 0)
        self.assertEqual(self.invoke(*args, '--key-fd', str(fd), '--key-file', str(self.key_file))[0], 2)
        code, _, err = self.invoke(*args, '--key', KEY)
        self.assertEqual(code, 2, 'there is no option that takes a key value')
        code, _, err = self.invoke(*self.common('status', UNKNOWN, '--key-file', str(self.key_file)))
        self.assertEqual((code, str(self.key_file) in err), (2, False), 'status never takes a credential location')
        code, _, err = self.invoke(*self.common('accept', UNKNOWN, 'n', '--key-fd', str(fd)))
        self.assertEqual(code, 2, 'neither does accept')

    def test_only_provider_zai_and_a_full_base_sha_are_accepted(self):
        self.assertIn('invalid choice', self.invoke(*self.run_args('--provider', 'openai'))[2])
        self.assertEqual(self.invoke(*self.run_args('--provider', 'zai'))[0], 0)
        code, _, err = self.invoke(*self.run_args('--base', self.base[:12]))
        self.assertEqual((code, 'full SHA' in err), (2, True))
        args = self.run_args()
        del args[args.index('--test-cmd'):args.index('--test-cmd') + 2]
        code, out, _ = self.invoke(*args)
        self.assertEqual((code, json.loads(out)['exit']), (2, 2), 'a missing check command is a recorded setup error')

    def test_data_directory_resolution_creates_private_parents(self):
        code, out, _ = self.invoke(*self.run_args())
        self.assertEqual(code, 0, out)
        self.assertEqual(glm_worker.data_directory(None, self.environ), self.home / '.local/state/marveen/glm-worker')
        self.environ['XDG_STATE_HOME'] = str(self.root / 'xdg')
        self.assertEqual(glm_worker.data_directory(None, self.environ), self.root / 'xdg/marveen/glm-worker')
        self.environ['XDG_STATE_HOME'] = 'relative/is/ignored'
        self.assertEqual(glm_worker.data_directory(None, self.environ), self.home / '.local/state/marveen/glm-worker')
        self.environ.pop('XDG_STATE_HOME')
        self.environ['GLM_WORKER_DATA_DIR'] = str(self.root / 'named')
        self.assertEqual(glm_worker.data_directory(None, self.environ), self.root / 'named')
        self.assertEqual(glm_worker.data_directory('given', self.environ), Path(os.path.abspath('given')))
        self.environ.pop('GLM_WORKER_DATA_DIR')
        args = [a for a in self.run_args() if a not in ('--data-dir', str(self.data))]
        self.assertEqual(self.invoke(*args)[0], 0)
        created = [self.home / '.local', self.home / '.local' / 'state', self.home / '.local/state/marveen',
                   self.home / '.local/state/marveen/glm-worker']
        self.assertEqual([oct(p.stat().st_mode & 0o777) for p in created], ['0o700'] * 4, 'missing parents are private')
        inside = self.home / '.local/state/marveen/glm-worker'
        self.assertEqual(sorted(p.name for p in inside.iterdir()), ['continuations', 'locks', 'runs', 'tmp'])
        self.assertEqual({oct(p.stat().st_mode & 0o777) for p in inside.iterdir()}, {'0o700'})

    def test_errors_print_one_safe_line_and_the_own_exit_status(self):
        for error, code in ((Busy('all per-owner slots are held by other runs'), 7), (RuntimeError('the key is ' + KEY), 2),
                            (KeyError(KEY), 2)):
            with self.subTest(error=type(error).__name__):
                with mock.patch.object(glm_worker, 'dispatch', side_effect=error):
                    status, out, err = self.invoke(*self.run_args())
                self.assertEqual((status, out), (code, ''))
                self.assertEqual(err.count('\n'), 1)
                if isinstance(error, Busy):
                    self.assertEqual(err, 'glm-worker: all per-owner slots are held by other runs\n')
                else:
                    self.assertEqual(err, f'glm-worker: unexpected failure ({type(error).__name__})\n')
        code, out, err = self.invoke(*self.common('status', UNKNOWN))
        self.assertEqual((code, out, err), (2, '', 'glm-worker: the run directory does not exist\n'))

    def test_task_file_must_be_utf_8_text(self):
        task_file = self.root / 'task.txt'
        task_file.write_text(TASK)
        args = self.run_args()
        del args[args.index('--task') + 1], args[args.index('--task')]
        self.assertEqual(self.invoke(*args, '--task-file', str(task_file))[0], 0)
        task_file.write_bytes(b'\xff\xfe not text')
        code, out, err = self.invoke(*args, '--task-file', str(task_file))
        self.assertEqual((code, 'not UTF-8' in err), (2, True))

    def test_argument_type_and_choice_errors_never_repeat_values(self):
        for args in (self.run_args('--provider', KEY), self.run_args('--budget-min', KEY),
                     [KEY], self.common('accept', UNKNOWN, KEY)):
            self.assertEqual(self.invoke(*args)[0], 2)

    def test_omitting_include_uses_the_whole_tracked_tree(self):
        args = self.run_args()
        while '--include' in args:
            index = args.index('--include')
            del args[index:index+2]
        code, out, err = self.invoke(*args)
        self.assertEqual((code, err), (0, ''), out)


if __name__ == '__main__':
    unittest.main()
