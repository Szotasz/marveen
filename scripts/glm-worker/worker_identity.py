"""Who a run belongs to: the agent id that is recorded as its owner.

The owner is given explicitly (`--agent`) or attributed by the framework this worker is part
of: the MARVEEN_AGENT_ID variable of the session and, when the real adapter is installed, its
ledger attribution for the session's config directory. Every source that is present must
agree; outside the framework an explicit `--agent` is required. An agent id is a label that
the worker checks, not an authentication boundary (see README).
"""
import importlib.util
import os
from pathlib import Path

from worker_errors import InvalidRequest
from worker_policy import check_owner

ENV_AGENT, ENV_CONFIG = 'MARVEEN_AGENT_ID', 'CLAUDE_CONFIG_DIR'
ADAPTER = Path(__file__).resolve().parents[1] / 'hooks' / 'ledger_lib.py'


def _clean(value) -> "str | None":
    return value.strip() if isinstance(value, str) and value.strip() else None


def framework_attribution(cwd: str, config_path: "str | None", adapter_path=ADAPTER) -> "str | None":
    """The agent id the real framework attributes to this session, or None when there is none.

    The adapter is loaded from its fixed place in the framework (`scripts/hooks/ledger_lib.py`)
    and only when it exists there; a missing or failing adapter attributes nothing.
    """
    config_path = _clean(config_path)
    if config_path is None:
        return None
    try:
        if not os.path.isfile(adapter_path):
            return None
        spec = importlib.util.spec_from_file_location('marveen_ledger_lib', adapter_path)
        if spec is None or spec.loader is None:
            return None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        # The real adapter deliberately defaults to the main agent even for
        # unrelated paths. That fallback is not framework attribution here.
        recognizer = getattr(module, '_agent_id_from_config_path', None)
        if callable(recognizer) and recognizer(config_path) is None:
            return None
        value = module.agent_id_from_payload({'transcript_path': config_path, 'cwd': cwd})
    except Exception:
        return None
    return value if isinstance(value, str) and value.strip() else None


def resolve_agent_id(explicit, cwd=None, environ=None, adapter_path=ADAPTER) -> str:
    """The one agent id every present source agrees on; InvalidRequest otherwise."""
    environ = os.environ if environ is None else environ
    try:
        cwd = os.path.realpath(os.path.abspath(cwd or os.getcwd()))
    except (OSError, TypeError, ValueError):
        cwd = ''
    found = {_clean(explicit), _clean(environ.get(ENV_AGENT)),
             _clean(framework_attribution(cwd, environ.get(ENV_CONFIG), adapter_path))} - {None}
    if not found:
        raise InvalidRequest('--agent is required: this environment carries no framework attribution')
    if len(found) > 1:
        raise InvalidRequest('--agent does not agree with the agent id the framework attributes to this session')
    return check_owner(found.pop())
