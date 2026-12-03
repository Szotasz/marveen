"""Own regressions for stream EOF and chunk-independent bounded logging."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from worker_exec import _CappedLog, _run_bounded, TRUNCATED


class ExecutorRegressions(unittest.TestCase):
    def test_log_keeps_every_byte_up_to_the_cap(self):
        with tempfile.TemporaryDirectory() as directory:
            for size in (0, 79, 80, 81, 90, 100):
                path = Path(directory) / str(size)
                log = _CappedLog(path, 100, tail=20)
                log.write(b'a' * size)
                log.close()
                self.assertEqual(path.read_bytes(), b'a' * size)

    def test_log_tail_is_independent_of_chunk_boundaries(self):
        data = bytes(range(150))
        with tempfile.TemporaryDirectory() as directory:
            for index, chunks in enumerate(([data], [data[:85], data[85:]], [data[i:i+7] for i in range(0, 150, 7)])):
                path = Path(directory) / str(index)
                log = _CappedLog(path, 100, tail=20)
                for chunk in chunks:
                    log.write(chunk)
                log.close()
                self.assertEqual(path.read_bytes(), data[:80] + TRUNCATED + data[-20:])
                self.assertEqual(log.dropped, 50)

    def test_eof_does_not_kill_a_command_before_its_exit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            out, err = _CappedLog(root / 'out', 1024), _CappedLog(root / 'err', 1024)
            result = _run_bounded(['/bin/bash', '-c', 'exec 1>&- 2>&-; sleep 0.1; exit 3'],
                                  {'PATH': '/usr/bin:/bin'}, 5, out, err)
            self.assertEqual(result, (3, False, True))

    def test_eof_cannot_remove_the_execution_deadline(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            out, err = _CappedLog(root / 'out', 1024), _CappedLog(root / 'err', 1024)
            result = _run_bounded(['/bin/bash', '-c', 'exec 1>&- 2>&-; sleep 60'],
                                  {'PATH': '/usr/bin:/bin'}, 0.1, out, err)
            self.assertEqual(result, (None, True, True))
