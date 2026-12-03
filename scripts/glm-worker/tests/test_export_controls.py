"""Tracked-commit export controls with a disposable repository, no provider."""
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


class ExportControls(unittest.TestCase):
    def test_root_package_manifest_accompanies_an_included_subpath(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo = root / 'repo'
            repo.mkdir()
            (repo / 'src').mkdir()
            (repo / 'src/calc.py').write_text('answer = 1\n')
            (repo / 'package.json').write_text('{"name":"synthetic-export-control"}\n')
            (repo / 'unrelated.txt').write_text('Unselected content.')
            env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
            env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
            def git(*args):
                return subprocess.check_output(['git', '-C', str(repo), *args], env=env,
                                               stderr=subprocess.DEVNULL, text=True).strip()
            git('init', '-q')
            git('add', '.')
            git('-c', 'user.name=probe', '-c', 'user.email=probe@localhost', 'commit', '-qm', 'export base')
            base = git('rev-parse', 'HEAD')
            (repo / 'package.json').write_text('{"name":"dirty-copy-must-not-leave"}\n')
            dest = root / 'out'
            dest.mkdir()
            policy = Policy(['src/calc.py'], [], None, 'zai', 'glm-5.4', 1, 1, None)
            manifest = export_tree(repo, base, policy, dest, Gate())
            self.assertEqual(set(manifest), {'src/calc.py', 'package.json'})
            self.assertEqual((dest / 'package.json').read_text(), '{"name":"synthetic-export-control"}\n')


if __name__ == '__main__':
    unittest.main()
