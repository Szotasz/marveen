"""Run orchestration: the original run, its single continuation, status and the final decision.

Everything that can reach the model or leave the data directory passes the gate and the
include/protect policy. Execution (preflight, agent, tests) lives in worker_exec and is the
only part that ever touches the credential; orchestration never loads a key.
"""
import hashlib
import json
import os
import stat
import time
from pathlib import Path

import core
from worker_errors import (AlreadyContinued, AlreadyDecided, Busy, GateRefused, InvalidRequest, NotFound, Refused,
                           Rejected, SetupError, WorkerError, bounded_text)
from worker_exec import Executor
from worker_export import copy_tree, export_tree
from worker_gate import BrokenGate, Gate, GateBroken
from worker_policy import (CAPS, COMMIT, Policy, check_owner, digest, inspect_tree, policy_of, private_path_hits,
                           protected_digest, showable_command)
from worker_slots import Slots
from worker_store import Store, append_json_line, fresh_dir, read_bytes, read_json, write_bytes, write_json

DEFAULT_MODEL = 'glm-5.4'
DEFAULT_BUDGET_MIN = 30
DEFAULT_TEST_TIMEOUT_MIN = 10
PATCH_CAP, DECISIONS_CAP = 8 << 20, 64 << 10
OUTCOMES = {0: 'green', 2: 'setup-error', 3: 'rejected', 4: 'gate-refused', 5: 'checks-failed', 6: 'stopped'}
STATUS_KEYS = ('run_id', 'owner', 'parent_id', 'base_sha', 'state', 'exit', 'outcome', 'why', 'pid', 'started', 'finished')
WITHHELD = '[withheld: the text did not pass the outgoing gate]'
USAGE_KEYS = ('num_turns', 'duration_ms', 'total_cost_usd', 'refused_egress')
PROMPT = '''You are a coding agent working alone in an isolated Linux sandbox.
The current directory is the repository checkout. Nothing outside it is reachable.

# Task
{task}

# Rules
- You may change only files below these paths: {include}.
- {protect}
- Leave every other file as it is. Do not create symlinks, binary files, .env files or files that look like credentials.
- {checks}
- Finish with a short plain-text summary of what you changed and why.
'''
CHECKS_SHOW = 'Run the checks yourself before you finish; they must pass: `{cmd}`'
CHECKS_HIDDEN = 'The operator runs the checks after you finish; they must pass.'
EARLIER_FAILED = '''# Earlier attempt
An earlier attempt on this same task already changed some of the files in the current
directory, but its checks failed. Keep what is useful, finish the task and make the checks
pass.
'''
EARLIER_STOPPED = '''# Earlier attempt
An earlier attempt on this same task stopped before it finished. Whatever it left in the
current directory has been kept. Continue the task from there.
'''


def exit_of(error) -> int:
    """The in-run exit status of a controlled failure."""
    return getattr(error, 'code', None) or getattr(error, 'exit', 2)


def _stamp():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def _manifest_ok(manifest) -> bool:
    if not isinstance(manifest, dict):
        return False
    for rel, entry in manifest.items():
        if not isinstance(rel, str) or not (isinstance(entry, list) and len(entry) == 3 and entry[0] == 'file'
                                            and isinstance(entry[1], bool) and isinstance(entry[2], str)
                                            and len(entry[2]) == 64 and all(c in '0123456789abcdef' for c in entry[2])):
            return False
    return True


def _output_refusal(why: str) -> Rejected:
    """How inspect_tree's findings on agent output are recorded: a secret shape is a gate
    refusal (exit 4); binary data, a denied name, a symlink or a special file is a rejection (exit 3)."""
    secret = 'failed the outgoing gate' in why and why.endswith((' shape', 'could not scan it'))
    return GateRefused(why) if secret else Rejected(why)


def _exported(rel: str) -> bool:
    """False for the entries core.snapshot never reports (skipped directories, bytecode)."""
    parts = rel.split('/')
    return not rel.endswith('.pyc') and not any(part in core.SKIP_DIRS for part in parts[:-1])


class _Run:
    def __init__(self, run_id, run_dir, owner, parent_id, base):
        self.run_id, self.run_dir, self.owner, self.parent_id, self.base = (run_id, Path(run_dir), owner, parent_id, base)
        self.started, self.clock = _stamp(), time.monotonic()


class _Parent:
    """The verified sealed state of a run that may be continued."""

    def __init__(self, run_id, request, policy, original, result):
        self.run_id, self.request, self.policy, self.original, self.result = (run_id, request, policy, original, result)
        self.base, self.task = request['base_sha'], request['task']
        self.exit = result['exit']


class Worker(Executor):
    """Orchestration of runs. `Executor` supplies the production preflight, agent and tests."""

    def __init__(self, data_dir, owner, credential=None):
        self.owner = check_owner(owner)
        self.credential = credential  # caller configuration (where a key file or fd is); never key material
        self.store = Store(data_dir)
        self.slots = Slots(self.store)

    def __repr__(self):
        return f'Worker({self.store.root.name!r}, {self.owner!r})'

    # ------------------------------------------------------------------ helpers

    def _gate(self):
        """A proven gate, or one that refuses every scan: a broken gate never clears content."""
        try:
            return Gate()
        except GateBroken as e:
            return BrokenGate(str(e))

    def _roots(self, repo=None) -> list:
        """Local absolute paths that must never be repeated to the model."""
        repo_dir = None
        if repo is not None:
            try:
                repo_dir = os.path.realpath(os.path.abspath(os.fspath(repo)))
            except TypeError:
                repo_dir = None
        home = os.environ.get('HOME') or os.path.expanduser('~')
        return [repo_dir, str(self.store.root), os.path.realpath(home)]

    def _phase(self, run: _Run, state: str) -> None:
        write_json(run.run_dir / 'status.json', {'run_id': run.run_id, 'owner': run.owner, 'parent_id': run.parent_id,
                                                 'base_sha': run.base, 'state': state, 'exit': None, 'outcome': None,
                                                 'why': None, 'pid': os.getpid(), 'started': run.started, 'finished': None})

    def _complete(self, run: _Run, exit: int, why: str, **extra) -> dict:
        """Record the terminal state once, consistently, in result.json and status.json."""
        result = {'run_id': run.run_id, 'owner': run.owner, 'parent_id': run.parent_id, 'base_sha': run.base,
                  'state': 'done', 'exit': exit, 'outcome': OUTCOMES.get(exit, 'error'), 'why': why,
                  'summary': None, 'usage': None, 'changed': None, 'tests': None, 'patch': None, **extra,
                  'started': run.started, 'finished': _stamp(), 'seconds': round(time.monotonic() - run.clock, 3)}
        write_json(run.run_dir / 'result.json', result)
        write_json(run.run_dir / 'status.json', {**{k: result[k] for k in ('run_id', 'owner', 'parent_id', 'base_sha', 'exit', 'outcome', 'why')},
                                                 'state': 'done', 'pid': None, 'started': result['started'], 'finished': result['finished']})
        return result

    def _failure(self, error: BaseException) -> tuple:
        """(exit, safe diagnostic). Arbitrary exception text never leaves this function."""
        if isinstance(error, WorkerError):
            return exit_of(error), str(error)
        where, tb = 'an unknown location', error.__traceback__ if isinstance(error, BaseException) else None
        while tb is not None:  # locations only: no message, no local variable, no path beyond a file name
            where = f'{os.path.basename(tb.tb_frame.f_code.co_filename)}:{tb.tb_lineno}'
            tb = tb.tb_next
        return 2, f'an unexpected failure stopped the run ({type(error).__name__} at {where})'

    def _failed(self, run: _Run, error: BaseException) -> dict:
        try:
            exit, why = self._failure(error)
        except Exception:  # the terminal state is recorded whatever happened
            exit, why = 2, 'an unexpected failure stopped the run'
        return self._complete(run, exit, why)

    def _scrub(self, text, gate) -> "str | None":
        """Bounded agent text; withheld whole when the gate or the local-path check refuses it."""
        if not isinstance(text, str):
            return None
        text = ''.join(ch for ch in text if ch in '\n\t' or 32 <= ord(ch) != 127).strip()[:CAPS['summary']]
        if not text:
            return None
        if gate.text(text, 'summary') or private_path_hits(text, self._roots()):
            return WITHHELD
        return text

    def _request(self, run_id, base, task, policy: Policy, original, parent_id, reason, resumed, continued_from) -> dict:
        return {'version': 1, 'run_id': run_id, 'owner': self.owner, 'parent_id': parent_id, 'base_sha': base, 'task': task,
                **policy.as_dict(), 'policy_fp': policy.fingerprint, 'protect_digest': protected_digest(original, policy.protect),
                'original_digest': digest(original), 'original': original, 'reason': reason, 'created': _stamp(),
                'resumed': resumed, 'continued_from': continued_from}

    def _seal(self, run_dir: Path, request: dict, original: dict) -> None:
        """Store the immutable request and seal each fact a continuation depends on, independently."""
        write_json(run_dir / 'request.json', request)
        write_json(run_dir / 'seal.json', {'request': digest(request), 'task': _sha(request['task']),
                                           'policy': request['policy_fp'], 'base': request['base_sha'],
                                           'protect': protected_digest(original, request['protect']),
                                           'original': digest(original)})

    def _prompt(self, request: dict, policy: Policy, gate, earlier: "str | None", repo=None) -> str:
        include = 'every file of the checkout' if policy.include is None else ', '.join(policy.include)
        protect = ('Never change these protected paths; they are bound to the original commit and any change is rejected: '
                   + ', '.join(policy.protect) + '.') if policy.protect else 'No path is protected; stay inside the paths above.'
        checks = CHECKS_SHOW.format(cmd=policy.test_cmd) if showable_command(policy.test_cmd) else CHECKS_HIDDEN
        prompt = PROMPT.format(task=request['task'], include=include, protect=protect, checks=checks)
        if earlier:
            prompt += '\n' + earlier
        hit = gate.text(prompt, 'prompt')
        if hit:
            raise GateRefused(f'the outgoing gate refused the prompt: {hit[0]}')
        if private_path_hits(prompt, self._roots(repo)):
            raise GateRefused('the prompt contains a local absolute path')
        return prompt

    def _test_info(self, tests) -> dict:
        """The safe part of an evaluator result: codes and counts only."""
        info = {'rc': None, 'green': False, 'timeout': False, 'counts': {}}
        if isinstance(tests, dict):
            info['rc'] = tests.get('rc') if type(tests.get('rc')) is int else None
            info['green'] = tests.get('green') is True and info['rc'] == 0
            info['timeout'] = tests.get('timeout') is True
            counts = tests.get('counts')
            if isinstance(counts, dict):
                info['counts'] = {str(k)[:24]: v for k, v in list(counts.items())[:16]
                                  if isinstance(k, str) and k.replace('_', '').isalnum() and type(v) is int and 0 <= v < 10 ** 9}
        return info

    def _decisions(self, run_dir: Path) -> list:
        data = read_bytes(run_dir / 'decisions.jsonl', Refused, 'the decision record', cap=DECISIONS_CAP, missing=None)
        records = []
        for line in [] if data is None else data.splitlines():
            if line.strip():
                try:
                    records.append(json.loads(line))
                except ValueError:
                    raise Refused('the decision record of the run is not valid') from None
        return records

    def _earlier(self, result: dict, gate) -> str:
        """The bounded structured explanation of a failed attempt: codes and counts, no log, no path."""
        if result.get('exit') == 6:
            return EARLIER_STOPPED
        lines = []
        tests = result.get('tests') if isinstance(result.get('tests'), dict) else {}
        rc = tests.get('rc')
        if type(rc) is int:
            lines.append(f'- Its checks exited with code {rc}.')
        elif tests.get('timeout') is True:
            lines.append('- Its checks did not finish before the time limit.')
        counts = tests.get('counts') if isinstance(tests.get('counts'), dict) else {}
        for name in ('failed', 'failures', 'errors', 'error', 'passed', 'skipped'):
            value = counts.get(name)
            if type(value) is int and 0 <= value < 10 ** 9:
                lines.append(f'- {name.capitalize()}: {value}.')
        changed = result.get('changed')
        if isinstance(changed, list):
            lines.append(f'- Files it changed: {len(changed)}.')
        text = EARLIER_FAILED + ('\n'.join(lines) + '\n' if lines else '')
        hit = gate.text(text, 'earlier attempt summary')
        if hit or private_path_hits(text, self._roots()):
            raise GateRefused('the outgoing gate refused the earlier-attempt summary' + (f': {hit[0]}' if hit else ''))
        return text

    def _continued_by(self, run_id: str) -> "str | None":
        path = self.store.claim_path(run_id) / 'claim.json'
        if not os.path.lexists(path):
            return None
        claim = read_json(path, Refused, 'the continuation claim', missing=None)
        return claim.get('child') if isinstance(claim, dict) and isinstance(claim.get('child'), str) else None

    # ------------------------------------------------------------------ original run

    def run(self, repo, base, task, include, protect, test_cmd, reason, provider='zai', model=DEFAULT_MODEL,
            budget_min=DEFAULT_BUDGET_MIN, test_timeout_min=DEFAULT_TEST_TIMEOUT_MIN, node_modules=None) -> dict:
        """One bounded run on the fixed commit `base` of `repo`. Refusals before the run exists are raised;
        every failure inside the run is recorded and returned."""
        policy = Policy(include, protect, test_cmd, provider, model, budget_min, test_timeout_min, node_modules)
        if not isinstance(base, str) or not COMMIT.fullmatch(base):
            raise InvalidRequest('base must be the full SHA of the original commit')
        task = bounded_text(task, 'task', CAPS['task'])
        reason = bounded_text(reason, 'reason', CAPS['reason'])
        gate = self._gate()
        hit = gate.text(task, 'task')
        if hit:
            raise GateRefused(f'the outgoing gate refused the request: {hit[0]}')
        if private_path_hits(task, self._roots(repo)):
            raise GateRefused('the task contains a local absolute path')
        with self.slots.hold(self.owner):
            run_id, run_dir = self.store.new_run()
            run = _Run(run_id, run_dir, self.owner, None, base)
            try:
                self._phase(run, 'setup')
                self._preflight()
                if policy.test_cmd is None:
                    raise SetupError('a test command is required: this worker never skips the checks')
                self._phase(run, 'export')
                outgoing = run_dir / 'outgoing' / 'tree'
                fresh_dir(run_dir / 'outgoing', 'the outgoing directory')
                fresh_dir(outgoing, 'the original tree')
                original = export_tree(repo, base, policy, outgoing, gate)
                request = self._request(run_id, base, task, policy, original, None, reason, None, None)
                self._seal(run_dir, request, original)
                copy_tree(outgoing, run_dir / 'work', original)
                prompt = self._prompt(request, policy, gate, None, repo)
                self._phase(run, 'agent')
                agent = self._agent(run_dir, request, prompt)
                return self._after_agent(run, request, agent, original, policy, gate)
            except Exception as error:
                return self._failed(run, error)
            except BaseException as error:  # an interrupt: record the terminal state, then let it propagate
                self._failed(run, error)
                raise

    # ------------------------------------------------------------------ after the agent

    def _after_agent(self, run: _Run, request: dict, agent, original: dict, policy: Policy, gate) -> dict:
        work = run.run_dir / 'work'
        summary = self._scrub(agent.get('summary') if isinstance(agent, dict) else None, gate)
        usage = self._usage(agent.get('usage') if isinstance(agent, dict) else None)
        if not (isinstance(agent, dict) and agent.get('is_error') is False and type(agent.get('rc')) is int and agent['rc'] == 0):
            # A stopped, failing or malformed agent result is the native error result: no tree is trusted, no check is run.
            return self._complete(run, 6, 'the agent stopped, failed or returned no usable result', summary=summary, usage=usage,
                                  retained=self._retained_info(work, original, policy, gate))
        kept, _ = inspect_tree(work, gate, 'the agent output', _output_refusal)
        changed, violations = policy.changes(original, kept)
        if violations:
            raise Rejected('the agent output was rejected: ' + violations[0])
        if not changed:
            return self._complete(run, 6, 'the agent changed nothing', summary=summary, usage=usage, changed=[])
        try:
            patch = core.make_patch(run.run_dir / 'outgoing' / 'tree', work, changed, original, kept)
        except core.Stop as error:
            raise Rejected(f'the agent output was rejected: {error.why}') from None
        if len(patch) > PATCH_CAP:
            raise Rejected('the agent output was rejected: the change is over the patch size cap')
        write_bytes(run.run_dir / 'patch.diff', patch.encode('utf-8'))
        self._reproduce(run.run_dir, run.run_dir / 'outgoing' / 'tree', original, kept)
        self._phase(run, 'tests')
        info = self._test_info(self._tests(run.run_dir, request))
        if not info['green']:
            return self._complete(run, 5, 'the checks failed' if info['rc'] == 0 else 'the checks did not pass', summary=summary, usage=usage,
                                  changed=changed, tests=info, patch='patch.diff')
        return self._complete(run, 0, 'the checks passed', summary=summary, usage=usage, changed=changed, tests=info, patch='patch.diff')

    @staticmethod
    def _usage(usage) -> "dict | None":
        """Numeric usage facts of an agent run (turns, duration, reported cost, refused egress); nothing else is copied."""
        if not isinstance(usage, dict):
            return None
        return {k: v for k, v in usage.items() if k in USAGE_KEYS and type(v) in (int, float)}

    def _retained_info(self, work: Path, original: dict, policy: Policy, gate) -> dict:
        """Best-effort description of what a stopped agent left; it never changes the exit status."""
        try:
            kept, _ = inspect_tree(work, gate, 'the retained work tree', Rejected)
            changed, violations = policy.changes(original, kept)
            return {'files': len(changed), 'continuable': not violations, 'problem': violations[0] if violations else None}
        except Rejected as error:
            return {'files': None, 'continuable': False, 'problem': str(error)}

    def _reproduce(self, run_dir: Path, outgoing: Path, original: dict, kept: dict) -> None:
        """Fresh original tree + patch; its complete snapshot must equal the intended selected tree."""
        eval_dir = run_dir / 'eval'
        copy_tree(outgoing, eval_dir, original)
        applied = core.git_apply(eval_dir, run_dir / 'patch.diff')
        if applied.returncode != 0:
            raise Rejected('the agent output was rejected: its patch does not apply to the original tree')
        if core.snapshot(eval_dir) != {rel: ('file', entry[1], entry[2]) for rel, entry in kept.items() if _exported(rel)}:
            raise Rejected('the agent output was rejected: the patched tree differs from the agent tree')

    # ------------------------------------------------------------------ continuation

    def _admissible(self, parent: Path, parent_id: str) -> _Parent:
        """Eligibility from sealed metadata only: same owner, completed exit 5/6, original, undecided, unchanged."""
        request = read_json(parent / 'request.json', Refused, 'the request')
        if not isinstance(request, dict) or request.get('owner') != self.owner:
            raise NotFound('no such run')
        if request.get('parent_id') is not None:
            raise Refused('a continued run cannot be continued again')
        seal = read_json(parent / 'seal.json', Refused, 'the seal')
        try:
            policy = policy_of(request)
            original = request['original']
            task = request['task']
            base = request['base_sha']
        except (KeyError, TypeError, InvalidRequest):
            raise Refused('the stored request of the run is not valid') from None
        facts = (
            isinstance(seal, dict), isinstance(base, str) and COMMIT.fullmatch(base), isinstance(task, str), _manifest_ok(original),
            seal.get('request') == digest(request), seal.get('task') == _sha(task),
            seal.get('policy') == policy.fingerprint == request.get('policy_fp'),
            seal.get('base') == base, seal.get('protect') == request.get('protect_digest') == protected_digest(original, policy.protect),
            seal.get('original') == request.get('original_digest') == digest(original),
        )
        if not all(facts):
            raise Refused('the sealed request, task, policy, base or original tree of the run changed')
        status = read_json(parent / 'status.json', Refused, 'the run status')
        result = read_json(parent / 'result.json', Refused, 'the run result')
        if not isinstance(status, dict) or status.get('state') != 'done':
            raise Refused('the run is still active or recorded no terminal state')
        code = status.get('exit')
        if type(code) is not int or code not in (5, 6) or not isinstance(result, dict) or result.get('state') != 'done' \
                or result.get('exit') != code or status.get('owner') != self.owner or status.get('run_id') != parent_id:
            raise Refused('only a completed run that failed its checks (exit 5) or stopped (exit 6) can be continued')
        if self._decisions(parent):
            raise AlreadyDecided('the run already has its final decision')
        return _Parent(parent_id, request, policy, original, result)

    def _retained(self, parent: Path, info: _Parent, gate) -> dict:
        """Fresh, complete inspection of the pristine original and of the retained work. Nothing is dropped silently."""
        kept, transients = inspect_tree(parent / 'outgoing' / 'tree', gate, 'the original tree', Refused)
        if kept != info.original or transients:
            raise Refused('the pristine original tree of the run changed')
        kept, _ = inspect_tree(parent / 'work', gate, 'the retained work tree', Refused)  # every refusal here is a Refused
        _, violations = info.policy.changes(info.original, kept)
        if violations:
            raise Refused('the retained work tree cannot be continued: ' + violations[0])
        return kept

    def continue_run(self, parent_id, reason) -> dict:
        """The single continuation of a completed same-owner original run (exit 5 or 6, undecided)."""
        reason = bounded_text(reason, 'reason', CAPS['reason'])
        parent_id = self.store.check_id(parent_id)
        parent = self.store.run_dir(parent_id)
        gate = self._gate()
        self._admissible(parent, parent_id)  # a clear refusal is reported before any slot is held
        with self.slots.hold(self.owner):  # Busy here consumes nothing
            self._preflight()
            info = self._admissible(parent, parent_id)  # re-read: the run may have been decided meanwhile
            retained = self._retained(parent, info, gate)
            earlier = self._earlier(info.result, gate)
            with self.store.run_lock(parent_id):  # the admission gap is serialized with accept
                if self._decisions(parent):
                    raise AlreadyDecided('the run already has its final decision')
                claim = self.store.claim(parent_id)
            child_id, child_dir = self.store.new_run()
            write_json(claim / 'claim.json', {'parent': parent_id, 'child': child_id, 'owner': self.owner, 'at': _stamp()})
            run = _Run(child_id, child_dir, self.owner, parent_id, info.base)
            try:
                return self._resumed(run, parent, info, retained, earlier, reason, gate)
            except Exception as error:
                return self._failed(run, error)
            except BaseException as error:  # an interrupt: record the terminal state, then let it propagate
                self._failed(run, error)
                raise

    def _resumed(self, run: _Run, parent: Path, info: _Parent, retained: dict, earlier: str, reason: str, gate) -> dict:
        self._phase(run, 'setup')
        request = self._request(run.run_id, info.base, info.task, info.policy, info.original, run.parent_id, reason, retained,
                                {'run_id': info.run_id, 'exit': info.exit})
        self._seal(run.run_dir, request, info.original)
        self._phase(run, 'export')
        outgoing = run.run_dir / 'outgoing' / 'tree'
        fresh_dir(run.run_dir / 'outgoing', 'the outgoing directory')
        copy_tree(parent / 'outgoing' / 'tree', outgoing, info.original)  # the fixed original, never the mutable checkout
        copy_tree(parent / 'work', run.run_dir / 'work', retained)       # and the fresh retained work
        prompt = self._prompt(request, info.policy, gate, earlier)
        self._phase(run, 'agent')
        agent = self._agent(run.run_dir, request, prompt)
        return self._after_agent(run, request, agent, info.original, info.policy, gate)

    # ------------------------------------------------------------------ status and decision

    def status(self, run_id) -> dict:
        run_id = self.store.check_id(run_id)
        run_dir = self.store.run_dir(run_id)
        request = read_json(run_dir / 'request.json', Refused, 'the request', missing=None)
        stored = read_json(run_dir / 'status.json', Refused, 'the run status', missing=None)
        request, stored = (request if isinstance(request, dict) else {}), (stored if isinstance(stored, dict) else {})
        if (request.get('owner') or stored.get('owner')) != self.owner:
            raise NotFound('no such run')
        decisions = self._decisions(run_dir)
        view = {k: stored.get(k) for k in STATUS_KEYS}
        view.update(run_id=run_id, owner=self.owner, parent_id=request.get('parent_id'), base_sha=request.get('base_sha'),
                    decided=decisions[-1] if decisions else None, continued_by=self._continued_by(run_id))
        return view

    def _verified_patch(self, run_dir: Path, run_id: str, status: dict) -> bool:
        """True when the terminal records of the run agree that `patch.diff` is a verified patch.
        The file is written before the patch is reproduced and the checks run, so its existence
        proves nothing: only exit 0 or 5 (reproduced, checks ran), recorded the same way in the
        status and the result, stands for a verified patch. Exit 5 is one: accepting a patch
        whose checks failed stays the reviewer's decision."""
        try:
            code = status.get('exit')
            result = read_json(run_dir / 'result.json', Refused, 'the run result')
            regular = stat.S_ISREG(os.lstat(run_dir / 'patch.diff').st_mode)  # never through a symlink
        except (OSError, WorkerError):
            return False
        return (type(code) is int and code in (0, 5) and isinstance(result, dict) and result.get('state') == 'done'
                and type(result.get('exit')) is int and result['exit'] == code and result.get('run_id') == run_id
                and result.get('owner') == self.owner and result.get('patch') == 'patch.diff' and regular)

    def accept(self, run_id, y_or_n, note) -> dict:
        """Record the final human decision (y or n) once, append-only, under the same lock as continuation.
        `n` closes any terminal same-owner run; `y` needs the run's verified patch."""
        decision = y_or_n.strip().lower() if isinstance(y_or_n, str) else ''
        if decision not in ('y', 'n'):
            raise InvalidRequest('the decision must be y or n')
        note = bounded_text(note, 'note', CAPS['note'], optional='')
        run_id = self.store.check_id(run_id)
        run_dir = self.store.run_dir(run_id)
        with self.store.run_lock(run_id):
            request = read_json(run_dir / 'request.json', Refused, 'the request', missing=None)
            stored = read_json(run_dir / 'status.json', Refused, 'the run status')
            request = request if isinstance(request, dict) else {}
            stored = stored if isinstance(stored, dict) else {}
            if (request.get('owner') or stored.get('owner')) != self.owner:
                raise NotFound('no such run')
            if stored.get('state') != 'done':
                raise Refused('the run is still active: wait for its terminal state')
            if self._decisions(run_dir):
                raise AlreadyDecided('the run already has its final decision')
            if os.path.lexists(self.store.claim_path(run_id)):
                raise AlreadyContinued('this run has already been continued once: decide on its child run')
            if decision == 'y' and not self._verified_patch(run_dir, run_id, stored):
                raise InvalidRequest('there is no verified patch to accept in this run')
            record = {'run_id': run_id, 'owner': self.owner, 'decision': decision, 'note': note, 'at': _stamp()}
            append_json_line(run_dir / 'decisions.jsonl', record)
        return {**record, 'exit': stored.get('exit'), 'outcome': stored.get('outcome')}
