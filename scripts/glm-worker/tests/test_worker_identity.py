"""Identity controls: explicit --agent, the framework's MARVEEN_AGENT_ID and the ledger adapter."""
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import worker_identity  # noqa: E402
from worker_errors import InvalidRequest  # noqa: E402
from worker_identity import framework_attribution, resolve_agent_id  # noqa: E402

ADAPTER = '''import json


def agent_id_from_payload(payload):
    with open(%(calls)r, "a") as log:
        log.write(json.dumps(payload, sort_keys=True) + "\\n")
    %(body)s
'''


class IdentityControls(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.calls = self.root / 'calls'

    def adapter(self, body) -> Path:
        path = self.root / 'hooks' / 'ledger_lib.py'
        path.parent.mkdir(exist_ok=True)
        path.write_text(ADAPTER % {'calls': str(self.calls), 'body': body})
        return path

    def recorded(self) -> list:
        return [line for line in self.calls.read_text().splitlines()] if self.calls.exists() else []

    def test_outside_the_framework_an_explicit_agent_is_required(self):
        with self.assertRaises(InvalidRequest):
            resolve_agent_id(None, environ={})
        with self.assertRaises(InvalidRequest):
            resolve_agent_id('  ', environ={'CLAUDE_CONFIG_DIR': '/tmp/nowhere'})
        self.assertEqual(resolve_agent_id(' writer ', environ={}), 'writer')
        for bad in ('', 'has space', '-lead', 'x' * 65, 'ok/ok', None):
            with self.assertRaises(InvalidRequest):
                resolve_agent_id(bad, environ={})

    def test_environment_attribution_suffices_and_an_explicit_agent_must_agree_with_it(self):
        env = {'MARVEEN_AGENT_ID': 'writer'}
        self.assertEqual(resolve_agent_id(None, environ=env), 'writer')
        self.assertEqual(resolve_agent_id('writer', environ=env), 'writer')
        with self.assertRaises(InvalidRequest):
            resolve_agent_id('reviewer', environ=env)

    def test_adapter_is_used_only_when_the_real_framework_context_is_present(self):
        self.adapter("return 'from-ledger'")
        # No config path: the adapter is not consulted even though it exists.
        self.assertEqual(resolve_agent_id('writer', environ={'MARVEEN_AGENT_ID': 'writer'}), 'writer')
        self.assertEqual(self.recorded(), [])
        # And when the real adapter is absent (this donor), a config path attributes nothing.
        self.assertIsNone(framework_attribution('/x', '/cfg'))
        self.assertIsNone(framework_attribution('/x', '/cfg', self.root / 'hooks' / 'missing.py'))
        with self.assertRaises(InvalidRequest):
            resolve_agent_id(None, environ={'CLAUDE_CONFIG_DIR': '/cfg'})

    def test_adapter_attribution_uses_transcript_path_and_cwd_and_must_agree(self):
        path = self.adapter("return 'from-ledger'")
        env = {'CLAUDE_CONFIG_DIR': '/cfg/agent'}
        self.assertEqual(resolve_agent_id(None, cwd='/work', environ=env, adapter_path=path), 'from-ledger')
        self.assertEqual(resolve_agent_id('from-ledger', environ={**env, 'MARVEEN_AGENT_ID': 'from-ledger'}, adapter_path=path),
                         'from-ledger')
        payload = __import__('json').loads(self.recorded()[0])
        self.assertEqual(sorted(payload), ['cwd', 'transcript_path'])
        self.assertEqual(payload['transcript_path'], '/cfg/agent')
        self.assertEqual(payload['cwd'], os.path.realpath('/work'))
        for explicit, extra in (('writer', {}), ('writer', {'MARVEEN_AGENT_ID': 'writer'}), (None, {'MARVEEN_AGENT_ID': 'writer'})):
            with self.assertRaises(InvalidRequest):
                resolve_agent_id(explicit, environ={**env, **extra}, adapter_path=path)

    def test_a_failing_or_silent_adapter_attributes_nothing(self):
        env = {'CLAUDE_CONFIG_DIR': '/cfg/agent'}
        for body in ("raise RuntimeError('ledger unavailable')", 'return None', 'return 7', "return ''"):
            with self.subTest(body=body):
                self.assertIsNone(framework_attribution('/work', '/cfg/agent', self.adapter(body)))
        self.assertEqual(resolve_agent_id('writer', environ={**env, 'MARVEEN_AGENT_ID': 'writer'}), 'writer')
        self.assertEqual(framework_attribution('/work', '  ', self.adapter("return 'x'")), None)


if __name__ == '__main__':
    unittest.main()
