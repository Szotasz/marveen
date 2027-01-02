#!/usr/bin/env python3
"""#2834 -- preCheck for the idle-agent-round scheduled task.

The round asks the main agent to give the next piece of work to a sub-agent
that has run out of it. It fires every 5 minutes, so it must cost a model turn
only when there is something new to decide; this script decides that at no
model cost.

Contract (schedule-runner.ts runPreCheck): stdout "SKIP" skips the model turn;
anything else runs it, and the stdout becomes the round's [Pre-check] block.

Decision, in this order:
  1. The agents come from GET /api/agents (the main agent is not listed there).
     A stopped agent is off, not idle; a remote one keeps its transcripts on
     another machine: both are left out.
  2. Idle time per agent = time since the last `assistant` entry of its newest
     transcript, NOT the file mtime: queued-message bookkeeping lines keep the
     mtime fresh while an agent sits on a permission prompt. An agent whose
     transcript cannot be found, or holds no assistant entry, is "not
     measurable" and counts like an idle one (fail open).
  3. Agents in PARKED_PATH ({"<agent>": <until epoch seconds>}, until still in
     the future) are left out: the lead parks an agent that waits on outside
     input, with `--park <agent> --minutes N` (written atomically). A parked
     list that is there but does not parse is said in the output, not ignored.
  4. Agents whose pane shows a turn at work, or a background sub-agent with a
     live clock (GET /api/agents/activity: state, bgAgents.running), are left
     out: they are waiting on their own work. Background shells and Monitors are
     not in that answer, so such an agent still counts as idle.
  5. Nobody idle and nobody unmeasurable -> SKIP.
  6. Cooldown: the last forwarded round is younger than cooldownMinutes -> SKIP.
  7. Fingerprint: sha256 over the idle set, the unmeasurable set and the open
     (not done) cards of the idle agents with their status and updated_at. The
     same fingerprint as the last forwarded round, younger than
     fingerprintWindowMinutes -> SKIP.
  8. Otherwise the state (last_run, fingerprint) is written and the agents are
     printed with their idle minutes.

FAILS OPEN, ONCE: when the agent list cannot be read, or anything raises, the
script prints a "not measurable" line and exits 0, so the model runs and is told
the measurement failed, never "nobody is idle". The failure is kept in the state
(its error class and time): the same class again within fingerprintWindowMinutes
is SKIP, so a cause that does not go away by itself (a bad token, a dashboard
answering 500) wakes the model once, not every tick. A different class runs at
once. The wrapper keeps its own "python could not start" line the same way in
WRAPPER_FAILURE_PATH. The first good measurement after either failure (the
recovery) runs at once, past cooldown and fingerprint, and clears both.
A card list that cannot be read gives no fingerprint, and no fingerprint never
matches: the round runs.

Config (CONFIG_PATH, JSON, every key optional, a missing or invalid value takes
the default): idleMinutes (25), cooldownMinutes (10), fingerprintWindowMinutes (120).

No quota band in the fingerprint: the dashboard exposes the quota only inside
/api/overview, which assembles the whole overview page per call, and its
freshness rules live in src/web/quota.ts. Copying them here is not cheap.

IAP_ROOT and IAP_NOW are for the tests only.
"""
import argparse
import hashlib
import json
import os
import re
import sys
import time
import urllib.request
from datetime import datetime, timezone

ROOT = os.environ.get('IAP_ROOT') or os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CONFIG_PATH = f'{ROOT}/store/precheck/idle-agent-round.config.json'
PARKED_PATH = f'{ROOT}/store/precheck/idle-agent-round.parked.json'
STATE_PATH = f'{ROOT}/store/precheck/idle-agent-round.state.json'
# Written by idle-agent-precheck.sh when python cannot start: the epoch of its last forwarded line.
WRAPPER_FAILURE_PATH = f'{ROOT}/store/precheck/idle-agent-round.wrapper-failure'
DEFAULTS = {'idleMinutes': 25, 'cooldownMinutes': 10, 'fingerprintWindowMinutes': 120}
HTTP_TIMEOUT_S = 3
CHUNK = 1 << 20
# Transcripts read per agent at most, newest first, while looking for an assistant entry.
MAX_FILES = 5
NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]*$')


def env_file_value(key):
    try:
        with open(os.path.join(ROOT, '.env'), encoding='utf-8') as fh:
            for line in fh:
                if line.startswith(f'{key}='):
                    return line.split('=', 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return ''


def api_get(path):
    port = os.environ.get('WEB_PORT') or env_file_value('WEB_PORT') or '3420'
    host = '[::1]' if env_file_value('WEB_HOST') == '::1' else '127.0.0.1'
    with open(os.path.join(ROOT, 'store', '.dashboard-token'), encoding='utf-8') as fh:
        token = fh.read().strip()
    req = urllib.request.Request(f'http://{host}:{port}{path}', headers={'Authorization': f'Bearer {token}'})
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_S) as resp:
        return json.loads(resp.read().decode('utf-8'))


def read_json(path, default):
    try:
        with open(path, encoding='utf-8') as fh:
            value = json.load(fh)
    except (OSError, ValueError):
        return default
    return value if isinstance(value, dict) else default


def is_num(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def write_json(path, value):
    """temp + os.replace: a reader never sees a half-written file."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f'{path}.{os.getpid()}.tmp'
    with open(tmp, 'w', encoding='utf-8') as fh:
        json.dump(value, fh)
    os.replace(tmp, path)


def save_state(value):
    try:
        write_json(STATE_PATH, value)
        if os.path.exists(WRAPPER_FAILURE_PATH):
            os.remove(WRAPPER_FAILURE_PATH)
    except OSError as err:
        # The round runs anyway; without the state the next tick runs again too.
        print(f'idle-agent precheck: state not written: {err}', file=sys.stderr)


def read_parked():
    """(parked map, note). A file that is there but does not parse is named in the output, not silently ignored."""
    try:
        with open(PARKED_PATH, encoding='utf-8') as fh:
            value = json.load(fh)
    except FileNotFoundError:
        return {}, None
    except (OSError, ValueError) as err:
        value = err
    if isinstance(value, dict):
        return value, None
    why = type(value).__name__ if isinstance(value, Exception) else 'not a JSON object'
    return {}, f'The parked list could not be read ({why}): parked agents are counted too.'


def read_config():
    raw = read_json(CONFIG_PATH, {})
    cfg = {}
    for key, default in DEFAULTS.items():
        value = raw.get(key)
        ok = isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0
        cfg[key] = value if ok else default
    return cfg


def project_dir_name(path):
    """Claude Code's projects-folder name for a cwd (src/claude-project-dir.ts)."""
    return re.sub(r'[^A-Za-z0-9-]', '-', path)


def transcript_dirs(name):
    """The folders that may hold the agent's transcripts, as src/web/claude-plans.ts reads them."""
    roots = []
    cfg = read_json(os.path.join(ROOT, 'agents', name, 'agent-config.json'), {})
    if isinstance(cfg.get('claudeConfigDir'), str) and cfg['claudeConfigDir']:
        roots.append(os.path.expanduser(cfg['claudeConfigDir']))
    roots += [os.path.join(ROOT, 'agents', name, '.claude-config'), os.path.expanduser('~/.claude')]
    encoded = project_dir_name(os.path.join(ROOT, 'agents', name))
    dirs, seen = [], set()
    for r in roots:
        d = os.path.join(r, 'projects', encoded)
        real = os.path.realpath(d)
        if os.path.isdir(d) and real not in seen:
            seen.add(real)
            dirs.append(d)
    return dirs


def parse_ts(value):
    return datetime.strptime(value[:19], '%Y-%m-%dT%H:%M:%S').replace(tzinfo=timezone.utc).timestamp()


def assistant_ts(line):
    if b'"assistant"' not in line:
        return None
    try:
        row = json.loads(line)
    except ValueError:
        return None
    if isinstance(row, dict) and row.get('type') == 'assistant' and isinstance(row.get('timestamp'), str):
        return parse_ts(row['timestamp'])
    return None


def last_assistant_ts(path):
    """The last assistant entry's time, read backwards from the end of the file."""
    with open(path, 'rb') as fh:
        pos = fh.seek(0, os.SEEK_END)
        carry = b''
        while pos > 0:
            step = min(CHUNK, pos)
            pos -= step
            fh.seek(pos)
            lines = (fh.read(step) + carry).split(b'\n')
            carry = lines.pop(0) if pos > 0 else b''
            for line in reversed(lines):
                ts = assistant_ts(line)
                if ts is not None:
                    return ts
    return None


def last_action(name):
    """(epoch of the agent's last assistant entry, None) or (None, why not measurable)."""
    if not NAME_RE.match(name):
        return None, 'unexpected agent name'
    files = [os.path.join(d, f) for d in transcript_dirs(name) for f in os.listdir(d) if f.endswith('.jsonl')]
    if not files:
        return None, 'no transcript found'
    files.sort(key=os.path.getmtime, reverse=True)
    best = None
    for path in files[:MAX_FILES]:
        # A file last written before the best entry found so far cannot hold a later one.
        if best is not None and os.path.getmtime(path) <= best:
            break
        ts = last_assistant_ts(path)
        if ts is not None and (best is None or ts > best):
            best = ts
    return (best, None) if best is not None else (None, 'no assistant entry in the newest transcripts')


def fingerprint(idle, unmeasurable, cards):
    wanted = {a.lower() for a in idle}
    open_cards = sorted(
        [str(c.get('id')), str(c.get('status')), str(c.get('updated_at'))]
        for c in cards
        if isinstance(c, dict) and str(c.get('assignee') or '').lower() in wanted and c.get('status') != 'done')
    blob = json.dumps({'idle': sorted(idle), 'unmeasurable': sorted(unmeasurable), 'cards': open_cards}, sort_keys=True)
    return hashlib.sha256(blob.encode('utf-8')).hexdigest()


def decide(now):
    """Returns the stdout: 'SKIP', or the [Pre-check] block of a round that runs."""
    cfg = read_config()
    agents = api_get('/api/agents')
    if not isinstance(agents, list):
        raise ValueError('the agents API did not answer a list')
    parked, parked_note = read_parked()
    notes = [parked_note] if parked_note else []
    idle, unmeasurable = {}, {}
    for agent in agents:
        if not isinstance(agent, dict) or not isinstance(agent.get('name'), str):
            continue
        name = agent['name']
        if agent.get('running') is False or agent.get('remoteHost'):
            continue
        until = parked.get(name)
        if is_num(until) and until > now:
            continue
        try:
            ts, why = last_action(name)
        except OSError as err:
            ts, why = None, f'transcript unreadable ({type(err).__name__})'
        if ts is None:
            unmeasurable[name] = why
        elif now - ts >= cfg['idleMinutes'] * 60:
            idle[name] = int((now - ts) // 60)
    if idle or unmeasurable:
        try:
            for row in api_get('/api/agents/activity'):
                bg = row.get('bgAgents') if isinstance(row, dict) else None
                if isinstance(row, dict) and (row.get('state') == 'working'
                                              or (isinstance(bg, dict) and is_num(bg.get('running')) and bg['running'] > 0)):
                    idle.pop(row.get('name'), None)
                    unmeasurable.pop(row.get('name'), None)
        except Exception as err:
            notes.append(f'The pane activity could not be read ({type(err).__name__}): agents waiting on their own work are listed too.')

    state = read_json(STATE_PATH, {})
    # The lead was told "not measurable, check by hand": the first good measurement after that runs at once.
    recovered = 'failure' in state or os.path.exists(WRAPPER_FAILURE_PATH)
    if not idle and not unmeasurable:
        if not recovered:
            return 'SKIP'
        save_state({k: v for k, v in state.items() if k != 'failure'})
        return 'Idle-agent precheck: measurable again, nobody is idle.'

    last_run = state.get('last_run')
    age = now - last_run if is_num(last_run) else None
    if not recovered and age is not None and 0 <= age < cfg['cooldownMinutes'] * 60:
        return 'SKIP'
    try:
        cards = api_get('/api/kanban?fields=assignee,status,updated_at')
        fp = fingerprint(idle, unmeasurable, cards) if isinstance(cards, list) else None
    except Exception:
        fp = None
    if (not recovered and fp is not None and fp == state.get('fingerprint')
            and age is not None and 0 <= age < cfg['fingerprintWindowMinutes'] * 60):
        return 'SKIP'

    save_state({'last_run': int(now), 'fingerprint': fp})

    out = ['Idle-agent precheck: measurable again.'] if recovered else []
    if idle:
        out.append(f"Idle agents (no assistant entry for {cfg['idleMinutes']}+ min, parked ones left out):")
        out += [f'- {name}: {mins} min' for name, mins in sorted(idle.items(), key=lambda kv: -kv[1])]
    if unmeasurable:
        out.append('Not measurable (check these by hand; this does not mean they are busy):')
        out += [f'- {name}: {why}' for name, why in sorted(unmeasurable.items())]
    if fp is None:
        out.append('The card list could not be read: the change check was skipped.')
    return '\n'.join(out + notes)


def report_failure(now, err):
    """Fail open, once per fingerprintWindowMinutes for the same error class (see the docstring)."""
    fp = type(err).__name__
    state = read_json(STATE_PATH, {})
    last = state.get('failure') if isinstance(state.get('failure'), dict) else {}
    age = now - last['at'] if is_num(last.get('at')) else None
    if last.get('fp') == fp and age is not None and 0 <= age < read_config()['fingerprintWindowMinutes'] * 60:
        return 'SKIP'
    try:
        write_json(STATE_PATH, {**state, 'failure': {'fp': fp, 'at': int(now)}})
    except OSError as werr:
        # The line goes out anyway; the next tick says it again.
        print(f'idle-agent precheck: failure not recorded: {werr}', file=sys.stderr)
    return (f'Idle-agent precheck: not measurable ({fp}: {err}). '
            'This does not mean nobody is idle: check the agents by hand.')


def park(name, minutes, now):
    """The lead's way to park an agent. --minutes 0 unparks."""
    parked, _ = read_parked()  # an unreadable list is replaced: it parked nobody anyway
    parked[name] = int(now) + minutes * 60
    # shortcut: two parks at the same instant can lose one entry (read-modify-write, no lock); add a lock if leads park in parallel.
    write_json(PARKED_PATH, parked)
    until = datetime.fromtimestamp(parked[name], timezone.utc).strftime('%Y-%m-%d %H:%M UTC')
    return f'{name} parked until {until}.'


def main():
    raw_now = os.environ.get('IAP_NOW')
    now = float(raw_now) if raw_now else time.time()
    if len(sys.argv) > 1:
        ap = argparse.ArgumentParser(description='Park an agent: the idle-agent round leaves it out until then.')
        ap.add_argument('--park', required=True, metavar='AGENT')
        ap.add_argument('--minutes', required=True, type=int)
        args = ap.parse_args()
        if not NAME_RE.match(args.park) or args.minutes < 0:
            ap.error('AGENT must be an agent name and --minutes a whole number >= 0')
        print(park(args.park, args.minutes, now))
        return 0
    try:
        print(decide(now))
    except Exception as err:  # fail open: the round runs, and says why
        print(report_failure(now, err))
    return 0


if __name__ == '__main__':
    sys.exit(main())
