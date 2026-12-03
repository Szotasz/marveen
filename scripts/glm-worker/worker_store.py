"""Private on-disk layout of the worker: data directory, run records, claims and safe file I/O.

Every file here is opened without following symlinks, is bounded before it is read and
is created private (0700 directories, 0600 files) regardless of the process umask.
"""
import fcntl
import json
import os
import re
import secrets
import shutil
import stat
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from worker_errors import (AlreadyContinued, Busy, InvalidRequest, NotFound, Refused, SetupError, WorkerError)

PRIVATE_DIR, PRIVATE_FILE = 0o700, 0o600
JSON_CAP = 1 << 20
RUN_ID = re.compile(r'[0-9]{8}T[0-9]{6}Z-[0-9a-f]{16}')
_RAISE = object()


def check_dir(path: Path, what: str, error=SetupError, missing=None) -> None:
    """Require a real directory (never a symlink), owned by us and private."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        if missing is not None:
            raise missing(f'{what} does not exist') from None
        raise error(f'{what} does not exist') from None
    except OSError:
        raise error(f'{what} cannot be inspected') from None
    if not stat.S_ISDIR(st.st_mode):
        raise error(f'{what} is not a real directory')
    if st.st_uid != os.getuid():
        raise error(f'{what} is owned by another user')
    if stat.S_IMODE(st.st_mode) != PRIVATE_DIR:
        raise error(f'{what} must be private (mode 0700)')


def fresh_dir(path: Path, what: str) -> Path:
    try:
        os.mkdir(path, PRIVATE_DIR)
    except FileExistsError:
        check_dir(path, what)
    except OSError:
        raise SetupError(f'{what} cannot be created') from None
    else:
        os.chmod(path, PRIVATE_DIR)
    return path


def read_bytes(path: Path, error, what: str, cap=JSON_CAP, missing=_RAISE):
    """Bounded read of a regular file. Never follows a symlink, never blocks on a FIFO."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        if missing is not _RAISE:
            return missing
        raise error(f'{what} is missing') from None
    except OSError:
        raise error(f'{what} cannot be read') from None
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise error(f'{what} is not a regular file')
        if st.st_size > cap:
            raise error(f'{what} is too large')
        try:
            data = f.read(cap + 1)
        except OSError:
            raise error(f'{what} cannot be read') from None
    if len(data) > cap:
        raise error(f'{what} is too large')
    return data


def read_json(path: Path, error=Refused, what='metadata', missing=_RAISE):
    data = read_bytes(path, error, what, missing=missing)
    if missing is not _RAISE and data is missing:
        return missing
    try:
        return json.loads(data.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        raise error(f'{what} is not valid JSON') from None


def write_bytes(path: Path, data: bytes) -> None:
    """Atomically make `path` a private regular file. A symlink there is replaced, never followed."""
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f'.{path.name}.', suffix='.tmp')
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        if os.path.lexists(tmp):
            os.remove(tmp)
        raise


def write_json(path: Path, obj) -> None:
    write_bytes(path, json.dumps(obj, indent=1, sort_keys=True, ensure_ascii=True).encode() + b'\n')


def append_json_line(path: Path, obj) -> None:
    """Append-only record: O_APPEND|O_CREAT, never through a symlink, never over existing content."""
    line = json.dumps(obj, sort_keys=True, ensure_ascii=True).encode() + b'\n'
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, PRIVATE_FILE)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise Refused(f'{path.name} is not a regular file')
        os.fchmod(fd, PRIVATE_FILE)
        os.write(fd, line)
        os.fsync(fd)
    finally:
        os.close(fd)


def open_lock(path: Path) -> int:
    """Open (creating) a private regular lock file without following symlinks."""
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, PRIVATE_FILE)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
            raise SetupError('a lock file is not a private regular file')
        os.fchmod(fd, PRIVATE_FILE)
    except BaseException:
        os.close(fd)
        raise
    return fd


class Store:
    """The private directory tree below `data_dir`."""

    def __init__(self, data_dir):
        self.root = Path(os.path.realpath(os.path.abspath(os.fspath(data_dir))))
        fresh_dir(self.root, 'the data directory')
        self.runs, self.locks, self.claims, self.tmp = (fresh_dir(self.root / name, 'a worker directory') for name in ('runs', 'locks', 'continuations', 'tmp'))

    def __repr__(self):
        return f'Store({self.root.name!r})'

    @staticmethod
    def check_id(run_id) -> str:
        if not isinstance(run_id, str) or not RUN_ID.fullmatch(run_id):
            raise InvalidRequest('malformed run id')
        return run_id

    def run_dir(self, run_id, must_exist=True) -> Path:
        run_id = self.check_id(run_id)
        check_dir(self.runs, 'the runs directory')
        path = self.runs / run_id
        if must_exist:
            check_dir(path, 'the run directory', error=Refused, missing=NotFound)
        return path

    def new_run(self) -> tuple[str, Path]:
        check_dir(self.runs, 'the runs directory')
        for _ in range(8):
            run_id = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()) + '-' + secrets.token_hex(8)
            try:
                os.mkdir(self.runs / run_id, PRIVATE_DIR)
            except FileExistsError:
                continue
            os.chmod(self.runs / run_id, PRIVATE_DIR)
            return run_id, self.runs / run_id
        raise SetupError('a run id cannot be allocated')

    def run_ids(self) -> list[str]:
        try:
            names = sorted(os.listdir(self.runs), reverse=True)
        except OSError:
            raise SetupError('the runs directory cannot be listed') from None
        return [n for n in names if RUN_ID.fullmatch(n) and os.path.isdir(self.runs / n) and not os.path.islink(self.runs / n)]

    def claim_path(self, parent_id) -> Path:
        return self.claims / self.check_id(parent_id)

    def claim(self, parent_id) -> Path:
        """Atomically take the single continuation claim of `parent_id`, outside the parent."""
        path = self.claim_path(parent_id)
        check_dir(self.claims, 'the continuations directory')
        try:
            os.mkdir(path, PRIVATE_DIR)
        except FileExistsError:
            raise AlreadyContinued('this run has already been continued once') from None
        except OSError:
            raise SetupError('the continuation claim cannot be created') from None
        os.chmod(path, PRIVATE_DIR)
        return path

    @contextmanager
    def run_lock(self, run_id, timeout=30.0):
        """Short per-run critical section shared by accept and the continuation claim."""
        fd = open_lock(self.locks / f'run-{self.check_id(run_id)}.lock')
        try:
            deadline = time.monotonic() + timeout
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise Busy('another decision or continuation holds this run') from None
                    time.sleep(0.02)
            yield
        finally:
            os.close(fd)

    @contextmanager
    def scratch(self):
        """A private temporary directory below the data directory (no TMPDIR influence)."""
        path = Path(tempfile.mkdtemp(prefix='probe-', dir=self.tmp))
        try:
            yield path
        finally:
            shutil.rmtree(path, ignore_errors=True)


def first_line_jsonl(path: Path):
    """The first record of an append-only JSONL file, or None when the file has no record."""
    if not os.path.lexists(path):
        return None
    data = read_bytes(path, Refused, path.name)
    for line in data.splitlines():
        if line.strip():
            try:
                value = json.loads(line)
            except ValueError:
                value = None
            return value if isinstance(value, dict) else {}
    return None
