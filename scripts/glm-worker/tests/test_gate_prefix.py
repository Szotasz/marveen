"""Separator-prefixed synthetic secrets are refused; ordinary identifier prose passes."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from worker_gate import FAMILIES, Gate


class GatePrefixControl(unittest.TestCase):
    def test_prefixed_runtime_probes_are_refused(self):
        gate = Gate()
        for family, _, _, probe in FAMILIES:
            for prefix in ('token ', 'backup_', 'value-', 'key='):
                with self.subTest(family=family, prefix=prefix):
                    self.assertTrue(gate.text(prefix + probe, 'synthetic input'))

    def test_ordinary_task_runner_identifier_stays_clear(self):
        self.assertEqual(Gate().text('Run task-runner-script-name-v2 after the sketch update.', 'prose'), [])


if __name__ == '__main__':
    unittest.main()
