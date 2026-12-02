#!/usr/bin/env python3
"""Exercise the real sender against a fake curl, without network or real credentials."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class HeldResponseTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='sender-held-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.count = self.root / 'requests'
        (self.root / 'token').write_text('dummy')
        curl = self.root / 'curl'
        curl.write_text('#!/bin/bash\ncat >/dev/null\nprintf x >> "$COUNT_FILE"\n'
                        'printf "%s\\n%s" "$FIXTURE" "$HTTP_CODE"\n')
        curl.chmod(0o700)
        sleep = self.root / 'sleep'
        sleep.write_text('#!/bin/bash\nexit 0\n')
        sleep.chmod(0o700)
        self.helper = os.environ.get('HELPER_BIN', str(Path(__file__).resolve().parents[2] / 'scripts/agent-msg.sh'))

    def send(self, body, code=200):
        self.count.write_text('')
        env = dict(os.environ, PATH=str(self.root) + ':' + os.environ['PATH'],
                   FIXTURE=json.dumps(body).replace(': Infinity', ': 1e309'), HTTP_CODE=str(code), COUNT_FILE=str(self.count),
                   MARVEEN_TOKEN_FILE=str(self.root / 'token'), MARVEEN_API_BASE='https://api.invalid',
                   MARVEEN_HOMOGLYPH_BIN=str(self.root / 'missing'), MARVEEN_QUEUE_WARN_AT='3')
        result = subprocess.run(['bash', self.helper, '--priority', 'high', 'sender', 'peer', 'probe'],
                                env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(self.count.read_text(), 'x', 'a persisted response must not be retried')
        return result

    def test_held_is_terminal_and_overrides_delivery_metadata(self):
        for code in (200, 201):
            for reason in (None, '', 'held: pair budget', '  held:\n pair\t budget  '):
                for extra in ({}, {'queue': {'estimatedDelaySec': float('inf')}},
                              {'queued': True, 'warning': 'target stopped', 'downgraded': True,
                                   'queue': {'queueDepth': 9, 'estimatedDelaySec': 90}}):
                    with self.subTest(code=code, reason=reason, extra=extra):
                        body = dict(id=42, held=True, **extra)
                        if reason is not None:
                            body['reason'] = reason
                        result = self.send(body, code)
                        self.assertEqual(result.returncode, 5, result.stdout + result.stderr)
                        normalized = ' '.join((reason or '').split())
                        suffix = ' reason=' + normalized if normalized else ''
                        self.assertEqual(result.stdout.strip(), 'HELD id=42' + suffix +
                                         ' (not queued for delivery; do not automatically retry)')
                        self.assertNotIn('OK id=', result.stdout + result.stderr)
                        self.assertNotIn('NOTICE:', result.stderr)
                        self.assertNotIn('QUEUED id=', result.stderr)

    def test_only_boolean_true_is_held(self):
        for fields in ({}, {'held': False}, {'held': None}, {'held': 1}, {'held': 'true'}):
            with self.subTest(fields=fields):
                result = self.send(dict(id=7, **fields))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, 'OK id=7\n')

    def test_existing_delivery_messages(self):
        queue = {'queueDepth': 2, 'estimatedDelaySec': 20}
        cases = [
            ({}, 'OK id=7', ''),
            ({'queue': queue}, 'OK id=7 queue=2 (~1 min)', ''),
            ({'warning': 'whole warning text'}, 'OK id=7 (warning)', 'WARNING: whole warning text'),
            ({'queued': True, 'warning': 'target stopped'},
             'OK id=7 (queued: target not running, delivered when it starts)', 'QUEUED id=7  NOTE: target stopped'),
            ({'queued': True, 'queue': queue},
             'OK id=7 queue=2 (~1 min) (queued: target not running, delivered when it starts)', 'QUEUED id=7'),
            ({'downgraded': True}, 'OK id=7', 'NOTICE: DOWNGRADED'),
        ]
        for fields, output, notice in cases:
            with self.subTest(fields=fields):
                result = self.send(dict(id=7, **fields))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), output)
                if notice:
                    self.assertIn(notice, result.stderr)


if __name__ == '__main__':
    unittest.main()
