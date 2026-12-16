"""Test helper (not a suite: the runner only picks *.test.py / *.test.sh).

`import tmp_scratch` at the top of a test file sends every tempfile.mkdtemp()/mkstemp() in it,
and every child process it spawns (TMPDIR), to ONE scratch dir that is removed at exit. Without
it a test that mkdtemp()s without a teardown leaves one entry per call per run in the real /tmp
(110k measured after weeks of runs, 2026-12-15). Known limit: a SIGKILLed run leaves its one dir.
"""
import atexit
import os
import shutil
import tempfile

SCRATCH = tempfile.mkdtemp(prefix='marveen-pytest-')
tempfile.tempdir = SCRATCH
os.environ['TMPDIR'] = SCRATCH
atexit.register(shutil.rmtree, SCRATCH, ignore_errors=True)
