"""Busy admission must preserve the single manually requested continuation."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_continue_acceptance as contract
from worker_errors import Busy
from worker_slots import Slots
from worker_store import Store


class ContinuationBusyControl(unittest.TestCase):
    def test_busy_slot_does_not_consume_or_create_a_child(self):
        case = contract.ContinuationAcceptance(methodName='runTest')
        self.addCleanup(case.doCleanups)
        case.setUp()
        parent = case.parent()
        calls_before = len(case.w.calls)

        def children():
            return [p.parent.name for p in (case.runtime / 'runs').glob('*/request.json')
                    if json.loads(p.read_text()).get('parent_id') == parent]

        with Slots(Store(case.runtime)).hold('writer'):
            try:
                result = case.w.continue_run(parent, reason='explicit request while busy')
            except Busy:
                pass
            else:
                self.assertEqual(result['exit'], 7)
            self.assertEqual(len(case.w.calls), calls_before)
            self.assertEqual(children(), [])
        result = case.w.continue_run(parent, reason='explicit request after capacity returns')
        self.assertEqual(result['exit'], 0)
        self.assertEqual(children(), [result['run_id']])
        self.assertEqual(len(case.w.calls), calls_before + 1)


if __name__ == '__main__':
    unittest.main()
