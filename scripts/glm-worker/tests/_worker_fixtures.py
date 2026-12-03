"""Shared disposable fixtures for the worker's own tests: a tiny repository and a scripted worker.

No provider is ever contacted: model execution is replaced by a short in-process script, while
orchestration, policy, gate, store, slots and patching stay the production code.
"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import glm_worker  # noqa: E402

TASK = 'Set early to 1 and later to 2.'
TEST_CMD = 'python3 checks/test_calc.py'


def make_repo(root: Path, check_body="assert s['early'] == 1\nassert s['later'] == 2\n"):
    """(repo, full base SHA): calc.py, checks/test_calc.py and a tracked file that is never exported."""
    repo = root / 'repo'
    (repo / 'checks').mkdir(parents=True)
    (repo / 'calc.py').write_text('early = 0\nlater = 0\n')
    (repo / 'checks/test_calc.py').write_text("import runpy\ns = runpy.run_path('calc.py')\n" + check_body)
    (repo / 'unrelated.txt').write_text('This tracked file must never be exported.\n')
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')

    def git(*args):
        return subprocess.check_output(['git', '-C', str(repo), *args], env=env, stderr=subprocess.DEVNULL, text=True).strip()
    git('init', '-q', '-b', 'main')
    git('add', '.')
    git('-c', 'user.name=worker-test', '-c', 'user.email=worker-test@localhost', 'commit', '-qm', 'synthetic base')
    return repo, git('rev-parse', 'HEAD')


def start(worker, repo, base, **overrides):
    """One original run with the standard request of these controls."""
    request = dict(repo=repo, base=base, task=TASK, include=['calc.py', 'checks'], protect=['checks/test_calc.py'],
                   test_cmd=TEST_CMD, reason='synthetic control')
    return worker.run(**{**request, **overrides})


class ScriptedWorker(glm_worker.Worker):
    """Production orchestration with scripted execution: the agent edits calc.py, checks run on this host."""

    def __init__(self, *args, edit=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.calls, self.edit = [], edit

    def _preflight(self):
        return None

    def _agent(self, run_dir, request, prompt):
        self.calls.append(prompt)
        work = Path(run_dir) / 'work'
        if self.edit is not None:
            return self.edit(work, request)
        (work / 'calc.py').write_text('early = 1\nlater = 2\n')
        return {'rc': 0, 'is_error': False, 'summary': 'synthetic edit'}

    def _tests(self, run_dir, request):
        env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'PYTHONDONTWRITEBYTECODE': '1'}
        done = subprocess.run([sys.executable, 'checks/test_calc.py'], cwd=Path(run_dir) / 'eval', env=env,
                              capture_output=True, text=True)
        (Path(run_dir) / 'test.log').write_text(done.stdout + done.stderr)
        return {'rc': done.returncode, 'green': done.returncode == 0}


def sandbox_works() -> bool:
    """True when the protected launcher can create its namespace here (a probe without any credential)."""
    try:
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory) / 'work'
            work.mkdir()
            done = subprocess.run([str(HERE / 'sandbox.sh'), str(work), '-', '/bin/true'], env={'PATH': '/usr/bin:/bin'},
                                  capture_output=True, timeout=30)
            return done.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False
