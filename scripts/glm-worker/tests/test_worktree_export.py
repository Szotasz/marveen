"""Linked worktrees export fixed objects through Git, never dirty checkout files."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from worker_export import export_tree
from worker_gate import Gate
from worker_policy import Policy


class WorktreeExportControl(unittest.TestCase):
    def test_linked_worktree_uses_original_commit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo = root / 'repo'
            repo.mkdir()
            env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
            env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
            def git(*args):
                return subprocess.check_output(['git', '-C', str(repo), *args], env=env,
                                               stderr=subprocess.DEVNULL, text=True).strip()
            git('init', '-q')
            (repo / 'calc.py').write_text('answer = 1\n')
            git('add', '.')
            git('-c', 'user.name=probe', '-c', 'user.email=probe@localhost', 'commit', '-qm', 'export base')
            base = git('rev-parse', 'HEAD')
            worktree = root / 'worktree'
            git('worktree', 'add', '--detach', str(worktree), base)
            (worktree / 'calc.py').write_text('answer = 999\n')
            (repo / 'calc.py').write_text('answer = 888\n')
            (worktree / 'untracked.py').write_text('answer = 777\n')
            out = root / 'out'
            out.mkdir()
            policy = Policy(['calc.py'], [], None, 'zai', 'glm-5.4', 1, 1, None)
            manifest = export_tree(worktree, base, policy, out, Gate())
            self.assertEqual(set(manifest), {'calc.py'})
            self.assertEqual((out / 'calc.py').read_text(), 'answer = 1\n')


if __name__ == '__main__':
    unittest.main()
