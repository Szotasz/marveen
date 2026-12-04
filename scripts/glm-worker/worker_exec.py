"""Production execution on Linux with bubblewrap: preflight, the sandboxed agent and the evaluator.

The protected launchers (sandbox.sh, agent-in-sandbox.sh) are used as they are. The agent runs
behind the fixed egress proxy with a descriptor that holds the key; the evaluator runs in the
same namespace with neither. Every process is bounded and its whole owned process group is
killed before the key-containment pass, which runs in `finally` before any output is read.
Each launch owns its descriptors (logs, the key pipe, the task file) in one scope that closes
them all whichever step fails; the containment pass starts after that scope has ended.
Test doubles replace exactly `_preflight`, `_agent` and `_tests`; nothing else here loads a key.

An external dependency mount (`node_modules`) is unsupported in this version. The public policy
refuses it; `_agent`, `_agent_process` and `_tests` refuse it again, first, before a key is read
or a process starts. Nothing here ever sets the launcher's dormant `NODE_MODULES` variable.
"""
import json
import math
import os
import re
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from collections import deque
from contextlib import ExitStack, contextmanager
from pathlib import Path

import core
from worker_errors import GateRefused, Rejected, SetupError
from worker_policy import MAX_MINUTES, MODEL, NODE_MODULES_UNSUPPORTED, read_regular
from worker_provider import ZaiProvider

HERE = Path(__file__).resolve().parent
SANDBOX, AGENT_SCRIPT = HERE / 'sandbox.sh', HERE / 'agent-in-sandbox.sh'
BASH, SANDBOX_PATH = '/bin/bash', '/usr/local/bin:/usr/bin:/bin'
STREAM_CAP, ERROR_CAP, TEST_CAP, TAIL = 8 << 20, 256 << 10, 1 << 20, 256 << 10
CANARY = 'GLMW_PREFLIGHT_CANARY'
PROBE = ('if [ -e /run/zai-token ]; then echo key; exit 11; fi; '
         f'if [ -n "${{{CANARY}}}" ]; then echo env; exit 12; fi; '
         'if [ "$(ls -A /home)" != agent ]; then echo home; exit 13; fi; '
         'cd /work || exit 15; [ -w . ] || exit 15; '
         'if ! command -v claude >/dev/null 2>&1; then echo cli; exit 14; fi; echo ok')
PROBE_TIMEOUT, EOF_GRACE, KILL_GRACE, GROUP_GRACE = 60.0, 30.0, 30.0, 5.0
SAFE_LINE = re.compile(r'bwrap: [A-Za-z0-9 ,.:\'()/_=-]{1,160}')
TRUNCATED = b'\n{"type":"worker","note":"the middle of this log is not kept: it reached the size cap"}\n'
COUNTS = (  # (name, pattern): the last number each runner prints; a later line overrides an earlier one
    ('ran', re.compile(r'\bRan (\d+) tests? in ', re.M)), ('failed', re.compile(r'\b(\d+) failed\b', re.M)),
    ('errors', re.compile(r'\b(\d+) errors?\b', re.M)), ('passed', re.compile(r'\b(\d+) passed\b', re.M)),
    ('skipped', re.compile(r'\b(\d+) skipped\b', re.M)), ('failures', re.compile(r'failures=(\d+)')),
    ('errors', re.compile(r'errors=(\d+)')))


def _minutes(value) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 < value <= MAX_MINUTES:
        raise SetupError('the request has no usable time budget')
    return float(value) * 60


def _no_mount(node_modules) -> None:
    """Refuse an external dependency mount: it is unsupported in this version, so anything but
    `None` fails closed. Each executor path calls this first, before a key is read or a process
    starts; the value itself is not looked at and never repeated."""
    if node_modules is not None:
        raise SetupError(NODE_MODULES_UNSUPPORTED)


def _kill_group(proc: subprocess.Popen) -> None:
    """Kill the whole process group this worker created for `proc` (it is the group leader).
    Always called before the leader is reaped, so its id cannot belong to anyone else yet."""
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:  # no member is left (or none can be signalled)
        pass


def _group_gone(pgid: int, wait: float) -> bool:
    """True once no live process remains in the group (a killed process needs a moment to die).
    Zombies are ignored: they hold no descriptor and cannot run again."""
    deadline = time.monotonic() + wait
    while True:
        live = False
        for entry in os.scandir('/proc'):
            if entry.name.isdigit():
                try:
                    with open(f'/proc/{entry.name}/stat', 'rb') as handle:
                        fields = handle.read().rsplit(b')', 1)[1].split()
                except (OSError, IndexError):
                    continue
                live = live or (fields[0] != b'Z' and int(fields[2]) == pgid)
        if not live or time.monotonic() >= deadline:
            return not live
        time.sleep(0.01)


class _CappedLog:
    """A new private file receiving at most `cap` bytes of a stream: its head, then its last `tail` bytes.
    Whatever does not fit between them is dropped and counted; a marker record tells the reader."""

    def __init__(self, path: Path, cap: int, tail: int = TAIL):
        self.path = path
        self.fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        self.tail = max(0, min(tail, cap // 2))
        self.head_room, self.ring, self.ring_size = cap - self.tail, deque(), 0
        self.total, self.dropped = 0, 0

    def write(self, chunk: bytes) -> None:
        self.total += len(chunk)
        if self.head_room > 0:
            taken = chunk[:self.head_room]
            os.write(self.fd, taken)
            self.head_room -= len(taken)
            chunk = chunk[len(taken):]
        if not chunk:
            return
        self.ring.append(chunk)
        self.ring_size += len(chunk)
        while self.ring_size > self.tail:
            first = self.ring.popleft()
            removed = min(len(first), self.ring_size - self.tail)
            self.ring_size -= removed
            self.dropped += removed
            if removed < len(first):
                self.ring.appendleft(first[removed:])

    def close(self) -> None:
        """Finish the file and release the descriptor once. The bounded runner and the scope that
        owns the log can both get here: the descriptor is forgotten before it is closed and a
        later call does nothing, so a number the system has handed out again is never closed."""
        fd, self.fd = self.fd, None
        if fd is None:
            return
        try:
            if self.dropped:
                os.write(fd, TRUNCATED)
            while self.ring:
                os.write(fd, self.ring.popleft())
        finally:
            os.close(fd)


def _logs(stack: ExitStack, *specs: tuple) -> tuple:
    """New private logs owned by `stack`, which closes them however their scope ends. One that
    cannot be created takes the logs made before it with it."""
    logs = []
    for path, cap, tail in specs:
        log = _CappedLog(path, cap, tail)
        stack.callback(log.close)
        logs.append(log)
    return tuple(logs)


def _run_bounded(command, env, limit: float, out: _CappedLog, err: _CappedLog, stdin=subprocess.DEVNULL,
                 pass_fds=(), cwd=None) -> tuple:
    """(rc, timed_out, complete) of one sandboxed command. `rc` is None when its group had to be killed.
    Nothing is inherited from this process: no environment, no descriptor that was not passed."""
    proc = subprocess.Popen(command, stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
                            pass_fds=pass_fds, start_new_session=True, cwd=cwd)
    rc, timed_out, complete = None, False, False
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(proc.stdout, selectors.EVENT_READ, out)
            selector.register(proc.stderr, selectors.EVENT_READ, err)
            live, deadline, eof = 2, time.monotonic() + limit, None
            while live:
                now = time.monotonic()
                if eof is None and os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None:
                    eof = now + EOF_GRACE  # the command ended: its streams must close on their own
                elif eof is None and now >= deadline:
                    timed_out, eof = True, now + EOF_GRACE
                    _kill_group(proc)
                if eof is not None and now >= eof:
                    break  # still open after the grace period: the logs are incomplete
                for event, _ in selector.select(1.0 if eof is None else max(eof - now, 0.0)):
                    chunk = event.fileobj.read1(1 << 16)
                    if chunk:
                        event.data.write(chunk)
                    else:
                        selector.unregister(event.fileobj)
                        event.fileobj.close()
                        live -= 1
            complete = live == 0
            # EOF does not mean the leader exited. Observe without reaping: its
            # pid must remain reserved until the owned group has been killed.
            while complete and os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None:
                if time.monotonic() >= deadline:
                    timed_out = True
                    break
                time.sleep(min(0.01, max(0, deadline - time.monotonic())))
    finally:
        _kill_group(proc)  # before any caller reads output or contains the key
        gone = _group_gone(proc.pid, GROUP_GRACE)  # the leader is unreaped: its id still names exactly this group
        try:
            rc = proc.wait(timeout=KILL_GRACE)
        except subprocess.TimeoutExpired:
            complete = False
        complete = complete and gone
        for stream in (proc.stdout, proc.stderr, proc.stdin):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    complete = False
        for log in (out, err):
            try:
                log.close()
            except OSError:
                complete = False
    if timed_out or rc is None or rc < 0:
        rc = None
    return rc, timed_out, complete


class Executor:
    """Production preflight, agent and tests. `Worker` mixes them in; test doubles replace exactly these three."""

    # ------------------------------------------------------------------ preflight (no credential)

    def _preflight(self) -> None:
        if sys.platform != 'linux':
            raise SetupError('this worker needs Linux: its sandbox uses kernel namespaces')
        for tool in ('git', 'bwrap'):
            if not shutil.which(tool):
                raise SetupError(f'{tool} is not available on this host')
        for needed in (SANDBOX, AGENT_SCRIPT, Path(BASH)):
            if not needed.is_file():
                raise SetupError(f'a required program is missing: {needed.name}')
        with self.store.scratch() as probe:
            (probe / 'work').mkdir()
            try:
                with ExitStack() as stack:
                    out, err = _logs(stack, (probe / 'out', 4096, 0), (probe / 'err', 16 << 10, 0))
                    rc, _, _ = _run_bounded([str(SANDBOX), str(probe / 'work'), '-', BASH, '-c', PROBE],
                                            {'PATH': SANDBOX_PATH, CANARY: '1'}, PROBE_TIMEOUT, out, err, cwd=str(probe))
                    said = read_regular(probe / 'out', 4096).strip()
                    errors = read_regular(probe / 'err', 16 << 10).decode('latin-1')
            except OSError:
                raise SetupError('the sandbox probe could not be run') from None
        if rc == 11 or rc == 12 or rc == 13 or said in (b'key', b'env', b'home'):
            raise SetupError('the sandbox does not isolate the agent as this worker requires')
        if rc == 14 or said == b'cli':
            raise SetupError('the Claude CLI is not visible inside the sandbox')
        if rc != 0 or said != b'ok':
            line = next((m.group(0) for m in map(SAFE_LINE.search, errors.splitlines()) if m), '')
            raise SetupError('the sandbox cannot be created on this host' + (f' ({line})' if line else ''))

    # ------------------------------------------------------------------ agent (the only key user)

    def _key_absent(self, key: str, prompt: str, work: Path) -> None:
        """Refuse before anything leaves when the exact configured key occurs in what would be sent."""
        needle = key.encode('ascii')
        if key in prompt:
            raise GateRefused('the outgoing prompt contains the configured key; nothing was sent')
        try:
            for directory, dirs, names in os.walk(work, onerror=core._raise):
                if any(needle in os.fsencode((Path(directory) / name).relative_to(work).as_posix()) for name in dirs + names):
                    raise GateRefused('a name in the exported tree contains the configured key; nothing was sent')
                for name in names:
                    path = Path(directory) / name
                    if stat.S_ISREG(path.lstat().st_mode) and needle in read_regular(path, core.FILE_CAP):
                        raise GateRefused('the exported tree contains the configured key; nothing was sent')
        except OSError:
            raise SetupError('the work tree cannot be read completely before the agent starts') from None

    @contextmanager
    def _egress(self, upstream):
        """The fixed-host egress proxy behind a short, private socket path (a long data directory may exceed the limit)."""
        holder = None
        try:
            holder = Path(tempfile.mkdtemp(prefix='egress-', dir=self.store.tmp))
            if len(os.fsencode(holder / 'p.sock')) > 100:
                shutil.rmtree(holder, ignore_errors=True)
                holder = Path(tempfile.mkdtemp(prefix='glmw-', dir='/tmp'))
            egress = core.Egress(str(holder / 'p.sock'), upstream=upstream)
        except OSError:
            if holder is not None:
                shutil.rmtree(holder, ignore_errors=True)
            raise SetupError('the egress proxy cannot be started') from None
        try:
            yield egress, str(holder / 'p.sock')
        finally:
            egress.close()
            shutil.rmtree(holder, ignore_errors=True)

    def _agent(self, run_dir, request, prompt):
        run_dir, work = Path(run_dir), Path(run_dir) / 'work'
        _no_mount(request.get('node_modules'))  # refused before the key is read
        model, node_modules = request.get('model'), request.get('node_modules')
        budget = _minutes(request.get('budget_min'))
        if not (isinstance(model, str) and MODEL.fullmatch(model)):
            raise SetupError('the request has no usable model')
        provider = ZaiProvider(self.credential)
        key = provider.key()  # read now, for this execution only
        try:
            try:
                self._key_absent(key, prompt, work)
            except GateRefused:
                # The exact opaque key need not match a generic secret shape.
                # Remove the input copies and sealed metadata before recording
                # refusal: they may contain that key, and exit 4 cannot resume.
                for name in ('work', 'outgoing'):
                    shutil.rmtree(run_dir / name)
                for name in ('request.json', 'seal.json'):
                    os.unlink(run_dir / name)
                raise
            with self._egress(provider.upstream) as (egress, sock):
                note, rc, timed_out, complete = self._agent_process(run_dir, work, model, budget, node_modules, prompt, key, sock)
            refused = sum(egress.refused.values())  # a count only: the destinations are text the agent chose
            if note:
                if 'over the cap' in note:
                    raise Rejected('the agent output was rejected: ' + note)
                raise GateRefused('the agent output contained the configured key (redacted on disk): ' + note)
            if not complete:
                # The streams never closed: the logs are untrusted and are removed unread.
                for name in ('agent.jsonl', 'agent.err'):
                    if os.path.lexists(run_dir / name):
                        os.remove(run_dir / name)
                record, usage = None, {}
            else:
                record, usage = _result(run_dir / 'agent.jsonl', key)
            usage['refused_egress'] = refused
            failed = record is None or rc != 0
            summary = record.get('result') if record is not None and not failed else None
            return {'rc': 0 if not failed else ('timeout' if timed_out else rc), 'is_error': failed, 'timeout': timed_out,
                    'summary': summary.replace(key, '[zai-key]') if isinstance(summary, str) else None, 'usage': usage}
        finally:
            del key  # the executor never keeps a key after the agent has been contained

    def _agent_process(self, run_dir: Path, work: Path, model: str, budget: float, node_modules, prompt: str, key: str,
                       sock: str) -> tuple:
        """Launch the protected sandbox; contain the key in `finally`, before any output is read.

        Every descriptor made here (the logs, the key pipe, the task file) belongs to one scope
        that closes all of them whichever step fails. The key-containment pass runs after that
        scope has ended, so nothing of this launch is still open when it starts."""
        # Refused before the key pipe, the task file or any process exists, so there is nothing
        # to contain; the launch scope below is never entered.
        _no_mount(node_modules)
        env = {'PATH': SANDBOX_PATH, 'AGENT_SCRIPT': str(AGENT_SCRIPT), 'PROXY_SOCK': sock}
        try:
            with ExitStack() as stack:
                out, err = _logs(stack, (run_dir / 'agent.jsonl', STREAM_CAP, TAIL), (run_dir / 'agent.err', ERROR_CAP, TAIL))
                read_fd, write_fd = os.pipe()
                stack.callback(os.close, read_fd)
                try:
                    os.write(write_fd, key.encode('ascii'))  # the key travels in a pipe and an open descriptor, never on argv
                finally:
                    os.close(write_fd)
                command = [str(SANDBOX), str(work), str(read_fd), BASH, '/run/agent.sh', model]
                with stack.enter_context(tempfile.TemporaryFile(dir=self.store.tmp)) as task:  # the prompt goes in on stdin, not on argv
                    task.write(prompt.encode('utf-8'))
                    task.seek(0)
                    rc, timed_out, complete = _run_bounded(command, env, budget, out, err, stdin=task, pass_fds=(read_fd,), cwd=str(run_dir))
        except OSError:
            raise SetupError('the agent sandbox could not be run') from None
        finally:
            try:
                note = core.contain(str(run_dir), key)  # the agent is dead, its group is gone and nothing of the launch is open
            except Exception:
                raise SetupError('the agent output could not be contained') from None
        return note, rc, timed_out, complete

    # ------------------------------------------------------------------ evaluator (no key, no proxy)

    def _tests(self, run_dir, request):
        run_dir, eval_dir = Path(run_dir), Path(run_dir) / 'eval'
        _no_mount(request.get('node_modules'))  # refused before any process is started
        command_text = request.get('test_cmd')
        if not isinstance(command_text, str) or not command_text.strip():
            raise SetupError('the request has no test command')
        if not eval_dir.is_dir() or eval_dir.is_symlink():
            raise SetupError('the evaluation tree is missing')
        env = {'PATH': SANDBOX_PATH}
        try:
            with ExitStack() as stack:
                log, errors = _logs(stack, (run_dir / 'test.log', TEST_CAP, TAIL), (run_dir / 'test.err', ERROR_CAP, TAIL))
                rc, timed_out, complete = _run_bounded([str(SANDBOX), str(eval_dir), '-', BASH, '-c', command_text], env,
                                                       _minutes(request.get('test_timeout_min')), log, errors, cwd=str(run_dir))
        except OSError:
            raise SetupError('the evaluator sandbox could not be run') from None
        if not complete:
            rc = None
        return {'rc': rc, 'green': rc == 0, 'timeout': timed_out, 'complete': complete, 'counts': _counts(log)}


def _counts(log: _CappedLog) -> dict:
    """Integers the usual test runners print. Only numbers are kept, never a line of the log."""
    try:
        text = read_regular(log.path, TEST_CAP + len(TRUNCATED) + TAIL).decode('latin-1')
    except OSError:
        return {}
    found = {}
    for name, pattern in COUNTS:
        hits = pattern.findall(text)
        if hits:
            found[name] = int(hits[-1])
    return found


def _result(path: Path, key: str) -> tuple:
    """(result record, usage) from a contained stream-json log; (None, None) when the agent left no usable result."""
    try:
        data = read_regular(path, STREAM_CAP + len(TRUNCATED) + TAIL)
    except OSError:
        return None, None
    record = None
    for line in data.splitlines():
        try:
            value = json.loads(line)
        except ValueError:
            continue  # a truncated or partial line is skipped, never repaired
        if isinstance(value, dict) and value.get('type') == 'result' and key not in line.decode('latin-1'):
            record = value
    usage = {}
    for name in ('num_turns', 'duration_ms', 'total_cost_usd'):
        value = record.get(name) if record is not None else None
        if type(value) in (int, float) and math.isfinite(value):
            usage[name] = value
    if record is None or record.get('is_error') is not False or record.get('subtype', 'success') != 'success':
        return None, usage
    return record, usage
