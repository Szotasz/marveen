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
the log file but leaves the recorded per-source-file byte offsets alone, so a
later run does not see the still-present source transcripts as unprocessed
and copy the whole history straight back in. Resetting the offsets by hand
(e.g. by also deleting the agent's state entries) undoes the deletion the
next time this script runs, for exactly that reason.

Permissions: store/channel-logs/ is created/kept at 0700 and each
<agent>.log and store/channel-log-state.json at 0600, since the log holds
full conversation text. Re-running on a pre-existing install tightens
permissions that predate this check, not just freshly created files.

Usage:
  channel-log-permanent.py --agent NAME [--agent NAME ...]
  channel-log-permanent.py --all
  channel-log-permanent.py --forget NAME [--forget NAME ...]
  channel-log-permanent.py --self-test
"""
from __future__ import annotations

import argparse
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

CHANNEL_RX = re.compile(r'<channel\b([^>]*)>(.*?)</channel>', re.S)
ATTR_RX = re.compile(r'(\w+)="([^"]*)"')
OUTBOUND_TOOLS = ("reply", "edit_message", "react")


def agent_names() -> list[str]:
    agents_dir = os.path.join(REPO_ROOT, "agents")
    if not os.path.isdir(agents_dir):
        return []
    return sorted(
        name for name in os.listdir(agents_dir)
        if os.path.isdir(os.path.join(agents_dir, name))
    )


def _project_slug(root: str) -> str:
    """Claude Code's own project-directory naming: the absolute cwd with '/' and
    '.' replaced by '-' (same derivation as scripts/memory-link-audit.py's _SLUG,
    there for the main agent's own cwd only)."""
    return root.replace("/", "-").replace(".", "-")


def session_files_for(label: str) -> list[str]:
    out = []
    if label == MAIN_AGENT_ID:
        # The main agent runs either on an isolated CLAUDE_CONFIG_DIR under the
        # install (<repo>/.channels-config) or on the shared ~/.claude -- check
        # both, same as search-channel-history.py. Its own cwd is REPO_ROOT.
        slug = _project_slug(REPO_ROOT)
        bases = [os.path.join(REPO_ROOT, ".channels-config"), os.path.join(HOME, ".claude")]
    else:
        # An isolated per-agent config dir lives under agents/<label>/.claude-config
        # (see CLAUDE.md "Skill-utvonal csapda"); a shared install falls back to
        # ~/.claude/<label>. Either way the sub-agent's own cwd is agents/<label>,
        # not REPO_ROOT, so its project slug is keyed by that path, not the main
        # agent's.
        slug = _project_slug(os.path.join(REPO_ROOT, "agents", label))
        bases = [os.path.join(REPO_ROOT, "agents", label, ".claude-config"), os.path.join(HOME, ".claude", label)]
    for base in bases:
        # Only this agent's own project, not every project this Claude Code
        # installation has ever touched (globbing projects/*/ pulled in
        # unrelated repos' conversations too).
        project_dir = os.path.join(base, "projects", slug)
        if not os.path.isdir(project_dir):
            continue
        out.extend(glob.glob(os.path.join(project_dir, "*.jsonl")))
    return out


def load_state(path: str = STATE_PATH) -> dict:
    if not os.path.exists(path):
        return {}
    try:
        return json.load(open(path, encoding="utf-8"))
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


def save_state(state: dict, path: str = STATE_PATH) -> None:
    tmp = path + ".tmp"
    json.dump(state, open(tmp, "w", encoding="utf-8"), ensure_ascii=False, indent=0)
    os.chmod(tmp, 0o600)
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
    # The log holds full conversation text, so tighten permissions on a
    # pre-existing dir/file from before this check was added too, not only
    # right after a fresh os.makedirs/open below -- even on a run that finds
    # nothing new to append.
    if os.path.isdir(log_dir):
        os.chmod(log_dir, 0o700)
    if os.path.exists(log_path):
        os.chmod(log_path, 0o600)
    if not all_new:
        return 0
    os.makedirs(log_dir, exist_ok=True)
    os.chmod(log_dir, 0o700)
    total = 0
    with open(log_path, "a", encoding="utf-8") as out:
        # merge by file but sort by timestamp across files for readability
        merged = []
        for _, lines in all_new:
            merged.extend(lines)
        merged.sort()
        for line in merged:
            out.write(line + "\n")
            total += 1
    os.chmod(log_path, 0o600)
    return total


def forget_agent(agent: str, state: dict, log_dir: str = LOG_DIR) -> str:
    """Delete an agent's permanent log WITHOUT resetting its recorded
    per-source-file byte offsets in state. That is the point: if the offsets
    were reset too (as an earlier version of this docstring told operators to
    do by hand), the next run would see every still-present source transcript
    as never-before-processed and copy the whole history straight back in,
    undoing the deletion. Leaving the offsets alone means a future run only
    ever appends what came in after this call."""
    log_path = os.path.join(log_dir, f"{agent}.log")
    existed = os.path.exists(log_path)
    if existed:
        os.remove(log_path)
    agent_state = state.setdefault(agent, {})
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

        # --forget durability: deleting the log must NOT reset the offset, or
        # the still-present source file would be re-copied whole on the next
        # run, undoing the deletion.
        removed = forget_agent("test-agent", state, log_dir=log_dir)
        assert removed == log_path, removed
        assert not os.path.exists(log_path)
        assert "_forgotten_at" in state["test-agent"]
        assert state["test-agent"][session_path] == offset3, "forget must not touch the recorded offset"

        n3 = run_for_agent("test-agent", state, paths=[session_path], log_dir=log_dir)
        assert n3 == 0, n3
        assert not os.path.exists(log_path), "a run with no new bytes must not recreate the deleted log"

        # forgetting an agent with no log yet is a no-op, not an error.
        assert forget_agent("never-ran", state, log_dir=log_dir) == ""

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

    # save_state: the written file is 0600, even though os.open's default
    # would leave it readable by the file's group/others under a loose umask.
    with tempfile.TemporaryDirectory() as td:
        state_path = os.path.join(td, "state.json")
        save_state({"a": {}}, state_path)
        assert stat.S_IMODE(os.stat(state_path).st_mode) == 0o600

    print("channel-log-permanent self-test passed")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--agent", action="append", default=[])
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--forget", action="append", default=[], metavar="NAME",
                     help="delete this agent's permanent log without resetting its recorded "
                          "offsets (see the module docstring); repeatable")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()

    if args.self_test:
        self_test()
        return 0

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
