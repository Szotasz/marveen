#!/usr/bin/env python3
"""Unit tests for scripts/usage-collect.py.

Covers the pure-logic pieces: time formatting (fmt_reset/hours_until), the
generic de-dup gate (_should_fire), and compute_alerts() end-to-end against
synthetic snapshots -- no real network calls, no real ~/.codex or
~/.claude filesystem reads, no writes to store/.
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

_MODULE_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "usage-collect.py",
)

_spec = importlib.util.spec_from_file_location("usage_collect", _MODULE_PATH)
uc = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(uc)  # type: ignore[union-attr]


# The endpoint chain below is that of a main agent on the host's own login. Whatever .env or token file the checkout
# running these tests has must not decide it: only TestMainAgentLogin runs the real decision.
_real_main_agent_login = uc._main_agent_login
uc._main_agent_login = lambda: "host"


def _future_ts(**kwargs):
    return int((datetime.now(timezone.utc) + timedelta(**kwargs)).timestamp())


class TestFmtReset(unittest.TestCase):
    def test_none_returns_unknown(self):
        self.assertEqual(uc.fmt_reset(None), ("unknown", "unknown"))

    def test_garbage_returns_unknown(self):
        self.assertEqual(uc.fmt_reset("not-a-timestamp"), ("unknown", "unknown"))

    def test_days_away_relative_format(self):
        ts = _future_ts(days=6, hours=4)
        _, rel = uc.fmt_reset(ts)
        self.assertIn("days", rel)
        self.assertIn("hours", rel)

    def test_hours_away_relative_format(self):
        ts = _future_ts(hours=3, minutes=10)
        _, rel = uc.fmt_reset(ts)
        self.assertIn("hours", rel)
        self.assertIn("minutes", rel)
        self.assertNotIn("days", rel)

    def test_minutes_away_relative_format(self):
        ts = _future_ts(minutes=20)
        _, rel = uc.fmt_reset(ts)
        self.assertIn("minutes", rel)
        self.assertNotIn("hours", rel)

    def test_past_timestamp_is_most(self):
        ts = int((datetime.now(timezone.utc) - timedelta(hours=1)).timestamp())
        _, rel = uc.fmt_reset(ts)
        self.assertEqual(rel, "now")

    def test_local_string_has_the_zone_abbreviation(self):
        # The zone is pinned here: LOCAL_TZ is the install zone, so the runner's
        # own zone (UTC on CI) must not decide the marker.
        from zoneinfo import ZoneInfo
        ts = _future_ts(days=1)
        with patch.object(uc, "LOCAL_TZ", ZoneInfo("Europe/Budapest")):
            local_str, _ = uc.fmt_reset(ts)
        # e.g. "2026-07-23 14:45 CEST"
        self.assertRegex(local_str, r"CES?T$")
        with patch.object(uc, "LOCAL_TZ", ZoneInfo("America/New_York")):
            local_str, _ = uc.fmt_reset(ts)
        self.assertRegex(local_str, r"E[DS]T$")


class TestParseIsoToEpoch(unittest.TestCase):
    """_parse_iso_to_epoch() -- the Claude usage endpoint returns resets_at
    as ISO-8601 strings (e.g. "2026-07-22T16:29:59.627285+00:00"), not unix
    epochs like Codex does."""

    def test_none_returns_none(self):
        self.assertIsNone(uc._parse_iso_to_epoch(None))

    def test_non_string_returns_none(self):
        self.assertIsNone(uc._parse_iso_to_epoch(1784737800))

    def test_garbage_string_returns_none(self):
        self.assertIsNone(uc._parse_iso_to_epoch("not-a-date"))

    def test_iso_with_offset_parses_to_expected_epoch(self):
        epoch = uc._parse_iso_to_epoch("2026-07-22T16:29:59.627285+00:00")
        expected = datetime(2026, 7, 22, 16, 29, 59, 627285, tzinfo=timezone.utc).timestamp()
        self.assertAlmostEqual(epoch, expected, delta=0.001)

    def test_z_suffix_parses(self):
        # USAGE401DIAG910: Codex event timestamps end in 'Z'; fromisoformat
        # rejects that on Python < 3.11, so the parser normalises it.
        epoch = uc._parse_iso_to_epoch("2026-04-26T12:03:04.051Z")
        self.assertIsNotNone(epoch)
        # 2026-04-26T12:03:04Z == the same instant as +00:00
        self.assertAlmostEqual(epoch, uc._parse_iso_to_epoch("2026-04-26T12:03:04.051+00:00"), places=3)

    def test_iso_without_offset_assumes_utc(self):
        epoch = uc._parse_iso_to_epoch("2026-07-22T16:29:59")
        expected = datetime(2026, 7, 22, 16, 29, 59, tzinfo=timezone.utc).timestamp()
        self.assertAlmostEqual(epoch, expected, delta=0.001)

    def test_result_feeds_fmt_reset_without_crashing(self):
        # end-to-end: an ISO string converted here must still format cleanly.
        future_iso = (datetime.now(timezone.utc) + timedelta(hours=5)).isoformat()
        epoch = uc._parse_iso_to_epoch(future_iso)
        local_str, rel = uc.fmt_reset(epoch)
        self.assertNotEqual(local_str, "unknown")
        self.assertIn("hours", rel)


class TestHoursUntil(unittest.TestCase):
    def test_none_returns_none(self):
        self.assertIsNone(uc.hours_until(None))

    def test_garbage_returns_none(self):
        self.assertIsNone(uc.hours_until("nope"))

    def test_computes_approximately(self):
        ts = _future_ts(hours=10)
        hrs = uc.hours_until(ts)
        self.assertAlmostEqual(hrs, 10, delta=0.1)

    def test_negative_for_past(self):
        ts = int((datetime.now(timezone.utc) - timedelta(hours=2)).timestamp())
        hrs = uc.hours_until(ts)
        self.assertLess(hrs, 0)


class TestShouldFire(unittest.TestCase):
    def test_cross_fires_only_on_new_crossing(self):
        state = {}
        now = 1000.0
        self.assertTrue(uc._should_fire(state, "k", True, "cross", now))
        # still true next run -- must NOT re-fire
        self.assertFalse(uc._should_fire(state, "k", True, "cross", now + 10))
        # drops false -- resets
        self.assertFalse(uc._should_fire(state, "k", False, "cross", now + 20))
        # true again -- new crossing, fires
        self.assertTrue(uc._should_fire(state, "k", True, "cross", now + 30))

    def test_cross_refire_respects_interval(self):
        state = {}
        now = 1000.0
        self.assertTrue(uc._should_fire(state, "k", True, "cross_refire", now, refire_seconds=100))
        # too soon -- no re-fire
        self.assertFalse(uc._should_fire(state, "k", True, "cross_refire", now + 50, refire_seconds=100))
        # interval elapsed -- re-fires while still ongoing
        self.assertTrue(uc._should_fire(state, "k", True, "cross_refire", now + 150, refire_seconds=100))

    def test_throttle_fires_once_then_waits_full_interval(self):
        state = {}
        now = 1000.0
        self.assertTrue(uc._should_fire(state, "k", True, "throttle", now, refire_seconds=200))
        self.assertFalse(uc._should_fire(state, "k", True, "throttle", now + 100, refire_seconds=200))
        self.assertTrue(uc._should_fire(state, "k", True, "throttle", now + 250, refire_seconds=200))

    def test_condition_false_never_fires(self):
        state = {}
        self.assertFalse(uc._should_fire(state, "k", False, "cross", 1000.0))
        self.assertFalse(uc._should_fire(state, "k", False, "throttle", 1000.0, refire_seconds=1))


class TestCollectClaudeAuthoritative(unittest.TestCase):
    """_collect_claude_authoritative() against the REAL api/oauth/usage
    response shape: windows are TOP-LEVEL keys (not nested under
    "rate_limits"), percent comes from "utilization", resets_at is an
    ISO-8601 string, and a window may be null."""

    def _mock_response(self, payload):
        body = json.dumps(payload).encode("utf-8")
        cm = MagicMock()
        cm.__enter__.return_value.read.return_value = body
        cm.__exit__.return_value = False
        return cm

    def test_parses_top_level_windows_with_utilization_and_iso_resets(self):
        payload = {
            "five_hour": {
                "utilization": 10.0,
                "resets_at": "2026-07-22T16:29:59.627285+00:00",
                "limit_dollars": 1, "used_dollars": 0.1, "remaining_dollars": 0.9,
            },
            "seven_day": {
                "utilization": 57.0,
                "resets_at": "2026-07-25T13:59:59.000000+00:00",
            },
            "seven_day_opus": None,
            "seven_day_sonnet": None,
            "seven_day_oauth_apps": {"utilization": 3.0, "resets_at": "2026-07-25T13:59:59Z"},
            "spend": {"amount": 12.3},
            "limits": {"foo": "bar"},
        }
        with patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", return_value=self._mock_response(payload)):
            windows, err, err_kind = uc._collect_claude_authoritative()

        self.assertIsNone(err)
        self.assertIsNone(err_kind)
        self.assertIn("five_hour", windows)
        self.assertIn("seven_day", windows)
        # nulls skipped gracefully, no crash
        self.assertNotIn("seven_day_opus", windows)
        self.assertNotIn("seven_day_sonnet", windows)
        # unrelated top-level keys ignored
        self.assertNotIn("seven_day_oauth_apps", windows)
        self.assertNotIn("spend", windows)

        self.assertEqual(windows["five_hour"]["used_percent"], 10.0)
        self.assertIsInstance(windows["five_hour"]["resets_at"], float)
        expected_epoch = datetime(2026, 7, 22, 16, 29, 59, 627285, tzinfo=timezone.utc).timestamp()
        self.assertAlmostEqual(windows["five_hour"]["resets_at"], expected_epoch, delta=0.001)
        self.assertEqual(windows["seven_day"]["used_percent"], 57.0)

    def test_all_windows_null_returns_error_not_crash(self):
        payload = {"five_hour": None, "seven_day": None, "seven_day_opus": None, "seven_day_sonnet": None}
        with patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", return_value=self._mock_response(payload)):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertIsNotNone(err)
        self.assertEqual(err_kind, "transient")

    # USAGE401FALLBACK1123: a 401 refuses the SOURCE; the next one gets a try.
    def _sources(self, available):
        def read(skip=()):
            for name in ("credentials_file", "keychain", "env_file"):
                if name in available and name not in skip:
                    return available[name], name
            return None, None
        return read

    def _urlopen_by_token(self, answers):
        import urllib.error
        seen = []
        def opener(req, timeout=10):
            token = req.headers["Authorization"].split(" ", 1)[1]
            seen.append(token)
            code = answers[token]
            if code == 200:
                return self._mock_response({"five_hour": {"utilization": 5.0, "resets_at": "2026-07-22T16:29:59Z"}})
            raise urllib.error.HTTPError(req.full_url, code, "x", {}, None)
        return opener, seen

    def test_stale_credentials_file_401_falls_through_to_keychain(self):
        opener, seen = self._urlopen_by_token({"stale": 401, "good": 200})
        with patch.object(uc, "_read_claude_token", side_effect=self._sources({"credentials_file": "stale", "keychain": "good"})), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", side_effect=opener):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(err)
        self.assertEqual(windows["five_hour"]["used_percent"], 5.0)
        self.assertEqual(seen, ["stale", "good"])

    def test_every_source_401_is_permanent_and_names_them(self):
        opener, seen = self._urlopen_by_token({"a": 401, "b": 401, "c": 401})
        with patch.object(uc, "_read_claude_token", side_effect=self._sources({"credentials_file": "a", "keychain": "b", "env_file": "c"})), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", side_effect=opener):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertEqual(err_kind, "permanent")
        self.assertIn("HTTP 401", err)
        self.assertIn("credentials_file, keychain, env_file", err)
        self.assertEqual(seen, ["a", "b", "c"])

    def test_403_does_not_fall_through(self):
        opener, seen = self._urlopen_by_token({"a": 403, "b": 200})
        with patch.object(uc, "_read_claude_token", side_effect=self._sources({"credentials_file": "a", "keychain": "b"})), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", side_effect=opener):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertEqual(err_kind, "permanent")
        self.assertIn("HTTP 403", err)
        self.assertEqual(seen, ["a"])

    def test_env_setup_token_403_alone_says_the_auth_mode(self):
        # ISSUE3159: a 403 on the .env setup-token is by design, not a scope to fix: the error says so.
        opener, seen = self._urlopen_by_token({"setup": 403})
        with patch.object(uc, "_read_claude_token", side_effect=self._sources({"env_file": "setup"})), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", side_effect=opener):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertEqual(err_kind, "permanent")
        self.assertEqual(err, "HTTP 403 (env_file token): not available on this auth mode (the usage endpoint does not accept a setup-token)")

    def test_401_then_403_reports_the_401_first(self):
        # Geri #3073: a stale file (401) and a .env setup-token (403 by design) must not read as a scope problem.
        opener, seen = self._urlopen_by_token({"stale": 401, "setup": 403})
        with patch.object(uc, "_read_claude_token", side_effect=self._sources({"credentials_file": "stale", "env_file": "setup"})), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", side_effect=opener):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertEqual(err_kind, "permanent")
        self.assertTrue(err.startswith("HTTP 401 (credentials_file token)"), err)
        self.assertIn("then HTTP 403 (env_file token)", err)

    def test_a_redirect_is_not_followed(self):
        # Dani #3073 N1: the bearer must never follow a redirect to another host.
        import http.server, threading
        hits = []

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append((self.path, self.headers.get("Authorization")))
                if self.path == "/start":
                    self.send_response(302)
                    self.send_header("Location", "http://127.0.0.1:%d/landed" % srv.server_address[1])
                    self.end_headers()
                else:
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"{}")

            def log_message(self, *a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            import urllib.request, urllib.error
            req = urllib.request.Request("http://127.0.0.1:%d/start" % srv.server_address[1], headers={"Authorization": "Bearer x"})
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req, timeout=5)
            self.assertEqual(ctx.exception.code, 302)
            self.assertEqual([p for p, _ in hits], ["/start"])
        finally:
            srv.shutdown()

    def test_read_claude_token_skips_named_sources(self):
        with patch.object(uc, "_read_keychain_token", return_value="kc"), \
             patch("os.path.exists", return_value=False):
            self.assertEqual(uc._read_claude_token(), ("kc", "keychain"))
            self.assertEqual(uc._read_claude_token(skip=("keychain",)), (None, None))

    def test_no_token_returns_no_token_kind(self):
        with patch.object(uc, "_read_claude_token", return_value=(None, None)):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertIn("no oauth token", err)
        self.assertEqual(err_kind, "no_token")

    def test_403_returns_permanent_kind(self):
        http_err = urllib.error.HTTPError("https://api.anthropic.com/api/oauth/usage", 403, "Forbidden", {}, None)
        with patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", side_effect=http_err):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertEqual(err_kind, "permanent")
        self.assertIn("403", err)

    def test_401_returns_permanent_kind(self):
        # USAGE401DIAG910: 401 (expired/invalid token) must NOT be transient --
        # a transient classification serves the stale authoritative cache and
        # hides that the token needs refreshing. It was misclassified before.
        http_err = urllib.error.HTTPError("https://api.anthropic.com/api/oauth/usage", 401, "Unauthorized", {}, None)
        with patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", side_effect=http_err):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertEqual(err_kind, "permanent")
        self.assertIn("401", err)

    def test_429_returns_transient_kind(self):
        http_err = urllib.error.HTTPError("https://api.anthropic.com/api/oauth/usage", 429, "Too Many Requests", {}, None)
        with patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", side_effect=http_err):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertEqual(err_kind, "transient")
        self.assertIn("429", err)

    def test_5xx_returns_transient_kind(self):
        http_err = urllib.error.HTTPError("https://api.anthropic.com/api/oauth/usage", 503, "Service Unavailable", {}, None)
        with patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", side_effect=http_err):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertEqual(err_kind, "transient")

    def test_timeout_returns_transient_kind(self):
        with patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
             patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
             patch("urllib.request.urlopen", side_effect=TimeoutError("timed out")):
            windows, err, err_kind = uc._collect_claude_authoritative()
        self.assertIsNone(windows)
        self.assertEqual(err_kind, "transient")


class TestReadCachedClaudeAuthoritative(unittest.TestCase):
    """_read_cached_claude_authoritative() -- reused by collect_claude() to
    avoid losing real numbers to a transient 429/5xx during the freshness
    window."""

    def _write_latest(self, path, source, windows, generated_at):
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"generated_at": generated_at, "claude": {"source": source, "windows": windows}}, f)

    def test_missing_file_returns_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = os.path.join(tmp, "nope.json")
            with patch.object(uc, "LATEST_PATH", missing):
                windows, age = uc._read_cached_claude_authoritative(90)
        self.assertIsNone(windows)
        self.assertIsNone(age)

    def test_fresh_authoritative_cache_returned_with_age(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "usage-latest.json")
            ts = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
            windows = {"five_hour": {"used_percent": 11.0, "resets_at": 123.0}}
            self._write_latest(path, "authoritative", windows, ts)
            with patch.object(uc, "LATEST_PATH", path):
                got_windows, age = uc._read_cached_claude_authoritative(90)
        self.assertEqual(got_windows, windows)
        self.assertAlmostEqual(age, 5, delta=0.5)

    def test_stale_cache_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "usage-latest.json")
            ts = (datetime.now(timezone.utc) - timedelta(minutes=200)).isoformat()
            self._write_latest(path, "authoritative", {"five_hour": {"used_percent": 1}}, ts)
            with patch.object(uc, "LATEST_PATH", path):
                got_windows, age = uc._read_cached_claude_authoritative(90)
        self.assertIsNone(got_windows)
        self.assertIsNone(age)

    def test_estimate_source_cache_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "usage-latest.json")
            ts = datetime.now(timezone.utc).isoformat()
            self._write_latest(path, "estimate", {}, ts)
            with patch.object(uc, "LATEST_PATH", path):
                got_windows, age = uc._read_cached_claude_authoritative(90)
        self.assertIsNone(got_windows)
        self.assertIsNone(age)

    def test_previously_cached_source_is_itself_reusable(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "usage-latest.json")
            ts = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
            windows = {"seven_day": {"used_percent": 58.0, "resets_at": 456.0}}
            self._write_latest(path, "authoritative_cached", windows, ts)
            with patch.object(uc, "LATEST_PATH", path):
                got_windows, age = uc._read_cached_claude_authoritative(90)
        self.assertEqual(got_windows, windows)

    def test_corrupt_json_returns_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "usage-latest.json")
            with open(path, "w") as f:
                f.write("{not valid json")
            with patch.object(uc, "LATEST_PATH", path):
                got_windows, age = uc._read_cached_claude_authoritative(90)
        self.assertIsNone(got_windows)
        self.assertIsNone(age)


class TestCollectClaudeCacheFallback(unittest.TestCase):
    """collect_claude() end-to-end: a transient failure (429) must reuse a
    fresh cached authoritative snapshot instead of dropping to the token
    estimate; a stale/absent cache, a 403, or no token must still fall
    back to the estimate."""

    def setUp(self):
        # The header entry (TestRatelimitHeaderSource) would spawn node with the fake token: keep it out.
        p = patch.object(uc, "_collect_claude_ratelimit_headers", return_value=(None, "not run in this test"))
        p.start()
        self.addCleanup(p.stop)

    def _write_latest(self, path, source, windows, generated_at):
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"generated_at": generated_at, "claude": {"source": source, "windows": windows}}, f)

    def test_429_with_fresh_cache_reuses_authoritative_cached_no_estimate(self):
        with tempfile.TemporaryDirectory() as tmp:
            latest_path = os.path.join(tmp, "usage-latest.json")
            fresh_ts = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
            cached_windows = {"five_hour": {"used_percent": 11.0, "resets_at": 1234.0}}
            self._write_latest(latest_path, "authoritative", cached_windows, fresh_ts)

            http_err = urllib.error.HTTPError("url", 429, "Too Many Requests", {}, None)
            with patch.object(uc, "LATEST_PATH", latest_path), \
                 patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
                 patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
                 patch("urllib.request.urlopen", side_effect=http_err), \
                 patch.object(uc, "_collect_claude_estimate") as mock_estimate:
                result = uc.collect_claude()

            mock_estimate.assert_not_called()
            self.assertEqual(result["source"], "authoritative_cached")
            self.assertEqual(result["windows"], cached_windows)
            self.assertIn("cache_age_minutes", result)
            self.assertLess(result["cache_age_minutes"], 10)

    def test_401_with_fresh_cache_still_falls_back_to_estimate(self):
        # USAGE401DIAG910, the load-bearing case: even with a FRESH cache, a 401
        # must NOT be served from it (that would report the last good numbers as
        # current and mask the expired token). It goes to the estimate instead.
        with tempfile.TemporaryDirectory() as tmp:
            latest_path = os.path.join(tmp, "usage-latest.json")
            fresh_ts = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
            self._write_latest(latest_path, "authoritative", {"five_hour": {"used_percent": 11.0, "resets_at": 1234.0}}, fresh_ts)

            http_err = urllib.error.HTTPError("url", 401, "Unauthorized", {}, None)
            with patch.object(uc, "LATEST_PATH", latest_path), \
                 patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
                 patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
                 patch("urllib.request.urlopen", side_effect=http_err), \
                 patch.object(uc, "_collect_claude_estimate", return_value={"seven_day_est_tokens": 42}) as mock_estimate:
                result = uc.collect_claude()

            mock_estimate.assert_called_once()
            self.assertEqual(result["source"], "estimate")
            self.assertNotEqual(result["source"], "authoritative_cached")
            self.assertIn("401", result.get("auth_error", ""))

    def test_429_with_stale_cache_falls_back_to_estimate(self):
        with tempfile.TemporaryDirectory() as tmp:
            latest_path = os.path.join(tmp, "usage-latest.json")
            stale_ts = (datetime.now(timezone.utc) - timedelta(minutes=200)).isoformat()
            self._write_latest(latest_path, "authoritative", {"five_hour": {"used_percent": 1}}, stale_ts)

            http_err = urllib.error.HTTPError("url", 429, "Too Many Requests", {}, None)
            with patch.object(uc, "LATEST_PATH", latest_path), \
                 patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
                 patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
                 patch("urllib.request.urlopen", side_effect=http_err), \
                 patch.object(uc, "_collect_claude_estimate", return_value={"seven_day_est_tokens": 42}) as mock_estimate:
                result = uc.collect_claude()

            mock_estimate.assert_called_once()
            self.assertEqual(result["source"], "estimate")
            self.assertEqual(result.get("seven_day_est_tokens"), 42)

    def test_429_with_no_cache_file_falls_back_to_estimate(self):
        with tempfile.TemporaryDirectory() as tmp:
            latest_path = os.path.join(tmp, "usage-latest.json")  # never written
            http_err = urllib.error.HTTPError("url", 429, "Too Many Requests", {}, None)
            with patch.object(uc, "LATEST_PATH", latest_path), \
                 patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
                 patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
                 patch("urllib.request.urlopen", side_effect=http_err), \
                 patch.object(uc, "_collect_claude_estimate", return_value={}) as mock_estimate:
                result = uc.collect_claude()

            mock_estimate.assert_called_once()
            self.assertEqual(result["source"], "estimate")

    def test_403_skips_cache_even_if_fresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            latest_path = os.path.join(tmp, "usage-latest.json")
            fresh_ts = datetime.now(timezone.utc).isoformat()
            self._write_latest(latest_path, "authoritative", {"five_hour": {"used_percent": 11}}, fresh_ts)

            http_err = urllib.error.HTTPError("url", 403, "Forbidden", {}, None)
            with patch.object(uc, "LATEST_PATH", latest_path), \
                 patch.object(uc, "_read_claude_token", return_value=("fake-token", "test")), \
                 patch.object(uc, "_claude_cli_version", return_value="1.2.3"), \
                 patch("urllib.request.urlopen", side_effect=http_err), \
                 patch.object(uc, "_collect_claude_estimate", return_value={}) as mock_estimate:
                result = uc.collect_claude()

            mock_estimate.assert_called_once()
            self.assertEqual(result["source"], "estimate")
            self.assertIn("403", result["auth_error"])

    def test_no_token_skips_cache_even_if_fresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            latest_path = os.path.join(tmp, "usage-latest.json")
            fresh_ts = datetime.now(timezone.utc).isoformat()
            self._write_latest(latest_path, "authoritative", {"five_hour": {"used_percent": 11}}, fresh_ts)

            with patch.object(uc, "LATEST_PATH", latest_path), \
                 patch.object(uc, "_read_claude_token", return_value=(None, None)), \
                 patch.object(uc, "_collect_claude_estimate", return_value={}) as mock_estimate:
                result = uc.collect_claude()

            mock_estimate.assert_called_once()
            self.assertEqual(result["source"], "estimate")


class TestRatelimitHeaderSource(unittest.TestCase):
    """collect_claude() last-resort source: when oauth/usage, the statusLine
    file and (after a transient failure) the fresh authoritative cache gave
    nothing, the compiled entry dist/claude-ratelimit-reading.js reads the
    rate-limit headers (source "ratelimit_headers"). No node, no network:
    subprocess.run is patched; a sentinel string stands in for the token."""

    SENTINEL = "fake-token-SENTINEL-NEVER-PRINT"
    WINDOWS = {
        "five_hour": {"used_percent": 35.0, "resets_at": 1794300000, "status": "allowed"},
        "seven_day": {"used_percent": 22.0, "resets_at": 1794800000, "status": "allowed_warning"},
    }

    def _collect(self, run_result, auth=(None, "HTTP 403 (env_file token)", "permanent"), cached=(None, None), built=True):
        seen = []

        def fake_run(argv, **kw):
            seen.append((argv, kw))
            if isinstance(run_result, BaseException):
                raise run_result
            return subprocess.CompletedProcess(argv, 0, stdout=run_result, stderr="")

        real_isfile = os.path.isfile
        with patch.object(uc, "_collect_claude_authoritative", return_value=auth), \
             patch.object(uc, "_read_claude_statusline", return_value=(None, None)), \
             patch.object(uc, "_read_cached_claude_authoritative", return_value=cached), \
             patch.object(uc, "_read_claude_token", return_value=(self.SENTINEL, "env_file")), \
             patch.object(uc.os.path, "isfile", side_effect=lambda p: built if p == uc.RATELIMIT_ENTRY else real_isfile(p)), \
             patch.object(uc.subprocess, "run", side_effect=fake_run), \
             patch.object(uc, "_collect_claude_estimate", return_value={"files_scanned": 0}) as est:
            result = uc.collect_claude()
        return result, seen, est

    def _ok(self):
        return json.dumps({"ok": True, "windows": self.WINDOWS}) + "\n"

    def test_entry_reading_gives_a_trusted_snapshot(self):
        result, seen, est = self._collect(self._ok())
        est.assert_not_called()
        self.assertEqual(result["source"], "ratelimit_headers")
        self.assertEqual(result["windows"], self.WINDOWS)
        self.assertIn("measured_at", result)
        self.assertIn("403", result["auth_error"])
        # one entry run; the token only in its environment, never in argv
        self.assertEqual(len(seen), 1)
        argv, kw = seen[0]
        self.assertEqual(argv, ["node", uc.RATELIMIT_ENTRY])
        self.assertEqual(kw["env"]["CLAUDE_RATELIMIT_TOKEN"], self.SENTINEL)
        self.assertNotIn(self.SENTINEL, " ".join(argv))

    def test_fresh_cache_after_a_transient_failure_wins_and_the_entry_does_not_run(self):
        # #2839 B1: the authoritative cache is what the plan rotation sees; a header reading must not replace it.
        cached = ({"five_hour": {"used_percent": 50.0, "resets_at": 1794300000}}, 12.0)
        result, seen, est = self._collect(self._ok(), auth=(None, "HTTP 429", "transient"), cached=cached)
        self.assertEqual(result["source"], "authoritative_cached")
        self.assertEqual(seen, [])
        est.assert_not_called()

    def test_transient_failure_without_a_fresh_cache_runs_the_entry(self):
        result, seen, _ = self._collect(self._ok(), auth=(None, "HTTP 429", "transient"), cached=(None, None))
        self.assertEqual(result["source"], "ratelimit_headers")
        self.assertEqual(len(seen), 1)

    def test_entry_without_a_reading_falls_back_to_estimate_with_reason(self):
        out = json.dumps({"ok": False, "reason": "rate_limited (HTTP 429)"}) + "\n"
        result, _, est = self._collect(out)
        est.assert_called_once()
        self.assertEqual(result["source"], "estimate")
        self.assertNotIn("windows", result)
        self.assertEqual(result["ratelimit_headers_error"], "rate_limited (HTTP 429) (env_file token)")

    def test_entry_not_built_falls_back_to_estimate(self):
        result, seen, est = self._collect(self._ok(), built=False)
        self.assertEqual(seen, [])
        est.assert_called_once()
        self.assertEqual(result["ratelimit_headers_error"], "dist/claude-ratelimit-reading.js not built")

    def test_token_never_in_output(self):
        # A crash or garbage output whose text carries the token must not leak it: only the exception type is recorded.
        cases = [
            subprocess.TimeoutExpired(["node", self.SENTINEL], 10, output=self.SENTINEL),
            f"not json {self.SENTINEL}",
            self._ok(),
        ]
        for case in cases:
            result, _, _ = self._collect(case)
            snapshot = {"generated_at": "2026-11-16T00:00:00+00:00", "generated_at_local": "x",
                        "codex": {"ok": False, "error": "n/a"}, "claude": result}
            out = json.dumps(result) + uc.render_summary(snapshot)
            self.assertNotIn("SENTINEL", out)
        self.assertEqual(self._collect(cases[0])[0]["ratelimit_headers_error"], "TimeoutExpired")
        self.assertEqual(self._collect(cases[1])[0]["ratelimit_headers_error"], "JSONDecodeError")

    def test_summary_shows_the_windows_for_the_new_source(self):
        result, _, _ = self._collect(self._ok())
        snapshot = {"generated_at": "2026-11-16T00:00:00+00:00", "generated_at_local": "x",
                    "codex": {"ok": False, "error": "n/a"}, "claude": result}
        text = uc.render_summary(snapshot)
        self.assertIn("rate-limit headers", text)
        self.assertIn("weekly limit: 22.0% used", text)


def _resets_at_for_elapsed(now, window_len_sec, elapsed_fraction):
    """Build a resets_at epoch such that, measured from `now`, exactly
    elapsed_fraction of a window_len_sec-long window has passed."""
    return (now + timedelta(seconds=window_len_sec * (1 - elapsed_fraction))).timestamp()


class TestComputePace(unittest.TestCase):
    """compute_pace() -- the time-proportional usage-vs-elapsed model shared
    by every window of every provider."""

    NOW = datetime(2026, 7, 22, 12, 0, 0, tzinfo=timezone.utc)
    WEEK = 7 * 86400

    def test_missing_used_percent_returns_none(self):
        resets_at = _resets_at_for_elapsed(self.NOW, self.WEEK, 0.2)
        self.assertIsNone(uc.compute_pace(None, resets_at, self.WEEK, self.NOW))

    def test_missing_resets_at_returns_none(self):
        self.assertIsNone(uc.compute_pace(50.0, None, self.WEEK, self.NOW))

    def test_missing_window_length_returns_none(self):
        resets_at = _resets_at_for_elapsed(self.NOW, self.WEEK, 0.2)
        self.assertIsNone(uc.compute_pace(50.0, resets_at, None, self.NOW))
        self.assertIsNone(uc.compute_pace(50.0, resets_at, 0, self.NOW))

    def test_50_percent_at_20_percent_elapsed(self):
        # Example from the spec: 50% used at 20% elapsed -> overuse pace.
        resets_at = _resets_at_for_elapsed(self.NOW, self.WEEK, 0.2)
        pace = uc.compute_pace(50.0, resets_at, self.WEEK, self.NOW)
        self.assertAlmostEqual(pace["elapsed_fraction"], 0.2, places=6)
        self.assertAlmostEqual(pace["used_fraction"], 0.5, places=6)
        self.assertAlmostEqual(pace["pace_ratio"], 2.5, places=6)
        self.assertIsNotNone(pace["projected_exhaustion_epoch"])
        # constant-burn-rate exhaustion happens at elapsed/used_fraction == 2x elapsed time
        expected_epoch = self.NOW.timestamp() + self.WEEK * 0.2
        self.assertAlmostEqual(pace["projected_exhaustion_epoch"], expected_epoch, delta=1.0)
        self.assertLess(pace["projected_exhaustion_epoch"], pace["resets_at"])

    def test_10_percent_at_57_percent_elapsed(self):
        # Example from the spec: 10% used at 57% elapsed -> underuse pace.
        resets_at = _resets_at_for_elapsed(self.NOW, self.WEEK, 0.57)
        pace = uc.compute_pace(10.0, resets_at, self.WEEK, self.NOW)
        self.assertAlmostEqual(pace["elapsed_fraction"], 0.57, places=6)
        self.assertAlmostEqual(pace["pace_ratio"], 10.0 / 57.0, places=4)

    def test_elapsed_fraction_clamped_to_zero_for_future_looking_reset(self):
        # resets_at further out than a full window away -- degenerate/stale
        # input, must clamp instead of going negative.
        resets_at = (self.NOW + timedelta(seconds=self.WEEK * 2)).timestamp()
        pace = uc.compute_pace(10.0, resets_at, self.WEEK, self.NOW)
        self.assertEqual(pace["elapsed_fraction"], 0.0)
        self.assertIsNone(pace["pace_ratio"])  # guarded div-by-~0

    def test_elapsed_fraction_clamped_to_one_when_overdue(self):
        resets_at = (self.NOW - timedelta(hours=1)).timestamp()  # already past reset
        pace = uc.compute_pace(80.0, resets_at, self.WEEK, self.NOW)
        self.assertEqual(pace["elapsed_fraction"], 1.0)
        self.assertAlmostEqual(pace["pace_ratio"], 0.8, places=6)

    def test_zero_used_percent_has_no_projection(self):
        resets_at = _resets_at_for_elapsed(self.NOW, self.WEEK, 0.5)
        pace = uc.compute_pace(0.0, resets_at, self.WEEK, self.NOW)
        self.assertEqual(pace["used_fraction"], 0.0)
        self.assertIsNone(pace["projected_exhaustion_epoch"])


class TestWindowLengthAndIteration(unittest.TestCase):
    """_window_length_seconds() / _iter_pace_windows() -- how windows are
    discovered and sized for the pace engine."""

    def test_claude_window_lengths(self):
        self.assertEqual(uc._window_length_seconds("claude_five_hour", {}), 5 * 3600)
        self.assertEqual(uc._window_length_seconds("claude_seven_day", {}), 7 * 86400)
        self.assertEqual(uc._window_length_seconds("claude_seven_day_opus", {}), 7 * 86400)
        self.assertEqual(uc._window_length_seconds("claude_seven_day_sonnet", {}), 7 * 86400)

    def test_claude_unknown_window_key_returns_none(self):
        self.assertIsNone(uc._window_length_seconds("claude_some_new_window", {}))

    def test_codex_window_length_from_window_minutes(self):
        self.assertEqual(uc._window_length_seconds("codex_weekly", {"window_minutes": 10080}), 10080 * 60)
        self.assertEqual(uc._window_length_seconds("codex_five_hour", {"window_minutes": 300}), 300 * 60)

    def test_codex_missing_window_minutes_returns_none(self):
        self.assertIsNone(uc._window_length_seconds("codex_weekly", {}))

    def test_iter_skips_estimate_source(self):
        snap = {
            "claude": {"ok": True, "source": "estimate", "windows": {
                "seven_day": {"used_percent": 1, "resets_at": 1},
            }},
            "codex": {"ok": True, "source": "authoritative", "windows": {
                "weekly": {"used_percent": 1, "resets_at": 1, "window_minutes": 10080},
            }},
        }
        keys = [k for k, _, _ in uc._iter_pace_windows(snap)]
        self.assertIn("codex_weekly", keys)
        self.assertNotIn("claude_seven_day", keys)

    def test_iter_includes_authoritative_cached_claude(self):
        snap = {
            "claude": {"ok": True, "source": "authoritative_cached", "windows": {
                "seven_day": {"used_percent": 1, "resets_at": 1},
            }},
            "codex": {"ok": False, "source": "authoritative", "windows": {}},
        }
        keys = [k for k, _, _ in uc._iter_pace_windows(snap)]
        self.assertIn("claude_seven_day", keys)

    def test_iter_yields_every_window_of_every_source_with_real_numbers(self):
        for source in ("authoritative", "authoritative_cached", "mod", "statusline", "ratelimit_headers"):
            snap = {"claude": {"ok": True, "source": source, "windows": {
                "five_hour": {"used_percent": 1, "resets_at": 1}, "seven_day": {"used_percent": 1, "resets_at": 1}}}}
            self.assertEqual([k for k, _, _ in uc._iter_pace_windows(snap)], ["claude_five_hour", "claude_seven_day"], source)
        for source in ("estimate", "claude-plans-state", None):
            snap = {"claude": {"ok": True, "source": source, "windows": {"seven_day": {"used_percent": 1, "resets_at": 1}}}}
            self.assertEqual(list(uc._iter_pace_windows(snap)), [], source)

    def test_iter_skips_not_ok(self):
        snap = {
            "claude": {"ok": False, "source": "authoritative", "windows": {
                "seven_day": {"used_percent": 1, "resets_at": 1},
            }},
            "codex": {"ok": False, "source": "authoritative", "windows": {}},
        }
        self.assertEqual(list(uc._iter_pace_windows(snap)), [])


class TestComputeAlerts(unittest.TestCase):
    """compute_alerts() end-to-end: OVERUSE / UNDERUSE / near-exhaustion
    bands, the early-window guard, provider-agnostic pace engine, and
    de-dup throttling -- all against synthetic snapshots with a fixed
    `now` so nothing depends on real wall-clock time."""

    NOW = datetime(2026, 7, 22, 12, 0, 0, tzinfo=timezone.utc)
    WEEK = 7 * 86400
    FIVE_H = 5 * 3600

    def _resets_at(self, window_len_sec, elapsed_fraction, now=None):
        return _resets_at_for_elapsed(now or self.NOW, window_len_sec, elapsed_fraction)

    def _snapshot(self, claude_ok=True, claude_source="authoritative", claude_windows=None,
                  codex_ok=True, codex_source="authoritative", codex_windows=None):
        return {
            "claude": {"ok": claude_ok, "source": claude_source, "windows": claude_windows or {}},
            "codex": {"ok": codex_ok, "source": codex_source, "windows": codex_windows or {}},
        }

    # --- silence when on-pace / too early ---------------------------------

    def test_no_alerts_when_on_pace(self):
        snap = self._snapshot(
            claude_windows={"seven_day": {"used_percent": 20, "resets_at": self._resets_at(self.WEEK, 0.2)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertEqual(alerts, [])

    def test_early_window_stays_silent_even_if_off_pace(self):
        # 50% used at 5% elapsed would normally be wildly over-pace, but the
        # min-elapsed guard (0.15) suppresses early-window noise.
        snap = self._snapshot(
            claude_windows={"seven_day": {"used_percent": 50, "resets_at": self._resets_at(self.WEEK, 0.05)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertEqual(alerts, [])

    def test_estimate_source_never_alerts(self):
        snap = self._snapshot(
            claude_source="estimate",
            claude_windows={"seven_day": {"used_percent": 99, "resets_at": self._resets_at(self.WEEK, 0.99)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertEqual(alerts, [])

    # --- the main agent's own readings (QUOTAALERTSRC1223) -------------------

    def test_each_own_session_source_gives_the_pace_and_the_near_full_alert(self):
        for source in ("mod", "statusline", "ratelimit_headers"):
            windows = {"five_hour": {"used_percent": 95, "resets_at": self._resets_at(self.FIVE_H, 0.9)},
                       "seven_day": {"used_percent": 50, "resets_at": self._resets_at(self.WEEK, 0.2)}}
            alerts = uc.compute_alerts(self._snapshot(claude_source=source, claude_windows=windows), {}, now_utc=self.NOW)
            self.assertEqual(len(alerts), 2, (source, alerts))
            self.assertIn("5-hour limit nearly exhausted (95%)", alerts[0])
            self.assertIn("OVERUSE: weekly limit 50% used at 20% elapsed", alerts[1])

    def test_a_window_the_reading_does_not_have_gives_no_alert_and_keeps_its_state(self):
        for source in ("mod", "statusline", "ratelimit_headers"):
            five_hour = {"used_percent": 95, "resets_at": self._resets_at(self.FIVE_H, 0.9)}
            week = {"used_percent": 20, "resets_at": self._resets_at(self.WEEK, 0.2)}
            state = {}
            both = self._snapshot(claude_source=source, claude_windows={"five_hour": five_hour, "seven_day": week})
            self.assertEqual(len(uc.compute_alerts(both, state, now_utc=self.NOW)), 1, source)
            kept = {k: dict(v) for k, v in state.items() if k.startswith("claude_five_hour")}
            self.assertTrue(kept["claude_five_hour_near_exhaustion"]["active"])
            week_only = self._snapshot(claude_source=source, claude_windows={"seven_day": week})
            week_only["claude"]["windows_not_seen"] = ["five_hour", "seven_day_opus", "seven_day_sonnet"]
            self.assertEqual(uc.compute_alerts(week_only, state, now_utc=self.NOW + timedelta(minutes=15)), [], source)
            self.assertEqual({k: v for k, v in state.items() if k.startswith("claude_five_hour")}, kept, source)
            # Seen again within the refire gap: the same warning is not repeated.
            self.assertEqual(uc.compute_alerts(both, state, now_utc=self.NOW + timedelta(minutes=20)), [], source)

    # --- OVERUSE ------------------------------------------------------------

    def test_overuse_fires_with_projection_50pct_at_20pct_elapsed(self):
        snap = self._snapshot(
            claude_windows={"seven_day": {"used_percent": 50, "resets_at": self._resets_at(self.WEEK, 0.2)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertEqual(len(alerts), 1)
        a = alerts[0]
        self.assertIn("OVERUSE", a)
        self.assertIn("weekly limit", a)
        self.assertIn("50%", a)
        self.assertIn("20%", a)
        self.assertIn("2.5x", a)
        self.assertIn("run out", a)
        self.assertIn("reset", a)

    def test_overuse_silent_below_pace_ratio_threshold(self):
        # 25% used at 20% elapsed -> pace 1.25, under the 1.5 over-threshold.
        snap = self._snapshot(
            claude_windows={"seven_day": {"used_percent": 25, "resets_at": self._resets_at(self.WEEK, 0.2)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertEqual(alerts, [])

    def test_overuse_works_on_five_hour_window_too(self):
        snap = self._snapshot(
            claude_windows={"five_hour": {"used_percent": 60, "resets_at": self._resets_at(self.FIVE_H, 0.3)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertTrue(any("OVERUSE" in a and "5-hour limit" in a for a in alerts))

    def test_overuse_authoritative_cached_still_fires(self):
        snap = self._snapshot(
            claude_source="authoritative_cached",
            claude_windows={"seven_day": {"used_percent": 50, "resets_at": self._resets_at(self.WEEK, 0.2)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertTrue(any("OVERUSE" in a for a in alerts))

    # --- UNDERUSE -----------------------------------------------------------

    def test_underuse_fires_10pct_at_57pct_elapsed(self):
        snap = self._snapshot(
            claude_windows={"seven_day": {"used_percent": 10, "resets_at": self._resets_at(self.WEEK, 0.57)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertEqual(len(alerts), 1)
        a = alerts[0]
        self.assertIn("UNDERUSE", a)
        self.assertIn("weekly limit", a)
        self.assertIn("10%", a)
        self.assertIn("57%", a)
        self.assertIn("big project", a)

    def test_underuse_silent_above_pace_ratio_threshold(self):
        # 40% used at 57% elapsed -> pace ~0.70, above the 0.5 under-threshold.
        snap = self._snapshot(
            claude_windows={"seven_day": {"used_percent": 40, "resets_at": self._resets_at(self.WEEK, 0.57)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertEqual(alerts, [])

    def test_underuse_flows_through_codex_window_too(self):
        snap = self._snapshot(
            claude_windows={},
            codex_windows={"weekly": {
                "used_percent": 0, "window_minutes": 10080,
                "resets_at": self._resets_at(10080 * 60, 0.5),
            }},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertTrue(any("UNDERUSE" in a and "Codex weekly limit" in a for a in alerts))

    def test_five_hour_window_never_fires_underuse(self):
        # The 5h window resets constantly -- there's no "stuck" quota to
        # rescue, so under-pace there is the normal resting state, not a
        # signal. Same low pace (10% used at 57% elapsed) that fires
        # UNDERUSE on a weekly window must stay silent on the 5h window.
        snap = self._snapshot(
            claude_windows={"five_hour": {"used_percent": 10, "resets_at": self._resets_at(self.FIVE_H, 0.57)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertFalse(any("UNDERUSE" in a for a in alerts))
        self.assertEqual(alerts, [])

    def test_weekly_window_still_fires_underuse_at_the_same_pace(self):
        # Control case for the above: the exact same 10%@57%-elapsed pace
        # on a weekly-class window still fires -- proves the gate is about
        # window length, not the pace numbers themselves.
        snap = self._snapshot(
            claude_windows={"seven_day": {"used_percent": 10, "resets_at": self._resets_at(self.WEEK, 0.57)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertTrue(any("UNDERUSE" in a for a in alerts))

    def test_five_hour_window_underuse_dedup_state_never_created(self):
        # A band that can never fire on this window shouldn't even grow a
        # dedup-state entry.
        state = {}
        snap = self._snapshot(
            claude_windows={"five_hour": {"used_percent": 10, "resets_at": self._resets_at(self.FIVE_H, 0.57)}},
        )
        uc.compute_alerts(snap, state, now_utc=self.NOW)
        self.assertNotIn("claude_five_hour_under", state)

    def test_codex_five_hour_window_also_exempt_from_underuse(self):
        snap = self._snapshot(
            claude_windows={},
            codex_windows={"five_hour": {
                "used_percent": 5, "window_minutes": 300,
                "resets_at": self._resets_at(300 * 60, 0.57),
            }},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertEqual(alerts, [])

    def test_five_hour_overuse_and_near_exhaustion_still_fire(self):
        # OVERUSE and the near-exhaustion backstop must NOT be gated by
        # underuse_min_window_sec -- only UNDERUSE is.
        snap = self._snapshot(
            claude_windows={"five_hour": {"used_percent": 95, "resets_at": self._resets_at(self.FIVE_H, 0.5)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertTrue(any("OVERUSE" in a and "5-hour limit" in a for a in alerts))
        self.assertTrue(any("nearly exhausted" in a for a in alerts))

    # --- BACKSTOP: near-exhaustion -------------------------------------------

    def test_near_exhaustion_backstop_fires_regardless_of_pace(self):
        # 95% used at 95% elapsed -> pace ~1.0 (neither over nor under band),
        # but the hard backstop (>=92% used) must still fire.
        snap = self._snapshot(
            claude_windows={"seven_day": {"used_percent": 95, "resets_at": self._resets_at(self.WEEK, 0.95)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertTrue(any("nearly exhausted" in a for a in alerts))
        self.assertFalse(any("OVERUSE" in a for a in alerts))
        self.assertFalse(any("UNDERUSE" in a for a in alerts))

    def test_near_exhaustion_and_overuse_can_both_fire(self):
        # 95% used at 50% elapsed -> pace 1.9 (over) AND used >= 92% (near-exhaustion).
        snap = self._snapshot(
            claude_windows={"seven_day": {"used_percent": 95, "resets_at": self._resets_at(self.WEEK, 0.5)}},
        )
        alerts = uc.compute_alerts(snap, {}, now_utc=self.NOW)
        self.assertTrue(any("nearly exhausted" in a for a in alerts))
        self.assertTrue(any("OVERUSE" in a for a in alerts))

    # --- de-dup --------------------------------------------------------------

    def test_overuse_dedup_suppresses_immediate_repeat_then_refires_after_45min(self):
        resets_at = self._resets_at(self.WEEK, 0.2)  # fixed absolute reset instant
        window = {"seven_day": {"used_percent": 50, "resets_at": resets_at}}
        state = {}

        first = uc.compute_alerts(self._snapshot(claude_windows=window), state, now_utc=self.NOW)
        self.assertTrue(any("OVERUSE" in a for a in first))

        # 40 min later: still ongoing, under the 45 min refire interval -- silent.
        soon = self.NOW + timedelta(minutes=40)
        second = uc.compute_alerts(self._snapshot(claude_windows=window), state, now_utc=soon)
        self.assertEqual(second, [])

        # 50 min after the first fire: interval elapsed -- re-fires.
        later = self.NOW + timedelta(minutes=50)
        third = uc.compute_alerts(self._snapshot(claude_windows=window), state, now_utc=later)
        self.assertTrue(any("OVERUSE" in a for a in third))

    def test_underuse_dedup_throttles_for_12_hours(self):
        resets_at = self._resets_at(self.WEEK, 0.57)
        window = {"seven_day": {"used_percent": 10, "resets_at": resets_at}}
        state = {}

        first = uc.compute_alerts(self._snapshot(claude_windows=window), state, now_utc=self.NOW)
        self.assertTrue(any("UNDERUSE" in a for a in first))

        soon = self.NOW + timedelta(hours=6)
        second = uc.compute_alerts(self._snapshot(claude_windows=window), state, now_utc=soon)
        self.assertEqual(second, [])

        later = self.NOW + timedelta(hours=13)
        third = uc.compute_alerts(self._snapshot(claude_windows=window), state, now_utc=later)
        self.assertTrue(any("UNDERUSE" in a for a in third))

    def test_near_exhaustion_dedup_refires_after_45min(self):
        resets_at = self._resets_at(self.WEEK, 0.95)
        window = {"seven_day": {"used_percent": 95, "resets_at": resets_at}}
        state = {}

        first = uc.compute_alerts(self._snapshot(claude_windows=window), state, now_utc=self.NOW)
        self.assertTrue(any("nearly exhausted" in a for a in first))

        soon = self.NOW + timedelta(minutes=30)
        second = uc.compute_alerts(self._snapshot(claude_windows=window), state, now_utc=soon)
        self.assertEqual(second, [])

        later = self.NOW + timedelta(minutes=50)
        third = uc.compute_alerts(self._snapshot(claude_windows=window), state, now_utc=later)
        self.assertTrue(any("nearly exhausted" in a for a in third))


class TestClaudeTokenSources(unittest.TestCase):
    """Token source resolution. The regression this guards: on macOS there is
    no ~/.claude/.credentials.json (Claude Code stores the session token in
    the login Keychain), so the collector fell through to the long-lived
    `claude setup-token` value in .env -- which the oauth/usage endpoint
    rejects with 403. Result: authoritative usage silently degraded to a
    token-count estimate with no percentages and no reset times."""

    KEYCHAIN_PAYLOAD = json.dumps({"claudeAiOauth": {"accessToken": "keychain-tok"}})

    def setUp(self):
        self._tmp = tempfile.NamedTemporaryFile("w", suffix=".env", delete=False)
        self._tmp.write("CLAUDE_CODE_OAUTH_TOKEN=env-tok\n")
        self._tmp.close()
        self.addCleanup(os.unlink, self._tmp.name)

    def _security_ok(self, stdout=None):
        return MagicMock(returncode=0, stdout=stdout if stdout is not None else self.KEYCHAIN_PAYLOAD)

    def test_keychain_used_when_credentials_file_absent(self):
        with patch.object(uc.sys, "platform", "darwin"), \
             patch.object(uc.os.path, "exists", side_effect=lambda p: p == self._tmp.name), \
             patch.object(uc, "ENV_PATH", self._tmp.name), \
             patch.object(uc.subprocess, "run", return_value=self._security_ok()):
            token, source = uc._read_claude_token()
        self.assertEqual(token, "keychain-tok")
        self.assertEqual(source, "keychain")

    def test_keychain_beats_env_file(self):
        """The .env token answers 403, so it must never win over the keychain."""
        # `exists` must NOT be True for the credentials path: expanduser is real,
        # so a blanket True opens the machine's own ~/.claude/.credentials.json
        # and assertEqual prints its token on failure (a real-token leak on any
        # host that HAS the file). Say the intent instead: credentials absent,
        # env present -- keychain still wins over env.
        with patch.object(uc.sys, "platform", "darwin"), \
             patch.object(uc.os.path, "exists", side_effect=lambda p: p == self._tmp.name), \
             patch.object(uc, "ENV_PATH", self._tmp.name), \
             patch.object(uc.subprocess, "run", return_value=self._security_ok()):
            token, source = uc._read_claude_token()
        self.assertEqual(token, "keychain-tok")
        self.assertEqual(source, "keychain")

    def test_credentials_file_still_wins_over_keychain(self):
        cred = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        cred.write(json.dumps({"claudeAiOauth": {"accessToken": "file-tok"}}))
        cred.close()
        self.addCleanup(os.unlink, cred.name)
        with patch.object(uc.sys, "platform", "darwin"), \
             patch.object(uc.os.path, "expanduser", return_value=cred.name), \
             patch.object(uc.subprocess, "run", return_value=self._security_ok()) as run:
            token, source = uc._read_claude_token()
        self.assertEqual(token, "file-tok")
        self.assertEqual(source, "credentials_file")
        run.assert_not_called()

    def test_non_darwin_never_shells_out_to_security(self):
        with patch.object(uc.sys, "platform", "linux"), \
             patch.object(uc.subprocess, "run") as run:
            self.assertIsNone(uc._read_keychain_token())
        run.assert_not_called()

    def test_security_failure_falls_through_to_env_file(self):
        with patch.object(uc.sys, "platform", "darwin"), \
             patch.object(uc.os.path, "exists", side_effect=lambda p: p == self._tmp.name), \
             patch.object(uc, "ENV_PATH", self._tmp.name), \
             patch.object(uc.subprocess, "run", return_value=MagicMock(returncode=1, stdout="")):
            token, source = uc._read_claude_token()
        self.assertEqual(token, "env-tok")
        self.assertEqual(source, "env_file")

    def test_unparseable_keychain_payload_is_silent(self):
        with patch.object(uc.sys, "platform", "darwin"), \
             patch.object(uc.subprocess, "run", return_value=MagicMock(returncode=0, stdout="not json")):
            self.assertIsNone(uc._read_keychain_token())

    def test_keychain_prompt_timeout_does_not_raise(self):
        """A headless/launchd run can hit a blocking GUI prompt; the bounded
        subprocess must degrade to None, never crash the monitor."""
        with patch.object(uc.sys, "platform", "darwin"), \
             patch.object(uc.subprocess, "run", side_effect=subprocess.TimeoutExpired("security", 10)):
            self.assertIsNone(uc._read_keychain_token())

    def test_no_source_at_all_returns_none_pair(self):
        with patch.object(uc.sys, "platform", "linux"), \
             patch.object(uc.os.path, "exists", return_value=False):
            self.assertEqual(uc._read_claude_token(), (None, None))

    # ISSUE3159: an expired ~/.claude/.credentials.json (a setup-token install's leftover first login) is skipped.
    # The unit of claudeAiOauth.expiresAt is epoch MILLISECONDS: measured 2026-11-26 on a real credentials file written
    # by Claude Code (an int of 13 digits; seconds would have 10). Only the digit count was read, never the token.
    def _cred_file(self, oauth):
        cred = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        cred.write(json.dumps({"claudeAiOauth": oauth}))
        cred.close()
        self.addCleanup(os.unlink, cred.name)
        return cred.name

    def _read_with_file(self, cred):
        with patch.object(uc.sys, "platform", "linux"), \
             patch.object(uc.os.path, "expanduser", return_value=cred), \
             patch.object(uc, "ENV_PATH", self._tmp.name):
            return uc._read_claude_token()

    def test_expired_credentials_file_is_skipped_for_the_env_token(self):
        past_ms = int((datetime.now(timezone.utc) - timedelta(days=30)).timestamp() * 1000)
        cred = self._cred_file({"accessToken": "file-tok", "expiresAt": past_ms})
        self.assertEqual(self._read_with_file(cred), ("env-tok", "env_file"))

    def test_unexpired_credentials_file_still_wins(self):
        future_ms = int((datetime.now(timezone.utc) + timedelta(hours=2)).timestamp() * 1000)
        cred = self._cred_file({"accessToken": "file-tok", "expiresAt": future_ms})
        self.assertEqual(self._read_with_file(cred), ("file-tok", "credentials_file"))

    def test_credentials_file_without_expiry_is_not_judged(self):
        cred = self._cred_file({"accessToken": "file-tok"})
        self.assertEqual(self._read_with_file(cred), ("file-tok", "credentials_file"))


class TestSetupTokenInstall(unittest.TestCase):
    """ISSUE3159 end to end: Linux, the bot on the setup-token, an expired ~/.claude/.credentials.json left over. The
    collector used to spend a 401 on the stale file and then run the rate-limit header probe with it too, so no reading
    ever came. Now the stale file is skipped: the usage endpoint says plainly that it does not take a setup-token, and
    the header probe gets the setup-token. No network, no node: urlopen and subprocess.run are stand-ins."""

    def test_stale_file_skipped_header_probe_gets_the_setup_token(self):
        tmp = tempfile.mkdtemp(prefix="i3159-")
        self.addCleanup(lambda: __import__("shutil").rmtree(tmp, ignore_errors=True))
        past_ms = int((datetime.now(timezone.utc) - timedelta(days=30)).timestamp() * 1000)
        cred = os.path.join(tmp, "credentials.json")
        with open(cred, "w") as f:
            json.dump({"claudeAiOauth": {"accessToken": "stale-tok", "expiresAt": past_ms}}, f)
        env = os.path.join(tmp, ".env")
        with open(env, "w") as f:
            f.write("CLAUDE_CODE_OAUTH_TOKEN=setup-tok\n")
        entry = os.path.join(tmp, "entry.js")
        with open(entry, "w") as f:
            f.write("//")
        calls = []

        def urlopen(req, timeout=10):
            tok = req.headers["Authorization"].split(" ", 1)[1]
            calls.append(("usage", tok))
            raise urllib.error.HTTPError(req.full_url, 401 if tok == "stale-tok" else 403, "x", {}, None)

        def run(argv, **kw):
            if argv[:1] == ["claude"]:
                return subprocess.CompletedProcess(argv, 0, stdout="2.1.0 (Claude Code)\n", stderr="")
            tok = kw["env"]["CLAUDE_RATELIMIT_TOKEN"]
            calls.append(("headers", tok))
            out = {"ok": True, "windows": {"five_hour": {"used_percent": 12.0}}} if tok == "setup-tok" else {"ok": False, "reason": "HTTP 401"}
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(out) + "\n", stderr="")

        real_expanduser = os.path.expanduser
        with patch.object(uc.sys, "platform", "linux"), \
             patch.object(uc.os.path, "expanduser", side_effect=lambda p: cred if p.endswith(".credentials.json") else real_expanduser(p)), \
             patch.object(uc, "ENV_PATH", env), \
             patch.object(uc, "RATELIMIT_ENTRY", entry), \
             patch.object(uc, "_read_claude_statusline", return_value=(None, None)), \
             patch("urllib.request.urlopen", side_effect=urlopen), \
             patch.object(uc.subprocess, "run", side_effect=run):
            result = uc.collect_claude(host_login=True)  # the plan rotation's reading (--host-login)
        self.assertEqual(calls, [("usage", "setup-tok"), ("headers", "setup-tok")])
        self.assertEqual(result["source"], "ratelimit_headers")
        self.assertEqual(result["windows"], {"five_hour": {"used_percent": 12.0}})
        self.assertTrue(result["auth_error"].startswith("HTTP 403 (env_file token): not available on this auth mode"), result["auth_error"])


class TestExpiredKeychainLogin(unittest.TestCase):
    """KEYCHAINEXPIRY1219, measured 2026-12-19 on macOS: the Keychain held the owner's own interactive login with an
    expiresAt already past. _read_keychain_token() handed it out anyway, the usage call spent a 401 on it, and the
    rate-limit header probe ran with the same dead token, so the setup-token never got a try and the quota gate saw
    only the estimate. No network, no node, no real Keychain: subprocess.run and the token readers are stand-ins."""

    def _keychain(self, oauth):
        payload = json.dumps({"claudeAiOauth": oauth})
        with patch.object(uc.sys, "platform", "darwin"), \
             patch.object(uc.subprocess, "run", return_value=MagicMock(returncode=0, stdout=payload)):
            return uc._read_keychain_token()

    def test_expired_keychain_login_is_skipped(self):
        past_ms = int((datetime.now(timezone.utc) - timedelta(minutes=30)).timestamp() * 1000)
        self.assertIsNone(self._keychain({"accessToken": "kc-tok", "expiresAt": past_ms}))

    def test_unexpired_keychain_login_is_used(self):
        future_ms = int((datetime.now(timezone.utc) + timedelta(hours=2)).timestamp() * 1000)
        self.assertEqual(self._keychain({"accessToken": "kc-tok", "expiresAt": future_ms}), "kc-tok")

    def test_keychain_login_without_expiry_is_not_judged(self):
        self.assertEqual(self._keychain({"accessToken": "kc-tok"}), "kc-tok")

    # The header probe: a 401 refuses that source, the next one gets one try, the setup-token file comes last.

    def _probe(self, tokens, answers, setup_token="setup-tok"):
        """tokens: source -> token, in _read_claude_token's order; answers: token -> the entry's JSON reply."""
        calls = []

        def read_token(skip=()):
            for name, tok in tokens.items():
                if name not in skip:
                    return tok, name
            return None, None

        def run(argv, **kw):
            tok = kw["env"]["CLAUDE_RATELIMIT_TOKEN"]
            calls.append(tok)
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(answers[tok]) + "\n", stderr="")

        real_isfile = os.path.isfile
        with patch.object(uc, "_read_claude_token", side_effect=read_token), \
             patch.object(uc, "_read_setup_token", return_value=setup_token), \
             patch.object(uc.os.path, "isfile", side_effect=lambda p: p == uc.RATELIMIT_ENTRY or real_isfile(p)), \
             patch.object(uc.subprocess, "run", side_effect=run):
            windows, err = uc._collect_claude_ratelimit_headers()
        return windows, err, calls

    OK = {"ok": True, "windows": {"five_hour": {"used_percent": 7.0}}}
    DEAD = {"ok": False, "reason": "invalid_token (HTTP 401)"}

    def test_a_401_falls_through_to_the_setup_token_file(self):
        windows, err, calls = self._probe({"keychain": "kc-tok"}, {"kc-tok": self.DEAD, "setup-tok": self.OK})
        self.assertEqual(calls, ["kc-tok", "setup-tok"])
        self.assertEqual(windows, self.OK["windows"])
        self.assertIsNone(err)

    def test_a_401_falls_through_to_the_next_source_first(self):
        windows, _, calls = self._probe({"keychain": "kc-tok", "env_file": "env-tok"},
                                        {"kc-tok": self.DEAD, "env-tok": self.OK, "setup-tok": self.OK})
        self.assertEqual(calls, ["kc-tok", "env-tok"])
        self.assertEqual(windows, self.OK["windows"])

    def test_the_same_token_is_not_probed_twice(self):
        # The .env token and the setup-token file usually hold the same value: one 401 is enough.
        windows, err, calls = self._probe({"env_file": "setup-tok"}, {"setup-tok": self.DEAD})
        self.assertEqual(calls, ["setup-tok"])
        self.assertIsNone(windows)
        self.assertEqual(err, "invalid_token (HTTP 401) (env_file token)")

    def test_every_source_401_names_them_all(self):
        windows, err, calls = self._probe({"keychain": "kc-tok"}, {"kc-tok": self.DEAD, "setup-tok": self.DEAD})
        self.assertEqual(calls, ["kc-tok", "setup-tok"])
        self.assertIsNone(windows)
        self.assertEqual(err, "invalid_token (HTTP 401) (keychain token); invalid_token (HTTP 401) (setup_token_file token)")

    def test_other_failures_do_not_fall_through(self):
        # A 429 or the rotation skip is an answer about the account, not the token: no second probe.
        for reply in ({"ok": False, "reason": "rate_limited (HTTP 429)"},
                      {"ok": False, "reason": "plan rotation in effect: the host login may not be the active plan"}):
            windows, err, calls = self._probe({"keychain": "kc-tok"}, {"kc-tok": reply, "setup-tok": self.OK})
            self.assertEqual(calls, ["kc-tok"])
            self.assertIsNone(windows)
            self.assertEqual(err, f"{reply['reason']} (keychain token)")

    def test_no_token_anywhere(self):
        windows, err, calls = self._probe({}, {}, setup_token=None)
        self.assertEqual((windows, err, calls), (None, "no oauth token available", []))

    def test_measured_case_end_to_end(self):
        """The 2026-12-19 state: darwin, no credentials file, an expired Keychain login, the setup-token in .env. The
        dead login is never sent; the usage call gets the setup-token (403 by design), the header probe reads it."""
        tmp = tempfile.mkdtemp(prefix="kcexp-")
        self.addCleanup(lambda: __import__("shutil").rmtree(tmp, ignore_errors=True))
        env = os.path.join(tmp, ".env")
        with open(env, "w") as f:
            f.write("CLAUDE_CODE_OAUTH_TOKEN=setup-tok\n")
        entry = os.path.join(tmp, "entry.js")
        with open(entry, "w") as f:
            f.write("//")
        past_ms = int((datetime.now(timezone.utc) - timedelta(minutes=30)).timestamp() * 1000)
        keychain = json.dumps({"claudeAiOauth": {"accessToken": "dead-tok", "expiresAt": past_ms}})
        calls = []

        def urlopen(req, timeout=10):
            tok = req.headers["Authorization"].split(" ", 1)[1]
            calls.append(("usage", tok))
            raise urllib.error.HTTPError(req.full_url, 401 if tok == "dead-tok" else 403, "x", {}, None)

        def run(argv, **kw):
            if argv[:1] == ["security"]:
                return subprocess.CompletedProcess(argv, 0, stdout=keychain, stderr="")
            if argv[:1] == ["claude"]:
                return subprocess.CompletedProcess(argv, 0, stdout="2.1.0 (Claude Code)\n", stderr="")
            tok = kw["env"]["CLAUDE_RATELIMIT_TOKEN"]
            calls.append(("headers", tok))
            out = self.OK if tok == "setup-tok" else self.DEAD
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(out) + "\n", stderr="")

        missing = os.path.join(tmp, "no-credentials.json")
        real_expanduser = os.path.expanduser
        with patch.object(uc.sys, "platform", "darwin"), \
             patch.object(uc.os.path, "expanduser", side_effect=lambda p: missing if p.endswith(".credentials.json") else real_expanduser(p)), \
             patch.object(uc, "ENV_PATH", env), \
             patch.object(uc, "SETUP_TOKEN_PATH", os.path.join(tmp, "no-setup-token")), \
             patch.object(uc, "RATELIMIT_ENTRY", entry), \
             patch.object(uc, "_read_claude_statusline", return_value=(None, None)), \
             patch("urllib.request.urlopen", side_effect=urlopen), \
             patch.object(uc.subprocess, "run", side_effect=run):
            result = uc.collect_claude(host_login=True)  # the plan rotation's reading (--host-login)
        self.assertEqual(calls, [("usage", "setup-tok"), ("headers", "setup-tok")])
        self.assertEqual(result["source"], "ratelimit_headers")
        self.assertEqual(result["windows"], self.OK["windows"])


class TestMainAgentLogin(unittest.TestCase):
    """QUOTAAUTHHOST1222: the usage endpoint answers for the HOST's own login. When the main agent may spend another one,
    that answer (and its cache) must not reach the quota gate as a trusted reading. A throwaway install tree with FAKE
    tokens; the network, the Keychain, node and the transcripts are stand-ins."""

    USAGE = {"five_hour": {"utilization": 91.0, "resets_at": "2099-01-01T00:00:00Z"},
             "seven_day": {"utilization": 40.0, "resets_at": "2099-01-02T00:00:00Z"},
             "seven_day_opus": {"utilization": 30.0, "resets_at": "2099-01-02T00:00:00Z"}}
    HEADERS = {"five_hour": {"used_percent": 12.0, "resets_at": 4070908800.0}}
    FIVE = [{"kind": "five_hour", "percentUsed": 21, "resetsAt": "2099-01-01T00:00:00.000Z"}]
    WEEK = [{"kind": "seven_day", "percentUsed": 79, "resetsAt": "2099-01-02T00:00:00.000Z"}]

    def setUp(self):
        p = patch.object(uc, "_main_agent_login", _real_main_agent_login)
        p.start()
        self.addCleanup(p.stop)
        self.tmp = tempfile.mkdtemp(prefix="mainlogin-")
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))
        for d in ("store/mod-state", "agents/marveen", "agents/scout", "home/.claude"):
            os.makedirs(os.path.join(self.tmp, d))
        self._write("entry.js", "//")
        self._write("home/.claude/.credentials.json", json.dumps({"claudeAiOauth": {"accessToken": "HOST-SENTINEL"}}))

    def _path(self, rel):
        return os.path.join(self.tmp, rel)

    def _write(self, rel, text):
        with open(self._path(rel), "w", encoding="utf-8") as f:
            f.write(text)

    def _mod(self, agent="marveen", age_min=2.0, state="idle", limits=None, updated_min=None):
        now_ms = datetime.now(timezone.utc).timestamp() * 1000
        at = now_ms - age_min * 60_000
        limits = self.FIVE + self.WEEK if limits is None else limits
        history = [{"ts": at - 3_600_000, "reason": "turn.complete:done"}, {"ts": at - 1000, "reason": "turn.start"},
                   {"ts": at, "reason": "turn.complete:done"}]
        updated = at if updated_min is None else now_ms - updated_min * 60_000
        # alive_at and read_at are fresh on an idle session too: neither is the age of the numbers.
        self._write(f"store/mod-state/{agent}.json", json.dumps({
            "agent": agent, "state": state, "alive_at": now_ms, "updated_at": updated, "history": history,
            "usage": {"read_at": now_ms, "rateLimits": limits}}))

    def _statusline(self, kinds=("five_hour",), **who):
        self._write("store/.claude-rate-limits.json", json.dumps({
            "written_at": datetime.now(timezone.utc).timestamp() - 120, **(who or {"cwd": self.tmp}),
            "rate_limits": {k: {"used_percentage": 33, "resets_at": 4070908800} for k in kinds}}))

    def _collect(self, env="", entry=None, usage_status=200, **kw):
        """(result, who was asked with which token); with env None the .env is left as it is"""
        if env is not None:
            self._write(".env", env)
        calls = []

        def urlopen(req, timeout=10):
            calls.append(("usage", req.headers["Authorization"].split(" ", 1)[1]))
            if usage_status != 200:
                raise urllib.error.HTTPError(req.full_url, usage_status, "x", {}, None)
            resp = MagicMock()
            resp.read.return_value = json.dumps(self.USAGE).encode()
            resp.__enter__.return_value = resp
            return resp

        def run(argv, **k):
            if argv[:1] == ["claude"]:
                return subprocess.CompletedProcess(argv, 0, stdout="2.1.0 (Claude Code)\n", stderr="")
            self.assertEqual(argv, ["node", self._path("entry.js")])  # never the token
            calls.append(("headers", k["env"]["CLAUDE_RATELIMIT_TOKEN"]))
            if isinstance(entry, BaseException):
                raise entry
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(entry or {"ok": True, "windows": self.HEADERS}) + "\n", stderr="")

        real_expanduser = os.path.expanduser
        cred = self._path("home/.claude/.credentials.json")
        with patch.object(uc, "STORE_DIR", self._path("store")), patch.object(uc, "REPO_ROOT", self.tmp), patch.object(uc, "ENV_PATH", self._path(".env")), \
             patch.object(uc, "SETUP_TOKEN_PATH", self._path("store/.claude-oauth-token")), \
             patch.object(uc, "OVERRIDES_PATH", self._path("store/config-overrides.json")), \
             patch.object(uc, "PLANS_PATH", self._path("store/claude-plans.json")), \
             patch.object(uc, "MOD_STATE_DIR", self._path("store/mod-state")), patch.object(uc, "AGENTS_DIR", self._path("agents")), \
             patch.object(uc, "LATEST_PATH", self._path("store/usage-latest.json")), \
             patch.object(uc, "STATUSLINE_PATH", self._path("store/.claude-rate-limits.json")), \
             patch.object(uc, "RATELIMIT_ENTRY", self._path("entry.js")), patch.object(uc.sys, "platform", "linux"), \
             patch.object(uc.os.path, "expanduser", side_effect=lambda p: cred if p.endswith(".credentials.json") else real_expanduser(p)), \
             patch("urllib.request.urlopen", side_effect=urlopen), patch.object(uc.subprocess, "run", side_effect=run), \
             patch.object(uc, "_collect_claude_estimate", return_value={"files_scanned": 0}):
            result = uc.collect_claude(**kw)
        text = json.dumps(result) + uc.render_summary({"generated_at_local": "x", "codex": {"ok": False}, "claude": result})
        self.assertNotIn("SENTINEL", text)
        return result, calls, text

    FLEET_ENV = "CLAUDE_CODE_OAUTH_TOKEN=ENV-SENTINEL\n"

    def test_a_main_agent_on_the_host_login_is_read_as_before(self):
        self._mod()          # the free readings are there and fresh, and still not used
        self._statusline()
        for env in ("", "MAIN_AGENT_ID=marveen\nMAIN_AGENT_ISOLATED_CONFIG=0\nMAIN_AGENT_CONFIG_DIR=\n",
                    "MAIN_AGENT_ISOLATED_CONFIG=1\n"):  # isolated without a fleet token keeps the shared root
            result, calls, _ = self._collect(env)
            self.assertEqual(calls, [("usage", "HOST-SENTINEL")], env)
            self.assertEqual(sorted(result), ["ok", "provider", "source", "windows"])
            self.assertEqual(result["source"], "authoritative")
            self.assertEqual(result["windows"]["five_hour"]["used_percent"], 91.0)

    def test_the_host_chain_keeps_its_fallbacks(self):
        self._statusline()
        result, _, text = self._collect(usage_status=403)
        self.assertEqual(result["source"], "statusline")
        self.assertNotIn("windows_not_seen", result)
        self.assertNotIn("not visible", text)

    def test_another_login_never_asks_the_endpoint_nor_reads_its_cache(self):
        self._write("store/usage-latest.json", json.dumps({
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "claude": {"source": "authoritative", "windows": {"five_hour": {"used_percent": 91.0, "resets_at": 4070908800.0}}}}))
        config = {
            "an own config dir": ("MAIN_AGENT_CONFIG_DIR=/x\n", {}),
            "an own config dir next to a fleet token": ("MAIN_AGENT_CONFIG_DIR=/x\n" + self.FLEET_ENV, {}),
            "an own config dir set on the dashboard": ("", {"store/config-overrides.json": {"MAIN_AGENT_CONFIG_DIR": "/x"}}),
            "an own config dir that names the shared one": ("MAIN_AGENT_CONFIG_DIR=~/.claude\n", {}),  # USAGEMAINDIR1230
            "a key-only install": ("ANTHROPIC_API_KEY=KEY-SENTINEL\n", {}),
            "the main agent switched to a key": (self.FLEET_ENV, {"agents/marveen/agent-config.json": {"authMode": "api"}}),
            "a custom provider": ("", {"agents/marveen/agent-config.json": {"customProvider": "p"}}),
            "a renamed main agent on a key": ("MAIN_AGENT_ID=scout\n", {"agents/scout/agent-config.json": {"authMode": "api"}}),
            "isolated with registered plans": ("MAIN_AGENT_ISOLATED_CONFIG=1\n", {"store/claude-plans.json": {}}),
        }
        for name, (env, files) in config.items():
            with self.subTest(name):
                for rel, content in files.items():
                    self._write(rel, json.dumps(content))
                result, calls, _ = self._collect(env)
                self.assertEqual(calls, [])
                self.assertEqual(result["source"], "estimate")  # untrusted: the gate stays open and says it is blind
                self.assertNotIn("windows", result)
                self.assertTrue(result["ok"])
                self.assertIn("not asked", result["auth_error"])
                self.assertEqual("MAIN_AGENT_CONFIG_DIR" in result["auth_error"], name.startswith("an own config dir"))
                for rel in files:
                    os.remove(self._path(rel))

    def _assert_broken_is_not_host(self, rel, *contents):
        """Each content of the file, and a folder in its place (a file that cannot be read, for root too)."""
        path = self._path(rel)
        for content in (*contents, None):
            with self.subTest(content):
                if content is None:
                    os.mkdir(path)
                else:
                    with open(path, "wb") as f:
                        f.write(content)
                result, calls, _ = self._collect(None)
                self.assertEqual((calls, result["source"]), ([], "estimate"))
                self.assertIn("not asked", result["auth_error"])
                (os.rmdir if content is None else os.remove)(path)
        self.assertEqual(self._collect(None)[0]["source"], "authoritative")  # a missing file changes nothing

    def test_a_broken_agent_config_is_not_the_host_login(self):
        self._assert_broken_is_not_host("agents/marveen/agent-config.json", b"{half", b"[]", b"", b"\xff\xfe")

    def test_a_broken_overrides_file_is_not_the_host_login(self):
        self._assert_broken_is_not_host("store/config-overrides.json", b"{half", b"[]", b"", b"\xff\xfe")

    def test_a_broken_fleet_token_file_is_not_the_host_login(self):
        self._assert_broken_is_not_host("store/.claude-oauth-token", b" \n", b"\xff\xfe")
        self._write("store/.claude-oauth-token", "")  # empty: the launch takes it for none
        self.assertEqual(self._collect(None)[0]["source"], "authoritative")

    def test_an_unreadable_env_file_is_not_the_host_login(self):
        self._assert_broken_is_not_host(".env")
        with open(self._path(".env"), "wb") as f:
            f.write(b"# \xe1\nMAIN_AGENT_ISOLATED_CONFIG=1\n")  # a stray byte in a comment does not make it unreadable
        self.assertEqual(self._collect(None)[0]["source"], "authoritative")

    def test_the_dashboard_setting_wins_over_the_env_line(self):
        self._write("store/config-overrides.json", json.dumps({"MAIN_AGENT_CONFIG_DIR": ""}))
        self.assertEqual(self._collect("MAIN_AGENT_CONFIG_DIR=/x\n")[0]["source"], "authoritative")

    def test_a_fleet_token_ends_in_one_header_call_with_that_token(self):
        self._write("store/.claude-oauth-token", "FILE-SENTINEL\n")
        for env, token in (("", "FILE-SENTINEL"), (self.FLEET_ENV, "ENV-SENTINEL"),
                           (self.FLEET_ENV + "MAIN_AGENT_ISOLATED_CONFIG=1\n", "FILE-SENTINEL")):
            result, calls, text = self._collect(env)
            self.assertEqual(calls, [("headers", token)], env)
            self.assertEqual(result["source"], "ratelimit_headers")
            self.assertEqual(result["windows"], self.HEADERS)
            self.assertIn("measured_at", result)
            self.assertEqual(result["windows_not_seen"], ["seven_day", "seven_day_opus", "seven_day_sonnet"])
            self.assertIn("not visible from this source: weekly, weekly (Opus / Fable-tier), weekly (Sonnet)", text)

    def test_a_failed_header_call_is_not_repeated(self):
        self._write("store/.claude-oauth-token", "FILE-SENTINEL")
        for entry, reason in (({"ok": False, "reason": "invalid_token (HTTP 401)"}, "invalid_token (HTTP 401) (fleet token)"),
                              ([], "unexpected entry output (fleet token)"),
                              (subprocess.TimeoutExpired(["node"], 10, output="FILE-SENTINEL"), "TimeoutExpired")):
            if entry == []:
                entry = ["x"]
            result, calls, _ = self._collect(self.FLEET_ENV, entry=entry)
            self.assertEqual(len(calls), 1)
            self.assertEqual(result["source"], "estimate")
            self.assertEqual(result["ratelimit_headers_error"], reason)

    def test_the_header_entry_not_built(self):
        os.remove(self._path("entry.js"))
        result, calls, _ = self._collect(self.FLEET_ENV)
        self.assertEqual((calls, result["ratelimit_headers_error"]), ([], "dist/claude-ratelimit-reading.js not built"))

    def test_the_free_readings_come_first_the_observer_before_the_statusline(self):
        self._statusline()
        for env in (self.FLEET_ENV, "MAIN_AGENT_CONFIG_DIR=/x\n"):
            result, calls, _ = self._collect(env)
            self.assertEqual((calls, result["source"]), ([], "statusline"))
            self.assertEqual(result["windows"]["five_hour"]["used_percent"], 33)
            self.assertIn("seven_day", result["windows_not_seen"])
        self._mod()
        for env in (self.FLEET_ENV, "MAIN_AGENT_CONFIG_DIR=/x\n"):
            result, calls, text = self._collect(env)
            self.assertEqual((calls, result["source"]), ([], "mod"))
            self.assertEqual(result["windows"], {"five_hour": {"used_percent": 21, "resets_at": 4070908800.0},
                                                 "seven_day": {"used_percent": 79, "resets_at": 4070995200.0}})
            self.assertEqual(result["windows_not_seen"], ["seven_day_opus", "seven_day_sonnet"])
            self.assertAlmostEqual(result["mod_age_minutes"], 2.0, places=1)
            self.assertIn("weekly limit: 79.0% used", text)
            self.assertNotIn("not visible from this source: 5-hour", text)

    def test_a_reading_without_the_5_hour_window_goes_on_to_the_next_source(self):
        self._mod(limits=self.WEEK)
        result, calls, _ = self._collect(self.FLEET_ENV)
        self.assertEqual((calls, result["source"]), ([("headers", "ENV-SENTINEL")], "ratelimit_headers"))
        self._statusline()
        result, calls, _ = self._collect(self.FLEET_ENV)
        self.assertEqual((calls, result["source"]), ([], "statusline"))
        self._statusline(kinds=("seven_day",))
        self.assertEqual(self._collect(self.FLEET_ENV)[0]["source"], "ratelimit_headers")

    def test_the_weekly_reading_stands_when_nothing_else_answers_and_says_so(self):
        self._mod(limits=self.WEEK)
        failed = {"ok": False, "reason": "rate_limited (HTTP 429)"}
        for env, calls_wanted in ((self.FLEET_ENV, 1), ("MAIN_AGENT_CONFIG_DIR=/x\n", 0)):
            for with_statusline in (False, True):  # another weekly-only reading does not replace the first
                if with_statusline:
                    self._statusline(kinds=("seven_day",))
                result, calls, text = self._collect(env, entry=failed)
                self.assertEqual((len(calls), result["source"]), (calls_wanted, "mod"))
                self.assertEqual(result["windows"]["seven_day"]["used_percent"], 79)
                self.assertEqual(result["windows_not_seen"][0], "five_hour")
                self.assertIn("not visible from this source: 5-hour, ", text)
                os.path.exists(self._path("store/.claude-rate-limits.json")) and os.remove(self._path("store/.claude-rate-limits.json"))

    def test_a_statusline_from_another_folder_does_not_count(self):
        for who in ({"cwd": self._path("agents/scout")}, {"cwd": None}, {"session_id": "s"}):
            self._statusline(**who)
            self.assertEqual(self._collect(self.FLEET_ENV)[0]["source"], "ratelimit_headers", who)
        os.symlink(self.tmp, self.tmp + "-link")
        self.addCleanup(os.remove, self.tmp + "-link")
        self._statusline(cwd=self.tmp + "-link")
        self.assertEqual(self._collect(self.FLEET_ENV)[0]["source"], "statusline")

    def test_only_the_main_agents_own_observer_file_counts(self):
        self._mod(agent="scout")
        self.assertEqual(self._collect(self.FLEET_ENV)[0]["source"], "ratelimit_headers")
        self.assertEqual(self._collect(self.FLEET_ENV + "MAIN_AGENT_ID=scout\n")[0]["source"], "mod")
        self._write("store/outside.json", open(self._path("store/mod-state/scout.json")).read())
        self.assertEqual(self._collect(self.FLEET_ENV + "MAIN_AGENT_ID=../outside\n")[0]["source"], "ratelimit_headers")

    def test_the_age_is_that_of_the_numbers(self):
        # A running turn counts from its last event, an idle session from the end of its last turn.
        for turn_end, updated, state, source in (
                (9.5, 9.5, "idle", "mod"), (10.5, 1, "idle", "ratelimit_headers"), (-1, -1, "idle", "ratelimit_headers"),
                (60, 9.5, "working", "mod"), (60, 10.5, "working", "ratelimit_headers"), (60, 9.5, "awaiting_approval", "mod")):
            self._mod(age_min=turn_end, state=state, updated_min=updated)
            self.assertEqual(self._collect(self.FLEET_ENV)[0]["source"], source, (turn_end, updated, state))
        # An idle session with no finished turn (just restarted): its numbers have no known age.
        self._write("store/mod-state/marveen.json", json.dumps({
            "state": "idle", "updated_at": datetime.now(timezone.utc).timestamp() * 1000, "history": [{"ts": 1, "reason": "session.start"}],
            "usage": {"rateLimits": self.FIVE + self.WEEK}}))
        self.assertEqual(self._collect(self.FLEET_ENV)[0]["source"], "ratelimit_headers")

    def test_unusable_observer_readings_are_dropped(self):
        bad = [{"kind": "five_hour", "percentUsed": 99, "resetsAt": "2020-01-01T00:00:00Z"}, {"kind": "five_hour", "percentUsed": 99},
               {"kind": "five_hour", "percentUsed": True, "resetsAt": "2099-01-01T00:00:00Z"}, {"kind": "spend", "percentUsed": 99, "resetsAt": "2099-01-01T00:00:00Z"}, "x"]
        self._mod(limits=self.FIVE + bad)
        self.assertEqual(self._collect(self.FLEET_ENV)[0]["windows"], {"five_hour": {"used_percent": 21, "resets_at": 4070908800.0}})
        self._mod(limits=bad)
        self.assertEqual(self._collect(self.FLEET_ENV)[0]["source"], "ratelimit_headers")
        self._write("store/mod-state/marveen.json", "{half")
        self.assertEqual(self._collect(self.FLEET_ENV)[0]["source"], "ratelimit_headers")

    def test_an_observer_file_of_another_shape_is_no_reading(self):
        self._mod()
        with open(self._path("store/mod-state/marveen.json"), encoding="utf-8") as f:
            good = json.load(f)
        limit = self.FIVE[0]
        for name, change in {
            "usage is a list": {"usage": [1]},
            "rateLimits is a number": {"usage": {"rateLimits": 5}},
            "history is a number": {"history": 5},
            "kind is a list": {"usage": {"rateLimits": [{**limit, "kind": ["five_hour"]}]}},
            "the percent is not a number": {"usage": {"rateLimits": [{**limit, "percentUsed": float("nan")}]}},
            "the percent is beyond a float": {"usage": {"rateLimits": [{**limit, "percentUsed": 10 ** 400}]}},
            "the time is not a number": {"history": [{"ts": float("nan"), "reason": "turn.complete:done"}]},
        }.items():
            with self.subTest(name):
                self._write("store/mod-state/marveen.json", json.dumps({**good, **change}))
                result, calls, _ = self._collect(self.FLEET_ENV)
                self.assertEqual((calls, result["source"]), ([("headers", "ENV-SENTINEL")], "ratelimit_headers"))
        self._statusline()
        self.assertEqual(self._collect(self.FLEET_ENV)[0]["source"], "statusline")

    def test_the_plan_rotation_still_gets_the_host_login(self):
        self._mod()
        result, calls, _ = self._collect(self.FLEET_ENV + "MAIN_AGENT_ISOLATED_CONFIG=1\n", host_login=True)
        self.assertEqual((calls, result["source"]), ([("usage", "HOST-SENTINEL")], "authoritative"))

    def test_the_command_line_flag_reaches_the_reading(self):
        for argv, expected in ((["x", "--json"], False), (["x", "--json", "--host-login"], True)):
            with patch.object(uc.sys, "argv", argv), patch.object(uc, "collect_codex", return_value={}), \
                 patch.object(uc, "collect_claude", return_value={}) as collect, patch("builtins.print"):
                uc._run()
            collect.assert_called_once_with(expected)


class TestCodexSnapshotFreshness(unittest.TestCase):
    """USAGE401DIAG910 (c): the Codex numbers come from a rollout file on disk,
    which can be hours or months old. collect_codex() must capture the event's
    timestamp, and render_summary() must show the numbers WITH their age -- or
    say the freshness is unknown -- so no % is read as current when it is not."""

    def _rollout(self, tmp, ts):
        path = os.path.join(tmp, "rollout-x.jsonl")
        event = {"type": "event", "payload": {"rate_limits": {
            "plan_type": "pro",
            "primary": {"used_percent": 12.5, "window_minutes": 10080, "resets_at": 1234.0},
        }}}
        if ts is not None:
            event["timestamp"] = ts
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps(event) + "\n")
        return path

    def test_collect_codex_captures_snapshot_at_and_age(self):
        with tempfile.TemporaryDirectory() as tmp:
            ts = (datetime.now(timezone.utc) - timedelta(hours=3)).isoformat().replace("+00:00", "Z")
            path = self._rollout(tmp, ts)
            with patch.object(uc.glob, "glob", return_value=[path]):
                result = uc.collect_codex()
            self.assertTrue(result["ok"])
            self.assertEqual(result["snapshot_at"], ts)
            self.assertIsNotNone(result["snapshot_age_hours"])
            self.assertAlmostEqual(result["snapshot_age_hours"], 3.0, delta=0.2)

    def test_collect_codex_no_rate_limits_fails_closed_with_named_state(self):
        # Regression guard (Marveen review of #1287): the edit that added the
        # timestamp capture must NOT drop the "no rate_limits entries" raise.
        # An empty/absent rate_limits payload must fail closed (ok False) with a
        # message that NAMES THE STATE ("rate_limits") -- so a later round sees
        # "look at the rollout file", not a bare Python AttributeError.
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "rollout-x.jsonl")
            with open(path, "w", encoding="utf-8") as f:
                # a line that mentions rate_limits (so the scan enters the branch)
                # but whose payload rate_limits is empty -> rate_limits stays None
                f.write(json.dumps({"type": "event", "payload": {"rate_limits": {}}}) + "\n")
            with patch.object(uc.glob, "glob", return_value=[path]):
                result = uc.collect_codex()
            self.assertFalse(result["ok"])
            self.assertIn("rate_limits", result.get("error", ""))

    def test_collect_codex_no_timestamp_leaves_snapshot_at_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._rollout(tmp, None)
            with patch.object(uc.glob, "glob", return_value=[path]):
                result = uc.collect_codex()
            self.assertTrue(result["ok"])
            self.assertIsNone(result["snapshot_at"])
            self.assertIsNone(result["snapshot_age_hours"])

    def test_collect_codex_without_sessions_names_reason_no_sessions(self):
        # Codex never ran on this host (the common case): ok False, and a
        # stable reason field the /usage reply keys on instead of the error text.
        with patch.object(uc.glob, "glob", return_value=[]):
            result = uc.collect_codex()
        self.assertFalse(result["ok"])
        self.assertEqual(result.get("reason"), "no_sessions")
        self.assertIn("no ~/.codex/sessions rollout files found", result.get("error", ""))

    def test_collect_codex_real_failure_has_no_no_sessions_reason(self):
        # A real failure (rollout present, no rate_limits) must not be labelled
        # as "Codex never ran".
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "rollout-x.jsonl")
            with open(path, "w", encoding="utf-8") as f:
                f.write(json.dumps({"type": "event", "payload": {"rate_limits": {}}}) + "\n")
            with patch.object(uc.glob, "glob", return_value=[path]):
                result = uc.collect_codex()
        self.assertFalse(result["ok"])
        self.assertNotEqual(result.get("reason"), "no_sessions")

    def _snapshot(self, codex):
        return {
            "generated_at_local": "2026-09-11 14:00:00 CEST",
            "codex": codex,
            "claude": {"ok": True, "source": "estimate", "files_scanned": 0},
        }

    def test_render_shows_stale_marker_for_old_snapshot(self):
        codex = {"ok": True, "source": "authoritative", "plan_type": "pro",
                 "windows": {"weekly": {"used_percent": 12.5, "window_minutes": 10080, "resets_at": 1234.0}},
                 "snapshot_at": "2026-04-26T12:03:04.051Z", "snapshot_age_hours": 24 * 138.0}
        out = uc.render_summary(self._snapshot(codex))
        self.assertIn("snapshot:", out)
        self.assertIn("[STALE]", out)
        self.assertIn("days old", out)

    def test_render_says_freshness_unknown_without_timestamp(self):
        codex = {"ok": True, "source": "authoritative", "plan_type": "pro",
                 "windows": {"weekly": {"used_percent": 12.5, "window_minutes": 10080, "resets_at": 1234.0}},
                 "snapshot_at": None, "snapshot_age_hours": None}
        out = uc.render_summary(self._snapshot(codex))
        self.assertIn("freshness unknown", out)

    def test_render_fresh_snapshot_has_no_stale_marker(self):
        codex = {"ok": True, "source": "authoritative", "plan_type": "pro",
                 "windows": {"weekly": {"used_percent": 12.5, "window_minutes": 10080, "resets_at": 1234.0}},
                 "snapshot_at": "2026-09-11T12:00:00Z", "snapshot_age_hours": 2.0}
        out = uc.render_summary(self._snapshot(codex))
        self.assertIn("snapshot:", out)
        self.assertNotIn("[STALE]", out)
        self.assertIn("h old", out)



class TestInstallZone(unittest.TestCase):
    """ISSUE1895 (#1895): reset stamps follow the install zone, not a fixed Europe/Budapest."""

    def test_explicit_marveen_tz_wins(self):
        with patch.dict(os.environ, {"MARVEEN_TZ": "Europe/London"}):
            self.assertEqual(str(uc._local_tz()), "Europe/London")

    def test_scheduler_tz_from_the_overrides_file(self):
        with tempfile.TemporaryDirectory() as d, patch.object(uc, "STORE_DIR", d), patch.dict(os.environ, {}, clear=False):
            os.environ.pop("MARVEEN_TZ", None)
            with open(os.path.join(d, "config-overrides.json"), "w") as f:
                json.dump({"SCHEDULER_TZ": "America/New_York"}, f)
            self.assertEqual(str(uc._local_tz()), "America/New_York")

    def test_host_fallback_is_a_named_zone_not_a_fixed_offset(self):
        # A fixed offset (datetime.now().astimezone().tzinfo) renders a reset on the
        # other side of a DST switch one hour off; a ZoneInfo keeps the rules.
        from zoneinfo import ZoneInfo
        with tempfile.TemporaryDirectory() as d, patch.object(uc, "STORE_DIR", d), patch.object(uc, "ENV_PATH", os.path.join(d, ".env")):
            env = {k: v for k, v in os.environ.items() if k not in ("MARVEEN_TZ", "TZ")}
            with patch.dict(os.environ, env, clear=True):
                if "/zoneinfo/" not in os.path.realpath("/etc/localtime"):
                    self.skipTest("host has no named zone to fall back to")
                self.assertIsInstance(uc._local_tz(), ZoneInfo)


# --------------------------------------------------------------------------
# Transcript estimate: mtime pre-filter, newest-first order, run budget
# --------------------------------------------------------------------------

def _usage(total):
    """A usage block whose four TOKEN_FIELDS add up to total (total >= 3)."""
    return {"input_tokens": total - 3, "output_tokens": 1,
            "cache_creation_input_tokens": 1, "cache_read_input_tokens": 1}


def _assistant_line(ts, model="claude-sonnet-test", usage=None, typ="assistant"):
    """One transcript line in the compact form the estimate's cheap substring
    pre-filter looks for ('"type":"assistant"', no space after the colon)."""
    obj = {"type": typ,
           "timestamp": ts.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
           "message": {"model": model, "usage": usage if usage is not None else _usage(10)}}
    return json.dumps(obj, separators=(",", ":"))


class _Clock:
    """Stands in for the time module inside the estimate: every monotonic()
    call returns the next integer (1.0, 2.0, ...), so a deadline of N expires
    exactly at the N-th check."""

    def __init__(self):
        self.calls = 0

    def monotonic(self):
        self.calls += 1
        return float(self.calls)


class _EstimateTestBase(unittest.TestCase):
    """Temp transcript root laid out as <root>/<project>/<name>.jsonl. Every
    test passes its own glob patterns; the real roots are never globbed."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = tmp.name
        self.root = os.path.join(self.base, "projects")
        os.makedirs(self.root)
        guard = patch.object(uc, "_claude_transcript_globs",
                             side_effect=AssertionError("a test must not glob the real transcript roots"))
        guard.start()
        self.addCleanup(guard.stop)
        self.now = datetime.now(timezone.utc)

    def pattern(self, root=None):
        return [os.path.join(root or self.root, "*", "*.jsonl")]

    def write(self, name, lines, mtime=None, project="proj", root=None):
        folder = os.path.join(root or self.root, project)
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, name + ".jsonl")
        with open(path, "w", encoding="utf-8") as f:
            for line in lines:
                f.write(line + "\n")
        if mtime is not None:
            os.utime(path, (mtime, mtime))
        return path

    def estimate(self, patterns=None, **kw):
        kw.setdefault("deadline", None)
        return uc._collect_claude_estimate(patterns or self.pattern(), **kw)

    def spy_open(self):
        """Patch the module's open() to record every path it opens."""
        opened = []
        real_open = open

        def fake_open(path, *args, **kwargs):
            opened.append(os.path.realpath(path))
            return real_open(path, *args, **kwargs)

        return patch.object(uc, "open", create=True, side_effect=fake_open), opened

    def seven_day_cutoff_ts(self):
        return (self.now - timedelta(days=7)).timestamp()


class TestEstimateWindowSums(_EstimateTestBase):
    """Files inside the window are summed exactly as before the mtime
    pre-filter and the run budget were added."""

    def test_sums_and_ignored_lines(self):
        n = self.now
        zero = {k: 0 for k in uc.TOKEN_FIELDS}
        self.write("a", [
            _assistant_line(n - timedelta(hours=1), "claude-opus-test", _usage(1000)),    # 5h, 7d, opus
            _assistant_line(n - timedelta(hours=2), "claude-sonnet-test", _usage(200)),   # 5h, 7d
            _assistant_line(n - timedelta(days=2), "claude-opus-test", _usage(30)),       # 7d, opus
            _assistant_line(n - timedelta(days=8), "claude-opus-test", _usage(50000)),    # older than 7 days
            _assistant_line(n - timedelta(hours=1), "other-model", _usage(70000)),        # not a claude model
            _assistant_line(n - timedelta(hours=1), "<synthetic>", _usage(80000)),        # not a claude model
            _assistant_line(n - timedelta(hours=1), "claude-opus-test", zero),            # zero usage
            '{"type":"assistant","timestamp":"broken',                                    # broken JSON
            _assistant_line(n - timedelta(hours=1), "claude-opus-test", _usage(90000), typ="user"),
        ])
        self.write("b", [_assistant_line(n - timedelta(hours=4), "claude-sonnet-test", _usage(5))],
                   project="other-proj")
        r = self.estimate()
        self.assertEqual(r["five_hour_est_tokens"], 1000 + 200 + 5)
        self.assertEqual(r["seven_day_est_tokens"], 1000 + 200 + 30 + 5)
        self.assertEqual(r["seven_day_opus_est_tokens"], 1000 + 30)
        self.assertEqual(r["files_scanned"], 2)
        self.assertEqual(r["files_skipped_old"], 0)
        self.assertNotIn("estimate_partial", r)
        self.assertNotIn("files_unread", r)

    def test_empty_root_gives_zeros(self):
        r = self.estimate()
        self.assertEqual(r, {"five_hour_est_tokens": 0, "seven_day_est_tokens": 0,
                             "seven_day_opus_est_tokens": 0, "files_scanned": 0,
                             "files_skipped_old": 0})


class TestEstimateSkipsOldFiles(_EstimateTestBase):
    """A transcript last written before the 7-day cutoff (minus the slack) is
    never opened; it is counted in files_skipped_old, not in files_scanned."""

    def test_old_files_are_not_opened(self):
        n = self.now
        fresh_line = _assistant_line(n - timedelta(hours=1), "claude-opus-test", _usage(100))
        # In-window lines inside old files: if a file were read, they would count.
        self.write("old8", [_assistant_line(n - timedelta(hours=1), "claude-opus-test", _usage(5000))],
                   mtime=(n - timedelta(days=8)).timestamp())
        self.write("old30", [_assistant_line(n - timedelta(hours=1), "claude-opus-test", _usage(60000))],
                   mtime=(n - timedelta(days=30)).timestamp(), project="p2")
        fresh = self.write("fresh", [fresh_line])
        spy, opened = self.spy_open()
        with spy:
            r = self.estimate()
        self.assertEqual(opened, [os.path.realpath(fresh)])
        self.assertEqual(r["files_skipped_old"], 2)
        self.assertEqual(r["files_scanned"], 1)
        self.assertEqual(r["five_hour_est_tokens"], 100)
        self.assertEqual(r["seven_day_est_tokens"], 100)
        self.assertEqual(r["seven_day_opus_est_tokens"], 100)

    def test_file_inside_the_slack_is_read(self):
        mtime = self.seven_day_cutoff_ts() - uc.ESTIMATE_MTIME_SLACK_SEC / 2
        self.write("edge", [_assistant_line(self.now - timedelta(hours=1), usage=_usage(77))], mtime=mtime)
        r = self.estimate()
        self.assertEqual(r["files_scanned"], 1)
        self.assertEqual(r["files_skipped_old"], 0)
        self.assertEqual(r["seven_day_est_tokens"], 77)

    def test_file_just_before_the_slack_is_skipped(self):
        mtime = self.seven_day_cutoff_ts() - uc.ESTIMATE_MTIME_SLACK_SEC - 60
        self.write("edge", [_assistant_line(self.now - timedelta(hours=1), usage=_usage(77))], mtime=mtime)
        r = self.estimate()
        self.assertEqual(r["files_scanned"], 0)
        self.assertEqual(r["files_skipped_old"], 1)
        self.assertEqual(r["seven_day_est_tokens"], 0)

    def test_exact_boundary_is_read_one_second_earlier_is_skipped(self):
        # Pin "now" to a whole second so the cutoff is exact: mtime == cutoff
        # is still read (strict "<"), one second before it is skipped.
        fixed = datetime.fromtimestamp(int(self.now.timestamp()), timezone.utc)

        class FixedDatetime(datetime):
            @classmethod
            def now(cls, tz=None):
                return fixed if tz is not None else fixed.replace(tzinfo=None)

        boundary = int(fixed.timestamp()) - 7 * 86400 - uc.ESTIMATE_MTIME_SLACK_SEC
        line = _assistant_line(fixed - timedelta(hours=1), usage=_usage(11))
        at = self.write("at", [line])
        before = self.write("before", [line], project="p2")
        os.utime(at, ns=(boundary * 10**9, boundary * 10**9))
        os.utime(before, ns=((boundary - 1) * 10**9, (boundary - 1) * 10**9))
        with patch.object(uc, "datetime", FixedDatetime):
            r = self.estimate()
        self.assertEqual(r["files_scanned"], 1)
        self.assertEqual(r["files_skipped_old"], 1)
        self.assertEqual(r["seven_day_est_tokens"], 11)

    def test_symlinked_duplicate_root_is_counted_once(self):
        n = self.now
        self.write("fresh", [_assistant_line(n - timedelta(hours=1), usage=_usage(40))])
        self.write("old", [_assistant_line(n - timedelta(hours=1), usage=_usage(900))],
                   mtime=(n - timedelta(days=9)).timestamp())
        alias = os.path.join(self.base, "alias-projects")
        os.symlink(self.root, alias)
        r = self.estimate(self.pattern() + self.pattern(alias))
        self.assertEqual(r["files_scanned"], 1)
        self.assertEqual(r["files_skipped_old"], 1)
        self.assertEqual(r["seven_day_est_tokens"], 40)

    def test_unreadable_mtime_still_reads_the_file(self):
        path = self.write("x", [_assistant_line(self.now - timedelta(hours=1), usage=_usage(55))])
        real_getmtime = os.path.getmtime

        def fake_getmtime(p):
            if os.path.realpath(p) == os.path.realpath(path):
                raise OSError("stat failed")
            return real_getmtime(p)

        with patch.object(uc.os.path, "getmtime", side_effect=fake_getmtime):
            r = self.estimate()
        self.assertEqual(r["files_scanned"], 1)
        self.assertEqual(r["files_skipped_old"], 0)
        self.assertEqual(r["seven_day_est_tokens"], 55)


class TestEstimateRunBudget(_EstimateTestBase):
    """The run budget: files are read newest first, and once time.monotonic()
    reaches the deadline the estimate stops and returns what it has, marked
    estimate_partial with the number of files it did not read."""

    def setUp(self):
        super().setUp()
        n = self.now
        ts = n - timedelta(hours=3)  # every line inside the 5-hour window
        self.newest = self.write("newest", [_assistant_line(ts, usage=_usage(1000)),
                                            _assistant_line(ts, usage=_usage(2000))],
                                 mtime=(n - timedelta(minutes=10)).timestamp())
        self.middle = self.write("middle", [_assistant_line(ts, usage=_usage(30000)),
                                            _assistant_line(ts, usage=_usage(40000))],
                                 mtime=(n - timedelta(hours=1)).timestamp())
        self.oldest = self.write("oldest", [_assistant_line(ts, usage=_usage(500000)),
                                            _assistant_line(ts, usage=_usage(600000))],
                                 mtime=(n - timedelta(hours=2)).timestamp())
        self.old = self.write("old", [_assistant_line(ts, usage=_usage(9000000))],
                              mtime=(n - timedelta(days=10)).timestamp())
        # Hand the files over oldest first, so only the sort can put the newest first.
        g = patch.object(uc.glob, "glob", return_value=[self.old, self.oldest, self.middle, self.newest])
        g.start()
        self.addCleanup(g.stop)

    def run_estimate(self, deadline, clock=None):
        if clock is None:
            return uc._collect_claude_estimate(["unused-pattern"], deadline=deadline)
        with patch.object(uc, "time", clock):
            return uc._collect_claude_estimate(["unused-pattern"], deadline=deadline)

    def test_no_deadline_reads_everything_newest_first(self):
        spy, opened = self.spy_open()
        with spy:
            r = self.run_estimate(None)
        self.assertEqual(opened, [os.path.realpath(p) for p in (self.newest, self.middle, self.oldest)])
        self.assertEqual(r["five_hour_est_tokens"], 1173000)
        self.assertEqual(r["files_scanned"], 3)
        self.assertEqual(r["files_skipped_old"], 1)
        self.assertNotIn("estimate_partial", r)
        self.assertNotIn("files_unread", r)

    def test_deadline_in_the_past_reads_nothing(self):
        spy, opened = self.spy_open()
        with spy:
            r = self.run_estimate(uc.time.monotonic() - 1)
        self.assertEqual(opened, [])
        self.assertTrue(r["estimate_partial"])
        self.assertEqual(r["files_scanned"], 0)
        self.assertEqual(r["files_unread"], 3)
        self.assertEqual(r["files_skipped_old"], 1)
        self.assertEqual(r["five_hour_est_tokens"], 0)
        self.assertEqual(r["seven_day_est_tokens"], 0)

    def test_deadline_far_in_the_future_is_not_partial(self):
        r = self.run_estimate(uc.time.monotonic() + 3600)
        self.assertEqual(r["five_hour_est_tokens"], 1173000)
        self.assertNotIn("estimate_partial", r)

    def test_deadline_inside_the_second_file(self):
        # checks: 1 file newest, 2-3 its lines, 4 file middle, 5 its first line -> stop
        r = self.run_estimate(5.0, _Clock())
        self.assertTrue(r["estimate_partial"])
        self.assertEqual(r["five_hour_est_tokens"], 3000)  # only the newest file
        self.assertEqual(r["seven_day_est_tokens"], 3000)
        self.assertEqual(r["files_scanned"], 2)  # counts the file the budget ended in
        self.assertEqual(r["files_unread"], 1)

    def test_deadline_at_a_file_boundary(self):
        # checks: 1 file newest, 2-3 its lines, 4 file middle -> stop before opening it
        spy, opened = self.spy_open()
        with spy:
            r = self.run_estimate(4.0, _Clock())
        self.assertEqual(opened, [os.path.realpath(self.newest)])
        self.assertTrue(r["estimate_partial"])
        self.assertEqual(r["five_hour_est_tokens"], 3000)
        self.assertEqual(r["files_scanned"], 1)
        self.assertEqual(r["files_unread"], 2)

    def test_deadline_inside_a_single_long_file(self):
        big = self.write("big", [_assistant_line(self.now - timedelta(hours=1), usage=_usage(10))
                                 for _ in range(10)], project="p2")
        # checks: 1 file, 2-3 lines one and two, 4 line three -> stop
        with patch.object(uc.glob, "glob", return_value=[big]):
            r = self.run_estimate(4.0, _Clock())
        self.assertTrue(r["estimate_partial"])
        self.assertEqual(r["seven_day_est_tokens"], 20)
        self.assertEqual(r["files_scanned"], 1)
        self.assertEqual(r["files_unread"], 0)

    def test_default_argument_takes_the_deadline_from_estimate_deadline(self):
        with patch.object(uc, "_estimate_deadline", return_value=uc.time.monotonic() - 1) as d:
            r = uc._collect_claude_estimate(["unused-pattern"])
        d.assert_called_once_with()
        self.assertTrue(r["estimate_partial"])
        self.assertEqual(r["files_unread"], 3)
        with patch.object(uc, "_estimate_deadline", return_value=None):
            r = uc._collect_claude_estimate(["unused-pattern"])
        self.assertNotIn("estimate_partial", r)
        self.assertEqual(r["five_hour_est_tokens"], 1173000)

    def test_explicit_none_does_not_consult_the_config(self):
        with patch.object(uc, "_estimate_deadline", return_value=uc.time.monotonic() - 1) as d:
            r = uc._collect_claude_estimate(["unused-pattern"], deadline=None)
        d.assert_not_called()
        self.assertNotIn("estimate_partial", r)


class TestEstimateDeadline(unittest.TestCase):
    """_estimate_deadline(): _PROCESS_START + budget; the budget comes from
    CONFIG["run_budget_sec"], USAGE_COLLECT_BUDGET_SEC overrides it, 0 or less
    means no limit, and an unparseable value keeps the default."""

    def setUp(self):
        p = patch.object(uc, "_PROCESS_START", 1000.0)
        p.start()
        self.addCleanup(p.stop)
        env = {k: v for k, v in os.environ.items() if k != "USAGE_COLLECT_BUDGET_SEC"}
        e = patch.dict(os.environ, env, clear=True)
        e.start()
        self.addCleanup(e.stop)

    def test_default_comes_from_config(self):
        self.assertGreater(uc.CONFIG["run_budget_sec"], 0)
        self.assertEqual(uc._estimate_deadline(), 1000.0 + uc.CONFIG["run_budget_sec"])
        with patch.dict(uc.CONFIG, {"run_budget_sec": 7}):
            self.assertEqual(uc._estimate_deadline(), 1007.0)

    def test_config_zero_or_negative_means_no_limit(self):
        for value in (0, -5):
            with self.subTest(value=value), patch.dict(uc.CONFIG, {"run_budget_sec": value}):
                self.assertIsNone(uc._estimate_deadline())

    def test_env_overrides_config(self):
        with patch.dict(uc.CONFIG, {"run_budget_sec": 7}):
            for raw, expected in (("5", 1005.0), ("2.5", 1002.5), (" 60 ", 1060.0)):
                with self.subTest(raw=raw), patch.dict(os.environ, {"USAGE_COLLECT_BUDGET_SEC": raw}):
                    self.assertEqual(uc._estimate_deadline(), expected)

    def test_env_zero_or_negative_means_no_limit(self):
        with patch.dict(uc.CONFIG, {"run_budget_sec": 7}):
            for raw in ("0", "-1", "-0.5"):
                with self.subTest(raw=raw), patch.dict(os.environ, {"USAGE_COLLECT_BUDGET_SEC": raw}):
                    self.assertIsNone(uc._estimate_deadline())

    def test_garbage_or_empty_env_keeps_the_default(self):
        with patch.dict(uc.CONFIG, {"run_budget_sec": 7}):
            for raw in ("abc", "", "   ", "12s"):
                with self.subTest(raw=raw), patch.dict(os.environ, {"USAGE_COLLECT_BUDGET_SEC": raw}):
                    self.assertEqual(uc._estimate_deadline(), 1007.0)

    def test_non_finite_env_keeps_the_default(self):
        # "nan" and "inf" parse as floats; a deadline built from them is never
        # reached, which would switch the limit off without anyone asking.
        with patch.dict(uc.CONFIG, {"run_budget_sec": 7}):
            for raw in ("nan", "NaN", "inf", "-inf", "Infinity"):
                with self.subTest(raw=raw), patch.dict(os.environ, {"USAGE_COLLECT_BUDGET_SEC": raw}):
                    self.assertEqual(uc._estimate_deadline(), 1007.0)

    def test_relative_to_process_start_not_to_the_call(self):
        with patch.dict(uc.CONFIG, {"run_budget_sec": 7}), patch.object(uc, "_PROCESS_START", 5.0):
            self.assertEqual(uc._estimate_deadline(), 12.0)


class TestEstimateSummary(unittest.TestCase):
    """render_summary() shows the skipped-file count, and the INCOMPLETE line
    only when the estimate was cut short by the run budget."""

    def _render(self, claude):
        base = {"ok": True, "source": "estimate", "five_hour_est_tokens": 1,
                "seven_day_est_tokens": 2, "seven_day_opus_est_tokens": 3, "files_scanned": 4}
        base.update(claude)
        return uc.render_summary({"generated_at_local": "x", "codex": {"ok": False, "error": "n/a"},
                                  "claude": base})

    def test_skipped_count_shown_and_no_incomplete_line(self):
        out = self._render({"files_skipped_old": 17})
        self.assertIn("4 transcript files scanned, 17 older than the window skipped", out)
        self.assertNotIn("INCOMPLETE", out)

    def test_incomplete_line_when_partial(self):
        out = self._render({"files_skipped_old": 0, "estimate_partial": True, "files_unread": 9})
        self.assertIn("INCOMPLETE", out)
        self.assertIn("9 files unread", out)

    def test_old_snapshot_without_the_new_keys_still_renders(self):
        out = self._render({})
        self.assertIn("0 older than the window skipped", out)
        self.assertNotIn("INCOMPLETE", out)


class TestCollectClaudePartialEstimate(_EstimateTestBase):
    """collect_claude() still returns ok True, with the estimate fields, when
    every other source fails and the run budget cuts the estimate short."""

    def test_partial_estimate_is_a_successful_result(self):
        n = self.now
        for i in range(3):
            self.write(f"t{i}", [_assistant_line(n - timedelta(hours=1), usage=_usage(10))], project=f"p{i}")
        self.write("old", [_assistant_line(n - timedelta(hours=1), usage=_usage(10))],
                   mtime=(n - timedelta(days=12)).timestamp())
        with patch.object(uc, "_collect_claude_authoritative", return_value=(None, "no token", "permanent")), \
             patch.object(uc, "_read_claude_statusline", return_value=(None, None)), \
             patch.object(uc, "_read_cached_claude_authoritative", return_value=(None, None)), \
             patch.object(uc, "_collect_claude_ratelimit_headers", return_value=(None, "not run in this test")), \
             patch.object(uc, "_claude_transcript_globs", return_value=self.pattern()), \
             patch.object(uc, "_estimate_deadline", return_value=uc.time.monotonic() - 1):
            result = uc.collect_claude()
        self.assertTrue(result["ok"])
        self.assertEqual(result["source"], "estimate")
        self.assertTrue(result["estimate_partial"])
        self.assertEqual(result["files_unread"], 3)
        self.assertEqual(result["files_scanned"], 0)
        self.assertEqual(result["files_skipped_old"], 1)
        self.assertEqual(result["seven_day_est_tokens"], 0)
        out = uc.render_summary({"generated_at_local": "x", "codex": {"ok": False, "error": "n/a"},
                                 "claude": result})
        self.assertIn("INCOMPLETE", out)
        self.assertIn("3 files unread", out)


if __name__ == "__main__":
    unittest.main(verbosity=2)
