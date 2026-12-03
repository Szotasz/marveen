"""Portable execution helpers extracted from the existing Python coding worker.

This seed keeps containment, snapshots, patch verification and fixed-host egress.
Installation-specific credentials, provider selection and fleet services are absent.
"""
import os, re, stat, hashlib, shutil, socket, tempfile, threading, subprocess
ZAI_UPSTREAM = ("api.z.ai", 443)
FILE_CAP, TREE_CAP = 5_000_000, 100_000_000
SKIP_DIRS = {".git", "node_modules", "__pycache__"}
GIT_ENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "LC_ALL": "C.UTF-8"}


class Stop(Exception):

    def __init__(self, code, why):
        super().__init__(why)
        self.code, self.why = (code, why)

def pump(a, b):
    try:
        while (d := a.recv(65536)):
            b.sendall(d)
        b.shutdown(socket.SHUT_WR)
    except OSError:
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

class Egress:

    def __init__(self, path, upstream=ZAI_UPSTREAM):
        self.upstream, self.allowed, self.refused = (upstream, 0, {})
        self.live, self.lock, self.closed = (set(), threading.Lock(), False)
        self.srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.srv.bind(path)
        self.srv.listen(64)
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                c, _ = self.srv.accept()
            except OSError:
                return
            threading.Thread(target=self.handle, args=(c,), daemon=True).start()

    def track(self, s):
        with self.lock:
            if self.closed:
                raise OSError('egress closed')
            self.live.add(s)

    def handle(self, c):
        u = None
        try:
            self.track(c)
            c.settimeout(30)
            head = b''
            while b'\r\n\r\n' not in head and len(head) < 8192 and (d := c.recv(4096)):
                head += d
            m = re.fullmatch(b'CONNECT ([A-Za-z0-9.-]{1,253}):(\\d{1,5}) HTTP/1\\.[01]', head.split(b'\r\n', 1)[0])
            target = (m[1].decode().lower(), int(m[2])) if m else None
            if target != self.upstream or b'\r\n\r\n' not in head:
                k = f'{target[0]}:{target[1]}' if target else 'not a CONNECT'
                self.refused[k] = self.refused.get(k, 0) + 1
                c.sendall(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
                return
            u = socket.create_connection(self.upstream, timeout=30)
            self.track(u)
            self.allowed += 1
            c.settimeout(None)
            u.settimeout(None)
            c.sendall(b'HTTP/1.1 200 Connection established\r\n\r\n')
            if (rest := head.split(b'\r\n\r\n', 1)[1]):
                u.sendall(rest)
            back = threading.Thread(target=pump, args=(u, c), daemon=True)
            back.start()
            pump(c, u)
            back.join()
        except OSError:
            pass
        finally:
            for s in (c, u):
                if s is not None:
                    with self.lock:
                        self.live.discard(s)
                    s.close()

    def close(self):
        with self.lock:
            self.closed = True
            socks, self.live = ([self.srv, *self.live], set())
        for s in socks:
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            s.close()

def redact_file(path, key):
    # The temporary file is created exclusively (never a name the tree's writer could
    # predict) and neither it nor the target is followed through a symlink.
    k, n, found = (key.encode(), len(key) - 1, False)
    src = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or '.', prefix='.redact-', suffix='.tmp')
    except BaseException:
        os.close(src)
        raise
    try:
        with os.fdopen(src, 'rb') as f, os.fdopen(fd, 'wb') as o:
            tail = b''
            while (chunk := f.read(1 << 20)):
                buf = tail + chunk
                found = found or k in buf
                buf = buf.replace(k, b'[zai-key]')
                cut = max(len(buf) - n, 0)
                o.write(buf[:cut])
                tail = buf[cut:]
            o.write(tail)
            if found:
                os.fchmod(o.fileno(), stat.S_IMODE(os.fstat(f.fileno()).st_mode))
        if found:
            os.replace(tmp, path)
        else:
            os.remove(tmp)
    except BaseException:
        if os.path.lexists(tmp):
            os.remove(tmp)
        raise
    return found

def _raise(e):
    raise e

def xattr_leak(p, key):
    hit = False
    for a in os.listxattr(p, follow_symlinks=False):
        if key in a or key.encode() in os.getxattr(p, a, follow_symlinks=False):
            os.removexattr(p, a, follow_symlinks=False)
            hit = True
    return hit

def contain(R, key):
    work, files, total, big, named = (os.path.join(R, 'work'), [], 0, None, [])
    logs = [os.path.join(R, x) for x in ('agent.jsonl', 'agent.err') if os.path.exists(os.path.join(R, x))]
    leaked = [os.path.relpath(f, R) for f in logs if redact_file(f, key)]
    if os.path.isdir(work) and (not os.path.islink(work)):
        os.chmod(work, 448)
        if xattr_leak(work, key):
            named.append('work <an extended attribute>')
        for d, dirs, _ in os.walk(work, onerror=_raise):
            for x in dirs:
                if not os.path.islink(os.path.join(d, x)):
                    os.chmod(os.path.join(d, x), 448)
    for d, dirs, names in os.walk(work, onerror=_raise):
        for x in dirs + names:
            p = os.path.join(d, x)
            st = os.lstat(p)
            carries = key in x or (stat.S_ISLNK(st.st_mode) and key in os.readlink(p))
            if x == '.git' or carries:
                shutil.rmtree(p) if stat.S_ISDIR(st.st_mode) else os.remove(p)
                if carries:
                    named.append(os.path.relpath(d, R) + '/<a name or link target>')
                continue
            if stat.S_ISREG(st.st_mode):
                os.chmod(p, st.st_mode & 511 | 384)
            if (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode)) and xattr_leak(p, key):
                named.append(os.path.relpath(p, R) + ' <an extended attribute>')
            if stat.S_ISREG(st.st_mode):
                files.append(p)
                total += st.st_size
                big = big or (os.path.relpath(p, work) if st.st_size > FILE_CAP else None)
        dirs[:] = [x for x in dirs if os.path.lexists(os.path.join(d, x))]
    if big or total > TREE_CAP:
        shutil.rmtree(work)
        return f"the agent's tree is over the cap ({big or f'{total} bytes'}); work/ was deleted unread" + (f"; the key was in {', '.join(leaked + named)} (redacted there)" if leaked + named else '')
    leaked += named + [os.path.relpath(f, R) for f in files if redact_file(f, key)]
    return f"the agent wrote the key into {', '.join(leaked)} (redacted there)" if leaked else None

def snapshot(root):
    snap = {}
    for d, dirs, names in os.walk(root, followlinks=False, onerror=_raise):
        keep = []
        for x in dirs:
            full = os.path.join(d, x)
            if os.path.islink(full):
                snap[os.path.relpath(full, root)] = ('symlink', os.readlink(full))
            elif x not in SKIP_DIRS:
                keep.append(x)
        dirs[:] = keep
        for f in names:
            if f.endswith('.pyc'):
                continue
            full = os.path.join(d, f)
            rel = os.path.relpath(full, root)
            st = os.lstat(full)
            if stat.S_ISLNK(st.st_mode):
                snap[rel] = ('symlink', os.readlink(full))
            elif stat.S_ISREG(st.st_mode):
                with open(full, 'rb') as fh:
                    snap[rel] = ('file', bool(st.st_mode & 73), hashlib.sha256(fh.read()).hexdigest())
            else:
                snap[rel] = ('other',)
    return snap

def changes(base, final):
    return sorted((rel for rel in set(base) | set(final) if base.get(rel) != final.get(rel)))

def protected_hit(rel, protect):
    return next((p for p in protect if rel == p or rel.startswith(p + '/')), None)

def env_file_hit(rel):
    return any((part.startswith('.env') for part in rel.split('/')))

def read_text(path):
    try:
        with open(path, 'rb') as stream:
            return stream.read().decode('utf-8')
    except UnicodeDecodeError:
        return None

def hunks(old, new, rel):
    import difflib
    a, b = (old.splitlines(keepends=True), new.splitlines(keepends=True))
    out = []
    for line in list(difflib.unified_diff(a, b, n=3))[2:]:
        out.append(line if line.endswith('\n') else line + '\n\\ No newline at end of file\n')
    return ''.join(out)

def make_patch(base_dir, work_dir, rels, bsnap, fsnap):
    parts = []
    for rel in rels:
        b, f = (bsnap.get(rel), fsnap.get(rel))
        old = read_text(os.path.join(base_dir, rel)) if b else ''
        new = read_text(os.path.join(work_dir, rel)) if f else ''
        if old is None or new is None:
            raise Stop(3, f'binary file changed: {rel}')
        body = hunks(old, new, rel)
        head = [f'diff --git a/{rel} b/{rel}\n']
        if b is None:
            head.append(f"new file mode {('100755' if f[1] else '100644')}\n")
        elif f is None:
            head.append(f"deleted file mode {('100755' if b[1] else '100644')}\n")
        elif b[1] != f[1]:
            head += [f"old mode {('100755' if b[1] else '100644')}\n", f"new mode {('100755' if f[1] else '100644')}\n"]
        if body:
            head += ['--- /dev/null\n' if b is None else f'--- a/{rel}\n', '+++ /dev/null\n' if f is None else f'+++ b/{rel}\n']
        if body or len(head) > 1:
            parts.append(''.join(head) + body)
    return ''.join(parts)

def git_apply(eval_dir, patch_file):
    env = dict(GIT_ENV, GIT_CEILING_DIRECTORIES=os.path.dirname(eval_dir), GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', HOME=os.path.dirname(eval_dir))
    return subprocess.run(['git', 'apply', '--whitespace=nowarn', patch_file], cwd=eval_dir, env=env, capture_output=True, text=True)
