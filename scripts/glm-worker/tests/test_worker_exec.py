"""Executor controls: the real sandbox launchers with a synthetic agent script (no model is contacted),
plus unit controls of the bounded runner, log caps, key absence check and result parsing."""
import hashlib
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / 'tests'))
import glm_worker  # noqa: E402
import worker_exec  # noqa: E402
from _worker_fixtures import TEST_CMD, make_repo, sandbox_works, start  # noqa: E402
from worker_errors import GateRefused, SetupError  # noqa: E402
from worker_exec import _CappedLog, _counts, _minutes, _result, _run_bounded  # noqa: E402
from worker_provider import KeySource  # noqa: E402

ISOLATED_CHECK = ("import os\nassert not os.path.exists('/run/zai-token'), 'the evaluator must not hold the key'\n"
                  "assert not os.path.exists('/run/zai-proxy.sock'), 'the evaluator must not reach the proxy'\n")
RESULT = ('{"type":"result","subtype":"success","is_error":false,"num_turns":2,"duration_ms":12,'
          '"total_cost_usd":0.5,"result":"synthetic edit"}')


def agent_script(token_hash: str, mode: str) -> str:
    """A stand-in for the protected launcher: same inputs (stdin task, /run/zai-token, proxy socket), scripted behaviour."""
    head = f'''set -u
prompt="$(cat)"
[ "$(sha256sum /run/zai-token | cut -d' ' -f1)" = "{token_hash}" ] || {{ echo "the key descriptor did not arrive" >&2; exit 9; }}
[ -S /run/zai-proxy.sock ] || {{ echo "the proxy socket did not arrive" >&2; exit 8; }}
printf '%s' "$prompt" | grep -q "Set early" || {{ echo "the task did not arrive on stdin" >&2; exit 7; }}
echo '{{"type":"system","subtype":"init","session_id":"synthetic"}}'
'''
    if mode == 'hang':
        return head + 'sleep 600\n'
    if mode == 'egress':
        head += ('python3 -c \'import socket\ns = socket.socket(socket.AF_UNIX); s.settimeout(10); s.connect("/run/zai-proxy.sock")\n'
                 's.sendall(b"CONNECT example.invalid:443 HTTP/1.1\\r\\n\\r\\n")\n'
                 'print(s.recv(100).split(b" ")[1].decode())\'\n')
    if mode == 'leak':
        return head + ('cp /run/zai-token /work/leak.txt\n'
                       'python3 -c \'import json\nprint(json.dumps({"type": "result", "subtype": "success", "is_error": False, '
                       '"num_turns": 1, "result": "the key is " + open("/run/zai-token").read().strip()}))\'\n')
    return head + "printf 'early = 1\\nlater = 2\\n' > /work/calc.py\necho '" + RESULT + "'\n"


def _dead(pid: int) -> bool:
    try:
        return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0] == 'Z'
    except (OSError, IndexError):
        return True


class ExecutorUnit(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_bounded_run_kills_the_whole_owned_group_at_the_limit(self):
        marker, out, err = self.root / 'pids', _CappedLog(self.root / 'out', 1000), _CappedLog(self.root / 'err', 1000)
        code = ('import os, subprocess, sys, time\n'
                'child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])\n'
                f'open({str(marker)!r}, "w").write(f"{{os.getpid()}} {{child.pid}}")\n'
                'time.sleep(60)\n')
        started = time.monotonic()
        rc, timed_out, complete = _run_bounded([sys.executable, '-c', code], {'PATH': os.defpath}, 1.5, out, err)
        self.assertLess(time.monotonic() - started, 20)
        self.assertEqual((rc, timed_out), (None, True), 'a process killed at the limit has no exit status')
        self.assertTrue(complete, 'killing the group closes both streams')
        parent, child = (int(x) for x in marker.read_text().split())
        self.assertTrue(_dead(parent) and _dead(child), 'the children of the command die with its process group')

    def test_bounded_run_reports_the_exit_status_and_keeps_the_environment_out(self):
        out, err = _CappedLog(self.root / 'out', 1000), _CappedLog(self.root / 'err', 1000)
        os.environ['GLMW_UNIT_CANARY'] = 'must-not-be-inherited'
        self.addCleanup(os.environ.pop, 'GLMW_UNIT_CANARY', None)
        code = 'import os, sys; print(sorted(os.environ)); print("note", file=sys.stderr); sys.exit(3)'
        rc, timed_out, complete = _run_bounded([sys.executable, '-c', code], {'PATH': os.defpath}, 30, out, err)
        self.assertEqual((rc, timed_out, complete), (3, False, True))
        self.assertEqual(out.dropped, 0)
        names = eval((self.root / 'out').read_text())
        self.assertTrue(set(names) <= {'PATH', 'LC_CTYPE'}, names)  # a Python child may add LC_CTYPE itself (PEP 538)
        self.assertEqual((self.root / 'err').read_text(), 'note\n')
        self.assertEqual(oct((self.root / 'out').stat().st_mode & 0o777), '0o600', 'logs are private files')

    def test_capped_log_keeps_the_head_then_the_last_bytes(self):
        log = _CappedLog(self.root / 'log', 1000, tail=200)
        for i in range(50):
            log.write(bytes([65 + i % 26]) * 100)
        log.close()
        data = (self.root / 'log').read_bytes()
        self.assertEqual(log.total, 5000)
        self.assertLessEqual(len(data), 1000 + len(worker_exec.TRUNCATED))
        head = b''.join(bytes([65 + i]) * 100 for i in range(8))
        self.assertTrue(data.startswith(head) and data.endswith(b'W' * 100 + b'X' * 100), 'head first, then the end of the stream')
        self.assertEqual(log.dropped, 4000)
        self.assertIn(b'"type":"worker"', data, 'the gap is marked as a record the result parser ignores')
        self.assertEqual(oct((self.root / 'log').stat().st_mode & 0o777), '0o600')
        with self.assertRaises(FileExistsError):
            _CappedLog(self.root / 'log', 10)

    def test_capped_log_without_tail_and_a_leftover_child_holding_the_stream(self):
        log = _CappedLog(self.root / 'log', 1000, tail=0)
        log.write(b'x' * 5000)
        log.close()
        data = (self.root / 'log').read_bytes()
        self.assertEqual((log.dropped, data[:1000], data[1000:]), (4000, b'x' * 1000, worker_exec.TRUNCATED), 'a zero tail keeps no ring buffer')
        marker, out, err = self.root / 'pids', _CappedLog(self.root / 'out', 1000, tail=0), _CappedLog(self.root / 'err', 1000, tail=0)
        code = ('import os, subprocess, sys\n'
                'child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])\n'
                f'open({str(marker)!r}, "w").write(str(child.pid))\n')
        with mock.patch.object(worker_exec, 'EOF_GRACE', 0.5):
            started = time.monotonic()
            rc, timed_out, complete = _run_bounded([sys.executable, '-c', code], {'PATH': os.defpath}, 30, out, err)
        self.assertEqual((rc, timed_out, complete), (0, False, False), 'the command ended, its leftover kept the stream open')
        self.assertLess(time.monotonic() - started, 20)
        self.assertTrue(_dead(int(marker.read_text())), 'the leftover child of an ended command is killed with its group')

    def test_result_record_is_read_only_from_a_complete_success(self):
        key = 'synthetic-' + secrets.token_hex(24)
        good = self.root / 'good.jsonl'
        good.write_text('not json\n{"type":"assistant","message":{}}\n' + RESULT + '\n')
        record, usage = _result(good, key)
        self.assertEqual((record['result'], usage['num_turns'], usage['total_cost_usd']), ('synthetic edit', 2, 0.5))
        self.assertEqual(usage['refused_egress'] if 'refused_egress' in usage else None, None)
        broken = self.root / 'broken.jsonl'
        broken.write_text('{"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom","num_turns":1}\n')
        self.assertEqual(_result(broken, key), (None, {'num_turns': 1}), 'a failed result is not a success')
        broken.write_text('{"type":"result","subtype":"success","is_error":false,"result":"' + key + '"}\n')
        self.assertEqual(_result(broken, key), (None, {}), 'a record that still carries the key is not used')
        self.assertEqual(_result(self.root / 'missing.jsonl', key), (None, None), 'no result at all')

    def test_counts_keep_numbers_only(self):
        log = _CappedLog(self.root / 'test.log', 10000)
        log.write(b'FF..\n=== 2 failed, 3 passed in 0.01s ===\nRan 5 tests in 0.001s\n\nFAILED (failures=1, errors=1)\n')
        log.close()
        self.assertEqual(_counts(log), {'ran': 5, 'failed': 2, 'errors': 1, 'passed': 3, 'failures': 1})

    def test_key_absence_refuses_before_anything_is_sent(self):
        work = self.root / 'work'
        work.mkdir()
        (work / 'a.txt').write_text('ordinary content\n')
        (work / 'sub').mkdir()
        (work / 'sub' / 'b.txt').write_text('more\n')
        worker = glm_worker.Worker(self.root / 'rt', 'tester')
        key = 'synthetic-' + secrets.token_hex(24)
        self.assertIsNone(worker._key_absent(key, 'a harmless prompt', work))
        (work / 'sub' / 'b.txt').write_text('prefix ' + key + ' suffix')
        with self.assertRaises(GateRefused) as caught:
            worker._key_absent(key, 'a harmless prompt', work)
        self.assertEqual(str(caught.exception), 'the exported tree contains the configured key; nothing was sent')
        self.assertNotIn('sub/b.txt', str(caught.exception))
        self.assertNotIn(key, str(caught.exception))
        (work / 'sub' / 'b.txt').write_text('more\n')
        with self.assertRaises(GateRefused) as caught:
            worker._key_absent(key, 'the key is ' + key, work)
        self.assertNotIn(key, str(caught.exception))
        (work / (key + '.txt')).write_text('name carries it\n')
        with self.assertRaises(GateRefused) as caught:
            worker._key_absent(key, 'a harmless prompt', work)
        self.assertNotIn(key, str(caught.exception))

    def test_preflight_refuses_other_platforms_and_time_budgets_are_bounded(self):
        worker = glm_worker.Worker(self.root / 'rt', 'tester')
        with mock.patch.object(sys, 'platform', 'other-os'):
            with self.assertRaises(SetupError):
                worker._preflight()
        for bad in (0, -1, True, None, float('inf'), 10 ** 9):
            with self.assertRaises(SetupError):
                _minutes(bad)
        self.assertEqual(_minutes(1.5), 90.0)

    def test_agent_without_a_configured_credential_is_a_setup_error(self):
        worker = glm_worker.Worker(self.root / 'rt', 'tester')
        with self.assertRaises(SetupError) as caught:
            worker._agent(self.root, {'model': 'glm-5.4', 'budget_min': 1}, 'task')
        self.assertEqual(str(caught.exception), 'no credential is configured for execution')


@unittest.skipUnless(sandbox_works(), 'bubblewrap cannot create the sandbox on this host')
class ExecutorSandboxControls(unittest.TestCase):
    """The real protected launchers, a synthetic agent script, a synthetic key: no model call."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo, self.base = make_repo(self.root, ISOLATED_CHECK)
        self.key = 'synthetic-' + secrets.token_hex(24)
        key_file = self.root / 'the-key'
        key_file.write_text(self.key + '\n')
        key_file.chmod(0o600)
        self.worker = glm_worker.Worker(self.root / 'runtime', 'tester', KeySource(key_file))
        self.script = self.root / 'agent.sh'
        for patcher in (mock.patch.object(worker_exec, 'AGENT_SCRIPT', self.script),
                        mock.patch.object(self.worker, '_preflight', lambda: None)):  # no Claude CLI: the script is the agent
            patcher.start()
            self.addCleanup(patcher.stop)
        self.commands, original = [], worker_exec._run_bounded

        def spy(command, env, limit, out, err, **options):
            self.commands.append((list(command), dict(env)))
            return original(command, env, limit, out, err, **options)
        patcher = mock.patch.object(worker_exec, '_run_bounded', spy)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_agent(self, mode, **overrides):
        self.script.write_text(agent_script(hashlib.sha256(self.key.encode()).hexdigest(), mode))
        self.script.chmod(0o600)
        return start(self.worker, self.repo, self.base, **overrides)

    def run_dir(self, result):
        return self.root / 'runtime' / 'runs' / result['run_id']

    def assert_no_key_anywhere(self):
        for path in self.root.rglob('*'):
            if path.is_file() and not path.is_symlink() and path.name != 'the-key':
                self.assertNotIn(self.key.encode(), path.read_bytes(), f'the key was written to {path.relative_to(self.root)}')
        self.assertNotIn(self.key, json.dumps(self.commands), 'the key must travel in a descriptor, never on argv or in the environment')

    def test_agent_runs_in_the_real_sandbox_with_descriptor_key_and_fixed_egress(self):
        result = self.run_agent('edit')
        self.assertEqual((result['exit'], result['outcome']), (0, 'green'), result)
        self.assertEqual(result['summary'], 'synthetic edit')
        self.assertEqual(result['usage'], {'num_turns': 2, 'duration_ms': 12, 'total_cost_usd': 0.5, 'refused_egress': 0})
        patch = (self.run_dir(result) / 'patch.diff').read_text()
        self.assertIn('+early = 1', patch)
        self.assertIn('+later = 2', patch)
        (agent, evaluator) = self.commands
        self.assertEqual(agent[0][3:], ['/bin/bash', '/run/agent.sh', 'glm-5.4'])
        self.assertEqual(agent[0][0], str(HERE / 'sandbox.sh'))
        self.assertEqual(agent[0][1], str(self.run_dir(result) / 'work'))
        self.assertTrue(agent[0][2].isdigit(), 'the key is handed over as a descriptor number')
        self.assertEqual(sorted(agent[1]), ['AGENT_SCRIPT', 'PATH', 'PROXY_SOCK'])
        self.assertEqual(evaluator[0][2], '-', 'the evaluator gets no credential descriptor')
        self.assertEqual(evaluator[0][3:], ['/bin/bash', '-c', TEST_CMD])
        self.assertEqual(sorted(evaluator[1]), ['PATH'], 'no proxy socket and no inherited variable reach the evaluator')
        self.assertTrue((self.run_dir(result) / 'agent.jsonl').is_file())
        self.assertEqual(sorted(p.name for p in (self.root / 'runtime' / 'tmp').iterdir()), [], 'no egress holder is left behind')
        self.assert_no_key_anywhere()

    def test_key_written_by_the_agent_is_contained_and_the_output_refused(self):
        result = self.run_agent('leak')
        self.assertEqual((result['exit'], result['outcome']), (4, 'gate-refused'))
        self.assertIn('the agent output contained the configured key', result['why'])
        self.assertIn('work/leak.txt', result['why'])
        self.assertFalse((self.run_dir(result) / 'patch.diff').exists())
        self.assertIn(b'[zai-key]', (self.run_dir(result) / 'work/leak.txt').read_bytes())
        self.assertIsNone(result['summary'], 'a refused output carries no agent text into the record')
        self.assertIn(b'[zai-key]', (self.run_dir(result) / 'agent.jsonl').read_bytes(), 'the log is redacted, not deleted')
        self.assert_no_key_anywhere()

    def test_agent_that_exceeds_its_budget_is_stopped_with_the_native_error_result(self):
        result = self.run_agent('hang', budget_min=0.03)
        self.assertEqual((result['exit'], result['outcome']), (6, 'stopped'), result)
        self.assertEqual(result['patch'], None)
        self.assert_no_key_anywhere()
        self.assertIsNone(self.worker.status(result['run_id'])['pid'])

    def test_refused_egress_is_counted_not_followed(self):
        result = self.run_agent('egress')
        self.assertEqual(result['exit'], 0, result)
        self.assertEqual(result['usage']['refused_egress'], 1)
        self.assertIn(b'403', (self.run_dir(result) / 'agent.jsonl').read_bytes())
        self.assert_no_key_anywhere()


if __name__ == '__main__':
    unittest.main()
