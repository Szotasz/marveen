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

Retention and deletion: this script never deletes or rotates its own
output. store/channel-logs/<agent>.log grows forever by design -- that is
the whole point relative to the 30-day transcript sweep it works around.
To remove a given agent's permanent history, delete
store/channel-logs/<agent>.log and its entries in
store/channel-log-state.json (the per-source-file byte offsets for that
agent). Offsets already consumed from a source session file that no longer
exists are not recoverable afterwards: only the log you deleted is gone,
nothing is re-copied from a transcript Claude Code itself already swept.

Usage:
  channel-log-permanent.py --agent NAME [--agent NAME ...]
  channel-log-permanent.py --all
  channel-log-permanent.py --self-test
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys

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


def session_files_for(label: str) -> list[str]:
    out = []
    if label == MAIN_AGENT_ID:
        # The main agent runs either on an isolated CLAUDE_CONFIG_DIR under the
        # install (<repo>/.channels-config) or on the shared ~/.claude -- check
        # both, same as search-channel-history.py.
        bases = [os.path.join(REPO_ROOT, ".channels-config"), os.path.join(HOME, ".claude")]
    else:
        bases = [os.path.join(HOME, ".claude", label)]
    for base in bases:
        projects = os.path.join(base, "projects")
        if not os.path.isdir(projects):
            continue
        out.extend(glob.glob(os.path.join(projects, "*", "*.jsonl")))
    return out


def load_state(path: str = STATE_PATH) -> dict:
    if os.path.exists(path):
        try:
            return json.load(open(path, encoding="utf-8"))
        except Exception:
            return {}
    return {}


def save_state(state: dict, path: str = STATE_PATH) -> None:
    tmp = path + ".tmp"
    json.dump(state, open(tmp, "w", encoding="utf-8"), ensure_ascii=False, indent=0)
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
    """tool_use_id values whose later tool_result was is_error:true (hook-rejected sends)."""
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
    if not all_new:
        return 0
    os.makedirs(log_dir, exist_ok=True)
    log_path = os.path.join(log_dir, f"{agent}.log")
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
    return total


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

    print("channel-log-permanent self-test passed")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--agent", action="append", default=[])
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()

    if args.self_test:
        self_test()
        return 0

    targets = args.agent if args.agent else ([MAIN_AGENT_ID] + agent_names() if args.all else [])
    if not targets:
        print("Give --agent NAME or --all.", file=sys.stderr)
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
