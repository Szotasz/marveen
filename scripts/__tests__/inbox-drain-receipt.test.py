#!/usr/bin/env python3
"""Offline test for scripts/hooks/inbox-drain.py: reserve + acknowledge protocol.

Runs the REAL main() against a stub opener (no sockets) from a scratch install
dir, mirroring src/__tests__/inbox-drain-command-prompt.test.ts. Stdlib only.
Run: python3 scripts/__tests__/inbox-drain-receipt.test.py
"""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import socket
import sys
import tempfile
import unittest
import urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
HOOKS = os.path.join(HERE, "..", "hooks")
MODULE_NAME = "inbox_drain_hook_under_test"

TOKEN = "dummy-dashboard-token-0123456789"
AGENT = "main-fixture"
RECEIPT = "0123456789abcdef" * 4
TEXT = '<channel source="agent:peer">hello from the stub</channel>'
URL = "http://127.0.0.1:3420/api/agents/%s/drain-inbox" % AGENT

CMD = ('<channel source="plugin:telegram:telegram" chat_id="42" message_id="7" '
       'user="o">%s</channel>')


class Response:
    def __init__(self, obj):
        self._raw = json.dumps(obj).encode("utf-8")

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class StubOpener:
    """open(request, timeout=None) -> scripted Response, or raises it."""

    def __init__(self, script):
        self.script = list(script)  # [(method, response_or_exception), ...]
        self.calls = []             # (method, url, body bytes, header names, timeout)
        self.raised = []           # scripted exceptions actually raised

    def open(self, request, timeout=None):
        body = request.data
        self.calls.append((request.get_method(), request.full_url,
                           body.decode("utf-8") if body is not None else None,
                           sorted(k.lower() for k, _ in request.header_items()), timeout))
        if not self.script:
            raise AssertionError("unexpected HTTP request: %s" % (self.calls[-1],))
        method, reply = self.script.pop(0)
        if request.get_method() != method:
            raise AssertionError("expected %s, got %s" % (method, self.calls[-1],))
        if isinstance(reply, Exception):
            self.raised.append(reply)
            raise reply
        return Response(reply)


class ScriptedClock:
    def __init__(self, values):
        self.values = list(values)
        self.calls = 0

    def __call__(self):
        self.calls += 1
        return self.values.pop(0) if len(self.values) > 1 else self.values[0]


class FailingFlushStream(io.StringIO):
    def flush(self):
        raise OSError("flush failed")


def http_error(code):
    return urllib.error.HTTPError(URL, code, "err", {}, None)


class DrainTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="drain-receipt-")
        os.makedirs(os.path.join(self.tmp, "scripts", "hooks"))
        os.makedirs(os.path.join(self.tmp, "store"))
        for f in ("inbox-drain.py", "ledger_lib.py", "command_prompt.py"):
            shutil.copy(os.path.join(HOOKS, f), os.path.join(self.tmp, "scripts", "hooks", f))
        with open(os.path.join(self.tmp, "store", ".dashboard-token"), "w") as f:
            f.write(TOKEN + "\n")
        spec = importlib.util.spec_from_file_location(
            MODULE_NAME, os.path.join(self.tmp, "scripts", "hooks", "inbox-drain.py"))
        self.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.mod)

        self._env = {k: os.environ.get(k) for k in ("MAIN_AGENT_ID", "MARVEEN_AGENT_ID", "WEB_PORT")}
        os.environ.update({"MAIN_AGENT_ID": AGENT, "MARVEEN_AGENT_ID": AGENT, "WEB_PORT": "3420"})
        self._stdin, self._stdout, self._stderr = sys.stdin, sys.stdout, sys.stderr
        self.opener = None
        self.out = None
        self.err = None

    def tearDown(self):
        sys.stdin, sys.stdout, sys.stderr = self._stdin, self._stdout, self._stderr
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        sys.modules.pop(MODULE_NAME, None)
        sys.modules.pop("ledger_lib", None)
        sys.modules.pop("command_prompt", None)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_main(self, script, prompt=CMD % "szia, mi a helyzet?", clock=None,
                 env=None):
        """Real main(): returns (out text, err text, opener calls)."""
        if env:
            os.environ.update(env)
        opener = StubOpener(script)
        self.mod._build_opener = lambda: opener
        if clock is not None:
            self.mod.time.monotonic = clock
        self.out = io.StringIO()
        self.err = io.StringIO()
        sys.stdin = io.StringIO(json.dumps({"prompt": prompt, "session_id": "s", "cwd": self.tmp}))
        with contextlib.redirect_stdout(self.out), contextlib.redirect_stderr(self.err):
            with self.assertRaises(SystemExit) as cm:
                self.mod.main()
            self.out.flush()
        self.assertEqual(cm.exception.code, 0)
        self.assertNotIn(TOKEN, self.out.getvalue())
        self.assertNotIn(TOKEN, self.err.getvalue())
        self.assertNotIn(RECEIPT, self.err.getvalue())
        self.assertEqual(len(opener.script), 0, "scripted responses left unused")
        self._close_raised(opener)
        return self.out.getvalue(), self.err.getvalue(), opener.calls

    @staticmethod
    def _close_raised(opener):
        # urllib keeps a file object on every HTTPError; close it so the test
        # run stays free of ResourceWarnings.
        for exc in opener.raised:
            if isinstance(exc, urllib.error.HTTPError):
                exc.close()

    @staticmethod
    def reserve(count=1, text=TEXT, receipt=RECEIPT):
        return {"protocol": 2, "count": count, "text": text, "receipt": receipt}

    HELLO = {"protocol": 2}
    ACKED = {"protocol": 2, "acknowledged": 1}

    def assert_no_output_no_ack(self, result):
        out, err, calls = result
        self.assertEqual(out, "")
        self.assertEqual(err, "")
        for method, _url, body, _h, _t in calls:
            self.assertNotIn('"ack"', body or "")
        self.assertNotIn(RECEIPT, out)

    # --- positive -------------------------------------------------------
    def test_one_message_get_reserve_print_ack(self):
        out, err, calls = self.run_main(
            [("GET", self.HELLO), ("POST", self.reserve()), ("POST", self.ACKED)],
            clock=ScriptedClock([0.0, 1.0, 2.0, 3.0]))
        self.assertEqual(out, TEXT + "\n")
        self.assertEqual(err, "")
        self.assertEqual([(m, b) for m, _u, b, _h, _t in calls], [
            ("GET", None),
            ("POST", '{"protocol":2,"action":"reserve"}'),
            ("POST", '{"protocol":2,"action":"ack","receipt":"%s"}' % RECEIPT),
        ])
        for _m, url, _b, headers, _t in calls:
            self.assertEqual(url, URL)
            self.assertEqual(headers, ["authorization", "content-type"])
        # one monotonic budget: each request gets what remains of 8 s
        self.assertEqual(calls[0][4], 7.0)
        self.assertEqual(calls[1][4], 6.0)
        self.assertEqual(calls[2][4], 5.0)

    def test_empty_inbox_no_output_no_ack(self):
        self.assert_no_output_no_ack(self.run_main(
            [("GET", self.HELLO), ("POST", self.reserve(count=0, text="", receipt=None))]))

    # --- negotiation ----------------------------------------------------
    def test_old_server_404_no_post(self):
        out, _err, calls = self.run_main([("GET", http_error(404))])
        self.assertEqual(out, "")
        self.assertEqual([c[0] for c in calls], ["GET"])

    def test_old_server_json_without_protocol_2_no_post(self):
        for hello in ({"protocol": 1}, {"text": "x"}, {}, [2], None):
            result = self.run_main([("GET", hello)])
            self.assert_no_output_no_ack(result)
            self.assertEqual([c[0] for c in result[2]], ["GET"])

    def test_get_bool_protocol_no_post(self):
        result = self.run_main([("GET", {"protocol": True})])
        self.assert_no_output_no_ack(result)
        self.assertEqual([c[0] for c in result[2]], ["GET"])

    def test_get_protocol_string_no_post(self):
        result = self.run_main([("GET", {"protocol": "2"})])
        self.assertEqual([c[0] for c in result[2]], ["GET"])

    def test_get_invalid_json_no_post(self):
        class BadResponse(Response):
            def read(self):
                return b"<html>not json</html>"

        opener = StubOpener([("GET", {"protocol": 2})])
        opener.script = []
        real_open = opener.open

        def open_(request, timeout=None):
            real_open(request, timeout)
            return BadResponse({})
        opener.open = open_
        self.mod._build_opener = lambda: opener
        sys.stdin = io.StringIO(json.dumps({"prompt": CMD % "hi", "cwd": self.tmp}))
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            with self.assertRaises(SystemExit):
                self.mod.main()
        self.assertEqual(out.getvalue(), "")
        self.assertEqual(err.getvalue(), "")
        self.assertEqual(len(opener.calls), 1)
        self.assertNotIn(TOKEN, out.getvalue() + err.getvalue())

    def test_get_url_error_no_post(self):
        result = self.run_main([("GET", urllib.error.URLError("refused"))])
        self.assert_no_output_no_ack(result)

    def test_get_timeout_no_post(self):
        result = self.run_main([("GET", socket.timeout("timed out"))])
        self.assert_no_output_no_ack(result)

    def test_redirect_refused(self):
        handler = self.mod._NoRedirect()
        self.assertIsInstance(handler, urllib.request.HTTPRedirectHandler)
        for code in (301, 302, 303, 307, 308):
            self.assertIsNone(handler.redirect_request(None, None, code, "Found", {}, "http://evil.invalid/x"))
        built = self.mod._build_opener()
        self.assertTrue(any(isinstance(h, self.mod._NoRedirect) for h in built.handlers))

    # --- reserve validation ---------------------------------------------
    def assert_bad_reserve(self, reply):
        result = self.run_main([("GET", self.HELLO), ("POST", reply)])
        self.assert_no_output_no_ack(result)
        self.assertEqual([c[0] for c in result[2]], ["GET", "POST"])

    def test_reserve_reply_violations(self):
        self.assert_bad_reserve(dict(self.reserve(), count=True, receipt=None, text=""))
        self.assert_bad_reserve(dict(self.reserve(), count=11))
        self.assert_bad_reserve(dict(self.reserve(), count=-1))
        self.assert_bad_reserve(dict(self.reserve(), count=1.0))
        self.assert_bad_reserve(dict(self.reserve(), receipt=RECEIPT.upper()))
        self.assert_bad_reserve(dict(self.reserve(), receipt=RECEIPT[:63]))
        self.assert_bad_reserve(dict(self.reserve(), receipt=RECEIPT + "0"))
        self.assert_bad_reserve(dict(self.reserve(), text=42))
        self.assert_bad_reserve(dict(self.reserve(), text=None))
        self.assert_bad_reserve(dict(self.reserve(), text=""))
        self.assert_bad_reserve(dict(self.reserve(), receipt=None))
        self.assert_bad_reserve(dict(self.reserve(), protocol=1))
        self.assert_bad_reserve(dict(self.reserve(), protocol=True))
        self.assert_bad_reserve(self.reserve(count=0, text="", receipt=RECEIPT))
        self.assert_bad_reserve(self.reserve(count=0, text="leftover", receipt=None))
        self.assert_bad_reserve([1])
        self.assert_bad_reserve({"text": TEXT})  # legacy reply: never printed

    def test_reserve_timeout_no_output(self):
        result = self.run_main([("GET", self.HELLO), ("POST", socket.timeout("timed out"))])
        self.assert_no_output_no_ack(result)

    # --- print / ack -----------------------------------------------------
    def test_flush_failure_no_ack(self):
        opener = StubOpener([("GET", self.HELLO), ("POST", self.reserve())])
        self.mod._build_opener = lambda: opener
        sys.stdin = io.StringIO(json.dumps({"prompt": CMD % "hi", "cwd": self.tmp}))
        err = io.StringIO()
        stream = FailingFlushStream()
        with contextlib.redirect_stdout(stream), contextlib.redirect_stderr(err):
            with self.assertRaises(SystemExit) as cm:
                self.mod.main()
        self.assertEqual(cm.exception.code, 0)
        self.assertEqual(err.getvalue(), "")
        self.assertNotIn(RECEIPT, err.getvalue())
        self.assertNotIn(TOKEN, err.getvalue())
        self.assertEqual([c[0] for c in opener.calls], ["GET", "POST"])
        self.assertEqual(len(opener.script), 0)  # nothing else was requested
        self._close_raised(opener)

    def test_ack_http_error_still_exit_0_printed_once(self):
        out, err, calls = self.run_main(
            [("GET", self.HELLO), ("POST", self.reserve()), ("POST", http_error(409))])
        self.assertEqual(out, TEXT + "\n")
        self.assertEqual(err, "")
        self.assertEqual(out.count("hello from the stub"), 1)
        self.assertEqual([c[0] for c in calls], ["GET", "POST", "POST"])

    def test_ack_timeout_still_exit_0(self):
        out, _err, calls = self.run_main(
            [("GET", self.HELLO), ("POST", self.reserve()), ("POST", socket.timeout("t"))])
        self.assertEqual(out, TEXT + "\n")
        self.assertEqual([c[0] for c in calls], ["GET", "POST", "POST"])

    def test_clock_runs_out_after_reserve_no_ack(self):
        out, _err, calls = self.run_main(
            [("GET", self.HELLO), ("POST", self.reserve())],
            clock=ScriptedClock([0.0, 1.0, 2.0, 9.0]))
        self.assertEqual(out, TEXT + "\n")
        self.assertEqual([c[0] for c in calls], ["GET", "POST"])

    def test_clock_exactly_empty_no_ack(self):
        result = self.run_main([("GET", self.HELLO), ("POST", self.reserve())],
                               clock=ScriptedClock([0.0, 1.0, 2.0, 8.0]))
        self.assertEqual(result[0], TEXT + "\n")
        self.assertEqual([c[0] for c in result[2]], ["GET", "POST"])

    def test_clock_never_started_zero_requests(self):
        opener = StubOpener([])
        self.mod._build_opener = lambda: opener
        self.mod.time.monotonic = ScriptedClock([100.0, 109.0, 109.0])
        sys.stdin = io.StringIO(json.dumps({"prompt": CMD % "hi", "cwd": self.tmp}))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            with self.assertRaises(SystemExit) as cm:
                self.mod.main()
        self.assertEqual(cm.exception.code, 0)
        self.assertEqual(out.getvalue(), "")
        self.assertEqual(opener.calls, [])

    # --- no HTTP at all --------------------------------------------------
    def test_command_prompt_zero_requests(self):
        out, _err, calls = self.run_main([], prompt=CMD % "/osszefoglalo")
        self.assertEqual(out, "")
        self.assertEqual(calls, [])

    def test_non_main_agent_zero_requests(self):
        out, _err, calls = self.run_main([], env={"MARVEEN_AGENT_ID": "sub-fixture"})
        self.assertEqual(out, "")
        self.assertEqual(calls, [])

    def test_scheduled_mention_of_command_reserves(self):
        prompt = "SCHEDULED TASK NOTICE\n" + CMD % "/status" + "\nanother " + CMD % "x"
        out, _err, calls = self.run_main(
            [("GET", self.HELLO), ("POST", self.reserve()), ("POST", self.ACKED)], prompt=prompt)
        self.assertEqual(out, TEXT + "\n")
        self.assertEqual([c[0] for c in calls], ["GET", "POST", "POST"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
