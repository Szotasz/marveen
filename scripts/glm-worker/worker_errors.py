"""Operator-visible refusals. No message here ever carries a credential."""
from typing import Optional


class WorkerError(Exception):
    """Base class. `exit` is the CLI exit status used when nothing was recorded."""
    exit = 2


class InvalidRequest(WorkerError):
    """The caller's arguments are invalid; nothing was created."""


class NotFound(WorkerError):
    """No such run for this owner (foreign runs are reported the same way)."""


class SetupError(WorkerError):
    """The host, credential or repository cannot be used (recorded as exit 2 inside a run)."""


class Busy(WorkerError):
    """A slot or a per-run lock is held elsewhere; nothing was consumed."""
    exit = 7


class Refused(WorkerError):
    """A continuation was refused before any child existed."""
    exit = 3


class AlreadyContinued(Refused):
    """The parent's single continuation claim is already taken."""


class AlreadyDecided(Refused):
    """The run already has its final accept decision."""


class Rejected(WorkerError):
    """Agent output broke the output policy (exit 3 inside a run)."""

    def __init__(self, why, code=3):
        super().__init__(why)
        self.code = code


class GateRefused(Rejected):
    """The outgoing gate refused content (exit 4 inside a run)."""

    def __init__(self, why):
        super().__init__(why, code=4)


def bounded_text(value, what, limit, optional: Optional[str] = None) -> str:
    """Return `value` if it is a bounded, NUL-free string; raise InvalidRequest otherwise."""
    if not isinstance(value, str):
        raise InvalidRequest(f'{what} must be text')
    if '\x00' in value:
        raise InvalidRequest(f'{what} must not contain NUL bytes')
    if optional is not None and value == optional:
        return value
    if not value.strip() or len(value) > limit:
        raise InvalidRequest(f'{what} must be 1..{limit} characters')
    return value
