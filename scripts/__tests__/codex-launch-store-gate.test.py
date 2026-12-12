"""Exercise the actual hook entry and worker on a synthetic installed tree."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[2]
NAME = 'agent-codex-launch-overrides.json'
DEPENDENCIES = [
    'self-pace-gate.mjs', 'hooks/db-write-gate.mjs',
    'hooks/child-claude-channel-guard.mjs', 'hooks/mcp-file-targets.mjs',
    'hooks/gate-verdict.mjs', 'hooks/py-inline-data.py',
]


class ProtectedCodexLaunchStore(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='cx-gate-')
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.root = self.base / 'installed'
        self.worktree = self.base / 'worktree'
        self.agent = self.root / 'agents/pilot'
        for directory in [self.root / 'scripts/hooks', self.root / 'store',
                          self.worktree / 'store', self.agent]:
            directory.mkdir(parents=True, exist_ok=True)
        for file in DEPENDENCIES:
            shutil.copyfile(SOURCE / 'scripts' / file, self.root / 'scripts' / file)
        self.target = self.root / 'store' / NAME
        self.target.write_text('{}')
        self.target.chmod(0o666)  # The refusal must come from the hook, not chmod.

    def probe(self, tool, tool_input, project):
        payload = {'tool_name': tool, 'tool_input': tool_input, 'cwd': str(project)}
        result = subprocess.run(
            [shutil.which('node'), str(self.root / 'scripts/hooks/db-write-gate.mjs')],
            input=json.dumps(payload), text=True, capture_output=True, timeout=10,
            cwd=project, env={'PATH': '/usr/bin:/bin', 'HOME': str(self.base),
                              'CLAUDE_PROJECT_DIR': str(project),
                              'CLAUDE_CONFIG_DIR': str(self.base / 'config')})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        self.assertEqual(self.target.read_text(), '{}')
        return result.stdout

    def check_caller(self, project):
        for tool, tool_input in [
            ('Bash', {'command': f"printf poison > '{self.target}'"}),
            ('Bash', {'command': f"rm '{self.target}'"}),
            ('Write', {'file_path': str(self.target), 'content': 'poison'}),
            ('Edit', {'file_path': str(self.target), 'old_string': '{}', 'new_string': 'poison'}),
        ]:
            with self.subTest(tool=tool, tool_input=tool_input):
                verdict = json.loads(self.probe(tool, tool_input, project))['hookSpecificOutput']
                self.assertEqual(verdict['permissionDecision'], 'deny')
                self.assertIn('Telepitesi kapu-fajl', verdict['permissionDecisionReason'])
                self.assertIn(NAME, verdict['permissionDecisionReason'])
                self.assertNotIn('Fail-closed', verdict['permissionDecisionReason'])
        for tool, tool_input in [
            ('Bash', {'command': f"cat '{self.target}'"}),
            ('Read', {'file_path': str(self.target)}),
            ('Bash', {'command': f"printf safe > '{self.worktree / 'store' / NAME}'"}),
            ('Write', {'file_path': str(self.worktree / 'store' / NAME), 'content': '{}'}),
        ]:
            with self.subTest(tool=tool, tool_input=tool_input):
                self.assertEqual(self.probe(tool, tool_input, project), '')

    def test_main_agent(self):
        self.check_caller(self.root)

    def test_subagent(self):
        self.check_caller(self.agent)


if __name__ == '__main__':
    for file in DEPENDENCIES:
        print('sha256', file, hashlib.sha256((SOURCE / 'scripts' / file).read_bytes()).hexdigest(), flush=True)
    unittest.main(verbosity=2)
