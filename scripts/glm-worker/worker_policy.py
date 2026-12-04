"""Request validation, the canonical policy, complete tree inspection and fingerprints.

Everything that leaves for the model is checked here or by the gate. Paths in trees are
POSIX-relative names; a path is inside the include policy when an include entry names it or
one of its ancestors. `include=None` is the whole tracked tree.

A path that comes out of a tree is untrusted text: it may be credential-shaped. It is scanned,
but no diagnostic repeats one (neither a file name nor a path of a changed file): refusals name
a fixed category only.
"""
import hashlib
import json
import math
import os
import posixpath
import re
import stat

import core
from worker_errors import InvalidRequest, bounded_text

OWNER = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
COMMIT = re.compile(r'[0-9a-f]{40}|[0-9a-f]{64}')
MODEL = re.compile(r'[a-z0-9][a-z0-9._-]{0,63}')
PROVIDERS = ('zai',)
DENY = 'deny/1'
POLICY_FIELDS = ('include', 'protect', 'test_cmd', 'provider', 'model', 'budget_min', 'test_timeout_min', 'node_modules')
CAPS = dict(task=20_000, summary=2_000, test_cmd=2_000, reason=500, note=4_000)
MAX_MINUTES = 1440
CACHE_DIR, TRANSIENT = '__pycache__', re.compile(r'.+\.pyc(?:\.[0-9]+)?')
KEY_SUFFIXES = ('.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx')
KEY_NAMES = ('id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk', '.netrc', '.git-credentials', '.htpasswd', 'credentials', 'credentials.json')
ABSOLUTE = re.compile(r'(^|[\s=:,(\'"])/')
UNSAFE_COMMAND = re.compile(r'(^|/)\.\.(/|$)|[$`~]|\n')
# External dependency mounts are unsupported in this version (see README): the policy refuses
# them and the executor refuses them again before any credential read or process launch.
NODE_MODULES_UNSUPPORTED = 'an external node_modules mount is not supported in this version: the task must be self-contained'


def canonical(obj) -> str:
    return json.dumps(obj, sort_keys=True, separators=(',', ':'), ensure_ascii=True)


def digest(obj) -> str:
    return hashlib.sha256(canonical(obj).encode()).hexdigest()


def check_owner(owner) -> str:
    if not isinstance(owner, str) or not OWNER.fullmatch(owner):
        raise InvalidRequest('owner must be 1..64 characters: letters, digits, dot, underscore or dash')
    return owner


def denied_name(name: str):
    """Why one path component may not be stored or sent; None when it is acceptable."""
    low = name.lower()
    if name in ('', '.', '..') or len(name.encode('utf-8', 'surrogateescape')) > 255:
        return 'an empty, dot or overlong name'
    if any(ord(c) < 32 or ord(c) == 127 for c in name):
        return 'a control character'
    if low.startswith('.env'):
        return 'an .env name'
    if name == '.git':
        return 'git metadata'
    if low.startswith('~'):
        return 'a home-style name'
    if not low.endswith('.pub') and (low in KEY_NAMES or low.endswith(KEY_SUFFIXES)):
        return 'a private-key or credential-store name'
    return None


def rel_path(value, what: str) -> str:
    """Canonical POSIX-relative path; absolute, parent-traversing and denied names are refused.

    The refused value is not repeated in the diagnostic, only its category."""
    if not isinstance(value, str) or not value or '\\' in value or '\x00' in value:
        raise InvalidRequest(f'{what} must be a relative path')
    path = posixpath.normpath(value)
    if path.startswith('/') or path in ('.', '..') or path.startswith('../'):
        raise InvalidRequest(f'{what} must stay inside the repository')
    for name in path.split('/'):
        why = denied_name(name)
        if why:
            raise InvalidRequest(f'{what} contains {why}')
    return path


def rel_list(values, what: str) -> list[str]:
    if isinstance(values, (str, bytes)) or not isinstance(values, (list, tuple)):
        raise InvalidRequest(f'{what} must be a list of relative paths')
    return sorted({rel_path(v, what) for v in values})


def minutes(value, what: str):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 < value <= MAX_MINUTES:
        raise InvalidRequest(f'{what} must be a finite number of minutes in (0, {MAX_MINUTES}]')
    return value


def node_modules_path(value):
    """An external dependency mount is unsupported in this version. `None` (a self-contained
    task) is the only accepted value; anything else is refused here, in the public run policy,
    before a run exists. The supplied path is neither resolved nor read, and not repeated."""
    if value is None:
        return None
    raise InvalidRequest(NODE_MODULES_UNSUPPORTED)


def within(rel: str, include) -> bool:
    return include is None or any(rel == p or rel.startswith(p + '/') for p in include)


class Policy:
    """The canonical, fingerprinted request policy. It never changes on continuation."""

    def __init__(self, include, protect, test_cmd, provider, model, budget_min, test_timeout_min, node_modules):
        if include is not None and (isinstance(include, (str, bytes)) or not isinstance(include, (list, tuple))):
            raise InvalidRequest('include must be a list of relative paths')
        self.include = (rel_list(include, 'include') or None) if include is not None else None
        self.protect = rel_list(protect, 'protect')
        self.test_cmd = None if test_cmd is None else bounded_text(test_cmd, 'test_cmd', CAPS['test_cmd'])
        if not isinstance(provider, str) or provider not in PROVIDERS:
            raise InvalidRequest('provider must be one of ' + ', '.join(PROVIDERS))
        if not isinstance(model, str) or not MODEL.fullmatch(model):
            raise InvalidRequest('model must be a short lowercase name')
        self.provider, self.model = provider, model
        self.budget_min = minutes(budget_min, 'budget_min')
        self.test_timeout_min = minutes(test_timeout_min, 'test_timeout_min')
        self.node_modules = node_modules_path(node_modules)  # always None: a mount was refused above
        self.deny = DENY

    def as_dict(self) -> dict:
        return {**{k: getattr(self, k) for k in POLICY_FIELDS}, 'deny': self.deny}

    @property
    def fingerprint(self) -> str:
        return digest(self.as_dict())

    def within(self, rel: str) -> bool:
        return within(rel, self.include)

    def changes(self, base: dict, kept: dict) -> tuple[list[str], list[str]]:
        """(changed paths, violations) of `kept` against the pristine `base`.

        `changed` is the full manifest of paths and is returned to the caller, who records it
        only for admitted content. A violation repeats none of them: a changed path is untrusted
        text from the tree, so only the category of the break is named, never a path."""
        changed = sorted(rel for rel in set(base) | set(kept) if base.get(rel) != kept.get(rel))
        violations = []
        for rel in changed:
            if core.protected_hit(rel, self.protect):
                violations.append('a protected path changed')
            elif 'node_modules' in rel.split('/'):
                violations.append('a change under node_modules cannot be exported')
            elif not self.within(rel):
                violations.append('a change is outside the include policy')
        return changed, violations


def policy_of(request: dict) -> Policy:
    """Re-derive (and re-validate) the policy of a stored request."""
    if not isinstance(request, dict):
        raise InvalidRequest('request must be an object')
    return Policy(**{k: request.get(k) for k in POLICY_FIELDS})


def read_regular(path, cap: int) -> bytes:
    """Bounded read of a regular file through no symlink."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_size > cap:
            raise OSError('not a bounded regular file')
        data = f.read(cap + 1)
    if len(data) > cap:
        raise OSError('over the cap')
    return data


def inspect_tree(root, gate, what: str, refusal):
    """Complete walk of `root`: nothing is skipped or silently dropped.

    Returns (manifest {rel: ['file', exec, sha256]}, transients {rel: sha256}). Interpreter
    caches (`__pycache__/*.pyc`) are the only tolerated non-text content: they are counted
    here as local transients and never exported. Any other problem raises `refusal(why)`.

    `why` holds the fixed category only. `what` is a fixed label of the caller; a relative path
    of the tree is untrusted text: the gate scans it, but it is never repeated in `why`.
    """
    kept, transients, total = {}, {}, 0
    if os.path.islink(root) or not os.path.isdir(root):
        raise refusal(f'{what} is missing')
    try:
        for d, dirs, names in os.walk(root, followlinks=False, onerror=core._raise):
            for name in dirs + names:
                rel = os.path.relpath(os.path.join(d, name), root).replace(os.sep, '/')
                st = os.lstat(os.path.join(d, name))
                if stat.S_ISLNK(st.st_mode):
                    raise refusal(f'{what} contains a symlink')
                why = denied_name(name)
                if why:
                    raise refusal(f'{what} contains {why}')
                parts = rel.split('/')
                in_cache = len(parts) > 1 and parts[-2] == CACHE_DIR
                if stat.S_ISDIR(st.st_mode):
                    if CACHE_DIR in parts[:-1]:
                        raise refusal(f'{what} has a directory inside an interpreter cache')
                    continue
                if not stat.S_ISREG(st.st_mode):
                    raise refusal(f'{what} contains a special file')
                total += st.st_size
                if st.st_size > core.FILE_CAP or total > core.TREE_CAP:
                    raise refusal(f'{what} is over the size cap')
                data = read_regular(os.path.join(d, name), core.FILE_CAP)
                if in_cache:
                    if not TRANSIENT.fullmatch(name):
                        raise refusal(f'{what} has a non-cache file inside an interpreter cache')
                    hit = gate.text(data.decode('latin-1'), 'bytecode')
                else:
                    # The path is scanned (a file name can hold a secret shape) under a fixed
                    # label: it is never the label itself, which the finding would repeat.
                    hit = gate.blob(data, 'file content') + gate.text(rel, 'file name')
                if hit:
                    raise refusal(f'{what} failed the outgoing gate: {hit[0]}')
                if in_cache:
                    transients[rel] = hashlib.sha256(data).hexdigest()
                else:
                    kept[rel] = ['file', bool(st.st_mode & 0o111), hashlib.sha256(data).hexdigest()]
    except OSError:
        raise refusal(f'{what} cannot be read completely') from None
    return kept, transients


def protected_digest(manifest: dict, protect) -> str:
    return digest({rel: entry[2] for rel, entry in sorted(manifest.items()) if core.protected_hit(rel, protect)})


def showable_command(cmd: str) -> bool:
    """True when a test command can be repeated to the model without leaking a local path."""
    return not (ABSOLUTE.search(cmd) or UNSAFE_COMMAND.search(cmd))


def private_path_hits(text: str, roots) -> list[str]:
    """Local absolute paths (data directory, repository, home) that occur in `text`."""
    return [root for root in roots if root and len(root) > 1 and root in text]
