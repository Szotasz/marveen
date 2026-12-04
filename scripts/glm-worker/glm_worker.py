#!/usr/bin/env python3
"""Portable Python coding-worker CLI: run, status, accept, continue.

    glm_worker.py run --repo REPO --base SHA (--task TEXT | --task-file FILE) --reason TEXT
                     --include PATH [--include PATH ...] [--protect PATH ...] --test-cmd CMD
                     (--key-file FILE | --key-fd N) [--agent ID]
    glm_worker.py status RUN_ID
    glm_worker.py accept RUN_ID {y,n} [--note TEXT]
    glm_worker.py continue RUN_ID --reason TEXT (--key-file FILE | --key-fd N)

Nothing runs in the background. Output is one JSON document on stdout; the exit status is the
run's own (see README). Errors print one safe line on stderr: never a credential, never the
text of an unexpected exception.
"""
import argparse
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from worker_errors import InvalidRequest, WorkerError  # noqa: E402
from worker_export import private_makedirs  # noqa: E402
from worker_identity import resolve_agent_id  # noqa: E402
from worker_policy import CAPS  # noqa: E402
from worker_provider import KeySource  # noqa: E402
from worker_run import DEFAULT_BUDGET_MIN, DEFAULT_MODEL, DEFAULT_TEST_TIMEOUT_MIN, Worker  # noqa: E402
from worker_store import read_bytes  # noqa: E402

__all__ = ['Worker', 'build_parser', 'data_directory', 'key_source', 'main']
ENV_DATA, ENV_KEY_FILE, ENV_KEY_FD = 'GLM_WORKER_DATA_DIR', 'GLM_WORKER_KEY_FILE', 'GLM_WORKER_KEY_FD'


def data_directory(explicit=None, environ=os.environ) -> Path:
    """--data-dir, else GLM_WORKER_DATA_DIR, else $XDG_STATE_HOME/marveen/glm-worker, else ~/.local/state/marveen/glm-worker."""
    if explicit:
        return Path(os.path.abspath(os.path.expanduser(explicit)))
    named = environ.get(ENV_DATA, '').strip()
    if named:
        return Path(os.path.abspath(os.path.expanduser(named)))
    state = environ.get('XDG_STATE_HOME', '').strip()
    if not state or not os.path.isabs(state):  # a relative XDG_STATE_HOME is ignored, as the specification says
        state = os.path.join(environ.get('HOME') or os.path.expanduser('~'), '.local', 'state')
    return Path(state, 'marveen', 'glm-worker')


def key_source(key_file=None, key_fd=None, environ=os.environ) -> KeySource:
    """The explicit credential location for one execution (--key-file / --key-fd, or GLM_WORKER_KEY_FILE / GLM_WORKER_KEY_FD)."""
    return KeySource.from_config(key_file or environ.get(ENV_KEY_FILE), key_fd if key_fd is not None else environ.get(ENV_KEY_FD))


def _execution(parser) -> None:
    group = parser.add_mutually_exclusive_group()
    group.add_argument('--key-file', help='private (0600) file of the current user holding the key; no symlinks')
    group.add_argument('--key-fd', help='number of an already open descriptor that holds the key (never the key itself)')
    parser.add_argument('--provider', choices=('zai',), default='zai', help='only zai exists (default: zai)')


class _Parser(argparse.ArgumentParser):
    """argparse, except that an error line never repeats the offending argument values."""

    def error(self, message):
        # argparse includes offending choice/type values in its diagnostics.
        # Keep a useful category while withholding every caller-supplied value.
        category = 'invalid choice' if 'invalid choice' in message else 'invalid arguments'
        message = category + ' (argument values are not repeated here); see --help'
        self.exit(2, f'glm-worker: {message}\n')


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument('--data-dir', help=f'worker data directory (default: {ENV_DATA}, else the XDG state directory)')
    common.add_argument('--agent', help='agent id recorded as the owner; required outside the framework, must agree with it inside')
    parser = _Parser(prog='glm_worker.py', description='Run, continue, inspect and decide coding-agent runs in a sandbox.')
    commands = parser.add_subparsers(dest='command', required=True)
    run = commands.add_parser('run', parents=[common], help='start one bounded run on a fixed commit')
    _execution(run)
    run.add_argument('--repo', required=True, help='git repository whose commit is exported (its working copy is never read)')
    run.add_argument('--base', required=True, help='full SHA of the original commit')
    task = run.add_mutually_exclusive_group(required=True)
    task.add_argument('--task', help='task text')
    task.add_argument('--task-file', help='file holding the task text')
    run.add_argument('--include', action='append', help='path that may be read and changed (repeatable; default: whole tree)')
    run.add_argument('--protect', action='append', default=[], help='path that must not change (repeatable)')
    run.add_argument('--test-cmd', help='check command, run in the patched tree; required')
    run.add_argument('--reason', required=True, help='why this run is started')
    run.add_argument('--model', default=DEFAULT_MODEL, help=f'model name (default: {DEFAULT_MODEL})')
    run.add_argument('--budget-min', type=float, default=DEFAULT_BUDGET_MIN, help='agent time budget in minutes')
    run.add_argument('--test-timeout-min', type=float, default=DEFAULT_TEST_TIMEOUT_MIN, help='check time limit in minutes')
    run.add_argument('--node-modules',
                     help='NOT SUPPORTED in this version: any value is refused before a run exists (the task must be self-contained)')
    status = commands.add_parser('status', parents=[common], help='show a run')
    status.add_argument('run_id')
    accept = commands.add_parser('accept', parents=[common], help='record the final human decision on a run')
    accept.add_argument('run_id')
    accept.add_argument('decision', choices=('y', 'n'), help='y: the reviewed patch is accepted; n: the run is closed as rejected')
    accept.add_argument('--note', default='', help='review note (kept locally, never sent to the model)')
    cont = commands.add_parser('continue', parents=[common], help="continue a failed run once, keeping its work")
    _execution(cont)
    cont.add_argument('run_id')
    cont.add_argument('--reason', required=True, help='why the run is continued')
    return parser


def dispatch(args, environ, credential: KeySource) -> dict:
    owner = resolve_agent_id(args.agent, environ=environ)
    data_dir = data_directory(args.data_dir, environ)
    private_makedirs(data_dir)  # missing parents are created private, never through a umask
    worker = Worker(data_dir, owner, credential)
    if args.command == 'run':
        task = args.task
        if args.task_file:
            try:
                task = read_bytes(Path(args.task_file), InvalidRequest, 'the task file', cap=CAPS['task'] * 4).decode('utf-8')
            except UnicodeDecodeError:
                raise InvalidRequest('the task file is not UTF-8 text') from None
        return worker.run(args.repo, args.base.strip(), task, args.include, args.protect, args.test_cmd, args.reason,
                          provider=args.provider, model=args.model, budget_min=args.budget_min,
                          test_timeout_min=args.test_timeout_min, node_modules=args.node_modules)
    if args.command == 'continue':
        return worker.continue_run(args.run_id, args.reason)
    if args.command == 'status':
        return worker.status(args.run_id)
    return worker.accept(args.run_id, args.decision, args.note)


def main(argv=None, environ=os.environ, stream=None) -> int:
    args = build_parser().parse_args(argv)
    stream = sys.stdout if stream is None else stream
    try:
        credential = key_source(args.key_file, args.key_fd, environ) if args.command in ('run', 'continue') else None
        result = dispatch(args, environ, credential)
    except WorkerError as error:  # every message here is a controlled, credential-free diagnostic
        print(f'glm-worker: {error}', file=sys.stderr)
        return error.exit
    except KeyboardInterrupt:
        print('glm-worker: interrupted', file=sys.stderr)
        return 130
    except Exception as error:  # arbitrary exception text is never printed
        print(f'glm-worker: unexpected failure ({type(error).__name__})', file=sys.stderr)
        return 2
    print(json.dumps(result, indent=1, sort_keys=True, ensure_ascii=True), file=stream)
    if args.command in ('run', 'continue'):  # an execution answers with the exit status of the run it recorded
        return result['exit'] if type(result.get('exit')) is int else 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
