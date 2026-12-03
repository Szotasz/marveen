"""Concurrency slots held by kernel flock: a crash releases them, no stale state exists on disk.

Defaults are one run per owner and four per installation. An install may relax them with a
private `limits.json` (`{"per_owner": 2, "fleet": 8}`) in its data directory; anything else
in that file is a setup error.
"""
import fcntl
import hashlib
import os
from contextlib import ExitStack, contextmanager

from worker_errors import Busy, SetupError
from worker_store import open_lock, read_json

DEFAULT_LIMITS = {'per_owner': 1, 'fleet': 4}
LIMIT_BOUNDS = {'per_owner': (1, 64), 'fleet': (1, 256)}


class Slots:
    def __init__(self, store):
        self.store, self._limits = store, None

    def limits(self) -> dict:
        """Validated install-local limits; read once, lazily, so status/accept never need them."""
        if self._limits is None:
            raw = read_json(self.store.root / 'limits.json', error=SetupError, what='the install-local limits file', missing=None)
            limits = dict(DEFAULT_LIMITS)
            if raw is not None:
                if not isinstance(raw, dict) or set(raw) - set(LIMIT_BOUNDS):
                    raise SetupError('limits.json: expected only per_owner and fleet')
                for key, value in raw.items():
                    low, high = LIMIT_BOUNDS[key]
                    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
                        raise SetupError(f'limits.json: {key} must be an integer in {low}..{high}')
                    limits[key] = value
            self._limits = limits
        return self._limits

    @contextmanager
    def _slot(self, name: str, count: int, what: str):
        for index in range(count):
            fd = open_lock(self.store.locks / f'{name}-{index}.lock')
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(fd)
                continue
            except BaseException:
                os.close(fd)
                raise
            try:
                yield
            finally:
                os.close(fd)
            return
        raise Busy(f'all {what} slots are held by other runs')

    @contextmanager
    def hold(self, owner: str):
        """Hold exactly one per-owner slot and one fleet slot until the block ends."""
        limits = self.limits()
        tag = hashlib.sha256(owner.encode()).hexdigest()[:32]
        with ExitStack() as stack:
            stack.enter_context(self._slot(f'owner-{tag}', limits['per_owner'], 'per-owner'))
            stack.enter_context(self._slot('fleet', limits['fleet'], 'fleet'))
            yield
