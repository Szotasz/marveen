#!/usr/bin/env python3
"""Append-only, permanent channel (Telegram/etc.) conversation log.

Unlike Claude Code's own session transcripts (which Claude Code itself
auto-deletes after cleanupPeriodDays, default 30), this writes a small,
conversation-only text log under store/channel-logs/<agent>.log that is
never touched by that sweep. Run this daily (or more often, e.g. as a
scheduled task) so each day's conversation is copied out well inside the
30-day window.

Incremental: tracks, per source session file, how many bytes have already
been appended (store/channel-log-state.json), so re-running only appends
new lines. A session file that later gets deleted by Claude Code's own
sweep is harmless once already processed -- its content is safely copied.

Retention and deletion: this script never deletes or rotates its own output
on its own. store/channel-logs/<agent>.log grows forever by design -- that is
the whole point relative to the 30-day transcript sweep it works around. To
remove a given agent's permanent history, use --forget NAME (NOT a manual rm
of the log plus its store/channel-log-state.json entries): --forget deletes
the log file AND fast-forwards every known source file's recorded offset to
that file's CURRENT size, so content already sitting in a transcript at the
moment of forgetting -- read or not -- is treated as already seen. Without
that fast-forward, a message that arrived after the last real run (offset
stale) or a session file this agent never ran against before (offset absent,
would start at 0) would be copied straight back into the log on the very
next run, undoing the deletion. Resetting the offsets to zero by hand (e.g.
by also deleting the agent's state entries, as an earlier version of this
docstring told operators to do) is exactly the mistake --forget avoids.

Permissions: store/channel-logs/ is created/kept at 0700 and each
<agent>.log and store/channel-log-state.json at 0600, since the log holds
full conversation text. Both are created at that mode from the moment they
first exist (a temporary restrictive umask, not a chmod call after the
fact), and re-running on a pre-existing install also tightens permissions
that predate this check.

Usage:
  channel-log-permanent.py --agent NAME [--agent NAME ...]
  channel-log-permanent.py --all
  channel-log-permanent.py --forget NAME [--forget NAME ...]
  channel-log-permanent.py --self-test
"""
from __future__ import annotations

import argparse
import contextlib
import glob
import json
import os
import re
import stat
import sys
import time

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOME = os.path.expanduser("~")
# The main agent's own session files live under a different tree than a
# sub-agent's (see session_files_for below); MAIN_AGENT_ID (same env var and
# default as src/config.ts) is how this script tells which label that is,
# instead of a hardcoded, install-specific agent name.
MAIN_AGENT_ID = os.environ.get("MAIN_AGENT_ID", "marveen")
STATE_PATH = os.path.join(REPO_ROOT, "store", "channel-log-state.json")
LOG_DIR = os.path.join(REPO_ROOT, "store", "channel-logs")
CLAUDE_PLANS_PATH = os.path.join(REPO_ROOT, "store", "claude-plans.json")

CHANNEL_RX = re.compile(r'<channel\b([^>]*)>(.*?)</channel>', re.S)
ATTR_RX = re.compile(r'(\w+)="([^"]*)"')
OUTBOUND_TOOLS = ("reply", "edit_message", "react")
# Same shape the dashboard itself requires for an agent id (src/web/agents.ts
# NAME_RE); enforced here too because both --agent/--forget NAME feed straight
# into os.path.join(log_dir, f"{agent}.log") and into agents/<agent>/... below
# -- an unchecked name is a path-traversal vector ("../../etc/passwd" would
# have this script delete or chmod a file far outside store/channel-logs/).
AGENT_NAME_RX = re.compile(r'^[A-Za-z0-9_-]+$')


@contextlib.contextmanager
def _restrictive_umask():
    """Make every file/dir created in this block come into existence already
    at 0600/0700, instead of at the process umask's (often looser) default
    and then chmod'd a moment later -- that moment is a real window, not a
    theoretical one, since the log holds full conversation text."""
    old = os.umask(0o077)
    try:
        yield
    finally:
        os.umask(old)


def _validate_agent_name(agent: str) -> None:
    if not AGENT_NAME_RX.match(agent):
        raise SystemExit(
            f"channel-log-permanent: invalid agent name {agent!r} "
            "(only letters, digits, '-' and '_' are allowed)"
        )


def _reject_symlink(path: str, what: str) -> None:
    """Refuse to touch a path this script is about to delete or chmod if it
    turns out to be a symlink -- os.remove/os.chmod would act on whatever it
    points to, which may be outside store/channel-logs/ entirely."""
    if os.path.islink(path):
        raise SystemExit(f"channel-log-permanent: refusing to touch {what} at {path!r}: it is a symlink")


def agent_names() -> list[str]:
    agents_dir = os.path.join(REPO_ROOT, "agents")
    if not os.path.isdir(agents_dir):
        return []
    # Silently skip a directory name that would not pass as an agent id --
    # --all/--forget enumerate the filesystem, so a stray or hand-made
    # directory here should not abort the whole run the way a bad --agent/
    # --forget argument (operator input) does.
    return sorted(
        name for name in os.listdir(agents_dir)
        if os.path.isdir(os.path.join(agents_dir, name)) and AGENT_NAME_RX.match(name)
    )


def _project_slug(root: str) -> str:
    """Claude Code's own project-directory naming. MUST match the one true
    encoder, src/claude-project-dir.ts:encodeClaudeProjectDir -- every
    character outside [a-zA-Z0-9-] becomes one '-' (underscore, space, '.',
    accented letters included), not just '/' and '.' as an earlier version of
    this function assumed. That narrower rule agreed with the real one only
    for paths made of [a-zA-Z0-9-/.], and silently produced a folder name
    Claude Code never created (so nothing under it) for any install path or
    user name holding a space, underscore or accented letter."""
    return re.sub(r"[^a-zA-Z0-9-]", "-", root)


def _load_claude_plans() -> dict:
    if not os.path.exists(CLAUDE_PLANS_PATH):
        return {}
    try:
        data = json.load(open(CLAUDE_PLANS_PATH, encoding="utf-8"))
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def _agent_config_extra_base(label: str) -> str | None:
    """An explicit per-agent override, read the same way the product itself
    resolves it (src/web/agent-config.ts resolveAgentConfigDir): a named plan
    in agents/<label>/agent-config.json's "claudePlan" field wins when it
    names a plan with its own configDir in store/claude-plans.json; otherwise
    that same file's own "claudeConfigDir" field, if set. Returns None, not a
    guess, when neither is configured -- the default ~/.claude/<label> base
    already covers that case."""
    config_path = os.path.join(REPO_ROOT, "agents", label, "agent-config.json")
    try:
        config = json.load(open(config_path, encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(config, dict):
        return None
    plan_id = config.get("claudePlan")
    if isinstance(plan_id, str) and plan_id:
        plans = _load_claude_plans()
        plan = plans.get(plan_id)
        if isinstance(plan, dict):
            plan_dir = plan.get("configDir")
            if isinstance(plan_dir, str) and plan_dir:
                return os.path.expanduser(plan_dir)
    claude_dir = config.get("claudeConfigDir")
    if isinstance(claude_dir, str) and claude_dir:
        return os.path.expanduser(claude_dir)
    return None


def session_files_for(label: str) -> list[str]:
    _validate_agent_name(label)
    bases: list[str] = []
    if label == MAIN_AGENT_ID:
        # The main agent runs on an isolated CLAUDE_CONFIG_DIR under the
        # install (<repo>/.channels-config), on an explicit MAIN_AGENT_CONFIG_DIR,
        # or on the shared ~/.claude -- check all three, same as
        # search-channel-history.py for the first and third. When this script
        # runs inside the main agent's OWN live session (its usual deployment,
        # as a scheduled task), the process already has CLAUDE_CONFIG_DIR set
        # to whichever of those the launcher picked, which is a stronger
        # signal than re-deriving the pick from settings this script has no
        # access to -- so prefer it when present.
        own_dir = os.environ.get("CLAUDE_CONFIG_DIR")
        if own_dir:
            bases.append(own_dir)
        bases.append(os.path.join(REPO_ROOT, ".channels-config"))
        bases.append(os.path.join(HOME, ".claude"))
        slug = _project_slug(REPO_ROOT)
    else:
        # An isolated per-agent config dir lives under agents/<label>/.claude-config
        # (see CLAUDE.md "Skill-utvonal csapda"); a shared install falls back to
        # ~/.claude/<label>. Either way the sub-agent's own cwd is agents/<label>,
        # not REPO_ROOT, so its project slug is keyed by that path, not the main
        # agent's.
        bases.append(os.path.join(REPO_ROOT, "agents", label, ".claude-config"))
        bases.append(os.path.join(HOME, ".claude", label))
        extra = _agent_config_extra_base(label)
        if extra:
            bases.append(extra)
        slug = _project_slug(os.path.join(REPO_ROOT, "agents", label))
    seen_real: set[str] = set()
    out: list[str] = []
    for base in bases:
        # Only this agent's own project, not every project this Claude Code
        # installation has ever touched (globbing projects/*/ pulled in
        # unrelated repos' conversations too).
        project_dir = os.path.join(base, "projects", slug)
        if not os.path.isdir(project_dir):
            continue
        for path in glob.glob(os.path.join(project_dir, "*.jsonl")):
            # Two of the bases above can be the same real directory (e.g. an
            # explicit claudeConfigDir pointed straight at the isolated
            # .claude-config dir, or CLAUDE_CONFIG_DIR happening to equal
            # .channels-config) -- read each real file once, or its lines get
            # appended to the log twice.
            try:
                real = os.path.realpath(path)
            except OSError:
                real = path
            if real in seen_real:
                continue
            seen_real.add(real)
            out.append(path)
    return out


def _validate_state_shape(data, path: str) -> dict:
    """Valid JSON that is the wrong shape (not an object mapping agent name to
    an object) must fail exactly as loudly as corrupted JSON, and BEFORE any
    caller takes a side effect from it. Checked here, inside load_state,
    rather than inside run_for_agent/forget_agent, is deliberate: forget_agent
    deletes the log file before it would otherwise discover the shape is
    wrong, which is the exact ordering the review flagged -- the check must
    happen before that call, not inside it."""
    if not isinstance(data, dict) or not all(isinstance(v, dict) for v in data.values()):
        raise SystemExit(
            f"channel-log-permanent: {path} is valid JSON but the wrong shape "
            "(expected an object mapping agent name to an object); refusing to "
            "run with it, for the same reason as corrupted JSON -- a side effect "
            "taken against malformed state (e.g. --forget deleting a log, or a "
            "normal run appending lines) could not be trusted afterwards."
        )
    return data


def load_state(path: str = STATE_PATH) -> dict:
    if not os.path.exists(path):
        return {}
    try:
        data = json.load(open(path, encoding="utf-8"))
    except Exception as exc:
        # A silent {} here would make run_for_agent treat every source file as
        # never-before-seen and re-copy the ENTIRE transcript history back into
        # the log, duplicating it. Fail loudly instead: the operator has to look
        # at it, not get a log that quietly doubled.
        raise SystemExit(
            f"channel-log-permanent: {path} is corrupted ({exc}); refusing to run "
            "with an empty state, which would re-copy and duplicate the whole "
            "history from the still-present transcripts. Restore the file from a "
            "backup, or delete it deliberately only if you accept that consequence."
        )
    return _validate_state_shape(data, path)


def save_state(state: dict, path: str = STATE_PATH) -> None:
    tmp = path + ".tmp"
    with _restrictive_umask():
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=0)
    os.chmod(tmp, 0o600)  # belt-and-braces: a loose process umask override cannot leave this readable
    os.replace(tmp, path)


def extract_entries(obj: dict) -> list[tuple]:
    """Return list of (timestamp, direction, text[, tool_use_id]) for one transcript line's message."""
    out: list[tuple] = []
    msg = obj.get("message")
    if not isinstance(msg, dict):
        return out
    ts = obj.get("timestamp", "?")
    role = msg.get("role")
    content = msg.get("content")

    if role == "user" and isinstance(content, str):
        for m in CHANNEL_RX.finditer(content):
            attrs = dict(ATTR_RX.findall(m.group(1)))
            inner = m.group(2).strip()
            who = attrs.get("user") or attrs.get("chat_id") or "?"
            out.append((ts, f"BE<-{who}", inner))
    elif role == "user" and isinstance(content, list):
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                for m in CHANNEL_RX.finditer(block.get("text", "")):
                    attrs = dict(ATTR_RX.findall(m.group(1)))
                    inner = m.group(2).strip()
                    who = attrs.get("user") or attrs.get("chat_id") or "?"
                    out.append((ts, f"BE<-{who}", inner))
    elif role == "assistant" and isinstance(content, list):
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_use":
                continue
            name = block.get("name", "")
            if not any(t in name for t in OUTBOUND_TOOLS):
                continue
            inp = block.get("input", {})
            text = inp.get("text") or inp.get("caption") or ""
            if not text:
                continue
            tool_use_id = block.get("id")
            out.append((ts, f"KI[{name.rsplit('__', 1)[-1]}]", text, tool_use_id))
    return out


def build_error_set(path: str) -> set:
    """tool_use_id values whose later tool_result was is_error:true (hook-rejected sends).

    Known gap, not fixed here: if a run already advanced the saved offset past
    an outbound tool_use line before its tool_result (success or error) was
    written -- e.g. the hook took a moment to reject the send -- that line is
    already in the log as a sent message by the time this function would have
    caught it on a later run. Re-scanning the whole file on every run (not just
    from the offset) catches an error that arrives before the offset passes it,
    which is the common case; it does not retroactively un-log one that arrives
    after."""
    errored: set = set()
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                if '"tool_result"' not in line and '"is_error"' not in line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                msg = obj.get("message")
                if not isinstance(msg, dict):
                    continue
                content = msg.get("content")
                if not isinstance(content, list):
                    continue
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "tool_result" and block.get("is_error"):
                        tid = block.get("tool_use_id")
                        if tid:
                            errored.add(tid)
    except OSError:
        pass
    return errored


def process_file(path: str, offset: int, errored: set) -> tuple[int, list[str]]:
    lines_out: list[str] = []
    try:
        size = os.path.getsize(path)
    except OSError:
        return offset, lines_out
    if size <= offset:
        return offset, lines_out
    with open(path, encoding="utf-8", errors="replace") as f:
        f.seek(offset)
        for raw in f:
            if not raw.endswith("\n"):
                # partial trailing line not yet flushed by the writer; stop here,
                # do not advance past it, re-read it next run
                break
            try:
                obj = json.loads(raw)
            except Exception:
                offset += len(raw.encode("utf-8", errors="replace"))
                continue
            for entry in extract_entries(obj):
                if len(entry) == 4:
                    ts, direction, text, tool_use_id = entry
                    if tool_use_id in errored:
                        continue
                else:
                    ts, direction, text = entry
                clean = text.replace("\r", " ").strip()
                if clean:
                    lines_out.append(f"[{ts}] {direction}: {clean}")
            offset += len(raw.encode("utf-8", errors="replace"))
    return offset, lines_out


def run_for_agent(agent: str, state: dict, paths: list[str] | None = None, log_dir: str = LOG_DIR) -> int:
    """paths overrides session_files_for(agent), for tests."""
    _validate_agent_name(agent)
    agent_state = state.setdefault(agent, {})
    all_new = []
    for path in (paths if paths is not None else session_files_for(agent)):
        offset = agent_state.get(path, 0)
        errored = build_error_set(path)
        new_offset, lines = process_file(path, offset, errored)
        if lines:
            all_new.append((path, lines))
        agent_state[path] = new_offset
    log_path = os.path.join(log_dir, f"{agent}.log")
    if os.path.isdir(log_dir):
        _reject_symlink(log_dir, "the log directory")
        os.chmod(log_dir, 0o700)
    if os.path.exists(log_path):
        _reject_symlink(log_path, "the log file")
        os.chmod(log_path, 0o600)
    if not all_new:
        return 0
    with _restrictive_umask():
        os.makedirs(log_dir, exist_ok=True)
    _reject_symlink(log_dir, "the log directory")
    os.chmod(log_dir, 0o700)
    total = 0
    # merge by file but sort by timestamp across files for readability
    merged = []
    for _, lines in all_new:
        merged.extend(lines)
    merged.sort()
    with _restrictive_umask():
        with open(log_path, "a", encoding="utf-8") as out:
            for line in merged:
                out.write(line + "\n")
                total += 1
    _reject_symlink(log_path, "the log file")
    os.chmod(log_path, 0o600)
    return total


def forget_agent(agent: str, state: dict, log_dir: str = LOG_DIR, paths: list[str] | None = None) -> str:
    """Delete an agent's permanent log AND fast-forward every known source
    file's recorded offset to that file's current size (see module docstring
    for why: leaving the offsets untouched, as an earlier version of this
    function did, is only half of "forget" -- it stops already-copied lines
    from coming back, but not a message that arrived between the last real
    run and this call, or a session file this agent never ran against yet,
    both of which would otherwise be copied straight into the log on the next
    run). paths overrides session_files_for(agent), for tests (mirrors
    run_for_agent's own paths override)."""
    _validate_agent_name(agent)
    log_path = os.path.join(log_dir, f"{agent}.log")
    _reject_symlink(log_path, "the log file")
    existed = os.path.exists(log_path)
    if existed:
        os.remove(log_path)
    agent_state = state.setdefault(agent, {})
    for path in (paths if paths is not None else session_files_for(agent)):
        try:
            agent_state[path] = os.path.getsize(path)
        except OSError:
            continue
    agent_state["_forgotten_at"] = time.time()
    return log_path if existed else ""


def self_test() -> None:
    import tempfile

    # extract_entries: inbound <channel> tag, outbound reply, and an outbound
    # tool_use that a later is_error tool_result should suppress.
    inbound = {
        "timestamp": "2026-01-01T00:00:00Z",
        "message": {"role": "user", "content": '<channel source="telegram" user="teszt_felhasznalo">Szia</channel>'},
    }
    outbound = {
        "timestamp": "2026-01-01T00:00:01Z",
        "message": {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": "tu1", "name": "mcp__telegram__reply", "input": {"text": "Szia vissza"}}],
        },
    }
    outbound_errored = {
        "timestamp": "2026-01-01T00:00:02Z",
        "message": {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": "tu2", "name": "mcp__telegram__reply", "input": {"text": "nem ment ki"}}],
        },
    }

    entries = extract_entries(inbound)
    assert entries == [("2026-01-01T00:00:00Z", "BE<-teszt_felhasznalo", "Szia")], entries

    entries = extract_entries(outbound)
    assert entries == [("2026-01-01T00:00:01Z", "KI[reply]", "Szia vissza", "tu1")], entries

    with tempfile.TemporaryDirectory() as td:
        session_path = os.path.join(td, "session.jsonl")
        error_result = {
            "message": {
                "role": "user",
                "content": [{"type": "tool_result", "tool_use_id": "tu2", "is_error": True, "content": "blocked"}],
            }
        }
        with open(session_path, "w", encoding="utf-8") as f:
            f.write(json.dumps(inbound) + "\n")
            f.write(json.dumps(outbound) + "\n")
            f.write(json.dumps(outbound_errored) + "\n")
            f.write(json.dumps(error_result) + "\n")

        errored = build_error_set(session_path)
        assert errored == {"tu2"}, errored

        offset, lines = process_file(session_path, 0, errored)
        assert lines == [
            "[2026-01-01T00:00:00Z] BE<-teszt_felhasznalo: Szia",
            "[2026-01-01T00:00:01Z] KI[reply]: Szia vissza",
        ], lines
        assert offset == os.path.getsize(session_path)

        # incremental: re-running from the returned offset appends nothing new.
        offset2, lines2 = process_file(session_path, offset, errored)
        assert lines2 == []
        assert offset2 == offset

        # a second run after new lines were appended only picks up the new ones.
        more = {
            "timestamp": "2026-01-01T00:00:03Z",
            "message": {"role": "user", "content": '<channel source="telegram" user="teszt_felhasznalo">Mégegy</channel>'},
        }
        with open(session_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(more) + "\n")
        offset3, lines3 = process_file(session_path, offset2, set())
        assert lines3 == ["[2026-01-01T00:00:03Z] BE<-teszt_felhasznalo: Mégegy"], lines3

        # run_for_agent: writes the merged, sorted log and tracks state per path.
        state: dict = {}
        log_dir = os.path.join(td, "channel-logs")
        n = run_for_agent("test-agent", state, paths=[session_path], log_dir=log_dir)
        assert n == 3, n
        log_path = os.path.join(log_dir, "test-agent.log")
        with open(log_path, encoding="utf-8") as f:
            written = f.read().splitlines()
        assert written == [
            "[2026-01-01T00:00:00Z] BE<-teszt_felhasznalo: Szia",
            "[2026-01-01T00:00:01Z] KI[reply]: Szia vissza",
            "[2026-01-01T00:00:03Z] BE<-teszt_felhasznalo: Mégegy",
        ], written
        assert state["test-agent"][session_path] == offset3

        # a second run_for_agent call with no new bytes appends nothing more.
        n2 = run_for_agent("test-agent", state, paths=[session_path], log_dir=log_dir)
        assert n2 == 0, n2
        with open(log_path, encoding="utf-8") as f:
            assert len(f.read().splitlines()) == 3

        # permissions: tightened even though log_dir/log_path already existed
        # from the calls above (not only right after a fresh create).
        assert stat.S_IMODE(os.stat(log_dir).st_mode) == 0o700
        assert stat.S_IMODE(os.stat(log_path).st_mode) == 0o600

        # permissions are tightened even on a NO-OP run (0 new lines) against a
        # dir/file left loose from before this check existed.
        os.chmod(log_dir, 0o755)
        os.chmod(log_path, 0o644)
        n2b = run_for_agent("test-agent", state, paths=[session_path], log_dir=log_dir)
        assert n2b == 0, n2b
        assert stat.S_IMODE(os.stat(log_dir).st_mode) == 0o700
        assert stat.S_IMODE(os.stat(log_path).st_mode) == 0o600

        # mode AT CREATION, not just tightened afterwards: a freshly created
        # dir/log, under a loose process umask, must still come out 0700/0600.
        with tempfile.TemporaryDirectory() as td2:
            loose_log_dir = os.path.join(td2, "fresh-channel-logs")
            old_umask = os.umask(0o022)
            try:
                n_fresh = run_for_agent("fresh-agent", {}, paths=[session_path], log_dir=loose_log_dir)
            finally:
                os.umask(old_umask)
            assert n_fresh == 3, n_fresh
            assert stat.S_IMODE(os.stat(loose_log_dir).st_mode) == 0o700
            assert stat.S_IMODE(os.stat(os.path.join(loose_log_dir, "fresh-agent.log")).st_mode) == 0o600

        # --forget durability, part 1 (pre-existing behaviour): deleting the
        # log must not simply reset the offset to 0, or the still-present
        # source file would be re-copied whole on the next run.
        removed = forget_agent("test-agent", state, log_dir=log_dir, paths=[session_path])
        assert removed == log_path, removed
        assert not os.path.exists(log_path)
        assert "_forgotten_at" in state["test-agent"]
        assert state["test-agent"][session_path] == os.path.getsize(session_path), \
            "forget must fast-forward the recorded offset to the file's current size"

        n3 = run_for_agent("test-agent", state, paths=[session_path], log_dir=log_dir)
        assert n3 == 0, n3
        assert not os.path.exists(log_path), "a run with no new bytes must not recreate the deleted log"

        # --forget durability, part 2 (the actual gap this round fixes): a
        # message that was ALREADY in the file but never yet run (offset
        # stale, well behind the current size) must NOT come back after
        # forget -- forget's fast-forward to "now" must cover it, not just
        # content a previous run_for_agent call had already advanced past.
        stale_state: dict = {"test-agent": {session_path: 0}}  # offset never advanced past "Szia"/"Szia vissza"/"Mégegy"
        removed_stale = forget_agent("test-agent", stale_state, log_dir=log_dir, paths=[session_path])
        assert removed_stale == "", "no log existed yet for this fresh state, so nothing to remove"
        assert stale_state["test-agent"][session_path] == os.path.getsize(session_path), \
            "forget must fast-forward even an offset that was stale (0), not only one already at EOF"
        n_stale = run_for_agent("test-agent", stale_state, paths=[session_path], log_dir=log_dir)
        assert n_stale == 0, "content that pre-dated forget, but was never read, must not be copied in afterwards"
        assert not os.path.exists(log_path)

        # a message that arrives STRICTLY AFTER forget must still show up on
        # the next run (forget is a completeness fast-forward to "now", not a
        # permanent block on this source file).
        with open(session_path, "a", encoding="utf-8") as f:
            f.write(json.dumps({
                "timestamp": "2026-01-01T00:00:04Z",
                "message": {"role": "user", "content": '<channel source="telegram" user="teszt_felhasznalo">Utana</channel>'},
            }) + "\n")
        n4 = run_for_agent("test-agent", stale_state, paths=[session_path], log_dir=log_dir)
        assert n4 == 1, n4
        with open(log_path, encoding="utf-8") as f:
            assert f.read().splitlines() == ["[2026-01-01T00:00:04Z] BE<-teszt_felhasznalo: Utana"]

        # a session file this agent's state never had ANY entry for (as
        # opposed to a stale-but-present offset) must also be fast-forwarded,
        # not started at 0 on the next run: the gap is the same whether the
        # offset is stale or simply missing.
        never_seen_path = os.path.join(td, "never-seen.jsonl")
        with open(never_seen_path, "w", encoding="utf-8") as f:
            f.write(json.dumps(inbound) + "\n")  # content that pre-dates the forget call below
        fresh_state: dict = {}
        removed2 = forget_agent("another-agent", fresh_state, log_dir=log_dir, paths=[never_seen_path])
        assert removed2 == "", "forgetting an agent with no log yet reports nothing removed"
        assert fresh_state["another-agent"][never_seen_path] == os.path.getsize(never_seen_path)
        n5 = run_for_agent("another-agent", fresh_state, paths=[never_seen_path], log_dir=log_dir)
        assert n5 == 0, "a file never seen before forget must not be copied in after it"

        # forgetting an agent with no log yet is a no-op, not an error.
        assert forget_agent("never-ran", state, log_dir=log_dir, paths=[]) == ""

    # corrupted state file: must fail loudly, never fall back to {} (which
    # would make every source file look unprocessed and duplicate the whole
    # history back into the log on the next run).
    with tempfile.TemporaryDirectory() as td:
        bad_state = os.path.join(td, "state.json")
        with open(bad_state, "w", encoding="utf-8") as f:
            f.write("{not valid json")
        try:
            load_state(bad_state)
            raise AssertionError("load_state did not raise on a corrupted file")
        except SystemExit:
            pass

    # valid JSON, wrong shape (not an object of objects): must also fail
    # loudly, and BEFORE any caller gets a chance to act on it (that is why
    # the check lives in load_state, not in run_for_agent/forget_agent).
    with tempfile.TemporaryDirectory() as td:
        for bad_shape in ([1, 2, 3], {"agent": "not-an-object"}, {"agent": [1, 2]}):
            wrong_shape = os.path.join(td, "state.json")
            with open(wrong_shape, "w", encoding="utf-8") as f:
                json.dump(bad_shape, f)
            try:
                load_state(wrong_shape)
                raise AssertionError(f"load_state did not raise on wrong-shaped state {bad_shape!r}")
            except SystemExit:
                pass

    # save_state: the written file is 0600, even though os.open's default
    # would leave it readable by the file's group/others under a loose umask.
    with tempfile.TemporaryDirectory() as td:
        state_path = os.path.join(td, "state.json")
        old_umask = os.umask(0o022)
        try:
            save_state({"a": {}}, state_path)
        finally:
            os.umask(old_umask)
        assert stat.S_IMODE(os.stat(state_path).st_mode) == 0o600

    # agent/path-name safety: a name outside [A-Za-z0-9_-] must be rejected
    # before it ever reaches a path join, for both the normal-run and the
    # forget path.
    for bad_name in ("../escape", "a/b", "", "name with space"):
        try:
            run_for_agent(bad_name, {}, paths=[])
            raise AssertionError(f"run_for_agent accepted invalid agent name {bad_name!r}")
        except SystemExit:
            pass
        try:
            forget_agent(bad_name, {})
            raise AssertionError(f"forget_agent accepted invalid agent name {bad_name!r}")
        except SystemExit:
            pass

    # symlink refusal: run_for_agent/forget_agent must not follow a symlinked
    # log file or log directory into deleting/chmod'ing whatever it points to.
    with tempfile.TemporaryDirectory() as td:
        real_log_dir = os.path.join(td, "real-channel-logs")
        os.makedirs(real_log_dir)
        linked_log_dir = os.path.join(td, "channel-logs")
        os.symlink(real_log_dir, linked_log_dir)
        try:
            run_for_agent("test-agent", {}, paths=[session_path], log_dir=linked_log_dir)
            raise AssertionError("run_for_agent followed a symlinked log directory")
        except SystemExit:
            pass

        outside_file = os.path.join(td, "outside.log")
        with open(outside_file, "w", encoding="utf-8") as f:
            f.write("do not touch me\n")
        os.makedirs(os.path.join(td, "linked-target-dir"))
        linked_log_path = os.path.join(td, "linked-target-dir", "symlinked-agent.log")
        os.symlink(outside_file, linked_log_path)
        try:
            forget_agent("symlinked-agent", {}, log_dir=os.path.join(td, "linked-target-dir"))
            raise AssertionError("forget_agent followed a symlinked log file")
        except SystemExit:
            pass
        assert os.path.exists(outside_file), "the file the symlink pointed at must survive untouched"

    # custom config root: an explicit per-agent claudeConfigDir in
    # agents/<label>/agent-config.json must be searched too, and a session
    # file reachable both there and via the default ~/.claude/<label> guess
    # (same real file through two different bases) must be read only once.
    with tempfile.TemporaryDirectory() as td:
        fake_repo = os.path.join(td, "repo")
        fake_home = os.path.join(td, "home")
        os.makedirs(fake_repo)
        os.makedirs(fake_home)
        agent_dir = os.path.join(fake_repo, "agents", "custom-agent")
        os.makedirs(agent_dir)
        custom_root = os.path.join(td, "custom-claude-root")
        with open(os.path.join(agent_dir, "agent-config.json"), "w", encoding="utf-8") as f:
            json.dump({"claudeConfigDir": custom_root}, f)
        slug = _project_slug(os.path.join(fake_repo, "agents", "custom-agent"))
        project_dir = os.path.join(custom_root, "projects", slug)
        os.makedirs(project_dir)
        with open(os.path.join(project_dir, "session.jsonl"), "w", encoding="utf-8") as f:
            f.write(json.dumps(inbound) + "\n")
        # also make the SAME default per-agent dir exist, with no transcript
        # of its own, to confirm the two bases do not double a shared file:
        default_dir = os.path.join(fake_home, ".claude", "custom-agent", "projects", slug)
        os.makedirs(default_dir)
        real_repo_root, real_home = REPO_ROOT, HOME
        globals()["REPO_ROOT"], globals()["HOME"] = fake_repo, fake_home
        try:
            found = session_files_for("custom-agent")
        finally:
            globals()["REPO_ROOT"], globals()["HOME"] = real_repo_root, real_home
        assert len(found) == 1 and os.path.realpath(found[0]) == os.path.realpath(
            os.path.join(project_dir, "session.jsonl")
        ), found

    print("channel-log-permanent self-test passed")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--agent", action="append", default=[])
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--forget", action="append", default=[], metavar="NAME",
                     help="delete this agent's permanent log and fast-forward its recorded "
                          "offsets to each source file's current size (see the module "
                          "docstring); repeatable")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()

    if args.self_test:
        self_test()
        return 0

    for name in args.agent + args.forget:
        _validate_agent_name(name)

    if args.forget:
        state = load_state()
        for agent in args.forget:
            removed = forget_agent(agent, state)
            print(f"{agent}: removed {removed}" if removed else f"{agent}: no log to remove")
        save_state(state)
        return 0

    targets = args.agent if args.agent else ([MAIN_AGENT_ID] + agent_names() if args.all else [])
    if not targets:
        print("Give --agent NAME, --all, or --forget NAME.", file=sys.stderr)
        return 2

    state = load_state()
    total_appended = 0
    for agent in targets:
        n = run_for_agent(agent, state)
        if n:
            print(f"{agent}: +{n} line(s)")
        total_appended += n
    save_state(state)
    print(f"Total: {total_appended} new line(s) appended.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
