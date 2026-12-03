"""Provider boundary: where the model is reached and how the credential is obtained.

Only Z.ai exists, only through the fixed upstream api.z.ai:443. The key is read from an
explicitly configured private file or an already open descriptor, and only when a run is
about to execute. Nothing here discovers, rotates, stores, logs or passes a key on argv.
"""
import errno
import os
import re
import select
import stat
import time
from typing import Optional

import core
from worker_errors import InvalidRequest, SetupError

KEY_MIN, KEY_MAX, KEY_READ_CAP = 16, 512, 4096
TOKEN = re.compile(r'[!-~]+')  # visible ASCII only: an opaque token, never interpreted
PRIVATE_FILE = 0o600
FD_WAIT_SECONDS = 30.0


class KeySource:
    """Caller configuration: where a key will be read from. It holds no key material."""

    def __init__(self, path=None, fd: Optional[int] = None):
        if (path is None) == (fd is None):
            raise InvalidRequest('configure exactly one key source: a private key file or an open descriptor number')
        if path is not None:
            if not isinstance(path, (str, os.PathLike)) or not os.fspath(path):
                raise InvalidRequest('the key file must be a path')
            self.path, self.fd = os.path.abspath(os.fspath(path)), None
        else:
            if isinstance(fd, bool) or not isinstance(fd, int) or fd < 0:
                raise InvalidRequest('the key descriptor must be a non-negative integer number')
            self.path, self.fd = None, fd

    @classmethod
    def from_config(cls, path=None, fd=None) -> "KeySource":
        """Build from CLI options or environment values (text, possibly empty)."""
        path = path.strip() if isinstance(path, str) else path
        fd = fd.strip() if isinstance(fd, str) else fd
        if isinstance(fd, str):
            if not re.fullmatch(r'[0-9]{1,9}', fd):
                raise InvalidRequest('the key descriptor must be a descriptor number')
            fd = int(fd)
        if not path and fd is None:
            raise InvalidRequest('execution needs an explicit key file (--key-file) or an open descriptor (--key-fd)')
        return cls(path or None, fd)

    def __repr__(self):
        return 'KeySource(file)' if self.path is not None else f'KeySource(fd={self.fd})'


def _open_nofollow(path: str, flags: int) -> int:
    """Open an absolute path without traversing a symlink in any component."""
    parts = [part for part in path.split('/') if part]
    if not parts:
        raise OSError(errno.EINVAL, 'not a file')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for index, part in enumerate(parts[:-1]):
            try:
                nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
            except OSError:
                if os.path.islink('/' + '/'.join(parts[:index + 1])):  # the kernel reports ENOTDIR or ELOOP
                    raise OSError(errno.ELOOP, 'a parent directory is a symlink') from None
                raise
            os.close(fd)
            fd = nxt
        return os.open(parts[-1], flags | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
    finally:
        os.close(fd)


def _regular(st: os.stat_result) -> None:
    if not stat.S_ISREG(st.st_mode):
        raise SetupError('the configured key file is not a regular file')
    _private(st)


def _private(st: os.stat_result) -> None:
    if st.st_uid != os.getuid():
        raise SetupError('the configured key file is owned by another user')
    if stat.S_IMODE(st.st_mode) != PRIVATE_FILE:
        raise SetupError('the configured key file must be private (mode 0600)')


def _read_file(path: str) -> bytes:
    flags = os.O_RDONLY | os.O_NONBLOCK
    try:
        fd = _open_nofollow(path, flags)
    except FileNotFoundError:
        raise SetupError('the configured key file does not exist') from None
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.EMLINK):
            raise SetupError('the configured key file is reached through a symlink') from None
        if error.errno in (errno.ENOTDIR, errno.EINVAL):
            raise SetupError('the configured key file path is not a file path') from None
        raise SetupError('the configured key file cannot be opened') from None
    try:
        st = os.fstat(fd)  # checked before anything is read: a directory or device is refused here, closed below
        _regular(st)
        if st.st_size > KEY_READ_CAP:
            raise SetupError('the configured key file is too large to be a key')
        with os.fdopen(fd, 'rb') as handle:
            fd = None  # the handle owns the descriptor from here
            try:
                return handle.read(KEY_READ_CAP + 1)
            except OSError:
                raise SetupError('the configured key file cannot be read') from None
    finally:
        if fd is not None:
            os.close(fd)


def _read_fd(fd: int) -> bytes:
    try:
        st = os.fstat(fd)
    except OSError:
        raise SetupError('the configured key descriptor is not open') from None
    if stat.S_ISREG(st.st_mode):
        _private(st)
        if st.st_size > KEY_READ_CAP:
            raise SetupError('the configured key descriptor holds a file too large to be a key')
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            return os.read(fd, KEY_READ_CAP + 1)
        except OSError:
            raise SetupError('the configured key descriptor cannot be read') from None
    if not (stat.S_ISFIFO(st.st_mode) or stat.S_ISSOCK(st.st_mode)):
        raise SetupError('the configured key descriptor is not a file, pipe or socket')
    # A pipe or socket ends at EOF: the writer decides when the key is complete, so the wait is bounded.
    chunks, size, deadline = [], 0, time.monotonic() + FD_WAIT_SECONDS
    poller = select.poll()
    poller.register(fd, select.POLLIN)
    try:
        while True:
            left = deadline - time.monotonic()
            if left <= 0 or not poller.poll(left * 1000):
                raise SetupError('the configured key descriptor did not deliver the key and end of file in time')
            chunk = os.read(fd, 65536)
            if not chunk:
                return b''.join(chunks)
            size += len(chunk)
            if size > KEY_READ_CAP:
                raise SetupError('the configured key descriptor delivered too much data to be a key')
            chunks.append(chunk)
    finally:
        poller.unregister(fd)


def load_key(source: KeySource) -> str:
    """Read and validate the key now, for the execution that is about to start. Nothing is cached."""
    if not isinstance(source, KeySource):
        raise SetupError('no credential is configured for execution')
    data = _read_file(source.path) if source.path is not None else _read_fd(source.fd)
    try:
        text = data.decode('ascii')
    except UnicodeDecodeError:
        raise SetupError('the configured key is not ASCII text') from None
    key = text.strip()
    if not TOKEN.fullmatch(key) or not KEY_MIN <= len(key) <= KEY_MAX:
        raise SetupError(f'the configured key must be one bounded token of {KEY_MIN}..{KEY_MAX} visible characters')
    return key


class Provider:
    """What the executor needs from a model provider: a fixed upstream and a credential handle."""

    name = None
    upstream = None

    def __init__(self, source: Optional[KeySource]):
        if source is not None and not isinstance(source, KeySource):
            raise InvalidRequest('the credential must be configured as a KeySource')
        self.source = source

    def __repr__(self):
        return f'{type(self).__name__}({self.source!r})'

    def key(self) -> str:
        raise NotImplementedError


class ZaiProvider(Provider):
    """Z.ai through the Claude-CLI-compatible endpoint; api.z.ai:443 is the only upstream."""

    name = 'zai'
    upstream = core.ZAI_UPSTREAM

    def __init__(self, source: Optional[KeySource] = None, upstream=core.ZAI_UPSTREAM):
        try:
            host, port = upstream
        except (TypeError, ValueError):
            fixed = False
        else:
            fixed = (isinstance(host, str) and host.lower() == core.ZAI_UPSTREAM[0]
                     and type(port) is int and port == core.ZAI_UPSTREAM[1])
        if not fixed:
            raise InvalidRequest('zai reaches the model only through the fixed upstream api.z.ai:443')
        super().__init__(source)

    def key(self) -> str:
        if self.source is None:
            raise SetupError('no credential is configured for execution')
        return load_key(self.source)


PROVIDERS = {'zai': ZaiProvider}


def provider_for(name, source: Optional[KeySource] = None) -> Provider:
    """The one named provider; there is no fallback to another one."""
    if not isinstance(name, str) or name not in PROVIDERS:
        raise InvalidRequest('provider must be one of ' + ', '.join(PROVIDERS))
    return PROVIDERS[name](source)
