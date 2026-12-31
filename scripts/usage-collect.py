#!/usr/bin/env python3
"""
usage-collect.py -- subscription QUOTA-WINDOW monitor for this fleet.

Reads current usage/quota status for two providers:
  - Codex (OpenAI Codex CLI): authoritative, parsed from the newest
    ~/.codex/sessions/*/*/*/rollout-*.jsonl rate_limits event.
  - Claude (Claude Code subscription): tries the authoritative
    api.anthropic.com/api/oauth/usage endpoint first, authenticating with
    the session OAuth token (~/.claude/.credentials.json, or the macOS
    login Keychain entry "Claude Code-credentials" -- on darwin the file
    does not exist). On a transient
    failure (429/5xx/timeout) it reuses the last authoritative snapshot
    from store/usage-latest.json if it's fresh enough (source becomes
    "authoritative_cached") instead of losing real numbers. When neither
    the endpoint, the statusLine side file nor that cache gave anything, the
    same windows are read from the rate-limit headers of one minimal
    Messages call (dist/claude-ratelimit-reading.js, source
    "ratelimit_headers"). Only falls
    back to a token-total ESTIMATE built from local
    ~/.claude/projects/*/*.jsonl transcripts when there's no usable
    cache: missing/expired token, a 403 (real scope problem), or a
    stale/absent cache.
    That chain is for a main agent that surely spends the host's own login.
    When it may spend another one (the fleet setup-token, its own config
    dir, an API key), the host login's numbers are not its numbers: the
    readings then come from the main agent's own session, see
    _collect_claude_own_session() (QUOTAAUTHHOST1222).

Default run prints a human-readable summary, prints any
"ALERT: ..." lines (de-duplicated via store/usage-alert-state.json),
appends one JSON snapshot line to store/usage-history.jsonl, and
overwrites store/usage-latest.json with the latest snapshot.

--json prints only the snapshot JSON (no alerts, no side effects) --
for programmatic consumption (e.g. a future dashboard widget).
--host-login reads the host's own login whatever the main agent spends:
the plan rotation asks for exactly that reading.

Stdlib only, no pip installs. Never prints token/secret values.
Exit code is always 0 -- this is a monitor, it must never crash the
scheduler that calls it. Source failures degrade gracefully and are
noted in the summary/snapshot instead of raising.
"""

import argparse
import glob
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

# --------------------------------------------------------------------------
# Config -- tune thresholds here.
# --------------------------------------------------------------------------

# Taken at import: the run budget below counts from the start of the process,
# because the caller's timeout does too.
_PROCESS_START = time.monotonic()

CONFIG = {
    # Time-proportional "pace" model: for every window, compare how much of
    # the quota is used vs. how much of the window has elapsed. Alerts on
    # both over- and under-use, not just last-minute depletion.
    "pace_over_ratio": 1.5,                 # used_fraction/elapsed_fraction >= this -> OVERUSE candidate
    "pace_under_ratio": 0.5,                # ... <= this -> UNDERUSE candidate
    "pace_min_elapsed_fraction": 0.15,      # below this elapsed fraction, skip OVER/UNDER (early-window noise)
    "hard_near_exhaustion": 0.92,           # used_fraction >= this -> backstop alert regardless of pace
    "pace_over_refire_minutes": 45,         # min gap between repeated ongoing OVERUSE alerts
    "near_exhaustion_refire_minutes": 45,   # min gap between repeated ongoing near-exhaustion alerts
    "pace_under_refire_hours": 12,          # min gap between repeated ongoing UNDERUSE alerts
    "underuse_min_window_sec": 86400,       # UNDERUSE only makes sense for windows where unused
                                             # quota is actually lost at reset (weekly-class, >=24h).
                                             # Short windows (e.g. Claude 5h) reset constantly --
                                             # under-pace there is normal, not a signal.
    "claude_authoritative_cache_max_age_min": 90,  # reuse last authoritative Claude snapshot
                                                    # on a transient failure (429/5xx/timeout)
                                                    # if it's younger than this
    # The statusLine side file (store/.claude-rate-limits.json, written by
    # scripts/statusline-ratelimit.sh on every main-agent render) is only used
    # when it is younger than this. It is token-free and carries the same
    # rate_limits block the official endpoint does, but it is only rewritten
    # while the main agent renders, so it goes stale when that session idles.
    # 10 min: the collector runs every 15 min and the gate (quota-gate.ts)
    # counts a snapshot older than 20 min as unknown, so a reading that was
    # already 10 min old when collected is at most ~25 min old when the gate
    # last sees it; anything older would let the gate act on a number that
    # has had a long time to move. Older -> not used, fall through (fail open).
    "claude_statusline_max_age_min": 10,
    # The same bound for the main agent's observer mod file, on the age of its NUMBERS (not of the file). Measured on
    # 2026-10 readings: within 10 min the 5-hour number rose by at most 6 points, the weekly one by at most 1.
    "claude_mod_max_age_min": 10,
    # The transcript estimate is the last fallback and the only step without a
    # timeout of its own: it reads every transcript line of the last 7 days.
    # The scheduler kills the whole run at its task timeout (30 s by default),
    # and a killed run writes no snapshot at all. So the estimate stops reading
    # this many seconds after the process started and returns what it has,
    # marked "estimate_partial". USAGE_COLLECT_BUDGET_SEC overrides it (an
    # install that gave the task a longer timeout); 0 or less = no limit.
    "run_budget_sec": 24,
}

# A transcript line is stamped before it is appended, so a file whose mtime is
# older than the 7-day cutoff cannot hold a line inside the window. The slack
# covers a clock step between the stamp and the write.
ESTIMATE_MTIME_SLACK_SEC = 3600


# Window length in seconds, keyed by the Claude window's dict key. Codex
# windows carry their own "window_minutes" field so no static table is
# needed for them.
CLAUDE_WINDOW_SECONDS = {
    "five_hour": 5 * 3600,
    "seven_day": 7 * 86400,
    "seven_day_opus": 7 * 86400,
    "seven_day_sonnet": 7 * 86400,
}

# Canonical display names used in ALERT lines, keyed by the
# "<provider>_<window_key>" scope key used for de-dup state too.
ALERT_WINDOW_NAMES = {
    "claude_five_hour": "5-hour limit",
    "claude_seven_day": "weekly limit",
    "claude_seven_day_opus": "Fable weekly limit",
    "claude_seven_day_sonnet": "Sonnet weekly limit",
    "codex_weekly": "Codex weekly limit",
    "codex_five_hour": "Codex 5-hour limit",
}

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STORE_DIR = os.path.join(REPO_ROOT, "store")
HISTORY_PATH = os.path.join(STORE_DIR, "usage-history.jsonl")
LATEST_PATH = os.path.join(STORE_DIR, "usage-latest.json")
STATE_PATH = os.path.join(STORE_DIR, "usage-alert-state.json")
STATUSLINE_PATH = os.path.join(STORE_DIR, ".claude-rate-limits.json")
ENV_PATH = os.path.join(REPO_ROOT, ".env")
SETUP_TOKEN_PATH = os.path.join(STORE_DIR, ".claude-oauth-token")
OVERRIDES_PATH = os.path.join(STORE_DIR, "config-overrides.json")
PLANS_PATH = os.path.join(STORE_DIR, "claude-plans.json")
MOD_STATE_DIR = os.path.join(STORE_DIR, "mod-state")
AGENTS_DIR = os.path.join(REPO_ROOT, "agents")

# Display timezone for reset stamps: MARVEEN_TZ when set, else the install zone
# (SCHEDULER_TZ, config-overrides.json over .env, the same rule as APP_TZ in
# src/config.ts), else the host zone. ISSUE1895 / #1895: it used to default to
# Europe/Budapest whatever the install's zone was.
def _install_zone():
    explicit = (os.environ.get("MARVEEN_TZ") or "").strip()
    if explicit:
        return explicit
    value = ""
    try:
        with open(os.path.join(STORE_DIR, "config-overrides.json"), encoding="utf-8") as f:
            ov = json.load(f)
        if isinstance(ov, dict) and ov.get("SCHEDULER_TZ"):
            value = str(ov["SCHEDULER_TZ"]).strip()
    except Exception:
        pass
    if not value:
        try:
            with open(ENV_PATH, encoding="utf-8", errors="replace") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith("SCHEDULER_TZ="):
                        value = line.split("=", 1)[1].strip()
                        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                            value = value[1:-1]
        except Exception:
            pass
    return value


def _host_zone_name():
    # The host's zone by NAME (a ZoneInfo keeps the DST rules); a fixed offset
    # from datetime.now().astimezone() would render a reset time on the other
    # side of a DST switch one hour off.
    tz = (os.environ.get("TZ") or "").lstrip(":").strip()
    if tz and "/" in tz:
        return tz
    try:
        target = os.path.realpath("/etc/localtime")
        if "/zoneinfo/" in target:
            return target.split("/zoneinfo/", 1)[1]
    except Exception:
        pass
    return ""


def _local_tz():
    for zone in (_install_zone(), _host_zone_name()):
        if zone:
            try:
                return ZoneInfo(zone)
            except Exception:
                pass  # a misspelled zone: the next candidate, like config.ts does
    return datetime.now().astimezone().tzinfo


LOCAL_TZ = _local_tz()

TOKEN_FIELDS = (
    "input_tokens",
    "output_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
)


# --------------------------------------------------------------------------
# Time helpers
# --------------------------------------------------------------------------

def fmt_reset(resets_at, now_utc=None):
    """Return (local date+time string, relative 'in X days Y hours' string)."""
    if resets_at is None:
        return "unknown", "unknown"
    try:
        dt_utc = datetime.fromtimestamp(int(resets_at), tz=timezone.utc)
    except (ValueError, OSError, OverflowError, TypeError):
        return "unknown", "unknown"
    now_utc = now_utc or datetime.now(timezone.utc)
    local_str = dt_utc.astimezone(LOCAL_TZ).strftime("%Y-%m-%d %H:%M %Z")
    secs = (dt_utc - now_utc).total_seconds()
    if secs <= 0:
        rel = "now"
    else:
        days = int(secs // 86400)
        hours = int((secs % 86400) // 3600)
        minutes = int((secs % 3600) // 60)
        if days > 0:
            rel = f"in {days} days {hours} hours"
        elif hours > 0:
            rel = f"in {hours} hours {minutes} minutes"
        else:
            rel = f"in {minutes} minutes"
    return local_str, rel


def _parse_iso_to_epoch(value):
    """Parse an ISO-8601 string (as returned by the Claude usage endpoint's
    resets_at fields) into a unix epoch float. Returns None on failure."""
    if not isinstance(value, str):
        return None
    # Python < 3.11's fromisoformat rejects a trailing 'Z' (Codex event
    # timestamps use it, e.g. "2026-04-26T12:03:04.051Z"); normalise it so the
    # parse works across interpreter versions, not just the host's 3.14.
    normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def hours_until(resets_at, now_utc=None):
    if resets_at is None:
        return None
    try:
        dt_utc = datetime.fromtimestamp(int(resets_at), tz=timezone.utc)
    except (ValueError, OSError, OverflowError, TypeError):
        return None
    now_utc = now_utc or datetime.now(timezone.utc)
    return (dt_utc - now_utc).total_seconds() / 3600.0


# --------------------------------------------------------------------------
# Pace model -- time-proportional usage vs. elapsed-window comparison,
# shared by every window of every provider.
# --------------------------------------------------------------------------

def compute_pace(used_percent, resets_at, window_len_sec, now_utc=None):
    """Return a dict describing usage pace for one window, or None if the
    inputs aren't usable (missing percent/resets_at/window length).

    Keys:
      elapsed_fraction          0..1, how much of the window has passed
      used_fraction             0..1, utilization/100
      pace_ratio                used_fraction/elapsed_fraction, or None if
                                 elapsed_fraction is ~0 (guard div-by-zero)
      time_remaining_sec        resets_at - now, seconds (may be negative)
      resets_at                 float epoch, passed through for convenience
      projected_exhaustion_epoch
                                 at the current burn rate, when used_fraction
                                 would hit 1.0 -- None if used_fraction is 0
                                 or elapsed is too small to extrapolate from
    """
    if not isinstance(used_percent, (int, float)):
        return None
    if resets_at is None or not window_len_sec:
        return None
    try:
        resets_dt = datetime.fromtimestamp(float(resets_at), tz=timezone.utc)
    except (ValueError, OSError, OverflowError, TypeError):
        return None

    now_utc = now_utc or datetime.now(timezone.utc)
    time_remaining_sec = (resets_dt - now_utc).total_seconds()
    elapsed_sec_raw = window_len_sec - time_remaining_sec
    elapsed_fraction = max(0.0, min(1.0, elapsed_sec_raw / window_len_sec))
    elapsed_sec = elapsed_fraction * window_len_sec
    used_fraction = max(0.0, used_percent / 100.0)

    pace_ratio = None
    if elapsed_fraction > 1e-6:
        pace_ratio = used_fraction / elapsed_fraction

    projected_exhaustion_epoch = None
    if elapsed_sec > 1e-6 and used_fraction > 0:
        burn_per_sec = used_fraction / elapsed_sec
        if burn_per_sec > 0:
            projected_exhaustion_epoch = now_utc.timestamp() + (1.0 - used_fraction) / burn_per_sec

    return {
        "elapsed_fraction": elapsed_fraction,
        "used_fraction": used_fraction,
        "pace_ratio": pace_ratio,
        "time_remaining_sec": time_remaining_sec,
        "resets_at": float(resets_at),
        "projected_exhaustion_epoch": projected_exhaustion_epoch,
    }


def _window_length_seconds(scope_key, window_data):
    """scope_key looks like 'claude_five_hour' or 'codex_weekly'."""
    if scope_key.startswith("claude_"):
        return CLAUDE_WINDOW_SECONDS.get(scope_key[len("claude_"):])
    if scope_key.startswith("codex_"):
        wm = window_data.get("window_minutes") if window_data else None
        return wm * 60 if isinstance(wm, (int, float)) else None
    return None


# The Claude sources that carry a real percentage and reset time: every one but the token-count estimate (QUOTAALERTSRC1223).
CLAUDE_ALERT_SOURCES = ("authoritative", "authoritative_cached", "mod", "statusline", "ratelimit_headers")


def _iter_pace_windows(snapshot):
    """Yield (scope_key, window_dict, window_len_sec) for every window with
    a usable length, across both providers -- but only from a source worth
    alerting on (CLAUDE_ALERT_SOURCES, authoritative for Codex). Never yields
    from the token-count estimate. A window the reading does not have is not
    yielded: no alert, and its de-dup state stays as it was."""
    claude = snapshot.get("claude") or {}
    if claude.get("ok") and claude.get("source") in CLAUDE_ALERT_SOURCES:
        for key, w in (claude.get("windows") or {}).items():
            scope_key = f"claude_{key}"
            length = _window_length_seconds(scope_key, w)
            if length:
                yield scope_key, w, length

    codex = snapshot.get("codex") or {}
    if codex.get("ok") and codex.get("source") == "authoritative":
        for key, w in (codex.get("windows") or {}).items():
            scope_key = f"codex_{key}"
            length = _window_length_seconds(scope_key, w)
            if length:
                yield scope_key, w, length


# --------------------------------------------------------------------------
# Codex CLI collector -- authoritative only
# --------------------------------------------------------------------------

def collect_codex():
    result = {"provider": "codex", "source": "authoritative", "ok": True}
    try:
        files = glob.glob(os.path.expanduser("~/.codex/sessions/*/*/*/rollout-*.jsonl"))
        if not files:
            # Not a measurement failure: Codex has simply never run on this
            # host, which is the normal case on most installs. A separate,
            # stable field says so (reason="no_sessions"), so consumers do not
            # have to match the English error text.
            result["ok"] = False
            result["reason"] = "no_sessions"
            result["error"] = "no ~/.codex/sessions rollout files found"
            return result
        newest = max(files, key=os.path.getmtime)

        rate_limits = None
        rate_limits_ts = None
        with open(newest, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                if '"rate_limits"' not in line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                rl = obj.get("payload", {}).get("rate_limits")
                if rl:
                    rate_limits = rl  # keep the LAST match
                    # ...and the event's own timestamp, so the summary can say
                    # HOW OLD these numbers are (USAGE401DIAG910). The Codex
                    # rollout is read from disk, not a live call: the newest
                    # file can be months old, and a bare percentage then reads
                    # as current when it is not.
                    rate_limits_ts = obj.get("timestamp")

        if rate_limits is None:
            raise ValueError("no rate_limits entries in newest rollout file")

        windows = {}
        for key in ("primary", "secondary"):
            w = rate_limits.get(key)
            if not w:
                continue
            wm = w.get("window_minutes")
            if wm == 10080:
                label = "weekly"
            elif wm == 300:
                label = "five_hour"
            else:
                label = f"window_{wm}"
            windows[label] = {
                "used_percent": w.get("used_percent"),
                "window_minutes": wm,
                "resets_at": w.get("resets_at"),
            }

        result["plan_type"] = rate_limits.get("plan_type")
        result["windows"] = windows
        result["source_file"] = newest
        # Freshness of the numbers (USAGE401DIAG910). snapshot_at is the ISO
        # timestamp of the rate_limits event; snapshot_age_hours is relative to
        # now. Both may be None if the event carried no timestamp -- the summary
        # then says the freshness is unknown rather than showing the % alone.
        result["snapshot_at"] = rate_limits_ts
        result["snapshot_age_hours"] = None
        if rate_limits_ts:
            snap_epoch = _parse_iso_to_epoch(rate_limits_ts)
            if snap_epoch is not None:
                age_h = (datetime.now(timezone.utc).timestamp() - snap_epoch) / 3600.0
                result["snapshot_age_hours"] = round(age_h, 1)
    except Exception as e:
        result["ok"] = False
        result["error"] = str(e)
    return result


# --------------------------------------------------------------------------
# Claude collector -- authoritative endpoint, else local-transcript estimate
# --------------------------------------------------------------------------

def _read_keychain_token():
    """macOS only: Claude Code keeps its OAuth credentials in the login
    Keychain, NOT in ~/.claude/.credentials.json (that file simply does not
    exist on darwin). Returns the access token or None. Never logs the value.

    Failures are silent by design: on a headless/launchd run the `security`
    call can be denied or block on a GUI prompt, so it is bounded by a
    timeout and falls through to the next source instead of raising."""
    if sys.platform != "darwin":
        return None
    try:
        proc = subprocess.run(
            ["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except Exception:
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    try:
        data = json.loads(proc.stdout.strip())
    except Exception:
        return None
    oauth = data.get("claudeAiOauth") or {}
    # KEYCHAINEXPIRY1219: the Keychain entry is the owner's own interactive login, refreshed only while a `claude`
    # session uses it. Once its expiresAt has passed the token answers 401 everywhere, and handing it out hid the
    # setup-token from both the usage call and the rate-limit header probe (measured 2026-12-19: source "estimate").
    # Skipped the same way an expired credentials file is (ISSUE3159).
    if _oauth_expired(oauth):
        return None
    return oauth.get("accessToken") or data.get("accessToken") or None


def _oauth_expired(oauth, now_ms=None):
    """True when the login's expiresAt (epoch ms) has passed (ISSUE3159). Such an access token answers 401 anyway, and
    on a setup-token install nothing refreshes ~/.claude/.credentials.json, so it stays stale for good. A login with no
    expiresAt is not judged here (the 401 path still catches it)."""
    exp = oauth.get("expiresAt") if isinstance(oauth, dict) else None
    if isinstance(exp, bool) or not isinstance(exp, (int, float)):
        return False
    if now_ms is None:
        now_ms = datetime.now(timezone.utc).timestamp() * 1000
    return exp <= now_ms


def _read_claude_token(skip=()):
    """Return (token, token_source) or (None, None). Never logs the value.

    `skip` names sources already tried and refused (a 401): the next one is
    returned, so a stale ~/.claude/.credentials.json left next to a valid
    Keychain login no longer hides the Keychain (USAGE401FALLBACK1123).

    Source order matters: the long-lived `claude setup-token` value that
    typically lands in the .env file is NOT accepted by the oauth/usage
    endpoint (it answers 403), while the session token from the Keychain /
    credentials file is. Cheapest authoritative source first, .env last."""
    cred_path = os.path.expanduser("~/.claude/.credentials.json")
    if "credentials_file" not in skip and os.path.exists(cred_path):
        try:
            with open(cred_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            oauth = data.get("claudeAiOauth") or {}
            token = oauth.get("accessToken") or data.get("accessToken")
            # ISSUE3159: an expired file (a leftover of the first `claude` login on a setup-token install) is skipped,
            # so it neither costs a 401 here nor hides the setup-token from the rate-limit header probe.
            if token and not _oauth_expired(oauth):
                return token, "credentials_file"
        except Exception:
            pass

    keychain_token = _read_keychain_token() if "keychain" not in skip else None
    if keychain_token:
        return keychain_token, "keychain"

    if "env_file" not in skip and os.path.exists(ENV_PATH):
        try:
            with open(ENV_PATH, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith("CLAUDE_CODE_OAUTH_TOKEN="):
                        token = line.split("=", 1)[1].strip().strip('"').strip("'")
                        if token:
                            return token, "env_file"
        except Exception:
            pass

    return None, None


def _read_setup_token(path=None):
    """The fleet's `claude setup-token` value (store/.claude-oauth-token), or None.
    The oauth/usage endpoint refuses this token, so only the rate-limit header
    probe uses it: it keeps the quota gate seeing when the main agent runs on an
    isolated config dir (no credentials file) and its statusLine has gone quiet."""
    try:
        with open(path or SETUP_TOKEN_PATH, "r", encoding="utf-8") as f:
            token = f.read().strip()
    except OSError:
        return None
    return token or None


def _read_json_object(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def _broken_file(path, usable):
    """True when `path` is there but cannot be read, or `usable(bytes)` is false or raises. A missing file is not broken."""
    try:
        with open(path, "rb") as f:
            raw = f.read()
    except FileNotFoundError:
        return False
    except OSError:
        return True
    try:
        return not usable(raw)
    except Exception:
        return True


def _env_file_value(key):
    """The first non-empty `KEY=` value of the install's .env, unquoted, or ''."""
    try:
        with open(ENV_PATH, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if line.strip().startswith(key + "="):
                    value = line.split("=", 1)[1].strip().strip('"').strip("'")
                    if value:
                        return value
    except OSError:
        pass
    return ""


def _setting(key):
    """config-overrides.json over .env, as src/settings-store.ts resolves it; '' when neither has it."""
    overrides = _read_json_object(OVERRIDES_PATH)
    return str(overrides[key]).strip() if key in overrides else _env_file_value(key)


def _main_agent_id():
    return _env_file_value("MAIN_AGENT_ID") or "marveen"


def _main_agent_login():
    """Whose quota the main agent spends (QUOTAAUTHHOST1222), from the inputs its launch reads (scripts/channels.sh):
      'host'  -- surely the host's own login, the one the usage endpoint is asked with
      'fleet' -- the fleet setup-token. channels.sh hands it over in the shared mode too, and Claude Code spends a
                 passed token even next to a login file (measured on 2.1.354, valid and expired file alike)
      'other' -- its own config dir, an API key, a custom provider, or a plan that may be rotated in; also when one of
                 these files is there but broken: the running main agent may still be on what it said before.
                 A config dir that is written out counts as its own even when it is ~/.claude: on macOS Claude Code then
                 asks the Keychain for an item named after the path as written, never for the host's plain one
                 (measured on 2.1.358; USAGEMAINDIR1230)
    Presence only: no token value leaves this function."""
    config_path = os.path.join(AGENTS_DIR, _main_agent_id(), "agent-config.json")

    def is_object(raw):
        return isinstance(json.loads(raw.decode("utf-8")), dict)

    if (_broken_file(ENV_PATH, lambda raw: True)  # any bytes will do: _env_file_value reads past a stray one
            or _broken_file(OVERRIDES_PATH, is_object) or _broken_file(config_path, is_object)
            or _broken_file(SETUP_TOKEN_PATH, lambda raw: not raw or raw.decode("utf-8").strip())):  # empty = none, as in channels.sh
        return "other"
    config = _read_json_object(config_path)
    if _setting("MAIN_AGENT_CONFIG_DIR") or config.get("customProvider") or config.get("authMode", "shared") != "shared":
        return "other"
    if _env_file_value("CLAUDE_CODE_OAUTH_TOKEN") or _read_setup_token():
        return "fleet"  # a rotated plan on top of it is the header entry's own check (claude-plan-rotation-mode.ts)
    if _env_file_value("ANTHROPIC_API_KEY"):
        return "other"
    # Isolated without a fleet token keeps the shared root, unless a registered plan drives the login.
    if _setting("MAIN_AGENT_ISOLATED_CONFIG") == "1" and os.path.exists(PLANS_PATH):
        return "other"
    return "host"


def _claude_cli_version():
    try:
        out = subprocess.run(
            ["claude", "--version"], capture_output=True, text=True, timeout=5
        ).stdout.strip()
        return out.split()[0] if out else "unknown"
    except Exception:
        return "unknown"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is an error here, never followed: urllib would re-send the Authorization header to the new host
    (Dani, #3073 review, measured with a 302). The usage endpoint has no reason to redirect."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


# urlopen goes through the installed opener: this script's only network call never follows a redirect.
urllib.request.install_opener(urllib.request.build_opener(_NoRedirect))


def _collect_claude_authoritative():
    """Return (windows_dict, None, None) on success.
    On failure: (None, error_str, error_kind) where error_kind is one of:
      'no_token'  -- no credentials at all, never worth a cache/retry
      'permanent' -- HTTP 401/403: an expired/invalid token (401) or a real
                     scope problem (403). NOT transient, and crucially NOT
                     cache-servable: a retry from the last authoritative
                     snapshot would hand back a stale number and hide the fact
                     that the token needs refreshing (USAGE401DIAG910). 401 was
                     previously misclassified as transient, so an expired token
                     kept reporting the last good numbers as if current.
      'transient' -- 429 / 5xx / timeout / network error / unparseable
                     response -- safe to serve from cache if fresh enough
    """
    # USAGE401FALLBACK1123: a 401 refuses that SOURCE, not the account. A stale
    # ~/.claude/.credentials.json left next to a valid Keychain login (macOS,
    # MAIN_AGENT_ISOLATED_CONFIG=1) used to end the run here without the
    # Keychain ever being tried. The next source gets one try; only the last
    # 401 is final. Any other answer (403, 5xx, a timeout) ends the run as before.
    tried = []
    last_401 = None
    data = None
    version = None
    while data is None:
        token, token_source = _read_claude_token(skip=tuple(tried))
        if not token or token_source in tried:
            if last_401 is not None:
                return None, last_401, "permanent"
            return None, "no oauth token available (no credentials.json, no keychain entry, no .env token)", "no_token"
        tried.append(token_source)
        if version is None:
            version = _claude_cli_version()
        req = urllib.request.Request(
            "https://api.anthropic.com/api/oauth/usage",
            headers={
                "Authorization": f"Bearer {token}",
                "User-Agent": f"claude-code/{version}",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read())
        except urllib.error.HTTPError as e:
            if e.code == 401:
                last_401 = f"HTTP 401 ({', '.join(tried)} token{'s' if len(tried) > 1 else ''})"
                continue
            # 403 (scope) is no-retry: serving the stale authoritative cache
            # would mask the auth problem. 401 (above) needs a token refresh,
            # 403 a scope fix -- the HTTP code below tells them apart.
            kind = "permanent" if e.code == 403 else "transient"
            err = f"HTTP {e.code} ({token_source} token)"
            # A 401 earlier in this run is the actionable one (Geri #3073): the .env setup-token answers this endpoint
            # 403 by design, so "403" alone after a stale file's 401 would send the owner to fix a scope, not to
            # refresh the token. Report both, the 401 first, and keep it a permanent (token) failure.
            if last_401 is not None:
                return None, f"{last_401}; then {err}", "permanent"
            # ISSUE3159: the .env token is the setup-token, which this endpoint refuses by design. Say so, instead of a
            # bare 403 that reads as a scope problem to fix.
            if e.code == 403 and token_source == "env_file":
                err += ": not available on this auth mode (the usage endpoint does not accept a setup-token)"
            return None, err, kind
        except Exception as e:
            return None, f"{type(e).__name__}: {e}", "transient"

    # Windows are TOP-LEVEL keys of the response (not nested under
    # "rate_limits"), e.g. {"five_hour": {...}, "seven_day": {...}, ...,
    # "seven_day_oauth_apps": ..., "spend": ..., "limits": ...}. A window
    # can be null (e.g. seven_day_opus/seven_day_sonnet on non-tiered
    # accounts) -- skip those gracefully. resets_at is an ISO-8601 string,
    # not a unix epoch; used_percent comes from "utilization".
    windows = {}
    for key in ("five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"):
        w = data.get(key)
        if not w:
            continue
        used = w.get("utilization")
        if used is None:
            used = w.get("used_percentage")  # tolerate older/alt shapes
        resets_raw = w.get("resets_at")
        resets_epoch = resets_raw if isinstance(resets_raw, (int, float)) else _parse_iso_to_epoch(resets_raw)
        windows[key] = {"used_percent": used, "resets_at": resets_epoch}

    # The "Fable only" weekly limit is NOT a top-level window here
    # (seven_day_opus stays null on this account); the app reads it from the
    # "limits" array as a group=="weekly" entry scoped to model display_name
    # "Fable". Surface it under seven_day_opus so it reuses the Fable weekly
    # name + 7-day window length + pace alerting.
    if not windows.get("seven_day_opus"):
        for lim in (data.get("limits") or []):
            if not isinstance(lim, dict):
                continue
            scope = lim.get("scope") if isinstance(lim.get("scope"), dict) else {}
            model = scope.get("model") if isinstance(scope.get("model"), dict) else {}
            name = (model.get("display_name") or "").lower()
            if lim.get("group") == "weekly" and name == "fable" and lim.get("percent") is not None:
                resets_raw = lim.get("resets_at")
                resets_epoch = resets_raw if isinstance(resets_raw, (int, float)) else _parse_iso_to_epoch(resets_raw)
                windows["seven_day_opus"] = {"used_percent": lim.get("percent"), "resets_at": resets_epoch}
                break

    if not windows:
        return None, "authoritative response had no usable rate_limits windows", "transient"
    return windows, None, None


def _read_cached_claude_authoritative(max_age_minutes, now_utc=None):
    """Return (windows_dict, age_minutes) from the last snapshot written to
    store/usage-latest.json IF its Claude entry was authoritative (or itself
    already authoritative_cached) and younger than max_age_minutes.
    Returns (None, None) if there's no usable cache."""
    if not os.path.exists(LATEST_PATH):
        return None, None
    try:
        with open(LATEST_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return None, None

    claude = data.get("claude") or {}
    if claude.get("source") not in ("authoritative", "authoritative_cached"):
        return None, None
    windows = claude.get("windows")
    if not windows:
        return None, None

    generated_at = data.get("generated_at")
    if not generated_at:
        return None, None
    try:
        gen_dt = datetime.fromisoformat(generated_at)
    except (ValueError, TypeError):
        return None, None
    if gen_dt.tzinfo is None:
        gen_dt = gen_dt.replace(tzinfo=timezone.utc)

    now_utc = now_utc or datetime.now(timezone.utc)
    age_minutes = (now_utc - gen_dt).total_seconds() / 60.0
    if age_minutes < 0 or age_minutes > max_age_minutes:
        return None, None
    return windows, age_minutes


def _read_claude_statusline(max_age_minutes, now_utc=None, path=None):
    """Return (windows_dict, age_minutes) from the statusLine side file
    (store/.claude-rate-limits.json, see scripts/statusline-ratelimit.sh), or
    (None, None) when there is nothing trustworthy in it.

    Used only when the official endpoint gave nothing (the setup-token is
    rejected with 403). The file holds the rate_limits block Claude Code hands
    the statusLine command: {"five_hour": {"used_percentage", "resets_at"},
    "seven_day": {...}}, resets_at in epoch seconds. Rejected when:
      - the file is missing/unparseable or written_at is missing/in the future
      - written_at is older than max_age_minutes (see CONFIG)
      - a window has no numeric percentage, or its resets_at is already past:
        that percentage belongs to the window that just ended, not the current
        one (such a window is dropped, the others are kept)."""
    try:
        with open(path or STATUSLINE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return None, None
    if not isinstance(data, dict):
        return None, None

    written_at = data.get("written_at")
    if not isinstance(written_at, (int, float)) or isinstance(written_at, bool):
        return None, None
    now_utc = now_utc or datetime.now(timezone.utc)
    now_ts = now_utc.timestamp()
    age_minutes = (now_ts - written_at) / 60.0
    if age_minutes < 0 or age_minutes > max_age_minutes:
        return None, None

    rl = data.get("rate_limits")
    if not isinstance(rl, dict):
        return None, None
    windows = {}
    for key in CLAUDE_WINDOW_SECONDS:
        w = rl.get(key)
        if not isinstance(w, dict):
            continue
        used = w.get("used_percentage")
        if not isinstance(used, (int, float)) or isinstance(used, bool):
            continue
        resets_raw = w.get("resets_at")
        resets_epoch = resets_raw if isinstance(resets_raw, (int, float)) else _parse_iso_to_epoch(resets_raw)
        if not isinstance(resets_epoch, (int, float)) or resets_epoch <= now_ts:
            continue
        windows[key] = {"used_percent": used, "resets_at": resets_epoch}
    if not windows:
        return None, None
    return windows, age_minutes


def _read_claude_mod(max_age_minutes, now_utc=None):
    """Return (windows_dict, age_minutes) from the MAIN agent's own agent-state-observer file
    (store/mod-state/<main agent>.json, opt-in: MAIN_AGENT_STATE_OBSERVER=1), or (None, None).

    Only the main agent's file: another agent may spend another login. The age is that of the numbers, by the rule of
    sourceDataSec in src/web/quota.ts: the last event while a turn runs, else the end of the last turn. The file itself
    is rewritten every minute by an idle session too. A window that has reset is dropped. A file of another shape is no
    reading, so the next source is asked."""
    try:
        return _claude_mod_reading(max_age_minutes, now_utc)
    except Exception:
        return None, None


def _claude_mod_reading(max_age_minutes, now_utc):
    agent = _main_agent_id()
    if not re.fullmatch(r"[A-Za-z0-9_-]+", agent):
        return None, None
    data = _read_json_object(os.path.join(MOD_STATE_DIR, agent + ".json"))
    now_ts = (now_utc or datetime.now(timezone.utc)).timestamp()
    measured_ms = None
    if data.get("state") in ("working", "awaiting_approval"):
        measured_ms = data.get("updated_at")
    else:
        for step in data.get("history") or []:
            if isinstance(step, dict) and str(step.get("reason") or "").startswith("turn.complete"):
                measured_ms = step.get("ts")
    if not isinstance(measured_ms, (int, float)) or isinstance(measured_ms, bool):
        return None, None
    age_minutes = (now_ts - measured_ms / 1000.0) / 60.0
    if not 0 <= age_minutes <= max_age_minutes:  # a NaN age fails it too
        return None, None
    windows = {}
    for reading in (data.get("usage") or {}).get("rateLimits") or []:
        if not isinstance(reading, dict) or reading.get("kind") not in CLAUDE_WINDOW_SECONDS:
            continue
        used = reading.get("percentUsed")
        resets_epoch = _parse_iso_to_epoch(reading.get("resetsAt"))
        if not isinstance(used, (int, float)) or isinstance(used, bool) or not math.isfinite(used):
            continue
        if resets_epoch is None or resets_epoch <= now_ts:
            continue
        windows[reading["kind"]] = {"used_percent": used, "resets_at": resets_epoch}
    return (windows, age_minutes) if windows else (None, None)


# Last-resort Claude source: the unified rate-limit headers of one minimal
# Messages call, read by the compiled TypeScript entry (the same parser and 429
# rules as the plan rotation). Costs a few tokens of the quota per run.
# Under plan rotation (MAIN_AGENT_ISOLATED_CONFIG=1, 2+ plans, no
# MAIN_AGENT_CONFIG_DIR) the entry makes no call: the token read below is the
# host's default login, not necessarily the active plan, so it answers ok:false
# and this collector falls through to the estimate (QUOTAHDRROT1118).
# Exception (ISSUE3746QUOTABLIND1222): with no plan recorded for the main agent the
# entry asks with the fleet setup-token it reads itself, not with the token read below.
RATELIMIT_ENTRY = os.path.join(REPO_ROOT, "dist", "claude-ratelimit-reading.js")


def _ratelimit_entry_reading(token):
    """One run of the entry with `token` in its environment: (out_dict, None) or (None, exception type name)."""
    try:
        # 10 s: the entry's own probe timeout is 8 s; with the 10 s usage call and the
        # 5 s `claude --version` this stays inside the seed task's 30 s timeoutMs.
        proc = subprocess.run(
            ["node", RATELIMIT_ENTRY], capture_output=True, text=True, timeout=10,
            env={**os.environ, "CLAUDE_RATELIMIT_TOKEN": token},
        )
        return json.loads(proc.stdout.strip().splitlines()[-1]), None
    except Exception as e:
        # The exception text is dropped: only its type is safe to record.
        return None, type(e).__name__


def _collect_claude_ratelimit_headers():
    """Return (windows_dict, None) or (None, reason). The token travels to the
    entry in its environment only, never in argv; no reason string contains it.

    KEYCHAINEXPIRY1219: a 401 refuses that SOURCE, as in the usage call
    (USAGE401FALLBACK1123): the next source gets one try, and the fleet's
    setup-token file comes last, so a dead login cannot hide it. Any other
    answer (429, rotation skip, a crash) ends the run as before."""
    if not os.path.isfile(RATELIMIT_ENTRY):
        return None, "dist/claude-ratelimit-reading.js not built"
    tried = []
    tried_tokens = []
    refused = []
    while True:
        token, token_source = _read_claude_token(skip=tuple(tried))
        if not token or token_source in tried:
            token, token_source = _read_setup_token(), "setup_token_file"
            if not token or token_source in tried:
                if refused:
                    return None, "; ".join(refused)
                return None, "no oauth token available"
        tried.append(token_source)
        # The .env token and the setup-token file usually hold the same value: a refused value is not sent again.
        if token in tried_tokens:
            continue
        tried_tokens.append(token)
        out, crash = _ratelimit_entry_reading(token)
        if crash is not None:
            return None, crash
        if not isinstance(out, dict):
            return None, "; ".join(refused + [f"unexpected entry output ({token_source} token)"])
        if out.get("ok") is True and isinstance(out.get("windows"), dict):
            return out["windows"], None
        reason = f"{out.get('reason', 'no reading')} ({token_source} token)"
        if "(HTTP 401)" not in str(out.get("reason", "")):
            return None, "; ".join(refused + [reason])
        refused.append(reason)


def _collect_fleet_ratelimit_headers():
    """The header reading for a main agent on the fleet setup-token: (windows_dict, None) or (None, reason). One call at
    most, with the token its launch hands over: the file in the isolated mode, .env before the file otherwise."""
    if not os.path.isfile(RATELIMIT_ENTRY):
        return None, "dist/claude-ratelimit-reading.js not built"
    env_token, file_token = _env_file_value("CLAUDE_CODE_OAUTH_TOKEN"), _read_setup_token()
    isolated = _setting("MAIN_AGENT_ISOLATED_CONFIG") == "1"
    out, crash = _ratelimit_entry_reading((file_token or env_token) if isolated else (env_token or file_token))
    if crash is not None:
        return None, crash
    if not isinstance(out, dict):
        return None, "unexpected entry output (fleet token)"
    if out.get("ok") is True and isinstance(out.get("windows"), dict):
        return out["windows"], None
    return None, f"{out.get('reason', 'no reading')} (fleet token)"


def _claude_transcript_globs():
    """Every place Claude Code transcripts live on this install. A glob over
    ~/.claude/projects alone finds nothing when the main agent and the
    sub-agents run with their own config roots:
      - $CLAUDE_CONFIG_DIR/projects (the root this process runs under)
      - ~/.claude/projects (shared default)
      - <repo>/.channels-config/projects (isolated main agent)
      - <repo>/agents/*/.claude-config/projects (sub-agents)"""
    roots = []
    cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR")
    if cfg_dir:
        roots.append(os.path.join(os.path.expanduser(cfg_dir), "projects"))
    roots.append(os.path.expanduser("~/.claude/projects"))
    roots.append(os.path.join(REPO_ROOT, ".channels-config", "projects"))
    roots.append(os.path.join(REPO_ROOT, "agents", "*", ".claude-config", "projects"))
    return [os.path.join(r, "*", "*.jsonl") for r in roots]


def _estimate_deadline():
    """time.monotonic() value after which the transcript estimate stops
    reading, or None for no limit."""
    budget = CONFIG["run_budget_sec"]
    raw = os.environ.get("USAGE_COLLECT_BUDGET_SEC")
    if raw is not None and raw.strip():
        try:
            value = float(raw)
        except ValueError:
            value = None
        # A typo keeps the default: a monitor must not lose its limit to one.
        # "nan" and "inf" parse as floats and would never compare as reached.
        if value is not None and math.isfinite(value):
            budget = value
    if budget <= 0:
        return None
    return _PROCESS_START + budget


_DEADLINE_FROM_CONFIG = object()


def _collect_claude_estimate(patterns=None, deadline=_DEADLINE_FROM_CONFIG):
    if deadline is _DEADLINE_FROM_CONFIG:
        deadline = _estimate_deadline()
    now = datetime.now(timezone.utc)
    five_h_cutoff = now - timedelta(hours=5)
    seven_d_cutoff = now - timedelta(days=7)
    mtime_cutoff = seven_d_cutoff.timestamp() - ESTIMATE_MTIME_SLACK_SEC

    five_hour_tokens = 0
    seven_day_tokens = 0
    seven_day_opus_tokens = 0
    files_scanned = 0
    files_skipped_old = 0

    # De-duplicate by real path: a projects dir that is a symlink to another
    # root would otherwise be counted twice.
    files = []
    seen = set()
    for pattern in (patterns or _claude_transcript_globs()):
        for path in glob.glob(pattern):
            real = os.path.realpath(path)
            if real not in seen:
                seen.add(real)
                # Not opened at all when it was last written before the
                # window: on a long-lived install most transcripts are.
                try:
                    mtime = os.path.getmtime(path)
                except OSError:
                    mtime = None  # vanished or unreadable: the open below decides
                if mtime is not None and mtime < mtime_cutoff:
                    files_skipped_old += 1
                    continue
                files.append((mtime if mtime is not None else float("inf"), path))
    # Newest first: if the budget runs out, the lines that are missing are the
    # oldest ones, and the 5-hour figure is the last to be cut short.
    files.sort(key=lambda item: item[0], reverse=True)
    partial = False
    for _mtime, path in files:
        if deadline is not None and time.monotonic() >= deadline:
            partial = True
            break
        files_scanned += 1
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if deadline is not None and time.monotonic() >= deadline:
                        partial = True
                        break
                    if '"type":"assistant"' not in line:
                        continue
                    try:
                        obj = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if obj.get("type") != "assistant":
                        continue
                    ts_raw = obj.get("timestamp")
                    if not ts_raw:
                        continue
                    try:
                        ts = datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
                    except ValueError:
                        continue
                    if ts < seven_d_cutoff:
                        continue

                    msg = obj.get("message") or {}
                    usage = msg.get("usage") or {}
                    total = sum(int(usage.get(k) or 0) for k in TOKEN_FIELDS)
                    if total == 0:
                        continue

                    # Claude subscription quota only: sub-agents can run on
                    # other providers' models (deepseek-*, "<synthetic>").
                    model = (msg.get("model") or "").lower()
                    if not model.startswith("claude-"):
                        continue
                    seven_day_tokens += total
                    if "opus" in model:
                        seven_day_opus_tokens += total
                    if ts >= five_h_cutoff:
                        five_hour_tokens += total
        except Exception:
            continue
        # no break needed after a partial file: the check at the top of the
        # loop sees the same passed deadline and stops there

    result = {
        "five_hour_est_tokens": five_hour_tokens,
        "seven_day_est_tokens": seven_day_tokens,
        "seven_day_opus_est_tokens": seven_day_opus_tokens,
        "files_scanned": files_scanned,
        "files_skipped_old": files_skipped_old,
    }
    if partial:
        # The figures are a lower bound: say so instead of passing them off as
        # the whole window. files_scanned counts the file the budget ended in.
        result["estimate_partial"] = True
        result["files_unread"] = len(files) - files_scanned
    return result


def _statusline_from_main_agent():
    """True when the statusLine side file was written from the main agent's folder (the install root). Every session that
    has the statusLine command writes the same file, the owner's own terminal on the host's login too."""
    cwd = _read_json_object(STATUSLINE_PATH).get("cwd")
    return isinstance(cwd, str) and os.path.realpath(cwd) == os.path.realpath(REPO_ROOT)


def _collect_claude_own_session(login):
    """QUOTAAUTHHOST1222: the main agent does not surely spend the host's own login, so neither the usage endpoint nor
    the cache of its answers may stand for it. The free readings of the main agent's own session come first (whatever
    it is logged in with, they are its numbers), the header call last and only for the fleet setup-token. With none of
    them the source stays "estimate": the quota gate keeps running everything and says once that it cannot see.

    A free reading without the 5-hour window is not enough: that window can fill while the weekly one is low. It stands
    only when nothing after it gives a reading either, and windows_not_seen says what is missing."""
    why = "the main agent may not be on the host's own login"
    if _setting("MAIN_AGENT_CONFIG_DIR"):
        why = "MAIN_AGENT_CONFIG_DIR is set, so the main agent counts as having a login of its own (on macOS even when it names ~/.claude)"
    result = {"provider": "claude", "source": "estimate", "ok": True, "auth_error": f"usage endpoint not asked: {why}"}
    best = None
    windows, age = _read_claude_mod(CONFIG["claude_mod_max_age_min"])
    if windows is not None:
        best = {"source": "mod", "windows": windows, "mod_age_minutes": round(age, 1)}
    if (best is None or "five_hour" not in best["windows"]) and _statusline_from_main_agent():
        windows, age = _read_claude_statusline(CONFIG["claude_statusline_max_age_min"])
        if windows is not None and (best is None or "five_hour" in windows):
            best = {"source": "statusline", "windows": windows, "statusline_age_minutes": round(age, 1)}
    if (best is None or "five_hour" not in best["windows"]) and login == "fleet":
        windows, err = _collect_fleet_ratelimit_headers()
        if windows is not None:
            best = {"source": "ratelimit_headers", "windows": windows, "measured_at": datetime.now(timezone.utc).isoformat()}
        else:
            result["ratelimit_headers_error"] = err
    if best is not None:
        result.update(best)
        result["windows_not_seen"] = [key for key in CLAUDE_WINDOW_SECONDS if key not in best["windows"]]
        return result
    try:
        result.update(_collect_claude_estimate())
    except Exception as e:
        result["ok"] = False
        result["error"] = str(e)
    return result


def collect_claude(host_login=False):
    login = "host" if host_login else _main_agent_login()
    if login != "host":
        return _collect_claude_own_session(login)
    result = {"provider": "claude", "source": "estimate", "ok": True}
    windows, err, err_kind = _collect_claude_authoritative()
    if windows is not None:
        result["source"] = "authoritative"
        result["windows"] = windows
        return result

    result["auth_error"] = err

    # The official endpoint gave nothing (no token, 401/403, outage). The
    # statusLine side file is the same rate_limits block, token-free, and
    # fresher than the 90-min cache below, so it goes first.
    sl_windows, sl_age = _read_claude_statusline(CONFIG["claude_statusline_max_age_min"])
    if sl_windows is not None:
        result["source"] = "statusline"
        result["windows"] = sl_windows
        result["statusline_age_minutes"] = round(sl_age, 1)
        return result

    # A transient failure (429/5xx/timeout/unparseable) must not throw away
    # real numbers -- reuse the last authoritative snapshot if it's fresh
    # enough. A missing token or a 403 (real scope problem) skips the cache
    # and goes straight to the estimate.
    if err_kind == "transient":
        cached_windows, age_minutes = _read_cached_claude_authoritative(
            CONFIG["claude_authoritative_cache_max_age_min"]
        )
        if cached_windows is not None:
            result["source"] = "authoritative_cached"
            result["windows"] = cached_windows
            result["cache_age_minutes"] = round(age_minutes, 1)
            return result

    # Last resort before the estimate: the rate-limit headers. Never ahead of a
    # fresh authoritative cache above, which is what the plan rotation sees (#2839 B1).
    rl_windows, rl_err = _collect_claude_ratelimit_headers()
    if rl_windows is not None:
        result["source"] = "ratelimit_headers"
        result["windows"] = rl_windows
        result["measured_at"] = datetime.now(timezone.utc).isoformat()
        return result
    result["ratelimit_headers_error"] = rl_err

    try:
        result.update(_collect_claude_estimate())
    except Exception as e:
        result["ok"] = False
        result["error"] = str(e)
    return result


# --------------------------------------------------------------------------
# Snapshot
# --------------------------------------------------------------------------

def build_snapshot(host_login=False):
    now = datetime.now(timezone.utc)
    return {
        "generated_at": now.isoformat(),
        "generated_at_local": now.astimezone(LOCAL_TZ).strftime("%Y-%m-%d %H:%M:%S %Z"),
        "codex": collect_codex(),
        "claude": collect_claude(host_login),
    }


# --------------------------------------------------------------------------
# Human-readable summary
# --------------------------------------------------------------------------

def _format_pace_suffix(pace):
    """' | pace: 1.23x (elapsed: NN%)' -- shown even when nothing is
    alert-worthy, so the log/dashboard stays informative."""
    if pace is None:
        return ""
    elapsed_pct = pace["elapsed_fraction"] * 100
    if pace["pace_ratio"] is None:
        return f" | pace: n/a (elapsed: {elapsed_pct:.0f}%, too early)"
    return f" | pace: {pace['pace_ratio']:.2f}x (elapsed: {elapsed_pct:.0f}%)"


def render_summary(snapshot):
    lines = []
    lines.append(f"Quota status -- {snapshot['generated_at_local']}")
    lines.append("")

    codex = snapshot["codex"]
    lines.append("Codex (Codex CLI):")
    if not codex.get("ok"):
        lines.append(f"  error: {codex.get('error')}")
    else:
        plan = codex.get("plan_type") or "?"
        windows = codex.get("windows", {})
        # Freshness FIRST, so no % is read without its age (USAGE401DIAG910).
        # The Codex numbers come from a rollout file on disk, which can be
        # hours or months old; a bare percentage would read as current.
        snap_at = codex.get("snapshot_at")
        age_h = codex.get("snapshot_age_hours")
        if snap_at:
            local_str, _ = fmt_reset(_parse_iso_to_epoch(snap_at))
            if isinstance(age_h, (int, float)):
                if age_h >= 24:
                    age_desc = f"{age_h / 24:.1f} days old"
                else:
                    age_desc = f"{age_h:.1f} h old"
                stale = "  [STALE]" if age_h >= 24 else ""
                lines.append(f"  snapshot: {local_str} ({age_desc}){stale}")
            else:
                lines.append(f"  snapshot: {local_str} (age unknown)")
        else:
            lines.append("  snapshot: freshness unknown -- the rollout event carried no timestamp; the numbers below may be stale")
        if not windows:
            lines.append("  no rate_limits data available")
        for label, w in windows.items():
            local_str, rel = fmt_reset(w.get("resets_at"))
            pct = w.get("used_percent")
            pct_str = f"{pct:.1f}%" if isinstance(pct, (int, float)) else "?"
            name = {"weekly": "weekly", "five_hour": "5-hour"}.get(label, label)
            pace = compute_pace(pct, w.get("resets_at"), _window_length_seconds(f"codex_{label}", w))
            lines.append(
                f"  {name} limit: {pct_str} used (plan: {plan}, reset: {local_str}, {rel})"
                f"{_format_pace_suffix(pace)}"
            )

    lines.append("")
    claude = snapshot["claude"]
    lines.append(f"Claude (source: {claude.get('source')}):")
    if not claude.get("ok"):
        lines.append(f"  error: {claude.get('error')}")
    elif claude.get("source") in ("authoritative", "authoritative_cached", "mod", "statusline", "ratelimit_headers"):
        if claude.get("source") == "mod":
            lines.append(f"  (from the main agent's own session, {claude.get('mod_age_minutes', '?')} min ago -- {claude.get('auth_error')})")
        if claude.get("source") == "ratelimit_headers":
            lines.append(f"  (from the rate-limit headers of a minimal Messages call -- usage endpoint error: {claude.get('auth_error')})")
        if claude.get("source") == "statusline":
            age = claude.get("statusline_age_minutes")
            age_str = f"{age:.0f}" if isinstance(age, (int, float)) else "?"
            lines.append(f"  (from the statusLine side file, {age_str} min ago -- live endpoint error: {claude.get('auth_error')})")
        if claude.get("source") == "authoritative_cached":
            age = claude.get("cache_age_minutes")
            age_str = f"{age:.0f}" if isinstance(age, (int, float)) else "?"
            lines.append(f"  (from cache, {age_str} min ago -- live endpoint error: {claude.get('auth_error')})")
        windows = claude.get("windows", {})
        names = {
            "five_hour": "5-hour",
            "seven_day": "weekly",
            "seven_day_opus": "weekly (Opus / Fable-tier)",
            "seven_day_sonnet": "weekly (Sonnet)",
        }
        for label, w in windows.items():
            local_str, rel = fmt_reset(w.get("resets_at"))
            pct = w.get("used_percent")
            pct_str = f"{pct:.1f}%" if isinstance(pct, (int, float)) else "?"
            pace = compute_pace(pct, w.get("resets_at"), _window_length_seconds(f"claude_{label}", w))
            lines.append(
                f"  {names.get(label, label)} limit: {pct_str} used (reset: {local_str}, {rel})"
                f"{_format_pace_suffix(pace)}"
            )
        if claude.get("windows_not_seen"):
            lines.append(f"  not visible from this source: {', '.join(names[key] for key in claude['windows_not_seen'])}")
    else:
        if claude.get("auth_error"):
            lines.append(f"  (authoritative endpoint unavailable: {claude['auth_error']})")
        if claude.get("ratelimit_headers_error"):
            lines.append(f"  (rate-limit header probe unavailable: {claude['ratelimit_headers_error']})")
        lines.append(f"  5-hour estimated token volume: {claude.get('five_hour_est_tokens', '?')}")
        lines.append(f"  weekly estimated token volume: {claude.get('seven_day_est_tokens', '?')}")
        lines.append(f"  weekly Opus estimated token volume: {claude.get('seven_day_opus_est_tokens', '?')}")
        lines.append(f"  ({claude.get('files_scanned', 0)} transcript files scanned, "
                     f"{claude.get('files_skipped_old', 0)} older than the window skipped, "
                     "no %/reset info from estimate)")
        if claude.get("estimate_partial"):
            lines.append(f"  (estimate INCOMPLETE, a lower bound: the run budget ended it, "
                         f"{claude.get('files_unread', 0)} files unread)")

    return "\n".join(lines)


# --------------------------------------------------------------------------
# Alerts + de-dup
# --------------------------------------------------------------------------

def _load_state():
    if not os.path.exists(STATE_PATH):
        return {}
    try:
        with open(STATE_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _save_state(state):
    os.makedirs(STORE_DIR, exist_ok=True)
    tmp = STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp, STATE_PATH)


def _should_fire(state, key, condition, kind, now_ts, refire_seconds=None):
    """Generic de-dup gate. kind: 'cross' | 'cross_refire' | 'throttle'."""
    entry = state.get(key, {"active": False, "last_fired": None})
    fire = False

    if condition:
        if kind == "cross":
            fire = not entry["active"]
        elif kind == "cross_refire":
            if not entry["active"]:
                fire = True
            elif entry["last_fired"] is not None and (now_ts - entry["last_fired"]) >= refire_seconds:
                fire = True
        elif kind == "throttle":
            fire = entry["last_fired"] is None or (now_ts - entry["last_fired"]) >= refire_seconds
        entry["active"] = True
        if fire:
            entry["last_fired"] = now_ts
    else:
        entry["active"] = False
        entry["last_fired"] = None

    state[key] = entry
    return fire


def compute_alerts(snapshot, state, now_utc=None):
    """Time-proportional pace alerts for every window of every provider.

    For each window: compare used_fraction to elapsed_fraction (pace_ratio).
    Below pace_min_elapsed_fraction it's too early in the window to judge --
    stay silent. Otherwise:
      - OVERUSE: pace_ratio >= pace_over_ratio AND, extrapolated at the
        current burn rate, the window would run out before it resets.
      - UNDERUSE: pace_ratio <= pace_under_ratio (plenty of unused quota).
        Only meaningful for weekly-class windows (>= underuse_min_window_sec,
        default 24h) -- unused quota is actually lost at reset there. Short
        windows like Claude's 5h reset constantly, so under-pace is the
        normal resting state, not a signal; UNDERUSE is skipped for them.
      - near-exhaustion backstop: used_fraction >= hard_near_exhaustion,
        independent of pace, so we never silently hit 100%.
    OVERUSE and the near-exhaustion backstop apply to every window,
    including short ones (e.g. "you'll run out of your 5h window in ~2h
    at this pace" is exactly the kind of early warning that's wanted).
    Evaluated on every source with real numbers (CLAUDE_ALERT_SOURCES) -- never
    on the token-count estimate (compute_pace has no %/reset to work with
    there anyway, and _iter_pace_windows already excludes it).
    """
    now_utc = now_utc or datetime.now(timezone.utc)
    now_ts = now_utc.timestamp()
    alerts = []

    for scope_key, window, window_len_sec in _iter_pace_windows(snapshot):
        pace = compute_pace(window.get("used_percent"), window.get("resets_at"), window_len_sec, now_utc)
        if pace is None:
            continue

        underuse_eligible = window_len_sec >= CONFIG["underuse_min_window_sec"]
        name = ALERT_WINDOW_NAMES.get(scope_key, scope_key)
        used_pct = pace["used_fraction"] * 100
        elapsed_pct = pace["elapsed_fraction"] * 100
        pace_ratio = pace["pace_ratio"]
        reset_local, reset_rel = fmt_reset(pace["resets_at"], now_utc)

        # --- BACKSTOP: near-exhaustion, independent of pace/elapsed ---
        near_cond = pace["used_fraction"] >= CONFIG["hard_near_exhaustion"]
        if _should_fire(state, f"{scope_key}_near_exhaustion", near_cond, "cross_refire", now_ts,
                         refire_seconds=CONFIG["near_exhaustion_refire_minutes"] * 60):
            alerts.append(f"ALERT: {name} nearly exhausted ({used_pct:.0f}%), reset {reset_local}.")

        # Too early in the window to judge pace meaningfully -- skip
        # OVER/UNDER, but reset their dedup state so a genuine crossing
        # right after the guard lifts (or in the next window cycle) fires
        # as a fresh crossing instead of staying suppressed by stale state.
        if pace_ratio is None or pace["elapsed_fraction"] < CONFIG["pace_min_elapsed_fraction"]:
            _should_fire(state, f"{scope_key}_over", False, "cross_refire", now_ts)
            if underuse_eligible:
                _should_fire(state, f"{scope_key}_under", False, "throttle", now_ts)
            continue

        # --- OVERUSE: over-pace AND projected to exhaust before the reset ---
        proj_epoch = pace.get("projected_exhaustion_epoch")
        cond_over = (
            pace_ratio >= CONFIG["pace_over_ratio"]
            and proj_epoch is not None
            and proj_epoch < pace["resets_at"]
        )
        if _should_fire(state, f"{scope_key}_over", cond_over, "cross_refire", now_ts,
                         refire_seconds=CONFIG["pace_over_refire_minutes"] * 60):
            proj_local, _ = fmt_reset(proj_epoch, now_utc)
            alerts.append(
                f"ALERT: OVERUSE: {name} {used_pct:.0f}% used at {elapsed_pct:.0f}% elapsed "
                f"(pace {pace_ratio:.1f}x). At this pace it will run out around {proj_local} (reset {reset_local})."
            )

        # --- UNDERUSE: plenty of unused quota, worth spending (weekly-class windows only) ---
        if underuse_eligible:
            cond_under = pace_ratio <= CONFIG["pace_under_ratio"]
            if _should_fire(state, f"{scope_key}_under", cond_under, "throttle", now_ts,
                             refire_seconds=CONFIG["pace_under_refire_hours"] * 3600):
                alerts.append(
                    f"ALERT: UNDERUSE: {name} only {used_pct:.0f}% at {elapsed_pct:.0f}% elapsed "
                    f"(pace {pace_ratio:.1f}x) -- plenty of unused quota, worth starting a big project now "
                    f"(reset {reset_local}, {reset_rel})."
                )

    return alerts


# --------------------------------------------------------------------------
# main
# --------------------------------------------------------------------------

def _run():
    parser = argparse.ArgumentParser(description="Subscription usage/quota monitor")
    parser.add_argument("--json", action="store_true", help="print only the snapshot JSON, no alerts/history")
    parser.add_argument("--host-login", action="store_true",
                        help="read the host's own login whatever the main agent spends (the plan rotation's reading)")
    args = parser.parse_args()

    snapshot = build_snapshot(args.host_login)

    if args.json:
        print(json.dumps(snapshot, ensure_ascii=False, indent=2))
        return

    print(render_summary(snapshot))

    state = _load_state()
    alerts = compute_alerts(snapshot, state)
    _save_state(state)
    for line in alerts:
        print(line)

    os.makedirs(STORE_DIR, exist_ok=True)
    with open(HISTORY_PATH, "a", encoding="utf-8") as f:
        f.write(json.dumps(snapshot, ensure_ascii=False) + "\n")
    tmp_latest = LATEST_PATH + ".tmp"
    with open(tmp_latest, "w", encoding="utf-8") as f:
        json.dump(snapshot, f, ensure_ascii=False, indent=2)
    os.replace(tmp_latest, LATEST_PATH)


def main():
    try:
        _run()
    except Exception as e:
        print(f"usage-collect.py: unhandled error, degrading silently: {e}", file=sys.stderr)
    sys.exit(0)


if __name__ == "__main__":
    main()
