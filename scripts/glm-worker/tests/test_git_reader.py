"""A completed Git stdout stream can precede a successful process exit."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import core
from worker_export import _git


class GitReaderControl(unittest.TestCase):
    def test_waits_for_success_after_stdout_eof(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            binary = root / 'bin'
            binary.mkdir()
            git = binary / 'git'
            git.write_text('#!/bin/sh\n/usr/bin/git "$@"\nrc=$?\nexec 1>&-\nsleep 0.1\nexit "$rc"\n')
            git.chmod(0o700)
            with mock.patch.dict(core.GIT_ENV, {'PATH': str(binary) + ':/usr/bin:/bin'}):
                self.assertTrue(_git(root, ['--version']).startswith(b'git version '))


if __name__ == '__main__':
    unittest.main()
