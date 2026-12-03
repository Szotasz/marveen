"""Integration with the shipped identity adapter and real Linux execution boundary."""
import hashlib
import json
import os
import secrets
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / 'tests'))
import worker_exec
from _worker_fixtures import make_repo, sandbox_works, start
from worker_identity import resolve_agent_id
from worker_errors import InvalidRequest
from worker_provider import KeySource
from worker_run import Worker


class ShippedAdapterIntegration(unittest.TestCase):
    @unittest.skipUnless((HERE.parent / 'hooks' / 'ledger_lib.py').is_file(), 'requires the shipped framework adapter')
    def test_real_adapter_does_not_invent_external_attribution(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(os.environ, {}, clear=True):
            root = Path(directory)
            install = root / 'framework'
            hooks = install / 'scripts' / 'hooks'
            hooks.mkdir(parents=True)
            adapter = hooks / 'ledger_lib.py'
            shutil.copyfile(HERE.parent / 'hooks' / 'ledger_lib.py', adapter)
            config = install / 'agents' / 'writer' / '.config'
            config.mkdir(parents=True)
            outside = str(root / 'outside')
            env = {'CLAUDE_CONFIG_DIR': outside}
            self.assertEqual(resolve_agent_id('writer', cwd=outside, environ=env, adapter_path=adapter), 'writer')
            with self.assertRaises(InvalidRequest):
                resolve_agent_id(None, cwd=outside, environ=env, adapter_path=adapter)
            env = {'CLAUDE_CONFIG_DIR': str(config)}
            self.assertEqual(resolve_agent_id(None, cwd=outside, environ=env, adapter_path=adapter), 'writer')
            with self.assertRaises(InvalidRequest):
                resolve_agent_id('reviewer', cwd=outside, environ=env, adapter_path=adapter)


@unittest.skipUnless(sandbox_works(), 'Linux bubblewrap is unavailable')
class RealContinuationIntegration(unittest.TestCase):
    def test_exact_opaque_credential_in_input_is_refused_and_not_retained(self):
        for location in ('task', 'tree'):
            with self.subTest(location=location), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                repo, base = make_repo(root)
                key = 'opaque-' + secrets.token_hex(24)
                keyfile = root / 'key'
                keyfile.write_text(key)
                keyfile.chmod(0o600)
                if location == 'tree':
                    import subprocess
                    (repo / 'calc.py').write_text('# ' + key + '\nearly = 0\nlater = 0\n')
                    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
                    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
                    subprocess.run(['git', '-C', str(repo), 'add', '.'], check=True, env=env, capture_output=True)
                    subprocess.run(['git', '-C', str(repo), '-c', 'user.name=worker-test', '-c',
                                    'user.email=worker-test@localhost', 'commit', '-qm', 'synthetic input'],
                                   check=True, env=env, capture_output=True)
                    base = subprocess.check_output(['git', '-C', str(repo), 'rev-parse', 'HEAD'], env=env, text=True).strip()
                w = Worker(root / 'runtime', 'tester', KeySource(keyfile))
                with mock.patch.object(w, '_agent_process', side_effect=AssertionError('must not launch')) as launch:
                    result = start(w, repo, base, **({'task': 'Set early to 1. ' + key} if location == 'task' else {}))
                self.assertEqual(result['exit'], 4, result)
                launch.assert_not_called()
                for p in (root / 'runtime').rglob('*'):
                    self.assertNotIn(key, p.name)
                    if p.is_file():
                        self.assertNotIn(key.encode(), p.read_bytes(), str(p.relative_to(root / 'runtime')))

    def test_actual_preflight_agent_evaluator_and_original_base_child_patch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo, base = make_repo(root)
            key = 'synthetic-' + secrets.token_hex(24)
            keyfile = root / 'key'
            keyfile.write_text(key)
            keyfile.chmod(0o600)
            script = root / 'agent.sh'
            script.write_text('''set -eu
cat >/dev/null
[ -S /run/zai-proxy.sock ]
python3 - <<'PY'
import hashlib, json
from pathlib import Path
assert hashlib.sha256(Path('/run/zai-token').read_bytes()).hexdigest() == %r
p = Path('/work/calc.py')
p.write_text('early = 1\\nlater = 2\\n' if 'early = 1' in p.read_text() else 'early = 1\\nlater = 0\\n')
print(json.dumps({'type': 'result', 'subtype': 'success', 'is_error': False, 'result': 'offline edit'}))
PY
''' % hashlib.sha256(key.encode()).hexdigest())
            w = Worker(root / 'runtime', 'tester', KeySource(keyfile))
            # Only the model-facing script is synthetic. Preflight, both Linux
            # launchers, fd mount, proxy, tests, slots and patch generation run.
            with mock.patch.object(worker_exec, 'AGENT_SCRIPT', script):
                parent = start(w, repo, base)
                self.assertEqual(parent['exit'], 5, parent)
                parentdir = root / 'runtime' / 'runs' / parent['run_id']
                before = {str(p.relative_to(parentdir)): p.read_bytes() for p in parentdir.rglob('*') if p.is_file()}
                child = w.continue_run(parent['run_id'], reason='manual offline completion')
            self.assertEqual(child['exit'], 0, child)
            after = {str(p.relative_to(parentdir)): p.read_bytes() for p in parentdir.rglob('*') if p.is_file()}
            self.assertEqual(before, after)
            childdir = root / 'runtime' / 'runs' / child['run_id']
            patch = (childdir / 'patch.diff').read_text()
            self.assertIn('+early = 1', patch)
            self.assertIn('+later = 2', patch)
            self.assertEqual(json.loads((childdir / 'request.json').read_text())['base_sha'], base)
            for p in (root / 'runtime').rglob('*'):
                if p.is_file() and not p.is_symlink():
                    self.assertNotIn(key.encode(), p.read_bytes())
