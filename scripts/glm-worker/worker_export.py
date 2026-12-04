"""Export of the original commit's tracked files (never the working copy) and verified copies.

Git runs as plumbing only (`ls-tree`, `cat-file`) with a scrubbed environment: no inherited
GIT_* override, no system or user configuration, no hooks, no attributes, no index and no
working-tree access. Git replacement objects are disabled for every command, so a local
`refs/replace/*` entry can never substitute another commit or a same-sized blob for the
caller-supplied full SHA. Each entry's path, mode and size are validated before its content is
read, and content is written only as a new regular file, so no archive symlink is ever made.

A path of the original commit is untrusted text: it may be credential-shaped. It is scanned by
the gate, but no diagnostic names a file: refusals carry fixed categories and the gate's family
names only.
"""
import hashlib
import os
import stat
import subprocess
import threading
from pathlib import Path

import core
from worker_errors import GateRefused, InvalidRequest, SetupError
from worker_policy import denied_name, read_regular, within

TREE_LIST_CAP, GIT_TIMEOUT = 64 << 20, 300
# --no-replace-objects (here) and GIT_NO_REPLACE_OBJECTS (in git_env) each disable replacement
# objects on their own; both are given, so neither the environment nor the repository's own
# configuration can turn them back on.
GIT_FLAGS = ('--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null')


def git_dir_for(repo) -> Path:
    """The repository exactly at `repo`, including native Git linked-worktree files."""
    try:
        repo = Path(os.path.realpath(os.path.abspath(os.fspath(repo))))
    except TypeError:
        raise InvalidRequest('repo must be a path') from None
    if not repo.is_dir():
        raise InvalidRequest('repo must be an existing directory')
    try:
        st = os.lstat(repo / '.git')
    except FileNotFoundError:
        st = None
    if st is not None:
        if stat.S_ISREG(st.st_mode):
            data = read_regular(repo / '.git', 4096)
            if not data.startswith(b'gitdir: ') or b'\x00' in data:
                raise InvalidRequest('the linked-worktree Git file is invalid')
        elif not stat.S_ISDIR(st.st_mode):
            raise InvalidRequest('the Git metadata path must be a directory or regular Git file')
        return repo / '.git'
    if all(os.path.isdir(repo / n) for n in ('objects', 'refs')) and os.path.lexists(repo / 'HEAD'):
        return repo
    raise InvalidRequest('repo is not a git repository')


def git_env() -> dict:
    """The scrubbed Git environment of the tree lookup and of every blob read. Nothing is
    inherited, and GIT_NO_REPLACE_OBJECTS is set here explicitly: it wins over any entry that
    `core.GIT_ENV` may hold."""
    return dict(core.GIT_ENV, GIT_TERMINAL_PROMPT='0', GIT_NO_LAZY_FETCH='1', GIT_NO_REPLACE_OBJECTS='1')


def _git(git_dir: Path, args: list[str], cap: int = 1 << 20) -> bytes:
    """Run one plumbing command; return at most `cap` bytes of its output."""
    cmd = ['git', '--git-dir', str(git_dir), *GIT_FLAGS, *args]
    try:
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=git_env(), cwd=str(git_dir.parent if git_dir.is_file() else git_dir))
    except FileNotFoundError:
        raise SetupError('git is not available on this host') from None
    watchdog = threading.Timer(GIT_TIMEOUT, proc.kill)
    watchdog.start()
    try:
        out = proc.stdout.read(cap + 1)
        if len(out) <= cap:
            # EOF can precede process exit. Keep the watchdog armed while the
            # trusted Git process finishes instead of killing a successful read.
            proc.wait()
    finally:
        watchdog.cancel()
        if proc.poll() is None:
            proc.kill()
        proc.stdout.close()
        proc.wait()
    if len(out) > cap:
        raise SetupError('git produced more output than this worker reads')
    if proc.returncode != 0:
        raise SetupError(f'git could not read the original commit ({args[0]} failed)')
    return out


def list_tree(git_dir: Path, base: str) -> dict[bytes, tuple[str, str, str, str]]:
    out = _git(git_dir, ['ls-tree', '-r', '-l', '-z', '--full-tree', base], TREE_LIST_CAP)
    tree = {}
    for entry in out.split(b'\0'):
        if not entry:
            continue
        meta, _, path = entry.partition(b'\t')
        fields = meta.split()
        if len(fields) != 4 or not path:
            raise SetupError('git listed an unreadable tree entry')
        tree[path] = tuple(f.decode('ascii', 'replace') for f in fields)
    return tree


def _selected(tree: dict, include) -> list[bytes]:
    if include is None:
        return sorted(tree)
    chosen = {p for p in tree if within(p.decode('utf-8', 'replace'), include)}
    for item in include:
        parts = item.split('/')
        for i in range(len(parts)):
            ancestor = '/'.join([*parts[:i], 'package.json']).encode()
            if ancestor in tree:
                chosen.add(ancestor)
    return sorted(chosen)


def _blobs(git_dir: Path, wanted: list):
    """Yield (rel, executable, content) for each wanted (rel, mode, sha, size), one exchange at a time.

    `rel` is never repeated in a diagnostic: it is untrusted text from the original commit."""
    cmd = ['git', '--git-dir', str(git_dir), *GIT_FLAGS, 'cat-file', '--batch']
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=git_env(), cwd=str(git_dir.parent if git_dir.is_file() else git_dir))
    watchdog = threading.Timer(GIT_TIMEOUT, proc.kill)
    watchdog.start()
    try:
        for rel, mode, sha, size in wanted:
            proc.stdin.write(sha.encode() + b'\n')
            proc.stdin.flush()
            head = proc.stdout.readline(256)
            if not head.endswith(b'\n'):
                raise SetupError('git stopped while reading the original commit')
            fields = head.split()
            if len(fields) != 3 or fields[0] != sha.encode() or fields[1] != b'blob' or int(fields[2]) != size:
                raise SetupError('a path of the original commit is not available in this repository')
            data = proc.stdout.read(size + 1)
            if len(data) != size + 1 or not data.endswith(b'\n'):
                raise SetupError('a path of the original commit could not be read from the original commit')
            yield rel, mode == '100755', data[:size]
    finally:
        watchdog.cancel()
        for stream in (proc.stdin, proc.stdout):
            try:
                stream.close()
            except OSError:
                pass
        proc.kill()
        proc.wait()


def export_tree(repo, base: str, policy, dest: Path, gate) -> dict:
    """Export the selected tracked files of commit `base` below `dest`; return the pristine manifest.

    Git problems and a protected path missing from the base are setup errors. Anything the
    gate would refuse in the outgoing original tree (path, symlink, binary, size, secret
    shape) is an outgoing gate refusal. A refusal never names the file it is about: a path of
    the original commit may be credential-shaped, so only fixed categories are reported.
    """
    git_dir = git_dir_for(repo)
    if _git(git_dir, ['cat-file', '-t', base]).strip() != b'commit':
        raise SetupError('the base is not a commit in this repository')
    tree = list_tree(git_dir, base)
    wanted, total = [], 0
    for path in _selected(tree, policy.include):
        mode, kind, sha, size = tree[path]
        if mode == '160000':
            continue  # a gitlink has no content of its own; nothing from a nested repository leaves
        try:
            rel = path.decode('utf-8')
        except UnicodeDecodeError:
            raise GateRefused('the original commit has a path that is not UTF-8 text inside the include policy') from None
        for name in rel.split('/'):
            why = denied_name(name)
            if why:
                raise GateRefused(f'the outgoing gate refused the original tree: a path component is {why}')
        if mode == '120000':
            raise GateRefused('the outgoing gate refused the original tree: symlink')
        if kind != 'blob' or mode not in ('100644', '100755'):
            raise GateRefused('the outgoing gate refused the original tree: unsupported file type or mode')
        size = int(size)
        total += size
        if size > core.FILE_CAP or total > core.TREE_CAP:
            raise GateRefused('the outgoing gate refused the original tree: over the size cap')
        wanted.append((rel, mode, sha, size))
    exported = {rel for rel, *_ in wanted}
    for protect in policy.protect:
        if not any(rel == protect or rel.startswith(protect + '/') for rel in exported):
            raise SetupError('a protected path is not part of the exported original base')
    manifest = {}
    for rel, executable, data in _blobs(git_dir, wanted):
        # The relative path is scanned (a file name can hold a secret shape) under a fixed
        # label: it is never the label itself, which the finding would repeat.
        hit = gate.blob(data, 'file content') + gate.text(rel, 'file name')
        if hit:
            raise GateRefused(f'the outgoing gate refused the original tree: {hit[0]}')
        write_file(dest / rel, data, executable)
        manifest[rel] = ['file', executable, hashlib.sha256(data).hexdigest()]
    if len(manifest) != len(wanted):
        raise SetupError('the original commit could not be exported completely')
    return manifest


def private_makedirs(path: Path) -> None:
    """Create `path` and its missing ancestors as private directories (the umask cannot widen them)."""
    missing = []
    current = path
    while not os.path.lexists(current):
        missing.append(current)
        current = current.parent
    for directory in reversed(missing):
        try:
            os.mkdir(directory, 0o700)
        except FileExistsError:
            pass
        os.chmod(directory, 0o700)


def write_file(path: Path, data: bytes, executable=False) -> None:
    """Create a new private regular file (never through a symlink, never truncating)."""
    private_makedirs(path.parent)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(data)
        os.fchmod(f.fileno(), 0o700 if executable else 0o600)


def copy_tree(src: Path, dst: Path, manifest: dict) -> None:
    """Copy exactly `manifest` from `src` to the new tree `dst`, verifying every hash on the way."""
    private_makedirs(dst)
    for rel, (_, executable, sha) in sorted(manifest.items()):
        data = read_regular(src / rel, core.FILE_CAP)
        if hashlib.sha256(data).hexdigest() != sha:
            raise SetupError('a tree changed while it was being copied')
        write_file(dst / rel, data, executable)
